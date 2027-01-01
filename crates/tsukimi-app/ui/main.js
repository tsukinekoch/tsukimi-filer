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

import "./dom-safe.js";
import { thumbInto, shellThumb } from "./thumbs.js";

import {
  $, el, invoke, convertFileSrc, parentOf, join, baseName, crumbsOf, isVirtual, VIRTUAL, homeCategory, fmtSize, fmtDate, toast, ask,
  showMenu, hideMenu, settings, loadSettings, saveSettings, followSettings,
} from "./common.js";
import { iconFor, extOf, IMAGE_EXTS, uiIcon, isLink, linkInfo, setLinkInfo } from "./icons.js";
import { initSidebar, renderSidebar, pinMenu, pinItems, setPlaces, mapNetworkDrive, toggleSidebar } from "./sidebar.js";
import { beginDrag, registerDropZone, dropMode, modeLabel, initExternalDrops, springOpen } from "./dnd.js";
import { applyLook, setBackgroundImage } from "./appearance.js";
import { openSettings, initSettings } from "./settings-ui.js";
import { initGroups, openAsGroup, newGroup, joinGroup, groupOfTab, tabStrip, subStrip, renderSaved, syncBoard, chipDrop, savedDrop, placeGroup, boardDrop, panelDrop, afterReorder, keepOpenGroups, restoreOpenGroups, refreshStills } from "./groups.js";
import { openBatchRename } from "./rename-dialog.js";
import { initTransfers, copyToClipboard, paste, transfer, cutPaths } from "./transfer-ui.js";
import { openHistory, openTrash, undoLast, redoLast, deleteItems, chainsOf, describe } from "./history-ui.js";
import { typeName, groupOf, GROUPS } from "./types.js";
import { isDenied, retryElevated } from "./elevate.js";
import { initPreview, updatePreview, togglePreview } from "./preview.js";
import { newWindow, syncSystemSettings, maybeAskDefaultApp } from "./system-ui.js";
import { initUpdates } from "./update-ui.js";
import { comboOf, keyText, COMMANDS } from "./keys.js";
import { currentKeymap, applyKeyHints, withKey } from "./shortcuts-ui.js";

const COMMAND_BY_ID = new Map(COMMANDS.map((c) => [c.id, c]));
const K = (id) => keyText(settings.keys, id);
import { clampZoom, wheelFactor, metrics, textScale, anchoredScrollTop } from "./zoom.js";
import { editName, nameProblem, freshName, placeNameEdit } from "./inline-name.js";

const GRID_PAD = 12;
// Room around the details list so rows and the selection do not touch the edges.
const LIST_PAD_X = 10, LIST_PAD_Y = 6;
const SIZE_WORKERS = 2;

const state = { tabs: [], active: null, nextId: 1 };
let soloWindow = false;
const sizeCache = new Map(); // folder path -> DirSize | null
const sizeQueue = [];
let sizeRunning = 0;

// The tab on screen. If the one marked current is gone (closed while a
// late click or callback still named it), the first tab takes its place.
const tab = () => {
  const t = state.tabs.find((x) => x.id === state.active);
  if (t || !state.tabs.length) return t;
  state.active = state.tabs[0].id;
  return state.tabs[0];
};
// Each tab (and so each board panel) keeps its own look: view mode, zoom,
// sort and grouping. A change of mode, zoom or columns also becomes the
// default for new tabs; sort and grouping are remembered per folder instead.
// `lookTab` lets the still pictures of board panels draw with their tab's look.
let lookTab = null;
function lookOf(t) {
  const l = t?.look ?? {};
  return {
    mode: l.mode ?? settings.view.mode,
    zoom: { ...(settings.view.zoom ?? {}), ...(l.zoom ?? {}) },
    sort: l.sort ?? settings.sort,
    group: l.group ?? settings.view.group ?? "none",
    cols: { ...settings.view.cols, ...(l.cols ?? {}) },
  };
}
function setLook(t, patch, save = true) {
  const old = t.look ?? {};
  t.look = { ...old, ...patch };
  if (patch.zoom) t.look.zoom = { ...(old.zoom ?? {}), ...patch.zoom };
  if (patch.cols) t.look.cols = { ...(old.cols ?? {}), ...patch.cols };
  if (patch.mode) settings.view.mode = patch.mode;
  if (patch.zoom) settings.view.zoom = { ...settings.view.zoom, ...patch.zoom };
  if (patch.cols) settings.view.cols = { ...settings.view.cols, ...patch.cols };
  if (save) saveSettings();
}
// Sort and grouping per folder: a folder opens the way it was last sorted,
// in any tab. Folders never sorted use settings.sort / settings.view.group.
const FOLDER_LOOKS_MAX = 500;
const folderKey = (p) => (IS_WINDOWS ? p.toLowerCase() : p).replace(/(.)[\\/]+$/, "$1");
function folderLook(p) {
  const r = p && settings.folderLooks?.[folderKey(p)];
  return r ? { sort: { ...r.sort }, group: r.group } : null;
}
/** The tab takes the sort and grouping remembered for its folder. */
function applyFolderLook(t) {
  const r = folderLook(t.path);
  t.look = { ...(t.look ?? {}), sort: r?.sort ?? { ...settings.sort }, group: r?.group ?? settings.view.group ?? "none" };
  t.sorted = !!r;
}
function rememberFolderLook(t) {
  if (t.search || !t.path) return;
  const l = lookOf(t);
  const all = { ...(settings.folderLooks ?? {}) };
  all[folderKey(t.path)] = { sort: { ...l.sort }, group: l.group, at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > FOLDER_LOOKS_MAX) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - FOLDER_LOOKS_MAX).forEach((k) => delete all[k]);
  settings.folderLooks = all;
}

const mode = () => lookOf(lookTab ?? tab()).mode;
const zoomOf = (m = mode()) => clampZoom(m, lookOf(lookTab ?? tab()).zoom?.[m] ?? 1);
const spacingOf = (m = mode()) => settings.view.spacing?.[m === "details" ? "details" : "boxes"];
const rowH = () => metrics("details", zoomOf("details"), spacingOf("details")).row;

// ---------- tabs ----------
function newTab(path, activate = true) {
  const t = {
    id: state.nextId++, path, back: [], fwd: [], entries: [], view: [], filter: "", search: null,
    status: "loading", error: null, seq: 0, selected: new Set(), cursor: 0, anchor: 0, scrollTop: 0,
    group: null, locked: false,
    // Starts with the last look used; changes to it stay with this tab.
    look: { mode: settings.view.mode, zoom: { ...(settings.view.zoom ?? {}) }, cols: { ...settings.view.cols } },
  };
  applyFolderLook(t);
  state.tabs.push(t);
  if (activate) state.active = t.id;
  load(t);
  renderAll();
  return t;
}

function closeTab(id) {
  if (state.tabs.find((t) => t.id === id)?.locked) return toast("ロック中のタブは閉じられない");
  // Closing the last tab closes the window, like Explorer.
  if (state.tabs.length === 1) { window.__TAURI__.window.getCurrentWindow().close(); return; }
  const i = state.tabs.findIndex((t) => t.id === id);
  state.tabs.splice(i, 1); // any in-flight load for it is ignored (rule 2)
  if (state.active === id) state.active = state.tabs[Math.max(0, i - 1)].id;
  renderAll();
}

function activate(id) {
  if (!state.tabs.some((t) => t.id === id)) return; // closed in the meantime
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
  const moved = t.path !== path;
  t.path = path;
  if (moved) applyFolderLook(t);
  t.filter = ""; t.search = null;
  t.selected.clear(); t.cursor = 0; t.anchor = 0; t.scrollTop = 0;
  load(t);
  if (t.id === state.active) { $("list").scrollTop = 0; renderAll(); }
}

// A new tab lists the first sidebar category (or the drives): shortcuts, not
// a folder, so nothing is pasted, dropped, renamed or deleted here.
let placesList = [], homeKey = "";
function homeEntries() {
  const cat = homeCategory();
  if (cat) return cat.items.map((it) => ({ name: it.name, path: it.path, kind: it.kind === "file" ? "file" : "dir", hidden: false }));
  return placesList.filter((p) => p.kind !== "folder").map((p) => ({ name: p.name ?? p.path, path: p.path, kind: "dir", hidden: false }));
}
const isHome = (t) => t.path === VIRTUAL.home;

async function load(t, { keepSelection = false, quiet = false } = {}) {
  const seq = ++t.seq;
  const path = t.path;
  if (!quiet) {
    t.status = "loading"; t.error = null;
    if (t.id === state.active) renderTabs();
  }
  try {
    const entries = path === VIRTUAL.home ? homeEntries() : await invoke("list_dir", { path });
    if (seq !== t.seq || !state.tabs.includes(t)) return; // stale (rule 2)
    t.entries = entries;
    t.status = "ok";
    if (!keepSelection) t.selected.clear();
  } catch (e) {
    if (seq !== t.seq || !state.tabs.includes(t)) return;
    t.entries = []; t.status = "error"; t.error = String(e);
  }
  const atCursor = keepSelection ? t.view?.[t.cursor]?.path : null;
  // What is gone (deleted, moved away) is no longer selected.
  if (keepSelection && t.selected.size) {
    const here = new Set((t.search ? t.search.hits : t.entries).map((e) => e.path));
    for (const p of t.selected) if (!here.has(p)) t.selected.delete(p);
  }
  rebuildView(t);
  if (atCursor) { const i = t.view.findIndex((x) => x.path === atCursor); if (i >= 0) t.cursor = i; }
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
  const { desc } = lookOf(t).sort;
  const key = sortKey(t);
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
  const gkey = lookOf(t).group;
  const foldersFirst = settings.view.foldersFirst !== false;
  const gOf = new Map();
  if (gkey !== "none") for (const e of items) gOf.set(e, groupOf(gkey, e, size));
  // Recent files keep their order (newest first) unless sorted by a column.
  if ((t.path === VIRTUAL.recent || isHome(t)) && !t.sorted) { t.view = items; t.groups = [{ start: 0, end: items.length, label: null }]; t.cursor = Math.min(t.cursor, Math.max(0, items.length - 1)); return; }
  t.view = [...items].sort((a, b) => {
    if (gkey !== "none") {
      const [ra, la] = gOf.get(a), [rb, lb] = gOf.get(b);
      if (ra !== rb) return ra - rb;
      if (la !== lb) return la < lb ? -1 : 1;
    }
    if (foldersFirst) {
      const da = a.kind === "dir" ? 0 : 1, db = b.kind === "dir" ? 0 : 1;
      if (da !== db) return da - db;
    }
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
const SIZE_PATIENCE_MS = 15000;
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
    // A folder that takes long (a share that does not answer) gives its
    // place to the next one; its size still shows when it arrives.
    let freed = false;
    const free = () => { if (!freed) { freed = true; sizeRunning--; pumpSizes(); } };
    const slow = setTimeout(free, SIZE_PATIENCE_MS);
    invoke("folder_size", { path })
      .then((s) => sizeCache.set(path, s))
      .catch(() => sizeCache.set(path, null))
      .finally(() => { clearTimeout(slow); scheduleRows(); free(); });
  }
}

// ---------- layout ----------
function columns(t) {
  const c = lookOf(t).cols;
  const show = settings.view.show ?? {};
  const cols = [["name", "名前", c.name], ["size", "サイズ", c.size]];
  if (show.type) cols.push(["type", "種類", c.type ?? 130]);
  cols.push(["modified", "更新日時", c.modified]);
  if (show.created) cols.push(["created", "作成日時", c.created ?? 150]);
  if (t.search || t.path === VIRTUAL.recent) cols.push(["location", "場所", c.location]);
  return cols;
}

/** What the list is sorted by. Any of SORTS works whether or not its column
 * is shown; 場所 only where that column is (search results, recent files). */
const SORTS = [["name", "名前"], ["modified", "更新日時"], ["created", "作成日時"], ["type", "種類"], ["size", "サイズ"]];
function sortKey(t) {
  const k = lookOf(t).sort?.key;
  return SORTS.some(([c]) => c === k) || columns(t).some(([c]) => c === k) ? k : "name";
}

const NAME_MIN = 120;
/** Sorting by a hidden column would leave the order unexplained: go back to names. */
function sortByShownColumn() {}
function applyColumns(t) {
  const { cols, roww } = columnWidths(t, $("list").clientWidth);
  $("view").style.setProperty("--cols", cols);
  // Rows end with the last column: the space to the right is background.
  $("view").style.setProperty("--roww", roww);
}
function columnWidths(t, width) {
  const cols = columns(t);
  // Widths are stored at 100%. The short columns grow with the details
  // zoom so sizes and dates are not cut off; the name column keeps its
  // width (long names already end in "…") so the row still fits.
  const z = zoomOf("details");
  const scaled = ([key, , w]) => Math.round(key === "name" ? w : w * z);
  // When the pane is narrow, the name column gives up width first so the
  // other columns stay in view; it scrolls sideways only below NAME_MIN.
  const others = cols.reduce((n, c) => n + (c[0] === "name" ? 0 : scaled(c)), 0);
  // clientWidth is rounded; keep 2px spare so a fractional width does not scroll.
  const room = width - others - 2 - 2 * LIST_PAD_X;
  const px = (c) => (c[0] === "name" && room > 0 ? Math.max(Math.min(scaled(c), room), Math.min(NAME_MIN, scaled(c))) : scaled(c));
  return { cols: cols.map((c) => px(c) + "px").join(" ") + " 1fr", roww: cols.reduce((n, c) => n + px(c), 0) + "px" };
}

// Where each item goes, with a heading above every group. Without
// grouping this is the plain list / grid.
function layout(t, width = $("list").clientWidth) {
  const grid = mode() !== "details";
  const g = grid ? gridMetrics(width) : { w: 0, h: rowH(), perRow: 1 };
  const pad = grid ? GRID_PAD : LIST_PAD_Y;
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

function gridMetrics(width = $("list").clientWidth) {
  const { w, h, tw, th } = metrics(mode(), zoomOf(), spacingOf());
  const perRow = Math.max(1, Math.floor((width - 2 * GRID_PAD) / w));
  return { w, h, tw, th, perRow };
}

// ---------- rendering ----------
function renderAll() {
  if (!tab()) return; // before the first tab exists
  renderTabs(); renderToolbar(); renderSidebar(); renderList(); renderStatus();
  updatePreview(cursorEntry(tab()));
}

// ---------- live folders ----------
// The backend watches the folders the tabs show and says when one changed.
let watchedKey = "";
function syncWatches() {
  const paths = [...new Set(state.tabs.map((t) => t.path).filter((p) => p && !isVirtual(p)))];
  const key = paths.join("\n");
  if (key === watchedKey) return;
  watchedKey = key;
  invoke("watch_dirs", { paths }).catch(() => {});
}

function onDirChanged(dir) {
  for (let p = dir; p; p = parentOf(p)) sizeCache.delete(p);
  for (const t of state.tabs) {
    if (t.path !== dir || t.search) continue;
    load(t, { keepSelection: true, quiet: true });
  }
}

function markTabOverflow() {
  const r = $("tabs");
  r.classList.toggle("overflow", r.scrollWidth > r.clientWidth + 1 && r.scrollLeft + r.clientWidth < r.scrollWidth - 1);
}
addEventListener("resize", () => markTabOverflow());
$("tabs").addEventListener("scroll", () => markTabOverflow(), { passive: true });

// Every tab in a row has the same width. While tabs are closed one after
// another with the pointer on the tab bar, the width stays as it was, so
// the next × stays under the pointer; it settles when the pointer leaves.
function holdTabWidths(tabEl) {
  const row = tabEl.parentElement;
  if (!row) return;
  row.style.setProperty("--tab-hold", tabEl.offsetWidth + "px");
  row.classList.add("hold");
  $("tabbar").addEventListener("pointerleave", () => {
    for (const r of document.querySelectorAll(".hold")) r.classList.remove("hold");
  }, { once: true });
}

function renderTabs() {
  syncWatches();
  const tabEl = (t) => {
    const e = el("div", { class: "tab" + (t.id === state.active ? " active" : ""), title: t.path, dataset: { tab: t.id } },
      el("span", { class: "title" }, (t.search ? "🔍 " : "") + baseName(t.path)),
      t.status === "loading" || t.search?.status === "loading" ? el("span", { class: "busy" }) : null,
      t.locked ? el("span", { class: "lock", title: "ロック中" }, uiIcon("lock"))
        : el("button", { class: "close", title: withKey("閉じる", "closeTab"), onclick: () => { holdTabWidths(e); closeTab(t.id); } }, uiIcon("close")));
    e.onmousedown = (ev) => {
      if (ev.button === 1) { ev.preventDefault(); holdTabWidths(e); closeTab(t.id); }
      else if (ev.button === 0 && !ev.target.closest(".close")) activate(t.id);
    };
    e.onpointerdown = (ev) => { if (!ev.target.closest(".close")) beginDrag(ev, () => {
      // The tab may have been drawn again since the press (it became active).
      const now = document.querySelector(`.tab[data-tab="${t.id}"]`) ?? e;
      return { kind: "tab", id: t.id, label: "タブ「" + baseName(t.path) + "」", look: now, w: now.offsetWidth };
    }); };
    return e;
  };
  $("tabs").replaceChildren(...tabStrip(tabEl));
  markTabOverflow();
  subStrip(tabEl);
  renderSaved();
  syncBoard();
  keepOpenGroups();
}

function renderToolbar() {
  const t = tab();
  if (document.activeElement !== $("address")) $("address").value = t.path;
  renderCrumbs(t);
  if (document.activeElement !== $("search")) $("search").value = t.search?.query ?? t.filter;
  $("search-clear").hidden = !(t.filter || t.search);
  $("searchbox").classList.toggle("used", !!(t.filter || t.search));
  $("back").disabled = !t.back.length;
  $("forward").disabled = !t.fwd.length;
  $("up").disabled = !parentOf(t.path);
  $("viewbtn-icon").replaceChildren(viewIcon(mode()));
}

const VIEW_ICONS = {
  details: '<path d="M5 7h14M5 12h14M5 17h14"/>',
  tiles: '<rect x="4.5" y="4.5" width="6" height="6" rx="1.2"/><rect x="13.5" y="4.5" width="6" height="6" rx="1.2"/><rect x="4.5" y="13.5" width="6" height="6" rx="1.2"/><rect x="13.5" y="13.5" width="6" height="6" rx="1.2"/>',
  large: '<rect x="4.5" y="4.5" width="15" height="15" rx="2.5"/>',
};
function viewIcon(m) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "ti"); s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); s.setAttribute("aria-hidden", "true");
  s.innerHTML = VIEW_ICONS[m] ?? VIEW_ICONS.details;
  return s;
}

function headerCells(t) {
  return columns(t).map(([key, label]) => el("div", { dataset: { sort: key, col: key }, class: sortKey(t) === key ? "sorted" + (lookOf(t).sort.desc ? " desc" : "") : "" },
    label, el("span", { class: "grip", dataset: { col: key } })));
}

// Rows (or boxes) of item i in a layout, shared by the list and the still copies.
function itemNode(t, e, i, L, cols) {
  const cls = e.kind + (e.hidden ? " hidden-item" : "") + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "") + (cutPaths.has(e.path) ? " cut" : "");
  const p = L.pos(i);
  if (cols) {
    const row = el("div", { class: "row " + cls, dataset: { index: i } }, ...cols.map((k) => cellFor(k, e, t)));
    row.style.top = p.y + "px";
    return row;
  }
  const tile = el("div", { class: "tile " + cls, dataset: { index: i } },
    thumbFor(e), nameCell(e, "label"),
    mode() === "large" ? el("div", { class: "meta" }, sizeText(e).text) : null);
  tile.style.left = p.x + Math.round((L.w - L.tw) / 2) + "px";
  tile.style.top = p.y + Math.round((L.h - L.th) / 2) + "px";
  tile.style.width = L.tw + "px";
  tile.style.height = L.th + "px";
  return tile;
}
function groupHead(b, L) {
  const h = el("div", { class: "group-head" }, el("span", {}, b.label), el("span", { class: "count" }, `${b.end - b.start}`));
  h.style.top = b.top + "px";
  h.style.height = L.headH + "px";
  return h;
}

/**
 * A still picture of tab t's list at w x h: same zoom, columns and scroll
 * as when it is in use, but nothing runs in it. Used for the board panels
 * that are not in use. Item nodes carry data-index into t.view.
 */
function stillView(t, w, h) {
  lookTab = t;
  try { return drawStill(t, w, h); } finally { lookTab = null; }
}
function drawStill(t, w, h) {
  const grid = mode() !== "details";
  const wrap = el("div", { class: "still" + (grid ? " grid-mode" : "") });
  wrap.style.setProperty("--row", rowH() + "px");
  wrap.style.setProperty("--zt", textScale(mode(), zoomOf()));
  const listH = Math.max(0, h - (grid ? 0 : 31));
  let cols = null;
  if (!grid) {
    const cw = columnWidths(t, w);
    wrap.style.setProperty("--cols", cw.cols);
    wrap.style.setProperty("--roww", cw.roww);
    wrap.append(el("div", { class: "still-head" }, ...headerCells(t)));
    cols = columns(t).map((c) => c[0]);
  }
  const L = layout(t, w);
  const top = Math.max(0, Math.min(t.scrollTop || 0, L.height - listH));
  const rows = el("div", { class: grid ? "still-rows grid " + mode() : "still-rows" });
  rows.style.transform = `translateY(${-top}px)`;
  if (L.headH) for (const b of L.blocks) if (b.top + L.headH >= top && b.top <= top + listH) rows.append(groupHead(b, L));
  const [first, last] = L.range(top, top + listH);
  for (let i = first; i < last; i++) rows.append(itemNode(t, t.view[i], i, L, cols));
  wrap.append(el("div", { class: "still-list" }, rows));
  return wrap;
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
    $("header").replaceChildren(...headerCells(t));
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
  requestAnimationFrame(() => { rowsScheduled = false; if (!tab()) return; renderRows(); renderStatus(); updatePreview(cursorEntry(tab())); });
}

function nameCell(e, cls) {
  // Extension in its own span so it can have its own color.
  if (e.kind === "dir") return el("div", { class: cls }, el("span", { class: "stem" }, e.name));
  const dot = e.name.lastIndexOf(".");
  // Like Explorer, shortcuts show without .lnk / .url.
  if (isLink(e)) return el("div", { class: cls }, el("span", { class: "stem" }, e.name.slice(0, dot)));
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

// OneDrive and other cloud files: only online, or kept on this PC.
function cloudMark(e) {
  if (!e.cloud) return null;
  return el("span", { class: "cloud " + e.cloud, title: e.cloud === "online" ? "オンラインのみ" : "常にこの PC に保存" }, e.cloud === "online" ? "☁" : "●");
}

function cellFor(key, e, t) {
  switch (key) {
    case "name": return el("div", { class: "namecell" }, iconFor(e), nameCell(e, "name"), cloudMark(e));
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
  const src = e.kind !== "file" || isLink(e) ? null
    : SHELL_THUMBS ? shellThumb(e.path, size)
    : isImage ? convertFileSrc(e.path) : null;
  const holder = el("div", { class: "thumb" });
  if (!src) { holder.append(iconFor(e)); return holder; }
  // The icon until the picture is really there (no empty checkered tile).
  return thumbInto(holder, src, e.modified_unix_ms, () => iconFor(e), () => { holder.className = "thumb image" + (SHELL_THUMBS && !isImage ? " shell" : ""); });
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
      frag.append(groupHead(b, L));
    }
  }
  const cols = mode() === "details" ? columns(t).map((c) => c[0]) : null;
  for (let i = first; i < last; i++) frag.append(itemNode(t, t.view[i], i, L, cols));
  $("rows").replaceChildren(frag);
  placeNameEdit();
  askLinks(t.view.slice(first, last));
}

// Shortcuts on screen: where they point is read from the files in one go,
// then the rows are drawn again with the target's icon.
let linkAsk = null;
function askLinks(entries) {
  const want = entries.filter((e) => isLink(e) && /\.lnk$/i.test(e.name) && linkInfo(e.path) === undefined).map((e) => e.path);
  if (!want.length || linkAsk) return;
  for (const p of want) setLinkInfo(p, null);
  linkAsk = invoke("link_info", { paths: want }).then((r) => {
    want.forEach((p, i) => setLinkInfo(p, r?.[i] ?? null));
  }).catch(() => {}).finally(() => { linkAsk = null; scheduleRows(); });
}

function renderStatus() {
  const t = tab();
  const parts = [];
  if (t.search) {
    const s = t.search;
    parts.push(s.status === "loading" ? `「${s.query}」を検索中…` : `「${s.query}」${t.view.length} 個${s.truncated ? "（多すぎるので途中まで）" : ""}`);
  } else {
    parts.push(t.filter ? `${t.view.length} / ${t.entries.length} 個` : `${t.view.length} 個`);
  }
  if (t.hiddenCount) parts.push(`隠し ${t.hiddenCount} 個`);
  if (t.selected.size) {
    let bytes = 0;
    for (const e of t.view) if (t.selected.has(e.path)) bytes += e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? 0 : e.size ?? 0;
    parts.push(`${t.selected.size} 個選択（${fmtSize(bytes)}）`);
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
  else if (isLink(e) && linkInfo(e.path)?.dir) navigate(t, linkInfo(e.path).target);
  else invoke("open_path", { path: e.path }).catch((err) => toast("開けなかった: " + err));
}

async function trashSelected(permanent = false) {
  if (isHome(tab())) return toast("ここは一覧なので、消すならサイドバーで登録を解除してください");
  const items = targets(tab());
  if (await deleteItems(items.map((e) => e.path), { permanent })) refreshAll();
}

async function renameItems() {
  const t = tab();
  if (isHome(t)) return;
  const items = targets(t);
  if (!items.length) return;
  if (items.length > 1) {
    const parents = new Set(items.map((e) => parentOf(e.path)));
    if (parents.size > 1) return toast("一括変更は同じフォルダの中のものだけ選んでね");
    return openBatchRename(items, t.search ? items : t.entries, [...parents][0], refreshAll);
  }
  renameInList(t, items[0]);
}

const sameName = (a, b) => (IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Types the new name over the item itself, in the list. */
function renameInList(t, e) {
  const at = t.path;
  const i = () => t.view.findIndex((x) => x.path === e.path);
  ensureVisible(t, Math.max(0, i()));
  renderRows();
  // A shortcut is renamed without its hidden .lnk / .url, which is kept.
  const hiddenExt = isLink(e) ? e.name.slice(e.name.lastIndexOf(".")) : "";
  const full = (v) => (hiddenExt && !v.toLowerCase().endsWith(hiddenExt.toLowerCase()) ? v + hiddenExt : v);
  editName({
    host: $("list"),
    value: hiddenExt ? e.name.slice(0, -hiddenExt.length) : e.name,
    selectStem: e.kind !== "dir" && !hiddenExt,
    find: () => $("rows").querySelector(`[data-index="${i()}"] .stem`)?.parentElement ?? null,
    gone: () => tab() !== t || t.path !== at || (t.status === "ok" && i() < 0),
    check: (v) => nameProblem(full(v), (t.search ? [] : t.entries).filter((x) => x.path !== e.path).map((x) => x.name), e.name, IS_WINDOWS),
    onBad: (why) => toast(why),
    commit: async (v) => {
      const name = full(v);
      try { await invoke("rename", { path: e.path, newName: name }); }
      catch (err) {
        if (!isDenied(err)) return "変えられなかった: " + err;
        if (!(await retryElevated({ op: "rename", path: e.path, name }, "名前の変更"))) return "変えられなかった";
      }
      let k = -1;
      for (let tries = 0; tries < 10 && k < 0; tries++) {
        if (tries) await new Promise((r) => setTimeout(r, 100));
        await load(t, { keepSelection: true, quiet: true });
        k = t.view.findIndex((x) => sameName(x.name, name));
      }
      if (k >= 0) { t.selected = new Set([t.view[k].path]); t.cursor = k; t.anchor = k; renderRows(); }
      refreshAll();
      return true;
    },
  });
}

/** Makes "新しいフォルダ" (or a file) at once, like Explorer, and types its name in the list. */
async function createInList(kind) {
  const t = tab();
  if (isVirtual(t.path)) return;
  if (t.search || t.filter) clearSearch(t);
  const name = freshName(kind === "dir" ? "新しいフォルダ" : "新しいテキスト ドキュメント.txt", t.entries.map((x) => x.name), IS_WINDOWS);
  const path = join(t.path, name);
  try { await invoke(kind === "dir" ? "mkdir" : "create_file", { path }); }
  catch (err) {
    if (!(kind === "dir" && isDenied(err) && (await retryElevated({ op: "mkdir", dest: t.path, name }, "フォルダの作成")))) return toast("作れなかった: " + err);
  }
  // Found by name: the folder's path as listed can be spelled another way
  // than the one joined here (short 8.3 names, case). A load started by
  // the folder watcher can overtake this one, so look again a few times.
  let k = -1;
  for (let tries = 0; tries < 10 && k < 0; tries++) {
    if (tries) await new Promise((r) => setTimeout(r, 100));
    await load(t, { keepSelection: true, quiet: true });
    k = t.view.findIndex((x) => sameName(x.name, name));
  }
  if (k < 0) return refreshAll();
  t.selected = new Set([t.view[k].path]);
  t.cursor = k; t.anchor = k;
  renameInList(t, t.view[k]);
}
const newFolder = () => createInList("dir");
const newFile = () => createInList("file");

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

const ARCHIVE = /\.(zip|7z|rar|tar|tgz|tar\.gz|tar\.xz|tar\.bz2|cab|lzh|iso)$/i;
const isZip = (e) => e.kind === "file" && ARCHIVE.test(e.name) && (IS_WINDOWS || /\.(zip|7z|tar|tgz|tar\.gz)$/i.test(e.name));

async function undo() { await undoLast(); refreshAll(); }
async function redo() { await redoLast(); refreshAll(); }

// ---------- toolbar menus ----------
// 表示 and 元に戻す open their menu when the pointer rests on them (or on a
// press of 表示, Enter, or a touch); moving to the other one swaps menus at
// once. The menu opens below the button, so a press on the button never
// lands on an item. A menu opened by resting closes again when the pointer
// has left both the button and the menu for a moment.
let hoverOwner = null, leaveTimer = 0;
function toolbarMenu(btn, items, { press = null } = {}) {
  let timer = 0;
  const open = async () => {
    const list = await items();
    const r = btn.getBoundingClientRect();
    showMenu(Math.min(r.left, innerWidth - 300), r.bottom + 4, list);
    hoverOwner?.classList.remove("on");
    hoverOwner = btn; btn.classList.add("on");
    clearTimeout(leaveTimer); leaveTimer = 0;
  };
  btn.addEventListener("pointerenter", (ev) => {
    if (ev.pointerType === "touch") return;
    clearTimeout(timer);
    const swap = hoverOwner && hoverOwner !== btn && !$("menu").hidden;
    timer = setTimeout(open, swap ? 0 : 300);
  });
  btn.addEventListener("pointerleave", () => clearTimeout(timer));
  btn.addEventListener("click", (ev) => { clearTimeout(timer); if (press) press(ev); else open(); });
  btn.addEventListener("keydown", (ev) => { if (ev.key === "ArrowDown" || (!press && ev.key === "Enter")) { ev.preventDefault(); open(); } });
}
addEventListener("pointermove", (ev) => {
  if (!hoverOwner) return;
  if ($("menu").hidden) { hoverOwner.classList.remove("on"); hoverOwner = null; return; }
  if (ev.target.closest?.("#menu, .menu-sub") || ev.target.closest?.(".tb-menu") === hoverOwner) { clearTimeout(leaveTimer); leaveTimer = 0; return; }
  if (!leaveTimer) leaveTimer = setTimeout(() => {
    leaveTimer = 0;
    if (!hoverOwner || hoverOwner.matches(":hover") || document.querySelector("#menu:hover, .menu-sub:hover")) return;
    hoverOwner.classList.remove("on"); hoverOwner = null; hideMenu();
  }, 450);
});

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "今" : m < 60 ? `${m}分前` : m < 1440 ? `${Math.round(m / 60)}時間前` : `${Math.round(m / 1440)}日前`;
};
const openHistoryAt = (pick = null) => openHistory({ onChange: refreshAll, navigate: (p) => navigate(tab(), p), pick });

/** 元に戻す's menu: redo, the last few changes (each opens its row in the history; none is undone from here), and the history. */
async function undoMenuItems() {
  let recent = [];
  try { recent = chainsOf(await invoke("history", { limit: 40 })).slice(0, 3); } catch { /* the menu still has the rest */ }
  return [
    { label: "やり直す", key: K("redo"), action: redo },
    ...(recent.length ? [{ header: "最近の操作" }, ...recent.map((c) => ({ label: describe(c.op), key: ago(c.at), action: () => openHistoryAt(c.id) }))] : []),
    "-",
    { label: "履歴を開く", action: () => openHistoryAt() },
  ];
}

/** 表示's menu: the view (one press), then sorting and grouping. */
function viewMenuItems() {
  const m = mode();
  return [
    { header: "表示" },
    ...[["details", "詳細"], ["tiles", "ボックス"], ["large", "大きいボックス"]].map(([k, label]) => ({ label, mark: m === k ? "dot" : null, key: K(k), action: () => setMode(k) })),
    { header: "並べ替え" },
    ...sortItems(),
  ];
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
  setLook(t, { mode: m });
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
  if (mode() === "details") return { itemH: rowH(), perRow: 1, pad: LIST_PAD_Y };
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
  setLook(tab(), { zoom: { [m]: next } });
  renderList();
  list.scrollTop = anchoredScrollTop(list.scrollTop, at, before, layoutShape());
  renderRows();
  refreshStills();
  saveSettings();
  if (Math.round(next * 100) !== Math.round(prev * 100)) showZoom(next);
}

/** On a board the size shows inside the panel being zoomed, not at the bottom. */
let zoomTimer = null;
function showZoom(z) {
  const panel = $("view").closest(".panel");
  if (!panel) return toast(`大きさ ${Math.round(z * 100)}%`);
  let b = panel.querySelector(".zoom-badge");
  if (!b) { b = el("div", { class: "zoom-badge" }); panel.append(b); }
  b.textContent = `${Math.round(z * 100)}%`;
  b.classList.add("on");
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => b.classList.remove("on"), 900);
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
  if (isHome(t)) {
    return showMenu(ev.clientX, ev.clientY, [
      { label: "開く", key: "Enter", action: () => openEntry(t, e) },
      e.kind === "dir" ? { label: "新しいタブで開く", key: "中クリック", action: () => newTab(e.path, false) } : null,
      { label: "コピー", key: K("copy"), action: () => copyToClipboard(targets(t), false) },
    ].filter(Boolean));
  }
  const items = targets(t);
  const many = items.length > 1;
  const isImage = e.kind === "file" && IMAGE_EXTS.has(extOf(e.name));
  showMenu(ev.clientX, ev.clientY, [
    { label: "開く", key: "Enter", action: () => openEntry(t, e) },
    e.kind === "dir" ? { label: "新しいタブで開く", key: "中クリック", action: () => newTab(e.path, false) } : null,
    t.search ? { label: "この場所を開く", action: () => navigate(t, parentOf(e.path)) } : null,
    "-",
    { label: "切り取り", key: K("cut"), action: () => copyToClipboard(items, true) },
    { label: "コピー", key: K("copy"), action: () => copyToClipboard(items, false) },
    e.kind === "dir" && !many ? { label: "このフォルダに貼り付け", key: "", action: () => paste(e.path) } : null,
    "-",
    { label: many ? `${items.length} 件の名前を一括変更` : "名前の変更", key: K("rename"), action: renameItems },
    { label: "zip に圧縮", action: () => invoke("start_compress", { sources: items.map((x) => x.path) }) },
    { label: "7z に圧縮", action: () => invoke("start_compress", { sources: items.map((x) => x.path), format: "7z" }) },
    items.every(isZip) ? { label: items.length > 1 ? `${items.length} 個をそれぞれ展開` : "ここに展開", action: () => items.forEach((x) => invoke("start_extract", { archive: x.path })) } : null,
    !t.search ? { label: "ショートカットを作成", action: () => createShortcuts(items, t.path) } : null,
    { label: settings.delete?.target === "recycle" && IS_WINDOWS ? "Windows のごみ箱へ" : "ゴミ箱へ", key: K("trash"), action: () => trashSelected() },
    { label: "完全に削除…", key: K("deleteForever"), action: () => trashSelected(true) },
    "-",
    items.length === 1 ? { label: "サイドバーに追加", sub: () => pinItems(e.path, e.kind === "dir" ? "dir" : "file") } : null,
    isImage ? { label: "背景画像にする", action: () => setBackgroundImage(e.path) } : null,
    { label: "パスをコピー", action: () => navigator.clipboard.writeText(items.map((x) => x.path).join("\r\n")).then(() => toast("パスをコピーした")) },
    items.length === 1 && e.kind === "dir" ? { label: "ターミナルを開く", key: K("terminal"), action: () => openTerminal(e.path) } : null,
    items.length === 1 && e.kind === "dir" ? { label: "このフォルダの履歴…", action: () => openHistory({ onChange: refreshAll, navigate: (p) => navigate(tab(), p), folder: e.path }) } : null,
    IS_WINDOWS ? "-" : null,
    IS_WINDOWS ? { label: "Windows のメニュー", key: "Shift+右クリック", action: () => shellMenu(items.map((x) => x.path)) } : null,
    IS_WINDOWS ? { label: "プロパティ", key: K("properties"), action: () => shellMenu(items.map((x) => x.path), { verb: "properties" }) } : null,
  ].filter(Boolean));
}

/** Where a terminal opens: the one selected folder, else the folder shown. */
function terminalDir(t) {
  const sel = targets(t);
  if (sel.length === 1 && sel[0].kind === "dir") return sel[0].path;
  return isFolderHere(t.path) ? t.path : null;
}

// Not a folder a shell can stand in: the start page, network lists, a server's list of shares.
const isFolderHere = (p) => !isVirtual(p) && !/^\\\\[^\\]+\\?$/.test(p);

function openTerminal(dir) {
  if (!dir) return toast("ここではターミナルを開けない");
  invoke("open_terminal", { path: dir }).catch((e) => toast(String(e)));
}

function backgroundMenu(ev) {
  const t = tab();
  if (t.path === VIRTUAL.network) {
    return showMenu(ev.clientX, ev.clientY, [
      { label: "ネットワークドライブの割り当て…", action: mapNetworkDrive },
      { label: "再読み込み", key: K("refresh"), action: refreshAll },
    ]);
  }
  if (isVirtual(t.path)) return showMenu(ev.clientX, ev.clientY, [{ label: "再読み込み", key: K("refresh"), action: refreshAll }]);
  showMenu(ev.clientX, ev.clientY, [
    { label: "貼り付け", key: K("paste"), action: () => paste(t.path) },
    "-",
    { label: "新しいフォルダ", key: K("newFolder"), action: newFolder },
    { label: "新しいファイル", key: K("newFile"), action: newFile },
    { label: "すべて選択", key: K("selectAll"), action: () => { t.selected = new Set(t.view.map((e) => e.path)); scheduleRows(); } },
    { label: "再読み込み", key: K("refresh"), action: refreshAll },
    "-",
    { header: "表示" },
    { label: (settings.view.showHidden ? "✓ " : "　") + "隠しファイルを表示", key: K("hidden"), action: toggleHidden },
    { label: (settings.view.preview ? "✓ " : "　") + "プレビュー", key: K("preview"), action: togglePreview },
    { label: (mode() === "details" ? "● " : "　") + "詳細", key: K("details"), action: () => setMode("details") },
    { label: (mode() === "tiles" ? "● " : "　") + "ボックス", key: K("tiles"), action: () => setMode("tiles") },
    { label: (mode() === "large" ? "● " : "　") + "大きいボックス", key: K("large"), action: () => setMode("large") },
    { label: `　大きさを戻す（今 ${Math.round(zoomOf() * 100)}%）`, key: K("zoomReset"), action: () => setZoom(1) },
    { label: "並べ替え・グループ分け", sub: () => sortItems() },
    "-",
    isFolderHere(t.path) ? { label: "ターミナルを開く", key: K("terminal"), action: () => openTerminal(t.path) } : null,
    { label: "このフォルダをサイドバーに追加", sub: () => pinItems(t.path) },
    { label: "新しいウィンドウ", key: K("newWindow"), action: () => newWindow(t.path) },
    { label: "履歴…", action: () => openHistory({ onChange: refreshAll, navigate: (p) => navigate(tab(), p) }) },
    !t.search && !isVirtual(t.path) ? { label: "このフォルダの履歴…", action: () => openHistory({ onChange: refreshAll, navigate: (p) => navigate(tab(), p), folder: t.path }) } : null,
    { label: "Tsukimi のゴミ箱の中身…", action: () => openTrash({ onChange: refreshAll }) },
    { label: "設定…", action: () => openSettings() },
    IS_WINDOWS && !t.search ? "-" : null,
    IS_WINDOWS && !t.search ? { label: "このフォルダのプロパティ", action: () => shellMenu([t.path], { verb: "properties" }) } : null,
  ].filter(Boolean));
}

// ---------- events ----------
$("list").addEventListener("scroll", () => { $("header").scrollLeft = $("list").scrollLeft; scheduleRows(); }, { passive: true });
// Redraw on the next frame, and only when the size really changed: redrawing can
// show or hide a scrollbar, which resizes the list again.
let listSize = "", resizeRaf = 0;
new ResizeObserver(() => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    const l = $("list"), size = `${l.clientWidth}x${l.clientHeight}`;
    if (size === listSize) return;
    listSize = size;
    if (mode() !== "details") renderList(); else { applyColumns(tab()); scheduleRows(); }
  });
}).observe($("list"));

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

// Where a press drags the item instead of drawing a selection box: a box,
// or the icon and name of a row (like Explorer, the rest of a row draws).
const onItemBody = (target) => !!(target.closest(".tile") || target.closest(".row .namecell .name, .row .namecell .icon"));

// Dragging files: starts after a few pixels, so clicks stay clicks.
$("rows").addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 || !itemAt(ev.target) || !onItemBody(ev.target) || ev.detail >= 2) return;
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
      hover: () => springOpen("list:" + dest, () => navigate(t, dest)),
      drop: (m) => transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
  }
  if (t.search || isVirtual(t.path)) return null;
  const dest = t.path;
  if (payload.paths.every((p) => parentOf(p) === dest) && !(mods.ctrl)) return null;
  return { el: $("list"), cls: "drop-into", label: modeLabel(dropMode(payload.paths, dest, mods), dest),
    drop: (m) => transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
});

registerDropZone(chipDrop);
registerDropZone(savedDrop);
registerDropZone(boardDrop);
registerDropZone(panelDrop);

// Tabs: drop files into a tab's folder (hovering switches to it), or drag
// a tab to reorder.
let tabHover = { id: null, timer: null };
// Reordering opens a gap the width of the dragged tab, with its faint shape
// in it; grouping rings the tab and stacks the dragged one on it. The gap
// moves the tabs, so a pointer over the gap keeps the same place (no
// flicker), and a place that would not change the order shows nothing.
let slot = null;
function gapTarget(hit, payload, after, drop, row) {
  const list = [...row.querySelectorAll(":scope > .tab")].filter((x) => x !== slot);
  const at = list.indexOf(hit) + (after ? 1 : 0);
  const from = list.findIndex((x) => +x.dataset.tab === payload.id);
  if (from >= 0 && (at === from || at === from + 1)) return null;
  const key = `gap:${row.id || row.className}:${at}`;
  const tgt = { el: hit, cls: "", key, drop,
    enter: () => {
      slot ??= el("div", { class: "tab-slot" });
      slot.style.width = (payload.w ?? 120) + "px";
      slot.replaceChildren(...(payload.look ? [payload.look.cloneNode(true)] : []));
      slot.target = tgt;
      const ref = list[at] ?? null;
      row.insertBefore(slot, ref);
    },
    leave: () => { if (slot?.target === tgt) { slot.remove(); slot.target = null; } },
  };
  return tgt;
}
// Grouping looks like the result: the dragged tab (with its name) sits
// right beside the tab, and one thick ring in the group colour with the
// group icon holds both.
let joinEl = null;
function stackTarget(hit, payload, drop, groupColor) {
  const tgt = { el: hit, cls: "drop-group", key: "stack:" + hit.dataset.tab, drop,
    enter: () => {
      joinEl ??= el("div", { class: "tab-join" });
      joinEl.style.width = (payload.w ?? 120) + "px";
      joinEl.replaceChildren(...(payload.look ? [payload.look.cloneNode(true)] : []));
      joinEl.target = tgt;
      hit.style.setProperty("--jg", groupColor ?? "var(--accent)");
      joinEl.style.setProperty("--jg", groupColor ?? "var(--accent)");
      hit.prepend(el("span", { class: "join-icon" }, uiIcon("tabs")));
      hit.after(joinEl);
    },
    leave: () => {
      if (joinEl?.target === tgt) { joinEl.remove(); joinEl.target = null; }
      hit.querySelectorAll(".join-icon").forEach((x) => x.remove());
    } };
  return tgt;
}
registerDropZone((pt, payload, mods) => {
  const under = document.elementFromPoint(pt.x, pt.y);
  if (under?.closest(".tab-slot") && slot?.target) return slot.target;
  if (under?.closest(".tab-join") && joinEl?.target) return joinEl.target;
  const hit = under?.closest(".tab");
  if (!hit) { clearTimeout(tabHover.timer); tabHover.id = null; return null; }
  const t = state.tabs.find((x) => x.id === +hit.dataset.tab);
  if (!t) return null;
  if (payload.kind === "group") {
    // A group lines up next to a top-row tab; the second row is not for groups.
    if (hit.closest(".sub-tabs") || groupOfTab(t)) return null;
    const r = hit.getBoundingClientRect();
    const after = pt.x > r.left + r.width / 2;
    return gapTarget(hit, payload, after, () => placeGroup(payload.id, [t], after), hit.parentElement);
  }
  if (payload.kind === "tab") {
    if (payload.id === t.id) return null;
    const r = hit.getBoundingClientRect();
    // The middle of a tab groups the two; its ends reorder.
    if (pt.x > r.left + r.width * 0.28 && pt.x < r.right - r.width * 0.28) {
      return stackTarget(hit, payload, () => groupTabs(payload.id, t), groupOfTab(t)?.color);
    }
    const after = pt.x > r.left + r.width / 2;
    return gapTarget(hit, payload, after, () => {
      const from = state.tabs.findIndex((x) => x.id === payload.id);
      const [moving] = state.tabs.splice(from, 1);
      const to = state.tabs.indexOf(t) + (after ? 1 : 0);
      state.tabs.splice(to, 0, moving);
      afterReorder(moving, t);
      renderAll();
    }, hit.parentElement);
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

/** Drop a tab on another: join its group, or make a new group of the two. Undo puts both back. */
function groupTabs(movingId, target) {
  const moving = state.tabs.find((x) => x.id === movingId);
  if (!moving) return;
  const before = [[moving, moving.group], [target, target.group]];
  const g = groupOfTab(target);
  if (g) joinGroup(moving, g);
  else newGroup([target, moving]);
  // Keep the dropped tab next to the one it was dropped on.
  state.tabs.splice(state.tabs.indexOf(moving), 1);
  state.tabs.splice(state.tabs.indexOf(target) + 1, 0, moving);
  renderAll();
  toast(g ? `「${g.name}」に入れた` : "グループにした", { label: "元に戻す", run: () => { for (const [t, id] of before) t.group = id; renderAll(); } });
}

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

// ---------- selection box (drag on empty space) ----------
// Works on the layout, not on the rows on screen, so items scrolled out
// of view are selected too. Ctrl/Shift add to the selection; Ctrl turns
// items already selected off, like Explorer. Near the top or bottom edge
// the list scrolls.
let boxJustEnded = false;
$("list").addEventListener("click", (ev) => { if (boxJustEnded) { ev.stopPropagation(); ev.preventDefault(); } }, true);
$("list").addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0 || ev.detail >= 2 || onItemBody(ev.target) || ev.target.closest(".group-head, .grip")) return;
  const list = $("list"), t = tab();
  if (ev.offsetX > list.clientWidth) return; // the scrollbar
  const at = (x, y) => { const r = list.getBoundingClientRect(); return [x - r.left + list.scrollLeft, y - r.top + list.scrollTop]; };
  const [sx, sy] = at(ev.clientX, ev.clientY);
  const base = new Set(ev.ctrlKey || ev.shiftKey ? t.selected : []);
  const toggle = ev.ctrlKey;
  let box = null, px = ev.clientX, py = ev.clientY, raf = 0;
  const update = () => {
    const [cx, cy] = at(px, py);
    const x0 = Math.max(0, Math.min(sx, cx)), x1 = Math.min(list.scrollWidth, Math.max(sx, cx));
    const y0 = Math.max(0, Math.min(sy, cy)), y1 = Math.min(list.scrollHeight, Math.max(sy, cy));
    Object.assign(box.style, { left: x0 + "px", top: y0 + "px", width: x1 - x0 + "px", height: y1 - y0 + "px" });
    const L = layout(t), grid = mode() !== "details";
    const [a, b] = L.range(y0, y1);
    const sel = new Set(base);
    for (let i = a; i < b; i++) {
      const p = L.pos(i);
      const top = grid ? p.y + (L.h - L.th) / 2 : p.y, bottom = top + (grid ? L.th : L.h);
      if (bottom < y0 || top > y1) continue;
      if (grid) { const left = p.x + (L.w - L.tw) / 2; if (left + L.tw < x0 || left > x1) continue; }
      const path = t.view[i].path;
      if (toggle && base.has(path)) sel.delete(path); else sel.add(path);
    }
    t.selected = sel;
    scheduleRows();
  };
  const tick = () => {
    const r = list.getBoundingClientRect();
    const edge = 24;
    const d = py < r.top + edge ? py - (r.top + edge) : py > r.bottom - edge ? py - (r.bottom - edge) : 0;
    if (d) { list.scrollTop += Math.max(-40, Math.min(40, d * 0.4)); update(); }
    raf = requestAnimationFrame(tick);
  };
  const move = (e) => {
    px = e.clientX; py = e.clientY;
    if (!box) {
      if (Math.hypot(px - ev.clientX, py - ev.clientY) < 5) return;
      box = el("div", { class: "select-box" });
      list.append(box);
      raf = requestAnimationFrame(tick);
    }
    update();
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    cancelAnimationFrame(raf);
    if (box) {
      box.remove();
      boxJustEnded = true;
      setTimeout(() => { boxJustEnded = false; }, 0);
      updatePreview(cursorEntry(t));
    }
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
});
document.addEventListener("contextmenu", (ev) => { if (!ev.target.closest("input")) ev.preventDefault(); });

// Column sort and resize.
function setFoldersFirst(on) {
  settings.view.foldersFirst = on;
  saveSettings();
  for (const t of state.tabs) rebuildView(t);
  renderAll();
}

function setGroup(key) {
  setLook(tab(), { group: key }, false);
  rememberFolderLook(tab());
  saveSettings();
  rebuildView(tab());
  renderAll();
}

/** Give every open tab the look of the current one. */
function lookToAll() {
  const l = lookOf(tab());
  for (const t of state.tabs) { t.look = { mode: l.mode, zoom: { ...l.zoom }, sort: { ...l.sort }, group: l.group, cols: { ...l.cols } }; rememberFolderLook(t); rebuildView(t); }
  saveSettings();
  renderAll();
  toast("すべてのタブを同じ見た目にした");
}

function toggleColumn(key) {
  settings.view.show = { ...(settings.view.show ?? {}), [key]: !settings.view.show?.[key] };
  sortByShownColumn();
  saveSettings();
  renderAll();
}

function groupItems() {
  const g = lookOf(tab()).group;
  const ff = settings.view.foldersFirst !== false;
  return [
    { label: (ff ? "✓ " : "　") + "フォルダを先に並べる", action: () => setFoldersFirst(!ff) },
    "-",
    { header: "グループ分け" }, ...GROUPS.map(([k, label]) => ({ label: (g === k ? "● " : "　") + label, action: () => setGroup(k) }))];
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

/** Folders not sorted yet open this way. */
function setDefaultSort(t) {
  const l = lookOf(t);
  settings.sort = { ...l.sort };
  settings.view.group = l.group;
  saveSettings();
  toast("この並びを標準にした");
}

function setSort(key, desc) {
  const t = tab();
  setLook(t, { sort: { key, desc } }, false);
  t.sorted = true;
  rememberFolderLook(t);
  saveSettings();
  rebuildView(t);
  renderAll();
}
$("header").addEventListener("click", (ev) => {
  if (ev.target.classList.contains("grip")) return;
  const key = ev.target.closest("[data-sort]")?.dataset.sort;
  if (!key) return;
  // Dates and sizes start with the newest / largest, like Explorer.
  setSort(key, sortKey(tab()) === key ? !lookOf(tab()).sort.desc : key === "modified" || key === "created" || key === "size");
});

// The sort button works in every view, including the boxes that have no
// column header. Shaped like Explorer's: the main keys, その他, order, groups.
const firstDesc = (c) => c === "modified" || c === "created" || c === "size";
function sortItems() {
  const t = tab(), k = sortKey(t), desc = !!lookOf(t).sort?.desc;
  const pick = (c, label) => ({ label: (k === c ? "● " : "　") + label, action: () => setSort(c, k === c ? desc : firstDesc(c)) });
  const more = [pick("size", "サイズ"), pick("created", "作成日時"), ...columns(t).filter(([c]) => c === "location").map(([c, l]) => pick(c, l))];
  const moreOn = more.some((m) => m.label.startsWith("●"));
  const g = lookOf(t).group;
  const ff = settings.view.foldersFirst !== false;
  return [
    pick("name", "名前"), pick("modified", "更新日時"), pick("type", "種類"),
    { label: "その他", mark: moreOn ? "dot" : null, sub: more },
    "-",
    { label: (!desc ? "● " : "　") + "昇順", action: () => setSort(k, false) },
    { label: (desc ? "● " : "　") + "降順", action: () => setSort(k, true) },
    "-",
    { label: (ff ? "✓ " : "　") + "フォルダを先に並べる", action: () => setFoldersFirst(!ff) },
    { label: "グループ化", mark: g !== "none" ? "dot" : null, sub: GROUPS.map(([gk, label]) => ({ label, mark: g === gk ? "dot" : null, action: () => setGroup(gk) })) },
    "-",
    { label: "　この並びを標準にする", action: () => setDefaultSort(t) },
    state.tabs.length > 1 ? { label: "　すべてのタブをこの見た目に", action: lookToAll } : null,
  ].filter(Boolean);
}

$("header").addEventListener("pointerdown", (ev) => {
  const grip = ev.target.closest(".grip");
  if (!grip) return;
  ev.preventDefault();
  const col = grip.dataset.col;
  const startX = ev.clientX;
  // The name column may be shown narrower than saved; drag from what is on screen.
  const cols0 = lookOf(tab()).cols;
  const startW = col === "name" ? Math.min(cols0.name, grip.parentElement.offsetWidth) : cols0[col];
  document.body.classList.add("resizing");
  grip.setPointerCapture(ev.pointerId);
  const move = (e) => {
    setLook(tab(), { cols: { [col]: Math.max(50, Math.min(2000, Math.round(startW + (e.clientX - startX) / (col === "name" ? 1 : zoomOf("details"))))) } }, false);
    applyColumns(tab());
  };
  const up = () => {
    document.body.classList.remove("resizing");
    grip.removeEventListener("pointermove", move);
    saveSettings();
    refreshStills();
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", up, { once: true });
  grip.addEventListener("pointercancel", up, { once: true });
});

$("new-tab").onclick = () => newTab(VIRTUAL.home);
// Mouse side buttons: back / forward in the tab under the pointer (on the
// board, the window under it), wherever the pointer is. The WebView's own
// back is held off, and nothing happens while typing, dragging or in a dialog.
const isSideButton = (ev) => ev.button === 3 || ev.button === 4;
for (const type of ["pointerdown", "mousedown", "pointerup", "auxclick", "click"]) {
  window.addEventListener(type, (ev) => { if (isSideButton(ev)) { ev.preventDefault(); ev.stopPropagation(); } }, true);
}
window.addEventListener("mouseup", (ev) => {
  if (!isSideButton(ev)) return;
  ev.preventDefault(); ev.stopPropagation();
  if (document.body.classList.contains("dragging") || !$("menu").hidden || document.querySelector("dialog[open]") || document.activeElement?.matches("input, textarea, [contenteditable]")) return;
  const key = ev.target.closest?.(".panel")?.dataset.key;
  if (key?.startsWith("t") && Number(key.slice(1)) !== tab()?.id) activate(Number(key.slice(1)));
  $(ev.button === 3 ? "back" : "forward").onclick();
}, true);
$("back").onclick = () => { const t = tab(); if (t.back.length) { t.fwd.push(t.path); navigate(t, t.back.pop(), { push: false }); } };
$("forward").onclick = () => { const t = tab(); if (t.fwd.length) { t.back.push(t.path); navigate(t, t.fwd.pop(), { push: false }); } };
$("up").onclick = () => navigate(tab(), parentOf(tab().path));
$("reload").onclick = refreshAll;
// Any bug that slips through shows up as a message instead of silence.
addEventListener("error", (ev) => {
  // A browser warning about layout, not a fault in Tsukimi.
  if (/ResizeObserver loop/.test(ev.message ?? "")) return;
  toast("内部エラー: " + (ev.message || ev.error));
});
addEventListener("unhandledrejection", (ev) => toast("内部エラー: " + (ev.reason?.message ?? ev.reason)));

toolbarMenu($("undo"), undoMenuItems, { press: () => { hideMenu(); undo(); } });
toolbarMenu($("viewbtn"), viewMenuItems);
$("theme").onclick = () => openSettings();
$("pin").onclick = (ev) => { const r = ev.currentTarget.getBoundingClientRect(); pinMenu(r.left, r.bottom + 4, tab().path); };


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
    if ((i < parts.length - 1 || parts.length === 1) && !isVirtual(c.path)) {
      inner.append(el("button", { class: "sep", onclick: (ev) => { ev.stopPropagation(); childMenu(ev, c.path); } }, "›"));
    }
  });
  box.replaceChildren(inner);
  // Long paths keep the end (where you are) visible.
  requestAnimationFrame(fitCrumbs);
}
function fitCrumbs() {
  const box = $("crumbs"), inner = box.firstElementChild;
  if (inner) box.classList.toggle("fits", inner.scrollWidth <= box.clientWidth);
}
// The window or the search box can change the room for the path at any time.
new ResizeObserver(() => requestAnimationFrame(fitCrumbs)).observe($("crumbs"));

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

// Commands behind the rebindable keys (keys.js has the table).
function commandActions(t) {
  const targetsOrHere = () => { const items = targets(t); return items.length ? items.map((x) => x.path) : [t.path]; };
  return {
    newTab: () => newTab(VIRTUAL.home),
    closeTab: () => closeTab(t.id),
    nextTab: () => cycleTab(1),
    prevTab: () => cycleTab(-1),
    newWindow: () => newWindow(t.path),
    back: () => $("back").onclick(),
    forward: () => $("forward").onclick(),
    up: () => $("up").onclick(),
    address: () => $("address").focus(),
    search: () => $("search").focus(),
    refresh: () => refreshAll(),
    copy: () => copyToClipboard(targets(t), false),
    cut: () => (isHome(t) ? null : copyToClipboard(targets(t), true)),
    paste: () => (t.search ? toast("検索結果には貼り付けられない") : paste(t.path)),
    rename: () => renameItems(),
    sidebar: () => toggleSidebar(),
    trash: () => trashSelected(false),
    deleteForever: () => trashSelected(true),
    newFolder: () => newFolder(),
    newFile: () => newFile(),
    selectAll: () => { t.selected = new Set(t.view.map((e) => e.path)); scheduleRows(); },
    properties: () => (IS_WINDOWS ? shellMenu(targetsOrHere(), { verb: "properties" }) : null),
    terminal: () => openTerminal(terminalDir(t)),
    undo: () => undo(),
    redo: () => redo(),
    details: () => setMode("details"),
    tiles: () => setMode("tiles"),
    large: () => setMode("large"),
    zoomIn: () => zoomBy(1.1),
    zoomOut: () => zoomBy(1 / 1.1),
    zoomReset: () => setZoom(1),
    preview: () => togglePreview(),
    hidden: () => toggleHidden(),
    shortcuts: () => openSettings("keys"),
  };
}

document.addEventListener("keydown", (ev) => {
  if (document.querySelector("dialog[open]")) return;
  const typing = ev.target.tagName === "INPUT";
  const t = tab();
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key;
  const handled = () => ev.preventDefault();

  const id = currentKeymap().get(comboOf(ev));
  if (id && (!typing || COMMAND_BY_ID.get(id)?.typing)) {
    handled();
    return commandActions(t)[id]?.();
  }
  // Fixed keys: tabs by number, moving the cursor, opening, type-to-jump.
  if (ctrl && !ev.shiftKey && !ev.altKey && /^Digit[1-9]$/.test(ev.code)) { handled(); const n = +ev.code.slice(5); const i = n === 9 ? state.tabs.length - 1 : n - 1; if (state.tabs[i]) activate(state.tabs[i].id); return; }
  if (typing) return;

  const grid = mode() !== "details";
  const perRow = grid ? gridMetrics().perRow : 1;
  if (key === "Escape" && (t.filter || t.search)) { handled(); return clearSearch(t); }
  if (ctrl || ev.altKey) return;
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
  if (!ev.isComposing && key.length === 1 && key !== " ") { handled(); return typeAhead(t, key); }
});

// Typing a name jumps to it. The same letter again goes to the next match.
let typed = "", typedAt = 0;
function typeAhead(t, ch) {
  const now = performance.now();
  typed = now - typedAt > 900 ? ch : typed + ch;
  typedAt = now;
  const q = typed.toLowerCase();
  const n = t.view.length;
  if (!n) return;
  const same = [...q].every((c) => c === q[0]);
  const needle = same && q.length > 1 ? q[0] : q;
  const start = same ? t.cursor + 1 : t.cursor;
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (t.view[i].name.toLowerCase().startsWith(needle)) return setCursor(t, i);
  }
}

// ---------- start ----------
(async () => {
  await loadSettings();
  sortByShownColumn();
  applyLook();
  initTransfers({ onChange: (o) => (o?.refresh ? refreshAll() : scheduleRows()) });
  initPreview({ sizeOf: (e) => sizeCache.get(e.path) });
  initExternalDrops({});
  const places = await invoke("places");
  placesList = places;
  initSidebar(places, {
    navigate: (p) => navigate(tab(), p),
    openTrash: () => openTrash({ onChange: refreshAll }),
    deletePaths: (paths) => deleteItems(paths),
    openInNewTab: (p) => newTab(p, false),
    openAsGroup,
    // New-tab lists follow the sidebar.
    sidebarChanged: () => {
      const key = JSON.stringify([homeCategory()?.name, homeEntries()]);
      if (key === homeKey) return;
      homeKey = key;
      for (const t of state.tabs) if (isHome(t)) load(t, { keepSelection: true, quiet: true });
    },
    currentPath: () => tab()?.path ?? "",
    transferInto: (paths, dest, mode) => transfer(paths, dest, mode),
    shellVerb: (path, verb) => shellMenu([path], { verb }),
    openFile: (path) => invoke("open_path", { path }).catch((err) => toast("開けなかった: " + err)),
  });
  // Drives come and go (USB sticks, network drives).
  const refreshPlaces = async () => { try { setPlaces(await invoke("places")); } catch {} };
  addEventListener("focus", refreshPlaces);
  // Only while in front; coming back to the window refreshes once.
  setInterval(() => { if (!document.hidden && document.hasFocus()) refreshPlaces(); }, 5000);
  syncSystemSettings();
  initGroups({ state, tab, activate, stillView, openPath: (path) => openEntry(tab(), { kind: "file", path }),
    thumbSrc: (path, size) => (SHELL_THUMBS ? shellThumb(path, size) : convertFileSrc(path)), navigate: (p) => navigate(tab(), p), newTab, closeTab, renderAll, baseName, transfer, afterMove: () => requestAnimationFrame(renderList),
    isFirstWindow: () => soloWindow });
  initSettings({ onChange: () => { applyKeyHints(); renderSidebar(); renderAll(); }, setFoldersFirst, openTrash: () => openTrash({ onChange: refreshAll }), openHistory: () => openHistory({ onChange: refreshAll, navigate: (p) => navigate(tab(), p) }) });
  applyKeyHints();
  initUpdates();
  setTimeout(maybeAskDefaultApp, 800);
  const start = new URLSearchParams(location.search).get("path");
  newTab(start || (places.find((p) => p.kind === "folder")?.path ?? places[0]?.path ?? "/"));
  // The window that opens when no other is open keeps the groups over a restart.
  soloWindow = await window.__TAURI__.webviewWindow.getAllWebviewWindows().then((all) => all.length <= 1).catch(() => false);
  restoreOpenGroups();
  renderAll();
  $("list").focus();
  // Folders opened from outside (Win+E, a double-click on the desktop…)
  // while this window is the current one.
  const me = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
  me.listen("open-path", (ev) => newTab(ev.payload));
  me.listen("notice", (ev) => toast(String(ev.payload)));
  me.listen("dir-changed", (ev) => onDirChanged(String(ev.payload)));
  followSettings(() => { applyLook(); applyZoomStyle(); renderSidebar(); applyKeyHints(); renderAll(); });
  addEventListener("tsukimi-layout", () => { applyZoomStyle(); renderAll(); });
})();

// ---------- hover card ----------
// Resting the pointer on an item for a moment shows its details, like
// Explorer. Works in the list, the boxes and the board's still panels.
const TIP_DELAY = 700;
const tipEl = el("div", { id: "tip", hidden: true });
document.body.append(tipEl);
let tipTimer = 0, tipNode = null, tipSeq = 0;

function hideTip() {
  clearTimeout(tipTimer);
  tipTimer = 0; tipNode = null; tipSeq++;
  tipEl.hidden = true;
}

/** The entry under a node: a row or box of the list, or of a still panel. */
function entryAt(node) {
  if (node.closest("#rows")) return tab().view[+node.dataset.index];
  const p = node.closest(".panel");
  const t = p && state.tabs.find((x) => "t" + x.id === p.dataset.key);
  return t?.view?.[+node.dataset.index];
}

function placeTip(x, y) {
  const r = tipEl.getBoundingClientRect();
  tipEl.style.left = Math.max(4, Math.min(x + 14, innerWidth - r.width - 4)) + "px";
  tipEl.style.top = (y + 20 + r.height > innerHeight ? y - r.height - 8 : y + 20) + "px";
}

function showTip(e, x, y) {
  const seq = ++tipSeq;
  const line = (k, v) => (v ? el("div", { class: "tip-line" }, el("span", { class: "tip-key" }, k), el("span", {}, v)) : null);
  const dims = line("大きさ", "…");
  const isImage = e.kind === "file" && IMAGE_EXTS.has(extOf(e.name));
  tipEl.replaceChildren(...[
    el("div", { class: "tip-name" }, e.name),
    line("種類", typeName(e)),
    isLink(e) && linkInfo(e.path)?.target ? line("リンク先", linkInfo(e.path).target) : null,
    e.kind === "dir" && sizeCache.get(e.path) === undefined ? null : line("サイズ", sizeText(e).text),
    isImage ? dims : null,
    line("更新日時", fmtDate(e.modified_unix_ms)),
    line("作成日時", fmtDate(e.created_unix_ms)),
  ].filter(Boolean));
  tipEl.hidden = false;
  placeTip(x, y);
  if (isImage) {
    invoke("image_size", { path: e.path }).then((s) => {
      if (seq !== tipSeq) return;
      if (s) dims.lastChild.textContent = `${s[0]} × ${s[1]}`; else dims.remove();
      placeTip(x, y);
    }).catch(() => dims.remove());
  }
}

document.addEventListener("pointermove", (ev) => {
  const node = ev.target.closest?.("#rows .row, #rows .tile, .still [data-index]");
  if (node === tipNode) return;
  hideTip();
  if (!node || ev.buttons) return;
  tipNode = node;
  const x = ev.clientX, y = ev.clientY;
  tipTimer = setTimeout(() => {
    // Not while something else has the user's attention.
    if (document.body.classList.contains("dragging") || !$("menu").hidden || document.querySelector("dialog[open]") || document.activeElement?.matches("input, textarea")) return;
    const e = entryAt(node);
    if (e && node.isConnected) showTip(e, x, y);
  }, TIP_DELAY);
}, { passive: true });
for (const type of ["pointerdown", "wheel", "keydown", "contextmenu", "blur"]) addEventListener(type, hideTip, { capture: true, passive: true });
$("list").addEventListener("scroll", hideTip, { passive: true });
document.addEventListener("pointerleave", hideTip);
