// Compare two folders: a dialog with the left folder, the right folder,
// and one line per difference. Each line shows on which side the item is
// (a filled box) and, when both have it, which side is newer (gold).
// Files count as the same when size and time match; contents are not read.

import { $, el, invoke, baseName, parentOf, fmtSize, fmtDate } from "./common.js";
import { iconFor } from "./icons.js";

let hooks = { open: () => {} };
let showing = { only_left: true, only_right: true, differs: true };

export function initCompare(h) {
  hooks = h;
  const d = $("compare");
  d.addEventListener("cancel", (ev) => { ev.preventDefault(); closeCompare(); });
  d.addEventListener("mousedown", (ev) => { if (ev.target === d) closeCompare(); });
}

function closeCompare() {
  const d = $("compare");
  d.classList.add("closing");
  setTimeout(() => { d.classList.remove("closing"); d.close(); }, 150);
}

export async function openCompare(left, right) {
  const d = $("compare");
  const head = el("div", { class: "sides" },
    el("div", { class: "side", title: left }, el("b", {}, baseName(left)), el("small", {}, parentOf(left) ?? "")),
    el("div", { class: "vs" }, "⇄"),
    el("div", { class: "side", title: right }, el("b", {}, baseName(right)), el("small", {}, parentOf(right) ?? "")));
  const body = el("div", { class: "diffs loading" }, el("div", { class: "wait" }, "比べている…"));
  d.replaceChildren(head, body, el("menu", {}, el("button", { onclick: closeCompare }, "閉じる")));
  d.showModal();
  let c;
  try { c = await invoke("compare", { left, right }); }
  catch (e) { body.replaceChildren(el("div", { class: "wait" }, "比べられなかった: " + e)); return; }
  if (!d.open) return;
  draw(d, body, c, left, right);
}

function draw(d, body, c, left, right) {
  body.classList.remove("loading");
  const count = (k) => c.diffs.filter((x) => x.kind === k).length;
  const toggle = (k, label, cls) => {
    const n = count(k);
    return el("button", {
      class: "count " + cls + (showing[k] ? " on" : ""), disabled: !n, "aria-pressed": String(showing[k]),
      onclick: () => { showing = { ...showing, [k]: !showing[k] }; draw(d, body, c, left, right); },
    }, el("span", { class: "mark" }), el("b", {}, String(n)), " ", label);
  };
  const counts = el("div", { class: "counts" },
    toggle("only_left", "左だけ", "l"), toggle("only_right", "右だけ", "r"), toggle("differs", "違う", "x"),
    el("span", { class: "same" }, `同じ ${c.same}`),
    c.truncated ? el("span", { class: "more" }, "多すぎるので途中まで") : null);
  if (!c.diffs.length) {
    body.replaceChildren(counts, el("div", { class: "wait done" }, "違いはない"));
    return;
  }
  const rows = c.diffs.filter((x) => showing[x.kind]).map((x) => {
    const a = x.left, b = x.right;
    const newer = a && b ? ((a.modified_unix_ms ?? 0) > (b.modified_unix_ms ?? 0) ? "l" : "r") : null;
    const cell = (e, side) => el("div", { class: "cell " + side + (e ? " has" : "") + (newer === side ? " newer" : "") },
      e ? [el("span", { class: "box" }), el("span", { class: "facts" }, [e.kind === "dir" ? "フォルダ" : fmtSize(e.size), fmtDate(e.modified_unix_ms)].join("　"))] : el("span", { class: "box" }));
    const any = a ?? b;
    const row = el("div", { class: "diff", title: x.rel }, cell(a, "l"),
      el("div", { class: "what" }, iconFor(any), el("span", {}, x.rel)), cell(b, "r"));
    row.ondblclick = () => { closeCompare(); hooks.open(parentOf((a ?? b).path)); };
    return row;
  });
  body.replaceChildren(counts, el("div", { class: "list" }, ...rows));
}
