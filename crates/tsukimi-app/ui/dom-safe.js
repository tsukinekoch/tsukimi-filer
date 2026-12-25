// Leaving a part out is written as `cond ? node : null` all over the UI.
// el() drops those, but the DOM's own append / replaceChildren / prepend /
// before / after would print them as "null", "undefined" or "false". This
// makes them drop such values too, everywhere, so no screen can show them.
// Imported first, before anything draws.

const skip = (c) => c === null || c === undefined || c === false;
for (const proto of [Element.prototype, DocumentFragment.prototype, Document.prototype]) {
  for (const name of ["append", "prepend", "replaceChildren", "before", "after"]) {
    const orig = proto[name];
    if (typeof orig !== "function" || orig.__tsukimiSafe) continue;
    const safe = function (...nodes) { return orig.apply(this, nodes.some(skip) ? nodes.filter((c) => !skip(c)) : nodes); };
    safe.__tsukimiSafe = true;
    Object.defineProperty(proto, name, { value: safe, writable: true, configurable: true });
  }
}
