import { describe, expect, it } from "vitest";
import { paintNightFireworks, paintWinterNight, softenReadingHighlights } from "../../src/lib/hanabiCanvas";
import { streamSpan } from "../../src/lib/hanabiRiver";
import { createNightFireworks, nightMeteor, nightFireworkLight, starOpacity } from "../../src/lib/hanabiScene";
import { createHanabiScene, sceneryHasWater, sceneryWaterSpan } from "../../src/lib/hanabiScenery";
import { watersidePoint } from "../../src/lib/hanabiWaterside";

const scenes = ["winter-night", "summer-seaside", "sakura-night", "harbor-night",
  "onsen-autumn", "harbor-dawn", "lantern-river", "firefly-marsh"];
const sizes = [[820, 560], [820, 1152], [1440, 900], [1440, 1920], [2560, 1440], [2560, 3200]];

function record() {
  const dots: number[][] = [], boxes: number[][] = [], glints: number[][] = [];
  const beams: number[][] = [], strokes: number[][] = [];
  let clipped = false, end: number[] = [];
  const noop = () => {};
  const gradient = () => ({ addColorStop: noop });
  const context = {
    globalAlpha: 1,
    drawImage: noop, save: noop, restore: noop, arc: noop, fill: noop,
    beginPath: noop, moveTo: noop, closePath: noop,
    lineTo(...args: number[]) { end = args; },
    stroke() { strokes.push([...end, context.globalAlpha]); },
    createLinearGradient(...args: number[]) { beams.push(args); return gradient(); },
    createRadialGradient: gradient,
    clip() { clipped = true; },
    rect(...args: number[]) { boxes.push(args); },
    fillRect(...args: number[]) {
      if (context.globalAlpha > 0) (clipped ? glints : dots).push([...args, context.globalAlpha]);
    },
  };
  return { ctx: context as unknown as CanvasRenderingContext2D, dots, boxes, glints, beams, strokes };
}

describe("pixel scenery at landscape and portrait sizes", () => {
  it.each(sizes)("keeps the whole lighthouse, hulls and ripples on their own side of the shore at %i x %i", (w, h) => {
    for (const sidebarWidth of [0, 280]) {
      for (const id of ["summer-seaside", "harbor-night", "harbor-dawn"]) {
        const { scenery, pixel } = createHanabiScene(id, w, h, 42, { sidebarWidth });
        const art = scenery!;
        expect(art.banks.every((b, i) => b.left < b.right && (!i || b.y > art.banks[i - 1].y))).toBe(true);
        expect(art.water.length).toBeGreaterThan(0);
        expect(art.water.every(b => sceneryHasWater(art, b.x - pixel, b.y) &&
          sceneryHasWater(art, b.x + b.width + pixel, b.y))).toBe(true);
        if (id === "summer-seaside") continue;
        const tower = art.heroes[1];
        expect(tower.y - tower.height).toBeGreaterThan(0);
        expect(tower.y).toBeLessThan(art.horizon);
        expect(tower.x + tower.width / 2).toBeLessThan(w);
        for (const boat of art.boats) {
          expect(sceneryHasWater(art, boat.x, boat.y)).toBe(true);
          expect(sceneryHasWater(art, boat.x + 9 * pixel, boat.y)).toBe(true);
        }
        if (id !== "harbor-dawn") continue;
        expect(art.flow!.paths).toHaveLength(2);
        for (const path of art.flow!.paths) {
          const duration = Math.abs(path.dx) / path.speed;
          const fits = Array.from({ length: 101 }, (_, i) => {
            const { x, y } = watersidePoint(id, path, duration * i / 100);
            const span = sceneryWaterSpan(art, y)!;
            return span.left <= x - path.size * 7 && span.right >= x + path.size * 7;
          });
          expect(fits.every(Boolean)).toBe(true);
        }
      }
    }
  });

  it.each([560, 1152])("fits a narrow work area above an open bank at 820 x %i", h => {
    const w = 820, right = w * 0.9;
    const panel = { left: 410, right: right - 18, top: h * 0.19, bottom: h * 0.48 };
    const layout = { conversationRect: panel };
    const valley = createHanabiScene("onsen-autumn", w, h, 42, layout);
    expect(valley.scenery!.moon.x - 6 * valley.pixel).toBeGreaterThan(right);
    for (const id of ["onsen-autumn", "sakura-night", "summer-seaside"]) {
      const { scenery } = createHanabiScene(id, w, h, 42, layout);
      expect(scenery!.heroes[1].width).toBeGreaterThan(w * 0.14);
    }
    for (const id of ["harbor-night", "harbor-dawn"]) {
      const { scenery, pixel } = createHanabiScene(id, w, h, 42, layout);
      const tower = scenery!.heroes[1], pine = scenery!.companions[0];
      const half = Math.max(pixel * 3, Math.min(tower.width * 0.2, tower.height * 0.117));
      const lampVisible = tower.x - 1.18 * half > right || tower.y - tower.height - 6 * pixel > panel.bottom;
      expect(lampVisible).toBe(true);
      expect(pine.x).toBeGreaterThan(tower.x + half * 1.65);
      expect(pine.x + pine.width / 2).toBeLessThan(w);
    }
  });

  it.each(sizes)("connects both banks to the bridge below the distant hills at %i x %i", (w, h) => {
    const sidebarWidth = 280;
    const { scenery, pixel } = createHanabiScene("onsen-autumn", w, h, 42, { sidebarWidth });
    const art = scenery!;
    const depth = (art.bridge.y - art.horizon) / (h - art.horizon);
    const span = streamSpan(sidebarWidth, w - sidebarWidth, depth);
    expect(depth).toBeGreaterThan(0);
    expect(depth).toBeLessThan(1);
    expect(Math.abs(span.center - art.bridge.x)).toBeLessThanOrEqual(pixel / 2);
    expect(art.buildings.every(b => b.y > art.horizon && b.y < h)).toBe(true);
    expect(new Set(art.branches.filter(b => b.rooted).map(b => b.points[0].y)).size).toBeGreaterThan(1);
  });
});

describe("motion over a reading surface", () => {
  const full = { left: 0, top: 0, right: 1280, bottom: 800 };

  it.each(scenes)("animates %s identically under a full terminal and in open sky unless motion is reduced", id => {
    const scene = createHanabiScene(id, full.right, full.bottom, 42);
    const draw = (t: number, reduced = false) => {
      const { ctx, dots, beams } = record();
      paintWinterNight(ctx, scene, t, {} as HTMLCanvasElement, [], reduced);
      return { dots, beams };
    };
    const start = draw(1), later = draw(3500);
    expect(later).not.toEqual(start);
    scene.layout.motionRects = [full];
    expect(draw(1)).toEqual(start);
    expect(draw(3500)).toEqual(later);
    expect(draw(1, true)).toEqual(draw(3500, true));
  });

  it("keeps harbor stars, the meteor and the full lighthouse sweep moving behind overlapping text", () => {
    const scene = createHanabiScene("harbor-night", 1280, 800, 42, { sidebarWidth: 240 });
    scene.layout.conversationRect = full;
    scene.layout.motionRects = [full, { ...full, left: 300 }];
    const star = scene.stars.find(s => s.cross && s.y <= 0.42 * scene.height)!;
    const draw = (t: number) => {
      const { ctx, beams, strokes, dots } = record();
      paintWinterNight(ctx, scene, t, {} as HTMLCanvasElement, [], false);
      const meteor = nightMeteor(scene, t)!;
      expect(strokes).toEqual([[meteor.x, meteor.y, meteor.alpha]]);
      expect(dots).toContainEqual([star.x - 4, star.y, 9, 1, starOpacity(star, t) / star.alpha - 0.67]);
      expect(beams).toHaveLength(1);
      const [x, , endX, endY] = beams[0];
      expect(x - endX).toBeCloseTo(scene.width * 0.36);
      return endY;
    };
    expect(draw(24_200)).not.toBe(draw(24_600));
  });

  it("keeps moving sparks at half light in messages and full light on the terminal", () => {
    const scene = createHanabiScene("harbor-night", 1280, 800, 42, { conversationRect: full, motionRects: [full] });
    const [burst] = createNightFireworks("done", 1280, 800, 0, 42);
    const draw = (progress: number, terminal: boolean) => {
      const { ctx, dots, strokes, boxes } = record();
      const at = burst.launchMs + burst.duration * progress;
      paintNightFireworks(ctx, scene, at, [burst], terminal ? { color: "#171535", opacity: 0.1 } : undefined);
      expect(boxes).toEqual([]);
      return { dots, strokes };
    };
    const sky = draw(0.25, false), terminal = draw(0.25, true);
    expect(sky.strokes[0][2]).toBe(0.5);
    expect(terminal.strokes[0][2]).toBe(1);
    const late = draw(0.9, true).dots;
    expect(late.length).toBeGreaterThan(0);
    expect(late.length).toBeLessThan(burst.rays.length);
    expect(late.every(dot => dot[4] <= nightFireworkLight(burst, 0.9).alpha)).toBe(true);
    expect(draw(0.9, false).dots).toEqual(late.map(([x, y, w, h, alpha]) => [x, y, w, h, alpha / 2]));
  });

  it("covers neighbouring samples when a terminal is cropped at a fractional boundary", () => {
    const motionRects = [{ left: 22.75, top: 7.2, right: 980.5, bottom: 720.2 }];
    const scene = createHanabiScene("sakura-night", 1280, 800, 42, { motionRects });
    const { ctx, boxes } = record();
    softenReadingHighlights(ctx, scene, 1);
    expect(boxes).toEqual([[21, 6, 961, 716]]);
  });

  it("clips the summer highlights to the sea without filtering the full sky a second time", () => {
    const scene = createHanabiScene("summer-seaside", 1280, 800);
    const [burst] = createNightFireworks("done", 1280, 800, 0, 42, {}, "summer-seaside");
    const { ctx, glints } = record();
    paintNightFireworks(ctx, scene, burst.startedAt + burst.launchMs + burst.duration * 0.34, [burst]);
    expect(glints.length).toBeGreaterThan(1);
    expect(glints.every(([, y, , h]) => y >= scene.scenery!.horizon && h === scene.pixel)).toBe(true);
    expect(ctx.filter).toBeUndefined();
  });
});
