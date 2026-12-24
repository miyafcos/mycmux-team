import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneTab, Workspace } from "../../src/types";
import type { PtyMetadata } from "../../src/lib/ipc";
import { applyPtyMetadata, connectLiveAgentHydration } from "../../src/lib/liveAgentMetadata";
import { invalidateCodexRestoreNotice, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import { resolveComposerTarget } from "../../src/lib/composerSend";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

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
