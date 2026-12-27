// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  releaseHold: vi.fn(),
  holdDetailSession: vi.fn((_sessionId: string) => mocks.releaseHold),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke: vi.fn(async () => null) }));

vi.mock("../../src/stores/liveBriefStore", async (importActual) => {
  const actual = await importActual<typeof import("../../src/stores/liveBriefStore")>();
  return {
    ...actual,
    connectLiveBriefStore: () => () => {},
    holdDetailSession: mocks.holdDetailSession,
  };
});

import { TerminalTranscriptPanel } from "../../src/components/terminal/TerminalTranscriptPanel";
import { terminalTurnStrings } from "../../src/components/terminal/terminalTurnStrings";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useSettingsStore } from "../../src/stores/settingsStore";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = "pty-session-a";
const TAB = "tab-a";
let root: Root | null = null;

function event(id: string, text: string, seq = 1) {
  return {
    eventId: id,
    sourceRevision: seq,
    occurredAt: 1_788_000_000_000 + seq,
    sourceByteStart: 0,
    sourceByteEnd: text.length,
    kind: { type: "userMessage", kind: "prompt", text, digest: id },
  } as never;
}

async function mountPanel(onClose = vi.fn()): Promise<ReturnType<typeof vi.fn>> {
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<TerminalTranscriptPanel sessionId={SESSION} tabId={TAB} onClose={onClose} />);
  });
  return onClose;
}

beforeEach(() => {
  // Preserve the existing 200-event characterization through the explicit legacy mode.
  useSettingsStore.setState({ conversationHistoryMode: "legacy" });
  mocks.holdDetailSession.mockClear();
  mocks.releaseHold.mockClear();
  useDashboardViewStore.setState({ open: false, userTurnRequests: {}, userTurnRequestSeq: 0 });
  useLiveBriefStore.setState({
    eventsBySession: { [SESSION]: [event("e1", "最初の指示", 1), event("e2", "次の指示", 2)] },
    listEventsBySession: {},
  } as never);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("TerminalTranscriptPanel", () => {
  it("renders the session's conversation inside the pane", async () => {
    await mountPanel();
    expect(document.querySelector("[data-terminal-transcript-panel]")).not.toBeNull();
    // Ctrl+wheel over it sizes the conversation.
    expect(document.querySelector("[data-terminal-transcript-panel][data-conversation-text]")).not.toBeNull();
    expect(document.body.textContent).toContain("最初の指示");
    expect(document.body.textContent).toContain("次の指示");
    expect(document.body.textContent).toContain(terminalTurnStrings.conversationHistory);
  });

  it("holds its session's deep poll while open and releases it on close", async () => {
    await mountPanel();
    expect(mocks.holdDetailSession).toHaveBeenCalledWith(SESSION);
    expect(mocks.releaseHold).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    root = null;
    expect(mocks.releaseHold).toHaveBeenCalledTimes(1);
  });

  it("keeps its own hold even while the dashboard is open, so the pane never reads a frozen ring", async () => {
    useDashboardViewStore.setState({ open: true });
    await mountPanel();
    expect(mocks.holdDetailSession).toHaveBeenCalledWith(SESSION);
  });


  it("does not resurrect the shallow old conversation after an empty detail response", async () => {
    useLiveBriefStore.setState({
      eventsBySession: { [SESSION]: [] },
      eventsFetchedAtBySession: { [SESSION]: 123 },
      listEventsBySession: { [SESSION]: [event("old", "stale conversation")] },
    });
    await mountPanel();
    expect(document.body.textContent).not.toContain("stale conversation");
    expect(document.querySelector("[data-dashboard-chat-empty]")).not.toBeNull();
  });

  it("consumes a bounded step against a loaded empty detail without waiting forever", async () => {
    useLiveBriefStore.setState({ eventsBySession: { [SESSION]: [] }, eventsFetchedAtBySession: { [SESSION]: 123 } });
    useDashboardViewStore.getState().requestUserTurnStep(TAB, -1);
    await mountPanel();
    expect(useDashboardViewStore.getState().userTurnRequests[TAB]).toBeUndefined();
  });

  it("closes on Escape", async () => {
    const onClose = await mountPanel();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("lets another pane keep its Escape input while this history is open", async () => {
    const onClose = await mountPanel();
    const input = document.createElement("textarea"); document.body.append(input); input.focus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(escape); });
    expect(onClose).not.toHaveBeenCalled();
    expect(escape.defaultPrevented).toBe(false);
  });

  it("closes only the focused history when two readers are mounted", async () => {
    const first = vi.fn(), second = vi.fn();
    const container = document.createElement("div"); document.body.replaceChildren(container);
    root = createRoot(container);
    await act(async () => { root?.render(<>
      <TerminalTranscriptPanel sessionId={SESSION} tabId={TAB} onClose={first} />
      <TerminalTranscriptPanel sessionId="pty-session-b" tabId="tab-b" onClose={second} />
    </>); });
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(first).not.toHaveBeenCalled(); expect(second).toHaveBeenCalledTimes(1);
  });

  it("keeps its Dashboard link as an explicit way out", async () => {
    const onOpenDashboard = vi.fn();
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TerminalTranscriptPanel
          sessionId={SESSION}
          tabId={TAB}
          onClose={vi.fn()}
          onOpenDashboard={onOpenDashboard}
        />,
      );
    });
    const link = [...document.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === terminalTurnStrings.openInDashboard);
    expect(link).toBeTruthy();
    await act(async () => {
      link?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenDashboard).toHaveBeenCalled();
  });
});

describe("queueTranscriptTurnRequest", () => {
  it("records the turn request without opening the dashboard", () => {
    useDashboardViewStore.setState({ open: false, userTurnRequests: {}, userTurnRequestSeq: 0 });
    const queued = useDashboardViewStore.getState().queueTranscriptTurnRequest(TAB, { kind: "latest" });
    expect(queued).toBe(true);
    expect(useDashboardViewStore.getState().open).toBe(false);
    expect(useDashboardViewStore.getState().userTurnRequests[TAB]?.kind).toBe("latest");
  });

  it("still opens the dashboard for the explicit request", () => {
    useDashboardViewStore.setState({ open: false, userTurnRequests: {}, userTurnRequestSeq: 0 });
    useDashboardViewStore.getState().openTranscriptTurnRequest(TAB, { kind: "latest" });
    expect(useDashboardViewStore.getState().open).toBe(true);
  });
});

describe("tab search focus requests", () => {
  it("opens a collapsed search on a terminal focusRequest", async () => {
    const inputRef = { current: null as HTMLTextAreaElement | null };
    const fullTab = { card: null, cards: [], inputRef, active: false, onEscape: vi.fn(), onVisible: vi.fn() };
    useLiveBriefStore.setState({ briefsBySession: { [SESSION]: { telemetryHealth: "live" } as never } });
    const container = document.createElement("div"); document.body.replaceChildren(container); root = createRoot(container);
    const draw = (focusRequest: number) => <TerminalTranscriptPanel sessionId={SESSION} tabId={TAB} agentKind="claude" onClose={vi.fn()} fullTab={fullTab} focusRequest={focusRequest} />;
    await act(async () => root?.render(draw(0)));
    expect(container.querySelector("[data-transcript-search-input]")).toBeNull();
    await act(async () => root?.render(draw(1)));
    const search = container.querySelector<HTMLInputElement>("[data-transcript-search-input]");
    expect(search).not.toBeNull(); expect(document.activeElement).toBe(search);
  });
});
