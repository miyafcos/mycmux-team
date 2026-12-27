// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ drawn: new Set<string>(), refresh: vi.fn(), bySession: {} as Record<string, { inFlight: boolean }> }));
vi.mock("../../src/components/terminal/terminalCache", () => ({ isTerminalParsingCurrentOutput: (id: string) => mocks.drawn.has(id) }));
vi.mock("../../src/stores/askQuestionStore", () => ({ ASK_QUESTION_POLL_MS: 2_000, refreshAskQuestionFromTail: mocks.refresh,
  useAskQuestionStore: { getState: () => ({ bySession: mocks.bySession }) } }));
import { watchAskQuestions } from "../../src/components/dashboard/askQuestionWatch";

let stop: (() => void) | undefined;
const read = () => mocks.refresh.mock.calls.map(([id]) => id as string);
beforeEach(() => { vi.useFakeTimers(); mocks.drawn.clear(); mocks.bySession = {}; mocks.refresh.mockReset().mockResolvedValue(undefined); });
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

describe("questions on terminals that are not drawn", () => {
  it("reads them at once and then in turn, and leaves a drawn terminal to its own scan", async () => {
    mocks.drawn.add("drawn");
    stop = watchAskQuestions(["covered", "drawn", "behind the dashboard"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(read()).toEqual(["covered", "behind the dashboard"]);
    // The conversation opens over the drawn one.
    mocks.drawn.clear();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read().slice(2)).toEqual(["covered", "drawn", "behind the dashboard"]);
  });

  it("leaves a question alone while its answer is being sent", async () => {
    mocks.bySession = { answering: { inFlight: true }, asking: { inFlight: false } };
    stop = watchAskQuestions(["answering", "asking"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read()).toEqual(["asking", "asking"]);
  });

  it("does not start a second round while a slow one is running, and reads no more once stopped", async () => {
    let finish!: () => void;
    mocks.refresh.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    stop = watchAskQuestions(["a", "b"], 500);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read()).toEqual(["a"]);
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read()).toEqual(["a"]);
  });
});
