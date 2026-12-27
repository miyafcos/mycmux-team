import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useRecentInputStore } from "../../stores/recentInputStore";
import { readPaneTail } from "../layout/socketCommands";
import { isTerminalParsingCurrentOutput } from "../terminal/terminalCache";
import { getTerminalWriteCounter } from "../terminal/XTermWrapper";
import { dashboardStrings } from "./dashboardStrings";

const TAIL_LINES = 40;
const POLL_MS = 2_000;

/** Show ordinary shell output without treating it as a missing conversation. */
export function DashboardTerminalTab({ sessionId }: { sessionId: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const lastLog = usePaneMetadataStore(state => state.lastLog[sessionId]);
  const recentInput = useRecentInputStore(state => state.recentBySession[sessionId]?.text);
  const writeCounterRef = useRef<number | null>(null);
  const linesLengthRef = useRef(0);
  const viewRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);

  const refresh = useCallback(async () => {
    // A hidden terminal drops its output without counting it, so the count only speaks for one that is parsing.
    const counter = isTerminalParsingCurrentOutput(sessionId) ? getTerminalWriteCounter(sessionId) : null;
    if (counter !== null && writeCounterRef.current === counter && linesLengthRef.current) return;
    writeCounterRef.current = counter;
    try {
      const next = await readPaneTail(sessionId, TAIL_LINES);
      linesLengthRef.current = next.length;
      setLines((shown) => shown.length === next.length && shown.every((line, index) => line === next[index]) ? shown : next);
    } catch {
      linesLengthRef.current = 0;
      setLines([]);
    }
  }, [sessionId]);

  useEffect(() => {
    let disposed = false;
    let timeoutId: number | undefined;
    writeCounterRef.current = null;
    linesLengthRef.current = 0;
    followRef.current = true;
    setLines([]);
    void refresh();
    const scheduleRefresh = () => {
      timeoutId = window.setTimeout(async () => {
        await refresh();
        if (!disposed) scheduleRefresh();
      }, POLL_MS);
    };
    scheduleRefresh();
    return () => {
      disposed = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, [refresh, sessionId]);

  const output = lines.join("\n").trimEnd() || lastLog?.trimEnd();
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view && followRef.current) view.scrollTop = view.scrollHeight;
  }, [output]);
  if (!output && !recentInput?.trim()) {
    return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="shell">{dashboardStrings.terminalNoChat}</div>;
  }
  return <div ref={viewRef} className="cmux-dashboard-chat" tabIndex={0} role="region"
    onScroll={({ currentTarget: view }) => {
      followRef.current = view.scrollHeight - view.scrollTop - view.clientHeight < 8;
    }}
    aria-label={output ? dashboardStrings.terminalTailTitle : dashboardStrings.myInstructionLabel}>
    <pre style={preStyle}>{output || recentInput}</pre>
  </div>;
}

const preStyle: CSSProperties = {
  width: "100%",
  maxWidth: "var(--cmux-chat-lane)",
  margin: "0 auto",
  fontSize: "inherit",
  fontFamily: "var(--cmux-dash-body-font)",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};
