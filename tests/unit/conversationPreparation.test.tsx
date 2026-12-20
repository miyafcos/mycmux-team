// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { conversationPreparationDeadline, useConversationPreparation } from "../../src/components/dashboard/conversationPreparation";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";

const now = 1_800_000_000_000;
const card = (overrides: Partial<DashboardCardModel> = {}): DashboardCardModel => ({
  neverStarted: false, telemetryHealth: "unlinked", tab: { id: "tab", sessionId: "session", agentId: "claude", type: "terminal" },
  volatileMetadata: { ptyAlive: true, liveAgentStartedAt: now - 1000 }, ...overrides,
} as DashboardCardModel);
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("uses agent birth rather than each opening of the conversation", () => {
  const startup = card();
  expect(conversationPreparationDeadline(startup)).toBe(now + 29_000);
  vi.setSystemTime(now + 28_000);
  expect(conversationPreparationDeadline(startup)).toBe(now + 29_000);
  expect(conversationPreparationDeadline(card({ volatileMetadata: { ptyAlive: true, liveAgentStartedAt: now - 60_000 } }))).toBe(now - 30_000);
});

it.each([
  { neverStarted: true }, { telemetryHealth: "ended" }, { telemetryHealth: "unavailable" }, { dormantCompletion: true },
  { volatileMetadata: { ptyAlive: false, liveAgentStartedAt: now } }, { volatileMetadata: {} },
  { volatileMetadata: { liveAgentStartedAt: now + 1000 } }, { volatileMetadata: { liveAgentStartedAt: NaN } },
])("does not grant startup grace to unavailable or unverified starts: %j", overrides => {
  expect(conversationPreparationDeadline(card(overrides))).toBeNull();
});

it("falls back to a known process birth and preserves the deadline across remounting", async () => {
  const deadline = conversationPreparationDeadline(card({ volatileMetadata: { ptyAlive: true },
    statusSignals: { activity: "streaming", health: "fresh", lastOutputAt: now, lastMonitorAt: now, lastEvidenceAt: now, processStartedAt: now } }));
  expect(deadline).toBe(now + 30_000);
  const host = document.createElement("div");
  const root = createRoot(host);
  function Status() { return <span>{String(useConversationPreparation(deadline))}</span>; }
  try {
    await act(async () => root.render(<Status />));
    expect(host.textContent).toBe("true");
    await act(async () => vi.advanceTimersByTimeAsync(28_000));
    await act(async () => root.render(null));
    await act(async () => root.render(<Status />));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toBe("false");
    await act(async () => root.render(null));
    await act(async () => root.render(<Status />));
    expect(host.textContent).toBe("false");
  } finally { await act(async () => root.unmount()); }
});
