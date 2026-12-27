import { Layers } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { seatWorkLabel } from "../../lib/seatPresentation";
import { dashboardBackgroundWork } from "./dashboardActivity";
import type { DashboardCardModel } from "./dashboardModel";
import "./BackgroundWorkBadge.css";

const kindLabels = { command: "コマンド", agent: "サブエージェント", monitor: "監視" };
const stop = (event: SyntheticEvent) => event.stopPropagation();

export function backgroundWorkKey(card: DashboardCardModel) {
  return [card.tab.id, card.tab.sessionId, card.brief?.agentSessionId, card.brief?.ptyGeneration].join(":");
}

type ListPin = { listPin?: RefObject<string | null> };

export function BackgroundWorkBadge({ card, listPin }: { card: DashboardCardModel } & ListPin) {
  const work = dashboardBackgroundWork(card);
  if (!work) return null;
  const key = backgroundWorkKey(card);
  return <WorkButton key={key} owner={key} listPin={listPin} {...work} />;
}

function WorkButton({ count, kinds, owner, listPin }:
  NonNullable<ReturnType<typeof dashboardBackgroundWork>> & ListPin & { owner: string }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const [mode, setMode] = useState<"closed" | "peek" | "pinned">("closed");
  const open = mode !== "closed";
  const pinned = mode === "pinned";
  const label = seatWorkLabel(count);
  const host = open ? button.current?.closest(".cmux-dashboard-view") ?? document.body : null;

  // Changing attention sections remounts the row. Restore only its own pin.
  useLayoutEffect(() => {
    if (listPin?.current === owner) setMode("pinned");
  }, [listPin, owner]);

  const close = useCallback(() => {
    if (listPin?.current === owner) listPin.current = null;
    setMode("closed");
  }, [listPin, owner]);

  const show = () => {
    window.clearTimeout(leaveTimer.current);
    const dashboard = button.current?.closest(".cmux-dashboard-view");
    if (dashboard?.querySelector('[data-dashboard-background-work][aria-pressed="true"]')) return;
    setMode(previous => previous === "closed" ? "peek" : previous);
  };
  const hide = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      setMode(previous => previous === "peek" ? "closed" : previous);
    }, 120);
  };

  // The list and column headers clip their contents. Keep the panel in the dashboard's theme.
  useLayoutEffect(() => {
    const trigger = button.current, list = panel.current;
    if (!host || !trigger || !list) return;
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const box = list.getBoundingClientRect();
      const top = Math.max(0, host.getBoundingClientRect().top) + 4;
      const bottom = window.innerHeight - box.height - 4;
      const below = anchor.bottom + 4;
      const y = below <= bottom ? below : anchor.top - box.height - 4;
      list.style.left = `${Math.max(4, Math.min(anchor.left, window.innerWidth - box.width - 4))}px`;
      list.style.top = `${Math.max(top, Math.min(y, bottom))}px`;
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(trigger);
    observer?.observe(list);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [host, count, kinds.length, pinned]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!button.current?.contains(target) && !panel.current?.contains(target)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Tab") return close();
      if (!pinned || event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("[aria-modal=true], [data-launcher-pane]")) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      button.current?.blur();
    };
    document.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(leaveTimer.current);
      document.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, pinned, close]);

  return <>
    <button
      ref={button} type="button" className="cmux-dashboard-background-work" title={open ? "" : label}
      data-dashboard-background-work="" data-dnd-ignore="true"
      aria-label={label} aria-expanded={open} aria-pressed={pinned}
      aria-controls={open ? id : undefined} aria-describedby={open ? id : undefined}
      onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
      onPointerDown={stop} onDoubleClick={stop}
      onClick={event => {
        event.stopPropagation();
        if (pinned) {
          close();
          event.currentTarget.blur();
        } else {
          if (listPin) listPin.current = owner;
          setMode("pinned");
        }
      }}
    >
      {count === null ? <Layers size={14} aria-hidden="true" /> : `${count}件`}
    </button>
    {host && createPortal(
      <div
        ref={panel} id={id} role="tooltip" className="cmux-dashboard-background-list"
        data-dashboard-background-list="" data-dnd-ignore="true"
        onMouseEnter={show} onMouseLeave={hide} onPointerDown={stop} onClick={stop} onDoubleClick={stop}
      >
        <strong>{label}</strong>
        <ul>{kinds.map(kind => <li key={kind}>{kindLabels[kind]}</li>)}</ul>
        <span>{pinned ? "固定中" : "押すと固定"}</span>
      </div>,
      host,
    )}
  </>;
}
