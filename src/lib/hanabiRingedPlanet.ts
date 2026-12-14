import { artArea, disk, glow, paintSky, TAU, type Illustration, type Pen } from "./hanabiArtwork";
import { motionClearance } from "./hanabiWaterside";
import type { HanabiScene, SceneScenery } from "./hanabiScenery";
import { seededRandom } from "./hanabiScene";

function ellipse(ctx: Pen, x: number, y: number, a: number, b: number, tilt: number, color: string, width = 1,
  from = 0, to = TAU) {
  ctx.lineWidth = width; ctx.strokeStyle = color;
  ctx.beginPath(); ctx.ellipse(x, y, a, b, tilt, from, to); ctx.stroke();
}

const tilt = -0.31;
const inclination = 0.258;
const outerRing = 2.06;
const chart = {
  dark: {
    ink: "#a5dfd4", gold: "#ffce85", smallStar: "#d8e4ff54", star: "#ffe1ac", line: "#a0b6df59",
    moon: "#111a32", crescent: "#ace4ce", sun: "#ffdda2", track: ["#86c9c77d", "#d0bc886b"], planets: ["#85e3d1", "#ffcd80"],
  },
  light: {
    ink: "#206472", gold: "#955637", smallStar: "#284f704a", star: "#254963", line: "#33587762",
    moon: "#37647c", crescent: "#ffe8b4", sun: "#a75132", track: ["#2563799c", "#8f4c367a"], planets: ["#177682", "#b5532f"],
  },
};
type Chart = typeof chart.dark;

// The thickness of an inclined band narrows across the globe. Filling the
// space between two ellipses keeps the divisions open at both extremities.
function engravedRing(ctx: Pen, r: number, front: boolean, light: boolean) {
  const start = front ? 0 : Math.PI, end = start + Math.PI;
  const shade = ctx.createLinearGradient(0, 0, r * 2, 0);
  shade.addColorStop(0, "#291a3a1a"); shade.addColorStop(0.66, "#291a3aaa"); shade.addColorStop(1, "#291a3a1a");
  for (const [inner, outer, ink] of [
    [1.29, 1.32, "#a26555"], [1.38, 1.51, "#864949"], [1.51, 1.55, "#be7656"],
    [1.55, 1.69, "#e7a568"], [1.69, 1.72, "#ffe3a5"], [1.76, 1.8, "#a0614f"],
    [1.82, 1.92, "#c58a62"], [1.97, 1.99, "#ffe4a6"],
  ] as const) {
    const a = outer * r, b = inner * r;
    ctx.beginPath();
    ctx.ellipse(0, 0, a, a * inclination, 0, start, end);
    ctx.ellipse(0, 0, b, b * inclination, 0, end, start, true);
    ctx.closePath(); ctx.fillStyle = ink; ctx.fill();
    if (!front) {
      ctx.fillStyle = shade; ctx.fill();
    }
  }
  for (const size of [1.37, 1.62, 1.91, outerRing]) {
    const a = r * size;
    ellipse(ctx, 0, 0, a, a * inclination, 0, light ? "#74394a" : "#f6ce90", Math.max(0.6, r * 0.007), start, end);
  }
}

function planet(ctx: Pen, x: number, y: number, r: number, light: boolean) {
  glow(ctx, x, y, r * 2.15, light ? "#fff1b5ad" : "#a5786b64");
  ctx.save();
  ctx.translate(x, y); ctx.rotate(tilt);
  engravedRing(ctx, r, false, light);
  const globe = ctx.createRadialGradient(-r * 0.72, -r * 0.62, 0, -r * 0.48, -r * 0.29, r * 1.47);
  globe.addColorStop(0, "#ffdc97"); globe.addColorStop(0.36, "#dc9254");
  globe.addColorStop(0.73, "#783e50"); globe.addColorStop(1, "#241c36");
  disk(ctx, 0, 0, r, globe);
  ctx.save(); ctx.clip();
  // Each band curves towards the equator. Engraved hatching stays on the globe.
  for (let i = -42; i < 42; i++) {
    const v = i / 42, b = Math.sqrt(1 - v * v);
    const ink = i % 8 === 0 ? "#41253c95" : i % 3 ? "#f9dc948a" : "#4d1d3c66";
    ellipse(ctx, 0, v * r, b * r, b * r * 0.22, 0, ink, Math.max(0.4, r * (i % 8 ? 0.006 : 0.021)), 0, Math.PI);
  }
  const shadow = ctx.createLinearGradient(-r * 0.48, -r, r, r * 0.46);
  shadow.addColorStop(0, "#19142500"); shadow.addColorStop(0.53, "#17172eb5"); shadow.addColorStop(1, "#0f1329ea");
  disk(ctx, r * 0.625, r * 0.16, r * 1.135, shadow);
  for (let i = 0; i < 43; i++) {
    const a = (i / 42 - 0.5) * 2;
    ctx.strokeStyle = "#ffca7a25"; ctx.lineWidth = 0.8;
    ctx.beginPath(); ctx.moveTo(r * a, r); ctx.lineTo(r * (a + 1), -r); ctx.stroke();
  }
  // The ring casts a second, narrower curve on the lit limb.
  ellipse(ctx, 0, r * 0.146, 1.59 * r, 1.59 * r * inclination, 0, "#27173289", r * 0.14, 0, Math.PI);
  ctx.restore();
  ellipse(ctx, 0, 0, r, r, 0, light ? "#673248" : "#f7cd87", Math.max(0.8, r * 0.009));
  engravedRing(ctx, r, true, light);
  ctx.restore();
}

function eclipse(ctx: Pen, x: number, y: number, r: number, c: Chart) {
  glow(ctx, x, y, r * 2.3, "#6ed5d170");
  ellipse(ctx, x, y, r * 1.23, r * 1.23, 0, c.ink + "73");
  ellipse(ctx, x, y, r * 1.45, r * 1.45, 0, c.gold + "55");
  disk(ctx, x, y, r, c.crescent);
  disk(ctx, x + r * 0.2, y - r * 0.105, r * 0.97, c.moon);
  ellipse(ctx, x, y, r, r, 0, c.ink + "75", 0.7);
  for (let i = 0; i < 72; i++) {
    const theta = i * TAU / 72;
    const a = Math.cos(theta) * r, b = Math.sin(theta) * r;
    ctx.strokeStyle = i % 6 ? c.ink + "9e" : c.gold; ctx.lineWidth = i % 6 ? 0.6 : 1.2;
    const t = i % 6 ? 1.31 : 1.47;
    ctx.beginPath(); ctx.moveTo(x + 1.22 * a, y + 1.22 * b); ctx.lineTo(x + a * t, y + b * t); ctx.stroke();
  }
}

const angles = [0.16, 2.88, 3.85, 5.32, 1.32, 0.37];

function orbit(scene: HanabiScene, i: number) {
  const { left, width } = artArea(scene), h = scene.height;
  const a = Math.min(width * 0.331, h * 1.12) * (0.18 + i * 0.144);
  return { x: left + width * 0.33, y: h * 0.791, a,
    b: Math.min(a * 0.48, h * (0.033 + i * 0.028)), tilt: -0.22 + i * 0.034 };
}

function chartLayout(scene: HanabiScene, art: SceneScenery) {
  const { left, width, unit } = artArea(scene), h = scene.height;
  const [west, east] = art.heroes;
  const r = unit * 0.144, dial = Math.min(unit * 0.054, west.width * 0.31);
  const arc = { x: left + width * 0.51, y: h * 1.295, a: width * 0.682, b: h * 1.231 };
  return {
    arc, unit, r, cx: Math.min(east.x - r * 1.31, scene.width - r * 2.36),
    cy: east.y - east.height * 0.35,
    dial, mx: Math.max(west.x, left + dial * 1.79), my: west.height * 0.865,
  };
}

// The small orbital chart is behind both the globe and its rings. Measure
// the distance to the inclined disc in its own axes, including the trail.
function chartVisibility(dx: number, dy: number, r: number, tail: number) {
  const u = dx * Math.cos(tilt) + dy * Math.sin(tilt);
  const v = dy * Math.cos(tilt) - dx * Math.sin(tilt);
  const ring = Math.hypot(u * inclination, v) - outerRing * r * inclination;
  const globe = Math.hypot(dx, dy) - r;
  return Math.max(0, Math.min(1, (Math.min(ring, globe) - tail) / 22));
}

export const ringedPlanet = {
  id: "ringed-planet", label: "環の惑星", accent: "#ffcf85", salt: 283, landmark: "planet",
  sky: [11, 14, 32, 34, 27, 53], lightSky: [135, 172, 193, 240, 223, 194],
  still(ctx, scene, art) {
    const { width: w, height: h } = scene;
    const { arc, unit, cx, cy, r, dial, mx, my } = chartLayout(scene, art);
    const light = !!scene.layout.lightSky, c = light ? chart.light : chart.dark;
    const random = seededRandom(scene.seed + 802);
    paintSky(ctx, scene, art);
    glow(ctx, w * 0.22, h, 0.89 * h, light ? "#a4d5ce9c" : "#264960a3");
    glow(ctx, w, 0, 0.75 * h, light ? "#ffefe196" : "#49305966");
    // A sweeping, stippled band across the chart, with a quiet center.
    for (let i = 0; i < 940; i++) {
      const u = random();
      const y = h * (0.064 + 0.59 * Math.pow(1 - u, 2) + (random() + random() - 1) * 0.23);
      disk(ctx, w * u, y, 0.32 + random() * 0.83, i % 4 ? c.smallStar : c.gold + "72");
    }
    for (const s of scene.stars) {
      disk(ctx, s.x, s.y, s.size, c.star + "a6");
      if (s.size > 1.3) {
        ctx.fillStyle = c.star + "bd";
        ctx.fillRect(s.x - 4, s.y - 0.4, 8, 0.8); ctx.fillRect(s.x - 0.4, s.y - 6, 0.8, 12);
      }
    }
    // The upper circle and its scale use the same projection as the pointer.
    ellipse(ctx, arc.x, arc.y, arc.a, arc.b, 0, c.line, 0.9);
    ellipse(ctx, arc.x, arc.y, arc.a + 6, arc.b + 6, 0, c.line, 0.6);
    for (let i = -42; i <= 42; i++) {
      const a = i * 0.021, x = arc.x + arc.a * Math.sin(a), y = arc.y - arc.b * Math.cos(a);
      const len = i % 5 ? 3 : 10;
      ctx.strokeStyle = i % 5 ? c.line : c.gold + "a0"; ctx.lineWidth = 0.85;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - len * Math.sin(a), y + len * Math.cos(a)); ctx.stroke();
      if (i % 10 === 0) disk(ctx, x, y, 1.85, c.gold);
    }
    eclipse(ctx, mx, my, dial, c);
    for (const m of art.midground) {
      const x = m.x, y = h * (0.67 + 0.25 * Math.pow(x / w - 0.61, 2));
      disk(ctx, x, y, m.size * 0.82, c.gold + "95");
    }
    for (let i = 0; i < angles.length; i++) {
      const o = orbit(scene, i);
      ellipse(ctx, o.x, o.y, o.a, o.b, o.tilt, c.track[i % 2], 1);
      if (i === 4) ellipse(ctx, o.x, o.y, o.a + 5, o.b + 4, o.tilt, c.gold + "45", 0.7);
    }
    const origin = orbit(scene, 0);
    glow(ctx, origin.x, origin.y, unit * 0.126, light ? "#fffbe8f0" : "#f2aa508f");
    disk(ctx, origin.x, origin.y, unit * 0.015, c.sun);
    for (const k of [0.022, 0.026, 0.05]) ellipse(ctx, origin.x, origin.y, unit * k, unit * k, 0, c.gold + "96");
    planet(ctx, cx, cy, r, light);
  },
  motion(ctx, scene, art, seconds) {
    const { arc, unit, cx, cy, r, dial, mx, my } = chartLayout(scene, art);
    const c = scene.layout.lightSky ? chart.light : chart.dark;
    // The bead runs along the top scale. Its angular speed accounts for both
    // axes, including tall windows where the vertical radius is longer.
    const mark = 0.56 * Math.sin(seconds * 28 / Math.max(48, arc.a, arc.b) - 0.38);
    const px = arc.x + arc.a * Math.sin(mark), py = arc.y - arc.b * Math.cos(mark);
    const pointer = Math.min(6, unit * 0.006);
    ctx.globalAlpha = motionClearance(scene.layout, px, py, 12, 12);
    if (ctx.globalAlpha) {
      disk(ctx, px, py, pointer * 1.8, c.moon);
      ellipse(ctx, px, py, pointer * 1.8, pointer * 1.8, 0, c.gold);
      disk(ctx, px, py, pointer, c.star);
    }
    for (const star of scene.stars) {
      if (star.size <= 1.3) continue;
      const alpha = motionClearance(scene.layout, star.x, star.y, 7, 9);
      if (!alpha) continue;
      ctx.globalAlpha = alpha * (0.23 + 0.21 * Math.cos(star.phase + seconds * star.speed));
      ctx.fillStyle = c.star;
      ctx.fillRect(star.x - 6, star.y - 0.6, 12, 1.2);
      ctx.fillRect(star.x - 0.6, star.y - 8, 1.2, 16);
    }
    // One moon follows the dial. The other passes behind the planet on the
    // far half of the same inclined plane as the bands.
    for (const near of [false, true]) {
      const a = near ? 2.19 * r : dial * 1.46;
      const b = near ? inclination * a : a, angle = near ? tilt : 0;
      const phase = (near ? 1.64 : -2.5) + seconds * (near ? 32 : 17) / Math.max(32, a);
      const dx = a * Math.cos(phase), dy = b * Math.sin(phase);
      const x = (near ? cx : mx) + dx * Math.cos(angle) - dy * Math.sin(angle);
      const y = (near ? cy : my) + dx * Math.sin(angle) + dy * Math.cos(angle);
      const size = Math.min(8, unit * (near ? 0.009 : 0.0053));
      const alpha = motionClearance(scene.layout, x, y, size * 2, size * 2);
      ctx.globalAlpha = near && dy < 0 ? alpha * Math.max(0, Math.min(1, (Math.hypot(dx, dy) - r) / 18)) : alpha;
      if (!ctx.globalAlpha) continue;
      disk(ctx, x, y, size * 1.42, c.moon);
      disk(ctx, x, y, size, near ? "#bdf5dd" : "#ffde88");
      if (near) disk(ctx, x + 0.36 * size, y + 0.16 * size, size * 0.72, "#357879");
    }
    for (let i = 0; i < angles.length; i++) {
      const o = orbit(scene, i);
      if (o.a < 16) continue;
      const angle = angles[i] + seconds * (31 - 2 * i) / o.a;
      const sin = Math.sin(o.tilt), cos = Math.cos(o.tilt);
      const x = o.x + o.a * cos * Math.cos(angle) - o.b * sin * Math.sin(angle);
      const y = o.y + o.a * sin * Math.cos(angle) + o.b * cos * Math.sin(angle);
      const size = Math.min(8, unit * (0.0045 + (i % 3) * 0.0021));
      const tail = Math.min(o.a * 0.22, 25);
      const alpha = motionClearance(scene.layout, x, y, tail + size, tail + size)
        * chartVisibility(x - cx, y - cy, r, tail + size);
      if (!alpha) continue;
      const color = c.planets[i % 2];
      ctx.globalAlpha = alpha;
      ellipse(ctx, o.x, o.y, o.a, o.b, o.tilt, color, 1.5, angle - tail / o.a, angle);
      disk(ctx, x, y, size + 1.9, c.moon);
      disk(ctx, x, y, size, color);
      disk(ctx, x + size * 0.28, y + size * 0.21, size * 0.71, i % 2 ? "#8c493d" : "#23566d");
      if (i % 3 === 2) ellipse(ctx, x, y, 1.76 * size, 1.76 * size, 0, color, 0.8);
    }
  },
} as const satisfies Illustration & { id: string };
