export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// The browser whose built-in PDF viewer we hand off to ("Open in … PDF viewer").
export const BROWSER = /\bEdg\//.test(navigator.userAgent) ? "Edge" : "Chrome";

export const send = (msg) => chrome.runtime.sendMessage(msg);

let toastTimer;
export function toast(msg, ms = 2500) {
  let t = $("#toast");
  if (!t) {
    t = el("div");
    t.id = "toast";
    document.body.append(t);
  }
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

export const readerUrl = (pdfUrl) => `${chrome.runtime.getURL("viewer/viewer.html")}?file=${encodeURIComponent(pdfUrl)}`;

// ---------- Per-page overlay layers ----------
// PDF.js wipes unknown children of a page div when it re-renders, so callers
// re-create their layer on every "pagerendered".

export function pageLayer(view, name) {
  const div = view.div;
  let layer = div.querySelector(`:scope > .pr-${name}-layer`);
  if (!layer) {
    layer = el("div", `pr-layer pr-${name}-layer`);
    if (name === "chip") div.append(layer);
    else {
      // Under the text layer so text stays selectable.
      const cw = div.querySelector(":scope > .canvasWrapper");
      cw ? cw.after(layer) : div.prepend(layer);
    }
  }
  return layer;
}

// PDF user-space rect -> viewport rect [x1, y1, x2, y2] (corners, unordered).
export function toViewportRect(vp, [x1, y1, x2, y2]) {
  return [...vp.convertToViewportPoint(x1, y1), ...vp.convertToViewportPoint(x2, y2)];
}

// PDF user-space rect [x1,y1,x2,y2] -> CSS percentages of the page box.
export function pdfRectToBox(view, rect) {
  const vp = view.viewport;
  const [a, b, c, d] = toViewportRect(vp, rect);
  return {
    left: (100 * Math.min(a, c)) / vp.width,
    top: (100 * Math.min(b, d)) / vp.height,
    width: (100 * Math.abs(c - a)) / vp.width,
    height: (100 * Math.abs(d - b)) / vp.height,
  };
}

export function placeBox(node, box) {
  node.style.left = `${box.left}%`;
  node.style.top = `${box.top}%`;
  node.style.width = `${box.width}%`;
  node.style.height = `${box.height}%`;
}

// Client (screen) point -> PDF user-space point on this page.
export function clientToPdf(view, cx, cy) {
  const div = view.div;
  const r = div.getBoundingClientRect();
  const vp = view.viewport;
  const x = ((cx - r.left - div.clientLeft) * vp.width) / div.clientWidth;
  const y = ((cy - r.top - div.clientTop) * vp.height) / div.clientHeight;
  return vp.convertToPdfPoint(x, y);
}

// Client rect -> PDF rect [minX, minY, maxX, maxY].
export function clientRectToPdf(view, r) {
  const [x1, y1] = clientToPdf(view, r.left, r.top);
  const [x2, y2] = clientToPdf(view, r.right, r.bottom);
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

// All page views that currently have a rendered div.
export function renderedViews(pdfViewer) {
  const out = [];
  for (let i = 0; i < pdfViewer.pagesCount; i++) {
    const v = pdfViewer.getPageView(i);
    if (v?.div && v.renderingState === 3) out.push(v); // RenderingStates.FINISHED
  }
  return out;
}

// ---------- Page text (shared by search and citations) ----------
// Same options PDF.js uses for its text layer, so item i <-> textDivs[i].
const textCache = new Map();
export function pageItems(pdfDoc, pageIndex) {
  if (!textCache.has(pageIndex)) {
    textCache.set(
      pageIndex,
      pdfDoc
        .getPage(pageIndex + 1)
        .then((p) => p.getTextContent({ includeMarkedContent: true, disableNormalization: true }))
        .then((tc) => tc.items.filter((it) => it.str !== undefined))
    );
  }
  return textCache.get(pageIndex);
}

export const norm = (s) => (s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");

// Client rects for part of a text-layer span. Horizontal extent comes from the
// range; vertical extent from the span itself, which PDF.js sizes to the glyphs
// (the range's own line box is taller and sits low).
export function spanRangeRects(span, range) {
  const sr = span.getBoundingClientRect();
  return [...range.getClientRects()]
    .filter((cr) => cr.width > 0.5)
    .map((cr) => ({ left: cr.left, right: cr.right, top: sr.top, bottom: sr.bottom }));
}

// ---------- Internal links ----------

// Internal (non-URL) link annotations of a page: Map annotation id -> annotation.
const linkCache = new Map();
export function pageLinks(pdfDoc, pageIndex) {
  if (!linkCache.has(pageIndex)) {
    linkCache.set(
      pageIndex,
      pdfDoc
        .getPage(pageIndex + 1)
        .then((p) => p.getAnnotations())
        .then((annots) => new Map(annots.filter((a) => a.subtype === "Link" && a.dest != null && !a.url).map((a) => [a.id, a])))
    );
  }
  return linkCache.get(pageIndex);
}

// Named or explicit destination -> { page (0-based), x, y } in PDF space (x/y may be null).
export async function resolveDest(pdfDoc, dest) {
  const explicit = typeof dest === "string" ? await pdfDoc.getDestination(dest).catch(() => null) : dest;
  if (!Array.isArray(explicit)) return null;
  const ref = explicit[0];
  const page =
    ref && typeof ref === "object" ? await pdfDoc.getPageIndex(ref).catch(() => null) : Number.isInteger(ref) ? ref : null;
  if (page == null) return null;
  const mode = explicit[1]?.name;
  let x = null, y = null;
  if (mode === "XYZ") [x, y] = [explicit[2], explicit[3]];
  else if (mode === "FitH" || mode === "FitBH") y = explicit[2];
  else if (mode === "FitR") [x, y] = [explicit[2], explicit[5]];
  return { page, x, y };
}
