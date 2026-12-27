// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ handleSocketCommand: vi.fn(), deps: {} as Record<string, unknown> }));
vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: mocks.handleSocketCommand, readPaneTail: vi.fn(async () => []),
}));
vi.mock("../../src/components/dashboard/askQuestionRouting", async (original) => {
  const actual = await original<typeof import("../../src/components/dashboard/askQuestionRouting")>();
  return { ...actual, submitAskQuestionText: (id: string, text: string) => actual.submitAskQuestionText(id, text, mocks.deps) };
});

import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import { toggleAskQuestionDraft } from "../../src/components/dashboard/askQuestionRouting";
import * as humanSent from "../../src/lib/humanSent";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import type { SessionAttention } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { playback, pressesOf, retyped, rowsOf } from "./fixtures/askDialog";

const PTY = "pty-ask";
const attention: SessionAttention = {
  sessionId: PTY, sessionEpoch: 3, attentionId: "att-1", kind: "input", detail: "question",
  sessionRevision: 5, uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
};
const brief = { ptySessionId: PTY, agentKind: "claude", telemetryHealth: "live", operationalState: "needsHuman",
  pendingInputKind: "choice", pendingPrompt: "科目はどの順に並べますか？" } as LiveSessionBrief;
const tab = { id: "tab-ask", sessionId: PTY, agentId: "claude", agentKind: "claude" as const, label: "集計表", type: "terminal" as const };
const pane = { id: "pane-ask", sessionId: PTY, agentId: "claude", activeTabId: tab.id, tabs: [tab] };
const card = {
  seat: sampleSeat("needs_answer", { turn_active: true }), attention, brief, tab, pane, paneId: pane.id, paneIndex: 0, tabIndex: 0,
  workspace: { id: "ws", name: "ひかりスタ", gridTemplateId: "1x1", panes: [pane], status: "running", createdAt: 1 },
  workspaceId: "ws", workspaceIndex: 0, background: false, attentionCategory: null, group: "yourTurn", status: "waiting", lastActivityAt: 1,
  label: "集計表", agentKind: "claude", unobserved: false, neverStarted: false, telemetryHealth: "live", operationalState: "needsHuman",
  task: null, latestInstruction: null, activityText: null, checkpoint: null, noUpdateMinutes: 0,
} as unknown as DashboardCardModel;

let host: HTMLDivElement;
let root: Root;
let clock = 0;
let tape: ReturnType<typeof playback>;

function put(rows: string[], revision = 7) {
  clock += 1;
  ingestAskQuestionLines(PTY, rows, clock, revision);
}

/** The question of a recording, waiting on the terminal under this composer. */
function waiting(scene: Parameters<typeof playback>[0], from = 0) {
  tape = playback(scene, from);
  mocks.deps = {
    readTail: async () => tape.rows(), readInputRevision: async () => 7 + tape.taken(), send: tape.send,
    attentionFor: () => attention, sessionExists: () => true, claimPrompt: async () => true, isCurrentLaunch: async () => true,
    now: () => { clock += 1; return clock; }, sleep: async () => {}, waitTimeoutMs: 20, pollMs: 1,
  };
  put(tape.rows());
}

async function render(inTab: boolean, shown = card, questionActive = true) {
  await act(async () => root.render(<ReplyComposer card={shown} inputRef={createRef<HTMLTextAreaElement>()} mentionTargets={[shown]}
    {...(inTab ? { tabSessionId: PTY, tabAgentKind: "claude" } : {})} questionActive={questionActive} showSuggestions={false} />));
  return host.querySelector("textarea")!;
}

async function write(field: HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.setSelectionRange(text.length, text.length);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function enter(field: HTMLTextAreaElement) {
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await act(async () => { await vi.waitFor(() => expect(useComposerStore.getState().pendingBySession[PTY]).toBeUndefined()); });
}

const draft = () => useComposerStore.getState().draftBySession[PTY] ?? "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {});
  mocks.handleSocketCommand.mockReset();
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {}, pendingBySession: {}, dashboardImagesBySession: {} });
  useAskQuestionStore.getState().resetForTests();
  useLiveBriefStore.setState({ briefsBySession: { [PTY]: brief } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAskQuestionStore.getState().resetForTests();
  useLiveBriefStore.getState().reset();
  vi.unstubAllGlobals();
});

describe.each([["a tab", true], ["a dashboard column", false]])("an answer written in the input of %s", (_, inTab) => {
  it("goes into the question on the terminal, and not as a message", async () => {
    waiting("written");
    const field = await render(inTab);
    expect(field.placeholder).toBe("ほかの答えを書く");
    expect(field.disabled).toBe(false);
    await write(field, "数学を先頭にする");
    await enter(field);
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(draft()).toBe("");
  });

  it("takes the next question's answer without choosing the field again", async () => {
    waiting("fourWritten");
    const field = await render(inTab);
    await act(async () => field.focus());
    await write(field, "五十音の順");
    await enter(field);
    expect(useAskQuestionStore.getState().bySession[PTY].screen?.header).toBe("平均の桁");
    expect(draft()).toBe("");
    expect(document.activeElement).toBe(field);
    await write(field, "整数");
    await enter(field);
    // The recording ends here, so all that can be seen is that the answer was on its way.
    expect(useAskQuestionStore.getState().bySession[PTY].stopReason).toBe("transport");
    expect(draft()).toBe("整数");
  });

  it("does not take a message written before the question for its answer", async () => {
    const field = await render(inTab);
    await write(field, "前から書いていた文");
    await act(async () => waiting("written"));
    await enter(field);
    expect(tape.sent).toEqual([]);
    expect(host.textContent).toContain("回答するには入力欄を選び直してください");
    await act(async () => field.click());
    await write(field, "数学を先頭にする");
    await enter(field);
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it("keeps what was written when the answer stops", async () => {
    waiting("written", 2);
    const field = await render(inTab);
    await write(field, "英語を先頭にする");
    await enter(field);
    expect(tape.sent).toEqual([]);
    expect(draft()).toBe("英語を先頭にする");
    expect(useAskQuestionStore.getState().bySession[PTY].stopReason).toBe("typed_in_terminal");
  });

  it("sends the ticked choices along", async () => {
    waiting("severalWritten");
    const field = await render(inTab);
    await act(async () => toggleAskQuestionDraft(PTY, 1));
    await write(field, "2 回目の最高点");
    await enter(field);
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it("sends the next message while the record still shows the question that was answered", async () => {
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
    const seat = sampleSeat("working", { turn_active: true });
    const field = await render(inTab, { ...card, seat, attention: { ...attention, attentionId: "reply", kind: "none", uiState: "working", seat } }, false);
    expect(field.placeholder).toBe("続きを書く");
    await write(field, "次の依頼");
    await enter(field);
    expect(mocks.handleSocketCommand.mock.calls.map(([command, args]) => [command, args.text])).toContainEqual(["pane.send_text", expect.stringContaining("次の依頼")]);
    expect(draft()).toBe("");
  });

  it("takes no files, and no command menu", async () => {
    waiting("written");
    const field = await render(inTab);
    expect(host.querySelector<HTMLButtonElement>(".cmux-dashboard-reply-attach")?.disabled).toBe(true);
    await write(field, "/co");
    expect(host.querySelector("[role=listbox]")).toBeNull();
  });

  it("takes an @ inside an answer for what it is", async () => {
    waiting(retyped("written", "数学を先頭にする", "担当は @"));
    const field = await render(inTab);
    await write(field, "担当は @");
    expect(host.querySelector("[role=listbox]")).toBeNull();
    await enter(field);
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "担当は @" }, { key: "enter" }]);
  });

  it("closes the list of targets when a question comes that the text can answer", async () => {
    const field = await render(inTab, card, false);
    await write(field, "担当は @");
    expect(host.querySelector("[role=listbox]")).not.toBeNull();
    await act(async () => waiting(retyped("written", "数学を先頭にする", "担当は @")));
    await render(inTab);
    expect(host.querySelector("[role=listbox]")).toBeNull();
    await act(async () => field.click());
    await enter(field);
    expect(useComposerStore.getState().mentionTokensBySession[PTY] ?? []).toEqual([]);
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "担当は @" }, { key: "enter" }]);
    // Nor does it come back over the empty input.
    expect(draft()).toBe("");
    expect(host.querySelector("[role=listbox]")).toBeNull();
  });

  it("lets Enter choose a target over a question that no text answers", async () => {
    await act(async () => put(rowsOf("four", 4)));
    const field = await render(inTab);
    await write(field, "@");
    await enter(field);
    expect(useComposerStore.getState().mentionTokensBySession[PTY]).toHaveLength(1);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("asks for no answer once it has been given, though the session still waits for one", async () => {
    const field = await render(inTab, card, false);
    expect(field.placeholder).toBe("上の質問に答えてください");
    await act(async () => useAskQuestionStore.getState().noteAnswered(PTY, attention.attentionId));
    expect(field.placeholder).toBe("続きを書く");
  });

  it("takes an @ for what it is in the answer to a question the record tells of", async () => {
    const asked = { ...brief, agentKind: "codex", pendingInputKind: "freeText", promptEventId: "prompt-1", promptHash: "hash" } as LiveSessionBrief;
    const codex = { ...card, agentKind: "codex", brief: asked } as DashboardCardModel;
    useLiveBriefStore.setState({ briefsBySession: { [PTY]: asked } });
    await write(await render(inTab, codex, false), "担当は @");
    expect(host.querySelector("[role=listbox]")).not.toBeNull();
    await write(await render(inTab, codex), "担当は @ひかり");
    expect(host.querySelector("[role=listbox]")).toBeNull();
    // Written to someone else, it is no answer: the next one can be named anywhere in it.
    await write(host.querySelector("textarea")!, "@");
    await enter(host.querySelector("textarea")!);
    expect(useComposerStore.getState().mentionTokensBySession[PTY]).toHaveLength(1);
    await write(host.querySelector("textarea")!, "確認して @");
    expect(host.querySelector("[role=listbox]")).not.toBeNull();
    await act(async () => useComposerStore.getState().clearMentionTokens(PTY));
    // Nothing written here answers this one, so it can only be for someone else.
    await act(async () => useLiveBriefStore.setState({ briefsBySession: { [PTY]: brief } }));
    await write(await render(inTab), "担当は @");
    expect(host.querySelector("[role=listbox]")).not.toBeNull();
  });

  it("waits for the card where there is no row to write in", async () => {
    for (const rows of [rowsOf("four", 4), rowsOf("permission")]) {
      await act(async () => { useAskQuestionStore.getState().resetForTests(); put(rows); });
      const field = await render(inTab);
      await write(field, "ほかの答え");
      await enter(field);
      expect(field.placeholder).not.toBe("ほかの答えを書く");
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(draft()).toBe("ほかの答え");
    }
  });
});
