import { artArea, disk, glow, paintSky, resting, sprite, TAU, type Illustration, type Pen } from "./hanabiArtwork";
import type { HanabiScene, SceneScenery } from "./hanabiScenery";
import { seededRandom } from "./hanabiScene";
import { motionClearance } from "./hanabiWaterside";

function cut(ctx: Pen, color: string, ...corners: number[]) {
  ctx.beginPath();
  ctx.moveTo(corners[0], corners[1]);
  for (let i = 2; i < corners.length; i += 2) ctx.lineTo(corners[i], corners[i + 1]);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

// Each cut edge has a narrow lip and a shadow of the sheet directly above it.
function ridge(ctx: Pen, w: number, h: number, color: string, edge: (t: number) => number) {
  for (const [offset, ink] of [[-0.007, "#122e4138"], [-0.002, "#fff0bb8c"], [0, color]] as const) {
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i <= 90; i++) ctx.lineTo(w * i / 90, h * (edge(i / 90) + offset));
    ctx.lineTo(w, h);
    ctx.fillStyle = ink; ctx.fill();
  }
}

function peak(ctx: Pen, x: number, y: number, a: number, b: number, light: string, shade: string, fold: number) {
  ctx.save(); ctx.translate(x, y); ctx.scale(a, b);
  // Give each sheet its own shoulder, snow line and central crease.
  const l = -0.57 + fold * 0.09, p = 0.49 - fold * 0.07, q = 0.33 + fold * 0.06;
  const silhouette = [-1, 1, l, p, -0.43, p - 0.031, 0, 0, 0.6, 0.51, 0.7, 0.55, 1, 1];
  ctx.save(); ctx.translate(-0.012, -0.017); cut(ctx, "#44243940", ...silhouette); ctx.restore();
  cut(ctx, light, ...silhouette);
  cut(ctx, shade, 0, 0, 0.6, 0.51, 0.7, 0.55, 1, 1, 0.065, 1, -0.128, 0.57);
  cut(ctx, "#34133722", 0, 0, 0.43, 0.53, 1, 1, 0.6, 0.6, 0.17, 0.37);
  cut(ctx, "#ffe69a52", l, p, -0.43, p - 0.031, -0.17, 0.23, -0.52, 0.69, -0.39, 0.5, -0.72, 0.78);
  cut(ctx, "#ffedaf40", 0, 0, -0.128, 0.57, -0.36, 0.83, -0.2, 0.52);
  cut(ctx, "#fff0cc", 0, 0, -0.304, (p - 0.031) * 0.707, -0.184, 0.22,
    -0.147, q, -0.086, 0.24, -0.061, 0.29, 0.084, 0.18, 0.27, 0.23);
  cut(ctx, "#e7bd91", 0, 0, -0.061, 0.29, 0.084, 0.18, 0.27, 0.23);
  ctx.restore();
}

function fir(ctx: Pen, x: number, y: number, height: number, light: boolean, layered: boolean) {
  ctx.save(); ctx.translate(x, y); ctx.scale(height, height);
  for (const side of [-1, 1]) {
    const ink = side < 0 ? (light ? "#4e8f78" : "#346e68") : (light ? "#246963" : "#1b4852");
    if (layered) {
      cut(ctx, ink, 0, -1, 0.17 * side, -0.52, 0.093 * side, -0.54, 0.24 * side, -0.21,
        0.153 * side, -0.235, 0.288 * side, 0.06, 0, 0.06);
    } else cut(ctx, ink, 0, -1, side * 0.22, 0.07, 0, 0.07);
  }
  ctx.restore();
}

function paperCloud(ctx: Pen, x: number, y: number, size: number, light: boolean) {
  ctx.save(); ctx.translate(x, y); ctx.scale(size, size);
  for (const shade of [true, false]) {
    ctx.save();
    if (shade) ctx.translate(0.018, 0.035);
    ctx.fillStyle = shade ? "#133a542c" : light ? "#fff8db" : "#c6d2da";
    ctx.beginPath();
    ctx.moveTo(-1, 0);
    ctx.bezierCurveTo(-0.99, -0.16, -0.79, -0.19, -0.64, -0.13);
    ctx.bezierCurveTo(-0.49, -0.35, -0.28, -0.25, -0.21, -0.2);
    ctx.bezierCurveTo(-0.18, -0.59, 0.38, -0.62, 0.42, -0.22);
    ctx.bezierCurveTo(0.63, -0.29, 0.7, -0.12, 0.74, -0.1);
    ctx.quadraticCurveTo(0.95, -0.15, 1, 0);
    ctx.closePath(); ctx.fill(); ctx.restore();
  }
  ctx.fillStyle = "#fff3ce90"; ctx.fillRect(-0.64, 0.067, 1.32, 0.016);
  ctx.restore();
}

function balloon(ctx: Pen, cool: boolean) {
  ctx.translate(82, 78);
  ctx.strokeStyle = "#553936"; ctx.lineWidth = 2;
  for (const side of [-1, 1]) {
    ctx.beginPath(); ctx.moveTo(20 * side, 82); ctx.lineTo(side * 10, 112); ctx.stroke();
  }
  cut(ctx, "#674338", -13, 108, 13, 108, 10, 126, -10, 126);
  cut(ctx, "#e69e59", -13, 108, 0, 108, 0, 125, -10, 125);
  ctx.fillStyle = "#ffc980"; ctx.fillRect(-14, 108, 28, 4);
  const stripes = cool ? ["#145468", "#48acaa", "#ffe4af", "#25869a"] : ["#b33735", "#fa7645", "#ffebb6", "#e34533"];
  for (const [i, k] of [1, 0.85, 0.65, 0.28].entries()) {
    ctx.beginPath(); ctx.moveTo(0, -72);
    for (const side of [1, -1]) {
      if (side < 0) ctx.moveTo(0, -72);
      ctx.bezierCurveTo(74 * k * side, -72, 94 * k * side, 7, 55 * k * side, 49);
      ctx.bezierCurveTo(42 * k * side, 64, 27 * k * side, 70, 19 * k * side, 88);
      ctx.lineTo(0, 88); ctx.closePath();
    }
    ctx.fillStyle = stripes[i]; ctx.fill();
  }
  cut(ctx, "#60294a2f", 0, -72, 38, -62, 65, -31, 69, 20, 43, 60, 19, 88, 0, 88);
  ctx.fillStyle = "#673633"; ctx.fillRect(-19, 86, 38, 5);
  ctx.strokeStyle = "#fff1c0"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-64, 25);
  for (let i = 0; i < 4; i++) ctx.quadraticCurveTo(-48 + i * 32, 46, -32 + i * 32, 25);
  ctx.stroke();
  for (let i = 0; i < 5; i++) disk(ctx, -64 + i * 32, 25, 3, "#ffda77");
}

function cloudBank(ctx: Pen, scene: HanabiScene, art: SceneScenery, seconds: number) {
  const { left, width, unit } = artArea(scene);
  const light = !!scene.layout.lightSky;
  const image = sprite(art, light ? "cloud-day" : "cloud-dusk", 416, 154, c => paperCloud(c, 204, 128, 200, light));
  if (!image) return;
  for (const far of [true, false]) {
    const size = unit * (far ? 0.062 : 0.083);
    const x = left + width * (far ? 0.72 : 0.23), y = scene.height * (far ? 0.081 : 0.114);
    const drift = Math.min(far ? 24 : 43, size * 0.72);
    // Shorten the excursion as a whole. The cloud never fades into text.
    const room = motionClearance(scene.layout, x, y - size * 0.23, size * 1.1 + drift, size * 0.48);
    const dx = drift * room * Math.sin(seconds * (far ? 0.086 : 0.126) + (far ? -0.94 : 0.4));
    ctx.save(); ctx.translate(x + dx, y); ctx.scale(far ? -1 : 1, far ? 0.61 : 0.88);
    ctx.drawImage(image, -size * 1.02, -size * 0.64, size * 2.08, size * 0.77);
    ctx.restore();
  }
}

function millSite(scene: HanabiScene) {
  const { width, left, unit } = artArea(scene);
  const x = left + 0.747 * width;
  return { x, y: scene.height * Math.min(meadow(x / scene.width), nearHill(x / scene.width)) - 0.077 * unit, size: unit * 0.05 };
}

function mill(ctx: Pen, scene: HanabiScene) {
  const { x, y, size } = millSite(scene);
  ctx.save(); ctx.translate(x, y); ctx.scale(size, size);
  cut(ctx, "#71394c60", -1.78, 1.51, -0.29, 1.22, 0.51, 1.38, -1.12, 1.58);
  cut(ctx, "#ffefc0", -0.32, 0, 0.32, 0, 0.51, 1.42, -0.51, 1.42);
  cut(ctx, "#dd9d65", 0.09, 0, 0.32, 0, 0.51, 1.42, 0.11, 1.42);
  cut(ctx, "#883c42", -0.43, 0.055, 0, -0.433, 0.43, 0.055);
  cut(ctx, "#cd5341", -0.43, 0.055, 0, -0.433, 0.094, 0.055);
  ctx.fillStyle = "#583c42"; ctx.fillRect(-0.16, 1, 0.22, 0.42);
  ctx.fillRect(-0.115, 0.48, 0.145, 0.2);
  ctx.restore();
}

function sails(ctx: Pen, scene: HanabiScene, seconds: number) {
  const { x, y, size } = millSite(scene);
  if (size < 2) return;
  const clear = motionClearance(scene.layout, x, y, size * 1.1, size * 1.1);
  ctx.save();
  ctx.translate(x, y); ctx.scale(size, size);
  ctx.rotate(-0.46 + (clear ? seconds * Math.min(0.26, 28 / size) : 0));
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = "#67383c"; ctx.fillRect(-0.029, -1.01, 0.058, 1.04);
    cut(ctx, "#874039", 0, -1.01, 0.226, -0.89, 0.09, -0.27, 0, -0.18);
    cut(ctx, "#ffebba", 0.02, -0.967, 0.195, -0.879, 0.062, -0.28, 0.02, -0.24);
    ctx.rotate(TAU / 4);
  }
  disk(ctx, 0, 0, 0.112, "#542f3a");
  disk(ctx, 0, 0, 0.054, "#ffce78");
  ctx.restore();
}

const meadow = (t: number) => 0.807 - 0.071 * Math.cos(t * 6.1 - 0.3);
const nearHill = (t: number) => 0.882 - 0.087 * Math.cos(t * 6.2 + 0.64);

function valleyPath(ctx: Pen, w: number, h: number) {
  // A narrow ribbon beginning at the saddle. Limit the spread of its
  // switchbacks so it doesn't stretch across an ultrawide window.
  ctx.save(); ctx.translate(w * 0.487, 0); ctx.scale(Math.min(w, h * 1.68), h);
  ctx.beginPath(); ctx.moveTo(0, 0.795);
  ctx.bezierCurveTo(-0.123, 0.841, 0.178, 0.843, 0.023, 0.881);
  ctx.bezierCurveTo(-0.071, 0.906, -0.234, 0.926, -0.15, 1.01);
  ctx.lineTo(-0.009, 1.01);
  ctx.bezierCurveTo(-0.196, 0.928, 0.024, 0.939, 0.084, 0.88);
  ctx.bezierCurveTo(0.153, 0.812, -0.096, 0.844, 0, 0.795);
  ctx.fillStyle = "#ffe291"; ctx.fill();
  ctx.strokeStyle = "#f3bd62"; ctx.lineWidth = 0.0014; ctx.stroke();
  ctx.restore();
}

export const paperSky = {
  id: "paper-sky", label: "切り絵の空", accent: "#ffc463", salt: 167, landmark: "peak",
  sky: [14, 43, 66, 62, 72, 99], lightSky: [102, 190, 209, 255, 238, 175],
  still(ctx, scene, art) {
    const { width: w, height: h, layout } = scene;
    const light = !!layout.lightSky;
    const { unit } = artArea(scene);
    const random = seededRandom(scene.seed + 495);
    paintSky(ctx, scene, art);
    const air = ctx.createLinearGradient(0, h * 0.25, 0, h * 0.77);
    air.addColorStop(0, "#ffd48700");
    air.addColorStop(0.47, light ? "#ffeaa575" : "#d88d867c");
    air.addColorStop(1, light ? "#ffdd96" : "#ffba72");
    ctx.fillStyle = air; ctx.fillRect(0, h * 0.25, w, h * 0.75);
    const [west, east] = art.heroes;
    const r = Math.min(east.width * 0.37, unit * 0.071);
    const sx = Math.min(east.x, w - r * 1.65), sun = h * 0.314;
    glow(ctx, sx, sun, r * 2.65, "#ffe58a48");
    for (let i = 0; i < 24; i++) {
      const a = i * TAU / 24, u = Math.cos(a) * r, v = Math.sin(a) * r;
      const length = i % 2 ? 1.22 : 1.39;
      cut(ctx, "#ffebb59c", sx + u * 1.1 + v * 0.025, sun + v * 1.1 - u * 0.025,
        sx + u * length, sun + v * length, sx + u * 1.1 - v * 0.025, sun + v * 1.1 + u * 0.025);
    }
    disk(ctx, sx, sun + r * 0.065, r, "#984d3840");
    disk(ctx, sx, sun, r, "#ffb753");
    disk(ctx, sx, sun, r * 0.917, light ? "#ffe787" : "#ffd277");
    for (const s of scene.stars) {
      ctx.fillStyle = light ? "#ffefd636" : "#ffe6ad85"; ctx.fillRect(s.x, s.y, s.size * 1.8, 0.85);
    }
    paperCloud(ctx, Math.max(west.x, unit * 0.117), h * 0.458, unit * 0.111, light);
    paperCloud(ctx, sx - r * 0.57, sun + r * 0.57, r * 0.94, light);

    // Two uneven distant cuts make a low pass between the folded peaks.
    for (let i = 0; i < 2; i++) {
      ctx.beginPath(); ctx.moveTo(0, h);
      for (const m of art.midground) {
        const t = m.x / w;
        const bend = 0.054 * Math.sin(16 * t + i * 1.9) + 0.019 * Math.cos(49 * t + i);
        ctx.lineTo(m.x, h * (0.643 + 0.065 * i + bend + 0.056 * m.alpha));
      }
      ctx.lineTo(w, h);
      ctx.fillStyle = i ? (light ? "#e5a068" : "#bd6e60") : (light ? "#edbb7e" : "#d5856a");
      ctx.fill();
    }
    const span = Math.min(w, h * 1.85);
    peak(ctx, w * 0.305, h * 0.608, span * 0.208, h * 0.259, light ? "#d78862" : "#ad6570", light ? "#ad5954" : "#754567", 1);
    peak(ctx, w * 0.706, h * 0.594, span * 0.19, h * 0.274, light ? "#d88153" : "#bc6560", light ? "#bd5641" : "#844261", -0.44);
    peak(ctx, w * 0.084, h * 0.508, span * 0.246, h * 0.359, light ? "#e88a50" : "#d57857", light ? "#af5046" : "#8a4359", -0.76);
    peak(ctx, w * 0.917, h * 0.483, span * 0.213, h * 0.369, light ? "#ce724c" : "#c16857", light ? "#884657" : "#67375a", 0.41);
    ridge(ctx, w, h, light ? "#e9aa42" : "#d68849", t => 0.755 - 0.063 * Math.sin(t * 7 + 1.7) - 0.04 * t);
    mill(ctx, scene);
    ridge(ctx, w, h, light ? "#4d9583" : "#347676", meadow);
    const site = millSite(scene);
    for (let i = 0; i < 84; i++) {
      const t = random();
      if (Math.abs(t - 0.46) < 0.17 || Math.abs(w * t - site.x) < site.size * 1.4) continue;
      const x = w * t, y = h * nearHill(t), s = unit * (0.027 + 0.073 * random());
      fir(ctx, x, y, s, light, i % 3 === 0);
    }
    ridge(ctx, w, h, light ? "#286260" : "#1f4f59", nearHill);
    ridge(ctx, w, h, light ? "#123e4c" : "#102e43", t => 0.961 - 0.076 * Math.cos(t * 6.2 - 0.25));
    valleyPath(ctx, w, h);
    // Small fibres keep broad, flat areas tactile without noise on moving edges.
    ctx.fillStyle = "#fff2d51c";
    for (let i = 0; i < 3800; i++) ctx.fillRect(random() * w, random() * h, 0.7 + random() * 3, 0.7);
  },
  motion(ctx, scene, art, seconds) {
    const { height: h, layout } = scene;
    const { left, width, unit } = artArea(scene);
    cloudBank(ctx, scene, art, seconds);
    sails(ctx, scene, seconds);
    for (let i = 0; i < 3; i++) {
      const near = i === 0;
      const anchor = near ? art.heroes[0].x : left + width * (i === 1 ? 0.567 : 0.405);
      const dx = Math.min(near ? 12 : 45, unit * (near ? 0.014 : 0.055));
      const dy = Math.min(near ? 35 : 15, h * (near ? 0.042 : 0.016));
      const r = Math.min(near ? art.heroes[0].width * 0.285 : 24, unit * (near ? 0.052 : i === 1 ? 0.023 : 0.014));
      const y0 = h * (near ? 0.259 : i === 1 ? 0.642 : 0.627);
      const covered = resting(scene, anchor, y0, dx, dy);
      const t = covered ? 0 : seconds;
      const x = anchor + Math.sin(t * (near ? 0.29 : 0.355) + i * 3) * dx;
      const y = y0 + Math.sin(t * (0.39 + i * 0.041) + i * 2) * dy;
      const alpha = covered ? 0.44 : motionClearance(layout, x, y, r * 1.14, r * 1.46);
      if (alpha <= 0 || r < 2) continue;
      const image = sprite(art, i === 1 ? "turquoise" : "vermillion", 164, 210, c => balloon(c, i === 1));
      if (!image) continue;
      ctx.globalAlpha = alpha;
      ctx.drawImage(image, x - r * 1.12, y - r * 1.44, r * 2.24, r * 2.88);
    }
    // Wrap the whole flock only after its last wing has cleared the right edge.
    ctx.strokeStyle = "#573346"; ctx.lineCap = "round";
    const front = (width * 0.226 + seconds * 22 + 72) % (width + 144) - 72;
    for (let i = 0; i < 6; i++) {
      const k = i < 3 ? i : 2 - i;
      const x = left + front - 19 * Math.abs(k);
      const slope = Math.max(0, 1 - Math.abs((x - left) / width - 0.486) * 4);
      const pass = slope * slope * (3 - 2 * slope);
      const y = h * 0.629 - Math.min(86, h * 0.14, width * 0.16) * pass + 9 * k + 6 * Math.sin(seconds * 0.7 + i);
      const alpha = motionClearance(layout, x, y, 9, 6);
      if (!alpha) continue;
      const d = 4 * Math.sin(seconds * 3.7 + i * 1.67);
      ctx.globalAlpha = 0.85 * alpha; ctx.lineWidth = 1.65;
      ctx.beginPath(); ctx.moveTo(x - 7, y - d);
      ctx.quadraticCurveTo(x - 2, y - 1, x, y + 1); ctx.quadraticCurveTo(x + 2, y - 1, x + 6, y - d); ctx.stroke();
    }
  },
} as const satisfies Illustration & { id: string };
