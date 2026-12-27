import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { updateStrings } from "../components/layout/updateStrings";
import { useUpdateAvailabilityStore } from "../stores/updateAvailabilityStore";
import { confirm } from "./appConfirmation";
import { hasWindowRole } from "./windowContext";
import { trialHoldMessage, trialHoldReason } from "./agentWireLifecycle";
import { agentWireTrialBoot, trialUpdateFixture } from "./agentWireProduct";

export type UpdatePhase = "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "error" | "skipped";
export type UpdateSource = "manual" | "startup" | "interval" | "resume" | "online";

export interface UpdateStatusSnapshot {
  phase: UpdatePhase;
  message: string;
  source?: UpdateSource;
  version?: string;
  error?: unknown;
  updatedAt: number;
}

export interface UpdateCheckResult {
  phase: UpdatePhase;
  updateInstalled: boolean;
  version?: string;
  error?: unknown;
  skipped?: boolean;
}

interface RunUpdateCheckOptions {
  source?: UpdateSource;
  onStatus?: (status: UpdateStatusSnapshot) => void;
}

interface RestartPending {
  version: string;
  currentVersion: string;
}

export const UPDATE_CHECK_TIMEOUT_MS = 30_000;
export const UPDATE_RETRY_MS = 5 * 60_000;
const checkTimeout = new Error("Update check timed out");
let currentStatus: UpdateStatusSnapshot = { phase: "idle", message: "", updatedAt: Date.now() };
let currentTask: Promise<UpdateCheckResult> | null = null;
let currentTaskSource: UpdateSource | null = null;
let installTask: Promise<UpdateCheckResult> | null = null;
let availableUpdate: Update | null = null;
let installedUpdate: RestartPending | null = null;
let lastCheck: { at: number; failed: boolean } | null = null;
const statusListeners = new Set<(status: UpdateStatusSnapshot) => void>();

function setStatus(status: Omit<UpdateStatusSnapshot, "updatedAt">): void {
  currentStatus = { ...status, updatedAt: Date.now() };
  for (const listener of statusListeners) listener(currentStatus);
}

function skipped(source: UpdateSource, message: string): UpdateCheckResult {
  setStatus({ phase: "skipped", source, message });
  return { phase: "skipped", updateInstalled: false, skipped: true };
}

async function canUseUpdater(): Promise<boolean> {
  if (!hasWindowRole()) return false;
  const profile = await invoke<string | null>("get_test_profile");
  if (import.meta.env.VITE_E2E === "1" && trialUpdateFixture(profile)) return hasWindowRole();
  return profile === null && hasWindowRole();
}

function releaseUpdate(update: Update | null): void {
  if (update) void update.close().catch(() => {});
}

async function readInstalledUpdate(deadline?: Promise<never>): Promise<RestartPending | null> {
  if (!installedUpdate) {
    const pending = invoke<RestartPending | null>("update_restart_pending");
    installedUpdate = await (deadline ? Promise.race([pending, deadline]) : pending);
  }
  return installedUpdate;
}

async function executeAvailabilityCheck(source: UpdateSource, budgetMs: number): Promise<UpdateCheckResult> {
  if (source !== "manual" && import.meta.env.DEV) return skipped(source, updateStrings.developmentSkipped);

  // Bound the IPC calls as well as the network request. A late plugin handle still needs closing.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(checkTimeout);
    }, budgetMs);
  });
  try {
    const throttle = source === "resume" || (source === "online" && !lastCheck?.failed);
    if (throttle && lastCheck && Date.now() - lastCheck.at <= UPDATE_RETRY_MS) {
      return skipped(source, updateStrings.recentlyChecked);
    }
    if (!await Promise.race([canUseUpdater(), deadline])) return skipped(source, updateStrings.unavailable);
    setStatus({ phase: "checking", source, message: updateStrings.checking });
    const pending = await readInstalledUpdate(deadline);
    if (!hasWindowRole()) return skipped(source, updateStrings.unavailable);
    if (pending) {
      const { version, currentVersion } = pending;
      const message = updateStrings.restartPending(version);
      releaseUpdate(availableUpdate);
      availableUpdate = null;
      useUpdateAvailabilityStore.setState({ state: "error", version, currentVersion, message });
      setStatus({ phase: "ready", source, version, message });
      return { phase: "ready", updateInstalled: true, version };
    }
    if (import.meta.env.VITE_E2E === "1") {
      const fixtureVersion = agentWireTrialBoot()?.fixtureUpdateVersion;
      if (fixtureVersion) {
        releaseUpdate(availableUpdate);
        availableUpdate = null;
        useUpdateAvailabilityStore.setState({
          state: "available", version: fixtureVersion, currentVersion: "", message: "",
        });
        setStatus({ phase: "available", source, version: fixtureVersion, message: "" });
        return { phase: "available", updateInstalled: false, version: fixtureVersion };
      }
    }
    const update = await Promise.race([
      check({ timeout: UPDATE_CHECK_TIMEOUT_MS }).then((handle) => {
        if (expired) releaseUpdate(handle);
        return handle;
      }),
      deadline,
    ]);
    if (!hasWindowRole()) {
      releaseUpdate(update);
      return skipped(source, updateStrings.unavailable);
    }
    releaseUpdate(availableUpdate);
    availableUpdate = update;
    lastCheck = { at: Date.now(), failed: false };
    if (!update) {
      useUpdateAvailabilityStore.setState({ state: "none", version: "", currentVersion: "", message: "" });
      setStatus({ phase: "latest", source, message: updateStrings.latest });
      return { phase: "latest", updateInstalled: false };
    }
    const version = String(update.version);
    useUpdateAvailabilityStore.setState({
      state: "available", version, currentVersion: String(update.currentVersion), message: "",
    });
    setStatus({ phase: "available", source, version, message: "" });
    return { phase: "available", updateInstalled: false, version };
  } catch (error) {
    if (!hasWindowRole()) return skipped(source, updateStrings.unavailable);
    lastCheck = { at: Date.now(), failed: true };
    console.warn("[updater] Update check failed");
    setStatus({ phase: "error", source, message: updateStrings.checkError, error });
    return { phase: "error", updateInstalled: false, error };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdateAvailability(options: RunUpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  const source = options.source ?? "manual";
  let budgetMs = UPDATE_CHECK_TIMEOUT_MS;
  if (!installTask && source === "manual" && currentTask && currentTaskSource !== "manual") {
    // Waiting for automatic discovery counts towards the same manual deadline.
    const started = performance.now();
    if (currentStatus.phase === "checking") options.onStatus?.(currentStatus);
    const result = await currentTask;
    if (result.error === checkTimeout) {
      options.onStatus?.(currentStatus);
      return result;
    }
    budgetMs = Math.max(0, budgetMs - (performance.now() - started));
  }
  if (installTask) {
    if (source !== "manual") return installTask;
    // A manual check can stop waiting without cancelling a separate install or its confirmation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<UpdateCheckResult>((resolve) => {
      timer = setTimeout(() => resolve({ phase: "error", updateInstalled: false, error: checkTimeout }), budgetMs);
    });
    try {
      const result = await Promise.race([installTask, timeout]);
      if (result.error === checkTimeout) {
        options.onStatus?.({ source, phase: "error", updatedAt: Date.now(), message: updateStrings.checkError });
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  const listener = options.onStatus;
  if (listener) statusListeners.add(listener);
  try {
    if (!currentTask) {
      currentTaskSource = source;
      currentTask = executeAvailabilityCheck(source, budgetMs).finally(() => {
        currentTask = null;
        currentTaskSource = null;
      });
    } else if (listener && currentStatus.phase === "checking") {
      listener(currentStatus);
    }
    return await currentTask;
  } finally {
    if (listener) statusListeners.delete(listener);
  }
}

// Keep the existing settings entry point, now limited to discovery.
export function runUpdateCheck(options: RunUpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  return checkForUpdateAvailability(options);
}

interface UpdateDraftCheck {
  attempt: number;
  dirty: boolean;
  heldAt?: number;
}

// Only the window that owns an edit knows its identity. The leader gets a
// single answer for this click, never the paths or contents of other windows.
async function checkUpdateDrafts(approvedAttempt?: number | "recovery"): Promise<UpdateDraftCheck> {
  const request = approvedAttempt === "recovery" ? { kind: "prepareRecoveryRestart" }
    : approvedAttempt === undefined ? { kind: "checkDrafts" } : { kind: "prepareRestart", approvedAttempt };
  const check = await invoke<UpdateDraftCheck>("update_restart_pending", { request });
  if (!check || !Number.isSafeInteger(check.attempt) || check.attempt <= 0 || typeof check.dirty !== "boolean") {
    throw new Error("update_drafts_unconfirmed");
  }
  return check;
}

export async function withRestartHold<T>(approvedAttempt: number | "recovery", restart: () => Promise<T>): Promise<T> {
  const requestedAt = Date.now();
  const hold = await checkUpdateDrafts(approvedAttempt);
  try {
    if (hold.dirty) throw new Error("update_drafts_changed");
    // The 30s orphan timeout starts after any save dialog. Discard stale IPC replies early.
    const heldAt = hold.heldAt ?? requestedAt;
    if (!Number.isSafeInteger(heldAt) || Date.now() - heldAt >= 15_000) throw new Error("update_drafts_unconfirmed");
    return await restart();
  } finally {
    await invoke<void>("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: hold.attempt },
    }).catch(() => {});
  }
}

async function approveUpdateDrafts(restartOnly: boolean): Promise<number | null> {
  const { attempt, dirty } = await checkUpdateDrafts();
  if (!hasWindowRole()) return null;
  if (dirty && !await confirm(updateStrings.discardQuestion(restartOnly), {
    title: "資料の編集", kind: "warning", cancelLabel: "戻って保存する",
    okLabel: restartOnly ? "破棄して再起動" : "破棄して更新",
  })) return null;
  return attempt;
}

export async function installAvailableUpdate(): Promise<UpdateCheckResult> {
  if (installTask) return await installTask;
  installTask = (async (): Promise<UpdateCheckResult> => {
    // An overlapping discovery must finish before its retained handle is used.
    await currentTask;
    if (!await canUseUpdater().catch(() => false)) return skipped("manual", updateStrings.unavailable);
    let version = useUpdateAvailabilityStore.getState().version;
    try {
      const pending = await readInstalledUpdate();
      if (!hasWindowRole()) return skipped("manual", updateStrings.unavailable);
      if (pending) version = pending.version;
      else {
        let fixtureVersion: string | undefined;
        if (import.meta.env.VITE_E2E === "1") fixtureVersion = agentWireTrialBoot()?.fixtureUpdateVersion;
        if (import.meta.env.VITE_E2E === "1" && fixtureVersion) version = fixtureVersion;
        else {
          if (!availableUpdate) return skipped("manual", updateStrings.unavailable);
          version = String(availableUpdate.version);
        }
      }
      const approvedAttempt = await approveUpdateDrafts(!!pending);
      if (approvedAttempt === null || !hasWindowRole()) {
        return { phase: "skipped", skipped: true, updateInstalled: !!pending, version };
      }
      if (!pending) {
        useUpdateAvailabilityStore.setState({ state: "installing", message: "" });
        setStatus({ phase: "downloading", source: "manual", version, message: updateStrings.downloading(version) });
        installedUpdate = await invoke<RestartPending>("update_restart_pending", {
          request: { kind: "install", version, approvedAttempt },
        });
      }
      if (!installedUpdate) throw new Error("update_install_failed");
      version = installedUpdate.version;
      const lostRole = (): UpdateCheckResult => {
        useUpdateAvailabilityStore.setState({ state: "error", version, message: updateStrings.restartPending(version) });
        return { ...skipped("manual", updateStrings.unavailable), updateInstalled: true, version };
      };
      if (!hasWindowRole()) return lostRole();
      // The native install can return without restarting. A retry or a new
      // leader must also obtain a fresh hold before calling the process plugin.
      const { currentVersion } = installedUpdate;
      return await withRestartHold(approvedAttempt, async (): Promise<UpdateCheckResult> => {
        if (!hasWindowRole()) return lostRole();
        useUpdateAvailabilityStore.setState({ state: "restarting", version, currentVersion, message: "" });
        setStatus({ phase: "ready", source: "manual", version, message: updateStrings.restarting(version) });
        await relaunch();
        return { phase: "ready", updateInstalled: true, version };
      });
    } catch (error) {
      const updateInstalled = installedUpdate !== null;
      const reason = error instanceof Error ? error.message : error;
      if (updateInstalled && reason === "update_save_cancelled") {
        const message = updateStrings.restartPending(version);
        useUpdateAvailabilityStore.setState({ state: "error", version, message });
        setStatus({ phase: "ready", source: "manual", version, message });
        return { phase: "skipped", skipped: true, updateInstalled: true, version };
      }
      if (reason === "update_save_cancelled") {
        useUpdateAvailabilityStore.setState({ state: "available", version, message: "" });
        setStatus({ phase: "available", source: "manual", version, message: "" });
        return { phase: "skipped", skipped: true, updateInstalled: false, version };
      }
      console.warn(updateInstalled ? "[updater] Update restart failed" : "[updater] Update installation failed");
      let message = updateInstalled ? updateStrings.restartPending(version) : updateStrings.installError;
      if (reason === "update_drafts_unconfirmed" || reason === "update_drafts_changed") {
        const notice = reason === "update_drafts_changed"
          ? updateStrings.draftsChanged(updateInstalled) : updateStrings.draftsUnconfirmed;
        message = updateInstalled ? `v${version} の更新は完了しました。${notice}` : notice;
      } else {
        const held = trialHoldMessage(reason);
        if (held) {
          message = updateInstalled
            ? `v${version} を入れました。${trialHoldReason(String(reason))}、まだ起動し直していません。mycmux を終了して開き直すと、新しい版になります。`
            : held;
        }
      }
      useUpdateAvailabilityStore.setState({ state: "error", message });
      setStatus({ phase: "error", source: "manual", version, message, error });
      return { phase: "error", updateInstalled, version, error };
    }
  })().finally(() => { installTask = null; });
  return await installTask;
}
