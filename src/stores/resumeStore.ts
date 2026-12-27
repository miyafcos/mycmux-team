import { create } from "zustand";
import type { ResumeCandidate } from "../lib/resumeSelection";

export interface ResumePanel {
  restorePending: boolean;
  rows: readonly ResumeCandidate[];
  progress?:
    /** `stopping`: no more are sent, but the last one is still being checked for arrival. */
    | { kind: "sending"; remainingIds: readonly string[]; stopping?: boolean; onStop(): string | undefined }
    | { kind: "paused"; remainingIds: readonly string[]; onResume(): void }
    | { kind: "memory"; remainingIds: readonly string[]; onContinueOne(agentSessionId: string): void };
  onContinue(agentSessionIds: string[]): void;
  onDismiss(agentSessionId: string): void;
  onClose(): void;
}

export const useResumeStore = create<{ panel: ResumePanel | null }>(() => ({ panel: null }));
