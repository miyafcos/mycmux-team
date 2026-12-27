import { useEffect, useState, type CSSProperties } from "react";
import { X } from "lucide-react";
import { AGENT_DISPLAY_NAMES, resolveDisplayAgentKind } from "../../lib/agentDisplayKind";
import { formatLocalDateTime } from "../../lib/ailog";
import { reopenClosedEntry, type ReopenOutcome } from "../../lib/closedTabRestore";
import {
  listTrialClosedEntries, onTrialClosedEntriesChanged, reopenTrialEntry, type TrialClosedEntry,
} from "../../lib/trialClosedTab";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";
import { focusController } from "../../lib/focusController";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { getClosedPaneEntries, loadClosedPanes, onClosedPanesChanged, type ClosedPaneEntry } from "../../stores/closedPaneStore";
import { useUiStore } from "../../stores/uiStore";
import { OverlayShell } from "../common/OverlayShell";
import { closedTabsStrings as strings } from "../workspace/terminalPaneStrings";

const buttonStyle: CSSProperties = {
  font: "inherit", padding: "4px 8px", border: "1px solid var(--cmux-border)",
  borderRadius: "var(--cmux-radius-sm)", color: "var(--cmux-text)", background: "var(--cmux-surface)",
};

type Row = ClosedPaneEntry | TrialClosedEntry;
type Failure = Exclude<ReopenOutcome | Awaited<ReturnType<typeof reopenTrialEntry>>, "opened" | "taken">;

function newestFirst(a: Row, b: Row): number {
  if (a.order && b.order && a.order !== b.order) return BigInt(a.order) > BigInt(b.order) ? -1 : 1;
  return b.closedAt - a.closedAt;
}

/** What the tab was called, which CLI it ran, and whether that conversation can come back. */
function describe(entry: ClosedPaneEntry) {
  const target = entry.restartEnv?.MYCMUX_LAUNCH_TARGET ?? entry.lastProcess;
  const kind = resolveDisplayAgentKind(entry.agentKind ?? (target?.startsWith("claude-codex") ? "claude-codex" : target),
    undefined, target);
  const name = getTabDisplayLabel({
    label: entry.label ?? undefined, labelSource: entry.labelSource,
    displayName: entry.displayName, displayNameSource: entry.displayNameSource,
    agentKind: kind ?? undefined, agentId: "shell-starter", cwd: entry.cwd ?? undefined, type: "terminal",
  }, true, {}, {});
  return {
    name,
    service: kind ? AGENT_DISPLAY_NAMES[kind] : strings.terminal,
    // A plain terminal never had a conversation, so there is nothing to lose.
    lostConversation: !entry.agentSessionId && (!!entry.agentKind || !!target),
  };
}

export function ClosedTabsPanel({ onClose }: { onClose: () => void }) {
  const [terminals, setTerminals] = useState(getClosedPaneEntries);
  const [trial, setTrial] = useState<TrialClosedEntry[]>([]);
  const [terminalReadFailed, setTerminalReadFailed] = useState(false);
  const [trialReadFailed, setTrialReadFailed] = useState(false);
  const readFailed = terminalReadFailed || trialReadFailed;
  const [failures, setFailures] = useState<Record<string, Failure>>({});
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    let current = 0;
    const read = () => setTerminals(getClosedPaneEntries());
    const readTrial = () => {
      const revision = ++current;
      void listTrialClosedEntries().then((rows) => {
        if (revision !== current) return;
        setTrial(rows);
        setTrialReadFailed(false);
      }).catch(() => {
        if (revision === current) setTrialReadFailed(true);
      });
    };
    const stop = onClosedPanesChanged(read);
    const stopTrial = onTrialClosedEntriesChanged(readTrial);
    void loadClosedPanes().then((loaded) => {
      setTerminalReadFailed(!loaded);
      read();
    });
    readTrial();
    return () => {
      current++;
      stop();
      stopTrial();
    };
  }, []);

  const entries = [...terminals, ...trial].sort(newestFirst);
  const open = async (row: Row) => {
    const { id } = row;
    setOpening(true);
    setFailures(({ [id]: _, ...others }) => others);
    const outcome = await ("service" in row ? reopenTrialEntry(row)
      : reopenClosedEntry(id, { sameWorkspaces: isDetachedDashboardHost() })).catch(() => "failed" as const);
    setOpening(false);
    if (outcome === "opened") {
      onClose();
      // A conversation view owns its own focus.
      if (!("service" in row)) {
        const sessionId = useUiStore.getState().activePaneId;
        if (sessionId) setTimeout(() => focusController.focusSessionSoon(sessionId));
      }
    } else if (outcome === "taken") {
      setTrial((rows) => rows.filter((entry) => entry.id !== id));
    } else {
      setFailures((current) => ({ ...current, [id]: outcome }));
    }
  };

  return <OverlayShell open id="closed-tabs-panel" onClose={onClose} size="dialog" ariaLabel={strings.title}>
    <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--cmux-space-4)",
      padding: "var(--cmux-space-6)", color: "var(--cmux-text)" }}>
      <h2 style={{ margin: 0, fontSize: "var(--cmux-font-size-md)" }}>{strings.title}</h2>
      <button type="button" aria-label={strings.close} onClick={onClose} style={buttonStyle}><X size={14} aria-hidden="true" /></button>
    </header>
    <ul style={{ listStyle: "none", margin: 0, padding: "0 var(--cmux-space-6) var(--cmux-space-6)", overflowY: "auto",
      fontSize: "var(--cmux-font-size-sm)", color: "var(--cmux-text)" }}>
      {readFailed && <li role="alert">{strings.readFailed}</li>}
      {!readFailed && entries.length === 0 && <li>{strings.empty}</li>}
      {entries.map((entry) => {
        const { name, service, lostConversation } = "service" in entry ? entry : describe(entry);
        const failure = failures[entry.id];
        return <li key={entry.id} data-closed-tab={entry.id} style={{ display: "flex", alignItems: "center",
          gap: "var(--cmux-space-5)", padding: "var(--cmux-space-4) 0", borderTop: "1px solid var(--cmux-border)" }}>
          <div style={{ flex: 1, minWidth: 0, display: "grid", gap: "var(--cmux-space-1)", overflowWrap: "anywhere" }}>
            <span>{name}</span>
            <span style={{ color: "var(--cmux-text-secondary)", fontSize: "var(--cmux-font-size-xs)" }}>
              {[service, entry.workspaceName, entry.closedAt ? formatLocalDateTime(entry.closedAt) : null, strings.from[entry.from]]
                .filter(Boolean).join(" ・ ")}
            </span>
            {lostConversation && <span style={{ color: "var(--cmux-usage-warn)" }}>{strings.noConversation}</span>}
            {failure && <span role="alert" style={{ color: "var(--cmux-usage-danger)" }}>{strings[failure]}</span>}
          </div>
          <button type="button" disabled={opening} onClick={() => void open(entry)} style={buttonStyle}>{strings.open}</button>
        </li>;
      })}
    </ul>
  </OverlayShell>;
}
