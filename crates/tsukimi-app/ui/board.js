// Geometry of the board (group tabs shown side by side). Pure functions,
// so ui-tests/board.test.mjs can run them without a window.
//
// A rect is { x, y, w, h }. Panels snap to the board's edges and to each
// other's edges; with overlapping off, a panel that is moved pushes the
// panels it runs into sideways (and those push the next ones).

export const GAP = 8;
export const SNAP = 12;
export const MIN_W = 260;
export const MIN_H = 180;

export const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Move `r` so its edges line up with nearby edges (within SNAP px). */
export function snapRect(r, others, bounds, snap = SNAP) {
  const xs = [0, bounds.w];
  const ys = [0, bounds.h];
  for (const o of others) {
    xs.push(o.x, o.x + o.w, o.x - GAP, o.x + o.w + GAP);
    ys.push(o.y, o.y + o.h, o.y - GAP, o.y + o.h + GAP);
  }
  const best = (pos, size, cands) => {
    let out = pos, d = snap + 1;
    for (const c of cands) {
      if (Math.abs(pos - c) < d) { d = Math.abs(pos - c); out = c; }
      if (Math.abs(pos + size - c) < d) { d = Math.abs(pos + size - c); out = c - size; }
    }
    return out;
  };
  return { ...r, x: Math.max(0, best(r.x, r.w, xs)), y: Math.max(0, best(r.y, r.h, ys)) };
}

/**
 * Resize `r` by moving the edges named in `edges` ("n", "s", "e", "w"),
 * snapping each moved edge to nearby edges, gaps, the board's edges, and
 * the other panels' widths and heights. The opposite edges stay put.
 */
export function snapResize(r, edges, others, bounds, snap = SNAP + 4, minW = MIN_W, minH = MIN_H) {
  const xs = [0, bounds.w], ys = [0, bounds.h];
  for (const o of others) {
    xs.push(o.x, o.x + o.w, o.x - GAP, o.x + o.w + GAP);
    ys.push(o.y, o.y + o.h, o.y - GAP, o.y + o.h + GAP);
  }
  const near = (pos, cands) => {
    let out = pos, d = snap + 1;
    for (const c of cands) if (Math.abs(pos - c) < d) { d = Math.abs(pos - c); out = c; }
    return out;
  };
  let { x, y, w, h } = r;
  const ws = others.map((o) => o.w), hs = others.map((o) => o.h);
  if (edges.includes("e")) w = near(x + w, [...xs, ...ws.map((v) => x + v)]) - x;
  if (edges.includes("w")) { const nx = near(x, [...xs, ...ws.map((v) => x + w - v)]); w += x - nx; x = nx; }
  if (edges.includes("s")) h = near(y + h, [...ys, ...hs.map((v) => y + v)]) - y;
  if (edges.includes("n")) { const ny = near(y, [...ys, ...hs.map((v) => y + h - v)]); h += y - ny; y = ny; }
  // Keep the size above the minimum without moving the edge that stays.
  if (w < minW) { if (edges.includes("w")) x -= minW - w; w = minW; }
  if (h < minH) { if (edges.includes("n")) y -= minH - h; h = minH; }
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  return { ...r, x, y, w, h };
}

/** Lines to draw where `r`'s edges meet another panel's edge or the board's. */
export function guides(r, others, bounds) {
  const out = [];
  const add = (axis, at, a, b) => out.push({ axis, at, from: Math.min(a, b), to: Math.max(a, b) });
  for (const o of others) {
    for (const ex of [r.x, r.x + r.w]) for (const ox of [o.x, o.x + o.w]) {
      if (ex === ox || Math.abs(ex - ox) === GAP) add("x", ex, Math.min(r.y, o.y), Math.max(r.y + r.h, o.y + o.h));
    }
    for (const ey of [r.y, r.y + r.h]) for (const oy of [o.y, o.y + o.h]) {
      if (ey === oy || Math.abs(ey - oy) === GAP) add("y", ey, Math.min(r.x, o.x), Math.max(r.x + r.w, o.x + o.w));
    }
  }
  if (bounds) {
    if (r.x + r.w === bounds.w) add("x", bounds.w, r.y, r.y + r.h);
    if (r.y + r.h === bounds.h) add("y", bounds.h, r.x, r.x + r.w);
  }
  const seen = new Set();
  return out.filter((g) => { const k = `${g.axis}${g.at}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Push the panels that `moving` (its id in `rects`) overlaps sideways,
 * in a chain. Returns new rects (the input is not changed). A panel that
 * would go past the left edge goes to the right of the one pushing it.
 */
export function pushApart(rects, movingId, bounds = null, pinned = new Set()) {
  const out = Object.fromEntries(Object.entries(rects).map(([k, v]) => [k, { ...v }]));
  const queue = [movingId];
  // Pinned (locked) panels are never pushed.
  const fixed = new Set([movingId, ...pinned]);
  let guard = 0;
  while (queue.length && guard++ < 500) {
    const aId = queue.shift();
    const a = out[aId];
    for (const [bId, b] of Object.entries(out)) {
      if (bId === aId || fixed.has(bId) || !overlaps(a, b)) continue;
      // Sideways, to the side it is on; if that leaves the board, the
      // other side; if neither fits, below the one pushing it.
      const toRight = a.x + a.w + GAP, toLeft = a.x - GAP - b.w;
      const fitsRight = !bounds || toRight + b.w <= bounds.w;
      const fitsLeft = toLeft >= 0;
      const right = b.x + b.w / 2 >= a.x + a.w / 2;
      if (right ? fitsRight : !fitsLeft && fitsRight) b.x = toRight;
      else if (fitsLeft) b.x = toLeft;
      else if (bounds) { b.y = a.y + a.h + GAP; b.x = Math.max(0, Math.min(b.x, bounds.w - b.w)); }
      else b.x = toRight;
      fixed.add(bId);
      queue.push(bId);
    }
  }
  return out;
}

/** Push apart everything that overlaps now (when overlapping is switched off). */
export function settle(rects, bounds = null, pinned = new Set()) {
  let out = rects;
  const ids = Object.keys(rects).sort((p, q) => rects[p].x - rects[q].x || rects[p].y - rects[q].y);
  for (const id of ids) out = pushApart(out, id, bounds, pinned);
  return out;
}

/** Where a new panel goes: the first free cell of a two-column grid. */
export function freeSpot(rects, bounds) {
  const w = Math.max(MIN_W, Math.floor((bounds.w - GAP * 3) / 2));
  const h = Math.max(MIN_H, Math.floor((bounds.h - GAP * 3) / 2));
  for (let row = 0; row < 50; row++) {
    for (let col = 0; col < 2; col++) {
      const r = { x: GAP + col * (w + GAP), y: GAP + row * (h + GAP), w, h };
      if (!Object.values(rects).some((o) => overlaps(r, o))) return r;
    }
  }
  return { x: GAP, y: GAP, w, h };
}

/** Bring rects that ended up outside the board (a smaller window) back in. */
export function keepInside(rects, bounds) {
  const out = {};
  for (const [k, r] of Object.entries(rects)) {
    const w = Math.min(r.w, Math.max(MIN_W, bounds.w - GAP * 2));
    const h = Math.min(r.h, Math.max(MIN_H, bounds.h - GAP * 2));
    out[k] = { w, h, x: Math.max(0, Math.min(r.x, bounds.w - 80)), y: Math.max(0, Math.min(r.y, bounds.h - 40)) };
  }
  return out;
}
