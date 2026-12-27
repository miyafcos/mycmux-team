// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/components/dashboard/useTranscriptHistory", () => ({ useArchiveDescriptor: () => null }));
vi.mock("../../src/components/dashboard/ChatTranscript", () => ({ ChatTranscript: () => null }));
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { ANSWER_SETTLES_MS } from "../../src/components/dashboard/interventionRouting";
import { QUESTION_CARD_WAIT_MS } from "../../src/components/dashboard/questionCardWait";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";
import { useAgentTabViewStore } from "../../src/stores/agentTabViewStore";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { sampleSeat } from "../helpers/sampleSeat";

const NOW = 1_800_000_000_000, PTY = "terminal";
let host: HTMLDivElement, root: Root;
const jump = vi.fn();
function card(kind: "none" | "input" | "approval", patch: Partial<DashboardCardModel> = {}): DashboardCardModel {
  const asks = kind !== "none";
  return {
    seat: sampleSeat(asks ? "needs_answer" : "working", { turn_active: true }),
    tab: { type: "terminal", id: "tab", sessionId: PTY, agentKind: "claude", agentSessionId: "conversation" },
    label: "Worker", workspace: { name: "Workspace" }, paneIndex: 0, tabIndex: 0,
    telemetryHealth: "live", agentKind: "claude", now: NOW, lastActivityAt: NOW, noUpdateMinutes: null,
    statusSignals: readSessionStatusSignals({ health: "fresh", last_monitor_at: NOW }),
    attention: { kind, uiState: asks ? "waiting" : "working", stateSince: NOW - 1000, sessionId: PTY, sessionEpoch: 1,
      seat: sampleSeat(asks ? "needs_answer" : "working", { turn_active: true }) },
    brief: { ptySessionId: PTY, agentSessionId: "conversation", agentKind: "claude", ptyGeneration: 1, ptyInstanceId: "instance",
      lastSuccessfulReadAt: NOW, telemetryHealth: "live", lastEventAt: NOW - 1000, serviceEpoch: "epoch", pendingInputKind: null, pendingPrompt: null },
    ...patch,
  } as DashboardCardModel;
}
const render = (item: DashboardCardModel) => act(async () => root.render(<ChatColumn card={item} events={[]} now={NOW} active={false}
  pinned={false} dragging={false} dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
  onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()} onJump={jump} onReorderKeyDown={vi.fn()} />));
const row = () => host.querySelector<HTMLElement>(".cmux-conversation-ask .cmux-terminal-answer");
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); jump.mockClear();
  useAgentTabViewStore.setState({ views: {}, visits: {} });
  useAskQuestionStore.setState({ bySession: {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a dashboard column with an answer only the terminal can take", () => {
  it("names a permission at once and opens the terminal of that tab", async () => {
    await render(card("none"));
    expect(row()).toBeNull();
    await render(card("approval"));
    expect(row()!.querySelector("span")!.textContent).toBe("許可の確認が出ています");
    const button = row()!.querySelector("button")!;
    expect(button.textContent).toBe("端末で答える");
    await act(async () => button.click());
    expect(jump).toHaveBeenCalledOnce();
    expect(useAgentTabViewStore.getState().visits).toHaveProperty("tab");
    expect(useAgentTabViewStore.getState().views).toEqual({});
  });

  it("leaves a question time to become a card before it offers the terminal", async () => {
    await render(card("input"));
    await pass(QUESTION_CARD_WAIT_MS - 1);
    expect(row()).toBeNull();
    await pass(1);
    expect(row()!.querySelector("span")!.textContent).toBe("質問が出ています");
  });

  it("does not offer the terminal for the question that was just answered here", async () => {
    const asked = card("input");
    const waiting = (attentionId: string) => ({ ...asked, attention: { ...asked.attention!, attentionId } }) as DashboardCardModel;
    await render(waiting("first"));
    await act(async () => useAskQuestionStore.getState().noteAnswered(PTY, "first"));
    await pass(ANSWER_SETTLES_MS - 1);
    expect(row()).toBeNull();
    // The answer did not arrive after all.
    await pass(1);
    await pass(QUESTION_CARD_WAIT_MS);
    expect(row()).not.toBeNull();
    // The next question is not the one that was answered.
    await act(async () => useAskQuestionStore.getState().noteAnswered(PTY, "first"));
    expect(row()).toBeNull();
    await render(waiting("second"));
    await pass(QUESTION_CARD_WAIT_MS);
    expect(row()).not.toBeNull();
  });

  it("is through with a question as soon as the reply goes on, however far behind the record is", async () => {
    const asked = card("input");
    const brief = { ...asked.brief!, operationalState: "needsHuman", pendingInputKind: "choice", pendingPrompt: "どちらにしますか？",
      pendingOptions: [], promptEventId: "question:call-1", promptHash: "hash" };
    await render({ ...asked, brief } as DashboardCardModel);
    await pass(QUESTION_CARD_WAIT_MS);
    expect(row()).not.toBeNull();
    const area = host.querySelector(".cmux-conversation-ask")!;
    await render({ ...card("none"), brief } as DashboardCardModel);
    await pass(QUESTION_CARD_WAIT_MS);
    expect(area.childElementCount).toBe(0);
    const ended = card("none", { seat: sampleSeat("ended") });
    const seatOnly = (seat: unknown) => ({ ...ended, brief, attention: { ...ended.attention!, kind: "done", attentionId: "reply", seat } }) as DashboardCardModel;
    await render(seatOnly(ended.seat));
    await pass(QUESTION_CARD_WAIT_MS);
    expect(area.childElementCount).toBe(0);
    // A window that does not know the seat has only the record to go by, once the answer given here is old.
    await act(async () => useAskQuestionStore.getState().noteAnswered(PTY, "first"));
    await render(seatOnly(null));
    await pass(ANSWER_SETTLES_MS - 1);
    expect(area.childElementCount).toBe(0);
    await pass(1);
    await pass(QUESTION_CARD_WAIT_MS);
    expect(row()).not.toBeNull();
  });

  it("offers the terminal right after a start, but not for what the process before had asked", async () => {
    const started = { volatileMetadata: { ptyAlive: true, liveAgentStartedAt: Date.now() - 1_000 } } as Partial<DashboardCardModel>;
    await render(card("approval", started));
    expect(row()!.querySelector("span")!.textContent).toBe("許可の確認が出ています");
    const brief = { ...card("none").brief!, pendingInputKind: "choice", pendingPrompt: "どちらにしますか？", pendingOptions: [] };
    const old = { ...card("none", started), brief, seat: undefined, attention: undefined } as unknown as DashboardCardModel;
    const { conversationHistoryMode } = useSettingsStore.getState();
    for (const history of ["legacy", conversationHistoryMode] as const) {
      await act(async () => useSettingsStore.setState({ conversationHistoryMode: history }));
      await render(old);
      await pass(QUESTION_CARD_WAIT_MS);
      expect(row()).toBeNull();
    }
    // The session can wait for an answer before there is a notice of it.
    await render({ ...old, seat: sampleSeat("needs_answer", { turn_active: true }) } as DashboardCardModel);
    expect(row()).not.toBeNull();
  });

  it("shows nothing for a first failed read until the terminal is offered", async () => {
    await act(async () => useAskQuestionStore.getState().clearScreen(PTY, "read_failure"));
    await render(card("input"));
    const area = host.querySelector(".cmux-conversation-ask")!;
    expect(area.textContent).toBe("");
    await pass(QUESTION_CARD_WAIT_MS);
    expect(area.textContent).toBe("質問が出ています端末で答える");
  });

  it.each([
    ["question:call-1", "質問が出ています端末で答える"],
    ["hook-1", "どちらにしますか？端末で答える"],
  ])("shows one box for a question it cannot take (%s)", async (promptEventId, text) => {
    const asked = card("input");
    // The record's own question is already in the conversation with its choices.
    await render({ ...asked, brief: { ...asked.brief!, pendingInputKind: "choice", pendingPrompt: "どちらにしますか？", promptEventId,
      promptHash: null, pendingOptions: [{ id: "a", label: "A" }] } } as DashboardCardModel);
    await pass(QUESTION_CARD_WAIT_MS);
    const area = host.querySelector(".cmux-conversation-ask")!;
    expect(area.textContent).toBe(text);
    expect(area.childElementCount).toBe(1);
  });

  it("says once what a stopped answer was about", async () => {
    await act(async () => {
      useAskQuestionStore.getState().setInFlight(PTY, true);
      useAskQuestionStore.getState().clearScreen(PTY, "read_failure");
    });
    const asked = card("input");
    await render({ ...asked, brief: { ...asked.brief!, pendingInputKind: "choice", pendingPrompt: "どちらにしますか？", promptEventId: "hook-1",
      promptHash: null, pendingOptions: [{ id: "a", label: "A" }] } } as DashboardCardModel);
    await pass(QUESTION_CARD_WAIT_MS);
    const area = host.querySelector(".cmux-conversation-ask")!;
    expect(area.querySelector(".cmux-dashboard-qcard-prompt")?.textContent).toBe("どちらにしますか？");
    expect(row()!.textContent).toBe("質問が出ています端末で答える");
  });

  it("drops the reason of a stopped answer once nothing waits any more", async () => {
    await act(async () => {
      useAskQuestionStore.getState().setInFlight(PTY, true);
      useAskQuestionStore.getState().clearScreen(PTY, "read_failure");
    });
    await render(card("input"));
    expect(host.querySelector(".cmux-conversation-ask .is-error")).not.toBeNull();
    await render(card("none"));
    expect(host.querySelector(".cmux-conversation-ask")!.childElementCount).toBe(0);
  });

  it("lets a question with choices be answered in other words in the terminal", async () => {
    const lines = (JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/askQuestionScreens.json"), "utf8")) as Record<string, string[]>);
    ingestAskQuestionLines(PTY, lines.single);
    await render(card("input"));
    const choices = () => [...host.querySelectorAll<HTMLButtonElement>(".cmux-conversation-ask .cmux-dashboard-qcard-option")];
    expect(choices().map(choice => choice.querySelector("span:nth-child(2)")!.textContent)).toEqual(["Compact", "Roomy", "Auto", "ほかの答えを端末で書く"]);
    await act(async () => choices()[3].click());
    expect(jump).toHaveBeenCalledOnce();
    expect(useAgentTabViewStore.getState().visits).toHaveProperty("tab");
    // The review of several answers has no row to write in.
    await act(async () => { ingestAskQuestionLines(PTY, lines.review, Date.now() + 1); });
    expect(choices().map(choice => choice.textContent)).not.toContain("ほかの答えを端末で書く");
  });

  it("does not show the terminal of a tab that is in another window", async () => {
    await render(card("approval", { windowLabel: "tearout-1" }));
    await act(async () => row()!.querySelector("button")!.click());
    expect(useAgentTabViewStore.getState().visits).toEqual({});
  });
});
