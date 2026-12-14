// Resolves bibliography entries to paper metadata (title, abstract, arXiv id),
// and routes PDFs into the extension's reader.
// Network calls live here because export.arxiv.org sends no CORS headers.

const S2 = "https://api.semanticscholar.org/graph/v1";
const S2_FIELDS = "title,abstract,year,authors,externalIds,venue,openAccessPdf";
const CACHE_VERSION = 2;

const norm = (s) => (s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");

async function fetchWithRetry(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(url).catch(() => null);
    if (res && res.status !== 429 && res.status < 500) return res;
    await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  return null;
}

function fromS2(p) {
  return {
    title: p.title,
    abstract: p.abstract || "",
    authors: (p.authors || []).map((a) => a.name),
    year: p.year || null,
    venue: p.venue || "",
    arxivId: p.externalIds?.ArXiv || null,
    doi: p.externalIds?.DOI || null,
    s2Id: p.paperId || null,
    pdfUrl: p.openAccessPdf?.url || null,
  };
}

// --- arXiv Atom API (no DOMParser in service workers, so parse with regex) ---
const unxml = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const clean = (s) => unxml(s || "").replace(/\s+/g, " ").trim();

async function arxivById(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const res = await fetchWithRetry(
      `https://export.arxiv.org/api/query?id_list=${batch.join(",")}&max_results=${batch.length}`
    );
    if (!res?.ok) continue;
    const xml = await res.text();
    for (const entry of xml.split("<entry>").slice(1)) {
      const idUrl = clean(entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]);
      const id = idUrl.replace(/^.*\/abs\//, "").replace(/v\d+$/, "");
      const title = clean(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
      if (!id || !title || title === "Error") continue;
      out[id] = {
        title,
        abstract: clean(entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]),
        authors: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => clean(m[1])),
        year: Number(entry.match(/<published>(\d{4})/)?.[1]) || null,
        venue: "arXiv",
        arxivId: id,
        doi: null,
        s2Id: null,
        pdfUrl: `https://arxiv.org/pdf/${id}`,
      };
    }
  }
  return out;
}

async function cached(key, compute) {
  const hit = (await chrome.storage.local.get(key))[key];
  if (hit?.v === CACHE_VERSION) return hit.value;
  const { value, keep } = await compute();
  if (keep) await chrome.storage.local.set({ [key]: { v: CACHE_VERSION, value, at: Date.now() } });
  return value;
}

// --- Main entry: resolve every bibliography entry of one paper ---
// ref: Semantic Scholar id such as "arXiv:2310.06770", "DOI:10.x/y" or a paperId (may be null).
// entries: [{key, text, arxivId}]  ->  {key: meta}
function resolvePaper(ref, cacheId, entries) {
  return cached(`meta:${cacheId}`, async () => {
    const map = {};
    const normText = Object.fromEntries(entries.map((e) => [e.key, norm(e.text)]));

    // 1. Semantic Scholar's reference list for this paper, matched to bib entries by title.
    const res = ref ? await fetchWithRetry(`${S2}/paper/${ref}/references?fields=${S2_FIELDS}&limit=1000`) : null;
    if (res?.ok) {
      const refs = ((await res.json()).data || []).map((d) => d.citedPaper).filter((p) => p?.title);
      // Longest titles first so "BERT" can't steal the entry for "RoBERTa: ...".
      refs.sort((a, b) => b.title.length - a.title.length);
      for (const p of refs) {
        const t = norm(p.title);
        if (t.length < 12) continue;
        const hit = entries.find((e) => !map[e.key] && normText[e.key].includes(t));
        if (hit) map[hit.key] = fromS2(p);
      }
    }

    // 2. arXiv API for entries that carry an arXiv id, or matched without an abstract.
    const need = entries
      .map((e) => ({ key: e.key, id: map[e.key]?.arxivId || e.arxivId }))
      .filter((x) => x.id && !map[x.key]?.abstract);
    const ax = await arxivById([...new Set(need.map((x) => x.id))]);
    for (const { key, id } of need) {
      if (!ax[id]) continue;
      map[key] = map[key] ? { ...map[key], abstract: ax[id].abstract, arxivId: id } : ax[id];
    }
    return { value: map, keep: !!res?.ok };
  });
}

// --- Title -> Semantic Scholar paper (validated) ---
async function s2Match(title) {
  const res = await fetchWithRetry(`${S2}/paper/search/match?query=${encodeURIComponent(title)}&fields=${S2_FIELDS}`);
  if (!res?.ok) return { meta: null, failed: !res };
  const p = (await res.json()).data?.[0];
  const a = norm(p?.title), b = norm(title);
  // search/match always returns its best guess; only accept a real title match.
  return { meta: p && a.length >= 8 && (a === b || a.includes(b) || b.includes(a)) ? fromS2(p) : null };
}

async function withAbstract(meta) {
  if (meta?.arxivId && !meta.abstract) {
    const ax = await arxivById([meta.arxivId]);
    if (ax[meta.arxivId]) meta.abstract = ax[meta.arxivId].abstract;
  }
  return meta;
}

// Lookup by known title (arXiv HTML pages, where the bibliography gives us the title).
function lookupTitle(title) {
  return cached(`title:${norm(title)}`, async () => {
    const { meta, failed } = await s2Match(title);
    return { value: await withAbstract(meta), keep: !failed };
  });
}

// Lookup by a raw reference string (PDFs, where we only have the text).
function lookupRef(text, title) {
  return cached(`ref:${norm(text).slice(0, 240)}`, async () => {
    const nText = norm(text);

    // 1. arXiv id in the reference.
    const id = text.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})|arxiv[^0-9]{0,20}(\d{4}\.\d{4,5})/i);
    if (id) {
      const ax = (await arxivById([id[1] || id[2]]))[id[1] || id[2]];
      if (ax) return { value: ax, keep: true };
    }

    // 2. Crossref's citation-string matcher; accept only if its title appears in the reference.
    let failed = false;
    const cr = await fetchWithRetry(
      `https://api.crossref.org/works?rows=1&select=DOI,title,author,issued,container-title&query.bibliographic=${encodeURIComponent(text.slice(0, 400))}`
    );
    if (!cr) failed = true;
    const item = cr?.ok ? (await cr.json()).message?.items?.[0] : null;
    const crTitle = item?.title?.[0];
    if (crTitle && norm(crTitle).length >= 12 && nText.includes(norm(crTitle))) {
      const s2 = await fetchWithRetry(`${S2}/paper/DOI:${item.DOI}?fields=${S2_FIELDS}`);
      if (s2?.ok) return { value: await withAbstract(fromS2(await s2.json())), keep: true };
      return {
        value: {
          title: crTitle,
          abstract: "",
          authors: (item.author || []).map((a) => [a.given, a.family].filter(Boolean).join(" ")),
          year: item.issued?.["date-parts"]?.[0]?.[0] || null,
          venue: item["container-title"]?.[0] || "",
          arxivId: null,
          doi: item.DOI,
          s2Id: null,
          pdfUrl: null,
        },
        keep: true,
      };
    }

    // 3. Semantic Scholar title match on our guessed title, again validated against the text.
    if (title && title.length >= 10) {
      const r = await s2Match(title);
      if (r.failed) failed = true;
      if (r.meta && nText.includes(norm(r.meta.title))) return { value: await withAbstract(r.meta), keep: true };
    }
    return { value: null, keep: !failed };
  });
}

// --- Identify the paper being read, from its title ---
async function identify(title) {
  const { meta } = await s2Match(title);
  if (!meta) return null;
  return meta.arxivId ? `arXiv:${meta.arxivId}` : meta.s2Id;
}

// ======================= Routing PDFs into the reader =======================

const VIEWER = chrome.runtime.getURL("viewer/viewer.html");
const readerUrl = (url) => `${VIEWER}?file=${encodeURIComponent(url)}`;

// URLs that are obviously PDFs are redirected before the request is made.
async function installRules() {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2],
    addRules: [
      {
        id: 1,
        priority: 1,
        action: { type: "redirect", redirect: { regexSubstitution: `${VIEWER}?file=\\0` } },
        condition: {
          regexFilter: "^https?://[^?#]*\\.pdf([?#].*)?$",
          isUrlFilterCaseSensitive: false,
          resourceTypes: ["main_frame"],
          requestMethods: ["get"],
        },
      },
      {
        id: 2,
        priority: 1,
        action: { type: "redirect", redirect: { regexSubstitution: `${VIEWER}?file=\\0` } },
        condition: {
          regexFilter: "^https?://(www\\.|export\\.)?arxiv\\.org/pdf/.+$",
          resourceTypes: ["main_frame"],
          requestMethods: ["get"],
        },
      },
    ],
  });
}
chrome.runtime.onInstalled.addListener(installRules);

// PDFs that were already open when the extension (re)loaded, or that the browser restored at startup.
const looksLikePdf = (url) =>
  /^(https?|file):\/\/[^?#]*\.pdf([?#]|$)/i.test(url) || /^https?:\/\/(www\.|export\.)?arxiv\.org\/pdf\//i.test(url);
async function adoptOpenPdfTabs() {
  for (const tab of await chrome.tabs.query({})) {
    if (!tab.url || !looksLikePdf(tab.url)) continue;
    const key = bypassKey(tab.id, tab.url);
    if ((await chrome.storage.session.get(key))[key]) continue;
    chrome.tabs.update(tab.id, { url: readerUrl(tab.url) });
  }
}
chrome.runtime.onInstalled.addListener(adoptOpenPdfTabs);
chrome.runtime.onStartup.addListener(adoptOpenPdfTabs);

// Other PDFs are spotted by their Content-Type and swapped in once the navigation commits.
const pendingPdf = new Map(); // tabId -> url
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0 || d.method !== "GET" || d.statusCode !== 200) return;
    const h = {};
    for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || "";
    const ct = h["content-type"] || "", cd = h["content-disposition"] || "";
    const pdf = /application\/pdf/i.test(ct) || (/octet-stream|binary/i.test(ct) && /\.pdf\b/i.test(d.url + cd));
    if (pdf && !/^\s*attachment/i.test(cd)) pendingPdf.set(d.tabId, d.url);
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
  ["responseHeaders"]
);

const bypassKey = (tabId, url) => `bypass:${tabId}:${url}`;

chrome.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const filePdf = /^file:\/\/.*\.pdf$/i.test(d.url.split(/[?#]/)[0]);
  if (pendingPdf.get(d.tabId) !== d.url && !filePdf) return;
  pendingPdf.delete(d.tabId);
  // Going Back into a PDF should not bounce straight forward again.
  if (d.transitionQualifiers?.includes("forward_back")) return;
  const key = bypassKey(d.tabId, d.url);
  if ((await chrome.storage.session.get(key))[key]) return;
  chrome.tabs.update(d.tabId, { url: readerUrl(d.url) });
});

// "Open in Edge's / Chrome's PDF viewer": let this tab load this URL normally from now on.
async function bypass(tabId, url) {
  await chrome.storage.session.set({ [bypassKey(tabId, url)]: true });
  const { lastRuleId = 100 } = await chrome.storage.session.get("lastRuleId");
  const id = lastRuleId + 1;
  await chrome.storage.session.set({ lastRuleId: id });
  if (/^https?:/i.test(url)) {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id,
          priority: 10,
          action: { type: "allow" },
          condition: { urlFilter: `|${url}|`, tabIds: [tabId], resourceTypes: ["main_frame"] },
        },
      ],
    });
  }
  await chrome.tabs.update(tabId, { url });
}

// ======================= Messages =======================

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (p) => p.then(sendResponse, (err) => sendResponse({ error: String(err) }));
  switch (msg.type) {
    case "resolvePaper":
      // HTML pages send an arXiv id; the PDF reader sends a full S2 reference.
      reply(resolvePaper(msg.ref ?? `arXiv:${msg.paperId}`, msg.cacheId ?? msg.paperId, msg.entries));
      return true;
    case "lookupTitle":
      reply(lookupTitle(msg.title));
      return true;
    case "lookupRef":
      reply(lookupRef(msg.text, msg.title));
      return true;
    case "identify":
      reply(identify(msg.title));
      return true;
    case "openTab":
      chrome.tabs.create({ url: msg.url, index: sender.tab ? sender.tab.index + 1 : undefined, openerTabId: sender.tab?.id });
      return false;
    case "bypass":
      if (sender.tab) bypass(sender.tab.id, msg.url);
      return false;
  }
  return false;
});
