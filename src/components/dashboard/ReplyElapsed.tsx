import { useLayoutEffect, useRef, useState, type Ref } from "react";
import { formatTrialDuration, type ReplyTiming } from "../../lib/trialWorkLog";

type Format = (ms: number) => string;

function stamp(ms: number, format: Format, ref?: Ref<HTMLSpanElement>) {
  if (!Number.isSafeInteger(ms) || ms < 0) return null;
  return <span data-reply-elapsed="" ref={ref} aria-hidden="true" style={{ fontVariantNumeric: "tabular-nums" }}>
    {" " + format(ms)}
  </span>;
}

/** Only the moving number subscribes. Never schedule work for a finished or paused reply. */
export function ReplyElapsed({ timing, visible = true, format = formatTrialDuration }: {
  timing?: ReplyTiming; visible?: boolean; format?: Format;
}) {
  const { start, end, pausedMs = 0, pausedAt } = timing ?? {};
  if (start === undefined || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(pausedMs) || pausedMs < 0) return null;
  const stop = end !== undefined && pausedAt !== undefined ? Math.min(end, pausedAt) : end ?? pausedAt;
  if (stop !== undefined) return stamp(stop - start - pausedMs, format);
  return <RunningElapsed key={start} start={start} pausedMs={pausedMs} visible={visible} format={format} />;
}

function RunningElapsed({ start, pausedMs, visible, format }: { start: number; pausedMs: number; visible: boolean; format: Format }) {
  const node = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const displayedAt = useRef(now);
  useLayoutEffect(() => {
    if (!visible || !node.current) return;
    let pageShown = true;
    let inView = typeof IntersectionObserver === "undefined";
    let timer: number | undefined;
    const sync = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      if (!inView || !pageShown || document.hidden || document.visibilityState === "hidden") return;
      const reading = Date.now();
      const elapsed = reading - start - pausedMs;
      const previous = displayedAt.current - start - pausedMs;
      const unit = format === formatTrialDuration && elapsed >= 3_600_000 ? 60_000 : 1_000;
      if (Math.floor(elapsed / unit) > Math.floor(previous / unit)) {
        displayedAt.current = reading;
        setNow(reading);
      }
      // A late callback shortens the next wait instead of shifting every later tick.
      timer = window.setTimeout(sync, unit - Math.max(0, elapsed) % unit);
    };
    const hide = () => { pageShown = false; sync(); };
    const show = () => { pageShown = true; sync(); };
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      const last = entries[entries.length - 1];
      if (last) { inView = last.isIntersecting; sync(); }
    });
    observer?.observe(node.current);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    sync();
    return () => {
      hide();
      observer?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [start, pausedMs, visible, format]);
  return stamp(Math.max(0, now - start - pausedMs), format, node);
}
