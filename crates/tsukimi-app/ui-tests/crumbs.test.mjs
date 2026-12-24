import test from "node:test";
import assert from "node:assert/strict";

// common.js touches the Tauri bridge and window events when loaded.
globalThis.window = { __TAURI__: { core: { invoke() {}, convertFileSrc: (p) => p } } };
globalThis.addEventListener = () => {};
const { crumbsOf } = await import("../ui/common.js");

const labels = (p) => crumbsOf(p).map((c) => c.label);
const paths = (p) => crumbsOf(p).map((c) => c.path);

test("drive paths", () => {
  assert.deepEqual(labels("C:\\Users\\me\\Downloads"), ["C:", "Users", "me", "Downloads"]);
  assert.deepEqual(paths("C:\\Users\\me"), ["C:\\", "C:\\Users", "C:\\Users\\me"]);
  assert.deepEqual(labels("D:\\"), ["D:"]);
});

test("network shares start at the share", () => {
  assert.deepEqual(labels("\\\\nas\\photos\\2026\\trip"), ["ネットワーク", "nas", "photos", "2026", "trip"]);
  assert.deepEqual(paths("\\\\nas\\photos\\2026"), ["network:", "\\\\nas", "\\\\nas\\photos", "\\\\nas\\photos\\2026"]);
  assert.deepEqual(labels("\\\\nas\\photos"), ["ネットワーク", "nas", "photos"]);
  assert.deepEqual(labels("\\\\nas"), ["ネットワーク", "nas"]);
  assert.deepEqual(labels("network:"), ["ネットワーク"]);
});

test("up from a share goes to the computer, then the network", async () => {
  const { parentOf } = await import("../ui/common.js");
  assert.equal(parentOf("\\\\nas\\photos"), "\\\\nas");
  assert.equal(parentOf("\\\\nas"), "network:");
  assert.equal(parentOf("network:"), null);
  assert.equal(parentOf("recent:"), null);
});

test("unix paths", () => {
  assert.deepEqual(labels("/tmp/demo"), ["/", "tmp", "demo"]);
  assert.deepEqual(labels("/"), ["/"]);
});
