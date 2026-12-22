// Shared helpers and the persisted settings document.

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
export function parentOf(p) {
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
  const sep = sepOf(p);
  const s = p.endsWith(sep) && p.length > 3 ? p.slice(0, -1) : p;
  return s.slice(s.lastIndexOf(sep) + 1) || s;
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
export function toast(text) {
  const t = $("toast");
  t.textContent = text; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3000);
}

export function ask(label, value = "") {
  return new Promise((resolve) => {
    const d = $("ask");
    $("ask-label").textContent = label;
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

/** A yes/no question; `body` is an element or text. Resolves true for yes. */
export function confirmBox(body, okLabel) {
  return new Promise((resolve) => {
    const d = $("confirm");
    $("confirm-body").replaceChildren(body);
    $("confirm-ok").textContent = okLabel;
    d.onclose = () => resolve(d.returnValue === "ok");
    d.returnValue = "";
    d.showModal();
    $("confirm-no").focus(); // the safe answer is the default
  });
}

// ---------- context menu ----------
// items: [{ label, key?, action }] | "-" | { header: "text" }
export function showMenu(x, y, items) {
  const m = $("menu");
  // No line at either end or two in a row (items left out leave gaps).
  items = items.filter(Boolean).filter((it, i, all) => it !== "-" || (i > 0 && all[i - 1] !== "-" && i < all.length - 1));
  while (items.at(-1) === "-") items.pop();
  m.replaceChildren(...items.map((it) => {
    if (it === "-") return el("hr");
    if (it.header) return el("div", { class: "label" }, it.header);
    if (it.swatches) return el("div", { class: "swatches" }, ...it.swatches.map((w) =>
      el("button", { class: "swatch" + (w.on ? " on" : "") + (w.color ? "" : " none"), title: w.title, style: w.color ? `--c:${w.color}` : "", onclick: () => { hideMenu(); w.action(); } })));
    return el("button", { onclick: () => { hideMenu(); it.action(); }, disabled: it.disabled },
      el("span", {}, it.label), it.key ? el("span", { class: "key" }, it.key) : null);
  }));
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 4) + "px";
  m.style.top = Math.min(y, innerHeight - r.height - 4) + "px";
}
export function hideMenu() { $("menu").hidden = true; }
addEventListener("mousedown", (ev) => { if (!ev.target.closest("#menu")) hideMenu(); });
addEventListener("blur", hideMenu);
addEventListener("keydown", (ev) => { if (ev.key === "Escape") hideMenu(); }, true);

// ---------- settings ----------
export const settings = {
  version: 1,
  sidebar: null, // filled with defaults on first start
  view: { mode: "details", cols: { name: 420, size: 100, modified: 150, location: 320 }, zoom: { details: 1, list: 1, tiles: 1, large: 1 }, info: false },
  sort: { key: "name", desc: false },
  rename: { presets: [], last: null },
  appearance: { preset: "system", custom: null, presets: [] },
  // Open tabs, restored at the next start.
  session: null,
  // Visited folders for Ctrl+P: path -> { n: visits, at: last visit ms }.
  visits: {},
  searches: [], // saved searches: { id, name, root, query, chips }
  labels: {}, // color labels: lower-cased path (Windows) -> color id
  templates: [], // folder templates: { id, name, dirs: ["01_図面", "01_図面/元データ", ...] }
};

export async function loadSettings() {
  try {
    const saved = await invoke("load_settings");
    if (saved && typeof saved === "object") {
      for (const k of Object.keys(settings)) {
        if (saved[k] !== undefined) {
          settings[k] = typeof settings[k] === "object" && settings[k] && !Array.isArray(settings[k])
            ? { ...settings[k], ...saved[k] }
            : saved[k];
        }
      }
    }
  } catch (e) {
    toast("設定を読めなかったので初期設定で開いた: " + e);
  }
}

let saveTimer;
export function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    invoke("save_settings", { settings }).catch((e) => toast("設定を保存できなかった: " + e));
  }, 300);
}
