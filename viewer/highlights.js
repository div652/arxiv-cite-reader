import { el, pageLayer, pdfRectToBox, placeBox, clientRectToPdf, renderedViews, toViewportRect, spanRangeRects } from "./util.js";

export const COLORS = ["yellow", "green", "blue", "pink", "red"];
export const RGB = {
  yellow: [255, 235, 59],
  green: [129, 230, 123],
  blue: [110, 200, 255],
  pink: [255, 140, 200],
  red: [255, 110, 110],
};

// A highlight: { id, color, text, parts: [{ page, rects: [[x1,y1,x2,y2], ...] }] }
// Rects are in PDF user space, so they survive zoom and rotation and can be
// written straight into the PDF as /Highlight annotations on save.
export class Highlighter {
  constructor({ pdfViewer, container, storageKey }) {
    this.pdfViewer = pdfViewer;
    this.container = container;
    this.storageKey = storageKey;
    this.items = [];
    this.mode = "none"; // "highlight" | "erase"
    this.color = "yellow";
    this.popup = el("div");
    this.popup.id = "selPopup";
    this.popup.hidden = true;
    container.append(this.popup);
    this.popup.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection
    container.addEventListener("mouseup", (e) => this.#onMouseUp(e));
    chrome.storage.local.get("pdfHlColor").then(({ pdfHlColor }) => pdfHlColor && (this.color = pdfHlColor));
  }

  async load() {
    this.items = (await chrome.storage.local.get(this.storageKey))[this.storageKey] || [];
  }
  #save() {
    this.version = (this.version || 0) + 1; // lets cached renders (link previews) know to redraw
    if (this.items.length) chrome.storage.local.set({ [this.storageKey]: this.items });
    else chrome.storage.local.remove(this.storageKey);
    this.onChange?.();
  }
  // Take the highlights stored in the PDF file itself (before anything is drawn).
  replace(items) {
    this.items = items;
    this.#save();
  }
  setColor(c) {
    this.color = c;
    chrome.storage.local.set({ pdfHlColor: c });
  }

  // ---------- Rendering ----------

  renderPage(view) {
    const layer = pageLayer(view, "hl");
    layer.replaceChildren();
    for (const h of this.items) {
      for (const part of h.parts) {
        if (part.page !== view.id - 1) continue;
        for (const r of part.rects) {
          const d = el("div", `hl-${h.color}`);
          d.dataset.id = h.id;
          placeBox(d, pdfRectToBox(view, r));
          layer.append(d);
        }
      }
    }
  }
  #renderPages(pages) {
    for (const v of renderedViews(this.pdfViewer)) if (pages.has(v.id - 1)) this.renderPage(v);
  }

  paintOnCanvas(ctx, viewport, pageIndex) {
    ctx.save();
    ctx.globalCompositeOperation = "multiply";
    for (const h of this.items) {
      ctx.fillStyle = `rgb(${RGB[h.color].join(",")})`;
      for (const part of h.parts) {
        if (part.page !== pageIndex) continue;
        for (const r of part.rects) {
          const [a, b, c, d] = toViewportRect(viewport, r);
          ctx.fillRect(Math.min(a, c), Math.min(b, d), Math.abs(c - a), Math.abs(d - b));
        }
      }
    }
    ctx.restore();
  }

  // ---------- Creating from the text selection ----------

  #fromSelection() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const parts = [];
    for (let i = 0; i < this.pdfViewer.pagesCount; i++) {
      const view = this.pdfViewer.getPageView(i);
      const tl = view?.textLayer?.div;
      if (!tl?.isConnected || !range.intersectsNode(tl)) continue;
      const rects = [];
      for (const span of view._textHighlighter.textDivs) {
        const node = span.firstChild;
        if (node?.nodeType !== Node.TEXT_NODE || !range.intersectsNode(span)) continue;
        const r = document.createRange();
        r.selectNodeContents(node);
        if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
        if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
        if (!r.toString().trim()) continue;
        for (const cr of spanRangeRects(span, r)) rects.push(clientRectToPdf(view, cr));
      }
      if (rects.length) parts.push({ page: i, rects: mergeLines(rects) });
    }
    return parts.length ? { parts, text: sel.toString().replace(/\s+/g, " ").trim() } : null;
  }

  addFromSelection(color = this.color) {
    const got = this.#fromSelection();
    if (!got) return;
    const h = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), color, ...got };
    this.items.push(h);
    this.#save();
    this.#renderPages(new Set(h.parts.map((p) => p.page)));
    getSelection().removeAllRanges();
    this.hidePopup();
  }

  remove(id) {
    const h = this.items.find((x) => x.id === id);
    if (!h) return;
    this.items = this.items.filter((x) => x !== h);
    this.#save();
    this.#renderPages(new Set(h.parts.map((p) => p.page)));
  }

  recolor(id, color) {
    const h = this.items.find((x) => x.id === id);
    if (!h) return;
    h.color = color;
    this.#save();
    this.#renderPages(new Set(h.parts.map((p) => p.page)));
  }

  hitTest(x, y) {
    for (const d of this.container.querySelectorAll(".pr-hl-layer > div")) {
      const r = d.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return d.dataset.id;
    }
    return null;
  }

  // ---------- Popups ----------

  hidePopup() {
    this.popup.hidden = true;
    for (const d of this.container.querySelectorAll(".pr-hl-layer > .selected")) d.classList.remove("selected");
  }

  #showPopup(clientRect, buttons) {
    this.popup.replaceChildren(...buttons);
    this.popup.hidden = false;
    const c = this.container.getBoundingClientRect();
    const w = this.popup.offsetWidth, h = this.popup.offsetHeight;
    let top = clientRect.top - c.top + this.container.scrollTop - h - 8;
    if (clientRect.top - h - 8 < c.top) top = clientRect.bottom - c.top + this.container.scrollTop + 8;
    const left = clientRect.left + clientRect.width / 2 - c.left + this.container.scrollLeft - w / 2;
    this.popup.style.top = `${top}px`;
    this.popup.style.left = `${Math.max(4, left)}px`;
  }

  #swatches(current, onPick) {
    return COLORS.map((c) => {
      const b = el("button", `swatch hl-${c}${c === current ? " current" : ""}`);
      b.title = `Highlight ${c}`;
      b.onclick = () => onPick(c);
      return b;
    });
  }

  #iconButton(icon, label, onClick) {
    const b = el("button", "pop-btn");
    b.innerHTML = `<svg><use href="#i-${icon}"/></svg>`;
    b.append(label);
    b.onclick = onClick;
    return b;
  }

  #onMouseUp(e) {
    if (e.button !== 0 || this.popup.contains(e.target) || e.target.closest(".pr-card, .pr-note")) return;
    setTimeout(() => {
      const sel = getSelection();
      if (!sel.isCollapsed && sel.rangeCount && this.container.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        if (this.mode === "highlight") return this.addFromSelection();
        const rects = sel.getRangeAt(0).getClientRects();
        const anchor = rects[0] || sel.getRangeAt(0).getBoundingClientRect();
        const copy = this.#iconButton("copy", "Copy", () => {
          navigator.clipboard.writeText(sel.toString());
          this.hidePopup();
        });
        return this.#showPopup(anchor, [...this.#swatches(null, (c) => this.addFromSelection(c)), el("span", "pop-sep"), copy]);
      }

      const id = this.hitTest(e.clientX, e.clientY);
      this.hidePopup();
      if (!id || e.target.closest(".linkAnnotation")) return;
      if (this.mode === "erase") return this.remove(id);
      const h = this.items.find((x) => x.id === id);
      const divs = [...this.container.querySelectorAll(`.pr-hl-layer > [data-id="${id}"]`)];
      divs.forEach((d) => d.classList.add("selected"));
      const copy = this.#iconButton("copy", "Copy", () => {
        navigator.clipboard.writeText(h.text);
        this.hidePopup();
      });
      const del = this.#iconButton("erase", "Remove", () => {
        this.remove(id);
        this.hidePopup();
      });
      const pick = (c) => {
        this.recolor(id, c);
        this.hidePopup();
      };
      this.#showPopup(divs[0].getBoundingClientRect(), [...this.#swatches(h.color, pick), el("span", "pop-sep"), copy, del]);
    });
  }
}

// Merge per-span rects into one rect per line segment.
function mergeLines(rects) {
  const height = (r) => r[3] - r[1];
  const sameLine = (a, b) => Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 0.5 * Math.min(height(a), height(b));
  const lines = [];
  for (const r of rects) {
    const line = lines.find((l) => sameLine(l[0], r));
    line ? line.push(r) : lines.push([r]);
  }
  const out = [];
  for (const line of lines) {
    line.sort((a, b) => a[0] - b[0]);
    let cur = [...line[0]];
    for (const r of line.slice(1)) {
      if (r[0] - cur[2] < 1.2 * Math.min(height(r), height(cur))) {
        cur = [Math.min(cur[0], r[0]), Math.min(cur[1], r[1]), Math.max(cur[2], r[2]), Math.max(cur[3], r[3])];
      } else {
        out.push(cur);
        cur = [...r];
      }
    }
    out.push(cur);
  }
  return out.map((r) => r.map((v) => Math.round(v * 100) / 100));
}
