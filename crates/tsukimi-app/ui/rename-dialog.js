// Batch rename dialog: live preview of the rule, saved rule presets, and a
// single backend call that renames everything as one undoable step.

import { $, el, invoke, settings, saveSettings, toast, baseName, uid, editInPlace } from "./common.js";
import { freshName } from "./inline-name.js";
import { applyRule, DEFAULT_RULE } from "./rename-rules.js";

const FIELDS = {
  template: "rn-template", find: "rn-find", replace: "rn-replace", regex: "rn-regex", caseSensitive: "rn-case",
  start: "rn-start", step: "rn-step", pad: "rn-pad", caseMode: "rn-casemode", extMode: "rn-extmode",
};

let current = null; // { items, existing, folder, onDone }
let rows = [];

function readRule() {
  const r = {};
  for (const [k, id] of Object.entries(FIELDS)) {
    const input = $(id);
    r[k] = input.type === "checkbox" ? input.checked : input.type === "number" ? Number(input.value) || 0 : input.value;
  }
  if (!r.step) r.step = 1;
  return r;
}

function writeRule(rule) {
  const r = { ...DEFAULT_RULE, ...rule };
  for (const [k, id] of Object.entries(FIELDS)) {
    const input = $(id);
    if (input.type === "checkbox") input.checked = !!r[k];
    else input.value = r[k];
  }
}

function preview() {
  const rule = readRule();
  rows = applyRule(rule, current.items, current.existing);
  const bad = rows.filter((r) => r.problem).length;
  const changed = rows.filter((r) => !r.problem && r.from !== r.to).length;
  const shown = rows.slice(0, 500);
  $("rn-preview").replaceChildren(el("table", {}, ...shown.map((r) =>
    el("tr", { class: r.problem ? "bad" : r.from === r.to ? "same" : "" },
      el("td", {}, r.from), el("td", { class: "arrow" }, "→"), el("td", { class: "to" }, r.to),
      el("td", { class: "problem" }, r.problem ?? "")))));
  if (rows.length > shown.length) $("rn-preview").append(el("div", { class: "empty" }, `ほか ${rows.length - shown.length} 件`));
  $("rn-summary").textContent = bad ? `${bad} 件に問題があるので変更できない` : `${changed} 件を変更する`;
  $("rn-apply").disabled = bad > 0 || changed === 0;
}

// The saved rule's name is typed where the list stands, which comes back after.
function renamePreset(p) {
  const sel = $("rn-presets");
  const span = el("span", { class: "rn-name-edit" }, p.name);
  sel.hidden = true;
  sel.after(span);
  editInPlace(span, p.name, (n) => { p.name = n; saveSettings(); fillPresets(); sel.value = p.id; },
    () => { span.remove(); sel.hidden = false; });
}

function fillPresets() {
  $("rn-presets").replaceChildren(el("option", { value: "" }, "保存したルール…"),
    ...settings.rename.presets.map((p) => el("option", { value: p.id }, p.name)));
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  $("rename-form").addEventListener("input", preview);
  $("rename-form").addEventListener("change", preview);
  for (const b of document.querySelectorAll("#rename [data-token]")) {
    b.onclick = () => {
      const t = $("rn-template");
      const pos = t.selectionStart ?? t.value.length;
      t.value = t.value.slice(0, pos) + b.dataset.token + t.value.slice(t.selectionEnd ?? pos);
      t.focus();
      t.setSelectionRange(pos + b.dataset.token.length, pos + b.dataset.token.length);
      preview();
    };
  }
  $("rn-presets").onchange = (ev) => {
    const p = settings.rename.presets.find((x) => x.id === ev.target.value);
    if (p) { writeRule(p.rule); preview(); }
  };
  $("rn-save").onclick = () => {
    const name = freshName("マイルール", settings.rename.presets.map((x) => x.name));
    const p = { id: uid(), name, rule: readRule() };
    settings.rename.presets.push(p);
    saveSettings(); fillPresets(); $("rn-presets").value = p.id;
    renamePreset(p);
    toast(`ルール「${name}」を保存した`);
  };
  $("rn-delete").onclick = () => {
    const id = $("rn-presets").value;
    const i = settings.rename.presets.findIndex((x) => x.id === id);
    if (i < 0) return;
    settings.rename.presets.splice(i, 1);
    saveSettings(); fillPresets();
  };
  $("rename").addEventListener("close", async () => {
    const d = $("rename");
    if (d.returnValue !== "ok" || !current) return;
    settings.rename.last = readRule();
    saveSettings();
    const items = rows
      .map((r, i) => [current.items[i].path, r.to, r.from])
      .filter(([, to, from]) => to !== from)
      .map(([path, to]) => [path, to]);
    const done = current.onDone;
    current = null;
    try {
      await invoke("rename_batch", { items });
      toast(`${items.length} 件の名前を変えた`);
    } catch (e) {
      toast("変更できなかった: " + e);
    }
    done();
  });
}

/**
 * entries: the selected entries in on-screen order. folderEntries: every
 * entry in the folder (to detect clashes with files outside the selection).
 */
export function openBatchRename(entries, folderEntries, folderPath, onDone) {
  wire();
  const folderName = baseName(folderPath);
  current = {
    items: entries.map((e) => ({ name: e.name, kind: e.kind, modified_unix_ms: e.modified_unix_ms, path: e.path, parent: folderName })),
    existing: folderEntries.map((e) => e.name),
    onDone,
  };
  $("rename-count").textContent = `（${entries.length} 件）`;
  fillPresets();
  writeRule(settings.rename.last ?? DEFAULT_RULE);
  const d = $("rename");
  d.returnValue = "";
  d.showModal();
  preview();
  $("rn-template").focus();
}
