// The history panel: what was changed, newest first, by the person and by
// agents. Any line can be taken back on its own; a click on a line opens
// the folder where it happened. Opens from the ▾ next to the undo button
// (Ctrl+H) and grows out of it.

import { $, el, invoke, toast } from "./common.js";
import { timeline, relTime, namesText } from "./history-model.js";

const LIMIT = 200;
const GLYPH = { move: "→", copy: "＋", trash: "×", rename: "✎", mkdir: "□", mixed: "≡", other: "·" };
const VERB = { move: "移動", copy: "コピー", trash: "ゴミ箱へ", rename: "名前の変更", mkdir: "フォルダを作成", mixed: "まとめて変更", other: "変更" };

let hooks = { navigate: () => {}, changed: () => {} };
let closing = 0;

export function initHistory(h) {
  hooks = h;
  $("history-btn").addEventListener("click", () => (isHistoryOpen() ? closeHistory() : openHistory()));
  addEventListener("mousedown", (ev) => { if (isHistoryOpen() && !ev.target.closest("#history, #history-btn")) closeHistory(); });
  addEventListener("keydown", (ev) => { if (isHistoryOpen() && ev.key === "Escape") { ev.preventDefault(); closeHistory(); } }, true);
}

export const isHistoryOpen = () => !$("history").hidden;

export async function openHistory() {
  clearTimeout(closing);
  const pop = $("history");
  const r = $("history-btn").getBoundingClientRect();
  pop.style.top = r.bottom + 6 + "px";
  pop.style.right = Math.max(8, innerWidth - r.right - 30) + "px";
  pop.style.setProperty("--arrow", innerWidth - r.left - r.width / 2 - (innerWidth - r.right - 30) + "px");
  pop.hidden = false;
  requestAnimationFrame(() => pop.classList.add("in"));
  $("history-btn").setAttribute("aria-expanded", "true");
  await draw();
}

export function closeHistory() {
  const pop = $("history");
  if (pop.hidden) return;
  pop.classList.remove("in");
  $("history-btn").setAttribute("aria-expanded", "false");
  clearTimeout(closing);
  closing = setTimeout(() => { pop.hidden = true; }, 150);
}

async function draw() {
  const list = $("history-list");
  let entries;
  try { entries = await invoke("history", { limit: LIMIT }); }
  catch (e) { list.replaceChildren(el("div", { class: "empty" }, "読めなかった: " + e)); return; }
  const lines = timeline(entries ?? []);
  if (!lines.length) { list.replaceChildren(el("div", { class: "empty" }, "まだ何も変えていない")); return; }
  const now = Date.now();
  list.replaceChildren(...lines.map((x) => {
    const d = x.d;
    const sub = [
      d.kind === "rename" && d.from ? `${d.from} から` : null,
      d.inner ? `中に ${d.inner} 個` : null,
      d.replaced ? `${d.replaced} 個を置き換え` : null,
      d.where,
    ].filter(Boolean).join("　");
    const undo = x.undone ? null : el("button", {
      class: "undo", title: "これだけ戻す",
      onclick: async (ev) => {
        ev.stopPropagation();
        try { await invoke("undo_entry", { id: x.id }); toast(`「${namesText(d)}」の${VERB[d.kind]}を戻した`); }
        catch (e) { toast("戻せなかった（後の変更とぶつかるかも）: " + e); }
        hooks.changed();
        draw();
      },
    }, "↶");
    const row = el("div", { class: "line " + d.kind + (x.undone ? " undone" : ""), title: x.undone ? "戻し済み" : "" },
      el("span", { class: "glyph", "aria-label": VERB[d.kind] }, GLYPH[d.kind]),
      el("div", { class: "what" },
        el("div", { class: "main" }, el("span", { class: "names" }, namesText(d)), x.agent ? el("span", { class: "agent", title: `エージェント（${x.agent}）がした変更` }, x.agent) : null),
        el("div", { class: "sub" }, sub)),
      el("span", { class: "when" }, relTime(x.at, now)),
      undo);
    if (d.where) row.onclick = () => { closeHistory(); hooks.navigate(d.where); };
    return row;
  }));
}
