// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";

vi.mock("../../src/components/dashboard/useTranscriptHistory", () => ({ useArchiveDescriptor: () => null }));
vi.mock("../../src/components/dashboard/ChatTranscript", () => ({ ChatTranscript: () => null }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const now = 1_800_000_000_000;
const zero = { command: 0, agent: 0, monitor: 0 };
const one = { ...zero, command: 1 };
const three = { command: 1, agent: 1, monitor: 1 };
const button = "[data-dashboard-background-work]";
const popup = "[data-dashboard-background-list]";

function card(runningBackground: typeof zero, {
  agentKind = "claude", known = true, wakeups = 0, done = true,
} = {}): DashboardCardModel {
  const sessionId = "terminal", agentSessionId = "conversation";
  return {
    tab: { type: "terminal", id: "tab", sessionId, agentKind, agentSessionId },
    label: "Worker", workspace: { name: "Workspace" }, paneIndex: 0, tabIndex: 0,
    telemetryHealth: "live", agentKind, now, lastActivityAt: now, noUpdateMinutes: null,
    statusSignals: readSessionStatusSignals({ health: "fresh", last_monitor_at: now }),
    attention: { kind: done ? "done" : "none", uiState: done ? "done" : "working", stateSince: now - 1000, sessionId, sessionEpoch: 1 },
    brief: {
      ptySessionId: sessionId, agentSessionId, agentKind, ptyGeneration: 1, ptyInstanceId: "instance",
      lastSuccessfulReadAt: now, telemetryHealth: "live", lastEventAt: now - 1000, serviceEpoch: "epoch",
      activityText: "example command line", latestInstruction: "example user message",
      autonomy: {
        turnState: done ? "complete" : "active", openToolCount: 0, latestWorkStartedAt: now - 2000,
        armedBackgroundCount: Object.values(runningBackground).reduce((n, count) => n + count, wakeups),
        backgroundState: known ? "known" : "unknown", runningBackground,
      },
    },
  } as DashboardCardModel;
}

describe("dashboard background work", () => {
  let host: HTMLDivElement, root: Root;
  const activate = vi.fn(), select = vi.fn(), jump = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    host = document.createElement("div");
    host.className = "cmux-dashboard-view";
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  function render(item: DashboardCardModel) {
    act(() => root.render(<>
      <DashboardCardRow card={item} selected={false} open={false} now={now} hideWorkspaceBadge={false}
        onSelect={select} onJump={jump} />
      <ChatColumn card={item} events={[]} now={now} active={false} pinned={false} dragging={false}
        dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
        onActivate={activate} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()}
        onJump={jump} onReorderKeyDown={vi.fn()} />
    </>));
  }
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>(button));

  it("shows only running counts next to both completion marks and updates from three to one to zero", () => {
    for (const [work, label] of [[zero, ""], [one, "1件"], [three, "3件"], [one, "1件"], [zero, ""]] as const) {
      render(card(work, { wakeups: 1 }));
      expect(buttons().map(b => b.textContent)).toEqual(label ? [label, label] : []);
      for (const selector of [".cmux-dash-row-status", ".cmux-dashboard-chat-header-meta"]) {
        const area = host.querySelector(selector)!;
        expect(area.querySelector('[data-dashboard-status="done"]')).not.toBeNull();
        expect(area.querySelector(button)?.textContent ?? "").toBe(label);
      }
    }
  });

  it("does not repeat the old preview count or count a wakeup while the parent is working", () => {
    for (const work of [zero, one]) {
      render(card(work, { wakeups: 1, done: false }));
      expect(host.querySelectorAll('[data-dashboard-status="running"]').length).toBeGreaterThanOrEqual(2);
      expect(host.querySelector(".cmux-dash-row-preview .cmux-dashboard-count")).toBeNull();
      expect(host.textContent).not.toContain("バックグラウンド作業");
      expect(buttons().map(b => b.textContent)).toEqual(work.command ? ["1件", "1件"] : []);
    }
  });

  it.each(["claude", "claude-codex"])("shows verified work during the first-record wait after /clear in %s", agentKind => {
    const item = card({ ...zero, monitor: 1 }, { agentKind, done: false, wakeups: 1 });
    item.telemetryHealth = "unavailable";
    Object.assign(item.brief!, {
      telemetryHealth: "unavailable", telemetryDetail: "recordNotFound",
      lastSuccessfulReadAt: null, lastEventAt: null, latestInstruction: null, updatedAt: now,
    });
    render(item);
    expect(buttons().map(b => b.textContent)).toEqual(["1件", "1件"]);
    act(() => buttons()[0].click());
    expect([...host.querySelectorAll(`${popup} li`)].map(li => li.textContent)).toEqual(["監視"]);

    for (const change of [
      { updatedAt: now - 30_001 },
      { telemetryDetail: "readFailed" },
      { agentSessionId: "another-session" },
    ]) {
      render({ ...item, brief: { ...item.brief!, ...change } });
      expect(buttons()).toHaveLength(0);
    }
  });

  it("does not infer running work from an old brief's wakeup-inclusive count", () => {
    const legacy = card(zero, { wakeups: 1, done: false });
    delete legacy.brief!.autonomy!.runningBackground;
    render(legacy);
    expect(buttons()).toHaveLength(0);
    expect(host.querySelector(".cmux-dashboard-count")).toBeNull();
    expect(host.textContent).not.toContain("バックグラウンド作業");
  });

  it.each([{ agentKind: "codex" }, { known: false }])("marks only confirmed presence for %j", options => {
    render(card(zero, options));
    expect(buttons()).toHaveLength(0);
    render(card(one, options));
    expect(buttons()).toHaveLength(2);
    for (const b of buttons()) {
      expect(b.querySelector("svg")).not.toBeNull();
      expect(b.textContent).toBe("");
      expect(b.title).toBe("実行中の処理（件数不明）");
      expect(b.getAttribute("aria-label")).toBe(b.title);
    }
    act(() => buttons()[0].click());
    expect(host.querySelector(popup)?.textContent).toContain("コマンド");
    expect(host.querySelector(popup)?.textContent).not.toMatch(/裏|\d/);
  });

  it("keeps one pinned list while hovering another count, and allows Tab to move on", () => {
    render(card(three));
    const [row, column] = buttons();
    act(() => { row.focus(); row.click(); });
    act(() => { column.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(host.querySelectorAll(popup)).toHaveLength(1);
    expect(row.getAttribute("aria-pressed")).toBe("true");
    expect(column.getAttribute("aria-expanded")).toBe("false");

    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => { row.dispatchEvent(tab); });
    expect(tab.defaultPrevented).toBe(false);
    expect(host.querySelector(popup)).toBeNull();
    act(() => { column.focus(); });
    expect(column.getAttribute("aria-expanded")).toBe("true");
    act(() => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(host.querySelector(popup)).toBeNull();
  });

  it.each([0, 1])("opens only kind names, pins, dismisses and clears stale content on surface %i", index => {
    render(card(three));
    const trigger = buttons()[index];
    expect(trigger).toBeDefined();
    expect(trigger.parentElement?.closest("button")).toBeNull();
    act(() => { trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    const list = () => host.querySelector(popup);
    expect([...list()!.querySelectorAll("li")].map(li => li.textContent)).toEqual(["コマンド", "サブエージェント", "監視"]);
    expect(list()!.textContent).not.toMatch(/裏|example/);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    act(() => { trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(list()).toBeNull();

    act(() => { trigger.focus(); trigger.click(); });
    act(() => { trigger.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(list()).not.toBeNull();
    render(card(one));
    expect(list()?.querySelectorAll("li")).toHaveLength(1);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { trigger.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(list()).toBeNull();

    act(() => trigger.click());
    expect(list()).not.toBeNull();
    act(() => trigger.click());
    expect(list()).toBeNull();
    act(() => { trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    act(() => trigger.click());
    render(card(zero));
    expect(list()).toBeNull();
    expect(buttons()).toHaveLength(0);
    expect(activate).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(jump).not.toHaveBeenCalled();
  });
});
