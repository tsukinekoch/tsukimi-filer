// Sidebar: the person's own categories of folder shortcuts, plus drives.
// Everything can be renamed, removed and reordered by drag and drop.
// Folders can also be dragged in from the file list.

import { $, el, settings, saveSettings, showMenu, ask, uid, baseName, toast } from "./common.js";
import { folderIcon } from "./icons.js";

const MIME_ITEM = "application/x-tsukimi-shortcut";
const MIME_CAT = "application/x-tsukimi-category";
export const MIME_PATHS = "application/x-tsukimi-paths";

let hooks = { navigate: () => {}, openInNewTab: () => {}, currentPath: () => "" };
let drives = [];

export function initSidebar(places, h) {
  hooks = h;
  drives = places.filter((p) => p.kind === "drive");
  if (!Array.isArray(settings.sidebar)) {
    settings.sidebar = [{
      id: uid(), name: "お気に入り", collapsed: false,
      items: places.filter((p) => p.kind === "folder").map((p) => ({ id: uid(), name: p.name, path: p.path })),
    }];
    saveSettings();
  }
  $("add-category").onclick = addCategory;
  renderSidebar();
}

function findItem(id) {
  for (const c of settings.sidebar) {
    const i = c.items.findIndex((x) => x.id === id);
    if (i >= 0) return { cat: c, index: i, item: c.items[i] };
  }
  return null;
}

async function addCategory() {
  const name = await ask("新しいカテゴリの名前", "新しいカテゴリ");
  if (!name) return;
  settings.sidebar.push({ id: uid(), name, collapsed: false, items: [] });
  saveSettings(); renderSidebar();
}

export function addShortcut(path, catId) {
  const cat = settings.sidebar.find((c) => c.id === catId) ?? settings.sidebar[0];
  if (!cat) return;
  if (cat.items.some((x) => x.path === path)) return toast(`「${cat.name}」にはもう入ってる`);
  cat.items.push({ id: uid(), name: baseName(path), path });
  cat.collapsed = false;
  saveSettings(); renderSidebar();
  toast(`「${cat.name}」に追加した`);
}

/** Menu listing categories to add `path` into. */
export function pinMenu(x, y, path) {
  showMenu(x, y, [
    { header: "サイドバーのどこに追加する？" },
    ...settings.sidebar.map((c) => ({ label: c.name, action: () => addShortcut(path, c.id) })),
    "-",
    { label: "新しいカテゴリを作って追加", action: async () => {
      const name = await ask("新しいカテゴリの名前", "新しいカテゴリ");
      if (!name) return;
      const c = { id: uid(), name, collapsed: false, items: [] };
      settings.sidebar.push(c);
      addShortcut(path, c.id);
    } },
  ]);
}

export function renderSidebar() {
  const current = hooks.currentPath();
  $("categories").replaceChildren(...settings.sidebar.map((cat) => {
    const head = el("div", { class: "category-head", draggable: "true" },
      el("span", { class: "twisty" }, cat.collapsed ? "▶" : "▼"), el("span", {}, cat.name));
    head.onclick = () => { cat.collapsed = !cat.collapsed; saveSettings(); renderSidebar(); };
    head.oncontextmenu = (ev) => { ev.preventDefault(); categoryMenu(ev, cat); };
    head.ondragstart = (ev) => ev.dataTransfer.setData(MIME_CAT, cat.id);

    const items = el("div", { class: "items" }, ...cat.items.map((it) => {
      const b = el("button", { class: "place" + (it.path === current ? " active" : ""), title: it.path, draggable: "true" },
        it.name);
      b.onclick = () => hooks.navigate(it.path);
      b.onauxclick = (ev) => { if (ev.button === 1) hooks.openInNewTab(it.path); };
      b.oncontextmenu = (ev) => { ev.preventDefault(); itemMenu(ev, cat, it); };
      b.ondragstart = (ev) => ev.dataTransfer.setData(MIME_ITEM, it.id);
      b.ondragover = (ev) => dragOverItem(ev, b);
      b.ondragleave = () => b.classList.remove("drop-before", "drop-after");
      b.ondrop = (ev) => dropOnItem(ev, b, cat, it);
      return b;
    }));
    if (!cat.items.length) items.append(el("div", { class: "empty" }, "フォルダをここにドラッグ"));

    const box = el("div", { class: "category" + (cat.collapsed ? " collapsed" : "") }, head, items);
    box.ondragover = (ev) => {
      const t = ev.dataTransfer.types;
      if (t.includes(MIME_CAT) || t.includes(MIME_ITEM) || t.includes(MIME_PATHS)) {
        ev.preventDefault();
        box.classList.add(t.includes(MIME_CAT) ? "drop-before" : "drop-into");
      }
    };
    box.ondragleave = (ev) => { if (!box.contains(ev.relatedTarget)) box.classList.remove("drop-before", "drop-into"); };
    box.ondrop = (ev) => dropOnCategory(ev, cat);
    return box;
  }));

  const searches = settings.searches ?? [];
  $("searches").replaceChildren(...(searches.length ? [el("div", { class: "category-head static" }, el("span", { class: "twisty" }, "⌕"), el("span", {}, "保存した検索"))] : []),
    ...searches.map((s) => {
      const b = el("button", { class: "place search", title: `${s.root}\n${s.name}` }, s.name);
      b.onclick = () => hooks.runSearch?.(s);
      b.oncontextmenu = (ev) => {
        ev.preventDefault();
        showMenu(ev.clientX, ev.clientY, [
          { label: "新しいタブで開く", action: () => hooks.runSearch?.(s, true) },
          "-",
          { label: "この検索を消す", action: () => { settings.searches = searches.filter((x) => x !== s); saveSettings(); renderSidebar(); } },
        ]);
      };
      return b;
    }));

  $("drives").replaceChildren(...drives.map((d) => {
    const b = el("button", { class: "place" + (d.path === current ? " active" : ""), title: d.path }, folderIcon(), " ", d.name);
    b.onclick = () => hooks.navigate(d.path);
    b.onauxclick = (ev) => { if (ev.button === 1) hooks.openInNewTab(d.path); };
    b.oncontextmenu = (ev) => { ev.preventDefault(); pinMenu(ev.clientX, ev.clientY, d.path); };
    return b;
  }));
}

function dragOverItem(ev, b) {
  if (!ev.dataTransfer.types.includes(MIME_ITEM) && !ev.dataTransfer.types.includes(MIME_PATHS)) return;
  ev.preventDefault(); ev.stopPropagation();
  const r = b.getBoundingClientRect();
  const after = ev.clientY > r.top + r.height / 2;
  b.classList.toggle("drop-after", after);
  b.classList.toggle("drop-before", !after);
}

function dropOnItem(ev, b, cat, target) {
  ev.preventDefault(); ev.stopPropagation();
  const after = b.classList.contains("drop-after");
  b.classList.remove("drop-before", "drop-after");
  let index = cat.items.indexOf(target) + (after ? 1 : 0);
  const moving = ev.dataTransfer.getData(MIME_ITEM);
  if (moving) {
    const src = findItem(moving);
    if (!src || src.item === target) return;
    src.cat.items.splice(src.index, 1);
    if (src.cat === cat && src.index < index) index--;
    cat.items.splice(index, 0, src.item);
  } else {
    const paths = JSON.parse(ev.dataTransfer.getData(MIME_PATHS) || "[]");
    cat.items.splice(index, 0, ...paths.map((p) => ({ id: uid(), name: baseName(p), path: p })));
  }
  saveSettings(); renderSidebar();
}

function dropOnCategory(ev, cat) {
  ev.preventDefault();
  const movingCat = ev.dataTransfer.getData(MIME_CAT);
  if (movingCat) {
    const from = settings.sidebar.findIndex((c) => c.id === movingCat);
    if (from < 0 || settings.sidebar[from] === cat) return renderSidebar();
    const [c] = settings.sidebar.splice(from, 1);
    settings.sidebar.splice(settings.sidebar.indexOf(cat), 0, c);
  } else if (ev.dataTransfer.getData(MIME_ITEM)) {
    const src = findItem(ev.dataTransfer.getData(MIME_ITEM));
    if (!src) return;
    src.cat.items.splice(src.index, 1);
    cat.items.push(src.item);
  } else {
    const paths = JSON.parse(ev.dataTransfer.getData(MIME_PATHS) || "[]");
    for (const p of paths) if (!cat.items.some((x) => x.path === p)) cat.items.push({ id: uid(), name: baseName(p), path: p });
  }
  cat.collapsed = false;
  saveSettings(); renderSidebar();
}

function categoryMenu(ev, cat) {
  const i = settings.sidebar.indexOf(cat);
  showMenu(ev.clientX, ev.clientY, [
    { label: "今のフォルダをここに追加", action: () => addShortcut(hooks.currentPath(), cat.id) },
    { label: "名前を変更", action: async () => {
      const name = await ask("カテゴリの名前", cat.name);
      if (name) { cat.name = name; saveSettings(); renderSidebar(); }
    } },
    { label: "上へ", disabled: i === 0, action: () => moveCat(i, -1) },
    { label: "下へ", disabled: i === settings.sidebar.length - 1, action: () => moveCat(i, 1) },
    "-",
    { label: "新しいカテゴリ", action: addCategory },
    { label: `カテゴリを削除（中の ${cat.items.length} 件も）`, action: () => {
      settings.sidebar.splice(i, 1); saveSettings(); renderSidebar();
      toast(`「${cat.name}」を削除した（フォルダ自体は消えてない）`);
    } },
  ]);
}

function moveCat(i, d) {
  const [c] = settings.sidebar.splice(i, 1);
  settings.sidebar.splice(i + d, 0, c);
  saveSettings(); renderSidebar();
}

function itemMenu(ev, cat, it) {
  const i = cat.items.indexOf(it);
  showMenu(ev.clientX, ev.clientY, [
    { label: "開く", action: () => hooks.navigate(it.path) },
    { label: "新しいタブで開く", action: () => hooks.openInNewTab(it.path) },
    "-",
    { label: "表示名を変更", action: async () => {
      const name = await ask("サイドバーでの表示名", it.name);
      if (name) { it.name = name; saveSettings(); renderSidebar(); }
    } },
    { label: "上へ", disabled: i === 0, action: () => { cat.items.splice(i, 1); cat.items.splice(i - 1, 0, it); saveSettings(); renderSidebar(); } },
    { label: "下へ", disabled: i === cat.items.length - 1, action: () => { cat.items.splice(i, 1); cat.items.splice(i + 1, 0, it); saveSettings(); renderSidebar(); } },
    { header: "別のカテゴリへ移す" },
    ...settings.sidebar.filter((c) => c !== cat).map((c) => ({ label: "→ " + c.name, action: () => {
      cat.items.splice(i, 1); c.items.push(it); saveSettings(); renderSidebar();
    } })),
    "-",
    { label: "サイドバーから外す", action: () => { cat.items.splice(i, 1); saveSettings(); renderSidebar(); } },
  ]);
}
