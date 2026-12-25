// Sidebar: the person's own categories of folder shortcuts, plus drives.
// Everything can be renamed, removed and reordered by drag and drop.
// Folders can also be dragged in from the file list.

import { $, el, settings, saveSettings, showMenu, uid, baseName, toast, invoke, fmtSize, editInPlace } from "./common.js";
import { folderIcon, iconFor, placeIcon, uiIcon } from "./icons.js";
import { beginDrag, registerDropZone, dropMode, modeLabel, springOpen } from "./dnd.js";
import { freshName } from "./inline-name.js";


let hooks = { navigate: () => {}, openInNewTab: () => {}, currentPath: () => "", transferInto: () => {}, shellVerb: () => {}, openFile: () => {} };
const parentOfPath = (p) => p.replace(/[\\/][^\\/]+[\\/]?$/, "") || p;
let drives = [];
let specials = [];
const spaces = new Map(); // drive path -> { free, total }
// Items in Tsukimi's trash, counted when something changes it (never on a timer).
let trashCount = 0;
async function countTrash() {
  try { trashCount = (await invoke("trash_list")).length; } catch { trashCount = 0; }
  renderSidebar();
}
addEventListener("tsukimi-trash", countTrash);

let defaultFolders = [];
export function initSidebar(places, h) {
  hooks = h;
  defaultFolders = places.filter((p) => p.kind === "folder");
  setPlaces(places);
  countTrash();
  if (!Array.isArray(settings.sidebar)) {
    settings.sidebar = [{
      id: uid(), name: "お気に入り", collapsed: false,
      items: defaultFolders.map((p) => ({ id: uid(), name: p.name, path: p.path })),
    }];
    saveSettings();
  }
  $("add-category").onclick = addCategory;
  // Correct entries that an older version registered with the wrong kind.
  setTimeout(() => fixKinds(allCats().flatMap((c) => c.items).filter((x) => x.kind === "file" || isLnk(x.path))), 1500);
  $("sidebar").addEventListener("contextmenu", sidebarMenu);
  initResize();
  renderSidebar();
}

// The edge between the sidebar and the list can be dragged; double-click
// resets. A small button on the edge (shown on hover) closes the sidebar;
// closed, a thin rail on the left with the same button opens it. Pulling
// the edge past the narrowest width closes it too.
const SB_MIN = 140;
let tempOpen = false; // opened for a drag, closes when the drag ends

function applySidebar() {
  const main = $("main");
  const hidden = !!settings.view.sidebarHidden && !tempOpen;
  main.classList.toggle("sb-hidden", hidden);
  main.style.setProperty("--sw", (hidden ? 14 : settings.view.sidebarW ?? 220) + "px");
  const g = main.querySelector(".sb-grip");
  if (g) { g.title = hidden ? "サイドバーを開く (Ctrl+B)" : "サイドバーを閉じる (Ctrl+B)"; g.setAttribute("aria-label", hidden ? "サイドバーを開く" : "サイドバーを閉じる"); g.firstChild.replaceChildren(uiIcon(hidden ? "right" : "left")); }
  dispatchEvent(new Event("resize"));
}

/** Opens or closes the sidebar (kept for next time). */
export function toggleSidebar(open = !!settings.view.sidebarHidden) {
  // A name being typed there is kept before it goes out of sight.
  if (!open && $("sidebar").contains(document.activeElement)) document.activeElement.blur();
  tempOpen = false;
  settings.view.sidebarHidden = !open;
  saveSettings();
  applySidebar();
}

function initResize() {
  const main = $("main");
  const set = (w) => { settings.view.sidebarW = w; main.style.setProperty("--sw", w + "px"); };
  // The whole edge is one tall button: a press opens or closes, a drag
  // (more than a few pixels) sets the width. The arrow follows the pointer.
  const chev = el("span", { class: "sb-chev" });
  const grip = el("div", { class: "sb-grip", role: "button" }, chev);
  grip.addEventListener("pointermove", (e) => { chev.style.top = (e.clientY - grip.getBoundingClientRect().top) + "px"; });
  main.append(grip);
  applySidebar();
  grip.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    if (settings.view.sidebarHidden) { toggleSidebar(true); return; }
    const startX = ev.clientX, startW = settings.view.sidebarW ?? 220;
    grip.classList.add("on");
    let closing = false, dragged = false;
    const move = (e) => {
      if (!dragged && Math.abs(e.clientX - startX) < 4) return;
      dragged = true;
      const w = Math.round(startW + e.clientX - startX);
      closing = w < SB_MIN - 40;
      main.classList.toggle("sb-closing", closing);
      set(Math.max(SB_MIN, Math.min(Math.round(innerWidth * 0.5), w)));
    };
    const up = () => {
      grip.classList.remove("on");
      main.classList.remove("sb-closing");
      removeEventListener("pointermove", move); removeEventListener("pointerup", up);
      if (!dragged || closing) { set(startW); toggleSidebar(false); return; }
      saveSettings(); dispatchEvent(new Event("resize"));
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  });
  // Files dragged to the closed sidebar's rail: wait a moment and it opens
  // until the drag ends.
  addEventListener("tsukimi-dragend", () => { if (tempOpen) { tempOpen = false; applySidebar(); } });
}

registerDropZone((pt, payload) => {
  if (!settings.view.sidebarHidden || tempOpen || payload.kind !== "files") return null;
  const r = $("main").getBoundingClientRect();
  if (pt.x > r.left + 16 || pt.y < r.top || pt.y > r.bottom) return null;
  const rail = $("main").querySelector(".sb-grip");
  return { el: rail, cls: "drop-into", label: "", hover: () => springOpen("sb-rail", () => { tempOpen = true; applySidebar(); }, 500), drop: () => {} };
});

// Entries without a category ("keep" when a category is deleted). Shown
// above the categories with no heading; hidden while empty.
const LOOSE = "loose";
function loose() {
  settings.sidebarLoose ??= { id: LOOSE, name: "カテゴリなし", collapsed: false, items: [] };
  return settings.sidebarLoose;
}
const allCats = () => (settings.sidebarLoose?.items.length ? [loose(), ...settings.sidebar] : settings.sidebar);
const catById = (id) => (id === LOOSE ? loose() : settings.sidebar.find((c) => c.id === id));

function findItem(id) {
  for (const c of allCats()) {
    const i = c.items.findIndex((x) => x.id === id);
    if (i >= 0) return { cat: c, index: i, item: c.items[i] };
  }
  return null;
}

// Names are typed in place. The sidebar is not redrawn while one is being
// typed (that would drop the text); it catches up when typing ends.
let renderLater = false;
function typingHere() { return !!$("sidebar")?.querySelector("input.inline-edit"); }
const caughtUp = () => setTimeout(() => { if (renderLater && !typingHere()) renderSidebar(); }, 0);

function renameCategory(cat) {
  const span = document.querySelector(`.category-head[data-cat="${cat.id}"] .cat-name`);
  editInPlace(span, cat.name, (n) => { cat.name = n; saveSettings(); renderSidebar(); }, caughtUp);
}
function renameEntry(it) {
  const span = document.querySelector(`[data-item="${it.id}"] .place-name`);
  editInPlace(span, it.name, (n) => { it.name = n; saveSettings(); renderSidebar(); }, caughtUp);
}

/** A new category with a free name, its name ready to type over. */
function newCategory() {
  const c = { id: uid(), name: freshName("新しいカテゴリ", settings.sidebar.map((x) => x.name)), collapsed: false, items: [] };
  settings.sidebar.push(c);
  saveSettings(); renderSidebar();
  return c;
}
function addCategory() { renameCategory(newCategory()); }

export function addShortcut(path, catId, kind = "dir") {
  const cat = settings.sidebar.find((c) => c.id === catId) ?? settings.sidebar[0];
  if (!cat) return;
  if (cat.items.some((x) => x.path === path)) return toast(`「${cat.name}」にはもう入ってる`);
  cat.items.push({ id: uid(), name: baseName(path), path, ...(kind === "file" ? { kind } : {}) });
  cat.collapsed = false;
  saveSettings(); renderSidebar();
  toast(`「${cat.name}」に追加した`);
}

/** Menu listing categories to add `path` into. */
export function pinMenu(x, y, path, kind = "dir") {
  showMenu(x, y, [{ header: "サイドバーのどこに追加する？" }, ...pinItems(path, kind)]);
}

/** Where in the sidebar to put `path`: one item per category, and a new one. */
export function pinItems(path, kind = "dir") {
  return [

    ...settings.sidebar.map((c) => ({ label: c.name, action: () => addShortcut(path, c.id, kind) })),
    "-",
    { label: "新しいカテゴリを作って追加", action: () => {
      const c = newCategory();
      addShortcut(path, c.id, kind);
      renameCategory(c);
    } },
  ];
}

/** An item as an entry, for its icon. */
const itemEntry = (it) => ({ kind: it.kind === "file" ? "file" : "dir", name: it.name });
async function openItem(it) {
  // Entries saved as files by older versions may really be folders.
  if (it.kind === "file" || isLnk(it.path)) await fixKinds([it]);
  if (it.kind === "file") hooks.openFile(it.path); else hooks.navigate(it.path);
}

/** New list of drives (a USB stick plugged in or taken out). */
export function setPlaces(places) {
  const key = (xs) => xs.map((d) => d.path + d.name).join("|");
  const next = places.filter((p) => p.kind === "drive");
  const changed = key(next) !== key(drives);
  drives = next;
  specials = places.filter((p) => p.kind === "recent" || p.kind === "network");
  if (changed) { refreshSpaces(); if (settings.sidebar) renderSidebar(); }
}

async function refreshSpaces() {
  await Promise.all(drives.filter((d) => d.drive_type !== "cdrom").map(async (d) => {
    const s = await invoke("drive_space", { path: d.path }).catch(() => null);
    if (s) spaces.set(d.path, s); else spaces.delete(d.path);
  }));
  renderSidebar();
}
setInterval(() => { if (!document.hidden && document.hasFocus()) refreshSpaces(); }, 30000);
addEventListener("focus", () => refreshSpaces());

const glyph = (kind) => placeIcon(kind);

function driveMenu(ev, d) {
  const items = [
    { label: "新しいタブで開く", action: () => hooks.openInNewTab(d.path) },
    { label: "サイドバーに追加", sub: () => pinItems(d.path) },
  ];
  if (d.drive_type === "removable" || d.drive_type === "cdrom") items.push("-", { label: "取り出す", action: () => hooks.shellVerb(d.path, "eject") });
  if (d.drive_type === "network") items.push("-", { label: "切断", action: async () => {
    try { await invoke("disconnect_drive", { path: d.path }); toast(`${d.name} を切断した`); setPlaces(await invoke("places")); }
    catch (e) { toast("切断できなかった: " + e); }
  } });
  items.push("-", { label: "プロパティ", action: () => hooks.shellVerb(d.path, "properties") });
  showMenu(ev.clientX, ev.clientY, items);
}

export async function mapNetworkDrive() {
  if (await invoke("map_drive")) setPlaces(await invoke("places"));
}

function networkMenu(ev, p) {
  showMenu(ev.clientX, ev.clientY, [
    { label: "新しいタブで開く", action: () => hooks.openInNewTab(p.path) },
    "-",
    { label: "ネットワークドライブの割り当て…", action: mapNetworkDrive },
  ]);
}

export function renderSidebar() {
  if (typingHere()) { renderLater = true; return; }
  renderLater = false;
  queueMicrotask(() => hooks.sidebarChanged?.());
  const current = hooks.currentPath();
  $("categories").replaceChildren(...allCats().map((cat) => {
    const isLoose = cat.id === LOOSE;
    const asGroup = cat.items.length ? el("button", { class: "cat-group", title: "グループとして開く", "aria-label": "グループとして開く" }, uiIcon("tabs")) : null;
    const head = isLoose ? null : el("div", { class: "category-head", dataset: { cat: cat.id } },
      el("span", { class: "twisty" }, uiIcon(cat.collapsed ? "right" : "down", "ti tw")), el("span", { class: "cat-name" }, cat.name), asGroup);
    if (asGroup) {
      asGroup.onclick = (ev) => { ev.stopPropagation(); hooks.openAsGroup("cat:" + cat.id, cat.name, cat.items.map((it) => (it.kind === "file" ? parentOfPath(it.path) : it.path))); };
      asGroup.onpointerdown = (ev) => ev.stopPropagation();
    }
    if (head) {
      head.onclick = (ev) => {
        // A double click renames; undo the fold the first click made.
        if (ev.detail === 2) {
          cat.collapsed = !cat.collapsed; saveSettings(); renderSidebar();
          const span = document.querySelector(`.category-head[data-cat="${cat.id}"] .cat-name`);
          return renameCategory(cat);
        }
        cat.collapsed = !cat.collapsed; saveSettings(); renderSidebar();
      };
      head.oncontextmenu = (ev) => { ev.preventDefault(); categoryMenu(ev, cat); };
      head.onpointerdown = (ev) => beginDrag(ev, { kind: "category", id: cat.id, label: cat.name });
    }

    const items = el("div", { class: "items", dataset: isLoose ? { cat: cat.id } : {} }, ...cat.items.map((it) => {
      const b = el("button", { class: "place" + (it.path === current ? " active" : ""), title: it.path, dataset: { item: it.id } },
        iconFor(itemEntry(it)), " ", el("span", { class: "place-name" }, it.name));
      b.onclick = () => openItem(it);
      b.onauxclick = (ev) => { if (ev.button === 1) hooks.openInNewTab(it.kind === "file" ? parentOfPath(it.path) : it.path); };
      b.oncontextmenu = (ev) => { ev.preventDefault(); itemMenu(ev, cat, it); };
      b.onpointerdown = (ev) => beginDrag(ev, { kind: "shortcut", id: it.id, label: it.name, icons: [iconFor(itemEntry(it))] });
      return b;
    }));
    if (!cat.items.length) items.append(el("div", { class: "empty" }, "フォルダをここにドラッグ"));

    return el("div", { class: "category" + (isLoose ? " loose" : "") + (cat.collapsed && !isLoose ? " collapsed" : ""), dataset: { cat: cat.id } }, head, items);
  }));

  const special = (p) => {
    const b = el("button", { class: "place" + (p.path === current ? " active" : "") }, glyph(p.kind), " ", p.name);
    b.onclick = () => hooks.navigate(p.path);
    b.onauxclick = (ev) => { if (ev.button === 1) hooks.openInNewTab(p.path); };
    b.oncontextmenu = (ev) => { ev.preventDefault(); if (p.kind === "network") networkMenu(ev, p); else showMenu(ev.clientX, ev.clientY, [{ label: "新しいタブで開く", action: () => hooks.openInNewTab(p.path) }]); };
    return b;
  };
  $("drives").replaceChildren(
    ...specials.filter((p) => p.kind === "recent").map(special),
    ...drives.map((d) => {
      const sp = spaces.get(d.path);
      const used = sp && sp.total ? 1 - sp.free / sp.total : null;
      const b = el("button", { class: "place drive" + (d.path === current ? " active" : ""),
        title: sp ? `${d.path}\n空き ${fmtSize(sp.free)} / ${fmtSize(sp.total)}` : d.path, dataset: { drive: d.path } },
        el("span", { class: "drive-line" }, d.drive_type ? glyph(d.drive_type) : folderIcon(), " ", el("span", { class: "drive-name" }, d.name)),
        used == null ? null : el("span", { class: "space" + (used > 0.9 ? " full" : "") },
          el("i", { style: `width:${Math.round(used * 100)}%` })),
        used == null ? null : el("span", { class: "space-text" }, `空き ${fmtSize(sp.free)}`));
      b.onclick = () => hooks.navigate(d.path);
      b.onauxclick = (ev) => { if (ev.button === 1) hooks.openInNewTab(d.path); };
      b.oncontextmenu = (ev) => { ev.preventDefault(); driveMenu(ev, d); };
      return b;
    }),
    ...specials.filter((p) => p.kind === "network").map(special),
    ...trashPlaces());
}

// The trash is always in view, under the network. Where Delete sends things
// to Windows' recycle bin, that is shown too (and Tsukimi's while it still
// holds something), so where things went and where to find them agree.
function trashPlaces() {
  const recycle = settings.delete?.target === "recycle" && navigator.userAgent.includes("Windows");
  const out = [];
  if (!recycle || trashCount) {
    const b = el("button", { class: "place trash-place", dataset: { trash: "tsukimi" } },
      el("span", { class: "drive-line" }, glyph("trash"), " ", el("span", { class: "drive-name" }, "ゴミ箱")),
      trashCount ? el("span", { class: "count" }, String(trashCount)) : null);
    b.onclick = () => hooks.openTrash?.();
    out.push(b);
  }
  if (recycle) {
    const b = el("button", { class: "place trash-place", dataset: { trash: "recycle" } },
      el("span", { class: "drive-line" }, glyph("trash"), " ", el("span", { class: "drive-name" }, "Windows のごみ箱")));
    b.onclick = () => invoke("open_path", { path: "shell:RecycleBinFolder" }).catch((e) => toast("開けなかった: " + e));
    out.push(b);
  }
  return out;
}

// ---------- drag and drop ----------
function moveItem(src, cat, index) {
  src.cat.items.splice(src.index, 1);
  if (src.cat === cat && src.index < index) index--;
  cat.items.splice(index, 0, src.item);
}

// `dirs` lists which paths are folders; null when the paths came from
// another app and nothing is known yet (they are checked right after).
function addPaths(cat, paths, index = cat.items.length, dirs = null) {
  const fresh = paths.filter((p) => !cat.items.some((x) => x.path === p));
  const added = fresh.map((p) => ({ id: uid(), name: baseName(p), path: p, ...(dirs && !dirs.includes(p) ? { kind: "file" } : {}) }));
  cat.items.splice(index, 0, ...added);
  cat.collapsed = false;
  if (!dirs) fixKinds(added);
}

const isLnk = (p) => /\.lnk$/i.test(p);

/**
 * Look at what entries really are: a folder registered as a file (or the
 * other way round) is corrected, and a shortcut to a folder becomes that
 * folder. Paths that are gone or do not answer are left as they are.
 */
async function fixKinds(items) {
  if (!items.length) return false;
  const kinds = await invoke("path_kinds", { paths: items.map((x) => x.path) }).catch(() => null);
  if (!kinds) return false;
  let changed = false;
  items.forEach((it, i) => {
    const k = kinds[i];
    if (!k?.kind) return;
    if (k.target && it.path !== k.target) {
      it.path = k.target;
      if (isLnk(it.name)) it.name = it.name.replace(/\.lnk$/i, "");
      changed = true;
    }
    const want = k.kind === "file" ? "file" : undefined;
    if (it.kind !== want) { if (want) it.kind = want; else delete it.kind; changed = true; }
  });
  if (changed) { saveSettings(); renderSidebar(); }
  return changed;
}

const done = () => { saveSettings(); renderSidebar(); };

registerDropZone((pt, payload, mods) => {
  const hit = document.elementFromPoint(pt.x, pt.y);
  if (!hit?.closest("#sidebar")) return null;

  // The trash: files dropped on it are deleted (as the Delete key would).
  const bin = hit.closest("[data-trash]");
  if (bin && payload.kind === "files") return { el: bin, cls: "drop-into", label: "ゴミ箱へ", drop: () => hooks.deletePaths?.(payload.paths) };

  // A drive: files go into it.
  const drive = hit.closest("[data-drive]");
  if (drive && payload.kind === "files") {
    const dest = drive.dataset.drive;
    const mode = dropMode(payload.paths, dest, mods);
    return { el: drive, cls: "drop-into", label: modeLabel(mode, dest), hover: () => springOpen("sb:" + dest, () => hooks.navigate(dest)), drop: (m) => hooks.transferInto(payload.paths, dest, dropMode(payload.paths, dest, m)) };
  }

  const itemEl = hit.closest("[data-item]");
  const catEl = hit.closest("[data-cat]");
  const cat = catEl && catById(catEl.dataset.cat);
  if (!cat) return null;

  if (payload.kind === "category") {
    const box = catEl.closest(".category");
    if (payload.id === cat.id || cat.id === LOOSE) return null;
    return { el: box, cls: "drop-before", label: "ここへ並べ替え", drop: () => {
      const from = settings.sidebar.findIndex((c) => c.id === payload.id);
      const [c] = settings.sidebar.splice(from, 1);
      settings.sidebar.splice(settings.sidebar.indexOf(cat), 0, c);
      done();
    } };
  }

  if (itemEl) {
    const it = findItem(itemEl.dataset.item);
    const r = itemEl.getBoundingClientRect();
    const after = pt.y > r.top + r.height / 2;
    const index = it.index + (after ? 1 : 0);
    if (payload.kind === "shortcut") {
      if (payload.id === it.item.id) return null;
      return { el: itemEl, cls: after ? "drop-after" : "drop-before", label: "ここへ並べ替え", drop: () => {
        moveItem(findItem(payload.id), cat, index); done();
      } };
    }
    if (payload.kind === "files") {
      // Onto a shortcut: put the files into that folder.
      const dest = it.item.path;
      const mode = dropMode(payload.paths, dest, mods);
      if (it.item.kind === "file") return null;
      return { el: itemEl, cls: "drop-into", label: modeLabel(mode, dest), hover: () => springOpen("sb:" + dest, () => hooks.navigate(dest)), drop: (m) => hooks.transferInto(payload.paths, dest, dropMode(payload.paths, dest, m)) };
    }
    return null;
  }

  // On the category itself (header or empty space).
  const box = catEl.closest(".category");
  if (payload.kind === "shortcut") {
    return { el: box, cls: "drop-into", label: `「${cat.name}」へ`, drop: () => { moveItem(findItem(payload.id), cat, cat.items.length); done(); } };
  }
  if (payload.kind === "files" && payload.paths?.length) {
    return { el: box, cls: "drop-into", label: `「${cat.name}」に登録`, drop: () => { addPaths(cat, payload.paths, cat.items.length, payload.dirs ?? null); done(); } };
  }
  return null;
});

function categoryMenu(ev, cat) {
  const i = settings.sidebar.indexOf(cat);
  showMenu(ev.clientX, ev.clientY, [
    { label: "今のフォルダをここに追加", action: () => addShortcut(hooks.currentPath(), cat.id) },
    { label: "名前を変更", action: () => renameCategory(cat) },
    { label: "上へ", disabled: i === 0, action: () => moveCat(i, -1) },
    { label: "下へ", disabled: i === settings.sidebar.length - 1, action: () => moveCat(i, 1) },
    "-",
    { label: "新しいカテゴリ", action: addCategory },
    ...deleteCategoryItems(cat),
  ]);
}

// Anything that takes entries off the sidebar can be taken back from the
// notice that follows.
function snapshot() {
  return JSON.stringify({ sidebar: settings.sidebar, loose: settings.sidebarLoose ?? null });
}
function undoable(text, before) {
  saveSettings(); renderSidebar();
  toast(text, { label: "元に戻す", run: () => {
    const s = JSON.parse(before);
    settings.sidebar = s.sidebar; settings.sidebarLoose = s.loose;
    saveSettings(); renderSidebar();
  } });
}

/** Put back the starting folders (Home, Desktop, …) that are missing. */
function restoreDefaults() {
  const before = snapshot();
  const have = new Set(allCats().flatMap((c) => c.items.map((x) => x.path)));
  const missing = defaultFolders.filter((p) => !have.has(p.path));
  if (!missing.length) return toast("初期のフォルダはもう全部ある");
  let cat = settings.sidebar.find((c) => c.name === "お気に入り");
  if (!cat) { cat = { id: uid(), name: "お気に入り", collapsed: false, items: [] }; settings.sidebar.unshift(cat); }
  cat.items.push(...missing.map((p) => ({ id: uid(), name: p.name, path: p.path })));
  cat.collapsed = false;
  undoable(`${missing.length} 個を「お気に入り」に戻した`, before);
}

/** Right-click on the empty part of the sidebar. */
function sidebarMenu(ev) {
  if (ev.target.closest(".place, .category-head, #drives")) return;
  ev.preventDefault();
  showMenu(ev.clientX, ev.clientY, [
    { label: "新しいカテゴリ", action: addCategory },
    { label: "初期のお気に入りを戻す", action: restoreDefaults },
    { label: "前のサイドバーに戻す…", action: () => backupMenu(ev) },
  ]);
}

/** The sidebar as it was before earlier changes (kept by the app on each save). */
async function backupMenu(ev) {
  let list = [];
  try { list = await invoke("sidebar_backups"); } catch (e) { return toast("前のサイドバーを読めなかった: " + e); }
  const now = snapshot();
  const seen = new Set([now]);
  const pick = [];
  for (const b of list) {
    const key = JSON.stringify({ sidebar: b.sidebar ?? null, loose: b.sidebarLoose ?? null });
    if (!Array.isArray(b.sidebar) || seen.has(key)) continue;
    seen.add(key);
    pick.push(b);
    if (pick.length >= 12) break;
  }
  if (!pick.length) return toast("戻せる前のサイドバーはない");
  const two = (n) => String(n).padStart(2, "0");
  showMenu(ev.clientX, ev.clientY, pick.map((b) => {
    const d = new Date(b.at_ms);
    const count = b.sidebar.reduce((n, c) => n + (c.items?.length ?? 0), 0) + (b.sidebarLoose?.items?.length ?? 0);
    return { label: `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}（カテゴリ ${b.sidebar.length} 個・登録 ${count} 個）`, action: () => {
      const before = snapshot();
      settings.sidebar = b.sidebar; settings.sidebarLoose = b.sidebarLoose ?? null;
      undoable(`${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())} のサイドバーに戻した`, before);
    } };
  }));
}

// Deleting a category only removes the sidebar entries, never files.
// "Keep" moves its entries into the category next to it.
function deleteCategoryItems(cat) {
  const n = cat.items.length;
  const remove = (keep) => {
    const before = snapshot();
    const i = settings.sidebar.findIndex((c) => c.id === cat.id);
    if (i < 0) return;
    const target = settings.sidebar[i];
    if (keep) {
      const to = loose();
      to.items.push(...target.items.filter((x) => !to.items.some((y) => y.path === x.path)));
    }
    settings.sidebar.splice(i, 1);
    undoable(keep ? `「${cat.name}」を解除した（${target.items.length} 件は残した）` : `「${cat.name}」を解除した`, before);
  };
  if (!n) return [{ label: "カテゴリを解除", action: () => remove(false) }];
  return [
    { label: `カテゴリを解除（${n} 件の登録も解除）`, action: () => remove(false) },
    { label: `カテゴリを解除（${n} 件の登録は維持）`, action: () => remove(true) },
  ];
}

function moveCat(i, d) {
  const [c] = settings.sidebar.splice(i, 1);
  settings.sidebar.splice(i + d, 0, c);
  saveSettings(); renderSidebar();
}

function itemMenu(ev, cat, it) {
  const i = cat.items.indexOf(it);
  showMenu(ev.clientX, ev.clientY, [
    { label: "開く", action: () => openItem(it) },
    it.kind === "file"
      ? { label: "場所を開く", action: () => hooks.openInNewTab(parentOfPath(it.path)) }
      : { label: "新しいタブで開く", action: () => hooks.openInNewTab(it.path) },
    "-",
    { label: "表示名を変更", action: () => renameEntry(it) },
    { label: "上へ", disabled: i === 0, action: () => { cat.items.splice(i, 1); cat.items.splice(i - 1, 0, it); saveSettings(); renderSidebar(); } },
    { label: "下へ", disabled: i === cat.items.length - 1, action: () => { cat.items.splice(i, 1); cat.items.splice(i + 1, 0, it); saveSettings(); renderSidebar(); } },
    { header: "別のカテゴリへ移す" },
    ...allCats().concat(cat.id !== LOOSE && !settings.sidebarLoose?.items.length ? [loose()] : []).filter((c) => c !== cat).map((c) => ({ label: "→ " + c.name, action: () => {
      cat.items.splice(i, 1); c.items.push(it); saveSettings(); renderSidebar();
    } })),
    "-",
    { label: "登録を解除", action: () => {
      const f = findItem(it.id);
      if (!f) return;
      const before = snapshot();
      f.cat.items.splice(f.index, 1);
      undoable(`「${it.name}」の登録を解除した`, before);
    } },
  ]);
}
