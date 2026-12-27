// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), nextContext: 0, nextChannel: 0, seq: 0, backendAt: 0, blockPaint: false,
  webglOwners: new Set<object>(), exit: undefined as (() => void) | undefined,
  channelMismatch: false, blockDomPaint: false,
  observeWrite: undefined as ((term: import("@xterm/xterm").Terminal, data: string | Uint8Array) => void) | undefined,
  terminalInstances: [] as any[], probeFails: false, attachFails: false, holdCallbacks: false, held: [] as Array<() => void>,
  channels: new Map<string, any>(), raw: "P\r\n", offset: 0, producerEpoch: 1, alive: true,
  // R1: the size fit() gives the terminal (null keeps the size, as before), and a gate the
  // attach waits on, so a test can change the pane's size while the attach is in flight.
  fitSize: null as null | { cols: number; rows: number }, attachGate: null as null | Promise<void>,
  // R1: a gate the read of the missed output waits on.
  scrollbackGate: null as null | Promise<void>,
  persistedEnd: 0 as number | undefined,
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  Channel: class<T> {
    onmessage?: (message: T) => void; id = ++mocks.nextChannel;
  },
  invoke: async (command: string, ...parameters: any[]) => {
    const args = parameters[0] ?? {};
    if (command === "get_session_attachment_contexts") {
      if (args.existingOnly && !mocks.alive) throw "tearout_session_not_alive";
      return args.sessionIds.map((session_id: string) => ({
        backend_epoch: "fixture-backend", transfer_id: args.transferToken ?? null, transfer_token: args.transferToken ?? null,
        session_id, window_label: "main", window_incarnation: "fixture-window",
        attachment_epoch: ++mocks.nextContext, nonce: String(mocks.nextContext), existing_only: args.existingOnly || mocks.alive,
      }));
    }
    if (command === "create_session" || command === "tearout_attach") mocks.channels.set(args.sessionId, args.onData);
    if (command === "create_session" && mocks.attachGate) await mocks.attachGate;
    if (command === "get_session_scrollback" && mocks.scrollbackGate) await mocks.scrollbackGate;
    const result = await mocks.invoke(command, ...parameters);
    return command === "create_session" || command === "tearout_attach" ? result ?? args.attachmentContext : result;
  },
}));

vi.mock("../../src/lib/ipc", async original => {
  const ipc = await original<typeof import("../../src/lib/ipc")>();
  return {
    ...ipc,
    getSessionChannelId: (...args: Parameters<typeof ipc.getSessionChannelId>) =>
      mocks.channelMismatch ? undefined : ipc.getSessionChannelId(...args),
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(() => Promise.resolve()),
  listen: vi.fn((name: string, listener: (event: { payload: { session_epoch: number } }) => void) => {
    if (name.startsWith("pty-exit-")) mocks.exit = () => listener({ payload: { session_epoch: mocks.producerEpoch } });
    return Promise.resolve(() => {});
  }),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(() => Promise.resolve()) }));

vi.mock("allotment", async () => {
  const React = await import("react");
  const Pane = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Allotment = Object.assign(
    React.forwardRef(function MockAllotment(
      { children }: { children?: React.ReactNode },
      _ref: React.ForwardedRef<unknown>,
    ) {
      return <div data-allotment>{children}</div>;
    }),
    { Pane },
  );
  return { Allotment };
});

vi.mock("../../src/components/terminal/AgentTabConversation", async () => {
  const { useLayoutEffect } = await import("react");
  return { AgentTabConversation: ({ onVisible }: { onVisible: (visible: boolean) => void }) => {
    useLayoutEffect(() => { onVisible(true); return () => onVisible(false); }, [onVisible]);
    return null;
  } };
});

vi.mock("@xterm/xterm", async original => {
  const actual = await original<typeof import("@xterm/xterm")>();
  class ObservedTerminal extends actual.Terminal {
    constructor(options: any) { super({ ...options, cols: 80, rows: 24 }); mocks.terminalInstances.push(this); }
    get onRender() {
      return (listener: (event: { start: number; end: number }) => void) =>
        super.onRender(event => {
          const blocked = mocks.webglOwners.has(this) ? mocks.blockPaint : mocks.blockDomPaint;
          if (!blocked) listener(event);
        });
    }
    write(data: string | Uint8Array, callback?: () => void): void {
      mocks.observeWrite?.(this, data);
      super.write(data, () => {
        if (mocks.holdCallbacks && callback) mocks.held.push(callback);
        else callback?.();
      });
    }
  }
  return { ...actual, Terminal: ObservedTerminal };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {
  private term?: { cols: number; rows: number; resize(cols: number, rows: number): void };
  activate(term: any): void { this.term = term; }
  dispose(): void {}
  fit(): void {
    const size = mocks.fitSize;
    if (size && this.term && (this.term.cols !== size.cols || this.term.rows !== size.rows)) this.term.resize(size.cols, size.rows);
  }
} }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {
  onContextLoss() { return { dispose() {} }; }
  private term?: object;
  activate(term: object) { this.term = term; mocks.webglOwners.add(term); }
  dispose() { if (this.term) mocks.webglOwners.delete(this.term); }
} }));

vi.mock("../../src/components/dashboard/DashboardView", () => ({ DashboardView: () => null }));
import { DetachedDashboardSurface } from "../../src/components/dashboard/DetachedDashboardSurface";
import * as resync from "../../src/components/terminal/terminalResyncScheduler";
import TerminalPane from "../../src/components/workspace/TerminalPane";
import CrsmPalette, { __resetCrsmSessionCacheForTests } from "../../src/components/CommandPalette/CrsmPalette";
import { terminalPaneStrings } from "../../src/components/workspace/terminalPaneStrings";
import { useToastStore } from "../../src/stores/toastStore";
import { sessionDraft, eraseSequenceFor, restorableText } from "../../src/lib/inputLineDraft";
import { MAX_CACHED_TERMINALS, cacheOrDisposeOnUnmount, type CachedTerm } from "../../src/components/terminal/terminalCache";
import { TerminalHealthMonitor, TerminalStreamHealth, terminalHealthMonitor } from "../../src/lib/terminalStreamHealth";
import { observePtyEpoch, ptyReadGeneration } from "../../src/lib/ptyReadGeneration";
import { PtyRecorder, serializePtyRecording } from "../../src/lib/ptyReplay";
import { expectTearoutAttachments } from "../../src/lib/tearout/sessionAttachment";
import { reportTerminalDiagnostic } from "../../src/lib/terminalDiagnostics";
import { admitPaintRepair } from "../../src/components/terminal/terminalPaintBudget";
import XTermWrapper, { TERMINAL_SEARCH_EVENT } from "../../src/components/terminal/XTermWrapper";
import { evictTerminalCache, liveTerms, termCache, isTerminalParsingCurrentOutput } from "../../src/components/terminal/terminalCache";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useLauncherDirsStore } from "../../src/stores/launcherDirsStore";
import { useNewWorkspace } from "../../src/components/setup/useNewWorkspace";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { prepareStartupSessionGate } from "../../src/lib/startupSessionGate";
import { useUiStore } from "../../src/stores/uiStore";
import { useThemeStore } from "../../src/stores/themeStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";

let host: HTMLDivElement, root: Root, sequence = 0, sessionId: string;
async function mount(withHeader = false, initialReplay?: string[], requireCurrent = true, command = "synthetic-shell") {
  await act(async () => root.render(withHeader
    ? <TerminalPane pane={useWorkspaceListStore.getState().workspaces[0].panes[0]} workspaceId="w" />
    : <XTermWrapper workspaceId="w" sessionId={sessionId} command={command} args={[]} initialReplay={initialReplay} />));
  await vi.waitFor(() => expect(liveTerms.has(sessionId)).toBe(true));
  if (requireCurrent) await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
}
function text(): string[] {
  const term = liveTerms.get(sessionId)!;
  return Array.from({ length: term.buffer.active.length }, (_, row) => term.buffer.active.getLine(row)?.translateToString(true) ?? "");
}
function snapshot(): ArrayBuffer {
  const data = new TextEncoder().encode(mocks.raw), frame = new ArrayBuffer(48 + data.length), view = new DataView(frame);
  new Uint8Array(frame).set([0x4d, 0x43, 0x53, 0x32]);
  view.setBigUint64(8, BigInt(mocks.offset), true); view.setBigUint64(16, BigInt(mocks.offset + data.length), true);
  view.setBigUint64(24, BigInt(mocks.producerEpoch), true);
  if (mocks.persistedEnd !== undefined) view.setUint32(44, mocks.persistedEnd + 1, true);
  new Uint8Array(frame, 48).set(data); return frame;
}
function output(data: string): void {
  const start = mocks.offset + new TextEncoder().encode(mocks.raw).length;
  mocks.raw += data;
  deliverFrame(data, start);
}
function deliverFrame(data: string, start: number, resync = false): void {
  mocks.channels.get(sessionId).onmessage(dataFrame(data, start, resync));
}
function dataFrame(data: string | Uint8Array, start: number, resync = false): ArrayBuffer {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const frame = new ArrayBuffer(40 + bytes.length), view = new DataView(frame);
  new Uint8Array(frame).set([0x4d, 0x43, 0x58, 0x31]);
  view.setUint32(4, Number(resync), true);
  view.setBigUint64(8, 1n, true); view.setBigUint64(16, BigInt(++mocks.seq), true);
  view.setBigUint64(24, BigInt(start), true); view.setBigUint64(32, BigInt(start + bytes.length), true);
  new Uint8Array(frame, 40).set(bytes); return frame;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 1056, bottom: 480, width: 1056, height: 480, toJSON: () => ({}) });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1056);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    font: "14px monospace", fillStyle: "#000000", globalCompositeOperation: "copy",
    measureText: (value: string) => ({ width: value.length * 8, actualBoundingBoxAscent: 11, actualBoundingBoxDescent: 3 }),
    fillRect() {}, clearRect() {}, drawImage() {}, putImageData() {},
    getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }),
    createLinearGradient: () => ({ addColorStop() {} }),
  } as never);
  mocks.invoke.mockReset(); mocks.terminalInstances.length = 0; mocks.held.length = 0;
  mocks.seq = 0; mocks.backendAt = 0; mocks.blockPaint = mocks.blockDomPaint = false;
  mocks.webglOwners.clear(); mocks.exit = undefined; mocks.channelMismatch = false;
  mocks.probeFails = mocks.attachFails = false;
  mocks.fitSize = null; mocks.attachGate = null; mocks.scrollbackGate = null; mocks.observeWrite = undefined;
  mocks.persistedEnd = 0;
  useToastStore.setState({ toasts: [] });
  mocks.holdCallbacks = false; mocks.channels.clear(); mocks.raw = "P\r\n"; mocks.offset = 0; mocks.producerEpoch = 1; mocks.alive = true;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "human_sent_snapshot") return { since: 1, sent: {} };
    if (command === "get_session_output_snapshot") return { [sessionId]: mocks.backendAt };
    if (command === "get_codex_restore_epoch") return mocks.producerEpoch;
    if (command === "get_terminal_config") return { font_size: 14, shell: "synthetic-shell", background: "#000000", foreground: "#ffffff", ansi: [], windows_build_number: null };
    if (command === "is_session_alive" && mocks.probeFails) throw Error("synthetic-probe-error");
    if (command === "create_session" && mocks.attachFails) throw "synthetic-attach-error";
    if (command === "is_session_alive") return mocks.alive;
    if (command === "get_session_scrollback") return snapshot();
    if (command === "get_transcript_user_prompts") return [];
    return undefined;
  });
  sessionId = (++sequence).toString(16).padStart(8, "0") + "-a123-4020-b013-000000000000";
  useSettingsStore.setState({ agentTabContent: "terminal", terminalRenderer: "dom", notificationsEnabled: true });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
  useDashboardViewStore.setState({ open: false });
  useUiStore.setState({ activePaneId: sessionId, focusRevision: 0, zoomedPaneId: null });
  useWorkspaceListStore.setState({ activeWorkspaceId: "w", workspaces: [{ id: "w", name: "Fixture", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: "p", sessionId, agentId: "shell-starter", activeTabId: "t", tabs: [{ id: "t", sessionId, agentId: "shell-starter", type: "terminal" }] }] }] });
  host = document.createElement("div"); host.dataset.cmuxThemedRoot = "true"; host.style.cssText = "height:480px;width:1056px";
  document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); evictTerminalCache(sessionId); host.remove();
  useSessionAttentionStore.getState().resetForTests();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});


const recovery = (reason: "paint" | "channel" | "manual") =>
  mocks.invoke.mock.calls.filter(([command, args]) =>
    command === "report_renderer_heartbeat" && args?.diagnostic?.reason === reason)
    .map(([, args]) => args.diagnostic);

async function stallWebgl({ failRefresh = false, covered = false, withHeader = false, beforePoll }: {
  failRefresh?: boolean;
  covered?: boolean;
  withHeader?: boolean;
  beforePoll?: (step: number) => void | Promise<void>;
} = {}) {
  useSettingsStore.setState({ terminalRenderer: "webgl", agentTabContent: covered ? "conversation" : "terminal" });
  if (covered) usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { ptyAlive: true, liveAgentKind: "codex" });
  await mount(withHeader);
  if (covered) expect(host.querySelector("[data-hanabi-terminal-surface][inert]")).toBeTruthy();
  const term = liveTerms.get(sessionId)!;
  expect(mocks.webglOwners.has(term)).toBe(true);
  const originalRefresh = term.refresh.bind(term);
  const domRefreshes: Array<[number, number]> = [];
  vi.spyOn(term, "refresh").mockImplementation((start, end) => {
    if (!mocks.webglOwners.has(term)) {
      domRefreshes.push([start, end]);
      if (failRefresh && domRefreshes.length === 1) throw Error("synthetic refresh failure");
    }
    originalRefresh(start, end);
  });
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  mocks.blockPaint = true;
  await terminalHealthMonitor.poll();
  for (let i = 0; i < 8; i++) {
    await beforePoll?.(i);
    now += 2000;
    mocks.backendAt = now - 10;
    await act(async () => output("line-" + i + "\r\n"));
    if (host.style.visibility !== "hidden") {
      await vi.waitFor(() => expect(text()).toContain("line-" + i));
    }
    await terminalHealthMonitor.poll();
  }
  return { term, domRefreshes };
}

const resizeLog = () => mocks.invoke.mock.calls.filter(([command]) => command === "resize_session")
  .map(([, args]) => `${args.cols}x${args.rows}`);
const settle = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const renderWrapper = (agentKind?: "codex") => act(async () => root.render(
  <XTermWrapper workspaceId="w" sessionId={sessionId} command="synthetic-shell" args={[]} agentKind={agentKind} />));
const setShown = (shown: boolean) => act(async () => {
  host.style.display = shown ? "" : "none";
  window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
});
/** Records, in order, every resize request and every write that carries `marker` with the terminal's width then. */
function recordOrder(marker: string): string[] {
  const events: string[] = [];
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "resize_session") events.push(`resize ${args[0].cols}x${args[0].rows}`);
    return base(command, ...args);
  });
  mocks.observeWrite = (term, data) => {
    if (typeof data === "string" && data.includes(marker)) events.push(`write@${term.cols}`);
  };
  return events;
}
async function cacheAt(cols: number, rows: number, agentKind?: "codex") {
  mocks.fitSize = { cols, rows };
  await renderWrapper(agentKind);
  await vi.waitFor(() => expect(liveTerms.has(sessionId)).toBe(true));
  await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
  await act(async () => root.render(null));
  expect(termCache.has(sessionId)).toBe(true);
  mocks.invoke.mockClear();
}

it("reads the current face and dragged size after both the session probe and the first config load", async () => {
  const initial = useThemeStore.getState();
  const base = mocks.invoke.getMockImplementation()!;
  let finishProbe!: () => void, finishConfig!: () => void;
  const probe = new Promise<void>(resolve => { finishProbe = resolve; });
  const config = new Promise<void>(resolve => { finishConfig = resolve; });
  mocks.invoke.mockImplementation(async (command, ...args) => {
    if (command === "is_session_alive") await probe;
    if (command === "get_terminal_config") await config;
    return base(command, ...args);
  });
  try {
    await renderWrapper();
    expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "is_session_alive")).toBe(true);
    expect(mocks.terminalInstances).toHaveLength(0);
    await act(async () => {
      initial.setFontFamily("monospace");
      initial.previewDrag({ fontSize: 19 });
    });
    await act(async () => { finishProbe(); });
    await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "get_terminal_config")).toBe(true));
    const terminal = liveTerms.get(sessionId)!;
    expect(terminal.options.fontFamily).toBe("monospace");
    expect(terminal.options.fontSize).toBe(19);
    await act(async () => {
      initial.setFontFamily("serif");
      initial.previewDrag({ fontSize: 21 });
    });
    await act(async () => { finishConfig(); });
    expect(terminal.options.fontFamily).toBe("serif");
    expect(terminal.options.fontSize).toBe(21);
    expect(useThemeStore.getState().fontSize).toBe(initial.fontSize);
    await act(async () => {
      initial.setFontSize(21);
      initial.previewDrag(null);
    });
    expect(terminal.options.fontSize).toBe(21);
    expect(useThemeStore.getState().fontSize).toBe(21);
  } finally {
    finishProbe();
    finishConfig();
    await act(async () => { useThemeStore.setState(initial); });
  }
});

it("R1 a terminal remounted from the cache after its pane changed size sends the new size once, after the attach, and never its old size", async () => {
  // A workspace that is not one of the two kept mounted is rebuilt when it is shown again. If its
  // panes changed size meanwhile (window resized, sidebar toggled), the fit sent the new size while
  // the attach was still in flight; the attach then sent the size the cached terminal had before the
  // fit, and the next fit the new one again. An agent's TUI redraws its whole screen on every resize,
  // so the person saw it garbled and redrawn several times (test machine r1lag1204). The fit now waits
  // for the attach and the output the terminal missed (next test), so the new size goes out once.
  await cacheAt(80, 24);
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.attachGate = new Promise<void>(resolve => { release = resolve; });
  await renderWrapper();
  await settle(150);
  expect(resizeLog()).toEqual([]);
  await act(async () => { release(); await mocks.attachGate; });
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await vi.waitFor(() => expect(resizeLog()).toContain("66x37"));
  await settle(400);
  expect(resizeLog()).toEqual(["66x37"]);
});

it("R1 output a cached terminal missed while away is written at the width it was produced at, before the terminal refits", async () => {
  // While cached, the PTY kept its old size, so what it printed meanwhile was laid out for that width.
  // Fitting the terminal to the new width before writing that output made xterm wrap it there, and
  // the screen stayed garbled until the TUI redrew (R1 review MAJOR-1).
  await cacheAt(80, 24);
  mocks.raw += "MISSED-" + "x".repeat(70) + "\r\n";
  const events = recordOrder("MISSED-");
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.attachGate = new Promise<void>(resolve => { release = resolve; });
  await renderWrapper();
  await settle(150);
  expect(liveTerms.get(sessionId)!.cols).toBe(80);
  await act(async () => { release(); await mocks.attachGate; });
  await vi.waitFor(() => expect(events).toContain("resize 66x37"));
  await settle(300);
  expect(events).toEqual(["write@80", "resize 66x37"]);
  expect(liveTerms.get(sessionId)!.cols).toBe(66);
});

it("R1 a kept-mounted terminal shown again writes what it missed at the old width before it refits", async () => {
  // The two kept-mounted workspaces only hide their terminals. Output that arrives while hidden is
  // read back from the ring when shown; the refit that the showing starts must wait for it (R1 review MAJOR-1).
  mocks.fitSize = { cols: 80, rows: 24 };
  await mount();
  await setShown(false);
  await act(async () => output("MISSED-" + "x".repeat(70) + "\r\n"));
  mocks.invoke.mockClear();
  const events = recordOrder("MISSED-");
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.scrollbackGate = new Promise<void>(resolve => { release = resolve; });
  await setShown(true);
  await settle(300);
  expect(liveTerms.get(sessionId)!.cols).toBe(80);
  expect(events).toEqual([]);
  await act(async () => { release(); await mocks.scrollbackGate; });
  await vi.waitFor(() => expect(events).toContain("resize 66x37"));
  await settle(300);
  expect(events).toEqual(["write@80", "resize 66x37"]);
});

it("R1 a cached terminal whose missed output cannot be read still refits within the wait's limit", async () => {
  // The refit waits for the missed output only so long; a slow or failing read must not leave the
  // terminal at the old size.
  await cacheAt(80, 24);
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.scrollbackGate = new Promise<void>(resolve => { release = resolve; });
  try {
    await renderWrapper();
    await vi.waitFor(() => expect(attached().length).toBe(1));
    await settle(400);
    expect(resizeLog()).toEqual([]);
    await vi.waitFor(() => expect(resizeLog()).toEqual(["66x37"]), { timeout: 2500 });
  } finally {
    await act(async () => { release(); await mocks.scrollbackGate; });
  }
});

it("R1 an agent tab whose output passed the ring while away refits once, without the one-row-shorter redraw on top", async () => {
  // When the 256 KB ring moved past what the cached terminal had written, the screen is rebuilt from
  // the ring and an agent's TUI is asked to redraw with a one-row-shorter resize and back. A real
  // resize after the rebuild already makes it redraw; the extra round trip was two more redraws,
  // one of them a row short (R1 review MAJOR-2).
  await cacheAt(80, 24, "codex");
  mocks.offset += 4096;
  mocks.raw = "\x1b[?1049h\x1b[Hfresh screen\r\n";
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.attachGate = new Promise<void>(resolve => { release = resolve; });
  await renderWrapper("codex");
  await settle(120);
  await act(async () => { release(); await mocks.attachGate; });
  await vi.waitFor(() => expect(resizeLog()).toContain("66x37"));
  await settle(300);
  expect(resizeLog()).toEqual(["66x37"]);
});

it("R1 an agent tab whose output passed the ring still asks its TUI to redraw when its size did not change", async () => {
  await cacheAt(80, 24, "codex");
  mocks.offset += 4096;
  mocks.raw = "\x1b[?1049h\x1b[Hfresh screen\r\n";
  await renderWrapper("codex");
  await vi.waitFor(() => expect(resizeLog()).toContain("80x23"));
  await settle(300);
  expect(resizeLog()).toEqual(["80x23", "80x24"]);
});

it("R1 the one-row-shorter redraw puts the rows back even when the pane is hidden in between", async () => {
  // Hidden between the two resizes, the PTY stayed a row short while the terminal still counted the
  // full rows as sent, so no later fit put them back (R1 review MINOR-7).
  await cacheAt(80, 24, "codex");
  mocks.offset += 4096;
  mocks.raw = "\x1b[?1049h\x1b[Hfresh screen\r\n";
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "resize_session" && args[0].rows === 23) {
      host.style.display = "none";
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return base(command, ...args);
  });
  await renderWrapper("codex");
  await vi.waitFor(() => expect(resizeLog()).toContain("80x23"));
  await settle(300);
  expect(resizeLog()).toEqual(["80x23", "80x24"]);
});

it("R1 a terminal first built in a hidden pane does not send xterm's default size to a live session", async () => {
  // A hidden pane cannot be measured, so its new terminal still has xterm's default 80x24. Sending
  // that to a live TUI made it redraw at 80x24 behind the scenes and again at the real size when
  // shown (R1 review MINOR-5).
  host.style.display = "none";
  mocks.fitSize = { cols: 66, rows: 37 };
  await mount(false, undefined, false);
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(150);
  expect(resizeLog()).toEqual([]);
  await setShown(true);
  await vi.waitFor(() => expect(resizeLog()).toContain("66x37"));
  await settle(300);
  expect(resizeLog()).toEqual(["66x37"]);
});

it("R1 a terminal first built hidden sends its size when shown, even when that is xterm's default", async () => {
  // The hidden first build sent nothing, so the PTY's size is not known; a pane that measures exactly
  // 80x24 when shown must still send it (R1 review MINOR-5).
  host.style.display = "none";
  mocks.fitSize = { cols: 80, rows: 24 };
  await mount(false, undefined, false);
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(150);
  expect(resizeLog()).toEqual([]);
  await setShown(true);
  await vi.waitFor(() => expect(resizeLog()).toContain("80x24"));
  await settle(300);
  expect(resizeLog()).toEqual(["80x24"]);
});

it("R1 a terminal built for the first time sends, after the attach, only the size it has then", async () => {
  // The first build measures the pane before the attach. When the pane changes size during the
  // attach, only the new size is sent afterwards, not the first measurement (R1 review MINOR-3).
  mocks.fitSize = { cols: 80, rows: 24 };
  let release!: () => void;
  mocks.attachGate = new Promise<void>(resolve => { release = resolve; });
  await renderWrapper();
  await vi.waitFor(() => expect(liveTerms.has(sessionId)).toBe(true));
  await settle(60);
  mocks.fitSize = { cols: 66, rows: 37 };
  await act(async () => { window.dispatchEvent(new CustomEvent("mycmux:terminal-layout-change", { detail: { workspaceId: "w" } })); });
  await settle(300);
  expect(resizeLog()).toEqual([]);
  await act(async () => { release(); await mocks.attachGate; });
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(400);
  expect(resizeLog()).toEqual(["66x37"]);
});

/** Fails the first read of the missed output; later reads go through. */
function failFirstScrollbackRead(): void {
  let reads = 0;
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "get_session_scrollback" && ++reads === 1) throw Error("synthetic read failure");
    return base(command, ...args);
  });
}

it("R1 a cached terminal whose first read of its missed output fails still writes it at the old width before it refits", async () => {
  // A failed read used to release the hold at once, so the retry wrote the missed output into the
  // refitted terminal and it wrapped there. The retry or the limit releases it now (R1 second review MINOR-2).
  await cacheAt(80, 24);
  mocks.raw += "MISSED-" + "x".repeat(70) + "\r\n";
  const events = recordOrder("MISSED-");
  failFirstScrollbackRead();
  mocks.fitSize = { cols: 66, rows: 37 };
  await renderWrapper();
  await vi.waitFor(() => expect(events).toContain("resize 66x37"), { timeout: 2500 });
  await settle(300);
  expect(events).toEqual(["write@80", "resize 66x37"]);
});

it("R1 a kept-mounted terminal shown again whose first read fails writes on the retry before it refits", async () => {
  // The read of a terminal shown again is retried within the wait's limit; the refit waits for the
  // retry, not for the failure (R1 second review MINOR-7 (c)).
  mocks.fitSize = { cols: 80, rows: 24 };
  await mount();
  await setShown(false);
  await act(async () => output("MISSED-" + "x".repeat(70) + "\r\n"));
  mocks.invoke.mockClear();
  const events = recordOrder("MISSED-");
  failFirstScrollbackRead();
  mocks.fitSize = { cols: 66, rows: 37 };
  await setShown(true);
  await vi.waitFor(() => expect(events).toContain("resize 66x37"), { timeout: 2500 });
  await settle(300);
  expect(events).toEqual(["write@80", "resize 66x37"]);
});

it("R1 a terminal shown, hidden and shown again before its read counts the wait from the last showing", async () => {
  // A wait kept from the first showing ran out soon after the second and refitted before the read,
  // so the output was written into the new width (R1 second review MINOR-4).
  mocks.fitSize = { cols: 80, rows: 24 };
  await mount();
  await setShown(false);
  await act(async () => output("MISSED-" + "x".repeat(70) + "\r\n"));
  mocks.invoke.mockClear();
  const events = recordOrder("MISSED-");
  mocks.fitSize = { cols: 66, rows: 37 };
  let release!: () => void;
  mocks.scrollbackGate = new Promise<void>(resolve => { release = resolve; });
  try {
    await setShown(true);
    await settle(1000);
    await setShown(false);
    await settle(100);
    await setShown(true);
    // 1.8 s after the first showing, 0.7 s after the second.
    await settle(700);
    expect(events).toEqual([]);
  } finally {
    await act(async () => { release(); await mocks.scrollbackGate; });
  }
  await vi.waitFor(() => expect(events).toContain("resize 66x37"));
  await settle(300);
  expect(events).toEqual(["write@80", "resize 66x37"]);
});

it("R1 a pane that stays on screen while its channel is recovered keeps following its pane's size", async () => {
  // Recovery reattaches a terminal that never left the screen. Holding its fits for the read made the
  // pane stop following a border drag until the read came back (R1 second review MINOR-1).
  vi.useFakeTimers();
  mocks.fitSize = { cols: 80, rows: 24 };
  await mount();
  let release!: () => void;
  mocks.scrollbackGate = new Promise<void>(resolve => { release = resolve; });
  try {
    const attachesBefore = attached().length;
    // The recovery's attach has told the backend the pane's visibility, which it does right where it
    // decides whether to hold fits. Waiting for any attach let the mount's pass at once (R1 check r4
    // T4-1-2); stopping at this point keeps the wait well inside the hold's limit.
    const recoveryAttachShown = () => {
      const calls = mocks.invoke.mock.calls.map(([command]) => command);
      const at = calls.lastIndexOf("create_session");
      return attached().length > attachesBefore && calls.indexOf("set_frontend_visible", at) > at;
    };
    await pollForChannelRecovery();
    await vi.waitFor(() => expect(recovery("channel").map(row => row.event)).toContain("start"));
    await act(async () => {
      for (let step = 0; step < 100 && !recoveryAttachShown(); step++) await vi.advanceTimersByTimeAsync(10);
    });
    expect(recoveryAttachShown()).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    mocks.invoke.mockClear();
    mocks.fitSize = { cols: 66, rows: 37 };
    await act(async () => { window.dispatchEvent(new CustomEvent("mycmux:terminal-layout-change", { detail: { workspaceId: "w" } })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(resizeLog()).toEqual(["66x37"]);
  } finally {
    await act(async () => { release(); await mocks.scrollbackGate; });
  }
});

it("R1 the one-row-shorter redraw ends on a size sent while its shorter one was in flight", async () => {
  // A fit that sent a new size during the shorter resize could land before it, leaving the PTY a row
  // short of a size it no longer has; that size is sent again after the shorter one (R1 review
  // MINOR-7, second review MINOR-7 (a)).
  await cacheAt(80, 24, "codex");
  mocks.offset += 4096;
  mocks.raw = "\x1b[?1049h\x1b[Hfresh screen\r\n";
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "resize_session" && args[0].rows === 23) {
      mocks.fitSize = { cols: 66, rows: 37 };
      window.dispatchEvent(new CustomEvent("mycmux:terminal-layout-change", { detail: { workspaceId: "w" } }));
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return base(command, ...args);
  });
  await renderWrapper("codex");
  await vi.waitFor(() => expect(resizeLog()).toContain("80x23"));
  await settle(600);
  expect(resizeLog()).toEqual(["80x23", "66x37", "66x37"]);
});

it("R1 a shell tab remounted from the cache at the same size sends that size once, after the attach", async () => {
  // A refit to the same size sends nothing, so the attach sends it itself, as it always has; once,
  // not again for the refit (R1 second review MINOR-7 (b)).
  await cacheAt(80, 24);
  await renderWrapper();
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(400);
  expect(resizeLog()).toEqual(["80x24"]);
});

it("R1 a shell tab remounted from the cache at the same size whose first read fails still sends that size once", async () => {
  // After a failed read the attach left its send to whatever released the hold, and that refit sends
  // nothing for an unchanged size, so no size went out at all (R1 check r4 R4-1-1).
  await cacheAt(80, 24);
  failFirstScrollbackRead();
  await renderWrapper();
  await vi.waitFor(() => expect(resizeLog()).toEqual(["80x24"]), { timeout: 2500 });
  await settle(400);
  expect(resizeLog()).toEqual(["80x24"]);
});

it("R1 a shell tab remounted from the cache whose first read fails after the wait's limit sends its size then", async () => {
  // The limit released the hold while the read was still out, so nothing is left to release it
  // when the read fails; the attach sends its size itself (R1 check r4 R4-1-1).
  await cacheAt(80, 24);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "get_session_scrollback" && ++reads === 1) {
      await gate;
      throw Error("synthetic slow read failure");
    }
    return base(command, ...args);
  });
  await renderWrapper();
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(1700);
  expect(resizeLog()).toEqual([]);
  await act(async () => { release(); await gate; });
  await vi.waitFor(() => expect(resizeLog()).toEqual(["80x24"]));
  await settle(400);
  expect(resizeLog()).toEqual(["80x24"]);
});

it("R1 a shell tab remounted from the cache whose reads keep failing sends its size when the wait's limit runs out", async () => {
  // No read releases the hold, so the limit does, and it makes the attach's send (R1 check r4 R4-1-1).
  await cacheAt(80, 24);
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...args: any[]) => {
    if (command === "get_session_scrollback") throw Error("synthetic read failure");
    return base(command, ...args);
  });
  await renderWrapper();
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(1000);
  expect(resizeLog()).toEqual([]);
  await vi.waitFor(() => expect(resizeLog()).toEqual(["80x24"]), { timeout: 2000 });
  await settle(400);
  expect(resizeLog()).toEqual(["80x24"]);
});

it("R1 a cached terminal rebuilt in a hidden pane sends its old size, and writes what it missed at that width when shown", async () => {
  // A hidden pane cannot write the missed output, so the attach releases the hold and sends the size
  // the terminal still has, as it always has; the showing takes the hold again, so the output is
  // written before the refit (R1 check r4 T4-1-1).
  await cacheAt(80, 24);
  mocks.raw += "MISSED-" + "x".repeat(70) + "\r\n";
  const events = recordOrder("MISSED-");
  host.style.display = "none";
  mocks.fitSize = { cols: 66, rows: 37 };
  await renderWrapper();
  await vi.waitFor(() => expect(attached().length).toBe(1));
  await settle(400);
  expect(events).toEqual(["resize 80x24"]);
  await setShown(true);
  await vi.waitFor(() => expect(events).toContain("resize 66x37"));
  await settle(300);
  expect(events).toEqual(["resize 80x24", "write@80", "resize 66x37"]);
});

it("paintRepair switches WebGL to DOM and refreshes the whole same Terminal", async () => {
  const { term, domRefreshes } = await stallWebgl();
  await vi.waitFor(() => expect(recovery("paint").map(row => row.event)).toContain("end"), { timeout: 3800 });
  expect(mocks.webglOwners.has(term)).toBe(false);
  expect(domRefreshes[0]).toEqual([0, term.rows - 1]);
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(mocks.terminalInstances).toEqual([term]);
  expect(attached()).toHaveLength(1);
  expect(mocks.invoke.mock.calls.filter(([c]) => c === "get_session_scrollback")).toHaveLength(1);
});

it("paintRepair fails when the product's full refresh throws after WebGL disposal", async () => {
  await stallWebgl({ failRefresh: true });
  expect(recovery("paint").map(row => row.event)).toContain("failed");
  expect(recovery("paint").map(row => row.event)).not.toContain("end");
});

it.each([true, false])("resumes the terminal once on dashboard close (output while covered = %s)", async changed => {
  await act(async () => root.render(<DetachedDashboardSurface>
    <XTermWrapper workspaceId="w" sessionId={sessionId} command="synthetic-shell" args={[]} />
  </DetachedDashboardSurface>));
  await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
  const request = vi.spyOn(resync, "requestTerminalResync");
  const snapshots = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "get_session_scrollback").length;
  const visibility = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "set_frontend_visible").map(([, args]) => args.visible);
  const before = text();
  mocks.invoke.mockClear();

  await act(async () => useDashboardViewStore.getState().openView());
  // While parked, the PTY appends to scrollback without delivering a frontend frame.
  if (changed) mocks.raw += "finished while covered\r\n";
  expect(text()).toEqual(before);
  expect(snapshots()).toBe(0);
  expect(request).not.toHaveBeenCalled();
  await act(async () => useDashboardViewStore.getState().close());
  expect(request).toHaveBeenCalledExactlyOnceWith(sessionId, expect.any(Boolean), expect.any(Function));
  await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
  if (changed) expect(text().filter(line => line === "finished while covered")).toHaveLength(1);
  else expect(text()).toEqual(before);
  // An unchanged store render and the usual focus notification must not replay twice.
  await act(async () => {
    useDashboardViewStore.getState().close();
    window.dispatchEvent(new Event("focus"));
  });
  expect(visibility()).toEqual([false, true]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(snapshots()).toBe(1);
  expect(recovery("channel")).toHaveLength(0);
});

it("paintRepair discards evidence when the terminal hides and returns between polls", async () => {
  const { term } = await stallWebgl({ beforePoll: step => {
    if (step !== 5) return;
    host.style.visibility = "hidden";
    window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
    host.style.visibility = "visible";
    window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
  } });
  expect(mocks.webglOwners.has(term)).toBe(true);
  expect(recovery("paint")).toHaveLength(0);
});

it("a conversation overlay keeps the hidden renderer out of paint-stall recovery", async () => {
  const { term } = await stallWebgl({ covered: true });
  expect(mocks.webglOwners.has(term)).toBe(true);
  expect(recovery("paint")).toHaveLength(0);
});

async function zoomPeer(zoomed: boolean, mainWindow = false) {
  await act(async () => {
    useUiStore.getState().setZoomedPaneId(zoomed ? "peer-pane" : null);
    // In the main shell, CSS hides the sibling. Native siblings stay sized and CSS-visible.
    if (mainWindow) host.style.visibility = zoomed ? "hidden" : "visible";
  });
}

it.each(["main", "native"])("paintRepair excludes a pane behind zoom in the %s window", async shell => {
  const { term } = await stallWebgl({ withHeader: true, beforePoll: async step => {
    if (step === 0) await zoomPeer(true, shell === "main");
  } });
  expect(mocks.webglOwners.has(term)).toBe(true);
  expect(recovery("paint")).toHaveLength(0);
});

it("paintRepair starts fresh after a native pane is briefly covered by zoom", async () => {
  const { term } = await stallWebgl({ withHeader: true, beforePoll: async step => {
    if (step !== 5) return;
    await zoomPeer(true);
    await zoomPeer(false);
  } });
  expect(mocks.webglOwners.has(term)).toBe(true);
  expect(recovery("paint")).toHaveLength(0);
});

it("paintRepair starts fresh after the dashboard opens and closes between polls", async () => {
  const { term } = await stallWebgl({ beforePoll: step => {
    if (step !== 5) return;
    useDashboardViewStore.getState().openView();
    useDashboardViewStore.getState().close();
  } });
  expect(mocks.webglOwners.has(term)).toBe(true);
  expect(recovery("paint")).toHaveLength(0);
});

it("a closing page hands off pending diagnostic totals", () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    reportTerminalDiagnostic("recovery", "failed", sessionId, {}, {}, { reason: "paint" });
  }
  expect(recovery("paint")).toHaveLength(1);
  window.dispatchEvent(new Event("pagehide"));
  const summaries = mocks.invoke.mock.calls.map(([, args]) => args?.diagnostic)
    .filter(row => row?.event === "coalesced");
  expect(summaries).toContainEqual(expect.objectContaining({ numbers: { coalesced: 1, count_paint_failed: 1 } }));
});

it.each([
  ["terminal_reconnect_suppressed:60000", 60_000, false],
  ["terminal_reconnect_suppressed:42000:700000", 42_000, true],
] as const)("only announces a new ten-minute pause on a suppressed channel repair (%s)", async (error, delay, notice) => {
  await mount();
  const at = controlHealthTime();
  const defer = vi.spyOn(terminalHealthMonitor, "deferReconnects").mockImplementation(() => {});
  const invoke = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command, ...args) => {
    if (command === "create_session") throw error;
    return invoke(command, ...args);
  });
  await terminalHealthMonitor.poll();
  mocks.backendAt = at(100);
  at(11_000);
  await terminalHealthMonitor.poll();
  await vi.waitFor(() => expect(defer).toHaveBeenCalledWith(delay));
  const messages = feedback().filter(text => text === "端末とのつなぎ直しを止めました。「つなぎ直す」を押してください");
  expect(messages).toHaveLength(notice ? 1 : 0);
});

it("channel recovery without channel ownership is aborted, with no diagnostic ring read", async () => {
  await mount();
  let now = Date.now();
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  await terminalHealthMonitor.poll();
  mocks.invoke.mockClear();
  mocks.channelMismatch = true;
  now += 11000;
  mocks.backendAt = now - 1;
  await terminalHealthMonitor.poll();
  await vi.waitFor(() => expect(recovery("channel").map(row => row.event)).toContain("aborted"));
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "get_session_scrollback")).toBe(false);
});

it("a late parser callback from invalidated read authority contributes no paint evidence", async () => {
  await mount();
  const observe = vi.spyOn(TerminalStreamHealth.prototype, "observeParse");
  mocks.holdCallbacks = true;
  await act(async () => output("old generation\r\n"));
  await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
  const oldAuthority = ptyReadGeneration(sessionId);
  observePtyEpoch(sessionId, mocks.producerEpoch + 1);
  expect(ptyReadGeneration(sessionId)).not.toBe(oldAuthority);
  mocks.holdCallbacks = false;
  mocks.held.shift()!();
  expect(observe).not.toHaveBeenCalled();
});

const menuLabel = "このタブの表示を描き直す";
async function menuAction(menu: "overflow" | "context" = "overflow", beforeClick?: () => void) {
  if (menu === "context") {
    const tab = host.querySelector<HTMLElement>('[data-tab-id="t"]')!;
    await act(async () => { tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 20 })); });
  } else {
    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${terminalPaneStrings.paneActions}"]`)!;
    await act(async () => trigger.click());
  }
  const item = [...document.querySelectorAll<HTMLElement>('button,[role="menuitem"]')].find(node => node.textContent === menuLabel);
  expect(item, menu).toBeTruthy();
  await act(async () => { beforeClick?.(); item!.click(); });
}
const attached = () => mocks.invoke.mock.calls.filter(([c]) => c === "create_session" || c === "tearout_attach");
const sent = () => mocks.invoke.mock.calls.filter(([c]) => c === "write_to_session").map(([, args]) => args?.data ?? "").join("");
const feedback = () => useToastStore.getState().toasts.map(toast => toast.message);
async function removeThroughLru() {
  await act(async () => root.render(null));
  expect(termCache.has(sessionId)).toBe(true);
  const fillers = Array.from({ length: MAX_CACHED_TERMINALS }, (_, i) => sessionId + "-filler-" + i);
  for (const id of fillers) cacheOrDisposeOnUnmount(id, { term: { dispose() {} } } as CachedTerm);
  expect(termCache.has(sessionId)).toBe(false);
  for (const id of fillers) evictTerminalCache(id);
}
const historicalOutput = "from-ring\r\n\x1b]9988;fixture-preview\x07\x1b[6n\x1b[c\x1b]10;?\x07";
async function historicalEffects(reopen: () => Promise<void>) {
  mocks.raw = historicalOutput;
  let preview = 0;
  const observed = (event: Event) => { preview++; event.stopImmediatePropagation(); };
  window.addEventListener("mycmux:html-out", observed, true);
  try {
    mocks.invoke.mockClear();
    await reopen();
    await vi.waitFor(() => expect(text()).toContain("from-ring"));
    await new Promise(resolve => setTimeout(resolve, 100));
    const reply = sent();
    const result = { preview, dsr: /\x1b\[\d+;\d+R/.test(reply), da: /\x1b\[\?[\d;]+c/.test(reply), color: reply.includes("]10;rgb:") };
    console.info("F5_COLD_REPLAY", JSON.stringify(result));
    return result;
  } finally { window.removeEventListener("mycmux:html-out", observed, true); }
}

function pauseCommand(name: string) {
  const invoke = mocks.invoke.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = vi.fn();
  mocks.invoke.mockImplementation(async (command, ...args) => {
    if (command === name) { started(); await gate; }
    return invoke(command, ...args);
  });
  return { release, wait: () => vi.waitFor(() => expect(started).toHaveBeenCalled()) };
}

it.each([false, true])("focuses the new history pane only after attach unless another field was chosen (%s)", async interrupted => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  __resetCrsmSessionCacheForTests();
  const row = {
    id: "history-1", kind: "claude", label: "History", cwd: "/synthetic", preview: "draft",
    last_activity: "2026-10-16T00:00:00Z", has_user_messages: true, source: "claude-live",
    transcript_path: "/synthetic/record.jsonl", source_path: "", files_modified: [], incomplete_tasks: [],
  };
  const invoke = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "crsm_list_sessions") return { sessions: [row], cacheAgeMs: 0, cacheTtlMs: 60000, refreshing: false };
    if (command === "get_window_tab_index") return [];
    if (command === "session_open_check") return { ...args, status: "ready", account_id: null };
    return invoke(command, args);
  });
  function History() {
    const [open, setOpen] = useState(true);
    const pane = useWorkspaceListStore(state => state.getActiveWorkspace()!.panes[1]);
    return <>
      <div data-cmux-app-screen="">
        <input />
        {pane && <TerminalPane pane={pane} workspaceId="w" />}
      </div>
      <CrsmPalette open={open} onClose={() => setOpen(false)} />
    </>;
  }
  mocks.alive = false;
  useDashboardViewStore.setState({ open: true });
  useUiStore.setState({ activePaneId: null, lastActivePaneId: sessionId });
  const gate = pauseCommand("create_session");
  try {
    await act(async () => root.render(<History />));
    const search = host.querySelector<HTMLInputElement>("[data-history-palette] input")!;
    expect(document.activeElement).toBe(search);
    await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const pane = useWorkspaceListStore.getState().getActiveWorkspace()!.panes[1];
    expect(pane.agentSessionId).toBe(row.id);
    sessionId = pane.sessionId;
    expect(useDashboardViewStore.getState().open).toBe(false);
    expect(useUiStore.getState().activePaneId).toBe(sessionId);
    await gate.wait();
    expect(document.activeElement).toBe(document.body);
    const other = host.querySelector<HTMLInputElement>("[data-cmux-app-screen] input")!;
    if (interrupted) other.focus();
    await act(async () => { gate.release(); });
    await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
    const term = liveTerms.get(sessionId)!;
    expect(document.activeElement).toBe(interrupted ? other : term.textarea);
    if (!interrupted) {
      await act(async () => { term.input("a", true); });
      await vi.waitFor(() => expect(sent()).toBe("a"));
    }
  } finally {
    gate.release();
    __resetCrsmSessionCacheForTests();
  }
});

it.each(["mouse", "keyboard", "outside click", "another field", "different tab", "Escape"])("focuses the launcher and honors its last selection across a slow attach (%s)", async method => {
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(useLauncherDirsStore.getState(), "load").mockResolvedValue(true);
  const { launcherHiddenIds } = useSettingsStore.getState();
  useSettingsStore.setState({ launcherHiddenIds: ["resume"] });
  const newWorkspace = method === "keyboard" || method === "Escape";
  function Picker() {
    const { handleNewWorkspace, handleLauncherEscape } = useNewWorkspace();
    const workspace = useWorkspaceListStore(state => state.getActiveWorkspace())!;
    return <div onKeyDownCapture={handleLauncherEscape}>
      <textarea />
      <button onClick={handleNewWorkspace}>New</button>
      {(!newWorkspace || workspace.id !== "w") && <TerminalPane pane={workspace.panes[0]} workspaceId={workspace.id} />}
    </div>;
  }
  mocks.alive = false;
  const gate = pauseCommand("create_session");
  try {
    if (!newWorkspace) useWorkspaceLayoutStore.getState().addTabToPane("w", "p", "shell-starter", "launcher");
    await act(async () => root.render(<Picker />));
    const previous = host.querySelector("textarea")!;
    if (newWorkspace) {
      previous.focus();
      await act(async () => host.querySelector("button")!.click());
    }
    const search = host.querySelector<HTMLInputElement>("[data-launcher-pane] input")!;
    expect(document.activeElement).toBe(search);
    if (method === "Escape") {
      const escape = () => act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "端");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await escape();
      expect(search.value).toBe("");
      expect(useWorkspaceListStore.getState().activeWorkspaceId).not.toBe("w");
      expect(document.activeElement).toBe(search);
      await escape();
      expect(useWorkspaceListStore.getState().activeWorkspaceId).toBe("w");
      expect(document.activeElement).toBe(previous);
      expect(attached()).toHaveLength(0);
      return;
    }
    if (method === "keyboard") {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "端末");
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    } else {
      const chip = host.querySelector<HTMLButtonElement>('[data-launcher-pane] button[title="端末"]')!;
      await act(async () => {
        chip.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
        chip.click();
      });
    }
    sessionId = useWorkspaceListStore.getState().getActiveWorkspace()!.panes[0].sessionId;
    expect(useUiStore.getState().activePaneId).toBe(sessionId);
    await gate.wait();
    expect(document.activeElement).toBe(document.body);
    if (method === "outside click") document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    if (method === "another field") previous.focus();
    if (method === "different tab") act(() => useUiStore.getState().setActivePaneId("elsewhere"));
    await act(async () => { gate.release(); });
    await vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
    expect(attached()).toHaveLength(1);
    const term = liveTerms.get(sessionId)!;
    if (method === "mouse" || method === "keyboard") {
      expect(document.activeElement).toBe(term.textarea);
      await act(async () => { term.input("a", true); });
      await vi.waitFor(() => expect(sent()).toBe("a"));
    } else expect(document.activeElement).toBe(method === "another field" ? previous : document.body);
  } finally {
    gate.release();
    if (scroll) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    act(() => useSettingsStore.setState({ launcherHiddenIds }));
  }
});

it("reveals the selected startup terminal with its input ready before replay finishes", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  prepareStartupSessionGate([sessionId]);
  const attach = pauseCommand("create_session");
  const replay = pauseCommand("get_session_scrollback");
  try {
    await mount(false, undefined, false);
    await attach.wait();
    const term = liveTerms.get(sessionId)!;
    expect(term.element!.style.opacity).toBe("0");
    await act(async () => { attach.release(); });
    await replay.wait();
    expect(document.activeElement).toBe(term.textarea);
    const first = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefgh";
    await act(async () => { for (const char of first) term.input(char, true); });
    await vi.waitFor(() => expect(sent()).toBe(first));
    await act(async () => { replay.release(); });
    await vi.waitFor(() => expect(term.element!.style.opacity).not.toBe("0"));
  } finally {
    attach.release();
    replay.release();
    prepareStartupSessionGate([]);
  }
});

const colorQueries = "\x1b]10;?\x07\x1b]11;?\x1b\\";
const terminalQueries = colorQueries + "\x1b]12;?\x07\x1b]4;1;?\x07\x1b[5n\x1b[6n\x1b[?6n"
  + "\x1b[c\x1b[>c\x1b[?25$p\x1b[4$p\x1bP$qm\x1b\\\x1b[>q\x1b[?1004h";

const humanNotes = () => mocks.invoke.mock.calls.filter(([name]) => name === "human_sent_note");

it("does not mark the initial prompt on a newly launched tab", async () => {
  mocks.alive = false;
  mocks.raw = "initial prompt\r\n";
  await act(async () => root.render(<XTermWrapper workspaceId="w" sessionId={sessionId} command="synthetic-shell" args={[]}
    launchEnv={{ MYCMUX_HANDOFF: "codex", MYCMUX_HANDOFF_PROMPT_FILE: "prompt.md", MYCMUX_HANDOFF_LAUNCH_KIND: "prompt" }} />));
  await vi.waitFor(() => expect(text()).toContain("initial prompt"));
  expect(humanNotes()).toEqual([]);
});

it.each(["x", "\r", "\u78ba\u5b9a", "\x1b[200~pasted\x1b[201~"])("marks accepted terminal input %j", async data => {
  await mount();
  act(() => { usePaneMetadataStore.getState().setMetadata(sessionId, { agentSessionId: "talk" }); });
  expect(humanNotes()).toEqual([]);
  await act(async () => { liveTerms.get(sessionId)!.input(data, true); });
  expect(humanNotes()).toEqual([["human_sent_note", { ids: [sessionId, "talk"] }]]);
});

it.each([
  ["claude", "", "\x1b[B", "\x1b[B", "Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No", "Do you want to proceed?\r\n  1. Yes\r\n❯ 2. No"],
  ["claude-codex", "", "\x1b[B", "\x1b[B", "Ask User Question", "  1. Small\r\n❯ 2. Large"],
  ["claude-codex", "ab", "t", "o", "Type your answer", "Type your answer: t"],
  ["claude", "ab", "t", "o", "Type your answer", "t\r\nenter to submit · ctrl+g to edit · esc to cancel"],
] as const)("preserves the %s editor (%j) through consecutive answers before the next scan", async (cli, draft, first, second, question, redraw) => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session").map(([, args]) => args);
  act(() => usePaneMetadataStore.getState().setLiveAgent(sessionId, cli, true));
  if (draft) await act(async () => { term.input(draft, true); });
  const before = { ...sessionDraft(sessionId) };
  useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("needs_answer", {
    turn_active: true, ask: { kind: question.startsWith("Do you") ? "approval" : "input", since: 1, count: 1, blocking: true },
  }) } });
  await act(async () => output(question));
  await vi.waitFor(() => expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting"));
  await act(async () => { term.input(first, true); });
  await act(async () => output("\x1b[2J\x1b[H" + redraw));
  await vi.waitFor(() => expect(text()).toContain(redraw.split("\r\n").at(-1)), { interval: 5 });
  await act(async () => { term.input(second, true); term.input("\r", true); });
  expect(writes().slice(-3)).toEqual([first, second, "\r"].map(data => ({ sessionId, data, promptAnswer: true })));
  expect(sessionDraft(sessionId)).toEqual(before);

  // The seat may still be reporting the dialog when the editor comes back.
  await act(async () => output("\x1b[2J\x1b[H──────────\r\n❯ " + draft + "\r\n──────────"));
  await vi.waitFor(() => expect(text()).toContain("──────────"), { interval: 5 });
  await act(async () => { term.input("2", true); });
  expect(writes().at(-1)).toEqual({ sessionId, data: "2" });
  expect(sessionDraft(sessionId).text).toBe(draft + "2");
});

it("keeps arrows and Enter in a blocking question after scanning only its numbered choices", async () => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session").map(([, args]) => args);
  act(() => usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude-codex", true));
  await act(async () => { term.input("ab", true); });
  const before = { ...sessionDraft(sessionId) };
  useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("needs_answer", {
    turn_active: true, ask: { kind: "input", since: 1, count: 1, blocking: true },
  }) } });
  await act(async () => output("\x1b[2J\x1b[H  1. Small\r\n❯ 2. Large"));
  // Wait for the scan itself, not just xterm's redraw.
  await vi.waitFor(() => expect(usePaneMetadataStore.getState().lastLog[sessionId]).toBe("❯ 2. Large"));
  await act(async () => { term.input("\x1b[A", true); term.input("\r", true); });
  expect(writes().slice(-2)).toEqual(["\x1b[A", "\r"].map(data => ({ sessionId, data, promptAnswer: true })));
  expect(sessionDraft(sessionId)).toEqual(before);

  useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("ended") } });
  await act(async () => { term.input("\x1b[A", true); });
  expect(writes().at(-1)).toEqual({ sessionId, data: "\x1b[A" });
});

it.each(["claude", "claude-codex"] as const)("counts committed IME text as a draft when %s has no question", async cli => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  act(() => usePaneMetadataStore.getState().setLiveAgent(sessionId, cli, true));
  await act(async () => output("Would you like to proceed?\r\n1. No changes"));
  await vi.waitFor(() => expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting"));
  // The turn can finish between a scan and the IME commit.
  useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("ended") } });
  await act(async () => { term.input("書きかけ", true); });
  const writes = mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session");
  expect(writes.at(-1)?.[1]).toEqual({ sessionId, data: "書きかけ" });
  expect(sessionDraft(sessionId).text).toBe("書きかけ");
});

it.each([
  ["claude", "ab", "\r", "-- INSERT --", 40],
  ["claude-codex", "", "1", "-- NORMAL --", 60],
  ["claude", "", "2", "? for shortcuts", 120],
] as const)("preserves the %s editor (%j) on %j before the seat learns of the approval", async (cli, draft, key, footer, cols) => {
  mocks.fitSize = { cols, rows: 40 };
  await mount();
  const term = liveTerms.get(sessionId)!;
  const lastWrite = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session").at(-1)?.[1];
  act(() => usePaneMetadataStore.getState().setLiveAgent(sessionId, cli, true));
  useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("working", { turn_active: true }) } });
  if (draft) await act(async () => { term.input(draft, true); });
  const before = { ...sessionDraft(sessionId) };
  await act(async () => output("Do you want to proceed?\r\n\u276f 1. Yes\r\n  2. No\r\nEnter to confirm"));
  await vi.waitFor(() => expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting"));
  const read = vi.spyOn(term.buffer.active, "getLine");
  await act(async () => {
    term.input(key, true);
    expect(read.mock.calls.length).toBeLessThanOrEqual(16);
    read.mockRestore();
  });
  expect(lastWrite()).toEqual({ sessionId, data: key, promptAnswer: true });
  expect(sessionDraft(sessionId)).toEqual(before);

  // The editor can also come back before the next scan.
  const rule = "\u2500".repeat(cols);
  await act(async () => output("\x1b[2J\x1b[H" + [
    "Do you want to proceed?", rule, "\u276f " + draft, rule, "Model", "session", footer,
  ].join("\r\n")));
  await vi.waitFor(() => expect(text()).toContain(footer), { interval: 5 });
  await act(async () => { term.input("2", true); term.input("確定", true); });
  expect(lastWrite()).toEqual({ sessionId, data: "確定" });
  expect(sessionDraft(sessionId).text).toBe(draft + "2確定");
});

it("keeps Claude approval keys out of the draft only on the scanned screen", async () => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session").map(([, args]) => args);
  act(() => usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude", true));
  await act(async () => { term.input("draft", true); });
  await act(async () => output("Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No"));
  await vi.waitFor(() => expect(usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus).toBe("waiting"));
  await act(async () => { term.input("1", true); });
  expect(writes().at(-1)).toEqual({ sessionId, data: "1", promptAnswer: true });
  expect(sessionDraft(sessionId).text).toBe("draft");
  await act(async () => {
    output("\r\nEnter to confirm");
    term.input("\r", true);
  });
  expect(writes().at(-1)).toEqual({ sessionId, data: "\r", promptAnswer: true });
  expect(sessionDraft(sessionId).text).toBe("draft");
  await act(async () => output("\x1b[2J\x1b[H❯ draft"));
  await vi.waitFor(() => expect(text()).toContain("❯ draft"));
  await act(async () => { term.input("2", true); });
  expect(writes().at(-1)).toEqual({ sessionId, data: "2" });
  expect(sessionDraft(sessionId).text).toBe("draft2");
});

it("ignores mouse and device reports and records the next paste", async () => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  await act(async () => {
    term.input("\x1b[<32;10;4M\x1b[Mabc\x1b[<64;3;2M", true);
    term.input("\x1b[0n\x1b[?1;2c\x1b[4;8R\x1b[I\x1b[O", false);
  });
  expect(humanNotes()).toEqual([]);
  await act(async () => { term.paste("pasted"); });
  expect(humanNotes()).toEqual([["human_sent_note", { ids: [sessionId] }]]);
});

it("replays saved queries silently and answers a newly spawned PTY in the same first snapshot once", async () => {
  mocks.alive = false;
  const saved = "prior run\r\n" + terminalQueries + "\x1b]12;?";
  mocks.persistedEnd = new TextEncoder().encode(saved).length;
  mocks.raw = saved + "\x07new run\r\n" + colorQueries;
  await mount();
  await vi.waitFor(() => expect(sent()).toContain("]11;rgb:"));
  expect(humanNotes()).toEqual([]);
  expect(text().slice(0, 2)).toEqual(["prior run", "new run"]);
  expect(liveTerms.get(sessionId)!.modes.sendFocusMode).toBe(false);
  expect(sent()).toMatch(/^\x1b\]10;rgb:[\da-f/]+\x1b\\\x1b\]11;rgb:[\da-f/]+\x1b\\$/i);
});

it("replays an existing PTY silently but preserves mode changes, typed keys and live replies", async () => {
  mocks.raw = terminalQueries + "ready\r\n";
  await mount();
  const term = liveTerms.get(sessionId)!;
  expect(term.modes.sendFocusMode).toBe(true);
  expect(sent()).toBe("");
  term.focus();
  await act(async () => output("\x1b[?1004l" + terminalQueries));
  await vi.waitFor(() => expect(sent()).toContain("$y"));
  expect(sent()).toContain("]10;rgb:");
  expect(sent()).toContain("]11;rgb:");
  expect(sent()).toContain("\x1b[?1;2c");
  expect(sent()).toMatch(/\x1b\[\d+;\d+R/);
  expect(humanNotes()).toEqual([]);
  expect(sent()).toMatch(/\x1b\[[IO]/);
});

it("marks only the live parser's replies, even when Shift+F3 has the same bytes", async () => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  const writes = () => mocks.invoke.mock.calls.filter(([command]) => command === "write_to_session").map(([, args]) => args);
  mocks.invoke.mockClear();
  await act(async () => output("\x1b[1;2H\x1b[6n\x1b[c\x1b]10;?\x07\x1b[5n"));
  await vi.waitFor(() => expect(sent()).toContain("\x1b[0n"));
  expect(writes()).toEqual([
    { sessionId, data: "\x1b[1;2R", terminalReply: true },
    { sessionId, data: "\x1b[?1;2c", terminalReply: true },
    { sessionId, data: expect.stringContaining("]10;rgb:"), terminalReply: true },
    { sessionId, data: "\x1b[0n", terminalReply: true },
  ]);
  term.input("\x1b[1;2R", true);
  await vi.waitFor(() => expect(writes().at(-1)).toEqual({ sessionId, data: "\x1b[1;2R" }));
});

it("keeps user input while a tab catches up and answers only the overlapping live batch", async () => {
  await mount();
  const term = liveTerms.get(sessionId)!;
  await setShown(false);
  mocks.raw += "missed\r\n" + colorQueries;
  const pending = pauseCommand("get_session_scrollback");
  await setShown(true);
  try {
    await pending.wait();
    await act(async () => output("live\r\n" + "\x1b[6n"));
    mocks.observeWrite = (_, data) => {
      if (typeof data === "string" && data.includes("missed")) {
        term.input("typed", true);
        term.input("\x1b[1;2R", true); // Shift+F3 has the same shape as a cursor report.
      }
    };
  } finally { pending.release(); }
  await vi.waitFor(() => expect(text()).toContain("live"));
  await vi.waitFor(() => expect(sent()).toContain("\x1b[4;1R"));
  expect(sent()).toBe("typed\x1b[1;2R\x1b[4;1R");
});

it("keeps keys and answers a current query received during diagnostic replay exactly once", async () => {
  vi.useFakeTimers();
  await mount();
  const recorder = new PtyRecorder(sessionId, { now: () => 0 });
  const data = new TextEncoder().encode("diagnostic" + colorQueries + "\x1b[5n");
  recorder.record({ generation: 1, seq: 1, resync: false, scrollbackStart: 0, scrollbackEnd: data.length, data });
  const replay = window.__mycmuxPtyReplay!(serializePtyRecording(recorder.finish()), sessionId);
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  const during = text()[0];
  liveTerms.get(sessionId)!.input("typed", true);
  output("\x1b[5n");
  const beforeEnd = sent();
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); await replay; });
  expect(during).toBe("diagnostic");
  expect(beforeEnd).toBe("typed");
  expect(sent()).toBe("typed\x1b[0n");
});

it("cold reopen preserves OSC 9988 but never sends historical PTY replies after a real LRU eviction", async () => {
  await mount();
  await removeThroughLru();
  const result = await historicalEffects(() => mount());
  expect(result).toEqual({ preview: 1, dsr: false, da: false, color: false });
});

it("manual repaint keeps the existing parser, focus, history and draft without replaying OSC or PTY replies", async () => {
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  await mount(true);
  const term = liveTerms.get(sessionId)!;
  expect(mocks.webglOwners.has(term)).toBe(true);
  term.focus(); term.input("keep draft", true);
  await vi.waitFor(() => expect(restorableText(sessionDraft(sessionId))).toBe("keep draft"));
  await vi.waitFor(() => expect(sent()).toContain("keep draft"));
  const before = { ...sessionDraft(sessionId) };
  const refresh = vi.spyOn(term, "refresh");
  mocks.raw = historicalOutput;
  const preview = vi.fn((event: Event) => event.stopImmediatePropagation());
  window.addEventListener("mycmux:html-out", preview, true);
  mocks.invoke.mockClear();
  try {
    const selected = document.createElement("button");
    host.append(selected);
    await menuAction("context", () => selected.focus());
    expect(document.activeElement).toBe(selected);
    expect(liveTerms.get(sessionId)).toBe(term);
    expect(mocks.webglOwners.has(term)).toBe(false);
    expect(refresh).toHaveBeenCalledWith(0, term.rows - 1);
    expect(text()).toContain("P");
    expect(sessionDraft(sessionId)).toEqual(before);
    expect(eraseSequenceFor(sessionDraft(sessionId))).toHaveLength(10);
    expect(attached()).toHaveLength(0);
    expect(sent()).toBe("");
    expect(preview).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.some(([cmd]) =>
      ["is_session_alive", "get_session_scrollback", "kill_session", "resize_session"].includes(cmd))).toBe(false);
    expect(feedback()).toContain("タブの表示を描き直しました");
    expect(recovery("manual").map(row => row.event)).toEqual(["end"]);
  } finally { window.removeEventListener("mycmux:html-out", preview, true); }
});

async function pollForChannelRecovery() {
  await terminalHealthMonitor.poll();
  await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
  mocks.backendAt = Date.now() - 1;
  await terminalHealthMonitor.poll();
}

describe("channel recovery evidence", () => {
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const ends = () => recovery("channel").filter(row => row.event === "end");
  const stalls = () => recovery("channel").filter(row => row.event === "stall");

  beforeEach(async () => {
    vi.useFakeTimers();
    await mount();
    mocks.invoke.mockClear();
  });

  function failReads(count: number, peer?: string) {
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command, ...args) => {
      if (command === "get_session_scrollback" && count-- > 0) throw Error("synthetic ring failure");
      if (command === "get_session_output_snapshot" && peer) return { [sessionId]: mocks.backendAt, [peer]: mocks.backendAt };
      return invoke(command, ...args);
    });
  }

  it("retries a refused attachment on the poll after its reload was held", async () => {
    const invoke = mocks.invoke.getMockImplementation()!;
    let refused = false;
    mocks.invoke.mockImplementation(async (command, ...args) => {
      if (command === "create_session" && !refused) {
        refused = true;
        throw "terminal_reconnect_suppressed:60000:reload:5:42";
      }
      return invoke(command, ...args);
    });
    mocks.raw += "continued\r\n";
    await pollForChannelRecovery();
    await advance(1_000);
    expect(attached()).toHaveLength(1);
    expect(stalls()[0].numbers.suppressed_ms).toBe(0);
    expect(recovery("channel").find(row => row.event === "aborted")?.numbers.suppressed_ms).toBe(60_000);
    terminalHealthMonitor.reloadHeld("5", "42");
    await advance(2_000);
    expect(attached()).toHaveLength(2);
    expect(ends()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "continued"]);
  });

  it.each([false, true])("settles a lone delayed write once, without crediting a new read (epoch change = %s)", async rotate => {
    await terminalHealthMonitor.poll();
    await advance(100);
    mocks.backendAt = Date.now();
    mocks.holdCallbacks = true;
    await act(async () => output("last-row\r\n"));
    await advance(100);
    expect(mocks.held).toHaveLength(1);
    if (rotate) observePtyEpoch(sessionId, ++mocks.producerEpoch);
    await advance(12_000);
    expect(attached()).toHaveLength(1);
    expect(ends()).toHaveLength(0);
    expect(stalls()[0]).toMatchObject({ reason: "channel", stall: "write" });
    const parse = vi.spyOn(TerminalStreamHealth.prototype, "observeParse");
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    expect(parse).not.toHaveBeenCalled();
    expect(ends().map(row => row.numbers.no_new_output)).toEqual([1]);
    await advance(35_000);
    expect(attached()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "last-row"]);
  });

  it.each(["cold", "cached", "restarted"] as const)("recovers an unread first snapshot after six failures (%s)", async mode => {
    if (mode === "restarted") {
      await act(async () => output("long-previous-output\r\n"));
      await advance(100);
      mocks.producerEpoch++;
    }
    await act(async () => root.render(null));
    if (mode === "cold") evictTerminalCache(sessionId);
    mocks.raw = mode === "restarted" ? "new\r\n" : "P\r\nmissed\r\n";
    failReads(6);
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) => {
      if (cmd === "get_session_output_snapshot" && mode === "cold") return { [sessionId]: null };
      return invoke(cmd, ...args);
    });
    await mount(false, undefined, false);
    await advance(6_000);
    expect(scrollbackReads()).toBe(6);
    expect(attached()).toHaveLength(1);
    if (mode === "restarted") mocks.backendAt = Date.now();
    await advance(8_000);
    expect(scrollbackReads()).toBe(7);
    expect(attached()).toHaveLength(2);
    expect(stalls()[0].numbers.resync_failures).toBe(6);
    expect(ends().map(row => row.numbers.no_new_output)).toEqual([0]);
    expect(text().filter(Boolean)).toEqual(mode === "restarted" ? ["new"] : ["P", "missed"]);
  });

  it("does not drain a pre-reply frame again while its ring write is pending", async () => {
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) => {
      if (cmd === "create_session") output("overlap\r\n");
      return invoke(cmd, ...args);
    });
    mocks.holdCallbacks = true;
    await pollForChannelRecovery();
    await advance(150);
    expect(ends()).toHaveLength(0);
    expect(mocks.held).toHaveLength(1);
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    await advance(200);
    expect(ends()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "overlap"]);
  });

  it("keeps the tail received after the ring copy when a layout signal lands before its reply", async () => {
    mocks.raw += "gap\r\n";
    const head = snapshot();
    let reply!: (frame: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>(resolve => { reply = resolve; });
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) =>
      cmd === "get_session_scrollback" ? pending : invoke(cmd, ...args));
    await pollForChannelRecovery();
    await advance(50);
    expect(scrollbackReads()).toBe(1);
    await act(async () => {
      output("tail\r\n");
      window.dispatchEvent(new Event("mycmux:terminal-layout-change"));
    });
    await advance(100);
    expect(ends()).toHaveLength(0);
    reply(head);
    await advance(300);
    expect(text().filter(Boolean)).toEqual(["P", "gap", "tail"]);
    expect(ends()).toHaveLength(1);
    expect(scrollbackReads()).toBe(1);
  });

  it.each([false, true])("keeps one accepted write across a cache remount (parsed before parking = %s)", async parsed => {
    const term = liveTerms.get(sessionId)!;
    const writes = recordOrder("in-flight");
    mocks.holdCallbacks = true;
    await act(async () => {
      output("in-flight\r\n");
      if (parsed) await vi.advanceTimersByTimeAsync(50);
      expect(mocks.held).toHaveLength(parsed ? 1 : 0);
      expect(text().includes("in-flight")).toBe(parsed);
      root.render(null);
    });
    expect(termCache.get(sessionId)?.term).toBe(term);
    mocks.holdCallbacks = false;
    await act(async () => { for (const callback of mocks.held.splice(0)) callback(); });
    await mount(false, undefined, false);
    await advance(500);
    expect(liveTerms.get(sessionId)).toBe(term);
    expect(scrollbackReads()).toBe(1);
    expect(writes.filter(event => event.startsWith("write@"))).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "in-flight"]);
  });

  it.each(["exit", "unmount"] as const)("closes an unresolved replay exactly once on %s", async event => {
    failReads(1);
    await pollForChannelRecovery();
    await advance(50);
    expect(recovery("channel").map(row => row.event)).toEqual(["stall", "start"]);
    if (event === "exit") {
      await act(async () => { mocks.exit!(); });
      await advance(10);
      expect(recovery("channel").at(-1)?.event).toBe("aborted");
    }
    await act(async () => root.render(null));
    await advance(500);
    expect(recovery("channel").map(row => row.event)).toEqual(["stall", "start", "aborted"]);
  });

  it("reports the stall and closes it even if unmounted before admission replies", async () => {
    const attach = pauseCommand("create_session");
    try {
      await pollForChannelRecovery();
      await attach.wait();
      expect(recovery("channel").map(row => row.event)).toEqual(["stall", "start"]);
      await act(async () => root.render(null));
      expect(recovery("channel").at(-1)?.event).toBe("aborted");
    } finally { attach.release(); }
    await advance(500);
    expect(recovery("channel").map(row => row.event)).toEqual(["stall", "start", "aborted"]);
  });

  it("clears the pending reload wait when the reconnect button resumes the pause", async () => {
    const monitor = new TerminalHealthMonitor();
    monitor.deferReconnects(60_000, { documentId: "7", requestId: "3" });
    monitor.deferReconnects(600_000);
    monitor.notifyPause(600_000);
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) =>
      cmd === "resume_terminal_reconnects" ? true : invoke(cmd, ...args));
    useToastStore.getState().toasts.at(-1)!.action!.run();
    await advance(1);
    expect(monitor.suppressedMs).toBe(0);
  });

  it.each(["live", "ring"] as const)("retries a rejected %s write at the accepted UTF-8 boundary", async source => {
    const start = mocks.raw.length;
    const row = "A\u3042B\r\n";
    const bytes = new TextEncoder().encode(row);
    mocks.raw += row;
    const send = (part: Uint8Array) => mocks.channels.get(sessionId).onmessage(dataFrame(part, start));
    if (source === "ring") {
      await act(async () => { send(bytes.subarray(0, 2)); });
      await advance(100);
    }
    let rejected = false;
    mocks.observeWrite = () => {
      if (rejected) return;
      rejected = true;
      throw Error("synthetic rejection");
    };
    if (source === "live") await act(async () => { send(bytes.subarray(0, 2)); });
    else await act(async () => deliverFrame("", start + bytes.length, true));
    await advance(500);
    expect(rejected).toBe(true);
    expect(text().filter(Boolean)).toEqual(["P", "A\u3042B"]);
  });

  it("distinguishes an up-to-date ring from newly parsed output", async () => {
    await pollForChannelRecovery();
    await advance(500);
    expect(ends()).toHaveLength(1);
    expect(ends()[0].numbers.no_new_output).toBe(1);
    expect(stalls()[0]).toMatchObject({
      reason: "channel", stall: "channel", numbers: { resync_failures: 0, resync_pending: 0, suppressed_ms: 0 },
    });
  });

  it("lets six failed reads exhaust their retries before one bounded reattach recovers the missing bytes", async () => {
    const term = liveTerms.get(sessionId);
    failReads(6);
    mocks.raw += "missed-A\r\nmissed-B\r\n";
    await pollForChannelRecovery();
    await advance(6_000);
    expect(scrollbackReads()).toBe(6);
    expect(ends()).toHaveLength(0);
    await advance(22_000);
    expect(scrollbackReads()).toBe(6);
    expect(attached()).toHaveLength(1);
    await advance(5_000);
    expect(attached()).toHaveLength(2);
    expect(scrollbackReads()).toBe(7);
    expect(stalls()[1].numbers).toMatchObject({ resync_failures: 6, resync_pending: 1 });
    expect(ends()).toHaveLength(1);
    expect(ends()[0].numbers.no_new_output).not.toBe(1);
    expect(text().filter(Boolean)).toEqual(["P", "missed-A", "missed-B"]);
    expect(liveTerms.get(sessionId)).toBe(term);
    await advance(60_000);
    expect(attached()).toHaveLength(2);
  });

  it("completes the original attempt when a retry succeeds before exhaustion", async () => {
    failReads(2);
    mocks.raw += "retry-arrived\r\n";
    await pollForChannelRecovery();
    await advance(300);
    expect(ends()).toHaveLength(0);
    await advance(35_000);
    expect(scrollbackReads()).toBe(3);
    expect(attached()).toHaveLength(1);
    expect(ends()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "retry-arrived"]);
  });

  it("retries a rejected write without claiming the failed write was parsed", async () => {
    let reject = true;
    mocks.observeWrite = (_, data) => {
      if (reject && String(data).includes("write-again")) {
        reject = false;
        throw new Error("synthetic rejection");
      }
    };
    mocks.raw += "write-again\r\n";
    await pollForChannelRecovery();
    await advance(100);
    expect(reject).toBe(false);
    expect(ends()).toHaveLength(0);
    await advance(500);
    expect(ends()).toHaveLength(1);
    expect(attached()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "write-again"]);
  });

  it("keeps accepted bytes single while a parser callback outlives the ACK deadline", async () => {
    const marker = "delayed-parse";
    const writes = recordOrder(marker);
    const start = mocks.raw.length;
    mocks.raw += marker + "\r\n";
    mocks.holdCallbacks = true;
    await pollForChannelRecovery();
    await advance(2_500);
    expect(mocks.held).toHaveLength(1);
    expect(ends()).toHaveLength(0);
    await act(async () => {
      deliverFrame(marker + "\r\n", start);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(ends()).toHaveLength(0);
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    await advance(35_000);
    expect(ends()).toHaveLength(1);
    expect(attached()).toHaveLength(1);
    expect(writes.filter(event => event.startsWith("write@"))).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", marker]);
  });

  it("ignores old channel callbacks while a write stall awaits the new generation", async () => {
    const previous = mocks.channels.get(sessionId);
    mocks.holdCallbacks = true;
    await terminalHealthMonitor.poll();
    await act(async () => {
      output("early\r\n");
      await vi.advanceTimersByTimeAsync(10_500);
      output("recent\r\n");
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(mocks.held).toHaveLength(2);
    mocks.raw += "next-generation\r\n";
    mocks.backendAt = Date.now();
    await terminalHealthMonitor.poll();
    await advance(2_500);
    expect(mocks.channels.get(sessionId)).not.toBe(previous);
    expect(stalls()[0]).toMatchObject({ reason: "channel", stall: "write" });
    expect(JSON.stringify(stalls())).not.toMatch(/early|recent|next-generation/);
    expect(mocks.held).toHaveLength(3);
    await act(async () => { mocks.held.shift()!(); mocks.held.shift()!(); });
    expect(ends()).toHaveLength(0);
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    await advance(100);
    expect(ends()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "early", "recent", "next-generation"]);
  });

  it("stops at six reads without reopening an idle terminal", async () => {
    failReads(Infinity);
    await act(async () => { deliverFrame("", mocks.raw.length, true); });
    await advance(45_000);
    expect(scrollbackReads()).toBe(6);
    expect(attached()).toHaveLength(0);
    expect(stalls()).toHaveLength(0);
  });

  it("waits for the terminal to be uncovered after six failed reads behind a conversation", async () => {
    const term = liveTerms.get(sessionId);
    failReads(6);
    mocks.raw += "waiting-for-terminal\r\n";
    await pollForChannelRecovery();
    await advance(6_000);
    expect(scrollbackReads()).toBe(6);
    await act(async () => {
      usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { ptyAlive: true, liveAgentKind: "codex" });
      useSettingsStore.setState({ agentTabContent: "conversation" });
    });
    expect(host.querySelector("[data-hanabi-terminal-surface][inert]")).toBeTruthy();
    await advance(35_000);
    expect(attached()).toHaveLength(1);
    expect(ends()).toHaveLength(0);

    await act(async () => { useSettingsStore.setState({ agentTabContent: "terminal" }); });
    await advance(15_000);
    expect(attached()).toHaveLength(2);
    expect(ends()).toHaveLength(1);
    expect(text().filter(Boolean)).toEqual(["P", "waiting-for-terminal"]);
    expect(liveTerms.get(sessionId)).toBe(term);
  });

  it("does not reattach a pane hidden after the last failed read", async () => {
    failReads(Infinity);
    mocks.raw += "not-visible\r\n";
    await pollForChannelRecovery();
    await advance(6_000);
    expect(scrollbackReads()).toBe(6);
    await setShown(false);
    await advance(35_000);
    expect(attached()).toHaveLength(1);
    expect(ends()).toHaveLength(0);
  });

  it("limits persistent read failures without blocking another terminal's health checks", async () => {
    failReads(Infinity, "peer");
    mocks.raw += "still-missing\r\n";
    const peer = new TerminalStreamHealth();
    const recover = vi.fn(async () => peer.applied());
    const stop = terminalHealthMonitor.watch({ sessionId: "peer", visible: () => true, health: peer, recover });
    try {
      await pollForChannelRecovery();
      await advance(4_000);
      expect(recover).toHaveBeenCalledOnce();
      await advance(170_000);
      expect(attached().length).toBeGreaterThanOrEqual(2);
      expect(attached().length).toBeLessThanOrEqual(5);
      expect(scrollbackReads()).toBe(attached().length * 6);
      expect(ends()).toHaveLength(0);
    } finally { stop(); }
    // Three minutes of timers run here, which takes seconds on a busy machine.
  }, 30_000);
});

async function expectSuccessfulManualRepaint(term: import("@xterm/xterm").Terminal, menu: "overflow" | "context") {
  // Startup and successful reattach schedule refits through 240 ms, which can queue refreshes through +160 ms.
  const refitAndRefreshMs = 240 + 160;
  await act(async () => { await vi.advanceTimersByTimeAsync(refitAndRefreshMs); });
  const refresh = vi.spyOn(term, "refresh");
  await menuAction(menu, () => {
    refresh.mockClear();
    mocks.invoke.mockClear();
  });
  // Include any deferred work triggered by the menu action in the assertions.
  await act(async () => { await vi.advanceTimersByTimeAsync(refitAndRefreshMs); });
  expect(refresh).toHaveBeenCalledExactlyOnceWith(0, term.rows - 1);
  expect(feedback()).toContain("タブの表示を描き直しました");
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(attached()).toHaveLength(0);
  expect(mocks.invoke.mock.calls.some(([cmd]) =>
    ["is_session_alive", "get_session_scrollback", "resize_session", "write_to_session", "write_to_session_guarded"].includes(cmd))).toBe(false);
}

it.each([["failed", "overflow"], ["aborted", "context"]] as const)(
  "manual repaint succeeds after %s channel recovery through the %s menu", async (outcome, menu) => {
    vi.useFakeTimers();
    await mount(true);
    const term = liveTerms.get(sessionId)!;
    mocks.attachFails = outcome === "failed";
    mocks.channelMismatch = outcome === "aborted";
    await pollForChannelRecovery();
    await vi.waitFor(() => expect(recovery("channel").map(row => row.event)).toContain(outcome));
    await expectSuccessfulManualRepaint(term, menu);
  },
);

it("manual repaint accepts a terminal first attached by channel recovery", async () => {
  vi.useFakeTimers();
  mocks.attachFails = true;
  await mount(true, undefined, false);
  const term = liveTerms.get(sessionId)!;
  await vi.waitFor(() => expect(text().join("\n")).toContain("synthetic-attach-error"));
  mocks.attachFails = false;
  await pollForChannelRecovery();
  await vi.waitFor(() => expect(recovery("channel").map(row => row.event)).toContain("end"));
  await expectSuccessfulManualRepaint(term, "overflow");
});

it.each(["hidden", "exited", "observed stopped", "starting"])("manual repaint rejects an unavailable terminal (%s)", async mode => {
  if (mode === "starting") {
    useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].terminalSnapshot = ["saved line"];
    mocks.holdCallbacks = true;
  }
  await mount(true, undefined, mode !== "starting");
  const term = liveTerms.get(sessionId)!;
  if (mode === "starting") await vi.waitFor(() => expect(mocks.held.length).toBeGreaterThan(0));
  if (mode === "hidden") host.style.visibility = "hidden";
  if (mode === "exited") {
    mocks.exit!();
    await vi.waitFor(() => expect(text().join("\n")).toContain("端末のプログラムが終了しました"));
  }
  if (mode === "observed stopped") usePaneMetadataStore.getState().setVolatileMetadata(sessionId, { ptyAlive: false });
  mocks.invoke.mockClear();
  try {
    await menuAction();
    expect(feedback()).toContain(terminalPaneStrings.displayRestoreUnavailable);
    expect(liveTerms.get(sessionId)).toBe(term);
    expect(recovery("manual")).toHaveLength(0);
    expect(attached()).toHaveLength(0);
  } finally {
    mocks.holdCallbacks = false;
    for (const complete of mocks.held.splice(0)) complete();
  }
});

it("ordinary cold reopen retains the base attach-error display after LRU", async () => {
  await mount();
  const old = liveTerms.get(sessionId)!;
  await removeThroughLru();
  mocks.attachFails = true;
  await mount(false, undefined, false);
  await vi.waitFor(() => expect(text().join("\n")).toContain("Failed to start: synthetic-attach-error"));
  expect(liveTerms.get(sessionId)).not.toBe(old);
});

it.each(["close", "lru"])("ordinary %s eviction still discards the draft and its undo text", async eviction => {
  await mount();
  const old = liveTerms.get(sessionId)!;
  old.focus();
  old.input("ordinary draft", true);
  await vi.waitFor(() => expect(restorableText(sessionDraft(sessionId))).toBe("ordinary draft"));
  if (eviction === "lru") await removeThroughLru(); else evictTerminalCache(sessionId);
  expect(restorableText(sessionDraft(sessionId))).toBeNull();
});

it("manual repaint preserves queued input order and uses an independent two-second throttle", async () => {
  await mount(true);
  const term = liveTerms.get(sessionId)!;
  const invoke = mocks.invoke.getMockImplementation()!;
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  mocks.invoke.mockClear().mockImplementation(async (command, ...args) => {
    if (command === "write_to_session" && args[0]?.data === "first") return blocked;
    return invoke(command, ...args);
  });
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  try {
    term.focus(); term.input("first", true);
    await vi.waitFor(() => expect(sent()).toBe("first"));
    term.input("second", true);
    for (let i = 0; i < 5; i++) expect(admitPaintRepair(sessionId, now - (5 - i) * 30_000).state).toBe("admitted");
    await menuAction();
    await menuAction();
    expect(recovery("manual").map(row => row.event)).toEqual(["end"]);
    expect(admitPaintRepair(sessionId, now).state).toBe("exhausted");
    now += 2000;
    await menuAction();
    expect(recovery("manual").map(row => row.event)).toEqual(["end", "end"]);
    expect(admitPaintRepair(sessionId, now).state).toBe("silent");
    expect(liveTerms.get(sessionId)).toBe(term);
    expect(sent()).toBe("first");
    resume();
    await vi.waitFor(() => expect(sent()).toBe("firstsecond"));
  } finally { resume(); }
});

it("manual repaint logs one failure and preserves the Terminal when refresh throws", async () => {
  await mount(true);
  const term = liveTerms.get(sessionId)!;
  mocks.invoke.mockClear();
  await menuAction("overflow", () => {
    vi.spyOn(term, "refresh").mockImplementationOnce(() => { throw Error("synthetic refresh failure"); });
  });
  expect(recovery("manual").map(row => row.event)).toEqual(["failed"]);
  expect(feedback()).toContain("タブの表示を描き直せませんでした");
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(attached()).toHaveLength(0);
});

it("ordinary cold reopen follows the existing missing-PTY launch after LRU", async () => {
  await mount();
  const old = liveTerms.get(sessionId)!;
  await removeThroughLru();
  const underlying = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockClear().mockImplementation(async (command, ...args) => {
    if (command === "is_session_alive") {
      mocks.alive = false;
      mocks.raw = "new producer\r\n";
      return false;
    }
    return underlying(command, ...args);
  });
  await mount();
  await vi.waitFor(() => expect(text()).toContain("new producer"));
  expect(liveTerms.get(sessionId)).not.toBe(old);
  expect(attached().map(([cmd]) => cmd)).toEqual(["create_session"]);
  expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "kill_session")).toBe(false);
});

it("paint allowance survives a real cache remount and LRU eviction, and clears with the tab", async () => {
  const { admitPaintRepair } = await import("../../src/components/terminal/terminalPaintBudget");
  await mount();
  const first = liveTerms.get(sessionId)!;
  expect(admitPaintRepair(sessionId, 1000).state).toBe("admitted");
  await act(async () => root.render(null));
  await mount(false, undefined, false);
  expect(liveTerms.get(sessionId)).toBe(first);
  expect(admitPaintRepair(sessionId, 1001).state).toBe("cooldown");
  await removeThroughLru();
  await mount();
  expect(liveTerms.get(sessionId)).not.toBe(first);
  expect(admitPaintRepair(sessionId, 1002).state).toBe("cooldown");
  await act(async () => root.render(null));
  useWorkspaceListStore.setState({ workspaces: [] });
  expect(admitPaintRepair(sessionId, 1003)).toEqual({ state: "admitted", attempt: 1 });
});

it("heartbeat counts pending real parser tickets without a text-length diagnostic", async () => {
  const { terminalHeartbeatCounts } = await import("../../src/components/terminal/terminalCache");
  const { SgrLightRewriter } = await import("../../src/components/terminal/sgrLightTheme");
  const transformed = vi.spyOn(SgrLightRewriter.prototype, "transform");
  const samples: ReturnType<typeof terminalHeartbeatCounts>[] = [];
  mocks.observeWrite = (_term, data) => {
    if (typeof data === "string" && data.includes("F5-sample")) {
      samples.push(terminalHeartbeatCounts());
    }
  };
  transformed.mockImplementation(data => data.includes("F5-sample") ? data + "\u3042" : data);
  try {
    await mount(false, ["F5-sample-initial"]);
    await act(async () => output("F5-sample-live\r\n"));
    await vi.waitFor(() => expect(samples.length).toBeGreaterThanOrEqual(2));
    for (const sample of samples) {
      expect(sample.pendingTickets).toBeGreaterThan(0);
      expect(sample).not.toHaveProperty("pendingBytes");
    }
  } finally { mocks.observeWrite = undefined; transformed.mockRestore(); }
});

it("uses elapsed time for manual repaint after the wall clock moves back", async () => {
  await mount(true);
  let now = Date.now();
  let elapsed = Math.floor(performance.now());
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  await menuAction();
  now -= 60_000;
  elapsed += 500;
  await menuAction();
  expect(recovery("manual").map(row => row.event)).toEqual(["end"]);
  elapsed += 1_500;
  await menuAction();
  expect(recovery("manual").map(row => row.event)).toEqual(["end", "end"]);
});

it("uses elapsed time for the paint allowance when the wall clock advances", () => {
  let now = Date.now();
  let elapsed = Math.floor(performance.now());
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  expect(admitPaintRepair(sessionId).state).toBe("admitted");
  now += 60_000;
  expect(admitPaintRepair(sessionId).state).toBe("cooldown");
  elapsed += 30_000;
  expect(admitPaintRepair(sessionId).state).toBe("admitted");
});

it("refuses manual repaint when the reused terminal never attached in this mount", async () => {
  await mount(true);
  const term = liveTerms.get(sessionId)!;
  await act(async () => root.render(null));
  mocks.attachFails = true;
  await mount(true, undefined, false);
  await vi.waitFor(() => expect(feedback()).toContain("Terminal reattach failed"));
  expect(liveTerms.get(sessionId)).toBe(term);
  await menuAction();
  expect(feedback()).toContain(terminalPaneStrings.displayRestoreUnavailable);
  expect(recovery("manual")).toHaveLength(0);
});

it("cancels a pending paint outcome when read authority changes before the result", async () => {
  await stallWebgl();
  expect(recovery("paint").map(row => row.event)).toContain("start");
  observePtyEpoch(sessionId, mocks.producerEpoch + 1);
  await vi.waitFor(() => expect(recovery("paint").map(row => row.event)).toContain("aborted"), { timeout: 3_500 });
  expect(recovery("paint").map(row => row.event)).not.toContain("end");
});

it("counts the DOM paint even if WebGL is back at the outcome deadline", async () => {
  const { term } = await stallWebgl();
  expect(recovery("paint").map(row => row.event)).toContain("start");
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command, args]) =>
    command === "report_renderer_heartbeat" && args?.diagnostic?.event === "fallback-ready")).toBe(true));
  await act(async () => useSettingsStore.setState({ terminalRenderer: "dom" }));
  await act(async () => useSettingsStore.setState({ terminalRenderer: "webgl" }));
  expect(mocks.webglOwners.has(term)).toBe(true);
  await vi.waitFor(() => expect(recovery("paint").map(row => row.event)).toContain("end"), { timeout: 3_500 });
});

it("drains a third write when two parsed notifications never come back", async () => {
  await mount();
  mocks.holdCallbacks = true;
  try {
    await act(async () => output("callback-missing-A\r\n"));
    await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
    await act(async () => output("callback-missing-B\r\n"));
    await vi.waitFor(() => expect(mocks.held).toHaveLength(2), { timeout: 3_500 });
    mocks.holdCallbacks = false;
    await act(async () => output("callback-present-C\r\n"));
    await vi.waitFor(() => expect(text()).toContain("callback-present-C"), { timeout: 3_500 });
    expect(text().filter(line => line.startsWith("callback-"))).toEqual([
      "callback-missing-A", "callback-missing-B", "callback-present-C",
    ]);
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
}, 10_000);

it("does not replay the newest row after an older parse notification comes back late", async () => {
  await mount();
  mocks.holdCallbacks = true;
  await act(async () => output("older-row\r\n"));
  await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
  mocks.holdCallbacks = false;
  await act(async () => output("newer-row\r\n"));
  await vi.waitFor(() => expect(text()).toContain("newer-row"), { timeout: 3_500 });
  mocks.held.shift()!();
  await act(async () => root.render(null));
  await mount(false, undefined, false);
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.filter(([cmd]) =>
    cmd === "get_session_scrollback").length).toBeGreaterThan(1));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  expect(text().filter(line => line.endsWith("-row"))).toEqual(["older-row", "newer-row"]);
}, 8_000);

it("keeps each saved row once through two successive PTY attachments", async () => {
  await mount();
  for (const next of ["next-row", "last-row"]) {
    await act(async () => root.render(null));
    mocks.producerEpoch++;
    mocks.raw += next + "\r\n";
    await mount();
    await vi.waitFor(() => expect(text()).toContain(next));
  }
  expect(text().filter(Boolean)).toEqual(["P", "next-row", "last-row"]);
});

it("does not start channel recovery for a cached PTY whose output has not advanced", async () => {
  vi.useFakeTimers();
  await mount();
  const term = liveTerms.get(sessionId);
  mocks.backendAt = Date.now() - 100;
  await act(async () => root.render(null));
  await mount(false, undefined, false);
  expect(liveTerms.get(sessionId)).toBe(term);
  await terminalHealthMonitor.poll();
  const elapsed = performance.now();
  await act(async () => { await vi.advanceTimersByTimeAsync(132_000); });
  expect(performance.now() - elapsed).toBe(132_000);
  expect(recovery("channel")).toHaveLength(0);
});

it("keeps the same terminal during a stalled WebGL paint while the live viewport advances", async () => {
  mocks.raw = Array.from({ length: 35 }, (_, index) => "prior-" + index + "\r\n").join("");
  const { term, domRefreshes } = await stallWebgl();
  expect(term.buffer.active.baseY).toBeGreaterThan(0);
  expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
  expect(domRefreshes).toContainEqual([0, term.rows - 1]);
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(recovery("paint").filter(row => row.event === "start")).toHaveLength(1);
});

it("keeps a lone row delivered before attachment without starting paint recovery", async () => {
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  mocks.blockPaint = true;
  let now = Date.now();
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  const invoke = mocks.invoke.getMockImplementation()!;
  let beforeReply = false;
  mocks.invoke.mockImplementation(async (cmd, ...args) => {
    if (cmd === "create_session" && !beforeReply) {
      beforeReply = true;
      mocks.backendAt = now;
      output("lone-early-row\r\n");
    }
    return invoke(cmd, ...args);
  });
  await mount();
  expect(beforeReply).toBe(true);
  await vi.waitFor(() => expect(text().filter(line => line === "lone-early-row")).toHaveLength(1));
  await terminalHealthMonitor.poll();
  now += 10_000;
  await terminalHealthMonitor.poll();
  expect(recovery("paint")).toHaveLength(0);
});

// Move the health clocks without letting an interval take the first sample.
function controlHealthTime() {
  const wall = Date.now();
  const elapsed = performance.now();
  let age = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wall + age);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed + age);
  return (ms: number) => { age = ms; return Date.now(); };
}

it("waits for continuing output when the first sample precedes a lone parse callback", async () => {
  vi.useFakeTimers();
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  const at = controlHealthTime();
  const term = liveTerms.get(sessionId)!;
  mocks.blockPaint = true;
  mocks.holdCallbacks = true;
  try {
    mocks.backendAt = at(100);
    await act(async () => {
      output("sample-before-parse\r\n");
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mocks.held).toHaveLength(1);
    expect(text()).toContain("sample-before-parse");
    at(2_000);
    await terminalHealthMonitor.poll();
    at(2_015);
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    for (let ms = 4_000; ms <= 12_000; ms += 2_000) {
      at(ms);
      await terminalHealthMonitor.poll();
    }
    expect(recovery("paint")).toHaveLength(0);
    at(14_000);
    await terminalHealthMonitor.poll();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_050); });
    expect(recovery("paint")).toHaveLength(0);
    expect(recovery("channel")).toHaveLength(0);
    expect(liveTerms.get(sessionId)).toBe(term);
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
});

it("keeps the ring row once when the first output sample comes 12 seconds after parsing", async () => {
  vi.useFakeTimers();
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  const at = controlHealthTime();
  const term = liveTerms.get(sessionId)!;
  mocks.blockPaint = true;
  mocks.backendAt = at(100);
  const start = mocks.raw.length;
  const row = "ring-first-row\r\n";
  mocks.raw += row;
  await act(async () => {
    deliverFrame("", mocks.raw.length, true);
    await vi.advanceTimersByTimeAsync(250);
    deliverFrame(row, start);
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(text().filter(line => line === "ring-first-row")).toHaveLength(1);
  at(12_100);
  await terminalHealthMonitor.poll();
  at(22_099);
  await terminalHealthMonitor.poll();
  expect(recovery("paint")).toHaveLength(0);
  at(22_100);
  await terminalHealthMonitor.poll();
  await act(async () => { await vi.advanceTimersByTimeAsync(2_050); });
  expect(recovery("paint")).toHaveLength(0);
  expect(recovery("channel")).toHaveLength(0);
  expect(liveTerms.get(sessionId)).toBe(term);
});

it("recovers continuing unpainted output when the real paint cooldown expires", async () => {
  vi.useFakeTimers();
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  const at = controlHealthTime();
  const term = liveTerms.get(sessionId)!;
  expect(admitPaintRepair(sessionId).state).toBe("admitted");
  mocks.blockPaint = true;
  await terminalHealthMonitor.poll();
  for (let ms = 2_000; ms <= 30_000; ms += 2_000) {
    mocks.backendAt = at(ms);
    await act(async () => {
      output("cooldown-row-" + ms + "\r\n");
      await vi.advanceTimersByTimeAsync(50);
    });
    await terminalHealthMonitor.poll();
    if (ms < 30_000) expect(recovery("paint")).toHaveLength(0);
  }
  expect(text()).toContain("cooldown-row-30000");
  at(32_050);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_050); });
  expect(recovery("paint").map(row => row.event)).toEqual(["stall", "start", "end"]);
  at(64_000);
  await terminalHealthMonitor.poll();
  expect(recovery("paint").filter(row => row.event === "start")).toHaveLength(1);
  expect(recovery("channel")).toHaveLength(0);
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(attached()).toHaveLength(1);
});

it("keeps a lone ring row once when its identical live frame arrives later", async () => {
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  await mount();
  let now = Date.now();
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  mocks.blockPaint = true;
  await terminalHealthMonitor.poll();
  now += 100;
  mocks.backendAt = now;
  const start = mocks.raw.length;
  const row = "ring-first-row\r\n";
  mocks.raw += row;
  await act(async () => deliverFrame("", mocks.raw.length, true));
  await vi.waitFor(() => expect(text()).toContain("ring-first-row"));
  await act(async () => deliverFrame(row, start));
  now += 1_900;
  await terminalHealthMonitor.poll();
  now += 10_000;
  await terminalHealthMonitor.poll();
  expect(text().filter(line => line === "ring-first-row")).toHaveLength(1);
  expect(recovery("paint")).toHaveLength(0);
});

it.each(["live-first", "ring-first", "split"] as const)(
  "keeps preview order and displays each row once across ring replay (%s)", async (order) => {
    useSettingsStore.setState({ colorAdaptCommands: ["synthetic-shell"] });
    await mount();
    const previews: string[] = [];
    const preview = (event: Event) => {
      previews.push((event as CustomEvent<{ payload: string }>).detail.payload);
      event.stopImmediatePropagation();
    };
    window.addEventListener("mycmux:html-out", preview, true);
    const first = "\x1b]9988;fixture-one\x07first-preview-row\r\n";
    const second = "\x1b]9988;fixture-two\x07second-preview-row\r\n";
    const start = mocks.raw.length;
    try {
      if (order === "split") {
        const header = "\x1b]9988;";
        await act(async () => output(header));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
        mocks.raw += first.slice(header.length) + second;
        await act(async () => deliverFrame("", mocks.raw.length, true));
        await vi.waitFor(() => expect(text()).toContain("second-preview-row"));
        await act(async () => {
          deliverFrame(first.slice(header.length), start + header.length);
          deliverFrame(second, start + first.length);
        });
      } else {
        mocks.raw += first + second;
        if (order === "ring-first") {
          await act(async () => deliverFrame("", mocks.raw.length, true));
          await vi.waitFor(() => expect(text()).toContain("second-preview-row"));
        }
        await act(async () => {
          deliverFrame(first, start, order === "live-first");
          deliverFrame(second, start + first.length);
        });
      }
      await vi.waitFor(() => expect(text()).toContain("second-preview-row"));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
      expect(text().filter(line => line.endsWith("-preview-row"))).toEqual(["first-preview-row", "second-preview-row"]);
      expect(previews).toEqual(["fixture-one", "fixture-two"]);
    } finally { window.removeEventListener("mycmux:html-out", preview, true); }
  },
);

it("keeps the terminal search open for the key that ends a conversion on a Mac", async () => {
  await mount(true);
  await act(async () => window.dispatchEvent(new CustomEvent(TERMINAL_SEARCH_EVENT, { detail: { sessionId } })));
  const search = host.querySelector<HTMLInputElement>("[data-terminal-search] input")!;
  const escape = (keyCode: number) => act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode, bubbles: true, cancelable: true }));
  });
  await escape(229);
  expect(search.isConnected).toBe(true);
  await escape(27);
  expect(search.isConnected).toBe(false);
});

it("keeps selection, scrollback position, and the search field during manual repaint", async () => {
  await mount(true);
  const term = liveTerms.get(sessionId)!;
  const rows = Array.from({ length: 40 }, (_, index) => "history-" + index + "\r\n").join("");
  await act(async () => output(rows));
  await vi.waitFor(() => expect(text()).toContain("history-39"));
  await act(async () => window.dispatchEvent(new CustomEvent(TERMINAL_SEARCH_EVENT, { detail: { sessionId } })));
  const search = host.querySelector<HTMLInputElement>("[data-terminal-search] input")!;
  expect(search).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "history");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // jsdom does not lay out xterm's scroll widget; set the real buffer viewport.
  const bufferService = (term as unknown as {
    _core: { _bufferService: { scrollLines(amount: number): void } };
  })._core._bufferService;
  bufferService.scrollLines(3 - term.buffer.active.viewportY);
  term.select(0, 3, 7);
  const position = term.buffer.active.viewportY;
  const selection = term.getSelection();
  expect(position).toBeLessThan(term.buffer.active.baseY);
  expect(selection).not.toBe("");
  await menuAction("context");
  expect(feedback()).toContain(terminalPaneStrings.displayRepainted);
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(term.buffer.active.viewportY).toBe(position);
  expect(term.getSelection()).toBe(selection);
  expect(host.querySelector("[data-terminal-search] input")).toBe(search);
  expect(search.value).toBe("history");
});

it("keeps WebGL while a real terminal is reading past rows and only its live tail changes", async () => {
  vi.useFakeTimers();
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  mocks.raw = Array.from({ length: 60 }, (_, index) => "previous-" + index + "\r\n").join("");
  await mount();
  const term = liveTerms.get(sessionId)!;
  const bufferService = (term as unknown as {
    _core: { _bufferService: { scrollLines(amount: number): void } };
  })._core._bufferService;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
    bufferService.scrollLines(-term.buffer.active.viewportY);
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(term.buffer.active.viewportY).toBe(0);
  expect(term.buffer.active.baseY).toBeGreaterThan(term.rows);
  expect(mocks.webglOwners.has(term)).toBe(true);
  const render = vi.fn();
  const listener = term.onRender(render);
  try {
    await terminalHealthMonitor.poll();
    await act(async () => {
      mocks.backendAt = Date.now();
      output("offscreen-write");
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(text()).toContain("offscreen-write");
    expect(render).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(14_000); });
    expect(term.buffer.active.viewportY).toBe(0);
    expect(recovery("paint")).toHaveLength(0);
    expect(mocks.webglOwners.has(term)).toBe(true);
  } finally { listener.dispose(); }
});

async function mountAlternateScreen(viewportY: number) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  mocks.raw = Array.from({ length: 80 }, (_, index) => "history-" + index + "\r\n").join("");
  await mount();
  const term = liveTerms.get(sessionId)!;
  const bufferService = (term as unknown as {
    _core: { _bufferService: { scrollLines(amount: number): void } };
  })._core._bufferService;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
    bufferService.scrollLines(viewportY - term.buffer.active.viewportY);
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(term.rows).toBe(24);
  expect(term.buffer.active).toMatchObject({ type: "normal", viewportY, baseY: 57 });
  expect(mocks.webglOwners.has(term)).toBe(true);
  await act(async () => {
    mocks.backendAt = Date.now();
    output("\x1b[?1049h\x1b[1;1Hfull-screen-app");
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(term.buffer.active.type).toBe("alternate");
  expect(text()[0]).toBe("full-screen-app");
  return term;
}

it.each(["stopped output", "continuing offscreen output", "a completed paint"] as const)(
  "watches a return from the alternate screen to deep history with %s",
  async scenario => {
    const term = await mountAlternateScreen(0);
    const render = vi.fn();
    const listener = term.onRender(render);
    const blockInitialPaint = scenario !== "a completed paint";
    const expectRepair = scenario === "continuing offscreen output";
    const fullViewport = { start: 0, end: 23 };
    try {
      mocks.blockPaint = blockInitialPaint;
      await act(async () => {
        mocks.backendAt = Date.now();
        output("\x1b[?1049l");
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(term.buffer.active).toMatchObject({ type: "normal", viewportY: 0, baseY: 57 });
      expect(text()[0]).toBe("history-0");
      if (blockInitialPaint) expect(render).not.toHaveBeenCalled();
      else expect(render).toHaveBeenCalledWith(fullViewport);

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          if (expectRepair || (!blockInitialPaint && i === 0)) {
            mocks.backendAt = Date.now();
            output("\x1b[24;1Hoffscreen-" + i);
          }
          await vi.advanceTimersByTimeAsync(2_000);
        });
        if (i === 2) expect(recovery("paint")).toHaveLength(0);
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(38_000); });

      if (scenario === "continuing offscreen output") expect(text()[80]).toBe("offscreen-9");
      expect(term.buffer.active).toMatchObject({ type: "normal", viewportY: 0, baseY: 57 });
      expect(liveTerms.get(sessionId)).toBe(term);
      expect(recovery("channel")).toHaveLength(0);
      expect(recovery("paint").map(row => row.event)).toEqual(expectRepair ? ["stall", "start", "end"] : []);
      expect(mocks.webglOwners.has(term)).toBe(!expectRepair);
      if (scenario === "stopped output") expect(render).not.toHaveBeenCalled();
      else expect(render).toHaveBeenCalledWith(fullViewport);
    } finally {
      listener.dispose();
    }
  },
);

it.each([
  { timing: "a partial bottom-row paint", viewportY: 34, late: false },
  { timing: "an alternate-screen paint just after polling", viewportY: 0, late: true },
])("restores all 24 history rows after $timing", async ({ viewportY, late }) => {
  const term = await mountAlternateScreen(viewportY);
  const advanceTo = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms - performance.now()); });
  };
  const render = vi.fn();
  const listener = term.onRender(render);
  const service = (term as unknown as {
    _core: { _renderService: {
      refreshRows(start: number, end: number, redrawOnly?: boolean): void;
      _renderRows(start: number, end: number): void;
    } };
  })._core._renderService;
  const renderedRows = () => term.element!.querySelectorAll(".xterm-rows > div");
  const displayedRows = () => Array.from(renderedRows(), row => row.textContent!.trimEnd());
  const refreshRows = service.refreshRows.bind(service);
  const renderRows = service._renderRows.bind(service);
  let blockRestorePaint = false;
  const refresh = vi.spyOn(service, "refreshRows").mockImplementation((...args) => {
    if (!blockRestorePaint) refreshRows(...args);
  });
  const paint = vi.spyOn(service, "_renderRows").mockImplementation((...args) => {
    if (!blockRestorePaint) renderRows(...args);
  });
  try {
    const exit = "\x1b[?1049l";
    const exitStart = mocks.raw.length;
    await advanceTo(3_999);
    mocks.raw += exit;
    mocks.backendAt = Date.now();
    const snapshots = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "get_session_output_snapshot").length;
    const beforeExitPoll = snapshots();
    await advanceTo(4_000);
    expect(snapshots()).toBe(beforeExitPoll + 1);
    if (late) {
      term.refresh(0, 0);
      await advanceTo(4_049);
      expect(render.mock.calls).toEqual([[{ start: 0, end: 0 }]]);
      expect(term.buffer.active.type).toBe("alternate");
    }
    await advanceTo(4_050);
    render.mockClear();
    blockRestorePaint = true;
    await act(async () => deliverFrame(exit, exitStart));
    await advanceTo(4_150);
    blockRestorePaint = false;
    expect(term.buffer.active).toMatchObject({ type: "normal", viewportY, baseY: 57 });
    expect(render).not.toHaveBeenCalled();
    // The mock WebGL renderer leaves the old DOM rows in place. Simulate the lost normal-screen frame.
    renderedRows().forEach(row => row.replaceChildren());
    expect(displayedRows()).toEqual(Array(term.rows).fill(""));

    if (!late) {
      mocks.backendAt = Date.now();
      await act(async () => output("\x1b[1;1Hbottom-visible\x1b[24;1H"));
      await advanceTo(4_250);
      expect(render.mock.calls).toEqual([[{ start: 23, end: 23 }]]);
      expect(displayedRows()[23]).toBe("bottom-visible");
    }
    const firstUpdate = late ? 20_010 : 6_010;
    for (let i = 0; i < 10; i++) {
      await advanceTo(firstUpdate + i * 2_000);
      mocks.backendAt = Date.now();
      await act(async () => output("\x1b[24;1Hoffscreen-" + i));
    }
    await advanceTo(68_000);

    expect(term.buffer.active).toMatchObject({ type: "normal", viewportY, baseY: 57 });
    expect(liveTerms.get(sessionId)).toBe(term);
    const bufferRows = Array.from({ length: term.rows }, (_, row) =>
      term.buffer.active.getLine(viewportY + row)!.translateToString(true));
    expect(recovery("channel")).toHaveLength(0);
    expect(displayedRows()).toEqual(bufferRows);
    expect(render).toHaveBeenCalledWith({ start: 0, end: 23 });
    expect(recovery("paint").map(row => row.event)).toEqual(["stall", "start", "end"]);
  } finally {
    listener.dispose();
    refresh.mockRestore();
    paint.mockRestore();
  }
});

it.each(["visible", "offscreen"] as const)("repairs while reading one row above the tail after continuing %s writes", async location => {
  vi.useFakeTimers();
  useSettingsStore.setState({ terminalRenderer: "webgl" });
  mocks.raw = Array.from({ length: 60 }, (_, index) => "previous-" + index + "\r\n").join("");
  await mount();
  const term = liveTerms.get(sessionId)!;
  const bufferService = (term as unknown as {
    _core: { _bufferService: { scrollLines(amount: number): void } };
  })._core._bufferService;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
    bufferService.scrollLines(-1);
    await vi.advanceTimersByTimeAsync(50);
  });
  const { baseY, viewportY } = term.buffer.active;
  expect(viewportY).toBe(baseY - 1);
  expect(mocks.webglOwners.has(term)).toBe(true);
  mocks.blockPaint = true;
  for (let i = 0; i < 9; i++) {
    await act(async () => {
      mocks.backendAt = Date.now();
      const row = location === "visible" ? 1 : term.rows;
      // Return the cursor outside the viewport in both cases.
      output(`\x1b[${row};1H${location}-write-${i}\x1b[${term.rows};1H`);
      await vi.advanceTimersByTimeAsync(2_000);
    });
  }
  expect(text()[baseY + (location === "visible" ? 0 : term.rows - 1)]).toBe(location + "-write-8");
  expect(term.buffer.active.viewportY).toBe(viewportY);
  expect(liveTerms.get(sessionId)).toBe(term);
  expect(recovery("channel")).toHaveLength(0);
  expect(recovery("paint").map(row => row.event)).toEqual(["stall", "start", "end"]);
  expect(mocks.webglOwners.has(term)).toBe(false);
});

it("recovers missing output after an older parse callback from the same PTY arrives", async () => {
  vi.useFakeTimers();
  await mount();
  const term = liveTerms.get(sessionId)!;
  mocks.holdCallbacks = true;
  try {
    await act(async () => {
      output("held-A\r\n");
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mocks.held).toHaveLength(1);
    mocks.holdCallbacks = false;
    await act(async () => {
      output("delivered-B\r\n");
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(text().filter(line => line === "held-A" || line === "delivered-B")).toEqual(["held-A", "delivered-B"]);
    expect(mocks.held).toHaveLength(1);
    mocks.raw += "missing-C\r\n";
    mocks.backendAt = Date.now();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35);
      mocks.held.shift()!();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(recovery("channel").map(row => row.event)).toEqual(["stall", "start", "end"]);
    expect(text().filter(line => line === "missing-C")).toHaveLength(1);
    expect(liveTerms.get(sessionId)).toBe(term);
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
});

it("does not reattach for a 15 ms old receipt after 22.5 seconds of no output", async () => {
  vi.useFakeTimers();
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(22_500); });
  const attachments = attached().length;
  mocks.holdCallbacks = true;
  try {
    mocks.backendAt = Date.now();
    await act(async () => {
      output("fresh-after-idle\r\n");
      await vi.advanceTimersByTimeAsync(15);
    });
    expect(text()).toContain("fresh-after-idle");
    expect(mocks.held).toHaveLength(1);
    await terminalHealthMonitor.poll();
    expect(recovery("channel")).toHaveLength(0);
    mocks.holdCallbacks = false;
    await act(async () => {
      mocks.held.shift()!();
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(attached()).toHaveLength(attachments);
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
});

it("recovers a new PTY's missing output after a previous read's parse callback arrives", async () => {
  let now = Date.now();
  const wallStart = now, elapsedStart = performance.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => elapsedStart + now - wallStart);
  await mount();
  await terminalHealthMonitor.poll();
  mocks.holdCallbacks = true;
  try {
    now += 100;
    await act(async () => output("old-parse-row\r\n"));
    await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
    expect(text()).toContain("old-parse-row");
    now += 50;
    const previous = ptyReadGeneration(sessionId);
    observePtyEpoch(sessionId, ++mocks.producerEpoch);
    expect(ptyReadGeneration(sessionId)).not.toBe(previous);
    now += 50;
    mocks.backendAt = now;
    now += 100;
    mocks.holdCallbacks = false;
    await act(async () => mocks.held.shift()!());
    for (let age = 2_000; age < 10_000; age += 2_000) {
      now = wallStart + age;
      await terminalHealthMonitor.poll();
    }
    expect(recovery("channel")).toHaveLength(0);
    now = wallStart + 10_000;
    await terminalHealthMonitor.poll();
    await vi.waitFor(() => expect(recovery("channel").filter(row => row.event === "start")).toHaveLength(1));
    await vi.waitFor(() => expect(recovery("channel").filter(row => row.event === "end")
      .map(row => row.numbers.no_new_output)).toEqual([1]));
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
});

it("aborts pending paint recovery when a poll sees a hidden ancestor before the next DOM paint", async () => {
  mocks.blockDomPaint = true;
  const { term } = await stallWebgl();
  expect(recovery("paint").map(row => row.event)).toEqual(["stall", "start"]);
  host.style.visibility = "hidden";
  await terminalHealthMonitor.poll();
  host.style.visibility = "visible";
  mocks.blockDomPaint = false;
  term.refresh(0, term.rows - 1);
  await vi.waitFor(() => expect(mocks.invoke.mock.calls.some(([command, args]) =>
    command === "report_renderer_heartbeat" && args?.diagnostic?.event === "fallback-ready")).toBe(true));
  await vi.waitFor(() => expect(recovery("paint")).toHaveLength(3), { timeout: 3_500 });
  expect(recovery("paint").map(row => row.event)).toEqual(["stall", "start", "aborted"]);
});

const scrollbackReads = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "get_session_scrollback").length;

describe("clicks on a running alternate screen", () => {
  const alternate = "\x1b[?1049h";
  const enable = "\x1b[?1000;1006h";
  const disable = "\x1b[?1000;1006l";
  const report = "\x1b[<0;2;2M\x1b[<0;2;2m";
  const current = () => vi.waitFor(() => expect(isTerminalParsingCurrentOutput(sessionId)).toBe(true));
  const terminal = () => liveTerms.get(sessionId)!;
  const reports = () => sent().match(/\x1b\[<[^Mm]*[Mm]/g)?.join("") ?? "";
  async function live(data: string) {
    await act(async () => output(data));
    await current();
  }
  async function startApp(withHeader = false, command?: string) {
    await mount(withHeader, undefined, true, command);
    await live(alternate + enable + "\x1b[Hlive");
    expect(terminal().buffer.active.type).toBe("alternate");
    expect(text()[0]).toBe("live");
    await paintRow(1);
    terminal().focus();
    return terminal();
  }
  type PointerPhase = "pointerdown" | "pointerup";
  async function pointerAtY(target: HTMLElement, clientY: number, ...events: PointerPhase[]) {
    await act(async () => {
      for (const type of events) target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 7, pointerType: "mouse", isPrimary: true,
        button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: 20, clientY,
      }));
    });
  }
  const pointerAt = (target: HTMLElement, ...events: PointerPhase[]) => pointerAtY(target, 30, ...events);
  const pointer = (...events: PointerPhase[]) =>
    pointerAt(terminal().element!.querySelector<HTMLElement>(".xterm-screen")!, ...events);
  const click = () => pointer("pointerdown", "pointerup");
  const requestSync = () => deliverFrame("", mocks.offset + new TextEncoder().encode(mocks.raw).length, true);
  async function sync() {
    const before = scrollbackReads();
    await act(async () => requestSync());
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before));
    await current();
  }

  it("rejects the stale cached grid before reconnect and the normal shell after catch-up", async () => {
    const old = await startApp();
    await act(async () => root.render(null));
    mocks.raw += disable + "\x1b[?1049lshell";
    const pending = pauseCommand("create_session");
    try {
      await mount(false, undefined, false);
      await pending.wait();
      expect(terminal()).toBe(old);
      expect(old.buffer.active.type).toBe("alternate");
      expect(text()[0]).toBe("live");
      expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
      old.focus();
      await click();
      expect(sent()).toBe("");
    } finally { pending.release(); }
    await current();
    expect(old.buffer.active.type).toBe("normal");
    expect(text()).toContain("shell");
    await click();
    expect(sent()).toBe("");
  });

  it("reuses an idle click only after the same parsed PTY tail is verified, without granting reads", async () => {
    const term = await startApp();
    const before = scrollbackReads();
    await act(async () => root.render(null));
    await mount(false, undefined, false);
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before));
    expect(terminal()).toBe(term);
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    term.focus();
    await vi.waitFor(async () => {
      await click();
      expect(sent()).toBe(report);
    });
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
  });

  it("does not reuse the same byte position across a producer change", async () => {
    const term = await startApp();
    const before = scrollbackReads();
    await act(async () => root.render(null));
    mocks.producerEpoch++;
    await mount(false, undefined, false);
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before));
    term.focus();
    await click();
    expect(sent()).toBe("");
  });

  it("does not let a failed reattachment send from the old alternate buffer", async () => {
    const old = await startApp();
    await act(async () => root.render(null));
    mocks.attachFails = true;
    await mount(false, undefined, false);
    await vi.waitFor(() => expect(feedback()).toContain("Terminal reattach failed"));
    expect(terminal()).toBe(old);
    expect(old.buffer.active.type).toBe("alternate");
    old.focus();
    await click();
    expect(sent()).toBe("");
  });

  it("drops both a press spanning resync and clicks made while the old screen awaits scrollback", async () => {
    await startApp();
    await pointer("pointerdown");
    mocks.raw += "\x1b[Hcaught up";
    const pending = pauseCommand("get_session_scrollback");
    try {
      await act(async () => requestSync());
      await pending.wait();
      expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
      expect(text()[0]).toBe("live");
    } finally { pending.release(); }
    await current();
    expect(text()[0]).toBe("caught up");
    await pointer("pointerup");
    expect(sent()).toBe("");

    const next = pauseCommand("get_session_scrollback");
    try {
      mocks.raw += "\x1b[Hcontinued";
      await act(async () => requestSync());
      await next.wait();
      expect(terminal().buffer.active.type).toBe("alternate");
      expect(text()[0]).toBe("caught up");
      await click();
      expect(sent()).toBe("");
      await pointer("pointerdown");
    } finally { next.release(); }
    await current();
    await pointer("pointerup");
    expect(sent()).toBe("");
    await click();
    expect(sent()).toBe(report);
  });

  it("keeps a failed scrollback read fenced until the retry succeeds", async () => {
    await startApp();
    const original = mocks.invoke.getMockImplementation()!;
    const before = scrollbackReads();
    mocks.invoke.mockImplementation(async (command, ...args) => {
      if (command === "get_session_scrollback") throw Error("synthetic ring failure");
      return original(command, ...args);
    });
    mocks.raw += "\x1b[Hrecovered";
    await act(async () => requestSync());
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before));
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    expect(text()[0]).toBe("live");
    await click();
    expect(sent()).toBe("");
    mocks.invoke.mockImplementation(original);
    await act(async () => { window.dispatchEvent(new Event("mycmux:terminal-layout-change")); });
    await current();
    expect(text()[0]).toBe("recovered");
    await click();
    expect(sent()).toBe(report);
  });

  async function paintRow(row: number) {
    const painted = vi.fn();
    const term = terminal();
    const subscription = term.onRender(({ start, end }) => {
      if (start <= row && row <= end) painted();
    });
    try {
      term.refresh(row, row);
      await vi.waitFor(() => expect(painted).toHaveBeenCalled());
    } finally { subscription.dispose(); }
  }

  it.each(["held", "new"])("allows a %s middle-row click during a top-only update from the bottom cursor", async kind => {
    const term = await startApp();
    const screen = term.element!.querySelector<HTMLElement>(".xterm-screen")!;
    await live("\x1b[13;2Hmiddle\x1b[24;1H");
    expect(term.buffer.active.cursorY).toBe(term.rows - 1);
    await paintRow(12);
    // The cursor seed makes xterm request rows 0..23 even though only row 0 changes.
    mocks.blockPaint = mocks.blockDomPaint = true;
    try {
      if (kind === "held") await pointerAtY(screen, 250, "pointerdown");
      await live("\x1b[Hnext");
      expect(text()[0]).toBe("next");
      expect(text()[12]).toBe(" middle");
      if (kind === "new") await pointerAtY(screen, 250, "pointerdown");
      await pointerAtY(screen, 250, "pointerup");
      expect(reports()).toBe("\x1b[<0;2;13M\x1b[<0;2;13m");
    } finally { mocks.blockPaint = mocks.blockDomPaint = false; }
  });

  it.each([
    ["foreground", "A", "\x1b[31mA"],
    ["combining mark", "e\u0301", "e\u0300"],
  ])("blocks a stale %s in a broad refresh even with an unchanged base character", async (_kind, before, after) => {
    await startApp();
    await live("\x1b[2;2H" + before + "\x1b[24;1H");
    await paintRow(1);
    mocks.blockPaint = mocks.blockDomPaint = true;
    try {
      await live("\x1b[2;2H" + after);
      await click();
      expect(reports()).toBe("");
    } finally { mocks.blockPaint = mocks.blockDomPaint = false; }
    await paintRow(1);
    await click();
    expect(reports()).toBe(report);
  });

  it("rejects a different row scrolled into place even if the new cells look identical", async () => {
    await startApp();
    await live("\x1b[2;2Hsame\x1b[3;2Hsame");
    await paintRow(1);
    await pointer("pointerdown");
    mocks.blockPaint = mocks.blockDomPaint = true;
    try {
      await live("\x1b[S");
      expect(text().slice(0, 2)).toEqual([" same", " same"]);
      await pointer("pointerup");
      await click();
      expect(reports()).toBe("");
    } finally { mocks.blockPaint = mocks.blockDomPaint = false; }
    await paintRow(1);
    await click();
    expect(reports()).toBe(report);
  });

  it("drops clicks on a parsed replacement until the target row is painted", async () => {
    await startApp();
    await live("\x1b[2;2HA");
    await paintRow(1);
    await click();
    expect(reports()).toBe(report);

    mocks.blockPaint = mocks.blockDomPaint = true;
    try {
      await live("\x1b[2;2HB");
      expect(text()[1]).toBe(" B");
      await click();
      expect(reports()).toBe(report);
    } finally { mocks.blockPaint = mocks.blockDomPaint = false; }
    await paintRow(1);
    expect(reports()).toBe(report); // Do not replay the discarded click.
    await click();
    expect(reports()).toBe(report.repeat(2));
  });

  it("cancels a press when its row changes even if the replacement has painted before release", async () => {
    await startApp();
    await live("\x1b[2;2HA");
    await paintRow(1);
    await pointer("pointerdown");
    await live("\x1b[2;2HB");
    await paintRow(1);
    await pointer("pointerup");
    expect(reports()).toBe("");
    await click();
    expect(reports()).toBe(report);
  });

  it("requires the current channel, parsed writes and generation without discarding ordinary completed draws", async () => {
    await startApp();
    mocks.channelMismatch = true;
    await click();
    mocks.channelMismatch = false;
    mocks.holdCallbacks = true;
    try {
      await act(async () => output("\x1b[Hpaint"));
      await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
      expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
      await click();
      expect(sent()).toBe("");
    } finally {
      mocks.holdCallbacks = false;
      mocks.held.splice(0).forEach(done => done());
    }
    await current();
    await pointer("pointerdown");
    await live("\x1b[Hnext frame");
    await pointer("pointerup");
    expect(sent()).toBe(report);
    await pointer("pointerdown");
    observePtyEpoch(sessionId, ++mocks.producerEpoch);
    await pointer("pointerup");
    await click();
    expect(sent()).toBe(report);
  });

  it("rejects a click across PTY exit even while the old alternate grid is mounted", async () => {
    await startApp();
    await pointer("pointerdown");
    await act(async () => { mocks.exit!(); });
    await pointer("pointerup");
    await click();
    expect(reports()).toBe("");
  });

  it("applies hidden disables and enables in order, including controls split across live and snapshot bytes", async () => {
    await startApp();
    const visibility = async (hidden: boolean) => {
      await act(async () => {
        host.style.visibility = hidden ? "hidden" : "visible";
        window.dispatchEvent(new Event("mycmux:workspace-visibility-change"));
      });
      if (hidden) expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
      else await current();
    };
    await visibility(true);
    mocks.raw += disable + "\x1b[Hdisabled";
    await visibility(false);
    expect(terminal().buffer.active.type).toBe("alternate");
    expect(text()[0]).toBe("disabled");
    await click();
    expect(sent()).toBe("");

    await visibility(true);
    mocks.raw += enable + "\x1b[Hrestored";
    await visibility(false);
    expect(text()[0]).toBe("restored");
    await click();
    expect(sent()).toBe(report);
    const offset = mocks.raw.length;
    await live("\x1b[?100");
    mocks.raw += "0l\x1b[?10";
    await sync();
    await click();
    expect(sent()).toBe(report);
    await live("02h\x1b[Hcomplete");
    expect(text()[0]).toBe("complete");
    // A delayed duplicate must not undo the resumed tracking mode.
    await act(async () => deliverFrame("\x1b[?1000l", offset));
    await current();
    await click();
    expect(sent()).toBe(report.repeat(2));
  });

  it("rejects clicks during and across real channel reordering and after channel end", async () => {
    const callbacks = new Map<number, (packet: unknown) => void>();
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback(callback: (packet: unknown) => void) {
        callbacks.set(++mocks.nextChannel, callback);
        return mocks.nextChannel;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
    });
    await startApp();
    const send = callbacks.get(mocks.channels.get(sessionId).id)!;
    const start = new TextEncoder().encode(mocks.raw).length;
    const first = dataFrame("a", start);
    const second = dataFrame("b", start + 1);
    mocks.raw += "ab";
    await pointer("pointerdown");
    send({ index: 1, message: second });
    await act(async () => { send({ index: 0, message: first }); });
    await current();
    await pointer("pointerup");
    expect(sent()).toBe("");
    await click();
    expect(sent()).toBe(report);
    const third = dataFrame("c", start + 2);
    const fourth = dataFrame("d", start + 3);
    mocks.raw += "cd";
    send({ index: 3, message: fourth });
    await click();
    expect(sent()).toBe(report);
    await act(async () => { send({ index: 2, message: third }); });
    await current();
    await click();
    expect(sent()).toBe(report.repeat(2));
    send({ index: 4, end: true });
    await click();
    expect(sent()).toBe(report.repeat(2));
  });

  it("does not fetch scrollback on window return for a plain shell", async () => {
    await mount();
    const before = scrollbackReads();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => output("parked-shell"));
    state.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await current();
    expect(text()).toContain("parked-shell");
    expect(scrollbackReads()).toBe(before);
  });

  it("rechecks click mode on window return without refitting an unchanged pane", async () => {
    const term = await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });

    const fit = vi.spyOn((await import("@xterm/addon-fit")).FitAddon.prototype, "fit");
    const pending = pauseCommand("get_session_scrollback");
    try {
      state.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await pending.wait();
      term.focus();
      await click();
      expect(sent()).toBe("");
    } finally { pending.release(); }
    await current();
    expect(fit).not.toHaveBeenCalled();
    await click();
    expect(sent()).toBe(report);
  });

  function narrowWindow() {
    mocks.fitSize = { cols: 66, rows: 24 };
    const rect = host.getBoundingClientRect();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...rect, width: 872, right: 872 });
  }

  it.each([false, true, "enable"] as const)("R1 replays a resized window's missing tail before refitting (queued = %s)", async queued => {
    mocks.fitSize = { cols: 80, rows: 24 };
    if (queued === "enable") await mount();
    else await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    if (queued) await act(async () => output((queued === "enable" ? alternate + enable : "") + "\x1b[Hparked"));
    mocks.raw += "\r\nMISSED-" + "x".repeat(70) + colorQueries;
    const events = recordOrder("MISSED-");
    narrowWindow();
    const pending = pauseCommand("get_session_scrollback");
    await act(async () => {
      try {
        state.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        await pending.wait();
        // Keep the read pending through all three scheduled fits.
        await new Promise(resolve => setTimeout(resolve, 300));
      } finally { pending.release(); }
      await current();
    });
    await vi.waitFor(() => expect(events).toContain("resize 66x24"));
    expect(events).toEqual(["write@80", "resize 66x24"]);
    expect(sent()).toBe("");
  });

  it("refits a resized window promptly if queued output turns off click mode", async () => {
    mocks.fitSize = { cols: 80, rows: 24 };
    const term = await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => output(disable + "\x1b[Hparked"));
    const before = scrollbackReads();
    narrowWindow();
    await act(async () => {
      state.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(term.cols).toBe(66));
    });
    expect(text()[0]).toBe("parked");
    expect(scrollbackReads()).toBe(before);
  });

  it.each([false, true])("retries a window tail read without refitting an unchanged pane (queued = %s)", async queued => {
    await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    if (queued) await act(async () => output("\x1b[Hparked"));
    const before = scrollbackReads();
    const fit = vi.spyOn((await import("@xterm/addon-fit")).FitAddon.prototype, "fit");
    failFirstScrollbackRead();
    mocks.raw += "\x1b[Hrecovered";
    await act(async () => {
      state.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(scrollbackReads()).toBe(before + 2));
      await current();
    });
    expect(text()[0]).toBe("recovered");
    expect(fit).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for a retried window visibility update before trusting the tail (queued = %s)", async queued => {
    const term = await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    if (queued) await act(async () => output("\x1b[Hparked"));
    const before = scrollbackReads();
    const invoke = mocks.invoke.getMockImplementation()!;
    let attempts = 0;
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    mocks.invoke.mockImplementation(async (command, ...args) => {
      if (command === "set_frontend_visible" && args[0]?.visible) {
        if (++attempts === 1) throw new Error("synthetic visibility failure");
        await blocked;
      }
      return invoke(command, ...args);
    });
    try {
      state.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await vi.waitFor(() => expect(attempts).toBe(2));
      expect(scrollbackReads()).toBe(before);
      term.focus();
      await click();
      expect(sent()).toBe("");
      mocks.raw += disable + "\x1b[?1049lshell";
    } finally { resume(); }
    await current();
    expect(term.buffer.active.type).toBe("normal");
    await click();
    expect(sent()).toBe("");
  });

  it.each([true, false])("checks the final hidden output before allowing clicks (missing exit = %s)", async missing => {
    const term = await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    const show = async (visible: boolean) => {
      state.mockReturnValue(visible ? "visible" : "hidden");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    };
    await show(false);
    await act(async () => output("\x1b[Hparked"));
    if (missing) mocks.raw += disable + "\x1b[?1049lshell";
    const pending = pauseCommand("get_session_scrollback");
    try {
      await show(true);
      await pending.wait();
      term.focus();
      await click();
      expect(sent()).toBe("");
    } finally { pending.release(); state.mockRestore(); }
    await current();
    expect(term.buffer.active.type).toBe(missing ? "normal" : "alternate");
    await click();
    expect(sent()).toBe(missing ? "" : report);
  });

  it.each([true, false])("drains the full hidden budget before checking a truncated ring (lost tail = %s)", async missing => {
    const term = await startApp();
    const state = vi.spyOn(document, "visibilityState", "get");
    state.mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    const block = "\x00".repeat(64 * 1024);
    await act(async () => { for (let index = 0; index < 16; index++) output(block); });
    if (missing) mocks.raw += disable + "\x1b[?1049lshell";
    mocks.offset = mocks.raw.length - 256 * 1024;
    mocks.raw = mocks.raw.slice(mocks.offset);
    const before = scrollbackReads();
    state.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before), { timeout: 3000 });
    await current();
    expect(term.buffer.active.type).toBe(missing ? "normal" : "alternate");
    term.focus();
    await click();
    expect(sent()).toBe(missing ? "" : report);
  });

  it("does not grant clicks from an unknown legacy replay", async () => {
    mocks.persistedEnd = undefined;
    mocks.raw = alternate + enable + "old";
    await mount();
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe("");
    await live(enable);
    await click();
    expect(sent()).toBe(report);
  });

  it.each([true, false])("separates saved mouse requests in a new tearout window (live = %s)", async enabled => {
    const prefix = alternate + enable + "\u65e5\u672c\u8a9e\x1b[?1000;100";
    mocks.persistedEnd = new TextEncoder().encode(prefix).length;
    mocks.raw = prefix + "6h" + alternate + (enabled ? enable : "") + "new";
    const transfer = expectTearoutAttachments([sessionId]);
    try {
      await transfer.prepared;
      await mount();
      await transfer.ready;
      expect(terminal().buffer.active.type).toBe("alternate");
      await paintRow(1);
      terminal().focus();
      await click();
      expect(sent()).toBe(enabled ? report : "");
    } finally { transfer.dispose(); }
  });

  it("restores a background-started shell outside the saved alternate screen", async () => {
    const saved = alternate + enable + "previous";
    mocks.persistedEnd = new TextEncoder().encode(saved).length;
    mocks.raw = saved + "shell";
    await mount();
    expect(terminal().buffer.active.type).toBe("normal");
    expect(text()).toContain("shell");
    terminal().focus();
    await click();
    expect(sent()).toBe("");
  });

  it("preserves an incomplete live alternate screen request after a saved screen", async () => {
    const saved = alternate + enable + "previous";
    mocks.persistedEnd = new TextEncoder().encode(saved).length;
    mocks.raw = saved + "\x1b[?104";
    await mount();
    await live("9h" + enable);
    expect(terminal().buffer.active.type).toBe("alternate");
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe(report);
  });

  it("keeps the live part of a split control after a saved prefix", async () => {
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) => cmd === "has_persisted_scrollback" || invoke(cmd, ...args));
    mocks.alive = false;
    mocks.raw = "saved";
    mocks.persistedEnd = new TextEncoder().encode(mocks.raw).length;
    mocks.raw += "\x1b[2";
    await mount();
    await live("J\x1b[Hnew");
    expect(text()[0]).toBe("new");
  });

  it("recovers the live request from the first full snapshot in a tearout destination", async () => {
    mocks.raw = alternate + enable + "\x1b[Hfirst";
    const transfer = expectTearoutAttachments([sessionId]);
    try {
      await transfer.prepared;
      await mount();
      await transfer.ready;
      expect(attached().map(([command]) => command)).toEqual(["tearout_attach"]);
      await paintRow(1);
      terminal().focus();
      await click();
      expect(sent()).toBe(report);
    } finally { transfer.dispose(); }
  });

  it("recovers an enable found only in scrollback after LRU eviction", async () => {
    const first = await startApp();
    await removeThroughLru();
    await mount();
    expect(terminal()).not.toBe(first);
    expect(terminal().buffer.active.type).toBe("alternate");
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe(report);
  });

  it.each([true, false])("inherits a cached mouse request only for the same producer (same = %s)", async same => {
    const old = await startApp();
    await act(async () => root.render(null));
    if (!same) mocks.producerEpoch++;
    mocks.raw += "\x1b[Hreattached";
    await mount();
    expect(terminal()).toBe(old);
    expect(text()[0]).toBe("reattached");
    await paintRow(1);
    old.focus();
    await click();
    expect(sent()).toBe(same ? report : "");
  });

  it("drops old permission and a pending escape on a full replacement", async () => {
    await startApp();
    await live("\x1b[?1000;100");
    mocks.raw = alternate + "short";
    await sync();
    expect(terminal().buffer.active.type).toBe("alternate");
    await click();
    expect(sent()).toBe("");
    await live("6h");
    await click();
    expect(sent()).toBe("");
    await live(enable);
    await click();
    expect(sent()).toBe(report);
  });

  it("does not use saved scrollback as an enable for the next live alternate screen", async () => {
    const invoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, ...args) => cmd === "has_persisted_scrollback" || invoke(cmd, ...args));
    mocks.alive = false;
    mocks.raw = alternate + enable + "saved";
    mocks.persistedEnd = new TextEncoder().encode(mocks.raw).length;
    await mount();
    expect(terminal().buffer.active.type).toBe("normal");
    await live(alternate + "live");
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe("");

    // The backend still has that saved prefix, even after xterm is evicted.
    mocks.alive = true;
    await removeThroughLru();
    await mount();
    await paintRow(1);
    terminal().focus();
    expect(terminal().buffer.active.type).toBe("alternate");
    await click();
    expect(sent()).toBe("");
    await live(enable);
    // The saved-screen reset leaves the cursor on the clicked row. Enabling
    // mouse reports invalidates it, so parsing alone cannot authorize a click.
    await paintRow(1);
    await click();
    expect(sent()).toBe(report);
    await removeThroughLru();
    await mount();
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe(report.repeat(2));
  });

  it("clears a pending press and cannot grant live mouse input from diagnostic replay", async () => {
    vi.useFakeTimers();
    await startApp();
    const recorder = new PtyRecorder(sessionId, { now: () => 0 });
    const data = new TextEncoder().encode(alternate + enable + colorQueries + "\x1b[Hdiagnostic");
    recorder.record({ generation: 1, seq: 1, resync: false, scrollbackStart: 0, scrollbackEnd: data.length, data });
    await pointer("pointerdown");
    const replay = window.__mycmuxPtyReplay!(serializePtyRecording(recorder.finish()), sessionId);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(text()[0]).toBe("diagnostic");
    expect(sent()).toBe("");
    expect(isTerminalParsingCurrentOutput(sessionId)).toBe(false);
    await pointer("pointerup");
    await click();
    expect(reports()).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); await replay; });
    await current();
    expect(terminal().buffer.active.type).toBe("alternate");
    await click();
    expect(reports()).toBe("");
    await live(enable);
    await click();
    expect(reports()).toBe(report);
  });

  it.each([
    ["saved alternate screen", "part\r\nsaved\r\n" + alternate + enable + "old", "shell", "normal", "shell"],
    ["first live line", "fragment", "first\r\nsecond", "normal", "first"],
    ["saved control fragment", "part\r\nsaved\r\n\x1b[?104", "9hshell", "normal", "9hshell"],
    ["live alternate screen", "part\r\nsaved\r\n" + alternate + enable, alternate + "\x1b[Hnew", "alternate", "new"],
  ] as const)("separates a truncated saved prefix from current bytes: %s", async (_label, saved, fresh, screen, row) => {
    mocks.offset = 1;
    mocks.persistedEnd = mocks.offset + new TextEncoder().encode(saved).length;
    mocks.raw = saved + fresh;
    await mount();
    expect(terminal().buffer.active.type).toBe(screen);
    expect(text()).toContain(row);
    terminal().focus();
    await click();
    expect(sent()).toBe("");
  });

  it("keeps a live split control after the saved ring has been truncated", async () => {
    const saved = "partial\r\n\u65e5\u672c\u8a9e\r\n";
    mocks.offset = 1;
    mocks.persistedEnd = mocks.offset + new TextEncoder().encode(saved).length;
    mocks.raw = saved + "\x1b[?104";
    await mount();
    await live("9h" + enable + "\x1b[Hlive");
    expect(terminal().buffer.active.type).toBe("alternate");
    expect(text()[0]).toBe("live");
    await paintRow(1);
    terminal().focus();
    await click();
    expect(sent()).toBe(report);
  });

  it("blocks the grid below a frozen recovery frame and waits for a fresh request after truncation", async () => {
    const term = await startApp();
    await pointer("pointerdown");
    mocks.offset = mocks.raw.length + 1;
    mocks.raw = "fragment\n" + alternate + enable + "\x1b[Htruncated";
    mocks.holdCallbacks = true;
    try {
      await act(async () => requestSync());
      await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
      expect(term.element!.style.opacity).toBe("0");
      expect(host.querySelector('.xterm[aria-hidden="true"]')).not.toBeNull();
      expect(text()[0]).toBe("truncated");
      await pointer("pointerup");
      await click();
      expect(sent()).toBe("");
    } finally {
      mocks.holdCallbacks = false;
      mocks.held.splice(0).forEach(done => done());
    }
    await current();
    expect(term.element!.style.opacity).not.toBe("0");
    expect(term.buffer.active.type).toBe("alternate");
    await click();
    expect(sent()).toBe("");
    await live(enable);
    await click();
    expect(sent()).toBe(report);
  });

  it("uses the first click only to activate the pane, before the parent's pointerup capture", async () => {
    const term = await startApp(true);
    await act(async () => { useUiStore.setState({ activePaneId: "another-pane" }); });
    await pointer("pointerdown");
    expect(useUiStore.getState().activePaneId).toBe("another-pane");
    await pointer("pointerup");
    expect(useUiStore.getState().activePaneId).toBe(sessionId);
    expect(reports()).toBe("");
    term.focus();
    await click();
    expect(reports()).toBe(report);
  });

  it("uses the first click only to return focus from a different control", async () => {
    const term = await startApp();
    const control = document.createElement("input");
    host.append(control);
    control.focus();
    expect(document.activeElement).toBe(control);
    expect(useUiStore.getState().activePaneId).toBe(sessionId);
    await pointer("pointerdown");
    term.focus(); // The mousedown following pointerdown normally does this.
    await pointer("pointerup");
    expect(reports()).toBe("");
    await click();
    expect(reports()).toBe(report);
  });

  it.each([false, true])("cancels a press interrupted by a search field, including focus return: %s", async returnFocus => {
    const term = await startApp();
    const search = document.createElement("input");
    search.type = "search";
    host.append(search);
    await pointer("pointerdown");
    await act(async () => search.focus());
    expect(document.activeElement).toBe(search);
    if (returnFocus) await act(async () => term.focus());
    await pointer("pointerup");
    expect(reports()).toBe("");
    if (!returnFocus) await act(async () => term.focus());
    await click();
    expect(reports()).toBe(report);
  });

  it("preserves terminal search opened during a press when the pane receives the release", async () => {
    vi.useFakeTimers();
    await startApp(true);
    await act(async () => vi.advanceTimersByTimeAsync(600));
    await pointer("pointerdown");
    await act(async () => window.dispatchEvent(new CustomEvent(TERMINAL_SEARCH_EVENT, { detail: { sessionId } })));
    const search = host.querySelector<HTMLInputElement>("[data-terminal-search] input")!;
    expect(search).toBeTruthy();
    expect(document.activeElement).toBe(search);
    await pointer("pointerup");
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(reports()).toBe("");
    expect(document.activeElement).toBe(search);
  });

  it("checks the existing composition view even when its start event was missed", async () => {
    const term = await startApp();
    const view = term.element!.querySelector(".composition-view")!;
    view.classList.add("active");
    await click();
    view.classList.remove("active");
    await pointer("pointerdown");
    view.classList.add("active");
    await pointer("pointerup");
    expect(sent()).toBe("");
    view.classList.remove("active");
    await click();
    expect(sent()).toBe(report);
  });

  it("ignores the grid and textarea behind the composition view, including both IME transitions", async () => {
    const term = await startApp();
    const textarea = term.textarea!;
    const view = term.element!.querySelector(".composition-view")!;
    expect(view.parentNode).toBe(textarea.parentNode);
    const compose = (type: "compositionstart" | "compositionend") =>
      textarea.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
    compose("compositionstart");
    expect(view.classList.contains("active")).toBe(true);
    await click();
    await pointerAt(textarea, "pointerdown", "pointerup");
    await pointer("pointerdown");
    compose("compositionend");
    await pointer("pointerup");
    await pointer("pointerdown");
    compose("compositionstart");
    compose("compositionend");
    await pointer("pointerup");
    expect(reports()).toBe("");
    await click();
    expect(reports()).toBe(report);
  });

  it("rejects a repaint hold both during the click and entirely between down and up", async () => {
    vi.useFakeTimers();
    const term = await startApp(false, "codex");
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const hold = async () => {
      window.dispatchEvent(new Event("mycmux:terminal-layout-change"));
      await advance(25);
      expect(term.element!.style.opacity).toBe("0");
    };
    await advance(400);
    term.resize(88, 24);
    await hold();
    await click();
    expect(reports()).toBe("");
    await advance(400);
    expect(term.element!.style.opacity).not.toBe("0");
    // Both endpoints see the same 96-column geometry and an exposed screen.
    term.resize(96, 24);
    await pointer("pointerdown");
    await hold();
    await advance(200);
    expect(term.element!.style.opacity).not.toBe("0");
    await pointer("pointerup");
    expect(reports()).toBe("");
    await click();
    expect(reports()).toBe(report);
  });
});


function captureHtmlPreviews() {
  const previews: string[] = [];
  const receive = (event: Event) => {
    previews.push((event as CustomEvent<{ payload: string }>).detail.payload);
    event.stopImmediatePropagation();
  };
  window.addEventListener("mycmux:html-out", receive, true);
  return { previews, stop: () => window.removeEventListener("mycmux:html-out", receive, true) };
}

it("keeps both rows once when a late write callback overlaps a ring sync", async () => {
  await mount();
  const before = scrollbackReads();
  mocks.holdCallbacks = true;
  try {
    await act(async () => output("held-parse-row\r\n"));
    await vi.waitFor(() => expect(mocks.held).toHaveLength(1));
    mocks.raw += "from-resync-row\r\n";
    await act(async () => deliverFrame("", mocks.raw.length, true));
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before), { timeout: 3_500 });
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
    await vi.waitFor(() => expect(text()).toContain("from-resync-row"));
    expect(text().filter(line => line.endsWith("-row"))).toEqual(["held-parse-row", "from-resync-row"]);
  } finally {
    mocks.holdCallbacks = false;
    for (const callback of mocks.held.splice(0)) callback();
  }
}, 8_000);

it("keeps both live previews when the first is already in the initial ring", async () => {
  const { previews, stop } = captureHtmlPreviews();
  const first = "\x1b]9988;late-one\x07";
  const second = "\x1b]9988;live-two\x07done\r\n";
  const firstOffset = mocks.raw.length;
  mocks.raw += first;
  const secondOffset = mocks.raw.length;
  let complete!: () => void;
  const gate = new Promise<void>(resolve => { complete = resolve; });
  try {
    await mount();
    expect(previews).toEqual(["late-one"]);
    const original = mocks.invoke.getMockImplementation()!;
    const ringRequested = vi.fn();
    mocks.invoke.mockImplementation(async (cmd, ...args) => {
      if (cmd === "get_session_scrollback") {
        ringRequested();
        await gate;
      }
      return original(cmd, ...args);
    });

    mocks.raw += second;
    await act(async () => deliverFrame("", mocks.raw.length, true));
    await vi.waitFor(() => expect(ringRequested).toHaveBeenCalledOnce());
    await act(async () => {
      deliverFrame(first, firstOffset);
      deliverFrame(second, secondOffset);
    });
    expect(previews).toEqual(["late-one"]);
    complete();
    await vi.waitFor(() => expect(text()).toContain("done"));
    await act(async () => output("after-sync\r\n"));
    await vi.waitFor(() => expect(text()).toContain("after-sync"));
    expect(text().filter(Boolean)).toEqual(["P", "done", "after-sync"]);
    expect(previews).toEqual(["late-one", "live-two"]);
  } finally { complete(); stop(); }
});

it("keeps one live preview with an implicit gap that triggers its own ring sync", async () => {
  await mount();
  const { previews, stop } = captureHtmlPreviews();
  const before = scrollbackReads();
  const missing = "missing-from-channel\r\n" + colorQueries;
  const preview = "\x1b]9988;behind-gap\x07gap-preview-row\r\n\x1b[6n";
  const start = mocks.raw.length + missing.length;
  try {
    mocks.raw += missing + preview;
    await act(async () => deliverFrame(preview, start));
    await vi.waitFor(() => expect(scrollbackReads()).toBeGreaterThan(before));
    await vi.waitFor(() => expect(text()).toContain("gap-preview-row"));
    await act(async () => output("after-gap\r\n"));
    await vi.waitFor(() => expect(text()).toContain("after-gap"));
    expect(text().filter(Boolean)).toEqual(["P", "missing-from-channel", "gap-preview-row", "after-gap"]);
    expect(previews).toEqual(["behind-gap"]);
    expect(sent()).toBe("\x1b[4;1R");
  } finally { stop(); }
});
