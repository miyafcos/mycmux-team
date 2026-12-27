import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetHeadlessBufferCacheForTests, readHeadlessBufferLines, readHeadlessBufferScreen } from "../../src/components/terminal/headlessBuffer";
import { invalidatePtyReads, replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { ScrollbackSnapshot } from "../../src/lib/ipc";
import type { Workspace } from "../../src/types";

const invoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const reportMismatch = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/terminalDiagnostics", async original => ({
  ...await original<typeof import("../../src/lib/terminalDiagnostics")>(), reportHeadlessPromptMismatch: reportMismatch,
}));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));

const encoder = new TextEncoder();
const owner = Symbol("headless input samples");
const id = "private-session";
const before = useWorkspaceListStore.getState();
function showTab(visible: boolean) {
  const workspace: Workspace = {
    id: "workspace", name: "Workspace", createdAt: 1, gridTemplateId: "1x1",
    status: "running", splitColumns: [["pane"]],
    panes: [{ id: "pane", agentId: "shell-starter", sessionId: "other",
      activeTabId: visible ? "target" : "other",
      tabs: [
        { id: "other", sessionId: "other", agentId: "shell-starter", type: "terminal" },
        { id: "target", sessionId: id, agentId: "shell-starter", type: "terminal" },
      ],
    }],
  };
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
}

// One reader starts after the prompt has left the byte window.
function frames(prompt: string) {
  const prefix = encoder.encode(prompt);
  const data = encoder.encode(prompt + "\x1b[3;1Hworking");
  const full = { data, startOffset: 0, endOffset: data.length, sessionEpoch: 1, sizeRevision: 1 };
  const tail = { ...full, data: data.subarray(prefix.length), startOffset: prefix.length };
  return { full, tail };
}

const read = (value: ScrollbackSnapshot) => readHeadlessBufferLines(id, async () => value, 24);
const screen = (value: ScrollbackSnapshot) => readHeadlessBufferScreen(id, async () => value, 0);
const diagnostics = () => reportMismatch.mock.calls;

beforeEach(() => {
  showTab(false);
  replacePtyReadOwners(owner, new Set([id]));
  invoke.mockClear();
  reportMismatch.mockClear();
});
afterEach(() => {
  __resetHeadlessBufferCacheForTests();
  replacePtyReadOwners(owner, new Set());
  useWorkspaceListStore.setState(before);
  expect(invoke.mock.calls.filter(([command]) => command === "report_renderer_heartbeat")).toEqual([]);
});

describe("headless input row diagnostics", () => {
  it.each(["❯ private draft", "› private draft"])("counts one unmatched pair without copying %s", async prompt => {
    const { full, tail } = frames(prompt);
    expect(await read(full)).toContain(prompt);
    expect(await read(full)).toContain(prompt);
    expect(diagnostics()).toEqual([]);
    const result = await screen(tail);
    expect(result.lines[0]).toEqual([]);
    await read(full);
    await screen(tail);
    expect(diagnostics()).toEqual([[]]);
  });

  it("counts a new offset, resize or PTY lifetime once each", async () => {
    const { full, tail } = frames("› private draft");
    const pair = async (left: ScrollbackSnapshot, right: ScrollbackSnapshot) => {
      for (let round = 0; round < 2; round++) {
        await read(left);
        await screen(right);
      }
    };
    await pair(full, tail);
    expect(reportMismatch).toHaveBeenCalledTimes(1);
    const advance = (value: ScrollbackSnapshot) => ({
      ...value, endOffset: value.endOffset + 1, data: new Uint8Array([...value.data, 33]),
    });
    const next = advance(full), suffix = advance(tail);
    await pair(next, suffix);
    expect(reportMismatch).toHaveBeenCalledTimes(2);
    const size = { cols: 100, rows: 24, sizeRevision: 2 };
    await pair({ ...next, ...size }, { ...suffix, ...size });
    expect(reportMismatch).toHaveBeenCalledTimes(3);
    invalidatePtyReads(id, true);
    await pair({ ...next, ...size }, { ...suffix, ...size });
    expect(diagnostics()).toEqual([[], [], [], []]);
  });

  it("also counts a missing read row when screen came first", async () => {
    const { full, tail } = frames("❯");
    expect((await screen(full)).lines[0]).not.toEqual([]);
    expect(await read(tail)).toEqual(["working"]);
    expect(diagnostics()).toHaveLength(1);
  });

  it.each(["❯ draft", "working", "❯ 1. Choose"])("ignores agreement and numbered choices (%s)", async prompt => {
    const { full, tail } = frames(prompt);
    await read(full);
    await screen(prompt.includes("Choose") ? tail : full);
    expect(diagnostics()).toEqual([]);
  });

  it("counts a lost prompt after a 300 KiB gap without changing either reader", async () => {
    const prompt = "❯ private draft";
    const { full, tail } = frames(prompt);
    await read(full);
    const startOffset = full.endOffset + 300 * 1024;
    const current = { ...tail, startOffset, endOffset: startOffset + tail.data.length };
    expect(await read(current)).toContain(prompt);
    expect(diagnostics()).toEqual([]);
    expect((await screen(current)).lines[0]).toEqual([]);
    expect(diagnostics()).toEqual([[]]);
  });

  it("does not count an active tab during headless fallback", async () => {
    showTab(true);
    const { full, tail } = frames("› private draft");
    await read(full);
    await screen(tail);
    expect(diagnostics()).toEqual([]);
  });

  it("never pairs different offsets, sizes or PTY lifetimes", async () => {
    const { full, tail } = frames("› private draft");
    await read(full);
    await screen({ ...tail, data: tail.data.slice(0, -1), endOffset: tail.endOffset - 1 });
    await read(full);
    await screen({ ...tail, cols: 100, rows: 24, sizeRevision: 2 });
    await read(full);
    invalidatePtyReads(id, true);
    await screen(tail);
    expect(diagnostics()).toEqual([]);
  });
});
