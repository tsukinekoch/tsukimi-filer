// Colors, background image and presets.
//
// A look = base theme (light/dark/system) + CSS variable overrides +
// optional background image. Built-in presets are read-only; the person's
// own presets are full snapshots stored in settings.

import { $, el, settings, saveSettings, convertFileSrc, toast, ask, uid } from "./common.js";

export const VARS = [
  ["--chrome", "一番奥の背景（タブの後ろ）"],
  ["--panel", "ファイル一覧・タブ"],
  ["--panel2", "サイドバー・下のバー"],
  ["--bg", "入力欄"],
  ["--text", "文字"],
  ["--muted", "うすい文字"],
  ["--ext", "拡張子"],
  ["--folder", "フォルダの色"],
  ["--accent", "強調色"],
  ["--sel", "選択中の背景"],
  ["--sel-text", "選択中の文字"],
  ["--hover", "マウスを乗せた時"],
  ["--border", "区切り線"],
];

export const BUILTIN = [
  { id: "system", name: "システムに合わせる", base: "system", vars: {} },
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
];

/** The look currently chosen: { base, vars, image, imageOpacity, panelAlpha } */
function currentLook() {
  const a = settings.appearance;
  if (a.custom) return a.custom;
  const p = BUILTIN.find((b) => b.id === a.preset) ?? a.presets.find((b) => b.id === a.preset) ?? BUILTIN[0];
  return { base: p.base, vars: { ...p.vars }, image: p.image ?? "", imageOpacity: p.imageOpacity ?? 0.35, panelAlpha: p.panelAlpha ?? 0.85 };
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
  img.style.backgroundImage = hasImage ? `url("${convertFileSrc(look.image)}")` : "";
  img.style.opacity = hasImage ? look.imageOpacity : 0;
  // With an image, panels become see-through so the image shows.
  const alpha = hasImage ? look.panelAlpha : 1;
  const cs = getComputedStyle(root);
  for (const v of ["chrome", "panel", "panel2"]) {
    root.style.setProperty(`--${v}-bg`, hexToRgba(cs.getPropertyValue(`--${v}`), alpha));
  }
  // Cache for the pre-paint script in index.html (no flash on start).
  localStorage.setItem("look", JSON.stringify({ base: look.base, vars: look.vars ?? {} }));
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyLook());

// ---------- editor dialog ----------
let draft = null;

function buildDialog() {
  const d = el("dialog", { id: "appearance" },
    el("form", { method: "dialog" },
      el("h2", {}, "見た目の設定"),
      el("div", { class: "ap-row" },
        el("label", {}, "プリセット ", el("select", { id: "ap-preset" })),
        el("button", { type: "button", id: "ap-save" }, "今の見た目をプリセットに保存"),
        el("button", { type: "button", id: "ap-delete" }, "このプリセットを削除")),
      el("div", { class: "ap-row" },
        el("label", {}, "土台 ", el("select", { id: "ap-base" },
          el("option", { value: "system" }, "システムに合わせる"),
          el("option", { value: "light" }, "ライト"),
          el("option", { value: "dark" }, "ダーク")))),
      el("div", { id: "ap-vars" }),
      el("h3", {}, "背景画像"),
      el("div", { class: "ap-row" },
        el("input", { id: "ap-image", placeholder: "画像のパス（ファイルを右クリック →「背景画像にする」でも設定できる）", spellcheck: "false" }),
        el("button", { type: "button", id: "ap-image-clear" }, "外す")),
      el("div", { class: "ap-row" },
        el("label", {}, "画像の濃さ ", el("input", { type: "range", id: "ap-opacity", min: "0", max: "1", step: "0.05" })),
        el("label", {}, "パネルの不透明度 ", el("input", { type: "range", id: "ap-alpha", min: "0.3", max: "1", step: "0.05" }))),
      el("menu", {},
        el("button", { type: "button", id: "ap-reset" }, "プリセットに戻す"),
        el("button", { value: "cancel" }, "キャンセル"),
        el("button", { value: "ok" }, "決定"))));
  document.body.append(d);

  const varsBox = $("ap-vars");
  for (const [name, label] of VARS) {
    varsBox.append(el("label", { class: "ap-var" },
      el("input", { type: "color", dataset: { var: name } }), el("span", {}, label)));
  }
  varsBox.addEventListener("input", (ev) => {
    const v = ev.target.dataset.var;
    if (!v) return;
    draft.vars = { ...draft.vars, [v]: ev.target.value };
    applyLook(draft);
  });
  $("ap-base").onchange = (ev) => {
    draft.base = ev.target.value;
    applyLook(draft); fillColors();
  };
  $("ap-preset").onchange = (ev) => {
    settings.appearance.preset = ev.target.value;
    settings.appearance.custom = null;
    draft = structuredClone(currentLook());
    applyLook(draft); fillForm();
  };
  $("ap-image").onchange = (ev) => { draft.image = ev.target.value.trim(); applyLook(draft); };
  $("ap-image-clear").onclick = () => { draft.image = ""; $("ap-image").value = ""; applyLook(draft); };
  $("ap-opacity").oninput = (ev) => { draft.imageOpacity = +ev.target.value; applyLook(draft); };
  $("ap-alpha").oninput = (ev) => { draft.panelAlpha = +ev.target.value; applyLook(draft); };
  $("ap-reset").onclick = () => {
    settings.appearance.custom = null;
    draft = structuredClone(currentLook());
    applyLook(draft); fillForm();
  };
  $("ap-save").onclick = async () => {
    const name = await ask("プリセットの名前", "マイテーマ");
    if (!name) return;
    const p = { id: "u-" + uid(), name, ...structuredClone(draft) };
    settings.appearance.presets.push(p);
    settings.appearance.preset = p.id;
    settings.appearance.custom = null;
    saveSettings(); fillForm(); toast(`「${name}」を保存した`);
  };
  $("ap-delete").onclick = () => {
    const a = settings.appearance;
    const i = a.presets.findIndex((p) => p.id === a.preset);
    if (i < 0) return toast("最初からあるプリセットは消せない");
    a.presets.splice(i, 1);
    a.preset = "system"; a.custom = null;
    draft = structuredClone(currentLook());
    saveSettings(); applyLook(draft); fillForm();
  };
  d.addEventListener("close", () => {
    if (d.returnValue === "ok") {
      const base = currentLookWithoutCustom();
      const changed = JSON.stringify(base) !== JSON.stringify(draft);
      settings.appearance.custom = changed ? draft : null;
      saveSettings();
    }
    applyLook();
  });
  return d;
}

function currentLookWithoutCustom() {
  const saved = settings.appearance.custom;
  settings.appearance.custom = null;
  const l = currentLook();
  settings.appearance.custom = saved;
  return l;
}

function fillColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const input of $("ap-vars").querySelectorAll("input[type=color]")) {
    const v = cs.getPropertyValue(input.dataset.var).trim();
    if (/^#[0-9a-f]{6}$/i.test(v)) input.value = v;
  }
}

function fillForm() {
  const a = settings.appearance;
  const sel = $("ap-preset");
  sel.replaceChildren(
    ...BUILTIN.map((p) => el("option", { value: p.id }, p.name)),
    ...(a.presets.length ? [el("option", { disabled: true }, "── 自分のプリセット ──")] : []),
    ...a.presets.map((p) => el("option", { value: p.id }, p.name)));
  sel.value = a.preset;
  $("ap-base").value = draft.base;
  $("ap-image").value = draft.image ?? "";
  $("ap-opacity").value = draft.imageOpacity ?? 0.35;
  $("ap-alpha").value = draft.panelAlpha ?? 0.85;
  fillColors();
}

export function openAppearance() {
  const d = $("appearance") ?? buildDialog();
  draft = structuredClone(currentLook());
  d.returnValue = "";
  d.showModal();
  fillForm();
}

export function setBackgroundImage(path) {
  const look = structuredClone(currentLook());
  look.image = path;
  settings.appearance.custom = look;
  saveSettings();
  applyLook();
  toast("背景画像にした（見た目の設定で濃さを変えられる）");
}
