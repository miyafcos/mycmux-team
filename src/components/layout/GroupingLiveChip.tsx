import { memo } from "react";
import { useShallow } from "zustand/react/shallow";

import { tabGroupingStrings } from "../dashboard/dashboardStrings";
import { AGENT_DISPLAY_NAMES, normalizeDisplayAgentKind } from "../../lib/agentDisplayKind";
import { seatText, seatWords } from "../../lib/seatPresentation";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { groupingLiveInfo, type GroupingLiveStatus } from "./groupingLineage";
import { formatLastOutputAgeCompact } from "./tabSweep";

export function useGroupingLiveInfo(
  sessionId: string,
  options: {
    declared: boolean;
    tabAgentKind: string | null;
  },
) {
  const { metadata, volatile } = usePaneMetadataStore(useShallow((state) => ({
    metadata: state.metadata[sessionId],
    volatile: state.volatileMetadata[sessionId],
  })));
  const seat = useSessionAttentionStore((state) => state.seatBySession[sessionId]);
  const live = groupingLiveInfo({
    declared: options.declared,
    metadata,
    volatile,
    seat,
    tabAgentKind: options.tabAgentKind,
  });
  return { ...live, seat };
}

export function groupingLiveDescription(live: ReturnType<typeof useGroupingLiveInfo>, now: number) {
  const age = formatLastOutputAgeCompact(live.lastOutputAt, now);
  const words = seatWords(live.seat, now);
  return { age, label: words ? tabGroupingStrings.liveChipAriaDescription(seatText(words), age) : undefined };
}

function statusMark(status: GroupingLiveStatus): string {
  if (status === "working") return "●";
  if (status === "waiting") return "◐";
  if (status === "done") return "✓";
  if (status === "error") return "✗";
  return "";
}

export type GroupingLiveChipBadgeProps = {
  sessionId: string;
  declared: boolean;
  tabAgentKind: string | null;
  now: number;
};

function GroupingLiveChipBadgeView({
  sessionId,
  declared,
  tabAgentKind,
  now,
}: GroupingLiveChipBadgeProps) {
  const live = useGroupingLiveInfo(sessionId, {
    declared,
    tabAgentKind,
  });
  const { age, label } = groupingLiveDescription(live, now);
  const kind = normalizeDisplayAgentKind(live.agentKind);
  const agent = kind ? AGENT_DISPLAY_NAMES[kind] : live.agentKind;
  return (
    <span
      className="cmux-tab-grouping-live"
      data-status={live.status}
      role={label ? "img" : undefined}
      aria-label={label}
    >
      <span className="cmux-tab-grouping-live-mark">{statusMark(live.status)}</span>
      {agent ? <span className="cmux-tab-grouping-live-agent">{agent}</span> : null}
      {age ? <span className="cmux-tab-grouping-live-age">{age}</span> : null}
    </span>
  );
}

export const GroupingLiveChipBadge = memo(GroupingLiveChipBadgeView);
