// Folder templates: save the folders inside a folder (not the files) as a
// template, and make a new folder with the same insides in one step
// (one Ctrl+Z takes it all back).

import { invoke, settings, saveSettings, ask, toast, join, baseName, uid } from "./common.js";

const MAX_DEPTH = 4;
const MAX_DIRS = 300;

/** Menu items for the background menu: make from a template, and tidy them. */
export function templateMenuItems(dir, after, x, y, showMenu) {
  const list = settings.templates ?? [];
  if (!list.length) return [];
  return [
    { header: "型から新しいフォルダ" },
    ...list.map((tpl) => ({ label: `　${tpl.name}`, key: `${tpl.dirs.length} 個`, action: () => makeFrom(dir, tpl, after) })),
    { label: "　型を消す…", action: () => showMenu(x, y, list.map((tpl) => ({
      label: tpl.name,
      action: () => { settings.templates = list.filter((t) => t !== tpl); saveSettings(); toast(`型「${tpl.name}」を消した`); },
    }))) },
  ];
}

async function makeFrom(dir, tpl, after) {
  const name = await ask(`「${tpl.name}」の形で作るフォルダの名前`, tpl.name);
  if (!name) return;
  const base = join(dir, name);
  try {
    await invoke("mkdir_tree", { base, inner: tpl.dirs });
    toast(`「${name}」を作った（中に ${tpl.dirs.length} 個、Ctrl+Z でまとめて戻せる）`);
    after(base);
  } catch (e) {
    toast("作れなかった（何も作ってない）: " + e);
  }
}

/** Read the folders inside `path` (breadth first, limited) as relative paths. */
export async function folderShape(path, list = (p) => invoke("list_dir", { path: p })) {
  const out = [];
  let level = [["", path]];
  for (let depth = 0; depth < MAX_DEPTH && level.length; depth++) {
    const next = [];
    for (const [rel, abs] of level) {
      let entries;
      try { entries = await list(abs); } catch { continue; }
      for (const e of entries) {
        if (e.kind !== "dir") continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        out.push(r);
        if (out.length >= MAX_DIRS) return { dirs: out, cut: true };
        next.push([r, e.path]);
      }
    }
    level = next;
  }
  return { dirs: out.sort((a, b) => a.localeCompare(b, "ja", { numeric: true })), cut: level.length > 0 };
}

export async function saveAsTemplate(path) {
  const { dirs, cut } = await folderShape(path);
  if (!dirs.length) return toast("中にフォルダがないので型にできない");
  const name = await ask(`型の名前（中のフォルダ ${dirs.length} 個${cut ? "、深い所は省いた" : ""}）`, baseName(path));
  if (!name) return;
  const list = (settings.templates ?? []).filter((t) => t.name !== name);
  settings.templates = [...list, { id: uid(), name, dirs }];
  saveSettings();
  toast(`型「${name}」を保存した。何もない所を右クリックで使える`);
}
