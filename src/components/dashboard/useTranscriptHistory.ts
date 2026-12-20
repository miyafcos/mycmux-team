import { useEffect, useRef, useState } from "react";
import { readAgentSessionMappings } from "../../lib/ipc";
import type { TranscriptDescriptor } from "../../lib/livebrief";
import { descriptorKey, TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";

/** A missing sample is not proof of a different conversation. Every backend
 * read is still authorized independently of this last known display binding. */
export function useArchiveDescriptor(sessionId: string | null, tabId: string | null, enabled = true, expectedKind?: string): TranscriptDescriptor | null {
  const [descriptor, setDescriptor] = useState<TranscriptDescriptor | null>(null);
  useEffect(() => {
    if (!enabled || !sessionId || !tabId) return;
    let revision = 0;
    let delay = 1500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      clearTimeout(timer);
      const ticket = ++revision;
      if (document.hidden) return;
      // A response from before sleep cannot replace a newer mapping.
      timer = setTimeout(poll, 4500);
      try {
        const mapping = (await readAgentSessionMappings([sessionId]))?.[sessionId];
        if (revision !== ticket) return;
        const kind = mapping?.agent_kind;
        if (mapping?.session_id && (!expectedKind || kind === expectedKind) && (kind === "claude" || kind === "claude-codex" || kind === "codex")) {
          const next: TranscriptDescriptor = { ptySessionId: sessionId, tabId, expectedAgentKind: kind, expectedAgentSessionId: mapping.session_id };
          setDescriptor(old => old && descriptorKey(old) === descriptorKey(next) ? old : next);
          clearTimeout(timer);
          delay = 1500;
          timer = setTimeout(poll, 3000);
          return;
        }
        setDescriptor(null);
      } catch { /* Retry with the last confirmed binding still on screen. */ }
      if (revision !== ticket) return;
      clearTimeout(timer);
      timer = setTimeout(poll, delay);
      delay = Math.min(5000, delay * 2);
    };
    void poll();
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("pageshow", poll);
    return () => {
      revision++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("pageshow", poll);
    };
  }, [enabled, sessionId, tabId, expectedKind]);
  return descriptor?.ptySessionId === sessionId && descriptor?.tabId === tabId && (!expectedKind || descriptor.expectedAgentKind === expectedKind) ? descriptor : null;
}

export function useTranscriptHistory(descriptor: TranscriptDescriptor | null, prepared?: TranscriptHistoryReader): TranscriptHistoryReader | null {
  const [reader, setReader] = useState<TranscriptHistoryReader | null>(prepared ?? null);
  const current = useRef<TranscriptHistoryReader | null>(prepared ?? null);
  useEffect(() => {
    if (prepared) {
      current.current = prepared;
      setReader(prepared);
    }
    if (!descriptor) return;
    if (!current.current || current.current.snapshot.status === "closed") {
      current.current = new TranscriptHistoryReader(descriptor);
      setReader(current.current);
    } else {
      current.current.bind(descriptor);
    }
  }, [descriptor, prepared]);
  useEffect(() => () => {
    if (!prepared) current.current?.dispose();
    current.current = null;
  }, [prepared]);
  return reader;
}
