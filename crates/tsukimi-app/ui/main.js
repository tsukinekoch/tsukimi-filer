// Tsukimi UI.
//
// Stability rules (the whole point of this app):
// 1. Nothing here waits on the disk. Every backend call is async; the UI
//    keeps responding while it runs.
// 2. Every tab owns its own load sequence number. A result that arrives
//    after the tab moved on, or after the tab was closed, is dropped.
// 3. Switching tabs only swaps in-memory state and re-renders. It never
//    awaits anything, so it cannot hang.
// 4. Large folders are rendered virtually: only visible rows exist in the DOM.

import {
  $, el, invoke, convertFileSrc, parentOf, join, baseName, crumbsOf, fmtSize, fmtDate, toast, ask,
  showMenu, settings, loadSettings, saveSettings,
} from "./common.js";
import { iconFor, extOf, IMAGE_EXTS } from "./icons.js";
import { initSidebar, renderSidebar, pinMenu } from "./sidebar.js";
import { beginDrag, registerDropZone, dropMode, modeLabel, initExternalDrops } from "./dnd.js";
import { applyLook, openAppearance, setBackgroundImage } from "./appearance.js";
import { openBatchRename } from "./rename-dialog.js";
import { initTransfers, copyToClipboard, paste, transfer, cutPaths } from "./transfer-ui.js";
import { openHistory, openTrash, undoLast, redoLast, deleteItems, setDeleteTarget } from "./history-ui.js";
import { typeName, groupOf, GROUPS } from "./types.js";
import { initPreview, updatePreview, togglePreview } from "./preview.js";
import { newWindow, openSystemDialog, syncSystemSettings } from "./system-ui.js";
import { clampZoom, wheelFactor, metrics, textScale, anchoredScrollTop } from "./zoom.js";

const GRID_PAD = 4;
const SIZE_WORKERS = 2;

const state = { tabs: [], active: null, nextId: 1 };
const sizeCache = new Map(); // folder path -> DirSize | null
const sizeQueue = [];
let sizeRunning = 0;

const tab = () => state.tabs.find((t) => t.id === state.active);
const mode = () => settings.view.mode;
const zoomOf = (m = mode()) => clampZoom(m, settings.view.zoom?.[m] ?? 1);
const rowH = () => metrics("details", zoomOf("details")).row;

// ---------- tabs ----------
function newTab(path, activate = true) {
  const t = {
    id: state.nextId++, path, back: [], fwd: [], entries: [], view: [], filter: "", search: null,
    status: "loading", error: null, seq: 0, selected: new Set(), cursor: 0, anchor: 0, scrollTop: 0,
  };
  state.tabs.push(t);
  if (activate) state.active = t.id;
  load(t);
  renderAll();
  return t;
}

function closeTab(id) {
  // Closing the last tab closes the window, like Explorer.
  if (state.tabs.length === 1) { window.__TAURI__.window.getCurrentWindow().close(); return; }
  const i = state.tabs.findIndex((t) => t.id === id);
  state.tabs.splice(i, 1); // any in-flight load for it is ignored (rule 2)
  if (state.active === id) state.active = state.tabs[Math.max(0, i - 1)].id;
  renderAll();
}

function activate(id) {
  const cur = tab();
  if (cur) cur.scrollTop = $("list").scrollTop;
  state.active = id;
  renderAll();
  $("list").scrollTop = tab().scrollTop;
  $("list").focus();
}

function cycleTab(dir) {
  const i = state.tabs.findIndex((t) => t.id === state.active);
  activate(state.tabs[(i + dir + state.tabs.length) % state.tabs.length].id);
}

// ---------- navigation ----------
function navigate(t, path, { push = true } = {}) {
  if (!path) return;
  if (push && t.path !== path) { t.back.push(t.path); t.fwd = []; }
  t.path = path;
  t.filter = ""; t.search = null;
  t.selected.clear(); t.cursor = 0; t.anchor = 0; t.scrollTop = 0;
  load(t);
  if (t.id === state.active) { $("list").scrollTop = 0; renderAll(); }
}

async function load(t, { keepSelection = false } = {}) {
  const seq = ++t.seq;
  const path = t.path;
  t.status = "loading"; t.error = null;
  if (t.id === state.active) renderTabs();
  try {
    const entries = await invoke("list_dir", { path });
    if (seq !== t.seq || !state.tabs.includes(t)) return; // stale (rule 2)
    t.entries = entries;
    t.status = "ok";
    if (!keepSelection) t.selected.clear();
  } catch (e) {
    if (seq !== t.seq || !state.tabs.includes(t)) return;
    t.entries = []; t.status = "error"; t.error = String(e);
  }
  rebuildView(t);
  if (t.id === state.active) { renderAll(); queueSizes(t); }
  else renderTabs();
}

const FILTER_TOKEN = /^-|^(ext|size|modified|date|created|content|type|kind|拡張子|サイズ|更新|更新日|作成|作成日|中身|内容|種類):/;

function rebuildView(t) {
  let items = t.search ? t.search.hits : t.entries;
  t.hiddenCount = 0;
  if (!settings.view.showHidden) {
    const shown = items.filter((e) => !e.hidden);
    t.hiddenCount = items.length - shown.length;
    items = shown;
  }
  if (!t.search && t.filter) {
    // Filters such as ext:pdf or size:>1MB only work with Enter (search
    // below this folder), so typing them does not empty the list.
    const terms = t.filter.toLowerCase().split(/\s+/).filter((x) => x && !FILTER_TOKEN.test(x));
    items = items.filter((e) => terms.every((x) => e.name.toLowerCase().includes(x)));
  }
  const { key, desc } = settings.sort;
  const size = (e) => (e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? -1 : e.size ?? -1);
  const byName = (a, b) => a.name.localeCompare(b.name, "ja", { numeric: true, sensitivity: "base" });
  const cmp = {
    name: byName,
    size: (a, b) => size(a) - size(b),
    modified: (a, b) => (a.modified_unix_ms ?? 0) - (b.modified_unix_ms ?? 0),
    created: (a, b) => (a.created_unix_ms ?? 0) - (b.created_unix_ms ?? 0),
    type: (a, b) => typeName(a).localeCompare(typeName(b), "ja") || byName(a, b),
    location: (a, b) => a.path.localeCompare(b.path, "ja", { numeric: true }),
  }[key] ?? byName;
  const gkey = settings.view.group ?? "none";
  const gOf = new Map();
  if (gkey !== "none") for (const e of items) gOf.set(e, groupOf(gkey, e, size));
  t.view = [...items].sort((a, b) => {
    if (gkey !== "none") {
      const [ra, la] = gOf.get(a), [rb, lb] = gOf.get(b);
      if (ra !== rb) return ra - rb;
      if (la !== lb) return la < lb ? -1 : 1;
    }
    const da = a.kind === "dir" ? 0 : 1, db = b.kind === "dir" ? 0 : 1;
    if (da !== db) return da - db;
    return desc ? -cmp(a, b) : cmp(a, b);
  });
  // Runs of items in the same group: [{ start, end, label }].
  t.groups = [];
  for (let i = 0; i < t.view.length; i++) {
    const label = gkey === "none" ? null : gOf.get(t.view[i])[1];
    const g = t.groups[t.groups.length - 1];
    if (g && g.label === label) g.end = i + 1;
    else t.groups.push({ start: i, end: i + 1, label });
  }
  t.cursor = Math.min(t.cursor, Math.max(0, t.view.length - 1));
}

// ---------- search ----------
async function deepSearch(t, query) {
  if (!query.trim()) return;
  const seq = ++t.seq;
  t.search = { query, status: "loading", hits: [], truncated: false };
  t.selected.clear(); t.cursor = 0;
  rebuildView(t); renderAll();
  try {
    const r = await invoke("search", { root: t.path, query, offsetMin: -new Date().getTimezoneOffset() });
    if (seq !== t.seq || !state.tabs.includes(t) || !t.search) return;
    if (r.cancelled) return;
    t.search = { query, status: "ok", hits: r.hits, truncated: r.truncated };
  } catch (e) {
    if (seq !== t.seq || !t.search) return;
    t.search = { query, status: "error", hits: [], truncated: false, error: String(e) };
  }
  rebuildView(t);
  if (t.id === state.active) renderAll(); else renderTabs();
}

function clearSearch(t) {
  $("search").value = "";
  const hadSearch = !!t.search;
  t.filter = ""; t.search = null;
  if (hadSearch) { invoke("cancel_search"); t.seq++; t.status = "ok"; }
  rebuildView(t); renderAll();
}

// ---------- folder sizes (background, never blocking) ----------
function queueSizes(t) {
  sizeQueue.length = 0; // only the folder on screen matters
  if (t.search) return;
  for (const e of t.view) if (e.kind === "dir" && !sizeCache.has(e.path)) sizeQueue.push(e.path);
  pumpSizes();
}
function pumpSizes() {
  while (sizeRunning < SIZE_WORKERS && sizeQueue.length) {
    const path = sizeQueue.shift();
    sizeRunning++;
    invoke("folder_size", { path })
      .then((s) => sizeCache.set(path, s))
      .catch(() => sizeCache.set(path, null))
      .finally(() => { sizeRunning--; scheduleRows(); pumpSizes(); });
  }
}

// ---------- layout ----------
function columns(t) {
  const c = settings.view.cols;
  const show = settings.view.show ?? {};
  const cols = [["name", "名前", c.name], ["size", "サイズ", c.size]];
  if (show.type) cols.push(["type", "種類", c.type ?? 130]);
  cols.push(["modified", "更新日時", c.modified]);
  if (show.created) cols.push(["created", "作成日時", c.created ?? 150]);
  if (t.search) cols.push(["location", "場所", c.location]);
  return cols;
}

function applyColumns(t) {
  const cols = columns(t);
  // Widths are stored at 100%. The short columns grow with the details
  // zoom so sizes and dates are not cut off; the name column keeps its
  // width (long names already end in "…") so the row still fits.
  const z = zoomOf("details");
  const px = ([key, , w]) => Math.round(key === "name" ? w : w * z);
  $("view").style.setProperty("--cols", cols.map((c) => px(c) + "px").join(" ") + " 1fr");
}

// Where each item goes, with a heading above every group. Without
// grouping this is the plain list / grid.
function layout(t) {
  const grid = mode() !== "details";
  const g = grid ? gridMetrics() : { w: 0, h: rowH(), perRow: 1 };
  const pad = grid ? GRID_PAD : 0;
  const grouped = (t.groups ?? []).some((x) => x.label !== null);
  const headH = grouped ? Math.round(30 * textScale(mode(), zoomOf())) : 0;
  const blocks = [];
  let y = pad;
  for (const gr of t.groups ?? []) {
    const rows = Math.ceil((gr.end - gr.start) / g.perRow);
    blocks.push({ ...gr, top: y, itemsTop: y + headH });
    y += headH + rows * g.h;
  }
  const blockOf = (i) => {
    let lo = 0, hi = blocks.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (blocks[mid].start <= i) lo = mid; else hi = mid - 1; }
    return blocks[lo];
  };
  return {
    ...g, headH, blocks, height: y + pad,
    pos(i) {
      const b = blockOf(i);
      if (!b) return { x: pad, y: pad };
      const k = i - b.start;
      return { x: pad + (k % g.perRow) * g.w, y: b.itemsTop + Math.floor(k / g.perRow) * g.h };
    },
    /** Index range [first, last) of items between y0 and y1. */
    range(y0, y1) {
      let first = Infinity, last = 0;
      for (const b of blocks) {
        const rows = Math.ceil((b.end - b.start) / g.perRow);
        const bottom = b.itemsTop + rows * g.h;
        if (bottom < y0 || b.top > y1) continue;
        const r0 = Math.max(0, Math.floor((y0 - b.itemsTop) / g.h));
        const r1 = Math.min(rows, Math.ceil((y1 - b.itemsTop) / g.h));
        first = Math.min(first, b.start + r0 * g.perRow);
        last = Math.max(last, Math.min(b.end, b.start + r1 * g.perRow));
      }
      return first === Infinity ? [0, 0] : [first, last];
    },
  };
}

function gridMetrics() {
  const list = $("list");
  const { w, h } = metrics(mode(), zoomOf());
  const perRow = Math.max(1, Math.floor((list.clientWidth - 2 * GRID_PAD) / w));
  return { w, h, perRow };
}

// ---------- rendering ----------
function renderAll() {
  renderTabs(); renderToolbar(); renderSidebar(); renderList(); renderStatus();
  updatePreview(cursorEntry(tab()));
}

function renderTabs() {
  $("tabs").replaceChildren(...state.tabs.map((t) => {
    const e = el("div", { class: "tab" + (t.id === state.active ? " active" : ""), title: t.path, dataset: { tab: t.id } },
      el("span", { class: "title" }, (t.search ? "🔍 " : "") + baseName(t.path)),
      t.status === "loading" || t.search?.status === "loading" ? el("span", { class: "busy" }) : null,
      el("button", { class: "close", title: "閉じる (Ctrl+W)", onclick: () => closeTab(t.id) }, "✕"));
    e.onmousedown = (ev) => {
      if (ev.button === 1) { ev.preventDefault(); closeTab(t.id); }
      else if (ev.button === 0 && !ev.target.closest(".close")) activate(t.id);
    };
    e.onpointerdown = (ev) => { if (!ev.target.closest(".close")) beginDrag(ev, { kind: "tab", id: t.id, label: baseName(t.path), icons: [iconFor({ kind: "dir", name: baseName(t.path) })] }); };
    return e;
  }));
}

function renderToolbar() {
  const t = tab();
  if (document.activeElement !== $("address")) $("address").value = t.path;
  renderCrumbs(t);
  if (document.activeElement !== $("search")) $("search").value = t.search?.query ?? t.filter;
  $("search-clear").hidden = !(t.filter || t.search);
  $("back").disabled = !t.back.length;
  $("forward").disabled = !t.fwd.length;
  $("up").disabled = !parentOf(t.path);
  for (const b of $("viewmodes").children) b.classList.toggle("on", b.dataset.mode === mode());
}

function renderList() {
  const t = tab();
  const grid = mode() !== "details";
  $("view").classList.toggle("grid-mode", grid);
  $("rows").className = grid ? "grid " + mode() : "";
  applyZoomStyle();
  $("header").hidden = grid;
  if (!grid) {
    applyColumns(t);
    $("header").replaceChildren(...columns(t).map(([key, label]) => {
      const h = el("div", { dataset: { sort: key, col: key }, class: settings.sort.key === key ? "sorted" + (settings.sort.desc ? " desc" : "") : "" },
        label, el("span", { class: "grip", dataset: { col: key }, title: "ドラッグで幅を変える" }));
      return h;
    }));
  }
  const n = t.view.length;
  if (grid) {
    $("spacer").style.height = layout(t).height + "px";
  } else {
    $("spacer").style.height = layout(t).height + "px";
  }
  const msg = $("message");
  const s = t.search;
  let text = null, error = false;
  if (s?.status === "error") { text = "検索できなかった: " + s.error; error = true; }
  else if (s?.status === "loading" && !n) text = `「${s.query}」をサブフォルダまで検索中…`;
  else if (s?.status === "ok" && !n) text = `「${s.query}」は見つからなかった`;
  else if (!s && t.status === "error") { text = "開けなかった: " + t.error; error = true; }
  else if (!s && t.status === "loading" && !n) text = "読み込み中…";
  else if (!s && t.status === "ok" && !n) text = t.filter ? `「${t.filter}」に合うものはない` : "空のフォルダ";
  msg.hidden = text === null;
  msg.classList.toggle("error", error);
  msg.textContent = text ?? "";
  renderRows();
}

let rowsScheduled = false;
function scheduleRows() {
  if (rowsScheduled) return;
  rowsScheduled = true;
  requestAnimationFrame(() => { rowsScheduled = false; renderRows(); renderStatus(); updatePreview(cursorEntry(tab())); });
}

function nameCell(e, cls) {
  // Extension in its own span so it can have its own color.
  if (e.kind === "dir") return el("div", { class: cls }, el("span", { class: "stem" }, e.name));
  const dot = e.name.lastIndexOf(".");
  return el("div", { class: cls },
    el("span", { class: "stem" }, dot > 0 ? e.name.slice(0, dot) : e.name),
    dot > 0 ? el("span", { class: "ext" }, e.name.slice(dot)) : null);
}

function sizeText(e) {
  if (e.kind !== "dir") return { text: fmtSize(e.size) };
  const s = sizeCache.get(e.path);
  if (s === undefined) return { text: "…", pending: true };
  return { text: s ? fmtSize(s.bytes) : "—" };
}

function cellFor(key, e, t) {
  switch (key) {
    case "name": return el("div", { class: "namecell" }, iconFor(e), nameCell(e, "name"));
    case "size": { const sz = sizeText(e); return el("div", { class: "size" + (sz.pending ? " pending" : "") }, sz.text); }
    case "type": return el("div", { class: "type" }, typeName(e));
    case "modified": return el("div", { class: "modified" }, fmtDate(e.modified_unix_ms));
    case "created": return el("div", { class: "modified" }, fmtDate(e.created_unix_ms));
    case "location": return el("div", { class: "location", title: e.path }, parentOf(e.path) ?? "");
    default: return el("div");
  }
}

// Shell thumbnails (videos, PDFs, Office files…) exist on Windows only.
const SHELL_THUMBS = navigator.userAgent.includes("Windows");

function thumbFor(e) {
  const ext = extOf(e.name);
  const isImage = e.kind === "file" && IMAGE_EXTS.has(ext);
  const size = mode() === "large" ? 256 : 128;
  const src = e.kind !== "file" ? null
    : SHELL_THUMBS ? convertFileSrc(e.path, "thumb") + "?s=" + Math.round(size * devicePixelRatio)
    : isImage ? convertFileSrc(e.path) : null;
  if (!src) return el("div", { class: "thumb" }, iconFor(e));
  const thumb = el("div", { class: "thumb image" + (SHELL_THUMBS && !isImage ? " shell" : "") },
    el("img", { src, loading: "lazy", decoding: "async", alt: "", draggable: "false" }));
  thumb.firstChild.onerror = () => { thumb.className = "thumb"; thumb.replaceChildren(iconFor(e)); };
  return thumb;
}

function renderRows() {
  const t = tab();
  const list = $("list");
  const frag = document.createDocumentFragment();
  const L = layout(t);
  const margin = (mode() === "details" ? 8 : 2) * L.h;
  const [first, last] = L.range(list.scrollTop - margin, list.scrollTop + list.clientHeight + margin);
  if (L.headH) {
    for (const b of L.blocks) {
      if (b.top + L.headH < list.scrollTop - margin || b.top > list.scrollTop + list.clientHeight + margin) continue;
      const h = el("div", { class: "group-head" }, el("span", {}, b.label), el("span", { class: "count" }, `${b.end - b.start}`));
      h.style.top = b.top + "px";
      h.style.height = L.headH + "px";
      frag.append(h);
    }
  }
  const cols = mode() === "details" ? columns(t).map((c) => c[0]) : null;
  for (let i = first; i < last; i++) {
    const e = t.view[i];
    const cls = e.kind + (e.hidden ? " hidden-item" : "") + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "") + (cutPaths.has(e.path) ? " cut" : "");
    const p = L.pos(i);
    if (cols) {
      const row = el("div", { class: "row " + cls, dataset: { index: i } }, ...cols.map((k) => cellFor(k, e, t)));
      row.style.top = p.y + "px";
      frag.append(row);
    } else {
      const tile = el("div", { class: "tile " + cls, dataset: { index: i }, title: e.path },
        thumbFor(e), nameCell(e, "label"),
        mode() === "large" ? el("div", { class: "meta" }, sizeText(e).text) : null);
      tile.style.left = p.x + "px";
      tile.style.top = p.y + "px";
      tile.style.width = L.w - 6 + "px";
      tile.style.height = L.h - 6 + "px";
      frag.append(tile);
    }
  }
  $("rows").replaceChildren(frag);
}

function renderStatus() {
  const t = tab();
  const parts = [];
  if (t.search) {
    const s = t.search;
    parts.push(s.status === "loading" ? `「${s.query}」を検索中…` : `「${s.query}」${t.view.length} 件${s.truncated ? "（多すぎるので途中まで）" : ""}`);
  } else {
    parts.push(t.filter ? `${t.view.length} / ${t.entries.length} 項目` : `${t.view.length} 項目`);
  }
  if (t.hiddenCount) parts.push(`隠し ${t.hiddenCount} 個`);
  if (t.selected.size) {
    let bytes = 0;
    for (const e of t.view) if (t.selected.has(e.path)) bytes += e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? 0 : e.size ?? 0;
    parts.push(`${t.selected.size} 個選択 (${fmtSize(bytes)})`);
  }
  if (sizeQueue.length || sizeRunning) parts.push(`容量を計算中… 残り ${sizeQueue.length + sizeRunning}`);
  $("status").textContent = parts.join("　");
}

// ---------- actions ----------
const selectedEntries = (t) => t.view.filter((e) => t.selected.has(e.path));
const cursorEntry = (t) => t.view[t.cursor];
function targets(t) {
  const sel = selectedEntries(t);
  return sel.length ? sel : [cursorEntry(t)].filter(Boolean);
}

function openEntry(t, e) {
  if (!e) return;
  if (e.kind === "dir") navigate(t, e.path);
  else invoke("open_path", { path: e.path }).catch((err) => toast("開けなかった: " + err));
}

async function trashSelected(permanent = false) {
  const items = targets(tab());
  if (await deleteItems(items.map((e) => e.path), { permanent })) refreshAll();
}

async function renameItems() {
  const t = tab();
  const items = targets(t);
  if (!items.length) return;
  if (items.length > 1) {
    const parents = new Set(items.map((e) => parentOf(e.path)));
    if (parents.size > 1) return toast("一括変更は同じフォルダの中のものだけ選んでね");
    return openBatchRename(items, t.search ? items : t.entries, [...parents][0], refreshAll);
  }
  const e = items[0];
  const name = await ask("新しい名前", e.name);
  if (!name || name === e.name) return;
  try { await invoke("rename", { path: e.path, newName: name }); }
  catch (err) { toast("名前を変えられなかった: " + err); }
  refreshAll();
}

async function newFolder() {
  const t = tab();
  const name = await ask("新しいフォルダの名前", "新しいフォルダ");
  if (!name) return;
  try { await invoke("mkdir", { path: join(t.path, name) }); }
  catch (err) { toast("作れなかった: " + err); }
  refreshAll();
}

async function newFile() {
  const t = tab();
  const name = await ask("新しいファイルの名前", "新しいテキスト ドキュメント.txt");
  if (!name) return;
  try { await invoke("create_file", { path: join(t.path, name) }); }
  catch (err) { toast("作れなかった: " + err); }
  refreshAll();
}

async function createShortcuts(items, dir) {
  let failed = 0;
  for (const e of items) {
    try { await invoke("create_shortcut", { target: e.path, dir }); }
    catch (err) { failed++; toast("ショートカットを作れなかった: " + err); }
  }
  if (!failed) toast(items.length === 1 ? "ショートカットを作った" : `ショートカットを ${items.length} 個作った`);
  refreshAll();
}

function toggleHidden() {
  settings.view.showHidden = !settings.view.showHidden;
  saveSettings();
  for (const t of state.tabs) rebuildView(t);
  renderAll();
  toast(settings.view.showHidden ? "隠しファイルを表示中" : "隠しファイルを隠した");
}

const isZip = (e) => e.kind === "file" && extOf(e.name) === "zip";

async function undo() { await undoLast(); refreshAll(); }
async function redo() { await redoLast(); refreshAll(); }

function historyMenu(ev) {
  const r = ev.currentTarget.getBoundingClientRect();
  const recycle = settings.delete?.target === "recycle";
  showMenu(r.left, r.bottom + 4, [
    { label: "履歴を見る…", action: () => openHistory({ onChange: refreshAll }) },
    { label: "Tsukimi のゴミ箱の中身…", action: () => openTrash({ onChange: refreshAll }) },
    IS_WINDOWS ? "-" : null,
    IS_WINDOWS ? { header: "Delete キーで消したものの行き先" } : null,
    IS_WINDOWS ? { label: (!recycle ? "● " : "　") + "Tsukimi のゴミ箱", action: () => setDeleteTarget("tsukimi") } : null,
    IS_WINDOWS ? { label: (recycle ? "● " : "　") + "Windows のごみ箱", action: () => setDeleteTarget("recycle") } : null,
  ].filter(Boolean));
}

function refreshAll() {
  sizeCache.clear();
  for (const t of state.tabs) {
    if (t.search) deepSearch(t, t.search.query);
    else load(t, { keepSelection: true });
  }
}

function setMode(m) {
  const t = tab();
  settings.view.mode = m;
  saveSettings();
  renderAll();
  ensureVisible(t, t.cursor);
}

// ---------- zoom (Ctrl + wheel, Ctrl+- / Ctrl+= / Ctrl+0) ----------
function applyZoomStyle() {
  const m = mode();
  const view = $("view");
  view.style.setProperty("--row", rowH() + "px");
  view.style.setProperty("--zt", textScale(m, zoomOf(m)));
}

// Item height, items per row and top padding of the current layout, for
// keeping the item under the pointer in place while zooming.
function layoutShape() {
  if (mode() === "details") return { itemH: rowH(), perRow: 1, pad: 0 };
  const { h, perRow } = gridMetrics();
  return { itemH: h, perRow, pad: GRID_PAD };
}

let zoomFactor = 1, zoomY = null, zoomScheduled = false;
/** Multiply the current mode's zoom. `y` is the pointer's offset in the list, or null for the middle. */
function zoomBy(factor, y = null) {
  zoomFactor *= factor;
  zoomY = y;
  if (zoomScheduled) return;
  zoomScheduled = true;
  // Many wheel events can arrive in one frame (touchpad pinch): apply once.
  requestAnimationFrame(() => {
    zoomScheduled = false;
    setZoom(zoomOf() * zoomFactor, zoomY);
    zoomFactor = 1;
  });
}

function setZoom(z, y = null) {
  const m = mode();
  const next = clampZoom(m, z);
  const prev = zoomOf(m);
  if (next === prev) return;
  const list = $("list");
  const at = y ?? list.clientHeight / 2;
  const before = layoutShape();
  settings.view.zoom = { ...settings.view.zoom, [m]: next };
  renderList();
  list.scrollTop = anchoredScrollTop(list.scrollTop, at, before, layoutShape());
  renderRows();
  saveSettings();
  if (Math.round(next * 100) !== Math.round(prev * 100)) toast(`大きさ ${Math.round(next * 100)}%`);
}

$("view").addEventListener("wheel", (ev) => {
  if (!ev.ctrlKey) return;
  // Without this the browser would scroll (or zoom the whole page).
  ev.preventDefault();
  const list = $("list");
  const r = list.getBoundingClientRect();
  const y = Math.min(list.clientHeight, Math.max(0, ev.clientY - r.top));
  zoomBy(wheelFactor(ev.deltaY, ev.deltaMode), y);
}, { passive: false });

// ---------- selection ----------
function ensureVisible(t, i) {
  const list = $("list");
  let top, bottom;
  const L = layout(t);
  const p = L.pos(i);
  top = p.y; bottom = p.y + L.h + (mode() === "details" ? 0 : 8);
  // Show the group heading too when the item is the first of its group.
  if (L.headH && L.blocks.some((b) => b.start === i)) top -= L.headH;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}

function setCursor(t, i, { extend = false, toggle = false } = {}) {
  if (!t.view.length) return;
  i = Math.max(0, Math.min(t.view.length - 1, i));
  t.cursor = i;
  if (extend) {
    t.selected.clear();
    const [a, b] = [Math.min(t.anchor, i), Math.max(t.anchor, i)];
    for (let k = a; k <= b; k++) t.selected.add(t.view[k].path);
  } else if (toggle) {
    const p = t.view[i].path;
    t.selected.has(p) ? t.selected.delete(p) : t.selected.add(p);
    t.anchor = i;
  } else {
    t.selected = new Set([t.view[i].path]);
    t.anchor = i;
  }
  ensureVisible(t, i);
  scheduleRows();
}

// ---------- context menus ----------
const IS_WINDOWS = navigator.userAgent.includes("Windows");

/** The Windows shell's own menu (Open with, Send to, 7-Zip…) or one of its verbs. */
async function shellMenu(paths, { verb = null, extended = false } = {}) {
  try {
    const ran = await invoke("shell_menu", { paths, verb, extended });
    if (ran) setTimeout(refreshAll, 600);
  } catch (err) {
    toast(String(err));
  }
}

function itemMenu(ev, e) {
  const t = tab();
  const items = targets(t);
  const many = items.length > 1;
  const isImage = e.kind === "file" && IMAGE_EXTS.has(extOf(e.name));
  showMenu(ev.clientX, ev.clientY, [
    { label: "開く", key: "Enter", action: () => openEntry(t, e) },
    e.kind === "dir" ? { label: "新しいタブで開く", key: "中クリック", action: () => newTab(e.path, false) } : null,
    t.search ? { label: "この場所を開く", action: () => navigate(t, parentOf(e.path)) } : null,
    "-",
    { label: "切り取り", key: "Ctrl+X", action: () => copyToClipboard(items, true) },
    { label: "コピー", key: "Ctrl+C", action: () => copyToClipboard(items, false) },
    e.kind === "dir" && !many ? { label: "このフォルダに貼り付け", key: "", action: () => paste(e.path) } : null,
    "-",
    { label: many ? `${items.length} 件の名前を一括変更` : "名前の変更", key: "F2", action: renameItems },
    { label: "zip に圧縮", action: () => invoke("start_compress", { sources: items.map((x) => x.path) }) },
    items.every(isZip) ? { label: items.length > 1 ? `${items.length} 個の zip をそれぞれ展開` : "ここに展開", action: () => items.forEach((x) => invoke("start_extract", { archive: x.path })) } : null,
    !t.search ? { label: "ショートカットを作成", action: () => createShortcuts(items, t.path) } : null,
    { label: settings.delete?.target === "recycle" && IS_WINDOWS ? "Windows のごみ箱へ" : "ゴミ箱へ", key: "Delete", action: () => trashSelected() },
    { label: "完全に削除…", key: "Shift+Delete", action: () => trashSelected(true) },
    "-",
    e.kind === "dir" ? { label: "サイドバーに追加", action: () => pinMenu(ev.clientX, ev.clientY, e.path) } : null,
    isImage ? { label: "背景画像にする", action: () => setBackgroundImage(e.path) } : null,
    { label: "パスをコピー", action: () => navigator.clipboard.writeText(items.map((x) => x.path).join("\r\n")).then(() => toast("パスをコピーした")) },
    IS_WINDOWS ? "-" : null,
    IS_WINDOWS ? { label: "Windows のメニュー", key: "Shift+右クリック", action: () => shellMenu(items.map((x) => x.path)) } : null,
    IS_WINDOWS ? { label: "プロパティ", key: "Alt+Enter", action: () => shellMenu(items.map((x) => x.path), { verb: "properties" }) } : null,
  ].filter(Boolean));
}

function backgroundMenu(ev) {
  const t = tab();
  showMenu(ev.clientX, ev.clientY, [
    { label: "貼り付け", key: "Ctrl+V", action: () => paste(t.path) },
    "-",
    { label: "新しいフォルダ", key: "Ctrl+Shift+N", action: newFolder },
    { label: "新しいファイル", key: "Ctrl+Alt+N", action: newFile },
    { label: "すべて選択", key: "Ctrl+A", action: () => { t.selected = new Set(t.view.map((e) => e.path)); scheduleRows(); } },
    { label: "再読み込み", key: "F5", action: refreshAll },
    "-",
    { header: "表示" },
    { label: (settings.view.showHidden ? "✓ " : "　") + "隠しファイルを表示", key: "Ctrl+H", action: toggleHidden },
    { label: (settings.view.preview ? "✓ " : "　") + "プレビュー", key: "Alt+P", action: togglePreview },
    { label: (mode() === "details" ? "● " : "　") + "詳細", key: "Ctrl+Shift+1", action: () => setMode("details") },
    { label: (mode() === "tiles" ? "● " : "　") + "ボックス", key: "Ctrl+Shift+2", action: () => setMode("tiles") },
    { label: (mode() === "large" ? "● " : "　") + "大きいボックス", key: "Ctrl+Shift+3", action: () => setMode("large") },
    { label: `　大きさを戻す（今 ${Math.round(zoomOf() * 100)}%）`, key: "Ctrl+0", action: () => setZoom(1) },
    "-",
    ...groupItems(),
    "-",
    { label: "このフォルダをサイドバーに追加", action: () => pinMenu(ev.clientX, ev.clientY, t.path) },
    { label: "見た目の設定…", action: openAppearance },
    { label: "新しいウィンドウ", key: "Ctrl+N", action: () => newWindow(t.path) },
    { label: "Windows との連携…", action: openSystemDialog },
    { label: "履歴…", action: () => openHistory({ onChange: refreshAll }) },
    { label: "Tsukimi のゴミ箱の中身…", action: () => openTrash({ onChange: refreshAll }) },
    IS_WINDOWS && !t.search ? "-" : null,
    IS_WINDOWS && !t.search ? { label: "このフォルダのプロパティ", action: () => shellMenu([t.path], { verb: "properties" }) } : null,
  ].filter(Boolean));
}

// ---------- events ----------
$("list").addEventListener("scroll", () => { $("header").scrollLeft = $("list").scrollLeft; scheduleRows(); }, { passive: true });
new ResizeObserver(() => { if (mode() !== "details") renderList(); else scheduleRows(); }).observe($("list"));

const itemAt = (target) => target.closest(".row, .tile");

$("rows").addEventListener("mousedown", (ev) => {
  const it = itemAt(ev.target);
  if (!it || ev.button === 1) return;
  const t = tab();
  const i = +it.dataset.index;
  // Double-click: read the click count the OS gives the second press.
  // The "dblclick" event cannot be used: the first click redraws the rows,
  // so the second press lands on a new element and the browser never
  // pairs the two clicks.
  if (ev.button === 0 && ev.detail === 2 && !ev.shiftKey && !ev.ctrlKey) { t.cursor = i; return openEntry(t, t.view[i]); }
  if (ev.button === 2 && t.selected.has(t.view[i].path)) { t.cursor = i; return; }
  // Keep a multi-selection when starting a drag on one of its items.
  if (ev.button === 0 && !ev.shiftKey && !ev.ctrlKey && t.selected.has(t.view[i].path) && t.selected.size > 1) { t.cursor = i; return; }
  setCursor(t, i, { extend: ev.shiftKey, toggle: ev.ctrlKey });
});
$("rows").addEventListener("click", (ev) => {
  const it = itemAt(ev.target);
  const t = tab();
  if (it && !ev.shiftKey && !ev.ctrlKey && t.selected.size > 1) setCursor(t, +it.dataset.index);
});
$("rows").addEventListener("auxclick", (ev) => {
  const it = itemAt(ev.target);
  if (ev.button === 1 && it) {
    const e = tab().view[+it.dataset.index];
    if (e.kind === "dir") newTab(e.path, false);
  }
});
// The picture that follows the pointer: the thumbnail on screen when there
// is one, otherwise the file's icon.
function dragIcon(e) {
  const i = tab().view.indexOf(e);
  const img = $("rows").querySelector(`[data-index="${i}"] .thumb img`);
  if (img?.complete && img.naturalWidth) return img.cloneNode();
  return iconFor(e);
}

// Dragging files: starts after a few pixels, so clicks stay clicks.
$("rows").addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 || !itemAt(ev.target) || ev.detail >= 2) return;
  beginDrag(ev, () => {
    const t = tab();
    const items = targets(t);
    if (!items.length) return null;
    return {
      kind: "files",
      paths: items.map((e) => e.path),
      dirs: items.filter((e) => e.kind === "dir").map((e) => e.path),
      label: items.length === 1 ? items[0].name : `${items.length} 個`,
      icons: items.slice(0, 3).map(dragIcon),
      count: items.length,
    };
  });
});

// Drop targets in the file list: a folder in the list, or the folder on
// screen itself (when the files come from somewhere else).
registerDropZone((pt, payload, mods) => {
  if (payload.kind !== "files") return null;
  const hit = document.elementFromPoint(pt.x, pt.y);
  if (!hit?.closest("#list")) return null;
  const t = tab();
  const it = itemAt(hit);
  const entry = it && t.view[+it.dataset.index];
  if (entry && entry.kind === "dir" && !payload.paths.includes(entry.path)) {
    const dest = entry.path;
    return { el: it, cls: "drop-into", label: modeLabel(dropMode(payload.paths, dest, mods), dest),
      drop: (m) => transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
  }
  if (t.search) return null;
  const dest = t.path;
  if (payload.paths.every((p) => parentOf(p) === dest) && !(mods.ctrl)) return null;
  return { el: $("list"), cls: "drop-into", label: modeLabel(dropMode(payload.paths, dest, mods), dest),
    drop: (m) => transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
});

// Tabs: drop files into a tab's folder (hovering switches to it), or drag
// a tab to reorder.
let tabHover = { id: null, timer: null };
registerDropZone((pt, payload, mods) => {
  const hit = document.elementFromPoint(pt.x, pt.y)?.closest(".tab");
  if (!hit) { clearTimeout(tabHover.timer); tabHover.id = null; return null; }
  const t = state.tabs.find((x) => x.id === +hit.dataset.tab);
  if (!t) return null;
  if (payload.kind === "tab") {
    if (payload.id === t.id) return null;
    const r = hit.getBoundingClientRect();
    const after = pt.x > r.left + r.width / 2;
    return { el: hit, cls: after ? "drop-after" : "drop-before", label: "ここへ", drop: () => {
      const from = state.tabs.findIndex((x) => x.id === payload.id);
      const [moving] = state.tabs.splice(from, 1);
      const to = state.tabs.indexOf(t) + (after ? 1 : 0);
      state.tabs.splice(to, 0, moving);
      renderTabs();
    } };
  }
  if (payload.kind !== "files") return null;
  const dest = t.path;
  return { el: hit, cls: "drop-into", label: modeLabel(dropMode(payload.paths, dest, mods), dest),
    hover: () => {
      if (tabHover.id === t.id || t.id === state.active) return;
      clearTimeout(tabHover.timer);
      tabHover.id = t.id;
      tabHover.timer = setTimeout(() => activate(t.id), 700);
    },
    drop: (m) => { clearTimeout(tabHover.timer); tabHover.id = null; transfer(payload.paths, dest, dropMode(payload.paths, dest, m)); } };
});

$("list").addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  const it = itemAt(ev.target);
  if (it && ev.shiftKey && IS_WINDOWS) {
    const t = tab();
    const e = t.view[+it.dataset.index];
    if (!t.selected.has(e.path)) { t.selected = new Set([e.path]); t.cursor = +it.dataset.index; scheduleRows(); }
    return shellMenu(targets(t).map((x) => x.path), { extended: true });
  }
  if (it) itemMenu(ev, tab().view[+it.dataset.index]);
  else backgroundMenu(ev);
});
$("list").addEventListener("mousedown", (ev) => {
  if (ev.button === 0 && !itemAt(ev.target) && !ev.ctrlKey && !ev.shiftKey) { tab().selected.clear(); scheduleRows(); }
});
document.addEventListener("contextmenu", (ev) => { if (!ev.target.closest("input")) ev.preventDefault(); });

// Column sort and resize.
function setGroup(key) {
  settings.view.group = key;
  saveSettings();
  for (const t of state.tabs) rebuildView(t);
  renderAll();
}

function toggleColumn(key) {
  settings.view.show = { ...(settings.view.show ?? {}), [key]: !settings.view.show?.[key] };
  saveSettings();
  renderAll();
}

function groupItems() {
  const g = settings.view.group ?? "none";
  return [{ header: "グループ分け" }, ...GROUPS.map(([k, label]) => ({ label: (g === k ? "● " : "　") + label, action: () => setGroup(k) }))];
}

$("header").addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  const show = settings.view.show ?? {};
  showMenu(ev.clientX, ev.clientY, [
    { header: "表示する列" },
    { label: (show.type ? "✓ " : "　") + "種類", action: () => toggleColumn("type") },
    { label: (show.created ? "✓ " : "　") + "作成日時", action: () => toggleColumn("created") },
    "-",
    ...groupItems(),
  ]);
});

$("header").addEventListener("click", (ev) => {
  if (ev.target.classList.contains("grip")) return;
  const key = ev.target.closest("[data-sort]")?.dataset.sort;
  if (!key) return;
  settings.sort = { key, desc: settings.sort.key === key ? !settings.sort.desc : false };
  saveSettings();
  for (const t of state.tabs) rebuildView(t);
  renderList();
});
$("header").addEventListener("pointerdown", (ev) => {
  const grip = ev.target.closest(".grip");
  if (!grip) return;
  ev.preventDefault();
  const col = grip.dataset.col;
  const startX = ev.clientX;
  const startW = settings.view.cols[col];
  document.body.classList.add("resizing");
  grip.setPointerCapture(ev.pointerId);
  const move = (e) => {
    settings.view.cols[col] = Math.max(50, Math.min(2000, Math.round(startW + (e.clientX - startX) / (col === "name" ? 1 : zoomOf("details")))));
    applyColumns(tab());
  };
  const up = () => {
    document.body.classList.remove("resizing");
    grip.removeEventListener("pointermove", move);
    saveSettings();
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", up, { once: true });
  grip.addEventListener("pointercancel", up, { once: true });
});

$("new-tab").onclick = () => newTab(tab().path);
$("back").onclick = () => { const t = tab(); if (t.back.length) { t.fwd.push(t.path); navigate(t, t.back.pop(), { push: false }); } };
$("forward").onclick = () => { const t = tab(); if (t.fwd.length) { t.back.push(t.path); navigate(t, t.fwd.pop(), { push: false }); } };
$("up").onclick = () => navigate(tab(), parentOf(tab().path));
$("reload").onclick = refreshAll;
// Any bug that slips through shows up as a message instead of silence.
addEventListener("error", (ev) => toast("内部エラー: " + (ev.message || ev.error)));
addEventListener("unhandledrejection", (ev) => toast("内部エラー: " + (ev.reason?.message ?? ev.reason)));

$("undo").onclick = undo;
$("redo").onclick = redo;
$("history-btn").onclick = historyMenu;
$("theme").onclick = openAppearance;
$("pin").onclick = (ev) => { const r = ev.currentTarget.getBoundingClientRect(); pinMenu(r.left, r.bottom + 4, tab().path); };
for (const b of $("viewmodes").children) b.onclick = () => setMode(b.dataset.mode);

$("address").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") { navigate(tab(), ev.target.value.trim()); $("list").focus(); }
  if (ev.key === "Escape") { ev.target.value = tab().path; $("list").focus(); }
});
$("address").addEventListener("focus", (ev) => ev.target.select());

// ---------- breadcrumbs ----------
function renderCrumbs(t) {
  const box = $("crumbs");
  if (t.search) {
    box.replaceChildren(el("span", { class: "crumbs-inner" }, el("button", { class: "last", onclick: () => clearSearch(t) }, `「${t.search.query}」の検索結果（${baseName(t.path)}）`)));
    return;
  }
  const parts = crumbsOf(t.path);
  const inner = el("span", { class: "crumbs-inner" });
  parts.forEach((c, i) => {
    if (i > 0 || c.label !== "/") {
      inner.append(el("button", { class: "crumb" + (i === parts.length - 1 ? " last" : ""), dataset: { path: c.path }, title: c.path,
        onclick: (ev) => { ev.stopPropagation(); navigate(tab(), c.path); },
        onauxclick: (ev) => { if (ev.button === 1) { ev.stopPropagation(); newTab(c.path, false); } } }, c.label));
    }
    if (i < parts.length - 1 || parts.length === 1) {
      inner.append(el("button", { class: "sep", onclick: (ev) => { ev.stopPropagation(); childMenu(ev, c.path); } }, "›"));
    }
  });
  box.replaceChildren(inner);
  // Long paths keep the end (where you are) visible.
  requestAnimationFrame(() => box.classList.toggle("fits", inner.scrollWidth <= box.clientWidth));
}

async function childMenu(ev, dir) {
  const r = ev.currentTarget.getBoundingClientRect();
  let entries = [];
  try { entries = await invoke("list_dir", { path: dir }); } catch (e) { toast("開けなかった: " + e); return; }
  const dirs = entries.filter((e) => e.kind === "dir" && (settings.view.showHidden || !e.hidden));
  if (!dirs.length) { toast("中にフォルダはない"); return; }
  showMenu(r.left, r.bottom + 2, dirs.slice(0, 200).map((d) => ({ label: d.name, action: () => navigate(tab(), d.path) })));
}

$("crumbs").addEventListener("click", () => $("address").focus());

// Dropping onto a piece of the path moves/copies into that folder.
registerDropZone((pt, payload, mods) => {
  if (payload.kind !== "files") return null;
  const hit = document.elementFromPoint(pt.x, pt.y)?.closest("#crumbs .crumb");
  if (!hit) return null;
  const dest = hit.dataset.path;
  if (payload.paths.every((p) => parentOf(p) === dest) && !mods.ctrl) return null;
  return { el: hit, cls: "drop-into", label: modeLabel(dropMode(payload.paths, dest, mods), dest),
    drop: (m) => transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
});

// Search box: typing filters this folder instantly; Enter searches subfolders.
$("search").addEventListener("input", (ev) => {
  const t = tab();
  if (t.search) { invoke("cancel_search"); t.search = null; t.seq++; t.status = "ok"; }
  t.filter = ev.target.value;
  t.cursor = 0;
  rebuildView(t); renderList(); renderStatus(); renderToolbar();
});
$("search").addEventListener("keydown", (ev) => {
  const t = tab();
  if (ev.key === "Enter") { ev.preventDefault(); deepSearch(t, ev.target.value); }
  if (ev.key === "Escape") { ev.preventDefault(); clearSearch(t); $("list").focus(); }
  if (ev.key === "ArrowDown") { ev.preventDefault(); $("list").focus(); setCursor(t, 0); }
});
$("search-clear").onclick = () => { clearSearch(tab()); $("list").focus(); };

document.addEventListener("keydown", (ev) => {
  if (document.querySelector("dialog[open]")) return;
  const typing = ev.target.tagName === "INPUT";
  const t = tab();
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key;
  const handled = () => ev.preventDefault();

  // Tab and window shortcuts work everywhere, even while typing.
  if (ctrl && key === "Tab") { handled(); return cycleTab(ev.shiftKey ? -1 : 1); }
  if (ctrl && key.toLowerCase() === "t") { handled(); return newTab(t.path); }
  if (ctrl && key.toLowerCase() === "w") { handled(); return closeTab(t.id); }
  if (ctrl && ev.shiftKey && /^Digit[1-3]$/.test(ev.code)) { handled(); return setMode(["details", "tiles", "large"][+ev.code.slice(5) - 1]); }
  if (ctrl && !ev.shiftKey && /^[1-9]$/.test(key)) { handled(); const i = key === "9" ? state.tabs.length - 1 : +key - 1; if (state.tabs[i]) activate(state.tabs[i].id); return; }
  if (ctrl && key.toLowerCase() === "l") { handled(); return $("address").focus(); }
  if (ctrl && key.toLowerCase() === "f") { handled(); return $("search").focus(); }
  if (key === "F5") { handled(); return refreshAll(); }
  if (ctrl && !typing && (key === "-" || ev.code === "NumpadSubtract")) { handled(); return zoomBy(1 / 1.1); }
  if (ctrl && !typing && (key === "=" || key === "+" || ev.code === "NumpadAdd")) { handled(); return zoomBy(1.1); }
  if (ctrl && !typing && (key === "0" || ev.code === "Numpad0")) { handled(); return setZoom(1); }
  if (typing) return;

  const grid = mode() !== "details";
  const perRow = grid ? gridMetrics().perRow : 1;
  if (ev.altKey && key === "Enter" && IS_WINDOWS) {
    handled();
    const items = targets(tab());
    return shellMenu(items.length ? items.map((x) => x.path) : [tab().path], { verb: "properties" });
  }
  if (ev.altKey && key.toLowerCase() === "p") { handled(); return togglePreview(); }
  if (ev.altKey && key === "ArrowLeft") { handled(); return $("back").onclick(); }
  if (ev.altKey && key === "ArrowRight") { handled(); return $("forward").onclick(); }
  if ((ev.altKey && key === "ArrowUp") || key === "Backspace") { handled(); return $("up").onclick(); }
  if (key === "Escape" && (t.filter || t.search)) { handled(); return clearSearch(t); }
  if (key === "ArrowDown") { handled(); return setCursor(t, t.cursor + perRow, { extend: ev.shiftKey }); }
  if (key === "ArrowUp") { handled(); return setCursor(t, t.cursor - perRow, { extend: ev.shiftKey }); }
  if (grid && key === "ArrowRight") { handled(); return setCursor(t, t.cursor + 1, { extend: ev.shiftKey }); }
  if (grid && key === "ArrowLeft") { handled(); return setCursor(t, t.cursor - 1, { extend: ev.shiftKey }); }
  if (key === "Home") { handled(); return setCursor(t, 0, { extend: ev.shiftKey }); }
  if (key === "End") { handled(); return setCursor(t, t.view.length - 1, { extend: ev.shiftKey }); }
  if (key === "PageDown" || key === "PageUp") {
    handled();
    const page = grid ? perRow * Math.max(1, Math.floor($("list").clientHeight / gridMetrics().h)) : Math.max(1, Math.floor($("list").clientHeight / rowH()) - 1);
    return setCursor(t, t.cursor + (key === "PageDown" ? page : -page), { extend: ev.shiftKey });
  }
  if (key === "Enter") { handled(); return openEntry(t, cursorEntry(t)); }
  if (key === "Delete") { handled(); return trashSelected(ev.shiftKey); }
  if (key === "F2") { handled(); return renameItems(); }
  if (ctrl && key.toLowerCase() === "z" && !ev.shiftKey) { handled(); return undo(); }
  if (ctrl && (key.toLowerCase() === "y" || (ev.shiftKey && key.toLowerCase() === "z"))) { handled(); return redo(); }
  if (ctrl && key.toLowerCase() === "c") { handled(); return copyToClipboard(targets(t), false); }
  if (ctrl && key.toLowerCase() === "x") { handled(); return copyToClipboard(targets(t), true); }
  if (ctrl && key.toLowerCase() === "v") { handled(); return t.search ? toast("検索結果には貼り付けられない") : paste(t.path); }
  if (ctrl && key.toLowerCase() === "a") { handled(); t.selected = new Set(t.view.map((e) => e.path)); return scheduleRows(); }
  if (ctrl && ev.shiftKey && key.toLowerCase() === "n") { handled(); return newFolder(); }
  if (ctrl && !ev.shiftKey && !ev.altKey && key.toLowerCase() === "n") { handled(); return newWindow(t.path); }
  if (ctrl && ev.altKey && key.toLowerCase() === "n") { handled(); return newFile(); }
  if (ctrl && !ev.shiftKey && !ev.altKey && key.toLowerCase() === "h") { handled(); return toggleHidden(); }
});

// ---------- start ----------
(async () => {
  await loadSettings();
  applyLook();
  initTransfers({ onChange: (o) => (o?.refresh ? refreshAll() : scheduleRows()) });
  initPreview({ sizeOf: (e) => sizeCache.get(e.path) });
  initExternalDrops({});
  const places = await invoke("places");
  initSidebar(places, {
    navigate: (p) => navigate(tab(), p),
    openInNewTab: (p) => newTab(p, false),
    currentPath: () => tab()?.path ?? "",
    transferInto: (paths, dest, mode) => transfer(paths, dest, mode),
  });
  syncSystemSettings();
  const start = new URLSearchParams(location.search).get("path");
  newTab(start || (places.find((p) => p.kind === "folder")?.path ?? places[0]?.path ?? "/"));
  $("list").focus();
  // Folders opened from outside (Win+E, a double-click on the desktop…)
  // while this window is the current one.
  const me = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
  me.listen("open-path", (ev) => newTab(ev.payload));
  me.listen("notice", (ev) => toast(String(ev.payload)));
})();
