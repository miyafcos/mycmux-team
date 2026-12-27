// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke,
}));

import { sessionOpenCheck } from "../../src/lib/ipc";

it("asks the backend to verify only the selected identity and original folder", async () => {
  const row = {
    kind: "codex" as const, id: "019bc371-82cf-7d82-ad0b-96d026aaca73", cwd: "/work",
    preview: "private text", transcript_path: "/ignored/file.jsonl.zst",
  };
  const ready = { status: "ready", kind: row.kind, id: row.id, cwd: row.cwd, account_id: null };
  invoke.mockResolvedValueOnce(ready);
  expect(await sessionOpenCheck(row)).toEqual(ready);
  expect(invoke).toHaveBeenLastCalledWith("session_open_check", {
    kind: row.kind, id: row.id, cwd: row.cwd, accountId: null,
  });
});

it("does not silently replace an account or retry with a different folder", async () => {
  invoke.mockClear();
  const missing = { status: "missing_folder", message: "元のフォルダがありません" };
  invoke.mockResolvedValueOnce(missing);
  expect(await sessionOpenCheck({ kind: "grok", id: "selected", cwd: "/gone", account_id: "other" }))
    .toEqual(missing);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("session_open_check", {
    kind: "grok", id: "selected", cwd: "/gone", accountId: "other",
  });
});

it("sends just the Codex record path with the identity when the list supplies it", async () => {
  const id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
  const source_path = "/chosen/sessions/rollout-" + id + ".jsonl.zst";
  const row = { kind: "codex" as const, id, cwd: "/work", source_path, preview: "private text" };
  const ready = { status: "ready", kind: row.kind, id, cwd: row.cwd, account_id: null, codex_source: source_path };
  invoke.mockResolvedValueOnce(ready);
  expect(await sessionOpenCheck(row)).toEqual(ready);
  expect(invoke).toHaveBeenLastCalledWith("session_open_check", {
    kind: row.kind, id, cwd: row.cwd, accountId: null, sourcePath: source_path,
  });
});
