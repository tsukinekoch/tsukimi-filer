// The view picker: one toolbar button that opens a small list of view
// modes, each drawn as a tiny picture, plus the side panel switch.
// The pictures say what the mode looks like, so the labels stay short.

import { $, el } from "./common.js";

export const MODES = [
  { id: "details", label: "詳細" },
  { id: "list", label: "一覧" },
  { id: "tiles", label: "ボックス" },
  { id: "large", label: "大きいボックス" },
];

const NS = "http://www.w3.org/2000/svg";
const SHAPES = {
  details: [[2, 2, 20, 2.4], [2, 6.8, 20, 2.4], [2, 11.6, 20, 2.4]],
  list: [0, 1, 2].flatMap((c) => [0, 1, 2].map((r) => [2 + c * 7, 2 + r * 4.8, 5.6, 2.4])),
  tiles: [0, 1, 2].flatMap((c) => [0, 1].map((r) => [2 + c * 7, 2 + r * 6.6, 5.6, 5.2])),
  large: [[2, 2, 9.4, 12], [12.6, 2, 9.4, 12]],
  info: [[2, 2, 13, 12]],
};

/** A small picture of a view mode (or "info" for the side panel). */
export function modePicture(id) {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 24 16");
  s.setAttribute("class", "mode-pic");
  for (const [x, y, w, h] of SHAPES[id]) {
    const r = document.createElementNS(NS, "rect");
    Object.entries({ x, y, width: w, height: h, rx: 0.8 }).forEach(([k, v]) => r.setAttribute(k, v));
    s.append(r);
  }
  if (id === "info") {
    const r = document.createElementNS(NS, "rect");
    Object.entries({ x: 16.4, y: 2, width: 5.6, height: 12, rx: 0.8, class: "hl" }).forEach(([k, v]) => r.setAttribute(k, v));
    s.append(r);
  }
  return s;
}

let api = null;
let closing = 0;

export function initViewMenu(callbacks) {
  api = callbacks;
  $("viewmode").onclick = () => (isViewMenuOpen() ? closeViewMenu() : openViewMenu());
  addEventListener("mousedown", (ev) => {
    if (isViewMenuOpen() && !ev.target.closest("#viewpop, #viewmode")) closeViewMenu();
  });
  addEventListener("blur", () => closeViewMenu());
  addEventListener("resize", () => closeViewMenu());
  $("viewpop").addEventListener("keydown", (ev) => {
    const items = [...$("viewpop").querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (ev.key === "Escape") { ev.preventDefault(); closeViewMenu(); $("viewmode").focus(); }
    else if (ev.key === "ArrowDown") { ev.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
}

/** Keep the toolbar button's picture in step with the current mode. */
export function renderViewButton(mode) {
  const b = $("viewmode");
  if (b.dataset.mode === mode) return;
  b.dataset.mode = mode;
  b.querySelector(".pic").replaceChildren(modePicture(mode));
  b.title = `表示: ${MODES.find((m) => m.id === mode)?.label ?? ""}`;
}

export const isViewMenuOpen = () => !$("viewpop").hidden && $("viewpop").classList.contains("in");

function fill() {
  const pop = $("viewpop");
  const mode = api.getMode();
  const info = api.getInfo();
  pop.replaceChildren(
    el("span", { class: "arrow" }),
    ...MODES.map((m, i) => el("button", {
      class: "opt" + (m.id === mode ? " on" : ""), role: "menuitemradio",
      "aria-checked": String(m.id === mode), title: `Ctrl+Shift+${i + 1}`,
      onclick: () => { api.setMode(m.id); closeViewMenu(); },
    }, modePicture(m.id), el("span", {}, m.label))),
    el("div", { class: "sep" }),
    el("button", {
      class: "opt toggle" + (info ? " on" : ""), role: "menuitemcheckbox",
      "aria-checked": String(info), title: "Alt+P",
      onclick: () => { api.toggleInfo(); fill(); pop.querySelector(".toggle").focus(); },
    }, modePicture("info"), el("span", {}, "横に詳細"), el("span", { class: "switch" })),
  );
}

export function openViewMenu() {
  const pop = $("viewpop");
  clearTimeout(closing);
  fill();
  pop.hidden = false;
  // Place it under the button, with its arrow pointing at the button.
  const b = $("viewmode").getBoundingClientRect();
  const w = pop.offsetWidth;
  const left = Math.max(4, Math.min(innerWidth - w - 4, b.left + b.width / 2 - 28));
  pop.style.left = left + "px";
  pop.style.top = b.bottom + 8 + "px";
  pop.style.setProperty("--arrow", b.left + b.width / 2 - left + "px");
  $("viewmode").classList.add("open");
  requestAnimationFrame(() => {
    pop.classList.add("in");
    (pop.querySelector(".opt.on") ?? pop.querySelector(".opt")).focus();
  });
}

export function closeViewMenu() {
  const pop = $("viewpop");
  if (pop.hidden) return;
  pop.classList.remove("in");
  $("viewmode").classList.remove("open");
  clearTimeout(closing);
  closing = setTimeout(() => { pop.hidden = true; }, 150);
}
