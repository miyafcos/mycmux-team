import { createContext, useContext, useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, Ellipsis } from "lucide-react";
import { useComposerStore } from "../../stores/composerStore";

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

export const ColumnNavigation = createContext<{ header: HTMLElement | null; footer: HTMLElement | null } | null>(null);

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

export function LatestRow({ away, unread, disabled, onLatest }: {
  away: boolean; unread: boolean; disabled?: boolean; onLatest: () => void;
}) {
  const targets = useContext(ColumnNavigation);
  const row = <div className="cmux-dashboard-chat-latest" data-following={!away} aria-live="polite">
    {away && <button type="button" aria-label="最新へ" title="最新へ" disabled={disabled}
      onMouseDown={event => event.preventDefault()} onClick={onLatest}>
      {unread && <strong>新しい返答</strong>}<ArrowDownToLine aria-hidden="true" />最新へ
    </button>}
  </div>;
  return targets ? targets.footer && createPortal(row, targets.footer) : row;
}
