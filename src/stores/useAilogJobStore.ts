import { create } from "zustand";

import {
  ailogIndexCancel,
  ailogIndexStart,
  ailogIndexStatus,
  ailogSummarizeCancel,
  ailogSummarizeStart,
  ailogSummarizeStatus,
  errorMessage,
  type IndexProgress,
  type IndexStatus,
  type SummarizeProgress,
  type SummarizeStatus,
  type SummaryRangePreset,
} from "../lib/ailog";
import { invalidateAilogCaches, useAilogStore, type JobState } from "./ailogStore";

export { jobBackgroundError, jobDisplayError } from "./ailogStore";

type IndexJobState = JobState<IndexStatus, IndexProgress> & { autoStarted: boolean; full?: boolean };

type AilogJobState = {
  index: IndexJobState;
  summarize: JobState<SummarizeStatus, SummarizeProgress>;
  lastAutoStartedAt: number;
  setIndexEventsAvailable: (available: boolean) => void;
  setSummarizeEventsAvailable: (available: boolean) => void;
  applyIndexProgress: (progress: IndexProgress) => void;
  applySummarizeProgress: (progress: SummarizeProgress) => void;
  refreshIndexStatus: () => Promise<boolean>;
  refreshSummarizeStatus: (preset: SummaryRangePreset) => Promise<boolean>;
  startIndex: (full: boolean, opts?: { silent?: boolean }) => Promise<void>;
  cancelIndex: () => Promise<void>;
  startSummarize: (preset: SummaryRangePreset, force?: boolean) => Promise<void>;
  cancelSummarize: (preset: SummaryRangePreset) => Promise<void>;
  dismissIndexError: () => void;
  dismissSummarizeError: () => void;
};

const emptyJob = { status: null, progress: null, statusError: null, actionError: null, dismissedError: null, eventsAvailable: true };

let summaryStatusRequest = 0;

export const useAilogJobStore = create<AilogJobState>((set, get) => ({
  index: { ...emptyJob, autoStarted: false },
  summarize: { ...emptyJob },
  lastAutoStartedAt: 0,
  setIndexEventsAvailable: (eventsAvailable) => set((state) => ({ index: { ...state.index, eventsAvailable } })),
  setSummarizeEventsAvailable: (eventsAvailable) => set((state) => ({ summarize: { ...state.summarize, eventsAvailable } })),
  dismissIndexError: () => set((state) => ({ index: { ...state.index, dismissedError: state.index.status?.lastError ?? null, actionError: null, statusError: null } })),
  dismissSummarizeError: () => set((state) => ({ summarize: { ...state.summarize, dismissedError: state.summarize.status?.lastError ?? null, actionError: null, statusError: null } })),
  applyIndexProgress: (progress) => {
    set((state) => ({ index: { ...state.index, progress } }));
    if (progress.phase === "done") {
      void get().refreshIndexStatus();
    }
  },
  applySummarizeProgress: (progress) => {
    set((state) => ({ summarize: { ...state.summarize, progress } }));
    // Scheduled work can start and finish while this window has no active poll.
    if (progress.phase === "done" || !get().summarize.status?.running) {
      void get().refreshSummarizeStatus(useAilogStore.getState().summaryPreset);
    }
  },
  refreshIndexStatus: async () => {
    try {
      const status = await ailogIndexStatus();
      const wasRunning = get().index.status?.running ?? false;
      set((state) => ({ index: { ...state.index, status, statusError: null } }));
      if (wasRunning && !status.running) invalidateAilogCaches();
      return wasRunning && !status.running;
    } catch (error) {
      set((state) => ({ index: { ...state.index, statusError: errorMessage(error) } }));
      return false;
    }
  },
  refreshSummarizeStatus: async (preset) => {
    const request = ++summaryStatusRequest;
    try {
      const status = await ailogSummarizeStatus({ preset });
      if (request !== summaryStatusRequest) return false;
      const previous = get().summarize.status;
      set((state) => ({ summarize: { ...state.summarize, status, statusError: null } }));
      if (!status.running && previous && (previous.running || previous.lastFinishedAt !== status.lastFinishedAt)) {
        invalidateAilogCaches();
        const panel = useAilogStore.getState();
        void panel.refreshDetail();
        // Polling refreshes reports only when it observed a running job.
        if (!previous.running) void panel.loadUsage({ force: true });
        return true;
      }
      return false;
    } catch (error) {
      if (request !== summaryStatusRequest) return false;
      set((state) => ({ summarize: { ...state.summarize, statusError: errorMessage(error) } }));
      return false;
    }
  },
  startIndex: async (full, opts) => {
    const silent = opts?.silent === true;
    set((state) => ({
      lastAutoStartedAt: silent ? Date.now() : state.lastAutoStartedAt,
      index: { ...state.index, actionError: null, dismissedError: null, progress: null, autoStarted: silent, full },
    }));
    try {
      const result = await ailogIndexStart(full);
      if (result.alreadyRunning && !silent) set((state) => ({ index: { ...state.index, actionError: "記録を取り込み中です。終わるまでお待ちください。" } }));
      await get().refreshIndexStatus();
    } catch (error) {
      set((state) => ({ index: { ...state.index, actionError: errorMessage(error) } }));
    }
  },
  cancelIndex: async () => {
    try { await ailogIndexCancel(); await get().refreshIndexStatus(); }
    catch (error) { set((state) => ({ index: { ...state.index, actionError: errorMessage(error) } })); }
  },
  startSummarize: async (preset, force = false) => {
    set((state) => ({ summarize: { ...state.summarize, actionError: null, dismissedError: null, progress: null } }));
    try {
      const result = await ailogSummarizeStart(undefined, force, { preset });
      if (result.alreadyRunning) set((state) => ({ summarize: { ...state.summarize, actionError: "要約が進行中です。終わるまでお待ちください。" } }));
      await get().refreshSummarizeStatus(preset);
    } catch (error) {
      set((state) => ({ summarize: { ...state.summarize, actionError: errorMessage(error) } }));
    }
  },
  cancelSummarize: async (preset) => {
    try { await ailogSummarizeCancel(); await get().refreshSummarizeStatus(preset); }
    catch (error) { set((state) => ({ summarize: { ...state.summarize, actionError: errorMessage(error) } })); }
  },
}));

export function __resetAilogJobStoreForTests(): void {
  summaryStatusRequest++;
  useAilogJobStore.setState({
    index: { ...emptyJob, autoStarted: false },
    summarize: { ...emptyJob },
    lastAutoStartedAt: 0,
  });
}
