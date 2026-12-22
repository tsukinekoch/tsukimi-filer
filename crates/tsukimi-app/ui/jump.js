// Ctrl+P: jump to a folder opened before by typing a few letters of it.
// Folders pinned in the sidebar are always candidates too.

import { $, el, settings, saveSettings, baseName, parentOf } from "./common.js";
import { folderIcon } from "./icons.js";
import { rank, highlights, trimVisits } from "./jump-score.js";

const MAX_VISITS = 2000;
const key = (p) => (p.includes("\\") ? p.toLowerCase() : p);

let hooks = { navigate: () => {}, openInNewTab: () => {} };
let hits = [];
let pick = 0;
let closing = 0;

export function initJump(h) {
  hooks = h;
  $("jump-input").addEventListener("input", draw);
  $("jump-input").addEventListener("keydown", onKey);
  $("jump").addEventListener("mousedown", (ev) => { if (ev.target === $("jump")) closeJump(); });
}

/** Count a visit to a folder. */
export function noteVisit(path) {
  if (!path) return;
  const k = key(path);
  const v = settings.visits?.[k];
  settings.visits = { ...(settings.visits ?? {}), [k]: { p: path, n: (v?.n ?? 0) + 1, at: Date.now() } };
  settings.visits = trimVisits(settings.visits, Date.now(), MAX_VISITS);
  saveSettings();
}

export const isJumpOpen = () => !$("jump").hidden;

export function openJump() {
  clearTimeout(closing);
  const box = $("jump");
  box.hidden = false;
  $("jump-input").value = "";
  draw();
  requestAnimationFrame(() => box.classList.add("in"));
  $("jump-input").focus();
}

export function closeJump() {
  const box = $("jump");
  if (box.hidden) return;
  box.classList.remove("in");
  clearTimeout(closing);
  closing = setTimeout(() => { box.hidden = true; }, 150);
  $("list").focus();
}

function candidates() {
  const all = { ...(settings.visits ?? {}) };
  for (const c of settings.sidebar ?? []) for (const it of c.items) {
    const k = key(it.path);
    if (!all[k]) all[k] = { p: it.path, n: 0.5, at: 0 };
  }
  return all;
}

function draw() {
  const q = $("jump-input").value;
  hits = rank(candidates(), q, Date.now());
  pick = 0;
  $("jump-list").replaceChildren(...hits.map((h, i) => {
    const name = baseName(h.path);
    const parts = [];
    let at = 0;
    for (const [a, b] of highlights(name, q)) {
      if (a > at) parts.push(name.slice(at, a));
      parts.push(el("mark", {}, name.slice(a, b)));
      at = b;
    }
    parts.push(name.slice(at));
    const row = el("div", { class: "hit" + (i === pick ? " on" : ""), title: h.path },
      folderIcon(), el("span", { class: "name" }, ...parts), el("span", { class: "where" }, parentOf(h.path) ?? ""));
    row.onmousemove = () => { if (pick !== i) { pick = i; mark(); } };
    row.onclick = (ev) => go(i, ev.ctrlKey);
    return row;
  }));
  $("jump").classList.toggle("empty", !hits.length);
}

function mark() {
  [...$("jump-list").children].forEach((r, i) => r.classList.toggle("on", i === pick));
  $("jump-list").children[pick]?.scrollIntoView({ block: "nearest" });
}

function go(i, newTab) {
  const h = hits[i];
  if (!h) return;
  closeJump();
  (newTab ? hooks.openInNewTab : hooks.navigate)(h.path);
}

function onKey(ev) {
  if (ev.key === "Escape") { ev.preventDefault(); closeJump(); }
  else if (ev.key === "ArrowDown") { ev.preventDefault(); pick = Math.min(hits.length - 1, pick + 1); mark(); }
  else if (ev.key === "ArrowUp") { ev.preventDefault(); pick = Math.max(0, pick - 1); mark(); }
  else if (ev.key === "Enter") { ev.preventDefault(); go(pick, ev.ctrlKey); }
  else if (ev.key === "Delete" && ev.shiftKey && hits[pick]) {
    // Forget a folder that is gone or no longer wanted.
    ev.preventDefault();
    const v = { ...settings.visits };
    delete v[key(hits[pick].path)];
    settings.visits = v;
    saveSettings();
    draw();
  }
}
