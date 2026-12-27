import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { readPaneTail } from "../../src/components/layout/socketCommands";
import { __resetHeadlessBufferCacheForTests } from "../../src/components/terminal/headlessBuffer";
import { terminalSizeCache } from "../../src/components/terminal/terminalCache";
import { loadLiveTailOutputs, loadLiveTailTargets } from "../../src/lib/liveTail/targets";
import { createLiveTailController } from "../../src/stores/liveTailStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { TERMINAL_IPC_TIMEOUT_MS } from "../../src/lib/terminalDeadline";
import type { Workspace } from "../../src/types";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), visible: vi.fn(), lines: vi.fn(), writeQueued: vi.fn(), writeDelay: 0, fetchDelay: 0 }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  hasTerminalBuffer: mocks.visible, isTerminalParsingCurrentOutput: (id: string) => mocks.visible(id, true), getTerminalBufferLines: mocks.lines,
}));
vi.mock("@xterm/headless/lib-headless/xterm-headless.mjs", async original => {
  const source = await original<typeof import("@xterm/headless")>();
  return { ...source, Terminal: class extends source.Terminal {
    override write(data: string | Uint8Array, callback?: () => void): void {
      super.write(data, () => {
        if (mocks.writeDelay) setTimeout(() => callback?.(), mocks.writeDelay);
        else callback?.();
      });
      mocks.writeQueued();
    }
  } };
});

const encoder = new TextEncoder();
let recordings: Map<string, Uint8Array>;
let controller: ReturnType<typeof createLiveTailController>;
let fetchedBytes: number[];
const reads: Promise<string[]>[] = [];
function recording(bytes: number, finalLine: string): Uint8Array {
  const data = new Uint8Array(bytes);
  const line = encoder.encode("Synthetic resumed history 日本語 " + "x".repeat(70) + "\r\n");
  const end = encoder.encode(`\r\n\x1b[3J\x1b[2J\x1b[HResume complete\r\n${finalLine}\r\n`);
  for (let offset = 0; offset < bytes - end.length; offset += line.length) {
    data.set(line.subarray(0, Math.min(line.length, bytes - end.length - offset)), offset);
  }
  data.set(end, bytes - end.length);
  return data;
}
function wire(data: Uint8Array, since?: { endOffset: number }): ArrayBuffer {
  const start = since?.endOffset ?? 0;
  const frame = new ArrayBuffer(48 + data.length - start), view = new DataView(frame);
  new Uint8Array(frame).set([0x4d, 0x43, 0x53, 0x32]); view.setUint32(4, since ? 1 : 0, true);
  view.setBigUint64(8, BigInt(start), true); view.setBigUint64(16, BigInt(data.length), true);
  view.setBigUint64(24, 17n, true); view.setBigUint64(32, 0n, true);
  view.setUint16(40, 120, true); view.setUint16(42, 40, true);
  new Uint8Array(frame, 48).set(data.subarray(start)); fetchedBytes.push(data.length - start);
  return frame;
}
function workspace(id: string, sessionId: string, kind = "claude"): Workspace {
  return { id, name: "Synthetic workspace", gridTemplateId: "1x1", status: "running", createdAt: 1,
    panes: [{ id: `pane-${id}`, agentId: kind, sessionId, activeTabId: `tab-${id}`,
      tabs: [{ id: `tab-${id}`, sessionId, agentId: kind, agentKind: kind, type: "terminal", label: `Seat ${id}` }] }] };
}
beforeAll(async () => {
  await Promise.all([import("../../src/lib/liveAgentMetadata"), import("../../src/lib/ipc"),
    import("../../src/components/terminal/headlessBuffer"), import("../../src/components/terminal/terminalCache")]);
});
beforeEach(() => {
  vi.clearAllMocks(); __resetHeadlessBufferCacheForTests(); terminalSizeCache.clear();
  useSessionAttentionStore.getState().resetForTests();
  recordings = new Map(); fetchedBytes = [];
  mocks.writeQueued.mockReset();
  mocks.writeDelay = 0; mocks.fetchDelay = 0;
  mocks.visible.mockReturnValue(false);
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
  mocks.invoke.mockImplementation(async (command: string, args: { sessionId: string; since?: { endOffset: number } }) => {
    if (command === "get_pty_metadata_snapshot") return Object.fromEntries([...recordings.keys()].map(id => [id, { process_status: "working" }]));
    if (command === "get_window_fragments") return [];
    if (command === "get_session_output_snapshot") return Object.fromEntries([...recordings.keys()].map(id => [id, Date.now()]));
    if (command === "get_session_scrollback") {
      const data = recordings.get(args.sessionId); if (!data) throw new Error("session missing");
      if (mocks.fetchDelay) await new Promise(resolve => setTimeout(resolve, mocks.fetchDelay));
      return wire(data, args.since);
    }
    throw new Error(`Unexpected IPC: ${command}`);
  });
  controller = createLiveTailController({ listTargets: loadLiveTailTargets,
    readTail: (sessionId, lines, isCurrent) => {
      const read = readPaneTail(sessionId, lines, false,
        { headlessFetchTimeoutMs: TERMINAL_IPC_TIMEOUT_MS, purpose: "observation", isCurrent });
      reads.push(read);
      return read;
    },
    loadOutputs: loadLiveTailOutputs });
});
afterEach(async () => {
  controller.dispose();
  // The API can return while an IPC call or parser write still owns the queue.
  try {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(TERMINAL_IPC_TIMEOUT_MS);
    await Promise.allSettled(reads);
  } finally {
    reads.length = 0;
    __resetHeadlessBufferCacheForTests(); terminalSizeCache.clear(); vi.restoreAllMocks(); vi.useRealTimers();
    useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
    usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  }
});

export const resumedSizes = [100 * 1024, 256 * 1024, 1024 * 1024, 5 * 1024 * 1024];
export function prepareResumedScreen(bytes: number) {
  recordings.set("resumed", recording(bytes, "Final answer from resumed conversation"));
  const other = workspace("other", "resumed", "codex");
  useWorkspaceListStore.setState({ workspaces: [workspace("front", "front-session"), other], activeWorkspaceId: "front" });
}

export { controller, fetchedBytes, mocks, recording, recordings, workspace };
