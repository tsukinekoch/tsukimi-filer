// Space: look at the item under the cursor in a large view over the
// window. ← / → go to the previous / next item, Space or Esc close it,
// Enter opens the file in its own app.
//
// It opens from the item it shows (grows out of its box), so it is clear
// what is being looked at.

import { $, el, invoke, convertFileSrc, fmtSize, fmtDate } from "./common.js";
import { iconFor, extOf, IMAGE_EXTS, VIDEO_EXTS } from "./icons.js";

const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus"]);
const TEXT_EXTS = new Set([
  "txt", "md", "csv", "tsv", "log", "ini", "cfg", "conf", "json", "toml", "yaml", "yml", "xml",
  "html", "htm", "css", "js", "mjs", "ts", "rs", "py", "java", "cs", "cpp", "c", "h", "go", "rb",
  "php", "lua", "sh", "bat", "cmd", "ps1", "sql", "sk",
]);

let hooks = { step: () => null, open: () => {}, origin: () => null };
let seq = 0;
let closing = 0;

export function initBigView(h) {
  hooks = h;
  $("bigview").addEventListener("mousedown", (ev) => { if (ev.target === $("bigview") || ev.target.classList.contains("stage")) closeBigView(); });
}

export const isBigViewOpen = () => !$("bigview").hidden;

export function openBigView(entry, pos, total) {
  if (!entry) return;
  clearTimeout(closing);
  const box = $("bigview");
  const r = hooks.origin();
  if (r) box.style.setProperty("--from", `${r.left + r.width / 2}px ${r.top + r.height / 2}px`);
  box.hidden = false;
  show(entry, pos, total);
  requestAnimationFrame(() => box.classList.add("in"));
}

export function closeBigView() {
  const box = $("bigview");
  if (box.hidden) return;
  seq++;
  box.classList.remove("in");
  for (const m of box.querySelectorAll("video, audio")) m.pause();
  clearTimeout(closing);
  closing = setTimeout(() => { box.hidden = true; box.querySelector(".stage").replaceChildren(); }, 150);
  $("list").focus();
}

/** Keys while the big view is open. Returns true when handled. */
export function bigViewKey(ev) {
  if (!isBigViewOpen()) return false;
  const k = ev.key;
  if (k === "Escape" || k === " ") { closeBigView(); return true; }
  if (k === "ArrowRight" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowUp") {
    const next = hooks.step(k === "ArrowRight" || k === "ArrowDown" ? 1 : -1);
    if (next) show(next.entry, next.pos, next.total);
    return true;
  }
  if (k === "Enter") { const e = $("bigview").entry; closeBigView(); hooks.open(e); return true; }
  return true; // nothing else reaches the list while it is open
}

function show(e, pos, total) {
  const box = $("bigview");
  box.entry = e;
  const my = ++seq;
  const stage = box.querySelector(".stage");
  const ext = extOf(e.name);
  let content;
  if (e.kind === "file" && IMAGE_EXTS.has(ext)) {
    content = el("img", { src: convertFileSrc(e.path), alt: "", draggable: "false" });
    content.onerror = () => stage.replaceChildren(fallback(e));
  } else if (e.kind === "file" && VIDEO_EXTS.has(ext)) {
    content = el("video", { src: convertFileSrc(e.path), controls: true, autoplay: true });
    content.onerror = () => stage.replaceChildren(fallback(e));
  } else if (e.kind === "file" && AUDIO_EXTS.has(ext)) {
    content = el("div", { class: "card" }, iconFor(e), el("audio", { src: convertFileSrc(e.path), controls: true, autoplay: true }));
  } else {
    content = fallback(e);
    if (e.kind === "file" && TEXT_EXTS.has(ext)) {
      invoke("preview_text", { path: e.path }).then((text) => {
        if (my !== seq || text == null) return;
        stage.replaceChildren(el("pre", { class: "text" }, text));
      }).catch(() => {});
    }
  }
  stage.replaceChildren(content);
  const dot = e.kind === "dir" ? -1 : e.name.lastIndexOf(".");
  box.querySelector(".caption").replaceChildren(
    el("span", { class: "name" }, dot > 0 ? e.name.slice(0, dot) : e.name, dot > 0 ? el("span", { class: "ext" }, e.name.slice(dot)) : null),
    el("span", { class: "facts" }, [e.kind === "dir" ? null : fmtSize(e.size), fmtDate(e.modified_unix_ms)].filter(Boolean).join("　")),
    el("span", { class: "pos" }, `${pos + 1} / ${total}`));
}

const fallback = (e) => el("div", { class: "card" }, iconFor(e));
