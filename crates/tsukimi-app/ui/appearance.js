// Colors, background image and themes.
//
// A look = base theme (light/dark/system) + CSS variable overrides +
// optional background image. Built-in themes are read-only; the person's
// own themes are snapshots of base + colors stored in settings. The
// background image is separate from the theme: switching themes keeps it.
//
// The dialog shows instead of explaining: themes are small pictures of
// the window, colors are changed by clicking the part in a picture of the
// window, and the image strength is one slider between two little images.

import { $, el, settings, saveSettings, convertFileSrc, toast, uid, invoke, editInPlace } from "./common.js";
import { freshName } from "./inline-name.js";
import { setAmbient, defaultAmount, amountValue } from "./ambient.js";
import { DEFAULT_SPACING } from "./zoom.js";
import { uiIcon } from "./icons.js";

export const VARS = [
  ["--chrome", "一番奥の背景"],
  ["--panel", "一覧"],
  ["--panel2", "サイドバー"],
  ["--bg", "入力欄"],
  ["--text", "文字"],
  ["--muted", "うすい文字"],
  ["--ext", "拡張子"],
  ["--folder", "フォルダ"],
  ["--accent", "強調"],
  ["--sel", "選択中"],
  ["--sel-text", "選択中の文字"],
  ["--hover", "マウスを乗せた時"],
  ["--border", "区切り線"],
];
const LABEL = Object.fromEntries(VARS);

// Colors of the plain light and dark themes (same as style.css), used to
// draw the small theme pictures without switching the real theme.
const BASE_COLORS = {
  light: {
    "--chrome": "#d9dce6", "--panel": "#ffffff", "--panel2": "#eef0f5", "--bg": "#f7f7fa", "--text": "#1d1f27",
    "--muted": "#6b7080", "--ext": "#b07a12", "--folder": "#e8b84a", "--accent": "#c8962e", "--sel": "#f3e3bd",
    "--sel-text": "#1d1f27", "--hover": "#f0f1f6", "--border": "#dcdfe8" },
  dark: {
    "--chrome": "#0c0d13", "--panel": "#1b1d29", "--panel2": "#232636", "--bg": "#15161f", "--text": "#e7e8ee",
    "--muted": "#9196a8", "--ext": "#f5d678", "--folder": "#e8b84a", "--accent": "#f5d678", "--sel": "#4a4020",
    "--sel-text": "#fff6da", "--hover": "#24273a", "--border": "#2d3044" },
};

export const BUILTIN = [
  { id: "light", name: "ライト", base: "light", vars: {} },
  { id: "dark", name: "ダーク", base: "dark", vars: {} },
  { id: "tsukiyo", name: "月夜", base: "dark", vars: {
    "--chrome": "#0b0d1a", "--panel": "#141831", "--panel2": "#101326", "--bg": "#1b2040", "--text": "#e9e6f5",
    "--muted": "#8f93b8", "--ext": "#f5d678", "--folder": "#f5d678", "--accent": "#f5d678", "--sel": "#3a3460",
    "--sel-text": "#fff6da", "--hover": "#1f2447", "--border": "#262b52" } },
  { id: "sakura", name: "桜", base: "light", vars: {
    "--chrome": "#e9cdd6", "--panel": "#fffafb", "--panel2": "#fbeef2", "--bg": "#ffffff", "--text": "#3a2a30",
    "--muted": "#9a7a86", "--ext": "#d0597f", "--folder": "#f2a7bf", "--accent": "#d0597f", "--sel": "#f9d3df",
    "--sel-text": "#3a2a30", "--hover": "#fbe7ee", "--border": "#efd6de" } },
  { id: "mori", name: "森", base: "dark", vars: {
    "--chrome": "#0e1612", "--panel": "#16221c", "--panel2": "#121c17", "--bg": "#1c2b23", "--text": "#e3eee6",
    "--muted": "#8ba597", "--ext": "#9fd77f", "--folder": "#c9b26a", "--accent": "#9fd77f", "--sel": "#2c4a37",
    "--sel-text": "#f2fff4", "--hover": "#1d2e25", "--border": "#25392e" } },
  { id: "system", name: "PCに合わせる", base: "system", vars: {} },
];

// ---------- the look ----------

// One slider sets how strongly the background image shows: the image gets
// more opaque and the panels more see-through together.
const strengthToLook = (s) => ({ imageOpacity: 0.15 + 0.75 * s, panelAlpha: 1 - 0.6 * s });
const lookToStrength = (l) =>
  l.imageStrength ?? Math.min(1, Math.max(0, ((l.imageOpacity ?? 0.35) - 0.15) / 0.75));

const themeById = (id) =>
  BUILTIN.find((b) => b.id === id) ?? settings.appearance.presets.find((b) => b.id === id) ?? BUILTIN[0];

/** The look currently chosen: { base, vars, image, imageStrength } */
function currentLook() {
  const a = settings.appearance;
  if (a.custom) return { ...a.custom, imageStrength: lookToStrength(a.custom) };
  const p = themeById(a.preset);
  return { base: p.base, vars: { ...p.vars }, image: p.image ?? "", imageStrength: lookToStrength(p) };
}

function hexToRgba(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export function applyLook(look = currentLook()) {
  const root = document.documentElement;
  root.dataset.theme = look.base;
  for (const [name] of VARS) root.style.removeProperty(name);
  for (const [k, v] of Object.entries(look.vars ?? {})) root.style.setProperty(k, v);

  const img = $("bgimage");
  const hasImage = !!look.image;
  const { imageOpacity, panelAlpha } = strengthToLook(lookToStrength(look));
  img.style.backgroundImage = hasImage ? `url("${convertFileSrc(look.image)}")` : "";
  img.style.opacity = hasImage ? imageOpacity : 0;
  // With an image, panels become see-through so the image shows.
  const alpha = hasImage ? panelAlpha : 1;
  const cs = getComputedStyle(root);
  for (const v of ["chrome", "panel", "panel2"]) {
    root.style.setProperty(`--${v}-bg`, hexToRgba(cs.getPropertyValue(`--${v}`), alpha));
  }
  // Dark tab bars need a stronger shade for an unchosen tab to show (style.css).
  const [r, g, b] = (cs.getPropertyValue("--chrome").trim().match(/[0-9a-f]{2}/gi) ?? ["ff", "ff", "ff"]).map((x) => parseInt(x, 16));
  root.toggleAttribute("data-dark-chrome", 0.2126 * r + 0.7152 * g + 0.0722 * b < 90);
  setAmbient(look.themeId ?? settings.appearance.preset, look.base, look.ambient ?? settings.appearance.ambient ?? defaultAmount());
  // Cache for the pre-paint script in index.html (no flash on start).
  localStorage.setItem("look", JSON.stringify({ base: look.base, vars: look.vars ?? {} }));
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyLook());

/** Full color set of a theme, for drawing its picture. */
function colorsOf(base, vars) {
  const dark = base === "dark" || (base === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  return { ...BASE_COLORS[dark ? "dark" : "light"], ...vars };
}

// ---------- pictures of the window ----------

/** Small picture of a theme: tab strip, sidebar, list with folders and a selection. */
function themePicture(base, vars) {
  const pic = (c) => {
    const p = el("div", { class: "tp" },
      el("i", { class: "tp-top" }),
      el("i", { class: "tp-side" }),
      el("i", { class: "tp-list" },
        el("b", { class: "f" }), el("b", { class: "s" }), el("b", { class: "f" }), el("b", {})));
    for (const [k, v] of Object.entries(c)) p.style.setProperty(k, v);
    return p;
  };
  if (base !== "system") return pic(colorsOf(base, vars));
  // "Follow the PC": half light, half dark.
  return el("div", { class: "tp-split" }, pic(BASE_COLORS.light), pic(BASE_COLORS.dark));
}

/** Bigger picture of the window whose parts can be clicked to recolor them. */
function windowPicture() {
  const part = (cls, v, ...kids) => el("div", { class: "wp-part " + cls, dataset: { var: v }, title: LABEL[v] }, ...kids);
  const name = (stem, ext) => el("span", {}, el("span", { class: "wp-part wp-text", dataset: { var: "--text" }, title: LABEL["--text"] }, stem),
    ext ? el("span", { class: "wp-part wp-ext", dataset: { var: "--ext" }, title: LABEL["--ext"] }, ext) : null);
  const folder = () => el("span", { class: "wp-part wp-folder", dataset: { var: "--folder" }, title: LABEL["--folder"] });
  const meta = (s) => el("span", { class: "wp-part wp-muted", dataset: { var: "--muted" }, title: LABEL["--muted"] }, s);
  return el("div", { class: "wp" },
    part("wp-chrome", "--chrome", el("div", { class: "wp-tab wp-part", dataset: { var: "--panel" }, title: LABEL["--panel"] })),
    el("div", { class: "wp-tool" },
      part("wp-input", "--bg"),
      el("span", { class: "wp-part wp-line", dataset: { var: "--border" }, title: LABEL["--border"] })),
    el("div", { class: "wp-mid" },
      part("wp-side", "--panel2"),
      part("wp-list", "--panel",
        el("div", { class: "wp-row" }, folder(), name("Documents"), meta("2 KB")),
        el("div", { class: "wp-row wp-part wp-sel", dataset: { var: "--sel" }, title: LABEL["--sel"] },
          el("span", { class: "wp-part wp-accent", dataset: { var: "--accent" }, title: LABEL["--accent"] }),
          el("span", { class: "wp-part wp-seltext", dataset: { var: "--sel-text" }, title: LABEL["--sel-text"] }, "report.pdf")),
        el("div", { class: "wp-row wp-part wp-hover", dataset: { var: "--hover" }, title: LABEL["--hover"] }, folder(), name("Pictures"), meta("5 MB")),
        el("div", { class: "wp-row" }, el("span", { class: "wp-file" }), name("photo", ".jpg"), meta("1 MB")))));
}

// ---------- editor dialog ----------
let draft = null; // look being edited; shown and saved as it changes
let themeId = null; // theme the draft is based on

let opened = null; // look and spacing when the pane opened, for 元に戻す
let onDirty = () => {};

/**
 * The look section of the settings. Changes show and save at once;
 * `dirty(changed)` tells the settings window whether 元に戻す applies.
 */
export function buildLookPane(dirty = () => {}) {
  onDirty = dirty;
  const d = el("div", { id: "appearance" },
    el("div", {},
      el("fieldset", {}, el("legend", {}, "テーマ"), el("div", { id: "ap-themes" })),
      el("fieldset", {}, el("legend", {}, "背景"),
        el("div", { class: "ap-bg" },
          el("button", { type: "button", id: "ap-thumb", title: "画像を選ぶ" },
            uiIcon("plus", "ti plus"),
            el("span", { id: "ap-thumb-clear", class: "corner-x", title: "外す" }, uiIcon("close"))),
          el("div", { id: "ap-strength", class: "ap-strength" },
            el("i", { class: "weak" }),
            el("input", { type: "range", id: "ap-strength-range", min: "0", max: "1", step: "0.01", "aria-label": "画像の強さ" }),
            el("i", { class: "strong" })))),
      el("fieldset", {}, el("legend", {}, "動き"),
        el("div", { class: "ap-strength ap-motion" },
          el("span", { class: "dots few" }, el("b")),
          el("input", { type: "range", id: "ap-ambient", class: "slider", min: "0", max: "1", step: "0.01", "aria-label": "動きの量" }),
          el("span", { class: "dots many" }, el("b"), el("b"), el("b")))),
      el("fieldset", {}, el("legend", {}, "間隔"),
        el("div", { class: "ap-spacing" },
          el("span", { class: "sp-label" }, "詳細"),
          el("div", { class: "ap-strength" },
            el("span", { class: "lines tight" }, el("b"), el("b"), el("b")),
            el("input", { type: "range", id: "ap-sp-details", min: "0", max: "1", step: "0.01", "aria-label": "詳細の行の間隔" }),
            el("span", { class: "lines loose" }, el("b"), el("b"), el("b"))),
          el("span", { class: "sp-label" }, "ボックス"),
          el("div", { class: "ap-strength" },
            el("span", { class: "boxes tight" }, el("b"), el("b"), el("b"), el("b")),
            el("input", { type: "range", id: "ap-sp-boxes", min: "0", max: "1", step: "0.01", "aria-label": "ボックスの間隔" }),
            el("span", { class: "boxes loose" }, el("b"), el("b"), el("b"), el("b"))))),
      el("details", { id: "ap-colors" },
        el("summary", {}, "色を細かく変える",
          el("button", { type: "button", id: "ap-colors-reset", class: "reset", title: "テーマの色に戻す" }, "↺")),
        el("div", { class: "ap-wp-wrap" }, windowPicture(),
          el("div", { id: "ap-pop", class: "ap-pop", hidden: true },
            el("div", { class: "ap-pop-name" }),
            el("div", { class: "ap-pop-swatches" }))))));
  return d;
}

/** Wire the pane once it is in the document. */
export function startLookPane(d) {
  draft = structuredClone(currentLook());
  themeId = themeById(settings.appearance.preset).id;
  draft.themeId = themeId;
  draft.ambient = amountValue(settings.appearance.ambient ?? defaultAmount());
  opened = { draft: structuredClone(draft), themeId, spacing: { ...(settings.view.spacing ?? {}) } };

  // Themes
  $("ap-themes").addEventListener("click", async (ev) => {
    const x = ev.target.closest(".corner-x");
    const card = ev.target.closest(".theme");
    if (x && card) return deleteTheme(card.dataset.id);
    if (card?.dataset.add !== undefined) return saveTheme();
    // A double click on an own theme's name renames it.
    if (card && ev.detail === 2 && ev.target.closest(".name") && card.dataset.id.startsWith("u-")) return renameTheme(card.dataset.id);
    if (card) chooseTheme(card.dataset.id);
  });

  // Background
  $("ap-thumb").onclick = async (ev) => {
    if (ev.target.closest("#ap-thumb-clear")) { draft.image = ""; return refresh(); }
    const path = await invoke("pick_image").catch((e) => { toast("画像を選べなかった: " + e); return null; });
    if (path) { draft.image = path; refresh(); }
  };
  $("ap-strength-range").oninput = (ev) => { draft.imageStrength = +ev.target.value; paintSlider(ev.target); applyLook(draft); };
  $("ap-strength-range").onchange = commitLook;

  for (const k of ["details", "boxes"]) {
    $("ap-sp-" + k).oninput = (ev) => {
      settings.view.spacing = { ...(settings.view.spacing ?? {}), [k]: +ev.target.value };
      paintSlider(ev.target);
      dispatchEvent(new Event("tsukimi-layout"));
    };
    $("ap-sp-" + k).onchange = commitLook;
  }
  $("ap-ambient").oninput = (ev) => { draft.ambient = +ev.target.value; paintSlider(ev.target); applyLook(draft); };
  $("ap-ambient").onchange = commitLook;

  // Colors: click a part of the window picture.
  const pop = $("ap-pop");
  d.querySelector(".wp").addEventListener("click", (ev) => {
    const part = ev.target.closest(".wp-part");
    if (part) openSwatches(part);
  });
  pop.querySelector(".ap-pop-swatches").addEventListener("click", (ev) => {
    const c = ev.target.dataset.color;
    if (c) setColor(pop.dataset.var, c);
  });
  pop.addEventListener("input", (ev) => { if (ev.target.type === "color") setColor(pop.dataset.var, ev.target.value); });
  $("ap-colors").addEventListener("toggle", () => { if (!$("ap-colors").open) closeSwatches(); });
  $("ap-colors-reset").onclick = (ev) => {
    ev.preventDefault(); // do not toggle the <details>
    draft.vars = { ...themeById(themeId).vars };
    draft.base = themeById(themeId).base;
    closeSwatches(); refresh();
  };
  d.addEventListener("click", (ev) => {
    if (!pop.hidden && !ev.target.closest(".ap-pop") && !ev.target.closest(".wp")) closeSwatches();
  });

  refresh();
}

/** Keep what the pane shows as the saved look. */
function commitLook() {
  settings.appearance.preset = themeId;
  const theme = themeById(themeId);
  const same = draft.base === theme.base && JSON.stringify(draft.vars) === JSON.stringify(theme.vars) && !draft.image;
  const { themeId: _t, ambient, ...look } = draft;
  settings.appearance.ambient = ambient;
  settings.appearance.custom = same ? null : { ...look, ...strengthToLook(draft.imageStrength) };
  saveSettings();
  onDirty(JSON.stringify([draft, settings.view.spacing ?? {}]) !== JSON.stringify([opened.draft, opened.spacing]));
}

/** Back to the look the settings opened with. */
export function revertLook() {
  if (!opened) return;
  draft = structuredClone(opened.draft);
  themeId = opened.themeId;
  settings.view.spacing = { ...opened.spacing };
  dispatchEvent(new Event("tsukimi-layout"));
  closeSwatches();
  refresh();
}

export function closeLookPane() {
  if (!opened) return;
  closeSwatches();
  opened = null;
  applyLook();
}

function chooseTheme(id) {
  const t = themeById(id);
  themeId = t.id;
  draft.themeId = t.id;
  // The theme sets the colors; the background image stays.
  draft.base = t.base;
  draft.vars = { ...t.vars };
  closeSwatches();
  refresh();
}

/** Saves the colours at once under a free name, typed over right away. */
function saveTheme() {
  const name = freshName("マイテーマ", [...BUILTIN, ...settings.appearance.presets].map((x) => x.name));
  const t = { id: "u-" + uid(), name, base: draft.base, vars: { ...draft.vars } };
  settings.appearance.presets.push(t);
  themeId = t.id;
  draft.themeId = t.id;
  saveSettings();
  refresh();
  renameTheme(t.id);
}

function renameTheme(id) {
  const t = settings.appearance.presets.find((x) => x.id === id);
  const span = $("ap-themes").querySelector(`.theme[data-id="${id}"] .name`);
  if (t && span) editInPlace(span, t.name, (n) => { t.name = n; saveSettings(); renderThemes(); });
}

function deleteTheme(id) {
  const a = settings.appearance;
  const i = a.presets.findIndex((p) => p.id === id);
  if (i < 0) return;
  const [gone] = a.presets.splice(i, 1);
  if (a.preset === id) a.preset = "system";
  if (themeId === id) themeId = "system";
  saveSettings();
  refresh();
  toast(`「${gone.name}」を消した`);
}

/** The draft's colors differ from the theme it is based on. */
const colorsChanged = () => {
  const t = themeById(themeId);
  return draft.base !== t.base || JSON.stringify(draft.vars) !== JSON.stringify(t.vars);
};

function renderThemes() {
  const a = settings.appearance;
  const card = (t, own) => el("div", {
    class: "theme" + (t.id === themeId ? " on" + (colorsChanged() ? " changed" : "") : ""),
    dataset: { id: t.id }, title: t.name, role: "button", tabindex: "0",
  }, themePicture(t.base, t.vars), el("span", { class: "name" }, t.name),
  own ? el("span", { class: "corner-x", title: "削除" }, uiIcon("close")) : null);
  $("ap-themes").replaceChildren(
    ...BUILTIN.map((t) => card(t, false)),
    ...a.presets.map((t) => card(t, true)),
    el("div", { class: "theme add", dataset: { add: "" }, title: "今の色をテーマにする", role: "button", tabindex: "0" },
      el("div", { class: "tp-add" }, uiIcon("plus")), el("span", { class: "name" }, "")));
}

function renderBackground() {
  const thumb = $("ap-thumb");
  const has = !!draft.image;
  thumb.classList.toggle("has", has);
  thumb.style.backgroundImage = has ? `url("${convertFileSrc(draft.image)}")` : "";
  thumb.title = has ? draft.image : "画像を選ぶ";
  // No image, no slider: nothing to adjust yet.
  $("ap-strength").hidden = !has;
  const img = has ? `url("${convertFileSrc(draft.image)}")` : "";
  for (const i of $("ap-strength").querySelectorAll("i")) i.style.backgroundImage = img;
  $("ap-strength-range").value = draft.imageStrength;
}

/** The filled part of a slider's track follows its value. */
function paintSlider(input) {
  const v = (input.value - input.min) / (input.max - input.min || 1);
  input.style.setProperty("--fill", Math.round(v * 1000) / 10 + "%");
}

function refresh() {
  applyLook(draft);
  if (opened) commitLook();
  renderThemes();
  renderBackground();
  for (const k of ["details", "boxes"]) {
    const input = $("ap-sp-" + k);
    input.value = settings.view.spacing?.[k] ?? DEFAULT_SPACING;
    paintSlider(input);
  }
  $("ap-ambient").value = draft.ambient;
  paintSlider($("ap-ambient"));
  paintSlider($("ap-strength-range"));
  $("ap-colors-reset").hidden = !colorsChanged();
}

// ---------- swatches ----------

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

function hslToHex(h, s, l) {
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Lighter and darker steps of the current color, then the same lightness in other hues. */
function swatchesFor(hex) {
  const [h, s, l] = hexToHsl(hex);
  const shades = [-0.24, -0.12, 0, 0.12, 0.24].map((d) => hslToHex(h, s, Math.min(0.97, Math.max(0.03, l + d))));
  const sat = Math.max(s, 0.45);
  const hues = [0, 35, 50, 120, 200, 270].map((hh) => hslToHex(hh, sat, Math.min(0.85, Math.max(0.25, l))));
  return [...shades, ...hues];
}

function currentColor(v) {
  const c = getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  return /^#[0-9a-f]{6}$/i.test(c) ? c : "#888888";
}

function openSwatches(part) {
  const v = part.dataset.var;
  const pop = $("ap-pop");
  const wrap = pop.parentElement;
  for (const p of wrap.querySelectorAll(".wp-part.picked")) p.classList.remove("picked");
  part.classList.add("picked");
  pop.dataset.var = v;
  pop.querySelector(".ap-pop-name").textContent = LABEL[v];
  const cur = currentColor(v);
  const sw = swatchesFor(cur).map((c) =>
    el("i", { dataset: { color: c }, class: c === cur ? "cur" : "", style: `background:${c}` }));
  // Row 1: lighter/darker steps and "any color"; row 2: other hues.
  const more = el("input", { type: "color", class: "ap-pop-more", title: "ほかの色", value: cur });
  pop.querySelector(".ap-pop-swatches").replaceChildren(...sw.slice(0, 5), more, ...sw.slice(5));
  // Beside the clicked part, with its arrow pointing at it.
  const w = wrap.getBoundingClientRect(), r = part.getBoundingClientRect();
  pop.hidden = false;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const right = r.right - w.left + 12;
  const leftSide = right + pw > w.width;
  const x = leftSide ? Math.max(0, r.left - w.left - pw - 12) : right;
  const y = Math.min(Math.max(0, r.top - w.top + r.height / 2 - 18), w.height - ph);
  pop.style.left = x + "px";
  pop.style.top = y + "px";
  pop.style.setProperty("--arrow-y", Math.max(10, Math.min(ph - 10, r.top - w.top + r.height / 2 - y)) + "px");
  pop.classList.toggle("from-right", leftSide);
  pop.classList.remove("in");
  void pop.offsetWidth; // restart the opening motion
  pop.classList.add("in");
}

function closeSwatches() {
  const pop = $("ap-pop");
  if (!pop) return;
  pop.hidden = true;
  pop.classList.remove("in");
  for (const p of document.querySelectorAll(".wp-part.picked")) p.classList.remove("picked");
}

function setColor(v, c) {
  draft.vars = { ...draft.vars, [v]: c };
  applyLook(draft);
  commitLook();
  $("ap-colors-reset").hidden = !colorsChanged();
  renderThemes();
  for (const i of $("ap-pop").querySelectorAll(".ap-pop-swatches i")) i.classList.toggle("cur", i.dataset.color === c);
}

export function setBackgroundImage(path) {
  const look = structuredClone(currentLook());
  look.image = path;
  settings.appearance.custom = { ...look, ...strengthToLook(look.imageStrength) };
  saveSettings();
  applyLook();
  toast("背景画像にした");
}
