import { describe, expect, it, vi } from "vitest";
import { createHanabiScene, sceneryHasWater } from "../../src/lib/hanabiScenery";
import { paintWatersideMotion, watersidePoint } from "../../src/lib/hanabiWaterside";
import { paintNightFireworks, paintWinterNight } from "../../src/lib/hanabiCanvas";
import { createNightFireworks } from "../../src/lib/hanabiScene";

const ids = ["harbor-dawn", "lantern-river", "firefly-marsh"] as const;
const full = { left: 0, top: 0, right: 1280, bottom: 800 };

function recorder() {
  const calls: number[][] = [];
  const ctx = {
    globalAlpha: 1,
    fillRect(x: number, y: number, w: number, h: number) {
      calls.push([x, y, w, h, this.globalAlpha]);
    },
    drawImage: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
  };
  return { calls, ctx: ctx as unknown as CanvasRenderingContext2D };
}

describe("local waterside motion", () => {
  it.each(ids)("keeps %s inside the banks with bounded speed and invisible returns", id => {
    for (const [w, h] of [[240, 150], [900, 1400], [1280, 800], [1600, 1000], [2560, 1440]]) {
      const scene = createHanabiScene(id, w, h);
      const flow = scene.scenery!.flow!;
      expect(flow.id).toBe(id);
      expect(flow.paths.length).toBeLessThanOrEqual(id === "harbor-dawn" ? 2 : id === "lantern-river" ? 12 : 30);
      if (w >= 1280) expect(flow.paths.length).toBe(id === "harbor-dawn" ? 2 : id === "lantern-river" ? 12 : 30);
      let fastest = 0, valid = true;
      for (const path of flow.paths) {
        for (let i = 0; i < 600; i++) {
          const a = watersidePoint(id, path, i * 0.1);
          const b = watersidePoint(id, path, (i + 1) * 0.1);
          valid &&= a.alpha >= 0 && a.alpha <= 1 && Number.isFinite(a.x + a.y);
          if (id !== "firefly-marsh") {
            const half = path.size * (id === "harbor-dawn" ? 7 : 4);
            valid &&= sceneryHasWater(scene.scenery!, a.x - half, a.y) && sceneryHasWater(scene.scenery!, a.x + half, a.y);
          }
          const length = Math.hypot(path.dx, path.dy);
          const cycle = (t: number) => Math.floor(path.phase + t * path.speed / length);
          if (id !== "firefly-marsh" && cycle(i * 0.1) !== cycle((i + 1) * 0.1)) {
            valid &&= a.alpha < 0.2 && b.alpha < 0.2;
          } else fastest = Math.max(fastest, Math.hypot(a.x - b.x, a.y - b.y) * 10);
        }
      }
      expect(valid).toBe(true);
      expect(fastest).toBeLessThan(36);
    }
  });
  it("keeps the original harbor, separates boat headings and spreads the lanterns downstream", () => {
    const night = createHanabiScene("harbor-night", 1280, 800).scenery!;
    expect(night.boats).toHaveLength(3);
    expect(night.flow).toBeUndefined();
    const dawn = createHanabiScene("harbor-dawn", 1280, 800).scenery!;
    expect(dawn.heroes[1].kind).toBe("lighthouse");
    expect(dawn.flow!.paths.map(p => Math.sign(p.dx))).toEqual([-1, 1]);
    const lamps = createHanabiScene("lantern-river", 1280, 800).scenery!.flow!.paths;
    expect([...new Set(lamps.map(p => p.speed))]).toEqual([12, 13.5, 15, 16.5]);
    for (const a of lamps) {
      const period = Math.hypot(a.dx, a.dy) / a.speed;
      const far = watersidePoint("lantern-river", { ...a, phase: 0.1 }, 0);
      const near = watersidePoint("lantern-river", { ...a, phase: 0.1 }, period * 0.8);
      expect(near.y - far.y).toBeGreaterThan(100);
      expect(near.size).toBeGreaterThan(far.size!);
      for (const b of lamps) {
        if (a === b || a.x !== b.x) continue;
        const gap = Math.abs(a.phase - b.phase);
        expect(Math.min(gap, 1 - gap)).toBeGreaterThanOrEqual(0.19);
      }
    }
  });
  it("keeps the same firefly light across message and composer edges with or without measured regions", () => {
    const scene = createHanabiScene("firefly-marsh", 1280, 800);
    const flow = scene.scenery!.flow!;
    const rect = { left: 300, right: 600, top: 400, bottom: 700 };
    const other = { left: 700, right: 1000, top: 500, bottom: 760 };
    const path = { ...flow.paths[0], y: 622, dx: 0, dy: 0 };
    scene.layout.conversationRect = rect;
    scene.layout.inputRect = other;
    for (const regions of [undefined, [rect, other]]) {
      scene.layout.motionRects = regions;
      for (const x of [242, 256, 270, 300, 450, 730]) {
        const { ctx, calls } = recorder();
        paintWatersideMotion(ctx, scene, { ...flow, paths: [{ ...path, x }] }, 1000);
        expect(calls.at(-1)?.[4]).toBe(watersidePoint(flow.id, path, 1).alpha);
      }
    }
  });
  it.each(ids)("moves %s at the same speed and brightness under a full terminal", id => {
    const scene = createHanabiScene(id, 1280, 800);
    const flow = scene.scenery!.flow!;
    const draw = (at: number) => {
      const { calls, ctx } = recorder();
      paintWatersideMotion(ctx, scene, flow, at);
      expect(ctx.globalAlpha).toBe(1);
      return calls;
    };
    const start = draw(0), later = draw(7850);
    expect(start).not.toEqual(later);
    expect(start.some(call => call[4] > 0.2)).toBe(true);
    scene.layout.motionRects = [full];
    expect(draw(0)).toEqual(start);
    expect(draw(7850)).toEqual(later);
  });
  it.each(ids)("prefers open sky in %s but paints the full launch through overlapping text and terminals", id => {
    const right = { ...full, left: 485 };
    const layout = { sidebarWidth: 100, motionRects: [right] };
    const scene = createHanabiScene(id, 1280, 800, undefined, layout);
    const [done] = createNightFireworks("done", 1280, 800, 0, 42, scene.layout, id);
    expect(done.x - done.radius).toBeGreaterThanOrEqual(100);
    expect(done.x + done.radius + 10).toBeLessThanOrEqual(right.left);
    const [covered] = createNightFireworks("done", 1280, 800, 0, 42, { motionRects: [full] }, id);
    expect(covered).toEqual(createNightFireworks("done", 1280, 800, 0, 42, {}, id)[0]);
    const strokes: string[] = [];
    const ctx = {
      fillStyle: "", globalAlpha: 1, beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
      save: vi.fn(), restore: vi.fn(), fillRect() { strokes.push(this.fillStyle); },
    };
    scene.layout.motionRects = [right, { ...right, top: 220 }];
    const canvas = ctx as unknown as CanvasRenderingContext2D;
    paintNightFireworks(canvas, scene, 300, [covered]);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.rect).not.toHaveBeenCalled();
    expect(strokes).toHaveLength(11);
    const sky = [...strokes];
    strokes.length = 0;
    paintNightFireworks(canvas, scene, 300, [covered], { opacity: 0, color: "#131a20" });
    expect(strokes).toEqual(sky);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(Math.max(...strokes.flatMap(color => color.match(/\d+/g)!.map(Number)))).toBeGreaterThan(100);
  });
  it.each(ids)("freezes %s and omits the meteor even at 24.4 seconds", id => {
    const scene = createHanabiScene(id, 1280, 800);
    const at = (ms: number, reduced: boolean) => {
      const { ctx, calls } = recorder();
      paintWinterNight(ctx, scene, ms, {} as HTMLCanvasElement, [], reduced);
      expect(ctx.stroke).not.toHaveBeenCalled();
      return calls;
    };
    expect(at(24400, true)).toEqual(at(0, true));
    expect(at(24400, false)).not.toEqual(at(0, true));
  });
});
