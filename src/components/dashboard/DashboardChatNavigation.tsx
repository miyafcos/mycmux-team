import { createContext, useCallback, useContext, useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, ChevronDown, ChevronUp, Ellipsis } from "lucide-react";
import { useComposerStore } from "../../stores/composerStore";
import { atTranscriptBottom } from "./useTranscriptScrollIntent";

// Watch the receipt transition, not the draft or the time of a send attempt.
// An echo can remove the in-flight receipt before the PTY acknowledgment arrives.
export function useDashboardSend(sessionId: string | null | undefined, onSent: () => void) {
  useLayoutEffect(() => {
    if (!sessionId) return;
    return useComposerStore.subscribe((state, previous) => {
      const before = previous.dashboardOptimisticMessagesBySession[sessionId];
      const after = state.dashboardOptimisticMessagesBySession[sessionId];
      if (!before || before === after) return;
      const echo = state.dashboardEchoesBySession[sessionId] !== previous.dashboardEchoesBySession[sessionId];
      if (before.some(message => {
        if (message.state !== "sending") return false;
        const receipt = after?.find(item => item.id === message.id);
        return receipt ? receipt.state === "sent" && !receipt.error : echo;
      })) onSent();
    });
  }, [sessionId, onSent]);
}

/** Where a column keeps the buttons that move through its conversation. A tab has none: they are in its menu. */
export const ColumnNavigation = createContext<{ header: HTMLElement | null } | null>(null);

// Transcript buttons use a portal, so both React handlers navigate the same DOM group.
function moveActionFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
  if (!["Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  const group = event.currentTarget.closest(".cmux-dashboard-chat-actions[data-open=true]");
  if (!group) return;
  const buttons = [...group.querySelectorAll<HTMLButtonElement>("button:enabled")]
    .filter(button => !button.closest(".cmux-dashboard-more"));
  if (!buttons.length) return;
  event.preventDefault();
  event.stopPropagation();
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const last = buttons.length - 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? last
    : event.key === "ArrowUp" ? (current <= 0 ? last : current - 1) : (current + 1) % buttons.length;
  buttons[next]?.focus();
}

/** The extra controls take the title's space while open, keeping the transcript stationary. */
export function ColumnActions({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  return <div className="cmux-dashboard-chat-actions" data-open={open} id={id} role="group" aria-label="列の操作"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (open && event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      } else moveActionFocus(event);
    }}
    onClickCapture={event => {
      const button = (event.target as Element).closest("button");
      if (open && button && button !== toggle.current) {
        setOpen(false);
        toggle.current?.focus();
      }
    }}>
    <span className="cmux-dashboard-more">
      <button type="button" ref={toggle} className="cmux-dashboard-chat-header-action cmux-dashboard-chat-header-btn"
        aria-label="会話の移動と列の操作" title="会話の移動と列の操作" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}><Ellipsis aria-hidden="true" /></button>
    </span>
    {children}
  </div>;
}

export function ConversationActions({ children }: { children: ReactNode }) {
  const targets = useContext(ColumnNavigation);
  // Portal events bubble through the transcript, not the header's React tree.
  const close = () => {
    const toggle = targets?.header?.parentElement?.querySelector<HTMLButtonElement>(".cmux-dashboard-more button[aria-expanded=true]");
    if (toggle) { toggle.focus(); toggle.click(); }
  };
  const steps = <div className="cmux-dashboard-chat-navigation" role="group" aria-label="会話の移動"
    onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
      else moveActionFocus(event);
    }}
    onClick={close}>{children}</div>;
  return targets ? targets.header && createPortal(steps, targets.header) : steps;
}

const keepFocus = (event: MouseEvent) => event.preventDefault();

// A search can pause following without moving the last line off screen.
export function useConversationBottom() {
  const [atBottom, setAtBottom] = useState(false);
  const measureBottom = useCallback((node: HTMLElement) => {
    setAtBottom(node.clientHeight > 0 && atTranscriptBottom(node));
  }, []);
  return { atBottom, measureBottom };
}

/** Floats over a conversation while it is scrolled away from its end. */
export function ConversationJumps({ away, unread, disabled, onLatest, onPrevious, onNext }: {
  away: boolean; unread: boolean; disabled?: boolean; onLatest: () => void;
  /** Left out while there is nowhere to go. */
  onPrevious?: () => void; onNext?: () => void;
}) {
  return <div className="cmux-dashboard-chat-latest" data-following={!away}>
    <span className="cmux-dashboard-sr-only" role="status">{away && unread ? "新しい返答" : ""}</span>
    {away && <>
      <button type="button" aria-label="前の指示へ" title="前の指示へ" disabled={!onPrevious} onMouseDown={keepFocus} onClick={onPrevious}><ChevronUp aria-hidden="true" /></button>
      <button type="button" aria-label="次の指示へ" title="次の指示へ" disabled={!onNext} onMouseDown={keepFocus} onClick={onNext}><ChevronDown aria-hidden="true" /></button>
      <button type="button" aria-label="最新へ" title="最新へ" disabled={disabled} onMouseDown={keepFocus} onClick={onLatest}>
        {unread && <strong>新しい返答</strong>}<ArrowDownToLine aria-hidden="true" />最新へ
      </button>
    </>}
  </div>;
}
