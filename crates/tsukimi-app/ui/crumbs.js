// The address bar as steps: "共有 ▸ 2026 ▸ 工事 ▸ 現場A". A step opens that
// folder; the ▸ after a step lists the folders inside it, to go sideways
// in one click. Clicking the empty part (or Ctrl+L) turns it back into a
// text box for typing a path.

import { $, el, invoke, showMenu, toast } from "./common.js";
import { segments } from "./names.js";

let hooks = { navigate: () => {} };
let shownPath = null;
const MENU_MAX = 400;

export function initCrumbs(h) {
  hooks = h;
  const box = $("addrbox");
  $("crumbs").addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || ev.target.closest(".crumb, .sep, .more")) return;
    ev.preventDefault();
    startEditing();
  });
  $("address").addEventListener("focus", () => box.classList.add("editing"));
  $("address").addEventListener("blur", () => box.classList.remove("editing"));
  new ResizeObserver(() => fit()).observe($("crumbs"));
}

export function startEditing() {
  $("addrbox").classList.add("editing");
  $("address").focus();
  $("address").select();
}

export function renderCrumbs(path) {
  if (path === shownPath) return;
  shownPath = path;
  const steps = segments(path);
  $("crumbs").replaceChildren(...steps.flatMap((s, i) => [
    el("button", { class: "crumb", dataset: { path: s.path }, title: s.path, onclick: () => hooks.navigate(s.path) }, s.name),
    el("button", { class: "sep", dataset: { path: s.path }, title: "中のフォルダ", onclick: (ev) => listInside(ev.currentTarget, s.path, steps[i + 1]?.path) }, "▸"),
  ]));
  fit();
}

/** When the steps do not fit, fold the first ones into "…". */
function fit() {
  const box = $("crumbs");
  const kids = [...box.querySelectorAll(".crumb, .sep")];
  if (!kids.length) return;
  box.querySelector(".more")?.remove();
  kids.forEach((k) => (k.hidden = false));
  if (box.scrollWidth <= box.clientWidth) return;
  const more = el("button", { class: "more", title: "上の階層" }, "…");
  box.prepend(more);
  const hidden = [];
  // Keep at least the last step and its ▸.
  for (let i = 0; i < kids.length - 2 && box.scrollWidth > box.clientWidth; i += 2) {
    kids[i].hidden = true; kids[i + 1].hidden = true;
    hidden.push(kids[i].dataset.path);
  }
  more.onclick = (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, hidden.map((p) => ({ label: p, action: () => hooks.navigate(p) })));
  };
}

async function listInside(btn, path, current) {
  const r = btn.getBoundingClientRect();
  btn.classList.add("open");
  let entries;
  try { entries = await invoke("list_dir", { path }); }
  catch (e) { btn.classList.remove("open"); return toast("開けなかった: " + e); }
  btn.classList.remove("open");
  const dirs = entries.filter((e) => e.kind === "dir")
    .sort((a, b) => a.name.localeCompare(b.name, "ja", { numeric: true, sensitivity: "base" }));
  if (!dirs.length) return toast("中にフォルダはない");
  const items = dirs.slice(0, MENU_MAX).map((d) => ({ label: (d.path === current ? "● " : "　") + d.name, action: () => hooks.navigate(d.path) }));
  if (dirs.length > MENU_MAX) items.push({ header: `ほか ${dirs.length - MENU_MAX} 個` });
  showMenu(r.left - 8, r.bottom + 4, items);
}
