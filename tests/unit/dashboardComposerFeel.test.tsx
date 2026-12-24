import { dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ handleSocketCommand: vi.fn(), invoke: vi.fn(), mappings: vi.fn() }));

vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: mocks.handleSocketCommand,
}));

vi.mock("@tauri-apps/api/core",async(original)=>({...await original<typeof import("@tauri-apps/api/core")>(),invoke:mocks.invoke}));
vi.mock("../../src/lib/ipc",async(original)=>({...await original<typeof import("../../src/lib/ipc")>(),readAgentSessionMappings:mocks.mappings}));

import * as ipc from "../../src/lib/ipc";
import * as confirmation from "../../src/lib/appConfirmation";
import { PANE_CLOSE_TIMEOUT_MS } from "../../src/lib/paneCloseOperation";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { routeReplyImageDrop } from "../../src/components/dashboard/replyImages";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { SemanticEventEnvelope } from "../../src/lib/livebrief";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { usePaneDragStore } from "../../src/stores/paneDragStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../src/stores/dashboardViewStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { AgentTabOptimisticMessages } from "../../src/components/terminal/AgentTabConversationControls";
import { handleTerminalPathDrop } from "../../src/components/terminal/terminalPathDrop";
import { __resetReportInboxStoreForTests, useReportInboxStore } from "../../src/stores/reportInboxStore";

const NOW = Date.parse("2026-08-16T00:00:00.000Z");

function card(id = "tab-feel", sessionId = "session-feel"): DashboardCardModel {
  const workspace = {
    id: "ws-feel",
    name: "Feel workspace",
    gridTemplateId: "1x1" as const,
    panes: [],
    status: "running" as const,
    createdAt: NOW,
  };
  const tab = { id, sessionId, agentId: "codex", agentKind: "codex" as const, label: "Target", type: "terminal" as const };
  const pane = { id: "pane-feel", sessionId, agentId: "codex", activeTabId: id, tabs: [tab] };
  workspace.panes = [pane];
  return {
    workspace,
    workspaceId: workspace.id,
    workspaceIndex: 0,
    pane,
    paneId: pane.id,
    paneIndex: 0,
    tab,
    tabIndex: 0,
    background: false,
    attentionCategory: null,
    group: "working",
    status: "working",
    lastActivityAt: NOW,
    label: "Target",
    agentKind: "codex",
    unobserved: false,
    neverStarted: false,
    telemetryHealth: "live",
    operationalState: "running",
    task: null,
    latestInstruction: null,
    activityText: null,
    checkpoint: null,
    noUpdateMinutes: 0,
  };
}

function transcript(text: string): SemanticEventEnvelope {
  return {
    eventId: `echo-${text}`,
    sourceRevision: 1,
    occurredAt: NOW + 1,
    sourceByteStart: 0,
    sourceByteEnd: text.length,
    kind: { type: "userMessage", kind: "answer", text, digest: "echo" },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

const target = card();
let archiveEvents:readonly SemanticEventEnvelope[]=[];
const inputRef = createRef<HTMLTextAreaElement>();

function FeelHarness({ events = [], override }: { events?: readonly SemanticEventEnvelope[]; override?: DashboardCardModel }) {
  const current = override ?? target;
  return <>
    <ChatColumn
      card={current}
      events={events}
      now={NOW}
      active
      pinned={false}
      dragging={false}
      dropPreview={false}
      motion={null}
      targetEventId={null}
      targetEventRequest={0}
      syntheticSource={null}
      onActivate={vi.fn()}
      onTogglePin={vi.fn()}
      onClose={vi.fn()}
      onFocusComposer={vi.fn()}
      onJump={vi.fn()}
      onReorderKeyDown={vi.fn()}
    />
    <ReplyComposer card={current} inputRef={inputRef} mentionTargets={[current]} />
  </>;
}

let container: HTMLDivElement;
let root: Root;

function resetComposerStore(): void {
  useComposerStore.setState({
    pendingBySession: {},
    draftRevisionBySession: {},
    dashboardSentAtBySession: {},
    draftBySession: {},
    dashboardImagesBySession: {},
    mentionTokensBySession: {},
    commandKindBySession: {},
    questionGuardBySession: {},
    dashboardOptimisticMessagesBySession: {},
    dashboardEchoesBySession: {},
    dashboardEchoImages: {},
    dashboardRetryBySession: {},
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.handleSocketCommand.mockReset();mocks.invoke.mockReset();mocks.mappings.mockReset();
  useSettingsStore.setState({conversationHistoryMode:"agent-wheel"});archiveEvents=[];
  mocks.mappings.mockResolvedValue({"session-feel":{agent_kind:"codex",session_id:"exact-feel"}});
  mocks.invoke.mockImplementation(async(cmd:string)=>{
    const items=archiveEvents.flatMap((e,i)=>e.kind.type==="userMessage"?[{occurrenceId:`g:${i}`,sourceStart:String(i*100),sourceEnd:String((i+1)*100),slot:0,kind:"user",timestamp:e.occurredAt,text:e.kind.text,bodyRef:null,callId:null,tool:null,target:null,aliases:[]}]:[]);
    if(cmd==="open_transcript_history"||cmd==="refresh_transcript_history_tail"||cmd==="read_transcript_history_page")return {readerId:"feel-reader",sourceGeneration:"g",snapshotEnd:String(items.length*100),items,olderCursor:null,newerCursor:`tail-${items.length}`,latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[]};return null;
  });
  resetComposerStore();
  useLiveBriefStore.getState().reset();
  usePaneDragStore.getState().clearDrag();
  __resetReportInboxStoreForTests();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetComposerStore();
  useLiveBriefStore.getState().reset();
  usePaneDragStore.getState().clearDrag();
  __resetReportInboxStoreForTests();
  __resetToastStoreForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderFeel(events: readonly SemanticEventEnvelope[] = []): Promise<HTMLTextAreaElement> {
  archiveEvents=events;
  await act(async () => {
    root.render(<FeelHarness events={events} />);
    await Promise.resolve();
  });
  return container.querySelector<HTMLTextAreaElement>("textarea")!;
}

async function input(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(textarea, value);
    textarea.setSelectionRange(value.length, value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function send(textarea: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

describe("dashboard optimistic composer feedback", () => {
  it.each(["agent-wheel", "legacy"] as const)("uses position instead of visible speaker labels (%s)", async (mode) => {
    useSettingsStore.setState({ conversationHistoryMode: mode });
    await renderFeel([transcript("画面を確認してください")]);
    const bubble = container.querySelector(".cmux-dashboard-msg.is-user");
    expect(bubble?.querySelector(".cmux-dashboard-msg-who")).toBeNull();
    expect(bubble?.getAttribute("aria-label")).toBe("私");
    expect(container.querySelector(".cmux-dashboard-composer-send")?.textContent).toBe("↵");
    expect(container.querySelector(".cmux-dashboard-composer-send")?.getAttribute("aria-label")).toBe("送信");
    expect(container.querySelector("textarea")?.placeholder).toBe("メッセージを入力");
    expect(container.querySelector(".cmux-dashboard-chat-header details")).toBeNull();
    const controls = [...container.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-chat-header .cmux-dashboard-chat-navigation button")];
    expect(controls.map(button => button.title)).toEqual(["最初へ", "前の指示へ", "次の指示へ"]);
    expect(container.querySelector('button[aria-label="最新へ"]')).toBeNull();
    expect(container.querySelector(".cmux-dashboard-chat-latest")).not.toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>('header button[aria-label="会話の移動と列の操作"]')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { controls[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    for (const button of controls) {
      expect(button.getAttribute("aria-label")).toBe(button.title);
      expect(button.querySelector("svg")).not.toBeNull();
    }
  });

  it("keeps the empty shell heading and editor without a command hint", async () => {
    const shell = card();
    shell.tab = { ...shell.tab, agentId: "shell-starter", agentKind: undefined, launchEnv: { MYCMUX_LAUNCH_TARGET: "shell" } };
    shell.agentKind = "none";
    await act(async () => root.render(<FeelHarness override={shell} />));
    expect(container.querySelector(".cmux-dashboard-chat-header strong")?.textContent).toBe(shell.label);
    expect(container.querySelector(".cmux-composer-badge")?.textContent).toBe("シェル");
    expect(container.querySelector("textarea")?.disabled).toBe(false);
    expect(container.querySelector('[data-dashboard-chat-empty="empty"]')?.textContent).toBe("");
  });

  it("fits multiline drafts, caps tall input, and shrinks again after clearing", async () => {
    const textarea = await renderFeel();
    textarea.style.minHeight = "38px";
    textarea.style.maxHeight = "160px";
    textarea.style.border = "0px";
    let contentHeight = 84;
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: () => contentHeight });

    await input(textarea, "first\nsecond\nthird");
    expect(textarea.style.height).toBe("84px");
    expect(textarea.style.overflowY).toBe("hidden");

    contentHeight = 360;
    await input(textarea, "line\n".repeat(20));
    expect(textarea.style.height).toBe("160px");
    expect(textarea.style.overflowY).toBe("auto");

    contentHeight = 28;
    await input(textarea, "");
    expect(textarea.style.height).toBe("38px");
    expect(textarea.style.overflowY).toBe("hidden");
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("shared composer: starts at one 24px line, grows with the text, stops at 6 lines and scrolls inside without losing text", async () => {
    const textarea = await renderFeel();
    // The shared CSS gives min-height 24px and max-height 120px at every density.
    textarea.style.minHeight = "24px";
    textarea.style.maxHeight = "120px";
    textarea.style.border = "0px";
    let contentHeight = 24;
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, get: () => contentHeight });

    await input(textarea, "x");
    expect(textarea.style.height).toBe("24px");
    expect(textarea.style.overflowY).toBe("hidden");

    contentHeight = 64;
    await input(textarea, "a\nb\nc");
    expect(textarea.style.height).toBe("64px");
    expect(textarea.style.overflowY).toBe("hidden");

    contentHeight = 120;
    await input(textarea, "1\n2\n3\n4\n5\n6");
    expect(textarea.style.height).toBe("120px");
    expect(textarea.style.overflowY).toBe("hidden");

    const long = Array.from({ length: 15 }, (_, index) => `line ${index + 1}`).join("\n");
    contentHeight = 15 * 20 + 4;
    await input(textarea, long);
    expect(textarea.style.height).toBe("120px");
    expect(textarea.style.overflowY).toBe("auto");
    expect(textarea.value).toBe(long);

    // Enter sends, Shift+Enter is left to the textarea (newline): the keys are unchanged.
    const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => { textarea.dispatchEvent(shiftEnter); });
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(textarea.value).toBe(long);
  });

  it("keeps closing the tab distinct from hiding its column in the keyboard-accessible header", async () => {
    await renderFeel();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-chat-actions > button")];
    expect(buttons.map(button => button.title)).toEqual(["固定する", "完了にする", "元の画面でこのタブを開く", "会話の表示を閉じる", "タブを閉じる"]);
    for (const button of buttons) {
      expect(button.classList.contains("cmux-dashboard-chat-header-btn")).toBe(true);
      expect(button.getAttribute("aria-label")).toBe(button.title);
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg")).not.toBeNull();
      button.focus();
      expect(document.activeElement).toBe(button);
    }
  });

  it("describes the current destination without using a line above the field", async () => {
    const textarea = await renderFeel();
    expect(container.querySelector(".cmux-dashboard-composer-target")).toBeNull();
    expect(textarea.getAttribute("aria-description")).toBe("送信先：Target");
  });

  it("refits when the column width changes and releases the observer", async () => {
    const observers: { callback: () => void; disconnect: ReturnType<typeof vi.fn>; target?: Element }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      entry: typeof observers[number];
      constructor(callback: () => void) {
        this.entry = { callback, disconnect: vi.fn() };
        observers.push(this.entry);
      }
      observe(target: Element) { this.entry.target = target; }
      disconnect() { this.entry.disconnect(); }
    });
    const textarea = await renderFeel();
    textarea.style.minHeight = "38px";
    textarea.style.maxHeight = "160px";
    textarea.style.border = "0px";
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 102 });
    let width = 320;
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => ({ width }) as DOMRect);
    const observer = observers.findLast((entry) => entry.target === textarea)!;
    const observerCount = observers.length;
    await input(textarea, "入力しても監視を再登録しない");
    expect(observers).toHaveLength(observerCount);
    expect(observer.disconnect).not.toHaveBeenCalled();
    await act(async () => observer.callback());
    expect(textarea.style.height).toBe("102px");
    textarea.style.height = "77px";
    await act(async () => observer.callback());
    expect(textarea.style.height).toBe("77px");
    width = 240;
    await act(async () => observer.callback());
    expect(textarea.style.height).toBe("102px");
    await act(async () => root.render(null));
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });

  it("preserves IME confirmation and Shift+Enter without sending", async () => {
    const textarea = await renderFeel();
    await input(textarea, "日本語の入力途中");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(textarea.value).toBe("日本語の入力途中");
  });

  it("clears the editor and immediately shows a sending message in its chat column", async () => {
    const pending = deferred<{ confirmed: boolean }>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const textarea = await renderFeel();

    await input(textarea, "今すぐ見せる");
    await send(textarea);

    const message = container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]");
    expect(textarea.value).toBe("");
    expect(message?.dataset.deliveryState).toBe("sending");
    expect(message?.textContent).toContain("今すぐ見せる");
    expect(dashboardText(message)).toContain("送信中");
  });

  it.each(["agent-wheel","legacy"] as const)("marks a successful send as sent and collapses it when the matching transcript arrives (%s)", async mode => {
    useSettingsStore.setState({conversationHistoryMode:mode});
    const pending = deferred<{ confirmed: boolean }>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const textarea = await renderFeel();

    await input(textarea, "エコーを待つ");
    await send(textarea);
    await act(async () => {
      pending.resolve({ confirmed: true });
      await pending.promise;
    });
    expect(container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]")?.dataset.deliveryState).toBe("sent");

    await renderFeel([transcript("エコーを待つ")]);
    if(mode!=="legacy")await act(async()=>{await vi.advanceTimersByTimeAsync(1500);});
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(container.querySelectorAll(".cmux-dashboard-msg.is-user")).toHaveLength(1);
  });

  it("keeps a sent thumbnail on the Grok column's recorded message", async () => {
    URL.createObjectURL ??= () => "blob:test";
    URL.revokeObjectURL ??= () => {};
    const grok = card();
    grok.tab = { ...grok.tab, agentId: "grok", agentKind: "grok" };
    grok.agentKind = "grok";
    const sid = grok.tab.sessionId;
    useComposerStore.getState().addDashboardOptimisticMessage(sid, "画像を見て", [new File(["x"], "shot.png", { type: "image/png" })]);
    await act(async () => root.render(<FeelHarness override={grok} />));
    expect(container.querySelector("[data-dashboard-optimistic-message]")).not.toBeNull();

    await act(async () => root.render(<FeelHarness override={grok} events={[transcript("画像を見て")]} />));
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(container.querySelector(".cmux-dashboard-msg.is-user .cmux-image-strip")).not.toBeNull();
  });

  it("keeps a sent thumbnail when a tab's recorded message replaces the sent one", async () => {
    const sid = target.tab.sessionId;
    useComposerStore.getState().addDashboardOptimisticMessage(sid, "画像を見て", [new File(["x"], "shot.png", { type: "image/png" })]);
    const record = transcript("画像を見て");
    await act(async () => root.render(<AgentTabOptimisticMessages sessionId={sid} events={[record]} archiveEnabled={false} />));
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(useComposerStore.getState().dashboardEchoImages[`${sid}:${record.eventId}`]).toHaveLength(1);
  });

  it("ignores a second retry while a retry is reserved or a send is pending", () => {
    const sid = target.tab.sessionId;
    const store = useComposerStore.getState();
    const first = store.addDashboardOptimisticMessage(sid, "第一案");
    const second = store.addDashboardOptimisticMessage(sid, "第二案");
    for (const id of [first, second]) store.setDashboardOptimisticMessageState(sid, id, "failed", "offline");
    const owner = Symbol();
    store.setPendingSend(sid, owner, "drafting");
    const pending = useComposerStore.getState();
    store.requestDashboardOptimisticRetry(sid, first);
    expect(useComposerStore.getState()).toBe(pending);
    store.setPendingSend(sid, owner, false);
    store.requestDashboardOptimisticRetry(sid, first);
    const reserved = useComposerStore.getState();
    store.requestDashboardOptimisticRetry(sid, second);
    expect(useComposerStore.getState()).toBe(reserved);
    expect(reserved.dashboardRetryBySession[sid]?.messageId).toBe(first);
    expect(reserved.dashboardOptimisticMessagesBySession[sid].map(m => m.state)).toEqual(["sending", "failed"]);
  });

  it("locks both retry surfaces while sending and releases them after reopening a column", async () => {
    const sid = target.tab.sessionId;
    const mount = async () => act(async () => root.render(<><FeelHarness />
      <AgentTabOptimisticMessages sessionId={sid} events={[]} archiveEnabled /></>));
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-optimistic-retry button")];
    const pending = deferred<{ confirmed: boolean }>();
    const retry = deferred<{ confirmed: boolean }>();
    mocks.handleSocketCommand.mockRejectedValueOnce("offline").mockRejectedValueOnce("offline")
      .mockReturnValueOnce(pending.promise).mockReturnValueOnce(retry.promise);
    await mount();
    for (const text of ["第一案", "第二案", "第三案"]) {
      await input(inputRef.current!, text);
      await send(inputRef.current!);
    }
    expect(buttons()).toHaveLength(4);
    expect(buttons().every(button => button.disabled)).toBe(true);
    await act(async () => pending.resolve({ confirmed: true }));
    expect(buttons().every(button => !button.disabled)).toBe(true);
    await act(async () => buttons()[0].click());
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(4);
    await act(async () => root.render(null));
    await mount();
    expect(buttons()).toHaveLength(2);
    expect(buttons().every(button => button.disabled)).toBe(true);
    await act(async () => retry.resolve({ confirmed: true }));
    expect(buttons().every(button => !button.disabled)).toBe(true);
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(4);
  });

  it("shows a failure and resends the preserved text when requested", async () => {
    mocks.handleSocketCommand
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ confirmed: true });
    const textarea = await renderFeel();

    await input(textarea, "失敗した送信");
    await send(textarea);
    await act(async () => { await Promise.resolve(); });
    const message = container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]");
    expect(message?.dataset.deliveryState).toBe("failed");
    expect(message?.textContent).toContain("再送");

    await act(async () => {
      message?.querySelector<HTMLButtonElement>("button")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(2);
    expect(mocks.handleSocketCommand).toHaveBeenLastCalledWith("pane.send_text", {
      sessionId: "session-feel",
      text: "失敗した送信",
      expectedAgentKind: null,
      expectedAgentSessionId: null,
      enter: true,
    });
    expect(container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]")?.dataset.deliveryState).toBe("sent");
  });

  it("keeps the state visible without adding the motion class when reduced motion is requested", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const pending = deferred<{ confirmed: boolean }>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const textarea = await renderFeel();

    await input(textarea, "動きを止める");
    await send(textarea);

    const message = container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]");
    expect(message?.dataset.deliveryState).toBe("sending");
    expect(message?.dataset.optimisticMotion).toBeUndefined();
    expect(message?.classList.contains("is-optimistic-motion")).toBe(false);
  });
  it.each(["codex", "claude"])("verifies the whole %s echo beyond the 8 KiB preview before removing a receipt", async kind => {
    useSettingsStore.setState({ conversationHistoryMode: "agent-wheel" });
    const session = "session-feel";
    const stem = "あ".repeat(2730), text = stem + "い";
    const id = "00000000-0000-4000-8000-000000000001";
    mocks.mappings.mockResolvedValue({ [session]: {agent_kind: kind, session_id: id} });
    const recorded = kind === "claude" ? `<pasted_content id="a1">\n${text}\n</pasted_content id="a1">` : text;
    const preview = recorded.slice(0, kind === "claude" ? 2745 : 2730);
    let echoed = false;
    const archivePage = () => ({readerId:"long-reader", sourceGeneration:"long-g", snapshotEnd:echoed?"100":"0",
      items:echoed ? [{occurrenceId:"long-g:0",sourceStart:"0",sourceEnd:"100",slot:0,kind:"user",timestamp:NOW+1,
        text:preview,bodyRef:"long-body",wrappedPaste:kind==="claude",callId:null,tool:null,target:null,aliases:[]}] : [],
      olderCursor:null,newerCursor:"tail",latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[]});
    mocks.invoke.mockImplementation(async (c:string, args?: {cursor?:string}) => c === "read_transcript_history_body"
      ? { text: args?.cursor ? recorded.slice(2000) : recorded.slice(0,2000), cursor:args?.cursor ? null : "part", sourceText:false }
      : ["open_transcript_history","refresh_transcript_history_tail","read_transcript_history_page"].includes(c) ? archivePage() : null);
    mocks.handleSocketCommand.mockResolvedValue({confirmed:true});
    const current = card();
    current.agentKind = kind as "codex" | "claude";
    current.tab.agentKind = current.agentKind;
    const store = useComposerStore.getState();
    store.addDashboardOptimisticMessage(session, stem);
    store.addDashboardOptimisticMessage(session, stem + "う");
    await act(async () => root.render(<FeelHarness override={current} />));
    const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await input(field, text);
    await send(field);
    await act(async () => {
      echoed = true;
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "read_transcript_history_body")).toHaveLength(2);
    expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[session].map(m => m.text.slice(2730))).toEqual(["", "う"]);
    expect(container.querySelector("[data-archive-row]")?.textContent).not.toContain("pasted_content");
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps the sent message until the default archive actually displays its exact echo",async()=>{
    useSettingsStore.setState({conversationHistoryMode:"agent-wheel"});let echoed=false;
    mocks.mappings.mockResolvedValue({"session-feel":{agent_kind:"codex",session_id:"00000000-0000-4000-8000-000000000001"}});
    const archivePage=()=>({readerId:"composer-archive",sourceGeneration:"composer-g",snapshotEnd:echoed?"100":"0",items:echoed?[{occurrenceId:"composer-g:0",sourceStart:"0",sourceEnd:"100",slot:0,kind:"user",timestamp:NOW+1,text:"記録を待つ",bodyRef:null,callId:null,tool:null,target:null,aliases:[]}]:[],olderCursor:null,newerCursor:"tail",latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[]});
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="refresh_transcript_history_tail"||c==="read_transcript_history_page"?archivePage():null);
    mocks.handleSocketCommand.mockResolvedValue({confirmed:true});const textarea=await renderFeel();
    await input(textarea,"記録を待つ");await send(textarea);await renderFeel([transcript("記録を待つ")]);
    expect(container.querySelector("[data-dashboard-optimistic-message]")).not.toBeNull();
    await act(async()=>{echoed=true;await vi.advanceTimersByTimeAsync(1500);});
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();expect(container.querySelectorAll("[data-archive-row] .cmux-dashboard-msg.is-user")).toHaveLength(1);
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls.every(([c])=>String(c).includes("transcript_history"))).toBe(true);
  });

});

describe("review fix 1: post-write refusal", () => {
  it("does not report a restored draft when the next reply is already being edited", async () => {
    const pending = deferred<{ sent: boolean; textWritten: boolean; reason: string; message: string }>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const field = await renderFeel();
    await input(field, "先の文");
    await send(field);
    await input(field, "次の文");
    const message = "Codex の起動を確認できなかったため、文は書き込んでいません。";
    await act(async () => pending.resolve({ sent: false, textWritten: false, reason: "codex_startup_timeout", message }));
    expect(field.value).toBe("次の文");
    expect(container.querySelector('.cmux-dashboard-composer-note[role="alert"]')?.textContent).toBe(message);
  });

  it("restores the unwritten column draft and explains a Codex startup timeout", async () => {
    const message = "Codex の起動を確認できなかったため、文は書き込んでいません。";
    const outcome = { sent: false, reason: "codex_startup_timeout",
      textWritten: false, enterWritten: false, confirmed: false, message };
    const pending = deferred<typeof outcome>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const field = await renderFeel();
    const text = "最初の文\n続きの行";
    await input(field, text);
    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
    expect(field.value).toBe("");
    await act(async () => pending.resolve(outcome));
    expect(field.value).toBe(text);
    const note = container.querySelector('.cmux-dashboard-composer-note[role="alert"]');
    expect(note?.textContent).toBe(message);
    expect(note?.closest(".cmux-dashboard-sr-only")).toBeNull();
    expect(note?.querySelector(".cmux-dashboard-status-mark, .cmux-dashboard-sr-only")).toBeNull();
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it.each(["次の文", "", "最初の文"])("keeps a newer edit after an unwritten refusal and retry: %s", async next => {
    const pending = deferred<{ sent: boolean; textWritten: boolean }>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ confirmed: true });
    const field = await renderFeel();
    await input(field, "最初の文");
    await send(field);
    await input(field, "書きかけ");
    await input(field, next);
    await act(async () => pending.resolve({ sent: false, textWritten: false }));
    expect(field.value).toBe(next);
    await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-optimistic-retry button")!.click());
    expect(field.value).toBe(next);
    expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.text)).toEqual(["最初の文", "最初の文"]);
  });

  it.each([{ textWritten: true }, { textWritten: false, writeMayHaveOccurred: true }])("never exposes or accepts retry after possible input (%j)", async (written) => {
    mocks.handleSocketCommand.mockResolvedValue({ sent: false, ...written, enterWritten: false,
      message: "入力済みの可能性があります。再送せず確認してください。" });
    const textarea = await renderFeel();
    await input(textarea, "重複させない本文");
    await send(textarea);
    const message = container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]")!;
    expect(message.dataset.deliveryState).toBe("sent");
    expect(dashboardText(message)).toContain("未確認");
    expect(message.querySelector("button")).toBeNull();
    expect(textarea.value).toBe("");
    await act(async () => {
      message.querySelector<HTMLButtonElement>("button")?.click();
      useComposerStore.getState().requestDashboardOptimisticRetry("session-feel", message.dataset.dashboardOptimisticMessage!);
      await Promise.resolve();
    });
    expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => [args.text, args.enter])).toEqual([["重複させない本文", true]]);
  });

  it("retains clickable retry for an explicitly unwritten refusal", async () => {
    mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, textWritten: false, writeMayHaveOccurred: false })
      .mockResolvedValueOnce({ confirmed: true });
    const textarea = await renderFeel();
    await input(textarea, "未投入だけ再送"); await send(textarea);
    const message = container.querySelector<HTMLElement>("[data-dashboard-optimistic-message]")!;
    expect(message.dataset.deliveryState).toBe("failed");
    await act(async () => { message.querySelector<HTMLButtonElement>("button")!.click(); await Promise.resolve(); });
    expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => [args.text, args.enter]))
      .toEqual([["未投入だけ再送", true], ["未投入だけ再送", true]]);
  });
});

describe("dashboard reply images", () => {
  const png = () => new File(["image"], "見本.png", { type: "image/png" });
  const jpeg = () => new File(["image"], "photo.jpg", { type: "image/jpeg" });
  const save = vi.fn();
  const revoke = vi.fn();
  beforeEach(() => {
    useWorkspaceListStore.setState({ workspaces: [target.workspace] });
    save.mockReset();
    revoke.mockReset();
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:example"; }
      static revokeObjectURL(url: string) { revoke(url); }
    });
    vi.stubGlobal("FileReader", class {
      result = "";
      onload?: () => void;
      readAsDataURL(file: File) {
        this.result = "data:" + file.type + ";base64,aW1hZ2U=";
        queueMicrotask(() => this.onload?.());
      }
    });
    useSettingsStore.setState({ conversationHistoryMode: "legacy" });
    mocks.invoke.mockImplementation(async (name, args) => name === "save_dashboard_attachment" ? save(args) : null);
    mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
  });
  afterEach(() => { useWorkspaceListStore.setState({ workspaces: [] }); });
  it("releases only the closed tab's unsent images after termination succeeds", async () => {
    const sibling = card("tab-sibling", "session-sibling");
    const pane = { ...target.pane, tabs: [target.tab, sibling.tab] };
    useWorkspaceListStore.setState({ workspaces: [{ ...target.workspace, panes: [pane] }] });
    const confirm = vi.spyOn(confirmation, "confirm").mockResolvedValueOnce(false).mockResolvedValue(true);
    const kill = vi.spyOn(ipc, "killSession").mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined);
    try {
      const images = [png(), jpeg()];
      const other = [jpeg()];
      useComposerStore.getState().setDashboardImages(sibling.tab.sessionId, other);
      const field = await renderFeel();
      await attach(field, "paste", images);
      await act(async () => root.render(null));
      expect(useComposerStore.getState().dashboardImagesBySession[target.tab.sessionId]).toEqual(images);
      await renderFeel();
      const close = () => act(async () => container.querySelector<HTMLButtonElement>("[data-dashboard-tab-close]")!.click());
      await close();
      expect(confirm.mock.calls[0][0]).toContain("未送信の下書き");
      expect(kill).not.toHaveBeenCalled();
      await close();
      expect(kill).toHaveBeenCalledOnce();
      expect(useComposerStore.getState().dashboardImagesBySession[target.tab.sessionId]).toEqual(images);
      await close();
      expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map(tab => tab.id)).toEqual([sibling.tab.id]);
      expect(useComposerStore.getState().dashboardImagesBySession).toEqual({ [sibling.tab.sessionId]: other });
    } finally {
      confirm.mockRestore();
      kill.mockRestore();
    }
  });

  it("keeps the closing column read-only past the timeout and unlocks after a failed kill", async () => {
    const sibling = card("tab-sibling", "session-sibling");
    const pane = { ...target.pane, tabs: [target.tab, sibling.tab] };
    useWorkspaceListStore.setState({ workspaces: [{ ...target.workspace, panes: [pane] }] });
    const stopped = deferred<void>();
    const confirm = vi.spyOn(confirmation, "confirm").mockResolvedValue(true);
    const kill = vi.spyOn(ipc, "killSession").mockReturnValue(stopped.promise);
    try {
      const field = await renderFeel();
      expect(field.readOnly).toBe(false);
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="タブを閉じる"]')!.click());
      expect(kill).toHaveBeenCalledWith(target.tab.sessionId);
      expect(field.readOnly).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1));
      expect(field.readOnly).toBe(true);
      await input(field, "too late");
      await attach(field, "paste", [png()]);
      await attach(field, "drop", [jpeg()]);
      await act(async () => { routeReplyImageDrop(["D:/draft.txt"], field); });
      await send(field);
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      const store = useComposerStore.getState();
      expect(store.dashboardImagesBySession[target.tab.sessionId]).toBeUndefined();
      expect(store.draftBySession[target.tab.sessionId]).toBeUndefined();
      expect(store.closingSessions.has(sibling.tab.sessionId)).toBe(false);
      await act(async () => stopped.reject(new Error("kill failed")));
      expect(field.readOnly).toBe(false);
      await input(field, "after failure");
      expect(useComposerStore.getState().draftBySession[target.tab.sessionId]).toBe("after failure");
    } finally {
      await act(async () => stopped.resolve());
      confirm.mockRestore();
      kill.mockRestore();
    }
  });

  async function attach(node: HTMLElement, kind: "paste" | "drop", files: File[]) {
    const event = new Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, kind === "paste" ? "clipboardData" : "dataTransfer", { value: { files } });
    await act(async () => node.dispatchEvent(event));
    return event.defaultPrevented;
  }
  describe("protecting drafts and image recipients", () => {
    const inbox = DASHBOARD_INBOX_COLUMN_ID;
    const recipient = (id: string, name: string): DashboardCardModel => {
      const result = card("tab-" + id, id);
      return { ...result, label: name, brief: {
        ptySessionId: id, agentKind: "codex", agentSessionId: "agent-" + id, ptyInstanceId: "instance-" + id,
        ptyGeneration: 1, ptyInputRevision: 1, operationalState: "running", telemetryHealth: "live",
        autonomy: { turnState: "active", openToolCount: 0, armedBackgroundCount: 0 },
      } as NonNullable<DashboardCardModel["brief"]> };
    };
    const a = recipient("a", "資料整理"), b = recipient("b", "表示確認");
    function prepare(cards: DashboardCardModel[], from = inbox, all = false) {
      const store = useComposerStore.getState();
      store.setDraft(from, "見本の依頼");
      if (all) store.addMentionToken(from, { kind: "working-all", labelSnapshot: "作業中の全員" });
      else if (from === inbox) for (const c of cards) store.addMentionToken(from, {
        kind: "session", sessionId: c.tab.sessionId, logicalSessionId: c.tab.id, labelSnapshot: c.label,
      });
      useLiveBriefStore.setState({ briefsBySession: Object.fromEntries(cards.map(c => [c.tab.sessionId, c.brief])) });
      useWorkspaceListStore.setState({ workspaces: [{ ...a.workspace, panes: [{ ...a.pane, tabs: cards.map(c => c.tab) }] }] });
    }
    async function render(cards: DashboardCardModel[], from: DashboardCardModel | null = null, tab = false) {
      await act(async () => root.render(<ReplyComposer card={from} inbox={!from} mentionTargets={cards}
        inputRef={inputRef} tabSessionId={tab ? from!.tab.sessionId : undefined} />));
      return inputRef.current!;
    }

    it.each(["direct", "inbox"])("unlocks a reopened %s draft after a stalled save and ignores late success", async mode => {
      const from = mode === "direct" ? "a" : inbox;
      const selected = mode === "direct" ? a : null;
      prepare([a], from);
      const field = await render([a], selected);
      const images = [png(), jpeg()];
      const pending = deferred<string>();
      save.mockReturnValueOnce(pending.promise);
      await attach(field, "paste", images);
      await send(field);
      expect(save).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      const reopened = await render([a], selected);
      expect(reopened.disabled).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(30_001));
      expect(reopened.disabled).toBe(false);
      expect(reopened.value).toBe("見本の依頼");
      expect(useComposerStore.getState().dashboardImagesBySession[from]).toEqual(images);
      if (mode === "inbox") expect(useComposerStore.getState().mentionTokensBySession[from]).toHaveLength(1);
      expect(useToastStore.getState().toasts.at(-1)?.message).toContain("画像の保存");
      await input(reopened, "編集を再開");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="画像1を外す"]')!.click());
      await act(async () => pending.resolve("D:/late.png"));
      expect(save).toHaveBeenCalledOnce();
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(useReportInboxStore.getState().dispatchBatchesById).toEqual({});
      expect(reopened.value).toBe("編集を再開");
      expect(useComposerStore.getState().dashboardImagesBySession[from]).toEqual([images[1]]);
    });

    it.each(["conversation", "generation", "kind", "tab", "direct"] as const)("cancels every image write on a changed %s", async change => {
      const direct = change === "direct";
      const from = direct ? "b" : inbox;
      prepare([a, b], from);
      const field = await render([a, b], direct ? b : null);
      const pending = deferred<string>();
      save.mockReturnValueOnce(pending.promise);
      await attach(field, "paste", [png()]);
      await send(field);
      expect(save).toHaveBeenCalledOnce();
      await act(async () => {
        if (change === "tab") useWorkspaceListStore.setState({ workspaces: [{ ...a.workspace, panes: [
          { ...a.pane, tabs: [a.tab, { ...b.tab, sessionId: "other" }] },
        ] }] });
        else useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: { ...b.brief!, ...(change === "generation"
          ? { ptyGeneration: 2 } : change === "kind" ? { agentKind: "claude" } : { agentSessionId: "replacement" }) } } });
        pending.resolve("D:/test/demo.png");
      });
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(mocks.invoke).not.toHaveBeenCalledWith("send_intervention", expect.anything());
      expect(useReportInboxStore.getState().dispatchBatchesById).toEqual({});
      expect(container.querySelector("[role=alert]")?.textContent).toContain(b.label);
      expect(field.value).toBe("見本の依頼");
      expect(useComposerStore.getState().dashboardImagesBySession[from]).toHaveLength(1);
      if (!direct) expect(useComposerStore.getState().mentionTokensBySession[from]).toHaveLength(2);
    });

    it.each(["drop", "Alt+V"])("requires opt-in when a free-text question arrives during an empty-field image read via %s", async method => {
      prepare([a], "a");
      useComposerStore.getState().clearDraft("a");
      const field = await render([a], a);
      expect(field.value).toBe("");
      const pending = deferred<Blob>();
      vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => "asset:" + path });
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, headers: new Headers(), blob: () => pending.promise })));
      vi.stubGlobal("navigator", { platform: "Win32", clipboard: {
        read: async () => [{ types: ["image/png"], getType: () => pending.promise }],
      } });
      await act(async () => {
        field.focus();
        if (method === "drop") routeReplyImageDrop(["D:/test.png"], field);
        else field.dispatchEvent(new KeyboardEvent("keydown", { key: "v", altKey: true, bubbles: true, cancelable: true }));
      });
      expect(container.textContent).toContain("画像を読み込んでいます");
      const asking = { ...a, brief: { ...a.brief!, operationalState: "needsHuman" as const, pendingInputKind: "freeText" as const,
        promptEventId: "new", promptHash: "prompt", sourceRevision: 1, lastSuccessfulReadAt: NOW } };
      await act(async () => {
        useLiveBriefStore.setState({ briefsBySession: { a: asking.brief } });
        root.render(<ReplyComposer card={asking} inputRef={inputRef} mentionTargets={[asking]} questionActive />);
      });
      await act(async () => pending.resolve(png()));
      expect(useComposerStore.getState().dashboardImagesBySession.a).toHaveLength(1);
      save.mockResolvedValue("D:/saved.png");
      mocks.invoke.mockImplementation(async (cmd, args) => cmd === "save_dashboard_attachment" ? save(args) : { type: "confirmed" });
      const button = container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!;
      await act(async () => button.click());
      await send(field);
      expect(mocks.invoke).not.toHaveBeenCalledWith("send_intervention", expect.anything());
      expect(save).not.toHaveBeenCalled();
      expect(container.textContent).toContain("入力欄を選び直");
      await act(async () => field.click());
      await act(async () => button.click());
      expect(save).toHaveBeenCalledOnce();
      expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "send_intervention")).toHaveLength(1);
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    });

    it.each(["codex", "claude", "claude-codex"])("sends a guarded %s image answer on one line when the same question is refreshed during saving", async agentKind => {
      const question = { ...a, brief: { ...a.brief!, agentKind, operationalState: "needsHuman" as const,
        promptEventId: "q", promptHash: "prompt", sourceRevision: 1, lastSuccessfulReadAt: NOW } };
      prepare([question], "a");
      const store = useComposerStore.getState();
      store.setCommandKind("a", "answer-forward");
      store.setQuestionGuard("a", { agentKind, agentSessionId: "agent-a", questionId: "q", revision: 1 });
      const field = await render([question], question);
      const pending = deferred<string>();
      save.mockReturnValueOnce(pending.promise);
      await attach(field, "paste", [png()]);
      await send(field);
      expect(save).toHaveBeenCalledOnce();
      mocks.invoke.mockResolvedValueOnce({ type: "confirmed" });
      await act(async () => {
        useLiveBriefStore.setState({ briefsBySession: { a: { ...question.brief, lastSuccessfulReadAt: NOW + 1000 } } });
        pending.resolve("D:/test/demo.png");
      });
      expect(mocks.invoke).toHaveBeenCalledWith("send_intervention", expect.objectContaining({
        expectation: expect.objectContaining({ agentSessionId: "agent-a", promptEventId: "q", ptyInputRevision: 1 }),
        action: { type: "replyText", text: "見本の依頼 D:/test/demo.png" },
      }));
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(field.value).toBe("");
    });

    it("joins the image paths of an answer sent to an @ recipient", async () => {
      const question = { ...a, brief: { ...a.brief!, operationalState: "needsHuman" as const,
        promptEventId: "q", promptHash: "prompt", sourceRevision: 1, lastSuccessfulReadAt: NOW } };
      prepare([question]);
      const field = await render([question]);
      save.mockResolvedValueOnce("D:/test/one.png").mockResolvedValueOnce("D:/test/two.jpg");
      await attach(field, "paste", [png(), jpeg()]);
      mocks.invoke.mockImplementation(async (name, args) => name === "save_dashboard_attachment" ? save(args) : { type: "confirmed" });
      await send(field);
      await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("send_intervention", expect.objectContaining({
        action: { type: "replyText", text: "見本の依頼 D:/test/one.png D:/test/two.jpg" },
      })));
    });

    it.each(["codex", "claude", "claude-codex"])("keeps a %s answer typed on two lines and says why it was not sent", async agentKind => {
      const question = { ...a, brief: { ...a.brief!, agentKind, operationalState: "needsHuman" as const,
        promptEventId: "q", promptHash: "prompt", sourceRevision: 1, lastSuccessfulReadAt: NOW } };
      prepare([question], "a");
      const store = useComposerStore.getState();
      store.setDraft("a", "一行目\n二行目");
      store.setCommandKind("a", "answer-forward");
      store.setQuestionGuard("a", { agentKind, agentSessionId: "agent-a", questionId: "q", revision: 1 });
      const field = await render([question], question);
      mocks.invoke.mockResolvedValueOnce({ type: "rejectedBeforeWrite", reason: "reply_contains_control_character" });
      await send(field);
      expect(mocks.invoke).toHaveBeenCalledWith("send_intervention", expect.objectContaining({
        action: { type: "replyText", text: "一行目\n二行目" },
      }));
      expect(container.textContent).toContain("送っていません: 質問への返事は 1 行で送ってください。");
      expect(field.value).toBe("一行目\n二行目");
    });

    it("keeps working-all membership fixed while saving an image", async () => {
      const idle = (card: DashboardCardModel) => ({ ...card, brief: { ...card.brief!, autonomy: { ...card.brief!.autonomy!, turnState: "idle" as const } } });
      prepare([a, idle(b)], inbox, true);
      const field = await render([a, idle(b)]);
      const pending = deferred<string>();
      save.mockReturnValueOnce(pending.promise);
      await attach(field, "paste", [png()]);
      await send(field);
      await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: idle(a).brief, b: b.brief! } }));
      await render([idle(a), b]);
      await act(async () => pending.resolve("D:/test/demo.png"));
      expect(mocks.handleSocketCommand.mock.calls.map(([, payload]) => payload.sessionId)).toEqual(["a"]);
    });

    it.each(["web", "declared"] as const)("releases images from a closed %s source after a minimap mention", async kind => {
      const source: DashboardCardModel = { ...a, brief: undefined, neverStarted: kind === "declared",
        tab: kind === "web" ? { ...a.tab, type: "web" } : { ...a.tab, lifecycle: "declared" } };
      prepare([source, b], "a");
      const field = await render([source, b], source);
      expect(field.disabled).toBe(true);
      const kill = vi.spyOn(ipc, "killSession").mockResolvedValue(undefined);
      const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => field });
      try {
        await act(async () => {
          usePaneDragStore.getState().beginDrag({ kind: "tab", surface: "minimap", workspaceId: b.workspaceId,
            paneId: b.paneId, tabId: b.tab.id, label: b.label }, { x: 1, y: 1 });
          window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 1, clientY: 1 }));
        });
        expect(field.disabled).toBe(false);
        await attach(field, "paste", [png()]);
        const other = [jpeg()];
        useComposerStore.getState().setDashboardImages("b", other);
        expect(useComposerStore.getState().dashboardImagesBySession.a).toHaveLength(1);
        const { closePaneOperation } = await import("../../src/lib/paneCloseOperation");
        await act(async () => {
          const result = await closePaneOperation({ kind: "tab", workspaceId: source.workspaceId,
            paneId: source.paneId, tabId: source.tab.id }, "cli");
          expect(result.status).toBe("closed");
        });
        expect(kill).not.toHaveBeenCalled();
        expect(useComposerStore.getState().dashboardImagesBySession).toEqual({ b: other });
      } finally {
        kill.mockRestore();
        if (previous) Object.defineProperty(document, "elementFromPoint", previous);
        else Reflect.deleteProperty(document, "elementFromPoint");
      }
    });

    it.each(["web", "never started"] as const)("rejects a known %s recipient before saving or recording history", async kind => {
      const invalid = kind === "web" ? { ...b, tab: { ...b.tab, type: "web" as const } } : { ...b, brief: undefined, neverStarted: true };
      prepare([a, invalid]);
      const field = await render([a, invalid]);
      await send(field);
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(useReportInboxStore.getState().dispatchBatchesById).toEqual({});
      expect(container.textContent).toContain(kind === "web" ? "Web" : "起動");
      expect(container.querySelector("[role=alert]")?.textContent).toContain(b.label);
      expect(field.value).toBe("見本の依頼");
      await attach(field, "paste", [png()]);
      await send(field);
      expect(save).not.toHaveBeenCalled();
    });

    it.each(["failed", "blocked"] as const)("keeps text, image and recipients without a second retry when all writes are %s", async reason => {
      prepare([a, b]);
      const field = await render([a, b]);
      save.mockResolvedValue("D:/test/demo.png");
      if (reason === "failed") mocks.handleSocketCommand.mockRejectedValue(new Error("offline"));
      else mocks.handleSocketCommand.mockResolvedValue({ sent: false, textWritten: false });
      await attach(field, "paste", [png()]);
      await send(field);
      expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(2);
      expect(container.querySelector(".cmux-dashboard-dispatch-results button")).toBeNull();
      await act(async () => root.render(null));
      expect((await render([a, b])).value).toBe("見本の依頼");
      expect(useComposerStore.getState().dashboardImagesBySession[inbox]).toHaveLength(1);
      expect(useComposerStore.getState().mentionTokensBySession[inbox]).toHaveLength(2);
    });

    it.each(["column", "tab"] as const)("restores only the changed @ recipient before Enter in a %s", async view => {
      const c = recipient("c", "校正");
      prepare([a, b, c], "a");
      for (const target of [b, c]) useComposerStore.getState().addMentionToken("a", {
        kind: "session", sessionId: target.tab.sessionId, logicalSessionId: target.tab.id, labelSnapshot: target.label,
      });
      const field = await render([a, b, c], a, view === "tab");
      if (view === "column") {
        save.mockResolvedValueOnce("D:/test/demo.png");
        await attach(field, "paste", [png()]);
      }
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true }).mockRejectedValueOnce("offline");
      await send(field);
      expect(field.value).toBe("");
      const next = { ...c, brief: { ...c.brief!, agentSessionId: "replacement" } };
      await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: b.brief!, c: next.brief } }));
      await render([a, b, next], a, view === "tab");
      await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!.click());
      expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(2);
      expect(field.value).toContain("見本の依頼");
      if (view === "column") expect(field.value).toContain("D:/test/demo.png");
      const restored = useComposerStore.getState().mentionTokensBySession.a;
      await send(field);
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["b", "c", "c"]);
      expect(restored).toEqual([{ kind: "session", sessionId: "c", logicalSessionId: c.tab.id, labelSnapshot: c.label }]);
      expect(mocks.handleSocketCommand.mock.calls[2][1].text).toBe(mocks.handleSocketCommand.mock.calls[1][1].text);
    });

    it("keeps a changed recipient through a tab file drop during a partial batch send", async () => {
      const c = recipient("c", "校正");
      prepare([a, b, c], "a");
      for (const target of [b, c]) useComposerStore.getState().addMentionToken("a", {
        kind: "session", sessionId: target.tab.sessionId, logicalSessionId: target.tab.id, labelSnapshot: target.label,
      });
      const field = await render([a, b, c], a, true);
      const pane = document.createElement("div");
      pane.dataset.sessionId = "a";
      const panel = document.createElement("div");
      panel.className = "terminal-transcript-panel--tab";
      panel.dataset.terminalTranscriptSession = "a";
      pane.append(panel);
      document.body.append(pane);
      const last = deferred<{ sent: false; reason: string }>();
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true }).mockReturnValueOnce(last.promise);
      try {
        await send(field);
        expect(field.disabled).toBe(true);
        await act(async () => handleTerminalPathDrop(["D:/memo.txt"], panel));
        await act(async () => last.resolve({ sent: false, reason: "target_changed" }));
        const restored = useComposerStore.getState().mentionTokensBySession.a;
        expect.soft(field.value).toBe("見本の依頼");
        expect.soft(restored).toEqual([{ kind: "session", sessionId: "c", logicalSessionId: c.tab.id, labelSnapshot: c.label }]);
        expect.soft(useToastStore.getState().toasts.at(-1)?.message).toContain("もう一度ドロップ");
        await send(field);
        expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["b", "c", "c"]);
      } finally {
        pane.remove();
      }
    });

    it("restores all changed @ recipients together, excluding possible writes and new members", async () => {
      const c = recipient("c", "校正"), d = recipient("d", "確認中");
      prepare([a, b, c, d], "a", true);
      const field = await render([a, b, c, d], a);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true })
        .mockRejectedValueOnce("offline").mockRejectedValueOnce("offline").mockRejectedValueOnce("offline");
      await send(field);
      expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(4);
      const next = { ...b, brief: { ...b.brief!, agentSessionId: "replacement" } };
      await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: next.brief, c: c.brief!, d: d.brief! } }));
      await render([a, next, c, d, recipient("e", "追加")], a);
      mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason: "target_changed" })
        .mockResolvedValueOnce({ sent: false, reason: "target_changed", writeMayHaveOccurred: true });
      await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!.click());
      expect(field.value).toBe("見本の依頼");
      expect(useComposerStore.getState().mentionTokensBySession.a).toEqual([b, c].map(target => ({
        kind: "session", sessionId: target.tab.sessionId, logicalSessionId: target.tab.id, labelSnapshot: target.label,
      })));
    });

    it.each(["conversation", "kind", "lost", "new draft", "same"] as const)(
      "pins the column retry to the conversation before the failed write (%s)", async change => {
        prepare([a], "a");
        const pending = deferred<{ confirmed: boolean }>();
        mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
        await act(async () => root.render(<FeelHarness override={a} />));
        const field = inputRef.current!;
        await send(field);
        const next = change === "lost" ? undefined : { ...a.brief!,
          ...(change === "kind" ? { agentKind: "claude" } : change === "same"
            ? { sourceRevision: 45, ptyInputRevision: 2 } : { agentSessionId: "another" }) };
        await act(async () => {
          useLiveBriefStore.setState({ briefsBySession: { a: next } });
          root.render(<FeelHarness override={{ ...a, brief: next }} />);
          pending.reject(new Error("offline"));
        });
        if (change === "new draft") await input(field, "次の文");
        await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-optimistic-retry button")!.click());
        if (change === "same") {
          expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(2);
          expect(mocks.handleSocketCommand).toHaveBeenLastCalledWith("pane.send_text", expect.objectContaining({
            sessionId: "a", text: "見本の依頼", expectedAgentKind: "codex", expectedAgentSessionId: "agent-a",
          }));
          return;
        }
        expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
        expect(field.value).toBe(change === "new draft" ? "次の文" : "見本の依頼");
        expect(container.querySelector(".cmux-dashboard-optimistic-retry")?.textContent).toContain("再送できません");
      });

    it.each(["conversation", "writer", "missing"] as const)(
      "retires a rejected direct retry on both surfaces even after resume (%s)", async change => {
        prepare([a], "a");
        const mount = (current: DashboardCardModel) => act(async () => {
          useLiveBriefStore.setState({ briefsBySession: { a: current.brief } });
          root.render(<><FeelHarness override={current} /><AgentTabOptimisticMessages sessionId="a" events={[]} archiveEnabled /></>);
        });
        const buttons = () => container.querySelectorAll<HTMLButtonElement>(".cmux-dashboard-optimistic-retry button");
        await mount(a);
        mocks.handleSocketCommand.mockRejectedValueOnce("offline");
        await send(inputRef.current!);
        const id = useComposerStore.getState().dashboardOptimisticMessagesBySession.a[0].id;
        expect(buttons()).toHaveLength(2);
        if (change === "writer") mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason: "target_changed" });
        else await mount(change === "missing" ? { ...a, neverStarted: true, brief: undefined }
          : { ...a, brief: { ...a.brief!, agentSessionId: "replacement" } });
        await act(async () => buttons()[1].click());
        const notices = container.querySelectorAll(".cmux-dashboard-optimistic-retry");
        expect(notices).toHaveLength(2);
        for (const notice of notices) expect(notice.textContent).toContain(change === "missing" ? "対象が消えた" : "再送できません");
        expect.soft(buttons()).toHaveLength(0);
        if (change !== "missing") {
          expect(inputRef.current!.value).toBe("見本の依頼");
          await send(inputRef.current!);
        }
        await mount(a);
        // A stale click must not submit the old receipt after the original conversation resumes.
        const attempts = change === "missing" ? 1 : change === "writer" ? 3 : 2;
        expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(attempts);
        await act(async () => useComposerStore.getState().requestDashboardOptimisticRetry("a", id));
        expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(attempts);
      });

    it("keeps only temporary failures on the batch retry button after a route change", async () => {
      const c = recipient("c", "校正"), d = recipient("d", "終了"), e = recipient("e", "一時停止");
      const cards = [a, b, c, d, e];
      prepare(cards);
      const field = await render(cards);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true });
      for (let i = 1; i < cards.length; i++) mocks.handleSocketCommand.mockRejectedValueOnce("offline");
      await send(field);
      const retry = () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button");
      expect(retry()?.textContent).toBe("再送 4");
      const next = { ...b, brief: { ...b.brief!, agentSessionId: "replacement" } };
      await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: next.brief, c: c.brief!, e: e.brief! } }));
      await render([a, next, c, e]);
      mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason: "target_changed" })
        .mockResolvedValueOnce({ sent: false, reason: "pending_prompt" });
      await act(async () => retry()!.click());
      expect(field.value).toBe("見本の依頼");
      expect(container.querySelectorAll(".cmux-dashboard-dispatch-result.is-blocked")).toHaveLength(4);
      expect.soft(retry()?.textContent).toBe("再送 1");
      await act(async () => useLiveBriefStore.setState({ briefsBySession: Object.fromEntries(cards.map(x => [x.tab.sessionId, x.brief])) }));
      await render(cards);
      await act(async () => retry()!.click());
      expect(mocks.handleSocketCommand.mock.calls.slice(7).map(([, args]) => args.sessionId)).toEqual(["e"]);
      expect(retry()).toBeNull();
    });

    it("removes the last batch retry if its target disappeared without replacing newer work", async () => {
      prepare([a, b]);
      const field = await render([a, b]);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true }).mockRejectedValueOnce("offline");
      await send(field);
      await input(field, "次の文");
      await render([a]);
      await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!.click());
      expect(field.value).toBe("次の文");
      expect(container.querySelector(".cmux-dashboard-dispatch-result.is-blocked")?.getAttribute("title")).toContain("対象が消えた");
      expect(container.querySelector(".cmux-dashboard-dispatch-results button")).toBeNull();
    });

    it("retires an unwritten target_changed refusal when the original draft is restored", async () => {
      prepare([a], "a");
      await act(async () => root.render(<FeelHarness override={a} />));
      mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, reason: "target_changed" });
      await send(inputRef.current!);
      expect(inputRef.current!.value).toBe("見本の依頼");
      expect(container.querySelector(".cmux-dashboard-optimistic-retry")?.textContent).toContain("再送できません");
      expect(container.querySelector(".cmux-dashboard-optimistic-retry button")).toBeNull();
    });

    it("keeps a target_changed batch member in the draft instead of offering a stale retry", async () => {
      prepare([a, b], "a", true);
      const field = await render([a, b], a);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true })
        .mockResolvedValueOnce({ sent: false, reason: "target_changed" });
      await send(field);
      expect(container.querySelector(".cmux-dashboard-dispatch-result.is-blocked")?.getAttribute("title")).toContain("再送できません");
      expect(container.querySelector(".cmux-dashboard-dispatch-results button")).toBeNull();
      expect(field.value).toBe("見本の依頼");
      expect(useComposerStore.getState().mentionTokensBySession.a).toEqual([
        { kind: "session", sessionId: "b", logicalSessionId: b.tab.id, labelSnapshot: b.label },
      ]);
    });

    it.each(["conversation", "question", "same"] as const)(
      "pins each inbox retry before saving the failed recipient's result (%s)", async change => {
        prepare([a, b]);
        const field = await render([a, b]);
        save.mockResolvedValue("D:/test/demo.png");
        mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true }).mockRejectedValueOnce(new Error("offline"));
        await attach(field, "paste", [png()]);
        await send(field);
        const replacement = { ...b, brief: { ...b.brief!, ...(change === "conversation" ? { agentSessionId: "another" }
          : change === "question" ? { operationalState: "needsHuman", promptEventId: "q", promptHash: "new" }
          : { sourceRevision: 55 }) } };
        await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: replacement.brief } }));
        await render([a, replacement]);
        await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!.click());
        expect(mocks.invoke).not.toHaveBeenCalledWith("send_intervention", expect.anything());
        expect(save).toHaveBeenCalledOnce();
        if (change === "same") {
          expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["a", "b", "b"]);
          expect(mocks.handleSocketCommand).toHaveBeenLastCalledWith("pane.send_text", expect.objectContaining({
            text: mocks.handleSocketCommand.mock.calls[1][1].text, expectedAgentKind: "codex", expectedAgentSessionId: "agent-b",
          }));
          return;
        }
        expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["a", "b"]);
        expect(container.querySelector(".cmux-dashboard-dispatch-result.is-blocked")?.getAttribute("title")).toContain("再送できません");
        expect(field.value).toContain("見本の依頼");
        expect(field.value).toContain("D:/test/demo.png");
        expect(useComposerStore.getState().mentionTokensBySession[inbox]).toBeUndefined();
      });

    it.each(["same", "changed"] as const)("offers only the blocked inbox recipient after partial delivery (%s)", async change => {
      const c = recipient("c", "確認中");
      prepare([a, b, c]);
      const field = await render([a, b, c]);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true })
        .mockResolvedValueOnce({ sent: false, textWritten: false, enterWritten: false })
        .mockResolvedValueOnce({ sent: false, textWritten: true });
      await send(field);
      expect(field.value).toBe("");
      const retry = () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button");
      expect(retry()?.textContent).toBe("再送 1");
      expect(retry()?.getAttribute("aria-label")).toBe("送れていない 1件を送る");
      const next = change === "same" ? b : { ...b, brief: { ...b.brief!, agentSessionId: "replacement" } };
      await act(async () => useLiveBriefStore.setState({ briefsBySession: { a: a.brief!, b: next.brief!, c: c.brief! } }));
      await render([a, next, c, recipient("d", "追加")]);
      await act(async () => retry()!.click());
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId))
        .toEqual(change === "same" ? ["a", "b", "c", "b"] : ["a", "b", "c"]);
      const [report] = Object.values(useReportInboxStore.getState().dispatchBatchesById);
      expect(Object.values(report.membersByAssignmentId).map(member => member.delivery.state))
        .toEqual(["confirmed", change === "same" ? "confirmed" : "blocked", "unconfirmed"]);
      if (change === "same") expect(retry()).toBeNull();
      else expect(field.value).toBe("見本の依頼");
    });

    it("counts failed and blocked inbox recipients together and never retries possible input", async () => {
      const cards = [a, b, recipient("c", "未送信"), recipient("d", "確認中"), recipient("e", "結果待ち")];
      prepare(cards);
      const field = await render(cards);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true })
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ sent: false, textWritten: false })
        .mockResolvedValueOnce({ sent: false, writeMayHaveOccurred: true })
        .mockResolvedValueOnce({ sent: false, enterWritten: true });
      await send(field);
      const retry = container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!;
      expect(retry.textContent).toBe("再送 2");
      await act(async () => retry.click());
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["a", "b", "c", "d", "e", "b", "c"]);
      expect(container.querySelector(".cmux-dashboard-dispatch-results button")).toBeNull();
    });

    it.each([1, 2])("rechecks a terminal request from epoch %i after saving an inbox image", async epoch => {
      const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
      const previous = useSessionAttentionStore.getState().attentionBySession;
      const target: DashboardCardModel = { ...b, brief: { ...b.brief!, telemetryHealth: "ended", telemetryDetail: "readFailed" } };
      prepare([target]);
      const field = await render([target]);
      const pending = deferred<string>();
      save.mockReturnValueOnce(pending.promise);
      mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
      const ask = useAskQuestionStore.getState();
      try {
        await attach(field, "paste", [png()]);
        await send(field);
        expect(save).toHaveBeenCalledOnce();
        await act(async () => {
          useSessionAttentionStore.setState({ attentionBySession: { b: {
            sessionId: "b", sessionEpoch: epoch, attentionId: "question", kind: "input", detail: null,
            sessionRevision: 1, stateSince: NOW, uiState: "waiting", occurrenceOrder: 1,
          } } });
          ask.applyScan("b", { kind: "single", question: "Continue?", multiSelect: false,
            tabs: [], options: [{ index: 1, current: true, role: "option", label: "Yes" }] }, NOW, 1);
        });
        await act(async () => pending.resolve("D:/test/demo.png"));
        if (epoch === 1) {
          expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
          expect(useComposerStore.getState().dashboardImagesBySession[inbox]).toHaveLength(1);
          const [report] = Object.values(useReportInboxStore.getState().dispatchBatchesById);
          expect(Object.values(report.membersByAssignmentId)[0].delivery).toMatchObject({
            state: "blocked", detail: "端末で回答してください。",
          });
        } else {
          expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
          expect(field.value).toBe("");
        }
      } finally {
        await act(async () => ask.clearSession("b"));
        useSessionAttentionStore.setState({ attentionBySession: previous });
      }
    });

    it("rechecks a hidden terminal question before retrying the only unwritten inbox recipient", async () => {
      const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
      const previous = useSessionAttentionStore.getState().attentionBySession;
      const ask = useAskQuestionStore.getState();
      prepare([a, b]);
      const field = await render([a, b]);
      mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: true })
        .mockResolvedValueOnce({ sent: false, textWritten: false })
        .mockResolvedValue({ confirmed: true });
      await send(field);
      const retry = () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button");
      const sentTo = () => mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId);
      expect(sentTo()).toEqual(["a", "b"]);
      expect(retry()?.textContent).toBe("再送 1");
      try {
        await act(async () => {
          useLiveBriefStore.setState({ briefsBySession: {
            a: a.brief!, b: { ...b.brief!, telemetryHealth: "ended", telemetryDetail: "readFailed" },
          } });
          useSessionAttentionStore.setState({ attentionBySession: { b: {
            sessionId: "b", sessionEpoch: 1, attentionId: "question", kind: "input", detail: null,
            sessionRevision: 1, stateSince: NOW, uiState: "waiting", occurrenceOrder: 1,
          } } });
          ask.applyScan("b", { kind: "single", question: "Continue?", multiSelect: false,
            tabs: [], options: [{ index: 1, current: true, role: "option", label: "Yes" }] }, NOW, 1);
        });
        await act(async () => retry()!.click());
        expect(sentTo()).toEqual(["a", "b"]);
        expect(container.querySelector(".cmux-dashboard-dispatch-result.is-blocked")?.getAttribute("title"))
          .toContain("端末で回答してください。");
        expect(retry()?.textContent).toBe("再送 1");
        await act(async () => ask.clearSession("b"));
        await act(async () => retry()!.click());
        expect(sentTo()).toEqual(["a", "b", "b"]);
        expect(retry()).toBeNull();
      } finally {
        await act(async () => ask.clearSession("b"));
        useSessionAttentionStore.setState({ attentionBySession: previous });
      }
    });

    it("clears a partly written batch and retries only the unwritten recipient", async () => {
      prepare([a, b]);
      const field = await render([a, b]);
      save.mockResolvedValue("D:/test/demo.png");
      mocks.handleSocketCommand.mockResolvedValueOnce({ sent: false, writeMayHaveOccurred: true }).mockRejectedValueOnce("offline");
      await attach(field, "paste", [png()]);
      await send(field);
      expect(field.value).toBe("");
      expect(useComposerStore.getState().dashboardImagesBySession[inbox]).toBeUndefined();
      expect(useComposerStore.getState().mentionTokensBySession[inbox]).toBeUndefined();
      await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-dispatch-results button")!.click());
      expect(mocks.handleSocketCommand.mock.calls.map(([, args]) => args.sessionId)).toEqual(["a", "b", "b"]);
    });

    it("keeps text, mention and image when a shared draft is sent from a tab", async () => {
      prepare([a, b], "a");
      useComposerStore.getState().addMentionToken("a", { kind: "session", logicalSessionId: b.tab.id, sessionId: "b", labelSnapshot: b.label });
      const image = png();
      useComposerStore.getState().setDashboardImages("a", [image]);
      const field = await render([a, b], a, true);
      await send(field);
      await act(async () => container.querySelector<HTMLButtonElement>(".cmux-dashboard-composer-send")!.click());
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(field.value).toBe("見本の依頼");
      expect(useComposerStore.getState().dashboardImagesBySession.a).toEqual([image]);
      expect(useComposerStore.getState().mentionTokensBySession.a).toHaveLength(1);
      expect(container.textContent).toContain("未送信の画像");
      await act(async () => useComposerStore.getState().setDashboardImages("a", []));
      await send(field);
      expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", expect.objectContaining({ sessionId: "b" }));
    });
  });

  it("retains the prepared paths for matching but replaces two local thumbnails with a single archived turn", async () => {
    const current = card();
    current.agentKind = "claude";
    current.tab.agentKind = "claude";
    useWorkspaceListStore.setState({workspaces:[current.workspace]});
    useSettingsStore.setState({conversationHistoryMode:"agent-wheel"});
    mocks.mappings.mockResolvedValue({"session-feel":{agent_kind:"claude",session_id:"image-session"}});
    save.mockResolvedValueOnce("D:/test/first.png").mockResolvedValueOnce("D:/test/second.jpg");
    let recorded = false;
    const pendingImage = deferred<ArrayBuffer>();
    const callbacks: Array<(entries:{isIntersecting:boolean}[]) => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof callbacks[number]) { callbacks.push(cb); }
      observe() {}
      disconnect() {}
    });
    mocks.invoke.mockImplementation(async (cmd:string, args:unknown) => {
      if (cmd === "save_dashboard_attachment") return save(args);
      if (cmd === "read_transcript_history_image") return pendingImage.promise;
      if (!["open_transcript_history","refresh_transcript_history_tail","read_transcript_history_page"].includes(cmd)) return null;
      return { readerId:"receipt-reader",sourceGeneration:"images",snapshotEnd:recorded?"100":"0",items:recorded?[{
        occurrenceId:"images:0",sourceStart:"0",sourceEnd:"100",slot:0,kind:"user",timestamp:NOW+1,
        text:"[Image #10] [Image #11] 比べて", images:[{id:"first",mime:"image/png"},{id:"second",mime:"image/jpeg"}],
        bodyRef:null,callId:null,tool:null,target:null,aliases:[],
      }]:[],olderCursor:null,newerCursor:"tail",latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[] };
    });
    await act(async () => root.render(<FeelHarness override={current} />));
    const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
    await input(field, "比べて");
    await attach(field, "paste", [png(),jpeg()]);
    await send(field);
    const receipt = container.querySelector("[data-dashboard-optimistic-message]")!;
    expect(receipt.textContent).not.toContain("D:/test/");
    expect(receipt.querySelectorAll("img")).toHaveLength(2);
    expect(useComposerStore.getState().dashboardOptimisticMessagesBySession["session-feel"][0].text).toBe("比べて\nD:/test/first.png\nD:/test/second.jpg");
    await act(async () => { recorded = true; await vi.advanceTimersByTimeAsync(1500); });
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(container.querySelectorAll("[data-archive-row] img")).toHaveLength(2);
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "read_transcript_history_image")).toBe(false);
    await act(async () => callbacks.forEach(cb => cb([{isIntersecting:true}])));
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
    expect(container.querySelectorAll("[data-archive-row] .is-user")).toHaveLength(1);
    expect(container.querySelectorAll("[data-archive-row] img")).toHaveLength(2);
    expect(container.textContent).not.toMatch(/D:\/test\/|\[Image #/);
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(1);
    await act(async () => pendingImage.resolve(new ArrayBuffer(0)));
  });

  it.each(["paste", "drop", "native"] as const)("explains refused image %s while a text send is pending", async kind => {
    const field = await renderFeel();
    const pending = deferred<unknown>();
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    await input(field, "first");
    await send(field);
    expect(field.disabled).toBe(false);
    await input(field, "next");
    if (kind === "native") await act(async () => { routeReplyImageDrop(["D:/test.png"], field); });
    else expect(await attach(field, kind, [png()])).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("送信の確認");
    expect(field.value).toBe("next");
    expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
    await act(async () => pending.resolve({ confirmed: true }));
    await attach(field, "paste", [png()]);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelectorAll(".cmux-dashboard-reply-image")).toHaveLength(1);
  });

  it.each(["send", "question"])("explains a discarded image read interrupted by a %s", async kind => {
    const field = await renderFeel();
    const file = deferred<Response>();
    vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => "asset:" + path });
    vi.stubGlobal("fetch", vi.fn(() => file.promise));
    await act(async () => { routeReplyImageDrop(["D:/test.png"], field); });
    const id = target.tab.sessionId;
    const ask = useAskQuestionStore.getState();
    try {
      if (kind === "send") {
        const owner = Symbol();
        const store = useComposerStore.getState();
        await act(async () => { store.setPendingSend(id, owner, "drafting"); });
        await act(async () => { store.setPendingSend(id, owner, false); });
      } else {
        await act(async () => ask.applyScan(id, { kind: "single", question: "Continue?", multiSelect: false,
          tabs: [], options: [{ index: 1, current: true, role: "option", label: "Yes" }] }, NOW, 1));
      }
      await act(async () => file.resolve({ ok: true, headers: new Headers(), blob: async () => png() } as Response));
      expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("もう一度");
    } finally {
      await act(async () => ask.clearSession(id));
    }
  });

  it("keeps the hint in place through the first press on the image, attachment and recipient controls", async () => {
    const field = await renderFeel();
    await input(field, "draft");
    await attach(field, "paste", [png()]);
    await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
      kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
    }));
    await act(async () => field.focus());
    const composer = field.closest(".cmux-dashboard-composer")!;
    const press = (node: Element, button = 0) => {
      const down = new MouseEvent("mousedown", { button, bubbles: true, cancelable: true });
      node.dispatchEvent(down);
      return down.defaultPrevented;
    };
    const remove = composer.querySelector<HTMLButtonElement>('[aria-label="画像1を外す"]')!;
    const recipient = composer.querySelector<HTMLButtonElement>(".cmux-dashboard-mention-token button")!;
    expect(press(field)).toBe(false);
    expect(press(remove, 2)).toBe(false);
    for (const node of [remove.querySelector("svg")!, composer.querySelector(".cmux-image-thumb img")!,
      composer.querySelector(".cmux-dashboard-reply-attach svg")!, recipient, composer.querySelector(".cmux-composer-send")!]) {
      expect(press(node)).toBe(true);
    }
    expect(composer.querySelector(".cmux-composer-hint.is-visible")).not.toBeNull();
    await act(async () => remove.click());
    expect(composer.querySelector(".cmux-dashboard-reply-image")).toBeNull();
    expect(document.activeElement).toBe(field);
    await act(async () => recipient.click());
    expect(composer.querySelector(".cmux-dashboard-mention-token")).toBeNull();
    expect(field.value).toBe("draft");
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("leaves keyboard focus and activation on the image button alone", async () => {
    const field = await renderFeel();
    await attach(field, "paste", [png()]);
    const remove = container.querySelector<HTMLButtonElement>('[aria-label="画像1を外す"]')!;
    await act(async () => remove.focus());
    expect(document.activeElement).toBe(remove);
    expect(remove.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(true);
    for (const key of ["Tab", "Enter", " "]) {
      expect(remove.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))).toBe(true);
    }
    await act(async () => remove.click());
    expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("pastes, drops, removes, then sends one Codex prompt after both saves", async () => {
    const field = await renderFeel();
    await input(field, "比較してください");
    expect(await attach(field, "paste", [])).toBe(false);
    expect(await attach(field, "paste", [png()])).toBe(true);
    expect(await attach(field, "drop", [jpeg(), png()])).toBe(true);
    expect(container.querySelectorAll(".cmux-dashboard-reply-image img")).toHaveLength(3);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="画像1を外す"]')!.click());
    expect(container.querySelectorAll(".cmux-dashboard-reply-image img")).toHaveLength(2);
    expect(revoke).toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    const last = deferred<string>();
    save.mockResolvedValueOnce("D:/test/a.jpg").mockReturnValueOnce(last.promise);
    await send(field);
    expect(save.mock.calls.map(([args]) => args)).toEqual([
      { mime: "image/jpeg", data: "aW1hZ2U=" }, { mime: "image/png", data: "aW1hZ2U=" },
    ]);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    await act(async () => last.resolve("D:/test/b.png"));
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", {
      sessionId: "session-feel", text: "比較してください\x1b[13;2uD:/test/a.jpg\x1b[13;2uD:/test/b.png", enter: true,
    });
    expect(field.value).toBe("");
    expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
  });
  it.each(["direct", "mention"])("shows the image timeout instruction in normal text for %s", async mode => {
    const message = "画像の読み込みを確認できないまま Enter を送りました。端末の入力欄に文が残っていないか確認してください。自動では再送しません";
    save.mockResolvedValueOnce("D:/test/photo.png");
    mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: false, enterWritten: true, attempts: 1,
      reason: "image_load_unconfirmed", message });
    const field = await renderFeel();
    if (mode === "mention") await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
      kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
    }));
    await input(field, "check image");
    await attach(field, "paste", [png()]);
    await send(field);
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
    const note = container.querySelector<HTMLElement>(".cmux-dashboard-composer-note");
    expect(note?.textContent).toContain(message);
    expect(note?.closest(".is-error, .cmux-dashboard-sr-only")).toBeNull();
    expect(note?.querySelector(".cmux-dashboard-sr-only")).toBeNull();
    expect(note?.getAttribute("role")).toBe("status");
  });

  it.each(["direct", "mention"])("notifies only unresolved agent sends (%s)", async mode => {
    const remaining = "文が Codex の入力欄に残っていて、まだ送られていません。端末を開き、文を確かめてから Enter を押してください。";
    const unknown = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
    const field = await renderFeel();
    for (const result of [null, unknown, remaining]) {
      let finish!: (message: string | null) => void;
      const delayed = new Promise<string | null>(resolve => { finish = resolve; });
      mocks.handleSocketCommand.mockResolvedValueOnce({ ok: false, confirmed: false, reason: "submit_unconfirmed",
        checkDelivery: () => delayed });
      if (mode === "mention") await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
        kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
      }));
      await input(field, "check text");
      await send(field);
      expect(useToastStore.getState().toasts).toHaveLength(result === remaining ? 1 : 0);
      await act(async () => finish(result));
      expect(field.value).toBe("");
      expect(useToastStore.getState().toasts.map(t => t.message)).toEqual(
        result === remaining ? [expect.stringContaining(unknown), expect.stringContaining(remaining)]
          : result ? [expect.stringContaining(unknown)] : []);
    }
    expect(mocks.handleSocketCommand).toHaveBeenCalledTimes(3);
  });

  it.each(["column", "mention", "before"])("distinguishes the owner window deadline (%s)", async mode => {
    const { SocketCommandDeadlineError } = await import("../../src/lib/socketCommandWindows");
    mocks.handleSocketCommand.mockRejectedValueOnce(new SocketCommandDeadlineError("pane.send_text",
      mode === "before" ? "before_dispatch" : "after_dispatch"));
    const field = await renderFeel();
    if (mode === "mention") await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
      kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
    }));
    await input(field, "check once");
    await send(field);
    const detail = "届いたか確認できません。端末を確かめてください。";
    if (mode === "before") {
      expect(container.querySelector(".cmux-dashboard-optimistic-retry button")).not.toBeNull();
    } else {
      expect(field.value).toBe("");
      expect(container.querySelector(".cmux-dashboard-optimistic-retry button, .cmux-dashboard-dispatch-results button")).toBeNull();
      if (mode === "mention") {
        expect(container.querySelector(".cmux-dashboard-dispatch-result.is-unconfirmed")).not.toBeNull();
        expect(useToastStore.getState().toasts.map(t => t.message)).toEqual([expect.stringContaining(detail)]);
      } else {
        const note = container.querySelector(".cmux-dashboard-composer-note");
        expect(note?.textContent).toBe(detail);
        expect(note?.querySelector(".cmux-dashboard-sr-only")).toBeNull();
        expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[target.tab.sessionId][0]).toMatchObject({ state: "sent" });
      }
    }
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it("silently retires a mention check without marking the earlier text confirmed or offering a retry", async () => {
    const field = await renderFeel();
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    mocks.handleSocketCommand.mockResolvedValueOnce({ ok: false, confirmed: false, reason: "submit_unconfirmed",
      checkDelivery: () => delayed });
    await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
      kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
    }));
    await input(field, "first");
    await send(field);
    await input(field, "next draft");
    await act(async () => finish());
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(field.value).toBe("next draft");
    expect(container.querySelector(".cmux-dashboard-dispatch-result.is-unconfirmed")).not.toBeNull();
    expect(container.querySelector(".cmux-dashboard-dispatch-results button")).toBeNull();
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
  });

  it("keeps other unconfirmed notes screen-reader only", async () => {
    mocks.handleSocketCommand.mockResolvedValueOnce({ confirmed: false, reason: "submit_unconfirmed" });
    const field = await renderFeel();
    await input(field, "check text");
    await send(field);
    expect(container.querySelector(".cmux-dashboard-composer-note .cmux-dashboard-sr-only")).not.toBeNull();
  });

  it("keeps both images and the text if the second save fails", async () => {
    const field = await renderFeel();
    await input(field, "送信前の確認");
    await attach(field, "paste", [png(), jpeg()]);
    save.mockResolvedValueOnce("D:/test/a.png").mockRejectedValueOnce("保存先に空きがありません");
    await send(field);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("保存先に空きがありません");
    expect(field.value).toBe("送信前の確認");
    expect(container.querySelectorAll(".cmux-dashboard-reply-image img")).toHaveLength(2);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(container.querySelector("[data-dashboard-optimistic-message]")).toBeNull();
  });
  it("rejects an invalid batch and limits the total to four across input methods", async () => {
    const field = await renderFeel();
    await attach(field, "drop", [png(), new File(["x"], "bad.svg", { type: "image/svg+xml" })]);
    expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("WebP");
    const huge = png();
    Object.defineProperty(huge, "size", { value: 10 * 1024 * 1024 + 1 });
    await attach(field, "paste", [huge]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("10 MB");
    await attach(field, "paste", [png(), jpeg()]);
    await attach(field, "drop", [new File(["a"], "a.gif", { type: "image/gif" }), new File(["b"], "b.webp", { type: "image/webp" })]);
    await attach(field, "paste", [png()]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("4枚");
    expect(container.querySelectorAll(".cmux-dashboard-reply-image")).toHaveLength(4);
    expect(save).not.toHaveBeenCalled();
  });
  it.each([["D:/資料.png"], ["D:/図.jpg", "D:/資料.png"]])("inserts image-suffixed folders as paths with the full drop (%s)", async (...paths) => {
    const field = await renderFeel();
    await input(field, "確認対象です");
    field.setSelectionRange(2, 4);
    const directory = vi.spyOn(ipc, "isDirectory").mockImplementation(async path => path === "D:/資料.png");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      await act(async () => { routeReplyImageDrop(paths, field); });
      expect(field.value).toBe('確認 ' + paths.map(path => JSON.stringify(path)).join(" ") + ' です');
      expect(container.querySelector("[role=alert]")).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    } finally {
      directory.mockRestore();
    }
  });

  it("does not replace newer text while checking a dropped image-suffixed folder", async () => {
    const field = await renderFeel();
    await input(field, "draft");
    const pending = deferred<boolean>();
    const directory = vi.spyOn(ipc, "isDirectory").mockReturnValue(pending.promise);
    try {
      await act(async () => { routeReplyImageDrop(["D:/資料.png"], field); });
      await input(field, "changed");
      await act(async () => pending.resolve(true));
      expect(field.value).toBe("changed");
      expect(container.querySelector("[role=alert]")?.textContent).toContain("もう一度ドロップ");
    } finally {
      directory.mockRestore();
    }
  });

  it.each(["MacIntel", "Linux x86_64"])("keeps a literal backslash in a %s filename when inserting dropped paths", async platform => {
    vi.stubGlobal("navigator", { platform });
    const field = await renderFeel();
    const path = "/Users/sample/資料\\メモ.txt";
    await act(async () => { routeReplyImageDrop([path], field); });
    expect(JSON.parse(field.value)).toBe(path);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });

  it("inserts a dropped folder and files at the selection without reading or sending", async () => {
    const field = await renderFeel();
    await input(field, "確認対象です");
    field.setSelectionRange(2, 4);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await act(async () => { routeReplyImageDrop(["D:\\作業 1", "D:/図.png", "D:/文書.pdf"], field); });
    expect(field.value).toBe(`確認 "D:/作業 1" "D:/図.png" "D:/文書.pdf" です`);
    expect(fetch).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  });
  it("leaves Mac Option+V to character input and accepts normal Command+V paste", async () => {
    const read = vi.fn();
    vi.stubGlobal("navigator", { platform: "MacIntel", clipboard: { read } });
    const field = await renderFeel();
    await act(async () => field.focus());
    const option = new KeyboardEvent("keydown", { key: "√", code: "KeyV", altKey: true, bubbles: true, cancelable: true });
    const command = new KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => { field.dispatchEvent(option); field.dispatchEvent(command); });
    expect(option.defaultPrevented).toBe(false);
    expect(command.defaultPrevented).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(container.querySelector(".cmux-dashboard-reply-attach")?.getAttribute("title")).toContain("⌘V");
    expect(await attach(field, "paste", [png()])).toBe(true);
    expect(container.querySelectorAll(".cmux-dashboard-reply-image img")).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps text paste native and pastes a clipboard image only for an explicit Alt+V", async () => {
    const field = await renderFeel();
    const read = vi.fn(async () => [{ types: ["text/plain", "image/png"], getType: async () => png() }]);
    vi.stubGlobal("navigator", { clipboard: { read } });
    await act(async () => field.focus());
    expect(await attach(field,"paste",[])).toBe(false);
    const press = (extra: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent("keydown", { key:"v", code:"KeyV", bubbles:true, cancelable:true, ...extra }));
    await act(async () => { press({ctrlKey:true}); press({altKey:true,repeat:true}); press({altKey:true,isComposing:true}); });
    expect(read).not.toHaveBeenCalled();
    await act(async () => { expect(press({altKey:true})).toBe(false); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".cmux-dashboard-reply-image img")).toHaveLength(1);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("drops stale image results after switching away and back", async () => {
    const field = await renderFeel();
    const load = deferred<Response>();
    vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path:string) => "asset:" + path });
    vi.stubGlobal("fetch", vi.fn(() => load.promise));
    await act(async () => { routeReplyImageDrop(["D:/test/input.gif"], field); });
    const other = card("other", "other-session");
    await act(async () => root.render(<ReplyComposer card={other} inputRef={inputRef} mentionTargets={[other]} />));
    await act(async () => root.render(<ReplyComposer card={target} inputRef={inputRef} mentionTargets={[target]} />));
    await act(async () => load.resolve({ ok:true, headers:new Headers(), blob:async () => new Blob(["gif"]) } as Response));
    expect(useComposerStore.getState().dashboardImagesBySession).toEqual({});
  });
  it("routes a native Windows drop to this draft and supports an image-only message", async () => {
    const field = await renderFeel();
    const load = deferred<Response>();
    vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => "asset:" + path });
    vi.stubGlobal("fetch", vi.fn(() => load.promise));
    expect(routeReplyImageDrop(["D:/test/other.png"], document.body)).toBe(false);
    await act(async () => { expect(routeReplyImageDrop(["D:/test/input.gif"], field)).toBe(true); });
    await send(field);
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    await act(async () => load.resolve({ ok: true, headers: new Headers(), blob: async () => new Blob(["gif"]) } as Response));
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("input.gif");
    save.mockResolvedValueOnce("D:/test/result.gif");
    await send(field);
    expect(mocks.handleSocketCommand).toHaveBeenCalledExactlyOnceWith("pane.send_text", {
      sessionId: "session-feel", text: "D:/test/result.gif", enter: true,
    });
  });
  it("cancels dispatch when the selected session changes during a save", async () => {
    const field = await renderFeel();
    await input(field, "check image");
    await attach(field, "paste", [png()]);
    const pending = deferred<string>();
    save.mockReturnValueOnce(pending.promise);
    await send(field);
    const other = card("other", "other-session");
    await act(async () => root.render(<ReplyComposer card={other} inputRef={inputRef} mentionTargets={[other]} />));
    await act(async () => pending.resolve("D:/test/a.png"));
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(container.querySelector(".cmux-dashboard-reply-image")).toBeNull();
    expect(useComposerStore.getState().dashboardImagesBySession["session-feel"]).toHaveLength(1);
    expect(useComposerStore.getState().draftBySession["session-feel"]).toBe("check image");
    expect(useToastStore.getState().toasts.map(item => item.message)).toEqual([
      "「Target」の入力欄からの画像つきの送信は取りやめました。文と画像は、その入力欄に残っています。",
    ]);
  });

  it.each([true, false])("reports a failed save where it can be seen, column closed = %s", async closed => {
    const field = await renderFeel();
    await input(field, "check image");
    await attach(field, "paste", [png()]);
    const pending = deferred<string>();
    save.mockReturnValueOnce(pending.promise);
    await send(field);
    if (closed) await act(async () => root.render(null));
    await act(async () => pending.reject(new Error("保存できません。")));
    expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
    expect(useComposerStore.getState().draftBySession["session-feel"]).toBe("check image");
    expect(useComposerStore.getState().dashboardImagesBySession["session-feel"]).toHaveLength(1);
    expect(useToastStore.getState().toasts.map(item => item.message)).toEqual(closed ? [
      "「Target」の入力欄から画像を送信できませんでした。 保存できません。 文と画像は、その入力欄に残っています。",
    ] : []);
    if (!closed) expect(container.textContent).toContain("画像を送信できませんでした。 保存できません。");
  });

  it.each(["direct", "mention"])("reports the image timeout after the column closes for %s", async mode => {
    const message = "画像の読み込みを確認できないまま Enter を送りました。";
    const pending = deferred<unknown>();
    save.mockResolvedValueOnce("D:/test/photo.png");
    mocks.handleSocketCommand.mockReturnValueOnce(pending.promise);
    const field = await renderFeel();
    if (mode === "mention") await act(async () => useComposerStore.getState().addMentionToken(target.tab.sessionId, {
      kind: "session", logicalSessionId: target.tab.id, sessionId: target.tab.sessionId, labelSnapshot: target.label,
    }));
    await input(field, "check image");
    await attach(field, "paste", [png()]);
    await send(field);
    await act(async () => root.render(null));
    await act(async () => pending.resolve({ confirmed: false, enterWritten: true, attempts: 1,
      reason: "image_load_unconfirmed", message }));
    expect(mocks.handleSocketCommand).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts.map(item => item.message)).toEqual([`「Target」: ${message}`]);
  });
});
