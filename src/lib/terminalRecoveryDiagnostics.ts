import { invoke } from "@tauri-apps/api/core";
import { termCache, terminalDeferredBatches } from "../components/terminal/terminalCache";
import { rendererHeapUsedMib, rendererRecoveryMeasurements } from "./perfDiagnostics";

const terminalQueues = new Map<string, () => TerminalQueueSample | undefined>();
const heapSampleTimers = new Set<ReturnType<typeof setTimeout>>();
const SAMPLE_DELAYS_MS = [10_000, 30_000] as const;
const MAX_PENDING_RECOVERY_HEAP_SAMPLES = 128;

type TerminalQueueSample = { term: number; bytes: number; batches: number };

export function watchTerminalQueue(sessionId: string, sample: () => TerminalQueueSample | undefined): () => void {
  terminalQueues.set(sessionId, sample);
  return () => {
    if (terminalQueues.get(sessionId) === sample) terminalQueues.delete(sessionId);
  };
}

export function terminalRecoveryMeasurements(sessionId: string, idOf: (term: object) => number) {
  // Without a mounted producer (for example a log from an unmounted pane),
  // use the existing coalesced diagnostic path.
  if (!terminalQueues.has(sessionId)) return undefined;
  const queues: TerminalQueueSample[] = [];
  for (const sample of terminalQueues.values()) {
    const row = sample();
    if (row) queues.push(row);
  }
  for (const [cachedId, cached] of termCache) {
    if (terminalQueues.has(cachedId)) continue;
    const batches = terminalDeferredBatches.get(cachedId) ?? [];
    queues.push({
      term: idOf(cached.term),
      bytes: batches.reduce((sum, pending) => sum + pending.batch.bytes, 0),
      batches: batches.length,
    });
  }
  return { ...rendererRecoveryMeasurements(), queues, sessionId };
}

export function scheduleRecoveryHeapSamples(recoveryId: string): void {
  const started = performance.now();
  for (const delayMs of SAMPLE_DELAYS_MS) {
    if (heapSampleTimers.size >= MAX_PENDING_RECOVERY_HEAP_SAMPLES) break;
    const timer = setTimeout(() => {
      heapSampleTimers.delete(timer);
      const heapSample = {
        recoveryId, delayMs, elapsedMs: Math.round(performance.now() - started),
        heapUsedMib: rendererHeapUsedMib(),
      };
      void invoke<void>("report_renderer_heartbeat", { heapSample }).catch(() => {});
    }, delayMs);
    heapSampleTimers.add(timer);
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const timer of heapSampleTimers) clearTimeout(timer);
    heapSampleTimers.clear();
  });
}
