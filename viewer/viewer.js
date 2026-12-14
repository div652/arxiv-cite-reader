import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";
import { $, el, send, toast, renderedViews, BROWSER } from "./util.js";
import { Highlighter, COLORS } from "./highlights.js";
import { Search } from "./search.js";
import { Citations } from "./cites.js";
import { savePdf, extractOwn } from "./save.js";
import { DiskSaver, saveAsDialog } from "./disk.js";
import { LinkPreview } from "./preview.js";
import { Notes } from "./notes.js";

globalThis.pdfjsLib = pdfjsLib; // pdf_viewer.mjs reads the library from here
const pdfjsViewer = await import("../vendor/pdfjs/pdf_viewer.mjs");

const asset = (p) => new URL(`../vendor/pdfjs/${p}`, import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = asset("pdf.worker.min.mjs");

// ?file=<url>. A declarativeNetRequest redirect appends the URL unencoded, so take everything after "file=".
const rawFile = location.search.match(/[?&]file=(.*)$/)?.[1] || "";
const fileUrl = /^(https?|file)%3A/i.test(rawFile) ? decodeURIComponent(rawFile) : rawFile;

const container = $("#viewerContainer");
const eventBus = new pdfjsViewer.EventBus();
const linkService = new pdfjsViewer.PDFLinkService({ eventBus, externalLinkTarget: pdfjsViewer.LinkTarget.BLANK });
const pdfViewer = new pdfjsViewer.PDFViewer({
  container,
  viewer: $("#viewer"),
  eventBus,
  linkService,
  textLayerMode: 1,
  annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
});
linkService.setViewer(pdfViewer);

// ======================= Loading =======================

async function fetchBytes(url) {
  // pdf.js can't stream file:// URLs; XHR can (needs "Allow access to file URLs").
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    xhr.onload = () => (xhr.response ? resolve(new Uint8Array(xhr.response)) : reject(new Error("Empty response")));
    xhr.onerror = () => reject(new Error("Could not read the file"));
    xhr.send();
  });
}

// Highlights/text boxes the reader saved into this file earlier: taken out of the
// PDF before display (so they aren't drawn twice) and made editable again.
let fileData = null;

async function openDocument() {
  const common = {
    cMapUrl: asset("cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: asset("standard_fonts/"),
    wasmUrl: asset("wasm/"),
    isEvalSupported: false,
    enableXfa: false,
  };
  let src;
  if (fileUrl.startsWith("file:")) {
    let data = await fetchBytes(fileUrl);
    try {
      fileData = await extractOwn(data.slice());
    } catch (err) {
      console.warn("Couldn't read the reader's annotations from this file", err);
    }
    if (fileData) data = fileData.bytes;
    src = { data };
  } else src = { url: fileUrl, withCredentials: true };
  const task = pdfjsLib.getDocument({ ...src, ...common });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === 2 ? "Incorrect password. Try again:" : "This PDF is password protected. Password:");
    pw == null ? task.destroy() : update(pw);
  };
  return task.promise;
}

function showError(err) {
  const box = $("#loading");
  box.classList.add("error");
  box.replaceChildren(el("div", null, `Couldn't open this PDF: ${err.message || err}`));
  const b = el("button", "pr-btn", `Open in ${BROWSER}'s PDF viewer`);
  b.onclick = openInBuiltIn;
  box.append(b);
}

function openInBuiltIn() {
  send({ type: "bypass", url: fileUrl });
}

let pdfDoc;
try {
  if (!fileUrl) throw new Error("No file given");
  pdfDoc = await openDocument();
} catch (err) {
  showError(err);
  throw err;
}
$("#loading").hidden = true;

$("#pageCount").textContent = pdfDoc.numPages;

const fileName = decodeURIComponent(fileUrl.split(/[?#]/)[0].split("/").pop() || "document.pdf");
pdfDoc.getMetadata().then(({ info }) => {
  document.title = info?.Title?.trim() || fileName;
}).catch(() => (document.title = fileName));

// ======================= Feature modules =======================

const fingerprint = pdfDoc.fingerprints[0];
const highlighter = new Highlighter({ pdfViewer, container, storageKey: `pdfhl:${fingerprint}` });
const search = new Search({ pdfDoc, pdfViewer, eventBus });
const cites = new Citations({ pdfDoc, pdfViewer, linkService, container, fileUrl });
const notes = new Notes({ pdfViewer, container, storageKey: `pdfnotes:${fingerprint}`, onPlaced: () => setMode("text") });
await Promise.all([highlighter.load(), notes.load()]);

// Merge what the file holds with this browser's copy: nothing is ever dropped
// except items deleted on purpose (tracked as ids, in the file and in storage).
// For an item in both, the file's version wins unless this browser has edits
// that never reached the file, or the file's copy was rebuilt from a pre-2.1 save.
const disk = new DiskSaver({ fileUrl, fingerprint, build: () => buildPdf(), onState: showSaveState });
await disk.init();
const delKey = `pdfdel:${fingerprint}`;
const deleted = new Set([...((await chrome.storage.local.get(delKey))[delKey] || []), ...(fileData?.deleted || [])]);
if (fileData) {
  const dirty = !!(await chrome.storage.local.get(disk.dirtyKey))[disk.dirtyKey];
  const merge = (fromFile, mine) => {
    const all = new Map(mine.map((x) => [x.id, x]));
    for (const x of fromFile) if (!all.has(x.id) || (!dirty && !fileData.legacy.has(x.id))) all.set(x.id, x);
    return [...all.values()].filter((x) => !deleted.has(x.id));
  };
  const ids = (list) => list.map((x) => x.id).sort().join();
  const hl = merge(fileData.highlights, highlighter.items);
  const nt = merge(fileData.notes, notes.items).filter((n) => n.text.trim());
  const fileBehind = ids(hl) !== ids(fileData.highlights) || ids(nt) !== ids(fileData.notes) || dirty || fileData.legacy.size > 0;
  highlighter.replace(hl);
  notes.replace(nt);
  if (fileBehind) setTimeout(() => disk.changed(), 0); // bring the file up to date
}
let knownIds = new Set([...highlighter.items, ...notes.items].map((x) => x.id));
highlighter.onChange = notes.onChange = () => {
  const now = new Set([...highlighter.items, ...notes.items].map((x) => x.id));
  let gone = false;
  for (const id of knownIds) if (!now.has(id)) deleted.add(id), (gone = true);
  knownIds = now;
  if (gone) chrome.storage.local.set({ [delKey]: [...deleted].slice(-500) });
  disk.changed();
};

eventBus.on("pagerendered", ({ source }) => {
  highlighter.renderPage(source);
  cites.renderPage(source);
  notes.renderPage(source);
});
eventBus.on("textlayerrendered", ({ source }) => search.renderPage(source));
eventBus.on("rotationchanging", () => {
  for (const v of renderedViews(pdfViewer)) {
    highlighter.renderPage(v);
    cites.renderPage(v);
    search.renderPage(v);
    notes.renderPage(v);
  }
});
eventBus.on("pagesinit", () => (pdfViewer.currentScaleValue = "auto"));

// Listeners are in place; now hand the document to the viewer.
pdfViewer.setDocument(pdfDoc);
linkService.setDocument(pdfDoc, null);
cites.init();
new LinkPreview({ pdfDoc, pdfViewer, linkService, container, highlighter, notes, isCitation: (id) => cites.links.has(id) });

// ======================= Back after a jump =======================
// Every jump through a link, the contents pane or "Jump to reference" remembers
// where you were; the Back pill (or Alt+Left) returns there.

const backStack = [];
let here = null;
eventBus.on("updateviewarea", ({ location }) => (here = location));
const backBtn = $("#backBtn");
function updateBack() {
  const last = backStack[backStack.length - 1];
  backBtn.hidden = !last;
  if (last) backBtn.querySelector("span").textContent = `Back to page ${last.pageNumber}`;
}
const goToDestination = linkService.goToDestination.bind(linkService);
linkService.goToDestination = (dest) => {
  if (here) backStack.push({ ...here });
  updateBack();
  return goToDestination(dest);
};
function goBack() {
  const loc = backStack.pop();
  updateBack();
  if (!loc) return;
  pdfViewer.scrollPageIntoView({
    pageNumber: loc.pageNumber,
    destArray: [null, { name: "XYZ" }, loc.left, loc.top, null],
    allowNegativeOffset: true,
    ignoreDestinationZoom: true,
  });
}
backBtn.onclick = goBack;

// ======================= Toolbar =======================

const pageInput = $("#pageNumber");
eventBus.on("pagechanging", ({ pageNumber }) => (pageInput.value = pageNumber));
pageInput.addEventListener("change", () => {
  const n = parseInt(pageInput.value, 10);
  if (n >= 1 && n <= pdfDoc.numPages) pdfViewer.currentPageNumber = n;
  else pageInput.value = pdfViewer.currentPageNumber;
});
pageInput.addEventListener("keydown", (e) => e.key === "Enter" && pageInput.blur());
pageInput.addEventListener("focus", () => pageInput.select());

const zoomValue = $("#zoomValue");
eventBus.on("scalechanging", ({ scale }) => (zoomValue.textContent = `${Math.round(scale * 100)}%`));
const zoom = (steps, origin) => pdfViewer.updateScale({ steps, origin });
$("#btnZoomIn").onclick = () => zoom(1);
$("#btnZoomOut").onclick = () => zoom(-1);
container.addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1 : -1, [e.clientX, e.clientY]);
  },
  { passive: false }
);

const btnFit = $("#btnFit");
btnFit.onclick = () => {
  const toPage = pdfViewer.currentScaleValue === "page-width";
  pdfViewer.currentScaleValue = toPage ? "page-fit" : "page-width";
  btnFit.title = toPage ? "Fit to width" : "Fit to page";
};
const rotate = () => (pdfViewer.pagesRotation = (pdfViewer.pagesRotation + 90) % 360);
$("#btnRotate").onclick = rotate;

// ---- Contents pane ----
let outlineBuilt = false;
$("#btnContents").onclick = async () => {
  const open = document.body.classList.toggle("pane-open");
  $("#sidebar").hidden = !open;
  $("#btnContents").classList.toggle("on", open);
  if (open && !outlineBuilt) {
    outlineBuilt = true;
    const outline = await pdfDoc.getOutline();
    const root = $("#outline");
    if (!outline?.length) root.append(el("div", "empty", "This document has no table of contents."));
    else root.append(buildOutline(outline));
  }
};

function buildOutline(items) {
  const ul = el("ul");
  for (const item of items) {
    const li = el("li");
    const row = el("div");
    const twisty = el("span", "twisty", item.items.length ? "▾" : "");
    row.append(twisty, el("span", null, item.title));
    row.onclick = (e) => {
      if (e.target === twisty && item.items.length) {
        li.classList.toggle("collapsed");
        twisty.textContent = li.classList.contains("collapsed") ? "▸" : "▾";
      } else if (item.dest) linkService.goToDestination(item.dest);
      else if (item.url) window.open(item.url, "_blank");
    };
    li.append(row);
    if (item.items.length) li.append(buildOutline(item.items));
    ul.append(li);
  }
  return ul;
}

// ---- Highlight / erase modes ----
const btnHl = $("#btnHighlight"), btnErase = $("#btnErase"), btnText = $("#btnText"), swatchBar = $("#hlSwatch");
function setMode(mode) {
  highlighter.mode = highlighter.mode === mode ? "none" : mode;
  notes.mode = highlighter.mode === "text";
  btnHl.classList.toggle("on", highlighter.mode === "highlight");
  btnErase.classList.toggle("on", highlighter.mode === "erase");
  btnText.classList.toggle("on", highlighter.mode === "text");
  document.body.classList.toggle("mode-highlight", highlighter.mode === "highlight");
  document.body.classList.toggle("mode-erase", highlighter.mode === "erase");
}
const paintSwatch = () => (swatchBar.className = `tb-swatch hl-${highlighter.color}`);
paintSwatch();
btnHl.onclick = () => setMode("highlight");
btnErase.onclick = () => setMode("erase");
btnText.onclick = () => setMode("text");

const hlMenu = $("#hlMenu");
$("#btnHighlightMenu").onclick = (e) => {
  e.stopPropagation();
  const row = el("div", "swatch-row");
  for (const c of COLORS) {
    const b = el("button", `swatch hl-${c}${c === highlighter.color ? " current" : ""}`);
    b.title = c;
    b.onclick = () => {
      highlighter.setColor(c);
      paintSwatch();
      hlMenu.hidden = true;
      if (highlighter.mode !== "highlight") setMode("highlight");
    };
    row.append(b);
  }
  hlMenu.replaceChildren(row);
  openMenu(hlMenu, btnHl);
};

// ---- Titles toggle ----
const btnTitles = $("#btnTitles");
function setTitles(on) {
  document.body.classList.toggle("titles-on", on);
  btnTitles.classList.toggle("on", on);
}
btnTitles.onclick = () => {
  const on = !document.body.classList.contains("titles-on");
  setTitles(on);
  chrome.storage.local.set({ pdfTitlesOn: on });
};
chrome.storage.local.get("pdfTitlesOn").then(({ pdfTitlesOn }) => setTitles(pdfTitlesOn !== false));

// ---- Find / print / save / more ----
$("#btnFind").onclick = () => search.open();

// ---- Saving ----
// Ctrl+S writes into the file itself (local PDFs) or into the copy picked on the
// first save (web PDFs); after that every change autosaves. Needs the save helper.
const pdfName = () => {
  const n = fileName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "document";
  return n.toLowerCase().endsWith(".pdf") ? n : `${n}.pdf`;
};
const buildPdf = async () => savePdf(await pdfDoc.getData(), highlighter.items, notes.items, { fingerprint, deleted: [...deleted] });
const HELPER_HINT = "To save into the same file, run install-helper.cmd in the extension folder once (see README).";

const saveState = $("#saveState");
function showSaveState(state, detail) {
  const text = { saving: "Saving…", saved: "Saved", unsaved: "Unsaved changes", error: "Not saved", nohelper: "Not saved" }[state] || "";
  saveState.textContent = text;
  saveState.className = state;
  saveState.title =
    state === "nohelper" ? HELPER_HINT :
    state === "error" ? `Couldn't write ${disk.target}: ${detail}` :
    disk.target ? `Saving to ${disk.target}` : "";
  if (state === "error") toast(`Couldn't save: ${detail}`, 6000);
  if (state === "nohelper" && !showSaveState.hinted) (showSaveState.hinted = true), toast(HELPER_HINT, 8000);
}

async function save() {
  try {
    if (disk.target) {
      const res = await disk.flush();
      if (res.ok) return toast(`Saved to ${disk.target}`);
      if (!res.missing) return; // showSaveState already reported it
      // No helper: fall back to a copy in the browser's download folder.
      download(await buildPdf(), pdfName());
      return toast(`Saved a copy instead. ${HELPER_HINT}`, 8000);
    }
    // A web PDF's first save: pick where the local copy lives.
    toast("Saving…");
    const path = await saveAsDialog(await buildPdf(), pdfName());
    if (!path) return toast("Not saved");
    await disk.setTarget(path);
    showSaveState("saved");
    const helper = await DiskSaver.helperAvailable();
    toast(helper ? `Saved to ${path}. Changes now save there automatically.` : `Saved to ${path}. ${HELPER_HINT}`, 6000);
  } catch (err) {
    console.error(err);
    toast(`Save failed: ${err.message}`, 5000);
  }
}

async function saveCopy() {
  try {
    const path = await saveAsDialog(await buildPdf(), pdfName());
    if (path) toast(`Saved a copy to ${path}`);
  } catch (err) {
    toast(`Save failed: ${err.message}`, 5000);
  }
}

// Don't lose the last 2 seconds: write when the tab is hidden, warn when closing mid-save.
document.addEventListener("visibilitychange", () => document.hidden && disk.pending && disk.flush());
window.addEventListener("beforeunload", (e) => {
  if (!disk.pending && !disk.writing) return;
  disk.flush();
  e.preventDefault();
  e.returnValue = "";
});
function download(bytes, name) {
  const a = el("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
$("#btnSave").onclick = save;

async function print() {
  const out = $("#printContainer");
  out.replaceChildren();
  toast("Preparing to print…", 60000);
  for (let i = 0; i < pdfDoc.numPages; i++) {
    const page = await pdfDoc.getPage(i + 1);
    const vp = page.getViewport({ scale: 150 / 72, rotation: (page.rotate + pdfViewer.pagesRotation) % 360 });
    const canvas = el("canvas");
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp, intent: "print" }).promise;
    highlighter.paintOnCanvas(ctx, vp, i);
    notes.paintOnCanvas(ctx, vp, i);
    const blob = await new Promise((r) => canvas.toBlob(r));
    const img = el("img");
    img.src = URL.createObjectURL(blob);
    out.append(img);
  }
  await Promise.all([...out.images ?? out.querySelectorAll("img")].map((im) => im.decode().catch(() => {})));
  toast("Opening print dialog…", 1500);
  window.print();
}
window.addEventListener("afterprint", () => {
  for (const img of $("#printContainer").querySelectorAll("img")) URL.revokeObjectURL(img.src);
  $("#printContainer").replaceChildren();
});
$("#btnPrint").onclick = print;

const moreMenu = $("#moreMenu");
moreMenu.querySelector('[data-act="builtin"]').textContent = `Open in ${BROWSER}'s PDF viewer`;
$("#btnMore").onclick = (e) => {
  e.stopPropagation();
  openMenu(moreMenu, e.currentTarget, true);
};
moreMenu.onclick = async (e) => {
  const act = e.target.closest("button")?.dataset.act;
  moreMenu.hidden = true;
  if (act === "builtin") openInBuiltIn();
  if (act === "copy") saveCopy();
  if (act === "original") download(await pdfDoc.getData(), fileName);
};

function openMenu(menu, anchor, alignRight = false) {
  for (const m of document.querySelectorAll(".menu")) m.hidden = m !== menu;
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.left = alignRight ? `${r.right - menu.offsetWidth}px` : `${r.left}px`;
}
document.addEventListener("mousedown", (e) => {
  for (const m of document.querySelectorAll(".menu")) if (!m.contains(e.target)) m.hidden = true;
});

// ======================= Keyboard =======================

document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === "f") return e.preventDefault(), search.open();
  if (mod && k === "s") return e.preventDefault(), e.shiftKey ? saveCopy() : save();
  if (mod && k === "p") return e.preventDefault(), print();
  if (mod && (k === "=" || k === "+")) return e.preventDefault(), zoom(1);
  if (mod && k === "-") return e.preventDefault(), zoom(-1);
  if (mod && k === "0") return e.preventDefault(), (pdfViewer.currentScaleValue = "auto");
  if (mod && k === "]") return e.preventDefault(), rotate();
  if (k === "f3") return e.preventDefault(), search.step(e.shiftKey ? -1 : 1);
  if (e.altKey && e.key === "ArrowLeft" && backStack.length) return e.preventDefault(), goBack();
  if (k === "escape") {
    for (const m of document.querySelectorAll(".menu")) m.hidden = true;
    highlighter.hidePopup();
    if (highlighter.mode !== "none") setMode(highlighter.mode);
  }
});

// Debug/test handle.
window.__reader = { pdfViewer, pdfDoc, highlighter, notes, search, cites, eventBus, disk };
