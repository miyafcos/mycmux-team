import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { LAUNCHABLE_AGENTS } from "../lib/agentCatalog";
import { hasUnresolvedAgentServices, type AgentServiceDetection } from "../lib/agentServiceVisibility";
import { isMacPlatform } from "../lib/keybindings";
import { isMainWindow } from "../lib/windowContext";
import { useSettingsStore } from "./settingsStore";

interface DetectionState {
  detection: AgentServiceDetection;
  pathSearch: "idle" | "searching" | "slow";
  refresh: (options?: { initializeDefaults?: boolean; path?: "check" | "retry" }) => Promise<void>;
}
let pending: { promise: Promise<void>; generation: number; initializeDefaults: boolean } | null = null;
let pathProbe: Promise<void> | null = null;
let viewRequestedPath = false;
let startupRequested = false;
let pathReadyGeneration = 0;
type DetectionReply = { status: "waiting-for-path" } | { status: "success"; installed: Record<string, boolean>; collab?: Record<string, boolean> };

export const useAgentServiceDetectionStore = create<DetectionState>((set, get) => ({
  detection: { status: "idle" },
  pathSearch: "idle",
  refresh: (options) => {
    if (options?.path && isMacPlatform()) {
      const retry = options.path === "retry";
      if (pathProbe && (!retry || get().pathSearch !== "slow")) return pathProbe;
      viewRequestedPath = true;
      // The shell is shared in Rust. Only the latest request may publish a result.
      const timer = setTimeout(() => {
        if (pathProbe === probe) set({ pathSearch: "slow" });
      }, 8_000);
      // A startup file probe must finish before the view can supply a PATH.
      const probe: Promise<void> = Promise.resolve(pending?.promise).then(async () => {
        const ready = await invoke<boolean>("ensure_agent_service_path", { retry });
        if (pathProbe !== probe) return;
        if (!ready) {
          set(state => ({ detection: { ...state.detection, status: "failed" } }));
          return;
        }
        // A concurrent file probe may still have read the old PATH.
        if (pending) await pending.promise;
        if (pathProbe === probe) await get().refresh();
      }).catch(() => {
        if (pathProbe === probe) set(state => ({ detection: { ...state.detection, status: "failed" } }));
      }).finally(() => {
        clearTimeout(timer);
        if (pathProbe === probe) {
          pathProbe = null;
          set({ pathSearch: "idle" });
        }
      });
      pathProbe = probe;
      set({ pathSearch: "searching" });
      return probe;
    }
    const shouldInit = options?.initializeDefaults === true;
    if (pending) {
      if (shouldInit) pending.initializeDefaults = true;
      return pending.promise;
    }
    set((state) => ({
      detection: state.detection.installed
        ? { ...state.detection, status: "detecting" }
        : { status: "detecting" },
    }));
    const job = {
      generation: pathReadyGeneration,
      initializeDefaults: shouldInit,
      promise: Promise.resolve().then(() => invoke<DetectionReply>("detect_agent_services")).then((reply) => {
        if (reply?.status === "waiting-for-path") {
          set((state) => ({
            detection: state.detection.installed
              ? { ...state.detection, status: "waiting-for-path" }
              : { status: "waiting-for-path" },
          }));
          return;
        }
        if (reply?.status !== "success" || !LAUNCHABLE_AGENTS.every(({ target }) => typeof reply.installed?.[target] === "boolean")) {
          throw new Error("incomplete agent service detection");
        }
        const detection = { status: "success" as const, installed: reply.installed, ...(reply.collab ? { collab: reply.collab } : {}) };
        // Read the settings on completion: an operator may have toggled a row
        // while the file probe was pending. View-only settings refreshes update
        // display status without freezing sparse persisted defaults.
        if (job.initializeDefaults) {
          useSettingsStore.getState().initializeDetectedAgentServices(detection);
        }
        set({ detection });
      }).catch(() => {
        set((state) => ({
          detection: state.detection.installed
            ? { ...state.detection, status: "failed" }
            : { status: "failed" },
        }));
      }).finally(() => { pending = null; }),
    };
    pending = job;
    return job.promise;
  },
}));

export function detectAgentServicesOnStartup(): Promise<void> | undefined {
  if (startupRequested || !isMainWindow()) return;
  // A view can open before the startup listener is attached. Only a pane
  // can authorize persisting the PATH-dependent defaults in that case.
  if (viewRequestedPath && pathReadyGeneration === 0) return;
  startupRequested = true;
  if (hasUnresolvedAgentServices(useSettingsStore.getState().agentServiceVisibility)) {
    const generation = pending?.generation ?? pathReadyGeneration;
    return useAgentServiceDetectionStore.getState().refresh({ initializeDefaults: true }).then(() => {
      if (useAgentServiceDetectionStore.getState().detection.status === "waiting-for-path") {
        startupRequested = false;
        // A shared probe retains its generation even if this caller starts after readiness.
        if (generation !== pathReadyGeneration) return detectAgentServicesOnStartup();
      }
    });
  }
}

/** Subscribe before probing so readiness cannot be lost between those two steps. */
export function startAgentServiceDetectionOnStartup(): () => void {
  if (!isMainWindow()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen("agent-service-path-ready", () => {
    pathReadyGeneration++;
    void detectAgentServicesOnStartup();
  }).then((remove) => {
    if (disposed) { remove(); return; }
    unlisten = remove;
    void detectAgentServicesOnStartup();
  }).catch(() => { if (!disposed) void detectAgentServicesOnStartup(); });
  return () => { disposed = true; unlisten?.(); };
}
