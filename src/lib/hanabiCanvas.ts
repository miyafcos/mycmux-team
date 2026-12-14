import { motionClearance } from "./hanabiWaterside";
import { nightBranchExtent, nightEmissionColor, nightRaySections, nightFireworkFrame, nightFireworkLight, nightMeteor, nightSkyColor, nightSnowAsterisk, nightTreeBranches, nightParticle, seededRandom, snowPosition, starOpacity, type NightFirework, type NightRect, type NightTree, type WinterNightScene } from "./hanabiScene";
import { paintSceneryStill, paintSceneryLife, scenerySkyColor, clipSceneryWater, type HanabiScene } from "./hanabiScenery";

/** Build clumps from the tip down. All needles stay inside the same stepped
 * silhouette used to reserve the cabin clearing and the celebration site. */
function drawTree(ctx: CanvasRenderingContext2D, tree: NightTree, p: number) {
  const { x, height, shade } = tree;
  const far = tree.layer === "far";
  const random = seededRandom(Math.round(x * 71 + height * 19 + shade * 10000));
  const color = far ? ["#383964", "#474977", "#5b6392", "#7e85ac"]
    : shade > 0.5 ? ["#101d37", "#19374b", "#2c5b70", "#63879b"]
      : ["#16243e", "#204258", "#3d7082", "#7d9fac"];
  const snow = far ? "#8083a8" : shade > 0.5 ? "#bad1e0" : "#9fbcd4";
  const snap = (n: number) => Math.round(n / p) * p;
  ctx.globalAlpha = far ? 0.92 : 1;
  for (const [tier, branch] of nightTreeBranches(tree, p).entries()) {
    const span = Math.max(1, (branch.bottom - branch.top) / p);
    const tilt = random() * 2 - 1;
    for (let j = 0; j < span; j++) {
      const y = branch.top + j * p, t = j / span;
      const half = nightBranchExtent(branch, y, p, tier === 0);
      const fringe = Math.sin(j * 1.3 + tier) * 0.07;
      const left = snap(half * (0.87 + fringe - tilt * 0.06 - random() * 0.1));
      const right = snap(half * (0.89 - fringe + tilt * 0.06 - random() * 0.08));
      ctx.fillStyle = t > 0.84 ? color[0] : color[1];
      ctx.fillRect(x - left, y, left + right + p, p);
      ctx.fillStyle = t > 0.85 ? color[1] : color[2];
      const side = tree.side === "left" ? right : -left;
      ctx.fillRect(x + snap(side * 0.74), y, snap(side * 0.24) || p, p);
    }
    // Snow sits on alternating shelves. Leave pockets of dark needles below it.
    for (const sign of [-1, 1]) {
      const layers = far ? 1 : Math.max(2, Math.round(span / 5));
      for (let k = 0; k < layers; k++) {
        const t = (k + 0.28 + random() * 0.24) / layers;
        const y = branch.top + snap(t * span * p);
        const reach = nightBranchExtent(branch, y, p, tier === 0) / p;
        const start = Math.floor(reach * random() * 0.34);
        const end = Math.ceil(reach * (0.75 + random() * 0.22));
        const slope = 0.12 + random() * 0.27;
        for (let n = start; n < end; n++) {
          const col = x + sign * n * p;
          const row = y + p * Math.floor((n - start) * slope + Math.sin(n * 0.63 + k) * 0.59 + 0.65);
          if (row + p >= branch.bottom) break;
          ctx.fillStyle = color[0]; ctx.fillRect(col, row + p, p, p);
          ctx.fillStyle = random() < 0.17 ? color[2] : color[3]; ctx.fillRect(col, row, p, p);
          if (row > branch.top && random() < (far ? 0.19 : 0.78 - k * 0.065)) {
            ctx.fillStyle = snow;
            ctx.fillRect(col, row - p, p, p);
            if (!far && random() < 0.2) ctx.fillRect(col, row, p, p);
          }
        }
      }
    }
  }
  ctx.fillStyle = snow;
  ctx.fillRect(x, tree.y - height, p, p * 2);
  ctx.globalAlpha = 1;
}

function winterValley(ctx: CanvasRenderingContext2D, scene: WinterNightScene) {
  const { width: w, height: h, pixel: p, house } = scene;
  const snap = (v: number) => Math.round(v / p) * p;
  const rng = seededRandom(scene.seed + 983);
  const horizon = h * 0.78;
  const mist = ctx.createLinearGradient(0, h * 0.49, 0, horizon);
  mist.addColorStop(0, "#866aaf00"); mist.addColorStop(1, "#b285b76e");
  ctx.fillStyle = mist; ctx.fillRect(0, Math.floor(h * 0.49), w, h * 0.51 + 1);
  for (let x = 0; x < w; x += p) {
    const u = x / w;
    const fold = Math.abs(u - 0.57);
    const peak = snap(h * (0.74 - fold * 0.18 + 0.024 * Math.sin(u * 19) +
      0.018 * Math.cos(u * 38) - 0.009 * Math.abs(Math.sin(u * 73))) + rng() * p * 2);
    ctx.fillStyle = "#585387"; ctx.fillRect(x, peak, p, h - peak);
    const cap = snap((0.4 + 0.4 * Math.sin(u * 83) + 0.2 * rng()) * p * 6);
    ctx.fillStyle = "#8380a9"; ctx.fillRect(x, peak, p, cap);
    if (rng() < 0.4) {
      ctx.fillStyle = "#6e6c99"; ctx.fillRect(x, peak + cap + p, p, p * 2);
    }
    const ridge = snap(h * (0.81 - fold * 0.21 + 0.023 * Math.cos(u * 15) + 0.008 * Math.sin(u * 59)));
    ctx.fillStyle = "#363764"; ctx.fillRect(x, ridge, p, h - ridge);
    const needle = Math.round(1 + rng() * 4);
    ctx.fillRect(x, ridge - p * needle, p, p * needle);
  }
  const hill = (x: number) => snap(h * (0.848 + 0.017 * Math.sin(x * 8 / w) + 0.008 * Math.sin(x * 31 / w)));
  for (let x = 0; x < w; x += p) {
    const top = hill(x);
    ctx.fillStyle = "#454b78"; ctx.fillRect(x, top, p, h - top);
    ctx.fillStyle = "#686c97"; ctx.fillRect(x, top, p, p);
    if (rng() < 0.16) {
      const n = Math.floor(rng() * 5) + 1;
      ctx.fillStyle = "#262f58";
      ctx.fillRect(x, top - n * p, p, (1 + n) * p);
      ctx.fillRect(x - p, top - n * p / 2, p * 3, p * (n / 2 + 1));
    }
  }
  for (let i = 0; i < 19; i++) {
    const x = snap(w * (0.19 + rng() * 0.63));
    const y = hill(x) - snap((1.2 + rng() * 1.5) * p);
    const n = Math.floor(2 + rng() * 4);
    ctx.fillStyle = "#302f57"; ctx.fillRect(x - n * p, y, p * (2 * n + 1), p * 4);
    for (let k = 0; k <= n; k++) {
      ctx.fillStyle = "#504f7d"; ctx.fillRect(x - k * p, y - (n - k) * p, (k * 2 + 1) * p, p);
      ctx.fillStyle = "#8789ae";
      ctx.fillRect(x - k * p, y - (n - k) * p, p, p);
    }
    ctx.fillStyle = i % 4 ? "#db9f82" : "#ffe3ad"; ctx.fillRect(x - p, y + p, p, p);
  }
  for (const tree of scene.trees) if (tree.layer === "far") drawTree(ctx, tree, p);
  // The shelf follows the actual cabin when a composer lifts it above the valley.
  const door = house.x + house.width * 0.5;
  for (let x = 0; x < w; x += p) {
    const u = x / w;
    const dx = Math.max(0, Math.abs(x - door) - house.width * 0.74);
    const valley = h * (0.873 + 0.022 * Math.sin(u * 12) + 0.009 * Math.cos(u * 25));
    const level = snap(house.y + Math.max(-dx * 0.54, Math.min(valley - house.y, dx * 0.54)));
    ctx.fillStyle = "#555c8a"; ctx.fillRect(x, level, p, h - level);
    ctx.fillStyle = "#7e87ae"; ctx.fillRect(x, level, p, p * (rng() > 0.72 ? 2 : 1));
    const drift = snap(h * (0.946 + 0.026 * Math.sin(u * 10 + 0.6) - 0.075 * Math.abs(u - 0.44)));
    ctx.fillStyle = "#394570"; ctx.fillRect(x, drift, p, h - drift);
    ctx.fillStyle = "#687aa0"; ctx.fillRect(x, drift, p, p * 2);
  }
  let last = door;
  for (let y = house.y; y < h; y += p) {
    const t = (y - house.y) / Math.max(1, h - house.y);
    const x = snap(door - Math.min(w * 0.24, (h - house.y) * 1.7) * (t - 0.15 * Math.sin(t * 6.28)));
    const width = snap(p * (2 + t * t * 12 + rng()));
    ctx.fillStyle = t < 0.22 ? "#bea09d" : "#8994b5";
    ctx.fillRect(x - width, y, width * 2 + Math.max(0, last - x), p);
    last = x;
    ctx.fillStyle = "#5b658c"; ctx.fillRect(x + width, y, p * 2, p);
    if (t < 0.05) continue;
    ctx.fillStyle = "#46537e";
    if (y % (p * 3) === 0) ctx.fillRect(x + (y % (p * 6) ? 1 : -1) * p, y, p, p);
  }
}

function drawHouse(ctx: CanvasRenderingContext2D, scene: WinterNightScene) {
  const { x, y, width: w, height: h } = scene.house;
  const p = scene.pixel, snap = (n: number) => Math.round(n / p) * p;
  const glow = ctx.createRadialGradient(x + w / 2, y, 0, x + w / 2, y, w);
  glow.addColorStop(0, "#ffa8696a"); glow.addColorStop(1, "#ff915200");
  ctx.fillStyle = glow; ctx.fillRect(x - w / 2, y - w, w * 2, w * 2);
  ctx.fillStyle = "#36304a"; ctx.fillRect(x - p, y, w + p * 2, p);
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#252943"; ctx.fillRect(x, y - h, w, h);
  ctx.fillStyle = "#4c5079";
  ctx.fillRect(snap(x + w * 0.82), snap(y - h * 1.85), p * 2, snap(h * 0.9));
  for (let row = 0; row < h * 0.75; row += p) {
    const extent = snap(row / (h * 0.75) * w * 0.62);
    ctx.fillStyle = "#3d4163";
    ctx.fillRect(snap(x + w / 2 - extent), snap(y - h * 1.75 + row), extent * 2 + p, p);
    ctx.fillStyle = "#a6b7cb";
    ctx.fillRect(snap(x + w / 2 - extent), snap(y - h * 1.75 + row), p, p);
    ctx.fillRect(snap(x + w / 2 + extent), snap(y - h * 1.75 + row), p, p);
  }
  // Sparse log joints and diagonal roof stitches share the forest's symbol scale.
  ctx.fillStyle = "#69718b";
  for (let row = y - h + p * 2; row < y; row += p * 3) {
    ctx.fillRect(x + p, row, p * 2, p);
    ctx.fillRect(x + w - p * 3, row, p * 2, p);
  }
  ctx.fillStyle = "#b0bacd"; ctx.fillRect(snap(x - w * 0.1), y - h, snap(w * 1.2), p);
  ctx.fillStyle = "#e7e7ef"; ctx.fillRect(x - p * 2, y - h - p, w + p * 5, p * 2);
  ctx.fillStyle = "#fbb676";
  for (const offset of [0.17, 0.7]) {
    const left = snap(x + w * offset), top = snap(y - h * 0.72);
    ctx.fillRect(left - p, top, p * 3, p * 4);
    ctx.fillStyle = "#6d4557"; ctx.fillRect(left, top, p, p * 4);
    ctx.fillRect(left - p, top + p * 2, p * 3, p);
    ctx.fillStyle = "#fbb676";
  }
  ctx.fillStyle = "#13152e"; ctx.fillRect(snap(x + w * 0.44), snap(y - h * 0.6), p * 3, snap(h * 0.6));
}

// Stars belong to the cached sky, behind ridges, trees and roofs. Only a
// handful of brighter stars breathe; the summer band never needs repainting.
function starField(ctx: CanvasRenderingContext2D, scene: HanabiScene) {
  const inset = scene.scenery?.id === "summer-seaside";
  for (const star of scene.stars) {
    if (!scene.scenery && star.y > scene.height * 0.71) continue;
    ctx.fillStyle = star.phase < 1 ? "#ffdbb9" : star.phase > 4 ? "#b0c9f3" : "#e4e1f2";
    const { x, y, size } = star;
    ctx.globalAlpha = star.alpha * (star.cross ? 0.7 : inset ? 0.57 : 0.65);
    if (star.cross) {
      const radius = star.phase > 4 ? 3 : 2;
      ctx.fillRect(x - radius, y, radius * 2 + 1, 1);
      ctx.fillRect(x, y - radius, 1, radius * 2 + 1);
      ctx.fillRect(x - 1, y - 1, 3, 3);
    } else ctx.fillRect(x, y, size, size);
  }
  ctx.globalAlpha = 1;
}

function twinkle(ctx: CanvasRenderingContext2D, scene: HanabiScene, time: number) {
  ctx.fillStyle = "#fdf3dd";
  for (const star of scene.stars) {
    if (!star.cross || star.y > scene.height * 0.42) continue;
    const clearance = motionClearance(scene.layout, star.x, star.y, 6, 6);
    if (clearance <= 0) continue;
    ctx.globalAlpha = clearance * Math.max(0, starOpacity(star, time) / star.alpha - 0.67);
    ctx.fillRect(star.x - 4, star.y, 9, 1);
    ctx.fillRect(star.x, star.y - 4, 1, 9);
  }
  ctx.globalAlpha = 1;
}

function quietScene(scene: HanabiScene) {
  return scene.layout.motionRects || scene.scenery?.flow || scene.scenery?.illustration;
}

/** Render only on resize. Ordered dithering + seeded grain prevents sky bands. */
export function paintNightStill(ctx: CanvasRenderingContext2D, scene: HanabiScene) {
  const art = scene.scenery;
  if (art?.illustration) {
    ctx.save();
    art.illustration.still(ctx, scene, art);
    ctx.restore();
    return;
  }
  const image = ctx.createImageData(scene.width, scene.height);
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  for (let y = 0; y < scene.height; y += 1) {
    const t = y / Math.max(1, scene.height - 1);
    const sky = scene.scenery ? scenerySkyColor(scene.scenery.id, t) : nightSkyColor(t);
    const mist = Math.exp(-Math.pow((t - 0.86) / 0.15, 2)) * 0.025;
    for (let x = 0; x < scene.width; x += 1) {
      const index = (y * scene.width + x) * 4;
      const grain = ((Math.imul(x + scene.seed, 374761393) ^ Math.imul(y, 668265263)) >>> 24) / 255 - 0.5;
      const noise = (bayer[(y % 4) * 4 + x % 4] / 16 - 0.5) * 1.25 + grain * 0.65;
      image.data[index] = Math.round(sky[0] * (1 - mist) + 74 * mist + noise);
      image.data[index + 1] = Math.round(sky[1] * (1 - mist) + 61 * mist + noise);
      image.data[index + 2] = Math.round(sky[2] * (1 - mist) + 140 * mist + noise);
      image.data[index + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  ctx.imageSmoothingEnabled = false;
  starField(ctx, scene);
  if (scene.scenery) { paintSceneryStill(ctx, scene); return; }
  const radius = scene.width * 0.28;
  for (const x of [scene.width * 0.12, scene.width * 0.9]) {
    const glow = ctx.createRadialGradient(x, scene.height * 0.8, 0, x, scene.height * 0.8, radius);
    glow.addColorStop(0, "rgba(90,74,160,0.32)"); glow.addColorStop(1, "rgba(90,74,160,0)");
    ctx.fillStyle = glow; ctx.fillRect(x - radius, scene.height * 0.8 - radius, radius * 2, radius * 2);
  }
  winterValley(ctx, scene);
  for (const tree of scene.trees.filter(tree => tree.layer === "near")) drawTree(ctx, tree, scene.pixel);
  drawHouse(ctx, scene);
}

function paintHouseLife(ctx: CanvasRenderingContext2D, scene: WinterNightScene, time: number) {
  const { x, y, width: w, height: h } = scene.house;
  const p = scene.pixel, snap = (n: number) => Math.round(n / p) * p;
  const free = motionClearance(scene.layout, x + w / 2, y - h, w, h * 3);
  if (free === 0) return;
  ctx.globalAlpha = free * (0.28 + 0.08 * Math.sin(time / 2600) + 0.04 * Math.sin(time / 1700 + 1));
  ctx.fillStyle = "#f3bf89";
  for (const offset of [0.17, 0.7]) ctx.fillRect(snap(x + w * offset), snap(y - h * 0.72), p * 2, p * 2);
  ctx.globalAlpha = 0.055 * free; ctx.fillStyle = "#dfc2a1";
  ctx.fillRect(snap(x + w * 0.12), snap(y - h * 0.8), snap(w * 0.83), snap(h * 0.7));
  for (let puff = 0; puff < 5; puff += 1) {
    const phase = ((time / 6000 + puff / 5) % 1 + 1) % 1;
    ctx.globalAlpha = Math.sin(phase * Math.PI) * 0.19 * free; ctx.fillStyle = "#b9b0ce";
    const size = snap(p * (1 + phase * 2));
    ctx.fillRect(snap(x + w * 0.85 + Math.sin(phase * 3 + puff) * p + phase * p * 4),
      snap(y - h * 1.85 - phase * p * 11), size, size);
  }
  ctx.globalAlpha = 1;
}

function paintFirework(ctx: CanvasRenderingContext2D, scene: HanabiScene, firework: NightFirework, time: number, backdrop?: { color: string; opacity: number }, maskReading = true) {
  const launch = (time - firework.startedAt) / firework.launchMs;
  if (launch < 0) return;
  // Every emitted pixel is light. Alpha alone removes it, never an opaque grey.
  ctx.globalCompositeOperation = "lighter";
  const sky = scene.scenery ? scenerySkyColor(scene.scenery.id, firework.y / scene.height, scene.layout.lightSky) : nightSkyColor(firework.y / scene.height);
  // On a full terminal keep a subdued completion cue, even if no open sky remains.
  const intensity = quietScene(scene) && backdrop ? 0.05 : 1;
  const emissionColor = (color: string, halo = 0) => {
    if (!scene.scenery && !backdrop) return nightEmissionColor(color, firework.y / scene.height, halo);
    const channels = sky.map((channel, index) => {
      const ground = backdrop ? channel * (1 - backdrop.opacity) + parseInt(backdrop.color.slice(1 + index * 2, 3 + index * 2), 16) * backdrop.opacity : channel;
      return Math.max(0, Math.round(intensity * (parseInt(color.slice(1 + index * 2, 3 + index * 2), 16) - ground - [240,138,108][index] * halo)));
    });
    return `rgb(${channels.join(",")})`;
  };
  const emission = emissionColor(firework.color);
  const coreEmission = emissionColor(firework.core, 0.22);
  if (launch < 1) {
    for (let tail = 10; tail >= 0; tail -= 1) {
      const t = Math.max(0, launch - tail * 0.02);
      const x = firework.x - 35 * (1 - t) + Math.sin(t * 5) * 2;
      const y = scene.height + 10 - (scene.height + 10 - firework.y) * (1 - Math.pow(1 - t, 2));
      ctx.globalAlpha = (1 - tail / 11) * 0.65;
      ctx.fillStyle = tail === 0 ? coreEmission : emission;
      ctx.fillRect(x, y, tail === 0 ? 2 : 1, 3 + tail);
    }
    ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1; return;
  }
  const frame = nightFireworkFrame(firework, time);
  if (!frame) { ctx.globalCompositeOperation = "source-over"; return; }
  const light = nightFireworkLight(firework, frame.progress);
  if (frame.flash > 0) {
    const radius = firework.radius * 2.4;
    const glow = ctx.createRadialGradient(firework.x, firework.y, 0, firework.x, firework.y, radius);
    glow.addColorStop(0, firework.color); glow.addColorStop(1, "transparent");
    ctx.globalAlpha = frame.flash * intensity; ctx.fillStyle = glow;
    ctx.fillRect(firework.x - radius, firework.y - radius, radius * 2, radius * 2);
    ctx.strokeStyle = emission; ctx.lineWidth = scene.pixel;
    for (const tree of scene.trees) {
      if (tree.layer !== "near" || Math.hypot(tree.x - firework.x, tree.y - tree.height * 0.6 - firework.y) > radius * 1.5) continue;
      const facing = tree.x > firework.x ? -1 : 1;
      ctx.beginPath(); ctx.moveTo(tree.x, tree.y - tree.height);
      ctx.lineTo(tree.x + facing * tree.width * 0.4, tree.y - tree.height * 0.3); ctx.stroke();
    }
  }
  if (light.glowAlpha > 0) {
    const radius = firework.radius * 0.4;
    const glow = ctx.createRadialGradient(firework.x, firework.y, 0, firework.x, firework.y, radius);
    glow.addColorStop(0, "rgba(240,138,108,0.22)"); glow.addColorStop(1, "rgba(240,138,108,0)");
    ctx.globalAlpha = light.glowAlpha * intensity; ctx.fillStyle = glow;
    ctx.fillRect(firework.x - radius, firework.y - radius, radius * 2, radius * 2);
  }
  const reading = maskReading ? scene.layout.conversationRect : undefined;
  const pointOpacity = (x: number, y: number) => reading && x >= reading.left && x < reading.right && y >= reading.top && y < reading.bottom ? 0.5 : 1;
  const strokeRay = (ax: number, ay: number, bx: number, by: number, alpha: number) => {
    for (const part of nightRaySections(ax, ay, bx, by, reading)) {
      ctx.globalAlpha = alpha * part.alpha;
      ctx.beginPath(); ctx.moveTo(part.from === 0 ? ax : ax + (bx - ax) * part.from, part.from === 0 ? ay : ay + (by - ay) * part.from);
      ctx.lineTo(part.to === 1 ? bx : ax + (bx - ax) * part.to, part.to === 1 ? by : ay + (by - ay) * part.to); ctx.stroke();
    }
  };
  ctx.strokeStyle = emission; ctx.lineWidth = firework.final ? 3 : 2.5;
  if (firework.style === "chrysanthemum" && !light.sparksOnly) {
    for (const ray of firework.rays) {
      const point = nightParticle(firework, ray, frame.progress);
      const dx = point.x - firework.x, dy = point.y - firework.y;
      const fraction = light.outerOnly ? 0.75 : Math.min(0.75, 0.22 / Math.max(0.22, ray.length * frame.expansion));
      // The terminal 15 percent is a separate, half-alpha glowing filament.
      for (const [from, to, alpha] of [[fraction, 0.85, 1], [0.85, 1, 0.5]]) {
        if (from >= to) continue;
        strokeRay(firework.x + dx * from, firework.y + dy * from,
          firework.x + dx * to, firework.y + dy * to, light.alpha * alpha);
      }
    }
  } else if (firework.style === "willow" && !light.sparksOnly) {
    const trail = 0.3;
    for (let segment = 3; segment >= 0; segment -= 1) {
      const p1 = Math.max(0, frame.progress - trail * segment / 4);
      const p0 = Math.max(0, p1 - trail / 4);
      ctx.globalAlpha = light.alpha * (1 - segment / 4); ctx.beginPath();
      for (const ray of firework.rays) {
        const a = nightParticle(firework, ray, p0), b = nightParticle(firework, ray, p1);
        if (reading) strokeRay(a.x, a.y, b.x, b.y, light.alpha * (1 - segment / 4));
        else { ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); }
      }
      if (!reading) ctx.stroke();
    }
  }
  ctx.fillStyle = firework.style === "ring" ? emission : emissionColor(firework.core);
  for (const ray of firework.rays) {
    const point = nightParticle(firework, ray, frame.progress);
    const crackle = !quietScene(scene) && frame.progress > 0.65 ? Math.max(0, Math.sin(time / 31 + ray.phase * 15)) : 1;
    if (firework.style === "ring") {
      const previous = nightParticle(firework, ray, Math.max(0, frame.progress - 0.045));
      ctx.globalAlpha = pointOpacity(previous.x, previous.y) * light.alpha * 0.3;
      ctx.fillRect(Math.round(previous.x), Math.round(previous.y), 1, 1);
    }
    ctx.globalAlpha = pointOpacity(point.x, point.y) * light.alpha * crackle;
    const size = firework.style === "ring" ? 3 : 1.5;
    ctx.fillRect(Math.round(point.x), Math.round(point.y), size, size);
  }
  if (light.coreAlpha > 0) {
    ctx.globalAlpha = light.coreAlpha; ctx.fillStyle = coreEmission;
    ctx.beginPath(); ctx.arc(firework.x, firework.y, firework.radius * 0.12, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
}

export function paintWinterNight(
  ctx: CanvasRenderingContext2D, scene: HanabiScene, timeMs: number,
  still: HTMLCanvasElement, fireworks: readonly NightFirework[], reducedMotion: boolean,
) {
  ctx.imageSmoothingEnabled = false; ctx.drawImage(still, 0, 0, scene.width, scene.height);
  const time = reducedMotion ? 0 : timeMs;
  const art = scene.scenery;
  if (art?.illustration) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    art.illustration.motion(ctx, scene, art, time / 1000);
    ctx.restore();
    if (!reducedMotion && fireworks.length) paintNightFireworks(ctx, scene, time, fireworks);
    return;
  }
  twinkle(ctx, scene, time);
  if (scene.scenery) paintSceneryLife(ctx, scene, time);
  else paintHouseLife(ctx, scene, time);
  if (reducedMotion) return;
  const meteor = scene.scenery?.flow ? null : nightMeteor(scene, time);
  if (meteor) {
    ctx.globalAlpha = meteor.alpha * motionClearance(scene.layout, meteor.x - 19, meteor.y - 10, 21, 12); ctx.strokeStyle = "#cbc7e6"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(meteor.x - 38, meteor.y - 19); ctx.lineTo(meteor.x, meteor.y); ctx.stroke(); ctx.globalAlpha = 1;
  }
  for (const flake of scene.scenery ? [] : scene.snow) {
    const point = snowPosition(flake, scene, time);
    const fade = Math.max(0, Math.min(1, point.y / 20, (scene.height - point.y) / 20, (scene.width - point.x) / 20));
    const opacity = fade * motionClearance(scene.layout, point.x, point.y, 6, 6);
    if (!opacity) continue;
    ctx.globalAlpha = [0.24, 0.4, 0.56][flake.layer] * opacity; ctx.fillStyle = "#d5d5ec";
    if (flake.layer === 2) {
      for (const pixel of nightSnowAsterisk(point.x, point.y)) ctx.fillRect(pixel.x, pixel.y, pixel.width, pixel.height);
    } else ctx.fillRect(Math.round(point.x), Math.round(point.y), Math.round(flake.size), Math.round(flake.size));
  }
  ctx.globalAlpha = 1;
  paintNightFireworks(ctx, scene, time, fireworks);
}

/** Keep the ink legible over snowcaps, planets and lamps. Compress only the
 * bright channels of the drawing below dark-theme text, before the normal
 * surface tint. One nonzero path covers nested regions exactly once. */
export function softenReadingHighlights(ctx: CanvasRenderingContext2D, scene: HanabiScene, padding = 0) {
  const { motionRects, lightSky } = scene.layout;
  if (lightSky || !motionRects?.length) return;
  ctx.save();
  ctx.beginPath();
  for (const r of motionRects) {
    const left = Math.floor(r.left), top = Math.floor(r.top);
    ctx.rect(left - padding, top - padding, Math.ceil(r.right) - left + padding * 2, Math.ceil(r.bottom) - top + padding * 2);
  }
  ctx.globalCompositeOperation = "darken";
  ctx.globalAlpha = 0.8;
  ctx.fillStyle = "#654755";
  ctx.fill();
  ctx.restore();
}

// Intersect each exclusion separately so overlapping rectangles never reopen a hole.
function clipOutside(ctx: CanvasRenderingContext2D, scene: HanabiScene, rects: readonly NightRect[]) {
  for (const r of rects) {
    ctx.beginPath();
    ctx.rect(0, 0, scene.width, scene.height);
    ctx.rect(r.left - 10, r.top - 10, r.right - r.left + 20, r.bottom - r.top + 20);
    ctx.clip("evenodd");
  }
}

/** A theme without a dedicated terminal canvas still needs a completion cue
 * when a terminal fills the window. The CSS tint is owned by the terminal. */
export function paintTerminalCue(ctx: CanvasRenderingContext2D, scene: HanabiScene, time: number,
  fireworks: readonly NightFirework[], terminals: readonly NightRect[], text: readonly NightRect[]) {
  if (!terminals.length || !fireworks.length) return;
  ctx.save();
  ctx.beginPath();
  for (const r of terminals) ctx.rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
  ctx.clip();
  clipOutside(ctx, scene, text);
  for (const f of fireworks) paintFirework(ctx, scene, f, time, { color: "#000000", opacity: 0 }, false);
  ctx.restore();
}

/** Light is composited after the surface tint, before terminal text. */
export function paintNightFireworks(ctx: CanvasRenderingContext2D, scene: HanabiScene, time: number,
  fireworks: readonly NightFirework[], backdrop?: { color: string; opacity: number }) {
  // Terminal light has its own pass. Scenes with reading regions attenuate it there
  // and keep the main burst out of the text rectangles on the underlying sky.
  const protectedSky = quietScene(scene) && !backdrop && fireworks.length ? scene.layout.motionRects : undefined;
  if (protectedSky?.length) {
    ctx.save();
    clipOutside(ctx, scene, protectedSky);
  }
  for (const firework of fireworks) paintFirework(ctx, scene, firework, time, backdrop, !backdrop);
  if (scene.scenery?.id === "summer-seaside" && fireworks.length && !backdrop) {
    const art = scene.scenery, horizon = art.horizon, p = scene.pixel;
    // The water breaks each ray into short horizontal glints. Project the
    // particles once instead of filtering a second, inverted fireworks pass.
    ctx.save();
    clipSceneryWater(ctx, art);
    ctx.globalCompositeOperation = "lighter";
    for (const firework of fireworks) {
      const frame = nightFireworkFrame(firework, time);
      if (!frame) continue;
      ctx.fillStyle = firework.color;
      for (const ray of firework.rays) {
        const point = nightParticle(firework, ray, frame.progress);
        const y = horizon + Math.round((horizon - point.y) * 0.34 / p) * p;
        const x = point.x + Math.sin(y * 0.19 + time / 510) * p * 2;
        ctx.globalAlpha = frame.alpha * (0.17 + 0.07 * Math.sin(time / 360 + ray.phase));
        ctx.fillRect(Math.round(x - p * 2), y, p * (2 + ray.length * 3), p);
      }
      const end = Math.min(scene.height, horizon + (horizon - firework.y + firework.radius * frame.expansion) * 0.35);
      for (let y = horizon + p; y < end; y += p * 2) {
        const u = (y - horizon) / Math.max(p, end - horizon);
        const width = p * (1 + (1 + Math.sin(0.28 * y)) * (1 + u * 4));
        const x = firework.x + Math.sin(y / 19 + time / 700) * p * (2 + u * 3);
        ctx.globalAlpha = frame.alpha * (0.26 - u * 0.13);
        ctx.fillRect(Math.round(x - width / 2), y, Math.round(width), p);
      }
    }
    ctx.restore();
  }
  if (protectedSky?.length) ctx.restore();
}
