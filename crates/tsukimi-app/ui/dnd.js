// Drag and drop without HTML5 drag events.
//
// HTML5 drag and drop inside the WebView cannot be used on Windows at the
// same time as file drops from other apps, so drags inside Tsukimi are
// done with pointer events instead. Drops from other apps arrive through
// Tauri's drag-drop event, and a drag that leaves the window is handed to
// the OS so files can be dropped into Explorer, a browser, chat apps…

import { el, invoke, baseName, toast } from "./common.js";

const THRESHOLD = 5;
const zones = [];
let active = null; // current drag
let suppressClick = false;

/** resolver(pt, payload, mods) -> { el, cls, label, drop(mods) } | null */
// Waiting on a folder while dragging opens it (once per folder per stay).
const spring = { key: null, timer: 0 };
export function springOpen(key, open, ms = 800) {
  if (spring.key === key) return;
  clearTimeout(spring.timer);
  spring.key = key;
  spring.timer = setTimeout(open, ms);
}
function springStop() { clearTimeout(spring.timer); spring.key = null; }

export function registerDropZone(resolver) {
  zones.push(resolver);
}

export const isDragging = () => !!active;

// After a drag, swallow the click that the browser fires on pointerup.
addEventListener("click", (ev) => {
  if (suppressClick) { ev.stopPropagation(); ev.preventDefault(); suppressClick = false; }
}, true);

function mods(ev) {
  return { ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey };
}

function findTarget(pt, payload, m) {
  for (const z of zones) {
    const t = z(pt, payload, m);
    if (t) return t;
  }
  return null;
}

// A target is { el, cls, label, drop, key?, enter?, leave? }. Two targets
// with the same key (or the same element and class) are the same place, so
// moving within it changes nothing on screen. enter/leave draw and take
// away anything beyond the class (a gap between tabs, for example).
const same = (a, b) => !!a && !!b && (a.key != null || b.key != null ? a.key === b.key : a.el === b.el && a.cls === b.cls);
function setHighlight(target) {
  if (same(active.hl, target)) return;
  if (active.hl) { if (active.hl.cls) active.hl.el.classList.remove(...active.hl.cls.split(" ")); active.hl.leave?.(); }
  if (target) { if (target.cls) target.el.classList.add(...target.cls.split(" ")); target.enter?.(); }
  active.hl = target;
}

function ghostText(payload, target) {
  // A tab or group is shown as itself; where it goes is drawn at the spot.
  if (payload.look) return "";
  const what = payload.label ?? "";
  return target?.label ? `${what} → ${target.label}` : what;
}

/**
 * Call from a pointerdown handler. payload: { kind, ..., label }, or a
 * function returning it (called when the drag really starts).
 * Nothing happens until the pointer moves a few pixels, so plain clicks
 * keep working.
 */
export function beginDrag(ev, payload) {
  if (ev.button !== 0) return;
  const start = { x: ev.clientX, y: ev.clientY };
  const source = ev.currentTarget;
  let started = false;

  const move = (e) => {
    if (!started) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < THRESHOLD) return;
      started = true;
      if (typeof payload === "function") payload = payload();
      if (!payload) return end(false);
      const label = el("div", { class: "dg-label" });
      const icons = (payload.icons ?? []).slice(0, 3);
      const count = payload.count ?? icons.length;
      active = {
        payload, hl: null, label,
        ghost: el("div", { id: "drag-ghost" },
          payload.look ? el("div", { class: "dg-look" }, payload.look.cloneNode(true)) : icons.length ? el("div", { class: "dg-icons" + (icons.length > 1 ? " many" : "") },
            ...icons.map((n, i) => el("div", { class: "dg-icon", style: `--i:${i}` }, n)),
            count > 1 ? el("span", { class: "dg-badge" }, String(count)) : null) : null,
          label),
      };
      document.body.append(active.ghost);
      document.body.classList.add("dragging");
      getSelection()?.removeAllRanges();
      try { source.setPointerCapture(e.pointerId); } catch {}
    }
    const pt = { x: e.clientX, y: e.clientY };
    const outside = pt.x < 0 || pt.y < 0 || pt.x >= innerWidth || pt.y >= innerHeight;
    if (outside && payload.kind === "files") {
      // Hand the drag to the OS so the files can go to other apps.
      const paths = payload.paths;
      const moveMode = e.shiftKey;
      end(false);
      dragOut(paths, moveMode);
      return;
    }
    const target = outside ? null : findTarget(pt, payload, mods(e));
    setHighlight(target);
    active.target = active.hl;
    active.label.textContent = ghostText(payload, target);
    active.label.hidden = !active.label.textContent;
    active.ghost.classList.toggle("nodrop", !target);
    active.ghost.style.transform = `translate(${pt.x + 12}px, ${pt.y + 10}px)`;
    if (target?.hover) target.hover(); else springStop();
  };
  const up = (e) => {
    if (started && active?.target) {
      const t = active.target;
      end(true);
      t.drop(mods(e));
    } else end(started);
  };
  const key = (e) => { if (e.key === "Escape") end(true); };
  function end(wasDrag) {
    springStop();
    if (started) queueMicrotask(() => dispatchEvent(new Event("tsukimi-dragend")));
    removeEventListener("pointermove", move, true);
    removeEventListener("pointerup", up, true);
    removeEventListener("keydown", key, true);
    if (active) {
      setHighlight(null);
      active.ghost.remove();
      document.body.classList.remove("dragging");
      active = null;
    }
    if (wasDrag) suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
  }
  addEventListener("pointermove", move, true);
  addEventListener("pointerup", up, true);
  addEventListener("keydown", key, true);
}

// ---------- copy or move? ----------
function volumeOf(p) {
  const m = /^([A-Za-z]):/.exec(p);
  if (m) return m[1].toUpperCase();
  const unc = /^\\\\([^\\]+)\\([^\\]+)/.exec(p);
  if (unc) return (unc[1] + "\\" + unc[2]).toLowerCase();
  return "/";
}

/** Explorer's rule: Ctrl = copy, Shift = move, otherwise move within a drive and copy across drives. */
export function dropMode(sources, dest, m) {
  if (m?.ctrl) return "copy";
  if (m?.shift) return "move";
  return sources.every((s) => volumeOf(s) === volumeOf(dest)) ? "move" : "copy";
}

export const modeLabel = (mode, dest) => `「${baseName(dest)}」へ${mode === "copy" ? "コピー" : "移動"}`;

// ---------- drops from other apps ----------
export function initExternalDrops({ onDrop }) {
  const webview = window.__TAURI__?.webview?.getCurrentWebview?.();
  if (!webview?.onDragDropEvent) return;
  let hl = null;
  const clear = () => { if (hl) { hl.el.classList.remove(...hl.cls.split(" ")); hl = null; } };
  webview.onDragDropEvent((event) => {
    const p = event.payload;
    const r = devicePixelRatio || 1;
    const pt = p.position ? { x: p.position.x / r, y: p.position.y / r } : null;
    if (p.type === "leave") return clear();
    const payload = { kind: "files", paths: p.paths ?? hlPaths, external: true };
    if (p.paths) hlPaths = p.paths;
    const target = pt ? findTarget(pt, payload, {}) : null;
    if (p.type === "drop") {
      clear();
      if (target) target.drop({});
      else onDrop?.(payload);
      return;
    }
    if (hl?.el !== target?.el) { clear(); if (target) { target.el.classList.add(...target.cls.split(" ")); hl = target; } }
  });
}
let hlPaths = [];

/**
 * Go on dragging files outside Tsukimi (Windows takes the drag): into
 * Explorer, a browser, a chat app… Says so when the place they were
 * released over did not take them.
 */
export function dragOut(paths, moveMode = false) {
  invoke("start_os_drag", { paths, moveMode })
    .then((r) => { if (r === "refused") toast("そこには入れられなかった"); })
    .catch((e) => toast(`ドラッグできなかった: ${e}`));
}
