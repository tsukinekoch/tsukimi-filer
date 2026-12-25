// End-to-end check that a file dragged out of Tsukimi lands in a web page
// (Edge), the way a drag from Explorer does. Uses the real mouse.
//
//   node crates/tsukimi-app/e2e/drag-out.mjs path\to\tsukimi-app.exe

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = path.resolve(process.argv[2] ?? "target/release/tsukimi-app.exe");
const PORT = 9334, EPORT = 9335;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsukimi-drag-"));
const work = path.join(root, "work"), data = path.join(root, "data");
fs.mkdirSync(work); fs.mkdirSync(data);
fs.copyFileSync(path.join(here, "..", "icons", "32x32.png"), path.join(work, "pigeon.png"));
fs.writeFileSync(path.join(work, "note.txt"), "note\n");
// A board with the picture pinned as a card, opened again at start.
fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({ openGroups: [{ name: "G", color: "#5fcf8f", mode: "board", overlap: false,
  tabs: [{ path: work, rect: { x: 8, y: 8, w: 140, h: 200 } }],
  cards: [{ path: path.join(work, "pigeon.png"), kind: "file", rect: { x: 160, y: 8, w: 130, h: 110 } }] }] }));
const drop = path.join(root, "drop.html");
fs.writeFileSync(drop, `<!doctype html><html><head><title>DROPZONE</title></head><body style="margin:0;height:100vh;background:#eef">
<p id=log>drop here</p><script>
window.got = []; window.seen = [];
const note = (k, e) => { const d = e.dataTransfer; window.seen.push(k + " types=" + [...d.types].join(",") + " allowed=" + d.effectAllowed + " items=" + d.items.length); };
addEventListener("dragenter", (e) => { e.preventDefault(); note("enter", e); });
addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
addEventListener("drop", (e) => { e.preventDefault(); note("drop", e); window.got = [...e.dataTransfer.files].map((f) => f.name + ":" + f.size); log.textContent = window.got.join(" "); });
</script></body></html>`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
const mouse = (...a) => { const o = mouse0(...a); console.log(`info mouse ${a[0]}: ${JSON.stringify(o.slice(0, 200))}`); return o; };
const nums = (o) => (o.split(/\r?\n/).filter((l) => /^-?\d+ -?\d+$/.test(l.trim())).pop() ?? "").trim().split(" ").map(Number);
const mouse0 = (...a) => execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "mouse.ps1"), ...a.map(String)], { encoding: "utf8" }).trim();

let failed = 0;
const app = spawn(exe, [work], { env: { ...process.env, TSUKIMI_DATA_DIR: data, TSUKIMI_DEBUG_PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
app.stdout.on("data", (d) => process.stdout.write(`[app] ${d}`));
app.stderr.on("data", (d) => process.stdout.write(`[app] ${d}`));
const edgeExe = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => fs.existsSync(p));
let edge, tb, eb;
try {
  tb = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), 30000, "Tsukimi");
  const page = await until(() => tb.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes("index.html") || p.url().startsWith("http://tauri.localhost")), 15000, "Tsukimi window");
  await until(() => page.evaluate(() => [...document.querySelectorAll("#rows .row")].some((r) => r.textContent.includes("pigeon"))), 20000, "rows");
  const ask = page.locator("dialog.ask-default[open] button[value=later]");
  if (await ask.count()) await ask.click();

  edge = spawn(edgeExe, [`--remote-debugging-port=${EPORT}`, `--user-data-dir=${path.join(root, "edge")}`, "--no-first-run", "--no-default-browser-check", "--disable-features=msEdgeSidebarV2", pathToFileURL(drop).href], { stdio: "ignore" });
  eb = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${EPORT}`), 30000, "Edge");
  const ep = await until(() => eb.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("file:")), 15000, "drop page");

  const [ax, ay] = nums(mouse("place", app.pid, 0, 0, 600, 700));
  const [ex, ey] = nums(mouse("place", "DROPZONE", 620, 0, 400, 700));
  await sleep(800);
  const dpr = await page.evaluate(() => devicePixelRatio);
  const to = [ex + 200, ey + 400];
  async function dragOut(name, find) {
    await ep.evaluate(() => { window.got = []; window.seen = []; });
    const r = await page.evaluate(find);
    if (!r) { failed++; console.log(`FAIL ${name}: nothing to grab`); return; }
    const from = [Math.round(ax + r.x * dpr), Math.round(ay + r.y * dpr)];
    console.log(`info ${name}: drag from ${from} to ${to}`);
    const shot = name.replace(/\W+/g, "-");
    const out = mouse("drag", ...from, ...to, shot);
    for (const l of out.split(/\r?\n/)) if (l.trim().startsWith("SHOT")) console.log(l.trim());
    let got = [];
    try { got = await until(async () => { const g = await ep.evaluate(() => window.got); return g.length ? g : null; }, 5000, "the drop"); } catch { /* reported below */ }
    console.log(`info ${name}: page saw ${JSON.stringify(await ep.evaluate(() => window.seen))}`);
    if (got.some((g) => g.startsWith("pigeon.png:"))) console.log(`ok   ${name} (${got})`);
    else { failed++; console.log(`FAIL ${name}: got ${JSON.stringify(got)}`); }
  }
  await dragOut("a file dragged out of the list lands in a web page", () => {
    const n = [...document.querySelectorAll("#rows .row")].find((x) => x.textContent.includes("pigeon"));
    const s = (n?.querySelector(".stem") ?? n)?.getBoundingClientRect();
    return s && { x: s.x + Math.min(s.width / 2, 20), y: s.y + s.height / 2 };
  });
  await page.locator(".group-tab").first().click();
  await until(() => page.locator("#board .card").count(), 10000, "the board's card");
  await sleep(500);
  await dragOut("a card dragged off the board lands in a web page as its file", () => {
    const h = document.querySelector("#board .card .card-head .card-name")?.getBoundingClientRect();
    return h && { x: h.x + 10, y: h.y + h.height / 2 };
  });
  const back = await page.evaluate(() => { const c = document.querySelector("#board .card"); return c && [c.style.left, c.style.top]; });
  console.log(`info card after the drag at ${back}`);
  await ep.screenshot({ path: path.join(process.cwd(), "drag-out-page.png") }).catch(() => {});
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e?.message ?? e}`);
} finally {
  await tb?.close().catch(() => {}); await eb?.close().catch(() => {});
  for (const p of [app, edge]) if (p) try { execFileSync("taskkill", ["/F", "/T", "/PID", String(p.pid)], { stdio: "ignore" }); } catch { /* gone */ }
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
