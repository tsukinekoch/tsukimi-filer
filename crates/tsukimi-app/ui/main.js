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
  $, el, invoke, convertFileSrc, parentOf, join, baseName, fmtSize, fmtDate, toast, ask,
  showMenu, settings, loadSettings, saveSettings, uid,
} from "./common.js";
import { iconFor, extOf, IMAGE_EXTS, VIDEO_EXTS } from "./icons.js";
import { initVideoPeek, wantPeek, peekFor, stopPeek } from "./videopeek.js";
import { initSidebar, renderSidebar, pinMenu, MIME_PATHS } from "./sidebar.js";
import { applyLook, openAppearance, setBackgroundImage } from "./appearance.js";
import { openBatchRename } from "./rename-dialog.js";
import { clampZoom, wheelFactor, metrics, textScale, anchoredScrollTop, listShape, anchoredScrollLeft } from "./zoom.js";
import { MODES, initViewMenu, renderViewButton, isViewMenuOpen, closeViewMenu } from "./viewmenu.js";
import { renderInfo, resetInfo } from "./infopanel.js";
import { initBigView, openBigView, isBigViewOpen, bigViewKey } from "./bigview.js";
import { initCrumbs, renderCrumbs, startEditing } from "./crumbs.js";
import { initChips, renderChips } from "./chips.js";
import { emptyChips, chipsActive, toFilter, passes, describe } from "./search-filter.js";
import { followMoves, labelMark, labelSwatches } from "./labels.js";
import { templateMenuItems, saveAsTemplate } from "./templates.js";
import { initCompare, openCompare } from "./compare.js";
import { inZip, isZip, readOnlyDir, freeName, tooLong } from "./names.js";
import { initHistory, openHistory, isHistoryOpen } from "./history.js";
import { initShellThumbs, wantsShellThumb, shellThumb, dropWaiting } from "./shellthumbs.js";
import { initJump, openJump, isJumpOpen, noteVisit } from "./jump.js";
import { initFileOps, toClipboard, pasteInto, transfer, dropMode, isCut } from "./fileops.js";

const MIME_FILES = "application/x-tsukimi-files";
let dragging = null; // paths being dragged from this window
let busyText = null;

const GRID_PAD = 4;
const LIST_PAD = 4;
const SIZE_WORKERS = 2;

const state = { tabs: [], active: null, nextId: 1 };
const sizeCache = new Map(); // folder path -> DirSize | null
const sizeQueue = [];
let sizeRunning = 0;

const tab = () => state.tabs.find((t) => t.id === state.active);
// Each folder opens in the view it was last shown in; a folder never
// seen uses the view chosen most recently.
const FOLDER_VIEWS_MAX = 1000;
const folderKey = (p) => (p.includes("\\") ? p.toLowerCase() : p);
const mode = () => {
  const t = tab();
  const m = t && settings.view.byFolder?.[folderKey(t.path)];
  return m && MODES.some((x) => x.id === m) ? m : settings.view.mode;
};
function rememberMode(path, m) {
  const byFolder = { ...(settings.view.byFolder ?? {}) };
  const key = folderKey(path);
  delete byFolder[key]; // re-insert so the newest is last
  byFolder[key] = m;
  const keys = Object.keys(byFolder);
  for (const k of keys.slice(0, Math.max(0, keys.length - FOLDER_VIEWS_MAX))) delete byFolder[k];
  settings.view.byFolder = byFolder;
}
const zoomOf = (m = mode()) => clampZoom(m, settings.view.zoom?.[m] ?? 1);
const rowH = () => metrics("details", zoomOf("details")).row;
const isGrid = (m = mode()) => m === "tiles" || m === "large";

// ---------- tabs ----------
function saveSession() {
  settings.session = { tabs: state.tabs.map((t) => t.path), active: state.tabs.findIndex((t) => t.id === state.active) };
  saveSettings();
}

function newTab(path, activate = true) {
  const t = {
    id: state.nextId++, path, back: [], fwd: [], entries: [], view: [], filter: "", search: null, chips: emptyChips(), sseq: 0,
    status: "loading", error: null, seq: 0, selected: new Set(), cursor: 0, anchor: 0, scrollTop: 0, scrollLeft: 0,
  };
  state.tabs.push(t);
  if (activate) state.active = t.id;
  noteVisit(path);
  load(t);
  renderAll();
  saveSession();
  return t;
}

function closeTab(id) {
  if (state.tabs.length === 1) return; // always keep one tab
  const i = state.tabs.findIndex((t) => t.id === id);
  state.tabs.splice(i, 1); // any in-flight load for it is ignored (rule 2)
  if (state.active === id) state.active = state.tabs[Math.max(0, i - 1)].id;
  renderAll();
  saveSession();
}

function activate(id) {
  const cur = tab();
  if (cur) { cur.scrollTop = $("list").scrollTop; cur.scrollLeft = $("list").scrollLeft; }
  state.active = id;
  renderAll();
  $("list").scrollTop = tab().scrollTop;
  $("list").scrollLeft = tab().scrollLeft;
  $("list").focus();
  saveSession();
}

function cycleTab(dir) {
  const i = state.tabs.findIndex((t) => t.id === state.active);
  activate(state.tabs[(i + dir + state.tabs.length) % state.tabs.length].id);
}

// ---------- navigation ----------
function navigate(t, path, { push = true } = {}) {
  if (!path) return;
  if (push && t.path !== path) { t.back.push(t.path); t.fwd = []; }
  if (t.path !== path) noteVisit(path);
  t.path = path;
  dropWaiting();
  if (t.search) { invoke("cancel_search"); t.sseq++; }
  t.filter = ""; t.search = null; t.chips = emptyChips();
  t.selected.clear(); t.cursor = 0; t.anchor = 0; t.scrollTop = 0; t.scrollLeft = 0;
  load(t);
  saveSession();
  if (t.id === state.active) { $("list").scrollTop = 0; $("list").scrollLeft = 0; renderAll(); }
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

function rebuildView(t) {
  let items = t.search ? t.search.hits : t.entries;
  if (!t.search && t.filter) {
    const terms = t.filter.toLowerCase().split(/\s+/).filter(Boolean);
    items = items.filter((e) => terms.every((x) => e.name.toLowerCase().includes(x)));
  }
  if (!t.search && chipsActive(t.chips)) {
    const now = Date.now();
    items = items.filter((e) => passes(e, t.chips, now));
  }
  const { key, desc } = settings.sort;
  const size = (e) => (e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? -1 : e.size ?? -1);
  const byName = (a, b) => a.name.localeCompare(b.name, "ja", { numeric: true, sensitivity: "base" });
  const cmp = {
    name: byName,
    size: (a, b) => size(a) - size(b),
    modified: (a, b) => (a.modified_unix_ms ?? 0) - (b.modified_unix_ms ?? 0),
    location: (a, b) => a.path.localeCompare(b.path, "ja", { numeric: true }),
  }[key] ?? byName;
  t.view = [...items].sort((a, b) => {
    const da = a.kind === "dir" ? 0 : 1, db = b.kind === "dir" ? 0 : 1;
    if (da !== db) return da - db;
    return desc ? -cmp(a, b) : cmp(a, b);
  });
  t.cursor = Math.min(t.cursor, Math.max(0, t.view.length - 1));
}

// ---------- search ----------
// Searches have their own sequence number, so a search never makes the
// folder listing that is still loading look stale (and the other way round).
async function deepSearch(t, query) {
  const filter = toFilter(t.chips, Date.now());
  const narrows = filter.exts.length || filter.min_size != null || filter.modified_after_ms != null;
  if (!query.trim() && !narrows) return;
  const seq = ++t.sseq;
  t.search = { query, label: describe(query, t.chips), status: "loading", hits: [], truncated: false };
  t.selected.clear(); t.cursor = 0;
  rebuildView(t); renderAll();
  try {
    const r = await invoke("search", { root: t.path, query, filter });
    if (seq !== t.sseq || !state.tabs.includes(t) || !t.search) return;
    if (r.cancelled) return;
    t.search = { ...t.search, status: "ok", hits: r.hits, truncated: r.truncated };
  } catch (e) {
    if (seq !== t.sseq || !t.search) return;
    t.search = { ...t.search, status: "error", hits: [], truncated: false, error: String(e) };
  }
  rebuildView(t);
  if (t.id === state.active) renderAll(); else renderTabs();
}

// The chips show while the search box is in use, or while they narrow
// the list, and fold away otherwise.
const chipsWanted = (t) => document.activeElement === $("search") || !!t.search || chipsActive(t.chips);

function changeChips(c) {
  const t = tab();
  t.chips = c ?? emptyChips();
  t.cursor = 0;
  if (t.search) deepSearch(t, t.search.query);
  else { rebuildView(t); renderList(); renderStatus(); renderToolbar(); }
}

function saveSearch() {
  const t = tab();
  const query = t.search?.query ?? t.filter;
  const name = describe(query, t.chips);
  const list = settings.searches ?? [];
  if (list.some((x) => x.root === t.path && x.query === query && JSON.stringify(x.chips) === JSON.stringify(t.chips))) return toast("もう保存してある");
  settings.searches = [...list, { id: uid(), name, root: t.path, query, chips: structuredClone(t.chips) }];
  saveSettings(); renderSidebar();
  toast(`「${name}」をサイドバーに保存した`);
}

function runSaved(s, inNewTab) {
  if (inNewTab) newTab(s.root);
  const t = tab();
  if (t.path !== s.root) navigate(t, s.root);
  t.chips = { ...emptyChips(), ...structuredClone(s.chips ?? {}) };
  t.filter = s.query;
  deepSearch(t, s.query);
}

function clearSearch(t) {
  $("search").value = "";
  const hadSearch = !!t.search;
  t.filter = ""; t.search = null; t.chips = emptyChips();
  if (hadSearch) { invoke("cancel_search"); t.sseq++; }
  rebuildView(t); renderAll();
}

// ---------- folder sizes (background, never blocking) ----------
function queueSizes(t) {
  sizeQueue.length = 0; // only the folder on screen matters
  if (t.search) return;
  for (const e of t.view) if (e.kind === "dir" && !sizeCache.has(e.path)) sizeQueue.push(e.path);
  pumpSizes();
}
/** The side panel shows the size of a selected folder, even in search results. */
function infoSize(t) {
  if (!settings.view.info || t.selected.size !== 1) return;
  const e = t.view.find((x) => t.selected.has(x.path));
  if (e?.kind === "dir" && !sizeCache.has(e.path) && !sizeQueue.includes(e.path)) { sizeQueue.unshift(e.path); pumpSizes(); }
}
function pumpSizes() {
  while (sizeRunning < SIZE_WORKERS && sizeQueue.length) {
    const path = sizeQueue.shift();
    if (inZip(path)) { sizeCache.set(path, null); continue; }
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
  const cols = [["name", "名前", c.name], ["size", "サイズ", c.size], ["modified", "更新日時", c.modified]];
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

function listMetrics() {
  const { row, w } = metrics("list", zoomOf("list"));
  const shape = listShape($("list").clientHeight - 2 * LIST_PAD, tab().view.length, row, w);
  return { row, w, ...shape };
}

function gridMetrics() {
  const list = $("list");
  const { w, h } = metrics(mode(), zoomOf());
  const perRow = Math.max(1, Math.floor((list.clientWidth - 2 * GRID_PAD) / w));
  return { w, h, perRow };
}

// ---------- rendering ----------
function renderAll() {
  renderTabs(); renderToolbar(); renderSidebar(); renderList(); renderStatus(); renderInfo(tab(), sizeCache);
}

function renderTabs() {
  $("tabs").replaceChildren(...state.tabs.map((t) => {
    const e = el("div", { class: "tab" + (t.id === state.active ? " active" : ""), title: t.path },
      el("span", { class: "title" }, (t.search ? "🔍 " : "") + baseName(t.path)),
      t.status === "loading" || t.search?.status === "loading" ? el("span", { class: "busy" }) : null,
      el("button", { class: "close", title: "閉じる (Ctrl+W)", onclick: () => closeTab(t.id) }, "✕"));
    e.dataset.id = t.id;
    e.onmousedown = (ev) => {
      if (ev.button === 1) { ev.preventDefault(); closeTab(t.id); }
      else if (ev.button === 0 && !ev.target.closest(".close")) activate(t.id);
    };
    return e;
  }));
}

function renderToolbar() {
  const t = tab();
  if (document.activeElement !== $("address")) $("address").value = t.path;
  renderCrumbs(t.path);
  if (document.activeElement !== $("search")) $("search").value = t.search?.query ?? t.filter;
  $("search-clear").hidden = !(t.filter || t.search || chipsActive(t.chips));
  renderChips(chipsWanted(t));
  $("back").disabled = !t.back.length;
  $("forward").disabled = !t.fwd.length;
  $("up").disabled = !parentOf(t.path);
  renderViewButton(mode());
}

function renderList() {
  const t = tab();
  const m = mode();
  const grid = isGrid(m);
  const headerless = m !== "details";
  $("view").classList.toggle("grid-mode", headerless);
  $("view").classList.toggle("list-mode", m === "list");
  $("rows").className = grid ? "grid " + m : m === "list" ? "flow" : "";
  applyZoomStyle();
  $("header").hidden = headerless;
  if (!headerless) {
    applyColumns(t);
    $("header").replaceChildren(...columns(t).map(([key, label]) => {
      const h = el("div", { dataset: { sort: key, col: key }, class: settings.sort.key === key ? "sorted" + (settings.sort.desc ? " desc" : "") : "" },
        label, el("span", { class: "grip", dataset: { col: key }, title: "ドラッグで幅を変える" }));
      return h;
    }));
  }
  const n = t.view.length;
  $("spacer").style.width = "";
  if (grid) {
    const { h, perRow } = gridMetrics();
    $("spacer").style.height = Math.ceil(n / perRow) * h + 2 * GRID_PAD + "px";
  } else if (m === "list") {
    $("spacer").style.height = "1px";
    $("spacer").style.width = listMetrics().width + 2 * LIST_PAD + "px";
  } else {
    $("spacer").style.height = n * rowH() + "px";
  }
  const msg = $("message");
  const s = t.search;
  let text = null, error = false;
  if (s?.status === "error") { text = "検索できなかった: " + s.error; error = true; }
  else if (s?.status === "loading" && !n) text = `「${s.label}」をサブフォルダまで検索中…`;
  else if (s?.status === "ok" && !n) text = `「${s.label}」は見つからなかった`;
  else if (!s && t.status === "error") { text = "開けなかった: " + t.error; error = true; }
  else if (!s && t.status === "loading" && !n) text = "読み込み中…";
  else if (!s && t.status === "ok" && !n) text = t.filter ? `「${t.filter}」に合うものはない（Enter でサブフォルダも検索）` : "空のフォルダ";
  msg.hidden = text === null;
  msg.classList.toggle("error", error);
  msg.textContent = text ?? "";
  renderRows();
}

let rowsScheduled = false;
function scheduleRows() {
  if (rowsScheduled) return;
  rowsScheduled = true;
  requestAnimationFrame(() => { rowsScheduled = false; renderRows(); renderStatus(); infoSize(tab()); renderInfo(tab(), sizeCache); });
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

function renderRows() {
  const t = tab();
  const list = $("list");
  const frag = document.createDocumentFragment();
  if (mode() === "details") {
    const ROW = rowH();
    const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 8);
    const last = Math.min(t.view.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 8);
    for (let i = first; i < last; i++) {
      const e = t.view[i];
      const sz = sizeText(e);
      const row = el("div", {
        class: "row " + e.kind + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "") + (isCut(e.path) ? " cut" : ""),
        dataset: { index: i }, draggable: "true",
      },
      el("div", { class: "namecell" }, labelMark(e.path), iconFor(e), nameCell(e, "name"), tooLong(e.path) ? longMark(e.path) : null),
      el("div", { class: "size" + (sz.pending ? " pending" : "") }, sz.text),
      el("div", { class: "modified" }, fmtDate(e.modified_unix_ms)),
      t.search ? el("div", { class: "location", title: e.path }, parentOf(e.path) ?? "") : null);
      row.style.top = i * ROW + "px";
      frag.append(row);
    }
  } else if (mode() === "list") {
    const { row, w, perCol } = listMetrics();
    const firstCol = Math.max(0, Math.floor(list.scrollLeft / w) - 1);
    const lastCol = Math.ceil((list.scrollLeft + list.clientWidth) / w) + 1;
    const last = Math.min(t.view.length, lastCol * perCol);
    for (let i = firstCol * perCol; i < last; i++) {
      const e = t.view[i];
      const item = el("div", {
        class: "item " + e.kind + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "") + (isCut(e.path) ? " cut" : ""),
        dataset: { index: i }, draggable: "true", title: e.path,
      }, labelMark(e.path), iconFor(e), nameCell(e, "name"));
      item.style.left = LIST_PAD + Math.floor(i / perCol) * w + "px";
      item.style.top = LIST_PAD + (i % perCol) * row + "px";
      item.style.width = w - 6 + "px";
      frag.append(item);
    }
  } else {
    const { w, h, perRow } = gridMetrics();
    const firstRow = Math.max(0, Math.floor(list.scrollTop / h) - 2);
    const lastRow = Math.ceil((list.scrollTop + list.clientHeight) / h) + 2;
    const first = firstRow * perRow;
    const last = Math.min(t.view.length, lastRow * perRow);
    for (let i = first; i < last; i++) {
      const e = t.view[i];
      const ext = extOf(e.name);
      const isImage = e.kind === "file" && IMAGE_EXTS.has(ext);
      const video = e.kind === "file" && VIDEO_EXTS.has(ext) ? peekFor(e.path) : null;
      const shell = !video && !isImage && wantsShellThumb(e) ? shellThumb(e, w) : null;
      const thumb = el("div", { class: "thumb" + (isImage || shell ? " image" : video ? " video" : "") },
        video ?? (isImage ? el("img", { src: convertFileSrc(e.path), loading: "lazy", decoding: "async", alt: "", draggable: "false" })
          : shell ? el("img", { src: shell, alt: "", draggable: "false" }) : iconFor(e)));
      if (isImage) {
        const img = thumb.firstChild;
        img.onerror = () => { thumb.className = "thumb"; thumb.replaceChildren(iconFor(e)); };
      }
      const tile = el("div", {
        class: "tile " + e.kind + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "") + (isCut(e.path) ? " cut" : ""),
        dataset: { index: i }, draggable: "true", title: e.path,
      }, thumb, labelMark(e.path), nameCell(e, "label"),
      mode() === "large" ? el("div", { class: "meta" }, sizeText(e).text) : null);
      tile.style.left = GRID_PAD + (i % perRow) * w + "px";
      tile.style.top = GRID_PAD + Math.floor(i / perRow) * h + "px";
      tile.style.width = w - 6 + "px";
      tile.style.height = h - 6 + "px";
      frag.append(tile);
    }
  }
  $("rows").replaceChildren(frag);
  wantPeek(peekTarget(t));
}

/** The video to play in its box: the only selected item, in a box view, if it is a video. */
function peekTarget(t) {
  if (!isGrid() || t.selected.size !== 1) return null;
  const e = t.view[t.cursor];
  return e && t.selected.has(e.path) && e.kind === "file" && VIDEO_EXTS.has(extOf(e.name)) ? e : null;
}

function renderStatus() {
  const t = tab();
  const parts = [];
  if (t.search) {
    const s = t.search;
    parts.push(s.status === "loading" ? `「${s.label}」を検索中…` : `「${s.label}」${t.view.length} 件${s.truncated ? "（多すぎるので途中まで）" : ""}`);
  } else {
    parts.push(t.filter ? `${t.view.length} / ${t.entries.length} 項目` : `${t.view.length} 項目`);
  }
  if (t.selected.size) {
    let bytes = 0;
    for (const e of t.view) if (t.selected.has(e.path)) bytes += e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? 0 : e.size ?? 0;
    parts.push(`${t.selected.size} 個選択 (${fmtSize(bytes)})`);
  }
  if (busyText) parts.push(busyText);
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
  if (e.kind === "dir" || (isZip(e) && !inZip(e.path))) navigate(t, e.path);
  else invoke("open_path", { path: e.path }).catch((err) => toast("開けなかった: " + err));
}

const longMark = (p) => el("span", { class: "long-mark", title: `パスが ${p.length} 文字ある。Explorer や Excel では開けないことがある` }, "!");

/** In a zip nothing changes: say so and stop. */
function readOnly(t) {
  if (!readOnlyDir(t.path) && !t.view.some((e) => t.selected.has(e.path) && inZip(e.path))) return false;
  toast("zip の中は見るだけ（コピーで取り出せる。zip を右クリックで全部展開）");
  return true;
}

async function extractHere(t, e) {
  const dir = parentOf(e.path);
  const taken = new Set();
  try { for (const x of await invoke("list_dir", { path: dir })) taken.add(x.name.toLowerCase()); } catch { /* the engine still refuses a taken name */ }
  const plain = e.name.replace(/\.zip$/i, "");
  const name = taken.has(plain.toLowerCase()) ? freeName(plain, taken) : plain;
  const to = join(dir, name);
  try {
    await invoke("extract_all", { zip: e.path, to });
    toast(`「${name}」に展開した（Ctrl+Z で戻せる）`);
    t.selected = new Set([to]);
  } catch (err) { toast("展開できなかった（何も作ってない）: " + err); }
  refreshAll();
}

async function trashSelected() {
  const t = tab();
  if (readOnly(t)) return;
  const items = targets(t);
  if (!items.length) return;
  try {
    await invoke("trash", { paths: items.map((e) => e.path) });
    toast(`${items.length} 個をゴミ箱へ移動（Ctrl+Z で戻せる）`);
  } catch (e) { toast("移動できなかった: " + e); }
  refreshAll();
}

async function renameItems() {
  const t = tab();
  if (readOnly(t)) return;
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
  try { await invoke("rename", { path: e.path, newName: name }); followMoves([[e.path, join(parentOf(e.path), name)]]); }
  catch (err) { toast("名前を変えられなかった: " + err); }
  refreshAll();
}

async function newFolder() {
  const t = tab();
  if (readOnly(t)) return;
  const name = await ask("新しいフォルダの名前", "新しいフォルダ");
  if (!name) return;
  try { await invoke("mkdir", { path: join(t.path, name) }); }
  catch (err) { toast("作れなかった: " + err); }
  refreshAll();
}

async function undo() {
  try { await invoke("undo_last"); toast("元に戻した"); }
  catch (err) { toast("戻せなかった: " + err); }
  refreshAll();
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
  if (m === mode()) return;
  settings.view.mode = m;
  rememberMode(t.path, m);
  saveSettings();
  $("list").scrollLeft = 0;
  renderAll();
  ensureVisible(t, t.cursor);
}

function toggleInfo() {
  settings.view.info = !settings.view.info;
  saveSettings();
  applyInfo();
}

function applyInfo() {
  $("main").classList.toggle("with-info", !!settings.view.info);
  resetInfo();
  renderInfo(tab(), sizeCache);
}

// ---------- zoom (Ctrl + wheel, Ctrl+- / Ctrl+= / Ctrl+0) ----------
function applyZoomStyle() {
  const m = mode();
  const view = $("view");
  view.style.setProperty("--row", (m === "list" ? metrics("list", zoomOf("list")).row : rowH()) + "px");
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
  if (m === "list") {
    const b = listMetrics();
    settings.view.zoom = { ...settings.view.zoom, [m]: next };
    renderList();
    const a = listMetrics();
    list.scrollLeft = anchoredScrollLeft(list.scrollLeft, { perCol: b.perCol, colW: b.w }, { perCol: a.perCol, colW: a.w });
  } else {
    const before = layoutShape();
    settings.view.zoom = { ...settings.view.zoom, [m]: next };
    renderList();
    list.scrollTop = anchoredScrollTop(list.scrollTop, at, before, layoutShape());
  }
  renderRows();
  saveSettings();
  if (Math.round(next * 100) !== Math.round(prev * 100)) toast(`大きさ ${Math.round(next * 100)}%`);
}

$("view").addEventListener("wheel", (ev) => {
  if (!ev.ctrlKey && mode() === "list" && Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) {
    // The list view scrolls sideways: let the plain wheel do that.
    ev.preventDefault();
    $("list").scrollLeft += ev.deltaY * (ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? $("list").clientWidth : 1);
    return;
  }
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
  if (mode() === "list") {
    const { w, perCol } = listMetrics();
    const left = Math.floor(i / perCol) * w, right = left + w + 2 * LIST_PAD;
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
    return;
  }
  if (mode() === "details") { const ROW = rowH(); top = i * ROW; bottom = top + ROW; }
  else { const { h, perRow } = gridMetrics(); top = Math.floor(i / perRow) * h; bottom = top + h + 8; }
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
function itemMenu(ev, e) {
  const t = tab();
  const items = targets(t);
  const many = items.length > 1;
  const isImage = e.kind === "file" && IMAGE_EXTS.has(extOf(e.name));
  const locked = readOnlyDir(t.path) || inZip(e.path);
  const zip = isZip(e) && !inZip(e.path);
  showMenu(ev.clientX, ev.clientY, [
    { label: zip ? "中を見る" : "開く", key: "Enter", action: () => openEntry(t, e) },
    zip ? { label: "既定のアプリで開く", action: () => invoke("open_path", { path: e.path }).catch((err) => toast("開けなかった: " + err)) } : null,
    zip && !many ? { label: "ここに展開", action: () => extractHere(t, e) } : null,
    e.kind === "dir" ? { label: "新しいタブで開く", key: "中クリック", action: () => newTab(e.path, false) } : null,
    t.search ? { label: "この場所を開く", action: () => navigate(t, parentOf(e.path)) } : null,
    "-",
    locked ? null : { label: "切り取り", key: "Ctrl+X", action: () => toClipboard(items.map((x) => x.path), true) },
    { label: "コピー", key: "Ctrl+C", action: () => toClipboard(items.map((x) => x.path), false) },
    e.kind === "dir" && !many && !locked ? { label: "このフォルダに貼り付け", action: () => pasteInto(e.path) } : null,
    locked ? null : "-",
    locked ? null : { label: many ? `${items.length} 件の名前を一括変更` : "名前の変更", key: "F2", action: renameItems },
    locked ? null : { label: "ゴミ箱へ", key: "Delete", action: trashSelected },
    "-",
    locked ? null : labelSwatches(items.map((x) => x.path), () => scheduleRows()),
    locked ? null : "-",
    e.kind === "dir" && !locked ? { label: "サイドバーに追加", action: () => pinMenu(ev.clientX, ev.clientY, e.path) } : null,
    ...(locked ? [] : compareItems(t, items, ev)),
    e.kind === "dir" && !many && !locked ? { label: "このフォルダの形を型にする", action: () => saveAsTemplate(e.path) } : null,
    isImage && !locked ? { label: "背景画像にする", action: () => setBackgroundImage(e.path) } : null,
    { label: "パスをコピー", action: () => navigator.clipboard.writeText(items.map((x) => x.path).join("\r\n")).then(() => toast("パスをコピーした")) },
    SHELL_MENU && !inZip(e.path) ? "-" : null,
    SHELL_MENU && !inZip(e.path) ? { label: "その他（Explorer のメニュー）", key: "Shift+右クリック", action: () => shellMenu(items, ev.clientX, ev.clientY, false) } : null,
  ].filter(Boolean));
}

// Explorer's own right-click menu (Windows): entries from other apps such
// as 7-Zip or "Send to". What it does is not in Tsukimi's history, so
// Ctrl+Z cannot take it back.
const SHELL_MENU = /Windows/.test(navigator.userAgent);
async function shellMenu(items, x, y, extended) {
  if (new Set(items.map((x) => parentOf(x.path))).size > 1) return toast("Explorer のメニューは同じフォルダのものだけで出せる");
  try {
    const ran = await invoke("shell_menu", { paths: items.map((x) => x.path), x, y, extended });
    if (ran) setTimeout(refreshAll, 400); // let the other app start its work
  } catch (err) { toast("Explorer のメニューを出せなかった: " + err); }
}

function compareItems(t, items, ev) {
  const dirs = items.filter((x) => x.kind === "dir");
  if (dirs.length === 2 && items.length === 2) return [{ label: "2つのフォルダを比べる", action: () => openCompare(dirs[0].path, dirs[1].path) }];
  if (dirs.length !== 1 || items.length !== 1) return [];
  const others = state.tabs.filter((x) => x !== t && x.path !== dirs[0].path);
  if (!others.length) return [];
  return [{ label: "ほかのタブのフォルダと比べる…", action: () => showMenu(ev.clientX, ev.clientY, others.map((x) => ({ label: x.path, action: () => openCompare(dirs[0].path, x.path) }))) }];
}

function backgroundMenu(ev) {
  const t = tab();
  showMenu(ev.clientX, ev.clientY, [
    ...(readOnlyDir(t.path) ? [] : [
      { label: "貼り付け", key: "Ctrl+V", action: () => pasteInto(t.path) },
      { label: "新しいフォルダ", key: "Ctrl+Shift+N", action: newFolder },
    ]),
    ...(readOnlyDir(t.path) ? [] : templateMenuItems(t.path, (made) => { t.selected = new Set([made]); refreshAll(); }, ev.clientX, ev.clientY, showMenu)),
    { label: "すべて選択", key: "Ctrl+A", action: () => { t.selected = new Set(t.view.map((e) => e.path)); scheduleRows(); } },
    { label: "再読み込み", key: "F5", action: refreshAll },
    "-",
    { header: "表示" },
    ...MODES.map((m, i) => ({ label: (mode() === m.id ? "● " : "　") + m.label, key: `Ctrl+Shift+${i + 1}`, action: () => setMode(m.id) })),
    { label: (settings.view.info ? "✓ " : "　") + "横に詳細", key: "Alt+P", action: toggleInfo },
    { label: `　大きさを戻す（今 ${Math.round(zoomOf() * 100)}%）`, key: "Ctrl+0", action: () => setZoom(1) },
    "-",
    { label: "このフォルダをサイドバーに追加", action: () => pinMenu(ev.clientX, ev.clientY, t.path) },
    { label: "見た目の設定…", action: openAppearance },
  ]);
}

// ---------- events ----------
$("list").addEventListener("scroll", scheduleRows, { passive: true });
new ResizeObserver(() => { if (mode() !== "details") renderList(); else scheduleRows(); }).observe($("list"));

const itemAt = (target) => target.closest(".row, .tile, .item");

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
$("rows").addEventListener("dragstart", (ev) => {
  const t = tab();
  const items = targets(t);
  if (!items.length) return ev.preventDefault();
  dragging = items.map((e) => e.path);
  ev.dataTransfer.setData(MIME_FILES, JSON.stringify(dragging));
  // Folders can also be dropped on the sidebar to pin them.
  const dirs = items.filter((e) => e.kind === "dir").map((e) => e.path);
  if (dirs.length) ev.dataTransfer.setData(MIME_PATHS, JSON.stringify(dirs));
  ev.dataTransfer.effectAllowed = "all";
});
addEventListener("dragend", () => { dragging = null; clearDropMarks(); });

// ---------- drop: onto a folder in the list, the list itself, or a tab ----------
function clearDropMarks() { for (const x of document.querySelectorAll(".drop-target")) x.classList.remove("drop-target"); }

/** Where a drop at this element would go, or null. */
function dropDir(target) {
  if (!dragging) return null;
  const crumb = target.closest?.("#crumbs .crumb");
  if (crumb) return crumb.dataset.path;
  const tabEl = target.closest?.(".tab");
  if (tabEl) return state.tabs.find((x) => String(x.id) === tabEl.dataset.id)?.path ?? null;
  const it = target.closest?.(".row, .tile, .item");
  const t = tab();
  if (it) {
    const e = t.view[+it.dataset.index];
    if (e?.kind === "dir" && !dragging.includes(e.path)) return e.path;
    if (e && dragging.includes(e.path)) return null;
  }
  if (target.closest?.("#list") && !t.search) return t.path;
  return null;
}

let springTimer = 0, springTab = null;
for (const host of [$("list"), $("tabs"), $("crumbs")]) {
  host.addEventListener("dragover", (ev) => {
    const dir = dropDir(ev.target);
    if (!dir || (dir === tab().path && dragging.every((p) => parentOf(p) === dir) && !ev.ctrlKey)) { clearDropMarks(); return; }
    ev.preventDefault();
    const mode = dropMode(ev, dragging, dir);
    ev.dataTransfer.dropEffect = mode;
    const mark = ev.target.closest(".tab, .row.dir, .tile.dir, .item.dir, #crumbs .crumb") ?? $("list");
    if (!mark.classList.contains("drop-target")) { clearDropMarks(); mark.classList.add("drop-target"); }
    // Hovering over a tab for a moment opens it, so you can drop deeper.
    const tabEl = ev.target.closest(".tab");
    if (tabEl && springTab !== tabEl.dataset.id) {
      springTab = tabEl.dataset.id; clearTimeout(springTimer);
      springTimer = setTimeout(() => { const x = state.tabs.find((y) => String(y.id) === springTab); if (x && dragging) activate(x.id); }, 700);
    } else if (!tabEl) { springTab = null; clearTimeout(springTimer); }
  });
  host.addEventListener("drop", (ev) => {
    const dir = dropDir(ev.target);
    clearDropMarks(); clearTimeout(springTimer); springTab = null;
    if (!dir) return;
    ev.preventDefault();
    const paths = dragging;
    dragging = null;
    transfer(dropMode(ev, paths, dir), paths, dir);
  });
}

$("list").addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  const it = itemAt(ev.target);
  const e = it ? tab().view[+it.dataset.index] : null;
  // Shift+right-click goes straight to Explorer's menu, with its extra entries.
  if (e && ev.shiftKey && SHELL_MENU && !inZip(e.path)) shellMenu(targets(tab()), ev.clientX, ev.clientY, true);
  else if (e) itemMenu(ev, e);
  else backgroundMenu(ev);
});
$("list").addEventListener("mousedown", (ev) => {
  if (ev.button === 0 && !itemAt(ev.target) && !ev.ctrlKey && !ev.shiftKey) { tab().selected.clear(); scheduleRows(); }
});
document.addEventListener("contextmenu", (ev) => { if (!ev.target.closest("input")) ev.preventDefault(); });

// Column sort and resize.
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
$("undo").onclick = undo;
$("theme").onclick = openAppearance;
$("pin").onclick = (ev) => { const r = ev.currentTarget.getBoundingClientRect(); pinMenu(r.left, r.bottom + 4, tab().path); };
initVideoPeek(() => scheduleRows());
initBigView({
  step: (d) => {
    const t = tab();
    if (!t.view.length) return null;
    setCursor(t, (t.cursor + d + t.view.length) % t.view.length);
    return { entry: cursorEntry(t), pos: t.cursor, total: t.view.length };
  },
  open: (e) => openEntry(tab(), e),
  origin: () => document.querySelector(`#rows [data-index="${tab().cursor}"]`)?.getBoundingClientRect() ?? null,
});
initChips({
  get: () => tab()?.chips,
  change: changeChips,
  save: saveSearch,
  canSave: () => { const t = tab(); return !!t && (!!(t.search?.query ?? t.filter).trim() || chipsActive(t.chips)); },
});
$("search").addEventListener("focus", () => renderToolbar());
$("search").addEventListener("blur", () => setTimeout(() => { if (state.tabs.length) renderToolbar(); }, 0));
initCrumbs({ navigate: (p) => navigate(tab(), p) });
initCompare({ open: (p) => navigate(tab(), p) });
initHistory({ navigate: (p) => navigate(tab(), p), changed: refreshAll });
initShellThumbs(() => scheduleRows());
initJump({ navigate: (p) => navigate(tab(), p), openInNewTab: (p) => newTab(p) });
initFileOps({
  refresh: refreshAll,
  render: scheduleRows,
  status: (text) => { busyText = text; renderStatus(); },
  // After a paste, select what arrived in every tab showing that folder.
  select: (dir, paths) => { for (const x of state.tabs) if (x.path === dir) x.selected = new Set(paths); },
});
addEventListener("blur", stopPeek);
addEventListener("focus", () => scheduleRows());
initViewMenu({ getMode: mode, setMode, getInfo: () => !!settings.view.info, toggleInfo });

$("address").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") { navigate(tab(), ev.target.value.trim()); $("list").focus(); }
  if (ev.key === "Escape") { ev.target.value = tab().path; $("list").focus(); }
});
$("address").addEventListener("focus", (ev) => ev.target.select());

// Search box: typing filters this folder instantly; Enter searches subfolders.
$("search").addEventListener("input", (ev) => {
  const t = tab();
  if (t.search) { invoke("cancel_search"); t.search = null; t.sseq++; }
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
  if (isBigViewOpen()) { if (bigViewKey(ev)) ev.preventDefault(); return; }
  if (document.querySelector("dialog[open]") || isViewMenuOpen() || isJumpOpen() || isHistoryOpen()) return;
  const typing = ev.target.tagName === "INPUT";
  const t = tab();
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key;
  const handled = () => ev.preventDefault();

  // Tab and window shortcuts work everywhere, even while typing.
  if (ctrl && key === "Tab") { handled(); return cycleTab(ev.shiftKey ? -1 : 1); }
  if (ctrl && key.toLowerCase() === "t") { handled(); return newTab(t.path); }
  if (ctrl && key.toLowerCase() === "w") { handled(); return closeTab(t.id); }
  if (ctrl && ev.shiftKey && /^Digit[1-4]$/.test(ev.code)) { handled(); closeViewMenu(); return setMode(MODES[+ev.code.slice(5) - 1].id); }
  if (ev.altKey && !ctrl && ev.code === "KeyP") { handled(); return toggleInfo(); }
  if (ctrl && !ev.shiftKey && /^[1-9]$/.test(key)) { handled(); const i = key === "9" ? state.tabs.length - 1 : +key - 1; if (state.tabs[i]) activate(state.tabs[i].id); return; }
  if (ctrl && key.toLowerCase() === "l") { handled(); return startEditing(); }
  if (ctrl && !ev.shiftKey && key.toLowerCase() === "p") { handled(); return openJump(); }
  if (ctrl && !ev.shiftKey && key.toLowerCase() === "h") { handled(); return openHistory(); }
  if (ctrl && key.toLowerCase() === "f") { handled(); return $("search").focus(); }
  if (key === "F5") { handled(); return refreshAll(); }
  if (ctrl && !typing && (key === "-" || ev.code === "NumpadSubtract")) { handled(); return zoomBy(1 / 1.1); }
  if (ctrl && !typing && (key === "=" || key === "+" || ev.code === "NumpadAdd")) { handled(); return zoomBy(1.1); }
  if (ctrl && !typing && (key === "0" || ev.code === "Numpad0")) { handled(); return setZoom(1); }
  if (typing) return;

  const grid = isGrid();
  const flow = mode() === "list";
  const perRow = grid ? gridMetrics().perRow : 1;
  const perCol = flow ? listMetrics().perCol : 0;
  if (ev.altKey && key === "ArrowLeft") { handled(); return $("back").onclick(); }
  if (ev.altKey && key === "ArrowRight") { handled(); return $("forward").onclick(); }
  if ((ev.altKey && key === "ArrowUp") || key === "Backspace") { handled(); return $("up").onclick(); }
  if (key === "Escape" && (t.filter || t.search)) { handled(); return clearSearch(t); }
  if (key === "ArrowDown") { handled(); return setCursor(t, t.cursor + perRow, { extend: ev.shiftKey }); }
  if (key === "ArrowUp") { handled(); return setCursor(t, t.cursor - perRow, { extend: ev.shiftKey }); }
  if ((grid || flow) && key === "ArrowRight") { handled(); return setCursor(t, t.cursor + (flow ? perCol : 1), { extend: ev.shiftKey }); }
  if ((grid || flow) && key === "ArrowLeft") { handled(); return setCursor(t, t.cursor - (flow ? perCol : 1), { extend: ev.shiftKey }); }
  if (key === "Home") { handled(); return setCursor(t, 0, { extend: ev.shiftKey }); }
  if (key === "End") { handled(); return setCursor(t, t.view.length - 1, { extend: ev.shiftKey }); }
  if (key === "PageDown" || key === "PageUp") {
    handled();
    const page = flow ? perCol * Math.max(1, Math.floor($("list").clientWidth / listMetrics().w))
      : grid ? perRow * Math.max(1, Math.floor($("list").clientHeight / gridMetrics().h)) : Math.max(1, Math.floor($("list").clientHeight / rowH()) - 1);
    return setCursor(t, t.cursor + (key === "PageDown" ? page : -page), { extend: ev.shiftKey });
  }
  if (key === "Enter") { handled(); return openEntry(t, cursorEntry(t)); }
  if (key === " " && !ctrl && t.view.length) { handled(); return openBigView(cursorEntry(t), t.cursor, t.view.length); }
  if (key === "Delete") { handled(); return trashSelected(); }
  if (key === "F2") { handled(); return renameItems(); }
  if (ctrl && key.toLowerCase() === "z") { handled(); return undo(); }
  if (ctrl && !ev.shiftKey && key.toLowerCase() === "c") { handled(); return toClipboard(targets(t).map((x) => x.path), false); }
  if (ctrl && !ev.shiftKey && key.toLowerCase() === "x") { handled(); return toClipboard(targets(t).map((x) => x.path), true); }
  if (ctrl && !ev.shiftKey && key.toLowerCase() === "v") { handled(); return pasteInto(t.path); }
  if (ctrl && key.toLowerCase() === "a") { handled(); t.selected = new Set(t.view.map((e) => e.path)); return scheduleRows(); }
  if (ctrl && ev.shiftKey && key.toLowerCase() === "n") { handled(); return newFolder(); }
});

// ---------- start ----------
(async () => {
  await loadSettings();
  applyLook();
  $("main").classList.toggle("with-info", !!settings.view.info);
  const places = await invoke("places");
  initSidebar(places, {
    navigate: (p) => navigate(tab(), p),
    openInNewTab: (p) => newTab(p, false),
    currentPath: () => tab()?.path ?? "",
    runSearch: runSaved,
  });
  const home = places.find((p) => p.kind === "folder")?.path ?? places[0]?.path ?? "/";
  const saved = settings.session?.tabs?.filter((p) => typeof p === "string" && p) ?? [];
  const savedActive = settings.session?.active ?? 0;
  if (saved.length) {
    // Tabs from last time. A folder that is gone now (or a drive that is
    // not connected) opens with its error message rather than vanishing.
    saved.forEach((p, i) => newTab(p, i === 0));
    state.active = state.tabs[Math.min(Math.max(0, savedActive), state.tabs.length - 1)].id;
    renderAll();
    saveSession();
  } else {
    newTab(home);
  }
  $("list").focus();
})();
