import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneTab, Workspace } from "../../src/types";
import type { PtyMetadata } from "../../src/lib/ipc";
import { applyPtyMetadata, connectLiveAgentHydration } from "../../src/lib/liveAgentMetadata";
import { invalidateCodexRestoreNotice, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import { resolveComposerTarget } from "../../src/lib/composerSend";
import { exitedCli, usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { holdDormantSessions, isTearoutSessionDormant } from "../../src/lib/tearout/sessionAttachment";

const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    events.set(name, callback);
    return () => {};
  },
}));
vi.mock("../../src/lib/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/ipc")>(),
  getPtyMetadataSnapshot: async () => ({}),
  onPtyExit: async () => () => {},
}));

const stops: Array<() => void> = [];

function metadata(sessionId: string, epoch: number, live: string | null, overrides: Partial<PtyMetadata> = {}): PtyMetadata {
  return { session_id: sessionId, session_epoch: epoch, cwd: "C:/work", process_name: live ? `${live}.exe` : "pwsh.exe",
    agent_active: live !== null, live_agent_kind: live, ...overrides };
}
function row(sessionId: string) {
  return usePaneMetadataStore.getState().volatileMetadata[sessionId];
}
/** The input shape of a tab that was launched as Codex. */
function shape(sessionId: string) {
  return resolveComposerTarget({ command: "", agentKind: "codex", live: row(sessionId) });
}
function own(sessionId: string): void {
  const tab: PaneTab = { id: "tab-" + sessionId, sessionId, agentId: "shell", type: "terminal", agentKind: "codex" };
  const workspace: Workspace = { id: "main", name: "main", createdAt: 1, status: "running", gridTemplateId: "1x1",
    panes: [{ id: "pane", agentId: tab.agentId, sessionId, activeTabId: tab.id, tabs: [tab] }], splitColumns: [["pane"]] };
  useWorkspaceListStore.getState()._replaceWorkspaces([workspace]);
}
/** A startup that never finishes loading keeps hydration out of the way. */
async function connect(): Promise<void> {
  stops.push(connectLiveAgentHydration(new Promise(() => {})));
  await vi.waitFor(() => expect(events.has("codex-restore-published")).toBe(true));
}
function republish(sessionId: string, epoch: number): void {
  events.get("codex-restore-invalidated")!({ payload: { session_id: sessionId } });
  events.get("codex-restore-published")!({ payload: { session_id: sessionId, session_epoch: epoch } });
}

beforeEach(() => {
  events.clear();
  useWorkspaceListStore.getState()._replaceWorkspaces([]);
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {}, lastLog: {}, lastLogAt: {} });
});
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

describe("the exited-CLI mark belongs to one PTY generation", () => {
  it.each([
    { read: "a full reading", processName: "pwsh.exe" },
    { read: "a reading that names no process", processName: undefined },
  ])("another window's restarted tab keeps its launch record after $read", ({ processName }) => {
    const id = `peer-restart-${processName ?? "unobserved"}`;
    applyPtyMetadata(metadata(id, 1, "codex"));
    applyPtyMetadata(metadata(id, 1, null));
    // The other window's card: its CLI left, so it takes the shell's shape.
    expect(shape(id)).toBe("shell");

    invalidateCodexRestoreNotice(id);
    publishCodexRestoreNoticeEpoch(id, 2);
    applyPtyMetadata(metadata(id, 2, null, { process_name: processName }));
    expect(row(id).liveAgentSeen).toBeUndefined();
    expect(shape(id)).toBe("codex");
  });

  it.each([
    ["launcher only", 8, null, false],
    ["old PTY", 7, 1500, false],
    ["old process", 8, 900, false],
    ["current process", 8, 1500, true],
  ] as const)("checks the turn before allowing a shell after Grok (%s)", (mode, epoch, turn, hadConversation) => {
    const id = "grok-exit-" + mode;
    applyPtyMetadata(metadata(id, 8, "grok", {
      agent_kind: "grok", agent_session_id: "requested", agent_session_trusted: true, agent_started_at: 1000, observed_at: 1200,
    }));
    useSessionAttentionStore.setState({ attentionBySession: {
      [id]: { sessionId: id, sessionEpoch: epoch, sessionRevision: 1, attentionId: null, kind: "none",
        detail: null, uiState: "idle", stateSince: 1, occurrenceOrder: 1, seat: sampleSeat("idle", { turn_started_at: turn }) },
    } });
    applyPtyMetadata(metadata(id, 8, null, { observed_at: 2000 }));
    expect(exitedCli(id)).toMatchObject({ kind: "grok", hadConversation });
    useSessionAttentionStore.getState().resetForTests();
  });

  it("stays a shell when the same PTY is published again after its CLI exited", async () => {
    const id = "own-reattach-exited";
    own(id);
    await connect();
    applyPtyMetadata(metadata(id, 1, "codex"));
    applyPtyMetadata(metadata(id, 1, null));
    republish(id, 1);
    expect(shape(id)).toBe("shell");
    applyPtyMetadata(metadata(id, 1, null));
    expect(shape(id)).toBe("shell");
  });

  it("does not call a running CLI exited when its PTY is published again", async () => {
    const id = "own-reattach-running";
    own(id);
    await connect();
    applyPtyMetadata(metadata(id, 1, "codex"));
    republish(id, 1);
    expect(shape(id)).toBe("codex");
    applyPtyMetadata(metadata(id, 1, null));
    expect(shape(id)).toBe("shell");
  });
});

it("takes the start button away once something else starts the session", async () => {
  const id = "held-behind-button";
  own(id);
  await connect();
  holdDormantSessions([id]);
  events.get("codex-restore-invalidated")!({ payload: { session_id: id } });
  expect(isTearoutSessionDormant(id)).toBe(true);
  events.get("codex-restore-published")!({ payload: { session_id: id, session_epoch: 3 } });
  expect(isTearoutSessionDormant(id)).toBe(false);
});
