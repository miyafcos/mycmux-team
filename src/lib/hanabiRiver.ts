import { seededRandom, type WinterNightScene } from "./hanabiScene";
import type { HanabiScene, SceneScenery, SceneryLane } from "./hanabiScenery";
import { createWatersideMotion, interpolateBanks } from "./hanabiWaterside";

export function createRiverScene(id: "lantern-river" | "firefly-marsh", base: WinterNightScene,
  lanes: SceneryLane[], baseline: number, sidebar: number, work: number): HanabiScene {
  const { width: w, height: h, pixel: p } = base;
  const marsh = id === "firefly-marsh";
  const random = seededRandom(base.seed + (marsh ? 7 : 6) * 997 + 117);
  const snap = (v: number) => Math.round(v / p) * p;
  const horizon = snap(h * (marsh ? 0.755 : 0.735));
  const skyline = Array.from({ length: 65 }, (_, i) => {
    const t = Math.max(0, (i * w / 64 - sidebar) / work);
    const edge = Math.pow(Math.abs(t * 2 - 1), 1.3);
    return { x: snap(i * w / 64), y: snap(h * (0.712 - edge * 0.075 + 0.018 * Math.sin(t * 21)) - random() * p * 2) };
  });
  const banks = [
    { y: horizon, left: snap(sidebar + work * 0.245), right: snap(sidebar + work * 0.755) },
    { y: h, left: snap(sidebar + work * 0.095), right: snap(sidebar + work * 0.905) },
  ];
  const art: SceneScenery = {
    id, lanes, baseline, horizon, banks, skyline, marks: [], buildings: [], branches: [], crowns: [], companions: [],
    midgroundBuildings: [], lights: [], glows: [], boats: [], water: [],
    heroes: lanes.map((lane, side) => ({
      kind: marsh ? "reeds" : "willow", side, x: snap(lane.left + (lane.right - lane.left) * (side ? 0.7 : 0.3)),
      y: snap(Math.min(h * 0.91, baseline > h * 0.73 ? baseline : h * 0.91)),
      height: snap(Math.min(h * (side ? 0.38 : 0.44), work * 0.64)), width: snap(Math.min(work * 0.24, h * 0.4)),
    })),
    midground: Array.from({ length: 96 }, (_, i) => ({
      x: snap(w * i / 95), y: snap(horizon - (1 + random() * 5) * p), size: p,
      color: marsh ? "#81b6a3" : "#ffbb88", alpha: 0.32 + random() * 0.48, glyph: "-",
    })),
    bridge: { x: snap(sidebar + work * 0.5), y: horizon - p * 2 },
    moon: { x: snap(sidebar + work * (marsh ? 0.066 : 0.941)), y: snap(h * (marsh ? 0.29 : 0.235)) },
  };
  const stars = base.stars.slice(0, marsh ? 48 : 64).map(star => ({
    ...star, x: Math.round(random() * w), y: Math.round(random() * h * 0.55), alpha: star.alpha * 0.58,
  })).filter(star => star.y + 5 < h * 0.58);
  const scene: HanabiScene = { ...base, layout: { ...base.layout, rightForestTip: undefined, skyline },
    snow: [], trees: [], stars, scenery: art };
  art.flow = createWatersideMotion(id, art, scene);
  return scene;
}

type Pen = (color: string, x: number, y: number, width: number, height: number, alpha?: number) => void;

// All the following layers are baked into the existing still canvas on resize.
function pixels(ctx: CanvasRenderingContext2D, p: number): Pen {
  return (color, x, y, width, height, alpha = 1) => {
    ctx.fillStyle = color;
    ctx.globalAlpha = alpha;
    ctx.fillRect(Math.round(x / p) * p, Math.round(y / p) * p,
      Math.max(1, Math.round(width / p)) * p, Math.max(1, Math.round(height / p)) * p);
  };
}

function orb(ctx: CanvasRenderingContext2D, put: Pen, x: number, y: number, r: number, p: number, color: string) {
  const halo = ctx.createRadialGradient(x, y, r * 0.6, x, y, r * 4);
  halo.addColorStop(0, color + "42");
  halo.addColorStop(1, color + "00");
  ctx.globalAlpha = 1;
  ctx.fillStyle = halo;
  ctx.fillRect(x - r * 4, y - r * 4, r * 8, r * 8);
  for (let dy = -r; dy <= r; dy += p) {
    const half = Math.sqrt(r * r - dy * dy);
    put(color, x - half, y + dy, half * 2, p, 0.93);
  }
  put(color, x - r * 1.5, y + p * 2, r * 2.25, p, 0.45);
  put(color, x - r * 0.5, y + p * 4, r * 2, p, 0.33);
}

export function paintDawnSky(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery) {
  const { width: w, height: h, pixel: p } = scene;
  const random = seededRandom(scene.seed + 614);
  const put = pixels(ctx, p);
  const x = (art.banks[0].left + art.banks[0].right) * 0.5;
  const sky = ctx.createLinearGradient(0, h * 0.27, 0, art.horizon);
  sky.addColorStop(0, "#78668d00");
  sky.addColorStop(0.52, "#bc7da45e");
  sky.addColorStop(0.83, "#f29789ad");
  sky.addColorStop(1, "#ffbd83dd");
  ctx.fillStyle = sky;
  ctx.fillRect(0, h * 0.27, w, art.horizon);
  orb(ctx, put, x, art.horizon - h * 0.108, Math.min(p * 12, Math.max(p * 7, Math.round(h * 0.046 / p) * p)), p, "#ffdfab");
  for (let i = 0; i < 20; i++) {
    const cx = random() * w, cy = h * (0.41 + random() * 0.26);
    const len = w * (0.039 + random() * 0.122);
    const high = 1 + Math.floor(random() * 4);
    for (let j = 0; j < high; j++) {
      const width = len * (0.5 + random() * 0.48) * (1 - j / high);
      put(j ? "#e8999a" : "#ffcb9d", cx + len * random() * 0.38, cy - j * p, width, p, j ? 0.15 : 0.32);
    }
  }
  ctx.globalAlpha = 1;
}

export function paintDawnWater(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery) {
  const p = scene.pixel, put = pixels(ctx, p);
  const random = seededRandom(scene.seed + 326);
  const far = art.banks[0], near = art.banks[art.banks.length - 1];
  const axis = (far.left + far.right) * 0.5;
  for (let y = far.y; y < near.y; y += p) {
    const t = (y - far.y) / Math.max(1, near.y - far.y);
    const spread = Math.min((far.right - far.left) * 0.21, p * (10 + 27 * t));
    const center = axis + p * Math.sin(t * 24) * 1.5;
    for (let n = 0; n < 3; n++) {
      const len = p * (2 + random() * (6 + t * 12));
      const x = center + (random() - random()) * spread - len / 2;
      const band = interpolateBanks(art.banks, y);
      if (x < band.left + p || x + len > band.right - p) continue;
      put(n ? "#ffae8d" : "#ffe0ac", x, y, len, p, (n ? 0.31 : 0.73) * (1 - t * 0.68));
    }
  }
  ctx.globalAlpha = 1;
}

/** The bridge, stepping stones and reflections use the same river bend. */
export function streamSpan(left: number, width: number, fraction: number) {
  const t = Math.max(0, Math.min(1, fraction));
  const center = left + width * (0.49 + 0.026 * Math.sin(t * 7 - 0.75));
  return { center, half: width * (0.018 + t * (0.054 + t * 0.095)) };
}

export function paintValleyFloor(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery,
  left: number, work: number) {
  const { width: w, height: h, pixel: p } = scene;
  const put = pixels(ctx, p);
  const random = seededRandom(scene.seed + 697);
  const inn = art.id === "onsen-autumn";
  const horizon = art.horizon;
  // Broken tree line in front of the ridges, lower and darker toward the bank.
  for (let x = 0; x < w; x += p) {
    const t = x / w;
    const y = horizon - (0.01 + Math.sin(t * 19) * 0.014 + random() * 0.012) * h;
    put(inn ? "#473047" : "#533756", x, y, p, h - y + p);
    put(inn ? "#392a42" : "#362b4b", x, horizon + p * random() * 2, p, h - horizon + p);
    if (random() < 0.67) {
      const color = inn ? (x % (3 * p) ? "#914b48" : "#a67745") : "#ac6e94";
      put(color, x, y - p * 2, p * 2, p * 4, 0.4 + random() * 0.32);
    }
  }
  for (let n = 0; n < 29; n++) {
    const x = left + work * (0.06 + n / 32 + 0.02 * random());
    const y = horizon + p * (0.5 + random() * 3);
    if (inn && Math.abs(x - left - 0.5 * work) < work * 0.07) continue;
    const width = p * (3 + Math.floor(random() * 6));
    put("#2f263f", x - width, y - p * 3, width * 2, p * 7);
    for (let r = 0; r < 3; r++) {
      const dx = r * width * 0.52;
      put(inn ? "#805159" : "#8c617f", x - dx, y - (5 - r) * p, 2 * dx + p, p);
    }
    for (let i = 0; i < 4; i++) {
      if (random() < 0.26) continue;
      put(i % 2 ? "#eca978" : "#ffda9e", x - width * 0.71 + i * width * 0.42, y, p, p * 2, 0.77);
    }
  }
  for (let y = horizon; y < h; y += p) {
    const t = (y - horizon) / Math.max(p, h - horizon);
    const { center, half } = streamSpan(left, work, t);
    const l = center - half, r = center + half;
    if (t > 0.17) put(inn ? "#221d36" : "#322340", 0, y, w + p, p);
    if (t > 0.2) {
      for (let n = 0; n < 4; n++) {
        const x = random() * w;
        put(inn ? "#75464c" : "#a45f80", x, y, p * (1 + random() * 4), p, 0.48);
      }
    }
    put(inn ? "#28314b" : "#67445f", l, y, half * 2, p);
    put(inn ? "#0c2135" : "#34253e", l, y, half * 2, p, 0.7 * t);
    for (const d of [-1, 1]) {
      const x = d === -1 ? l : r;
      const size = p * Math.ceil(1 + t * (3 + random() * 6));
      const sx = x + (d < 0 ? -size : 0);
      put(inn ? "#645065" : "#895576", sx, y, size, p);
      if (random() > 0.5) put("#af7880", sx, y, p * 2, p, 0.67);
    }
    if (inn) {
      for (let i = 0; i < 3; i++) {
        const dx = (random() * 1.8 - 0.9) * half;
        put(Math.abs(dx) > half * 0.42 ? "#f9a46a" : "#6492ad", center + dx, y,
          Math.min(half * 0.43, p * (1 + random() * 6)), p, 0.18 + random() * 0.36);
      }
    } else {
      // A petal-strewn footpath under the cherries.
      if (random() < 0.7) put("#f4b0c4", center + (random() - 0.52) * half * 2, y, p * 2, p, 0.64);
      if (y % (p * 4) === 0) put("#c8869a", l + p, y, Math.max(p, half * 2 - p * 2), p, 0.17);
    }
  }
  if (inn) {
    const { x, y } = art.bridge;
    const reach = streamSpan(left, work, (y - horizon) / Math.max(1, h - horizon)).half + p * 6;
    const rise = Math.min(p * 5, (h - horizon) * 0.13);
    for (let dx = -reach; dx <= reach; dx += p) {
      const by = y - rise * (1 - (dx / reach) ** 2);
      put("#201b30", x + dx, by + p, p, p * 4);
      put("#913f47", x + dx, by, p, p * 2);
      put("#d88868", x + dx, by - p * 3, p, p);
      if (Math.floor((dx + reach) / p) % 4 === 0) put("#a9514d", x + dx, by - p * 4, p, p * 5);
    }
    for (const side of [-1, 1]) {
      const bank = x + side * reach;
      const innX = left + work * (side > 0 ? 0.676 : 0.324);
      const innY = art.baseline - h * 0.006;
      const steps = Math.max(1, Math.ceil(Math.abs(innX - bank) / p));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const cx = bank + (innX - bank) * t, cy = y + (innY - y) * t * t;
        put("#573b4c", cx, cy, p * 2, p * 3);
        put(i % 8 ? "#916260" : "#c17f68", cx, cy, p * 2, p, 0.85);
      }
      put("#674759", bank - p * 2, y, p * 5, p * 6);
      put("#c48674", bank - p * 2, y, p * 5, p);
      put("#ad574e", bank, y - p * 8, p, p * 8);
      put("#f0a36a", bank - p, y - p * 10, p * 3, p * 4);
      put("#ffebb2", bank, y - p * 9, p, p * 3);
      put("#64354a", bank - p * 2, y - p * 11, p * 5, p);
    }
  }
  ctx.globalAlpha = 1;
}

function bridge(put: Pen, p: number, art: SceneScenery) {
  const { x, y } = art.bridge;
  const span = Math.max(p * 8, (art.banks[0].right - art.banks[0].left) * 0.58);
  const rise = Math.min(p * 11, span * 0.15);
  const deck = (u: number) => y - rise * (1 - u * u);
  for (let dx = -span; dx <= span; dx += p) {
    const ty = deck(dx / span);
    put("#271d3c", x + dx, ty, p, p * 4);
    put("#a7494a", x + dx, ty, p, p * 2);
    put("#e17960", x + dx, ty - p * 5, p, p);
    put("#a7494a", x + dx, ty - p * 2, p, p);
  }
  for (let i = -14; i <= 14; i++) {
    const u = i / 14, cx = x + u * span, cy = deck(u);
    put("#a7494a", cx, cy - p * 6, p, p * 6);
    if (i % 4 !== 2 && i % 4 !== -2) continue;
    put("#3a2541", cx - p, cy + p * 2, p * 3, y - cy + p * 2);
    put("#7b414c", cx, cy + p * 2, p, y - cy + p * 2);
    put("#74384c", cx, cy - p * 9, p, p * 5);
    put("#ff9b64", cx - p * 4, cy - p * 12, p * 9, p * 8, 0.09);
    put("#f58555", cx - p, cy - p * 10, p * 3, p * 4);
    put("#ffdd8f", cx, cy - p * 10, p, p * 4);
    put("#51334e", cx - p * 2, cy - p * 11, p * 5, p);
  }
}

function willow(put: Pen, random: () => number, hero: SceneScenery["heroes"][number], p: number) {
  const { x, y, width: w, height: h } = hero;
  const inward = hero.side ? -1 : 1;
  const bend = (t: number) => x + inward * w * (0.25 * t - 0.05 * Math.sin(t * 6));
  // The warm, broken edge turns into roots before the dark bank. No thin
  // continuous arc between two nearly identical purples.
  for (let off = -p * 2; off < h * 0.89; off += p) {
    const t = off / h, cx = bend(t);
    const half = p * (4.2 - t * 3.7 + 3.5 * Math.max(0, 1 - t * 8));
    put("#2c2037", cx - half, y - off, half * 2, p);
    put("#543346", cx - half * 0.54, y - off, half * 1.15, p);
    if (random() > 0.27) put("#995e5b", cx + inward * half * 0.48, y - off, p, p);
    if (random() < 0.43) put("#191a30", cx - inward * half * 0.83, y - off, p, p);
  }
  for (let limb = 0; limb < 6; limb++) {
    const t = 0.39 + limb * 0.089;
    const dir = limb % 2 ? -inward : inward;
    const len = w * (0.35 + 0.14 * random()) * (limb === 0 ? 0.71 : 1);
    const lift = 0.09 + random() * 0.077;
    for (let i = 0; i < len; i += p) {
      const u = i / len, cx = bend(t) + i * dir;
      const cy = y - h * (t + lift * Math.sin(u * 2.47));
      put("#372339", cx, cy, p * 2, p * (u < 0.47 ? 4 : 2));
      if (u < 0.18 || i % (p * 2) !== 0) continue;
      const drop = (0.08 + 0.2 * random() + 0.066 * Math.cos(u * 12)) * h;
      const shade = ["#276660", "#1f4b57", "#407468"][limb % 3];
      const sway = (0.7 + random()) * p;
      for (let j = 0; j < drop; j += p) {
        const v = j / drop;
        const sx = cx + inward * (sway * Math.sin(4 * v) + j * 0.08);
        if (v < 0.7) put("#142e42", sx, cy + j, p, p * 2);
        if (random() > 0.18 + 0.36 * v) {
          put(shade, sx + (j % (p * 4) ? -p : p), cy + j, p, p * 2, 0.88);
          if (random() > 0.77) put("#83a285", sx, cy + j, p, p, 0.74);
        }
      }
    }
  }
  for (let i = -12; i <= 12; i++) {
    const rise = (1 + random() * 4) * p;
    put("#131d32", x + i * p, y - rise, p, rise + p * 8);
    if (random() < 0.6) put("#384956", x + i * p, y - rise, p * 2, p);
  }
}

function grasses(put: Pen, random: () => number, hero: SceneScenery["heroes"][number], p: number, h: number) {
  const { x, width: w, height } = hero;
  const sign = hero.side ? -1 : 1;
  for (let i = 0; i < 37; i++) {
    const t = i / 36, cx = x + sign * (t - 0.5) * w * 1.44, cy = h - p * (1 + random() * 12);
    const clump = 0.12 * Math.sin(t * 18 + sign);
    const stalk = height * (0.21 + clump + random() * 0.44) * (1.3 - 0.51 * t);
    const tilt = sign * (random() * 0.65 - 0.29 + Math.sin(t * 14) * 0.09);
    const color = ["#1a534d", "#27605a", "#123e43", "#234d4e"][i % 4];
    for (let j = 0; j < stalk; j += p) {
      const sx = cx + tilt * j * j / stalk;
      put(color, sx, cy - j, j < stalk * 0.58 ? p * 2 : p, p);
      if (j % (p * 12) === 0) {
        for (let n = 0; n < 5; n++) put("#397361", sx + n * p * sign, cy - j - n * p, p, p * 2);
      }
    }
    const tip = cx + tilt * stalk, top = cy - stalk;
    if (i % 6 === 0) {
      put("#626ba0", tip - p * 3, top - p, p * 7, p * 2);
      put("#888bcc", tip - p, top - p * 4, p * 3, p * 4);
      put("#b4abe2", tip - p * 2, top - p * 2, p * 5, p);
      put("#eed69b", tip, top - p, p, p * 2);
    } else if (i % 4 === 1) {
      put("#7f8155", tip - p, top - p * 7, p * 2, p * 7);
      put("#b6a272", tip, top - p * 8, p, p * 3);
    }
  }
}

export function paintRiverStill(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery) {
  const { width: w, height: h, pixel: p } = scene;
  const marsh = art.id === "firefly-marsh", put = pixels(ctx, p);
  const random = seededRandom(scene.seed + (marsh ? 477 : 825));
  const { horizon: y, moon } = art;
  orb(ctx, put, moon.x, moon.y, p * (marsh ? 6 : 8), p, marsh ? "#a1dccc" : "#f8c795");
  const haze = ctx.createLinearGradient(0, h * 0.42, 0, y);
  haze.addColorStop(0, "#527c8700");
  haze.addColorStop(1, marsh ? "#4f93906e" : "#ce836c53");
  ctx.fillStyle = haze; ctx.globalAlpha = 1; ctx.fillRect(0, h * 0.42, w, y - h * 0.42);
  // Three ridges share a skyline but differ in colour and relief.
  for (let i = 0; i < art.skyline.length - 1; i++) {
    const a = art.skyline[i], b = art.skyline[i + 1];
    for (let x = a.x; x < b.x; x += p) {
      const top = a.y + (b.y - a.y) * (x - a.x) / Math.max(p, b.x - a.x);
      const distant = top - h * (0.056 + 0.026 * Math.cos(x / w * 13 + 1));
      put(marsh ? "#29545e" : "#594063", x, distant, p, h - distant + p);
      put(marsh ? "#204951" : "#433858", x, top, p, h - top + p);
      if (marsh && random() < 0.2) {
        const ht = p * Math.ceil(random() * 6);
        put("#204951", x, top - ht, p, ht * 2);
      }
      const ridge = Math.min(y - p * 3, top + h * (0.04 + 0.022 * Math.sin(x / w * 36)));
      put(marsh ? "#163c45" : "#373456", x, ridge, p, h - ridge);
      const near = Math.min(y, ridge + p * (3 + random() * 6));
      put(marsh ? "#0e2b35" : "#212440", x, near, p, h - near);
    }
  }
  for (const m of art.midground) {
    put(m.color, m.x, m.y, p * (marsh ? 1 : 2), p, m.alpha * (marsh ? 0.48 : 1));
    if (!marsh) put("#ffa073", m.x + p * 3, m.y, p, p, m.alpha * 0.55);
  }
  const [a, b] = art.banks;
  for (let row = y; row < h; row += p) {
    const t = (row - y) / Math.max(1, h - y);
    const band = interpolateBanks(art.banks, row);
    const l = band.left, r = band.right;
    put(marsh ? "#20576a" : "#4a355f", l, row, r - l, p);
    put(marsh ? "#071d2d" : "#121934", l, row, r - l, p, 0.24 + t * 0.67);
    for (const side of [-1, 1]) {
      const edge = side === -1 ? l : r;
      const shadow = p * (3 + 5 * random() + t * 4);
      put(marsh ? "#092831" : "#1d2138", edge - (side === 1 ? shadow : 0), row, shadow, p, 0.63);
    }
    const n = Math.min(19, Math.floor((r - l) / (p * 21)));
    for (let i = 0; i < n; i++) {
      const x = l + (r - l) * random();
      const len = Math.min(r - x, p * (1 + random() * (4 + t * 9)));
      put(marsh ? "#86c0a8" : "#be8bab", x, row, len, p, 0.07 + random() * 0.21);
    }
    if (row % (p * 3) === 0) {
      const cx = a.left + (a.right - a.left) * (marsh ? 0.16 : 0.84);
      put(marsh ? "#97e2c1" : "#ffb981", cx - p * 7 + random() * p * 9, row, p * (3 + random() * 11), p, 0.32 - t * 0.23);
    }
  }
  if (!marsh) {
    bridge(put, p, art);
    const span = Math.max(p * 8, (a.right - a.left) * 0.58);
    for (const pier of [-10, -6, -2, 2, 6, 10]) {
      const center = art.bridge.x + pier / 14 * span;
      for (let j = 0; j < 16; j++) {
        const row = y + j * 2 * p;
        const x = center + (random() - 0.5) * p * (2 + j * 0.45);
        const length = p * (1 + random() * 4);
        put("#100f28", x - length, row, length * 2, p * 2, 0.55 - j * 0.03);
        if (random() > 0.27) put(j % 2 ? "#ffa76b" : "#c66556", x, row, length, p, 0.45 - 0.025 * j);
      }
    }
  } else {
    // Low lily pads catch the cool light beneath the foreground grasses.
    for (let i = 0; i < 19; i++) {
      const side = i % 2, t = 0.25 + random() * 0.72;
      const bank = side ? a.right + (b.right - a.right) * t : a.left + (b.left - a.left) * t;
      const x = bank + (side ? -1 : 1) * (0.018 + random() * 0.115) * (a.right - a.left);
      const row = y + t * (h - y), r = p * (3 + random() * 5);
      put("#0a202f", x - r, row + p, r * 2, p);
      put("#20594d", x - r, row, r * 2, p);
      put("#367565", x - r * 0.68, row - p, r * 1.35, p);
      put("#63a68c", x - r * 0.6, row - p, r * 0.52, p);
      if (i % 4 === 0) {
        put("#b996b4", x - p, row - p * 2, p * 3, p);
        put("#f4d2cc", x, row - p * 3, p, p);
      }
    }
  }
  for (const hero of art.heroes) {
    if (marsh) grasses(put, random, hero, p, h);
    else willow(put, random, hero, p);
  }
  // Banks extend past the canvas so that the foreground has no exposed roots.
  for (const side of [0, 1]) {
    for (let x = 0; x < w * 0.27; x += p) {
      const edge = x / (w * 0.27);
      const bumps = Math.sin(edge * 18 + side * 2) * 0.013 + Math.cos(edge * 11) * 0.021;
      const depth = Math.max(p, h * (0.143 + bumps) * (1 - edge * edge) + random() * p * 4);
      const cx = side ? w - x - p : x;
      put(marsh ? "#09242c" : "#121930", cx, h - depth, p, depth + p);
      if (random() > 0.68) put(marsh ? "#366054" : "#374c59", cx, h - depth - p, p * 3, p);
      if (!marsh && x % (p * 7) === 0) {
        const len = 3 + Math.floor(random() * 7);
        for (let i = 1; i <= len; i++) {
          put("#203444", cx + i * p * 0.4, h - depth - i * p, p, p);
          if (i < len * 0.72) put("#365564", cx - i * p * 0.6, h - depth - i * p, p, p);
        }
      }
    }
  }
  ctx.globalAlpha = 1;
}
