import { el, send, pageItems, pageLinks, resolveDest, pageLayer, pdfRectToBox, readerUrl, renderedViews } from "./util.js";

const ARXIV_RES = [
  /arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})/i,
  /arxiv(?:\s+preprint)?\s*(?:arxiv)?\s*[:\s]\s*(\d{4}\.\d{4,5})/i,
  /\babs\/(\d{4}\.\d{4,5})/i,
];
const findArxiv = (t) => ARXIV_RES.map((re) => t.match(re)?.[1]).find(Boolean) || null;

const sp = (s) => (s || "").replace(/\s+/g, " ").trim();
const cleanTitle = (t) => sp(t).replace(/,?\s*\(?(1[89]|20)\d{2}[a-z]?\)?\.?$/, "").replace(/[.,\s]+$/, "");

function shortName(title) {
  const t = cleanTitle(title);
  const head = t.match(/^(.{2,60}?)(?::\s|\s[—–-]{1,2}\s)/)?.[1];
  if (head && head.split(" ").length <= 6) return head;
  const w = t.split(" ");
  return w.length <= 7 ? t : w.slice(0, 6).join(" ") + "…";
}

// Best-effort title from a raw reference string, used only as a search query.
function guessTitle(text) {
  const quoted = text.match(/[“"]([^”"]{8,})[”"]/)?.[1];
  if (quoted) return cleanTitle(quoted);
  const t = text.replace(/^\[\d+\]\s*/, "");
  // Split on ". " but not after initials like "J." (needs two lowercase letters/digits before the dot).
  const segs = t.split(/(?<=[a-z0-9)]{2})\.\s+(?=[A-Z0-9“"])/).map(sp).filter(Boolean);
  let i = 1;
  if (/^\(?\d{4}[a-z]?\)?$/.test(segs[1] || "")) i = 2;
  return cleanTitle(segs[i] || segs[0] || t);
}

export class Citations {
  constructor({ pdfDoc, pdfViewer, linkService, container, fileUrl }) {
    Object.assign(this, { pdfDoc, pdfViewer, linkService, container, fileUrl });
    this.links = new Map(); // annotation id -> { id, key, page, rect, dest }
    this.byPage = new Map(); // page index -> [link]
    this.entries = new Map(); // key -> { key, text, arxivId, meta, looked }
    this.resolved = false;

    this.card = el("div", "pr-card");
    this.card.hidden = true;
    document.body.append(this.card);
    this.#bindEvents();
  }

  async init() {
    try {
      await this.#collect();
    } catch (err) {
      console.warn("Citation scan failed", err);
    }
    if (this.entries.size) await this.#resolve();
    this.done = true;
  }

  // ======================= Finding citations =======================

  async #collect() {
    const doc = this.pdfDoc;
    const raw = [];
    for (let p = 0; p < doc.numPages; p++) {
      for (const a of (await pageLinks(doc, p)).values()) raw.push({ id: a.id, page: p, rect: a.rect, dest: a.dest });
    }

    // hyperref names citation targets "cite.<bibkey>"; that is the reliable signal.
    let cites = raw.filter((l) => typeof l.dest === "string" && /^cite\./i.test(l.dest));
    const heuristic = !cites.length;
    if (heuristic) cites = raw;

    const targets = new Map();
    for (const l of cites) {
      const t = await resolveDest(this.pdfDoc, l.dest);
      if (!t) continue;
      l.key = typeof l.dest === "string" ? l.dest : `${t.page}:${Math.round(t.x ?? -1)}:${Math.round(t.y ?? -1)}`;
      if (!targets.has(l.key)) targets.set(l.key, { key: l.key, ...t });
    }

    if (heuristic) {
      // No named destinations: keep links that land after the "References" heading.
      const head = await this.#refsHeading();
      if (!head) return;
      for (const [k, t] of targets) {
        const after = t.page > head.page || (t.page === head.page && (t.y == null || t.y <= head.y + 5 || (t.x ?? 0) > head.x + 100));
        if (!after) targets.delete(k);
      }
    }

    await this.#entryTexts([...targets.values()]);

    for (const l of cites) {
      if (!l.key || !this.entries.has(l.key)) continue;
      this.links.set(l.id, l);
      if (!this.byPage.has(l.page)) this.byPage.set(l.page, []);
      this.byPage.get(l.page).push(l);
    }
  }

  async #refsHeading() {
    for (let p = this.pdfDoc.numPages - 1; p >= 0; p--) {
      const items = await pageItems(this.pdfDoc, p);
      const h = items.find((it) => /^((\d+|[IVX]+)\.?\s*)?(references|bibliography|literature cited|works cited)$/i.test(it.str.trim()));
      if (h) return { page: p, x: h.transform[4], y: h.transform[5] };
    }
    return null;
  }

  // Each reference's text runs from its anchor to the next reference's anchor.
  async #entryTexts(targets) {
    for (const t of targets) {
      const items = await pageItems(this.pdfDoc, t.page);
      t.start = findStart(items, t);
    }
    const sorted = targets.filter((t) => t.start >= 0).sort((a, b) => a.page - b.page || a.start - b.start);
    for (let i = 0; i < sorted.length; i++) {
      const t = sorted[i], next = sorted[i + 1];
      const items = await pageItems(this.pdfDoc, t.page);
      let end = next && next.page === t.page ? next.start : Math.min(items.length, t.start + 150);
      if (end <= t.start) end = Math.min(items.length, t.start + 60);
      const text = sp(
        items
          .slice(t.start, end)
          .map((it) => it.str + (it.hasEOL ? " " : ""))
          .join("")
          .normalize("NFKC")
          .replace(/(\w)- (?=[a-z])/g, "$1")
      ).slice(0, 900);
      if (text.length < 20 || !/\b(1[89]|20)\d{2}/.test(text)) continue; // doesn't look like a reference
      this.entries.set(t.key, { key: t.key, text, arxivId: findArxiv(text), meta: null, looked: false });
    }
  }

  // ======================= Metadata =======================

  async #paperRef() {
    const m = this.fileUrl.match(/arxiv\.org\/(?:pdf|abs)\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})/i);
    if (m) return `arXiv:${m[1]}`;
    const items = await pageItems(this.pdfDoc, 0);
    const p1 = items.map((i) => i.str).join(" ");
    const ax = p1.match(/arXiv:\s*(\d{4}\.\d{4,5})/i);
    if (ax) return `arXiv:${ax[1]}`;
    const doi = p1.match(/\b(10\.\d{4,9}\/[^\s"<>]+?)[.,;)]?(?=\s|$)/);
    if (doi) return `DOI:${doi[1]}`;

    let title = (await this.pdfDoc.getMetadata().catch(() => ({}))).info?.Title?.trim();
    if (!title || title.length < 10 || /untitled|microsoft word|\.(dvi|tex|pdf)$/i.test(title)) {
      // Fall back to the largest text on page 1.
      const size = (it) => Math.hypot(it.transform[2], it.transform[3]);
      const max = Math.max(0, ...items.filter((i) => i.str.trim()).map(size));
      title = sp(items.filter((i) => size(i) > max - 0.5).map((i) => i.str).join(" "));
    }
    return title?.length >= 10 ? await send({ type: "identify", title }) : null;
  }

  async #resolve() {
    const ref = await this.#paperRef().catch(() => null);
    const list = [...this.entries.values()].map(({ key, text, arxivId }) => ({ key, text, arxivId }));
    const map = await send({ type: "resolvePaper", ref, cacheId: ref || this.fileUrl, entries: list }).catch(() => null);
    if (map && !map.error) for (const [k, meta] of Object.entries(map)) this.entries.get(k).meta = meta;
    this.resolved = true;
    this.#renderAll();
    this.#refreshCard();

    // References the paper-level lookup missed: one at a time, politely.
    for (const e of this.entries.values()) {
      if (!e.meta) {
        await this.#lookup(e);
        this.#renderAll();
      }
    }
  }

  async #lookup(e) {
    if (e.looked) return;
    e.looked = true;
    const meta = await send({ type: "lookupRef", text: e.text, title: guessTitle(e.text) }).catch(() => null);
    if (meta && !meta.error) e.meta = meta;
    this.#refreshCard();
  }

  #pdfUrl(e) {
    const ax = e.meta?.arxivId || e.arxivId;
    return ax ? `https://arxiv.org/pdf/${ax}` : e.meta?.pdfUrl || null;
  }
  #webUrl(e) {
    if (e.meta?.doi) return `https://doi.org/${e.meta.doi}`;
    if (e.meta?.s2Id) return `https://www.semanticscholar.org/paper/${e.meta.s2Id}`;
    return null;
  }

  async #open(e) {
    if (!this.#pdfUrl(e) && !e.meta) await this.#lookup(e);
    const pdf = this.#pdfUrl(e);
    const url = pdf
      ? readerUrl(pdf)
      : this.#webUrl(e) || `https://scholar.google.com/scholar?q=${encodeURIComponent(e.meta?.title || guessTitle(e.text))}`;
    send({ type: "openTab", url });
  }

  // ======================= Title tags =======================

  #renderAll() {
    for (const v of renderedViews(this.pdfViewer)) this.renderPage(v);
  }

  renderPage(view) {
    const layer = pageLayer(view, "chip");
    layer.replaceChildren();
    const links = this.byPage.get(view.id - 1);
    if (!links || !this.resolved) return;

    // "Lin et al." and "2025" are often two links to the same reference: one tag for both.
    const sorted = [...links].sort((a, b) => b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]);
    const groups = [];
    for (const l of sorted) {
      const g = groups.find((g) => g.key === l.key && Math.abs(g.rect[3] - l.rect[3]) < 3 && l.rect[0] - g.rect[2] < 40 && l.rect[0] >= g.rect[0] - 1);
      if (g) g.rect = [Math.min(g.rect[0], l.rect[0]), Math.min(g.rect[1], l.rect[1]), Math.max(g.rect[2], l.rect[2]), Math.max(g.rect[3], l.rect[3])];
      else groups.push({ key: l.key, rect: [...l.rect] });
    }

    const fontPx = Math.max(6.5, 5 * view.viewport.scale);
    const chips = [];
    for (const g of groups) {
      const title = this.entries.get(g.key)?.meta?.title;
      if (!title) continue;
      const box = pdfRectToBox(view, g.rect);
      const chip = el("div", "pr-chip", shortName(title));
      chip.style.left = `${box.left}%`;
      chip.style.top = `${box.top}%`;
      chip.style.fontSize = `${fontPx}px`;
      layer.append(chip);
      chips.push(chip);
    }

    // Nudge tags on the same line apart so they don't overlap.
    const W = layer.clientWidth || 1;
    chips.sort((a, b) => a.offsetTop - b.offsetTop || a.offsetLeft - b.offsetLeft);
    let prev = null;
    for (const c of chips) {
      if (prev && Math.abs(prev.offsetTop - c.offsetTop) < 2 && c.offsetLeft < prev.offsetLeft + prev.offsetWidth + 2) {
        c.style.left = `${(100 * (prev.offsetLeft + prev.offsetWidth + 2)) / W}%`;
      }
      prev = c;
    }
  }

  // ======================= Hover card & click =======================

  #linkFor(target) {
    const sec = target.closest?.(".annotationLayer section[data-annotation-id]");
    return sec ? [sec, this.links.get(sec.dataset.annotationId)] : [null, null];
  }

  #bindEvents() {
    let showTimer, hideTimer;
    this.container.addEventListener("mouseover", (e) => {
      const [sec, link] = this.#linkFor(e.target);
      if (!link) return;
      clearTimeout(hideTimer);
      if (this.card.anchor === sec) return;
      clearTimeout(showTimer);
      showTimer = setTimeout(() => this.#showCard(link, sec), 250);
    });
    this.container.addEventListener("mouseout", (e) => {
      const [, link] = this.#linkFor(e.target);
      if (!link) return;
      clearTimeout(showTimer);
      hideTimer = setTimeout(() => this.#hideCard(), 300);
    });
    this.card.addEventListener("mouseenter", () => clearTimeout(hideTimer));
    this.card.addEventListener("mouseleave", () => (hideTimer = setTimeout(() => this.#hideCard(), 300)));
    this.container.addEventListener("scroll", () => this.#hideCard(), { passive: true });

    // Click opens the cited paper; Alt+click keeps the normal jump to the bibliography.
    this.container.addEventListener(
      "click",
      (e) => {
        const [, link] = this.#linkFor(e.target);
        if (!link || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.#open(this.entries.get(link.key));
      },
      true
    );
  }

  #hideCard() {
    this.card.hidden = true;
    this.card.link = this.card.anchor = null;
  }

  #refreshCard() {
    if (!this.card.hidden && this.card.link) this.#showCard(this.card.link, this.card.anchor);
  }

  #showCard(link, anchor) {
    const e = this.entries.get(link.key);
    if (!e || !anchor.isConnected) return;
    this.card.link = link;
    this.card.anchor = anchor;
    const m = e.meta;
    const card = this.card;
    card.replaceChildren();

    card.append(el("div", "pr-card-title", m?.title ? cleanTitle(m.title) : "Reference"));
    if (m) {
      const authors = m.authors.length > 3 ? m.authors.slice(0, 3).join(", ") + " et al." : m.authors.join(", ");
      card.append(el("div", "pr-card-meta", [authors, m.year, m.venue].filter(Boolean).join(" · ")));
    } else {
      card.append(el("div", "pr-card-meta", e.text));
    }
    const pending = !this.resolved || (!m && !e.looked);
    card.append(el("div", `pr-card-abstract${m?.abstract ? "" : " pr-muted"}`, m?.abstract || (pending ? "Looking up abstract…" : "No abstract found.")));

    const actions = el("div", "pr-card-actions");
    const open = el("button", "pr-btn pr-primary", this.#pdfUrl(e) ? "Open PDF ↗" : "Open paper ↗");
    open.onclick = () => this.#open(e);
    const jump = el("button", "pr-btn", "Jump to reference");
    jump.onclick = () => {
      this.#hideCard();
      this.linkService.goToDestination(link.dest);
    };
    actions.append(open, jump);
    card.append(actions);

    card.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = card.offsetWidth, h = card.offsetHeight;
    card.style.left = `${Math.min(Math.max(8, r.left), innerWidth - w - 8)}px`;
    card.style.top = `${r.bottom + 6 + h < innerHeight ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;

    if (this.resolved && !m && !e.looked) this.#lookup(e);
  }
}

// Index of the first text item of the reference whose anchor is at (x, y).
function findStart(items, t) {
  if (t.y == null) return -1;
  const pick = (useX) => {
    let best = -1, bestF = -Infinity, bestE = Infinity;
    items.forEach((it, i) => {
      if (!it.str.trim()) return;
      const e = it.transform[4], f = it.transform[5];
      if (f > t.y + 2 || f < t.y - 40) return;
      if (useX && (e < t.x - 15 || e > t.x + 40)) return;
      if (f > bestF + 0.5 || (Math.abs(f - bestF) <= 0.5 && e < bestE)) [best, bestF, bestE] = [i, f, e];
    });
    return best;
  };
  const withX = t.x != null ? pick(true) : -1;
  return withX >= 0 ? withX : pick(false);
}
