// Speed and memory measurement, started from Settings > バージョンと更新.
// Works on generated files in a temporary folder and gives a plain-text
// result to copy. The result holds numbers only: no user, folder or file
// names.

import { el, invoke, toast } from "./common.js";

let hooks = null;
export function initBench(h) { hooks = h; }

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
const ms = (v) => `${Math.round(v)} ms`;
const mb = (v) => `${Math.round(v)} MB`;
const frame = () => new Promise((r) => requestAnimationFrame(r));
const wait = (t) => new Promise((r) => setTimeout(r, t));

async function timed(fn) { const t = performance.now(); await fn(); return performance.now() - t; }

/** Scroll the list for `seconds` and collect the time between frames. */
async function scrollFrames(list, seconds) {
  list.scrollTop = 0;
  await frame();
  const gaps = [];
  let last = performance.now();
  const end = last + seconds * 1000;
  while (performance.now() < end) {
    list.scrollTop = list.scrollTop + 90 >= list.scrollHeight - list.clientHeight ? 0 : list.scrollTop + 90;
    await frame();
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }
  return gaps;
}

export async function runBench(onStep) {
  const back = hooks.currentPath();
  const out = { steps: [] };
  let prep = null;
  try {
    onStep("準備中（テスト用のファイルを作成）");
    prep = await invoke("bench_prepare");
    const marks = await invoke("bench_marks");

    onStep("フォルダを開く");
    const reads = [], shows = [];
    for (let i = 0; i < 3; i++) {
      reads.push(await timed(() => invoke("list_dir", { path: prep.big })));
      shows.push(await timed(() => hooks.openAndWait(prep.big)));
    }

    onStep("スクロール");
    const gaps = await scrollFrames(hooks.list(), 3);
    const typical = median(gaps);

    onStep("検索");
    const searches = [];
    for (let i = 0; i < 3; i++) {
      searches.push(await timed(() => invoke("search", { root: prep.tree, query: "item-17-03", offsetMin: -new Date().getTimezoneOffset() })));
    }

    onStep("新しいウィンドウ");
    let win = null;
    try { win = await invoke("bench_window", { path: prep.big }); } catch { /* reported as not measured */ }

    onStep("コピー（Tsukimi と Windows を交互に）");
    const copy = await invoke("bench_copy", { root: prep.root, src: prep.copy_src });

    onStep("メモリ");
    await hooks.openAndWait(back);
    await wait(1500);
    const mem = await invoke("bench_memory");
    let memMin = null;
    const w = window.__TAURI__?.window?.getCurrentWindow?.();
    if (w) {
      onStep("メモリ（最小化して 8 秒後）");
      await w.minimize();
      await wait(8000);
      memMin = await invoke("bench_memory");
      await w.unminimize();
      await w.setFocus();
    }

    out.text = report({ prep, marks, reads, shows, gaps, typical, searches, win, copy, mem, memMin });
  } finally {
    if (hooks.currentPath() !== back) await hooks.openAndWait(back).catch(() => {});
    if (prep) await invoke("bench_cleanup", { root: prep.root }).catch(() => {});
  }
  return out.text;
}

function report(r) {
  const fps = 1000 / (r.typical || 16.7);
  const slow = r.gaps.filter((g) => g > Math.max(34, r.typical * 2)).length;
  const ua = navigator.userAgent;
  const os = ua.includes("Windows") ? "Windows" : ua.includes("Linux") ? "Linux" : "other";
  const copyMB = r.prep.copy_bytes / 1024 / 1024;
  const speed = (t) => `${(copyMB / (t / 1000)).toFixed(0)} MB/s`;
  const memLine = (m) => `${mb(m.app_mb + m.view_mb)}（本体 ${mb(m.app_mb)}、画面 ${mb(m.view_mb)}・${m.view_processes} プロセス）`;
  const lines = [
    `Tsukimi ${r.marks.version ? "v" + r.marks.version : "開発版"} の計測`,
    `${os}、論理 CPU ${navigator.hardwareConcurrency}、表示倍率 ${Math.round(devicePixelRatio * 100)}%`,
    "",
    "[Tsukimi のみ]",
    `起動から一覧の表示まで: ${r.marks.startup_ms != null ? ms(r.marks.startup_ms) : "未計測（この起動は常駐から）"}`,
    `常駐中に新しいウィンドウの一覧が出るまで: ${r.win != null ? ms(r.win) : "未計測"}`,
    `${r.prep.big_count.toLocaleString()} 個のフォルダを開く: ${ms(median(r.shows))}（読み取り ${ms(median(r.reads))}）`,
    `スクロール: ${fps.toFixed(0)} fps、遅いフレーム ${slow}/${r.gaps.length}（95% は ${ms(pct(r.gaps, 0.95))} 以内）`,
    `名前で検索（${r.prep.tree_count.toLocaleString()} 個から）: ${ms(median(r.searches))}`,
    "",
    "[エクスプローラーと同じ条件で比較できるもの]",
    `コピー（${r.prep.copy_files} 個・${copyMB.toFixed(0)} MB）: Tsukimi ${ms(r.copy.tsukimi_ms)}（${speed(r.copy.tsukimi_ms)}）` +
      (r.copy.shell_ms != null ? ` / Windows のコピー ${ms(r.copy.shell_ms)}（${speed(r.copy.shell_ms)}）` : ""),
    "",
    "[参考（そのままは比較できないもの）]",
    `メモリ: ${memLine(r.mem)}`,
    r.memMin ? `メモリ（最小化して 8 秒後）: ${memLine(r.memMin)}` : null,
    r.mem.explorer_mb != null ? `エクスプローラー（タスクバーなども含む）: ${mb(r.mem.explorer_mb)}` : null,
    "エクスプローラーの起動・フォルダ表示・スクロール・検索は、自動で同じ条件にできないため未計測",
  ];
  return lines.filter((x) => x !== null).join("\n");
}

/** The button row in the About pane, and the result dialog. */
export function benchRow(closeSettings) {
  const btn = el("button", {}, "測る");
  btn.onclick = async () => {
    closeSettings();
    const note = el("div", { class: "bench-note" }, "計測中…");
    document.body.append(note);
    let text;
    try { text = await runBench((s) => { note.textContent = `計測中… ${s}`; }); }
    catch (e) { note.remove(); return toast("計測できなかった: " + e); }
    note.remove();
    showResult(text);
  };
  return el("div", { class: "sys-row" },
    el("div", {}, el("div", { class: "sys-label" }, "速さとメモリを測る")),
    btn);
}

function showResult(text) {
  const area = el("textarea", { class: "bench-out", readonly: true, spellcheck: false });
  area.value = text;
  const d = el("dialog", { class: "confirm bench" },
    el("form", { method: "dialog" },
      el("h2", {}, "計測の結果"),
      area,
      el("menu", {},
        el("button", { value: "close" }, "閉じる"),
        el("button", { type: "button", class: "primary", onclick: async () => {
          try { await navigator.clipboard.writeText(text); toast("コピーした"); }
          catch { area.select(); document.execCommand("copy"); toast("コピーした"); }
        } }, "コピー"))));
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
}
