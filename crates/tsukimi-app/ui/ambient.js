// Slowly moving decoration that matches the theme: petals for 桜, stars
// and clouds for 月夜, sunbeams and leaves for 森, soft lights otherwise.
//
// One canvas over the window, ignoring the mouse. Kept cheap: sprites are
// drawn once and stamped, at most 30 frames a second (15 on battery), and
// nothing runs while the window is in the background. The amount is a number from 0 (off) to 1 (a lot).

import { $ } from "./common.js";

// Settings from before the slider: off / small / mid / large.
const LEGACY = { off: 0, small: 0.2, mid: 0.42, large: 0.83 };
/** 0..1 from a saved setting (number or old word). */
export const amountValue = (a) => Math.max(0, Math.min(1, typeof a === "number" ? a : LEGACY[a] ?? 0.42));
const scale = () => amount * 2.4;

let kind = null;      // which effect
let amount = 0.42;
let canvas, ctx, w = 0, h = 0, dpr = 1;
let parts = [];
let extras = {};      // per-effect state (stars, clouds, beams)
let raf = 0, last = 0, timeSum = 0;
let onBattery = false;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (xs) => xs[(Math.random() * xs.length) | 0];

// ---------- sprites ----------

function sprite(size, draw) {
  const c = document.createElement("canvas");
  c.width = c.height = Math.ceil(size * dpr);
  const g = c.getContext("2d");
  g.scale(dpr, dpr);
  draw(g, size);
  return c;
}

const petal = (color) => sprite(20, (g, s) => {
  // Rounded petal with the small notch at the tip.
  g.translate(s / 2, s / 2);
  const grd = g.createLinearGradient(0, -8, 0, 8);
  grd.addColorStop(0, "#fff4f7"); grd.addColorStop(1, color);
  g.fillStyle = grd;
  g.beginPath();
  g.moveTo(0, 8);
  g.bezierCurveTo(-8, 3, -6, -7, -1.5, -8);
  g.lineTo(0, -6); g.lineTo(1.5, -8);
  g.bezierCurveTo(6, -7, 8, 3, 0, 8);
  g.fill();
});

const leaf = (color) => sprite(22, (g, s) => {
  g.translate(s / 2, s / 2);
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(0, -9);
  g.quadraticCurveTo(8, -2, 0, 9);
  g.quadraticCurveTo(-8, -2, 0, -9);
  g.fill();
  g.strokeStyle = "rgba(0,0,0,.25)"; g.lineWidth = 0.8;
  g.beginPath(); g.moveTo(0, -7); g.lineTo(0, 8); g.stroke();
});

const glow = (color, size = 24) => sprite(size, (g, s) => {
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0, color); grd.addColorStop(0.25, color); grd.addColorStop(1, "transparent");
  g.fillStyle = grd; g.fillRect(0, 0, s, s);
});

const cloud = () => sprite(260, (g, s) => {
  for (const [x, y, r] of [[80, 140, 60], [130, 120, 75], [185, 140, 58], [120, 160, 55]]) {
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    grd.addColorStop(0, "rgba(190,200,255,.5)"); grd.addColorStop(1, "rgba(190,200,255,0)");
    g.fillStyle = grd; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
});

// ---------- effects ----------
// Each has: per (count per million px at "mid"), spawn(p, initial), step(p, dt), draw(p), and optional setup/back.

const EFFECTS = {
  sakura: {
    per: 14,
    setup() { extras.sprites = ["#f7b6c8", "#f39bb5", "#fbd0dc"].map(petal); },
    spawn(p, initial) {
      p.img = pick(extras.sprites);
      p.x = rand(-0.1, 1.0) * w; p.y = initial ? rand(0, h) : rand(-40, -10);
      p.vx = rand(10, 28); p.vy = rand(18, 36);
      p.size = rand(0.8, 1.4); p.rot = rand(0, 6.28); p.vr = rand(-1, 1);
      p.flip = rand(0, 6.28); p.vf = rand(1.5, 3); p.sway = rand(0, 6.28);
      p.alpha = rand(0.45, 0.8);
    },
    step(p, dt) {
      p.sway += dt * 1.1;
      p.x += (p.vx + Math.sin(p.sway) * 14) * dt; p.y += p.vy * dt;
      p.rot += p.vr * dt; p.flip += p.vf * dt;
      return p.y < h + 30 && p.x < w + 30;
    },
    draw(p) { stamp(p.img, p.x, p.y, p.rot, p.size, p.size * Math.cos(p.flip), p.alpha); },
  },

  tsukiyo: {
    per: 4,
    setup() {
      extras.star = glow("rgba(255,246,218,1)", 10);
      extras.big = glow("rgba(245,214,120,1)", 16);
      extras.cloud = cloud();
      const n = Math.round(60 * area() * scale());
      extras.stars = Array.from({ length: n }, () => ({ x: rand(0, w), y: rand(0, h), s: rand(0.4, 1.1), ph: rand(0, 6.28), sp: rand(0.6, 1.8), big: Math.random() < 0.12 }));
      extras.shoot = null; extras.nextShoot = rand(6, 14);
    },
    spawn(p, initial) {
      p.x = initial ? rand(-200, w) : -280; p.y = rand(-60, h * 0.8);
      p.vx = rand(5, 11); p.size = rand(0.9, 1.6); p.alpha = rand(0.12, 0.28);
    },
    step(p, dt) { p.x += p.vx * dt; return p.x < w + 40; },
    draw(p) { stamp(extras.cloud, p.x, p.y, 0, p.size, p.size, p.alpha); },
    back(dt) {
      for (const s of extras.stars) {
        s.ph += s.sp * dt;
        const a = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(s.ph));
        stamp(s.big ? extras.big : extras.star, s.x, s.y, 0, s.s, s.s, a);
      }
      extras.nextShoot -= dt;
      if (!extras.shoot && extras.nextShoot <= 0) {
        extras.shoot = { x: rand(w * 0.2, w), y: rand(0, h * 0.4), t: 0 };
        extras.nextShoot = rand(10, 25) / Math.max(scale(), 0.3);
      }
      const sh = extras.shoot;
      if (sh) {
        sh.t += dt;
        const k = sh.t / 0.9, x = sh.x - k * 260, y = sh.y + k * 120;
        ctx.globalAlpha = Math.max(0, Math.sin(Math.min(1, k) * Math.PI)) * 0.7;
        const grd = ctx.createLinearGradient(x, y, x + 70, y - 32);
        grd.addColorStop(0, "rgba(255,246,218,1)"); grd.addColorStop(1, "rgba(255,246,218,0)");
        ctx.strokeStyle = grd; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 70, y - 32); ctx.stroke();
        if (k >= 1) extras.shoot = null;
      }
    },
  },

  mori: {
    per: 7,
    setup() {
      extras.sprites = ["#9fd77f", "#7fbf5f", "#c9b26a", "#d9a441"].map(leaf);
      const n = Math.max(1, Math.round(3 * Math.sqrt(scale())));
      extras.beams = Array.from({ length: n }, (_, i) => ({ x: (i + 0.5) / n * w * 0.9, wd: rand(60, 140), ph: rand(0, 6.28), sp: rand(0.15, 0.35) }));
    },
    spawn(p, initial) {
      p.img = pick(extras.sprites);
      p.x = rand(0, w); p.y = initial ? rand(0, h) : rand(-40, -10);
      p.vy = rand(14, 28); p.size = rand(0.7, 1.2); p.rot = rand(0, 6.28);
      p.sway = rand(0, 6.28); p.swing = rand(18, 34); p.alpha = rand(0.45, 0.8);
    },
    step(p, dt) {
      p.sway += dt * 1.3;
      p.x += Math.cos(p.sway) * p.swing * dt; p.y += p.vy * dt;
      p.rot = Math.sin(p.sway) * 0.9;
      return p.y < h + 30;
    },
    draw(p) { stamp(p.img, p.x, p.y, p.rot, p.size, p.size, p.alpha); },
    back(dt) {
      // Slanted light coming down from the top left, slowly breathing.
      for (const b of extras.beams) {
        b.ph += b.sp * dt;
        const a = 0.025 + 0.03 * (0.5 + 0.5 * Math.sin(b.ph));
        ctx.save();
        ctx.translate(b.x, -20); ctx.rotate(-0.42);
        const grd = ctx.createLinearGradient(0, 0, 0, h * 1.2);
        grd.addColorStop(0, `rgba(255,248,200,${a * 2})`); grd.addColorStop(1, "rgba(255,248,200,0)");
        ctx.globalAlpha = 1; ctx.fillStyle = grd;
        ctx.fillRect(-b.wd / 2, 0, b.wd, h * 1.2);
        ctx.restore();
      }
    },
  },

  motes: {
    // Plain dark themes: soft lights rising slowly.
    per: 10,
    setup() { extras.sprites = [glow("rgba(245,214,120,.9)"), glow("rgba(180,200,255,.8)")]; },
    spawn(p, initial) {
      p.img = pick(extras.sprites);
      p.x = rand(0, w); p.y = initial ? rand(0, h) : h + 20;
      p.vy = -rand(6, 16); p.size = rand(0.4, 1); p.ph = rand(0, 6.28); p.alpha = 0;
    },
    step(p, dt) {
      p.ph += dt; p.y += p.vy * dt; p.x += Math.sin(p.ph * 0.7) * 6 * dt;
      p.alpha = 0.25 + 0.3 * (0.5 + 0.5 * Math.sin(p.ph * 1.6));
      return p.y > -30;
    },
    draw(p) { stamp(p.img, p.x, p.y, 0, p.size, p.size, p.alpha); },
  },

  bubbles: {
    // Plain light themes: faint rings drifting up.
    per: 8,
    setup() {},
    spawn(p, initial) {
      p.x = rand(0, w); p.y = initial ? rand(0, h) : h + 20;
      p.vy = -rand(8, 18); p.r = rand(3, 9); p.ph = rand(0, 6.28);
    },
    step(p, dt) { p.ph += dt; p.y += p.vy * dt; p.x += Math.sin(p.ph) * 5 * dt; return p.y > -20; },
    draw(p) {
      ctx.globalAlpha = 0.28;
      ctx.strokeStyle = getAccent(); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.stroke();
    },
  },
};

let accent = "#c8962e";
const getAccent = () => accent;

function stamp(img, x, y, rot, sx, sy, alpha) {
  ctx.globalAlpha = alpha;
  const c = Math.cos(rot), s = Math.sin(rot);
  ctx.setTransform(c * sx * dpr, s * sx * dpr, -s * sy * dpr, c * sy * dpr, x * dpr, y * dpr);
  const half = img.width / dpr / 2;
  ctx.drawImage(img, -half, -half, half * 2, half * 2);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

const area = () => (w * h) / 1e6;

// ---------- loop ----------

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  w = innerWidth; h = innerHeight;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function rebuild() {
  parts = []; extras = {};
  if (!kind) return;
  resize();
  const fx = EFFECTS[kind];
  fx.setup();
  const n = target();
  for (let i = 0; i < n; i++) { const p = {}; fx.spawn(p, true); parts.push(p); }
}

const target = () => Math.round(EFFECTS[kind].per * area() * scale());

function frame(now) {
  raf = 0;
  if (!running()) return;
  const slow = onBattery;
  const gap = slow ? 1000 / 15 : 1000 / 30;
  if (now - last >= gap - 2) {
    const dt = Math.min(0.1, (now - last) / 1000 || 0.033);
    last = now;
    draw(dt);
  }
  raf = requestAnimationFrame(frame);
}

function draw(dt) {
  const fx = EFFECTS[kind];
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  fx.back?.(dt);
  const want = target();
  timeSum += dt;
  const alive = [];
  for (const p of parts) if (fx.step(p, dt)) { fx.draw(p); alive.push(p); }
  // Refill gradually so new pieces come from the edge, not all at once.
  if (alive.length < want && timeSum > 0.25) {
    timeSum = 0;
    for (let i = 0; i < Math.min(3, want - alive.length); i++) { const p = {}; fx.spawn(p, false); alive.push(p); }
  }
  parts = alive.length > want * 1.5 ? alive.slice(0, want) : alive;
  ctx.globalAlpha = 1;
}

const on = () => !!kind && amount > 0.01;
// Only while the window is in front: behind other windows it would keep
// the GPU busy for nothing.
const running = () => on() && !document.hidden && document.hasFocus();

function kick() {
  canvas.hidden = !on();
  if (running() && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  if (!on()) ctx?.clearRect(0, 0, w, h);
}

/** Which effect a theme gets. */
export function effectFor(themeId, base) {
  if (EFFECTS[themeId] && themeId !== "motes" && themeId !== "bubbles") return themeId;
  const dark = base === "dark" || (base === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? "motes" : "bubbles";
}

/** Set the effect and amount; safe to call often. */
export function setAmbient(themeId, base, amt) {
  canvas ??= $("ambient");
  ctx ??= canvas.getContext("2d");
  const next = effectFor(themeId, base);
  accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || accent;
  const value = amountValue(amt);
  if (next === kind && value === amount) return kick();
  const sameKind = next === kind && parts.length > 0;
  kind = next; amount = value;
  if (!on()) parts = [];
  // Same effect, new amount (the slider moving): keep what is on screen,
  // the loop adds or drops pieces; only the fixed parts are redone.
  else if (sameKind) EFFECTS[kind].setup();
  else rebuild();
  kick();
}

/** Default amount: mid, or off when the system asks for less motion. */
export const defaultAmount = () => (reducedMotion.matches ? 0 : 0.42);

document.addEventListener("visibilitychange", kick);
addEventListener("focus", kick);
addEventListener("resize", () => { if (on()) rebuild(); });
navigator.getBattery?.().then((b) => {
  const upd = () => { onBattery = !b.charging; };
  upd(); b.addEventListener("chargingchange", upd);
}).catch(() => {});
