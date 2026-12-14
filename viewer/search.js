import { $, el, pageItems, pageLayer, clientRectToPdf, pdfRectToBox, placeBox, renderedViews, spanRangeRects } from "./util.js";

const MAX_RESULTS = 5000;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Searchable text of a page. Each output char remembers which text item
// (= text-layer span) and offset it came from, so matches can be drawn.
// Ligatures like "ﬁ" are expanded (NFKC) so "fi" finds them.
function buildPageText(items) {
  let text = "";
  const item = [], start = [], end = [];
  items.forEach((it, i) => {
    let off = 0;
    for (const ch of it.str) {
      const n = ch.normalize("NFKC");
      for (let k = 0; k < n.length; k++) item.push(i), start.push(off), end.push(off + ch.length);
      text += n;
      off += ch.length;
    }
    if (it.hasEOL) {
      text += " ";
      item.push(-1), start.push(0), end.push(0);
    }
  });
  return { text, item, start, end, items };
}

export class Search {
  constructor({ pdfDoc, pdfViewer }) {
    this.pdfDoc = pdfDoc;
    this.pdfViewer = pdfViewer;
    this.pages = null;
    this.matches = [];
    this.current = -1;
    this.opts = { regex: false, caseSensitive: false, wholeWord: false };

    this.bar = $("#findbar");
    this.input = $("#findInput");
    this.count = $("#findCount");
    this.list = $("#resultsList");
    this.input.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.run(), 200);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") e.preventDefault(), this.step(e.shiftKey ? -1 : 1);
      if (e.key === "Escape") this.close();
    });
    for (const [id, key] of [["#fbCase", "caseSensitive"], ["#fbWord", "wholeWord"], ["#fbRegex", "regex"]]) {
      const b = $(id);
      b.onclick = () => {
        this.opts[key] = !this.opts[key];
        b.classList.toggle("on", this.opts[key]);
        chrome.storage.local.set({ findOpts: this.opts });
        this.run();
        this.input.focus();
      };
    }
    chrome.storage.local.get(["findOpts", "findListOpen"]).then(({ findOpts, findListOpen }) => {
      Object.assign(this.opts, findOpts);
      $("#fbCase").classList.toggle("on", this.opts.caseSensitive);
      $("#fbWord").classList.toggle("on", this.opts.wholeWord);
      $("#fbRegex").classList.toggle("on", this.opts.regex);
      this.listOpen = findListOpen !== false;
    });
    $("#fbNext").onclick = () => this.step(1);
    $("#fbPrev").onclick = () => this.step(-1);
    $("#fbClose").onclick = () => this.close();
    $("#fbList").onclick = () => {
      this.listOpen = !this.listOpen;
      chrome.storage.local.set({ findListOpen: this.listOpen });
      this.#showList(this.listOpen);
    };
  }

  open() {
    this.bar.hidden = false;
    const sel = getSelection().toString().trim();
    if (sel && !sel.includes("\n") && sel.length < 200) this.input.value = this.opts.regex ? escapeRe(sel) : sel;
    this.input.focus();
    this.input.select();
    this.#showList(this.listOpen);
    if (this.input.value) this.run();
  }

  close() {
    this.bar.hidden = true;
    this.#showList(false);
    this.matches = [];
    this.current = -1;
    this.#redrawAll();
    this.pdfViewer.container.focus();
  }

  #showList(on) {
    on = on && !this.bar.hidden;
    $("#results").hidden = !on;
    document.body.classList.toggle("results-open", on);
    $("#fbList").classList.toggle("on", on);
  }

  async #texts() {
    this.pages ??= Promise.all(
      Array.from({ length: this.pdfDoc.numPages }, (_, i) => pageItems(this.pdfDoc, i).then(buildPageText))
    );
    return this.pages;
  }

  async run() {
    const q = this.input.value;
    const box = this.input.parentElement;
    box.classList.remove("bad");
    this.count.classList.remove("bad");
    this.matches = [];
    this.current = -1;
    if (!q) {
      this.count.textContent = "";
      this.#renderList();
      return this.#redrawAll();
    }

    let re;
    try {
      let src = this.opts.regex ? q : escapeRe(q);
      if (this.opts.wholeWord) src = `\\b(?:${src})\\b`;
      re = new RegExp(src, this.opts.caseSensitive ? "g" : "gi");
    } catch (err) {
      box.classList.add("bad");
      this.count.classList.add("bad");
      this.count.textContent = "Invalid regex";
      this.count.title = err.message;
      this.#renderList();
      return this.#redrawAll();
    }

    const pages = await this.#texts();
    if (q !== this.input.value) return; // a newer query is on its way
    let capped = false;
    for (let p = 0; p < pages.length && !capped; p++) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(pages[p].text))) {
        if (!m[0].length) {
          re.lastIndex++;
          continue;
        }
        this.matches.push({ page: p, start: m.index, end: m.index + m[0].length });
        if (this.matches.length >= MAX_RESULTS) {
          capped = true;
          break;
        }
      }
    }
    this.capped = capped;

    // Start from the first match at or after the current page, like Edge.
    const cur = this.pdfViewer.currentPageNumber - 1;
    const first = this.matches.findIndex((m) => m.page >= cur);
    this.#renderList();
    if (this.matches.length) this.go(first < 0 ? 0 : first);
    else {
      this.count.textContent = "No results";
      this.#redrawAll();
    }
  }

  step(dir) {
    if (this.bar.hidden) return this.open();
    if (!this.matches.length) return;
    this.go((this.current + dir + this.matches.length) % this.matches.length);
  }

  async go(i) {
    this.current = i;
    const m = this.matches[i];
    this.count.textContent = `${i + 1} of ${this.matches.length}${this.capped ? "+" : ""}`;
    for (const r of this.list.querySelectorAll(".result.current")) r.classList.remove("current");
    const row = this.list.children[i];
    row?.classList.add("current");
    row?.scrollIntoView({ block: "nearest" });

    await this.#redrawAll();
    const view = this.pdfViewer.getPageView(m.page);
    const hit = view?.div?.querySelector(".pr-search-layer > .current");
    if (hit) return this.#center(hit);

    // Page not rendered yet: scroll near the match; renderPage() centres it once the text layer exists.
    const pages = await this.#texts();
    const it = pages[m.page].items[pages[m.page].item[m.start]];
    this.pendingCenter = true;
    this.pdfViewer.scrollPageIntoView({
      pageNumber: m.page + 1,
      destArray: it ? [null, { name: "XYZ" }, null, it.transform[5] + 100, null] : undefined,
      allowNegativeOffset: true,
      ignoreDestinationZoom: true,
    });
  }

  #center(node) {
    const c = this.pdfViewer.container;
    const r = node.getBoundingClientRect(), cr = c.getBoundingClientRect();
    if (r.top < cr.top + 40 || r.bottom > cr.bottom - 40) c.scrollTop += r.top - cr.top - cr.height / 3;
    if (r.left < cr.left || r.right > cr.right) c.scrollLeft += r.left - cr.left - cr.width / 3;
  }

  #redrawAll() {
    return Promise.all(renderedViews(this.pdfViewer).map((v) => this.renderPage(v)));
  }

  // Draw match boxes for one page using its text-layer spans.
  async renderPage(view) {
    const layer = pageLayer(view, "search");
    layer.replaceChildren();
    const page = view.id - 1;
    if (!this.matches.length || !this.pages) return;
    const divs = view._textHighlighter?.textDivs;
    if (!divs?.length) return;
    const pages = await this.pages;
    layer.replaceChildren(); // another call may have drawn while we waited
    {
      const pt = pages[page];
      this.matches.forEach((m, idx) => {
        if (m.page !== page) return;
        for (const seg of segments(pt, m)) {
          const span = divs[seg.item], node = span?.firstChild;
          if (node?.nodeType !== Node.TEXT_NODE) continue;
          const r = document.createRange();
          r.setStart(node, Math.min(seg.from, node.length));
          r.setEnd(node, Math.min(seg.to, node.length));
          for (const cr of spanRangeRects(span, r)) {
            const d = el("div", idx === this.current ? "current" : null);
            placeBox(d, pdfRectToBox(view, clientRectToPdf(view, cr)));
            layer.append(d);
          }
        }
      });
      if (this.pendingCenter && this.matches[this.current]?.page === page) {
        const hit = layer.querySelector(".current");
        if (hit) {
          this.pendingCenter = false;
          this.#center(hit);
        }
      }
    }
  }

  #renderList() {
    this.list.replaceChildren();
    $("#resultsTitle").textContent = this.matches.length
      ? `${this.matches.length}${this.capped ? "+" : ""} result${this.matches.length === 1 ? "" : "s"}`
      : "Results";
    if (!this.pages) return;
    this.pages.then((pages) => {
      const frag = document.createDocumentFragment();
      this.matches.slice(0, 1000).forEach((m, i) => {
        const t = pages[m.page].text;
        const row = el("div", "result");
        row.append(el("div", "rpage", `Page ${m.page + 1}`));
        const snip = el("div");
        const a = Math.max(0, m.start - 50), b = Math.min(t.length, m.end + 70);
        snip.append(
          (a > 0 ? "…" : "") + t.slice(a, m.start),
          el("mark", null, t.slice(m.start, m.end)),
          t.slice(m.end, b) + (b < t.length ? "…" : "")
        );
        row.append(snip);
        row.onclick = () => this.go(i);
        frag.append(row);
      });
      this.list.append(frag);
      if (this.matches.length > 1000) this.list.append(el("div", "more", "Showing the first 1000 results."));
      this.list.children[this.current]?.classList.add("current");
    });
  }
}

// Split a match [start, end) of the page text into per-span char ranges.
function segments(pt, m) {
  const out = [];
  for (let k = m.start; k < m.end; k++) {
    const it = pt.item[k];
    if (it < 0) continue;
    const last = out[out.length - 1];
    if (last && last.item === it) last.to = Math.max(last.to, pt.end[k]);
    else out.push({ item: it, from: pt.start[k], to: pt.end[k] });
  }
  return out;
}
