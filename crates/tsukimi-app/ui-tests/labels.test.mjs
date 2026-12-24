import test from "node:test";
import assert from "node:assert/strict";

// labels.js imports common.js, which touches the DOM; test the pure part
// by loading the module with a tiny stand-in for the browser globals.
globalThis.window ??= { __TAURI__: { core: { invoke: async () => null, convertFileSrc: (x) => x } } };
globalThis.document ??= { getElementById: () => null, addEventListener() {}, createElement: () => ({}) };
globalThis.addEventListener ??= () => {};
const { movedLabels } = await import("../ui/labels.js");

test("labels follow a move, including those inside a moved folder", () => {
  const labels = { "c:\\a\\x.txt": "red", "c:\\a\\sub\\y.txt": "blue", "c:\\ab\\z.txt": "green" };
  assert.deepEqual(movedLabels(labels, [["C:\\a", "C:\\b"]]), {
    "c:\\b\\x.txt": "red", "c:\\b\\sub\\y.txt": "blue", "c:\\ab\\z.txt": "green",
  });
});

test("nothing moved, same object", () => {
  const labels = { "c:\\a": "red" };
  assert.equal(movedLabels(labels, [["C:\\q", "C:\\r"]]), labels);
});
