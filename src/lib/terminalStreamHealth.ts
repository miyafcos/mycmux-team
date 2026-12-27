import { getSessionOutputSnapshot, resumeTerminalReconnects, terminalReconnectSuppression, type SessionOutputSnapshot } from "./ipc";
import { terminalPaneStrings } from "../components/workspace/terminalPaneStrings";
import { useToastStore } from "../stores/toastStore";
import { withTerminalDeadline } from "./terminalDeadline";
import { currentPtyRead, type PtyReadGeneration } from "./ptyReadGeneration";

export const TERMINAL_HEALTH_POLL_MS = 2_000;
export const TERMINAL_STREAM_STALE_MS = 10_000;
export const TERMINAL_RECOVERY_COOLDOWN_MS = 30_000;
export const TERMINAL_RECOVERY_WINDOW_MS = 10 * 60_000;
export const TERMINAL_RECOVERY_LIMIT = 5;

/** Tracks parsing progress, not just delivery/ACKs (a wedged pump still ACKs). */
export class TerminalStreamHealth {
  private visibleSince: number | null = null;
  private lastAppliedAt: number;
  private lastAppliedElapsed: number;
  private unparsedSince: number | null = null;
  private progress?: { source: PtyReadGeneration; generation: number; receivedEnd: number };
  private parsedPosition?: { source: PtyReadGeneration; generation: number | undefined; end: number };
  private parseCount = 0;
  private paintCount = 0;
  private sampledParse = 0;
  private sampledBackend: number | null = null;
  private backendAdvanceAt: number | null = null;
  private parseAdvanceAt: number | null = null;
  private firstPaintPairAt: number | null = null;
  private lastPaintPairAt: number | null = null;
  private readonly attempts: number[] = [];
  private readonly now: () => number;
  private readonly elapsed: () => number;
  constructor(clock?: () => number) {
    this.now = clock ?? (() => Date.now());
    this.elapsed = clock ?? (() => performance.now());
    this.lastAppliedAt = this.now();
    this.lastAppliedElapsed = this.elapsed();
  }
  received(unparsed = true): void {
    if (unparsed) this.unparsedSince ??= this.elapsed();
  }
  applied(): void {
    this.lastAppliedAt = this.now();
    this.lastAppliedElapsed = this.elapsed();
    this.unparsedSince = null;
  }
  observeReceipt(source: PtyReadGeneration, generation: number, end: number): void {
    const sample = this.progress;
    if (sample?.source !== source || sample.generation !== generation) {
      this.progress = { source, generation, receivedEnd: end };
    } else {
      sample.receivedEnd = Math.max(sample.receivedEnd, end);
    }
    this.received(end > (this.matchedParse()?.end ?? -1));
  }
  observeCurrentParse(sessionId: string, source: PtyReadGeneration, generation?: number, end?: number): boolean {
    return currentPtyRead(sessionId, source) && this.observeParse(source, generation, end);
  }
  observeParse(source: PtyReadGeneration, generation?: number, end?: number): boolean {
    const sample = this.progress;
    if (sample?.source === source && generation !== undefined && sample.generation !== generation) return false;
    const previous = this.parsedPosition;
    // A delayed callback for an already covered position cannot account for newer backend output.
    if (end !== undefined && previous?.source === source
      && (generation === previous.generation || generation === undefined || previous.generation === undefined)
      && end <= previous.end) return false;
    this.applied();
    this.parseCount++;
    if (end !== undefined) this.parsedPosition = { source, generation, end };
    return true;
  }
  resetReadProgress(): void {
    this.progress = undefined;
    this.parsedPosition = undefined;
    this.unparsedSince = null;
  }
  private matchedParse() {
    const sample = this.progress;
    const position = this.parsedPosition;
    // A ring write has a PTY read lifetime and byte position, but no live channel ID.
    if (sample && position?.source === sample.source
      && (position.generation === undefined || position.generation === sample.generation)) return position;
    return undefined;
  }
  diagnosticProgress(source: PtyReadGeneration): Record<string, number> {
    const sample = this.progress;
    if (sample?.source !== source) return {};
    const parsed = this.matchedParse();
    return {
      generation: sample.generation, received_end: sample.receivedEnd,
      ...(parsed ? { parsed_end: parsed.end } : {}),
    };
  }
  get receivedEnd(): number | undefined { return this.progress?.receivedEnd; }
  parsedEnd(source: PtyReadGeneration): number | undefined {
    if (this.progress?.source === source) return this.matchedParse()?.end;
    return this.parsedPosition?.source === source ? this.parsedPosition.end : undefined;
  }
  get renderCount(): number { return this.paintCount; }
  private resetPaintEvidence(): void {
    this.firstPaintPairAt = this.lastPaintPairAt = this.backendAdvanceAt = this.parseAdvanceAt = null;
    this.sampledParse = this.parseCount;
  }
  resetPaintVisibility(): void {
    this.resetPaintEvidence();
    this.sampledBackend = null;
  }
  rendered(): void {
    this.paintCount++;
    this.resetPaintEvidence();
  }
  inspectPaint(eligible: boolean, backendAt: number | null | undefined): boolean {
    const now = this.elapsed();
    if (!eligible || backendAt == null) {
      this.resetPaintVisibility();
      return false;
    }
    if (this.lastPaintPairAt !== null && now - this.lastPaintPairAt >= TERMINAL_STREAM_STALE_MS) {
      this.firstPaintPairAt = this.lastPaintPairAt = null;
    }
    if (this.backendAdvanceAt !== null && now - this.backendAdvanceAt >= TERMINAL_STREAM_STALE_MS) this.backendAdvanceAt = null;
    if (this.parseAdvanceAt !== null && now - this.parseAdvanceAt >= TERMINAL_STREAM_STALE_MS) this.parseAdvanceAt = null;
    if (this.sampledBackend !== null && backendAt > this.sampledBackend) this.backendAdvanceAt = now;
    if (this.parseCount !== this.sampledParse) this.parseAdvanceAt = now;
    this.sampledParse = this.parseCount;
    this.sampledBackend = backendAt;
    // Delivery and the real parse callback may arrive on opposite sides of a poll.
    if (this.backendAdvanceAt === null || this.parseAdvanceAt === null) return false;
    this.backendAdvanceAt = this.parseAdvanceAt = null;
    this.firstPaintPairAt ??= now;
    this.lastPaintPairAt = now;
    return now - this.firstPaintPairAt >= TERMINAL_STREAM_STALE_MS;
  }
  attached(): void {
    this.applied();
  }
  inspect(
    visible: boolean, backendOutputAt: number | null | undefined, missedOutput = false, attempts = this.attempts,
  ): "channel-stall" | "write-stall" | null {
    if (!visible) { this.visibleSince = null; return null; }
    const elapsed = this.elapsed();
    this.visibleSince ??= elapsed;
    const stalledSince = Math.max(this.visibleSince, this.lastAppliedElapsed, this.unparsedSince ?? 0);
    // A present PTY may have saved scrollback but no live output timestamp yet.
    if (backendOutputAt === undefined || (!missedOutput && (backendOutputAt === null || backendOutputAt <= this.lastAppliedAt))
      || elapsed - stalledSince < TERMINAL_STREAM_STALE_MS) return null;
    while (attempts.length && elapsed - attempts[0] >= TERMINAL_RECOVERY_WINDOW_MS) attempts.shift();
    if (attempts.length >= TERMINAL_RECOVERY_LIMIT
      || (attempts.length > 0 && elapsed - attempts[attempts.length - 1] < TERMINAL_RECOVERY_COOLDOWN_MS)) return null;
    attempts.push(elapsed);
    return this.unparsedSince === null ? "channel-stall" : "write-stall";
  }
}

type Watch = {
  sessionId: string;
  visible: () => boolean;
  health: TerminalStreamHealth;
  resync?: () => "retrying" | "missed" | undefined;
  paint?: { sized: () => boolean; repair: () => void };
  recover: (reason: "channel-stall" | "write-stall") => Promise<void>;
};

/** One snapshot IPC per window/poll, only when at least one pane is writable. */
export class TerminalHealthMonitor {
  private watches = new Set<Watch>();
  // A tab can lose its mounted parser while its PTY keeps running.
  private readonly attemptsBySession = new Map<string, number[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private recovering = false;
  private reconnectAfter = 0;
  private reloadWait?: { id: string; until: number };
  private lastHeld?: string;
  constructor(private readonly snapshot: () => Promise<SessionOutputSnapshot> = () => getSessionOutputSnapshot()) {}
  get suppressedMs(): number {
    return Math.max(0, Math.ceil(Math.max(this.reconnectAfter, this.reloadWait?.until ?? 0) - performance.now()));
  }
  deferReconnects(delayMs: number, reload?: { documentId: string; requestId: string }): void {
    const until = performance.now() + delayMs;
    if (reload) {
      const id = `${reload.documentId}:${reload.requestId}`;
      // The event and the rejected invoke can arrive in either order.
      if (id !== this.lastHeld) this.reloadWait = { id, until };
    } else {
      this.reconnectAfter = Math.max(this.reconnectAfter, until);
    }
  }
  reloadHeld(documentId: string, requestId: string): void {
    this.lastHeld = `${documentId}:${requestId}`;
    if (this.reloadWait?.id === this.lastHeld) this.reloadWait = undefined;
  }
  notifyPause(until: number): void {
    useToastStore.getState().pushToast(terminalPaneStrings.reconnectPaused, "warning", {
      label: terminalPaneStrings.reconnect,
      run: () => {
        const wait = this.reloadWait;
        void resumeTerminalReconnects(until).then(resumed => {
          if (!resumed) return;
          this.reconnectAfter = 0;
          if (this.reloadWait === wait) this.reloadWait = undefined;
          return this.poll();
        }).catch(() => useToastStore.getState().pushToast(terminalPaneStrings.reconnectFailed, "warning"));
      },
    }, undefined, Infinity);
  }
  watch(watch: Watch): () => void {
    this.watches.add(watch);
    if (this.timer === null) this.timer = setInterval(() => { void this.poll(); }, TERMINAL_HEALTH_POLL_MS);
    return () => {
      this.watches.delete(watch);
      if (this.watches.size === 0 && this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    };
  }
  async poll(): Promise<void> {
    if (this.polling) return;
    const active = [...this.watches].filter(watch => {
      const visible = watch.visible();
      if (!visible) watch.health.inspect(false, null);
      if (!visible && watch.paint) watch.health.inspectPaint(false, null);
      return visible;
    });
    if (active.length === 0) return;
    this.polling = true;
    try {
      const output = await withTerminalDeadline(this.snapshot(), "terminal health snapshot");
      if (this.recovering) return;
      const paintVisibility = new Map<Watch, boolean>();
      for (const watch of active) {
        if (!this.watches.has(watch)) continue;
        const visible = watch.visible();
        if (watch.paint) paintVisibility.set(watch, visible);
        if (this.suppressedMs > 0) continue;
        const resync = watch.resync?.();
        const attempts = this.attemptsBySession.get(watch.sessionId) ?? [];
        const reason = watch.health.inspect(visible, resync === "retrying" ? null : output[watch.sessionId],
          resync === "missed", attempts);
        if (!reason) continue;
        const now = attempts[attempts.length - 1];
        for (const [id, history] of this.attemptsBySession) {
          if (!history.length || now - history[history.length - 1] >= TERMINAL_RECOVERY_WINDOW_MS) {
            this.attemptsBySession.delete(id);
          }
        }
        this.attemptsBySession.set(watch.sessionId, attempts);
        this.recovering = true;
        void watch.recover(reason).catch(error => {
          const wait = terminalReconnectSuppression(error);
          if (!wait) return;
          // Only this poll owns an attempt while recovering is set.
          attempts.pop();
          if (wait.reload) this.deferReconnects(wait.delayMs, wait.reload);
          else this.deferReconnects(wait.delayMs);
          if (wait.pauseUntil) this.notifyPause(wait.pauseUntil);
        }).finally(() => { this.recovering = false; });
        break;
      }
      if (!this.recovering) {
        for (const [watch, visible] of paintVisibility) {
          if (!watch.paint || !this.watches.has(watch)) continue;
          if (watch.health.inspectPaint(visible && watch.paint.sized(), output[watch.sessionId])) watch.paint.repair();
        }
      }
    } catch {
      // An unavailable snapshot is not proof of a dead PTY. The next poll is
      // still admitted; no per-pane IPC/reconnect storm on a slow backend.
    } finally { this.polling = false; }
  }
}

export const terminalHealthMonitor = new TerminalHealthMonitor();
