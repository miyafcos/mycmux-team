// @vitest-environment jsdom
/** The ways a sweep could close something it should have kept, or lose track of what it did. */
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  label: "main",
  windows: ["main"] as string[],
  kill: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<object>(), invoke: mocks.invoke, isTauri: () => false,
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<object>(), listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...await original<object>(),
  getCurrentWindow: () => ({ label: mocks.label }),
}));
vi.mock("../../src/lib/liveWindows", () => ({ liveWindowLabels: async () => [...mocks.windows] }));
vi.mock("../../src/lib/ipc", async (original) => ({ ...await original<object>(), killSession: mocks.kill }));

import {
  applySweep, applyVerdictSelection, buildSweepRows, defaultApplyDependencies, initialSweepSelection, scanTabs, sweepHoldNotes,
  TAB_SWEEP_IDLE_MS, type SweepScanSource,
} from "../../src/components/layout/tabSweep";
import { createAutoSweepRunner, sweepReviewTargetIds, type AutoSweepDependencies } from "../../src/components/layout/tabSweepAuto";
import { scanGroupingContext } from "../../src/components/layout/tabGrouping";
import { buildDashboardCards } from "../../src/components/dashboard/dashboardModel";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import * as socket from "../../src/components/layout/socketCommands";
import * as history from "../../src/stores/closedPaneStore";
import { restoreClosedBatch } from "../../src/lib/closedTabRestore";
import { startFinishedChildWatch } from "../../src/lib/finishedChildWatch";
import { confirmPtyExit, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import { PANE_CLOSE_TIMEOUT_MS, resetPaneCloseOperationsForTests } from "../../src/lib/paneCloseOperation";
import { resetWindowContextCacheForTests } from "../../src/lib/windowContext";
import type { PtyMetadataSnapshot } from "../../src/lib/ipc";
import type { Seat } from "../../src/lib/seat";
import { useComposerStore } from "../../src/stores/composerStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useTabNameStore } from "../../src/lib/tabNameStore";
import { tabNameKey } from "../../src/lib/tabNames";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useSeatOpened } from "../../src/hooks/useSeatOpened";
import type { PaneTab, Workspace } from "../../src/types";
import { sampleSeat } from "../helpers/sampleSeat";

const NOW = 1_800_000_000_000;
const ENDED = NOW - 10 * 60_000;
const ended = (over: Partial<Seat> = {}) => sampleSeat("ended", { since: ENDED, turn_ended_at: ENDED, ...over });
const stopped = (over: Partial<Seat> = {}) => sampleSeat("stopped", { turn_ended_at: ENDED, ...over });

function tab(id: string, over: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `s-${id}`, agentId: "claude", type: "terminal", label: `名前 ${id}`, agentKind: "claude", agentSessionId: `c-${id}`, ...over };
}
function child(id: string, over: Partial<PaneTab> = {}): PaneTab {
  return tab(id, { delegatedByTabId: "parent", delegatedByAgentSessionId: "c-parent", delegatedAt: ENDED - 60_000, ...over });
}
function workspace(tabs: PaneTab[], activeTabId = tabs[0].id): Workspace {
  return {
    id: "w", name: "ひかりスタ", gridTemplateId: "1x1", status: "running", createdAt: 0,
    panes: [{ id: "p", agentId: "claude", sessionId: tabs[0].sessionId, activeTabId, tabs }],
  };
}
const live = (tabs: PaneTab[]) => Object.fromEntries(tabs.map((item) => [item.sessionId, {} as PtyMetadataSnapshot[string]]));
function source(tabs: PaneTab[], seats: Record<string, Seat>, over: Partial<SweepScanSource> = {}): SweepScanSource {
  return {
    workspaces: [workspace(tabs)],
    activeWorkspaceId: null,
    activeSessionId: null,
    metadata: {},
    processMetadata: live(tabs),
    processMetadataAvailable: true,
    lastOutputBySession: {},
    isScreenObserved: () => false,
    readTail: async () => ["❯"],
    now: NOW,
    seatBySession: Object.fromEntries(Object.entries(seats).map(([id, seat]) => [`s-${id}`, seat])),
    humanSent: () => "not_sent",
    ...over,
  };
}
const rowsOf = async (input: SweepScanSource) => buildSweepRows(await scanTabs(input));
const exited = (id: string, epoch: number) => {
  publishCodexRestoreNoticeEpoch(`s-${id}`, epoch);
  confirmPtyExit(`s-${id}`, epoch);
};
const openTabs = () => useWorkspaceListStore.getState().workspaces.flatMap((item) =>
  item.panes.flatMap((pane) => pane.tabs.map((open) => open.id)));
// Keep the real window and draft lookup. These simulated PTYs have no renderer
// or scrollback, and an idle prompt cannot itself supply the queued input.
async function scanWithIdleTerminals(requestedTabIds?: ReadonlySet<string>) {
  const read = vi.spyOn(socket, "readPaneTail").mockResolvedValue(["❯"]);
  try {
    return await scanTabs(undefined, requestedTabIds);
  } finally {
    read.mockRestore();
  }
}
/** Scans what is in the store now, as the apply does between its closes. */
const scanStore = (seats: () => Record<string, Seat>, after: (call: number) => void = () => {}) => {
  let call = 0;
  return async (id?: string) => {
    const tabs = useWorkspaceListStore.getState().workspaces.flatMap((item) => item.panes.flatMap((pane) => pane.tabs));
    const report = await scanTabs(source(tabs, seats(), { workspaces: useWorkspaceListStore.getState().workspaces }),
      id ? new Set([id]) : undefined);
    after(++call);
    return report;
  };
};
function otherWindowTypes(write: () => void): void {
  mocks.label = "mycmux-w2";
  resetWindowContextCacheForTests();
  write();
  startFinishedChildWatch()();
  useComposerStore.setState({ draftBySession: {}, dashboardImagesBySession: {}, paneSendsBySession: {}, pendingBySession: {} });
  mocks.label = "main";
  resetWindowContextCacheForTests();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  mocks.label = "main";
  mocks.windows = ["main", "mycmux-w2"];
  resetWindowContextCacheForTests();
  resetPaneCloseOperationsForTests();
  mocks.kill.mockReset().mockResolvedValue(undefined);
  mocks.invoke.mockReset().mockImplementation(async (command: string) =>
    command === "get_session_output_snapshot" ? {} : undefined);
  useComposerStore.setState({ draftBySession: {}, dashboardImagesBySession: {}, paneSendsBySession: {}, pendingBySession: {} });
});
afterEach(() => {
  __resetToastStoreForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function writeDashboardReply(kid: PaneTab, kind: string) {
  const owner = workspace([tab("parent"), kid]);
  useWorkspaceListStore.setState({ workspaces: [owner], activeWorkspaceId: "w" });
  const cards = buildDashboardCards([owner], {
    metadataBySession: {}, volatileMetadataBySession: {}, lastLogBySession: {},
    lastLogAtBySession: { [kid.sessionId]: ENDED },
    attentionBySession: {}, seenAttentionByTab: new Map(), stallsBySession: {},
    seatBySession: { [kid.sessionId]: ended() }, now: NOW, hasTerminalBuffer: () => true,
  });
  const card = cards.find((item) => item.tab.id === kid.id)!;
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:example"; }
    static revokeObjectURL() {}
  });
  mocks.invoke.mockImplementation(async (command: string) =>
    command === "human_sent_snapshot" ? { since: 0, sent: {} }
      : command === "get_pty_metadata_snapshot" ? live([kid]) : command === "get_session_output_snapshot" ? {} : undefined);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let complete!: () => void;
  const sent = new Promise<{ confirmed: true }>((resolve) => { complete = () => resolve({ confirmed: true }); });
  const send = vi.spyOn(socket, "handleSocketCommand").mockReturnValue(sent);
  mocks.label = "mycmux-w2";
  resetWindowContextCacheForTests();
  const stop = startFinishedChildWatch();
  try {
    await act(async () => root.render(createElement(ReplyComposer, {
      card, inputRef: createRef<HTMLTextAreaElement>(), mentionTargets: cards, showSuggestions: false,
    })));
    const field = host.querySelector("textarea")!;
    if (kind === "image") {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { files: [new File(["x"], "図.png", { type: "image/png" })] } });
      await act(async () => { field.dispatchEvent(paste); });
      expect(useComposerStore.getState().dashboardImagesBySession[kid.sessionId]).toHaveLength(1);
    } else {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "確認");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (kind === "closing") {
        expect(field.readOnly).toBe(true);
        expect(useComposerStore.getState().draftBySession[kid.sessionId]).toBeUndefined();
      }
      if (kind === "sending") {
        await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
        expect(send).toHaveBeenCalled();
        expect(useComposerStore.getState().pendingBySession[kid.sessionId]).toBeTruthy();
      }
    }
  } finally {
    stop();
    await act(async () => { complete(); await sent; });
    await act(async () => root.unmount());
    host.remove();
    send.mockRestore();
    // Switch the simulated webview; only the published ids are shared.
    useComposerStore.setState({ draftBySession: {}, dashboardImagesBySession: {}, pendingBySession: {}, paneSendsBySession: {} });
    mocks.label = "main";
    resetWindowContextCacheForTests();
  }
}

describe("unsent input in any window", () => {
  const tabs = [tab("keep"), tab("one"), tab("two")];
  const seats = () => ({ keep: ended(), one: ended(), two: ended() });

  it.each(["draft", "image", "sending"])("keeps a %s in another window's dashboard reply box", async (kind) => {
    const kid = child("reply-" + kind);
    await writeDashboardReply(kid, kind);
    const report = await scanWithIdleTerminals(new Set([kid.id]));
    expect(report.locked[0].lockReasons).not.toContain("buffer_unavailable");
    expect(report.locked[0].lockReasons).toContain("queued_input");
    const written = await rowsOf(source([tab("parent"), kid], { parent: ended(), [kid.id]: ended() }, { humanSent: undefined }));
    expect(sweepHoldNotes(written[0].tab)).toContain("自分で入力した会話");
    expect(initialSweepSelection(written).has(kid.id)).toBe(false);
  });

  it("locks a tab whose reply box in another window holds text or an image", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    otherWindowTypes(() => {
      useComposerStore.getState().setDraft("s-one", "書きかけ");
      useComposerStore.getState().setDashboardImages("s-two", [new File(["x"], "図.png")]);
    });
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "get_pty_metadata_snapshot" ? live(tabs) : command === "get_session_output_snapshot" ? {} : undefined);

    const report = await scanWithIdleTerminals();

    const reasons = Object.fromEntries(report.tabs.map((item) => [item.id, item.lockReasons.includes("queued_input")]));
    expect(reasons).toEqual({ keep: false, one: true, two: true });
  });

  it("blocks a reply in a second window until the sweep actually stops the terminal", async () => {
    const kid = tab("one");
    useWorkspaceListStore.setState({ workspaces: [workspace([tab("parent"), kid])], activeWorkspaceId: "w" });
    const stop = startFinishedChildWatch();
    let finish!: () => void;
    mocks.kill.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const running = applySweep({ manualCloseCandidateTabIds: ["one"] }, {
      scan: scanStore(seats), command: defaultApplyDependencies.command,
    });
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledWith("s-one"));
    stop();
    // A new webview has only the shared window records, not this window's store.
    useComposerStore.setState({ closingSessions: new Set(), closingByWindow: new Map() });
    try {
      await writeDashboardReply(kid, "closing");
    } finally {
      finish();
      await running;
    }
    expect(await running).toMatchObject({ closed: 1 });
    expect(useComposerStore.getState().closingSessions.has("s-one")).toBe(false);
  });

  it("follows the other window's lock and release without publishing them as local locks", () => {
    const stop = startFinishedChildWatch();
    const key = "mycmux.childScreen.v1:mycmux-w2";
    const update = (closing: string[]) => {
      localStorage.setItem(key, JSON.stringify({ closing }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    try {
      update(["s-one"]);
      expect(useComposerStore.getState().closingSessions.has("s-one")).toBe(true);
      expect(JSON.parse(localStorage.getItem("mycmux.childScreen.v1:main")!).closing).toEqual([]);
      update([]);
      expect(useComposerStore.getState().closingSessions.has("s-one")).toBe(false);
    } finally {
      stop();
    }
  });

  it("keeps a tab shown before the stop but removes one opened while the stop is in flight", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: "w" });
    const open = (id: string) => useWorkspaceLayoutStore.getState().setActivePaneTab("w", "p", id);
    mocks.kill.mockImplementationOnce(async () => { open("two"); });
    const result = await applySweep({ manualCloseCandidateTabIds: ["one", "two"] }, {
      scan: scanStore(seats, (call) => { if (call === 2) open("one"); }),
      command: defaultApplyDependencies.command,
    });
    expect(mocks.kill.mock.calls).toEqual([["s-two"]]);
    expect(result.closed).toBe(1);
    expect(result.failureDetails).toEqual([
      { id: "one", name: "名前 one", reason: "画面に出ているため残しました" },
    ]);
    expect(openTabs()).toEqual(["keep", "one"]);
  });

  it("keeps a tab when a peer edit races the lock during termination", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    mocks.kill.mockImplementationOnce(async () => {
      otherWindowTypes(() => useComposerStore.getState().setDraft("s-one", "返信"));
    });
    const result = await applySweep({ manualCloseCandidateTabIds: ["one", "two"] }, {
      scan: scanStore(seats), command: defaultApplyDependencies.command,
    });
    expect(result).toMatchObject({ closed: 1, failed: ["名前 one"] });
    expect(openTabs()).toEqual(["keep", "one"]);
  });

  it.each(["this window", "another window"])("keeps a tab written to in %s after the last scan", async (where) => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    const type = () => useComposerStore.getState().setDraft("s-one", "返信");
    const result = await applySweep({ manualCloseCandidateTabIds: ["one", "two"] }, {
      scan: scanStore(seats, (call) => {
        if (call !== 2) return;
        if (where === "this window") type();
        else otherWindowTypes(type);
      }),
      command: defaultApplyDependencies.command,
    });

    expect(result).toMatchObject({ closed: 1, failed: ["名前 one"] });
    expect(mocks.kill.mock.calls).toEqual([["s-two"]]);
    expect(openTabs()).toEqual(["keep", "one"]);
  });
});

describe("accepting a name suggestion", () => {
  it.each(["unchanged", "phone", "automatic", "conversation", "account", "owner", "tab"])(
    "checks the current conversation and name after reading the screen: %s", async (change) => {
      const bare = tab("bare", { label: undefined, agentAccountId: "first" });
      const initial = workspace([bare]);
      useWorkspaceListStore.setState({ workspaces: [initial], activeWorkspaceId: null });
      const target = { key: tabNameKey(bare), ownerWindow: "main", sessionId: bare.sessionId };
      const previousNames = useTabNameStore.getState().names;
      const { aiEnabled, tabNamingAiEnabled } = useAiSettingsStore.getState();
      const { autoPaneNamingEnabled } = useSettingsStore.getState();
      const readTail = vi.fn(async () => {
        if (change === "phone") {
          await socket.handleSocketCommand("pane.rename_tab", { sessionId: bare.sessionId, label: "自分の名前" });
        } else if (change === "automatic") {
          useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
          useSettingsStore.setState({ autoPaneNamingEnabled: true });
          useTabNameStore.setState({ names: { [target.key]: {
            name: "動画の点検", number: 0, project: "", attribute: "不明", previous: "",
            namedAt: NOW, askedAt: NOW, textAt: NOW, count: 1, countedTo: 1,
          } } });
        } else if (change === "owner") {
          mocks.label = "mycmux-w2";
          resetWindowContextCacheForTests();
        } else if (change !== "unchanged") {
          const replacement = change === "account" ? { ...bare, agentAccountId: "second" }
            : change === "conversation" ? { ...bare, agentSessionId: "later" } : { ...bare, id: "later" };
          useWorkspaceListStore.setState({ workspaces: [workspace([replacement])] });
        }
        return ["❯"];
      });
      try {
        const result = await applySweep(
          { renames: [{ id: bare.id, label: "国語の字幕直し · ひかりスタ", whole: true, target }] },
          { scan: () => scanTabs(source([bare], {}, { readTail })), command: defaultApplyDependencies.command },
        );
        expect(readTail).toHaveBeenCalledOnce();
        const current = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];
        if (change === "unchanged") {
          expect(result).toMatchObject({ renamed: 1, errors: [], skipped: [] });
          expect(current).toMatchObject({ label: "国語の字幕直し · ひかりスタ", labelSource: "user" });
        } else {
          expect(result).toMatchObject({ renamed: 0, errors: [], skipped: [bare.id] });
          expect(current.label).toBe(change === "phone" ? "自分の名前" : undefined);
          if (change === "phone") expect(current.labelSource).toBe("user");
        }
      } finally {
        useTabNameStore.setState({ names: previousNames });
        useAiSettingsStore.setState({ aiEnabled, tabNamingAiEnabled });
        useSettingsStore.setState({ autoPaneNamingEnabled });
      }
    },
  );
});

describe("what was agreed to is what closes", () => {
  const tabs = [tab("parent"), child("kid"), child("moved")];
  const seats = { parent: ended(), kid: ended(), moved: ended() };

  it("lets a person close a finished Codex tab whose conversation is known only from its records", async () => {
    const codex = tab("regular", { agentKind: "codex", agentId: "codex", agentSessionId: undefined });
    const input = source([codex], { regular: ended() }, {
      metadata: { [codex.sessionId]: { agentKind: "codex", agentSessionId: "from-record" } },
      processMetadata: { [codex.sessionId]: {
        session_id: codex.sessionId, cwd: "/", agent_active: true, live_agent_kind: "codex",
        agent_session_id: "from-record", agent_session_trusted: false,
      } },
      lastOutputBySession: { [codex.sessionId]: ENDED },
    });
    let reason = "Conversation identity is unconfirmed";
    mocks.invoke.mockImplementation((name: string) =>
      name === "get_agent_dormancy_work" ? Promise.reject(reason) : Promise.resolve());
    const scan = () => scanTabs(input);
    const rows = buildSweepRows(await scan());
    expect(rows[0]).toMatchObject({ kind: "CANDIDATE", selectable: true });
    expect(sweepHoldNotes(rows[0].tab)).toContain("実行中の処理を確認できません");
    const ticks = applyVerdictSelection(initialSweepSelection(rows), rows, [{ id: codex.id, verdict: "done_waiting" }]);
    expect(ticks.size).toBe(0);

    const command = vi.fn(async () => ({}));
    const plan = { manualCloseCandidateTabIds: [codex.id], listed: [rows[0].tab] };
    const result = await applySweep(plan, { scan, command });
    expect(result).toMatchObject({ closed: 1, skipped: [] });

    reason = "Conversation identity changed";
    expect((await applySweep(plan, { scan, command })).skipped).toEqual([codex.id]);
    expect(command).toHaveBeenCalledOnce();
  });

  it.each([tab("regular"), child("delegated")])("keeps a Codex tab with a silent child at listing and at the last scan ($id)", async (item) => {
    const codex = { ...item, agentKind: "codex" as const, agentId: "codex" };
    const at = NOW - 11 * 60_000;
    const input = source([codex], { [codex.id]: ended({ since: at, turn_ended_at: at }) }, {
      processMetadata: { [codex.sessionId]: { session_id: codex.sessionId, cwd: "/", agent_active: true, live_agent_kind: "codex" } },
      lastOutputBySession: { [codex.sessionId]: at },
    });
    // The seat stays ended with zero work, even when another request resumes the child.
    const checks = ["held", "clear", "clear", "held"];
    mocks.invoke.mockImplementation(async (name: string) => name === "get_agent_dormancy_work" ? checks.shift() : undefined);
    const scan = (id?: string) => scanTabs(input, id ? new Set([id]) : undefined);
    const blocked = await scan();
    expect(blocked.candidates).toEqual([]);
    expect(blocked.locked[0].lockReasons).toContain("background_work");
    expect(mocks.invoke).toHaveBeenCalledWith("get_agent_dormancy_work", {
      ptySessionId: codex.sessionId, agentKind: "codex", agentSessionId: codex.agentSessionId,
    });

    const listed = (await scan()).candidates;
    expect(listed.map((row) => row.id)).toEqual([codex.id]);
    const command = vi.fn(async () => ({}));
    const result = await applySweep({ manualCloseCandidateTabIds: [codex.id], listed }, { scan, command });
    expect(checks).toEqual([]);
    expect(result).toMatchObject({ closed: 0, skipped: [codex.id] });
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps a child that was sent to and finished again, or has moved, and names both", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    let revision = 4;
    const listed = (await scanTabs(source(tabs, seats, { inputRevision: async () => revision }))).tabs;
    // The parent sends the next instruction and the reply ends; another child goes to a window of its own.
    revision = 5;
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs.slice(0, 2))] });
    const command = vi.fn(async () => ({}));

    const result = await applySweep({ manualCloseCandidateTabIds: ["kid", "moved"], listed }, {
      scan: (id) => scanTabs(source(tabs.slice(0, 2), { ...seats, kid: ended({ turn_ended_at: ENDED + 60_000, since: ENDED }) },
        { inputRevision: async () => revision }), new Set([id!])),
      command,
    });

    expect(result).toMatchObject({ closed: 0, failed: ["名前 kid", "名前 moved"] });
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps a row whose conditions changed, such as a parent that started working", async () => {
    const listed = (await scanTabs(source(tabs, seats))).tabs;
    const command = vi.fn(async () => ({}));
    const result = await applySweep({ manualCloseCandidateTabIds: ["kid"], listed }, {
      scan: (id) => scanTabs(source(tabs, { ...seats, parent: sampleSeat("working") }), new Set([id!])),
      command,
    });
    expect(result).toMatchObject({ closed: 0, failed: ["名前 kid"] });
  });

  it("keeps a child whose reply or warning changes during the last scan", async () => {
    const initial = await scanTabs(source(tabs, seats));
    const command = vi.fn(async () => ({}));
    for (const feed of [{ ...seats, kid: ended({ turn_ended_at: ENDED + 1 }) }, { ...seats, parent: sampleSeat("working") }]) {
      const last = await scanTabs(source(tabs, feed));
      const result = await applySweep({ manualCloseCandidateTabIds: ["kid"], listed: initial.tabs }, {
        scan: vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(last),
        command,
      });
      expect(result).toMatchObject({ closed: 0, failed: ["名前 kid"] });
    }
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps a child the user wrote to after the last scan even if no draft remains", async () => {
    const { loadHumanSent, noteHumanSent } = await import("../../src/lib/humanSent");
    mocks.invoke.mockImplementation(async (cmd: string) => cmd === "human_sent_snapshot" ? { since: 0, sent: {} } : undefined);
    await loadHumanSent();
    const kid = child("late-input");
    const open = [tab("parent"), kid];
    const feed = { parent: ended(), [kid.id]: ended() };
    useWorkspaceListStore.setState({ workspaces: [workspace(open)], activeWorkspaceId: null });
    const scan = () => scanTabs(source(open, feed, { humanSent: undefined }));
    const initial = await scan();
    expect(initialSweepSelection(buildSweepRows(initial)).has(kid.id)).toBe(true);
    const result = await applySweep({ manualCloseCandidateTabIds: [kid.id], listed: initial.tabs }, {
      scan: scanStore(() => feed, (call) => {
        if (call === 2) noteHumanSent(kid.sessionId, kid.agentSessionId);
      }),
      command: defaultApplyDependencies.command,
    });
    expect(result.closed).toBe(0);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(openTabs()).toContain(kid.id);

    const refreshed = await scan();
    expect(initialSweepSelection(buildSweepRows(refreshed)).has(kid.id)).toBe(false);
    const manual = await applySweep({ manualCloseCandidateTabIds: [kid.id], listed: refreshed.tabs },
      { scan, command: defaultApplyDependencies.command });
    expect(manual.closed).toBe(1);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(kid.sessionId);
  });

  it("checks ownership again even if the last scan still found the tab", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    const initial = await scanTabs(source(tabs, seats));
    const result = await applySweep({ manualCloseCandidateTabIds: ["kid"], listed: initial.tabs }, {
      scan: scanStore(() => seats, (call) => {
        if (call !== 2) return;
        mocks.label = "mycmux-w2";
        resetWindowContextCacheForTests();
      }),
      command: defaultApplyDependencies.command,
    });
    expect(result).toMatchObject({ closed: 0, failed: ["名前 kid"] });
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("does not send the close of a moved tab to the window it moved to", async () => {
    useWorkspaceListStore.setState({ workspaces: [workspace([tab("keep")])], activeWorkspaceId: null });
    await expect(defaultApplyDependencies.command("pane.close_tab", { sessionId: "s-gone" })).rejects.toThrow("not found");
    expect(mocks.invoke.mock.calls.map(([name]) => name)).not.toContain("get_window_fragments");
  });
});

describe("a program slow to end", () => {
  it("uses the close result even if a refused tab moves away before the next tab closes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tabs = [tab("keep"), tab("slow"), tab("quick")];
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    let fail!: () => void;
    let finish!: () => void;
    mocks.kill.mockImplementation((sessionId: string) => sessionId === "s-slow"
      ? new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("not stopped")); })
      : new Promise<void>((resolve) => { finish = resolve; }));
    const running = applySweep({ manualCloseCandidateTabIds: ["slow", "quick"] }, {
      scan: scanStore(() => ({ keep: ended(), slow: ended(), quick: ended() })),
      command: defaultApplyDependencies.command,
    });
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS);
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledWith("s-quick"));
    fail();
    await vi.advanceTimersByTimeAsync(1);
    useWorkspaceListStore.setState({ workspaces: [workspace([tabs[0], tabs[2]])] });
    finish();
    const result = await running;
    expect(await result.settled).toMatchObject({ closed: 1, failed: ["名前 slow"] });
  });

  it("restores the original order when a late exit lands during the first undo claim", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tabs = [tab("keep"), tab("quick"), tab("slow")];
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    let finish!: () => void;
    mocks.kill.mockImplementation((id: string) => id === "s-slow"
      ? new Promise<void>(resolve => { finish = resolve; }) : Promise.resolve());
    const running = applySweep({ manualCloseCandidateTabIds: ["quick", "slow"] }, {
      scan: scanStore(() => ({ keep: ended(), slow: ended(), quick: ended() })),
      command: defaultApplyDependencies.command,
    });
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledWith("s-slow"));
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1);
    const result = await running;
    expect(result).toMatchObject({ closed: 1, waiting: ["名前 slow"] });
    const claim = history.claimClosedPanes;
    const spy = vi.spyOn(history, "claimClosedPanes").mockImplementationOnce(async ids => {
      finish();
      await result.settled;
      return claim(ids);
    });
    try {
      await restoreClosedBatch(result.batch!);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(openTabs()).toEqual(["keep", "quick", "slow"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("is told as still ending, then counted once it has", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const tabs = [tab("keep"), tab("slow"), tab("quick")];
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: null });
    let finish!: () => void;
    mocks.kill.mockImplementation((sessionId: string) => sessionId === "s-slow"
      ? new Promise<void>((resolve) => { finish = resolve; }) : Promise.resolve());
    const running = applySweep({ manualCloseCandidateTabIds: ["slow", "quick"] }, {
      scan: scanStore(() => ({ keep: ended(), slow: ended(), quick: ended() })),
      command: defaultApplyDependencies.command,
    });
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS);
    const result = await running;

    expect(result).toMatchObject({ closed: 1, waiting: ["名前 slow"] });
    expect(result.failed).toBeUndefined();
    finish();
    const settled = await result.settled!;
    expect(settled).toMatchObject({ closed: 2 });
    expect([settled.waiting, settled.failed]).toEqual([undefined, undefined]);
    expect(openTabs()).toEqual(["keep"]);
  });
});

describe("what a row may be ticked for", () => {
  it("says an unread reply whatever else holds the tab", async () => {
    const rows = await rowsOf(source([tab("error"), tab("limit"), tab("cut")], {
      error: sampleSeat("error", { unread: true }), limit: sampleSeat("limit", { unread: true }),
      cut: sampleSeat("cut", { unread: true }),
    }));
    expect(rows.map((row) => row.tab.lockReasons.includes("unread"))).toEqual([true, true, true]);
  });

  it("keeps a Codex reply unread after its terminal ends until it is opened", async () => {
    const tabs = [tab("last", { agentKind: "codex" })];
    const before = await rowsOf(source(tabs, { last: ended({ unread: true }) }));
    expect(before[0]).toMatchObject({ selectable: false, tab: { lockReasons: ["unread"] } });
    exited("last", 1301);
    const after = await rowsOf(source(tabs, { last: stopped({ unread: true }) }, { processMetadata: {} }));
    expect(after[0]).toMatchObject({ selectable: false, tab: { lockReasons: ["unread"] } });
    expect((await rowsOf(source(tabs, { last: stopped() }, { processMetadata: {} })))[0].selectable).toBe(true);
  });

  it("is not ticked in advance when the CLI exited and the reply may be unread", async () => {
    exited("gone", 1201);
    const rows = await rowsOf(source([tab("gone", { agentKind: "codex" })], { gone: stopped() }, { processMetadata: {} }));
    expect(rows[0].kind).toBe("DEAD");
    expect(sweepHoldNotes(rows[0].tab)).toEqual(["返事を読んだか確認できません"]);
    expect([...initialSweepSelection(rows)]).toEqual([]);
  });

  it("never offers a child whose work cannot be counted, and lists Grok's unticked", async () => {
    const rows = await rowsOf(source([tab("parent"), child("unknown"), child("grok", { agentKind: "grok" })], {
      parent: ended(), unknown: ended({ work: { count: null, shown: null, kinds: [] } }), grok: ended(),
    }));
    const of = (id: string) => rows.find((row) => row.tab.id === id)!;
    expect(of("unknown")).toMatchObject({ selectable: false, group: "LOCKED", tab: { lockReasons: ["work_unknown"] } });
    expect(of("grok")).toMatchObject({ selectable: true, group: "CHILD" });
    expect(initialSweepSelection(rows).has("grok")).toBe(false);
  });

  it.each([
    ["put to sleep", { dormant: true }, true],
    ["not opened since a restart", {}, false],
  ])("keeps a child %s among the finished children", async (_name, over, hasTerminal) => {
    const tabs = [tab("parent"), child("kid"), child("unrecorded")];
    localStorage.setItem("mycmux.dormantFinished.v1:c-kid", JSON.stringify({ endedAt: ENDED }));
    const rows = await rowsOf(source(tabs, { parent: ended(), kid: stopped(over), unrecorded: stopped(over) }, {
      processMetadata: hasTerminal ? live(tabs) : live([tabs[0]]),
    }));
    expect(rows.find((row) => row.tab.id === "kid")).toMatchObject({ group: "CHILD", selectable: true });
    expect(rows.find((row) => row.tab.id === "unrecorded")?.group).not.toBe("CHILD");
  });

  it("offers a hidden pane's only child despite its cached terminal, unless a window shows it", async () => {
    const parent = tab("parent");
    const kid = child("single");
    const at = Date.now() - 10 * 60_000;
    const { liveTerms } = await import("../../src/components/terminal/terminalCache");
    const { useDashboardViewStore } = await import("../../src/stores/dashboardViewStore");
    const view = useDashboardViewStore.getState();
    const cached = vi.spyOn(liveTerms, "has").mockImplementation(id => id === kid.sessionId);
    const hidden = workspace([parent]);
    hidden.id = "hidden";
    hidden.panes.push({ ...workspace([kid]).panes[0], id: "child-pane" });
    useWorkspaceListStore.setState({
      workspaces: [workspace([tab("front")]), hidden], activeWorkspaceId: "w",
    });
    useSessionAttentionStore.setState({ seatBySession: { [kid.sessionId]: ended({ since: at, turn_ended_at: at }) } });
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "get_pty_metadata_snapshot" ? live([parent, kid])
        : command === "get_session_output_snapshot" ? {}
          : command === "human_sent_snapshot" ? { since: 0, sent: {} } : undefined);
    const row = async () => buildSweepRows(await scanWithIdleTerminals(new Set([kid.id])))[0];
    try {
      useDashboardViewStore.setState({ open: true, chatColumnTabIds: [] });
      expect(await row()).toMatchObject({ group: "CHILD", selectable: true });
      useDashboardViewStore.setState({ chatColumnTabIds: [kid.id] });
      expect((await row()).tab.lockReasons).toContain("active");
      useDashboardViewStore.setState({ open: false });
      localStorage.setItem("mycmux.childScreen.v1:mycmux-w2", JSON.stringify({ on: [kid.id] }));
      expect((await row()).tab.lockReasons).toContain("active");
      mocks.windows = ["main"];
      expect(await row()).toMatchObject({ group: "CHILD", selectable: true });
      useWorkspaceListStore.setState({ activeWorkspaceId: "hidden" });
      expect((await row()).tab.lockReasons).toContain("active");
      useWorkspaceListStore.setState({ activeWorkspaceId: "w" });
      const listed = [(await row()).tab];
      const result = await applySweep({ manualCloseCandidateTabIds: [kid.id], listed }, {
        scan: () => scanWithIdleTerminals(new Set([kid.id])), command: defaultApplyDependencies.command,
      });
      expect(result.closed).toBe(1);
      expect(openTabs()).toEqual(["front", "parent"]);
    } finally {
      cached.mockRestore();
      useDashboardViewStore.setState({ open: view.open, chatColumnTabIds: view.chatColumnTabIds });
      useSessionAttentionStore.setState({ seatBySession: {} });
    }
  });

  it("offers a restored child after a failed screen read but still protects an answer the seat requires", async () => {
    const at = Date.now() - 10 * 60_000;
    const parent = tab("parent");
    const kid = child("restored");
    const seen = child("seen");
    const answering = child("answering");
    const tabs = [parent, kid, seen, answering];
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: "w" });
    localStorage.setItem("mycmux.dormantFinished.v1:c-restored", JSON.stringify({ endedAt: at }));
    useSessionAttentionStore.setState({ seatBySession: {
      [kid.sessionId]: stopped({ turn_ended_at: at }),
      [seen.sessionId]: ended({ since: at, turn_ended_at: at }),
      [answering.sessionId]: sampleSeat("needs_answer"),
    } });
    for (const item of [kid, seen, answering]) useAskQuestionStore.getState().clearScreen(item.sessionId, "read_failure");
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "get_pty_metadata_snapshot" ? live([parent, seen, answering])
        : command === "get_session_output_snapshot" ? {}
          : command === "human_sent_snapshot" ? { since: 0, sent: {} } : undefined);
    try {
      const rows = buildSweepRows(await scanWithIdleTerminals());
      for (const item of [kid, seen]) {
        expect(rows.find(row => row.tab.id === item.id)).toMatchObject({ group: "CHILD", selectable: true });
      }
      expect(rows.find(row => row.tab.id === answering.id)).toMatchObject({
        group: "LOCKED", selectable: false, tab: { lockReasons: expect.arrayContaining(["attention"]) },
      });
    } finally {
      useAskQuestionStore.getState().resetForTests();
      useSessionAttentionStore.setState({ seatBySession: {} });
    }
  });

  it("rejects a sleeping child's earlier completion after a new turn began", async () => {
    localStorage.setItem("mycmux.dormantFinished.v1:c-kid", JSON.stringify({ endedAt: ENDED }));
    const rows = await rowsOf(source([child("kid")], {
      kid: stopped({ dormant: true, turn_started_at: ENDED + 1, turn_ended_at: ENDED + 30_000 }),
    }, { processMetadata: {} }));
    expect(rows[0]).toMatchObject({ group: "LOCKED", selectable: false });
  });

  it("warns for just the saved agy mark before opening and after exit, without preselecting it", async () => {
    const saved = tab("saved-agy", { agentKind: undefined, agentSessionId: undefined, agentId: "shell-starter", lastProcess: "agy" });
    const scan = () => rowsOf(source([saved], {}, { processMetadata: {} }));
    const [unopened] = await scan();
    expect(sweepHoldNotes(unopened.tab)).toContain("会話は戻せません");
    exited("saved-agy", 1302);
    const rows = await scan();
    expect(rows[0].kind).toBe("DEAD");
    expect(sweepHoldNotes(rows[0].tab)).toContain("会話は戻せません");
    expect([...initialSweepSelection(rows)]).toEqual([]);
  });

  it("warns for agy started by resume or by its program name", async () => {
    const shell = { agentKind: undefined, agentSessionId: undefined, agentId: "shell" };
    const rows = await rowsOf(source([
      tab("resume", { ...shell, launchEnv: { MYCMUX_LAUNCH_TARGET: "agy-resume" } }),
      tab("program", { ...shell, commandArgv: ["C:\\Tools\\agy.exe"] }),
    ], {}));
    expect(rows.map((row) => sweepHoldNotes(row.tab).includes("会話は戻せません"))).toEqual([true, true]);
    expect([...initialSweepSelection(rows)]).toEqual([]);
  });

  it("does not tick a child whose parent could not be looked for", async () => {
    const rows = await rowsOf(source([child("kid", { delegatedByTabId: "elsewhere" })], { kid: ended() }, {
      peerTabsUnknown: true,
    }));
    expect(sweepHoldNotes(rows[0].tab)).toEqual(["親の状態を確認できません"]);
    expect([...initialSweepSelection(rows)]).toEqual([]);
  });

  it("marks the parent as unknown when the other windows cannot be asked", async () => {
    const kid = child("kid", { delegatedByTabId: "elsewhere" });
    useWorkspaceListStore.setState({ workspaces: [workspace([tab("keep"), kid])], activeWorkspaceId: null });
    const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
    // The default scan reads the real clock.
    const at = Date.now() - 10 * 60_000;
    useSessionAttentionStore.setState({ seatBySession: { "s-kid": ended({ since: at, turn_ended_at: at }) } });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_window_fragments") throw new Error("no registry");
      if (command === "get_pty_metadata_snapshot") return live([tab("keep"), kid]);
      if (command === "get_session_output_snapshot") return {};
      return command === "human_sent_snapshot" ? { since: 0, sent: {} } : undefined;
    });
    try {
      const report = await scanWithIdleTerminals();
      expect(report.tabs.find((item) => item.id === "kid")?.finishedChild?.parentUnknown).toBe(true);
    } finally {
      useSessionAttentionStore.setState({ seatBySession: {} });
    }
  });

  it("lists a read tab again after two other tabs and five quiet minutes", async () => {
    const tabs = [tab("read"), tab("second"), tab("third")];
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.setItem("mycmux:front-window", "main");
    localStorage.setItem("mycmux:last-input-at", String(NOW));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const root = createRoot(document.createElement("div"));
    useWorkspaceListStore.setState({ workspaces: [workspace(tabs)], activeWorkspaceId: "w" });
    const read = tabs[0];
    const publishUnread = (time: number) => useSessionAttentionStore.setState({
      seatBySession: { [read.sessionId]: ended({ since: time, turn_ended_at: time, unread: true, review: true }) },
    });
    const previous = ENDED - 60_000;
    publishUnread(previous);
    type Opened = Parameters<typeof import("../../src/lib/ipc").markSeatsOpened>;
    const pending: { sessionIds: Opened[0]; replies: Opened[1] }[] = [];
    mocks.invoke.mockImplementation(async (command: string, args: typeof pending[number]) => {
      if (command === "seat_opened") pending.push(args);
    });
    // A delayed opening applies only to the same conversation and reply, as in the native command.
    const deliverOpening = async (time: number) => {
      const message = pending.shift();
      expect(message).toEqual({
        sessionIds: [read.sessionId],
        replies: [{ turn_ended_at: time, attention_id: null, agent_session_id: read.agentSessionId }],
      });
      const reply = message!.replies[0];
      const current = useSessionAttentionStore.getState().seatBySession[read.sessionId];
      if (!current?.unread || current.turn_ended_at !== reply.turn_ended_at
        || reply.agent_session_id !== read.agentSessionId) return;
      await act(async () => useSessionAttentionStore.setState({
        seatBySession: { [read.sessionId]: { ...current, unread: false, review: false } },
      }));
    };
    function VisibleReply() {
      const pane = useWorkspaceListStore((state) => state.workspaces[0].panes[0]);
      const active = pane.tabs.find(item => item.id === pane.activeTabId)!;
      useSeatOpened(active.sessionId, true, undefined, active.agentSessionId);
      return null;
    }
    const show = async (id: string) => {
      await act(async () => useWorkspaceLayoutStore.getState().setActivePaneTab("w", "p", id));
      expect(useWorkspaceListStore.getState().workspaces[0].panes[0].activeTabId).toBe(id);
    };
    const row = async () => (await scanTabs(source(tabs, {}, {
      workspaces: useWorkspaceListStore.getState().workspaces,
      activeWorkspaceId: "w",
      seatBySession: useSessionAttentionStore.getState().seatBySession,
      lastOutputBySession: { "s-read": NOW },
      now: Date.now(),
    }))).tabs.find((item) => item.id === "read")!;
    try {
      await show("second");
      await act(async () => root.render(createElement(VisibleReply)));
      expect((await row()).lockReasons).toContain("unread");
      await show("read");
      await act(async () => vi.advanceTimersByTimeAsync(1_000).then(() => {}));
      await act(async () => publishUnread(ENDED));
      await deliverOpening(previous);
      expect((await row()).lockReasons).toContain("unread");
      await act(async () => vi.advanceTimersByTimeAsync(1_000).then(() => {}));
      await deliverOpening(ENDED);
      expect(pending).toHaveLength(0);
      expect((await row()).lockReasons).toEqual(["active", "recent_output"]);
      await show("second");
      await show("third");
      vi.setSystemTime(NOW + TAB_SWEEP_IDLE_MS);
      expect((await row()).lockReasons).toEqual(["recent_output"]);
      vi.setSystemTime(NOW + TAB_SWEEP_IDLE_MS + 1);
      expect((await row()).category).toBe("CANDIDATE");
    } finally {
      await act(async () => root.unmount());
      visibility.mockRestore();
      useSessionAttentionStore.setState({ seatBySession: {} });
    }
  });
});

describe("the sweep button", () => {
  function dependencies(input: () => SweepScanSource, over: Partial<AutoSweepDependencies> = {}): AutoSweepDependencies {
    return {
      settings: () => ({ aiEnabled: false, aiProvider: "codex", autoSweepCloseWithoutConfirmation: true }),
      scanTabs: () => scanTabs(input()),
      invokeJudge: vi.fn(async () => "[]"),
      applySweep: vi.fn(async () => ({ closed: 0, renamed: 0, skipped: [], errors: [] })),
      pushToast: (message, kind, actions, durationMs, category) =>
        useToastStore.getState().pushToast(message, kind, undefined, actions, durationMs, category),
      restoreClosedTabs: vi.fn(),
      openDetails: vi.fn(),
      requestId: () => "request",
      confirmSweep: vi.fn(async (review) => sweepReviewTargetIds(review.plan)),
      ...over,
    };
  }

  it("shows a running tab without a conversation id before closing anything, and lets it be ticked", async () => {
    exited("done", 1202);
    const gemini = tab("gemini", { agentKind: undefined, agentSessionId: undefined, agentId: "shell", launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } });
    const tabs = [gemini, tab("done", { agentKind: undefined })];
    const deps = dependencies(() => source(tabs, {}, { processMetadata: live([gemini]) }), {
      confirmSweep: vi.fn(async (review) => [...sweepReviewTargetIds(review.plan), "gemini"]),
    });
    await createAutoSweepRunner(deps).run();
    const review = vi.mocked(deps.confirmSweep).mock.calls[0][0];
    expect(review.offeredIds).toEqual(["done", "gemini"]);
    expect(sweepReviewTargetIds(review.plan)).toEqual(["done"]);
    expect(deps.applySweep).toHaveBeenCalledWith(expect.objectContaining({
      closeDeadTabIds: ["done"], manualCloseCandidateTabIds: ["gemini"],
    }));
  });

  it("replaces the waiting count with the final count and a single undo", async () => {
    exited("late", 1410);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const summary = { batch: "late", closed: 1, renamed: 0, skipped: [], errors: [] };
    const deps = dependencies(() => source([tab("late")], {}, { processMetadata: {} }), {
      settings: () => ({ aiEnabled: true, aiProvider: "codex" }),
      applySweep: vi.fn(async () => ({
        ...summary, waiting: ["名前 slow"], settled: done.then(() => ({ ...summary, closed: 2 })),
      })),
    });
    await createAutoSweepRunner(deps).run();
    expect(useToastStore.getState().toasts[0].message).toContain("終了を待っているタブ: 名前 slow");
    finish();
    await vi.waitFor(() => expect(useToastStore.getState().toasts[0].message).toContain("2件のタブを閉じました"));
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    toasts[0].actions!.find((action) => action.label === "取り消し")!.run();
    expect(deps.restoreClosedTabs).toHaveBeenCalledWith("late");
  });

  it.each([
    ["all closed", { closed: 2 }, "2件のタブを閉じました"],
    ["one failed", { closed: 1, failed: ["名前 two"] }, "1件のタブを閉じました。閉じられなかったタブ: 名前 two"],
  ])("tells the result with the default notice settings: %s", async (_name, outcome, text) => {
    const previous = useSettingsStore.getState();
    useSettingsStore.setState({ notificationsEnabled: true, toastAiActivityEnabled: false, toastUserActionEnabled: true });
    try {
      const restore = vi.fn();
      exited("a", 1203);
      const deps = dependencies(() => source([tab("a")], {}, { processMetadata: {} }), {
        settings: () => ({ aiEnabled: true, aiProvider: "codex" }),
        applySweep: vi.fn(async () => ({ batch: "batch", renamed: 0, skipped: [], errors: [], ...outcome })),
        restoreClosedTabs: restore,
      });
      await createAutoSweepRunner(deps).run();
      const [toast] = useToastStore.getState().toasts;
      expect(toast.message).toContain(text);
      toast.actions!.find((action) => action.label === "取り消し")!.run();
      expect(restore).toHaveBeenCalledWith("batch");
    } finally {
      useSettingsStore.setState({
        notificationsEnabled: previous.notificationsEnabled,
        toastAiActivityEnabled: previous.toastAiActivityEnabled,
        toastUserActionEnabled: previous.toastUserActionEnabled,
      });
    }
  });
});

describe("the grouping scan and an older working mark", () => {
  it("goes by the seat once there is one", async () => {
    const tabs = [tab("done")];
    const scan = await scanGroupingContext({
      workspaces: [workspace(tabs)],
      metadata: { "s-done": { agentStatus: "working" } },
      processMetadata: {},
      processMetadataAvailable: false,
      lastOutputBySession: {},
      readTail: async () => [],
      now: NOW,
      skipLivenessFilter: true,
      attentionBySession: { "s-done": {
        sessionId: "s-done", sessionEpoch: 1, attentionId: "a", kind: "done", detail: null,
        sessionRevision: 1, uiState: "working", stateSince: 1, occurrenceOrder: 1, seat: ended({ unread: true }),
      } },
    });
    expect([scan.tabs[0].attention?.working, scan.tabs[0].attention?.unreadCompletion]).toEqual([false, true]);
  });
});

describe("a child the person wrote to, then swept", () => {
  const START = Date.now() - 20 * 60_000;
  const kid = () => child("kid", { delegatedAt: START + 60_000 });
  const scanFresh = async (sent: Record<string, number>) => {
    vi.resetModules();
    mocks.invoke.mockImplementation(async (command: string) =>
      command === "human_sent_snapshot" ? { since: START, sent } : undefined);
    const humanSent = await import("../../src/lib/humanSent");
    const sweep = await import("../../src/components/layout/tabSweep");
    await humanSent.loadHumanSent();
    const scan = async () => (await sweep.scanTabs(source([tab("parent"), kid()], { parent: ended(), kid: ended() }, {
      humanSent: undefined,
    }))).tabs.find((item) => item.id === "kid")!;
    return { humanSent, sweep, scan };
  };

  it("is not ticked after a send, nor after a restart", async () => {
    const { loadHumanSent } = await import("../../src/lib/humanSent");
    mocks.invoke.mockResolvedValue({ since: START, sent: {} });
    await loadHumanSent();
    const input = () => source([tab("parent"), kid()], { parent: ended(), kid: ended() }, { humanSent: undefined });
    expect(initialSweepSelection(await rowsOf(input())).has("kid")).toBe(true);

    await writeDashboardReply(kid(), "sending");
    const written = await rowsOf(input());
    expect(sweepHoldNotes(written[0].tab)).toEqual(["自分で入力した会話"]);
    expect(initialSweepSelection(written).has("kid")).toBe(false);

    // Reload the ids the composer really sent to the backend.
    const sent = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "human_sent_note")
      .flatMap(([, args]) => args.ids as string[]);
    expect(sent).toContain("c-kid");
    const restarted = await scanFresh(Object.fromEntries(sent.map((id) => [id, Date.now()])));
    expect(restarted.sweep.sweepHoldNotes(await restarted.scan())).toEqual(["自分で入力した会話"]);
  });
});
