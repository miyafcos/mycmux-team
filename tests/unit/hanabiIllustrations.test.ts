// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { HANABI_SCENES, ILLUSTRATIONS, normalizeHanabiSceneId, usesReadingRegions } from "../../src/lib/hanabiScenes";
import * as available from "../../src/lib/hanabiIllustrations";
import { watchArtPalette, type Pen } from "../../src/lib/hanabiArtwork";
import { createHanabiScene, scenerySkyColor } from "../../src/lib/hanabiScenery";
import { paintNightFireworks, paintNightStill, paintWinterNight, softenReadingHighlights } from "../../src/lib/hanabiCanvas";
import { createNightFireworks } from "../../src/lib/hanabiScene";
import { normalizeThemeBackground } from "../../src/lib/themeBackgrounds";

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

function painter() {
  const calls: unknown[][] = [];
  const pen: Record<string, unknown> = { globalAlpha: 1 };
  for (const name of ["beginPath", "closePath", "ellipse", "stroke", "fill", "fillRect", "drawImage",
    "translate", "rotate", "scale", "clip", "save", "restore", "rect", "moveTo", "lineTo", "arc",
    "quadraticCurveTo", "bezierCurveTo"]) {
    pen[name] = (...args: unknown[]) => {
      if (args.some(value => typeof value === "number" && !Number.isFinite(value))) throw new Error(name);
      calls.push([name, pen.globalAlpha, ...args.filter(a => typeof a !== "object")]);
    };
  }
  pen.createLinearGradient = pen.createRadialGradient = () => ({ addColorStop() {} });
  return { ctx: pen as unknown as Pen, calls };
}

describe("independently registered illustrations", () => {
  it("derives IDs, display names and persisted choices from the same entries", () => {
    const ids = HANABI_SCENES.map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(HANABI_SCENES.map(item => item.label)).size).toBe(ids.length);
    expect(ids.slice(8)).toEqual(ILLUSTRATIONS.map(item => item.id));
    expect(ids.slice(0, 5).every(id => !usesReadingRegions(id))).toBe(true);
    expect(ids.slice(5).every(usesReadingRegions)).toBe(true);
    for (const item of Object.values(available)) {
      const active = HANABI_SCENES.some(entry => entry.id === item.id && entry.label === item.label);
      expect(normalizeHanabiSceneId(item.id)).toBe(active ? item.id : "winter-night");
    }
    expect(normalizeThemeBackground({ mode: "scene", sceneId: "unregistered", completionFireworks: false,
      terminalOpacity: 0.43 })).toMatchObject({ mode: "scene", sceneId: "winter-night", completionFireworks: false,
      terminalOpacity: 0.43 });
  });
  it.each(ILLUSTRATIONS)("animates $label on one clock with or without a full terminal", design => {
    const offscreen = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => painter().ctx);
    const still = document.createElement("canvas");
    const scene = createHanabiScene(design.id, 1280, 800);
    const render = (ms: number, reduced = false) => {
      const { ctx, calls } = painter();
      paintWinterNight(ctx, scene, ms, still, [], reduced);
      return calls;
    };
    expect(scene.scenery?.illustration).toBe(design);
    expect(scene.snow).toHaveLength(0);
    expect(render(0)).not.toEqual(render(3500));
    const layers = offscreen.mock.calls.length;
    expect(render(24400, true)).toEqual(render(0));
    expect(render(7100)).toEqual(render(7100));
    expect(offscreen).toHaveBeenCalledTimes(layers);
    const start = render(0), later = render(9450);
    expect(start).not.toEqual(later);
    scene.layout.motionRects = [{ left: 0, top: 0, right: 1280, bottom: 800 }];
    expect(render(0)).toEqual(start);
    expect(render(9450)).toEqual(later);
    expect(render(9450, true)).toEqual(start);
    expect(offscreen).toHaveBeenCalledTimes(layers);
  });
  it.each(ILLUSTRATIONS)("gives $label a brighter light sky without changing the scene", design => {
    const scene = createHanabiScene(design.id, 1440, 900);
    const sky = (light: boolean) => {
      scene.layout.lightSky = light;
      const { ctx } = painter();
      const stops: string[] = [];
      const gradient = { addColorStop: (_offset: number, color: string) => stops.push(color) };
      vi.spyOn(ctx, "createLinearGradient").mockReturnValueOnce(gradient);
      paintNightStill(ctx, scene);
      return stops;
    };
    const dark = sky(false), light = sky(true);
    expect(dark).toEqual(sky(false));
    for (const stop of [0, 1]) {
      const rgb = scenerySkyColor(design.id, stop, true);
      expect(light[stop]).toBe(`rgb(${rgb.join(",")})`);
      expect(rgb.reduce((a, b) => a + b)).toBeGreaterThan(scenerySkyColor(design.id, stop).reduce((a, b) => a + b));
    }
  });
  it.each(ILLUSTRATIONS)("keeps the moving subjects of $label inside portrait, wide and sidebar layouts", design => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => painter().ctx);
    for (const [w, h, sidebarWidth] of [[820, 1120, 0], [820, 1120, 280], [1440, 900, 324], [2560, 820, 0]]) {
      const scene = createHanabiScene(design.id, w, h, 42, { sidebarWidth });
      for (const t of [0, 3.5, 7, 12, 19, 37, 61, 108]) {
        const { ctx, calls } = painter();
        design.motion(ctx, scene, scene.scenery!, t);
        if (design.landmark === "planet") {
          const moons = calls.filter(c => c[0] === "arc");
          expect(moons.length).toBeGreaterThan(2);
          for (const [, , x, y, r] of moons as [string, number, number, number, number][]) {
            expect(x - r >= sidebarWidth && x + r <= w && y - r >= 0 && y + r <= h).toBe(true);
          }
        } else if (design.landmark === "coral") {
          // Each swimmer translates to its centre before the bell and threads
          // tilt together. Check the full image, including the transparent rim.
          const centers = calls.filter(c => c[0] === "translate");
          const bells = calls.filter(c => c[0] === "drawImage");
          expect(centers).toHaveLength(4);
          expect(bells).toHaveLength(4);
          for (const [i, [, , x]] of centers.entries()) {
            const extent = Number(bells[i][4]) / 2 + Number(bells[i][5]) * 0.09;
            expect(Number(x) - extent).toBeGreaterThan(sidebarWidth);
            expect(Number(x) + extent).toBeLessThan(w);
          }
        } else {
          // Balloons draw in workspace coordinates; clouds use local origins.
          const balloons = calls.filter(c => c[0] === "drawImage" && Number(c[2]) > 0);
          expect(balloons).toHaveLength(3);
          for (const [, , x, , width] of balloons) {
            expect(Number(x)).toBeGreaterThan(sidebarWidth);
            expect(Number(x) + Number(width)).toBeLessThan(w);
          }
        }
      }
    }
  });
  it("keeps both foreground jellyfish visible beside a portrait reading area", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => painter().ctx);
    const text = { left: 124, right: 676, top: 220, bottom: 650 };
    const scene = createHanabiScene("jellyfish-sea", 820, 1120, 42, { conversationRect: text, motionRects: [text] });
    for (let t = 0; t < 24; t++) {
      const { ctx, calls } = painter();
      available.jellyfishSea.motion(ctx, scene, scene.scenery!, t);
      const bells = calls.filter(c => c[0] === "translate" && Number(c[1]) > 0);
      const beside = bells.filter(c => Number(c[3]) > text.top && Number(c[3]) < text.bottom);
      expect(beside.some(c => Number(c[2]) < text.left)).toBe(true);
      expect(beside.some(c => Number(c[2]) > text.right)).toBe(true);
    }
  });
  it("waits for the trailing bird to leave the window before wrapping the flock", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => painter().ctx);
    const scene = createHanabiScene("paper-sky", 820, 600);
    // Follow the leftmost wing during the first crossing. It must reach the
    // far edge, then re-enter from the left after a gap outside the viewport.
    const wings = (t: number) => {
      const { ctx, calls } = painter();
      available.paperSky.motion(ctx, scene, scene.scenery!, t);
      return calls.filter(c => c[0] === "quadraticCurveTo").map(c => Number(c[4]));
    };
    const crossing = Array.from({ length: 161 }, (_, i) => wings(i / 4));
    const gap = crossing.findIndex(points => !points.length);
    expect(gap).toBeGreaterThan(0);
    expect(Math.min(...crossing[gap - 1])).toBeGreaterThanOrEqual(scene.width);
    const reentry = crossing.slice(gap).find(points => points.length);
    expect(reentry).toBeDefined();
    expect(Math.max(...reentry!)).toBeLessThan(scene.width * 0.1);
  });
  it("keeps the windmill turning and both clouds drifting behind separate text panels", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => painter().ctx);
    const design = available.paperSky;
    const scene = createHanabiScene(design.id, 1440, 900);
    const layers = (t: number) => {
      const { ctx, calls } = painter();
      design.motion(ctx, scene, scene.scenery!, t);
      return {
        clouds: calls.filter(c => c[0] === "translate").slice(0, 2).map(c => c[2]),
        sails: calls.find(c => c[0] === "rotate")?.[2],
      };
    };
    const initial = layers(0), later = layers(6);
    expect(later.sails).not.toBe(initial.sails);
    expect(later.clouds[0]).not.toBe(initial.clouds[0]);
    expect(later.clouds[1]).not.toBe(initial.clouds[1]);
    scene.layout.motionRects = [
      { left: 0, top: 0, right: 1440, bottom: 150 },
      { left: 950, top: 590, right: 1210, bottom: 800 },
    ];
    expect(layers(0)).toEqual(initial);
    expect(layers(6)).toEqual(later);
  });
  it.each(ILLUSTRATIONS)("has finite still geometry on very small or narrow $label surfaces", ({ id }) => {
    for (const [width, height] of [[1, 1], [240, 150], [450, 900], [1440, 520]]) {
      const scene = createHanabiScene(id, width, height, 123, { sidebarWidth: 280 });
      const { ctx, calls } = painter();
      paintNightStill(ctx, scene);
      expect(calls.length).toBeGreaterThan(100);
      expect(calls.filter(c => c[0] === "save")).toHaveLength(calls.filter(c => c[0] === "restore").length);
    }
  });
  it.each(ILLUSTRATIONS)("lights $label through overlapping terminal and text regions in a single sky pass", ({ id }) => {
    const scene = createHanabiScene(id, 1280, 800);
    const { ctx, calls } = painter();
    const fire = createNightFireworks("done", 1280, 800, 0, 34, {}, id);
    scene.layout.motionRects = [
      { left: 40, top: 40, right: 1200, bottom: 800 },
      { left: 330, top: 685, right: 800, bottom: 775 },
    ];
    paintNightFireworks(ctx, scene, 340, []);
    expect(calls).toHaveLength(0);
    paintNightFireworks(ctx, scene, 340, fire);
    expect(calls.filter(c => c[0] === "clip" || c[0] === "rect")).toEqual([]);
    expect(calls.filter(c => c[0] === "fillRect")).toHaveLength(11);
    expect(ctx.globalCompositeOperation).toBe("source-over");
    expect(ctx.globalAlpha).toBe(1);
  });
  it("softens highlights once across overlapping ink without changing light themes or empty sky", () => {
    const scene = createHanabiScene("lantern-river", 1280, 800);
    const { ctx, calls } = painter();
    softenReadingHighlights(ctx, scene);
    scene.layout.motionRects = [{ left: 0.5, top: 16.5, right: 448, bottom: 751.5 },
      { left: 255, top: 692, right: 620.5, bottom: 800 }];
    scene.layout.lightSky = true;
    softenReadingHighlights(ctx, scene);
    expect(calls).toEqual([]);
    scene.layout.lightSky = false;
    softenReadingHighlights(ctx, scene);
    expect(calls.map(c => c[0])).toEqual(["save", "beginPath", "rect", "rect", "fill", "restore"]);
    expect(calls.filter(c => c[0] === "rect").map(c => c.slice(2))).toEqual([[0, 16, 448, 736], [255, 692, 366, 108]]);
    expect(ctx.globalCompositeOperation).toBe("darken");
    expect(calls.find(c => c[0] === "fill")?.[1]).toBe(0.8);
  });
  it("repaints a theme-sensitive sky only when the resolved palette changes and detaches on unmount", async () => {
    const root = document.createElement("div"), canvas = document.createElement("canvas");
    document.body.append(root); root.append(canvas); root.dataset.cmuxThemedRoot = "true";
    root.style.colorScheme = "dark";
    const update = vi.fn(), release = watchArtPalette(canvas, update);
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    root.dataset.cmuxTheme = "other-dark";
    await settle();
    expect(update.mock.calls).toEqual([[false]]);
    root.style.colorScheme = "light";
    await settle();
    expect(update.mock.calls).toEqual([[false], [true]]);
    release?.();
    root.style.colorScheme = "dark";
    await settle();
    expect(update).toHaveBeenCalledTimes(2);
    for (const design of ILLUSTRATIONS) {
      const sky = scenerySkyColor(design.id, 0, true);
      expect(sky).toEqual(design.lightSky.slice(0, 3));
    }
  });
});
