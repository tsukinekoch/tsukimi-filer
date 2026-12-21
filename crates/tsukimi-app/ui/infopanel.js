// The side panel ("横に詳細"): a look at what is selected.
//
// Values only, no "サイズ:" style labels; the picture on top says what the
// item is. Nothing here blocks: text previews load in the background and a
// result for an item that is no longer selected is dropped.

import { $, el, invoke, convertFileSrc, baseName, fmtSize, fmtDate } from "./common.js";
import { iconFor, folderIcon, extOf, groupOf, IMAGE_EXTS } from "./icons.js";

const TEXT_EXTS = new Set([
  "txt", "md", "csv", "tsv", "log", "ini", "cfg", "conf", "json", "toml", "yaml", "yml", "xml",
  "html", "htm", "css", "js", "mjs", "ts", "jsx", "tsx", "rs", "py", "java", "cs", "cpp", "c", "h",
  "go", "rb", "php", "lua", "sh", "bat", "cmd", "ps1", "sql", "sk", "gitignore", "env",
]);
const VIDEO_EXTS = new Set(["mp4", "webm", "m4v", "mov"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus"]);

let shownKey = null;
let textSeq = 0;

/** What the panel shows: the selection, or the folder itself when nothing is selected. */
function subject(t) {
  const sel = t.view.filter((e) => t.selected.has(e.path));
  if (sel.length === 1) return { kind: "one", entry: sel[0], key: "1:" + sel[0].path };
  if (sel.length > 1) return { kind: "many", entries: sel, key: "n:" + sel.length + ":" + sel[0].path + ":" + sel.at(-1).path };
  return { kind: "folder", key: "f:" + t.path + ":" + (t.search ? "s" : "") };
}

/** Redraw the panel. Cheap to call often: the preview is only rebuilt when the subject changes. */
export function renderInfo(t, sizeCache) {
  const panel = $("info");
  if (!document.getElementById("main").classList.contains("with-info")) { shownKey = null; return; }
  const s = subject(t);
  if (s.key !== shownKey) {
    shownKey = s.key;
    panel.replaceChildren(el("div", { class: "info-preview" }), el("div", { class: "info-name" }), el("div", { class: "info-facts" }));
    buildPreview(panel.querySelector(".info-preview"), s, panel);
    panel.querySelector(".info-name").replaceChildren(...nameOf(s, t));
  }
  panel.querySelector(".info-facts").replaceChildren(...facts(s, t, sizeCache).map((x) => el("div", {}, x)));
}

export function resetInfo() { shownKey = null; }

function nameOf(s, t) {
  if (s.kind === "many") return [el("span", {}, `${s.entries.length} 個`)];
  if (s.kind === "folder") return [el("span", {}, t.search ? `「${t.search.query}」` : baseName(t.path))];
  const e = s.entry;
  const dot = e.kind === "dir" ? -1 : e.name.lastIndexOf(".");
  return dot > 0 ? [el("span", {}, e.name.slice(0, dot)), el("span", { class: "ext" }, e.name.slice(dot))] : [el("span", {}, e.name)];
}

function facts(s, t, sizeCache) {
  const sizeOf = (e) => (e.kind === "dir" ? sizeCache.get(e.path) : null);
  if (s.kind === "folder") {
    const dirs = t.view.filter((e) => e.kind === "dir").length;
    return [`${t.view.length - dirs} ファイル・${dirs} フォルダ`];
  }
  if (s.kind === "many") {
    let bytes = 0, pending = false;
    for (const e of s.entries) {
      if (e.kind !== "dir") bytes += e.size ?? 0;
      else { const d = sizeOf(e); if (d === undefined) pending = true; else bytes += d?.bytes ?? 0; }
    }
    return [fmtSize(bytes) + (pending ? " …" : "")];
  }
  const e = s.entry;
  const out = [];
  if (e.kind === "dir") {
    const d = sizeOf(e);
    out.push(d === undefined ? "…" : d ? fmtSize(d.bytes) : "—");
    if (d) out.push(`${d.files} ファイル・${d.dirs} フォルダ`);
  } else {
    out.push(fmtSize(e.size));
  }
  out.push(fmtDate(e.modified_unix_ms));
  const dims = $("info").dataset.dims;
  if (dims) out.push(dims);
  return out;
}

function buildPreview(box, s, panel) {
  delete panel.dataset.dims;
  textSeq++;
  if (s.kind === "many") {
    box.className = "info-preview stack";
    box.append(...s.entries.slice(0, 3).map((e) => iconFor(e)));
    return;
  }
  if (s.kind === "folder") { box.append(folderIcon()); return; }
  const e = s.entry;
  const ext = extOf(e.name);
  const fallback = () => { box.className = "info-preview"; box.replaceChildren(iconFor(e)); };
  if (e.kind !== "file") return box.append(iconFor(e));
  if (IMAGE_EXTS.has(ext)) {
    box.className = "info-preview image";
    const img = el("img", { src: convertFileSrc(e.path), alt: "", draggable: "false", decoding: "async" });
    img.onload = () => {
      if (!img.isConnected) return;
      panel.dataset.dims = `${img.naturalWidth} × ${img.naturalHeight}`;
      const f = panel.querySelector(".info-facts");
      if (f && !f.textContent.includes("×")) f.append(el("div", {}, panel.dataset.dims));
    };
    img.onerror = fallback;
    return box.append(img);
  }
  if (VIDEO_EXTS.has(ext)) {
    box.className = "info-preview media";
    const v = el("video", { src: convertFileSrc(e.path), controls: true, preload: "metadata", muted: true });
    v.onerror = fallback;
    return box.append(v);
  }
  if (AUDIO_EXTS.has(ext)) {
    box.append(iconFor(e));
    const a = el("audio", { src: convertFileSrc(e.path), controls: true, preload: "none" });
    a.onerror = () => a.remove();
    return box.after(a);
  }
  box.append(iconFor(e));
  if (TEXT_EXTS.has(ext) || (!ext && groupOf(ext) === "other" && (e.size ?? 0) < 1 << 20)) {
    const seq = textSeq;
    invoke("preview_text", { path: e.path }).then((text) => {
      if (seq !== textSeq || text == null || !box.isConnected) return;
      box.className = "info-preview text";
      box.replaceChildren(el("pre", {}, text));
    }).catch(() => {});
  }
}
