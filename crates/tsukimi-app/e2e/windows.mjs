// End-to-end check of the real app on Windows (run by CI).
//
//   node crates/tsukimi-app/e2e/windows.mjs path\to\tsukimi-app.exe
//
// Starts the app with WebView2's debugging port open (TSUKIMI_DEBUG_PORT), drives the
// window through Playwright (connectOverCDP, no browser download) and
// checks the results on disk. Works only in a fresh temporary folder and
// data folder. Prints one line per check and exits with 1 if any failed.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const exe = path.resolve(process.argv[2] ?? "target/release/tsukimi-app.exe");
const PORT = 9333;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsukimi-e2e-"));
const work = path.join(root, "work");
const data = path.join(root, "data");
fs.mkdirSync(path.join(work, "sub"), { recursive: true });
fs.mkdirSync(data);
for (const n of ["alpha.txt", "beta.txt", "gamma.md"]) fs.writeFileSync(path.join(work, n), `${n}\n`);
fs.writeFileSync(path.join(work, "sub", "inner.txt"), "inner\n");

let failed = 0;
const results = [];
async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`ok   ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed++;
    results.push(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
  console.log(results.at(-1));
}
const assert = (c, msg) => { if (!c) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000, what = "condition") {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const started = Date.now();
const app = spawn(exe, [work], {
  env: { ...process.env, TSUKIMI_DATA_DIR: data, TSUKIMI_DEBUG_PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
app.stdout.on("data", (d) => process.stdout.write(`[app] ${d}`));
app.stderr.on("data", (d) => process.stdout.write(`[app] ${d}`));

let browser;
let page;
try {
  browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${PORT}`), 30000, "WebView2 debugging port");
  page = await until(() => browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes("index.html") || p.url().startsWith("http://tauri.localhost")), 15000, "the window");

  const names = () => page.evaluate(() => [...document.querySelectorAll("#rows .row")].map((r) => r.querySelector(".stem")?.parentElement?.textContent ?? ""));
  const row = (name) => page.locator("#rows .row", { has: page.locator(".stem") }).filter({ hasText: name }).first();
  const settings = () => JSON.parse(fs.readFileSync(path.join(data, "settings.json"), "utf8"));

  await check("window shows the folder", async () => {
    await until(async () => (await names()).includes("alpha.txt"), 20000, "rows");
    results.push(`info start to list: ${Date.now() - started} ms`);
  });

  await check("startup question can be put off", async () => {
    const d = page.locator("dialog.ask-default[open]");
    if (await d.count()) {
      await d.locator("button[value=later]").click();
      await until(async () => !(await page.locator("dialog.ask-default[open]").count()), 5000, "dialog to close");
    }
  });

  await check("open a folder and go back", async () => {
    await row("sub").dblclick();
    await until(async () => (await names()).includes("inner.txt"), 5000, "sub folder");
    await page.keyboard.press("Alt+ArrowLeft");
    await until(async () => (await names()).includes("alpha.txt"), 5000, "back");
  });

  await check("new folder", async () => {
    await row("alpha").click();
    await page.keyboard.press("Control+Shift+N");
    await until(() => fs.existsSync(path.join(work, "新しいフォルダ")), 5000, "made at once");
    await page.locator("input.name-edit").fill("made-by-test");
    await page.keyboard.press("Enter");
    await until(() => fs.existsSync(path.join(work, "made-by-test")), 5000, "folder on disk");
  });

  await check("rename with F2", async () => {
    await row("beta").click();
    await page.keyboard.press("F2");
    // A name already there is refused and the box stays with the text.
    await page.locator("input.name-edit").fill("alpha.txt");
    await page.keyboard.press("Enter");
    await until(async () => page.locator("input.name-edit.bad").count(), 5000, "refused");
    await page.locator("input.name-edit").fill("beta-renamed.txt");
    await page.keyboard.press("Enter");
    await until(() => fs.existsSync(path.join(work, "beta-renamed.txt")) && !fs.existsSync(path.join(work, "beta.txt")), 5000, "renamed on disk");
  });

  await check("Enter that ends an IME word does not end the name", async () => {
    await row("gamma").click();
    await page.keyboard.press("F2");
    const box = page.locator("input.name-edit");
    await box.fill("");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "へんかん", selectionStart: 4, selectionEnd: 4 });
    // While an IME is open, Chromium reports Enter as key code 229.
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await cdp.send("Input.insertText", { text: "変換" });
    await sleep(300);
    if (!(await box.count())) throw new Error("the box closed on the IME Enter");
    if (fs.existsSync(path.join(work, "gamma.md")) === false) throw new Error("renamed before the real Enter");
    await box.press("End");
    await page.keyboard.type(".md");
    await page.keyboard.press("Enter");
    await until(() => fs.existsSync(path.join(work, "変換.md")), 5000, "renamed with the IME word");
    fs.renameSync(path.join(work, "変換.md"), path.join(work, "gamma.md"));
    await until(async () => (await names()).includes("gamma.md"), 5000, "gamma back");
  });

  await check("copy puts files on the Windows clipboard", async () => {
    await row("alpha").click();
    await page.keyboard.press("Control+C");
    await sleep(500);
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }"], { encoding: "utf8" });
    assert(out.includes("alpha.txt"), `clipboard has: ${out.trim() || "(nothing)"}`);
  });

  await check("paste into another folder", async () => {
    await row("sub").dblclick();
    await until(async () => (await names()).includes("inner.txt"), 5000, "sub folder");
    await page.locator("#list").click({ position: { x: 300, y: 300 } });
    await page.keyboard.press("Control+V");
    await until(() => fs.existsSync(path.join(work, "sub", "alpha.txt")), 10000, "pasted file");
    assert(fs.readFileSync(path.join(work, "sub", "alpha.txt"), "utf8") === "alpha.txt\n", "content differs");
    assert(fs.existsSync(path.join(work, "alpha.txt")), "the original is gone");
    await page.keyboard.press("Alt+ArrowLeft");
    await until(async () => (await names()).includes("gamma.md"), 5000, "back");
  });

  await check("delete goes to Tsukimi's trash and Ctrl+Z brings it back", async () => {
    await row("gamma").click();
    await page.keyboard.press("Delete");
    await until(() => !fs.existsSync(path.join(work, "gamma.md")), 5000, "file gone");
    await page.keyboard.press("Control+Z");
    await until(() => fs.existsSync(path.join(work, "gamma.md")), 5000, "file back");
    assert(fs.readFileSync(path.join(work, "gamma.md"), "utf8") === "gamma.md\n", "content differs");
  });

  await check("files changed outside appear by themselves", async () => {
    fs.writeFileSync(path.join(work, "from-outside.txt"), "x");
    await until(async () => (await names()).includes("from-outside.txt"), 8000, "new file in the list");
  });

  await check("removing a category keeps its entries", async () => {
    await until(() => fs.existsSync(path.join(data, "settings.json")), 5000, "settings saved");
    const head = page.locator(".category-head").first();
    const before = settings().sidebar[0].items.length;
    await head.click({ button: "right" });
    await page.locator("#menu button", { hasText: "登録は維持" }).click();
    await until(() => (settings().sidebarLoose?.items?.length ?? 0) >= before, 5000, "entries kept in settings");
  });

  await check("settings open and close", async () => {
    await page.locator("#theme").click();
    await until(async () => page.locator("dialog#settings[open]").count(), 5000, "settings");
    await page.keyboard.press("Escape");
    await until(async () => !(await page.locator("dialog#settings[open]").count()), 5000, "settings to close");
  });

  await check("a locked tab cannot be closed", async () => {
    await page.keyboard.press("Control+T");
    await until(async () => (await page.locator("#tabs .tab").count()) === 2, 5000, "second tab");
    await page.locator("#tabs .tab.active").click({ button: "right" });
    await page.locator("#menu button", { hasText: "ロック" }).first().click();
    await page.keyboard.press("Control+W");
    await sleep(300);
    assert((await page.locator("#tabs .tab").count()) === 2, "the locked tab was closed");
    await page.locator("#tabs .tab.active").click({ button: "right" });
    await page.locator("#menu button", { hasText: "ロックを外す" }).click();
  });

  await check("group tabs show in a second row", async () => {
    // Second tab goes to the sub folder, then both tabs into one group.
    await page.keyboard.press("Control+L");
    await page.keyboard.type(path.join(work, "sub"));
    await page.keyboard.press("Enter");
    await until(async () => (await names()).includes("inner.txt"), 5000, "sub folder");
    for (let i = 0; i < 2; i++) {
      const t = page.locator("#tabs > .tab:not(.group-tab)").first();
      await t.click({ button: "right" });
      const join = page.locator("#menu button", { hasText: "」に入れる" }).first();
      if (await join.count()) await join.click();
      else await page.locator("#menu button", { hasText: "新しいグループに入れる" }).click();
    }
    await until(async () => (await page.locator("#tabs .group-tab").count()) === 1, 5000, "one group entry");
    await page.locator("#tabs .group-tab").click();
    await until(async () => (await page.locator("#subtabs:not([hidden]) .sub-tabs .tab").count()) === 2, 5000, "two tabs in the second row");
  });

  await check("board shows both folders and takes a drop between them", async () => {
    await page.locator("#subtabs button", { hasText: "ボードで表示" }).click();
    await until(async () => (await page.locator("#board .panel").count()) === 2, 5000, "two panels");
    // Make the work folder the panel in use, then drag gamma.md onto the other panel.
    await page.locator("#subtabs .sub-tabs .tab").first().click();
    await until(async () => (await names()).includes("gamma.md"), 5000, "work folder in use");
    await sleep(500); // the board redraws after the switch
    // The CI screen is small, so drop on the part of the other panel that is actually on screen.
    const other = page.locator("#board .panel:not(.active) .panel-body");
    await other.scrollIntoViewIfNeeded();
    await row("gamma").scrollIntoViewIfNeeded();
    // Like Explorer, only the icon and name start a drag; the rest of a row draws a box.
    const from = await until(() => row("gamma").locator(".namecell .name").boundingBox(), 5000, "gamma.md on screen");
    const spot = await until(() => other.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const sc = el.closest(".board-scroll")?.getBoundingClientRect() ?? { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      const l = Math.max(r.left, sc.left, 0), t = Math.max(r.top, sc.top, 0);
      const rt = Math.min(r.right, sc.right, innerWidth - 1), b = Math.min(r.bottom, sc.bottom, innerHeight - 1);
      if (rt - l < 20 || b - t < 20) return null;
      return { x: (l + rt) / 2, y: (t + b) / 2 };
    }), 5000, "the other panel on screen");
    const x0 = from.x + Math.min(10, from.width / 2), y0 = from.y + from.height / 2;
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(x0 + ((spot.x - x0) * i) / 12, y0 + ((spot.y - y0) * i) / 12);
    await sleep(200);
    const seen = await page.evaluate(({ x, y }) => {
      const e = document.elementFromPoint(x, y);
      return `dragging=${document.body.classList.contains("dragging")} ghost=${document.getElementById("drag-ghost")?.textContent ?? "-"} ${innerWidth}x${innerHeight} at ${Math.round(x)},${Math.round(y)}: ${e?.tagName}.${e?.className} in ${e?.closest(".panel")?.className}`;
    }, spot);
    await page.mouse.up();
    results.push(`info board drop: ${seen}`);
    await until(() => fs.existsSync(path.join(work, "sub", "gamma.md")), 10000, "file in the other folder");
  });

  await check("board layout stays put when leaving and coming back", async () => {
    const places = () => page.evaluate(() => [...document.querySelectorAll("#board .panel, #board .card")].map((n) => `${n.dataset.key}:${n.style.left},${n.style.top},${n.style.width},${n.style.height}`).sort().join(" "));
    const before = await places();
    if (!before) throw new Error("no panels on the board");
    // A new tab outside the group, then back.
    await page.keyboard.press("Control+T");
    await until(async () => !(await page.locator("#board:not([hidden])").count()), 5000, "board hidden");
    await sleep(400);
    await page.locator("#tabs .group-tab").first().click();
    await until(async () => (await page.locator("#board .panel").count()) === 2, 5000, "board again");
    if ((await places()) !== before) throw new Error(`moved after leaving: ${before} -> ${await places()}`);
    // Tabs view and back to the board.
    await page.locator("#subtabs button", { hasText: "タブで表示" }).click();
    await sleep(300);
    await page.locator("#subtabs button", { hasText: "ボードで表示" }).click();
    await until(async () => (await page.locator("#board .panel").count()) === 2, 5000, "board again");
    if ((await places()) !== before) throw new Error(`moved after tabs view: ${before} -> ${await places()}`);
  });

  await check("menus stay above board panels brought to the front many times", async () => {
    const titles = page.locator("#board .panel .panel-title");
    for (let i = 0; i < 60; i++) await titles.nth(i % 2).click();
    const head = await page.locator("#sidebar .category-head").first().boundingBox();
    const side = await page.locator("#sidebar").boundingBox();
    await page.mouse.click(side.x + side.width - 6, head.y + head.height / 2, { button: "right" });
    await until(async () => page.locator("#menu:not([hidden])").count(), 3000, "menu open");
    const hidden = await page.evaluate(() => {
      const m = document.getElementById("menu").getBoundingClientRect();
      const pts = [[m.left + 4, m.top + 4], [m.right - 4, m.top + 4], [m.right - 4, m.bottom - 4], [(m.left + m.right) / 2, (m.top + m.bottom) / 2]];
      return pts.filter(([x, y]) => !document.elementFromPoint(x, y)?.closest("#menu")).length;
    });
    const over = await page.evaluate(() => {
      const m = document.getElementById("menu").getBoundingClientRect(), b = document.querySelector("#board").getBoundingClientRect();
      return m.right > b.left;
    });
    await page.keyboard.press("Escape");
    if (!over) results.push("info menu did not reach the board here");
    if (hidden) throw new Error(`${hidden} of 4 points of the menu are covered`);
  });

  await check("a board panel follows the pointer while it is dragged", async () => {
    const panel = page.locator("#board .board-canvas > .panel").first();
    const head = await panel.locator(".panel-title").boundingBox();
    const at = () => panel.evaluate((n) => n.getBoundingClientRect().left);
    const x0 = await at();
    await page.mouse.move(head.x + 20, head.y + head.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(head.x + 20 + i * 15, head.y + head.height / 2 + i * 6);
    const mid = await at();
    await page.keyboard.press("Escape"); // back to where it was
    await page.mouse.up();
    if (mid - x0 < 60) throw new Error(`panel drawn at ${x0} -> ${mid} while dragged 120px`);
  });

  await check("a group can be saved", async () => {
    await page.locator("#subtabs button", { hasText: "保存" }).click();
    // Saved at once; the name is typed over in the sidebar.
    await page.locator("#saved-groups input.inline-edit").fill("e2e group");
    await page.keyboard.press("Enter");
    await until(() => (settings().savedGroups ?? []).some((g) => g.name === "e2e group" && g.tabs.length === 2), 5000, "saved group in settings");
    await until(async () => page.locator("#saved-groups .saved-group").count(), 5000, "saved group in the sidebar");
    await page.locator("#subtabs button", { hasText: "タブで表示" }).click();
  });

  await check("dragging a tab over another shows one kind of mark at a time", async () => {
    await page.keyboard.press("Control+t");
    await page.keyboard.press("Control+t");
    const tabs = page.locator("#tabs > .tab:not(.group-tab)");
    await until(async () => (await tabs.count()) >= 3, 5000, "three tabs");
    const src = await tabs.last().boundingBox();
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2);
    await page.mouse.down();
    await page.mouse.move(src.x + src.width / 2 - 20, src.y + src.height / 2 + 4);
    const marks = () => page.evaluate(() => ({
      gap: document.querySelectorAll(".tab-slot").length,
      group: document.querySelectorAll(".tab.drop-group").length,
      line: document.querySelectorAll(".tab.drop-before, .tab.drop-after").length,
    }));
    const seen = [];
    for (const f of [0.1, 0.5, 0.9]) {
      // Each time from a fresh look: the gap moves the tabs.
      const b = await tabs.first().boundingBox();
      await page.mouse.move(b.x + b.width * f, b.y + b.height / 2, { steps: 4 });
      await page.waitForTimeout(80);
      const m = await marks();
      seen.push(m);
      if (m.gap + m.group + m.line !== 1) throw new Error(`at ${f}: ${JSON.stringify(m)}`);
    }
    await page.keyboard.press("Escape");
    await page.mouse.up();
    const after = await marks();
    if (after.gap + after.group + after.line) throw new Error("left behind after Esc: " + JSON.stringify(after));
    if (!seen.some((m) => m.group) || !seen.some((m) => m.gap)) throw new Error("expected both a gap and a group mark: " + JSON.stringify(seen));
  });

  await check("no screen shows null, undefined or false", async () => {
    const words = async (where) => {
      const text = await page.evaluate(() => document.body.innerText);
      const hit = text.match(/\b(null|undefined|false|NaN)\b/);
      if (hit) throw new Error(`"${hit[0]}" on ${where}: …${text.slice(Math.max(0, hit.index - 40), hit.index + 40)}…`);
    };
    await words("the main window");
    // Saved groups folded, then open again.
    await page.locator("#saved-groups .saved-head").click();
    await words("the sidebar with saved groups folded");
    await page.locator("#saved-groups .saved-head").click();
    await words("the sidebar with saved groups open");
    // Every settings page.
    await page.locator("#theme").click();
    await until(async () => page.locator("dialog#settings[open]").count(), 5000, "settings");
    const pages = page.locator("dialog#settings .st-nav button");
    for (let i = 0; i < (await pages.count()); i++) {
      await pages.nth(i).click();
      await sleep(400);
      await words(`settings page ${await pages.nth(i).innerText()}`);
    }
    await page.keyboard.press("Escape");
    await until(async () => !(await page.locator("dialog#settings[open]").count()), 5000, "settings to close");
  });

  await check("a folder with 20,000 files opens", async () => {
    const big = path.join(work, "big");
    fs.mkdirSync(big);
    for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(big, `f-${String(i).padStart(5, "0")}.txt`), "");
    const t = Date.now();
    await page.keyboard.press("Control+L");
    await page.keyboard.type(big);
    await page.keyboard.press("Enter");
    await until(async () => (await page.locator("#status").textContent())?.includes("20000"), 20000, "20000 items");
    results.push(`info 20,000 files: ${Date.now() - t} ms`);
  });
} catch (e) {
  failed++;
  console.log(`FAIL setup: ${e?.message ?? e}`);
} finally {
  if (page) await page.screenshot({ path: path.join(process.cwd(), "e2e-last.png") }).catch(() => {});
  await browser?.close().catch(() => {});
  app.kill();
  try { execFileSync("taskkill", ["/F", "/T", "/PID", String(app.pid)], { stdio: "ignore" }); } catch { /* gone */ }
}

console.log("\n" + results.join("\n"));
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
