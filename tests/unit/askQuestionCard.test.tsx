/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routingMocks = vi.hoisted(() => ({
  submitAskQuestionChoice: vi.fn(async () => ({ ok: true, stopReason: null, keysSent: [] })),
  submitAskQuestionMultiSelect: vi.fn(async () => ({ ok: true, stopReason: null, keysSent: [] })),
  submitAskQuestionReview: vi.fn(async () => ({ ok: true, stopReason: null, keysSent: [] })),
  toggleAskQuestionDraft: vi.fn(),
  isAskQuestionBusy: vi.fn(() => false),
}));

vi.mock("../../src/components/dashboard/askQuestionRouting", async () => {
  const actual = await vi.importActual<typeof import("../../src/components/dashboard/askQuestionRouting")>(
    "../../src/components/dashboard/askQuestionRouting",
  );
  return {
    ...actual,
    submitAskQuestionChoice: routingMocks.submitAskQuestionChoice,
    submitAskQuestionMultiSelect: routingMocks.submitAskQuestionMultiSelect,
    submitAskQuestionReview: routingMocks.submitAskQuestionReview,
    toggleAskQuestionDraft: routingMocks.toggleAskQuestionDraft,
    isAskQuestionBusy: routingMocks.isAskQuestionBusy,
  };
});

import { QuestionCard } from "../../src/components/dashboard/QuestionCard";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { ingestAskQuestionLines, refreshAskQuestionFromTail, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import type { SessionAttention } from "../../src/stores/sessionAttentionStore";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { rowsOf } from "./fixtures/askDialog";

const fixtures = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/askQuestionScreens.json"), "utf8"),
) as Record<"single" | "tabbed" | "review" | "multiSelect", string[]>;

const attention: SessionAttention = {
  sessionId: "s-ask",
  attentionId: "att-1",
  kind: "input",
  detail: null,
  sessionRevision: 3,
  uiState: "waiting",
  stateSince: 1,
  occurrenceOrder: 1,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useAskQuestionStore.getState().resetForTests();
  routingMocks.submitAskQuestionChoice.mockClear();
  routingMocks.submitAskQuestionMultiSelect.mockClear();
  routingMocks.submitAskQuestionReview.mockClear();
  routingMocks.toggleAskQuestionDraft.mockClear();
  routingMocks.isAskQuestionBusy.mockReturnValue(false);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** The boxes of the choices, in order: whether each is ticked. */
const ticked = () => [...container.querySelectorAll<HTMLElement>("[data-ask-question-option] .cmux-dashboard-qcard-tick")]
  .map((box) => box.dataset.ticked === "true");

async function renderCard(sessionId = "s-ask", onTerminal?: () => void) {
  await act(async () => {
    root.render(<QuestionCard
      onTerminal={onTerminal}
      brief={undefined}
      events={[]}
      targetLabel="Worker"
      onFocusComposer={() => {}}
      sessionId={sessionId}
      attention={attention}
    />);
  });
}

describe("AskUserQuestion QuestionCard", () => {
  it("renders header, description, tab progress, checked state, stop reason, sending, and ARIA names", async () => {
    ingestAskQuestionLines("s-ask", fixtures.multiSelect, 1);
    useAskQuestionStore.getState().setInFlight("s-ask", true);
    useAskQuestionStore.getState().setStopReason("s-ask", "timed_out");
    await renderCard();

    expect(container.querySelector("[data-ask-question-header]")?.textContent).toBe("Modules");
    // One question has no order to show.
    expect(container.querySelector("[data-ask-question-tab-progress]")).toBeNull();
    expect(container.querySelector("[aria-label='質問の順番']")).toBeNull();
    expect(container.textContent).toContain("ログイン・セッション・権限管理");
    expect(ticked()).toEqual([false, false, false]);
    // Read out as what it says, and not as a number.
    expect(container.querySelector("[data-ask-question-session]")?.getAttribute("aria-label")).toBe("Which modules to enable?");
    expect(container.querySelector("[data-ask-question-option='1']")?.hasAttribute("aria-label")).toBe(false);
    expect(container.querySelector("[aria-label='質問の状態']")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
      dashboardStrings.askQuestionSending,
    );
    expect(container.querySelector("[aria-label='回答の送信が止まった理由']")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
      dashboardStrings.askQuestionStopReason("timed_out"),
    );
    expect(container.querySelector<HTMLButtonElement>("[data-ask-question-option='1']")?.disabled).toBe(true);
  });

  it("shows checked draft state for multiSelect options", async () => {
    ingestAskQuestionLines("s-ask", fixtures.multiSelect, 1);
    const key = "tabbed:Modules:Which modules to enable?";
    useAskQuestionStore.getState().setDraftChecked("s-ask", key, [1, 3]);
    await renderCard();
    expect(ticked()).toEqual([true, false, true]);
    expect([...container.querySelectorAll("[data-ask-question-option]")].map(option => option.getAttribute("aria-pressed")))
      .toEqual(["true", "false", "true"]);
  });

  it("uses the shared in-flight guard so a second click does not start another send", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    routingMocks.isAskQuestionBusy.mockReturnValue(true);
    await renderCard();
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-ask-question-option='1']")?.click();
      container.querySelector<HTMLButtonElement>("[data-ask-question-option='1']")?.click();
    });
    expect(routingMocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("sends a numbered choice through the AskUserQuestion route, not intervention", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    await renderCard();
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-ask-question-option='2']")?.click();
    });
    expect(routingMocks.submitAskQuestionChoice).toHaveBeenCalledWith("s-ask", 2);
  });

  it("exposes only review Submit answers and routes it through the review path", async () => {
    ingestAskQuestionLines("s-ask", fixtures.review, 1);
    await renderCard();

    expect(container.querySelector("[data-ask-question-option='2']")).toBeNull();
    expect(container.textContent).not.toContain("Cancel");
    const submit = container.querySelector<HTMLButtonElement>("[data-ask-question-option='1']");
    expect(submit?.textContent).toContain(dashboardStrings.askQuestionSubmit);
    expect(submit?.hasAttribute("aria-label")).toBe(false);

    await act(async () => submit?.click());
    expect(routingMocks.submitAskQuestionReview).toHaveBeenCalledWith("s-ask");
    expect(routingMocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("says nothing about a next question, which is what the card shows", async () => {
    ingestAskQuestionLines("s-ask", rowsOf("four", 1), 1);
    useAskQuestionStore.getState().setStopReason("s-ask", "needs_confirmation");
    await renderCard();
    expect(container.querySelector(".cmux-dashboard-qcard-prompt")?.textContent).toBe("平均点は小数第何位まで出しますか？");
    expect(container.querySelector("[aria-label='回答の送信が止まった理由']")).toBeNull();
  });

  it("says which question of several this is, and which ones have an answer", async () => {
    ingestAskQuestionLines("s-ask", rowsOf("four", 1), 1);
    await renderCard();
    const steps = [...container.querySelectorAll<HTMLElement>("[data-ask-question-tab]")];
    expect(steps.map(step => step.textContent)).toEqual(["科目の順", "平均の桁", "欠席の印", "出力"]);
    expect(steps.map(step => !!step.querySelector(`[aria-label='${dashboardStrings.askQuestionAnswered}']`))).toEqual([true, false, false, false]);
    expect(steps.map(step => step.getAttribute("aria-current"))).toEqual([null, "step", null, null]);
    expect(container.querySelector("[data-ask-question-tab-progress]")?.textContent).toBe(dashboardStrings.askQuestionTabProgress(2, 4));
    // The step in bold is the header.
    expect(container.querySelector("[data-ask-question-header]")).toBeNull();
  });

  it("lists the answers before they are sent, with the way to change them", async () => {
    const onTerminal = vi.fn();
    ingestAskQuestionLines("s-ask", rowsOf("four", 4), 1);
    await renderCard("s-ask", onTerminal);
    expect(container.querySelector(".cmux-dashboard-qcard-prompt")?.textContent).toBe(dashboardStrings.askQuestionReview);
    expect([...container.querySelectorAll("dt, dd")].map((node) => node.textContent)).toEqual([
      "科目の順", "科目の順 A", "平均の桁", "平均の桁 B", "欠席の印", "欠席の印 A", "出力", "出力 B",
    ]);
    expect(container.querySelector("[data-ask-question-tab]")).toBeNull();
    expect(container.querySelector("[data-ask-question-kind='review']")?.getAttribute("aria-label")).toBe(dashboardStrings.askQuestionReview);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      `1${dashboardStrings.askQuestionSubmit}`, dashboardStrings.askQuestionChangeInTerminal,
    ]);
    expect(buttons.map((button) => button.classList.contains("is-primary"))).toEqual([true, false]);
    await act(async () => { buttons[1].click(); });
    expect(onTerminal).toHaveBeenCalledTimes(1);
    await act(async () => { buttons[0].click(); });
    expect(routingMocks.submitAskQuestionReview).toHaveBeenCalledWith("s-ask");
  });

  it("marks a question that has been left without an answer", async () => {
    ingestAskQuestionLines("s-ask", rowsOf("severalNone", 2), 1);
    await renderCard();
    expect(container.querySelector("dd[data-unanswered]")?.textContent).toBe(dashboardStrings.askQuestionUnanswered);
  });

  it("leads from a question with boxes to the next one, and sends the last", async () => {
    const button = () => container.querySelector("[data-ask-question-submit]")?.textContent;
    ingestAskQuestionLines("s-ask", rowsOf("severalFirst"), 1);
    await renderCard();
    expect(button()).toBe(dashboardStrings.askQuestionNext);
    await act(async () => { ingestAskQuestionLines("s-ask", rowsOf("several"), 2); });
    expect(button()).toBe(dashboardStrings.askQuestionSubmit);
  });

  it("offers the terminal for another answer only where the input below cannot take it", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    await renderCard("s-ask", () => {});
    expect(container.textContent).toContain(dashboardStrings.otherAnswerInTerminal);
    await act(async () => { ingestAskQuestionLines("s-ask", rowsOf("written"), 2); });
    expect(container.textContent).not.toContain(dashboardStrings.otherAnswerInTerminal);
    expect(container.textContent).not.toContain("Type something else");
    // What has been typed there is shown, and is not a choice to press.
    await act(async () => { ingestAskQuestionLines("s-ask", rowsOf("written", 2), 3); });
    expect(container.querySelector(".cmux-dashboard-qcard-written")?.textContent)
      .toBe(`数学を先頭にする${dashboardStrings.askQuestionWritten}`);
    expect(container.querySelectorAll("button[data-ask-question-option]")).toHaveLength(3);
  });

  it("leads to the terminal from a question it cannot take an answer for", async () => {
    const onTerminal = vi.fn(), onFocusComposer = vi.fn();
    const asked = { ptySessionId: "s-ask", agentKind: "claude", telemetryHealth: "live", operationalState: "needsHuman", pendingInputKind: "choice",
      pendingPrompt: "どちらにしますか？", pendingOptions: [], promptEventId: "question:call-1", promptHash: "hash" } as unknown as LiveSessionBrief;
    const show = (terminal?: () => void) => act(async () => root.render(<QuestionCard sessionId="s-ask" brief={asked} events={[]} targetLabel="Worker"
      onFocusComposer={onFocusComposer} onTerminal={terminal} />));
    await show(onTerminal);
    expect(container.querySelector(".cmux-dashboard-qcard-other")).toBeNull();
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual([dashboardStrings.answerInTerminal]);
    await act(async () => buttons[0].click());
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(onFocusComposer).not.toHaveBeenCalled();
    await show();
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain(dashboardStrings.askQuestionUseTerminal);
  });

  it("does not expose Type something or Chat about rows as numeric answer buttons", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    await renderCard();
    expect(container.querySelector("[data-ask-question-option='4']")).toBeNull();
    expect(container.querySelector("[data-ask-question-option='5']")).toBeNull();
    expect(container.textContent).not.toContain("Chat about this");
    expect(container.textContent).not.toContain(dashboardStrings.otherFreeText);
  });

  it("keeps a fail-closed stop reason visible after the screen is cleared", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    useAskQuestionStore.getState().clearScreen("s-ask", "read_failure");
    await renderCard();

    expect(container.querySelector("[aria-label='回答の送信が止まった理由']")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
      dashboardStrings.askQuestionStopReason("read_failure"),
    );
  });

  it("keeps a passive first read failure quiet before and after a successful scan with no question", async () => {
    const readRevision = async () => 0;
    await refreshAskQuestionFromTail("s-ask", async () => { throw new Error("no terminal buffer for session"); }, readRevision);
    await act(async () => root.render(<QuestionCard sessionId="s-ask" brief={undefined} events={[]}
      targetLabel="Worker" onFocusComposer={vi.fn()} preparingConversation />));
    expect(container.querySelector("[data-ask-question-session]")).toBeNull();
    expect(useAskQuestionStore.getState().bySession["s-ask"].stopReason).toBe("read_failure");
    await act(async () => refreshAskQuestionFromTail("s-ask", async () => ["ready"], readRevision));
    await act(async () => root.render(<QuestionCard sessionId="s-ask" brief={undefined} events={[]}
      targetLabel="Worker" onFocusComposer={vi.fn()} />));
    expect(container.childElementCount).toBe(0);
    expect(useAskQuestionStore.getState().bySession["s-ask"].stopReason).toBe("read_failure");
    await act(async () => { ingestAskQuestionLines("s-ask", fixtures.single, Date.now() + 1, 0); });
    expect(container.querySelector("[data-ask-question-option]")).not.toBeNull();
    expect(routingMocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it.each(["input", "approval"] as const)("shows a read-only hint for a pending %s, not a stopped answer", async kind => {
    useAskQuestionStore.getState().clearScreen("s-ask", "read_failure");
    await act(async () => root.render(<QuestionCard sessionId="s-ask" brief={undefined} events={[]}
      targetLabel="Worker" onFocusComposer={vi.fn()} attention={{ ...attention, kind }} />));
    expect(container.querySelector("[aria-label=\"回答の送信が止まった理由\"]")).toBeNull();
    expect(container.textContent).toContain("端末で");
    expect(container.textContent).not.toContain("端末の準備");
    expect(container.querySelector("button")).toBeNull();
    expect(routingMocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it("never suppresses an in-flight read failure without a screen", async () => {
    useAskQuestionStore.getState().setInFlight("s-ask", true);
    useAskQuestionStore.getState().clearScreen("s-ask", "read_failure");
    await act(async () => root.render(<QuestionCard sessionId="s-ask" brief={undefined} events={[]}
      targetLabel="Worker" onFocusComposer={vi.fn()} preparingConversation />));
    expect(container.textContent).toContain(dashboardStrings.askQuestionStopReason("read_failure"));
  });

  it("keeps a read failure after an observed question visible even while preparing", async () => {
    ingestAskQuestionLines("s-ask", fixtures.single, 1);
    useAskQuestionStore.getState().clearScreen("s-ask", "read_failure");
    await act(async () => root.render(<QuestionCard sessionId="s-ask" brief={undefined} events={[]}
      targetLabel="Worker" onFocusComposer={vi.fn()} preparingConversation />));
    expect(container.querySelector("[aria-label=\"回答の送信が止まった理由\"]")).not.toBeNull();
    expect(routingMocks.submitAskQuestionChoice).not.toHaveBeenCalled();
  });

  it.each(["stale_question", "timed_out"] as const)(
    "P2-05 keeps %s visible instead of removing the card",
    async (reason) => {
      ingestAskQuestionLines("s-ask", fixtures.single, 1);
      useAskQuestionStore.getState().clearScreen("s-ask", reason);
      await renderCard();

      expect(container.querySelector("[data-ask-question-session='s-ask']")).not.toBeNull();
      expect(container.querySelector("[aria-label='回答の送信が止まった理由']")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
        dashboardStrings.askQuestionStopReason(reason),
      );
    },
  );
});
