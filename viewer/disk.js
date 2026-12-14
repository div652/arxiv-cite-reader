// Saving back to the PDF on disk.
// Browsers can't write files, so a small native helper (native-host/, set up
// with install-helper.cmd) overwrites the file. Local PDFs save into
// themselves; a web PDF saves to the copy you picked on its first Ctrl+S.
// Autosave writes 2 s after the last change.

const HOST = "com.div652.cite_reader";
const AUTOSAVE_MS = 2000;

function native(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST, msg, (res) => {
      const err = chrome.runtime.lastError?.message;
      if (err) resolve({ ok: false, missing: /not found|forbidden|not registered/i.test(err), error: err });
      else resolve(res || { ok: false, error: "No reply from the save helper" });
    });
  });
}

// file:///C:/a%20b/x.pdf -> C:\a b\x.pdf ; file://server/share/x.pdf -> \\server\share\x.pdf
export function filePathFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "file:") return null;
  const p = decodeURIComponent(u.pathname);
  if (u.host) return `\\\\${u.host}${p.replace(/\//g, "\\")}`;
  return /^\/[A-Za-z]:/.test(p) ? p.slice(1).replace(/\//g, "\\") : p;
}

function toBase64(bytes) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes]));
  });
}

export class DiskSaver {
  // build(): Promise<Uint8Array> of the PDF with everything embedded.
  // onState(state, detail): "saving" | "saved" | "unsaved" | "error" | "nohelper" | "idle"
  constructor({ fileUrl, fingerprint, build, onState }) {
    Object.assign(this, { fileUrl, build, onState });
    this.mapKey = `pdfpath:${fileUrl}`;
    this.dirtyKey = `pdfdirty:${fingerprint}`;
    this.target = null; // Windows path we write to
    this.pending = false; // changes not yet on disk
    this.writing = null;
    this.again = false;
    this.timer = 0;
  }

  async init() {
    this.isLocal = !!filePathFromUrl(this.fileUrl);
    this.target = filePathFromUrl(this.fileUrl) || (await chrome.storage.local.get(this.mapKey))[this.mapKey] || null;
  }

  // Remember a local copy of a web PDF; later saves go there.
  async setTarget(path) {
    this.target = path;
    await chrome.storage.local.set({ [this.mapKey]: path });
  }

  // Called after every edit.
  changed() {
    if (!this.target) return;
    this.pending = true;
    chrome.storage.local.set({ [this.dirtyKey]: true });
    this.onState("unsaved");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), AUTOSAVE_MS);
  }

  // Write now (Ctrl+S, tab hidden, timer). Resolves to the last write's result.
  flush() {
    clearTimeout(this.timer);
    if (!this.target) return Promise.resolve({ ok: false, error: "No file to save to" });
    if (this.writing) {
      this.again = true;
      return this.writing;
    }
    this.writing = (async () => {
      let res;
      do {
        this.again = false;
        this.pending = false;
        this.onState("saving");
        try {
          const data = await toBase64(await this.build());
          res = await native({ op: "write", path: this.target, data });
        } catch (err) {
          res = { ok: false, error: err.message };
        }
        if (!res.ok) this.pending = true;
      } while (this.again);
      if (res.ok) {
        chrome.storage.local.remove(this.dirtyKey);
        this.onState("saved");
      } else {
        this.onState(res.missing ? "nohelper" : "error", res.error);
      }
      return res;
    })().finally(() => (this.writing = null));
    return this.writing;
  }

  static helperAvailable() {
    return native({ op: "ping" }).then((r) => !!r.ok);
  }
}

// Save As dialog through the browser's downloads; resolves to the chosen full path, or null if cancelled.
export async function saveAsDialog(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  try {
    const id = await chrome.downloads.download({ url, filename: name, saveAs: true, conflictAction: "overwrite" });
    return await new Promise((resolve) => {
      const done = (item) => {
        chrome.downloads.onChanged.removeListener(listen);
        resolve(item?.state === "complete" ? item.filename : null);
      };
      const listen = (d) => {
        if (d.id !== id || !d.state || d.state.current === "in_progress") return;
        chrome.downloads.search({ id }).then(([item]) => done(item));
      };
      chrome.downloads.onChanged.addListener(listen);
      chrome.downloads.search({ id }).then(([item]) => item && item.state !== "in_progress" && done(item));
    });
  } catch {
    return null; // cancelled
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
