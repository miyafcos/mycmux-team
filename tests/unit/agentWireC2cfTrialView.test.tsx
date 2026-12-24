// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { listen } from "@tauri-apps/api/event";
import { resolve } from "node:path";
import * as routing from "../../src/components/dashboard/askQuestionRouting";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardView } from "../../src/components/dashboard/DashboardView";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import { paneToolbarStrings, terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { openTrialConversation, selectTrialTab, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import * as replyImages from "../../src/components/dashboard/replyImages";
import * as socketCommands from "../../src/components/layout/socketCommands";
import { useComposerStore } from "../../src/stores/composerStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { DEFAULT_JEV_SETTINGS } from "../../src/stores/jevSettingsStore";
import { DASHBOARD_INBOX_COLUMN_ID, useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import type { AgentWireTabProjection } from "../../src/lib/agentWireProduct";
import type { Workspace } from "../../src/types";

const native = vi.hoisted(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "sample-proof";
  return { invoke: vi.fn() };
});
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false, invoke: native.invoke, Channel: class {},
  convertFileSrc: (path: string) => path,
}));
vi.mock("@tauri-apps/api/event", async original => ({ ...await original<object>(), listen: vi.fn(async () => () => {}) }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(),
  onSavepointPublishProgress: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("../../src/stores/liveBriefStore", async original => ({ ...await original<object>(),
  connectLiveBriefStore: () => () => {}, syncDashboardEvents: vi.fn(), stopEventPolling: vi.fn(),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  default: () => null, hasMountedTerminal: () => false, hasTerminalBuffer: () => false,
  getTerminalWriteCounter: () => 0,
}));

const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const tab: AgentWireTabProjection = { place, tabId: "trial-tab", allocation: "trial-allocation", activity: "stopped", hasHistory: true };
const workspace: Workspace = {
  id: place.workspaceId, name: "Sample", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{ id: place.paneId, activeTabId: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter",
    tabs: [{ id: "ordinary-tab", sessionId: "ordinary-session", agentId: "shell-starter", type: "terminal" }] }],
};
let host: HTMLDivElement;
let root: Root;

function CurrentWindow() {
  const pane = useWorkspaceListStore(state => state.workspaces[0]!.panes[0]!);
  const dashboardOpen = useDashboardViewStore(state => state.open);
  return <>
    <TerminalPane pane={pane} workspaceId={workspace.id} />
    {dashboardOpen && <DashboardView onClose={() => {}} />}
  </>;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  native.invoke.mockImplementation(async (_command, args) => {
    if (_command === "get_jev_settings") return DEFAULT_JEV_SETTINGS;
    if (_command === "agent_wire_history") {
      const row = { type: "response_item", payload: { type: "message", role: "assistant", content: "Saved reply" } };
      const end = String(new TextEncoder().encode(JSON.stringify(row) + "\n").length);
      const boundary = { subscriptionId: "sample-archive", fixedEnd: end, liveAfter: "0" };
      const page = { start: "0", next: end, boundary, records: [{ start: "0", end, row }] };
      return { lease: "sample-lease", pending: false, boundary, page };
    }
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args?.request?.action === "conversation") return { tabId: tab.tabId, activity: "stopped", draft: "", hasHistory: true };
    return null;
  });
  if (useWorkspaceListStore.getState().workspaces[0] !== workspace) {
    useWorkspaceListStore.setState(state => ({
      workspaces: [workspace], activeWorkspaceId: workspace.id, layoutRevision: state.layoutRevision + 1,
    }));
  }
  useTrialConversationStore.setState({ tabs: [tab], ready: true, entries: {}, selection: {}, closed: null, error: undefined });
  useDashboardViewStore.getState().close();
  selectTrialTab(place, tab.tabId);
  host = document.createElement("div");
  host.dataset.cmuxThemedRoot = "true";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<CurrentWindow />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Codex sign-in guidance", () => {
  const signedOut = "trial_login_required";
  const signIn = "Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。";
  function onStart(respond: () => unknown) {
    const ordinary = native.invoke.getMockImplementation()!;
    native.invoke.mockClear().mockImplementation(async (command, args) =>
      command === "agent_wire_start" ? respond() : ordinary(command, args));
  }
  const start = () => act(async () => { await openTrialConversation(place); });
  const entry = () => useTrialConversationStore.getState().entries[tab.tabId];
  const tabAlert = () => host.querySelector('[data-trial-conversation] [role="alert"]')?.textContent;

  it.each(["exception", "reason"])("keeps a new start's %s in the window until a start succeeds if no tab exists", async kind => {
    let first = true;
    onStart(() => {
      if (!first) return { tabId: tab.tabId };
      if (kind === "reason") return { reason: signedOut };
      throw signedOut;
    });
    await start();
    expect(useTrialConversationStore.getState().error).toBe(signIn);
    expect(entry()?.error).toBeUndefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(signIn);
    expect(tabAlert()).toBeUndefined();
    await act(async () => root.render(null));
    await act(async () => root.render(<CurrentWindow />));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(signIn);
    first = false;
    await start();
    expect(useTrialConversationStore.getState().error).toBeUndefined();
    expect(host.textContent).not.toContain(signIn);
    const tries = native.invoke.mock.calls.filter(([name]) => name === "agent_wire_start");
    expect(tries[1]![1].request.operation).toBe(tries[0]![1].request.operation);
  });

  it.each(["exception", "reason"])("keeps a resumed tab's %s across tab switches until resume succeeds", async kind => {
    let first = true;
    onStart(() => {
      if (!first) return { tabId: tab.tabId };
      if (kind === "reason") return { tabId: tab.tabId, reason: signedOut };
      throw new Error(signedOut);
    });
    const resume = () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "会話を続ける")!;
    await act(async () => resume().click());
    expect(entry()?.error).toBe(signIn);
    expect(useTrialConversationStore.getState().error).toBeUndefined();
    expect(tabAlert()).toBe(signIn);
    expect(host.textContent!.split(signIn)).toHaveLength(2);
    await act(async () => selectTrialTab(place));
    expect(host.textContent).not.toContain(signIn);
    await act(async () => selectTrialTab(place, tab.tabId));
    expect(tabAlert()).toBe(signIn);
    first = false;
    await act(async () => resume().click());
    expect(entry()?.error).toBeUndefined();
    expect(host.textContent).not.toContain(signIn);
  });

  it("records a refusal received while the tab is hidden and shows it on return", async () => {
    let finish!: () => void;
    onStart(() => new Promise((_, reject) => { finish = () => reject(signedOut); }));
    let pending!: Promise<void>;
    await act(async () => { pending = openTrialConversation(place, tab.tabId); });
    await act(async () => selectTrialTab(place));
    await act(async () => { finish(); await pending; });
    expect(entry()?.error).toBe(signIn);
    expect(host.textContent).not.toContain(signIn);
    await act(async () => selectTrialTab(place, tab.tabId));
    expect(tabAlert()).toBe(signIn);
  });

  it("discards a sign-in refusal from an account replaced before the reply", async () => {
    let finish!: () => void;
    onStart(() => new Promise((_, reject) => { finish = () => reject(signedOut); }));
    let pending!: Promise<void>;
    await act(async () => { pending = openTrialConversation(place); });
    const notice = [...vi.mocked(listen).mock.calls].reverse().find(([name]) => name === "mycmux://agent-wire-notice")![1];
    await act(async () => { notice({ payload: { accountChanged: { agent: "codex" } } } as never); });
    await act(async () => { finish(); await pending; });
    expect(useTrialConversationStore.getState().error).toBeUndefined();
    expect(host.textContent).not.toContain(signIn);
  });
});

it("C2CR-004 opens the dashboard on the trial tab selected in the pane menu", async () => {
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="' + terminalPaneStrings.paneActions + '"]')!;
  await act(async () => trigger.click());
  const options = Array.from(host.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
  const action = options.find(item => item.textContent?.trim() === paneToolbarStrings.openInDashboard)!;
  expect(action).toBeTruthy();
  await act(async () => action.click());
  expect(host.querySelector('[data-dashboard-trial-tab="trial-tab"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(useDashboardViewStore.getState().chatColumnTabIds).not.toContain("ordinary-tab");
});

it("C2CR-005 displays a newly activated ordinary tab in a pane that showed a trial", async () => {
  expect(host.querySelector("[data-trial-conversation]")).not.toBeNull();
  await act(async () => useWorkspaceLayoutStore.getState().addTabToPane(place.workspaceId, place.paneId, "shell-starter"));
  expect(host.querySelector("[data-trial-conversation]")).toBeNull();
  expect(host.querySelector<HTMLElement>("[data-agent-tab-content]")?.style.display).not.toBe("none");
  expect(useWorkspaceListStore.getState().workspaces[0]!.panes[0]!.activeTabId).not.toBe("ordinary-tab");
});

describe("trial dashboard switching", () => {
  const sender = { id: "sender", sessionId: "s-sender", label: "Sender", agentId: "codex", agentKind: "codex", type: "terminal" } as const;
  const other = { id: "other", sessionId: "s-other", label: "Other", agentId: "claude", agentKind: "claude", type: "terminal" } as const;
  const shell = () => host.querySelector<HTMLElement>(".cmux-dashboard-chat-columns-shell")!;
  const click = async (selector: string) => act(async () => host.querySelector<HTMLElement>(selector)!.click());
  const openTrial = async () => {
    await click("[data-dashboard-trial-tab]");
    expect(shell().hidden).toBe(true);
  };
  const returnToColumns = () => click(".trial-dashboard-tabs button:not([data-dashboard-trial-tab])");

  beforeEach(async () => {
    const pane = { ...workspace.panes[0]!, activeTabId: sender.id, sessionId: sender.sessionId,
      agentId: sender.agentId, tabs: [sender, other] };
    await act(async () => {
      useWorkspaceListStore.setState(state => ({
        workspaces: [{ ...workspace, panes: [pane] }], layoutRevision: state.layoutRevision + 1,
      }));
      usePaneMetadataStore.setState({ lastLogAt: { [sender.sessionId]: Date.now(), [other.sessionId]: Date.now() } });
      useTrialConversationStore.setState({ dashboardTabId: undefined });
      useDashboardViewStore.setState({ open: true, selectedTabId: sender.id, chatColumnTabIds: [sender.id],
        activeChatColumn: 0, minimapCollapsed: false, pinnedChatColumnTabIds: [] });
      root.render(<DashboardView onClose={useDashboardViewStore.getState().close} />);
    });
  });

  afterEach(async () => {
    await act(async () => root.render(null));
    vi.restoreAllMocks();
    useAskQuestionStore.getState().resetForTests();
    useComposerStore.setState(useComposerStore.getInitialState(), true);
    usePaneMetadataStore.setState({ lastLogAt: {} });
  });

  it.each(["conversation", "inbox"])("keeps the %s @ batch results when returning from a trial", async kind => {
    const send = vi.spyOn(socketCommands, "handleSocketCommand").mockResolvedValue({ confirmed: true });
    const inbox = kind === "inbox";
    const id = inbox ? DASHBOARD_INBOX_COLUMN_ID : sender.sessionId;
    await act(async () => {
      if (inbox) useDashboardViewStore.getState().toggleChatColumn(DASHBOARD_INBOX_COLUMN_ID);
      const composer = useComposerStore.getState();
      composer.setDraft(id, "request");
      composer.addMentionToken(id, { kind: "session", logicalSessionId: other.id,
        sessionId: other.sessionId, labelSnapshot: other.label });
    });
    await click("[data-dashboard-chat-column='" + (inbox ? id : sender.id) + "'] .cmux-dashboard-composer-send");
    const result = () => shell().querySelector(".cmux-dashboard-dispatch-result.is-confirmed")?.textContent ?? "";
    expect(result()).toContain("@Other");
    await openTrial();
    await returnToColumns();
    expect(result()).toContain("@Other");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["drop", "paste"])("finishes a pending image %s in its original column during a trial", async kind => {
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:fixture"; }
      static revokeObjectURL() {}
    });
    let finish!: (files: File[]) => void;
    const pending = new Promise<File[]>(resolve => { finish = resolve; });
    const read = vi.spyOn(replyImages, kind === "drop" ? "droppedReplyImages" : "clipboardReplyImages").mockReturnValue(pending);
    const field = shell().querySelector("textarea")!;
    await act(async () => {
      field.focus();
      if (kind === "drop") replyImages.routeReplyImageDrop(["image.png"], field);
      else field.dispatchEvent(new KeyboardEvent("keydown", { key: "v", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(read).toHaveBeenCalledTimes(1);
    await openTrial();
    const image = new File(["fixture"], "image.png", { type: "image/png" });
    await act(async () => finish([image]));
    await returnToColumns();
    expect(useComposerStore.getState().dashboardImagesBySession[sender.sessionId]).toEqual([image]);
    expect(shell().querySelector(".cmux-dashboard-reply-image")).not.toBeNull();
  });

  async function showQuestion(overlay: boolean) {
    const fixture = JSON.parse(readFileSync(resolve(import.meta.dirname, "../fixtures/askQuestionScreens.json"), "utf8"));
    await act(async () => {
      ingestAskQuestionLines(other.sessionId, fixture.single, Date.now());
      if (overlay) useDashboardViewStore.setState({ yourTurnTabId: other.id });
    });
  }
  const key = (target: HTMLElement, key: string) => act(async () => {
    target.focus();
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });

  it.each(["question strip", "minimap"])("reveals the ordinary column selected from the %s during a trial", async source => {
    await openTrial();
    if (source === "question strip") await showQuestion(false);
    await click(source === "question strip" ? ".cmux-dashboard-askchip" : "[data-minimap-tab='other']");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(other.id);
    expect(shell().hidden).toBe(false);
    expect(shell().querySelector("[data-dashboard-chat-column='other'][data-active=true]")).not.toBeNull();
  });

  it("reveals the already selected minimap column without toggling it closed during a trial", async () => {
    await openTrial();
    await click("[data-minimap-tab='sender']");
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual([sender.id]);
    expect(shell().hidden).toBe(false);
  });

  it("reveals the inbox selected during a trial", async () => {
    await openTrial();
    await click("[data-attention-nav]");
    expect(useDashboardViewStore.getState().selectedTabId).toBe(DASHBOARD_INBOX_COLUMN_ID);
    expect(shell().hidden).toBe(false);
  });

  it("routes a number only to the focused question overlay above a trial", async () => {
    const submit = vi.spyOn(routing, "submitAskQuestionChoice").mockResolvedValue({ ok: true, stopReason: null, keysSent: [] });
    await openTrial();
    await showQuestion(true);
    await key(host.querySelector<HTMLElement>(".cmux-dashboard-view")!, "2");
    expect(submit).not.toHaveBeenCalled();
    await key(host.querySelector<HTMLElement>(".cmux-your-turn-overlay [data-ask-question-session]")!, "2");
    expect(submit).toHaveBeenCalledExactlyOnceWith(other.sessionId, 2);
    expect(shell().hidden).toBe(true);
  });

  it("keeps trial and question input isolated from hidden column shortcuts and IME Escape", async () => {
    await openTrial();
    await showQuestion(true);
    const field = host.querySelector<HTMLTextAreaElement>(".cmux-your-turn-overlay textarea")!;
    await key(field, "Escape");
    const dashboard = host.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    await act(async () => {
      dashboard.focus();
      for (const event of [
        { key: "Backspace", ctrlKey: true, shiftKey: true },
        { key: "Enter" }, { key: "Escape", isComposing: true },
      ]) dashboard.dispatchEvent(new KeyboardEvent("keydown", { ...event, bubbles: true, cancelable: true }));
    });
    expect(useDashboardViewStore.getState()).toMatchObject({
      open: true, yourTurnTabId: other.id, chatColumnTabIds: [sender.id],
    });
    expect(shell().hidden).toBe(true);
  });

  it("leaves the trial on Escape before closing the dashboard", async () => {
    await openTrial();
    const dashboard = host.querySelector<HTMLElement>(".cmux-dashboard-view")!;
    await key(dashboard, "Escape");
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(shell().hidden).toBe(false);
    await key(dashboard, "Escape");
    expect(useDashboardViewStore.getState().open).toBe(false);
  });

  it("dismisses the question overlay before leaving a trial on Escape", async () => {
    await openTrial();
    await showQuestion(true);
    await key(host.querySelector<HTMLElement>(".cmux-your-turn-overlay [data-ask-question-session]")!, "Escape");
    expect(useDashboardViewStore.getState().yourTurnTabId).toBeNull();
    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(shell().hidden).toBe(true);
  });
});
