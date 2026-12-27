import { afterEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke }));
import { makeSessionId } from "../../src/lib/constants";
import { reportHeadlessPromptMismatch, reportTerminalDiagnostic, terminalDiagnosticPayload, TERMINAL_DIAGNOSTIC_WINDOW_MS } from "../../src/lib/terminalDiagnostics";
import { watchTerminalQueue } from "../../src/lib/terminalRecoveryDiagnostics";

afterEach(() => { vi.useRealTimers(); invoke.mockClear(); });
it("diagnostics_twoCausesInOneWindowStayAttributable", () => {
  vi.useFakeTimers();
  for (let i = 0; i < 60; i++) {
    for (const [reason, result] of [["paint", "failed"], ["channel", "end"]] as const) {
      reportTerminalDiagnostic("recovery", "start", "abcd1234", {}, { reused: Number(reason === "paint") }, { reason });
      reportTerminalDiagnostic("recovery", result, "abcd1234", {}, { reused: Number(reason === "paint") }, { reason });
    }
  }
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  const rows = invoke.mock.calls.map(([, args]) => args.diagnostic);
  expect(rows.slice(0, -1).map(row => [row.reason, row.event])).toEqual([
    ["paint", "start"], ["paint", "failed"], ["channel", "start"], ["channel", "end"],
  ]);
  expect(rows.at(-1)).toMatchObject({ event: "coalesced", numbers: {
    count_paint_start: 59, count_paint_failed: 59, count_channel_start: 59, count_channel_end: 59,
  } });
});

it("sends one anonymous count for hidden prompt mismatches per diagnostic window", () => {
  vi.useFakeTimers();
  reportHeadlessPromptMismatch();
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS - 1);
  reportHeadlessPromptMismatch();
  expect(invoke).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(invoke.mock.calls).toEqual([["report_renderer_heartbeat", { diagnostic: {
    kind: "renderer", event: "coalesced", session: "unknown",
    numbers: { coalesced: 2, count_headless_prompt_mismatch: 2 },
    requested: "unknown", actual: "unknown", reason: undefined, exception: "none",
  } }]]);
  reportHeadlessPromptMismatch();
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.lastCall?.[1].diagnostic.numbers).toEqual({ coalesced: 1, count_headless_prompt_mismatch: 1 });
});

it("diagnostic lines only accept bounded numbers, fixed enums and short IDs", () => {
  const sample = "synthetic title /example/private OSC-value";
  const row = terminalDiagnosticPayload("progress", "stall", sample, { attempt: 2, budget: NaN, [sample]: 42 },
    { actual: sample as "dom", exception: sample as "error", reason: sample as "paint" });
  expect(JSON.stringify(row)).not.toContain(sample);
  expect(row.numbers).toEqual({ attempt: 2 });
  expect(terminalDiagnosticPayload("progress", "stall", "abcdef12-1234", {}).session).toBe("abcdef12");
  const tabA = makeSessionId("aabbccdd-0000", "11110000-1111-4222-8333-444455556666-00000001-8888-4999-8aaa-bbbbbbbbbbbb");
  const tabB = makeSessionId("aabbccdd-0000", "11110000-1111-4222-8333-444455556666-00000002-8888-4999-8aaa-bbbbbbbbbbbb");
  const key = (id: string) => terminalDiagnosticPayload("progress", "stall", id, {}).session;
  expect(key(tabA)).toMatch(/^[a-f0-9]{8}$/);
  expect(key(tabB)).toMatch(/^[a-f0-9]{8}$/);
  expect(key(tabA)).not.toBe(key(tabB));
  expect(key("pty-/private/file/00000001-8888-4999-8aaa-bbbbbbbbbbbb")).toBe("unknown");
});

it("keeps the channel series and allows only fixed stall labels and numeric recovery details", () => {
  const privateText = "example input and /private/folder";
  for (const stall of ["channel", "write"] as const) {
    const numbers = { resync_pending: 1, resync_failures: 6, suppressed_ms: 59999 };
    const row = terminalDiagnosticPayload("progress", "stall", privateText,
      { ...numbers, [privateText]: 42 }, { reason: "channel", stall });
    expect(row).toMatchObject({ reason: "channel", stall, numbers });
    expect(JSON.stringify(row)).not.toContain(privateText);
  }
  const row = terminalDiagnosticPayload("progress", "stall", privateText,
    { resync_failures: -1, suppressed_ms: Infinity }, { stall: privateText as "channel" });
  expect(row.numbers).toEqual({});
  expect(JSON.stringify(row)).not.toContain(privateText);
  expect(terminalDiagnosticPayload("recovery", "end", "", { no_new_output: 1 }).numbers).toEqual({ no_new_output: 1 });
});

it("samples the terminal queue at recovery and requests heap observations after 10 and 30 seconds", async () => {
  vi.useFakeTimers();
  const session = "d0123456";
  const term = {};
  const stop = watchTerminalQueue(session, () => ({ term: 1, bytes: 4096, batches: 2 }));
  try {
    reportTerminalDiagnostic("progress", "stall", session, term, {}, { reason: "channel" });
    reportTerminalDiagnostic("recovery", "start", session, term, {}, { reason: "channel" });
    const [stall, start] = invoke.mock.calls.map(([, args]) => args.diagnostic);
    expect(stall.freeze).toMatchObject({ sessionId: session, queues: [{ term: 1, bytes: 4096, batches: 2 }] });
    expect(start.recoveryId).toEqual(expect.any(String));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke.mock.lastCall?.[1]).toMatchObject({
      heapSample: { recoveryId: start.recoveryId, delayMs: 10_000, elapsedMs: 10_000 },
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(invoke.mock.lastCall?.[1]).toMatchObject({
      heapSample: { recoveryId: start.recoveryId, delayMs: 30_000, elapsedMs: 30_000 },
    });
  } finally {
    stop();
  }
});

it("heartbeat counts live parse tickets until both accepted and cancelled callbacks end", async () => {
  const { beginTerminalBufferWrite, liveTerms, terminalHeartbeatCounts } =
    await import("../../src/components/terminal/terminalCache");
  const { ptyReadGeneration } = await import("../../src/lib/ptyReadGeneration");
  const term = {} as import("@xterm/xterm").Terminal;
  const gen = ptyReadGeneration("sample");
  liveTerms.set("sample", term);
  try {
    const a = beginTerminalBufferWrite("sample", term, gen);
    const b = beginTerminalBufferWrite("sample", term, gen);
    expect(terminalHeartbeatCounts().pendingTickets).toBe(2);
    a(false);
    expect(terminalHeartbeatCounts().pendingTickets).toBe(1);
    b(true);
    expect(terminalHeartbeatCounts().pendingTickets).toBe(0);
  } finally { liveTerms.delete("sample"); }
});

it("diagnostic detail stays bounded while every overflow reason/result is counted", () => {
  vi.useFakeTimers();
  const id = "c0ffee21";
  const term = {};
  let events = 0;
  for (let n = 0; n < 3; n++) {
    for (const event of ["context-loss", "budget-evict", "dispose-result", "retry", "exhausted", "fallback-ready"] as const) {
      reportTerminalDiagnostic("renderer", event, id, term); events++;
    }
    for (const reason of ["paint", "channel"] as const) {
      for (const outcome of ["start", "end", "failed", "aborted"] as const) {
        reportTerminalDiagnostic("recovery", outcome, id, term, {}, { reason }); events++;
      }
    }
    reportTerminalDiagnostic("renderer", "dispose-result", id, term, { dispose_ok: 0 }); events++;
    reportTerminalDiagnostic("progress", "stall", id, term, {}, { reason: "channel" }); events++;
    reportTerminalDiagnostic("progress", "stall", id, term, {}, { reason: "paint" }); events++;
  }
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  const rows = invoke.mock.calls.map(([, args]) => args.diagnostic);
  expect(rows.length).toBeLessThanOrEqual(17);
  const summary = rows.at(-1);
  expect(summary.numbers.coalesced + rows.length - 1).toBe(events);
  expect(summary.numbers.count_paint_stall).toBe(3);
});

it("evicts and reports the oldest diagnostic window at the per-WebView cap", async () => {
  vi.useFakeTimers();
  const term = {};
  const id = (index: number) => (0xfa000000 + index).toString(16);
  for (let index = 0; index < 64; index++) {
    reportTerminalDiagnostic("renderer", "retry", id(index), term);
  }
  await Promise.resolve();
  reportTerminalDiagnostic("renderer", "retry", id(64), term);
  const rows = invoke.mock.calls.map(([, args]) => args.diagnostic);
  expect(rows.filter(row => row.numbers.count_window_evicted === 1)).toEqual([
    expect.objectContaining({ session: id(0), event: "coalesced" }),
  ]);
  invoke.mockClear();
  reportTerminalDiagnostic("renderer", "retry", id(64), term);
  expect(invoke).not.toHaveBeenCalled();
  reportTerminalDiagnostic("renderer", "retry", id(0), term);
  expect(invoke.mock.calls.map(([, args]) => [args.diagnostic.session, args.diagnostic.event]))
    .toEqual([[id(1), "coalesced"], [id(0), "retry"]]);
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
});

it("keeps distinct WebGL exception classifications while coalescing repeats", () => {
  vi.useFakeTimers();
  for (const exception of ["type-error", "range-error", "type-error"] as const) {
    reportTerminalDiagnostic("renderer", "dispose-result", "abcd0084", {}, { dispose_ok: 0 }, { exception });
  }
  vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  const rows = invoke.mock.calls.map(([, args]) => args.diagnostic);
  expect(rows.slice(0, 2).map(row => row.exception)).toEqual(["type-error", "range-error"]);
  expect(rows[2]).toMatchObject({ event: "coalesced", numbers: { coalesced: 1, count_dispose_failed: 1 } });
});

it("bounds unanswered diagnostic IPC across 65 tabs and reports the overflow once", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  invoke.mockReturnValue(pending);
  const term = {};
  try {
    for (let round = 0; round < 10; round++) {
      for (let index = 0; index < 65; index++) {
        reportTerminalDiagnostic("renderer", "retry", (0xfb000000 + index).toString(16), term);
      }
    }
    const sent = invoke.mock.calls.length;
    expect(sent).toBe(64);
    expect(invoke.mock.calls.every(([, args]) => args.diagnostic.event === "retry")).toBe(true);
    invoke.mockResolvedValue(undefined);
    release();
    await Promise.resolve();
    const overflow = invoke.mock.calls.slice(sent).map(([, args]) => args.diagnostic);
    expect(overflow).toEqual([expect.objectContaining({
      session: "unknown", event: "coalesced", numbers: {
        coalesced: 586, count_retry: 586, count_window_evicted: 586,
      },
    })]);
  } finally {
    invoke.mockResolvedValue(undefined);
    release();
    await vi.advanceTimersByTimeAsync(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  }
});

it("retains hidden prompt counts while diagnostic IPC is full", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  invoke.mockReturnValue(pending);
  try {
    for (let i = 0; i < 64; i++) {
      reportTerminalDiagnostic("recovery", "end", "abcd1234", {}, {}, { reason: "manual" });
    }
    reportHeadlessPromptMismatch();
    reportHeadlessPromptMismatch();
    vi.advanceTimersByTime(TERMINAL_DIAGNOSTIC_WINDOW_MS);
    expect(invoke).toHaveBeenCalledTimes(64);
    invoke.mockResolvedValue(undefined);
    release();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(65);
    expect(invoke.mock.lastCall?.[1].diagnostic).toMatchObject({
      session: "unknown", event: "coalesced", numbers: { count_headless_prompt_mismatch: 2 },
    });
  } finally {
    invoke.mockResolvedValue(undefined);
    release();
    await vi.advanceTimersByTimeAsync(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  }
});

it("reports first WebGL exception classifications in one overflow line when IPC resumes", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  invoke.mockReturnValue(pending);
  const id = "fc000000";
  const failure = (exception: "type-error" | "range-error") =>
    reportTerminalDiagnostic("renderer", "dispose-result", id, {}, { dispose_ok: 0 }, { exception });
  try {
    for (let index = 0; index < 64; index++) {
      reportTerminalDiagnostic("renderer", "retry", (0xfc000000 + index).toString(16), {});
    }
    failure("type-error");
    failure("range-error");
    expect(invoke).toHaveBeenCalledTimes(64);

    invoke.mockResolvedValue(undefined);
    release();
    await Promise.resolve();
    const overflow = invoke.mock.calls.slice(64).map(([, args]) => args.diagnostic);
    failure("type-error");
    await vi.advanceTimersByTimeAsync(TERMINAL_DIAGNOSTIC_WINDOW_MS);
    expect(overflow).toEqual([expect.objectContaining({ event: "coalesced", numbers: {
      coalesced: 2, count_dispose_failed: 2, count_exception_type_error: 1, count_exception_range_error: 1,
    } })]);
    expect(invoke.mock.calls.at(-1)?.[1].diagnostic).toMatchObject({
      session: id, event: "coalesced", numbers: { coalesced: 1, count_dispose_failed: 1 },
    });
  } finally {
    invoke.mockResolvedValue(undefined);
    release();
    await vi.advanceTimersByTimeAsync(TERMINAL_DIAGNOSTIC_WINDOW_MS);
  }
});
