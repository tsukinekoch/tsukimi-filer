// The row of filter chips under the toolbar. It slides open while the
// search box is in use (or a filter is on) and closes again after.

import { $, el } from "./common.js";
import { WHEN, KINDS, SIZES, chipsActive } from "./search-filter.js";

let hooks = { get: () => null, change: () => {}, save: () => {}, canSave: () => false };

export function initChips(h) {
  hooks = h;
  // Keep the search box focused while chips are clicked.
  $("chips").addEventListener("mousedown", (ev) => { if (ev.target.closest("button")) ev.preventDefault(); });
}

export function renderChips(show) {
  const bar = $("chips");
  bar.classList.toggle("open", show);
  const c = hooks.get();
  if (!c) return;
  const chip = (on, label, onclick, cls = "") => el("button", { class: "chip " + cls + (on ? " on" : ""), "aria-pressed": String(on), onclick }, label);
  const set = (patch) => hooks.change({ ...c, ...patch });
  const group = (name, ...kids) => el("div", { class: "group", role: "group", "aria-label": name }, ...kids);
  bar.replaceChildren(
    group("いつ", ...WHEN.map(([id, label]) => chip(c.when === id, label, () => set({ when: c.when === id ? null : id })))),
    group("種類", ...KINDS.map(([id, label]) => chip(c.kinds.includes(id), label, () =>
      set({ kinds: c.kinds.includes(id) ? c.kinds.filter((k) => k !== id) : [...c.kinds, id] })))),
    group("大きさ", ...SIZES.map(([id, label]) => chip(c.size === id, label, () => set({ size: c.size === id ? null : id })))),
    group("中身", chip(c.content, "中身も探す", () => set({ content: !c.content }), "content")),
    el("span", { class: "spacer" }),
    chipsActive(c) ? chip(false, "条件を外す", () => hooks.change(null), "clear") : null,
    hooks.canSave() ? chip(false, "☆ 保存", () => hooks.save(), "save") : null,
  );
}
