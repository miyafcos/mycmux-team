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

import { useSettingsStore } from "../../src/stores/settingsStore";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { routeReplyImageDrop } from "../../src/components/dashboard/replyImages";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { SemanticEventEnvelope } from "../../src/lib/livebrief";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { usePaneDragStore } from "../../src/stores/paneDragStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../src/stores/dashboardViewStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { AgentTabOptimisticMessages } from "../../src/components/terminal/AgentTabConversationControls";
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

    it("sends a guarded image answer when the same question is refreshed during saving", async () => {
      const question = { ...a, brief: { ...a.brief!, operationalState: "needsHuman" as const,
        promptEventId: "q", promptHash: "prompt", sourceRevision: 1, lastSuccessfulReadAt: NOW } };
      prepare([question], "a");
      const store = useComposerStore.getState();
      store.setCommandKind("a", "answer-forward");
      store.setQuestionGuard("a", { agentKind: "codex", agentSessionId: "agent-a", questionId: "q", revision: 1 });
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
      }));
      expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
      expect(field.value).toBe("");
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
