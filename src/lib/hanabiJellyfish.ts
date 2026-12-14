import { artArea, disk, glow, paintSky, resting, sprite, TAU, type Illustration, type Pen } from "./hanabiArtwork";
import type { HanabiScene, SceneScenery } from "./hanabiScenery";
import { seededRandom } from "./hanabiScene";
import { motionClearance } from "./hanabiWaterside";

function fan(ctx: Pen, random: () => number, x: number, y: number, length: number, ink: string) {
  ctx.strokeStyle = ink; ctx.lineCap = "round";
  const coral = (x: number, y: number, len: number, angle: number, depth: number) => {
    const endX = x + len * Math.sin(angle), endY = y - len * Math.cos(angle);
    ctx.lineWidth = Math.max(0.7, len * 0.1);
    ctx.beginPath(); ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * Math.sin(angle - 0.2) * 0.5, y - len * Math.cos(angle - 0.2) * 0.5, endX, endY);
    ctx.stroke();
    if (depth > 0) {
      coral(endX, endY, len * (0.61 + random() * 0.25), angle - 0.21 - random() * 0.32, depth - 1);
      coral(endX, endY, len * (0.62 + random() * 0.23), angle + 0.17 + random() * 0.34, depth - 1);
    } else if (random() > 0.45) disk(ctx, endX, endY, Math.max(1, len * 0.17), "#efb5c496");
  };
  coral(x, y, length, 0, 6);
}

// A translucent bell in its own small layer. The rim and internal lobes pulse
// together; the trailing filaments are drawn separately in world coordinates.
function bell(ctx: Pen, pink: boolean) {
  const glowInk = pink ? "#ffc2e1" : "#96f9fa";
  const edge = pink ? "#ffa4ce" : "#81eee5";
  const deep = pink ? "#985aca" : "#2370bd";
  const dome = ctx.createRadialGradient(106, 99, 4, 106, 99, 100);
  dome.addColorStop(0, deep + "1c"); dome.addColorStop(0.67, edge + "60");
  dome.addColorStop(0.92, glowInk + "ce"); dome.addColorStop(1, glowInk + "64");
  ctx.beginPath(); ctx.moveTo(10, 108);
  ctx.bezierCurveTo(9, -17, 205, -26, 210, 108);
  ctx.bezierCurveTo(176, 137, 44, 137, 10, 108);
  ctx.fillStyle = dome; ctx.fill();
  ctx.lineWidth = 2.6; ctx.strokeStyle = glowInk; ctx.stroke();
  ctx.fillStyle = deep + "73";
  ctx.beginPath(); ctx.ellipse(110, 109, 100, 21, 0, 0, TAU); ctx.fill();
  for (let i = -3; i <= 3; i++) {
    const dx = i * 28;
    ctx.strokeStyle = glowInk + "74"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(110, 12);
    ctx.bezierCurveTo(110 + dx * 0.67, 13, 110 + dx, 42, 110 + dx, 116 - i * i);
    ctx.stroke();
  }
  ctx.lineWidth = 4; ctx.strokeStyle = glowInk + "ad";
  for (let i = 0; i < 4; i++) {
    const a = Math.PI * (i / 2 + (pink ? 0.25 : 0.05));
    ctx.beginPath(); ctx.ellipse(110 + 16 * Math.cos(a), 72 + 13 * Math.sin(a), 15, 9, a, 0, TAU); ctx.stroke();
  }
  for (let i = 0; i < 10; i++) {
    const x = 10 + i * 20, y = 105 + 18 * Math.sin(i * Math.PI / 10);
    ctx.beginPath(); ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + 10, y + 23, x + 20, 105 + 18 * Math.sin((i + 1) * Math.PI / 10));
    ctx.strokeStyle = glowInk; ctx.lineWidth = 3; ctx.stroke();
    disk(ctx, x + 10, y + 13, 2.6, "#fff9df");
  }
  // A glazed rim and a few flecks catch the light from above.
  ctx.beginPath(); ctx.moveTo(36, 65); ctx.bezierCurveTo(49, 28, 84, 19, 115, 21);
  ctx.bezierCurveTo(76, 25, 60, 43, 36, 65);
  ctx.fillStyle = "#f2fffa91"; ctx.fill();
  const random = seededRandom(pink ? 3814 : 8512);
  for (let i = 0; i < 49; i++) {
    const t = random() * Math.PI, r = Math.sqrt(random()) * 81;
    disk(ctx, 110 + Math.cos(t) * r, 100 - Math.sin(t) * r, 1 + 2.5 * random(), glowInk + "ac");
  }
}

function tentacles(ctx: Pen, r: number, phase: number, pink: boolean, light: boolean) {
  ctx.lineCap = "round";
  // The tips trail the previous contraction. Leave a pair of soft, folded
  // oral arms between the longer threads at the rim.
  for (let i = -3; i <= 3; i++) {
    const u = i / 4, arm = Math.abs(i) === 1;
    const length = r * (arm ? 1.28 : 2.12 - Math.abs(u) * 0.46 + 0.19 * Math.cos(i * 4));
    const wave = phase * 0.81 + i * 1.59;
    const a = r * u;
    const mid = a + r * (0.14 * Math.sin(wave - 1.2) + 0.1 * Math.cos(phase - 1));
    const end = a + r * (0.29 * Math.sin(wave - 2.4) + 0.22 * Math.cos(phase - 2.2));
    ctx.beginPath(); ctx.moveTo(a, 0);
    ctx.bezierCurveTo(a + r * 0.3 * Math.sin(wave), length * 0.18,
      mid + r * 0.15 * Math.sin(wave - 0.6), length * 0.34, mid, length * 0.5);
    ctx.bezierCurveTo(mid - r * 0.15 * Math.sin(wave - 0.6), length * 0.66,
      end - r * 0.24 * Math.cos(wave - 2.4), length * 0.84, end, length);
    ctx.strokeStyle = pink ? "#ffd0eaaf" : "#acfff2a3";
    if (arm) {
      ctx.strokeStyle = pink ? "#e08dce6b" : light ? "#9776cd70" : "#79bdf261";
      ctx.lineWidth = r * 0.145; ctx.stroke();
      ctx.strokeStyle = pink ? "#ffd2e7a6" : "#b2eff7a6";
    }
    ctx.lineWidth = Math.max(0.75, r * (arm ? 0.032 : 0.018));
    ctx.stroke();
  }
}

function swimmer(ctx: Pen, scene: HanabiScene, art: SceneScenery, i: number, seconds: number) {
  const { left, width, unit } = artArea(scene);
  const pink = i === 1 || i === 3, near = i < 2;
  const x0 = near ? art.heroes[1 - i].x : left + width * (i === 2 ? 0.63 : 0.36);
  const y0 = scene.height * [0.31, 0.411, 0.711, 0.803][i];
  const dx = Math.min(near ? 8 : 32, unit * (near ? 0.011 : 0.041));
  const dy = Math.min(28, unit * (near ? 0.034 : 0.024));
  const radius = unit * [0.053, 0.043, 0.025, 0.017][i];
  if (radius < 1) return;

  const kick = Math.min(radius * 0.16, 6);
  const covered = resting(scene, x0, y0, dx, dy + kick);
  const t = covered ? 0 : seconds;
  const phase = t * (1.12 + i * 0.14) + i * 1.8;
  const current = t * (0.31 + i * 0.027) + i * 2.1;
  // A short push as the rim closes, then a longer glide while it relaxes.
  const pulse = Math.sin(phase) * (1 + 0.36 * Math.cos(phase));
  const x = x0 + dx * Math.sin(current);
  const y = y0 + dy * Math.cos(t * (0.36 + i * 0.034) + i * 1.2) + kick * Math.cos(phase);
  const alpha = covered ? 0.54 : motionClearance(scene.layout, x, y + radius * 0.32, radius * 1.5, radius * 2.16);
  if (!alpha) return;
  const image = sprite(art, pink ? "pearl" : "aqua", 260, 242, c => {
    c.translate(20, 48);
    glow(c, 110, 74, 120, pink ? "#ff9acc2c" : "#64fffa28");
    bell(c, pink);
  });
  if (!image) return;
  const a = radius * (1 - 0.09 * pulse), b = radius * (1 + 0.115 * pulse);
  ctx.globalAlpha = alpha * (near ? 1 : 0.76);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(0.087 * Math.cos(current));
  tentacles(ctx, radius, phase, pink, !!scene.layout.lightSky);
  ctx.drawImage(image, -a * 1.3, -b * 1.58, 2.6 * a, 2.42 * b);
  ctx.restore();
}

function waterLight(ctx: Pen, width: number, height: number, random: () => number) {
  // Concentrate the ripples near the surface. Only short, isolated reflections
  // move; the broad shafts of light never flash under a reading surface.
  const unit = Math.min(width, height);
  const rays = ctx.createLinearGradient(0, 0, 0, height * 0.68);
  rays.addColorStop(0, "#c0fffc15"); rays.addColorStop(0.3, "#9debff07"); rays.addColorStop(1, "#75faf700");
  ctx.fillStyle = rays;
  for (let i = 0; i < 40; i++) {
    const t = Math.pow(random(), 1.6), x = width * (t * 0.98 - 0.03);
    const end = x + (t - 0.26) * height * 0.56;
    const size = unit * (0.007 + random() * 0.044);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + size, 0);
    ctx.lineTo(end + 3.4 * size, height * 0.68); ctx.lineTo(end, height * 0.68); ctx.fill();
  }
  ctx.lineCap = "round";
  for (let i = 0; i < 240; i++) {
    const x = random() * width, y = Math.pow(random(), 2.6) * height * 0.093;
    const span = unit * (0.012 + random() * 0.108);
    const d = span * (random() - 0.5) * 0.15;
    ctx.beginPath(); ctx.moveTo(x - span, y);
    ctx.bezierCurveTo(x - span * 0.38, y - d, x + span * 0.47, y + d, x + span, y - d * 0.4);
    ctx.lineWidth = 0.6 + random() * 2.3;
    ctx.strokeStyle = i % 3 ? "#6eeae715" : "#c8ffef36"; ctx.stroke();
  }
}

function reef(ctx: Pen, scene: HanabiScene, art: SceneScenery, random: () => number) {
  const { width: w, height: h, layout } = scene;
  const { unit } = artArea(scene);
  const light = layout.lightSky;
  const rocks = light ? ["#4483a28c", "#31597d", "#1c405e"] : ["#11456876", "#112b50", "#0b1939"];
  for (const [k, ink] of rocks.entries()) {
    ctx.beginPath(); ctx.moveTo(0, h);
    for (const m of art.midground) {
      const t = m.x / w, edge = Math.pow(Math.abs(t * 2 - 1), 1.5);
      ctx.lineTo(m.x, m.y + h * (0.086 + k * 0.071 - 0.21 * edge + 0.029 * Math.sin(14 * t + k * 4)));
    }
    ctx.lineTo(w, h); ctx.fillStyle = ink; ctx.fill();
  }
  const leaves = light ? ["#307688", "#4493a0", "#205c78", "#16445f"] : ["#164469", "#196176", "#103356", "#0a2545"];
  for (const hero of art.heroes) {
    const side = hero.side ? -1 : 1;
    const length = unit * (hero.side ? 0.36 : 0.31);
    const x0 = hero.x + side * 0.092 * length;
    fan(ctx, random, x0 + side * length * 0.58, h, length * 0.18, light ? "#42859b" : "#295777");
    const coral = hero.side ? (light ? "#c37591" : "#a26192") : (light ? "#566fa3" : "#5393a1");
    fan(ctx, random, x0, h, length * 0.312, coral);
    // Overlap the stems at the seabed, leaving a gap between the two fans.
    for (let i = 0; i < 32; i++) {
      const outer = i % 3 !== 0;
      const x = x0 + side * length * (outer ? random() * 0.79 - 0.56 : 0.31 + random() * 0.39);
      const a = length * (0.14 + Math.pow(random(), 1.4) * (outer ? 0.73 : 0.21)), y = h - a;
      const bend = (random() - 0.5) * a * 0.68;
      const twist = side * a * (0.13 + random() * 0.25);
      const half = a * (0.021 + random() * 0.034);
      const mid = x + bend * 0.37;
      ctx.beginPath(); ctx.moveTo(x - half, h);
      ctx.bezierCurveTo(x - twist, y + a * 0.74, mid + twist - half, y + a * 0.44, x + bend, y);
      ctx.bezierCurveTo(mid + twist + half * 2, y + a * 0.42, x - twist + half * 3, y + a * 0.72, x + half, h);
      ctx.fillStyle = leaves[i % leaves.length]; ctx.fill();
    }
    for (let i = 0; i < 35; i++) {
      const t = i / 34;
      const x = x0 + side * length * (1.5 * t - 0.64);
      const r = length * (0.03 + random() * 0.067) * (1 - t * 0.55);
      const y = h + r * 0.22;
      ctx.fillStyle = i % 3 ? rocks[2] : leaves[2];
      ctx.beginPath(); ctx.ellipse(x, y, r * 1.43, r, random() - 0.5, 0, TAU); ctx.fill();
    }
  }
}

export const jellyfishSea = {
  id: "jellyfish-sea", label: "くらげの海", accent: "#78e8d0", salt: 371, landmark: "coral",
  sky: [5, 41, 64, 5, 20, 51], lightSky: [89, 186, 196, 20, 57, 100],
  still(ctx, scene, art) {
    const { width: w, height: h, layout } = scene;
    const random = seededRandom(scene.seed + 1125);
    const unit = Math.min(h, w), light = layout.lightSky;
    paintSky(ctx, scene, art);
    glow(ctx, w * 0.18, -h * 0.16, unit * 1.05, light ? "#bbfff1d1" : "#1ed3ca9a");
    glow(ctx, w, h * 0.53, unit * 0.78, light ? "#526eb5ac" : "#394bb789");
    glow(ctx, w * 0.64, h * 1.18, h * 0.69, light ? "#4ae2d569" : "#16a6b376");
    waterLight(ctx, w, h, random);
    for (let i = 0; i < 420; i++) disk(ctx, random() * w, random() * h, random() * 0.96 + 0.31, "#87efee48");
    for (const s of scene.stars) disk(ctx, s.x, s.y, s.size, "#d5ffff81");
    reef(ctx, scene, art, random);
  },
  motion(ctx, scene, art, seconds) {
    const { width: w, height: h, layout } = scene;
    // Distant bells drift in a gentler current, behind the two close ones.
    for (let i = 3; i >= 0; i--) swimmer(ctx, scene, art, i, seconds);
    // In shallow windows keep bubbles in proportion to the depth they cross.
    const scale = Math.max(0.65, Math.min(1, h / 800));
    for (let i = 0; i < 14; i++) {
      const y = h + 12 - ((i * 0.382 * h + seconds * (11 + i % 5 * 2) * scale) % (h + 24));
      const x = w * (0.055 + 0.89 * (i * 0.618 % 1)) + 10 * scale * Math.sin(i + seconds * 0.8);
      const r = (1.45 + i % 4) * scale;
      const visible = motionClearance(layout, x, y, r + 1, r + 1);
      if (!visible) continue;
      ctx.globalAlpha = visible * 0.56;
      ctx.lineWidth = 0.8; ctx.strokeStyle = "#87e6ea";
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
      disk(ctx, x - r * 0.44, y - r * 0.48, 0.8 * scale, "#f3fff5");
    }
    for (let i = 0; i < 13; i++) {
      const phase = i * 2.39 + seconds * (0.53 + 0.07 * (i % 5));
      const x = w * (i + 0.5) / 13 + 12 * Math.sin(phase);
      const y = h * (0.012 + 0.058 * (i * 0.618 % 1)) + 1.6 * Math.cos(phase);
      const size = 8 + (i % 4) * 5;
      const visible = motionClearance(layout, x, y, size, 2);
      if (!visible) continue;
      ctx.globalAlpha = visible * (0.18 + 0.14 * Math.cos(phase * 1.76));
      ctx.fillStyle = "#c8fff9";
      ctx.beginPath(); ctx.ellipse(x, y, size, 0.96, -0.026, 0, TAU); ctx.fill();
    }
  },
} as const satisfies Illustration & { id: string };
