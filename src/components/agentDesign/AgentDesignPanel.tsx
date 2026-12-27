import { useEffect } from "react";
import { focusController } from "../../lib/focusController";
import { useUiStore } from "../../stores/uiStore";
import { OverlayShell } from "../common/OverlayShell";
import { AgentDesignView, type AgentDesignViewProps } from "./AgentDesignView";
import { agentDesignStrings as s } from "./agentDesignStrings";
export interface AgentDesignPanelProps extends AgentDesignViewProps { open: boolean; closing?: boolean }
export function AgentDesignPanel({ open, closing = false, ...view }: AgentDesignPanelProps) {
  useEffect(() => {
    const sessionId = useUiStore.getState().activePaneId;
    // After the fade, OverlayShell restores the clicked titlebar button first.
    return () => queueMicrotask(() => {
      const trigger = document.activeElement;
      if (sessionId && trigger?.matches('button[aria-controls="agent-design-panel"]')) {
        focusController.focusSessionSoon(sessionId, {
          requireEligibleTerminal: true,
          requireRegisteredTarget: true,
          focusGuard: () => document.activeElement === trigger,
        });
      }
    });
  }, []);
  return <OverlayShell open={open} closing={closing} onClose={view.onClose} size="full" ariaLabel={s.title} id="agent-design-panel" closeOnEscape={false}><AgentDesignView {...view} active={open && !closing} /></OverlayShell>;
}
