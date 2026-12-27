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
const message = "Codex の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。";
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
  expect(useUpdateAvailabilityStore.getState().message).toBe(
    "v1.1.0 を入れました。Codex の会話が止まったことを確認できないため、まだ起動し直していません。mycmux を終了して開き直すと、新しい版になります。");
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

it.each([
  ["trial_account_switching_gemini", "Gemini のアカウントを切り替えています。終わるまで待ってください。"],
  // Review F-05: the busy words name the restart and the window close too (were 更新・終了・タブを閉じる).
  ["trial_lifecycle_busy", "会話の表示で、更新・終了・再起動・タブやウィンドウを閉じる処理のどれかが進んでいます。終わってから、もう一度お試しください。"],
  // Review F-04: the same words reach the update and the restart, so "切り替えを" became "操作を".
  ["trial_store_unavailable", "会話の表示の記録を読み取れないため、中止しました。mycmux を起動し直すまで、この状態が続きます。"],
  // Review F-06: returned before the switch starts, so a hold (were 処理できませんでした / failed).
  ["trial_store_unconfirmed", "会話の表示の記録を保存できたか確認できません。少し待ってから、もう一度お試しください。直らないときは、書きかけの文をほかの場所に写してから、mycmux を終了して起動し直してください。"],
  ["trial_lifecycle_cancelled", "Codex を止めなかったため、中止しました。"],
  ["trial_lifecycle_confirmation_expired", "確認の画面を開いてから時間がたったため、中止しました。もう一度お試しください。"],
  ["trial_lifecycle_changed", "確認の間に会話の表示が変わったため、中止しました。もう一度お試しください。"],
  ["trial_conversation_stop_unconfirmed_gemini", "Gemini の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。"],
  ["trial_conversation_stop_unconfirmed_claude", "Claude の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。"],
])("C3g explains the conversation view's hold %s in the manual switch and rejects it in the API", async (code, text) => {
  mocks.switchCliAccount.mockRejectedValue(code);
  const { useCliAccountStore } = await import("../../src/stores/cliAccountStore");
  await expect(useCliAccountStore.getState().switchTo("claude", "claude-fixture")).resolves.toBeNull();
  expect(useCliAccountStore.getState().operationError).toBe(text);
  const { switchAccountForApi } = await import("../../src/lib/accountSwitchApi");
  const result = await switchAccountForApi({ provider: "claude", profileId: "claude-fixture" }, Date.now() + 1000);
  expect(result).toMatchObject({ status: "rejected", applied: false, error_code: code });
  expect(mocks.pushToast).not.toHaveBeenCalled();
});

it("C3g names the agent whose child held the update, and tells the codes apart whole", async () => {
  // DESIGN-C3 §3.2: the other agents' codes extend Codex's, so a prefix match would take them for Codex.
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "update_restart_pending") return null;
    if (args?.request?.kind === "checkDrafts") return { attempt: 1, dirty: false };
    if (args?.request?.kind === "install") throw "trial_conversation_stop_unconfirmed_grok";
    return null;
  });
  const { runUpdateCheck, installAvailableUpdate } = await import("../../src/lib/forcedAutoUpdater");
  const { useUpdateAvailabilityStore } = await import("../../src/stores/updateAvailabilityStore");
  await runUpdateCheck();
  await installAvailableUpdate();
  expect(useUpdateAvailabilityStore.getState().message).toBe("Grok の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。");
  const { isTrialStopUnconfirmed, trialStopUnconfirmedMessageFor, TRIAL_SWITCH_HOLDS } = await import("../../src/lib/agentWireLifecycle");
  expect(trialStopUnconfirmedMessageFor(blocked)).toBe(message);
  expect(isTrialStopUnconfirmed("trial_conversation_stop_unconfirmed_other")).toBe(false);
  expect(isTrialStopUnconfirmed(`${blocked} `)).toBe(false);
  for (const agent of ["gemini", "grok", "claude"]) expect(TRIAL_SWITCH_HOLDS.has(`${blocked}_${agent}`)).toBe(true);
});

it.each([
  ["trial_account_switching_claude", "Claude のアカウントを切り替えています。終わるまで待ってください。"],
  ["trial_lifecycle_busy", "会話の表示で、更新・終了・再起動・タブやウィンドウを閉じる処理のどれかが進んでいます。終わってから、もう一度お試しください。"],
  ["trial_store_unconfirmed", "会話の表示の記録を保存できたか確認できません。少し待ってから、もう一度お試しください。直らないときは、書きかけの文をほかの場所に写してから、mycmux を終了して起動し直してください。"],
])("C3g review F-04: an update held by %s is told why", async (code, text) => {
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command !== "update_restart_pending") return null;
    if (args?.request?.kind === "checkDrafts") return { attempt: 1, dirty: false };
    if (args?.request?.kind === "install") throw code;
    return null;
  });
  const { runUpdateCheck, installAvailableUpdate } = await import("../../src/lib/forcedAutoUpdater");
  const { useUpdateAvailabilityStore } = await import("../../src/stores/updateAvailabilityStore");
  await runUpdateCheck();
  expect(await installAvailableUpdate()).toMatchObject({ phase: "error", error: code, updateInstalled: false });
  expect(useUpdateAvailabilityStore.getState().message).toBe(text);
});

it("lets a failed save be retried in this boot", async () => {
  const { trialHoldMessage, TRIAL_LASTING_HOLDS, TRIAL_SWITCH_HOLDS } = await import("../../src/lib/agentWireLifecycle");
  expect(trialHoldMessage("trial_store_save_failed")).toBe("保存できませんでした。もう一度お試しください。");
  expect(TRIAL_SWITCH_HOLDS.has("trial_store_save_failed")).toBe(true);
  expect(TRIAL_LASTING_HOLDS.has("trial_store_save_failed")).toBe(false);
});

it("C3g review F-04: the words of a hold are found by the whole code, and an unknown code has none", async () => {
  const { trialHoldMessage, trialHoldReason, TRIAL_SWITCH_HOLDS } = await import("../../src/lib/agentWireLifecycle");
  for (const code of TRIAL_SWITCH_HOLDS) {
    expect(trialHoldMessage(code), code).toBeTypeOf("string");
    // The clause a sentence about an installed update or the automatic switch starts with.
    expect(trialHoldReason(code), code).toMatch(/ため$/);
  }
  expect(trialHoldReason("update_install_failed")).toBeUndefined();
  expect(trialHoldMessage("trial_lifecycle_busy ")).toBeUndefined();
  expect(trialHoldMessage("update_install_failed")).toBeUndefined();
  expect(trialHoldMessage(undefined)).toBeUndefined();
  expect(trialHoldMessage("trial_conversation_sending")).toBeUndefined();
});

it("C3g review F-12: the manual switch tells its caller only of a hold of the conversation view", async () => {
  mocks.switchCliAccount.mockReset();
  mocks.switchCliAccount.mockRejectedValueOnce("trial_account_switching_codex")
    .mockRejectedValueOnce("cli_account.error.restore_failed");
  const { useCliAccountStore } = await import("../../src/stores/cliAccountStore");
  const held: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(useCliAccountStore.getState().switchTo("claude", "claude-fixture", undefined, code => held.push(code)))
      .resolves.toBeNull();
  }
  expect(held).toEqual(["trial_account_switching_codex"]);
});
