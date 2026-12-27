import type { ReloadDraftsLoaded } from "../../../src/lib/ipc";

/**
 * A stand-in for the app process's in-memory draft hand-over
 * (`src-tauri/src/reload_drafts.rs`), with the same rules the page relies on:
 * a write below the highest applied number for its tab is ignored, `null`
 * deletes, and an entry survives a page reload (the object outlives the
 * simulated documents).
 */
export interface MemoryCall {
  tabId: string;
  seq: number;
  payload: string | null;
}

export class ReloadDraftMemory {
  entries = new Map<string, { seq: number; payload: string | null; pendingSeq?: number }>();
  maxSeq = 0;
  maxEntryBytes = Infinity;
  /** Keep text writes and deletes separate from the payload-free edit notices. */
  calls: MemoryCall[] = [];
  marks: MemoryCall[] = [];
  /** Reject the next N writes, as the app process does for text it cannot keep. */
  rejectNext = 0;
  /** Hold every write until `release` is called (a busy app process). */
  hold: Array<() => void> | null = null;
  /** Make the next `load` wait for `releaseLoad`. */
  private loadGate: Promise<void> | null = null;
  releaseLoad: () => void = () => {};

  reset(): void {
    this.entries = new Map();
    this.maxSeq = 0;
    this.maxEntryBytes = Infinity;
    this.calls = [];
    this.marks = [];
    this.rejectNext = 0;
    this.hold = null;
    this.loadGate = null;
    this.releaseLoad = () => {};
  }

  holdNextLoad(): void {
    this.loadGate = new Promise<void>(resolve => { this.releaseLoad = resolve; });
  }

  put = async (tabId: string, seq: number, payload: string | null, pending?: boolean): Promise<void> => {
    (pending ? this.marks : this.calls).push({ tabId, seq, payload });
    if (this.hold) await new Promise<void>(resolve => { this.hold!.push(resolve); });
    if (pending) {
      const prior = this.entries.get(tabId);
      if (seq <= Math.max(prior?.seq ?? 0, prior?.pendingSeq ?? 0)) throw new Error("superseded");
      this.maxSeq = Math.max(this.maxSeq, seq);
      this.entries.set(tabId, { seq: prior?.seq ?? 0, payload: prior?.payload ?? null, pendingSeq: seq });
      return;
    }
    if (payload && new TextEncoder().encode(payload).length > this.maxEntryBytes) throw new Error("capacity");
    if (this.rejectNext > 0) {
      this.rejectNext -= 1;
      throw new Error("the draft is too large to keep for a reload");
    }
    this.maxSeq = Math.max(this.maxSeq, seq);
    const prior = this.entries.get(tabId);
    if (prior && (prior.seq > seq || (prior.seq === seq && prior.payload !== payload))) throw new Error("superseded");
    const pendingSeq = prior?.pendingSeq;
    this.entries.set(tabId, { seq, payload, pendingSeq: pendingSeq && pendingSeq >= seq ? pendingSeq : undefined });
  };

  load = async (): Promise<ReloadDraftsLoaded> => {
    if (this.loadGate) await this.loadGate;
    this.loadGate = null;
    const entries: ReloadDraftsLoaded["entries"] = [];
    for (const [tabId, entry] of this.entries) {
      const stale = entry.pendingSeq !== undefined;
      if (entry.payload !== null || stale) entries.push({ tabId, payload: entry.payload, stale });
      if (entry.pendingSeq !== undefined) {
        entry.seq = Math.max(entry.seq, entry.pendingSeq);
        delete entry.pendingSeq;
      }
    }
    return { nextSeq: this.maxSeq, entries };
  };

  /** The text kept for a tab, parsed; `null` when nothing is kept. */
  kept(tabId: string): { sessionId: string; text: string; pending: Array<{ id: string; text: string }> } | null {
    const payload = this.entries.get(tabId)?.payload;
    return payload ? JSON.parse(payload) : null;
  }

  /** Everything this page ever sent to the app process, as one string. */
  sentText(): string {
    return JSON.stringify([...this.calls, ...this.marks]);
  }

  setEntry(tabId: string, value: unknown): void {
    this.maxSeq += 1;
    this.entries.set(tabId, { seq: this.maxSeq, payload: JSON.stringify(value) });
  }

  /** Let the held writes arrive: in the order sent, or the newest first. */
  releaseHeld(order: "sent" | "newest-first" = "sent"): void {
    const held = this.hold ?? [];
    this.hold = null;
    for (const release of order === "sent" ? held : [...held].reverse()) release();
  }
}

/** The one instance the mocked `src/lib/ipc` talks to; tests call `reset()` first. */
export const reloadDraftMemory = new ReloadDraftMemory();

/** The `vi.mock` replacement for the two hand-over calls of `src/lib/ipc`. */
export const reloadDraftIpc = {
  putReloadDraft: (tabId: string, seq: number, payload: string | null, pending?: boolean) =>
    reloadDraftMemory.put(tabId, seq, payload, pending),
  loadReloadDrafts: () => reloadDraftMemory.load(),
};
