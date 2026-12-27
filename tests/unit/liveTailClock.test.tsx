// @vitest-environment jsdom
import { applicationIntervals } from "./fixtures/applicationIntervals";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LiveTailList } from "../../src/components/layout/LiveTailList";
import { __resetPtyReadGenerationsForTests } from "../../src/lib/ptyReadGeneration";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { LIVE_TAIL_TEST_NOW as now, liveTailFixtureScene, setLiveTailSeat } from "../fixtures/liveTailList";
import { sampleSeat } from "../helpers/sampleSeat";

// The screen's own reading (the fixture's kind) words nothing: each popup says what its seat says.
const ago = (ms: number) => now - ms;
const oneWork = { count: 1, shown: 1, kinds: [] };
it.each([
  { kind: "progress", seat: sampleSeat("working", { turn_started_at: ago(59_000) }), before: "作業中 · 0分", after: "作業中 · 1分" },
  { kind: "cmd", seat: sampleSeat("background", { work: oneWork, turn_ended_at: ago(59_000) }),
    before: "実行中の処理 1 件 · 返答 0分前", after: "実行中の処理 1 件 · 返答 1分前" },
  { kind: "frozen", seat: sampleSeat("working", { turn_started_at: ago(180_000) }), before: "作業中 · 3分", after: "作業中 · 3分" },
  { kind: "stale", seat: sampleSeat("background", { work: oneWork, turn_ended_at: ago(180_000) }),
    before: "実行中の処理 1 件 · 返答 3分前", after: "実行中の処理 1 件 · 返答 3分前" },
  { kind: "alive", seat: sampleSeat("cut", { since: ago(3_599_000) }), before: "途中で停止 · 59分前", after: "途中で停止 · 1時間前" },
  { kind: "idle", seat: sampleSeat("ended", { turn_ended_at: ago(3_599_000) }), before: "返答終了 · 59分前", after: "返答終了 · 1時間前" },
] as const)("ticks the open popup of a $kind screen every second with a stable badge and row", async ({ kind, seat, before, after }) => {
  const previousZone = process.env.TZ;
  const scene = liveTailFixtureScene([kind]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers(); vi.setSystemTime(now);
  const intervalSpy = vi.spyOn(globalThis, "setInterval"), clearSpy = vi.spyOn(globalThis, "clearInterval");
  __resetPtyReadGenerationsForTests(); useSessionAttentionStore.getState().resetForTests();
  setLiveTailSeat("sample-session-0", seat);
  try {
    process.env.TZ = "Asia/Tokyo";
    await act(async () => root.render(<LiveTailList {...scene} />));
    const toggle = host.querySelector<HTMLButtonElement>(".live-tail-idle");
    if (toggle) await act(async () => toggle.click());
    const row = host.querySelector<HTMLButtonElement>(".live-tail-row")!;
    await act(async () => row.focus());
    const popup = () => document.querySelector('[role="tooltip"]');
    const text = () => popup()?.querySelector(".live-tail-fact")?.textContent;
    const rowBefore = row.innerHTML;
    expect(text()).toBe(before);
    const applicationTimers = applicationIntervals(intervalSpy);
    expect(applicationTimers.map(item => item.args)).toEqual([[expect.any(Function), 1_000]]);
    const popupInterval = applicationTimers[0].handle;
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(text()).toBe(before);
    process.env.TZ = "America/New_York";
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(text()).toBe(after); expect(row.innerHTML).toBe(rowBefore);
    expect(popup()?.querySelector(".live-tail-evidence")).toBeNull();
    await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(popup()).toBeNull(); expect(clearSpy).toHaveBeenCalledWith(popupInterval);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await act(async () => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(text()).not.toBe(before); expect(intervalSpy).toHaveBeenCalledTimes(2);
    expect(intervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 1_000);
    if (kind === "frozen") expect(text()).toBe("作業中 · 4分");
    if (kind === "stale") expect(text()).toBe("実行中の処理 1 件 · 返答 4分前");
  } finally {
    await act(async () => root.unmount()); host.remove(); useSessionAttentionStore.getState().resetForTests();
    __resetPtyReadGenerationsForTests(); vi.restoreAllMocks(); vi.useRealTimers();
    if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone;
  }
});
