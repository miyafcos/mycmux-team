// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ write: vi.fn(), handleSocketCommand: vi.fn() }));
vi.mock("../../src/components/terminal/terminalCache", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/components/terminal/terminalCache")>(),
  chunkedWrite: mocks.write,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: mocks.handleSocketCommand }));
vi.mock("../../src/lib/skillsApi", () => ({ skillsApi: { peek: () => null, cached: async () => null } }));

import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { endReplyStop, STOP_WAIT_MS } from "../../src/lib/interruptConversation";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import type { Seat } from "../../src/lib/seat";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useSessionAttentionStore, type SessionAttention } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";

const SESSION = "stop-session";
const running = (start: number | null = 1) => sampleSeat("working", { turn_active: true, turn_started_at: start });
const ended = () => sampleSeat("ended");
const asking = () => sampleSeat("needs_answer", {
  turn_active: true, turn_started_at: 1, ask: { kind: "input", since: 2, count: 1, blocking: false },
});
const attention = (kind: "none" | "approval" = "none", sessionEpoch = 1): SessionAttention => ({
  sessionId: SESSION, sessionEpoch, attentionId: kind === "none" ? null : "prompt", kind, detail: null,
  sessionRevision: 1, uiState: kind === "none" ? "working" : "waiting", stateSince: 1, occurrenceOrder: 1,
});

function card(seat: Seat | undefined, agentKind: "claude" | "codex" | "grok" = "claude"): DashboardCardModel {
  const tab = { id: "stop-tab", sessionId: SESSION, agentId: agentKind, agentKind, label: "Target", type: "terminal" as const };
  const pane = { id: "stop-pane", sessionId: SESSION, agentId: agentKind, activeTabId: tab.id, tabs: [tab] };
  const workspace = { id: "stop-workspace", name: "Workspace", gridTemplateId: "1x1" as const, panes: [pane], status: "running" as const, createdAt: 0 };
  return { workspace, workspaceId: workspace.id, workspaceIndex: 0, pane, paneId: pane.id, paneIndex: 0, tab, tabIndex: 0,
    background: false, attentionCategory: null, group: "working", status: "working", lastActivityAt: 0, label: tab.label,
    agentKind, mark: null, attention: attention(), unobserved: false, neverStarted: false, telemetryHealth: "live", operationalState: "running",
    task: null, latestInstruction: null, activityText: null, checkpoint: null, noUpdateMinutes: 0, seat };
}

let host: HTMLDivElement;
let root: Root;

async function render(current: DashboardCardModel, questionActive = false) {
  await act(async () => {
    useSessionAttentionStore.setState({
      seatBySession: current.seat ? { [SESSION]: current.seat } : {},
      attentionBySession: current.attention ? { [SESSION]: current.attention } : {},
    });
    root.render(<ReplyComposer card={current} inputRef={createRef<HTMLTextAreaElement>()}
      mentionTargets={[current]} tabSessionId={SESSION} questionActive={questionActive} showSuggestions={false} />);
  });
}
const button = () => host.querySelector<HTMLButtonElement>(".cmux-composer-send")!;
const look = () => [button().textContent, button().getAttribute("aria-label"), button().disabled, button().classList.contains("is-stop")];
const click = () => act(async () => { button().click(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {}, questionGuardBySession: {} });
  useLiveBriefStore.getState().reset();
  useAskQuestionStore.getState().resetForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); endReplyStop(SESSION); });
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends a written text, also while the reply is running", async () => {
  mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true });
  useComposerStore.getState().setDraft(SESSION, "next");
  await render(card(running()));
  expect(look()).toEqual(["送る", "送信", false, false]);
  await click();
  expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", {
    sessionId: SESSION, text: "\x1b[200~next\x1b[201~", enter: true,
  });
  expect(mocks.write).not.toHaveBeenCalled();
});

describe("the composer's one button", () => {
  afterEach(() => {
    // Stopping is a key to the terminal, never a message.
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("is a dead send when there is nothing to send and nothing running", async () => {
    await render(card(ended()));
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it("stops the running reply with one Esc however often it is pressed", async () => {
    await render(card(running()));
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
    // A fresh snapshot can still describe the same turn.
    useSessionAttentionStore.setState({ seatBySession: { [SESSION]: running() } });
    await click();
    await click();
    expect(mocks.write.mock.calls).toEqual([[SESSION, "\x1b"]]);
    expect(look()).toEqual(["止めています", "止めています", true, true]);

    // The same session shown again is still waiting.
    await act(async () => root.render(null));
    await render(card(running()));
    expect(button().disabled).toBe(true);

    await act(async () => { vi.advanceTimersByTime(STOP_WAIT_MS); });
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
  });

  it("offers the next stop as soon as the stopped reply is over", async () => {
    await render(card(running()));
    await click();
    await render(card(ended()));
    expect(look()).toEqual(["送る", "送信", true, false]);
    await render(card(running()));
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
  });

  it("offers the next stop when the next reply is already running, for as long as that one takes", async () => {
    await render(card(running()));
    await click();
    await act(async () => { vi.advanceTimersByTime(STOP_WAIT_MS - 1_000); });
    await render(card(running(2)));
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
    await click();
    expect(mocks.write.mock.calls).toEqual([[SESSION, "\x1b"], [SESSION, "\x1b"]]);
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(look()).toEqual(["止めています", "止めています", true, true]);
  });

  it("tells the next reply from a stopped one whose start was not known", async () => {
    await render(card(running(null)));
    await click();
    const stopped = Date.now();
    await act(async () => { vi.advanceTimersByTime(1_000); });
    // The start of the stopped reply can come late.
    await render(card(running(stopped - 2_000)));
    expect(look()).toEqual(["止めています", "止めています", true, true]);
    await render(card(running(stopped + 500)));
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
    await click();
    expect(mocks.write).toHaveBeenCalledTimes(2);
  });

  it("offers no stop while the reply waits for an answer", async () => {
    await render(card(sampleSeat("needs_answer", { turn_active: true, ask: { kind: "input", since: 1, count: 1, blocking: true } })));
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it("hides stop for a nonblocking question", async () => {
    await render(card(asking(), "codex"));
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it("hides stop when approval arrives before the seat changes", async () => {
    await render({ ...card(running()), attention: attention("approval") });
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it("hides stop when the question card appears first", async () => {
    await render(card(running()), true);
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it.each([
    { change: "the reply ends", seat: ended(), signal: attention() },
    { change: "a new reply starts", seat: running(2), signal: attention() },
    { change: "the terminal restarts", seat: running(), signal: attention("none", 2) },
    { change: "a question arrives", seat: asking(), signal: attention() },
    { change: "approval is requested", seat: running(), signal: attention("approval") },
  ])("rejects a stale stop when $change", async ({ seat, signal }) => {
    await render(card(running()));
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
    useSessionAttentionStore.setState({ seatBySession: { [SESSION]: seat }, attentionBySession: { [SESSION]: signal } });
    await click();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(host.textContent).toContain("止められませんでした。端末を確かめてください。");
  });

  it.each(["screen", "permission"])("rechecks a %s prompt arriving while focus moves", async source => {
    await render(card(running()));
    button().focus();
    host.querySelector("textarea")!.addEventListener("focus", () => {
      if (source === "screen") {
        useAskQuestionStore.getState().applyScan(SESSION, {
          kind: "single", question: "Continue?", options: [], tabs: [], multiSelect: false,
        }, Date.now());
      } else {
        useLiveBriefStore.setState({ briefsBySession: { [SESSION]: {
          ptySessionId: SESSION, telemetryHealth: "live", pendingInputKind: "permission",
        } as LiveSessionBrief } });
      }
    }, { once: true });
    await click();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(look()).toEqual(["送る", "送信", true, false]);
  });

  it("rechecks a question reported only in conversation events", async () => {
    await render(card(running()));
    useLiveBriefStore.setState({ eventsBySession: { [SESSION]: [{
      eventId: "pending", sourceRevision: 1, occurredAt: 2, sourceByteStart: 0, sourceByteEnd: 1,
      kind: { type: "question", prompt_event_id: "ask", provider_call_id: "call", prompt: "Continue?", kind: "yesNo", options: [] },
    }] } });
    await click();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(host.textContent).toContain("止められませんでした。端末を確かめてください。");
  });

  it("rejects an unidentifiable replacement turn", async () => {
    const seat = sampleSeat("working", { turn_active: true, turn_started_at: null });
    await render(card(seat));
    useSessionAttentionStore.setState({ seatBySession: { [SESSION]: { ...seat } } });
    await click();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("keeps a stale stop from cancelling the next grok turn", async () => {
    await render(card(running(), "grok"));
    useSessionAttentionStore.setState({ seatBySession: { [SESSION]: running(2) } });
    await click();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("stops grok with one Ctrl+C a turn, and says so when it cannot", async () => {
    await render(card(running(Date.now()), "grok"));
    await click();
    expect(mocks.write.mock.calls).toEqual([[SESSION, "\x03"]]);

    await act(async () => { vi.advanceTimersByTime(STOP_WAIT_MS); });
    await click();
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(look()).toEqual(["止める", "作業を止める", false, true]);
    expect(host.textContent).toContain("止められませんでした。端末を確かめてください。");
  });
});
