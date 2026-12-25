// One settings window, with the sections on the left. Everything takes
// effect as soon as it is changed.

import { $, el, settings, saveSettings, toast } from "./common.js";
import { uiIcon } from "./icons.js";
import { buildLookPane, startLookPane, revertLook, closeLookPane } from "./appearance.js";
import { renderSystem } from "./system-ui.js";
import { renderShortcuts } from "./shortcuts-ui.js";
import { renderAbout } from "./update-ui.js";
import { renderAi, openTour } from "./ai-ui.js";

const IS_WINDOWS = navigator.userAgent.includes("Windows");

const SECTIONS = [
  ["look", "見た目"],
  ["files", "ファイルの操作"],
  ["keys", "ショートカット"],
  ["ai", "AI 連携"],
  ...(IS_WINDOWS ? [["system", "Windows との連携"]] : [["system", "常駐と起動"]]),
  ["about", "バージョンと更新"],
];

let hooks = { onChange: () => {} };
export function initSettings(h) { hooks = h; }

export function openSettings(section = "look") {
  $("settings")?.close();
  const nav = el("nav", { class: "st-nav" });
  const title = el("h3", {});
  const tools = el("div", { class: "ld-tools" });
  const pane = el("div", { class: "st-pane" });
  const d = el("dialog", { id: "settings", class: "list-dialog" },
    el("div", { class: "ld-head" }, el("h2", {}, "設定"), el("div", { class: "ld-tools" }),
      el("button", { class: "ld-close", title: "閉じる (Esc)", "aria-label": "閉じる", onclick: () => d.close() }, uiIcon("close"))),
    el("div", { class: "st-body" }, nav,
      el("div", { class: "st-main" }, el("div", { class: "st-head" }, title, tools), pane)));
  let keys = null; // the keys section while it is shown

  const show = async (id) => {
    if (current === "look") closeLookPane();
    current = id;
    keys = null;
    for (const b of nav.children) b.classList.toggle("on", b.dataset.id === id);
    title.textContent = SECTIONS.find((s) => s[0] === id)?.[1] ?? "";
    tools.replaceChildren();
    pane.replaceChildren();
    pane.scrollTop = 0;
    if (id === "look") {
      const revert = el("button", { hidden: true, onclick: () => { revertLook(); revert.hidden = true; } }, "開いたときに戻す");
      tools.append(revert);
      const p = buildLookPane((dirty) => { revert.hidden = !dirty; });
      pane.append(p);
      startLookPane(p);
    } else if (id === "files") renderFiles(pane);
    else if (id === "keys") keys = renderShortcuts(pane, tools);
    else if (id === "system") await renderSystem(pane);
    else if (id === "about") await renderAbout(pane);
    else if (id === "ai") await renderAi(pane, { openTour: () => openTour({ openHistory: hooks.openHistory }) });
  };
  let current = null;
  nav.append(...SECTIONS.map(([id, label]) => el("button", { dataset: { id }, onclick: () => show(id) }, label)));

  d.addEventListener("keydown", (ev) => keys?.onKey(ev), true);
  d.addEventListener("cancel", (ev) => { if (keys?.busy()) ev.preventDefault(); });
  d.onclose = () => { if (current === "look") closeLookPane(); d.remove(); hooks.onChange(); };
  document.body.append(d);
  d.showModal();
  show(SECTIONS.some((s) => s[0] === section) ? section : "look");
}

function row(label, control) {
  return el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, label)), control);
}

function choice(options, value, onpick) {
  const box = el("div", { class: "seg" });
  const draw = (v) => box.replaceChildren(...options.map(([k, label]) =>
    el("button", { class: k === v ? "on" : "", onclick: () => { onpick(k); draw(k); } }, label)));
  draw(value);
  return box;
}

function toggle(on, onchange) {
  const input = el("input", { type: "checkbox" });
  input.checked = on;
  input.onchange = () => onchange(input.checked);
  return el("label", { class: "switch" }, input, el("span"));
}

function renderFiles(pane) {
  pane.replaceChildren(...[
    IS_WINDOWS ? row("Delete の送り先", choice([["tsukimi", "Tsukimi のゴミ箱"], ["recycle", "Windows のごみ箱"]],
      settings.delete?.target === "recycle" ? "recycle" : "tsukimi",
      (k) => { settings.delete = { ...(settings.delete ?? {}), target: k }; saveSettings(); })) : null,
    row("隠しファイルを表示", toggle(!!settings.view.showHidden, (on) => { settings.view.showHidden = on; saveSettings(); hooks.onChange(); })),
    row("ボードの全体図", toggle(settings.view.boardMap !== false, (on) => { settings.view.boardMap = on; saveSettings(); hooks.onChange(); })),
    row("フォルダを先に並べる", toggle(settings.view.foldersFirst !== false, (on) => hooks.setFoldersFirst(on))),
    row("重複時の名前", (() => {
      const cur = () => settings.transfer?.duplicateTemplate ?? "{name} ({n})";
      const sample = el("span", { class: "dup-sample" });
      const show = (v) => { sample.textContent = v.replace(/\{ext\}/g, "").replace("{name}", "写真").replace("{n}", "1") + ".jpg"; };
      const input = el("input", { value: cur(), spellcheck: "false", "aria-label": "重複時の名前" });
      input.oninput = () => show(input.value);
      input.onchange = () => {
        const v = input.value.replace(/\{ext\}/g, "").trim();
        if (!v.includes("{n}")) { toast("{n} を入れてください"); input.value = cur(); show(cur()); return; }
        input.value = v;
        settings.transfer = { ...(settings.transfer ?? {}), duplicateTemplate: v };
        saveSettings();
      };
      show(cur());
      return el("span", { class: "dup-row" }, input, sample);
    })()),
    row("Tsukimi のゴミ箱", el("button", { onclick: () => { $("settings").close(); hooks.openTrash(); } }, "開く")),
  ].filter(Boolean));
}
