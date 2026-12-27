import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  handler: null as null | ((event: { payload: unknown }) => void),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/event")>(),
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.handler = handler;
    return () => {};
  }),
}));

const load = () => import("../../src/lib/humanSent");
const calls = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command);

describe("what the user has written to", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    mocks.handler = null;
    mocks.invoke.mockReset().mockImplementation(async (command: string) =>
      command === "human_sent_snapshot" ? { since: 1_000, sent: { "old-talk": 2_000 } } : undefined);
  });

  it("answers from the record and tells listeners when it arrives", async () => {
    const humanSent = await load();
    const changed = vi.fn();
    humanSent.onHumanSentChanged(changed);
    expect(humanSent.hasHumanSent("old-talk")).toBe(false);
    await humanSent.loadHumanSent();
    expect(humanSent.hasHumanSent("old-talk")).toBe(true);
    expect(humanSent.hasHumanSent(null)).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("counts a send at once, for the tab and its conversation", async () => {
    const humanSent = await load();
    await humanSent.loadHumanSent();
    const changed = vi.fn();
    humanSent.onHumanSentChanged(changed);
    humanSent.noteHumanSent("tab", "talk");
    expect([humanSent.hasHumanSent("tab"), humanSent.hasHumanSent("talk")]).toEqual([true, true]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(calls("human_sent_note")).toEqual([["human_sent_note", { ids: ["tab", "talk"] }]]);
  });

  it("does not send every key to the backend", async () => {
    vi.useFakeTimers({ now: 10_000_000 });
    const humanSent = await load();
    humanSent.noteHumanSent("tab", null);
    vi.advanceTimersByTime(59_999);
    humanSent.noteHumanSent("tab", null);
    expect(calls("human_sent_note")).toHaveLength(1);
    // A conversation id that shows up later is news.
    humanSent.noteHumanSent("tab", "talk");
    expect(calls("human_sent_note")).toHaveLength(2);
  });

  it("keeps the mark when the backend cannot be reached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.invoke.mockReset().mockRejectedValue(new Error("gone"));
    const humanSent = await load();
    humanSent.noteHumanSent("tab", "talk");
    await humanSent.loadHumanSent();
    expect(humanSent.hasHumanSent("talk")).toBe(true);
    expect(humanSent.humanSentAnswer(["other"], 5_000)).toBe("unknown");
  });

  it("follows what other windows and the backend record or drop", async () => {
    const humanSent = await load();
    await humanSent.loadHumanSent();
    mocks.handler!({ payload: { sent: { elsewhere: 3_000 }, removed: ["old-talk"] } });
    expect(humanSent.hasHumanSent("elsewhere")).toBe(true);
    expect(humanSent.hasHumanSent("old-talk")).toBe(false);
    humanSent.forgetHumanSent(["elsewhere"]);
    expect(humanSent.hasHumanSent("elsewhere")).toBe(false);
    expect(calls("human_sent_forget")).toEqual([["human_sent_forget", { ids: ["elsewhere"] }]]);
  });

  it("cannot tell about a child that is older than the record", async () => {
    const humanSent = await load();
    expect(humanSent.humanSentAnswer(["tab"], 5_000)).toBe("unknown");
    await humanSent.loadHumanSent();
    expect(humanSent.humanSentAnswer(["tab", "new-talk"], 5_000)).toBe("not_sent");
    expect(humanSent.humanSentAnswer(["tab", "old-talk"], 500)).toBe("sent");
    expect(humanSent.humanSentAnswer(["tab"], 999)).toBe("unknown");
    expect(humanSent.humanSentAnswer(["tab"], null)).toBe("unknown");
  });
});
