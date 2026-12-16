// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  check: vi.fn(),
  invoke: vi.fn(),
  relaunch: vi.fn(),
  listCliAccounts: vi.fn(),
  switchCliAccount: vi.fn(),
  usageFetch: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../src/lib/ipc", () => ({
  listCliAccounts: mocks.listCliAccounts,
  switchCliAccount: mocks.switchCliAccount,
}));
vi.mock("../../src/stores/usageStore", () => ({
  useUsageStore: { getState: () => ({ fetch: mocks.usageFetch }) },
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) },
}));

const blocked = "trial_conversation_stop_unconfirmed";
const message = "試用中の Codex の停止を確認できないため、操作を保留しました。";
const selected = { version: "1.1.0", currentVersion: "1.0.0" };

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  (await import("../../src/lib/windowContext")).setWindowRole(true);
  mocks.check.mockResolvedValue({ ...selected, close: vi.fn(async () => {}) });
  mocks.listCliAccounts.mockResolvedValue({
    profiles: [], live: [], active: { claude: null, codex: null, grok: null },
    orphans: [], backup_root: null, generated_at: "",
  });
  mocks.switchCliAccount.mockRejectedValue(blocked);
});

it("explains why an install is held and leaves relaunch untouched", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === "update_restart_pending" && args?.request?.kind === "checkDrafts") return { attempt: 1, dirty: false };
    if (args?.request?.kind === "install") throw blocked;
    return null;
  });
  const { runUpdateCheck, installAvailableUpdate } = await import("../../src/lib/forcedAutoUpdater");
  const { useUpdateAvailabilityStore } = await import("../../src/stores/updateAvailabilityStore");
  await runUpdateCheck();
  expect(await installAvailableUpdate()).toMatchObject({ phase: "error", error: blocked, updateInstalled: false });
  expect(useUpdateAvailabilityStore.getState().message).toBe(message);
  expect(mocks.relaunch).not.toHaveBeenCalled();
});

it("shows the hold while keeping an already applied update pending", async () => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "update_restart_pending") return null;
    const request = args?.request;
    if (request?.kind === "checkDrafts" || request?.kind === "prepareRestart") {
      return { attempt: request.approvedAttempt ? 2 : 1, dirty: false };
    }
    return selected;
  });
  mocks.relaunch.mockRejectedValueOnce(blocked).mockResolvedValueOnce(undefined);
  const { installAvailableUpdate } = await import("../../src/lib/forcedAutoUpdater");
  const { useUpdateAvailabilityStore } = await import("../../src/stores/updateAvailabilityStore");
  expect(await installAvailableUpdate()).toMatchObject({ phase: "error", error: blocked, updateInstalled: true });
  expect(useUpdateAvailabilityStore.getState().message).toBe(`v1.1.0 の更新は完了しました。${message}`);
  expect(await installAvailableUpdate()).toMatchObject({ phase: "ready", updateInstalled: true });
  expect(mocks.invoke.mock.calls.filter(([, args]) => args?.request?.kind === "install")).toEqual([]);
});

it("explains the hold in the manual account switch", async () => {
  const { useCliAccountStore } = await import("../../src/stores/cliAccountStore");
  await expect(useCliAccountStore.getState().switchTo("codex", "codex-fixture")).resolves.toBeNull();
  expect(useCliAccountStore.getState().operationError).toBe(message);
  expect(mocks.pushToast).not.toHaveBeenCalled();
});

it("reports a noninteractive switch as rejected with the same code", async () => {
  const { switchAccountForApi } = await import("../../src/lib/accountSwitchApi");
  const result = await switchAccountForApi({ provider: "codex", profileId: "codex-fixture" }, Date.now() + 1000);
  expect(result).toMatchObject({ status: "rejected", applied: false, error_code: blocked });
  expect(mocks.switchCliAccount).toHaveBeenCalledExactlyOnceWith("codex", "codex-fixture", true);
  expect(mocks.pushToast).not.toHaveBeenCalled();
});
