// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  listLayoutBackups, noteLayoutClose, readLayoutBackup, removeWorkspaceScrollback, savePersistentData,
  type PersistentData,
} from "../../src/lib/ipc";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));

describe("layout backup commands", () => {
  beforeEach(() => { invoke.mockReset().mockResolvedValue(undefined); });

  it("keeps the ordinary write unchanged and flags only a final write for separate storage", async () => {
    const data: PersistentData = {
      schema_version: 1, workspaces: [],
      settings: { font_size: 14, line_height: 1.2, font_family: "monospace", theme_id: "default" },
    };
    await savePersistentData(data);
    await savePersistentData(data, true, true);
    expect(invoke.mock.calls).toEqual([
      ["save_persistent_data", { data }],
      ["save_persistent_data", { data, selectionChanged: true, finalSave: true }],
    ]);
  });

  it("reports a separate final save to the caller", async () => {
    const data: PersistentData = {
      schema_version: 1, workspaces: [],
      settings: { font_size: 14, line_height: 1.2, font_family: "monospace", theme_id: "default" },
    };
    invoke.mockResolvedValueOnce({ savedSeparately: true });
    await expect(savePersistentData(data, undefined, true)).resolves.toEqual({ savedSeparately: true });
    expect(invoke).toHaveBeenCalledWith("save_persistent_data", { data, finalSave: true });
  });

  it("notes the whole layout immediately but removes scrollback only for stopped sessions", async () => {
    const sessions = ["running", "held", "unopened", "paused", "restored"];
    let release!: () => void;
    invoke.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const cleanup = removeWorkspaceScrollback("all", ["running"], [], sessions);
    expect(invoke.mock.calls).toEqual([
      ["note_layout_close", { workspaceIds: ["all"], tabs: { workspace: sessions } }],
    ]);
    release();
    await cleanup;
    expect(invoke).toHaveBeenLastCalledWith("remove_workspace_scrollback", {
      workspaceId: "all", sessionIds: ["running"],
    });
  });

  it("carries the close-time configuration only to the backup command", async () => {
    const snapshot = { id: "work", name: "Latest", grid_template_id: "1x1", created_at: 1, panes: [] };
    await removeWorkspaceScrollback("work", ["session"], undefined, ["session"], snapshot);
    expect(invoke.mock.calls).toEqual([
      ["note_layout_close", { workspaceIds: ["work"], tabs: { workspace: ["session"] }, snapshot: [snapshot] }],
      ["remove_workspace_scrollback", { workspaceId: "work", sessionIds: ["session"] }],
    ]);
  });

  it("distinguishes a window's remaining tabs from the sessions in an explicit workspace close", async () => {
    await noteLayoutClose(["one", "two"], { window: ["t1", "t2"] });
    await removeWorkspaceScrollback("three", ["s3"]);
    expect(invoke.mock.calls).toEqual([
      ["note_layout_close", { workspaceIds: ["one", "two"], tabs: { window: ["t1", "t2"] } }],
      ["note_layout_close", { workspaceIds: ["three"], tabs: { workspace: ["s3"] } }],
      ["remove_workspace_scrollback", { workspaceId: "three", sessionIds: ["s3"] }],
    ]);
  });

  it("reads the offer and the settings list by ID with separate scopes", async () => {
    const summary = { id: "2-9", timestampMs: 10, tabCount: 24, workspaceNames: ["Workspace"] };
    invoke.mockResolvedValueOnce({ startup: summary, backups: [summary] });
    const { startup, backups } = await listLayoutBackups();
    expect(startup).toEqual(summary);
    await readLayoutBackup(startup!.id, true);
    await readLayoutBackup(backups[0].id);
    expect(invoke.mock.calls).toEqual([
      ["list_layout_backups"],
      ["read_layout_backup", { id: "2-9", startup: true }],
      ["read_layout_backup", { id: "2-9", startup: false }],
    ]);
  });
});
