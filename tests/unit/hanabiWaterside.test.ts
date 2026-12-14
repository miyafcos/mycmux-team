import { describe, expect, it, vi } from "vitest";
import { createHanabiScene, sceneryHasWater } from "../../src/lib/hanabiScenery";
import { motionClearance, paintWatersideMotion, routeCovered, watersidePoint } from "../../src/lib/hanabiWaterside";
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
  it("fades over 28px before the 10px quiet margin and respects every region", () => {
    const rect = { left: 300, right: 600, top: 400, bottom: 700 };
    const other = { left: 700, right: 1000, top: 500, bottom: 760 };
    for (const layout of [{ conversationRect: rect, inputRect: other }, { motionRects: [rect, other] }]) {
      expect([242, 256, 270, 271].map(x => motionClearance(layout, x, 460, 20, 20))).toEqual([1, 0.5, 0, 0]);
      expect(motionClearance(layout, 730, 622, 20, 20)).toBe(0);
    }
  });
  it.each(ids)("never moves ink under a full terminal in %s and resumes in open space", id => {
    const scene = createHanabiScene(id, 1280, 800, undefined, { motionRects: [full] });
    const flow = scene.scenery!.flow!;
    expect(flow.paths.some(p => routeCovered(id, p, full))).toBe(true);
    const draw = (at: number) => {
      const { calls, ctx } = recorder();
      paintWatersideMotion(ctx, scene, flow, at);
      expect(ctx.globalAlpha).toBe(1);
      return calls;
    };
    expect(draw(0)).toEqual(draw(7850));
    expect(draw(0).every(call => call[4] <= 0.2)).toBe(true);
    scene.layout.motionRects = [];
    expect(draw(0)).not.toEqual(draw(7850));
  });
  it.each(ids)("uses open sky for the completion cue in %s and preserves a covered terminal cue", id => {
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
    expect(ctx.clip.mock.calls).toEqual([["evenodd"], ["evenodd"]]);
    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
    expect(ctx.rect).toHaveBeenCalledWith(475, -10, 815, 820);
    expect(strokes).toHaveLength(11);
    strokes.length = 0;
    paintNightFireworks(canvas, scene, 300, [covered], { opacity: 0.25, color: "#131a20" });
    expect(ctx.clip).toHaveBeenCalledTimes(2);
    const values = strokes.flatMap(color => color.match(/\d+/g)!.map(Number));
    expect(Math.max(...values)).toBeGreaterThan(0);
    expect(Math.max(...values)).toBeLessThanOrEqual(13);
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
