import { el, pageLayer, clientToPdf } from "./util.js";

// A note: { id, page, x, y, width, size, color, bold, opacity, text }
// opacity (0-1) fades only the sticky background and border, never the text.
// x/y = top-left corner and width/size in PDF points, so notes keep their
// place at any zoom and can be written into the PDF as FreeText annotations.

export const NOTE_COLORS = { black: [27, 27, 27], red: [196, 43, 28], blue: [15, 108, 189], green: [16, 124, 16] };
export const NOTE_BG = [255, 247, 194];
export const NOTE_BORDER = [224, 195, 74];
// Box metrics in em (multiples of the font size); the CSS, print and PDF export all use these.
export const PAD_X = 0.5, PAD_Y = 0.35, LINE = 1.25;
const FONT = "Arial, Helvetica, sans-serif";
const MIN_SIZE = 6, MAX_SIZE = 48;

const rgb = (c) => `rgb(${c.join(",")})`;
const rgba = (c, a) => `rgba(${c.join(",")},${a})`;

function paintBackground(box, n) {
  if (!box) return;
  const a = n.opacity ?? 1;
  box.style.background = rgba(NOTE_BG, a);
  box.style.borderColor = rgba(NOTE_BORDER, a);
  box.style.boxShadow = a ? `0 1px 3px rgba(0,0,0,${0.12 * a})` : "none";
}

// Greedy word wrap; measure(s) returns the width of s in the same units as maxWidth.
export function wrapText(text, maxWidth, measure) {
  const lines = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const next = line + word;
      if (!line || measure(next.trimEnd()) <= maxWidth) {
        line = next;
        continue;
      }
      lines.push(line.trimEnd());
      line = word.trimStart();
      // A single word wider than the box: break it by characters.
      while (line.length > 1 && measure(line) > maxWidth) {
        let i = line.length - 1;
        while (i > 1 && measure(line.slice(0, i)) > maxWidth) i--;
        lines.push(line.slice(0, i));
        line = line.slice(i);
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

export class Notes {
  constructor({ pdfViewer, container, storageKey, onPlaced }) {
    Object.assign(this, { pdfViewer, container, storageKey, onPlaced });
    this.items = [];
    this.version = 0;
    this.active = false; // "Add text" mode
    this.selectedId = null;
    this.defaults = { width: 180, size: 11, color: "black", bold: false, opacity: 1 };
    chrome.storage.local.get("pdfNoteDefaults").then(({ pdfNoteDefaults }) => Object.assign(this.defaults, pdfNoteDefaults));
    this.#bindEvents();
  }

  async load() {
    this.items = (await chrome.storage.local.get(this.storageKey))[this.storageKey] || [];
  }

  #save(now = false) {
    this.version++;
    clearTimeout(this.saveTimer);
    const write = () => {
      const keep = this.items.filter((n) => n.text.trim());
      if (keep.length) chrome.storage.local.set({ [this.storageKey]: keep });
      else chrome.storage.local.remove(this.storageKey);
    };
    now ? write() : (this.saveTimer = setTimeout(write, 300));
    this.onChange?.();
  }
  // Take the text boxes stored in the PDF file itself (before anything is drawn).
  replace(items) {
    this.items = items;
    this.#save(true);
  }

  #find(id) {
    return this.items.find((n) => n.id === id);
  }
  #view(n) {
    return this.pdfViewer.getPageView(n.page);
  }
  #box(id) {
    return this.container.querySelector(`.pr-note[data-id="${id}"]`);
  }

  // ---------- Rendering ----------

  renderPage(view) {
    const layer = pageLayer(view, "note");
    layer.replaceChildren();
    for (const n of this.items) if (n.page === view.id - 1) layer.append(this.#build(view, n));
  }

  #renderNote(n) {
    const view = this.#view(n);
    if (view?.div && view.renderingState === 3) this.renderPage(view);
  }

  #build(view, n) {
    const vp = view.viewport;
    const box = el("div", "pr-note");
    box.dataset.id = n.id;
    this.#place(box, view, n);
    box.style.fontSize = `${n.size * vp.scale}px`;
    box.style.color = rgb(NOTE_COLORS[n.color]);
    box.style.fontWeight = n.bold ? "700" : "400";
    paintBackground(box, n);

    const text = el("div", "pr-note-text");
    text.contentEditable = "plaintext-only";
    text.spellcheck = false;
    text.textContent = n.text;
    text.addEventListener("input", () => {
      n.text = text.innerText.replace(/\n$/, "");
      this.#save();
    });
    text.addEventListener("focus", () => this.select(n.id));
    box.append(text, el("div", "pr-note-resize"), this.#bar(n));
    if (n.id === this.selectedId) box.classList.add("selected");
    return box;
  }

  #place(box, view, n) {
    const vp = view.viewport;
    const [x, y] = vp.convertToViewportPoint(n.x, n.y);
    box.style.left = `${(100 * x) / vp.width}%`;
    box.style.top = `${(100 * y) / vp.height}%`;
    box.style.width = `${(100 * n.width * vp.scale) / vp.width}%`;
  }

  // Formatting bar shown above the selected note.
  #bar(n) {
    const bar = el("div", "pr-note-bar");
    const btn = (label, title, onClick, cls = "") => {
      const b = el("button", `pr-nb ${cls}`, label);
      b.title = title;
      b.onclick = onClick;
      return b;
    };
    const sizeLabel = el("span", "pr-nb-size", `${n.size} pt`);
    const setSize = (d) => {
      n.size = Math.min(MAX_SIZE, Math.max(MIN_SIZE, n.size + d));
      this.#remember({ size: n.size });
      this.#update(n);
    };
    bar.append(
      btn("A−", "Smaller text", () => setSize(-1), "pr-nb-small"),
      sizeLabel,
      btn("A+", "Larger text", () => setSize(1)),
      el("span", "pr-nb-sep")
    );
    for (const [name, c] of Object.entries(NOTE_COLORS)) {
      const b = btn("", `Text colour: ${name}`, () => {
        n.color = name;
        this.#remember({ color: name });
        this.#update(n);
      }, `pr-nb-color${n.color === name ? " current" : ""}`);
      b.style.background = rgb(c);
      bar.append(b);
    }
    bar.append(
      el("span", "pr-nb-sep"),
      btn("B", "Bold", () => {
        n.bold = !n.bold;
        this.#remember({ bold: n.bold });
        this.#update(n);
      }, `pr-nb-bold${n.bold ? " on" : ""}`),
      el("span", "pr-nb-sep")
    );

    // Background opacity: updates the box live (no re-render, so the slider keeps the drag).
    const pct = el("span", "pr-nb-pct", `${Math.round((n.opacity ?? 1) * 100)}%`);
    const slider = el("input", "pr-nb-opacity");
    Object.assign(slider, { type: "range", min: 0, max: 100, step: 5, value: Math.round((n.opacity ?? 1) * 100) });
    slider.title = "Background opacity";
    slider.addEventListener("input", () => {
      n.opacity = slider.value / 100;
      pct.textContent = `${slider.value}%`;
      paintBackground(this.#box(n.id), n);
      this.#save();
    });
    slider.addEventListener("change", () => {
      this.#remember({ opacity: n.opacity });
      placeCaretAtEnd(this.#box(n.id)?.querySelector(".pr-note-text")); // back to typing
    });
    const fade = el("span", "pr-nb-fade");
    fade.title = "Background opacity";
    bar.append(fade, slider, pct, el("span", "pr-nb-sep"), btn("🗑", "Delete text box", () => this.remove(n.id), "pr-nb-del"));

    // Clicking the bar must not take focus away from the text (the slider still needs its drag).
    bar.addEventListener("mousedown", (e) => e.target !== slider && e.preventDefault());
    return bar;
  }

  #remember(change) {
    Object.assign(this.defaults, change);
    chrome.storage.local.set({ pdfNoteDefaults: this.defaults });
  }

  // Re-render one note, keeping the caret if it was being edited.
  #update(n) {
    const editing = document.activeElement?.closest?.(`.pr-note[data-id="${n.id}"]`);
    this.#save();
    this.#renderNote(n);
    if (editing) placeCaretAtEnd(this.#box(n.id)?.querySelector(".pr-note-text"));
  }

  // ---------- Selection ----------

  select(id) {
    if (this.selectedId === id) return;
    this.deselect();
    this.selectedId = id;
    this.#box(id)?.classList.add("selected");
  }

  deselect() {
    const n = this.#find(this.selectedId);
    this.selectedId = null;
    for (const b of this.container.querySelectorAll(".pr-note.selected")) b.classList.remove("selected");
    if (n && !n.text.trim()) this.remove(n.id); // an empty box disappears when you leave it
  }

  remove(id) {
    const n = this.#find(id);
    if (!n) return;
    this.items = this.items.filter((x) => x !== n);
    if (this.selectedId === id) this.selectedId = null;
    this.#save(true);
    this.#box(id)?.remove();
  }

  // ---------- Create / move / resize ----------

  #create(e) {
    const pageDiv = e.target.closest(".page");
    if (!pageDiv) return;
    const view = this.pdfViewer.getPageView(Number(pageDiv.dataset.pageNumber) - 1);
    let [x, y] = clientToPdf(view, e.clientX, e.clientY);
    const d = this.defaults;
    // Keep a new box inside the page: shrink it near the right edge, never below 60pt.
    const right = view.pdfPage.view[2] - 6;
    x = Math.min(x, right - 60);
    const width = Math.max(60, Math.min(d.width, right - x));
    const n = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), page: view.id - 1, x, y, text: "", ...d, width };
    this.items.push(n);
    this.renderPage(view);
    this.onPlaced?.();
    const text = this.#box(n.id).querySelector(".pr-note-text");
    setTimeout(() => text.focus());
  }

  #drag(e, n, kind) {
    const box = this.#box(n.id);
    const view = this.#view(n);
    const scale = view.viewport.scale;
    const start = { x: e.clientX, y: e.clientY, rect: box.getBoundingClientRect(), width: n.width };
    box.classList.add(kind === "move" ? "moving" : "resizing");
    const onMove = (ev) => {
      const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
      if (kind === "move") [n.x, n.y] = clientToPdf(view, start.rect.left + dx, start.rect.top + dy);
      else n.width = Math.max(40, start.width + dx / scale);
      this.#place(box, view, n);
    };
    const onUp = () => {
      removeEventListener("mousemove", onMove);
      removeEventListener("mouseup", onUp);
      box.classList.remove("moving", "resizing");
      this.#save(true);
      if (kind === "resize") this.#remember({ width: n.width });
    };
    addEventListener("mousemove", onMove);
    addEventListener("mouseup", onUp);
  }

  #bindEvents() {
    this.container.addEventListener(
      "mousedown",
      (e) => {
        if (e.button !== 0) return;
        const box = e.target.closest?.(".pr-note");
        if (!box) {
          if (this.active && e.target.closest?.(".page")) {
            e.preventDefault();
            e.stopPropagation();
            this.#create(e);
          } else this.deselect();
          return;
        }
        const n = this.#find(box.dataset.id);
        if (!n || e.target.closest(".pr-note-bar")) return;
        this.select(n.id);
        if (e.target.closest(".pr-note-resize")) {
          e.preventDefault();
          this.#drag(e, n, "resize");
        } else if (e.target === box) {
          // The box's padding acts as its border: drag it to move the note.
          e.preventDefault();
          this.#drag(e, n, "move");
        }
      },
      true
    );
    document.addEventListener("keydown", (e) => {
      if (!this.selectedId) return;
      const editing = document.activeElement?.closest?.(".pr-note");
      if (e.key === "Escape") {
        document.activeElement?.blur();
        this.deselect();
      } else if (!editing && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        this.remove(this.selectedId);
      }
    });
  }

  // ---------- Print / previews ----------

  paintOnCanvas(ctx, vp, pageIndex) {
    ctx.save();
    for (const n of this.items) {
      if (n.page !== pageIndex || !n.text.trim()) continue;
      const s = n.size * vp.scale;
      const w = n.width * vp.scale;
      const [x, y] = vp.convertToViewportPoint(n.x, n.y);
      ctx.font = `${n.bold ? "bold " : ""}${s}px ${FONT}`;
      const lines = wrapText(n.text, w - 2 * PAD_X * s, (t) => ctx.measureText(t).width);
      const h = lines.length * LINE * s + 2 * PAD_Y * s;
      const a = n.opacity ?? 1;
      ctx.fillStyle = rgba(NOTE_BG, a);
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = rgba(NOTE_BORDER, a);
      ctx.lineWidth = Math.max(1, vp.scale * 0.75);
      ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = rgb(NOTE_COLORS[n.color]);
      ctx.textBaseline = "middle";
      lines.forEach((line, i) => ctx.fillText(line, x + PAD_X * s, y + PAD_Y * s + (i + 0.5) * LINE * s));
    }
    ctx.restore();
  }

  set mode(on) {
    this.active = on;
    document.body.classList.toggle("mode-text", on);
  }
}

function placeCaretAtEnd(node) {
  if (!node) return;
  node.focus();
  const r = document.createRange();
  r.selectNodeContents(node);
  r.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(r);
}

