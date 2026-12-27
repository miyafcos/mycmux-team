import { activityAgeMinutes } from "../../lib/activityAge";
import { windowLabel } from "../../lib/windowContext";
import { memo } from "react";
import { PanelsTopLeft } from "lucide-react";
import { DashboardGlyph, DashboardStatusMark } from "./DashboardUi";
import { BackgroundWorkBadge } from "./BackgroundWorkBadge";
import type { CSSProperties, RefObject } from "react";

import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { AGENT_DORMANT_LABEL, dormantAgentDescription } from "../../lib/agentDormancy";
import { useRecentInputStore } from "../../stores/recentInputStore";
import { dashboardStrings } from "./dashboardStrings";
import { dashboardActivity } from "./dashboardActivity";
import { firstLine } from "./attentionModel";
import { instrumentSlotsFromTelemetry } from "./instrumentLine";
import { cardWords, resolveDisplayState, type DashboardCardModel, type DashboardDisplayState } from "./dashboardModel";
import { latestInstruction as latestInstructionFromEvents } from "./liveTimelineModel";
import { stateLabels } from "./stateLabels";
import { tabRole } from "./dashboardTabOrder";
import { AgentKindIcon } from "../icons/AgentIcons";
import TabNameText from "../common/TabNameText";
import "./DashboardCardRow.css";
import { shownName } from "../../lib/autoNameOwnership";

export function displayStateLabel(state: DashboardDisplayState): string {
  return stateLabels(state).primary;
}

export function displayStateColor(state: DashboardDisplayState): string {
  if (state === "needsHuman") return "var(--status-waiting)";
  if (state === "error") return "var(--status-error)";
  if (state === "running") return "var(--status-working)";
  if (state === "noUpdate") return "var(--cmux-status-stall)";
  if (state === "done" || state === "acknowledged") return "var(--status-done)";
  return "var(--cmux-text-tertiary)";
}

export function stallLabel(reason: string, minutes: number | null): string {
  if (reason === "pty_dead") return dashboardStrings.stallPtyDead;
  if (reason === "queued_input") return dashboardStrings.stallQueuedInput;
  return minutes === null ? dashboardStrings.stateNoUpdate : dashboardStrings.stallNoOutput;
}

export function statePillStyle(color: string): CSSProperties {
  return {
    flex: "0 0 auto",
    borderRadius: "4px",
    padding: "0 6px",
    fontSize: "var(--cmux-font-size-xs)",
    background: `color-mix(in srgb, ${color} 15%, transparent)`,
    color,
  };
}

function CardRow({ card, selected, open, now, hideWorkspaceBadge, onSelect, onJump, listPin, depth = 0, parentLabel, childAnswers, heading, registeredProject }: {
  depth?: number;
  /** The heading the row is listed under. */
  heading?: string;
  registeredProject?: string;
  parentLabel?: string;
  childAnswers?: number;
  card: DashboardCardModel;
  selected: boolean;
  open: boolean;
  now: number;
  hideWorkspaceBadge: boolean;
  listPin?: RefObject<string | null>;
  onSelect: (tabId: string) => void;
  onJump: (card: DashboardCardModel) => void;
}) {
  const state = resolveDisplayState(card);
  const role = tabRole(card.tab);
  const roleLabel = role === "document" ? dashboardStrings.documentTab : role === "launcher" ? dashboardStrings.launcherTab : null;
  const dormantDescription = card.neverStarted || card.telemetryHealth === "live" ? undefined : dormantAgentDescription(card.mark);
  const recentInput = useRecentInputStore((store) => store.recentBySession[card.tab.sessionId]);
  const listEvents = useLiveBriefStore((store) => store.listEventsBySession[card.tab.sessionId]);
  const instruction = card.latestInstruction
    ?? (listEvents ? latestInstructionFromEvents(listEvents) : null)
    ?? recentInput?.text
    ?? null;
  // 最後に言ったことを 1 行だけ。複数行は先頭行で切り、どれも無ければ行ごと出さない。
  const preview = firstLine(dashboardActivity(card)) ?? firstLine(card.brief?.pendingPrompt)
    ?? firstLine(card.activityText)
    ?? firstLine(card.checkpoint)
    ?? firstLine(instruction)
    ?? firstLine(card.task)
    ?? firstLine(card.lastLog)
    ?? firstLine(card.metadata?.cwd);
  const words = cardWords(card);
  const elapsedMinutes = card.noUpdateMinutes ?? activityAgeMinutes(card.lastActivityAt, now);
  const agentColor = card.mark?.color.fg ?? "var(--cmux-text-tertiary)";
  const tone = state === "needsHuman" ? " is-ask" : state === "error" || state === "noUpdate" ? " is-error" : "";
  const instrumentSid = card.metadata?.agentSessionId ?? card.brief?.agentSessionId ?? card.tab.agentSessionId;
  const instrumentSlots = instrumentSlotsFromTelemetry(card.telemetry, instrumentSid, { compactContext: true })
    .filter(slot => slot.kind === "model" || slot.kind === "context");
  const instrumentTitle = instrumentSlots.map(slot => slot.text).join(" · ");

  const title = [card.label, card.mark?.label, roleLabel ?? words?.label, childAnswers ? dashboardStrings.childAnswers(childAnswers) : null, card.windowLabel && card.windowLabel !== windowLabel() ? dashboardStrings.peerWindow : null, words?.hint].filter(Boolean).join(" · ");

  return <div
    className={`cmux-dash-row${tone}${selected ? " is-selected" : ""}${open && !selected ? " is-open" : ""}`}
    data-dashboard-row={card.tab.id}
    data-dashboard-open={open || undefined}
    data-dashboard-active={selected || undefined}
    data-dashboard-state={state}
    title={title}
    data-list-depth={depth}
    onMouseDown={event => {
      if (event.button !== 0 || (event.target as Element).closest("[data-dnd-ignore='true']")) return;
      // Pointer hover already protects this row. Keep keyboard focus off
      // the list after a click, including when it started in the search box.
      const dashboard = event.currentTarget.closest<HTMLElement>(".cmux-dashboard-view");
      if (!dashboard) return;
      event.preventDefault();
      dashboard.focus({ preventScroll: true });
    }}
    onClick={() => onSelect(card.tab.id)}
    onDoubleClick={() => onJump(card)}
    style={{ boxShadow: selected ? "0 0 0 1px var(--cmux-accent)" : undefined }}
  >
    <span className="cmux-dash-row-agent" aria-hidden="true" style={{ background: agentColor }} />
    <span className="cmux-dash-row-body">
      <button type="button" className="cmux-dash-row-title" aria-pressed={selected} aria-label={title} title={title}>
        {card.mark ? <AgentKindIcon kind={card.mark.icon ?? card.mark.kind} size={12} chip={false} /> : null}
        <strong><TabNameText tab={card.tab} label={card.label} besides={[heading, registeredProject, shownName(card.workspace.name)]} /></strong>
        {childAnswers ? <span className="cmux-dash-child-answers" title={dashboardStrings.childAnswers(childAnswers)}>
          {dashboardStrings.stateNeedsAnswer} {childAnswers}
        </span> : null}
        {card.windowLabel && card.windowLabel !== windowLabel() ? <DashboardGlyph icon={PanelsTopLeft} label={dashboardStrings.peerWindow} className="cmux-dashboard-peer-window" /> : null}
        {hideWorkspaceBadge ? null : <span className="cmux-dash-row-workspace">{shownName(card.workspace.name)}</span>}
      </button>
      {parentLabel && <span className="cmux-dash-row-preview" title={dashboardStrings.delegatedTo(parentLabel)}>{dashboardStrings.delegatedTo(parentLabel)}</span>}
      {preview && preview !== dashboardStrings.stateRunning ? <span className="cmux-dash-row-preview" title={preview}>{preview === dashboardStrings.modelResponseWait ? <DashboardStatusMark state="running" label={preview} /> : preview}</span> : null}
      <span className="cmux-dash-row-status">
        {roleLabel ?? (words ? <DashboardStatusMark showUnknown state={words.mark} label={words.label} title={words.hint ?? undefined} hasElapsed={elapsedMinutes !== null} /> : null)}
        {card.seat?.kind === "working" && card.stall?.reason === "silent" ? <DashboardStatusMark state="noUpdate" label={dashboardStrings.stallNoOutput} /> : null}
        <BackgroundWorkBadge card={card} listPin={listPin} />
        {dormantDescription && words && words.section !== "dormant" ? <DashboardStatusMark state="dormant" label={AGENT_DORMANT_LABEL} title={dormantDescription} /> : null}
        {elapsedMinutes === null ? null : <span className="cmux-dash-row-elapsed">{card.telemetryHealth === "live" ? dashboardStrings.lastActivityAgo(elapsedMinutes) : dashboardStrings.elapsed(elapsedMinutes)}</span>}
      </span>
      {instrumentSlots.length ? <span className="cmux-dash-row-instrument" data-dashboard-instrument={card.tab.id} title={instrumentTitle}>
        {instrumentSlots.map((slot) => (
          <span key={slot.kind} className="cmux-dash-row-instrument-slot" data-instrument-slot={slot.kind}>{slot.text}</span>
        ))}
      </span> : null}
    </span>
  </div>;
}

export const DashboardCardRow = memo(CardRow);
