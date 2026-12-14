import { PDFDocument, PDFHexString, PDFString, PDFName, PDFDict, PDFRef, PDFArray, StandardFonts } from "../vendor/pdf-lib.esm.min.js";
import { RGB } from "./highlights.js";
import { NOTE_COLORS, NOTE_BG, NOTE_BORDER, PAD_X, PAD_Y, LINE, wrapText } from "./notes.js";

const pdfDate = (d = new Date()) => `D:${d.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;

const unit = (c) => c.map((v) => +(v / 255).toFixed(3)).join(" ");

const MARK = "PRReader"; // catalog key: this file was last written by the reader
const DATA = "PRData"; // per-annotation key: the reader's own JSON for that item
const DELETED = "PRDeleted"; // catalog key: ids deleted on purpose, so a merge doesn't bring them back

// Write highlights into the PDF as standard /Highlight annotations (what Edge
// and Acrobat produce), each with a multiply-blended appearance stream, and
// text boxes as /FreeText annotations drawn as sticky notes. Each one also
// carries its reader data (/PRData), so reopening the file makes them editable again.
// `bytes` must be free of the reader's earlier annotations (see extractOwn).
export async function savePdf(bytes, items, notes = [], { fingerprint, deleted = [] } = {}) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();
  doc.catalog.set(PDFName.of(MARK), PDFString.of(pdfDate()));
  if (deleted.length) doc.catalog.set(PDFName.of(DELETED), PDFHexString.fromText(JSON.stringify(deleted.slice(-500))));
  // pdf.js names a PDF by its /ID; give ID-less files one equal to the current
  // fingerprint so the saved file keeps its highlights' storage key.
  if (!ctx.trailerInfo.ID && /^[0-9a-f]{32}$/i.test(fingerprint || "")) {
    ctx.trailerInfo.ID = ctx.obj([PDFHexString.of(fingerprint), PDFHexString.of(fingerprint)]);
  }

  for (const h of items) {
    let first = true;
    const [r, g, b] = RGB[h.color].map((v) => +(v / 255).toFixed(3));
    for (const part of h.parts) {
      const page = pages[part.page];
      if (!page || !part.rects.length) continue;
      const rects = part.rects;
      const bbox = [
        Math.min(...rects.map((q) => q[0])),
        Math.min(...rects.map((q) => q[1])),
        Math.max(...rects.map((q) => q[2])),
        Math.max(...rects.map((q) => q[3])),
      ];
      const quads = rects.flatMap(([x1, y1, x2, y2]) => [x1, y2, x2, y2, x1, y1, x2, y1]);
      const paint = rects.map(([x1, y1, x2, y2]) => `${x1} ${y1} ${+(x2 - x1).toFixed(2)} ${+(y2 - y1).toFixed(2)} re`);
      const ap = ctx.flateStream(`/GS0 gs ${r} ${g} ${b} rg ${paint.join(" ")} f`, {
        Type: "XObject",
        Subtype: "Form",
        FormType: 1,
        BBox: bbox,
        Resources: { ExtGState: { GS0: { Type: "ExtGState", BM: "Multiply" } } },
      });
      const annot = ctx.obj({
        Type: "Annot",
        Subtype: "Highlight",
        Rect: bbox,
        QuadPoints: quads,
        C: [r, g, b],
        CA: 1,
        F: 4,
        NM: PDFString.of(`prhl-${h.id}-${part.page}`),
        M: PDFString.of(pdfDate()),
        Contents: PDFHexString.fromText(h.text || ""),
        AP: { N: ctx.register(ap) },
      });
      if (first) annot.set(PDFName.of(DATA), PDFHexString.fromText(JSON.stringify(h)));
      first = false;
      page.node.addAnnot(ctx.register(annot));
    }
  }
  if (notes.some((n) => n.text.trim())) await addNotes(doc, notes);
  // Uncompressed objects keep the /PRReader mark findable with a plain byte search.
  return doc.save({ useObjectStreams: false });
}

// Take the reader's annotations back out of a saved file: returns their data
// (to edit again) and the PDF without them (to display and re-save from).
// Annotations from saves before v2.1 carry no /PRData; they are rebuilt from
// the annotation itself (NM id, Rect/QuadPoints, colour, text). Returns null
// when the file has none of the reader's annotations.
export async function extractOwn(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const highlights = new Map(), legacyHl = new Map(), notes = new Map(), legacy = new Set();
  let found = false;
  const drop = (ref) => ref instanceof PDFRef && ctx.delete(ref);
  const nums = (v) => (v instanceof PDFArray ? v.asArray().map((x) => ctx.lookup(x)?.asNumber?.() ?? 0) : []);
  const text = (v) => (v?.decodeText ? v.decodeText() : "");
  doc.getPages().forEach((page, pageIndex) => {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const ref = annots.get(i);
      const dict = ctx.lookup(ref);
      if (!(dict instanceof PDFDict)) continue;
      const name = text(dict.lookup(PDFName.of("NM")));
      const kind = name.match(/^pr(hl|note)-([^-]+)/);
      if (!kind) continue;
      found = true;
      const ap = dict.lookup(PDFName.of("AP"));
      const n = ap instanceof PDFDict ? ap.get(PDFName.of("N")) : null;
      const res = n instanceof PDFRef ? ctx.lookup(n)?.dict?.lookup(PDFName.of("Resources")) : null;
      const sub = (d, k) => (d instanceof PDFDict ? d.lookup(PDFName.of(k)) : null);
      let item = null;
      try { item = JSON.parse(text(dict.lookup(PDFName.of(DATA))) || "null"); } catch {}
      if (kind[1] === "note") {
        if (!item) (item = legacyNote(kind[2], pageIndex, dict, nums, text, sub(sub(sub(res, "ExtGState"), "GS0"), "ca"))), legacy.add(kind[2]);
        if (item) notes.set(item.id, item);
      } else if (item) {
        highlights.set(item.id, item);
      } else {
        // Pre-2.1 highlight: one annotation per page, NM "prhl-<id>-<page>".
        const q = nums(dict.lookup(PDFName.of("QuadPoints")));
        const rects = [];
        for (let k = 0; k + 7 < q.length; k += 8) rects.push([q[k + 4], q[k + 5], q[k + 2], q[k + 3]].map((v) => +v.toFixed(2)));
        // (Also the 2nd+ pages of a 2.1 highlight, whose data sits on its first page.)
        const h = legacyHl.get(kind[2]) || { id: kind[2], color: nearest(RGB, nums(dict.lookup(PDFName.of("C")))), text: "", parts: [] };
        h.parts.push({ page: pageIndex, rects });
        h.text ||= text(dict.lookup(PDFName.of("Contents")));
        legacyHl.set(h.id, h);
      }
      // Remove the annotation with its drawing and fonts, so files don't grow with each save.
      const fonts = sub(res, "Font");
      if (fonts instanceof PDFDict) for (const [, v] of fonts.entries()) drop(v);
      drop(n);
      annots.remove(i);
      drop(ref);
    }
  });
  let deleted = [];
  try { deleted = JSON.parse(text(doc.catalog.lookup(PDFName.of(DELETED))) || "[]"); } catch {}
  if (!found && !doc.catalog.has(PDFName.of(MARK))) return null;
  doc.catalog.delete(PDFName.of(MARK));
  doc.catalog.delete(PDFName.of(DELETED));
  for (const h of legacyHl.values()) {
    if (highlights.has(h.id)) continue;
    h.parts.sort((a, b) => a.page - b.page);
    highlights.set(h.id, h);
    legacy.add(h.id);
  }
  return { bytes: await doc.save({ useObjectStreams: false }), highlights: [...highlights.values()], notes: [...notes.values()], deleted, legacy };
}

function nearest(table, c) {
  const want = c.map((v) => v * 255);
  let best = Object.keys(table)[0], bestD = Infinity;
  for (const [k, v] of Object.entries(table)) {
    const d = v.reduce((s, x, i) => s + (x - (want[i] ?? 0)) ** 2, 0);
    if (d < bestD) (best = k), (bestD = d);
  }
  return best;
}

function legacyNote(id, page, dict, nums, text, ca) {
  const r = nums(dict.lookup(PDFName.of("Rect")));
  if (r.length < 4) return null;
  const da = text(dict.lookup(PDFName.of("DA")));
  const m = da.match(/\/(\w+)\s+([\d.]+)\s+Tf\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/);
  return {
    id, page,
    x: Math.min(r[0], r[2]), y: Math.max(r[1], r[3]), width: Math.abs(r[2] - r[0]),
    size: m ? +m[2] : 11,
    bold: m ? m[1] === "HeBo" : false,
    color: m ? nearest(NOTE_COLORS, [+m[3], +m[4], +m[5]]) : "black",
    opacity: typeof ca?.asNumber === "function" ? ca.asNumber() : 1,
    text: text(dict.lookup(PDFName.of("Contents"))),
  };
}

async function addNotes(doc, notes) {
  const ctx = doc.context;
  const pages = doc.getPages();
  const fonts = { false: await doc.embedFont(StandardFonts.Helvetica), true: await doc.embedFont(StandardFonts.HelveticaBold) };
  const fontNames = { false: "Helv", true: "HeBo" };

  for (const n of notes) {
    const page = pages[n.page];
    if (!page || !n.text.trim()) continue;
    const font = fonts[n.bold];
    // The standard fonts only cover Latin-1; anything else becomes "?" in the drawing (Contents keeps the real text).
    const charset = new Set(font.getCharacterSet());
    const safe = [...n.text].map((ch) => (ch === "\n" || charset.has(ch.codePointAt(0)) ? ch : "?")).join("");

    const s = n.size, w = n.width;
    const lines = wrapText(safe, w - 2 * PAD_X * s, (t) => font.widthOfTextAtSize(t, s));
    const h = lines.length * LINE * s + 2 * PAD_Y * s;
    const f = (v) => +v.toFixed(2);
    const text = lines
      .map((line, i) => {
        const baseline = h - PAD_Y * s - i * LINE * s - 0.97 * s; // same baseline as the browser's line box
        return line ? `1 0 0 1 ${f(PAD_X * s)} ${f(baseline)} Tm ${font.encodeText(line).toString()} Tj` : "";
      })
      .join(" ");
    const name = fontNames[n.bold];
    const a = n.opacity ?? 1;
    const ap = ctx.flateStream(
      (a > 0 ? `q /GS0 gs ${unit(NOTE_BG)} rg 0 0 ${f(w)} ${f(h)} re f ${unit(NOTE_BORDER)} RG 0.75 w 0.375 0.375 ${f(w - 0.75)} ${f(h - 0.75)} re S Q ` : "") +
        `BT /${name} ${s} Tf ${unit(NOTE_COLORS[n.color])} rg ${text} ET`,
      {
        Type: "XObject",
        Subtype: "Form",
        FormType: 1,
        BBox: [0, 0, f(w), f(h)],
        // GS0 fades only the background and border; the text is drawn after Q at full strength.
        Resources: { Font: { [name]: font.ref }, ExtGState: { GS0: { Type: "ExtGState", ca: a, CA: a } } },
      }
    );
    const annot = ctx.obj({
      Type: "Annot",
      Subtype: "FreeText",
      Rect: [f(n.x), f(n.y - h), f(n.x + w), f(n.y)],
      Contents: PDFHexString.fromText(n.text),
      DA: PDFString.of(`/${name} ${s} Tf ${unit(NOTE_COLORS[n.color])} rg`),
      C: NOTE_BG.map((v) => +(v / 255).toFixed(3)),
      BS: { W: 0.75 },
      F: 4,
      NM: PDFString.of(`prnote-${n.id}`),
      M: PDFString.of(pdfDate()),
      AP: { N: ctx.register(ap) },
      [DATA]: PDFHexString.fromText(JSON.stringify(n)),
    });
    page.node.addAnnot(ctx.register(annot));
  }
}
