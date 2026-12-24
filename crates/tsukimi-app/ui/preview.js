// Preview pane (Alt+P): shows the item under the cursor. Images, video,
// audio and PDFs are shown by the webview itself; text is read by the
// engine (first 256 KB); anything else gets its shell thumbnail.

import { $, el, invoke, convertFileSrc, fmtSize, fmtDate, settings, saveSettings } from "./common.js";
import { iconFor } from "./icons.js";
import { typeName, previewKind } from "./types.js";

let hooks = { sizeOf: () => undefined };
let shownPath = null;
let token = 0;
let timer = null;

export function initPreview(h) {
  hooks = { ...hooks, ...h };
  const pane = el("aside", { id: "preview" },
    el("div", { class: "pv-grip", title: "ドラッグで幅を変える" }),
    el("div", { class: "pv-body" }));
  $("main").append(pane);
  pane.querySelector(".pv-grip").addEventListener("pointerdown", startResize);
  apply();
}

function apply() {
  const on = !!settings.view.preview;
  $("main").classList.toggle("with-preview", on);
  $("main").style.setProperty("--pw", (settings.view.previewW ?? 340) + "px");
  if (!on) { shownPath = null; $("preview").querySelector(".pv-body").replaceChildren(); }
}

export function togglePreview() {
  settings.view.preview = !settings.view.preview;
  saveSettings();
  apply();
  dispatchEvent(new Event("resize"));
}

function startResize(ev) {
  ev.preventDefault();
  const startX = ev.clientX, startW = settings.view.previewW ?? 340;
  const move = (e) => {
    settings.view.previewW = Math.max(200, Math.min(innerWidth - 500, Math.round(startW - (e.clientX - startX))));
    $("main").style.setProperty("--pw", settings.view.previewW + "px");
  };
  const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); saveSettings(); dispatchEvent(new Event("resize")); };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
}

/** Called whenever the cursor may have moved. Cheap when nothing changed. */
export function updatePreview(entry) {
  if (!settings.view.preview) return;
  const key = entry ? entry.path + "|" + entry.modified_unix_ms + "|" + (hooks.sizeOf(entry)?.bytes ?? "") : null;
  if (key === shownPath) return;
  shownPath = key;
  // Holding an arrow key moves through many files: wait until it settles.
  clearTimeout(timer);
  timer = setTimeout(() => show(entry), 90);
}

function info(rows) {
  return el("dl", { class: "pv-info" }, ...rows.filter(([, v]) => v).flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, v)]));
}

async function show(e) {
  const my = ++token;
  const body = $("preview").querySelector(".pv-body");
  if (!e) { body.replaceChildren(el("p", { class: "pv-empty" }, "選んだものをここに表示")); return; }
  const kind = previewKind(e);
  const src = convertFileSrc(e.path);
  let view;
  switch (kind) {
    case "image": view = el("img", { class: "pv-media", src, alt: "", draggable: "false" }); break;
    case "video": view = el("video", { class: "pv-media", src, controls: true, preload: "metadata" }); break;
    case "audio": view = el("audio", { class: "pv-audio", src, controls: true, preload: "metadata" }); break;
    case "pdf": view = el("iframe", { class: "pv-pdf", src, title: e.name }); break;
    case "text": view = el("pre", { class: "pv-text" }, "読み込み中…"); break;
    default: {
      const big = el("div", { class: "pv-icon" }, iconFor(e));
      if (navigator.userAgent.includes("Windows") && e.kind === "file") {
        const img = el("img", { class: "pv-media", alt: "", draggable: "false", src: convertFileSrc(e.path, "thumb") + "?s=" + Math.round(320 * devicePixelRatio) });
        img.onload = () => big.replaceWith(img);
      }
      view = big;
    }
  }
  if (view.tagName === "IMG" || view.tagName === "VIDEO") view.onerror = () => view.replaceWith(el("div", { class: "pv-icon" }, iconFor(e)));
  const size = e.kind === "dir" ? hooks.sizeOf(e) : null;
  body.replaceChildren(
    el("div", { class: "pv-view" + (kind === "pdf" ? " pdf" : kind === "text" ? " text" : "") }, view),
    el("div", { class: "pv-name", title: e.name }, e.name),
    info([
      ["種類", typeName(e)],
      ["サイズ", e.kind === "dir" ? (size ? `${fmtSize(size.bytes)}（${size.files.toLocaleString()} 個のファイル）` : "計算中…") : fmtSize(e.size)],
      ["更新日時", fmtDate(e.modified_unix_ms)],
      ["作成日時", fmtDate(e.created_unix_ms)],
    ]));
  if (kind === "text") {
    try {
      const r = await invoke("peek_text", { path: e.path, max: 256 * 1024 });
      if (my !== token) return;
      if (r.binary) view.replaceWith(el("div", { class: "pv-icon" }, iconFor(e)));
      else {
        view.textContent = r.text + (r.truncated ? "\n…（ここまで）" : "");
        if (r.encoding && r.encoding !== "UTF-8") body.querySelector(".pv-info").append(el("dt", {}, "文字コード"), el("dd", {}, r.encoding));
      }
    } catch (err) {
      if (my === token) view.textContent = "読めなかった: " + err;
    }
  }
}
