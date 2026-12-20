import { createContext, useContext, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, Ellipsis } from "lucide-react";

export const ColumnNavigation = createContext<{ header: HTMLElement | null; footer: HTMLElement | null } | null>(null);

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
      }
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
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}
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
