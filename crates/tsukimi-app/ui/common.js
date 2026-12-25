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
export function showMenu(x, y, items) {
  const m = $("menu");
  m.replaceChildren(...items.map((it) => {
    if (it === "-") return el("hr");
    if (it.header) return el("div", { class: "label" }, it.header);
    return el("button", { onclick: () => { hideMenu(); it.action(); }, disabled: it.disabled },
      el("span", {}, it.label), it.key ? el("span", { class: "key" }, it.key) : null);
  }));
  m.hidden = false;
  // A tooltip of the button that opened the menu would sit on top of it.
  muteTooltip([...document.querySelectorAll("[title]:hover")].pop() ?? document.activeElement?.closest?.("[title]"));
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 4) + "px";
  m.style.top = Math.min(y, innerHeight - r.height - 4) + "px";
}
let muted = null;
function muteTooltip(e) {
  if (muted) { muted.e.title = muted.title; muted = null; }
  if (!e || e.closest("#menu")) return;
  muted = { e, title: e.title };
  e.removeAttribute("title");
}
export function hideMenu() {
  $("menu").hidden = true;
  if (muted) { muted.e.title = muted.title; muted = null; }
}
addEventListener("mousedown", (ev) => { if (!ev.target.closest("#menu")) hideMenu(); });
addEventListener("blur", hideMenu);
addEventListener("keydown", (ev) => { if (ev.key === "Escape") hideMenu(); }, true);

// ---------- settings ----------
export const settings = {
  version: 2, // 2: the created column is shown (see loadSettings)
  sidebar: null, // filled with defaults on first start
  sidebarLoose: null, // entries kept when their category was deleted
  view: { showHidden: false, foldersFirst: true, group: "none", show: { type: false, created: true }, preview: false, previewW: 340, sidebarW: 220, mode: "details", cols: { name: 420, size: 100, type: 130, modified: 150, created: 150, location: 320 }, zoom: { details: 1, tiles: 1, large: 1 } },
  sort: { key: "name", desc: false },
  rename: { presets: [], last: null },
  appearance: { preset: "system", custom: null, presets: [], ambient: null },
  transfer: { duplicateTemplate: "{name} ({n}){ext}" },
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
export function editInPlace(span, value, commit) {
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
