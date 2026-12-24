// Windows integration: more windows, staying in the tray, starting with
// Windows, and opening folders / Win+E in Tsukimi.

import { el, invoke, toast, settings, saveSettings } from "./common.js";
import { confirmDialog } from "./history-ui.js";

const IS_WINDOWS = navigator.userAgent.includes("Windows");

export function newWindow(path) {
  invoke("new_window", { path: path ?? null }).catch((e) => toast("ウィンドウを開けなかった: " + e));
}

/** Push settings the Rust side keeps in memory (after loading settings). */
export function syncSystemSettings() {
  invoke("set_resident", { on: settings.system?.resident !== false }).catch(() => {});
}

function row(label, detail, control) {
  return el("div", { class: "sys-row" }, el("div", {}, el("div", { class: "sys-label" }, label), detail ? el("div", { class: "sys-detail" }, detail) : null), control);
}

function toggle(on, onchange) {
  const input = el("input", { type: "checkbox" });
  input.checked = on;
  input.onchange = () => onchange(input.checked, input);
  return el("label", { class: "switch" }, input, el("span"));
}

export async function openSystemDialog() {
  let st;
  try { st = await invoke("system_status"); } catch (e) { toast("状態を読めなかった: " + e); return; }
  const d = el("dialog", { class: "list-dialog sys" });
  const setSystem = (k, v) => { settings.system = { ...(settings.system ?? {}), [k]: v }; saveSettings(); };
  const body = el("div", { class: "ld-body sys-body" },
    row("ウィンドウを閉じても常駐する", "タスクトレイに残るので、次に開くときすぐ出ます。終了はトレイのメニューから。",
      toggle(st.resident, (on) => { setSystem("resident", on); invoke("set_resident", { on }); })),
    row("Windows の起動時に常駐を始める", "ウィンドウは出さず、トレイにだけ入ります。",
      toggle(st.autostart, async (on, input) => {
        try { await invoke("set_autostart", { on }); }
        catch (e) { input.checked = !on; toast("変えられなかった: " + e); }
      })),
    row("外から開いたフォルダはタブで開く", "オフだと新しいウィンドウで開きます（エクスプローラーと同じ）。",
      toggle(settings.system?.openInTab !== false, (on) => setSystem("openInTab", on))),
    IS_WINDOWS ? defaultAppRow(st.default_app) : null);
  d.append(
    el("div", { class: "ld-head" }, el("h2", {}, "Windows との連携"), el("div", { class: "ld-tools" }),
      el("button", { class: "ld-close", title: "閉じる (Esc)", onclick: () => d.close() }, "×")),
    body);
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
}

function defaultAppRow(status) {
  const box = el("div", { class: "sys-row" });
  const draw = (s) => {
    const detail = s.enabled
      ? "フォルダのダブルクリック・Win+E・他のアプリの「フォルダを開く」が Tsukimi で開きます。元に戻すとエクスプローラーに戻ります。"
      : "フォルダのダブルクリックと Win+E を Tsukimi で開くようにします（このユーザーだけ・管理者権限なし）。PC やゴミ箱のような特別な場所はエクスプローラーで開きます。"
        + (s.other ? `\n今は別のアプリ（${s.other}）が設定されています。` : "");
    const btn = el("button", { class: s.enabled ? "" : "primary", onclick: async () => {
      if (!s.enabled && !(await confirmDialog("フォルダを開くアプリを Tsukimi にする？", "あとで「エクスプローラーに戻す」でいつでも元に戻せます。Tsukimi を消す前には必ず戻してください。", "Tsukimi にする"))) return;
      btn.disabled = true;
      try {
        const next = await invoke("set_default_app", { on: !s.enabled });
        toast(next.enabled ? "フォルダと Win+E を Tsukimi で開くようにした" : "エクスプローラーに戻した");
        draw(next);
      } catch (e) { toast("変えられなかった: " + e); btn.disabled = false; }
    } }, s.enabled ? "エクスプローラーに戻す" : "Tsukimi にする");
    box.replaceChildren(el("div", {}, el("div", { class: "sys-label" }, "フォルダと Win+E を Tsukimi で開く" + (s.enabled ? "（設定中）" : "")), el("div", { class: "sys-detail" }, detail)), btn);
  };
  draw(status);
  return box;
}
