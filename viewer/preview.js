import { el, pageLinks, resolveDest } from "./util.js";

const WIDTH = 620; // preview width in CSS px
const SHOWN = 0.78; // fraction of the page width that fits it (side margins scroll out of view)
const HEIGHT = 380;
const MAX_CACHED_PAGES = 8;

// hyperref destination names -> a readable label, e.g. "figure.3" -> "Figure".
const KINDS = [
  [/^(sub)*figure\b/i, "Figure"],
  [/^(sub)*table\b/i, "Table"],
  [/^equation\b|^AMS\b/i, "Equation"],
  [/^algorithm|^ALC@/i, "Algorithm"],
  [/^appendix\b/i, "Appendix"],
  [/^(sub)*section\b|^chapter\b|^paragraph\b/i, "Section"],
  [/^(theorem|lemma|definition|corollary|proposition|remark|example)/i, "$&"],
  [/^Item\b/i, "List item"],
  [/^page\b/i, "Page"],
];

// Hover any internal link that isn't a citation (figure, table, section, equation, ...)
// to see that spot of the document in a small scrollable window.
export class LinkPreview {
  constructor({ pdfDoc, pdfViewer, linkService, container, highlighter, notes, isCitation }) {
    Object.assign(this, { pdfDoc, pdfViewer, linkService, container, highlighter, notes, isCitation });
    this.cache = new Map(); // "page:rotation:highlightVersion" -> Promise<{ canvas, vp }>
    this.token = 0;

    this.box = el("div", "pr-preview");
    this.box.hidden = true;
    this.label = el("span", "pr-preview-label");
    const go = el("button", "pr-btn", "Go there");
    go.onclick = () => this.#go();
    const head = el("div", "pr-preview-head");
    head.append(this.label, go);
    this.body = el("div", "pr-preview-body");
    this.body.style.height = `${HEIGHT}px`;
    this.body.onclick = () => this.#go();
    this.box.append(head, this.body);
    document.body.append(this.box);
    this.#bindEvents();
  }

  #bindEvents() {
    let showTimer, hideTimer;
    this.container.addEventListener("mouseover", async (e) => {
      const sec = e.target.closest?.(".annotationLayer section[data-annotation-id]");
      if (!sec) return;
      const link = await this.#linkFor(sec);
      if (!link) return;
      clearTimeout(hideTimer);
      if (this.anchor === sec && !this.box.hidden) return;
      clearTimeout(showTimer);
      showTimer = setTimeout(() => this.#show(sec, link), 300);
    });
    this.container.addEventListener("mouseout", (e) => {
      if (!e.target.closest?.(".annotationLayer section[data-annotation-id]")) return;
      clearTimeout(showTimer);
      hideTimer = setTimeout(() => this.hide(), 300);
    });
    this.box.addEventListener("mouseenter", () => clearTimeout(hideTimer));
    this.box.addEventListener("mouseleave", () => (hideTimer = setTimeout(() => this.hide(), 300)));
    this.container.addEventListener("scroll", () => this.hide(), { passive: true });
  }

  async #linkFor(sec) {
    const id = sec.dataset.annotationId;
    if (this.isCitation(id)) return null;
    const pageNum = Number(sec.closest(".page")?.dataset.pageNumber);
    if (!pageNum) return null;
    return (await pageLinks(this.pdfDoc, pageNum - 1)).get(id) || null;
  }

  hide() {
    this.token++;
    this.box.hidden = true;
    this.anchor = this.link = null;
  }

  #go() {
    const dest = this.link?.dest;
    this.hide();
    if (dest) this.linkService.goToDestination(dest);
  }

  // Render a whole page fitted to the preview width (cached; a few pages at most).
  #render(page) {
    const rotation = this.pdfViewer.pagesRotation;
    const key = `${page}:${rotation}:${this.highlighter.version || 0}:${this.notes.version}`;
    if (!this.cache.has(key)) {
      this.cache.set(
        key,
        (async () => {
          const pg = await this.pdfDoc.getPage(page + 1);
          const rot = (pg.rotate + rotation) % 360;
          const vp = pg.getViewport({ scale: WIDTH / (SHOWN * pg.getViewport({ scale: 1, rotation: rot }).width), rotation: rot });
          const dpr = Math.max(1, devicePixelRatio || 1) * 1.5; // a little extra so small text stays sharp
          const canvas = el("canvas");
          canvas.width = Math.ceil(vp.width * dpr);
          canvas.height = Math.ceil(vp.height * dpr);
          canvas.style.width = `${vp.width}px`;
          canvas.style.height = `${vp.height}px`;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pg.render({ canvasContext: ctx, canvas, viewport: vp, transform: [dpr, 0, 0, dpr, 0, 0] }).promise;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          this.highlighter.paintOnCanvas(ctx, vp, page);
          this.notes.paintOnCanvas(ctx, vp, page);
          return { canvas, vp };
        })()
      );
      if (this.cache.size > MAX_CACHED_PAGES) this.cache.delete(this.cache.keys().next().value);
    }
    return this.cache.get(key);
  }

  async #show(sec, link) {
    const token = ++this.token;
    const target = await resolveDest(this.pdfDoc, link.dest);
    if (!target || token !== this.token || !sec.isConnected) return;

    const kind = typeof link.dest === "string" ? KINDS.find(([re]) => re.test(link.dest)) : null;
    const name = kind ? (kind[1] === "$&" ? link.dest.match(kind[0])[0].replace(/^./, (c) => c.toUpperCase()) : kind[1]) : null;
    this.label.textContent = `${name ? `${name} · ` : ""}Page ${target.page + 1}`;
    this.body.replaceChildren(el("div", "pr-preview-loading", "Rendering…"));
    this.anchor = sec;
    this.link = link;
    this.#place(sec);

    const { canvas, vp } = await this.#render(target.page);
    if (token !== this.token) return;
    const [, markY] = vp.convertToViewportPoint(target.x ?? 0, target.y ?? vp.viewBox[3]);
    const mark = el("div", "pr-preview-mark");
    mark.style.top = `${markY}px`;
    mark.style.width = `${vp.width}px`;
    this.body.replaceChildren(canvas, mark);
    this.body.scrollTop = Math.max(0, markY - 30);
    this.body.scrollLeft = (vp.width - this.body.clientWidth) / 2;
  }

  #place(sec) {
    this.box.hidden = false;
    const r = sec.getBoundingClientRect();
    const w = this.box.offsetWidth, h = this.box.offsetHeight;
    const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8);
    const below = r.bottom + 8 + h < innerHeight || r.top - h - 8 < 48;
    this.box.style.left = `${left}px`;
    this.box.style.top = `${below ? r.bottom + 8 : r.top - h - 8}px`;
  }
}
