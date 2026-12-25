// Group tabs and the board.
//
// A group holds several tabs under one chip in the tab bar. It shows them
// either as ordinary tabs or as a board: every tab of the group as a
// panel, side by side. The panel of the active tab holds the real file
// list (#view, with everything it can do); the others show a light copy
// that follows their folder. Folders can also be pinned to the board as
// cards. A locked tab cannot be closed, also not by "close the others".

import { $, el, toast, showMenu, settings, saveSettings, uid, editInPlace } from "./common.js";
import { uiIcon, iconFor, folderIcon, IMAGE_EXTS, extOf } from "./icons.js";
import { beginDrag, dropMode, modeLabel, dragOut } from "./dnd.js";
import { snapRect, snapResize, guides, pushApart, settle, freeSpot, keepInside, overlaps, GAP, MIN_W, MIN_H } from "./board.js";
import { freshName } from "./inline-name.js";
import { thumbInto } from "./thumbs.js";

const COLORS = ["#6aa9ff", "#f2b84b", "#5fcf8f", "#f27a9b", "#b48cf2", "#4fd0d0"];
const COLOR_NAMES = ["青", "黄", "緑", "桃", "紫", "水色"];

let h; // hooks from main.js
export function initGroups(hooks) {
  h = hooks;
  h.state.groups ??= [];
  addEventListener("resize", () => { const g = boardGroup(); if (g) { fitInside(g); drawBoard(g); } });
}

const groups = () => h.state.groups;
export const groupOf = (t) => groups().find((g) => g.id === t?.group) ?? null;
const membersOf = (g) => h.state.tabs.filter((t) => t.group === g.id);
let nextGroup = 1;

/** Group tabs stay next to each other in the tab bar. */
function normalize() {
  const seen = new Set();
  const order = [];
  for (const t of h.state.tabs) {
    if (seen.has(t)) continue;
    if (t.group) for (const m of h.state.tabs) if (m.group === t.group && !seen.has(m)) { seen.add(m); order.push(m); }
    if (!seen.has(t)) { seen.add(t); order.push(t); }
  }
  h.state.tabs.splice(0, h.state.tabs.length, ...order);
  // A group without tabs goes away; its cards with it.
  h.state.groups = groups().filter((g) => membersOf(g).length);
}

export function newGroup(tabs, name) {
  const g = { id: "g" + nextGroup++, name: name ?? `グループ ${nextGroup - 1}`, color: COLORS[(nextGroup - 2) % COLORS.length],
    mode: "tabs", overlap: false, layout: {}, cards: [], z: 1, last: null, savedId: null };
  groups().push(g);
  for (const t of tabs) t.group = g.id;
  normalize();
  return g;
}

/** The group a tab is in, or null. */
export function groupOfTab(t) { return groupOf(t) ?? null; }
export function joinGroup(t, g) { t.group = g?.id ?? null; normalize(); }

/** The top row: ungrouped tabs, and one tab-sized entry per group. */
export function tabStrip(tabEl) {
  normalize(); // tabs may have been closed or moved since
  const out = [];
  const shown = new Set();
  const active = h.tab();
  for (const t of h.state.tabs) {
    const g = groupOf(t);
    if (g) {
      if (t === active) g.last = t.id;
      if (!shown.has(g)) { shown.add(g); out.push(groupTab(g, groupOf(active) === g)); }
      continue;
    }
    out.push(decorate(tabEl(t), t));
  }
  return out;
}

/** The second row: the tabs of the group in use, and its tools. Empty (hidden) otherwise. */
export function subStrip(tabEl) {
  const g = groupOf(h.tab());
  const row = $("subtabs");
  row.hidden = !g;
  if (!g) { row.replaceChildren(); return; }
  row.style.setProperty("--g", g.color);
  const saved = g.savedId && savedList().some((x) => x.id === g.savedId);
  row.replaceChildren(
    el("div", { class: "sub-tabs" }, ...membersOf(g).map((t) => decorate(tabEl(t), t)), ...g.cards.map((c) => cardTab(g, c))),
    el("div", { class: "sub-tools" },
      g.mode === "board" ? el("label", { class: "check", title: "オフにすると、動かした窓がぶつかった窓を押しのける" }, el("input", { type: "checkbox", checked: g.overlap, onchange: (ev) => {
        g.overlap = ev.target.checked;
        if (!g.overlap) apply(g, settle(rectsOf(g), bounds(), pinnedOf(g)));
        drawBoard(g);
      } }), "重ねる") : null,
      el("button", { title: g.mode === "board" ? "タブで表示" : "ボードで表示", onclick: () => setMode(g, g.mode === "board" ? "tabs" : "board") },
        uiIcon(g.mode === "board" ? "tabs" : "board"), g.mode === "board" ? "タブで表示" : "ボードで表示"),
      el("button", { class: saved && unsaved(g) ? "save-dirty" : "", title: saved ? "保存したグループを今の形で上書き" : "このグループを保存", onclick: () => (saved ? overwrite(g) : saveGroup(g)) },
        saved ? "上書き保存" : "保存")));
}

/**
 * A card in the second row, after the tabs, so the count matches. On the
 * board a press brings the card to the front and into view; in the tabs
 * view it opens the file (a folder as a tab). × takes the card off the
 * board; the file stays.
 */
function cardTab(g, c) {
  const name = h.baseName(c.path) || c.path;
  const isFile = cardKind(c) === "file";
  const e = el("div", { class: "tab card-tab" + (c.locked ? " locked" : ""), title: c.path },
    isFile ? iconFor({ kind: "file", name, path: c.path }) : folderIcon(),
    el("span", { class: "title" }, name),
    c.locked ? el("span", { class: "lock" }, uiIcon("lock"))
      : el("button", { class: "close", title: "はがす", onclick: (ev) => { ev.stopPropagation(); unpin(g, c); } }, uiIcon("close")));
  e.onclick = () => (g.mode === "board" ? showCard(g, c) : openCard(g, c));
  return e;
}

function unpin(g, c) {
  g.cards = g.cards.filter((x) => x !== c);
  delete g.layout[c.id];
  if (g.mode === "board") drawBoard(g);
  h.renderAll();
}

function showCard(g, c) {
  const r = g.layout[c.id];
  if (!r) return;
  r.z = g.z++;
  const sc = scroller();
  sc.scrollLeft = r.w <= sc.clientWidth ? r.x + r.w / 2 - sc.clientWidth / 2 : r.x - GAP;
  sc.scrollTop = r.h <= sc.clientHeight ? r.y + r.h / 2 - sc.clientHeight / 2 : r.y - GAP;
  drawBoard(g);
  const n = $("board")?.querySelector(`.card[data-key="${c.id}"]`);
  n?.classList.add("flash");
  setTimeout(() => n?.classList.remove("flash"), 600);
}

function decorate(e, t) {
  const g = groupOf(t);
  if (g) { e.classList.add("in-group"); e.style.setProperty("--g", g.color); }
  if (t.locked) e.classList.add("locked");
  e.oncontextmenu = (ev) => { ev.preventDefault(); tabMenu(ev, t); };
  return e;
}

function groupTab(g, on) {
  // Panels and cards both count.
  const n = membersOf(g).length + g.cards.length;
  const e = el("div", { class: "tab group-tab" + (on ? " active" : ""), style: `--g:${g.color}`, dataset: { group: g.id }, title: g.name },
    uiIcon(g.mode === "board" ? "board" : "tabs"), el("span", { class: "title" }, g.name), el("span", { class: "gcount" }, String(n)));
  e.onpointerdown = (ev) => { if (ev.detail < 2) beginDrag(ev, () => {
    const now = document.querySelector(`.group-tab[data-group="${g.id}"]`) ?? e;
    return { kind: "group", id: g.id, label: `グループ「${g.name}」`, look: now, w: now.offsetWidth };
  }); };
  e.onmousedown = (ev) => {
    if (ev.button !== 0) return;
    if (ev.detail === 2) { ev.preventDefault(); renameGroup(g); return; }
    openGroup(g);
  };
  e.oncontextmenu = (ev) => { ev.preventDefault(); groupMenu(ev, g); };
  return e;
}

/** Rename a group where its name is shown; an open saved group renames its saved entry too. */
function renameGroup(g) {
  // Opening the group on the first click redrew the tab bar.
  const span = document.querySelector(`.group-tab[data-group="${g.id}"] .title`);
  editInPlace(span, g.name, (n) => {
    g.name = n;
    const s = g.savedId && savedList().find((x) => x.id === g.savedId);
    if (s) { s.name = n; saveSettings(); }
    h.renderAll();
  });
}

/** Show the group: its last used tab becomes the current one. */
function openGroup(g) {
  const t = membersOf(g).find((x) => x.id === g.last) ?? membersOf(g)[0];
  if (t && t !== h.tab()) h.activate(t.id);
}

function setMode(g, mode) {
  g.mode = mode;
  const t = h.tab();
  if (mode === "board" && groupOf(t) !== g) h.activate(membersOf(g)[0].id);
  else h.renderAll();
}

function tabMenu(ev, t) {
  const g = groupOf(t);
  const others = groups().filter((x) => x !== g);
  showMenu(ev.clientX, ev.clientY, [
    { label: t.locked ? "ロックを外す" : "ロック", action: () => { t.locked = !t.locked; h.renderAll(); } },
    "-",
    { label: "新しいグループに入れる", action: () => { newGroup([t]); h.renderAll(); } },
    ...others.map((o) => ({ label: `「${o.name}」に入れる`, action: () => { joinGroup(t, o); h.renderAll(); } })),
    g ? { label: "グループから出す", action: () => { joinGroup(t, null); h.renderAll(); } } : null,
    "-",
    { label: "タブを複製", action: () => h.newTab(t.path, true) },
    { label: "ほかのタブを閉じる", action: () => closeOthers(t) },
    { label: t.locked ? "閉じる（ロック中）" : "閉じる", disabled: t.locked, action: () => h.closeTab(t.id) },
  ].filter(Boolean));
}

function groupMenu(ev, g) {
  showMenu(ev.clientX, ev.clientY, [
    { label: g.mode === "board" ? "タブで表示" : "ボードで表示", action: () => setMode(g, g.mode === "board" ? "tabs" : "board") },
    { label: "名前を変更", action: () => renameGroup(g) },
    g.savedId && savedList().some((x) => x.id === g.savedId)
      ? { label: "上書き保存", action: () => overwrite(g) }
      : { label: "保存", action: () => saveGroup(g) },
    { header: "色" },
    ...COLORS.map((c, i) => ({ label: (c === g.color ? "✓ " : "　") + COLOR_NAMES[i], action: () => { g.color = c; h.renderAll(); } })),
    "-",
    { label: "グループを解除（タブは残す）", action: () => { for (const t of membersOf(g)) t.group = null; normalize(); h.renderAll(); } },
    { label: "グループを閉じる", action: () => closeGroup(g) },
  ]);
}

/** Close several tabs; locked ones stay. */
function closeMany(tabs) {
  const locked = tabs.filter((t) => t.locked).length;
  for (const t of tabs) if (!t.locked && h.state.tabs.length > 1) h.closeTab(t.id);
  if (locked) toast(`ロック中の ${locked} 個は残した`);
}
function closeOthers(t) { closeMany(h.state.tabs.filter((x) => x !== t)); }

// ---------- the board ----------

const boardGroup = () => { const g = groupOf(h.tab()); return g?.mode === "board" ? g : null; };

/** Called after every render: show the board or the plain list. */
export function syncBoard() {
  const g = boardGroup();
  const main = $("main");
  let board = $("board");
  if (!g) {
    if (board) { board.hidden = true; if ($("view").parentElement !== main) main.insertBefore($("view"), board); }
    return;
  }
  if (!board) {
    board = el("section", { id: "board" }, el("div", { class: "board-scroll" }, el("div", { class: "board-canvas" })), el("div", { class: "board-map", hidden: true }), el("div", { class: "board-park", hidden: true }));
    board.oncontextmenu = (ev) => { if (ev.target.classList.contains("board-scroll") || ev.target.classList.contains("board-canvas")) { ev.preventDefault(); boardMenu(ev, boardGroup()); } };
    main.insertBefore(board, $("view"));
    initMap();
    initPan();
  }
  board.hidden = false;
  fitInside(g);
  drawBoard(g);
}

/** Redraw only the still pictures of the panels not in use (after a zoom or a column change). */
let stillTimer = 0;
export function refreshStills() {
  clearTimeout(stillTimer);
  stillTimer = setTimeout(() => {
    const g = boardGroup();
    if (!g || $("board")?.hidden) return;
    for (const node of $("board").querySelectorAll(".panel:not(.active)")) {
      const t = h.state.tabs.find((x) => "t" + x.id === node.dataset.key);
      const r = g.layout[node.dataset.key];
      if (t && r) node.querySelector(".panel-body")?.replaceChildren(copyOf(t, r));
    }
  }, 120);
}

/** A card made as short as it goes is its title bar alone. */
const CARD_MIN_H = 34;
const scroller = () => $("board").querySelector(".board-scroll");

// ---- Overview map: where every panel is when the board is bigger than the view.

const MAP_W = 180, MAP_H = 120;
let mapFrame = 0, mapMoving = false;
function mapLater() { if (!mapFrame) mapFrame = requestAnimationFrame(() => { mapFrame = 0; drawMap(); }); }

function drawMap() {
  const map = $("board")?.querySelector(".board-map");
  const g = boardGroup();
  if (!map) return;
  const sc = scroller();
  const all = g ? Object.entries(rectsOf(g)).filter(([, r]) => r) : [];
  const W = Math.max(sc.scrollWidth, ...all.map(([, r]) => r.x + r.w));
  const H = Math.max(sc.scrollHeight, ...all.map(([, r]) => r.y + r.h));
  const bigger = W > sc.clientWidth + 1 || H > sc.clientHeight + 1;
  if (!g || settings.view.boardMap === false || (!bigger && !mapMoving)) { map.hidden = true; return; }
  map.hidden = false;
  const k = Math.min(MAP_W / W, MAP_H / H);
  map.style.width = Math.round(W * k) + "px";
  map.style.height = Math.round(H * k) + "px";
  const box = (r, cls, title) => el("div", { class: cls, title, style: `left:${r.x * k}px;top:${r.y * k}px;width:${Math.max(2, r.w * k)}px;height:${Math.max(2, r.h * k)}px` });
  const active = h.tab();
  const items = all.map(([key, r]) => {
    const t = key.startsWith("t") ? membersOf(g).find((x) => "t" + x.id === key) : null;
    const c = t ? null : g.cards.find((x) => x.id === key);
    const b = box(r, "map-item" + (c ? " card" : "") + (t && t === active ? " active" : ""), h.baseName((t ?? c)?.path ?? "") || (t ?? c)?.path);
    b.dataset.key = key;
    return b;
  });
  const view = box({ x: sc.scrollLeft, y: sc.scrollTop, w: sc.clientWidth, h: sc.clientHeight }, "map-view");
  map.replaceChildren(...items, view);
  map.dataset.k = k;
  // Out of the way: the first corner where no panel is under it; faint if none.
  const mw = Math.round(W * k) + 2, mh = Math.round(H * k) + 2, pad = 22;
  const vis = all.map(([, r]) => ({ x: r.x - sc.scrollLeft, y: r.y - sc.scrollTop, w: r.w, h: r.h }));
  const corners = [["right", "bottom"], ["left", "bottom"], ["right", "top"], ["left", "top"]];
  const spot = (h1, v1) => ({ x: h1 === "left" ? pad : sc.clientWidth - pad - mw, y: v1 === "top" ? pad : sc.clientHeight - pad - mh, w: mw, h: mh });
  const free = corners.find(([h1, v1]) => !vis.some((r) => overlaps(r, spot(h1, v1))));
  // No free corner: the one it covers least (a panel's edge rather than a picture).
  const covered = ([h1, v1]) => {
    const m = spot(h1, v1);
    return vis.reduce((n, r) => n + Math.max(0, Math.min(r.x + r.w, m.x + m.w) - Math.max(r.x, m.x)) * Math.max(0, Math.min(r.y + r.h, m.y + m.h) - Math.max(r.y, m.y)), 0);
  };
  const [hx, vy] = free ?? [...corners].sort((a, b) => covered(a) - covered(b))[0];
  map.style.left = hx === "left" ? pad + "px" : "auto"; map.style.right = hx === "right" ? pad + "px" : "auto";
  map.style.top = vy === "top" ? pad + "px" : "auto"; map.style.bottom = vy === "bottom" ? pad + "px" : "auto";
  map.classList.toggle("faint", !free);
}

/**
 * Pan the board like a CAD drawing: hold the wheel (or Space with the left
 * button) and the board follows the pointer one to one, from anywhere,
 * even over a panel. A wheel press without moving still clicks (a folder
 * opens in a new tab); a wheel double press shows every panel. Esc puts
 * the view back.
 */
function initPan() {
  const sc = scroller();
  const board = $("board");
  let space = false, moved = false, lastMid = 0;
  addEventListener("keydown", (e) => { if (e.code === "Space" && !e.repeat && boardGroup() && !e.target.closest?.("input, textarea, [contenteditable]")) { space = true; board.classList.add("pan-ready"); } });
  addEventListener("keyup", (e) => { if (e.code === "Space") { space = false; board.classList.remove("pan-ready"); } });
  // A wheel press that panned is not a click.
  board.addEventListener("auxclick", (e) => { if (e.button === 1 && moved) { e.preventDefault(); e.stopPropagation(); } }, true);
  board.addEventListener("pointerdown", (ev) => {
    const mid = ev.button === 1, spaced = ev.button === 0 && space;
    if (!mid && !spaced) return;
    if (!sc.contains(ev.target)) return;
    ev.preventDefault(); ev.stopPropagation(); // no browser auto-scroll, no panel drag
    if (mid && (ev.detail === 2 || Date.now() - lastMid < 400)) { moved = true; showAll(); lastMid = 0; return; }
    if (mid) lastMid = Date.now();
    const x0 = ev.clientX, y0 = ev.clientY, l0 = sc.scrollLeft, t0 = sc.scrollTop;
    moved = false;
    board.classList.add("panning");
    const move = (e) => {
      const dx = e.clientX - x0, dy = e.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      sc.scrollLeft = l0 - dx;
      sc.scrollTop = t0 - dy;
    };
    const done = () => {
      removeEventListener("pointermove", move, true);
      removeEventListener("pointerup", done, true);
      removeEventListener("blur", done);
      removeEventListener("keydown", esc, true);
      board.classList.remove("panning");
    };
    const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); sc.scrollLeft = l0; sc.scrollTop = t0; done(); } };
    addEventListener("pointermove", move, true);
    addEventListener("pointerup", done, true);
    addEventListener("blur", done);
    addEventListener("keydown", esc, true);
  }, true);
  const showAll = () => {
    const g = boardGroup();
    const all = g ? Object.values(rectsOf(g)).filter(Boolean) : [];
    if (!all.length) return;
    const x1 = Math.min(...all.map((r) => r.x)), y1 = Math.min(...all.map((r) => r.y));
    const x2 = Math.max(...all.map((r) => r.x + r.w)), y2 = Math.max(...all.map((r) => r.y + r.h));
    // The zoom cannot change, so: the top-left when it all fits, else the middle.
    sc.scrollLeft = x2 - x1 <= sc.clientWidth ? x1 - GAP : (x1 + x2) / 2 - sc.clientWidth / 2;
    sc.scrollTop = y2 - y1 <= sc.clientHeight ? y1 - GAP : (y1 + y2) / 2 - sc.clientHeight / 2;
  };
}

/** Press or drag on the map to look there; pressing a panel also selects it. */
function initMap() {
  const map = $("board").querySelector(".board-map");
  const sc = scroller();
  sc.addEventListener("scroll", mapLater, { passive: true });
  addEventListener("resize", mapLater);
  map.onpointerdown = (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const g = boardGroup();
    const hit = ev.target.closest(".map-item");
    const k = Number(map.dataset.k) || 1;
    const look = (e) => {
      const b = map.getBoundingClientRect();
      sc.scrollLeft = (e.clientX - b.left) / k - sc.clientWidth / 2;
      sc.scrollTop = (e.clientY - b.top) / k - sc.clientHeight / 2;
    };
    if (hit && g) {
      const r = rectsOf(g)[hit.dataset.key];
      if (r) {
        // Bring the whole panel into view when it fits, else its top-left.
        sc.scrollLeft = r.w <= sc.clientWidth ? r.x + r.w / 2 - sc.clientWidth / 2 : r.x - GAP;
        sc.scrollTop = r.h <= sc.clientHeight ? r.y + r.h / 2 - sc.clientHeight / 2 : r.y - GAP;
      }
      if (hit.dataset.key.startsWith("t")) h.activate(Number(hit.dataset.key.slice(1)));
      return;
    }
    look(ev);
    const up = () => { removeEventListener("pointermove", look); removeEventListener("pointerup", up); };
    addEventListener("pointermove", look);
    addEventListener("pointerup", up);
  };
}
function bounds() { const b = scroller(); return { w: b.clientWidth, h: b.clientHeight }; }

/** Board items that are locked: they do not move, resize or get pushed. */
function pinnedOf(g) {
  const out = new Set();
  for (const t of membersOf(g)) if (t.locked) out.add("t" + t.id);
  for (const c of g.cards) if (c.locked) out.add(c.id);
  return out;
}
function isPinned(g, key) { return pinnedOf(g).has(key); }

/** A locked item that was pulled: its lock lights up for a moment. */
function nudgeLock(node) {
  const b = node.querySelector(".panel-lock");
  if (!b) return;
  b.classList.remove("nudge"); void b.offsetWidth; b.classList.add("nudge");
}

function rectsOf(g) {
  const out = {};
  for (const t of membersOf(g)) out["t" + t.id] = g.layout["t" + t.id];
  for (const c of g.cards) out[c.id] = g.layout[c.id];
  return out;
}

function fitInside(g) {
  const b = bounds();
  if (!b.w) return;
  // Only panels without a place get one. What is already placed never moves
  // here: the board scrolls instead, so leaving and coming back, a smaller
  // window or a hidden board cannot shift anything.
  for (const t of membersOf(g)) {
    const k = "t" + t.id;
    if (g.layout[k]) continue;
    const placed = Object.fromEntries(Object.entries(rectsOf(g)).filter(([, r]) => r));
    g.layout[k] = { ...freeSpot(placed, b), z: g.z++ };
    Object.assign(g.layout[k], keepInside({ [k]: g.layout[k] }, b)[k]);
  }
}

function drawBoard(g) {
  const canvas = $("board").querySelector(".board-canvas");
  const active = h.tab();
  const items = [];
  for (const t of membersOf(g)) items.push(panel(g, t, t === active));
  for (const c of g.cards) items.push(card(g, c));
  // Keep the file list in the document while the panels are rebuilt.
  const park = $("board").querySelector(".board-park");
  const top = $("list").scrollTop;
  if ($("view").closest(".board-canvas")) park.append($("view"));
  canvas.replaceChildren(...items);
  // Room to scroll to panels pushed past the edge.
  const all = Object.values(rectsOf(g)).filter(Boolean);
  // A little room past the last panel, so it can be panned off the edge.
  const sc = scroller();
  canvas.style.width = Math.max(...all.map((r) => r.x + r.w + GAP), 0) + Math.round(sc.clientWidth * 0.3) + "px";
  canvas.style.height = Math.max(...all.map((r) => r.y + r.h + GAP), 0) + Math.round(sc.clientHeight * 0.3) + "px";
  mapLater();
  if (active && groupOf(active) === g) {
    const body = canvas.querySelector(`.panel[data-key="t${active.id}"] .panel-body`);
    if (body && $("view").parentElement !== body) {
      body.append($("view"));
      $("list").scrollTop = top;
      h.afterMove();
    }
  }
}

function apply(g, rects) { for (const [k, r] of Object.entries(rects)) Object.assign(g.layout[k], { x: r.x, y: r.y, w: r.w, h: r.h }); }

function place(node, r) {
  node.style.left = r.x + "px"; node.style.top = r.y + "px";
  node.style.width = r.w + "px"; node.style.height = r.h + "px"; node.style.zIndex = r.z ?? 1;
}

function panel(g, t, active) {
  const k = "t" + t.id;
  const r = g.layout[k];
  const head = el("div", { class: "panel-head" },
    iconFor({ kind: "dir", name: h.baseName(t.path) }),
    el("span", { class: "panel-title", title: t.path }, h.baseName(t.path) || t.path),
    // Open padlock when free, closed when locked; the close button keeps its place.
    el("button", { class: "panel-lock" + (t.locked ? " on" : ""), title: t.locked ? "ロックを外す" : "ロック", onclick: () => { t.locked = !t.locked; h.renderAll(); } }, uiIcon(t.locked ? "lock" : "unlock")),
    el("button", { class: "panel-close", title: t.locked ? "ロック中" : "閉じる", disabled: t.locked, onclick: () => h.closeTab(t.id) }, uiIcon("close")));
  const body = el("div", { class: "panel-body" }, active ? null : copyOf(t, r));
  const grip = el("div", { class: "panel-grip" });
  const node = el("div", { class: "panel" + (active ? " active" : "") + (t.locked ? " locked" : ""), dataset: { key: k } }, head, body, grip, ...sizeEdges(g, k));
  place(node, r);
  node.addEventListener("pointerdown", (ev) => {
    r.z = g.z++;
    node.style.zIndex = r.z;
    if (!active && !ev.target.closest("button")) h.activate(t.id);
  }, true);
  head.onpointerdown = (ev) => { if (!ev.target.closest("button")) moveStart(ev, g, k, node, "move"); };
  grip.onpointerdown = (ev) => moveStart(ev, g, k, node, "se");
  head.oncontextmenu = (ev) => { ev.preventDefault(); tabMenu(ev, t); };
  head.ondblclick = (ev) => { if (!ev.target.closest("button")) setMode(g, "tabs"); };
  return node;
}

/**
 * The panels not in use show a still picture of their list: the same zoom,
 * columns and scroll as when in use, but nothing in it runs.
 */
function copyOf(t, r) {
  const status = t.status === "loading" ? "読み込み中…" : t.status === "error" ? "開けなかった" : !(t.view ?? []).length ? "空のフォルダ" : null;
  if (status) return el("div", { class: "panel-copy" }, el("div", { class: "copy-empty" }, status));
  // The panel's border and head (32px) are not part of the list.
  const still = h.stillView(t, Math.max(0, r.w - 2), Math.max(0, r.h - 34));
  for (const n of still.querySelectorAll("[data-index]")) {
    const e = t.view[+n.dataset.index];
    if (!e) continue;
    n.dataset.path = e.path;
    if (e.kind === "dir") n.classList.add("copy-dir");
    // Files can be dragged straight out of a panel that is not in use.
    n.onpointerdown = (ev) => beginDrag(ev, { kind: "files", paths: [e.path], dirs: e.kind === "dir" ? [e.path] : [], label: e.name, icons: [iconFor(e)] });
  }
  return el("div", { class: "panel-copy" }, still);
}

/** Files carry an extension; saved cards from before kept no kind. */
const cardKind = (c) => c.kind ?? (/\.[^\\/.]+$/.test(c.path) ? "file" : "dir");

/** What a card shows under its title: the picture, or a big icon of its type. */
function cardBody(c) {
  const name = h.baseName(c.path) || c.path;
  const isDir = cardKind(c) === "dir";
  const icon = () => el("div", { class: "card-icon" }, isDir ? folderIcon() : iconFor({ kind: "file", name, path: c.path }));
  if (isDir || !IMAGE_EXTS.has(extOf(name))) return el("div", { class: "card-body" }, icon());
  // The icon until the picture has arrived; redrawing the board keeps it.
  const body = el("div", { class: "card-body" });
  return thumbInto(body, h.thumbSrc(c.path, 256), null, icon, (img) => img.classList.add("card-thumb"));
}

/**
 * A pinned file or folder: built like a panel (title bar with icon, name,
 * lock and close; the content below), so it moves, resizes and locks the
 * same way. Made short, it is just the title bar.
 */
function card(g, c) {
  const r = g.layout[c.id];
  const name = h.baseName(c.path) || c.path;
  const dot = name.lastIndexOf(".");
  const isFile = cardKind(c) === "file";
  const isImage = isFile && IMAGE_EXTS.has(extOf(name));
  // Image cards pinned before cards knew their kind (alpha.8) were one
  // line high: give them the picture's size once, keeping their place.
  if (isImage && !c.kind) { c.kind = "file"; if (r.h < 100) { r.h = 160; r.w = Math.max(r.w, 220); } }
  const head = el("div", { class: "panel-head card-head" },
    isFile ? iconFor({ kind: "file", name, path: c.path }) : folderIcon(),
    // The extension stays visible when a long name is cut.
    isFile && dot > 0 ? el("span", { class: "panel-title card-name" }, el("span", { class: "stem" }, name.slice(0, dot)), el("span", { class: "ext" }, name.slice(dot)))
      : el("span", { class: "panel-title card-name" }, name),
    el("button", { class: "panel-lock" + (c.locked ? " on" : ""), title: c.locked ? "ロックを外す" : "ロック", onclick: (ev) => { ev.stopPropagation(); c.locked = !c.locked; drawBoard(g); h.renderAll(); } }, uiIcon(c.locked ? "lock" : "unlock")),
    el("button", { class: "panel-close", title: c.locked ? "ロック中" : "はがす", disabled: !!c.locked, onclick: (ev) => { ev.stopPropagation(); unpin(g, c); } }, uiIcon("close")));
  const node = el("div", { class: "card" + (isFile ? " file" : "") + (isImage ? " image" : "") + (c.locked ? " locked" : ""), dataset: { key: c.id }, title: c.path },
    head, cardBody(c));
  place(node, r);
  node.append(...sizeEdges(g, c.id));
  node.onpointerdown = (ev) => { r.z = g.z++; node.style.zIndex = r.z; };
  head.onpointerdown = (ev) => { if (!ev.target.closest("button")) moveStart(ev, g, c.id, node, "move"); };
  node.ondblclick = (ev) => { if (!ev.target.closest("button")) openCard(g, c); };
  return node;
}

function openCard(g, c) {
  if (cardKind(c) === "file") return h.openPath(c.path);
  const t = h.newTab(c.path, true);
  t.group = g.id;
  normalize();
  h.renderAll();
}

function boardMenu(ev, g) {
  if (!g) return;
  const b = scroller().getBoundingClientRect();
  const at = { x: ev.clientX - b.left + scroller().scrollLeft, y: ev.clientY - b.top + scroller().scrollTop };
  showMenu(ev.clientX, ev.clientY, [
    { label: "今のフォルダを札で貼る", action: () => pinCard(g, h.tab().path, at, "dir") },
    { label: "新しいタブを並べる", action: () => { const t = h.newTab(h.tab().path, true); t.group = g.id; normalize(); h.renderAll(); } },
  ]);
}

export function pinCard(g, path, at, kind) {
  const id = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const c = { id, path, kind: kind ?? null };
  if (!c.kind) delete c.kind;
  g.cards.push(c);
  // Image cards are tall enough to show the picture.
  const img = cardKind(c) === "file" && IMAGE_EXTS.has(extOf(path));
  g.layout[id] = { x: Math.max(0, at.x - 80), y: Math.max(0, at.y - 16), w: img ? 220 : 200, h: img ? 160 : CARD_MIN_H, z: g.z++ };
  if (!g.overlap) apply(g, pushApart(rectsOf(g), id, bounds(), pinnedOf(g)));
  drawBoard(g);
  h.renderAll(); // the group's count
}

/** Drag a panel by its title (or its corner to resize). Shift: no snapping. Esc: put everything back. */
/** Invisible strips on every side and corner that resize the panel or card. */
function sizeEdges(g, key) {
  return ["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((e) => {
    const d = el("div", { class: "size-edge " + e });
    d.onpointerdown = (ev) => { ev.stopPropagation(); moveStart(ev, g, key, d.parentElement, e); };
    return d;
  });
}

/** Thin lines where the panel being moved or resized lines up with another. */
function drawGuides(lines) {
  const canvas = $("board").querySelector(".board-canvas");
  if (!canvas) return;
  canvas.querySelectorAll(".snap-guide").forEach((n) => n.remove());
  for (const l of lines) {
    canvas.append(el("div", { class: "snap-guide " + l.axis, style: l.axis === "x"
      ? `left:${l.at}px;top:${l.from}px;height:${l.to - l.from}px`
      : `top:${l.at}px;left:${l.from}px;width:${l.to - l.from}px` }));
  }
}

/** A card's file, when the pointer leaves the window while the card is held: handed to Windows so it can go into another app. */
const outside = (e) => e.clientX < 0 || e.clientY < 0 || e.clientX >= innerWidth || e.clientY >= innerHeight;
function handOut(g, key) {
  const c = key.startsWith("c") && g.cards.find((x) => x.id === key);
  if (!c) return false;
  dragOut([c.path]);
  return true;
}

function moveStart(ev, g, key, node, kind) {
  if (ev.button !== 0) return;
  ev.preventDefault();
  // Keep the pointer's moves coming when it leaves the window.
  try { ev.target.setPointerCapture(ev.pointerId); } catch { /* not capturable */ }
  if (isPinned(g, key)) {
    // A locked card does not move, but its file can still be dragged out.
    if (kind !== "move" || !key.startsWith("c")) return nudgeLock(node);
    const mv = (e) => { if (outside(e) && handOut(g, key)) stop(); };
    const stop = () => { removeEventListener("pointermove", mv); removeEventListener("pointerup", upL); };
    const upL = () => { stop(); nudgeLock(node); };
    addEventListener("pointermove", mv);
    addEventListener("pointerup", upL);
    return;
  }
  const pinned = pinnedOf(g);
  let last = { ...g.layout[key] };
  const start = { x: ev.clientX, y: ev.clientY };
  const before = structuredClone(g.layout);
  const r0 = { ...g.layout[key] };
  const nodes = () => Object.fromEntries([...$("board").querySelectorAll(".board-canvas > [data-key]")].map((n) => [n.dataset.key, n]));
  const move = (e) => {
    // Out of the window: the card goes back to its place and its file is dragged on.
    if (kind === "move" && outside(e) && key.startsWith("c")) { end(false); handOut(g, key); return; }
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    const card = key.startsWith("c");
    const minW = card ? 140 : MIN_W, minH = card ? CARD_MIN_H : MIN_H;
    let r;
    if (kind === "move") r = { ...r0, x: Math.max(0, r0.x + dx), y: Math.max(0, r0.y + dy) };
    else {
      // kind names the edges being dragged: "e", "sw", ...
      r = { ...r0 };
      if (kind.includes("e")) r.w = r0.w + dx;
      if (kind.includes("s")) r.h = r0.h + dy;
      if (kind.includes("w")) { r.x = r0.x + dx; r.w = r0.w - dx; }
      if (kind.includes("n")) { r.y = r0.y + dy; r.h = r0.h - dy; }
    }
    // Start each step from where the others were before the drag, so
    // panels that were pushed come back when the moved one goes back.
    const rects = structuredClone(Object.fromEntries(Object.entries(before).filter(([k]) => k in rectsOf(g))));
    const others = Object.entries(rects).filter(([k]) => k !== key).map(([, o]) => o);
    if (kind === "move") { if (!e.shiftKey) r = snapRect(r, others, bounds()); }
    else r = snapResize(r, kind, e.shiftKey ? [] : others, e.shiftKey ? { w: -1e9, h: -1e9 } : bounds(), e.shiftKey ? 0 : undefined, minW, minH);
    drawGuides(e.shiftKey ? [] : guides(r, others, bounds()));
    rects[key] = { ...rects[key], ...r };
    // A locked panel stops the one being moved when overlapping is off.
    if (!g.overlap && [...pinned].some((k) => rects[k] && overlaps(rects[key], rects[k]))) rects[key] = { ...rects[key], ...last };
    last = { x: rects[key].x, y: rects[key].y, w: rects[key].w, h: rects[key].h };
    const out = g.overlap ? rects : pushApart(rects, key, bounds(), pinned);
    apply(g, out);
    const ns = nodes();
    for (const [k, rr] of Object.entries(out)) if (ns[k]) place(ns[k], g.layout[k]);
    mapMoving = true; mapLater();
  };
  const end = (commit) => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("keydown", esc, true);
    if (!commit) g.layout = before;
    drawGuides([]);
    mapMoving = false;
    drawBoard(g);
  };
  const up = () => end(true);
  const esc = (e) => { if (e.key === "Escape") { e.stopPropagation(); end(false); } };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("keydown", esc, true);
}

/** A tab dragged onto a group's entry joins the group; resting on it a moment opens it. */
let hover = { id: null, timer: null };
export function chipDrop(pt, payload) {
  const hit = document.elementFromPoint(pt.x, pt.y)?.closest(".group-tab");
  if (!hit) { clearTimeout(hover.timer); hover.id = null; return null; }
  const g = groups().find((x) => x.id === hit.dataset.group);
  if (!g) return null;
  const open = () => {
    if (hover.id === g.id) return;
    clearTimeout(hover.timer);
    hover.id = g.id;
    hover.timer = setTimeout(() => openGroup(g), 600);
  };
  const box = hit.getBoundingClientRect();
  const after = pt.x > box.left + box.width / 2;
  const atEnd = pt.x < box.left + box.width * 0.28 || pt.x > box.right - box.width * 0.28;
  if (payload.kind === "group") {
    // Groups only line up side by side; one never goes inside another.
    if (payload.id === g.id) return null;
    return { el: hit, cls: after ? "drop-after" : "drop-before", drop: () => placeGroup(payload.id, membersOf(g), after) };
  }
  if (payload.kind === "tab" && atEnd && !membersOf(g).some((x) => x.id === payload.id)) {
    // The ends of a group's tab put the tab next to the group, outside it.
    return { el: hit, cls: after ? "drop-after" : "drop-before", drop: () => {
      const tabs = h.state.tabs, t = tabs.find((x) => x.id === payload.id);
      if (!t) return;
      tabs.splice(tabs.indexOf(t), 1);
      const ms = membersOf(g);
      tabs.splice(after ? tabs.indexOf(ms[ms.length - 1]) + 1 : tabs.indexOf(ms[0]), 0, t);
      t.group = null;
      normalize();
      h.renderAll();
    } };
  }
  if (payload.kind === "tab") {
    const t = h.state.tabs.find((x) => x.id === payload.id);
    if (!t || t.group === g.id) return { el: hit, cls: "drop-into", label: `「${g.name}」を開く`, hover: open, drop: () => openGroup(g) };
    // Joining shows the result: the group ringed in its colour, one more in its count.
    const count = hit.querySelector(".gcount");
    return { el: hit, cls: "join-group", key: "join:" + g.id, hover: open,
      enter: () => { if (count) { count.dataset.was = count.textContent; count.textContent = String(+count.textContent + 1); } },
      leave: () => { if (count?.dataset.was) { count.textContent = count.dataset.was; delete count.dataset.was; } },
      drop: () => { clearTimeout(hover.timer); joinGroup(t, g); h.renderAll(); } };
  }
  if (payload.kind === "files") return { el: hit, cls: "drop-into", label: `「${g.name}」を開く`, hover: open, drop: () => openGroup(g) };
  return null;
}

/** Move a whole group's tabs before or after `target` (a tab or another group's tabs). */
export function placeGroup(id, target, after) {
  const g = groups().find((x) => x.id === id);
  if (!g) return;
  const tabs = h.state.tabs;
  const ms = membersOf(g);
  const rest = tabs.filter((t) => !ms.includes(t));
  const anchor = after ? target[target.length - 1] : target[0];
  let at = rest.indexOf(anchor);
  if (at < 0) return;
  if (after) at++;
  tabs.splice(0, tabs.length, ...rest.slice(0, at), ...ms, ...rest.slice(at));
  normalize();
  h.renderAll();
}

/** Saved groups are reordered by dragging them in the sidebar. */
export function savedDrop(pt, payload) {
  if (payload.kind !== "saved") return null;
  const hit = document.elementFromPoint(pt.x, pt.y)?.closest(".saved-group");
  if (!hit || hit.dataset.saved === payload.id) return null;
  const r = hit.getBoundingClientRect();
  const after = pt.y > r.top + r.height / 2;
  return { el: hit, cls: after ? "drop-after-v" : "drop-before-v", drop: () => {
    const list = savedList();
    const from = list.findIndex((x) => x.id === payload.id);
    if (from < 0) return;
    const [m] = list.splice(from, 1);
    const to = list.findIndex((x) => x.id === hit.dataset.saved) + (after ? 1 : 0);
    list.splice(to, 0, m);
    saveSettings();
    renderSaved();
  } };
}

/** Keep group membership when tabs are reordered: a tab dropped next to a group's tab joins it. */
export function afterReorder(moving, neighbour) {
  moving.group = neighbour?.group ?? null;
  normalize();
}

/** Folders dropped on the board's empty part are pinned there as cards. */
export function boardDrop(pt, payload) {
  if (payload.kind !== "files") return null;
  const g = boardGroup();
  const hit = document.elementFromPoint(pt.x, pt.y);
  if (!g || !(hit?.classList.contains("board-scroll") || hit?.classList.contains("board-canvas"))) return null;
  return { el: scroller(), cls: "drop-into", label: "札で貼る", drop: () => {
    const b = scroller().getBoundingClientRect();
    const kindOf = (p) => (payload.dirs ? (payload.dirs.includes(p) ? "dir" : "file") : null);
    payload.paths.forEach((p, i) => pinCard(g, p, { x: pt.x - b.left + scroller().scrollLeft, y: pt.y - b.top + scroller().scrollTop + i * (44 + GAP) }, kindOf(p)));
  } };
}

// ---------- saved groups ----------
// A saved group keeps its folders (in order), how it is shown, the board
// layout, the locks and the cards. Opening it never changes the saved copy;
// only "上書き保存" does. Removing it from the list touches no folder.

const savedList = () => (settings.savedGroups ??= []);

function snapshotOf(g, id, name) {
  const tabs = membersOf(g).map((t) => ({ path: t.path, locked: !!t.locked, rect: g.layout["t" + t.id] ?? null, look: t.look ?? null }));
  const cards = g.cards.map((c) => ({ path: c.path, kind: c.kind, locked: !!c.locked, rect: g.layout[c.id] ?? null }));
  return { id, name, color: g.color, mode: g.mode, overlap: g.overlap, tabs, cards, at: Date.now() };
}

/** Saves at once under the group's name (numbered if taken); the name can be typed over right away. */
function saveGroup(g) {
  const name = freshName(g.name, savedList().map((x) => x.name));
  const id = uid();
  g.name = name;
  g.savedId = id;
  settings.savedGroupsCollapsed = false;
  savedList().push(snapshotOf(g, id, name));
  saveSettings();
  h.renderAll();
  toast(`「${name}」を保存した`);
  renameSavedInPlace(id);
}
function renameSavedInPlace(id) {
  const row = document.querySelector(`#saved-groups .saved-group[data-saved="${id}"] .place-name`);
  editInPlace(row, row?.textContent ?? "", (name) => renameSaved(savedList().find((x) => x.id === id), name), savedCaughtUp);
}
const savedCaughtUp = () => setTimeout(() => { if (savedLater) renderSaved(); }, 0);

/** Whether an open saved group differs from what was saved (tabs, cards, layout, look). */
function unsaved(g) {
  const s = savedList().find((x) => x.id === g.savedId);
  if (!s) return false;
  const key = (x) => JSON.stringify([x.color, x.mode, !!x.overlap, x.tabs.map((t) => [t.path, !!t.locked, t.rect && [t.rect.x, t.rect.y, t.rect.w, t.rect.h]]), (x.cards ?? []).map((c) => [c.path, c.rect && [c.rect.x, c.rect.y, c.rect.w, c.rect.h]])]);
  return key(s) !== key(snapshotOf(g));
}

/** 「新規グループを作成」: a group with the current tab, saved at once, named in place. */
function createSavedGroup() {
  let t = h.tab();
  if (!t) return;
  // A tab already in a group stays there; the new group gets a copy of it.
  if (groupOf(t)) t = h.newTab(t.path, false);
  const used = new Set([...savedList().map((x) => x.name), ...groups().map((x) => x.name)]);
  let n = 1;
  while (used.has(`グループ ${n}`)) n++;
  const g = newGroup([t], `グループ ${n}`);
  const id = uid();
  g.savedId = id;
  settings.savedGroupsCollapsed = false;
  savedList().push(snapshotOf(g, id, g.name));
  saveSettings();
  h.activate(t.id);
  h.renderAll();
  renameSavedInPlace(id);
}

function overwrite(g) {
  const list = savedList();
  const i = list.findIndex((x) => x.id === g.savedId);
  if (i < 0) return saveGroup(g);
  list[i] = snapshotOf(g, g.savedId, list[i].name);
  saveSettings();
  toast(`「${list[i].name}」を上書きした`);
}

/** Open a saved group; when it is already open, go to it. */
export function openSaved(s) {
  const open = groups().find((g) => g.savedId === s.id);
  if (open) return openGroup(open);
  openSnapshot(s, s.id);
}

/**
 * Open a sidebar category as a group: one tab per folder (a file opens its
 * folder; the same folder only once). Opening the same category again
 * switches to the group that is still open. The category itself is not
 * changed by what happens to the group.
 */
export function openAsGroup(key, name, paths) {
  const open = groups().find((g) => g.fromCat === key && membersOf(g).length);
  if (open) return openGroup(open);
  const tabs = [...new Set(paths)].map((path) => ({ path }));
  const g = openSnapshot({ name, tabs }, null);
  if (g) g.fromCat = key;
  h.renderAll();
}

/** Make a group from a snapshot (saved, closed or kept over a restart). */
function openSnapshot(s, savedId, activate = true) {
  if (!s.tabs.length) return null;
  const made = s.tabs.map((x) => { const t = h.newTab(x.path, false); t.locked = !!x.locked; if (x.look) t.look = x.look; return t; });
  const g = newGroup(made, s.name);
  Object.assign(g, { color: s.color ?? g.color, mode: s.mode ?? "tabs", overlap: !!s.overlap, savedId });
  s.tabs.forEach((x, i) => { if (x.rect) g.layout["t" + made[i].id] = { ...x.rect, z: g.z++ }; });
  for (const c of s.cards ?? []) {
    const id = "c" + uid();
    g.cards.push({ id, path: c.path, ...(c.kind ? { kind: c.kind } : {}), ...(c.locked ? { locked: true } : {}) });
    g.layout[id] = { ...(c.rect ?? { x: GAP, y: GAP, w: 170, h: 44 }), z: g.z++ };
  }
  if (activate) h.activate(made[0].id);
  return g;
}

// ---------- kept over a restart ----------
// The window that opened alone keeps its open groups in the settings and opens them
// again on the next start (other windows' groups end with the window).

let lastKept = null;
let restoring = false;
export function keepOpenGroups() {
  if (!h?.isFirstWindow() || restoring) return;
  const now = JSON.stringify(groups().map((g) => ({ ...snapshotOf(g, g.savedId, g.name), at: 0 })));
  if (now === lastKept) return;
  lastKept = now;
  settings.openGroups = JSON.parse(now);
  saveSettings();
}

export function restoreOpenGroups() {
  if (!h.isFirstWindow()) return;
  const list = settings.openGroups ?? [];
  lastKept = JSON.stringify(list);
  restoring = true;
  try { for (const s of list) openSnapshot(s, s.id ?? null, false); } finally { restoring = false; }
}

/** The list in the sidebar. */
let savedLater = false;
export function renderSaved() {
  // Not while a name is typed there (that would drop the text).
  if ($("saved-groups")?.querySelector("input.inline-edit")) { savedLater = true; return; }
  savedLater = false;
  const box = $("saved-groups");
  if (!box) return;
  const list = savedList();
  box.hidden = false;
  const openIds = new Set(groups().map((g) => g.savedId).filter(Boolean));
  const folded = !!settings.savedGroupsCollapsed;
  const head = el("div", { class: "category-head saved-head" }, el("span", { class: "twisty" }, uiIcon(folded ? "right" : "down", "ti tw")), el("span", {}, "保存したグループ"));
  head.onclick = () => { settings.savedGroupsCollapsed = !folded; saveSettings(); renderSaved(); };
  box.replaceChildren(head, ...(folded ? [] : list.flatMap((s) => {
    const name = el("span", { class: "place-name" }, s.name);
    const tw = el("span", { class: "twisty sub" }, uiIcon(s.open ? "down" : "right", "ti tw"));
    const b = el("button", { class: "place saved-group" + (openIds.has(s.id) ? " open" : ""), dataset: { saved: s.id }, style: `--g:${s.color ?? COLORS[0]}`, title: s.tabs.map((x) => x.path).join("\n") },
      tw, uiIcon(s.mode === "board" ? "board" : "tabs"), name, el("span", { class: "gcount" }, String(s.tabs.length + (s.cards?.length ?? 0))));
    tw.onclick = (ev) => { ev.stopPropagation(); s.open = !s.open; saveSettings(); renderSaved(); };
    b.onclick = (ev) => {
      if (ev.detail === 2) return renameSavedInPlace(s.id);
      openSaved(s);
    };
    b.oncontextmenu = (ev) => { ev.preventDefault(); savedMenu(ev, s); };
    b.onpointerdown = (ev) => { if (ev.detail < 2 && !ev.target.closest(".twisty")) beginDrag(ev, { kind: "saved", id: s.id, label: `グループ「${s.name}」`, icons: [uiIcon("tabs")] }); };
    if (!s.open) return [b];
    // Unfolded: the folders it holds, like the entries of a category.
    return [b, ...s.tabs.map((x) => {
      const f = el("button", { class: "place saved-item", title: x.path }, folderIcon(), " ", el("span", { class: "place-name" }, h.baseName(x.path) || x.path));
      f.onclick = () => h.navigate(x.path);
      f.onauxclick = (ev) => { if (ev.button === 1) h.newTab(x.path, false); };
      return f;
    }), ...(s.cards ?? []).map((c) => {
      const isFile = cardKind(c) === "file";
      const f = el("button", { class: "place saved-item", title: c.path }, isFile ? iconFor({ kind: "file", name: h.baseName(c.path) }) : folderIcon(), " ", el("span", { class: "place-name" }, h.baseName(c.path) || c.path));
      f.onclick = () => (isFile ? h.openPath(c.path) : h.navigate(c.path));
      return f;
    })];
  })), folded ? null : el("button", { class: "add-row", onclick: createSavedGroup }, uiIcon("plus"), "新規グループを作成"));
}

function renameSaved(s, n) {
  s.name = n;
  for (const g of groups()) if (g.savedId === s.id) g.name = n;
  saveSettings(); h.renderAll();
}

function savedMenu(ev, s) {
  showMenu(ev.clientX, ev.clientY, [
    { label: "開く", action: () => openSaved(s) },
    { label: "名前を変更", action: () => renameSavedInPlace(s.id) },
    "-",
    { label: "一覧から解除", action: () => {
      const list = savedList();
      const i = list.indexOf(s);
      if (i < 0) return;
      list.splice(i, 1);
      for (const g of groups()) if (g.savedId === s.id) g.savedId = null;
      saveSettings(); h.renderAll();
      toast(`「${s.name}」を一覧から解除した`, { label: "元に戻す", run: () => { savedList().splice(i, 0, s); saveSettings(); h.renderAll(); } });
    } },
  ]);
}

/**
 * Files dropped on a panel that is not in use go into its folder (or into
 * the folder row they are dropped on); files dropped on a card go into the
 * card's folder. The panel in use is the normal list and handles its own.
 */
export function panelDrop(pt, payload, mods) {
  if (payload.kind !== "files" || !boardGroup()) return null;
  const hit = document.elementFromPoint(pt.x, pt.y);
  const cardEl = hit?.closest(".card");
  const g = boardGroup();
  let dest = null, target = null;
  if (cardEl) {
    dest = g.cards.find((c) => c.id === cardEl.dataset.key)?.path;
    target = cardEl;
  } else {
    const p = hit?.closest(".panel:not(.active)");
    if (!p) return null;
    const t = h.state.tabs.find((x) => "t" + x.id === p.dataset.key);
    const row = hit.closest(".copy-dir");
    if (row && !payload.paths.includes(row.dataset.path)) { dest = row.dataset.path; target = row; }
    else { dest = t?.path; target = p; }
  }
  if (!dest || payload.paths.every((x) => x === dest)) return null;
  const mode = dropMode(payload.paths, dest, mods);
  return { el: target, cls: "drop-into", label: modeLabel(mode, dest), drop: (m) => h.transfer(payload.paths, dest, dropMode(payload.paths, dest, m)) };
}

// ---------- closed groups come back ----------
const closed = [];

/** Close all tabs of a group (locked ones stay); the notice can bring them back. */
function closeGroup(g) {
  const snap = snapshotOf(g, g.savedId, g.name);
  const tabs = membersOf(g);
  const locked = tabs.filter((t) => t.locked).length;
  if (locked === tabs.length) return toast("ロック中のタブだけなので閉じなかった");
  closed.push(snap);
  if (closed.length > 10) closed.shift();
  for (const t of tabs) if (!t.locked && h.state.tabs.length > 1) h.closeTab(t.id);
  toast(locked ? `「${g.name}」を閉じた（ロック中の ${locked} 個は残した）` : `「${g.name}」を閉じた`, { label: "元に戻す", run: () => reopenClosed(snap) });
}

function reopenClosed(snap) {
  const i = closed.indexOf(snap);
  if (i >= 0) closed.splice(i, 1);
  // Tabs kept by their lock are still open; bring back only the others.
  const open = new Set(h.state.tabs.map((t) => t.path));
  openSnapshot({ ...snap, tabs: snap.tabs.filter((x) => !(x.locked && open.has(x.path))) }, snap.id ?? null);
}

/** The groups closed in this window, newest first (for the tab bar's menu). */
export const closedGroups = () => [...closed].reverse();
export { reopenClosed };
