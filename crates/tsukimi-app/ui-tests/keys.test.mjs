import test from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, comboOf, keymap, refusal, owner, assign, reset, bindings, keyText } from "../ui/keys.js";

const ev = (o) => ({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, key: "", code: "", ...o });

test("key names do not depend on Shift or the keyboard layout", () => {
  assert.equal(comboOf(ev({ ctrlKey: true, shiftKey: true, key: "N", code: "KeyN" })), "Ctrl+Shift+N");
  assert.equal(comboOf(ev({ ctrlKey: true, shiftKey: true, key: "!", code: "Digit1" })), "Ctrl+Shift+1");
  assert.equal(comboOf(ev({ altKey: true, key: "ArrowLeft", code: "ArrowLeft" })), "Alt+←");
  // "+" is Shift+= (US) or Shift+; (JIS): both are Ctrl++.
  assert.equal(comboOf(ev({ ctrlKey: true, shiftKey: true, key: "+", code: "Equal" })), "Ctrl++");
  assert.equal(comboOf(ev({ ctrlKey: true, shiftKey: true, key: "+", code: "Semicolon" })), "Ctrl++");
  assert.equal(comboOf(ev({ ctrlKey: true, key: "0", code: "Numpad0" })), "Ctrl+0");
  assert.equal(comboOf(ev({ key: "F5", code: "F5" })), "F5");
  assert.equal(comboOf(ev({ ctrlKey: true, key: "Control", code: "ControlLeft" })), "");
});

test("every default key is unique and allowed", () => {
  const seen = new Map();
  for (const c of COMMANDS) for (const k of c.keys) {
    assert.ok(!seen.has(k), `${k} is used by ${seen.get(k)} and ${c.id}`);
    seen.set(k, c.id);
    assert.equal(refusal(k), null, `${k} (${c.id})`);
  }
  assert.equal(keymap({}).get("Ctrl+T"), "newTab");
});

test("keys Windows or moving around need are refused", () => {
  assert.ok(refusal("Alt+F4"));
  assert.ok(refusal("A"));
  assert.ok(refusal("Shift+A"));
  assert.ok(refusal("↓"));
  assert.ok(refusal("Ctrl+3"));
  assert.ok(refusal("Tab"));
  assert.equal(refusal("Ctrl+Shift+K"), null);
  assert.equal(refusal("F3"), null);
});

test("a key moves from its old command and defaults come back", () => {
  let c = assign({}, "search", "Ctrl+T");
  assert.equal(keymap(c).get("Ctrl+T"), "search");
  assert.deepEqual(bindings(c).newTab, []);
  assert.equal(keyText(c, "newTab"), "");
  assert.equal(owner("Ctrl+L", c, "search")?.id, "address");
  c = reset(c, "newTab");
  assert.equal(keymap(c).get("Ctrl+T"), "newTab");
  // search lost Ctrl+T to newTab's reset, so it has no key now.
  assert.deepEqual(bindings(c).search, []);
  c = reset(c, "search");
  assert.deepEqual(c, {});
});

test("saved keys of unknown shape fall back to the defaults", () => {
  assert.deepEqual(bindings({ newTab: "Ctrl+T" }).newTab, ["Ctrl+T"]);
  assert.deepEqual(bindings({ newTab: ["Ctrl+K", 3] }).newTab, ["Ctrl+K"]);
  assert.deepEqual(bindings(null).up, ["Alt+↑", "Backspace"]);
});
