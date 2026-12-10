import { afterEach, expect, it, vi } from "vitest";
import { publishSavepoint, finalizeSavepoint, joinSavepointFull, joinSavepointSummary } from "../../src/lib/ipc";

const transport = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: transport.invoke }));
vi.mock("../../src/lib/windowContext", () => ({ windowLabel: () => "fixture-window" }));
afterEach(() => transport.invoke.mockClear());

it.each([publishSavepoint, finalizeSavepoint])("keeps Hybrid identity in both save commands without a native Claude alias", async save => {
  await save({ cwd: "C:/fixture", agentKind: "claude-codex", agentSessionId: "11111111-1111-4111-8111-111111111111" });
  expect(transport.invoke).toHaveBeenCalledTimes(1);
  expect(transport.invoke.mock.calls[0][1]).toMatchObject({ agentKind: "claude-codex", agentSessionId: "11111111-1111-4111-8111-111111111111", claudeSessionId: null });
});

it.each([joinSavepointSummary, joinSavepointFull])("checks external model and effort before any transcript import", async join => {
  const profile = { collab: { codex: { models: ["gpt-6-luna"], effort: "ultra" } } };
  transport.invoke.mockImplementation(async command => command === "inspect_savepoint_launch_profile" ? profile : { launch_profile: profile });
  await expect(join("fixture")).rejects.toThrow(/effort|model/);
  expect(transport.invoke.mock.calls.map(call => call[0])).toEqual([join === joinSavepointSummary ? "join_savepoint_summary" : "inspect_savepoint_launch_profile"]);
});

it("binds the full join to the profile that passed the catalog check", async () => {
  const profile = { collab: { agy: {} } };
  transport.invoke.mockImplementation(async command => {
    if (command === "inspect_savepoint_launch_profile") return profile;
    if (command === "join_savepoint_summary") throw new Error("handoff.md is missing");
    return {};
  });
  await joinSavepointFull("fixture");
  expect(transport.invoke.mock.calls.at(-1)).toEqual(["join_savepoint_full", { bundleDir: "fixture", expectedProfile: profile }]);
});
