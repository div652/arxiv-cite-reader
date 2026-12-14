(() => {
  const bibItems = document.querySelectorAll("li.ltx_bibitem[id]");
  if (!bibItems.length || window.__prLoaded) return;
  window.__prLoaded = true;

  const paperId =
    location.pathname.match(/\/html\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})/i)?.[1] || location.pathname;
  const ROOT = document.querySelector("article.ltx_document") || document.body;
  const send = (msg) => chrome.runtime.sendMessage(msg);
  const sp = (s) => (s || "").replace(/\s+/g, " ").trim();
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  // ======================= Bibliography =======================

  const ARXIV_RES = [
    /arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})/i,
    /arxiv(?:\s+preprint)?\s*(?:arxiv)?\s*[:\s]\s*(\d{4}\.\d{4,5})/i,
    /\babs\/(\d{4}\.\d{4,5})/i,
  ];

  // "Holistic evaluation of language models, 2022." -> "Holistic evaluation of language models"
  const cleanTitle = (t) => sp(t).replace(/,?\s*\(?(1[89]|20)\d{2}[a-z]?\)?\.?$/, "").replace(/[.,\s]+$/, "");

  function parseEntry(li) {
    const tag = sp(li.querySelector(".ltx_tag_bibitem")?.textContent);
    const blocks = [...li.querySelectorAll(".ltx_bibblock")].map((b) => sp(b.textContent));
    const text = sp(blocks.join(" ") || li.textContent);
    const hrefs = [...li.querySelectorAll("a[href]")].map((a) => a.href).join(" ");

    const title = cleanTitle(text.match(/[“"]([^”"]{8,})[”"]/)?.[1] || blocks[1] || blocks[0] || text);

    let arxivId = null;
    for (const re of ARXIV_RES) {
      arxivId = (hrefs + " " + text).match(re)?.[1] || null;
      if (arxivId) break;
    }
    // Author-year tags look like "Lin et al. (2025)"; numeric ones like "[12]".
    const authorKey = /[a-z]/i.test(tag) ? tag.replace(/[\s,(]*\d{4}[a-z]?\)?\s*$/, "").trim() : null;

    return { key: li.id, el: li, text, title, arxivId, authorKey, meta: null, looked: false };
  }

  const entries = [...bibItems].map(parseEntry);
  const byKey = Object.fromEntries(entries.map((e) => [e.key, e]));

  // Semantic Scholar sometimes parses the year into the title, so clean its titles too.
  const fullTitle = (e) => (e.meta?.title ? cleanTitle(e.meta.title) : e.title);

  function shortName(title) {
    const t = sp(title).replace(/[.,]$/, "");
    const head = t.match(/^(.{2,60}?)(?::\s|\s[—–-]{1,2}\s)/)?.[1];
    if (head && head.split(" ").length <= 6) return head;
    const w = t.split(" ");
    return w.length <= 7 ? t : w.slice(0, 6).join(" ") + "…";
  }

  // ======================= Citation title swap =======================
  // Each citation keeps its original text in .pr-orig and gets a .pr-title
  // sibling; a class on <html> decides which one shows.

  function addSwap(host, key) {
    const orig = el("span", "pr-orig");
    while (host.firstChild) orig.appendChild(host.firstChild);
    host.append(orig, el("span", "pr-title"));
    host.dataset.prKey = key;
  }

  // "Lin et al. (<a>2025</a>)": only the year is linked, so wrap the author text too.
  function wrapSplitAuthor(a, entry) {
    const cite = a.closest("cite");
    if (!cite || !entry.authorKey) return;
    const walker = document.createTreeWalker(cite, NodeFilter.SHOW_TEXT);
    let node, found = null;
    while ((node = walker.nextNode())) {
      if (!(node.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      if (node.parentElement.closest("a, .pr-split")) continue;
      if (node.data.replace(/\s/g, " ").includes(entry.authorKey.replace(/\s/g, " "))) found = node;
    }
    if (!found) return;
    const i = found.data.replace(/\s/g, " ").lastIndexOf(entry.authorKey.replace(/\s/g, " "));
    const mid = found.splitText(i);
    mid.splitText(entry.authorKey.length);
    const span = el("span", "pr-split");
    mid.replaceWith(span);
    span.appendChild(mid);
    addSwap(span, entry.key);
  }

  const citeLinks = [...document.querySelectorAll('a[href^="#bib."]')].filter(
    (a) => byKey[a.getAttribute("href").slice(1)] && !a.closest(".ltx_bibliography")
  );
  for (const a of citeLinks) {
    const entry = byKey[a.getAttribute("href").slice(1)];
    a.removeAttribute("title");
    const isYearOnly = /^\(?\d{4}[a-z]?\)?$/.test(sp(a.textContent));
    addSwap(a, entry.key);
    if (isYearOnly) wrapSplitAuthor(a, entry);
  }

  function label(host) {
    const entry = byKey[host.dataset.prKey];
    const o = sp(host.querySelector(".pr-orig").textContent);
    const name = shortName(fullTitle(entry));
    if (host.classList.contains("pr-split") || /^\[?\d+[a-z]?\]?$/.test(o)) return name;
    if (/^\(?\d{4}[a-z]?\)?$/.test(o)) {
      // Year-only link whose author text we couldn't find: keep it, unless that's all there is.
      return host.closest("cite")?.querySelector(".pr-split") ? o : `${name}, ${o}`;
    }
    const year = o.match(/\b(?:1[89]|20)\d{2}[a-z]?\b/)?.[0];
    if (!year) return name;
    return o.includes("(") ? `${name} (${year})` : `${name}, ${year}`;
  }

  function renderLabels() {
    for (const host of document.querySelectorAll("[data-pr-key]")) {
      host.querySelector(".pr-title").textContent = label(host);
    }
  }
  renderLabels();

  // ======================= Toolbar =======================

  const bar = el("div", "pr-ui pr-bar");
  const toggle = el("button", "pr-toggle");
  const status = el("span", "pr-status", "Resolving references…");
  bar.append(toggle, status);
  document.body.appendChild(bar);

  function setTitles(on) {
    document.documentElement.classList.toggle("pr-titles", on);
    toggle.textContent = on ? "Titles: on" : "Titles: off";
    toggle.setAttribute("aria-pressed", String(on));
  }
  toggle.addEventListener("click", () => {
    const on = !document.documentElement.classList.contains("pr-titles");
    setTitles(on);
    chrome.storage.local.set({ titlesOn: on });
  });
  chrome.storage.local.get("titlesOn").then(({ titlesOn }) => setTitles(titlesOn !== false));

  // ======================= Metadata =======================

  let resolved = false;
  send({
    type: "resolvePaper",
    paperId,
    entries: entries.map(({ key, text, title, arxivId }) => ({ key, text, title, arxivId })),
  }).then((map) => {
    resolved = true;
    if (map && !map.error) for (const [k, m] of Object.entries(map)) byKey[k].meta = m;
    const n = entries.filter((e) => e.meta).length;
    status.textContent = map?.error ? "Lookup failed" : `${n}/${entries.length} refs matched`;
    renderLabels();
    if (card.entry) showCard(card.entry, card.anchor);
  });

  async function lookup(entry) {
    if (entry.looked || entry.meta?.abstract) return;
    entry.looked = true;
    const meta = await send({ type: "lookupTitle", title: entry.title });
    if (meta && !meta.error) {
      entry.meta = { ...meta, ...(entry.meta || {}), abstract: entry.meta?.abstract || meta.abstract };
      renderLabels();
    }
  }

  function urlFor(entry) {
    const m = entry.meta || {};
    const ax = m.arxivId || entry.arxivId;
    if (ax) return `https://arxiv.org/html/${ax}`;
    if (m.doi) return `https://doi.org/${m.doi}`;
    if (m.s2Id) return `https://www.semanticscholar.org/paper/${m.s2Id}`;
    return null;
  }

  async function openEntry(entry) {
    if (!urlFor(entry)) await lookup(entry);
    const url = urlFor(entry) || `https://scholar.google.com/scholar?q=${encodeURIComponent(fullTitle(entry))}`;
    send({ type: "openTab", url });
  }

  // ======================= Hover card =======================

  const card = el("div", "pr-ui pr-card");
  card.hidden = true;
  document.body.appendChild(card);
  let showTimer = null, hideTimer = null;

  function showCard(entry, anchor) {
    card.entry = entry;
    card.anchor = anchor;
    const m = entry.meta;
    card.replaceChildren();
    card.append(el("div", "pr-card-title", fullTitle(entry)));

    if (m) {
      const authors = m.authors.length > 3 ? m.authors.slice(0, 3).join(", ") + " et al." : m.authors.join(", ");
      card.append(el("div", "pr-card-meta", [authors, m.year, m.venue].filter(Boolean).join(" · ")));
    } else {
      card.append(el("div", "pr-card-meta", entry.text));
    }

    const loading = !resolved || (!m?.abstract && !entry.looked);
    const abs = m?.abstract || (loading ? "Looking up abstract…" : "No abstract found.");
    card.append(el("div", "pr-card-abstract" + (m?.abstract ? "" : " pr-muted"), abs));

    const actions = el("div", "pr-card-actions");
    const url = urlFor(entry);
    const open = el("button", "pr-btn pr-primary", url?.includes("arxiv.org/html") ? "Open arXiv HTML ↗" : "Open paper ↗");
    open.onclick = () => openEntry(entry);
    const jump = el("button", "pr-btn", "Jump to reference");
    jump.onclick = () => {
      hideCard();
      entry.el.scrollIntoView({ behavior: "smooth", block: "center" });
      entry.el.classList.add("pr-flash");
      setTimeout(() => entry.el.classList.remove("pr-flash"), 1600);
    };
    actions.append(open, jump);
    card.append(actions);

    card.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = card.offsetWidth, h = card.offsetHeight;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    const below = r.bottom + 6 + h < window.innerHeight;
    card.style.left = `${left + scrollX}px`;
    card.style.top = `${(below ? r.bottom + 6 : r.top - h - 6) + scrollY}px`;

    if (resolved && !m?.abstract && !entry.looked) {
      lookup(entry).then(() => card.entry === entry && !card.hidden && showCard(entry, anchor));
    }
  }

  function hideCard() {
    card.hidden = true;
    card.entry = card.anchor = null;
  }

  document.addEventListener("mouseover", (e) => {
    const host = e.target.closest?.("[data-pr-key]");
    if (host || card.contains(e.target)) clearTimeout(hideTimer);
    if (host && card.anchor !== host) {
      clearTimeout(showTimer);
      showTimer = setTimeout(() => showCard(byKey[host.dataset.prKey], host), 250);
    }
  });
  document.addEventListener("mouseout", (e) => {
    const host = e.target.closest?.("[data-pr-key]");
    if (host || card.contains(e.target)) {
      clearTimeout(showTimer);
      hideTimer = setTimeout(hideCard, 300);
    }
  });

  // Click a citation: open the cited paper. Alt+click keeps the old jump-to-bibliography.
  document.addEventListener(
    "click",
    (e) => {
      const a = e.target.closest?.("a[data-pr-key]");
      if (!a || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openEntry(byKey[a.dataset.prKey]);
    },
    true
  );

  // ======================= Highlighter =======================
  // Highlights are stored as the quoted text plus a little context, then
  // re-found on load (same idea as the W3C TextQuoteSelector).

  const COLORS = ["yellow", "green", "blue", "pink"];
  const HL_KEY = `hl:${paperId}`;
  const SKIP = "script, style, math, svg, button, .pr-ui, .pr-title";
  let highlights = [];
  let lastColor = "yellow";

  function buildIndex() {
    const nodes = [];
    let text = "";
    const w = document.createTreeWalker(ROOT, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    let n;
    while ((n = w.nextNode())) {
      nodes.push({ node: n, start: text.length });
      text += n.data;
    }
    return { nodes, text };
  }

  function rangeToOffsets(range, idx) {
    let s = -1, e = -1;
    for (const { node, start } of idx.nodes) {
      if (!range.intersectsNode(node)) {
        if (s >= 0) break;
        continue;
      }
      const a = node === range.startContainer ? range.startOffset : 0;
      const b = node === range.endContainer ? range.endOffset : node.data.length;
      if (s < 0) s = start + a;
      e = start + b;
    }
    if (s < 0) return null;
    while (s < e && /\s/.test(idx.text[s])) s++;
    while (e > s && /\s/.test(idx.text[e - 1])) e--;
    return e > s ? [s, e] : null;
  }

  function findQuote(h, idx) {
    let best = null, bestScore = -Infinity;
    for (let i = idx.text.indexOf(h.exact); i >= 0; i = idx.text.indexOf(h.exact, i + 1)) {
      let score = -Math.abs(i - h.start) / 1e6;
      if (idx.text.slice(i - h.prefix.length, i) === h.prefix) score += 2;
      if (idx.text.slice(i + h.exact.length, i + h.exact.length + h.suffix.length) === h.suffix) score += 2;
      if (score > bestScore) [best, bestScore] = [i, score];
    }
    return best;
  }

  function paint(h, s, e, idx) {
    for (const { node, start } of idx.nodes) {
      const end = start + node.data.length;
      if (end <= s || start >= e) continue;
      const a = Math.max(s - start, 0), b = Math.min(e - start, node.data.length);
      if (!node.data.slice(a, b).trim()) continue;
      if (b < node.data.length) node.splitText(b);
      const target = a > 0 ? node.splitText(a) : node;
      const mark = el("mark", `pr-hl pr-hl-${h.color}`);
      mark.dataset.hlId = h.id;
      target.parentNode.insertBefore(mark, target);
      mark.appendChild(target);
    }
  }

  function unpaint(id) {
    for (const mark of document.querySelectorAll(`mark[data-hl-id="${id}"]`)) {
      const parent = mark.parentNode;
      mark.replaceWith(...mark.childNodes);
      parent.normalize();
    }
  }

  const save = () => chrome.storage.local.set({ [HL_KEY]: highlights });

  function addHighlight(color) {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!ROOT.contains(range.commonAncestorContainer)) return;
    const idx = buildIndex();
    const off = rangeToOffsets(range, idx);
    if (!off) return;
    const [s, e] = off;
    const h = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      exact: idx.text.slice(s, e),
      prefix: idx.text.slice(Math.max(0, s - 40), s),
      suffix: idx.text.slice(e, e + 40),
      start: s,
      color,
    };
    paint(h, s, e, idx);
    highlights.push(h);
    lastColor = color;
    save();
    sel.removeAllRanges();
  }

  chrome.storage.local.get(HL_KEY).then((r) => {
    highlights = r[HL_KEY] || [];
    for (const h of highlights) {
      const idx = buildIndex();
      const s = findQuote(h, idx);
      if (s != null) paint(h, s, s + h.exact.length, idx);
    }
  });

  // Small floating palette: after a selection it highlights, on a highlight it recolors/removes.
  const palette = el("div", "pr-ui pr-palette");
  palette.hidden = true;
  document.body.appendChild(palette);

  function showPalette(rect, forId) {
    palette.replaceChildren();
    for (const c of COLORS) {
      const b = el("button", `pr-swatch pr-hl-${c}`);
      b.title = forId ? `Change to ${c}` : `Highlight ${c} (H = last color)`;
      b.onclick = () => {
        if (forId) {
          const h = highlights.find((x) => x.id === forId);
          h.color = c;
          for (const m of document.querySelectorAll(`mark[data-hl-id="${forId}"]`)) m.className = `pr-hl pr-hl-${c}`;
          save();
        } else addHighlight(c);
        palette.hidden = true;
      };
      palette.append(b);
    }
    if (forId) {
      const del = el("button", "pr-swatch pr-delete", "✕");
      del.title = "Remove highlight";
      del.onclick = () => {
        unpaint(forId);
        highlights = highlights.filter((x) => x.id !== forId);
        save();
        palette.hidden = true;
      };
      palette.append(del);
    }
    palette.hidden = false;
    palette.style.left = `${Math.max(8, rect.left + rect.width / 2 - palette.offsetWidth / 2) + scrollX}px`;
    palette.style.top = `${rect.top - palette.offsetHeight - 8 + scrollY}px`;
  }

  palette.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection alive

  document.addEventListener("mousedown", (e) => {
    if (!palette.contains(e.target)) palette.hidden = true;
  });

  document.addEventListener("mouseup", (e) => {
    if (e.target.closest?.(".pr-ui")) return;
    setTimeout(() => {
      const sel = getSelection();
      if (sel.rangeCount && !sel.isCollapsed && ROOT.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        const rects = sel.getRangeAt(0).getClientRects();
        showPalette(rects[rects.length - 1] || sel.getRangeAt(0).getBoundingClientRect(), null);
        return;
      }
      const mark = e.target.closest?.("mark.pr-hl");
      if (mark && !e.target.closest("a[data-pr-key]")) showPalette(mark.getBoundingClientRect(), mark.dataset.hlId);
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "h" || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest?.("input, textarea, [contenteditable]")) return;
    if (getSelection().isCollapsed) return;
    e.preventDefault();
    addHighlight(lastColor);
    palette.hidden = true;
  });
})();
