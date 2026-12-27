import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as humanSent from "../../src/lib/humanSent";
import type { Workspace } from "../../src/types";
import type { ResumeTarget, WindowFragment } from "../../src/lib/ipc";
import { resumeMessage } from "../../src/components/layout/resumeStrings";
import type { PeerSocketCommandRequest } from "../../src/lib/socketCommandWindows";
import {
  handleSocketCommand, listenForPeerSocketCommands, sendResumeMessage, socketCommandWindowsForRequest,
} from "../../src/components/layout/socketCommands";
import { requestPeerSocketCommand, PEER_COMMAND_EVENTS } from "../../src/lib/socketCommandWindows";
import { webPaneCommandContext } from "../../src/components/workspace/webPaneCommandQueue";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useSessionAttentionStore, type SessionAttention } from "../../src/stores/sessionAttentionStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { resetPaneCloseOperationsForTests } from "../../src/lib/paneCloseOperation";
import { resetLayoutQuitForTests, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import { __resetHeadlessBufferCacheForTests } from "../../src/components/terminal/headlessBuffer";

type Listener = { fn: (event: { payload: any }) => Promise<unknown> | void; label: string };
const mocks = vi.hoisted(() => ({
  label: "main", listeners: new Map<string, Set<Listener>>(),
  listen: vi.fn(), emitTo: vi.fn(), unlisten: vi.fn(), fragments: vi.fn(),
  buffer: vi.fn(), mounted: vi.fn(), parsed: vi.fn(), scrollback: vi.fn(),
  write: vi.fn(), guardedWrite: vi.fn(), kill: vi.fn(), invoke: vi.fn(),
  screen: vi.fn(), capture: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen, emitTo: mocks.emitTo }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/lib/windowContext", () => ({
  windowLabel: () => mocks.label, isMainWindow: () => mocks.label === "main",
}));
vi.mock("../../src/lib/ipc", async original => ({
  ...await original<typeof import("../../src/lib/ipc")>(),
  getWindowFragments: mocks.fragments, writeToSession: mocks.write,
  writeToSessionGuarded: mocks.guardedWrite, killSession: mocks.kill,
  getSessionScrollback: mocks.scrollback,
  getPtyMetadataSnapshot: async () => ({}), getSessionOutputSnapshot: async () => ({}),
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  hasTerminalBuffer: mocks.parsed, hasMountedTerminal: mocks.mounted,
  isTerminalParsingCurrentOutput: (sessionId: string) => {
    if (!mocks.mounted(sessionId) || !mocks.parsed(sessionId, true)) return false;
    const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
    return workspaces.some(ws => ws.id === activeWorkspaceId && ws.panes.some(pane =>
      (pane.tabs.find(tab => tab.id === pane.activeTabId) ?? pane.tabs[0])?.sessionId === sessionId));
  },
  getTerminalBufferLines: mocks.buffer,
  getTerminalBufferScreen: mocks.screen,
}));
vi.mock("../../src/components/terminal/terminalCapture", () => ({ captureTerminalScreen: mocks.capture }));

const OWNER = "mycmux-w2";
const REQUEST = PEER_COMMAND_EVENTS.request, RESULT = PEER_COMMAND_EVENTS.response;
function workspace(prefix: string): Workspace {
  const tabs = ["target", "keeper"].map(suffix => ({
    id: `${prefix}-${suffix}-tab`, sessionId: `${prefix}-${suffix}-pty`, type: "terminal" as const,
    agentId: "shell", label: "Same label",
  }));
  return { id: `${prefix}-ws`, name: "Same workspace name", createdAt: 1, status: "running", gridTemplateId: "1x1",
    panes: [{ id: `${prefix}-pane`, sessionId: tabs[0].sessionId, agentId: "shell", tabs, activeTabId: tabs[0].id }],
    splitColumns: [[`${prefix}-pane`]],
  };
}
function fragment(label = OWNER, prefix = "peer"): WindowFragment {
  const ws = workspace(prefix);
  return { window_label: label, workspaces: [{ id: ws.id, name: ws.name, created_at: 1, grid_template_id: "1x1",
    panes: ws.panes.map(pane => ({ pane_id: pane.id, session_id: pane.sessionId, agent_id: pane.agentId, label: null,
      tabs: pane.tabs.map(tab => ({ tab_id: tab.id, session_id: tab.sessionId, agent_id: tab.agentId, type: tab.type })),
    })),
  }] };
}
async function deliver(label: string, event: string, payload: unknown) {
  for (const listener of [...(mocks.listeners.get(event) ?? [])]) {
    if (listener.label === label) await listener.fn({ payload });
  }
}
function request(cmd: string, args: Record<string, unknown>, id = "request"): PeerSocketCommandRequest {
  return { requestId: id, targetWindow: OWNER, replyWindow: "main", cmd, args,
    context: webPaneCommandContext(cmd), expiresAt: Date.now() + 20_000 };
}
function attention(id: string): SessionAttention {
  return { sessionId: "peer-target-pty", sessionEpoch: 4, attentionId: id, kind: "done",
    detail: null, sessionRevision: 6, uiState: "done", stateSince: 1, occurrenceOrder: 1 };
}
beforeEach(() => {
  vi.resetAllMocks(); mocks.listeners.clear(); mocks.label = "main";
  __resetHeadlessBufferCacheForTests();
  mocks.mounted.mockReturnValue(true); mocks.parsed.mockReturnValue(true);
  mocks.scrollback.mockRejectedValue(new Error("scrollback unavailable"));
  mocks.listen.mockImplementation(async (event, fn, options) => {
    const listener = { fn, label: options?.target?.label ?? mocks.label };
    const listeners = mocks.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener); mocks.listeners.set(event, listeners);
    return () => { listeners.delete(listener); mocks.unlisten(); };
  });
  mocks.emitTo.mockResolvedValue(undefined);
  mocks.fragments.mockResolvedValue([fragment()]);
  mocks.buffer.mockImplementation(sessionId => [`${mocks.label}:${sessionId}:screen`]);
  mocks.screen.mockReturnValue({ cols: 20, rows: 5, lines: [[], [], [], [], []], cursor: null,
    theme: { foreground: "#ffffff", background: "#000000", cursor: "#ffffff", palette: [] },
    scrollbackLines: 0, alternateScreen: false, atBottom: true });
  mocks.capture.mockImplementation(async (read, _scale, current) => {
    const screen = await read();
    if (!current()) throw new Error("pane read lifetime changed");
    return { sessionId: screen.sessionId, screen, image: { type: "image/png", scale: 1, native: true,
      width: 140, height: 70, data: "synthetic-png" }, renderer: "webgl", elapsedMs: 1 };
  });
  mocks.write.mockResolvedValue(undefined); mocks.guardedWrite.mockResolvedValue({ sent: true }); mocks.kill.mockResolvedValue(undefined);
  mocks.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "prepare_pane_message") {
      const current = useSessionAttentionStore.getState().attentionBySession[args.sessionId];
      if (current?.kind === "input" || current?.kind === "approval") return { guard: null, reason: "pending_prompt" };
      return { guard: { sessionId: args.sessionId, sessionEpoch: current?.sessionEpoch ?? 4,
        sessionRevision: current?.sessionRevision ?? 6, attentionId: current?.attentionId ?? null,
        inputRevision: 8, strictRevision: args.strictRevision, agentMessage: args.agentMessage }, reason: null };
    }
    if (cmd === "write_pane_message") {
      const guard = args.guard;
      if (guard.strictRevision) return mocks.guardedWrite(guard.sessionId, args.data, guard.attentionId,
        guard.sessionEpoch, guard.sessionRevision, guard.inputRevision + Number(args.submit));
      await mocks.write(guard.sessionId, args.data); return { sent: true, reason: null };
    }
    return cmd === "webpane_eval" ? { value: { tabId: args.tabId } }
      : cmd === "get_pty_metadata_snapshot" || cmd === "get_session_output_snapshot" ? {} : null;
  });
  useWorkspaceListStore.setState({ workspaces: [workspace("local")], activeWorkspaceId: "local-ws", lastActivePaneByWorkspace: {} });
  useUiStore.setState({ activePaneId: "local-target-pty", focusRevision: 3 });
  useSessionAttentionStore.getState().resetForTests(); usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useSettingsStore.setState({ declaredLaunchEnabled: false }); resetPaneCloseOperationsForTests();
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); resetPaneCloseOperationsForTests();
  resetLayoutQuitForTests();
  __resetHeadlessBufferCacheForTests();
});

const routes: Array<[string, Record<string, unknown>]> = [
  ["pane.read", { sessionId: "peer-target-pty", lines: 3 }],
  ["pane.screen", { session_id: "peer-target-pty", scrollback: 20 }],
  ["pane.capture", { session_id: "peer-target-pty", scale: "native" }],
  ["pane.capture", { sessionId: "peer-target-pty", scale: 2 }],
  ["pane.send_text", { session_id: "peer-target-pty", text: "hello", expected_input_revision: 8 }],
  ["pane.close_tab", { sessionId: "peer-target-pty" }],
  ["pane.rename_tab", { session_id: "peer-target-pty", label: "renamed" }],
  ["pane.activate_tab", { sessionId: "peer-target-pty" }],
  ["pane.start_tab", { session_id: "peer-target-pty" }],
  ["pane.declare_tab", { pane_id: "peer-pane", label: "declared" }],
  ["pane.declare_tab", { sessionId: "peer-target-pty", label: "declared" }],
  ["pane.launch_declared", { tab_id: "peer-target-tab", request_id: "launch" }],
  ["pane.close_tabs", { tabIds: ["peer-target-tab"] }],
  ["pane.move", { paneId: "peer-pane", workspace_id: "peer-ws", toColumn: 0, toRow: 0 }],
  ["pane.move", { session_id: "peer-target-pty", to_column: 0, to_row: 0 }],
  ["pane.spawn", { anchorSessionId: "peer-target-pty", target: "shell" }],
  ["pane.spawn", { anchor_pane_id: "peer-pane", target: "shell" }],
  ["pane.spawn", { workspaceId: "peer-ws", target: "shell" }],
  ["pane.spawn_tab", { anchorSessionId: "peer-target-pty", commandArgv: ["echo", "hello"] }],
  ...["workspace.select", "select_workspace", "workspace.rename", "rename_workspace", "workspace.close", "close_workspace", "pane.list", "list_panes"]
    .map(cmd => [cmd, { id: "peer-ws", name: "renamed" }] as [string, Record<string, unknown>]),
  ["web.open", { anchor_session_id: "peer-target-pty", presetId: "chatgpt" }],
  ...["web.focus", "web.read", "web.close", "web.push", "web.navigate", "web.wait", "web.eval", "web.snapshot", "web.find", "web.click", "web.type", "web.key", "web.scroll", "web.upload", "web.screenshot", "web.downloads", "web.dialogs"]
    .map(cmd => [cmd, { tab_id: "peer-target-tab", text: "hello" }] as [string, Record<string, unknown>]),
  ["web.read", { anchorSessionId: "peer-target-pty", presetId: "chatgpt" }],
  ["web.push", { anchor_session_id: "peer-target-pty", text: "hello" }],
];

describe("explicit control API targets in another window", () => {
  it.each(routes)("forwards %s %j and returns the owner's result unchanged", async (cmd, args) => {
    const expected = cmd === "pane.start_tab" ? { started: true, sessionId: "peer-target-pty" }
      : { sessionId: "peer-target-pty", lines: ["owner lines"], extra: { unchanged: true } };
    const before = useWorkspaceListStore.getState().workspaces;
    const requestEvent = cmd.startsWith("pane.spawn") ? "mycmux://socket-spawn"
      : cmd === "pane.start_tab" ? "mycmux://socket-start-tab" : REQUEST;
    mocks.emitTo.mockImplementation(async (target, event, payload) => {
      expect(target).toBe(OWNER); expect(event).toBe(requestEvent);
      expect(payload).toMatchObject({ targetWindow: OWNER, replyWindow: "main", cmd,
        args: cmd === "pane.start_tab" ? { sessionId: "peer-target-pty" } : args });
      const responseEvent = event + "-result";
      await deliver("main", responseEvent, { requestId: payload.requestId, ownerWindow: OWNER, result: expected });
    });
    expect(await handleSocketCommand(cmd, args)).toEqual(expected);
    expect(useWorkspaceListStore.getState().workspaces).toBe(before);
    expect(useUiStore.getState().activePaneId).toBe("local-target-pty");
    expect(mocks.write).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.buffer).not.toHaveBeenCalled();
    expect(mocks.unlisten).toHaveBeenCalledOnce();
  });
  it.each(["pane.read", "pane.screen", "pane.capture", "pane.send_text", "pane.close_tab"])("rejects missing and ambiguous owners for %s before dispatch", async cmd => {
    const args = { sessionId: "peer-target-pty", text: "hello" };
    mocks.fragments.mockResolvedValue([fragment(), fragment("mycmux-w3")]);
    await expect(handleSocketCommand(cmd, args)).rejects.toThrow("conflicting window owners");
    mocks.fragments.mockResolvedValue([]);
    await expect(handleSocketCommand(cmd, args)).rejects.toThrow(cmd === "pane.close_tab" ? "session not found" : "not a known pane");
    expect(mocks.emitTo).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("rejects a local/peer ownership conflict and ignores only the local stale fragment", () => {
    const args = { sessionId: "local-target-pty" }, local = [workspace("local")];
    expect(() => socketCommandWindowsForRequest("pane.send_text", args, local, [fragment(OWNER, "local")], "main")).toThrow("conflicting");
    expect([...socketCommandWindowsForRequest("pane.send_text", args, local, [fragment("main", "local")], "main").keys()]).toEqual(["main"]);
  });
  it("does not hide conflicting owners that publish the same workspace id", () => {
    expect(() => socketCommandWindowsForRequest("pane.declare_tab", { paneId: "peer-pane" }, [], [fragment(), fragment("mycmux-w3")], "main")).toThrow("conflicting");
  });
  it("rejects a supplied workspace that does not contain the requested session", async () => {
    await expect(handleSocketCommand("pane.move", { sessionId: "peer-target-pty", workspaceId: "local-ws", toColumn: 0, toRow: 0 })).rejects.toThrow("pane not found");
    await expect(handleSocketCommand("pane.spawn", { anchorSessionId: "peer-target-pty", workspaceId: "local-ws", target: "shell" })).rejects.toThrow("anchor session not found");
    expect(mocks.emitTo).not.toHaveBeenCalled();
  });
  it("fails a bulk request with a missing id before closing any known id", async () => {
    await expect(handleSocketCommand("pane.close_tabs", { tabIds: ["local-target-tab", "gone"] })).rejects.toThrow("tab not found: gone");
    expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.emitTo).not.toHaveBeenCalled();
  });
  it("preserves the declared-launch not-found response instead of executing a fallback", async () => {
    useSettingsStore.setState({ declaredLaunchEnabled: true });
    expect(await handleSocketCommand("pane.launch_declared", { tabId: "gone", requestId: "gone" })).toEqual({ ok: false, reason: "not-found" });
    expect(mocks.emitTo).not.toHaveBeenCalled();
  });
  it("rechecks local state after reading the fragments", async () => {
    mocks.fragments.mockImplementation(async () => {
      useWorkspaceListStore.setState({ workspaces: [workspace("peer")] });
      return [];
    });
    const data = new TextEncoder().encode("main:peer-target-pty:screen");
    mocks.scrollback.mockResolvedValue({ data, startOffset: 0, endOffset: data.length });
    expect(await handleSocketCommand("pane.read", { sessionId: "peer-target-pty" })).toEqual({ sessionId: "peer-target-pty", lines: ["main:peer-target-pty:screen"] });
    expect(mocks.emitTo).not.toHaveBeenCalled();
    expect(mocks.buffer).not.toHaveBeenCalled(); expect(mocks.scrollback).toHaveBeenCalledWith("peer-target-pty");
  });
  it("keeps known local requests available and missing targets closed on registry failure", async () => {
    mocks.fragments.mockRejectedValue(new Error("registry unavailable"));
    expect(await handleSocketCommand("pane.read", { sessionId: "local-target-pty" })).toMatchObject({ sessionId: "local-target-pty" });
    await expect(handleSocketCommand("pane.read", { sessionId: "gone" })).rejects.toThrow("not a known pane");
    expect(mocks.emitTo).not.toHaveBeenCalled();
  });
});

/** Simulate independent window stores around the addressed event handler.
 * Real command handlers run; only the Tauri event bus and PTY IO are mocked. */
async function connectOwner(ready: () => Promise<void> = async () => {}) {
  const originList = useWorkspaceListStore.getState(), originUi = useUiStore.getState(), originAttention = useSessionAttentionStore.getState();
  mocks.label = OWNER;
  useWorkspaceListStore.setState({ workspaces: [workspace("peer")], activeWorkspaceId: "peer-ws" });
  useUiStore.setState({ activePaneId: "peer-keeper-pty", focusRevision: 11 });
  useSessionAttentionStore.setState({ attentionBySession: { "peer-target-pty": attention("owner-attention") } });
  let ownerList = useWorkspaceListStore.getState(), ownerUi = useUiStore.getState(), ownerAttention = useSessionAttentionStore.getState();
  await listenForPeerSocketCommands(ready);
  useWorkspaceListStore.setState(originList); useUiStore.setState(originUi); useSessionAttentionStore.setState(originAttention); mocks.label = "main";
  mocks.emitTo.mockImplementation(async (target, event, payload) => {
    if (event === RESULT) return deliver(target, event, payload);
    expect(event).toBe(REQUEST); expect(target).toBe(OWNER);
    const list = useWorkspaceListStore.getState(), ui = useUiStore.getState(), att = useSessionAttentionStore.getState();
    mocks.label = OWNER;
    useWorkspaceListStore.setState(ownerList); useUiStore.setState(ownerUi); useSessionAttentionStore.setState(ownerAttention);
    try { await deliver(target, event, payload); }
    finally {
      ownerList = useWorkspaceListStore.getState(); ownerUi = useUiStore.getState(); ownerAttention = useSessionAttentionStore.getState();
      useWorkspaceListStore.setState(list); useUiStore.setState(ui); useSessionAttentionStore.setState(att); mocks.label = "main";
    }
  });
  return () => ownerList;
}

const MOVED_SEND_TEXT = "Write-Output 'R860_PEER_AFTER_MOVE'";
const MOVED_SEND_ARGS = { sessionId: "peer-target-pty", text: MOVED_SEND_TEXT, enter: true,
  expected_attention_id: "owner-attention", expected_session_epoch: 4,
  expected_session_revision: 6, expected_input_revision: 8 };

async function connectBackgroundOwner() {
  return connectOwner(async () => {
    const ws = workspace("peer");
    ws.panes[0].activeTabId = "peer-keeper-tab";
    // Tearout retains a mounted background xterm with a parsed initial replay.
    ws.panes[0].tabs[0].terminalSnapshot = ["R860_PEER_1", "PS>"];
    useWorkspaceListStore.setState({ workspaces: [ws] });
  });
}

/** Keep the hidden renderer frozen while the real headless parser reads PTY IO. */
function mockMovedTerminalOutput(activeSessionId = "peer-keeper-pty") {
  let output = "R860_PEER_1\r\nPS> ";
  mocks.buffer.mockImplementation(sessionId => {
    expect(mocks.label).toBe(OWNER); expect(sessionId).toBe("peer-target-pty");
    return ["R860_PEER_1", "PS>"];
  });
  mocks.scrollback.mockImplementation(async sessionId => {
    expect(mocks.label).toBe(OWNER); expect(sessionId).toBe("peer-target-pty");
    const data = new TextEncoder().encode(output);
    return { data, startOffset: 0, endOffset: data.byteLength, sessionEpoch: 4,
      sizeRevision: 1, cols: 80, rows: 24, isDelta: false };
  });
  mocks.guardedWrite.mockImplementation(async (sessionId, data) => {
    expect(mocks.label).toBe(OWNER); expect(sessionId).toBe("peer-target-pty");
    expect(useUiStore.getState().activePaneId).toBe(activeSessionId);
    output += data === "\r" ? "\r\nR860_PEER_AFTER_MOVE\r\nPS> " : data;
    return { sent: true };
  });
}

describe("owner-window execution with real socket handlers", () => {
  it("captures in the addressed owner, preserving screen, PNG and both windows' selection", async () => {
    const owner = await connectOwner();
    mocks.capture.mockImplementationOnce(async (read, scale, current) => {
      expect(mocks.label).toBe(OWNER); expect(scale).toBe(2);
      const screen = await read(); expect(current()).toBe(true);
      return { sessionId: screen.sessionId, screen, image: { type: "image/png", scale: 2, native: false,
        width: 280, height: 140, data: "synthetic-owner-png" }, renderer: "webgl", elapsedMs: 42 };
    });
    const result = await handleSocketCommand("pane.capture", { session_id: "peer-target-pty", scale: 2 });
    expect(result).toEqual({ sessionId: "peer-target-pty", screen: { sessionId: "peer-target-pty", ...mocks.screen.mock.results[0].value },
      image: { type: "image/png", scale: 2, native: false, width: 280, height: 140, data: "synthetic-owner-png" }, renderer: "webgl", elapsedMs: 42 });
    expect(mocks.screen).toHaveBeenCalledExactlyOnceWith("peer-target-pty", 0);
    expect(mocks.capture).toHaveBeenCalledOnce(); expect(mocks.write).not.toHaveBeenCalled();
    expect(owner().workspaces[0].panes[0].activeTabId).toBe("peer-target-tab");
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("local-ws");
    expect(useUiStore.getState()).toMatchObject({ activePaneId: "local-target-pty", focusRevision: 3 });
  });
  it.each(["pane.capture busy", "pane.capture timeout", "pane.capture unavailable"])("preserves owner capture error %s without local fallback", async word => {
    await connectOwner(); mocks.capture.mockRejectedValueOnce(new Error(word));
    await expect(handleSocketCommand("pane.capture", { sessionId: "peer-target-pty" })).rejects.toThrow(word);
    expect(mocks.capture).toHaveBeenCalledOnce(); expect(mocks.screen).not.toHaveBeenCalled();
  });
  it.each([
    ["parsed initial replay", true, true],
    ["unparsed mount", true, false],
    ["unmounted cached xterm", false, true],
  ])("confirms guarded Enter for a moved background tab with %s in the owner", async (_state, mounted, parsed) => {
    const owner = await connectBackgroundOwner(); mockMovedTerminalOutput();
    mocks.mounted.mockReturnValue(mounted); mocks.parsed.mockReturnValue(parsed);
    const result = await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS);
    expect(mocks.guardedWrite.mock.calls).toEqual([
      ["peer-target-pty", MOVED_SEND_TEXT, "owner-attention", 4, 6, 8],
      ["peer-target-pty", "\r", "owner-attention", 4, 6, 9],
    ]);
    expect(result).toEqual({ sessionId: "peer-target-pty", bytes: 36, ok: true, confirmed: true, attempts: 1 });
    expect(mocks.scrollback).toHaveBeenCalled(); expect(mocks.buffer).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(owner().workspaces[0].panes[0].activeTabId).toBe("peer-keeper-tab");
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("local-ws");
    expect(useUiStore.getState()).toMatchObject({ activePaneId: "local-target-pty", focusRevision: 3 });
  });
  it("reads the new marker from a moved background tab after confirmed Enter", async () => {
    const owner = await connectBackgroundOwner(); mockMovedTerminalOutput();
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toMatchObject({ confirmed: true });
    const result = await handleSocketCommand("pane.read", { sessionId: "peer-target-pty", lines: 120 }) as { sessionId: string; lines: string[] };
    expect(result.sessionId).toBe("peer-target-pty");
    expect(result.lines).toContain("R860_PEER_AFTER_MOVE");
    expect(result.lines).toContain("R860_PEER_1");
    expect(mocks.buffer).not.toHaveBeenCalled();
    expect(owner().workspaces[0].panes[0].activeTabId).toBe("peer-keeper-tab");
    expect(useUiStore.getState()).toMatchObject({ activePaneId: "local-target-pty", focusRevision: 3 });
  });
  it("reports a lost background verification source after Enter without resending", async () => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    const write = mocks.guardedWrite.getMockImplementation()!;
    mocks.guardedWrite.mockImplementation(async (...args) => {
      const result = await write(...args);
      if (args[1] === "\r") mocks.scrollback.mockRejectedValue(new Error("scrollback became unavailable"));
      return result;
    });
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toMatchObject({
      ok: false, confirmed: false, attempts: 1, enterWritten: true, outcome: "unknown", reason: "verification_unavailable",
    });
    expect(mocks.guardedWrite.mock.calls).toEqual([
      ["peer-target-pty", MOVED_SEND_TEXT, "owner-attention", 4, 6, 8],
      ["peer-target-pty", "\r", "owner-attention", 4, 6, 9],
    ]);
    expect(mocks.buffer).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled();
  });
  it("confirms in an inactive owner workspace without selecting it", async () => {
    const owner = await connectOwner(async () => {
      useWorkspaceListStore.setState({ workspaces: [workspace("peer"), workspace("other")], activeWorkspaceId: "other-ws" });
      useUiStore.setState({ activePaneId: "other-target-pty" });
    });
    mockMovedTerminalOutput("other-target-pty");
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toMatchObject({ ok: true, confirmed: true, attempts: 1 });
    expect(owner().activeWorkspaceId).toBe("other-ws");
    expect(owner().workspaces[0].panes[0].activeTabId).toBe("peer-target-tab");
    expect(mocks.buffer).not.toHaveBeenCalled();
    expect(useUiStore.getState().activePaneId).toBe("local-target-pty");
  });
  it("confirms background Enter with scrollback IPC inside the existing snapshot deadline", async () => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    const snapshot = mocks.scrollback.getMockImplementation()!;
    mocks.scrollback.mockImplementation(async sessionId => {
      await new Promise(resolve => setTimeout(resolve, 75));
      return snapshot(sessionId);
    });
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toMatchObject({ ok: true, confirmed: true, attempts: 1 });
    expect(mocks.guardedWrite).toHaveBeenCalledTimes(2);
    expect(mocks.buffer).not.toHaveBeenCalled();
  });
  // These wait for the real confirmation deadline, which is longer than the default limit of one test.
  it.each(["rejected", "stalled"])("reports unavailable background scrollback (%s) without retrying Enter", async failure => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    if (failure === "rejected") mocks.scrollback.mockRejectedValue(new Error("no session scrollback"));
    else mocks.scrollback.mockImplementation(() => new Promise(() => {}));
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toEqual({
      sessionId: "peer-target-pty", bytes: 36, ok: false, confirmed: false, attempts: 1,
      enterWritten: true, outcome: "unknown", reason: "verification_unavailable",
    });
    expect(mocks.guardedWrite.mock.calls).toEqual([
      ["peer-target-pty", MOVED_SEND_TEXT, "owner-attention", 4, 6, 8],
      ["peer-target-pty", "\r", "owner-attention", 4, 6, 9],
    ]);
    expect(mocks.buffer).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled();
  }, 20_000);
  it.each([false, true])("does not confirm a reader change as Enter acceptance when activation changes=%s", async activate => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    mocks.guardedWrite.mockImplementation(async () => {
      if (activate) {
        const state = useWorkspaceListStore.getState(), ws = state.workspaces[0];
        useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...ws.panes[0], activeTabId: "peer-target-tab" }] }] });
      }
      // The renderer and backend have different screen text, but the PTY does
      // not echo this Enter. A different snapshot source must not be success.
      mocks.buffer.mockReturnValue(["different rendered screen"]);
      return { sent: true };
    });
    expect(await handleSocketCommand("pane.send_text", { ...MOVED_SEND_ARGS, text: "" })).toEqual({
      sessionId: "peer-target-pty", bytes: 1, ok: false, confirmed: false, attempts: 1,
      enterWritten: true, outcome: "unknown", reason: "submit_unconfirmed",
    });
    expect(mocks.guardedWrite).toHaveBeenCalledExactlyOnceWith("peer-target-pty", "\r", "owner-attention", 4, 6, 8);
    expect(mocks.buffer).not.toHaveBeenCalled();
  }, 20_000);
  it("does not send background Enter after the target moves out during echo", async () => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    const write = mocks.guardedWrite.getMockImplementation()!;
    mocks.guardedWrite.mockImplementation(async (...args) => {
      const result = await write(...args);
      useWorkspaceListStore.setState({ workspaces: [] });
      return result;
    });
    await expect(handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: true, enterWritten: false });
    expect(mocks.guardedWrite).toHaveBeenCalledExactlyOnceWith("peer-target-pty", MOVED_SEND_TEXT, "owner-attention", 4, 6, 8);
  });
  it("preserves background attention and input-revision refusals", async () => {
    await connectBackgroundOwner(); mockMovedTerminalOutput();
    expect(await handleSocketCommand("pane.send_text", { ...MOVED_SEND_ARGS, expected_attention_id: "stale" }))
      .toEqual({ sent: false, reason: "attention_id", current: null });
    expect(mocks.guardedWrite).not.toHaveBeenCalled(); expect(mocks.scrollback).not.toHaveBeenCalled();
    mocks.guardedWrite.mockResolvedValue({ sent: false, reason: "input_revision" });
    expect(await handleSocketCommand("pane.send_text", MOVED_SEND_ARGS)).toMatchObject({ sent: false, reason: "input_revision", textWritten: false, enterWritten: false });
    expect(mocks.guardedWrite).toHaveBeenCalledExactlyOnceWith("peer-target-pty", MOVED_SEND_TEXT, "owner-attention", 4, 6, 8);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("confirms a local background send through its current backend without selecting it", async () => {
    const ws = workspace("local"); ws.panes[0].activeTabId = "local-keeper-tab";
    useWorkspaceListStore.setState({ workspaces: [ws] });
    let output = "ready ";
    mocks.scrollback.mockImplementation(async () => {
      const data = new TextEncoder().encode(output); return { data, startOffset: 0, endOffset: data.length };
    });
    mocks.write.mockImplementation(async (_id, data) => { output += data === "\r" ? "\r\nworking" : data; });
    expect(await handleSocketCommand("pane.send_text", { sessionId: "local-target-pty", text: "hello", enter: true }))
      .toMatchObject({ ok: true, confirmed: true, attempts: 1 });
    expect(mocks.write.mock.calls).toEqual([["local-target-pty", "hello"], ["local-target-pty", "\r"]]);
    expect(mocks.scrollback).toHaveBeenCalled(); expect(mocks.buffer).not.toHaveBeenCalled(); expect(mocks.emitTo).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId).toBe("local-keeper-tab");
  });
  it.each(["local", "peer"])("does not count a control command sent to a %s child as typing", async owner => {
    const note = vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {});
    if (owner === "peer") await connectOwner();
    const sessionId = owner + "-target-pty";
    await handleSocketCommand("pane.send_text", { sessionId, text: "hello" }, undefined, Date.now() + 25_000);
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(sessionId, "hello");
    expect(note).not.toHaveBeenCalled();
  });
  it("uses the renderer's first-tab fallback for a missing activeTabId in the owner", async () => {
    await connectOwner(async () => {
      const ws = workspace("peer"); ws.panes[0].activeTabId = "missing-tab";
      useWorkspaceListStore.setState({ workspaces: [ws] });
    });
    mocks.buffer.mockReturnValueOnce(["ready"]).mockReturnValueOnce(["ready hello"]).mockReturnValueOnce(["ready hello"]).mockReturnValue(["working"]);
    expect(await handleSocketCommand("pane.send_text", { sessionId: "peer-target-pty", text: "hello", enter: true }))
      .toMatchObject({ ok: true, confirmed: true, attempts: 1 });
    expect(mocks.scrollback).not.toHaveBeenCalled();
  });
  it("pane.read returns the moved PTY's own screen lines, never another seat's lines", async () => {
    await connectOwner();
    const result = await handleSocketCommand("pane.read", { sessionId: "peer-target-pty", lines: 2 });
    expect(result).toEqual({ sessionId: "peer-target-pty", lines: [`${OWNER}:peer-target-pty:screen`] });
    expect(mocks.buffer).toHaveBeenCalledExactlyOnceWith("peer-target-pty", 2);
    expect(JSON.stringify(result)).not.toContain("local-target-pty");
    expect(JSON.stringify(result)).not.toContain("peer-keeper-pty");
  });
  it("send_text validates the owner's attention and input revision and confirms Enter there", async () => {
    await connectOwner();
    mocks.buffer.mockReturnValueOnce(["ready"]).mockReturnValueOnce(["ready hello"]).mockReturnValueOnce(["ready hello"]).mockReturnValue(["working"]);
    const result = await handleSocketCommand("pane.send_text", { sessionId: "peer-target-pty", text: "hello", enter: true,
      expected_attention_id: "owner-attention", expected_session_epoch: 4, expected_session_revision: 6, expected_input_revision: 8 });
    expect(result).toEqual({ sessionId: "peer-target-pty", bytes: 6, ok: true, confirmed: true, attempts: 1 });
    expect(mocks.guardedWrite.mock.calls).toEqual([
      ["peer-target-pty", "hello", "owner-attention", 4, 6, 8],
      ["peer-target-pty", "\r", "owner-attention", 4, 6, 9],
    ]);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.buffer.mock.calls.every(([sessionId]) => sessionId === "peer-target-pty")).toBe(true);
  });
  it("returns owner-side attention and native input-revision refusals unchanged", async () => {
    await connectOwner();
    const args = { sessionId: "peer-target-pty", text: "hello", expected_attention_id: "wrong",
      expected_session_epoch: 4, expected_session_revision: 6, expected_input_revision: 8 };
    expect(await handleSocketCommand("pane.send_text", args)).toEqual({ sent: false, reason: "attention_id", current: null });
    expect(mocks.guardedWrite).not.toHaveBeenCalled();
    mocks.guardedWrite.mockResolvedValue({ sent: false, reason: "input_revision" });
    expect(await handleSocketCommand("pane.send_text", { ...args, expected_attention_id: "owner-attention" })).toMatchObject({ sent: false, reason: "input_revision", textWritten: false, enterWritten: false });
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("close_tab closes only the owner's requested tab and returns the existing identity keys", async () => {
    const owner = await connectOwner();
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "peer-target-pty" })).toMatchObject({ workspaceId: "peer-ws", paneId: "peer-pane", tabId: "peer-target-tab",
      kind: "terminal", closed: true, effect: "killed", hasPty: true, persistent: true, transferable: true, closeEffect: "kill", sendable: true, reason: null });
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("peer-target-pty");
    expect(owner().workspaces[0].panes[0].tabs.map(tab => tab.sessionId)).toEqual(["peer-keeper-pty"]);
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs).toHaveLength(2);
  });
  it("rename and move operate on the owner's workspace with equal labels in the leader", async () => {
    const owner = await connectOwner();
    expect(await handleSocketCommand("pane.rename_tab", { sessionId: "peer-target-pty", label: "Renamed" })).toMatchObject({ sessionId: "peer-target-pty", label: "Renamed" });
    expect(owner().workspaces[0].panes[0].tabs[0].label).toBe("Renamed");
    expect(await handleSocketCommand("pane.move", { paneId: "peer-pane", toColumn: 0, toRow: 0 })).toEqual({ workspaceId: "peer-ws", paneId: "peer-pane", splitColumns: [["peer-pane"]] });
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].label).toBe("Same label");
  });
  it("declares and launches a tab in the owner without changing either foreground", async () => {
    const owner = await connectOwner(); useSettingsStore.setState({ declaredLaunchEnabled: true });
    const declared = await handleSocketCommand("pane.declare_tab", { paneId: "peer-pane", label: "Planned" }) as { tabId: string };
    expect(owner().workspaces[0].panes[0].tabs.find(tab => tab.id === declared.tabId)).toMatchObject({ label: "Planned", lifecycle: "declared" });
    const published = fragment();
    published.workspaces[0].panes[0].tabs!.push({ tab_id: declared.tabId, session_id: "declared-pty", agent_id: "shell" });
    mocks.fragments.mockResolvedValue([published]);
    expect(await handleSocketCommand("pane.launch_declared", { tabId: declared.tabId, requestId: "peer-declaration" })).toMatchObject({ ok: true, tabId: declared.tabId });
    expect(owner().workspaces[0].panes[0].activeTabId).toBe("peer-target-tab");
    expect(useUiStore.getState().activePaneId).toBe("local-target-pty");
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs).toHaveLength(2);
  });
  it("renames and lists an explicit peer workspace and preserves its active-workspace close guard", async () => {
    const owner = await connectOwner();
    expect(await handleSocketCommand("rename_workspace", { id: "peer-ws", name: "Owner name" })).toEqual({ id: "peer-ws", name: "Owner name" });
    expect(owner().workspaces[0].name).toBe("Owner name");
    expect(await handleSocketCommand("list_panes", { id: "peer-ws" })).toMatchObject({ workspaceId: "peer-ws", activePaneId: "peer-keeper-pty" });
    expect(await handleSocketCommand("select_workspace", { id: "peer-ws" })).toEqual({ activeWorkspaceId: "peer-ws", requestedWorkspaceId: "peer-ws", foregroundChanged: false });
    await expect(handleSocketCommand("close_workspace", { id: "peer-ws" })).rejects.toThrow("refuses the active workspace");
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it.each([
    ["workspace.select", "workspaceId"], ["select_workspace", "id"],
  ])("returns %s selection from local and peer windows during quit preparation", async (command, argument) => {
    const activePeer = workspace("peer-active");
    const owner = await connectOwner(async () => {
      useWorkspaceListStore.setState({ workspaces: [activePeer, workspace("peer")], activeWorkspaceId: activePeer.id });
    });
    const activeLocal = workspace("local");
    const requestedLocal = workspace("local-background");
    useWorkspaceListStore.setState({ workspaces: [activeLocal, requestedLocal], activeWorkspaceId: activeLocal.id });
    await stopNewLayoutOperations();

    await expect(handleSocketCommand(command, { [argument]: requestedLocal.id })).resolves.toEqual({
      activeWorkspaceId: activeLocal.id, requestedWorkspaceId: requestedLocal.id, foregroundChanged: false,
    });
    await expect(handleSocketCommand(command, { [argument]: "peer-ws" })).resolves.toEqual({
      activeWorkspaceId: activePeer.id, requestedWorkspaceId: "peer-ws", foregroundChanged: false,
    });
    expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe(activeLocal.id);
    expect(owner().activeWorkspaceId).toBe(activePeer.id);
  });
  it("executes explicit Web tab operations in the owner and keeps the original native budget", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    await connectOwner(async () => {
      const ws = workspace("peer"); ws.panes[0].tabs[0].type = "web";
      ws.panes[0].tabs[0].presetId = "chatgpt";
      useWorkspaceListStore.setState({ workspaces: [ws] }); vi.setSystemTime(5000);
    });
    mocks.invoke.mockImplementation(async (cmd, args) => ({ tabId: args.tabId, owner: mocks.label, cmd }));
    expect(await handleSocketCommand("web.screenshot", { tabId: "peer-target-tab" })).toEqual({ tabId: "peer-target-tab", owner: OWNER, cmd: "webpane_screenshot" });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("webpane_screenshot", { tabId: "peer-target-tab", command: "web.screenshot", budgetMs: 15000 });
    expect(useUiStore.getState().activePaneId).toBe("local-target-pty");
  });
  it("caps a peer Web eval at the request deadline while preserving its response shape", async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    await connectOwner(async () => {
      const ws = workspace("peer"); ws.panes[0].tabs[0].type = "web";
      useWorkspaceListStore.setState({ workspaces: [ws] }); vi.setSystemTime(5000);
    });
    mocks.invoke.mockResolvedValue({ value: "owner result" });
    expect(await handleSocketCommand("web.eval", { tabId: "peer-target-tab", script: "return 1", timeoutMs: 25000 })).toEqual({ value: "owner result" });
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("webpane_eval", { tabId: "peer-target-tab", script: "return 1", timeoutMs: 15000 });
  });
  it("keeps declared-launch caching bound to its own tab as well as the caller request id", async () => {
    const ws = workspace("local"); ws.panes[0].tabs.forEach(tab => { tab.lifecycle = "declared"; });
    useWorkspaceListStore.setState({ workspaces: [ws] }); useSettingsStore.setState({ declaredLaunchEnabled: true });
    const first = await handleSocketCommand("pane.launch_declared", { tabId: "local-target-tab", requestId: "same-caller-id" });
    const second = await handleSocketCommand("pane.launch_declared", { tabId: "local-keeper-tab", requestId: "same-caller-id" });
    expect(first).toMatchObject({ ok: true, tabId: "local-target-tab" });
    expect(second).toMatchObject({ ok: true, tabId: "local-keeper-tab" });
  });
  it("bulk-closes targets in local and peer windows and combines the existing summary keys", async () => {
    const owner = await connectOwner();
    const result = await handleSocketCommand("pane.close_tabs", { tabIds: ["local-target-tab", "peer-target-tab", "peer-target-tab"] });
    expect(result).toEqual({ moved: [], closed: ["local-target-tab", "peer-target-tab"], skipped: [], removedPanes: [],
      retainedEmptyPanes: [], removedColumns: 0, affectedWorkspaces: ["local-ws", "peer-ws"], staleRevision: false, victims: [] });
    expect(mocks.kill.mock.calls.map(([id]) => id)).toEqual(["local-target-pty", "peer-target-pty"]);
    expect(owner().workspaces[0].panes[0].tabs).toHaveLength(1);
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs).toHaveLength(1);
  });
  it("reports closed and unexecuted tabs when a later owner prepares to quit", async () => {
    let ownerRequests = 0;
    const owner = await connectOwner(async () => {
      if (++ownerRequests === 2) void stopNewLayoutOperations();
    });
    const later = "mycmux-w3";
    mocks.fragments.mockResolvedValue([fragment(), fragment(later, "later")]);
    const emit = mocks.emitTo.getMockImplementation()!;
    mocks.emitTo.mockImplementation(async (target, event, payload) => {
      if (event === REQUEST && target === later) {
        expect(payload.preflightOnly).toBe(true);
        return deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: later, result: {} });
      }
      return emit(target, event, payload);
    });

    const result = await handleSocketCommand("pane.close_tabs", {
      tabIds: ["local-target-tab", "peer-target-tab", "later-target-tab"],
    }).catch((error: Error) => ({ error: error.message }));
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("local-target-pty");
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map(({ id }) => id))
      .toEqual(["local-keeper-tab"]);
    expect(owner().workspaces[0].panes[0].tabs.map(({ id }) => id)).toEqual(["peer-target-tab", "peer-keeper-tab"]);
    expect(result).toMatchObject({
      closed: ["local-target-tab"], affectedWorkspaces: ["local-ws"], skipped: [],
      unexecutedTabIds: ["peer-target-tab", "later-target-tab"], reason: "window_quitting",
    });
  });
  it("L3 86 returns prior closes when the next owner begins closing", async () => {
    let ownerRequests = 0;
    const owner = await connectOwner(async () => {
      if (++ownerRequests === 2) throw new Error("socket command owner window is closing");
    });
    const result = await handleSocketCommand("pane.close_tabs", {
      tabIds: ["local-target-tab", "peer-target-tab"],
    }).catch((error: Error) => ({ error: error.message }));
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("local-target-pty");
    expect(owner().workspaces[0].panes[0].tabs.map(({ id }) => id)).toContain("peer-target-tab");
    expect(result).toMatchObject({ closed: ["local-target-tab"], unexecutedTabIds: ["peer-target-tab"], reason: "window_closing" });
  });

  it("L3 fix3 10 keeps the first close when the next tab moved after preflight", async () => {
    let ownerRequests = 0;
    await connectOwner(async () => {
      if (++ownerRequests === 2) {
        const owner = workspace("peer");
        owner.panes[0].tabs = owner.panes[0].tabs.filter(({ id }) => id !== "peer-target-tab");
        useWorkspaceListStore.setState({ workspaces: [owner] });
      }
    });
    const result = await handleSocketCommand("pane.close_tabs", {
      tabIds: ["local-target-tab", "peer-target-tab"],
    }).catch((error: Error) => ({ error: error.message }));
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("local-target-pty");
    expect(result).toMatchObject({
      closed: ["local-target-tab"], unexecutedTabIds: ["peer-target-tab"], reason: "window_target_changed",
    });
    expect(result).not.toHaveProperty("unknownTabIds");
  });

  it("L3 fix2 18 keeps peer closes confirmed before the next local group expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    await connectOwner();
    const emit = mocks.emitTo.getMockImplementation()!;
    mocks.emitTo.mockImplementation(async (target, event, payload) => {
      await emit(target, event, payload);
      if (event === REQUEST && !payload.preflightOnly) vi.setSystemTime(25_001);
    });
    const result = await handleSocketCommand("pane.close_tabs", {
      tabIds: ["peer-target-tab", "local-target-tab"],
    }).catch((error: Error) => ({ error: error.message }));
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("peer-target-pty");
    expect(result).toMatchObject({
      closed: ["peer-target-tab"], unexecutedTabIds: ["local-target-tab"], reason: "window_deadline",
    });
  });

  it("L3 fix2 18 marks a peer group that expired before sending as unexecuted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    await connectOwner();
    mocks.kill.mockImplementationOnce(async () => { vi.setSystemTime(25_001); });
    const result = await handleSocketCommand("pane.close_tabs", {
      tabIds: ["local-target-tab", "peer-target-tab"],
    }).catch((error: Error) => ({ error: error.message }));
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("local-target-pty");
    expect(result).toMatchObject({
      closed: ["local-target-tab"], unexecutedTabIds: ["peer-target-tab"], reason: "window_deadline",
    });
    expect(result).not.toHaveProperty("unknownTabIds");
  });

  it("checks the peer's last-tab guard before any part of a cross-window bulk close", async () => {
    await connectOwner(() => {
      const ws = workspace("peer"); ws.panes[0].tabs = ws.panes[0].tabs.slice(0, 1);
      useWorkspaceListStore.setState({ workspaces: [ws] }); return Promise.resolve();
    });
    await expect(handleSocketCommand("pane.close_tabs", { tabIds: ["local-target-tab", "peer-target-tab"] })).rejects.toThrow("refusing to close the last tab");
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs).toHaveLength(2);
  });
  it.each(["pane.read", "pane.send_text", "pane.close_tab"])("rechecks a moved/closed %s target after hydration and never forwards again", async cmd => {
    await connectOwner(async () => { useWorkspaceListStore.setState({ workspaces: [] }); });
    await expect(handleSocketCommand(cmd, { sessionId: "peer-target-pty", text: "hello" })).rejects.toThrow(cmd === "pane.close_tab" ? "session not found" : "not a known pane");
    expect(mocks.buffer).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.fragments).toHaveBeenCalledOnce();
  });
  it.each(["pane.read", "pane.send_text", "pane.close_tab"])("still executes local %s in the current window", async cmd => {
    const result = await handleSocketCommand(cmd, { sessionId: "local-target-pty", text: "hello" });
    expect(result).toBeDefined(); expect(mocks.emitTo).not.toHaveBeenCalled();
    if (cmd === "pane.read") expect(result).toEqual({ sessionId: "local-target-pty", lines: ["main:local-target-pty:screen"] });
    if (cmd === "pane.send_text") expect(mocks.write).toHaveBeenCalledExactlyOnceWith("local-target-pty", "hello");
    if (cmd === "pane.close_tab") expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("local-target-pty");
  });
});

describe("resuming an unopened conversation in another window", () => {
  const target: ResumeTarget = {
    sessionId: "peer-target-pty", tabId: "peer-target-tab", kind: "claude", agentSessionId: "saved", accountId: null,
  };

  it.each([true, false])("waits beyond the normal peer deadline and reports whether startup succeeded (%s)", async starts => {
    vi.useFakeTimers();
    const create = vi.spyOn(await import("../../src/lib/ipc"), "createSession").mockResolvedValue(undefined);
    await connectOwner(async () => {
      const ws = workspace("peer");
      Object.assign(ws.panes[0].tabs[0], { agentId: "claude-code", agentKind: target.kind, agentSessionId: target.agentSessionId });
      useWorkspaceListStore.setState({ workspaces: [ws] });
    });
    const invoke = mocks.invoke.getMockImplementation()!;
    let running = false;
    let processReady = false;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "resume_action") return { reason: null };
      if (cmd === "list_running_session_ids") return [];
      if (cmd === "get_session_status_snapshot") return { sessions: [] };
      if (cmd === "prepare_pane_message") {
        // Both the startup probe and the pre-write check need the foreground process.
        const metadata = usePaneMetadataStore.getState().volatileMetadata[args.sessionId];
        if ((args.requireForeground && !running) || metadata?.liveAgentKind !== target.kind) return { guard: null };
        const live = processReady && args.requireForeground;
        return { guard: {
          sessionId: target.sessionId, agentKind: target.kind, agentSessionId: target.agentSessionId,
          foreground: live ? [target.kind, 7] : null, foregroundStartedAt: live ? 10_000 : null,
          agentPid: live ? 7 : null, agentStartedAt: live ? 10 : null, inputRevision: 3, sessionEpoch: 2,
        } };
      }
      if (cmd === "verify_pane_message") return { confirmed: true };
      return invoke(cmd, args);
    });
    const rule = "─".repeat(70);
    mocks.buffer.mockImplementation(() => [rule, "❯ " + (mocks.write.mock.calls.length ? resumeMessage : ""), rule, "? for shortcuts"]);
    const result = sendResumeMessage(target, Date.now());
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const request = mocks.emitTo.mock.calls[0][2] as PeerSocketCommandRequest;
    expect(request.expiresAt - request.context.receivedAt).toBe(70_000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.listeners.get(RESULT)?.size).toBe(1);
    if (starts) {
      running = true;
      usePaneMetadataStore.getState().setLiveAgent(target.sessionId, target.kind, true);
      // The monitor alone cannot authorize a write to a restored terminal.
      await vi.waitFor(() => expect(mocks.buffer.mock.calls.length).toBeGreaterThan(1));
      expect(mocks.write).not.toHaveBeenCalled();
      processReady = true;
      await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(200);
      await expect(result).resolves.toMatchObject({ result: "continued" });
      expect(mocks.write.mock.calls).toEqual([[target.sessionId, resumeMessage], [target.sessionId, "\r"]]);
    } else {
      await vi.advanceTimersByTimeAsync(36_000);
      await expect(result).resolves.toMatchObject({ result: "notDelivered", reason: expect.stringContaining("起動") });
      expect(mocks.write).not.toHaveBeenCalled();
    }
    expect(mocks.listeners.get(RESULT)?.size).toBe(0);
  });

  it.each([true, false])("extends only a live peer Codex load and honors stop (%s)", async stop => {
    vi.useFakeTimers();
    const codex: ResumeTarget = { ...target, kind: "codex" };
    const controller = new AbortController();
    const loadedAt = Date.now() + 128_000;
    await connectOwner(async () => {
      const ws = workspace("peer");
      Object.assign(ws.panes[0].tabs[0], { agentId: "codex", agentKind: "codex", agentSessionId: codex.agentSessionId });
      useWorkspaceListStore.setState({ workspaces: [ws] });
      usePaneMetadataStore.getState().setLiveAgent(codex.sessionId, "codex", true);
    });
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "resume_action") return { reason: null };
      if (cmd === "list_running_session_ids") return [codex.sessionId];
      if (cmd === "get_session_status_snapshot") return { sessions: [] };
      if (cmd === "prepare_pane_message") return { guard: {
        sessionId: codex.sessionId, agentKind: "codex", agentSessionId: codex.agentSessionId,
        foreground: ["codex", 7], foregroundStartedAt: 10_000, agentPid: 7, agentStartedAt: 10,
        inputRevision: 0, sessionEpoch: 2,
      } };
      if (cmd === "verify_pane_message") return { confirmed: true };
      return invoke(cmd, args);
    });
    const rule = "─".repeat(70);
    mocks.buffer.mockImplementation(() => [Date.now() < loadedAt ? "Resuming session…" : "",
      rule, "› " + (mocks.write.mock.calls.length ? resumeMessage : ""), rule, "? for shortcuts"]);
    const pending = sendResumeMessage(codex, Date.now(), controller.signal);
    await vi.waitFor(() => expect(mocks.buffer).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(80_000);
    expect(mocks.listeners.get(RESULT)?.size).toBe(1);
    expect(mocks.write).not.toHaveBeenCalled();
    if (stop) {
      controller.abort();
      await vi.advanceTimersByTimeAsync(500);
      expect(mocks.listeners.get(RESULT)?.size).toBe(0);
      await expect(pending).resolves.toMatchObject({ result: "notDelivered" });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(mocks.write).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(50_000);
      await expect(pending).resolves.toMatchObject({ result: "continued" });
      expect(mocks.write.mock.calls).toEqual([[codex.sessionId, resumeMessage], [codex.sessionId, "\r"]]);
    }
  });

  it("allows another attempt if the owner reports expiry before dispatch", async () => {
    vi.useFakeTimers();
    await connectOwner(async () => { vi.setSystemTime(Date.now() + 70_000); });
    await expect(sendResumeMessage(target, Date.now())).resolves.toMatchObject({ result: "notDelivered" });
    expect(mocks.emitTo).toHaveBeenCalledWith("main", RESULT, expect.objectContaining({ expiredBeforeExecution: true }));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("keeps delivery uncertain if the owner never responds after dispatch", async () => {
    vi.useFakeTimers();
    const result = sendResumeMessage(target, Date.now());
    await vi.waitFor(() => expect(mocks.emitTo).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(75_000);
    await expect(result).resolves.toMatchObject({ result: "uncertain" });
    expect(mocks.emitTo).toHaveBeenCalledOnce();
    expect(mocks.write).not.toHaveBeenCalled();
  });
});

describe("peer request lifetime and send safety", () => {
  it("skips an unbuilt Grok peer but still waits for a live window on every resume", async () => {
    vi.useFakeTimers();
    const failed = "mycmux-w3";
    mocks.invoke.mockResolvedValue(["main", OWNER]);
    mocks.emitTo.mockImplementation(async (target, _event, payload) => {
      if (target === failed) throw new Error("no native window");
      await deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: target, result: true });
    });
    const context = webPaneCommandContext("seat.tabs");
    const results = await Promise.all([failed, OWNER].map(label =>
      requestPeerSocketCommand(label, "seat.tabs", null, context)));
    expect(results).toEqual([true, true]);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("live_window_labels");
    expect(mocks.emitTo.mock.calls.map(([label]) => label)).toEqual([OWNER]);

    mocks.invoke.mockResolvedValue(["main", failed]);
    mocks.emitTo.mockResolvedValue(undefined);
    const pending = requestPeerSocketCommand(failed, "seat.tabs", null, webPaneCommandContext("seat.tabs"));
    const timeout = expect(pending).rejects.toThrow("seat.tabs owner window did not respond");
    await vi.advanceTimersByTimeAsync(20_000);
    await timeout;
  });

  it("ignores other request ids and owners and cleans up its addressed response listener", async () => {
    mocks.emitTo.mockImplementation(async (_target, _event, payload) => {
      await deliver("main", RESULT, { requestId: "wrong", ownerWindow: OWNER, result: "wrong seat" });
      await deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: "mycmux-w3", result: "wrong owner" });
      await deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: OWNER, result: { lines: ["correct"] } });
    });
    expect(await requestPeerSocketCommand(OWNER, "pane.read", { sessionId: "peer-target-pty" }, webPaneCommandContext("pane.read"))).toEqual({ lines: ["correct"] });
    expect(mocks.listeners.get(RESULT)?.size).toBe(0); expect(mocks.unlisten).toHaveBeenCalledOnce();
  });
  it.each(["pane.read", "pane.send_text", "pane.close_tab"])("times out %s without retry or local execution and rejects late replies for the next request", async cmd => {
    vi.useFakeTimers();
    const pending = handleSocketCommand(cmd, { sessionId: "peer-target-pty", text: "hello" });
    const failed = expect(pending).rejects.toThrow(`${cmd} owner window did not respond`);
    await vi.waitFor(() => expect(mocks.emitTo).toHaveBeenCalledOnce());
    const expired = mocks.emitTo.mock.calls[0][2];
    await vi.advanceTimersByTimeAsync(20_000); await failed;
    expect(mocks.listeners.get(RESULT)?.size).toBe(0);
    mocks.emitTo.mockImplementation(async (_target, _event, payload) => {
      await deliver("main", RESULT, { requestId: expired.requestId, ownerWindow: OWNER, result: "late old reply" });
      await deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: OWNER, result: { correct: true } });
    });
    expect(await handleSocketCommand(cmd, { sessionId: "peer-target-pty", text: "hello" })).toEqual({ correct: true });
    expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled(); expect(mocks.buffer).not.toHaveBeenCalled();
  });
  it("cleans up a failed emit and returns its error without another dispatch", async () => {
    mocks.emitTo.mockRejectedValue(new Error("window gone"));
    await expect(handleSocketCommand("pane.read", { sessionId: "peer-target-pty" })).rejects.toThrow("window gone");
    expect(mocks.unlisten).toHaveBeenCalledOnce(); expect(mocks.emitTo).toHaveBeenCalledOnce();
  });
  it("rejects a response past the deadline even if the timeout callback has not run", async () => {
    vi.useFakeTimers();
    mocks.emitTo.mockImplementation(async (_target, _event, payload) => {
      vi.setSystemTime(payload.expiresAt);
      await deliver("main", RESULT, { requestId: payload.requestId, ownerWindow: OWNER, result: "too late" });
    });
    await expect(handleSocketCommand("pane.read", { sessionId: "peer-target-pty" })).rejects.toThrow("owner window did not respond");
    expect(mocks.unlisten).toHaveBeenCalledOnce();
  });
  it("refuses expired requests after hydration and ignores the wrong destination and duplicate request", async () => {
    vi.useFakeTimers(); mocks.label = OWNER;
    useWorkspaceListStore.setState({ workspaces: [workspace("peer")] });
    await listenForPeerSocketCommands(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    const payload = request("pane.send_text", { sessionId: "peer-target-pty", text: "hello" });
    await deliver(OWNER, REQUEST, { ...payload, targetWindow: "mycmux-w3" });
    expect(mocks.emitTo).not.toHaveBeenCalled();
    await deliver(OWNER, REQUEST, payload);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", RESULT, expect.objectContaining({ error: "pane.send_text owner request expired" }));
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("executes a duplicated close request only once", async () => {
    mocks.label = OWNER; useWorkspaceListStore.setState({ workspaces: [workspace("peer")] });
    await listenForPeerSocketCommands();
    const payload = request("pane.close_tab", { sessionId: "peer-target-pty" });
    await deliver(OWNER, REQUEST, payload); await deliver(OWNER, REQUEST, payload);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("peer-target-pty");
    expect(mocks.emitTo).toHaveBeenCalledOnce();
  });
  it("refuses a queued send if its target leaves the window before the prior send completes", async () => {
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = handleSocketCommand("pane.send_text", { sessionId: "local-target-pty", text: "first" });
    const second = handleSocketCommand("pane.send_text", { sessionId: "local-target-pty", text: "second" });
    const failed = expect(second).rejects.toThrow("not a known pane");
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    useWorkspaceListStore.setState({ workspaces: [] }); finish();
    await first; await failed;
    expect(mocks.write.mock.calls).toEqual([["local-target-pty", "first"]]);
  });
  it("reports an unwritten queued message while the peer can still receive the reply", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const sessionId = "local-target-pty";
    const first = handleSocketCommand("pane.send_text", { sessionId, text: "first" });
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    const execution = { context: webPaneCommandContext("pane.send_text"), expiresAt: Date.now() + 20_000 };
    const second = handleSocketCommand("pane.send_text", { sessionId, text: "next", enter: true }, execution);
    await vi.advanceTimersByTimeAsync(0);
    // Jump to the reply cutoff without running the timeout callback.
    vi.setSystemTime(execution.expiresAt - 500);
    finish();
    await first;
    await expect(second).resolves.toMatchObject({
      sent: false, reason: "send_deadline", textWritten: false, enterWritten: false,
    });
    expect(mocks.write.mock.calls).toEqual([[sessionId, "first"]]);
  });
  it("does not write an expired peer send after waiting behind another send", async () => {
    vi.useFakeTimers(); let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const execution = { context: webPaneCommandContext("pane.send_text"), expiresAt: Date.now() + 20_000 };
    const first = handleSocketCommand("pane.send_text", { sessionId: "local-target-pty", text: "first" }, execution);
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    const second = handleSocketCommand("pane.send_text", { sessionId: "local-target-pty", text: "expired" }, execution);
    const failed = expect(second).rejects.toThrow("owner request expired");
    await vi.advanceTimersByTimeAsync(0); vi.setSystemTime(execution.expiresAt); finish();
    await first; await failed;
    await expect(second).rejects.toMatchObject({ phase: "before_dispatch" });
    expect(mocks.write.mock.calls).toEqual([["local-target-pty", "first"]]);
  });
  it("reports an unsent queued message at the reply cutoff while the peer request is still valid", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const sessionId = "local-target-pty";
    const execution = request("pane.send_text", { sessionId, text: "second", enter: true });
    const first = handleSocketCommand("pane.send_text", { sessionId, text: "first" }, execution);
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    const second = handleSocketCommand("pane.send_text", execution.args, execution);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    // Release the queue at the cutoff before the timeout callback runs.
    vi.setSystemTime(execution.expiresAt - 500);
    finish();
    await first;
    await expect(second).resolves.toMatchObject({
      sent: false, reason: "send_deadline", textWritten: false, enterWritten: false,
    });
    expect(mocks.write.mock.calls).toEqual([[sessionId, "first"]]);
  });
  it.each([
    { remaining: 0, response: { error: "pane.send_text owner request expired", expiredBeforeExecution: true } },
    { remaining: 500, response: { result: expect.objectContaining({
      sent: false, reason: "send_deadline", textWritten: false, enterWritten: false,
    }) } },
  ])("reports a queued peer send with $remaining ms left before expiry", async ({ remaining, response }) => {
    vi.useFakeTimers(); mocks.label = OWNER;
    useWorkspaceListStore.setState({ workspaces: [workspace("peer")], activeWorkspaceId: "peer-ws" });
    await listenForPeerSocketCommands();
    const sessionId = "peer-target-pty";
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = deliver(OWNER, REQUEST, request("pane.send_text", { sessionId, text: "first" }, "first"));
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    const payload = request("pane.send_text", { sessionId, text: "second", enter: true }, "second");
    const second = deliver(OWNER, REQUEST, payload);
    await vi.dynamicImportSettled();
    // Resume the owner at the queue boundary before any pending timers run.
    vi.setSystemTime(payload.expiresAt - remaining); finish();
    await Promise.all([first, second]);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", RESULT, expect.objectContaining({
      requestId: payload.requestId, ...response,
    }));
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "prepare_pane_message")).toHaveLength(1);
    expect(mocks.write.mock.calls).toEqual([[sessionId, "first"]]);
  });
  it.each([500, 0])("reports the correct deadline for a queued peer submit with %i ms left", async remaining => {
    vi.useFakeTimers(); mocks.label = OWNER;
    useWorkspaceListStore.setState({ workspaces: [workspace("peer")], activeWorkspaceId: "peer-ws" });
    await listenForPeerSocketCommands();
    let finish!: () => void;
    mocks.write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const sessionId = "peer-target-pty";
    const firstRequest = request("pane.send_text", { sessionId, text: "first" }, "first");
    const first = handleSocketCommand(firstRequest.cmd, firstRequest.args, firstRequest);
    await vi.waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    const payload = request("pane.send_text", { sessionId, text: "second", enter: true });
    const queued = deliver(OWNER, REQUEST, payload);
    await vi.advanceTimersByTimeAsync(0);
    // Advance the clock without firing the early reply timer.
    vi.setSystemTime(payload.expiresAt - remaining);
    finish();
    await first; await queued;
    expect(mocks.emitTo).toHaveBeenCalledExactlyOnceWith("main", RESULT, expect.objectContaining(remaining === 0
      ? { error: "pane.send_text owner request expired", expiredBeforeExecution: true }
      : { result: expect.objectContaining({ reason: "send_deadline", textWritten: false, enterWritten: false }) }));
    expect(mocks.write.mock.calls).toEqual([[sessionId, "first"]]);
  });
  it("does not send Enter after the target has moved out during text echo", async () => {
    await connectOwner();
    mocks.buffer.mockReturnValueOnce(["ready"]).mockReturnValue(["ready hello"]);
    mocks.write.mockImplementation(async () => { useWorkspaceListStore.setState({ workspaces: [] }); });
    await expect(handleSocketCommand("pane.send_text", { sessionId: "peer-target-pty", text: "hello", enter: true })).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: true, enterWritten: false });
    expect(mocks.write.mock.calls).toEqual([["peer-target-pty", "hello"]]);
  });
});
