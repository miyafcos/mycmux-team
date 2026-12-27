import type { LiveSessionBrief, SemanticEventEnvelope, TranscriptDescriptor } from "../../lib/livebrief";
import { descriptorKey, type HistoryState } from "../../stores/transcriptHistoryStore";
import { scanForApproval } from "../../lib/approvalScan";
import { findComposer, WORKING_INDICATOR_PATTERNS } from "../../lib/workingIndicators";

export function isAgentConversationKind(kind: string | null | undefined): boolean {
  return kind === "claude" || kind === "codex" || kind === "claude-codex" || kind === "grok";
}

export type ConversationFallback = "empty" | "missing" | "unsupported" | "unreadable" | "partial" | "loading";
export function conversationFallback({ agentKind, brief, events, archiveEnabled, descriptor, history, resumedCodexId }: {
  agentKind: string;
  resumedCodexId?: string;
  brief?: LiveSessionBrief;
  events: readonly SemanticEventEnvelope[];
  archiveEnabled: boolean;
  descriptor: TranscriptDescriptor | null;
  history: HistoryState | null;
}): ConversationFallback | null {
  if (!isAgentConversationKind(agentKind)) return "unsupported";
  // Tool calls and results count although they draw nothing: a long tool-only
  // stretch must not send the tab back to the terminal.
  const readable = Boolean(archiveEnabled && descriptor && history?.status === "ready" && !history.error
    && descriptorKey(history.descriptor) === descriptorKey(descriptor)
    && history.items.some(item => item.kind !== "diagnostic" && item.kind !== "source"));
  if (brief && !["live", "ended"].includes(brief.telemetryHealth)) {
    const notFound = brief.telemetryHealth === "unavailable" && brief.telemetryDetail === "recordNotFound";
    // The brief can go on missing a new record for 30 seconds after the archive has opened that very record.
    if (notFound && readable && brief.agentSessionId === descriptor?.expectedAgentSessionId) return null;
    if (brief.telemetryHealth !== "unlinked" && !notFound) return "unreadable";
    // An unlinked brief has no ID. Only a matching resume and a failed read can distinguish it from startup.
    // Each automatic retry clears the error for a moment; the notice must not come and go with it.
    const failure = history?.status === "opening" ? history.retrying : history?.status === "error" ? history.error : null;
    const failedResume = agentKind === "codex" && archiveEnabled && resumedCodexId
      && descriptor?.expectedAgentKind === "codex" && descriptor.expectedAgentSessionId === resumedCodexId
      && (!brief.ptySessionId || brief.ptySessionId === descriptor.ptySessionId)
      && (!brief.agentKind || brief.agentKind === agentKind)
      && (!brief.agentSessionId || brief.agentSessionId === resumedCodexId)
      && history && descriptorKey(history.descriptor) === descriptorKey(descriptor)
      && ["recordMissing", "unlinked", "readError", "permissionDenied", "ambiguousSource", "identityMismatch", "sourceChanged"].includes(failure ?? "");
    if (!failedResume) return "empty";
    return failure === "recordMissing" || failure === "unlinked" ? "missing" : "unreadable";
  }
  if (archiveEnabled) {
    if (!descriptor) return "missing";
    if (!history) return "loading";
    if (descriptorKey(history.descriptor) !== descriptorKey(descriptor)) return "loading";
    const failure = history.error ?? (history.status === "opening" ? history.retrying : null);
    if (failure === "unsupportedAgent") return "unsupported";
    if (failure === "recordMissing" || failure === "unlinked") return "missing";
    if (failure || history.status === "frozen" || history.status === "closed") return "unreadable";
    if (history.status !== "ready") return "loading";
    if (readable) return null;
    if (history.pages.some(page => page.diagnostics.length > 0)
      || history.items.some(item => item.kind === "diagnostic" || item.kind === "source")) return "partial";
    return "empty";
  }
  // As in the archive, tool work alone is still a conversation.
  const hasConversation = events.some(event => ["userMessage", "agentMessage", "question", "toolStart", "toolEnd"].includes(event.kind.type));
  if (brief?.namingPlan?.coverage.sourceUnknown && !hasConversation) return "partial";
  if (!brief || !hasConversation) return "empty";
  return null;
}

// The reply field of a conversation without a record types straight into the terminal. It opens only on
// proof that the CLI waits at an empty input box; anything not recognised keeps the terminal.
const SIGNED_OUT = /\/login\b|not logged in|invalid api key/i;
const STARTUP_DIALOG = /do you trust|trust (?:this folder|the files|the contents)|safety check|select (?:a )?login method|sign in with|paste code here/i;
// A notice of a new version is not here: it can appear seconds after the start, beside an input box that still waits.
const NOT_WAITING = /press enter to|enter to (?:select|confirm|continue)|esc to cancel|^(?:│\s*)?[❯›>▶]\s*\d+[.)]\s|model:\s+loading|^(?:•\s*)?(?:loading\b|waiting for startup)/i;
// Grok is left out: no capture of its startup, login or trust screens to check against.
const FIRST_PROMPT_BANNERS: Record<string, RegExp> = {
  claude: /Claude Code v\d/, "claude-codex": /Claude Code v\d/, codex: />_ OpenAI Codex \(v\d/,
};

/** True when the screen shows a newly started CLI waiting for its first message. */
export function awaitsFirstPrompt(agentKind: string, rows: readonly string[]): boolean {
  const banner = FIRST_PROMPT_BANNERS[agentKind];
  if (!banner) return false;
  let start = rows.length - 1;
  while (start >= 0 && !banner.test(rows[start])) start -= 1;
  if (start < 0) return false;
  // Rows above the newest banner are history: an answered trust question stays in scrollback.
  const screen = rows.slice(start);
  if (screen.some(row => SIGNED_OUT.test(row) || STARTUP_DIALOG.test(row) || NOT_WAITING.test(row) || WORKING_INDICATOR_PATTERNS.some(pattern => pattern.test(row)))
    || scanForApproval([...screen])) return false;
  const box = findComposer(screen);
  const codex = agentKind === "codex";
  if (!box?.ready || !(codex ? /^[›»]/ : /^❯/).test(screen[box.start + 1] ?? "")) return false;
  // Claude draws a suggestion inside an empty box.
  if (box.input && !(!codex && /^Try ".*"$/.test(box.input))) return false;
  // A prompt or a reply above the box means a continued conversation.
  return !screen.slice(0, box.start).some(row => /^(?:[❯›»]\s*\S|[●⏺]\s|Worked for )/.test(row));
}

/** After the first send the screen is busy; only a trust or login dialog ends the conversation view. */
export function showsStartupDialog(rows: readonly string[]): boolean {
  const banners = Object.values(FIRST_PROMPT_BANNERS);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (banners.some(banner => banner.test(row))) break;
    // An old box can survive a login failure. A request can also mention /login.
    if (SIGNED_OUT.test(row) && !/^[❯›»]\s/.test(row)) return true;
    // A selected option starts with the action; a reply may just quote it.
    const marker = /^[❯›»●⏺•]\s+(?:\d+[.)]\s+)?/.exec(row);
    if (marker ? row.search(STARTUP_DIALOG) === marker[0].length : STARTUP_DIALOG.test(row)) return true;
  }
  return false;
}
