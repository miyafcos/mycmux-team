import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { updateStrings } from "../components/layout/updateStrings";
import {
  runUpdateCheck, UPDATE_CHECK_TIMEOUT_MS, UPDATE_RETRY_MS, type UpdateSource, type UpdateStatusSnapshot,
} from "./forcedAutoUpdater";
import { announceReleaseNotes, releaseNotes } from "./releaseNotes";
import { hasWindowRole, subscribeWindowRole } from "./windowContext";

const STARTUP_DELAY_MS = 30_000;

type LastCheck = Pick<UpdateStatusSnapshot, "updatedAt" | "phase" | "message">;
export const useLastUpdateCheck = create<{ last: LastCheck | null }>(() => ({ last: null }));

const lastCheckKey = "mycmux.lastUpdateCheck";

function shareLastCheck(last: LastCheck) {
  useLastUpdateCheck.setState({ last });
  try {
    localStorage.setItem(lastCheckKey, JSON.stringify({ ...last, appVersion: releaseNotes?.version }));
  } catch {
    // Keep local status and retries working if storage is unavailable.
  }
}

function readLastCheck() {
  try {
    const last: (LastCheck & { appVersion: string }) | null = JSON.parse(localStorage.getItem(lastCheckKey) ?? "null");
    if (last && releaseNotes && last.appVersion === releaseNotes.version
      && Number.isFinite(last.updatedAt) && typeof last.message === "string"
      && ["error", "available", "latest", "ready"].includes(last.phase)) {
      useLastUpdateCheck.setState({ last });
    }
  } catch {
    // Ignore an unreadable snapshot.
  }
}

export function requestUpdateCheck(source: UpdateSource) {
  return runUpdateCheck({
    source,
    onStatus: ({ phase, message, updatedAt }) => {
      if (phase === "error" || phase === "available" || phase === "latest" || phase === "ready") {
        if (hasWindowRole()) shareLastCheck({ phase, message, updatedAt });
      }
    },
  });
}

export function startAutomaticUpdateChecks(): () => void {
  if (import.meta.env.DEV) return () => {};
  let disposed = false;
  let generation = 0;
  let stopSchedule = () => {};

  const followRole = (retrying = false) => {
    const current = ++generation;
    stopSchedule();
    stopSchedule = () => {};
    readLastCheck();
    if (!hasWindowRole()) return;
    const retryProfile = () => {
      if (disposed || current !== generation || !hasWindowRole()) return;
      generation++;
      stopSchedule();
      shareLastCheck({ phase: "error", updatedAt: Date.now(), message: updateStrings.checkError });
      const timer = setTimeout(() => followRole(true), UPDATE_RETRY_MS);
      stopSchedule = () => clearTimeout(timer);
    };
    const profileTimer = setTimeout(retryProfile, UPDATE_CHECK_TIMEOUT_MS);
    stopSchedule = () => clearTimeout(profileTimer);
    void invoke<string | null>("get_test_profile").then((profile) => {
      clearTimeout(profileTimer);
      if (disposed || current !== generation || !hasWindowRole() || profile !== null) return;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let interval: ReturnType<typeof setInterval> | undefined;
      const discover = (source: UpdateSource) => { void requestUpdateCheck(source); };
      const stopWatching = useLastUpdateCheck.subscribe(({ last }) => {
        clearTimeout(retry);
        retry = undefined;
        if (last?.phase === "error") {
          retry = setTimeout(() => {
            retry = undefined;
            discover("interval");
          }, UPDATE_RETRY_MS);
        }
      });
      const online = () => discover("online");
      const resume = () => { if (document.visibilityState === "visible") discover("resume"); };
      const begin = () => {
        if (retry === undefined) discover("startup");
        // Reserve the full request deadline inside the 15-minute window.
        interval = setInterval(() => {
          if (retry === undefined) discover("interval");
        }, 15 * 60_000 - UPDATE_CHECK_TIMEOUT_MS);
        window.addEventListener("online", online);
        window.addEventListener("focus", resume);
        document.addEventListener("visibilitychange", resume);
      };
      const startup = retrying ? undefined : setTimeout(begin, STARTUP_DELAY_MS);
      if (retrying) begin();
      stopSchedule = () => {
        stopWatching();
        clearTimeout(startup);
        clearTimeout(retry);
        if (interval !== undefined) {
          clearInterval(interval);
          window.removeEventListener("online", online);
          window.removeEventListener("focus", resume);
          document.removeEventListener("visibilitychange", resume);
        }
      };
      announceReleaseNotes();
    }, retryProfile);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === lastCheckKey) readLastCheck();
  };
  window.addEventListener("storage", onStorage);
  const unsubscribe = subscribeWindowRole(followRole);
  followRole();
  return () => {
    disposed = true;
    generation++;
    window.removeEventListener("storage", onStorage);
    unsubscribe();
    stopSchedule();
  };
}
