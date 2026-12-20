// @vitest-environment jsdom
// Set DASH_TRANSCRIPT_SAMPLES=21 and pass --reporter=verbose --disableConsoleIntercept. No wall-clock CI gate.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { ArchiveItem, TranscriptPage } from "../../src/lib/livebrief";
import { useSettingsStore } from "../../src/stores/settingsStore";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), mappings: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/lib/ipc", async (original) => ({
  ...await original<typeof import("../../src/lib/ipc")>(), readAgentSessionMappings: mocks.mappings,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: vi.fn() }));

const NOW = Date.parse("2026-08-16T00:00:00.000Z");

function card(sessionId: string): DashboardCardModel {
  const id = "tab-" + sessionId;
  const workspace = {
    id: "ws-feel",
    name: "Feel workspace",
    gridTemplateId: "1x1" as const,
    panes: [] as DashboardCardModel["workspace"]["panes"],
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

// Indexed JSONL of normalized archive records. The IPC double parses only
// requested pages. Disk, Rust scanning, IPC transport and paint are excluded.
function fixture() {
  const lines: string[] = [];
  const offsets = [0];
  const count = 36_000;
  const answer = "**確認結果**\n\n" + "項目ごとに資料を読み、日付と担当を確認しました。".repeat(10)
    + "\n\n- 予定表を更新\n- 次回の打ち合わせを準備";
  for (let n = 0; n < count; n++) {
    const item: ArchiveItem = {
      occurrenceId: "codex:perf:g:" + n + ":0", sourceStart: String(n), sourceEnd: String(n + 1),
      slot: 0, kind: n % 2 ? "assistant" : "user", timestamp: null,
      text: "entry-" + n + " " + (n % 2 ? answer : "サンプル企画の進捗をまとめてください。"),
      bodyRef: null, callId: null, tool: null, target: null, aliases: [],
    };
    const line = JSON.stringify(item) + "\n";
    lines.push(line);
    offsets.push(offsets[n] + line.length);
  }
  const jsonl = lines.join("");
  const bytes = new TextEncoder().encode(jsonl).length;
  expect(bytes).toBeGreaterThanOrEqual(20 * 1024 ** 2);
  const page = (from: number, to: number): TranscriptPage => {
    const chunk = jsonl.slice(offsets[from], offsets[to]);
    return {
      readerId: "perf-reader", sourceGeneration: "g", snapshotEnd: String(count),
      items: chunk ? chunk.trimEnd().split("\n").map(line => JSON.parse(line)) : [],
      olderCursor: from ? "older-" + from : null, newerCursor: "after-" + to,
      latestCursor: "latest", startCursor: "start", scanContinuation: null,
      reachedStart: from === 0, reachedFence: to === count, diagnostics: [],
    };
  };
  return { count, page, bytes };
}

it("opens the last answer and jumps between both ends of a 20 MiB archive", async () => {
  const { count, page, bytes } = fixture();
  const historyMode = useSettingsStore.getState().conversationHistoryMode;
  useSettingsStore.setState({ conversationHistoryMode: "agent-wheel" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let records = 0;
  mocks.invoke.mockImplementation(async (command: string, args) => {
    const readPage = (from: number, to: number) => {
      records += to - from;
      return page(from, to);
    };
    if (command === "open_transcript_history") return readPage(count - 100, count);
    if (command === "refresh_transcript_history_tail") {
      const from = Number(args.afterCursor.slice(6));
      return readPage(from, Math.min(count, from + 100));
    }
    if (command === "read_transcript_history_page") {
      if (args.request.cursor === "start") return readPage(0, 100);
      if (args.request.cursor === "latest") return readPage(count - 100, count);
      throw new Error("Unexpected scan: " + args.request.cursor);
    }
    return null;
  });
  const samples = Math.max(1, Number(process.env.DASH_TRANSCRIPT_SAMPLES ?? 1));
  const ms = [[], [], []] as number[][];
  const reads: number[] = [];
  const mounts: number[] = [];
  try {
    for (let run = samples > 1 ? -3 : 0; run < samples; run++) {
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const session = "perf-" + run;
      mocks.mappings.mockResolvedValue({ [session]: { agent_kind: "codex", session_id: session } });
      let inserted = 0;
      const observer = new MutationObserver(changes => {
        for (const change of changes) for (const node of change.addedNodes) {
          if (node instanceof HTMLElement && node.hasAttribute("data-archive-row")) inserted++;
        }
      });
      observer.observe(host, { childList: true, subtree: true });
      const measure = async (phase: number, index: number, task: () => void) => {
        records = inserted = 0;
        const start = performance.now();
        await act(async () => { task(); });
        const row = host.querySelector('[data-archive-row="codex:perf:g:' + index + ':0"]');
        const elapsed = performance.now() - start;
        expect(row?.textContent).toContain("entry-" + index);
        if (run >= 0) ms[phase].push(elapsed);
        reads[phase] = records;
        mounts[phase] = inserted;
      };
      const click = (name: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')!.click();
      try {
        const node = <ChatColumn card={card(session)} events={[]} now={NOW} active pinned={false}
          dragging={false} dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0}
          syntheticSource={null} onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()}
          onFocusComposer={vi.fn()} onJump={vi.fn()} onReorderKeyDown={vi.fn()} />;
        await measure(0, count - 1, () => root.render(node));
        await measure(1, 0, () => click("最初へ"));
        await measure(2, count - 1, () => click("最新へ"));
      } finally {
        observer.disconnect();
        await act(async () => root.unmount());
        host.remove();
      }
    }
    expect(reads).toEqual([100, 100, 0]);
    // One viewport plus overscan, without also mounting the opposite end.
    for (const rows of mounts) {
      expect(rows).toBeGreaterThan(0);
      expect(rows).toBeLessThan(25);
    }
    if (samples > 1) {
      const medianMs = ms.map(values => Number(values.sort((a, b) => a - b)[Math.floor(samples / 2)].toFixed(2)));
      console.info(JSON.stringify({ samples, bytes, phases: ["open", "first", "latest"], medianMs, reads, mounts }));
    }
  } finally {
    useSettingsStore.setState({ conversationHistoryMode: historyMode });
    vi.unstubAllGlobals();
  }
}, 60_000);
