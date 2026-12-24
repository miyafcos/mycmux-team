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

const MIN_AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1_000;
let currentStatus: UpdateStatusSnapshot = { phase: "idle", message: "", updatedAt: Date.now() };
let currentTask: Promise<UpdateCheckResult> | null = null;
let currentTaskSource: UpdateSource | null = null;
let installTask: Promise<UpdateCheckResult> | null = null;
let availableUpdate: Update | null = null;
let installedUpdate: RestartPending | null = null;
let lastAutoCheckAt: number | null = null;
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
  try {
    const profile = await invoke<string | null>("get_test_profile");
    if (import.meta.env.VITE_E2E === "1" && trialUpdateFixture(profile)) return hasWindowRole();
    return profile === null && hasWindowRole();
  } catch {
    return false;
  }
}

function releaseUpdate(update: Update | null): void {
  if (update) void update.close().catch(() => {});
}

async function readInstalledUpdate(): Promise<RestartPending | null> {
  installedUpdate ??= await invoke<RestartPending | null>("update_restart_pending");
  return installedUpdate;
}

async function executeAvailabilityCheck(source: UpdateSource): Promise<UpdateCheckResult> {
  const automatic = source !== "manual";
  if (automatic && import.meta.env.DEV) return skipped(source, updateStrings.developmentSkipped);
  if (!await canUseUpdater()) return skipped(source, updateStrings.unavailable);
  const now = Date.now();
  const throttled = source === "online" || source === "resume";
  if (throttled && lastAutoCheckAt !== null && now - lastAutoCheckAt < MIN_AUTO_CHECK_INTERVAL_MS) {
    return skipped(source, updateStrings.recentlyChecked);
  }
  const previousAutoCheckAt = lastAutoCheckAt;
  if (automatic) lastAutoCheckAt = now;
  setStatus({ phase: "checking", source, message: updateStrings.checking });

  try {
    const pending = await readInstalledUpdate();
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
    const update = await check();
    if (!hasWindowRole()) {
      releaseUpdate(update);
      return skipped(source, updateStrings.unavailable);
    }
    releaseUpdate(availableUpdate);
    availableUpdate = update;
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
    if (automatic) lastAutoCheckAt = previousAutoCheckAt;
    console.warn("[updater] Update check failed");
    // Automatic failures leave display data untouched and retry on schedule.
    setStatus({ phase: "error", source, message: updateStrings.checkError, error });
    return { phase: "error", updateInstalled: false, error };
  }
}

export async function checkForUpdateAvailability(options: RunUpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  const source = options.source ?? "manual";
  if (installTask) return await installTask;
  if (source === "manual" && currentTask && currentTaskSource !== "manual") {
    // Manual checks always make their own unthrottled request after automatic work.
    if (currentStatus.phase === "checking") options.onStatus?.(currentStatus);
    await currentTask;
    if (installTask) return await installTask;
  }
  const listener = options.onStatus;
  if (listener) statusListeners.add(listener);
  try {
    if (!currentTask) {
      currentTaskSource = source;
      currentTask = executeAvailabilityCheck(source).finally(() => {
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
}

// Only the window that owns an edit knows its identity. The leader gets a
// single answer for this click, never the paths or contents of other windows.
async function checkUpdateDrafts(approvedAttempt?: number): Promise<UpdateDraftCheck> {
  const request = approvedAttempt === undefined ? { kind: "checkDrafts" } : { kind: "prepareRestart", approvedAttempt };
  const check = await invoke<UpdateDraftCheck>("update_restart_pending", { request });
  if (!check || !Number.isSafeInteger(check.attempt) || check.attempt <= 0 || typeof check.dirty !== "boolean") {
    throw new Error("update_drafts_unconfirmed");
  }
  return check;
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
    if (!await canUseUpdater()) return skipped("manual", updateStrings.unavailable);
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
      const requestedAt = Date.now();
      const restart = await checkUpdateDrafts(approvedAttempt);
      try {
        if (!hasWindowRole()) return lostRole();
        if (restart.dirty) throw new Error("update_drafts_changed");
        // Discard a stalled IPC reply before the native orphan timeout (30s).
        if (Date.now() - requestedAt >= 15_000) throw new Error("update_drafts_unconfirmed");
        useUpdateAvailabilityStore.setState({ state: "restarting", version,
          currentVersion: installedUpdate.currentVersion, message: "" });
        setStatus({ phase: "ready", source: "manual", version, message: updateStrings.restarting(version) });
        await relaunch();
        return { phase: "ready", updateInstalled: true, version };
      } finally {
        await invoke<void>("update_restart_pending", {
          request: { kind: "releaseRestart", attempt: restart.attempt },
        }).catch(() => {});
      }
    } catch (error) {
      const updateInstalled = installedUpdate !== null;
      console.warn(updateInstalled ? "[updater] Update restart failed" : "[updater] Update installation failed");
      let message = updateInstalled ? updateStrings.restartPending(version) : updateStrings.installError;
      const reason = error instanceof Error ? error.message : error;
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
