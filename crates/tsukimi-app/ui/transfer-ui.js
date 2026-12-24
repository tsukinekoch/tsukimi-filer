// Copy / cut / paste, conflict choice, and the job panel with progress
// and cancel. All disk work happens in background jobs; this file only
// starts them and draws their progress.

import { $, el, invoke, settings, saveSettings, toast, fmtSize, baseName, parentOf, isVirtual } from "./common.js";
import { isDenied, retryElevated } from "./elevate.js";
import { uiIcon } from "./icons.js";

const listen = window.__TAURI__.event.listen;
export const DEFAULT_DUP = "{name} ({n}){ext}";

/** Paths currently cut (shown dimmed until pasted). */
export const cutPaths = new Set();
let onChange = () => {};
const jobs = new Map(); // id -> last JobEvent

export function initTransfers(hooks) {
  onChange = hooks.onChange;
  listen("job", (ev) => {
    const j = ev.payload;
    jobs.set(j.id, j);
    renderJobs();
    if (j.state !== "running") finished(j);
  });
}

// ---------- clipboard ----------
export async function copyToClipboard(entries, cut) {
  if (!entries.length) return;
  const paths = entries.map((e) => e.path);
  try {
    await invoke("clipboard_set", { paths, cut });
  } catch (e) {
    return toast("クリップボードに入れられなかった: " + e);
  }
  cutPaths.clear();
  if (cut) for (const p of paths) cutPaths.add(p);
  onChange();
  toast(`${paths.length} 個を${cut ? "切り取った" : "コピーした"}`);
}

export async function paste(dest) {
  if (isVirtual(dest)) return toast("ここには貼り付けられない");
  let clip;
  try { clip = await invoke("clipboard_get"); } catch (e) { return toast("クリップボードを読めなかった: " + e); }
  if (!clip.paths.length) return toast("貼り付けるファイルがない");
  const mode = clip.cut ? "move" : "copy";
  const started = await transfer(clip.paths, dest, mode);
  if (started && clip.cut) {
    // Like Explorer: cut + paste empties the clipboard.
    invoke("clipboard_clear");
    cutPaths.clear();
    onChange();
  }
}

// ---------- transfer ----------
/** Returns true if a job was started. */
export async function transfer(sources, dest, mode) {
  if (isVirtual(dest)) { toast("ここには置けない"); return false; }
  sources = sources.filter((p) => !(mode === "move" && parentOf(p) === dest));
  if (!sources.length) return false;
  let plan;
  try { plan = await invoke("plan_transfer", { sources, dest }); }
  catch (e) { toast("始められなかった: " + e); return false; }
  let conflict = { type: "keep_both", template: settings.transfer?.duplicateTemplate || DEFAULT_DUP };
  if (plan.conflicts.length) {
    conflict = await askConflict(plan.conflicts, dest);
    if (!conflict) return false;
  }
  const id = await invoke("start_transfer", { sources, dest, mode, conflict });
  started.set(id, { dest, mode });
  return true;
}

function askConflict(names, dest) {
  return new Promise((resolve) => {
    let d = $("conflict");
    if (!d) {
      d = el("dialog", { id: "conflict" }, el("form", { method: "dialog" },
        el("h2", { id: "cf-title" }),
        el("div", { id: "cf-list" }),
        el("label", { class: "cf-template" }, "両方残すときの名前 ",
          el("input", { id: "cf-template", spellcheck: "false", autocomplete: "off" })),
        el("div", { class: "cf-help" }, "{name} 元の名前、{n} 番号、{ext} 拡張子。例：{name} ({n}){ext} → 写真 (1).jpg ／ {name}_{n}{ext} → 写真_1.jpg"),
        el("menu", {},
          el("button", { value: "cancel" }, "キャンセル"),
          el("button", { value: "skip" }, "スキップ"),
          el("button", { value: "replace" }, "置き換える"),
          el("button", { value: "keep", class: "primary" }, "両方残す"))));
      document.body.append(d);
    }
    $("cf-title").textContent = `「${baseName(dest)}」に同じ名前が ${names.length} 個ある`;
    $("cf-list").replaceChildren(...names.slice(0, 8).map((n) => el("div", {}, n)),
      ...(names.length > 8 ? [el("div", { class: "more" }, `ほか ${names.length - 8} 個`)] : []));
    $("cf-template").value = settings.transfer?.duplicateTemplate || DEFAULT_DUP;
    d.returnValue = "";
    d.onclose = () => {
      const v = d.returnValue;
      if (v === "keep") {
        const template = $("cf-template").value.includes("{n}") ? $("cf-template").value : DEFAULT_DUP;
        settings.transfer = { ...(settings.transfer ?? {}), duplicateTemplate: template };
        saveSettings();
        resolve({ type: "keep_both", template });
      } else if (v === "skip") resolve({ type: "skip" });
      else if (v === "replace") resolve({ type: "replace" });
      else resolve(null);
    };
    $("cf-template").onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); d.close("keep"); } };
    d.showModal();
    d.querySelector("button.primary").focus();
  });
}

// ---------- job panel ----------
const started = new Map(); // job id -> { dest, mode }

function finished(j) {
  const o = j.outcome ?? {};
  const info = started.get(j.id);
  started.delete(j.id);
  const denied = (o.errors ?? []).filter(([, msg]) => isDenied(msg)).map(([p]) => p);
  if (info && denied.length) {
    retryElevated({ op: info.mode, paths: denied, dest: info.dest }, info.mode === "move" ? "移動" : "コピー")
      .then((ran) => ran && onChange({ refresh: true }));
  }
  if (j.state === "failed") toast(`${j.title}：失敗した（${j.error}）`);
  else if (j.state === "cancelled" && (j.kind === "zip" || j.kind === "unzip")) toast(`${j.title}：途中でやめた（作りかけは消した）`);
  else if (j.state === "cancelled") toast(`${j.title}：途中でやめた`);
  else if (o.errors?.length) toast(`${j.title}：${o.errors.length} 個できなかった（${o.errors[0][1]}）`);
  else if (o.skipped?.length && j.kind === "unzip") toast(`${j.title}：${o.skipped.length} 個は危ない名前なので展開しなかった`);
  else if (o.skipped?.length) toast(`${j.title}：完了（${o.skipped.length} 個スキップ）`);
  onChange({ refresh: true });
  // Keep a finished job visible briefly, then remove it.
  setTimeout(() => { jobs.delete(j.id); renderJobs(); }, j.state === "done" && !o.errors?.length ? 1500 : 6000);
}

let last = new Map(); // id -> { t, bytes } for speed
function renderJobs() {
  let box = $("jobs");
  if (!box) { box = el("div", { id: "jobs" }); document.body.append(box); }
  box.replaceChildren(...[...jobs.values()].map((j) => {
    const p = j.progress;
    const pct = p.total_bytes ? Math.min(100, (p.done_bytes / p.total_bytes) * 100) : (j.state === "running" ? 0 : 100);
    const now = performance.now();
    const prev = last.get(j.id);
    let speed = "";
    if (prev && now > prev.t && j.state === "running") {
      const bps = ((p.done_bytes - prev.bytes) / (now - prev.t)) * 1000;
      if (bps > 0) {
        const left = (p.total_bytes - p.done_bytes) / bps;
        speed = ` ・ ${fmtSize(bps)}/秒 ・ 残り ${left < 60 ? Math.ceil(left) + " 秒" : Math.ceil(left / 60) + " 分"}`;
      }
    }
    if (!prev || now - prev.t > 1000) last.set(j.id, { t: now, bytes: p.done_bytes });
    const status = { running: "", done: "完了", cancelled: "中止", failed: "失敗" }[j.state];
    return el("div", { class: "job " + j.state },
      el("div", { class: "job-head" },
        el("span", { class: "job-title" }, j.title),
        j.state === "running" ? el("button", { title: "中止", onclick: () => invoke("cancel_job", { id: j.id }) }, uiIcon("close")) : el("span", { class: "job-state" }, status)),
      el("div", { class: "bar" }, el("div", { style: `width:${pct}%` })),
      el("div", { class: "job-meta" },
        `${fmtSize(p.done_bytes)} / ${fmtSize(p.total_bytes)} ・ ${p.done_files} / ${p.total_files} 個${speed}`),
      p.current && j.state === "running" ? el("div", { class: "job-current", title: p.current }, baseName(p.current)) : null);
  }));
  box.hidden = jobs.size === 0;
}
