import { PDFDocument, PDFHexString, PDFString, StandardFonts } from "../vendor/pdf-lib.esm.min.js";
import { RGB } from "./highlights.js";
import { NOTE_COLORS, NOTE_BG, NOTE_BORDER, PAD_X, PAD_Y, LINE, wrapText } from "./notes.js";

const pdfDate = (d = new Date()) => `D:${d.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;

const unit = (c) => c.map((v) => +(v / 255).toFixed(3)).join(" ");

// Write highlights into the PDF as standard /Highlight annotations (what Edge
// and Acrobat produce), each with a multiply-blended appearance stream, and
// text boxes as /FreeText annotations drawn as sticky notes.
export async function savePdf(bytes, items, notes = []) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();

  for (const h of items) {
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
      page.node.addAnnot(ctx.register(annot));
    }
  }
  if (notes.some((n) => n.text.trim())) await addNotes(doc, notes);
  return doc.save();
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
    });
    page.node.addAnnot(ctx.register(annot));
  }
}
