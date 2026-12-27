// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { ChatTranscript } from "../../src/components/dashboard/ChatTranscript";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { DashboardTelemetryFallback } from "../../src/components/dashboard/DashboardSessionDetail";
import { buildDashboardMentionCandidates } from "../../src/components/dashboard/dashboardMentionCandidates";
import { buildDashboardCards, isAgentCard, type DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { resolveTabMark } from "../../src/lib/tabMark";
import type { Workspace } from "../../src/types";
import { sampleSeat } from "../helpers/sampleSeat";

vi.mock("../../src/components/dashboard/useTranscriptHistory", () => ({ useArchiveDescriptor: () => null }));

const card = (agentKind: string, type: "terminal" | "web" = "terminal", presetId?: string) => ({
  tab: { id: `tab-${agentKind}`, sessionId: `pty-${agentKind}`, type, presetId },
  workspace: { id: "w", name: "desk" }, pane: { id: "p" }, label: "work", metadata: undefined,
  mark: resolveTabMark({ type, presetId, agentKind }),
  agentKind: agentKind === "antigravity" || type === "web" ? "none" : agentKind,
  attentionCategory: null, lastActivityAt: 0, noUpdateMinutes: null, neverStarted: false, telemetryHealth: "ended",
  seat: type === "web" ? undefined : sampleSeat("stopped"),
}) as unknown as DashboardCardModel;

const row = (value: DashboardCardModel) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<DashboardCardRow card={value} selected={false} open={false} now={0}
    hideWorkspaceBadge onSelect={() => {}} onJump={() => {}} />);
  return host.firstElementChild as HTMLElement;
};

describe("CLI rows on the dashboard", () => {
  it("tells the five CLIs apart by icon and name", () => {
    const rows = ["claude", "codex", "claude-codex", "antigravity", "grok"].map(kind => row(card(kind)));
    expect(rows.map(element => element.title.split(" · ")[1])).toEqual(["Claude Code", "Codex", "claude-codex", "agy", "Grok"]);
    const icons = rows.map(element => element.querySelector(".cmux-dash-row-title svg")?.outerHTML);
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(5);
  });
  it("calls an ended agy tab finished, and a Web tab waiting", () => {
    expect(isAgentCard(card("antigravity"))).toBe(true);
    expect(row(card("antigravity")).title).toContain("終了済み");
    expect(buildDashboardMentionCandidates([card("antigravity")])
      .find(candidate => candidate.label === "work")?.statusLabel).toBe("終了済み");
    expect(isAgentCard(card("web", "web", "gemini"))).toBe(false);
    expect(row(card("web", "web", "gemini")).title).toContain("待機");
  });
  it("says that agy's record is unsupported instead of not linked yet", () => {
    const agy = { ...card("antigravity"), telemetryHealth: "unlinked" } as DashboardCardModel;
    const fallback = renderToStaticMarkup(<DashboardTelemetryFallback card={agy} now={0} />);
    expect(fallback).toContain(dashboardStrings.recordUnsupported);
    expect(fallback).not.toContain(dashboardStrings.telemetryUnlinked);
    const transcript = renderToStaticMarkup(<ChatTranscript events={[]} compact recordUnsupported telemetryHealth="unlinked" />);
    expect(transcript).toContain(dashboardStrings.recordUnsupported);
    expect(transcript).not.toContain(dashboardStrings.chatUnavailable);
  });
  it("says so in an agy conversation column", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const workspace = { id: "w", name: "desk", gridTemplateId: "single", status: "running", createdAt: 0,
      panes: [{ id: "p", agentId: "shell-starter", sessionId: "pty-agy", activeTabId: "tab-agy",
        tabs: [{ id: "tab-agy", sessionId: "pty-agy", agentId: "shell-starter", label: "work", type: "terminal" }] }],
    } as Workspace;
    const [agy] = buildDashboardCards([workspace], { metadataBySession: {},
      volatileMetadataBySession: { "pty-agy": { ptyAlive: true, liveAgentKind: "antigravity" } },
      lastLogBySession: {}, lastLogAtBySession: {}, attentionBySession: {}, seenAttentionByTab: new Map(),
      stallsBySession: {}, briefsBySession: {}, now: 1, hasTerminalBuffer: () => true });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(<ChatColumn card={agy} events={[]} now={1} active pinned={false} dragging={false}
      dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
      onActivate={() => {}} onTogglePin={() => {}} onClose={() => {}} onFocusComposer={() => {}} onJump={() => {}}
      onReorderKeyDown={() => {}} />));
    try {
      const empty = host.querySelector("[data-dashboard-chat-empty]");
      expect(empty?.textContent).toBe(dashboardStrings.recordUnsupported);
      expect(host.textContent).not.toContain(dashboardStrings.chatUnavailable);
      expect(host.textContent).not.toContain(dashboardStrings.telemetryUnlinked);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
