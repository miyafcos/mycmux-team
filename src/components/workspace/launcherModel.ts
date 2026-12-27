import type { ClaudeLaunchProfile, SavedClaudeLaunch } from "../../lib/claudeLaunchProfile";
/**
 * What the launcher pane lists, and how a query narrows it.
 *
 * Kept apart from the component so the two things that actually decide whether
 * the pane is usable — the display name a 240px column can hold, and what a
 * typed query matches — are testable without a DOM.
 *
 * The launch rows come from `AGENT_CATALOG`; this file adds only what the
 * catalog has no reason to carry: a short chip label and which mark to draw.
 */
import Fuse from "fuse.js";
import type { IFuseOptions } from "fuse.js";
import { AGENT_CATALOG, type AgentCatalogEntry } from "../../lib/agentCatalog";
import {
  checkGrokResume, getAgentConversationOwner, getWindowFragments, getWindowTabIndex, sessionOpenCheck,
  type CrsmSessionEntry, type LauncherDirEntry, type LauncherDirsView,
} from "../../lib/ipc";
import { openAgentResumeOwner, openSessionInWindow } from "../../lib/agentResumeOwner";
import { forgetSavedConversation } from "../../lib/liveAgentMetadata";
import { cliHasExited, usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { agentSessionIdentityKey, useWorkspaceListStore } from "../../stores/workspaceListStore";
import type { PaneTab } from "../../types";
import { canonicalPeerWindowTabs } from "../dashboard/peerWindowTabs";
import { WEB_PRESET_MARKS } from "../../lib/tabMark";
import { launcherStrings as S } from "./launcherStrings";

export interface LauncherLaunchItem {
  kind: "agent" | "web" | "shell";
  /** `MYCMUX_LAUNCH_TARGET` for agents; the web preset id for web rows. */
  target: string;
  /** The catalog's own row label. Queries match this, and it is the tooltip. */
  label: string;
  /** What the chip shows at 240px, where the full label does not fit. */
  short: string;
  /** The `kind` AgentKindIcon dispatches on. */
  iconKind: string;
}

export interface LauncherDirItem extends LauncherDirEntry {
  kind: "dir";
  mark?: string;
  exists: boolean;
}

/**
 * A session Ctrl+P could reopen, shown here as a shortcut to the few most
 * recent ones. The fields are flattened out of `CrsmSessionEntry` so search and
 * rendering treat every row the same way.
 */
export interface LauncherResumeItem {
  kind: "resume";
  /** CRSM session id, handed to the launcher as MYCMUX_SESSION_ID. */
  id: string;
  /** Which CLI to resume with — MYCMUX_RESUME. */
  agentKind: "claude" | "codex" | "claude-codex" | "grok";
  /** CRSM's own one-line name for the session. */
  label: string;
  /** First words of the conversation; the second line of the row. */
  preview: string;
  /** Working directory the session was in, restored on resume. */
  path: string;
  when: string;
  iconKind: string;
  profile?: ClaudeLaunchProfile;
}

export interface LauncherCommandItem {
  kind: "command";
  command: string;
}

export type LauncherSavedItem = { kind: "saved"; entry: SavedClaudeLaunch; label: string };

/** This shortcut delegates the choice of the last conversation to the CLI. */
export interface LauncherContinueItem {
  kind: "continue";
  /** `MYCMUX_LAUNCH_TARGET` both launchers dispatch on. */
  target: "grok-resume" | "agy-resume";
  /** The service visibility switch this row follows. */
  service: "grok" | "agy";
  /** agy has no tracked session kind. */
  agentKind?: "grok";
  label: string;
  preview: string;
  iconKind: string;
}

export function continueItems(): LauncherContinueItem[] {
  return [
    { kind: "continue", target: "grok-resume", service: "grok", agentKind: "grok", label: "Grok", preview: S.continuePreview, iconKind: "grok" },
    { kind: "continue", target: "agy-resume", service: "agy", label: "agy", preview: S.continuePreview, iconKind: "antigravity" },
  ];
}

export type LauncherItem = LauncherLaunchItem | LauncherDirItem | LauncherResumeItem | LauncherContinueItem | LauncherCommandItem | LauncherSavedItem;

/** Separate from the agent catalog: no service visibility or model choices. */
export function terminalLaunchItem(): LauncherLaunchItem {
  return { kind: "shell", target: "shell", label: S.terminal, short: S.terminal, iconKind: "shell" };
}

export type SpecRow = "account" | "model" | "effort" | "subagent" | "collab" | "launch" | "save" | `collab:${string}:model` | `collab:${string}:effort`;

export function specRowsFor(entry: { target?: string | null; models: readonly unknown[]; efforts: readonly string[] }, includeAccount = false, collaboration: SpecRow[] = []): SpecRow[] {
  const rows: SpecRow[] = includeAccount ? ["account", "model"] : ["model"];
  if (entry.efforts.length > 0) rows.push("effort");
  if (entry.target === "claude") rows.push("subagent", "collab", ...collaboration);
  rows.push("launch");
  if (entry.target === "claude") rows.push("save");
  return rows;
}

export function moveSpecRow(rows: readonly SpecRow[], current: SpecRow, step: 1 | -1): SpecRow {
  const index = Math.max(0, rows.indexOf(current));
  return rows[Math.max(0, Math.min(rows.length - 1, index + step))] ?? current;
}

export function cycleChoice(current: string, choices: readonly string[], step: 1 | -1): string {
  const values = ["", ...choices];
  const index = Math.max(0, values.indexOf(current));
  return values[(index + step + values.length) % values.length];
}

/**
 * Which mark a row gets. The web rows borrow the CLI marks where the vendor is
 * the same; Antigravity keeps its own, so `web-gemini` gets the Gemini spark
 * rather than the arch.
 *
 * The web half is derived from `WEB_PRESET_MARKS` rather than repeated, so a
 * launcher row and the tab it opens can never drift to different marks.
 */
const ICON_KINDS: Record<string, string> = {
  claude: "claude",
  codex: "codex",
  "claude-codex": "claude-codex",
  grok: "grok",
  agy: "antigravity",
  hermes: "hermes",
  omp: "omp",
  cursor: "cursor",
  ...Object.fromEntries(
    Object.entries(WEB_PRESET_MARKS).map(([presetId, mark]) => [`web-${presetId}`, mark.icon ?? mark.kind]),
  ),
};

/** The Web section heading already says " (Web)". */
export function shortLabel(entry: AgentCatalogEntry): string {
  if (entry.target === "web-browser") return S.browser;
  return entry.label.replace(/\s*\(Web\)$/, "");
}

export function launchItems(): LauncherLaunchItem[] {
  return AGENT_CATALOG.map((entry) => ({
    kind: entry.kind,
    target: entry.target,
    label: entry.label,
    short: shortLabel(entry),
    iconKind: ICON_KINDS[entry.target] ?? entry.agentKind ?? "",
  }));
}

export function dirMark(item: Pick<LauncherDirEntry, "source" | "signal" | "seen_at">): string | undefined {
  if (item.source === "manual" || !item.signal || !item.seen_at || !/^\d{4}-\d{2}-\d{2}$/.test(item.seen_at)) return undefined;
  const date = item.seen_at.slice(5).replace("-", "/");
  const dot = item.signal === "mention" || item.signal === "session" ? "\u25cf" : "";
  return `${dot}${date}`;
}

export function dirCandidateCount(view: LauncherDirsView | null): number {
  const scan = view?.doc.last_scan;
  if (!scan || typeof scan !== "object" || !("candidates" in scan)) return 0;
  return Array.isArray(scan.candidates) ? scan.candidates.length : 0;
}

export function dirSections(
  view: LauncherDirsView | null,
  hiddenIds: readonly string[] = [],
): Array<{ id: string; label: string; items: LauncherDirItem[] }> {
  if (!view) return [];
  const hidden = new Set(hiddenIds);
  const exists = new Map(view.entries_exist);
  return view.doc.sections.filter((section) => !hidden.has(section.id)).map((section) => {
    const entries = view.doc.entries.filter((entry) => entry.section === section.id);
    const manual = entries.filter((entry) => entry.source === "manual");
    const auto = entries.filter((entry) => entry.source === "auto").sort((a, b) =>
      (b.seen_at ?? "").localeCompare(a.seen_at ?? "") || b.added_at.localeCompare(a.added_at));
    return {
      id: section.id,
      label: section.label,
      items: [...manual, ...auto].map((entry) => ({
        ...entry, kind: "dir" as const, mark: dirMark(entry), exists: exists.get(entry.id) ?? true,
      })),
    };
  });
}

/**
 * Fuse with CrsmPalette's own options (threshold 0.35, ignoreLocation), so a
 * query that finds a thing in Ctrl+P finds it here too. Fuzzy is not
 * transliteration: `ひかり` matches ひかりスタ, `hikari` does not — the palette has
 * the same limit, which is the point of sharing the options.
 *
 * `label` is weighted above the chip label because S10 makes the catalog name
 * the thing a query is aimed at; the short label is searchable only so that
 * `cc` finds the `claude-codex` row.
 */
function fuseOptions<T>(): IFuseOptions<T> {
  return {
    threshold: 0.35,
    ignoreLocation: true,
    keys: [
      { name: "label", weight: 2 },
      { name: "short", weight: 1 },
      { name: "path", weight: 1 },
      // What a session is actually remembered by is its opening words, not the
      // generated label, so this carries real weight for resume rows.
      { name: "preview", weight: 1.5 },
    ],
  };
}

/**
 * A history row is the pair (service, id): Claude and Codex can hand out the
 * same id, so an id alone neither names one row nor works as a React key.
 */
export function resumeIdentityKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

/** Tabs of this window that keep the conversation of a CLI that has left them, as an interrupted reply does. */
function endedHistoryTabs(row: CrsmSessionEntry): PaneTab[] {
  const key = resumeIdentityKey(row.kind, row.id);
  return useWorkspaceListStore.getState().workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs)).filter(tab =>
    tab.agentAccountId == null && cliHasExited(tab.sessionId)
      && agentSessionIdentityKey(tab.agentKind, tab.agentSessionId, tab.claudeSessionId) === key);
}

/** A terminal whose reply was cut off, with no CLI in sight. It can also be one whose CLI is only starting. */
function showsCutReply(sessionId: string, live: { ptyAlive?: boolean; liveAgentKind?: string | null } | undefined): boolean {
  return Boolean(live?.ptyAlive) && !live?.liveAgentKind && useSessionAttentionStore.getState().seatBySession[sessionId]?.kind === "cut";
}

// A dormant tab still owns its conversation, even when no CLI process is visible. A shell its CLI has left does not.
export async function focusHistoryOwner(row: CrsmSessionEntry, current: () => boolean): Promise<boolean> {
  const [running, windows] = await Promise.all([
    getAgentConversationOwner(row.kind, row.id), getWindowTabIndex(),
  ]).catch(() => { throw new Error(S.resumeCheckFailed); });
  if (!current()) return true;
  const workspaces = useWorkspaceListStore.getState().workspaces;
  const key = resumeIdentityKey(row.kind, row.id);
  const matches = (tab: PaneTab) => !tab.lifecycle && (running
    ? tab.sessionId === running
    : tab.agentAccountId == null && agentSessionIdentityKey(tab.agentKind, tab.agentSessionId, tab.claudeSessionId) === key);
  const ended = running ? [] : endedHistoryTabs(row);
  const local = workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs)).find(tab => matches(tab) && !ended.includes(tab));
  if (local) {
    if (local.agentAccountId != null) throw new Error(S.resumeWrongAccount);
    await openAgentResumeOwner(local.sessionId).catch(() => { throw new Error(S.resumeCheckFailed); });
    // Whether its CLI has left is known only while this page lasts, and only in the window that saw it.
    if (!running && showsCutReply(local.sessionId, usePaneMetadataStore.getState().volatileMetadata[local.sessionId])) {
      throw new Error(S.resumeTabWithoutAgent);
    }
    return true;
  }

  const peer = canonicalPeerWindowTabs(windows, workspaces).find(candidate => matches(candidate.tab));
  // A running session with no tab can be reopened through the launcher's conflict panel.
  if (!peer) return false;
  if (peer.pending) throw new Error(S.resumeCheckFailed);
  // The compact window index omits account IDs. Only fetch the full layout for a match.
  const fragments = await getWindowFragments().catch(() => { throw new Error(S.resumeCheckFailed); });
  if (!current()) return true;
  const tab = fragments.find(f => !f.pending && f.window_label === peer.windowLabel)?.workspaces
    .flatMap(ws => ws.panes.flatMap(pane => pane.tabs ?? []))
    .find(t => t.session_id === peer.tab.sessionId && t.tab_id === peer.tab.id);
  if (!tab || (!running && agentSessionIdentityKey(tab.agent_kind ?? undefined, tab.agent_session_id ?? undefined,
    tab.claude_session_id ?? undefined) !== key)) throw new Error(S.resumeCheckFailed);
  if (tab.agent_account_id != null) throw new Error(S.resumeWrongAccount);
  await openSessionInWindow(peer.windowLabel, peer.tab.sessionId).catch(() => { throw new Error(S.resumeCheckFailed); });
  // Only that window can take the conversation off its shell.
  if (!running && showsCutReply(peer.tab.sessionId, peer)) throw new Error(S.resumeTabWithoutAgent);
  return true;
}

const SESSION_VALIDATE_TIMEOUT_MS = 6000;

async function checkRecord(row: CrsmSessionEntry, cwd: string) {
  let timer: number | undefined;
  try {
    return await Promise.race([
      sessionOpenCheck({ ...row, cwd }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(reject, SESSION_VALIDATE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    throw new Error(S.resumeCheckFailed);
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkedHistoryFolder(row: CrsmSessionEntry, current: () => boolean): Promise<{
  cwd: string;
  launchEnv: Record<string, string>;
} | null> {
  if (row.account_id != null) throw new Error(S.resumeWrongAccount);
  if (await focusHistoryOwner(row, current)) return null;
  const cwd = row.kind === "grok" ? await checkGrokResume(row.id) : row.cwd;
  if (!current()) return null;
  const result = await checkRecord(row, cwd);
  if (!current()) return null;
  if (result.status === "already_open") {
    if (!await focusHistoryOwner(row, current)) throw new Error(S.resumeCheckFailed);
    return null;
  }
  if (result.status !== "ready") {
    const hint = result.status === "missing_record" ? "。一覧を開き直してください。"
      : result.status === "missing_folder" && row.kind !== "claude" ? "。フォルダを戻してから、もう一度選んでください。" : "";
    throw new Error(result.message + hint);
  }
  // Claude may have changed directories after the project record was created.
  const claude = row.kind === "claude" || row.kind === "claude-codex";
  if (result.kind !== row.kind || result.id !== row.id || result.account_id !== null
    || !result.cwd || (!claude && result.cwd !== cwd)) {
    throw new Error(S.resumeCheckFailed);
  }
  const launchEnv: Record<string, string> = {};
  if (result.codex_source != null) {
    if (row.kind !== "codex" || !result.codex_source || result.codex_source !== row.source_path) {
      throw new Error(S.resumeCheckFailed);
    }
    launchEnv.MYCMUX_CODEX_LIST_SOURCE = result.codex_source;
  }
  // The record check may have taken long enough for another window to open it.
  if (await focusHistoryOwner(row, current)) return null;
  // The new tab takes the conversation over. Two tabs that keep it would both resume it after a restart.
  for (const tab of endedHistoryTabs(row)) forgetSavedConversation(tab.sessionId);
  return { cwd: result.cwd, launchEnv };
}

export function searchItems<T extends LauncherItem>(items: readonly T[], query: string): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...items];
  const fuse = new Fuse([...items], fuseOptions<T>());
  return fuse.search(trimmed).map((result) => result.item);
}

/**
 * The last couple of path segments — "ひかりスタ/数学" out of a Dropbox path
 * nobody reads in full. Used to name a resume row: CRSM's own `label` is the
 * opening prompt again, so putting it on both lines said the same thing twice.
 */
/**
 * Trim a CRSM preview down to something a 240px line can say.
 *
 * The raw value is the whole opening turn: a "user:" prefix on every row, the
 * harness's own `<local-command-caveat>` block when the session began with a
 * slash command, and hundreds of characters of spec after that. None of it
 * helps someone recognise the session, and Fuse scans every character of it.
 */
export function previewLine(raw: string, max = 120): string {
  return raw
    .replace(/^\s*(user|assistant)\s*:\s*/i, "")
    .replace(/<\/?[a-z][a-z0-9-]{0,40}>/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function tailPath(path: string, segments = 2): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.slice(-segments).join("/");
}

/**
 * Middle ellipsis: `北斗学院/ひかりスタ/数学` is identified by its tail, so cutting
 * the end would make two rows indistinguishable (S6).
 */
export function middleEllipsis(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 1) return "\u2026";
  const head = Math.ceil((max - 1) / 2);
  const tail = max - 1 - head;
  return `${chars.slice(0, head).join("")}\u2026${tail > 0 ? chars.slice(chars.length - tail).join("") : ""}`;
}
