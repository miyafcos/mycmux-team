import { seededRandom, type WinterNightScene } from "./hanabiScene";
import type { HanabiScene, SceneScenery, SceneryLane } from "./hanabiScenery";
import type { IllustrationId } from "./hanabiScenes";

type Palette = readonly [number, number, number, number, number, number];

export interface Illustration {
  label: string;
  accent: string;
  salt: number;
  landmark: "peak" | "planet" | "coral";
  /** The color behind the reading area, also used for additive firework light. */
  sky: Palette;
  lightSky?: Palette;
  still(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery): void;
  motion(ctx: CanvasRenderingContext2D, scene: HanabiScene, art: SceneScenery, seconds: number): void;
}

/** Keep the full sweep of the foreground motifs inside the workspace, even
 * when a fixed sidebar takes up much of a portrait window. */
export function artArea(scene: WinterNightScene) {
  const left = Math.min(scene.width * 0.6, Math.max(0, scene.layout.sidebarWidth ?? 0));
  const width = scene.width - left;
  return { left, width, unit: Math.min(scene.height, width * 0.72) };
}

/** A motif that never leaves a text surface stays visible as a still. */
export function resting(scene: WinterNightScene, x: number, y: number, dx: number, dy: number) {
  return scene.layout.motionRects?.some(rect => rect.left <= x - dx && rect.right >= x + dx &&
    rect.top <= y - dy && rect.bottom >= y + dy);
}

export function createIllustration(base: WinterNightScene, design: Illustration & { id: IllustrationId },
  lanes: SceneryLane[], baseline: number): HanabiScene {
  const { width: w, height: h } = base;
  const random = seededRandom(base.seed + design.salt);
  const horizon = h * 0.78;
  const { left: start, width } = artArea(base);
  // In a portrait window use the extra space freely until a reading surface
  // occupies the centre. Anchor to the outer lanes once, when sizing the art.
  const reading = base.layout.conversationRect || base.layout.inputRect;
  const inset = reading ? width * 0.078 : Math.max(width * 0.078, Math.min(width * 0.13, h * 0.1));
  const skyline = [{ x: 0, y: horizon }, { x: w, y: horizon }];
  const art: SceneScenery = {
    id: design.id, illustration: design, lanes, baseline, horizon, skyline,
    heroes: lanes.map(({ left, right }, side) => ({
      kind: design.landmark, side,
      x: side ? Math.max((left + right) / 2, Math.min(right, w - inset))
        : Math.min((left + right) / 2, Math.max(left, start + inset)),
      y: Math.min(h * 0.925, baseline > h * 0.73 ? baseline - 4 : h * 0.925),
      width: Math.min(h * 0.46, right - left), height: h * (side ? 0.4 : 0.34),
    })),
    // A fold line, an orbit of fine dots, or a reef profile. Baked once per resize.
    midground: Array.from({ length: 96 }, (_, i) => {
      const t = i / 95;
      return { x: t * w, y: horizon + h * (Math.sin(t * 11 + design.salt) * 0.035 - random() * 0.026),
        alpha: 0.12 + random() * 0.4, size: 0.6 + random() * 1.4, color: design.accent, glyph: "-" };
    }),
    marks: [], buildings: [], branches: [], crowns: [], companions: [], midgroundBuildings: [],
    banks: [], lights: [], glows: [], water: [], boats: [], bridge: { x: 0, y: 0 }, moon: { x: 0, y: 0 },
  };
  // These grains are part of the still. The old twinkle, meteor and snow are never painted over them.
  const stars = base.stars.slice(0, 64).map(star => ({
    ...star, size: random() * 1.25 + 0.35, x: random() * w, y: random() * h * 0.7, cross: false,
  }));
  return { ...base, stars, snow: [], trees: [], scenery: art,
    layout: { ...base.layout, skyline, rightForestTip: undefined } };
}

/** Themed roots expose the resolved color scheme even for custom themes.
 * Read it on mount and theme changes only, never from the animation loop. */
export function watchArtPalette(canvas: HTMLCanvasElement, update: (light: boolean) => void) {
  const root = canvas.closest("[data-cmux-themed-root]") ?? canvas;
  let last: boolean | undefined;
  const sync = () => {
    const next = getComputedStyle(root).colorScheme === "light";
    if (last !== next) { last = next; update(next); }
  };
  sync();
  if (typeof MutationObserver === "undefined") return;
  const observer = new MutationObserver(sync);
  observer.observe(root, { attributes: true, attributeFilter: ["data-cmux-theme", "style"] });
  return () => observer.disconnect();
}

export function artSky(design: Illustration, light = false): Palette {
  return light && design.lightSky ? design.lightSky : design.sky;
}

export function paintSky(ctx: Pen, scene: HanabiScene, art: SceneScenery) {
  const sky = artSky(art.illustration!, scene.layout.lightSky);
  const g = ctx.createLinearGradient(0, 0, 0, scene.height);
  g.addColorStop(0, `rgb(${sky[0]},${sky[1]},${sky[2]})`);
  g.addColorStop(1, `rgb(${sky[3]},${sky[4]},${sky[5]})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, scene.width, scene.height);
}

export const TAU = 2 * Math.PI;
export type Pen = CanvasRenderingContext2D;

export function disk(ctx: Pen, x: number, y: number, r: number, color: string | CanvasGradient) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

export function glow(ctx: Pen, x: number, y: number, r: number, color: string) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + "00");
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

/** Small, local paint layers owned by one resized scene. Never schedule a clock
 * or retain old canvases after the scene is replaced. */
const layers = new WeakMap<SceneScenery, Map<string, HTMLCanvasElement>>();
export function sprite(art: SceneScenery, key: string, width: number, height: number, draw: (pen: Pen) => void) {
  let cache = layers.get(art);
  if (!cache) { cache = new Map(); layers.set(art, cache); }
  let image = cache.get(key);
  if (!image) {
    image = document.createElement("canvas");
    image.width = width; image.height = height;
    const pen = image.getContext("2d");
    if (!pen) return;
    draw(pen);
    cache.set(key, image);
  }
  return image;
}
