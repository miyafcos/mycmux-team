import { memo, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import { seatClock } from "../../lib/seatPresentation";
import { formatTrialDuration } from "../../lib/trialWorkLog";
import { useToastStore } from "../../stores/toastStore";
import type { FinishedReply } from "./conversationRows";
import { dashboardStrings } from "./dashboardStrings";

const COPIED_MS = 1500;

function CopyReply({ copy }: { copy: () => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = copied ? dashboardStrings.replyCopied : dashboardStrings.copyReply;
  return <button type="button" className="cmux-turn-copy" aria-label={label} title={label} onClick={() => {
    void copy().then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    }, () => useToastStore.getState().pushToast(dashboardStrings.replyCopyFailed, "error"));
  }}>{copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}</button>;
}

/** Above a finished reply: how long it took, the reports written on the way, and a copy button. */
export const TurnLine = memo(function TurnLine({ reply, open, onToggle, onCopy }: {
  reply: FinishedReply;
  open: boolean;
  onToggle: (head: string) => void;
  onCopy: (head: string) => Promise<void>;
}) {
  const when = reply.at === null ? null : seatClock(reply.at, Date.now());
  const lead = reply.durationMs === null ? when : formatTrialDuration(reply.durationMs);
  const reports = reply.folded.length ? dashboardStrings.progressReports(reply.partial ? null : reply.folded.length) : null;
  const title = when ? dashboardStrings.repliedAt(when) : undefined;
  return <div className="cmux-turn-line" data-turn-line={reply.head}>
    {reports ? <button type="button" className="cmux-turn-toggle" aria-expanded={open} title={title}
      onClick={() => onToggle(reply.head)}>
      <ChevronRight aria-hidden="true" />{lead ? <span>{lead}</span> : null}<span>{reports}</span>
    </button> : lead ? <span className="cmux-turn-time" title={title}>{lead}</span> : null}
    <CopyReply copy={() => onCopy(reply.head)} />
  </div>;
});
