// History (undo / redo of any past change) and the contents of Tsukimi's
// trash, each in a dialog of its own.

import { $, el, invoke, toast, fmtSize, settings, saveSettings } from "./common.js";
import { isDenied, retryElevated } from "./elevate.js";
import { uiIcon } from "./icons.js";

const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p);
const dirOf = (p) => { const s = String(p); const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")); return i > 0 ? s.slice(0, i) : s; };
const when = (ms) => new Date(ms).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const many = (items, f) => (items.length === 1 ? `「${f(items[0])}」` : `${items.length} 個`);

/** One line in words for a journal op. */
export function describe(op) {
  switch (op.type) {
    case "mkdir": return `フォルダ「${base(op.path)}」を作成`;
    case "move": return dirOf(op.from) === dirOf(op.to) ? `「${base(op.from)}」→「${base(op.to)}」に名前を変更` : `「${base(op.from)}」を「${base(dirOf(op.to))}」へ移動`;
    case "copy": return `「${base(op.from)}」を「${base(dirOf(op.to))}」へコピー`;
    case "trash": return `「${base(op.path)}」をゴミ箱へ`;
    case "rename_batch": return `${op.pairs.length} 個の名前を一括変更`;
    case "transfer": return `${many(op.items, (x) => base(x.from))}を「${base(dirOf(op.items[0]?.to ?? ""))}」へ${op.mode === "copy" ? "コピー" : "移動"}`;
    case "create": return `「${base(op.path)}」を作成`;
    case "restore": return `「${base(op.path)}」をゴミ箱から戻した`;
    case "delete": return `${many(op.paths, base)}を完全に削除`;
    case "recycle": return `${many(op.paths, base)}を Windows のごみ箱へ`;
    case "undo": return "元に戻す";
    case "redo": return "やり直し：" + describe(op.op);
    default: return op.type;
  }
}

const who = (a) => (a?.type === "agent" || a?.agent ? `AI（${a.name ?? a.agent?.name ?? "?"}）` : "自分");

function dialog(id, title) {
  let d = $(id);
  if (!d) {
    d = el("dialog", { id, class: "list-dialog" });
    document.body.append(d);
  }
  const body = el("div", { class: "ld-body" });
  const tools = el("div", { class: "ld-tools" });
  d.replaceChildren(
    el("div", { class: "ld-head" }, el("h2", {}, title), tools,
      el("button", { class: "ld-close", title: "閉じる (Esc)", onclick: () => d.close() }, uiIcon("close"))),
    body);
  return { d, body, tools };
}

// ---------- history ----------
export async function openHistory({ onChange }) {
  const { d, body, tools } = dialog("history", "履歴");
  const refresh = async () => {
    let list;
    try { list = await invoke("history", { limit: 300 }); }
    catch (e) { body.replaceChildren(el("p", {}, "読めなかった: " + e)); return; }
    const shown = list.filter((x) => x.op.type !== "undo");
    body.replaceChildren(shown.length ? el("table", {}, ...shown.map((x) => {
      const canUndo = !x.undone && !["delete", "recycle"].includes(x.op.type);
      return el("tr", { class: x.undone ? "undone" : "" },
        el("td", { class: "ld-time" }, when(x.at_unix_ms)),
        el("td", { class: "ld-who" }, who(x.actor)),
        el("td", { class: "ld-what" }, describe(x.op), x.undone ? el("span", { class: "ld-tag" }, "戻し済み") : null),
        el("td", {}, canUndo ? el("button", { onclick: async () => {
          try { await invoke("undo_entry", { id: x.id }); toast("元に戻した"); }
          catch (e) { toast("戻せなかった: " + e); }
          onChange(); refresh();
        } }, "これを戻す") : null));
    })) : el("p", { class: "ld-empty" }, "まだ何もしていない"));
  };
  tools.replaceChildren(
    el("button", { onclick: async () => { await undoLast(); onChange(); refresh(); } }, "元に戻す"),
    el("button", { onclick: async () => { await redoLast(); onChange(); refresh(); } }, "やり直す"));
  d.showModal();
  await refresh();
}

export async function undoLast() {
  try { await invoke("undo_last"); toast("元に戻した"); }
  catch (err) { toast("戻せなかった: " + err); }
}

export async function redoLast() {
  try { await invoke("redo_last"); toast("やり直した"); }
  catch (err) { toast(String(err).includes("nothing to redo") ? "やり直せるものがない" : "やり直せなかった: " + err); }
}

// ---------- trash ----------
export async function openTrash({ onChange }) {
  const { d, body, tools } = dialog("trash-view", "Tsukimi のゴミ箱");
  const picked = new Set();
  let items = [];
  const refresh = async () => {
    try { items = await invoke("trash_list"); }
    catch (e) { body.replaceChildren(el("p", {}, "読めなかった: " + e)); return; }
    for (const id of [...picked]) if (!items.some((x) => x.id === id)) picked.delete(id);
    render();
  };
  const render = () => {
    const total = items.reduce((n, x) => n + (x.size ?? 0), 0);
    body.replaceChildren(items.length ? el("table", {}, ...items.map((x) => el("tr", {
      class: picked.has(x.id) ? "picked" : "",
      onclick: (ev) => {
        if (!ev.ctrlKey && !ev.shiftKey) picked.clear();
        picked.has(x.id) ? picked.delete(x.id) : picked.add(x.id);
        render();
      },
      ondblclick: () => restore([x.id]),
    },
      el("td", { class: "ld-what" }, x.name + (x.is_dir ? "（フォルダ）" : "")),
      el("td", { class: "ld-where", title: x.original }, dirOf(x.original)),
      el("td", { class: "ld-time" }, when(x.trashed_unix_ms)),
      el("td", { class: "ld-size" }, x.size == null ? "" : fmtSize(x.size)))))
      : el("p", { class: "ld-empty" }, "ゴミ箱は空"));
    tools.replaceChildren(
      el("span", { class: "ld-note" }, `${items.length} 個${total ? "（ファイル分 " + fmtSize(total) + "）" : ""}`),
      el("button", { disabled: !picked.size, onclick: () => restore([...picked]) }, "元の場所に戻す"),
      el("button", { disabled: !picked.size, onclick: () => purge([...picked]) }, "完全に削除"),
      el("button", { disabled: !items.length, class: "danger", onclick: () => purge(null) }, "ゴミ箱を空にする"));
  };
  const restore = async (ids) => {
    try { await invoke("trash_restore", { ids }); toast(`${ids.length} 個を元の場所に戻した`); }
    catch (e) { toast("戻せなかった: " + e); }
    onChange(); refresh();
  };
  const purge = async (ids) => {
    const n = ids ? ids.length : items.length;
    if (!(await confirmDialog(`${n} 個を完全に削除する？`, "元に戻せません。"))) return;
    try { await invoke("trash_purge", { ids }); toast(`${n} 個を完全に削除した`); }
    catch (e) { toast("削除できなかった: " + e); }
    refresh();
  };
  d.showModal();
  await refresh();
}

/** Yes/no question. Resolves true for yes. */
export function confirmDialog(title, detail, yes = "削除", danger = yes === "削除") {
  return new Promise((resolve) => {
    const d = el("dialog", { class: "confirm" },
      el("form", { method: "dialog" },
        el("h2", {}, title), detail ? el("p", {}, detail) : null,
        el("menu", {}, el("button", { value: "no" }, "キャンセル"), el("button", { value: "yes", class: danger ? "primary danger" : "primary" }, yes))));
    document.body.append(d);
    d.onclose = () => { resolve(d.returnValue === "yes"); d.remove(); };
    d.showModal();
    d.querySelector('button[value="no"]').focus();
  });
}

// ---------- deleting ----------
/** Delete key: Tsukimi's trash (undoable) or the Windows Recycle Bin, per setting. */
export async function deleteItems(paths, { permanent = false } = {}) {
  if (!paths.length) return false;
  const label = paths.length === 1 ? `「${base(paths[0])}」` : `${paths.length} 個`;
  if (permanent) {
    if (!(await confirmDialog(`${label}を完全に削除する？`, "ゴミ箱に入らず、元に戻せません。"))) return false;
    try { await invoke("delete_permanently", { paths }); toast(`${label}を完全に削除した`); }
    catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("削除できなかった: " + e); }
    return true;
  }
  if (settings.delete?.target === "recycle" && navigator.userAgent.includes("Windows")) {
    try { await invoke("recycle", { paths }); toast(`${label}を Windows のごみ箱へ移した`); }
    catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("Windows のごみ箱へ移せなかった: " + e); }
    return true;
  }
  try {
    await invoke("trash", { paths });
    toast(`${label}をゴミ箱へ移した`);
  } catch (e) { if (!(isDenied(e) && (await retryElevated({ op: "delete", paths }, "削除")))) toast("ゴミ箱へ移せなかった: " + e); }
  return true;
}

export function setDeleteTarget(target) {
  settings.delete = { ...(settings.delete ?? {}), target };
  saveSettings();
}
