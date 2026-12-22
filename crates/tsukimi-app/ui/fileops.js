// Copy, cut, paste and drop.
//
// On Windows the clipboard is shared with Explorer (CF_HDROP), so a copy
// here can be pasted there and the other way round. Elsewhere the window
// keeps its own clipboard.
//
// A paste or a drop is one step in the journal: one Ctrl+Z puts every file
// back. Replacing a file sends the old one to Tsukimi's trash first, so
// even a replace can be undone.

import { $, el, invoke, toast, join, baseName, parentOf, fmtSize, fmtDate } from "./common.js";
import { iconFor } from "./icons.js";
import { freeName, rootOf, isInside } from "./names.js";
import { followMoves } from "./labels.js";

const SHARED_CLIPBOARD = /Windows/.test(navigator.userAgent);

let own = null; // { paths, cut } when the shared clipboard is not available
let sharedWorks = SHARED_CLIPBOARD;
let hooks = { refresh: () => {}, select: () => {}, render: () => {} };
const cutPaths = new Set();

export function initFileOps(h) { hooks = h; }

/** Items that were cut and not pasted yet are drawn faded. */
export const isCut = (path) => cutPaths.has(path);

export async function toClipboard(paths, cut) {
  if (!paths.length) return;
  own = { paths, cut };
  cutPaths.clear();
  if (cut) for (const p of paths) cutPaths.add(p);
  if (SHARED_CLIPBOARD) {
    try { await invoke("clip_write", { paths, cut }); sharedWorks = true; }
    catch (e) { sharedWorks = false; toast("クリップボードに入れられなかった（このウィンドウの中では貼り付けられる）: " + e); }
  }
  hooks.render();
  toast(`${paths.length} 個を${cut ? "切り取った" : "コピーした"}`);
}

async function readClipboard() {
  if (SHARED_CLIPBOARD && sharedWorks) {
    try {
      const c = await invoke("clip_read");
      // The person may have copied something else (text) since: then there
      // is nothing to paste, even if this window copied files earlier.
      return c && c.paths.length ? c : null;
    } catch { /* fall back to our own */ }
  }
  return own;
}

export async function pasteInto(dir) {
  const c = await readClipboard();
  if (!c) return toast("貼り付けるファイルがない");
  const ok = await transfer(c.cut ? "move" : "copy", c.paths, dir);
  if (ok && c.cut) {
    own = null; cutPaths.clear();
    if (SHARED_CLIPBOARD && sharedWorks) invoke("clip_clear").catch(() => {});
    hooks.render();
  }
}

/** Default action of a drop, like Explorer: same drive moves, another drive copies. Ctrl copies, Shift moves. */
export function dropMode(ev, paths, dir) {
  if (ev.ctrlKey) return "copy";
  if (ev.shiftKey) return "move";
  return paths.every((p) => rootOf(p) === rootOf(dir)) ? "move" : "copy";
}


/**
 * Copy or move `paths` into `dir`. Asks what to do when names are taken.
 * Returns true when anything was done.
 */
export async function transfer(mode, paths, dir) {
  if (mode === "move") paths = paths.filter((p) => parentOf(p) !== dir); // already there
  if (!paths.length) { toast("同じフォルダには移動できない"); return false; }
  const into = paths.find((p) => isInside(dir, p));
  if (into) { toast(`「${baseName(into)}」を自分の中には入れられない`); return false; }

  let existing;
  try { existing = await invoke("list_dir", { path: dir }); }
  catch (e) { toast("貼り付け先を開けなかった: " + e); return false; }
  const taken = new Map(existing.map((e) => [e.name.toLowerCase(), e]));

  const items = [];
  const clashes = [];
  for (const from of paths) {
    const name = baseName(from);
    if (mode === "copy" && parentOf(from) === dir) {
      // Copy into the same folder: a new name, like Explorer's "- コピー".
      items.push({ from, to: join(dir, freeName(name, taken, " - コピー")), replace: false });
      continue;
    }
    const there = taken.get(name.toLowerCase());
    if (there) clashes.push({ from, name, there });
    else { items.push({ from, to: join(dir, name), replace: false }); taken.set(name.toLowerCase(), true); }
  }

  if (clashes.length) {
    const sources = await invoke("stat_many", { paths: clashes.map((c) => c.from) }).catch(() => []);
    clashes.forEach((c, i) => { c.source = sources[i]; });
    const choices = await askClashes(clashes, mode);
    if (!choices) return false;
    clashes.forEach((c, i) => {
      const how = choices[i];
      if (how === "replace") items.push({ from: c.from, to: c.there.path, replace: true });
      else if (how === "both") items.push({ from: c.from, to: join(dir, freeName(c.name, taken, "")), replace: false });
    });
  }
  if (!items.length) return false;

  const verb = mode === "copy" ? "コピー" : "移動";
  hooks.status?.(`${items.length} 個を${verb}中…`);
  let r;
  try { r = await invoke("transfer", { mode, items }); }
  catch (e) { toast(`${verb}できなかった: ` + e); hooks.status?.(null); hooks.refresh(); return false; }
  hooks.status?.(null);
  if (r.failed.length) {
    toast(`${r.done} 個を${verb}、${r.failed.length} 個はできなかった: ${baseName(r.failed[0].from)} — ${r.failed[0].error}`);
  } else {
    toast(`${r.done} 個を${verb}した（Ctrl+Z で戻せる）`);
  }
  const failed = new Set(r.failed.map((f) => f.from));
  const ok = items.filter((it) => !failed.has(it.from));
  if (mode === "move") followMoves(ok.map((it) => [it.from, it.to]));
  hooks.select(dir, ok.map((it) => it.to));
  hooks.refresh();
  return r.done > 0;
}

// ---------- name clash dialog ----------
// One row per clash: the incoming file on the left, the one already there
// on the right, the newer of the two marked. Each row picks replace / keep
// both / skip; the top row sets all of them at once.

const CHOICES = [["replace", "置き換え"], ["both", "両方残す"], ["skip", "とばす"]];

function askClashes(clashes, mode) {
  const dlg = $("clash");
  const picks = clashes.map(() => "both");
  const seg = (get, set, cls = "") => {
    const box = el("div", { class: "seg " + cls, role: "radiogroup" });
    const draw = () => box.replaceChildren(...CHOICES.map(([v, label]) =>
      el("button", { type: "button", class: get() === v ? "on" : "", "aria-checked": String(get() === v), role: "radio",
        onclick: () => { set(v); drawAll(); } }, label)));
    box.draw = draw;
    return box;
  };
  const side = (info, cls) => el("div", { class: "side " + cls },
    el("div", {}, info ? fmtSize(info.size ?? 0) : "—"),
    el("div", {}, info ? fmtDate(info.modified_unix_ms) : ""));
  const rows = clashes.map((c, i) => {
    const a = c.source?.modified_unix_ms ?? 0, b = c.there.modified_unix_ms ?? 0;
    const s = seg(() => picks[i], (v) => { picks[i] = v; });
    return { s, el: el("div", { class: "clash-row" },
      el("div", { class: "who" }, iconFor(c.there), el("span", {}, c.name)),
      side(c.source, "incoming" + (a > b ? " newer" : "")),
      el("span", { class: "vs" }, "→"),
      side(c.there, "present" + (b > a ? " newer" : "")),
      s) };
  });
  const all = seg(() => (picks.every((p) => p === picks[0]) ? picks[0] : null), (v) => picks.fill(v), "all");
  const drawAll = () => { all.draw(); rows.forEach((r) => r.s.draw()); };
  drawAll();

  dlg.replaceChildren(el("form", { method: "dialog" },
    el("h2", {}, `${clashes.length} 個の名前がもう使われてる`),
    el("div", { class: "clash-head" }, el("span", {}, mode === "copy" ? "コピーするもの" : "移動するもの"), el("span", {}, "今あるもの"), clashes.length > 1 ? all : null),
    el("div", { class: "clash-list" }, ...rows.map((r) => r.el)),
    el("menu", {}, el("button", { value: "cancel" }, "キャンセル"), el("button", { value: "ok", class: "primary" }, "決定"))));
  dlg.showModal();
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === "ok" ? picks : null);
  });
}
