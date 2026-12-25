// Shared helpers and the persisted settings document.
import { migrateExt } from "./rename-rules.js";

export const invoke = window.__TAURI__.core.invoke;
export const convertFileSrc = window.__TAURI__.core.convertFileSrc;
export const $ = (id) => document.getElementById(id);

export function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k === "dataset") Object.assign(e.dataset, v);
    else if (k.startsWith("on")) e[k] = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

export const uid = () => Math.random().toString(36).slice(2, 10);

// ---------- paths ----------
export const sepOf = (p) => (p.includes("\\") ? "\\" : "/");
/** Lists that are not folders: network computers, recent files. */
export const VIRTUAL = { network: "network:", recent: "recent:", home: "home:" };
export const isVirtual = (p) => p === VIRTUAL.network || p === VIRTUAL.recent || p === VIRTUAL.home;
/** The sidebar category a new tab lists: the first one with entries, or null (then drives). */
export function homeCategory() {
  const cats = [...(settings.sidebarLoose?.items?.length ? [settings.sidebarLoose] : []), ...(settings.sidebar ?? [])];
  return cats.find((c) => c.items?.length) ?? null;
}
const isServer = (p) => /^\\\\[^\\]+\\?$/.test(p);

export function parentOf(p) {
  if (isVirtual(p)) return null;
  if (isServer(p)) return VIRTUAL.network;
  const sep = sepOf(p);
  const s = p.length > 1 && p.endsWith(sep) && !/^[A-Za-z]:\\$/.test(p) ? p.slice(0, -1) : p;
  if (/^[A-Za-z]:\\?$/.test(s) || s === "/") return null;
  const i = s.lastIndexOf(sep);
  if (i < 0) return null;
  const parent = s.slice(0, i);
  if (/^[A-Za-z]:$/.test(parent)) return parent + "\\";
  return parent === "" ? "/" : parent;
}
export function join(dir, name) {
  const sep = sepOf(dir);
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
export function baseName(p) {
  if (isVirtual(p)) return crumbsOf(p)[0].label;
  const sep = sepOf(p);
  const s = p.endsWith(sep) && p.length > 3 ? p.slice(0, -1) : p;
  return s.slice(s.lastIndexOf(sep) + 1) || s;
}

/** [{ label, path }] from the drive, share or root down to `p`. */
export function crumbsOf(p) {
  if (p === VIRTUAL.network) return [{ label: "ネットワーク", path: p }];
  if (p === VIRTUAL.recent) return [{ label: "最近使ったファイル", path: p }];
  if (p === VIRTUAL.home) return [{ label: homeCategory()?.name ?? "ドライブ", path: p }];
  const server = /^\\\\([^\\]+)/.exec(p);
  if (server && isServer(p)) return [{ label: "ネットワーク", path: VIRTUAL.network }, { label: server[1], path: server[0] }];
  const unc = /^\\\\[^\\]+\\[^\\]+/.exec(p); // \\server\share
  const out = [];
  for (let cur = p; cur; cur = parentOf(cur)) {
    if (unc && cur.length <= unc[0].length) {
      out.unshift({ label: "ネットワーク", path: VIRTUAL.network }, { label: server[1], path: server[0] }, { label: baseName(unc[0]), path: unc[0] });
      break;
    }
    const label = /^[A-Za-z]:\\?$/.test(cur) ? cur.slice(0, 2) : cur === "/" ? "/" : baseName(cur);
    out.unshift({ label, path: cur });
    if (out.length > 64) break;
  }
  return out;
}

// ---------- formatting ----------
export function fmtSize(n) {
  if (n == null) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)) + " " + u[i];
}
const dateFmt = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short" });
export const fmtDate = (ms) => (ms == null ? "" : dateFmt.format(new Date(ms)));

// ---------- feedback ----------
let toastTimer;
/** A short notice. With `action` ({ label, run }) it carries a button and stays longer. */
export function toast(text, action = null) {
  const t = $("toast");
  t.replaceChildren(text);
  if (action) {
    t.append(el("button", { onclick: () => { t.hidden = true; action.run(); } }, action.label));
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 8000 : 3000);
}

/** One-line text input. `yes` names what the main button does. */
export function ask(label, value = "", yes = "保存") {
  return new Promise((resolve) => {
    const d = $("ask");
    $("ask-label").textContent = label;
    $("ask-ok").textContent = yes;
    const input = $("ask-input");
    input.value = value;
    input.onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); d.close("ok"); } };
    d.onclose = () => resolve(d.returnValue === "ok" && input.value.trim() ? input.value.trim() : null);
    d.returnValue = "";
    d.showModal();
    input.focus();
    const dot = value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  });
}

// ---------- context menu ----------
// items: [{ label, key?, action }] | "-" | { header: "text" }
// Menus. An item is "-" (a line), { header }, or { label, action, key,
// disabled, mark, sub }. mark is "dot" (the one chosen) or "check" (on);
// a label may also start with "● ", "✓ " or "　" for the same. sub (a list
// or a function giving one) opens beside the item when the pointer rests on
// it, or on a click, Enter or the right arrow; the left arrow and Esc go
// back one level. Only opening a sub happens on hover: every action needs a
// click (or Enter).
const OPEN_DELAY = 170;
const CLOSE_DELAY = 300;
let levels = []; // [{ el, owner }] root first
let openTimer = 0, closeTimer = 0;

function itemsOf(sub) { return (typeof sub === "function" ? sub() : sub).filter(Boolean); }

function norm(it) {
  let { label, mark } = it;
  const m = /^(● |✓ |　)/.exec(label ?? "");
  if (m) { mark ??= m[1] === "● " ? "dot" : m[1] === "✓ " ? "check" : null; label = label.slice(m[1].length); }
  return { ...it, label: label?.replace(/ ›$/, ""), mark };
}

function build(items, depth) {
  const m = depth === 0 ? $("menu") : el("div", { class: "menu-sub", role: "menu" });
  m.replaceChildren(...items.filter(Boolean).map((raw) => {
    if (raw === "-") return el("hr");
    if (raw.header) return el("div", { class: "label" }, raw.header);
    const it = norm(raw);
    const b = el("button", { role: "menuitem", disabled: it.disabled, class: it.sub ? "has-sub" : "" },
      el("span", { class: "mk" }, it.mark === "dot" ? el("span", { class: "dot" }) : it.mark === "check" ? uiIconLite("check") : null),
      el("span", { class: "lb" }, it.label),
      el("span", { class: "key" }, it.key ?? ""),
      el("span", { class: "ar" }, it.sub ? uiIconLite("right") : null));
    if (it.sub) {
      b.setAttribute("aria-haspopup", "menu");
      b.onclick = () => openSub(b, it.sub, depth, true);
      b.onpointerenter = () => { clearTimeout(openTimer); openTimer = setTimeout(() => openSub(b, it.sub, depth, false), OPEN_DELAY); };
    } else {
      b.onclick = () => { hideMenu(); it.action?.(); };
      b.onpointerenter = () => {
        clearTimeout(openTimer);
        // Leave a deeper menu open a moment: the pointer may be on its way
        // to it across this row.
        if (levels.length > depth + 1) { clearTimeout(closeTimer); closeTimer = setTimeout(() => closeFrom(depth + 1), CLOSE_DELAY); }
      };
    }
    b.onpointerleave = () => clearTimeout(openTimer);
    return b;
  }));
  return m;
}

function place(m, x, y, flipX) {
  const r = m.getBoundingClientRect();
  let left = x;
  if (left + r.width > innerWidth - 4) left = flipX != null ? flipX - r.width : innerWidth - r.width - 4;
  m.style.left = Math.max(4, left) + "px";
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + "px";
}

function closeFrom(depth) {
  clearTimeout(closeTimer);
  for (const l of levels.splice(depth)) { if (depth > 0) l.el.remove(); l.owner?.classList.remove("open"); }
}

function openSub(owner, sub, depth, focus) {
  clearTimeout(openTimer); clearTimeout(closeTimer);
  if (levels[depth + 1]?.owner === owner) { if (focus) levels[depth + 1].el.querySelector("button:not(:disabled)")?.focus(); return; }
  closeFrom(depth + 1);
  const m = build(itemsOf(sub), depth + 1);
  m.style.zIndex = String(1000 + depth + 1);
  document.body.append(m);
  owner.classList.add("open");
  // Entering the sub keeps it, and cancels a pending close.
  m.addEventListener("pointerenter", () => clearTimeout(closeTimer));
  levels.push({ el: m, owner });
  const r = owner.getBoundingClientRect();
  place(m, r.right + 2, r.top - 4, r.left - 2);
  if (focus) m.querySelector("button:not(:disabled)")?.focus();
}

export function showMenu(x, y, items) {
  closeFrom(1);
  const m = build(items, 0);
  levels = [{ el: m, owner: null }];
  m.hidden = false;
  // A tooltip of the button that opened the menu would sit on top of it.
  muteTooltip([...document.querySelectorAll("[title]:hover")].pop() ?? document.activeElement?.closest?.("[title]"));
  place(m, x, y);
}

/** The small icons menus need, without importing icons.js (it imports this file). */
function uiIconLite(name) {
  const d = name === "check" ? "M5 12.5l4.5 4.5L19 7.5" : "M9 6l6 6-6 6";
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "ti");
  s.innerHTML = `<path d="${d}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`;
  return s;
}

let muted = null;
function muteTooltip(e) {
  if (muted) { muted.e.title = muted.title; muted = null; }
  if (!e || e.closest("#menu")) return;
  muted = { e, title: e.title };
  e.removeAttribute("title");
}
export function hideMenu() {
  clearTimeout(openTimer);
  closeFrom(1);
  levels = [];
  $("menu").hidden = true;
  if (muted) { muted.e.title = muted.title; muted = null; }
}
const inMenu = (t) => t?.closest?.("#menu, .menu-sub");
addEventListener("mousedown", (ev) => { if (!inMenu(ev.target)) hideMenu(); });
addEventListener("blur", hideMenu);
addEventListener("keydown", (ev) => {
  if ($("menu").hidden) return;
  const deep = levels[levels.length - 1]?.el;
  if (!deep) return;
  const btns = [...deep.querySelectorAll("button:not(:disabled)")];
  const at = btns.indexOf(document.activeElement);
  if (ev.key === "Escape" || (ev.key === "ArrowLeft" && levels.length > 1)) {
    ev.preventDefault(); ev.stopPropagation();
    if (levels.length > 1) { const owner = levels[levels.length - 1].owner; closeFrom(levels.length - 1); owner?.focus(); } else hideMenu();
  } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault(); ev.stopPropagation();
    const n = btns.length; if (!n) return;
    btns[(at < 0 ? (ev.key === "ArrowDown" ? 0 : n - 1) : (at + (ev.key === "ArrowDown" ? 1 : n - 1)) % n)].focus();
  } else if (ev.key === "ArrowRight" && document.activeElement?.classList.contains("has-sub")) {
    ev.preventDefault(); ev.stopPropagation(); document.activeElement.click();
  }
}, true);

// ---------- settings ----------
export const settings = {
  version: 3, // 2: the created column is shown; 3: {ext} has no dot (see loadSettings)
  sidebar: null, // filled with defaults on first start
  sidebarLoose: null, // entries kept when their category was deleted
  view: { showHidden: false, foldersFirst: true, group: "none", show: { type: false, created: true }, preview: false, previewW: 340, sidebarW: 220, mode: "details", cols: { name: 420, size: 100, type: 130, modified: 150, created: 150, location: 320 }, zoom: { details: 1, tiles: 1, large: 1 } },
  sort: { key: "name", desc: false },
  rename: { presets: [], last: null },
  appearance: { preset: "system", custom: null, presets: [], ambient: null },
  transfer: { duplicateTemplate: "{name} ({n})" },
  delete: { target: "tsukimi" },
  system: { resident: true, openInTab: true },
  keys: {}, // command id -> keys, only where changed (see keys.js)
  savedGroups: [], // group tabs kept to open again (see groups.js)
  openGroups: [], // the first window's groups, opened again at the next start
};

const DEFAULTS = JSON.parse(JSON.stringify(settings));

export async function loadSettings() {
  try {
    const saved = await invoke("load_settings");
    if (saved && typeof saved === "object") {
      for (const k of Object.keys(DEFAULTS)) {
        settings[k] = JSON.parse(JSON.stringify(DEFAULTS[k]));
        if (saved[k] !== undefined) {
          settings[k] = typeof settings[k] === "object" && settings[k] && !Array.isArray(settings[k])
            ? { ...settings[k], ...saved[k] }
            : saved[k];
        }
      }
      // Settings saved before version 2 get the created column once; if it
      // is hidden again later, it stays hidden.
      if (!(saved.version >= 2)) {
        settings.view.show = { ...settings.view.show, created: true };
        settings.version = 2;
        saveSettings();
      }
      // Version 3: the duplicate name no longer has {ext} (the extension is
      // always kept), and in rename rules {ext} has no dot. Once only.
      if (!(saved.version >= 3)) {
        const dup = settings.transfer?.duplicateTemplate;
        if (dup) settings.transfer.duplicateTemplate = dup.replace(/\{ext\}/g, "") || "{name} ({n})";
        const fix = (r) => (r && typeof r === "object" ? { ...r, template: migrateExt(r.template) } : r);
        if (settings.rename) {
          settings.rename.presets = (settings.rename.presets ?? []).map((p) => (p?.rule ? { ...p, rule: fix(p.rule) } : fix(p)));
          settings.rename.last = fix(settings.rename.last);
        }
        settings.version = 3;
        saveSettings();
      }
    }
  } catch (e) {
    toast("設定を読めなかったので初期設定で開いた: " + e);
  }
}

let saveTimer;
// Every window keeps its own copy of the settings. After a save the
// other windows reload theirs, so a window opened earlier cannot write
// back what this one just changed.
const myLabel = () => window.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.().label ?? "";
export function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSettings, 300);
}
async function flushSettings() {
  saveTimer = null;
  try {
    await invoke("save_settings", { settings });
    window.__TAURI__?.event?.emit("settings-saved", myLabel()).catch?.(() => {});
  } catch (e) { toast("設定を保存できなかった: " + e); }
}
/** Call once per window; `onChange` redraws what depends on the settings. */
export function followSettings(onChange) {
  window.__TAURI__?.event?.listen("settings-saved", async (ev) => {
    if (ev.payload === myLabel()) return;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    await loadSettings();
    onChange();
  });
}

/**
 * Edit a short name in place: `span` becomes a text box. Enter or a click
 * outside keeps it, Esc puts the old name back, an empty name is ignored.
 * Enter that only confirms the IME does not count.
 */
export function editInPlace(span, value, commit, onEnd = null) {
  if (!span || span.querySelector("input")) return;
  const input = el("input", { class: "inline-edit", value, spellcheck: "false" });
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    input.remove();
    span.textContent = value;
    if (keep && v && v !== value) commit(v);
    onEnd?.();
  };
  input.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
    if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
  });
  for (const type of ["pointerdown", "mousedown", "click", "dblclick", "contextmenu"]) input.addEventListener(type, (ev) => ev.stopPropagation());
  input.addEventListener("blur", () => finish(true));
  span.replaceChildren(input);
  input.focus();
  input.select();
}
