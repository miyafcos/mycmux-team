import { seededRandom, type NightRect, type NightSceneLayout } from "./hanabiScene";
import type { HanabiScene, SceneScenery } from "./hanabiScenery";
import type { WatersideId } from "./hanabiScenes";

export function interpolateBanks(banks: SceneScenery["banks"], y: number) {
  let index = 1;
  while (index < banks.length - 1 && banks[index].y < y) index++;
  const a = banks[index - 1], b = banks[index], t = Math.max(0, Math.min(1, (y - a.y) / Math.max(1, b.y - a.y)));
  return { left: a.left + (b.left - a.left) * t, right: a.right + (b.right - a.right) * t };
}
export interface WaterPath {
  x: number; y: number; dx: number; dy: number; phase: number; speed: number; size: number;
}
export interface WatersideMotion {
  id: WatersideId;
  paths: WaterPath[];
}

const clamp = (n: number) => Math.max(0, Math.min(n, 1));
const turn = Math.PI * 2;

/** Routes and arrival times are fixed at resize. No random state is consumed while drawing. */
export function createWatersideMotion(id: WatersideId, art: SceneScenery, scene: HanabiScene): WatersideMotion {
  const { width: w, height: h, pixel: p } = scene;
  const left = Math.min(w * 0.6, Math.max(0, scene.layout.sidebarWidth ?? 0)), work = w - left;
  const random = seededRandom(scene.seed + 0x77617665);
  const paths: WaterPath[] = [];
  if (id === "firefly-marsh") {
    const count = Math.min(30, Math.floor(work / 32), Math.floor(h / 17));
    for (let i = 0; i < count; i++) {
      const near = i % 3 === 0;
      const x = (i + 0.5) / count;
      paths.push({ x: left + work * (0.04 + x * 0.92),
        y: h * (0.65 + random() * 0.22 + Math.sin(x * 8) * 0.045),
        dx: Math.min(work * 0.062, 22 + random() * 28),
        dy: Math.min(h * 0.058, 15 + random() * 23),
        phase: random(), speed: 0.28 + random() * 0.18, size: near ? p : Math.max(1, p - 1) });
    }
  } else if (id === "lantern-river") {
    // Fan out from beneath the bridge, leaving room for the foreground banks.
    const [far, near] = art.banks;
    const lanes = Math.min(4, Math.floor((far.right - far.left) / (p * 19)));
    const dy = near.y - far.y - 15 * p;
    const count = Math.min(3, Math.floor(dy / (p * 14)));
    for (let lane = 0; lane < lanes; lane++) {
      const u = (lane + 0.5) / lanes;
      const x = far.left + (far.right - far.left) * (0.005 + u * 0.76);
      const end = near.left + (near.right - near.left) * (0.16 + u * 0.73);
      for (let i = 0; i < count; i++) {
        paths.push({ x, y: far.y + p * 6, dx: end - x, dy, size: p,
          phase: ((i + lane * 0.37 + 0.18 + random() * 0.40) / count) % 1, speed: 12 + lane * 1.5 });
      }
    }
  } else {
    const a = art.banks[0], b = art.banks[art.banks.length - 1];
    for (const row of [0, 1]) {
      const t = 0.22 + row * 0.39;
      const size = Math.max(1, Math.round(p * (0.74 + row * 0.25)));
      const y = a.y + t * (b.y - a.y);
      // Fit the whole hull and its wake on the water even when the boat bobs
      // across a bend. A headland between the samples also bounds the lane.
      const edges = [interpolateBanks(art.banks, y - size), interpolateBanks(art.banks, y + size),
        ...art.banks.filter(bank => Math.abs(bank.y - y) <= size)];
      const start = Math.max(...edges.map(e => e.left)) + size * 15;
      const end = Math.min(...edges.map(e => e.right)) - size * 15;
      if (end - start < 8 * size || b.y - a.y < size * 28) continue;
      paths.push({ x: row ? start : end, y,
        dx: row ? end - start : start - end, dy: 0, phase: row ? 0.27 : 0.18, speed: 11 + row * 6, size });
    }
  }
  return { id, paths };
}

/** Fade out before a complete sprite, including its light and wake, touches any reading surface. */
export function motionClearance(layout: NightSceneLayout, x: number, y: number, rx: number, ry: number) {
  let d = x - rx - (layout.sidebarWidth ?? 0);
  const measure = (rect: NightRect) => {
    d = Math.min(d, Math.max(rect.left - x - rx, x - rx - rect.right, rect.top - y - ry, y - ry - rect.bottom));
  };
  if (layout.motionRects) {
    for (const rect of layout.motionRects) measure(rect);
  } else {
    if (layout.conversationRect) measure(layout.conversationRect);
    if (layout.inputRect) measure(layout.inputRect);
  }
  return clamp((d - 10) / 28);
}

export function watersidePoint(id: WatersideId, path: WaterPath, seconds: number) {
  const phase = path.phase * turn;
  if (id === "firefly-marsh") {
    const a = seconds * path.speed + phase;
    return {
      x: path.x + path.dx * (0.76 * Math.sin(a) + 0.24 * Math.sin(1.73 * a + phase)),
      y: path.y + path.dy * (0.70 * Math.cos(a * 1.37) + 0.30 * Math.sin(a * 0.63 + phase)),
      alpha: 0.58 + 0.36 * Math.sin(a * 2.2) + 0.06 * Math.sin(phase + seconds * 0.7),
    };
  }
  if (id === "lantern-river") {
    const length = Math.hypot(path.dx, path.dy);
    const t = (path.phase + seconds * path.speed / length) % 1;
    const depth = t * (0.64 + t * 0.36);
    const bend = Math.min(path.size * 8, length * 0.08) * Math.sin(depth * turn);
    return { x: path.x + path.dx * depth + bend,
      y: path.y + path.dy * depth + Math.sin(seconds * 1.15 + phase) * path.size * 0.42,
      size: path.size * (0.55 + 0.45 * depth), alpha: clamp(Math.min(t, 1 - t) * 9) };
  }
  const progress = (path.phase + seconds * path.speed / Math.abs(path.dx)) % 1;
  return {
    x: path.x + path.dx * progress,
    y: path.y + path.dy * progress + Math.sin(seconds * 1.15 + phase) * path.size * 0.42,
    alpha: clamp(Math.min(progress, 1 - progress) * Math.abs(path.dx) / (path.size * 12)),
  };
}

function boat(ctx: CanvasRenderingContext2D, x: number, y: number, p: number, sign: number, a: number, s: number) {
  ctx.globalAlpha = a;
  ctx.fillStyle = "#191f3d";
  ctx.fillRect(x - p * 7, y, p * 14, p);
  ctx.fillRect(x - p * 6, y + p, p * 12, p * 2);
  ctx.fillRect(x - p * 3, y - p * 4, p * 6, p * 4);
  ctx.fillRect(x - sign * p * 2, y - p * 8, p, p * 5);
  ctx.fillStyle = "#bc91a1";
  ctx.fillRect(x - p * 4, y - p * 4, p * 8, p);
  ctx.fillStyle = "#ffdb98";
  ctx.fillRect(x + p, y - p * 3, p, p * 2);
  ctx.fillRect(x - p * 2, y - p * 3, p * 2, p * 2);
  ctx.fillStyle = "#f78976";
  ctx.fillRect(x - sign * p * 2, y - p * 8, sign * p * 3, p);
  ctx.fillRect(x - p * 6, y, p * 12, p);
  ctx.fillStyle = "#170f32";
  ctx.globalAlpha = a * 0.54;
  ctx.fillRect(x - p * 5, y + p * 3, p * 10, p);
  ctx.fillStyle = "#ffc993";
  ctx.globalAlpha = a * 0.4;
  ctx.fillRect(x + Math.sin(s) * p - p * 2, y + p * 5, p * 4, p);
  ctx.fillRect(x + Math.cos(s * 1.2) * p, y + p * 7, p * 3, p);
  ctx.fillStyle = "#eec0b5";
  for (let i = 0; i < 3; i++) {
    ctx.globalAlpha = a * (0.6 - i * 0.13);
    ctx.fillRect(x - sign * p * (4 + i * 3 + Math.sin(s * 1.6 + i)), y + p * (3 + i), -sign * p * (5 - i), 1);
  }
}

function lantern(ctx: CanvasRenderingContext2D, x: number, y: number, p: number, a: number, s: number, coral: boolean) {
  ctx.fillStyle = coral ? "#ff896d" : "#ffbd61";
  ctx.globalAlpha = 0.071 * a;
  ctx.fillRect(x - p * 6, y - p * 6, p * 12, p * 7);
  ctx.fillRect(x - p * 3, y - p * 8, p * 6, p * 11);
  ctx.globalAlpha = (0.12 + 0.034 * Math.sin(s * 1.74)) * a;
  ctx.fillRect(x - p * 4, y - p * 7, p * 8, p * 8);
  ctx.globalAlpha = a;
  ctx.fillRect(x - p * 2, y - p * 5, p * 4, p * 5);
  ctx.fillStyle = "#fff0b3";
  ctx.fillRect(x - p, y - p * 4, p * 2, p * 4);
  ctx.fillStyle = "#ffe787";
  ctx.fillRect(x - p * 2, y - p * 5, p, p * 4);
  ctx.fillStyle = "#a0534e";
  ctx.fillRect(x - p * 3, y - p * 6, p * 6, p);
  ctx.fillRect(x - p * 3, y, p * 6, p);
  ctx.fillStyle = "#261f39";
  ctx.fillRect(x - p * 4, y + p, p * 8, p);
  ctx.fillStyle = coral ? "#ff9979" : "#ffd680";
  for (let j = 0; j < 4; j++) {
    ctx.globalAlpha = a * (0.48 - j * 0.09);
    ctx.fillRect(x + Math.sin(s * 1.5 + j) * p - p, y + (2.6 + j * 1.75) * p, (j % 2 ? 3 : 2) * p, p);
  }
}

/** In a maximized terminal a completely covered route keeps its subject at rest.
 * Partial occlusion fades the travelling sprite as it approaches the text. */
export function routeCovered(id: WatersideId, path: WaterPath, rect: NightRect): boolean {
  const airborne = id === "firefly-marsh";
  const x0 = airborne ? path.x - path.dx : Math.min(path.x, path.x + path.dx);
  const x1 = airborne ? path.x + path.dx : Math.max(path.x, path.x + path.dx);
  const y0 = path.y - (airborne ? path.dy : path.size);
  const y1 = path.y + path.dy + (airborne ? 0 : path.size);
  return rect.left <= x0 && rect.right >= x1 && rect.top <= y0 && rect.bottom >= y1;
}

export function paintWatersideMotion(ctx: CanvasRenderingContext2D, scene: HanabiScene, flow: WatersideMotion, timeMs: number) {
  const seconds = timeMs / 1000;
  const { id, paths } = flow;
  if (id === "harbor-dawn") {
    const bank = scene.scenery!.banks[0], p = scene.pixel;
    const axis = (bank.left + bank.right) / 2;
    const radius = Math.min((bank.right - bank.left) * 0.4, p * 11);
    ctx.fillStyle = "#ffe2a9";
    for (let i = 0; i < 9; i++) {
      const y = bank.y + p * (1 + 4 * i);
      const x = axis + Math.sin(i * 2.3 + seconds * 0.63) * radius * 0.5;
      const a = motionClearance(scene.layout, x, y, radius * 0.5, p);
      if (a <= 0) continue;
      ctx.globalAlpha = a * (0.23 + 0.12 * Math.sin(seconds * 1.05 + i));
      ctx.fillRect(x - radius * 0.38, y, radius * 0.76, p);
    }
  }
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i], p = path.size;
    const resting = scene.layout.motionRects?.some(rect => routeCovered(id, path, rect));
    const localTime = resting ? 0 : seconds;
    const { x, y, alpha, size } = watersidePoint(id, path, localTime);
    const margin = (id === "harbor-dawn" ? 15 : id === "lantern-river" ? 10 : 6) * p;
    // Resting lights sit on top of the cached reading layer. Leave room for
    // the bright core and overlapping halos even under a clear terminal.
    const a = alpha * (resting ? 0.08 : motionClearance(scene.layout, x, y, margin, margin));
    if (a <= 0) continue;
    if (id === "harbor-dawn") boat(ctx, x, y, p, Math.sign(path.dx), a, localTime);
    else if (id === "lantern-river") lantern(ctx, x, y, size ?? p, a, localTime + path.phase * turn, i % 3 === 0);
    else {
      ctx.fillStyle = i % 4 ? "#cafe6f" : "#6ffbc0";
      // Terraced halos keep the pixel art look without an opaque square.
      ctx.globalAlpha = a * 0.061;
      ctx.fillRect(x - p * 4, y - p * 2, 8 * p, 4 * p);
      ctx.fillRect(x - p * 2, y - p * 4, 4 * p, 8 * p);
      ctx.globalAlpha = a * 0.088;
      ctx.fillRect(x - p * 3, y - p * 3, 6 * p, 6 * p);
      const tail = watersidePoint(id, path, localTime - 0.22);
      ctx.globalAlpha = a * 0.18;
      ctx.fillRect(tail.x - p / 2, tail.y - p / 2, p, p);
      ctx.globalAlpha = a * 0.38;
      ctx.fillRect((x + tail.x - p) / 2, (y + tail.y - p) / 2, p, p);
      ctx.globalAlpha = a * 0.12;
      ctx.fillRect(x - p, y - p * 2, p * 2, p * 4);
      ctx.fillRect(x - p * 2, y - p, p * 4, p * 2);
      ctx.globalAlpha = a;
      ctx.fillRect(x - p, y - p, p * 2, p * 2);
      ctx.fillStyle = "#ffffc4";
      ctx.fillRect(x - p / 2, y - p / 2, p, p);
    }
  }
  ctx.globalAlpha = 1;
}
