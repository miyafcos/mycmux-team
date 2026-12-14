import type { HanabiSceneId } from "../types/theme";
import { illustrationFor, isIllustration, normalizeHanabiSceneId, type IllustrationId } from "./hanabiScenes";
import { artSky, createIllustration, type Illustration } from "./hanabiArtwork";
import { createRiverScene, paintRiverStill, paintDawnSky, paintDawnWater, streamSpan, paintValleyFloor } from "./hanabiRiver";
import { createWatersideMotion, interpolateBanks, motionClearance, paintWatersideMotion, type WatersideMotion } from "./hanabiWaterside";
import { createWinterNightScene, seededRandom, WINTER_NIGHT_SEED, type NightSceneLayout, type WinterNightScene } from "./hanabiScene";

export interface SceneMark { x: number; y: number; size: number; color: string; alpha: number; glyph: "/" | "\\" | "*" | "-" }
export interface SceneBuilding { x: number; y: number; width: number; height: number; roof: number; lit: boolean[] }
export interface SceneBranch { points: { x: number; y: number }[]; width: number; dotted?: boolean; bark?: boolean; rooted?: boolean }
export interface SceneryLane { left: number; right: number }
export interface SceneryHero { kind: "pine" | "sakura" | "maple" | "lighthouse" | "town" | "willow" | "reeds" | Illustration["landmark"]; side: number; x: number; y: number; width: number; height: number }
export interface SceneScenery {
  id: Exclude<HanabiSceneId, "winter-night">;
  flow?: WatersideMotion;
  illustration?: Illustration;
  skyline: { x: number; y: number }[];
  marks: SceneMark[]; buildings: SceneBuilding[]; branches: SceneBranch[];
  crowns: { x: number; y: number; rx: number; ry: number; color: string; alpha: number }[];
  heroes: SceneryHero[]; companions: SceneryHero[]; midground: SceneMark[]; midgroundBuildings: SceneBuilding[]; banks: { y: number; left: number; right: number }[]; lanes: SceneryLane[]; baseline: number; horizon: number;
  lights: { x: number; y: number; pink?: boolean }[];
  glows: { x: number; y: number }[];
  water: { x: number; y: number; width: number; phase: number }[];
  boats: { x: number; y: number }[];
  bridge: { x: number; y: number }; moon: { x: number; y: number };
}
export type HanabiScene = WinterNightScene & { scenery?: SceneScenery };

/** Prefer the input gutters; a full-width composer uses the message gutters above it.
 * On a narrow/full-bleed view use proportional side quarters instead.
 */
export function sceneryPlacement(w: number, h: number, layout: NightSceneLayout, p: number) {
  const sidebar = Math.max(0, Math.min(w * 0.6, layout.sidebarWidth ?? 0));
  const work = w - sidebar, margin = Math.min(16, work * 0.025);
  const start = sidebar + margin, end = w - margin;
  const minimum = Math.min(64, work * 0.2);
  const input = layout.inputRect, reading = layout.conversationRect;
  const leftEdge = input && input.left - margin >= start + minimum ? input.left - margin
    : reading && reading.left - margin >= start + minimum ? reading.left - margin : sidebar + work * 0.23;
  const rightEdge = input && input.right + margin <= end - minimum ? input.right + margin
    : reading && reading.right + margin <= end - minimum ? reading.right + margin : w - work * 0.23;
  const lanes = [{ left: start, right: Math.min(sidebar + work * 0.35, Math.max(start + minimum, leftEdge)) },
    { left: Math.max(sidebar + work * 0.65, Math.min(end - minimum, rightEdge)), right: end }];
  const baseline = Math.max(h * 0.62, Math.min(h + p * 3, (input?.top ?? h + p * 6) - p * 3));
  return { lanes, baseline, sidebar, work };
}

/** Geometry is generated once per resize. Painting never consumes random state. */
export function createHanabiScene(id: unknown, width: number, height: number, seed = WINTER_NIGHT_SEED, layout: NightSceneLayout = {}): HanabiScene {
  const sceneId = normalizeHanabiSceneId(id);
  if (sceneId === "harbor-dawn") {
    const scene = createHanabiScene("harbor-night", width, height, seed + 4 * 31, layout);
    const art = scene.scenery!;
    art.id = sceneId;
    art.boats = [];
    art.flow = createWatersideMotion(sceneId, art, scene);
    scene.stars = scene.stars.slice(0, 32).map(star => ({ ...star, alpha: star.alpha * 0.46, cross: false }));
    return scene;
  }
  const base = createWinterNightScene(width, height, seed, layout);
  if (sceneId === "winter-night") return base;
  const { width: w, height: h, pixel: p } = base;
  const placement = sceneryPlacement(w, h, layout, p);
  const { lanes, sidebar, work } = placement;
  if (isIllustration(sceneId)) {
    const design = illustrationFor(sceneId);
    return createIllustration(base, design, lanes, placement.baseline);
  }
  if (sceneId === "lantern-river" || sceneId === "firefly-marsh") {
    return createRiverScene(sceneId, base, lanes, placement.baseline, sidebar, work);
  }
  // A short centred panel leaves usable space below it. Keep the shoreline
  // independent of the panel instead of lifting the whole town into the sky.
  const composer = layout.inputRect;
  const foot = composer && composer.bottom > h * 0.75 ? placement.baseline : h * 0.954;
  // A short conversation can have a very narrow gutter, yet leave the lower
  // bank entirely open. Let the trees and stalls spread into that space.
  const panelBottom = Math.max(composer?.bottom ?? 0, layout.conversationRect?.bottom ?? 0);
  const roomBelow = !!layout.conversationRect && panelBottom < h * 0.68;
  if (roomBelow && sceneId !== "harbor-night") {
    lanes[0].right = sidebar + work * 0.27;
    lanes[1].left = w - work * 0.215;
  }

  const baseline = Math.max(h * 0.88, Math.min(foot, h * 0.962));
  const number = ["summer-seaside", "sakura-night", "harbor-night", "onsen-autumn"].indexOf(sceneId) + 1;
  const random = seededRandom(seed + number * 997 + 117);
  const snap = (n: number) => Math.round(n / p) * p;
  const marks: SceneMark[] = [], buildings: SceneBuilding[] = [], branches: SceneBranch[] = [], heroes: SceneryHero[] = [];
  const companions: SceneryHero[] = [], midground: SceneMark[] = [], midgroundBuildings: SceneBuilding[] = [];
  const crowns: SceneScenery["crowns"] = [], lights: SceneScenery["lights"] = [], boats: SceneScenery["boats"] = [];
  const horizon = snap(h * (sceneId === "summer-seaside" ? 0.7 : sceneId === "harbor-night" ? 0.765 : 0.8));
  const towerHeight = snap(Math.min(h * 0.31, work * 0.38));
  // Widen the headland only when the whole lamp and its finial clear the panel.
  if (roomBelow && sceneId === "harbor-night" && h > w && panelBottom < horizon - towerHeight - p * 10) {
    lanes[1].left = Math.min(lanes[1].left, w - work * 0.19);
  }
  const skyline = Array.from({ length: 65 }, (_, i) => {
    const x = i * w / 64, t = Math.min(1, Math.max(0, (x - sidebar) / work));
    const edge = Math.pow(Math.abs(t * 2 - 1), 1.1);
    const level = sceneId === "harbor-night" ? 0.771 - edge * 0.168
      : sceneId === "summer-seaside" ? 0.719 - edge * 0.089 : 0.817 - edge * 0.16;
    const valley = 0.016 * Math.sin(17 * t + number) + 0.007 * Math.sin(33 * t);
    return { x: snap(x), y: Math.max(Math.ceil(h * 0.6 / p) * p, snap(h * (level + valley) - random() * p * 2)) };
  });
  const ridgeAt = (x: number) => {
    const i = Math.max(0, Math.min(skyline.length - 2, Math.floor(x / w * 64)));
    const a = skyline[i], b = skyline[i + 1];
    return a.y + (b.y - a.y) * (x - a.x) / Math.max(p, b.x - a.x);
  };
  const addMark = (x: number, y: number, color: string, glyph: SceneMark["glyph"], alpha = 1) =>
    marks.push({ x: snap(x), y: snap(y), color, glyph, alpha, size: p });
  function deciduous(hero: SceneryHero, autumn: boolean, variant: number) {
    const { x, y, height: ht } = hero;
    const wd = Math.min(hero.width, work * (autumn ? 0.225 : 0.207));
    const sign = hero.side ? -1 : 1, trunk = x - sign * wd * (0.12 + 0.034 * Math.sin(x * 0.3));
    // A broad root forks halfway up, rather than carrying an oval on one pole.
    const fork = { x: trunk + sign * wd * 0.06, y: y - ht * 0.44 };
    branches.push({ width: p * 6, bark: true, rooted: true, points: [{ x: trunk - p, y },
      { x: trunk + sign * Math.sin(variant + 1) * p * 1.5, y: y - ht * 0.18 }, fork] });
    for (const direction of [-1, 1]) branches.push({ width: p * 4, bark: true, points: [fork,
      { x: x + direction * wd * 0.16, y: y - ht * 0.66 }, { x: x + direction * wd * 0.28, y: y - ht * 0.87 }] });
    const shades = autumn ? ["#7a3b3b", "#9a5a2e", "#8a7a3a"] : ["#6e4766"];
    const leaf = autumn ? [["#e9927c", "#be6565"], ["#f3ad70", "#c9834f"], ["#edcf83", "#b99e56"]][variant % 3]
      : ["#f4bad0", "#ffd9e6", "#c98bb0"];
    const cy = y - ht * (autumn ? 0.69 : 0.775), rx = wd * (autumn ? 0.5 : 0.7);
    const ry = autumn ? ht * 0.29 : Math.min(ht * 0.13, rx / 1.65);
    crowns.push({ x, y: cy, rx, ry, color: shades[variant % shades.length], alpha: autumn ? 0.7 : 0.6 });
    // Clumps vary in both depth and hue. Keep short clusters at the edge and
    // leave a darker underside where the boughs are visible.
    const count = Math.min(145, Math.ceil(rx * ry / (p * p) * 0.22));
    for (let n = 0; n < count; n++) {
      const angle = random() * Math.PI * 2, r = Math.sqrt(random());
      const dx = rx * r * Math.cos(angle), dy = ry * r * Math.sin(angle);
      const bank = Math.sin(dx / Math.max(p, rx) * 8 + variant) * p * 1.6;
      const tone = Math.min(leaf.length - 1, Math.floor((0.5 + dy / Math.max(1, ry) * 0.5) * leaf.length));
      addMark(x + dx, cy + dy + bank, leaf[tone], "*", 0.92 + random() * 0.08);
    }
    for (let limb = 0; limb < (autumn ? 4 : hero.side ? 5 : 7); limb++) {
      const direction = (limb % 2 ? -1 : 1) * sign;
      const start = fork;
      const tx = x + direction * wd * (autumn ? 0.25 + random() * 0.14 : 0.44 + random() * 0.22);
      const ty = y - ht * (0.64 + random() * 0.16);
      const points = Array.from({ length: 13 }, (_, k) => {
        const t = k / 12;
        return { x: start.x + (tx - start.x) * t, y: start.y + (ty - start.y) * t - Math.sin(t * Math.PI) * ht * (0.09 + (limb % 3) * 0.015) };
      });
      branches.push({ width: p * 2, points });
      if (!autumn) for (let drop = 0; drop < 4; drop++) {
        const root = points[6 + drop * 2];
        const fraction = variant === 0 && limb === 0 && drop === 3 ? 0.9 : 0.28 + random() * 0.65;
        const len = Math.min(ht * 0.74, (y - root.y) * fraction);
        const count = Math.max(6, Math.ceil(len / (p * 2.8)));
        const drops = Array.from({ length: count }, (_, k) => {
          const t = k / (count - 1);
          return { x: root.x + Math.sin(t * 2.2) * direction * p * 3, y: root.y + len * t };
        });
        branches.push({ width: p, dotted: true, points: drops });
        drops.forEach((point, k) => {
          if (random() < 0.38 - k / count * 0.2) return;
          addMark(point.x + (random() - 0.5) * p * 4, point.y, leaf[(limb + k) % 3], "*", 0.94);
        });
      }
    }
  }
  for (const [side, lane] of lanes.entries()) {
    const laneW = Math.max(p * 4, lane.right - lane.left), x = snap((lane.left + lane.right) / 2);
    const kind = sceneId === "sakura-night" ? "sakura" : sceneId === "onsen-autumn" ? "maple"
      : sceneId === "harbor-night" ? side === 1 ? "lighthouse" : "town" : "pine";
    const ht = h * (sceneId === "sakura-night" ? side ? 0.35 : 0.45 : sceneId === "onsen-autumn" ? 0.34 : side ? 0.36 : 0.43);
    const hero: SceneryHero = { kind, side, x, y: snap(baseline), width: snap(laneW * 0.94), height: snap(Math.min(ht, w * 0.65)) };
    if (kind === "pine") {
      hero.width = snap(Math.min(laneW * 0.82, work * 0.202));
      hero.height = snap(Math.min(h * (side ? 0.32 : 0.38), work * 0.37));
    }
    if (kind === "lighthouse") {
      hero.x = snap(Math.min(lane.right - laneW * 0.28, Math.max(lane.left + laneW * 0.32, sidebar + work * 0.896)));
      hero.width = snap(Math.min(work * 0.15, laneW * 0.76, h * 0.33));
      hero.height = towerHeight;
      hero.y = horizon - p * 3;
    }
    heroes.push(hero);
    if (sceneId === "summer-seaside" || sceneId === "sakura-night") {
      const companion = { ...hero, x: snap(x + (side ? -1 : 1) * laneW * 0.34),
        y: sceneId === "sakura-night" ? snap(baseline - h * 0.043) : hero.y,
        height: snap(h * (side ? 0.22 : 0.26)), width: snap(hero.width * 0.56) };
      companions.push(companion);
      if (sceneId === "sakura-night") deciduous(companion, false, side + 2);
    }
    if (sceneId === "harbor-night" && side === 1) {
      const room = Math.max(p * 3, w - hero.x - hero.width * 0.33);
      const width = snap(Math.min(room * 0.73, work * 0.065));
      companions.push({ ...hero, kind: "pine", x: snap(w - room * 0.57), y: hero.y + p * 4,
        height: snap(Math.min(h * 0.172, width * 2.84)), width });
    }
    if (sceneId === "sakura-night") deciduous(hero, false, side);
    if (sceneId === "onsen-autumn") {
      // Small trees recede behind the principal tree; the inn never draws over its canopy.
      for (let n = 3; n >= 0; n--) {
        const tree = n === 0 ? hero : { ...hero, x: snap(lane.left + laneW * (0.2 + n * 0.19)),
          y: snap(baseline - h * (0.018 + 0.012 * ((n + side) % 4))),
          height: snap(h * (0.2 + n * 0.025)), width: snap(hero.width * 0.46) };
        deciduous(tree, true, side * 4 + n);
      }
    }
    if (sceneId === "sakura-night" || sceneId === "summer-seaside") {
      for (let n = 0; n < (sceneId === "summer-seaside" ? 5 : 2); n++) lights.push({
        x: snap(lane.left + laneW * (0.14 + n * (sceneId === "summer-seaside" ? 0.18 : 0.7))),
        y: snap(baseline - h * (sceneId === "summer-seaside" ? 0.045 : 0.07) + Math.sin(n * 0.8) * p * 2), pink: sceneId === "sakura-night" });
    }
    const count = sceneId === "harbor-night" ? side ? 9 : 20 : sceneId === "onsen-autumn" ? 2 : sceneId === "summer-seaside" ? 3 : 0;
    for (let n = 0; n < count; n++) {
      const cols = sceneId === "harbor-night" ? side ? 5 : 7 : count;
      const port = sceneId === "harbor-night";
      const available = port ? side ? Math.max(p * 8, hero.x - hero.width * 0.27 - (sidebar + work * 0.734))
        : Math.min(laneW * 1.4, work * 0.315) : laneW;
      const bw = snap(sceneId === "onsen-autumn" ? Math.min(work * 0.085, laneW * 0.7)
        : sceneId === "summer-seaside" ? Math.min(laneW * 0.26, work * 0.07) : Math.max(p * 4, available * (0.49 + random() * 0.27) / cols));
      const bx = snap(sceneId === "onsen-autumn" ? sidebar + work * (side ? 0.645 : 0.347) + bw * (side ? n : -n - 1)
        : port ? (side ? hero.x - hero.width * 0.23 - available : lane.left) +
          (n % cols + (Math.floor(n / cols) % 2) * 0.14 + random() * 0.13) * available / cols
        : lane.left + (n % cols) * (available - bw) / Math.max(1, cols - 1));
      const bankY = ridgeAt(bx + bw / 2);
      const by = port ? Math.min(horizon - p * 2,
        Math.min(bankY, horizon - p * 11) + (horizon - Math.min(bankY, horizon - p * 11)) * ((Math.floor(n / cols) + 0.28 + random() * 0.39) / (side ? 2 : 3)))
        : baseline - (sceneId === "onsen-autumn" ? h * (n ? 0.039 + side * 0.006 : 0.006) : 0);
      buildings.push({ x: bx, y: snap(by), width: bw,
        height: snap(sceneId === "onsen-autumn" ? Math.min(bw * 0.82, h * (n ? 0.069 : side ? 0.093 : 0.08))
          : sceneId === "summer-seaside" ? Math.min(h * 0.058, bw * 0.65) : Math.min(h * (0.018 + random() * 0.022), bw * 0.82)),
        roof: Math.floor(random() * 3), lit: Array.from({ length: 8 }, () => random() > 0.16) });
    }
  }
  // Shared shore geometry drives water paint, waves, stars and reflections.
  const coast = sceneId === "summer-seaside" ? [
    [0, 0.158, 0.854], [0.06, 0.246, 0.769], [0.1, 0.125, 0.8], [0.19, 0.188, 0.846],
    [0.26, 0.12, 0.801], [0.42, 0.198, 0.887], [0.59, 0.32, 0.82], [0.68, 0.26, 0.733],
    [0.8, 0.351, 0.781], [0.91, 0.378, 0.733], [1, 0.416, 0.702],
  ] : sceneId === "harbor-night" ? [
    [0, 0.338, 0.767], [0.064, 0.398, 0.7], [0.108, 0.247, 0.748], [0.19, 0.31, 0.8],
    [0.24, 0.257, 0.768], [0.328, 0.185, 0.813], [0.39, 0.246, 0.855], [0.46, 0.162, 0.902],
    [0.56, 0.11, 0.862], [0.68, 0.168, 0.929], [0.78, 0.082, 0.954], [0.89, 0.106, 0.984], [1, 0.035, 1.02],
  ] : [];
  const banks = coast.map(([t, l, r]) => ({ y: horizon + (h - horizon) * t,
    left: sidebar + work * l, right: sidebar + work * r }));
  const distant = seededRandom(seed + 187);
  for (let x = p * 3; x < w; x += p * 13) {
    const y = snap(Math.min(ridgeAt(x), sceneId === "summer-seaside" || sceneId === "harbor-night" ? horizon - p * 3 : h) - p * 2);
    if (sceneId === "summer-seaside") {
      if (distant() < 0.36) midgroundBuildings.push({ x: x + p * Math.floor(distant() * 4), y: Math.max(horizon - p * 5, Math.min(horizon - p, y + p * 5)),
        width: p * (3 + Math.floor(distant() * 6)), height: p * (2 + Math.floor(distant() * 3)), roof: 1, lit: [true, false, true, false] });
      else for (const dx of [0, p * 3]) {
        midground.push({ x: x + dx, y: y - p * 2, size: Math.max(1, p - 1), color: "#a59aa8", glyph: "/", alpha: 0.64 });
      }
    } else if (sceneId === "harbor-night") {
      for (let n = 0; n < 4; n++) midground.push({ x: x + n * p * 2, y: y + p * (n % 2), size: 1, color: "#efbe83", glyph: "-", alpha: 0.64 });
      if (x > banks[0].left && x + p * 9 < banks[0].right && distant() < 0.48) {
        const count = 1 + Math.floor(distant() * 4);
        for (let j = 0; j < count; j++) {
          midgroundBuildings.push({ x: x + p * (j * 4 + Math.floor(distant() * 3)), y: horizon - p,
            width: p * (2 + Math.floor(distant() * 4)), height: p * (1 + Math.floor(distant() * 4)), roof: j % 3,
            lit: [true, false, true, false] });
        }
      }
    } else {
      const colors = sceneId === "sakura-night" ? ["#c98bb0", "#f4bad0"] : ["#be6565", "#c9834f", "#b99e56"];
      for (let n = 0; n < 5; n++) midground.push({ x: snap(x + (n - 2) * p * 2), y: snap(y + Math.abs(n - 2) * p),
        size: Math.max(1, p - 1), color: colors[Math.floor(random() * colors.length)], glyph: "*", alpha: 0.58 + random() * 0.15 });
    }
  }
  const water: SceneScenery["water"] = [];
  const ripple = seededRandom(seed + 911);
  if (banks.length) {
    for (let y = horizon + p; y < h; y += p * (1 + Math.floor(ripple() * 3))) {
      const band = interpolateBanks(banks, y), t = (y - horizon) / Math.max(p, h - horizon);
      for (let x = band.left + p * (2 + ripple() * 8); x < band.right; x += p * (4 + ripple() * 17 + t * 6)) {
        const width = snap(p * (1 + ripple() * (4 + 8 * t)));
        if (x + width + 2 * p >= band.right) continue;
        water.push({ x: snap(x), y, width, phase: ripple() * 6.28 });
      }
    }
  }
  if (sceneId === "harbor-night") {
    for (const n of [0, 1, 2]) {
      const y = snap(h * (0.83 + n * 0.015));
      const { left, right } = interpolateBanks(banks, y);
      const x = left + (right - left - 9 * p) * [0.28, 0.72, 0.49][n];
      boats.push({ x: snap(x), y });
    }
  }
  if (sceneId === "onsen-autumn") {
    for (let y = snap(h * 0.905); y < h; y += p) {
      const { center, half } = streamSpan(sidebar, work, (y - horizon) / Math.max(p, h - horizon));
      for (let n = 0; n < 4; n++) {
        water.push({ x: snap(center + (ripple() * 1.5 - 0.75) * half), y, width: p * (1 + n), phase: ripple() * 6.28 });
      }
    }
  }
  const crossing = snap(h * 0.873);
  const windowCenter = (group: SceneBuilding[]) => ({
    x: group.reduce((sum, b) => sum + b.x + b.width / 2, 0) / group.length,
    y: group.reduce((sum, b) => sum + b.y - b.height / 2, 0) / group.length,
  });
  const tower = heroes.find(hero => hero.kind === "lighthouse");
  const glows = sceneId === "onsen-autumn" ? [
    windowCenter(buildings.slice(0, 2)), windowCenter(buildings.slice(2)),
  ] : sceneId === "harbor-night" ? [
    windowCenter(buildings.filter(b => b.x < sidebar + work * 0.5)), { x: tower!.x, y: tower!.y - tower!.height + p * 3 },
  ] : lights.filter((_, i) => i === 1 || i === lights.length - 2).map(light => ({ x: light.x, y: light.y }));
  const starScene = createWinterNightScene(w, h, seed + number * 31);
  let stars = starScene.stars.slice(0, Math.round(starScene.stars.length * (sceneId === "harbor-night" ? 0.6 : 1)));
  if (sceneId === "summer-seaside") stars = [...stars, ...Array.from({ length: 420 }, (_, n) => {
    const t = n / 419, spread = (random() + random() + random() - 1.5) * 0.13;
    return { x: Math.round(w * (0.04 + t * 0.92)), y: Math.round(h * (0.05 + t * 0.42 + spread)),
      size: n % 5 === 0 ? 2 : 1, alpha: 0.36 + random() * 0.3, phase: random() * Math.PI * 2, speed: 0.3, cross: false };
  })];
  const skyBoundary = skyline.map(point => ({ ...point, y: Math.min(point.y,
    sceneId === "summer-seaside" || sceneId === "harbor-night" ? horizon : h) }));
  stars = stars.filter(star => star.y >= 0 && star.y + Math.max(star.size, star.cross ? 5 : 1) < Math.min(ridgeAt(star.x),
    sceneId === "summer-seaside" || sceneId === "harbor-night" ? horizon : h));
  return { ...base, layout: { ...layout, rightForestTip: undefined, skyline: skyBoundary,
    ...(sceneId === "summer-seaside" ? { reflectionRange: { left: banks[0].left + p * 4, right: banks[0].right - p * 4 } } : {}) }, trees: [], stars,
    snow: sceneId === "sakura-night" ? base.snow.filter((_, i) => i % 2 === 0) : [],
    scenery: { id: sceneId, skyline, marks, buildings, branches, crowns, heroes, companions, midground, midgroundBuildings, banks, lanes, baseline, horizon, lights, glows, water, boats,
      bridge: { x: snap(streamSpan(sidebar, work, (crossing - horizon) / Math.max(p, h - horizon)).center), y: crossing },
      moon: { x: snap(sidebar + work * (roomBelow ? 0.94 : 0.85)), y: snap(h * 0.13) } } };
}

export function sceneryWaterSpan(art: SceneScenery, y: number) {
  return art.banks.length && y >= art.horizon ? interpolateBanks(art.banks, y) : undefined;
}
export function sceneryHasWater(art: SceneScenery, x: number, y: number) {
  const span = sceneryWaterSpan(art, y);
  return !!span && x >= span.left && x <= span.right;
}
export function clipSceneryWater(ctx: CanvasRenderingContext2D, art: SceneScenery) {
  ctx.beginPath();
  art.banks.forEach((bank, i) => { if (i === 0) ctx.moveTo(bank.left, bank.y); else ctx.lineTo(bank.left, bank.y); });
  for (const bank of [...art.banks].reverse()) ctx.lineTo(bank.right, bank.y);
  ctx.closePath(); ctx.clip();
}

export function scenerySkyColor(id: HanabiSceneId, t: number, light = false): [number, number, number] {
  const stop = Math.max(0, Math.min(1, t));
  const colors: Record<Exclude<HanabiSceneId, IllustrationId>, [number, number, number, number, number, number]> = {
    "winter-night": [24, 18, 62, 46, 44, 94], "summer-seaside": [12, 19, 49, 26, 44, 73],
    "sakura-night": [23, 17, 55, 61, 39, 84], "harbor-night": [13, 22, 52, 29, 47, 79],
    "onsen-autumn": [23, 20, 48, 48, 41, 67],
    "harbor-dawn": [21, 22, 54, 57, 43, 80],
    "lantern-river": [16, 16, 49, 52, 38, 73],
    "firefly-marsh": [6, 19, 40, 18, 55, 62],
  };
  const c = isIllustration(id) ? artSky(illustrationFor(id), light) : colors[id];
  return [c[0] + (c[3] - c[0]) * stop, c[1] + (c[4] - c[1]) * stop, c[2] + (c[5] - c[2]) * stop];
}

/** One-pixel raster staircases keep each slash continuous at every art scale. */
function line(ctx: CanvasRenderingContext2D, ax: number, ay: number, bx: number, by: number, p: number) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay))));
  for (let i = 0; i <= steps; i++) ctx.fillRect(Math.round(ax + (bx - ax) * i / steps), Math.round(ay + (by - ay) * i / steps), p, p);
}
function glyph(ctx: CanvasRenderingContext2D, mark: SceneMark) {
  const { x, y } = mark, p = Math.max(1, Math.round(mark.size));
  ctx.fillStyle = mark.color; ctx.globalAlpha = mark.alpha;
  if (mark.glyph === "*") {
    ctx.fillRect(x - p, y, p * 3, p); ctx.fillRect(x, y - p, p, p * 3);
    ctx.fillRect(x - p, y - p, p, p); ctx.fillRect(x + p, y + p, p, p);
  } else if (mark.glyph === "-") ctx.fillRect(x, y, p * 4, p);
  else line(ctx, x, y, x + p * 2, y + (mark.glyph === "/" ? -1 : 1) * p * 4, p);
}
function glow(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, alpha: number, color = "240,171,120") {
  const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
  g.addColorStop(0, "rgba(" + color + "," + alpha + ")"); g.addColorStop(1, "rgba(" + color + ",0)");
  ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}
function building(ctx: CanvasRenderingContext2D, b: SceneBuilding, p: number, autumn: boolean, summer: boolean) {
  const { x, y, width: w, height: h, roof } = b;
  const ground = y - h, unit = w < p * 10 ? Math.max(1, Math.round(p / 2)) : p;
  const snap = (v: number) => Math.round(v / unit) * unit;
  const inset = snap(w * (roof === 1 ? 0.26 : 0.15));
  const festival = summer && w > p * 9;
  ctx.globalAlpha = 1;
  ctx.fillStyle = (autumn ? ["#463042", "#54384a", "#3c2e45"]
    : festival ? ["#622f45", "#15404e", "#393357"] : ["#293555", "#313c61", "#3d4362"])[roof];
  ctx.fillRect(x, ground, w, h);
  ctx.fillStyle = autumn ? "#30253a" : "#1f263f";
  ctx.fillRect(x, ground, inset, h);
  ctx.fillRect(x - unit, y - unit, w + unit * 2, unit * 2);
  const levels = autumn ? 3 : h >= unit * 6 ? 2 : 1;
  const stories = Math.max(1, Math.min(levels, Math.floor(h / (3 * unit))));
  const cols = Math.max(2, Math.min(7, Math.floor((w - inset) / (unit * 2.4))));
  for (let r = 0; r < stories; r++) {
    const storey = snap(ground + r * h / stories);
    ctx.fillStyle = autumn ? "#372335" : "#1b273e";
    ctx.fillRect(x, storey, w, unit);
    const size = Math.max(1, snap(h / stories * 0.58));
    for (let j = 0; j < cols; j++) {
      const n = (r * cols + j) % b.lit.length;
      const left = snap(x + inset + (w - inset) * (j + 0.2) / cols);
      const ww = Math.max(unit, snap((w - inset) / cols * 0.52));
      ctx.fillStyle = !b.lit[n] ? "#172337" : (n + roof) % 3 === 0 ? "#ed9a71" : r ? "#ebbe88" : "#ffda95";
      ctx.fillRect(left, storey + unit, ww, size);
      if (autumn || festival) {
        ctx.fillStyle = "#865560"; ctx.fillRect(left, storey + unit + Math.floor(size / 2), ww, 1);
      }
    }
    if (autumn) {
      ctx.fillStyle = "#90605d"; ctx.fillRect(x - unit, storey - unit, w + 2 * unit, unit);
      for (let i = x; i < x + w; i += unit * 3) ctx.fillRect(i, storey - unit * 2, unit, unit * 2);
    }
  }
  const tip = snap(x + w * (0.32 + 0.15 * roof));
  const rows = Math.max(2, Math.min(autumn ? 7 : 5, Math.round(w / (unit * 4))));
  const palette = ["#bc4752", "#3c8291", "#b67847"];
  for (let k = 0; k <= rows; k++) {
    const t = k / rows;
    const left = snap(tip - t * (tip - x + 2 * unit));
    const right = snap(tip + t * (x + w - tip + 2 * unit));
    const top = ground - (rows - k) * unit;
    ctx.fillStyle = festival ? palette[roof] : autumn ? "#604456" : "#535879";
    ctx.fillRect(left, top, right - left + unit, unit);
    ctx.fillStyle = festival ? "#ebac79" : autumn ? "#a87370" : "#8488a3";
    ctx.fillRect(left, top, unit * 2, unit);
    ctx.fillStyle = festival ? "#edcb90" : "#333655";
    ctx.fillRect(right, top, unit, unit);
  }
  ctx.fillStyle = festival ? "#ffd485" : autumn ? "#b68074" : "#78809c";
  ctx.fillRect(x - unit * 2, ground, w + 4 * unit, unit);
  if (festival) {
    for (let n = 0; n < w / unit; n += 3) {
      ctx.fillStyle = n % 2 ? palette[roof] : "#f5bc8d";
      ctx.fillRect(x + n * unit, ground, unit * 2, unit * 2);
    }
    ctx.fillStyle = "#ad695f"; ctx.fillRect(x - unit, y - unit * 2, w + unit * 2, unit);
  }
}
function lantern(ctx: CanvasRenderingContext2D, x: number, y: number, p: number, pink: boolean) {
  glow(ctx, x, y, 24 * p / 3, 0.15);
  ctx.fillStyle = "#68506c"; ctx.fillRect(x, y, p, p * 9);
  ctx.fillStyle = "#d3a39d"; ctx.fillRect(x - p * 1.5, y - p * 2, p * 3, p);
  ctx.fillStyle = pink ? "#f4bad0" : "#f0ab78";
  ctx.fillRect(x - p, y - p, p * 2, p * 2);
  ctx.fillStyle = "#ffe0ac"; ctx.fillRect(x, y - p, p, p * 2);
}
function ridge(ctx: CanvasRenderingContext2D, scene: HanabiScene, offset: number, color: string, edge?: string) {
  const { scenery: art, height: h, pixel: p } = scene;
  ctx.globalAlpha = 1;
  for (let i = 1; i < art!.skyline.length; i++) {
    const a = art!.skyline[i - 1], b = art!.skyline[i];
    for (let x = a.x; x < b.x; x += p) {
      const crest = offset * (1 + 0.46 * Math.sin(18 * x / scene.width + offset / p)
        + 0.18 * Math.sin(x * 52 / scene.width - offset / p));
      const y = Math.round((a.y + crest + (b.y - a.y) * (x - a.x) / Math.max(p, b.x - a.x)) / p) * p;
      ctx.fillStyle = color; ctx.fillRect(x, y, p, h - y);
      if (edge) { ctx.fillStyle = edge; ctx.fillRect(x, y, p, p); }
    }
  }
}
function pine(ctx: CanvasRenderingContext2D, hero: SceneryHero, p: number) {
  const { x, y, height: h, width: w } = hero, sign = hero.side ? -1 : 1;
  const random = seededRandom(Math.round(x + h * 427));
  const snap = (n: number) => Math.round(n / p) * p;
  const trunk = (t: number) => x + sign * w * (-0.18 + 0.29 * t + 0.048 * Math.sin(t * 8.4));
  ctx.globalAlpha = 1;
  for (let offset = 0; offset < h; offset += p) {
    const t = offset / h, x0 = snap(trunk(t)), thick = snap(p * (1 + (1 - t) * 4));
    ctx.fillStyle = "#392d43"; ctx.fillRect(x0 - p, y - offset, thick, p * 2);
    ctx.fillStyle = "#79555b"; ctx.fillRect(x0 + thick - p, y - offset, p, p * 2);
  }
  for (let i = 0; i < 7; i++) {
    const t = 0.33 + i * 0.107, dir = (i % 2 ? -1 : 1) * sign;
    const ax = trunk(t), ay = y - h * t;
    const span = w * (0.23 + 0.1 * random()) * (1.24 - t * 0.65);
    const bx = snap(ax + dir * span), by = snap(ay - h * (0.034 + 0.075 * random()));
    ctx.fillStyle = "#674c51"; line(ctx, ax, ay, bx, by, p * 2);
    for (let n = 0; n < 5; n++) {
      const cx = bx + (n - 2) * span * 0.21, cy = by - (2 - Math.abs(n - 2)) * p + random() * p * 3;
      const rx = Math.max(p * 2, span * (0.34 + 0.36 * random()));
      const ry = Math.max(p * 2, Math.min(rx * 0.76, h * 0.058));
      crown(ctx, { x: cx, y: cy, rx, ry, color: i % 2 ? "#133642" : "#133039", alpha: 1 }, p);
      crown(ctx, { x: cx + sign * p, y: cy - p, rx: rx * 0.91, ry: ry * 0.86, color: i % 2 ? "#245052" : "#18464a", alpha: 1 }, p);
      for (let k = 0; k < 5; k++) {
        ctx.fillStyle = k % 3 ? "#37756a" : "#538d7b";
        ctx.fillRect(snap(cx + rx * (random() - 0.5) * 1.5), snap(cy - random() * ry - p), p * (k % 2 + 1), p);
      }
    }
  }
}
function lighthouse(ctx: CanvasRenderingContext2D, hero: SceneryHero, p: number) {
  const { x, y, height: h, width: w } = hero, half = Math.max(p * 3, Math.min(w * 0.2, h * 0.117)), top = y - h;
  const snap = (n: number) => Math.round(n / p) * p;
  for (let row = top + p * 6; row < y; row += p) {
    const t = (row - top) / h;
    const extent = snap(half * (0.55 + 0.45 * t)), red = Math.floor(t * 5) % 2 === 1;
    ctx.fillStyle = red ? "#864558" : "#636b8c"; ctx.fillRect(x - extent, row, extent * 2, p);
    ctx.fillStyle = red ? "#b95762" : "#979db1"; ctx.fillRect(x - extent, row, extent * 1.43, p);
    ctx.fillStyle = red ? "#dc847b" : "#e9d5c0"; ctx.fillRect(x - extent, row, Math.max(p, snap(extent * 0.49)), p);
  }
  ctx.fillStyle = "#27334f";
  for (let i = 1; i < 4; i++) {
    const wy = top + snap(h * i * 0.2) + p * 2;
    ctx.fillRect(x - p, wy, p * 2, p * 3);
    ctx.fillStyle = "#e6ae77"; ctx.fillRect(x, wy + p, p, p);
    ctx.fillStyle = "#27334f";
  }
  ctx.fillRect(x - p * 2, y - p * 6, p * 4, p * 6);
  ctx.fillStyle = "#48506a"; ctx.fillRect(x - half * 1.55, y, half * 3.1, p * 4);
  ctx.fillStyle = "#a2a4ae"; ctx.fillRect(x - half * 1.65, y - p, half * 3.3, p * 2);
  ctx.fillStyle = "#28354d"; ctx.fillRect(x - half, top, half * 2, p * 7);
  ctx.fillStyle = "#ffe0a8"; ctx.fillRect(x - half * 0.71, top + p, half * 1.42, p * 4);
  ctx.fillStyle = "#584459";
  for (const dir of [-1, 1]) ctx.fillRect(x + dir * snap(half / 3), top, 1, p * 5);
  ctx.fillRect(x, top - 6 * p, p, p * 6);
  for (let r = 0; r < 5; r++) {
    const tip = snap(half * 0.25 * r);
    ctx.fillStyle = "#bf6b66"; ctx.fillRect(x - tip, top - (4 - r) * p, 2 * tip + p, p);
    ctx.fillStyle = "#7f495c"; ctx.fillRect(x, top - (4 - r) * p, tip + p, p);
  }
  ctx.fillStyle = "#9194a9";
  for (const r of [3, 6]) ctx.fillRect(x - half * 1.18, top + p * r, half * 2.36, 1);
  for (const d of [-1, 1]) ctx.fillRect(x + d * half * 1.16, top + p * 3, 1, p * 3);
  glow(ctx, x, top + p * 3, p * 10, 0.37, "255,224,168");
}
function crown(ctx: CanvasRenderingContext2D, c: SceneScenery["crowns"][number], p: number) {
  if (c.rx <= 0 || c.ry <= 0) return;
  ctx.globalAlpha = c.alpha; ctx.fillStyle = c.color;
  for (let y = -c.ry; y <= c.ry; y += p) {
    const half = Math.sqrt(Math.max(0, 1 - y * y / (c.ry * c.ry))) * c.rx;
    ctx.fillRect(Math.round((c.x - half) / p) * p, Math.round((c.y + y) / p) * p, Math.round(half * 2 / p) * p, p);
  } ctx.globalAlpha = 1;
}

/** Separate the near shore, a hazy opposite bank and the mountains behind it.
 * The same piecewise profile is used for reflections, ripples and boat routes. */
function bay(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery) {
  const { width: w, height: h, pixel: p } = scene;
  const dawn = art.id === "harbor-dawn", summer = art.id === "summer-seaside";
  const random = seededRandom(scene.seed + 6154);
  const snap = (v: number) => Math.round(v / p) * p;
  const { horizon } = art;
  const dist = h - horizon;
  const shade = ctx.createLinearGradient(0, horizon, 0, h);
  shade.addColorStop(0, dawn ? "#b57680" : summer ? "#28516a" : "#424964");
  shade.addColorStop(0.42, dawn ? "#685571" : summer ? "#18354e" : "#1d354e");
  shade.addColorStop(1, dawn ? "#2d3554" : summer ? "#0d1b34" : "#0c2039");
  const shore = [dawn ? "#574665" : "#3a3450", dawn ? "#413b58" : "#292840", "#1d223a", "#131b32"];
  // A receding strip of land underneath every distant roof, including the
  // ones in the notch between the two ridges.
  for (let x = 0; x < w; x += p) {
    const edge = Math.abs(x / w - 0.53);
    const height = p * Math.round(2 + random() * 2 + (4 + 6 * Math.sin(x * 27 / w)) * edge);
    ctx.fillStyle = dawn ? "#76556e" : "#393a58";
    ctx.fillRect(x, horizon - height, p, height + p);
  }
  for (let y = horizon; y < h; y += p) {
    const t = (y - horizon) / Math.max(1, dist);
    const level = t < 0.17 ? 0 : t < 0.4 ? 1 : t < 0.71 ? 2 : 3;
    const band = interpolateBanks(art.banks, y);
    const left = snap(band.left), right = snap(band.right);
    ctx.fillStyle = shore[level]; ctx.fillRect(0, y, w, p);
    ctx.fillStyle = shade; ctx.fillRect(left, y, right - left, p);
    for (const dir of [-1, 1]) {
      const edge = dir === -1 ? left : right;
      const width = p * Math.ceil(random() * 5);
      ctx.fillStyle = random() > 0.5 ? "#5b5467" : "#2b2942";
      ctx.fillRect(edge, y, dir * width, p);
      if (random() < 0.36) {
        ctx.fillStyle = dawn ? "#e19888" : "#668391";
        ctx.globalAlpha = 0.37;
        ctx.fillRect(edge, y, -dir * width, Math.max(1, p - 1));
        ctx.globalAlpha = 1;
      }
    }
  }
  for (const wave of art.water) {
    const depth = (wave.y - horizon) / Math.max(p, dist);
    ctx.fillStyle = wave.phase > 5 ? (dawn ? "#ffc291" : "#f3b38b")
      : wave.phase > 2 ? (dawn ? "#e69c9a" : "#698eab") : "#112744";
    ctx.globalAlpha = 0.14 + 0.21 * random();
    ctx.fillRect(wave.x, wave.y, wave.width, Math.max(1, Math.round(p * (depth + 0.24))));
  }
  ctx.globalAlpha = 1;
  if (dawn) paintDawnWater(ctx, scene, art);
  for (const b of art.midgroundBuildings) {
    const cx = b.x + b.width / 2;
    if (!sceneryHasWater(art, cx, horizon)) continue;
    const n = 3 + Math.floor(random() * 7);
    for (let i = 0; i < n; i++) {
      const y = horizon + (i * 2 + 1) * p;
      const x = snap(cx + (random() - 0.5) * p * 5);
      if (!sceneryHasWater(art, x, y)) break;
      ctx.fillStyle = dawn ? "#ffc89d" : "#edb285";
      ctx.globalAlpha = (1 - i / n) * 0.45;
      ctx.fillRect(x, y, p * (1 + Math.round(random() * 4)), p);
    }
  }
  ctx.globalAlpha = 1;
  // Short wooden landing on the sheltered bank. Piles meet their shadows.
  const row = snap(horizon + dist * (summer ? 0.45 : 0.31));
  const bank = interpolateBanks(art.banks, row);
  const start = snap(bank.left - p * 4);
  const length = snap(Math.min((bank.right - bank.left) * 0.21, p * 29));
  for (let n = 0; n < length; n += p * 7) {
    const x = start + n;
    ctx.fillStyle = "#191b32"; ctx.fillRect(x, row - p * 3, p * 2, p * 8);
    ctx.fillStyle = "#857179"; ctx.fillRect(x, row - p * 3, p * 2, p);
    ctx.fillStyle = "#253047"; ctx.fillRect(x, row + p * 5, p * 3, p * 2);
  }
  ctx.fillStyle = "#171831"; ctx.fillRect(start, row, length, p * 2);
  ctx.fillStyle = dawn ? "#ce8678" : "#8b7482"; ctx.fillRect(start, row - p, length, p);
  // The rough edge is only on land. Keep a clear water mask for moving lights.
  for (let i = 0; i < 165; i++) {
    const y = snap(horizon + dist * random());
    const span = interpolateBanks(art.banks, y);
    const side = i % 2;
    const x = snap(side ? span.right + random() * (w - span.right) : random() * span.left);
    ctx.fillStyle = i % 3 === 0 ? "#56617c" : "#101d36";
    ctx.globalAlpha = 0.24 + random() * 0.3;
    ctx.fillRect(x, y, (side ? 1 : -1) * p * (1 + Math.floor(random() * 5)), p);
  }
  ctx.globalAlpha = 1;
}

export function paintSceneryStill(ctx: CanvasRenderingContext2D, scene: HanabiScene) {
  const art = scene.scenery;
  if (!art) return;
  const { width: w, height: h, pixel: p } = scene;
  if (art.id === "lantern-river" || art.id === "firefly-marsh") {
    paintRiverStill(ctx, scene, art);
    return;
  }
  const harbor = art.id === "harbor-night" || art.id === "harbor-dawn";
  const summer = art.id === "summer-seaside";
  const { sidebar, work } = sceneryPlacement(w, h, scene.layout, p);
  if (art.id === "harbor-dawn") paintDawnSky(ctx, scene, art);
  if (summer || harbor) {
    const dawn = art.id === "harbor-dawn";
    ridge(ctx, scene, -h * 0.053, dawn ? "#97667d" : "#303858");
    ridge(ctx, scene, -h * 0.02, dawn ? "#714e6c" : "#2b3051");
    ridge(ctx, scene, 0, dawn ? "#413957" : "#222541");
    bay(ctx, scene, art);
  } else {
    ridge(ctx, scene, -h * 0.07, art.id === "onsen-autumn" ? "#42304d" : "#51355c");
    ridge(ctx, scene, -h * 0.024, art.id === "onsen-autumn" ? "#372e49" : "#393058");
    ridge(ctx, scene, 0, art.id === "onsen-autumn" ? "#302b49" : "#292d52");
  }
  if (!summer && !harbor) paintValleyFloor(ctx, scene, art, sidebar, work);
  // Broad warmth belongs to each visible light source, not to the hidden sidebar.
  for (const light of art.glows) glow(ctx, light.x, light.y, w * 0.13, 0.1);
  if (harbor || summer) for (const mark of art.midground) {
    if (mark.glyph === "-") glyph(ctx, { ...mark, y: mark.y + p * 3, alpha: mark.alpha * 0.7 });
  }
  ctx.globalAlpha = 1;
  for (const b of art.midgroundBuildings) {
    ctx.fillStyle = "#3c3955";
    ctx.fillRect(b.x - p, b.y, b.width + p * 2, Math.max(0, art.horizon - b.y));
    ctx.fillStyle = "#333049"; ctx.fillRect(b.x, b.y - b.height, b.width, b.height);
    ctx.fillStyle = b.roof ? "#71607a" : "#62617d";
    ctx.fillRect(b.x - 1, b.y - b.height - 1, b.width + p, Math.max(1, p / 2));
    ctx.fillStyle = "#db9f74"; ctx.fillRect(b.x + p, b.y - p, p, Math.max(1, p - 1));
  }
  for (const hero of art.companions) if (hero.kind === "pine") pine(ctx, hero, p);
  for (const hero of art.heroes) if (hero.kind === "pine") pine(ctx, hero, p);
  // Inns are behind all foreground foliage, so their roof stitches cannot cross it.
  for (const b of [...art.buildings].sort((a, b) => a.y - b.y)) {
    if (art.id === "onsen-autumn") {
      // A stone plinth and a couple of lit front steps tie each inn to its bank.
      ctx.globalAlpha = 1; ctx.fillStyle = "#181831";
      ctx.fillRect(b.x - p * 3, b.y, b.width + p * 6, p * 4);
      ctx.fillStyle = "#614154";
      for (let i = 0; i < 2; i++) for (let x = b.x - i * 2 * p; x + p < b.x + b.width; x += p * 6)
        ctx.fillRect(x, b.y + (i + 1) * p, p * 5, p);
      ctx.fillStyle = "#97605a";
      ctx.fillRect(b.x + b.width * 0.46, b.y + p, p * 7, p * 2);
      ctx.fillStyle = "#744958";
      ctx.fillRect(b.x + b.width * 0.46 - p, b.y + p * 3, p * 9, p);
    }
    if (harbor) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#292841";
      ctx.fillRect(b.x - p, b.y, b.width + 2 * p, Math.max(0, art.horizon - b.y));
    }
    building(ctx, b, p, art.id === "onsen-autumn", summer);
  }
  const fallen = seededRandom(scene.seed + 844);
  for (const branch of art.branches) {
    if (branch.rooted) {
      const { x, y } = branch.points[0];
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#211b33"; ctx.fillRect(x - p * 9, y + p * 3, p * 23, p * 3);
      for (let step = 0; step < 4; step++) {
        ctx.fillStyle = step < 3 ? "#492f44" : "#352039";
        ctx.fillRect(x - p * step * 2, y + p * (step + 2), p * (6 + step * 4), p);
      }
      for (let k = 0; k < 28; k++) {
        ctx.fillStyle = art.id === "sakura-night" ? (k % 3 ? "#ad6485" : "#f4b4cb")
          : (k % 3 ? "#84453e" : "#ca734b");
        ctx.fillRect(x + Math.round((fallen() - 0.42) * 32) * p, y + p * Math.floor(fallen() * 7 + 2), p * (1 + k % 2), p);
      }
    }
    for (let i = 1; i < branch.points.length; i++) {
      const a = branch.points[i - 1], b = branch.points[i];
      const thickness = branch.bark ? Math.max(p * 3, branch.width * (1 - (i - 1) / branch.points.length * 0.5)) : branch.width;
      ctx.globalAlpha = branch.dotted ? 0.62 : 1; ctx.fillStyle = branch.dotted ? "#b86a90" : "#492f44";
      if (!branch.dotted || i % 2) line(ctx, a.x, a.y, b.x, b.y, thickness);
      if (branch.bark && i === 1) for (let t = 0.13; t < 0.9; t += 0.24 + fallen() * 0.22) {
        const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
        glyph(ctx, { x, y, size: Math.max(1, p - 1), glyph: "/", color: "#bd8d9b", alpha: 0.68 });
      }
    }
  }
  const leaves = seededRandom(scene.seed + 845);
  for (const c of art.crowns) {
    crown(ctx, c, p);
    for (let k = 0; k < 17; k++) {
      const u = k * Math.PI * 2 / 17;
      const x = c.x + Math.cos(u) * c.rx * 0.79;
      const y = c.y + Math.sin(u) * c.ry * 0.78;
      const rx = c.rx * (0.2 + leaves() * 0.16), ry = c.ry * (0.21 + leaves() * 0.23);
      crown(ctx, { ...c, x, y, rx, ry, alpha: 0.86 }, p);
      const shade = art.id === "sakura-night" ? (k % 3 ? "#d581a1" : "#f8c2ca")
        : (k % 3 ? "#c36649" : "#d69350");
      crown(ctx, { x, y: y - p, rx: rx * 0.9, ry: ry * 0.68, color: shade, alpha: 0.59 }, p);
    }
  }
  for (const mark of art.marks) {
    const size = Math.max(1, Math.round(p * (0.38 + leaves() * 0.57)));
    glyph(ctx, { ...mark, size });
    if (leaves() < 0.38) ctx.fillRect(mark.x + p, mark.y + p, size * 2, size);
  }
  ctx.globalAlpha = 1;
  if (art.id === "summer-seaside") {
    ctx.fillStyle = "#b08b91";
    for (let i = 1; i < art.lights.length; i++) {
      if (i === art.lights.length / 2) continue;
      line(ctx, art.lights[i - 1].x, art.lights[i - 1].y - p * 3, art.lights[i].x, art.lights[i].y - p * 3, 1);
    }
  }
  for (const light of art.lights) lantern(ctx, light.x, light.y, p, !!light.pink);
  if (harbor) {
    for (const hero of art.heroes) if (hero.kind === "lighthouse") lighthouse(ctx, hero, p);
    for (const boat of art.boats) {
      ctx.fillStyle = "#8696a9"; line(ctx, boat.x, boat.y, boat.x + p * 9, boat.y, p);
      ctx.fillStyle = "#35465c"; ctx.fillRect(boat.x + p, boat.y + p, p * 7, p * 2);
      ctx.fillStyle = "#aab0ad"; ctx.fillRect(boat.x + p * 4, boat.y - p * 6, p, p * 6);
      ctx.fillStyle = "#f5c58c"; ctx.fillRect(boat.x + p * 3, boat.y - p * 5, p * 2, p * 2);
      glow(ctx, boat.x + p * 4, boat.y - p * 4, p * 5, 0.12);
    }
  }
  if (art.id === "onsen-autumn") {
    const m = art.moon, radius = p * 6;
    glow(ctx, m.x, m.y, p * 10, 0.08, "243,223,176");
    ctx.fillStyle = "#f3dfb0"; ctx.globalAlpha = 0.9;
    for (let dy = -radius; dy <= radius; dy += p) for (let dx = -radius; dx <= radius; dx += p) {
      if (dx * dx + dy * dy <= radius * radius && (dx - radius * 0.52) ** 2 + (dy + radius * 0.18) ** 2 >= radius ** 2 * 0.88)
        ctx.fillRect(m.x + dx, m.y + dy, p, p);
    } ctx.globalAlpha = 1;
  }
}

/** Only small highlights move. The shape and most of the colour of each
 * wave are already present in the still. */
export function paintSceneryLife(ctx: CanvasRenderingContext2D, scene: HanabiScene, time: number) {
  const art = scene.scenery;
  if (!art) return;
  const { width: w, height: h, pixel: p, layout } = scene;
  if (art.flow) {
    paintWatersideMotion(ctx, scene, art.flow, time);
    return;
  }
  const seconds = time / 1000;
  for (let i = 0; i < art.water.length; i += 7) {
    const wave = art.water[i], x = wave.x + wave.width / 2;
    const a = motionClearance(layout, x, wave.y, wave.width, p);
    if (!a) continue;
    const t = seconds * 0.95 + wave.phase;
    ctx.globalAlpha = a * (0.19 + 0.1 * Math.sin(t));
    ctx.fillStyle = wave.phase > 5.4 ? "#fac28c" : "#8abdd1";
    ctx.fillRect(wave.x + Math.round(Math.sin(t) * p), wave.y, wave.width, Math.max(1, p - 1));
  }
  if (art.id === "harbor-night") {
    const tower = art.heroes[1];
    const x = tower.x, y = tower.y - tower.height + p * 3;
    const sweep = Math.sin(time / 9000) * h * 0.025;
    let reach = w * 0.36;
    for (const r of layout.motionRects ?? []) {
      if (r.left > x || r.top > y + h * 0.1 || r.bottom < y - h * 0.1) continue;
      reach = Math.min(reach, x - r.right - 12);
    }
    if (reach > p * 4) {
      const spread = Math.min(h * 0.063, reach * 0.16);
      const beam = ctx.createLinearGradient(x, y, x - reach, y + sweep);
      beam.addColorStop(0, "rgba(255,224,168,0.2)"); beam.addColorStop(1, "rgba(255,224,168,0)");
      ctx.fillStyle = beam; ctx.globalAlpha = 1; ctx.beginPath(); ctx.moveTo(x, y);
      ctx.lineTo(x - reach, y + sweep - spread); ctx.lineTo(x - reach, y + sweep + spread); ctx.closePath(); ctx.fill();
    }
    for (const boat of art.boats) {
      const cx = boat.x + 4 * p;
      const a = motionClearance(layout, cx, boat.y + p * 5, p * 6, p * 10);
      if (a === 0) continue;
      for (let i = 0; i < 5; i++) {
        const s = seconds * 1.22 + i * 0.91 + boat.x;
        ctx.globalAlpha = a * (0.49 - i * 0.075) * (0.77 + Math.sin(s) * 0.23);
        ctx.fillStyle = "#ffd49b";
        ctx.fillRect(cx + Math.round(p * (Math.sin(s) - 1)), boat.y + p * (4 + 2 * i), p * (1 + i % 3), p);
      }
    }
  }
  if (art.id === "onsen-autumn") for (const b of art.buildings) {
    const origin = b.y - b.height - p * 6;
    const height = Math.min(p * 29, h * 0.104);
    const free = motionClearance(layout, b.x + b.width * 0.6, origin - height / 2, p * 10, height / 2 + p * 16);
    if (!free) continue;
    for (let puff = 0; puff < 4; puff++) {
      const phase = (time / 11800 + puff / 4 + (b.x % 31) / 31) % 1;
      const x = b.x + b.width * 0.6 + Math.sin(phase * 6 + puff) * p * 2 + phase * p * 5;
      const y = origin - phase * height;
      for (let step = 0; step < 7; step++) {
        ctx.globalAlpha = free * Math.sin(phase * Math.PI) * (0.22 - step * 0.019);
        ctx.fillStyle = "#e0c8cc";
        ctx.fillRect(Math.round(x + Math.sin(step * 0.78 + phase * 3) * p * 2),
          Math.round(y - step * p * 2), p * (1 + phase * 2.5), p * 2);
      }
    }
  }
  if (art.id === "sakura-night") for (const petal of scene.snow) {
    const x = (petal.x + seconds * (4 + petal.layer) + Math.sin(seconds * 0.37 + petal.phase) * 13 + w) % w;
    const y = (petal.y + seconds * petal.speed * 0.69) % h;
    const a = motionClearance(layout, x, y, p * 2, p * 2) * Math.max(0, Math.min(1, y / 24, (h - y) / 24, (w - x) / 24));
    if (!a) continue;
    const turn = Math.cos(seconds * 1.57 + petal.phase), unit = Math.max(1, Math.round(p * (0.4 + 0.17 * petal.layer)));
    ctx.fillStyle = petal.layer ? "#f4bad0" : "#ffe1e0";
    ctx.globalAlpha = a * (0.46 + petal.layer * 0.14);
    const px = Math.round(x), py = Math.round(y);
    ctx.fillRect(px, py, unit, unit * 2);
    if (Math.abs(turn) > 0.28) ctx.fillRect(px + Math.sign(turn) * unit, py - unit, unit, unit * 2);
  }
  ctx.globalAlpha = 1;
}
