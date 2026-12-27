import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react";
import { shownName } from "../../lib/autoNameOwnership";
import { formatElapsedSince } from "../../lib/duration";
import { resumeRows, type ResumeRow } from "../../lib/resumeSelection";
import { useResumeStore, type ResumePanel } from "../../stores/resumeStore";
import { resumeReason, resumeStrings as s } from "./resumeStrings";

const button: CSSProperties = {
  background: "transparent", color: "var(--cmux-text-secondary)", font: "inherit",
  border: 0, borderRadius: "var(--cmux-radius-sm)", padding: "5px 6px", cursor: "pointer",
};
const primary: CSSProperties = {
  ...button, background: "var(--cmux-accent)", color: "var(--cmux-on-accent)",
  fontWeight: 600, padding: "7px 12px",
};
const line: CSSProperties = { display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" };
const edge = 12;
const width = 420;
// Beside the list, notices need this much and stay 16px from the window's left edge.
const noticeWidth = 240;
// The heading and the footer with its button still fit in this height.
const leastHeight = 180;
const clip: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };

export function ResumeSessionsPanel() {
  const panel = useResumeStore(state => state.panel);
  if (!panel || panel.restorePending) return null;
  return <ConversationList panel={panel} />;
}

function ConversationList({ panel }: { panel: ResumePanel }) {
  const [expanded, setExpanded] = useState(false);
  const [choices, setChoices] = useState(new Map<string, boolean>());
  const [dismissed, setDismissed] = useState(new Set<string>());
  const { progress } = panel;
  const candidates = panel.rows.map(row => dismissed.has(row.agentSessionId) ? { ...row, dismissed: true } : row);
  const selection = progress
    ? new Map(candidates.map(row => [row.agentSessionId, progress.remainingIds.includes(row.agentSessionId)]))
    : choices;
  const rows = resumeRows(candidates, selection);
  const visible = rows.length > 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [visible]);
  // Notices share this corner and would cover the rows. They go beside the list,
  // or, in a window too narrow for that, the list ends above them.
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    if (!visible) return;
    const page = document.documentElement.style;
    const beside = edge + width + edge;
    const place = () => {
      const fits = window.innerWidth - beside - 16 >= noticeWidth;
      setStacked(!fits);
      if (fits) page.setProperty("--cmux-toast-right", `${beside}px`);
      else page.removeProperty("--cmux-toast-right");
    };
    place();
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("resize", place);
      page.removeProperty("--cmux-toast-right");
    };
  }, [visible]);
  if (!visible) return null;

  const selected = rows.filter(row => row.checked).map(row => row.agentSessionId);
  const finished = rows.filter(row => row.state === "finished" && !row.result);
  const remaining = progress?.remainingIds.filter(id => selected.includes(id)) ?? [];

  function continueSelected() {
    // A failed attempt needs a new check, even if the user selected it manually.
    const next = new Map(choices);
    for (const id of selected) next.delete(id);
    setChoices(next);
    panel.onContinue(selected);
  }

  function close() {
    useResumeStore.setState({ panel: null });
    panel.onClose();
  }

  function renderRow(row: ResumeRow) {
    const id = row.agentSessionId;
    const workspace = shownName(row.workspace);
    const reason = resumeReason(row);
    const enabled = row.selectable && !progress;
    return (
      <div key={id} style={{ ...line, padding: "8px 0", paddingLeft: Math.min(row.depth, 4) * 14,
        borderTop: "1px solid var(--cmux-border-hairline)" }}>
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", flex: 1, minWidth: 0,
          cursor: enabled ? "pointer" : "default" }}>
          <input type="checkbox" aria-label={row.title} disabled={!enabled}
            checked={row.checked}
            onChange={event => setChoices(new Map(choices).set(id, event.currentTarget.checked))}
            style={{ margin: "3px 0 0", accentColor: "var(--cmux-accent)" }} />
          <span style={{ display: "grid", minWidth: 0, gap: 2 }}>
            <strong title={row.title} style={{ ...clip, fontSize: "var(--cmux-text-13)" }}>{row.title}</strong>
            <span style={{ display: "flex", gap: 6, color: "var(--cmux-text-secondary)", minWidth: 0 }}>
              <span title={workspace} style={clip}>{workspace}</span>
              {row.at !== null && <span style={{ flexShrink: 0 }}>{formatElapsedSince(now, row.at)}前</span>}
            </span>
            {reason && <span>{reason}</span>}
          </span>
        </label>
        {!progress && row.result !== "continued" && (
          <button type="button" style={button} aria-label={`${row.title}を${s.dismiss}`} onClick={() => {
            setDismissed(new Set(dismissed).add(id));
            panel.onDismiss(id);
          }}>{s.dismiss}</button>
        )}
      </div>
    );
  }

  return (
    <section aria-label={s.title} data-cmux-native-webview-occluder="overlap" data-pane-hover-focus-ignore="resume" style={{
      position: "absolute", top: edge, right: edge, zIndex: 55, display: "flex", flexDirection: "column",
      width, maxWidth: "calc(100% - 24px)", boxSizing: "border-box",
      maxHeight: stacked
        ? `max(min(${leastHeight}px, calc(100% - 24px)), calc(100% - 24px - var(--cmux-toast-room, 0px)))`
        : "calc(100% - 24px)",
      padding: "10px 14px", background: "var(--cmux-popover)", border: "1px solid var(--cmux-border)",
      boxShadow: "var(--cmux-shadow-popover)", borderRadius: "var(--cmux-radius-lg)",
      fontSize: "var(--cmux-text-12)", lineHeight: 1.5, color: "var(--cmux-text)",
    }}>
      <header style={line}>
        <strong style={{ fontSize: "var(--cmux-text-14)" }}>{s.title}</strong>
        <button type="button" style={button} onClick={close}>{s.close}</button>
      </header>
      <div style={{ overflowY: "auto", overscrollBehavior: "contain", margin: "6px 0" }}>
        {rows.filter(row => (row.state !== "finished" || row.result) && row.state !== "missing").map(renderRow)}
        {finished.length > 0 && (
          <button type="button" style={{ ...button, color: "var(--cmux-accent-text)" }}
            aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{s.finished(finished.length)}</button>
        )}
        {expanded && finished.map(renderRow)}
        {rows.filter(row => row.state === "missing").map(renderRow)}
      </div>
      <footer style={{ borderTop: "1px solid var(--cmux-border)", paddingTop: 10 }}>
        <div style={{ color: "var(--cmux-text-secondary)", marginBottom: 8 }}>{s.explanation}</div>
        <div style={{ ...line, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {progress?.kind === "sending" && progress.stopping ? (
            <span role="status">{s.stopping}</span>
          ) : progress?.kind === "sending" ? (
            <>
              <span role="status">{s.remaining(remaining.length)}</span>
              <button type="button" style={button} onClick={() => {
                // The in-flight row may still fail and require an explicit retry.
                const inFlight = progress.onStop();
                const unsent = new Map(selection);
                if (inFlight) unsent.delete(inFlight);
                setChoices(unsent);
              }}>{s.stop}</button>
            </>
          ) : progress?.kind === "paused" ? (
            <>
              <span role="status">{s.remaining(remaining.length)}</span>
              <button type="button" style={primary} disabled={!remaining.length}
                onClick={() => progress.onResume()}>残りを続ける</button>
            </>
          ) : progress?.kind === "memory" ? (
            <>
              <span role="status">{s.lowMemory}{s.remaining(remaining.length)}</span>
              <button type="button" style={primary} disabled={!remaining.length}
                onClick={() => progress.onContinueOne(remaining[0])}>{s.one}</button>
            </>
          ) : (
            <button type="button" disabled={!selected.length}
              style={selected.length ? primary : { ...primary, opacity: 0.5, cursor: "default" }}
              onClick={continueSelected}>{s.resume(selected.length)}</button>
          )}
        </div>
      </footer>
    </section>
  );
}
