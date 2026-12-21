"use strict";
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

const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);
const ROW = 26;

const state = {
  tabs: [],
  active: null,
  nextId: 1,
  places: [],
  sort: { key: "name", desc: false },
};
const sizeCache = new Map(); // folder path -> DirSize
const sizeQueue = [];
let sizeRunning = 0;
const SIZE_WORKERS = 2;

// ---------- path helpers ----------
const sepOf = (p) => (p.includes("\\") ? "\\" : "/");
function parentOf(p) {
  const sep = sepOf(p);
  let s = p.length > 1 && p.endsWith(sep) && !/^[A-Za-z]:\\$/.test(p) ? p.slice(0, -1) : p;
  if (/^[A-Za-z]:\\?$/.test(s) || s === "/") return null;
  const i = s.lastIndexOf(sep);
  if (i < 0) return null;
  const parent = s.slice(0, i);
  if (/^[A-Za-z]:$/.test(parent)) return parent + "\\";
  return parent === "" ? "/" : parent;
}
function join(dir, name) {
  const sep = sepOf(dir);
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
function baseName(p) {
  const sep = sepOf(p);
  const s = p.endsWith(sep) && p.length > 3 ? p.slice(0, -1) : p;
  return s.slice(s.lastIndexOf(sep) + 1) || s;
}

// ---------- formatting ----------
function fmtSize(n) {
  if (n == null) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)) + " " + u[i];
}
const dateFmt = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" });
const fmtDate = (ms) => (ms == null ? "" : dateFmt.format(new Date(ms)));

// ---------- tabs ----------
function tab() { return state.tabs.find((t) => t.id === state.active); }

function newTab(path, activate = true) {
  const t = {
    id: state.nextId++, path, back: [], fwd: [], entries: [], view: [],
    status: "loading", error: null, seq: 0, selected: new Set(), cursor: 0, anchor: 0, scrollTop: 0,
  };
  state.tabs.push(t);
  if (activate) state.active = t.id;
  load(t);
  renderAll();
  return t;
}

function closeTab(id) {
  if (state.tabs.length === 1) return; // always keep one tab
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
  sortTab(t);
  if (t.id === state.active) { renderAll(); queueSizes(t); }
  else renderTabs();
}

function sortTab(t) {
  const { key, desc } = state.sort;
  const size = (e) => (e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? -1 : e.size ?? -1);
  const cmp = {
    name: (a, b) => a.name.localeCompare(b.name, "ja", { numeric: true, sensitivity: "base" }),
    size: (a, b) => size(a) - size(b),
    modified: (a, b) => (a.modified_unix_ms ?? 0) - (b.modified_unix_ms ?? 0),
  }[key];
  t.view = [...t.entries].sort((a, b) => {
    const da = a.kind === "dir" ? 0 : 1, db = b.kind === "dir" ? 0 : 1;
    if (da !== db) return da - db;
    return desc ? -cmp(a, b) : cmp(a, b);
  });
}

// ---------- folder sizes (background, never blocking) ----------
function queueSizes(t) {
  sizeQueue.length = 0; // only the folder on screen matters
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

// ---------- rendering ----------
function renderAll() {
  renderTabs(); renderToolbar(); renderSidebar(); renderList(); renderStatus();
}

function renderTabs() {
  const box = $("tabs");
  box.replaceChildren(...state.tabs.map((t) => {
    const el = document.createElement("div");
    el.className = "tab" + (t.id === state.active ? " active" : "");
    el.title = t.path;
    el.onmousedown = (ev) => {
      if (ev.button === 1) { ev.preventDefault(); closeTab(t.id); }
      else if (ev.button === 0 && !ev.target.closest(".close")) activate(t.id);
    };
    const title = document.createElement("span");
    title.className = "title"; title.textContent = baseName(t.path);
    el.append(title);
    if (t.status === "loading") { const b = document.createElement("span"); b.className = "busy"; el.append(b); }
    const x = document.createElement("button");
    x.className = "close"; x.textContent = "✕"; x.title = "閉じる (Ctrl+W)";
    x.onclick = () => closeTab(t.id);
    el.append(x);
    return el;
  }));
}

function renderToolbar() {
  const t = tab();
  if (document.activeElement !== $("address")) $("address").value = t.path;
  $("back").disabled = !t.back.length;
  $("forward").disabled = !t.fwd.length;
  $("up").disabled = !parentOf(t.path);
  const theme = document.documentElement.dataset.theme;
  $("theme").textContent = { system: "◐", light: "☀", dark: "☾" }[theme];
  $("theme").title = "テーマ: " + { system: "システムに合わせる", light: "ライト", dark: "ダーク" }[theme];
}

function renderSidebar() {
  const t = tab();
  $("sidebar").replaceChildren(...state.places.map((p) => {
    const b = document.createElement("button");
    b.className = "place" + (p.path === t.path ? " active" : "");
    b.textContent = p.name; b.title = p.path;
    b.onclick = () => navigate(tab(), p.path);
    return b;
  }));
}

function renderList() {
  const t = tab();
  for (const h of $("header").children) {
    h.classList.toggle("sorted", h.dataset.sort === state.sort.key);
    h.classList.toggle("desc", state.sort.desc);
  }
  $("spacer").style.height = t.view.length * ROW + "px";
  const msg = $("message");
  msg.classList.toggle("error", t.status === "error");
  if (t.status === "error") { msg.hidden = false; msg.textContent = "開けなかった: " + t.error; }
  else if (t.status === "loading" && !t.view.length) { msg.hidden = false; msg.textContent = "読み込み中…"; }
  else if (t.status === "ok" && !t.view.length) { msg.hidden = false; msg.textContent = "空のフォルダ"; }
  else msg.hidden = true;
  renderRows();
}

let rowsScheduled = false;
function scheduleRows() {
  if (rowsScheduled) return;
  rowsScheduled = true;
  requestAnimationFrame(() => { rowsScheduled = false; renderRows(); renderStatus(); });
}

function renderRows() {
  const t = tab();
  const list = $("list");
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 8);
  const last = Math.min(t.view.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 8);
  const frag = document.createDocumentFragment();
  for (let i = first; i < last; i++) {
    const e = t.view[i];
    const row = document.createElement("div");
    row.className = "row " + e.kind + (t.selected.has(e.path) ? " selected" : "") + (i === t.cursor ? " cursor" : "");
    row.style.top = i * ROW + "px";
    row.dataset.index = i;
    const name = document.createElement("div"); name.className = "name"; name.textContent = e.name;
    const size = document.createElement("div"); size.className = "size";
    if (e.kind === "dir") {
      const s = sizeCache.get(e.path);
      if (s === undefined) { size.textContent = "…"; size.classList.add("pending"); }
      else size.textContent = s ? fmtSize(s.bytes) : "—";
    } else size.textContent = fmtSize(e.size);
    const mod = document.createElement("div"); mod.className = "modified"; mod.textContent = fmtDate(e.modified_unix_ms);
    row.append(name, size, mod);
    frag.append(row);
  }
  $("rows").replaceChildren(frag);
}

function renderStatus() {
  const t = tab();
  const parts = [`${t.view.length} 項目`];
  if (t.selected.size) {
    let bytes = 0;
    for (const e of t.view) if (t.selected.has(e.path)) bytes += e.kind === "dir" ? sizeCache.get(e.path)?.bytes ?? 0 : e.size ?? 0;
    parts.push(`${t.selected.size} 個選択 (${fmtSize(bytes)})`);
  }
  if (sizeQueue.length || sizeRunning) parts.push(`容量を計算中… 残り ${sizeQueue.length + sizeRunning}`);
  $("status").textContent = parts.join("　");
}

let toastTimer;
function toast(text) {
  const el = $("toast");
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3000);
}

function ask(label, value = "") {
  return new Promise((resolve) => {
    const d = $("ask");
    $("ask-label").textContent = label;
    const input = $("ask-input");
    input.value = value;
    input.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); d.close("ok"); } };
    d.onclose = () => resolve(d.returnValue === "ok" && input.value.trim() ? input.value.trim() : null);
    d.returnValue = "";
    d.showModal();
    input.focus();
    const dot = value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  });
}

// ---------- actions ----------
function selectedEntries(t) { return t.view.filter((e) => t.selected.has(e.path)); }
function cursorEntry(t) { return t.view[t.cursor]; }

function openEntry(t, e) {
  if (!e) return;
  if (e.kind === "dir") navigate(t, e.path);
  else invoke("open_path", { path: e.path }).catch((err) => toast("開けなかった: " + err));
}

async function trashSelected() {
  const t = tab();
  const items = selectedEntries(t).length ? selectedEntries(t) : [cursorEntry(t)].filter(Boolean);
  if (!items.length) return;
  try {
    await invoke("trash", { paths: items.map((e) => e.path) });
    toast(`${items.length} 個をゴミ箱へ移動（Ctrl+Z で戻せる）`);
  } catch (e) { toast("移動できなかった: " + e); }
  refreshPath(t.path);
}

async function renameCursor() {
  const t = tab();
  const e = cursorEntry(t);
  if (!e) return;
  const name = await ask("新しい名前", e.name);
  if (!name || name === e.name) return;
  try { await invoke("rename", { path: e.path, newName: name }); }
  catch (err) { toast("名前を変えられなかった: " + err); }
  refreshPath(t.path);
}

async function newFolder() {
  const t = tab();
  const name = await ask("新しいフォルダの名前", "新しいフォルダ");
  if (!name) return;
  try { await invoke("mkdir", { path: join(t.path, name) }); }
  catch (err) { toast("作れなかった: " + err); }
  refreshPath(t.path);
}

async function undo() {
  try { await invoke("undo_last"); toast("元に戻した"); }
  catch (err) { toast("戻せなかった: " + err); }
  for (const t of state.tabs) load(t, { keepSelection: true });
}

function refreshPath(path) {
  sizeCache.delete(path);
  for (const t of state.tabs) if (t.path === path) load(t, { keepSelection: true });
}

// ---------- selection ----------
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
  const list = $("list");
  if (i * ROW < list.scrollTop) list.scrollTop = i * ROW;
  else if ((i + 1) * ROW > list.scrollTop + list.clientHeight) list.scrollTop = (i + 1) * ROW - list.clientHeight;
  scheduleRows();
}

// ---------- events ----------
$("list").addEventListener("scroll", scheduleRows, { passive: true });
new ResizeObserver(scheduleRows).observe($("list"));

$("rows").addEventListener("mousedown", (ev) => {
  const row = ev.target.closest(".row");
  if (!row) return;
  setCursor(tab(), +row.dataset.index, { extend: ev.shiftKey, toggle: ev.ctrlKey });
});
$("rows").addEventListener("dblclick", (ev) => {
  const row = ev.target.closest(".row");
  if (row) openEntry(tab(), tab().view[+row.dataset.index]);
});
$("rows").addEventListener("auxclick", (ev) => {
  const row = ev.target.closest(".row");
  if (ev.button === 1 && row) {
    const e = tab().view[+row.dataset.index];
    if (e.kind === "dir") newTab(e.path, false);
  }
});

$("header").addEventListener("click", (ev) => {
  const key = ev.target.dataset.sort;
  if (!key) return;
  state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : false };
  for (const t of state.tabs) sortTab(t);
  renderList();
});

$("new-tab").onclick = () => newTab(tab().path);
$("back").onclick = () => { const t = tab(); if (t.back.length) { t.fwd.push(t.path); navigate(t, t.back.pop(), { push: false }); } };
$("forward").onclick = () => { const t = tab(); if (t.fwd.length) { t.back.push(t.path); navigate(t, t.fwd.pop(), { push: false }); } };
$("up").onclick = () => navigate(tab(), parentOf(tab().path));
$("reload").onclick = () => refreshPath(tab().path);
$("undo").onclick = undo;
$("theme").onclick = () => {
  const order = ["system", "light", "dark"];
  const next = order[(order.indexOf(document.documentElement.dataset.theme) + 1) % 3];
  document.documentElement.dataset.theme = next; // CSS variables: instant, no reload
  localStorage.setItem("theme", next);
  renderToolbar();
};
$("address").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") { navigate(tab(), ev.target.value.trim()); $("list").focus(); }
  if (ev.key === "Escape") { ev.target.value = tab().path; $("list").focus(); }
});
$("address").addEventListener("focus", (ev) => ev.target.select());

document.addEventListener("keydown", (ev) => {
  const typing = ev.target.tagName === "INPUT";
  const t = tab();
  const ctrl = ev.ctrlKey || ev.metaKey;
  const key = ev.key;
  const handled = () => ev.preventDefault();

  // Tab and window shortcuts work everywhere, even while typing.
  if (ctrl && key === "Tab") { handled(); return cycleTab(ev.shiftKey ? -1 : 1); }
  if (ctrl && key.toLowerCase() === "t") { handled(); return newTab(t.path); }
  if (ctrl && key.toLowerCase() === "w") { handled(); return closeTab(t.id); }
  if (ctrl && /^[1-9]$/.test(key)) { handled(); const i = key === "9" ? state.tabs.length - 1 : +key - 1; if (state.tabs[i]) activate(state.tabs[i].id); return; }
  if (ctrl && key.toLowerCase() === "l") { handled(); return $("address").focus(); }
  if (key === "F5") { handled(); return refreshPath(t.path); }
  if (typing || $("ask").open) return;

  if (ev.altKey && key === "ArrowLeft") { handled(); return $("back").onclick(); }
  if (ev.altKey && key === "ArrowRight") { handled(); return $("forward").onclick(); }
  if ((ev.altKey && key === "ArrowUp") || key === "Backspace") { handled(); return $("up").onclick(); }
  if (key === "ArrowDown") { handled(); return setCursor(t, t.cursor + 1, { extend: ev.shiftKey }); }
  if (key === "ArrowUp") { handled(); return setCursor(t, t.cursor - 1, { extend: ev.shiftKey }); }
  if (key === "Home") { handled(); return setCursor(t, 0, { extend: ev.shiftKey }); }
  if (key === "End") { handled(); return setCursor(t, t.view.length - 1, { extend: ev.shiftKey }); }
  if (key === "PageDown" || key === "PageUp") {
    handled();
    const page = Math.max(1, Math.floor($("list").clientHeight / ROW) - 1);
    return setCursor(t, t.cursor + (key === "PageDown" ? page : -page), { extend: ev.shiftKey });
  }
  if (key === "Enter") { handled(); return openEntry(t, cursorEntry(t)); }
  if (key === "Delete") { handled(); return trashSelected(); }
  if (key === "F2") { handled(); return renameCursor(); }
  if (ctrl && key.toLowerCase() === "z") { handled(); return undo(); }
  if (ctrl && key.toLowerCase() === "a") { handled(); t.selected = new Set(t.view.map((e) => e.path)); return scheduleRows(); }
  if (ctrl && ev.shiftKey && key.toLowerCase() === "n") { handled(); return newFolder(); }
});

// Follow the OS theme live when in "system" mode (CSS handles colors; this
// only refreshes the toolbar icon).
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderToolbar);

// ---------- start ----------
(async () => {
  state.places = await invoke("places");
  newTab(state.places[0]?.path ?? "/");
  $("list").focus();
})();
