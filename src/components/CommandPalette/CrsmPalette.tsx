import { ClaudeLaunchBadge } from "../layout/ClaudeLaunchBadge";
import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { warnIfCodexOwnerUnknown } from "../../lib/codexHookNotice";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { flushSync } from "react-dom";
import Fuse from "fuse.js";
import { homeDir } from "@tauri-apps/api/path";
import {
  crsmCreateHandoff,
  crsmListSessions,
  type CrsmHandoffTarget,
  type CrsmSessionEntry,
  type CrsmSessionList,
  type CrsmCacheMetadata,
} from "../../lib/ipc";
import {
  usePaneMetadataStore,
  useUiStore,
  useWorkspaceLayoutStore,
} from "../../stores/workspaceStore";
import { paneContainsSession, useWorkspaceListStore } from "../../stores/workspaceListStore";
import { createWorkspaceAtCwd } from "../../lib/workspaceBootstrap";
import { beginLayoutOperation, isPreparingLayoutQuit } from "../../lib/layoutQuit";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { useCliAccountStore } from "../../stores/cliAccountStore";
import { OVERLAY_EXIT_MS, useDeferredUnmount } from "../../hooks/useDeferredUnmount";
import { KIND_COLORS } from "../../lib/agentKindColors";
import { DocumentIcon, PencilIcon, TaskIcon } from "../icons/ChromeIcons";
import { openTabSweepInDashboard } from "../layout/tabSweep";
import { captureInputFocusReturn, focusController } from "../../lib/focusController";
import { confirmationCovers, frontDialog, isolateOverlayBackground } from "../../lib/overlayIsolation";
import { formatShortcutLabel } from "../../lib/keybindings";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { resumeStrings } from "../workspace/terminalPaneStrings";
import { launcherStrings } from "../workspace/launcherStrings";
import { checkedHistoryFolder, focusHistoryOwner } from "../workspace/launcherModel";
import { liveHandoffLaunchSpecEnv } from "../../lib/handoffLaunchSpec";
import { AGENT_DISPLAY_NAMES } from "../../lib/agentDisplayKind";
import "./CrsmPalette.css";

interface CrsmPaletteProps {
  open: boolean;
  onClose: () => void;
}

function moveKindRadio(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  if (!frontDialog()?.contains(event.currentTarget)) return;
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='radio']:not(:disabled)"));
  const index = radios.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0 || radios.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  const next = radios[(index + (event.key === "ArrowRight" ? 1 : -1) + radios.length) % radios.length];
  next.focus();
  next.click();
}

type TargetKind = CrsmSessionEntry["kind"];
type OpenTargetKind = CrsmHandoffTarget;
type SessionFilterKind = "all" | TargetKind;

const OPEN_TARGETS: TargetKind[] = ["claude", "codex", "claude-codex", "grok"];
const HANDOFF_ONLY_TARGETS: OpenTargetKind[] = ["agy"];
const SESSION_FETCH_LIMIT_INITIAL = 1000;
const SESSION_FETCH_LIMIT_DEEP = 10000;
const ITEM_HEIGHT = 48;
const LOAD_MORE_HEIGHT = 38;
const TOP_CWD_CHIPS = 8;
const STR_DEEP_SEARCH_CTA = "\u904e\u53bb\u5206\u3082\u8aad\u307f\u8fbc\u3093\u3067\u691c\u7d22";

export type CrsmEscapeAction = "clear-query" | "close";
export type CrsmPageJumpKey = "PageUp" | "PageDown" | "Home" | "End";

export function resolveCrsmEscapeAction(query: string): CrsmEscapeAction {
  return query.length > 0 ? "clear-query" : "close";
}

export function matchesTabSweepCommand(query: string): boolean {
  const normalized = query.trim().toLocaleLowerCase().replace(/\s+/g, "");
  if (!normalized) return false;
  return ["タブ掃除", "tabsweep"].some((term) => term.includes(normalized));
}

export function pageJumpIndex(
  currentIndex: number,
  key: CrsmPageJumpKey,
  itemCount: number,
  viewportHeight: number,
  itemHeight = ITEM_HEIGHT,
): number {
  const lastIndex = Math.max(itemCount - 1, 0);
  if (key === "Home") return 0;
  if (key === "End") return lastIndex;
  const pageSize = Math.max(1, Math.floor(viewportHeight / itemHeight));
  const nextIndex = currentIndex + (key === "PageDown" ? pageSize : -pageSize);
  return Math.min(Math.max(nextIndex, 0), lastIndex);
}

export function sortSessionsByLastActivity<
  T extends { last_activity: string | null | undefined },
>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => {
    const ta = Date.parse(a.last_activity ?? "") || 0;
    const tb = Date.parse(b.last_activity ?? "") || 0;
    return tb - ta;
  });
}

const SEARCH_THRESHOLD = 0.35;

// Fuse ignores location here. Myers' bit vectors test substring edit distance
// in one pass, without allocating a match mask for every character of a preview.
function matchChunk(pattern: string) {
  const errors = Math.floor(pattern.length * SEARCH_THRESHOLD);
  if (!errors) return (text: string) => text.includes(pattern);
  const masks = new Map<number, number>();
  const last = 1 << (pattern.length - 1);
  for (let i = 0; i < pattern.length; i++) {
    const code = pattern.charCodeAt(i);
    masks.set(code, (masks.get(code) ?? 0) | (1 << i));
  }
  return (text: string) => {
    if (text.length < pattern.length - errors) return false;
    if (text.includes(pattern)) return true;
    let positive = -1, negative = 0, distance = pattern.length;
    for (let i = 0; i < text.length; i++) {
      const equal = masks.get(text.charCodeAt(i)) ?? 0;
      const vertical = equal | negative;
      const horizontal = (((equal & positive) + positive) ^ positive) | equal;
      const add = negative | ~(horizontal | positive);
      const subtract = positive & horizontal;
      if (add & last) distance++;
      if (subtract & last) distance--;
      if (distance <= errors) return true;
      // A free prefix lets the match start anywhere in this field.
      positive = (subtract << 1) | ~(vertical | (add << 1));
      negative = (add << 1) & vertical;
    }
    return false;
  };
}

function historyMatcher(query: string) {
  const pattern = query.toLowerCase();
  // Fuse accepts any 32-code-unit chunk, overlapping the tail if necessary.
  const chunks = new Set<string>();
  for (let end = 32; end < pattern.length; end += 32) chunks.add(pattern.slice(end - 32, end));
  chunks.add(pattern.slice(-32));
  const matches = [...chunks].map(matchChunk);
  const field = (value: string) => {
    if (!value?.trim()) return false;
    const text = value.toLowerCase();
    return matches.some(test => test(text));
  };
  return (row: CrsmSessionEntry) =>
    field(row.label) || field(row.cwd) || field(row.id) || field(row.kind) || field(row.preview);
}

function useHistorySearch(ordered: CrsmSessionEntry[], query: string) {
  const [result, setResult] = useState<{
    ordered: CrsmSessionEntry[]; query: string; rows: CrsmSessionEntry[];
  } | null>(null);
  useEffect(() => {
    if (!query) {
      setResult(null);
      return;
    }
    const matches = historyMatcher(query);
    const rows: CrsmSessionEntry[] = [];
    let cursor = 0;
    let timer: number | undefined;
    function scan() {
      const deadline = performance.now() + 8;
      // Avoid hundreds of nested timer delays after loading older history.
      const smallPage = query.length > 1 && ordered.length <= SESSION_FETCH_LIMIT_INITIAL;
      const end = Math.min(ordered.length, cursor + (smallPage ? 64 : 512));
      while (cursor < end) {
        const row = ordered[cursor++];
        if (matches(row)) rows.push(row);
        if (performance.now() >= deadline) break;
      }
      if (cursor < ordered.length) timer = window.setTimeout(scan, 0);
      else setResult({ ordered, query, rows });
    }
    scan();
    return () => window.clearTimeout(timer);
  }, [ordered, query]);
  const current = query && result?.ordered === ordered ? result : null;
  return {
    listed: current?.rows ?? ordered,
    displayedQuery: current?.query ?? "",
    searching: !!query && current?.query !== query,
  };
}

function highlightedLabel(
  labelValue: string | null,
  ranges: readonly (readonly [number, number])[] | undefined,
): ReactNode {
  const label = labelValue ?? "";
  if (!ranges?.length) return label;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) {
      parts.push(<span key={`plain-${cursor}`}>{label.slice(cursor, start)}</span>);
    }
    parts.push(
      <span key={`match-${start}`} className="cmux-match">
        {label.slice(start, end + 1)}
      </span>,
    );
    cursor = end + 1;
  }
  if (cursor < label.length) {
    parts.push(<span key={`plain-${cursor}`}>{label.slice(cursor)}</span>);
  }
  return <>{parts}</>;
}

import { launcherTabStrings } from "../settings/tabs/launcherTabStrings";

const SOURCE_LABELS: Record<string, string> = {
  "claude-live": launcherTabStrings.crsmSourceClaudeLive,
  "claude-index": launcherTabStrings.crsmSourceClaudeIndex,
  "codex-jsonl": "codex",
  "codex-state": "Codex の履歴",
  "grok-summary": "会話の要約",
  "claude-codex-jsonl": launcherTabStrings.crsmSourceClaudeCodex,
};

function sourceShort(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

interface PreviewTurn {
  role: "user" | "assistant" | "other";
  text: string;
}

function splitPreviewTurns(preview: string): PreviewTurn[] {
  if (!preview) return [];
  const parts = preview.split(/\n(?=(?:user|assistant): )/);
  const out: PreviewTurn[] = [];
  for (const raw of parts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(user|assistant): ([\s\S]*)$/);
    if (m) {
      out.push({ role: m[1] as "user" | "assistant", text: m[2].trim() });
    } else {
      out.push({ role: "other", text: trimmed });
    }
  }
  return out;
}

const LIST_OVERSCAN = 6;
const LIST_VIEWPORT_FALLBACK = 420;
const HANDOFF_TIMEOUT_MS = 9000;
const SESSION_FILTER_LABELS: Record<SessionFilterKind, string> = {
  "all": "すべて",
  "claude": AGENT_DISPLAY_NAMES.claude,
  "codex": AGENT_DISPLAY_NAMES.codex,
  "claude-codex": AGENT_DISPLAY_NAMES["claude-codex"],
  "grok": AGENT_DISPLAY_NAMES.grok,
};

function agentTitle(kind: OpenTargetKind): string {
  return kind === "agy" ? AGENT_DISPLAY_NAMES.antigravity : AGENT_DISPLAY_NAMES[kind];
}

function agentBadge(kind: OpenTargetKind): string {
  return agentTitle(kind);
}

function handoffRestriction(session: CrsmSessionEntry | undefined): string | null {
  if (session?.kind === "grok") return "本文を読めないため、ほかの AI に引き継げません";
  if (session?.kind === "codex" && (session.compressed || session.transcript_path?.endsWith(".jsonl.zst"))) {
    return "記録が圧縮されているため、ほかの AI に引き継げません";
  }
  return null;
}

function agentSubtitle(session: CrsmSessionEntry | undefined, target: OpenTargetKind): string {
  if (!session) return `${agentBadge(target)}で開く`;
  if (session.kind === target) return `${agentBadge(target)}の履歴を開く`;
  if (handoffRestriction(session)) return "";
  return `${agentBadge(session.kind)}から引き継ぐ`;
}

function targetSummary(session: CrsmSessionEntry | undefined, target: OpenTargetKind): string {
  if (!session) return "";
  const restriction = handoffRestriction(session);
  if (restriction) return restriction;
  if (session.kind === target) return `${agentTitle(target)}で開く`;
  return `${agentTitle(target)}へ引き継ぎ`;
}

/**
 * Every spelling of the home directory a session cwd may arrive in: the OS form
 * plus the Git-Bash `/c/Users/...` form, since sessions started from either shell
 * land in the same list.
 */
export function homePathVariants(home: string | null | undefined): string[] {
  const trimmed = (home ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return [];
  const variants = new Set<string>([trimmed]);
  const windowsDrive = trimmed.match(/^([A-Za-z]):[\\/](.*)$/);
  if (windowsDrive) {
    const [, drive, rest] = windowsDrive;
    const withSlashes = rest.replace(/\\/g, "/");
    variants.add(`${drive}:\\${withSlashes.replace(/\//g, "\\")}`);
    variants.add(`${drive}:/${withSlashes}`);
    variants.add(`/${drive.toLowerCase()}/${withSlashes}`);
  }
  return [...variants];
}

/**
 * Pure display helper: `homePaths` comes from `homePathVariants` at runtime, so
 * an unknown home simply degrades to the last path segment.
 */
export function shortenCwd(cwd: string, homePaths: readonly string[] = []): string {
  if (!cwd) return "";
  for (const home of homePaths) {
    if (!home) continue;
    if (cwd === home) return "~";
    if (!cwd.startsWith(home + "\\") && !cwd.startsWith(home + "/")) continue;
    const parts = cwd.slice(home.length + 1).split(/[\\/]/);
    if (parts.length <= 2) return parts.join("/");
    return ".../" + parts.slice(-2).join("/");
  }
  const seg = cwd.split(/[\\/]/);
  return seg[seg.length - 1] || cwd;
}

let cachedHomePathVariants: string[] = [];
let homePathVariantsRequest: Promise<string[]> | null = null;

function loadHomePathVariants(): Promise<string[]> {
  if (!homePathVariantsRequest) {
    homePathVariantsRequest = (async () => {
      try {
        cachedHomePathVariants = homePathVariants(await homeDir());
      } catch {
        // No Tauri path API (or no resolvable home): keep the empty list, which
        // makes shortenCwd fall back to the plain last-segment form.
        cachedHomePathVariants = [];
      }
      return cachedHomePathVariants;
    })();
  }
  return homePathVariantsRequest;
}

/** Component-side wrapper around the pure `shortenCwd`. */
function useShortenCwd(): (cwd: string) => string {
  const [homePaths, setHomePaths] = useState<string[]>(cachedHomePathVariants);
  useEffect(() => {
    let cancelled = false;
    void loadHomePathVariants().then((variants) => {
      if (!cancelled) setHomePaths(variants);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return useMemo(() => (cwd: string) => shortenCwd(cwd, homePaths), [homePaths]);
}

function normalizeCwdKey(cwd: string | null | undefined): string {
  if (!cwd) return "";
  let path = cwd.trim().replace(/\\/g, "/");
  if (path.startsWith("//?/UNC/")) path = "//" + path.slice(8);
  else if (path.startsWith("//?/")) path = path.slice(4);
  const gitBashDrive = path.match(/^\/([a-zA-Z])\/(.*)$/);
  if (gitBashDrive) {
    path = `${gitBashDrive[1]}:/${gitBashDrive[2]}`;
  }
  const unc = path.startsWith("//");
  path = path.replace(/\/+/g, "/").replace(/\/$/, "");
  return (unc ? "/" : "") + path.toLowerCase();
}

// Group Windows path variants without folding distinct case-sensitive POSIX folders.
function cwdFilterKey(cwd: string): string {
  return /^(?:[a-z]:[\\/]|[\\/]{2}|\/[a-z]\/)/i.test(cwd) ? normalizeCwdKey(cwd) : cwd;
}

function formatDuration(startIso: string | null | undefined, endIso: string): string {
  if (!startIso) return "";
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e)) return "";
  const ms = Math.max(0, e - s);
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (days > 0) return `${days}d${hours}h${mins}m`;
  if (hours > 0) return `${hours}h${mins}m`;
  if (mins > 0) return `${mins}m`;
  return `${totalSec}s`;
}

function shortenPath(p: string, maxLen = 60): string {
  if (!p) return "";
  if (p.length <= maxLen) return p;
  return "..." + p.slice(p.length - (maxLen - 3));
}

function formatStamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  if (sameYear) return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const ms = Date.now() - t;
  if (ms < 0) return "now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}時間前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day}日前`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month}ヶ月前`;
  const year = Math.floor(day / 365);
  return `${year}年前`;
}

let cachedCrsmSessions: CrsmSessionEntry[] | null = null;
let cachedCrsmSessionsError: string | null = null;
let cachedCrsmSessionsFetchedAt = 0;
let cachedCrsmMetadata: CrsmCacheMetadata | undefined;
const crsmSessionsRequests = new Map<string, Promise<CrsmSessionEntry[]>>();

// The first page survives closing the palette, but must not cross test cases.
export function __resetCrsmSessionCacheForTests(): void {
  cachedCrsmSessions = null;
  cachedCrsmSessionsError = null;
  cachedCrsmSessionsFetchedAt = 0;
  cachedCrsmMetadata = undefined;
  crsmSessionsRequests.clear();
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timeoutId);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

function storeCrsmSessions(nextSessions: CrsmSessionList): void {
  // A slow cached read must not put deleted sessions back after a newer scan.
  if (nextSessions.cache && cachedCrsmMetadata
    && nextSessions.cache.cacheGeneratedAtMs < cachedCrsmMetadata.cacheGeneratedAtMs) return;
  cachedCrsmMetadata = nextSessions.cache;
  cachedCrsmSessions = nextSessions.length > SESSION_FETCH_LIMIT_INITIAL
    ? nextSessions.slice(0, SESSION_FETCH_LIMIT_INITIAL) : nextSessions;
  cachedCrsmSessionsError = null;
  cachedCrsmSessionsFetchedAt = Date.now();
}

function isSummaryOnlyClaudeSession(session: CrsmSessionEntry): boolean {
  return session.kind === "claude" && !session.transcript_path && Boolean(session.summary_file);
}

/**
 * Launch env for a handoff seat started from a history row. A seat whose source is the same
 * kind and still live starts on that source's model and effort; otherwise it is the plain
 * handoff env and the seat starts on the user's own config.
 */
export function buildCrsmHandoffLaunchEnv(
  session: Pick<CrsmSessionEntry, "kind" | "id">,
  targetKind: CrsmHandoffTarget,
  handoffPromptFile: string,
): Record<string, string> {
  return {
    // agy keeps no session identity, so it is named as a launch target instead.
    ...(targetKind === "agy" ? { MYCMUX_LAUNCH_TARGET: targetKind } : { MYCMUX_AGENT_KIND: targetKind }),
    MYCMUX_HANDOFF: targetKind,
    MYCMUX_HANDOFF_FROM: session.kind,
    MYCMUX_HANDOFF_PROMPT_FILE: handoffPromptFile,
    MYCMUX_HANDOFF_FROM_SESSION: session.id,
    MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
    ...(targetKind === "agy" ? {} : liveHandoffLaunchSpecEnv(session.kind, targetKind, session.id)),
  };
}

function sessionKey(session: CrsmSessionEntry | undefined): string | null {
  return session ? `${session.kind}:${session.id}` : null;
}

// Only the first page may outlive the palette.
function fetchCrsmSessions(refresh: boolean | "auto" = false): Promise<CrsmSessionEntry[]> {
  const key = String(refresh);
  let request = crsmSessionsRequests.get(key);
  if (!request) {
    request = crsmListSessions(undefined, SESSION_FETCH_LIMIT_INITIAL, refresh)
      .then((nextSessions) => {
        storeCrsmSessions(nextSessions);
        return cachedCrsmSessions ?? nextSessions;
      })
      .catch((error) => {
        if (cachedCrsmSessions) {
          cachedCrsmSessionsError = String(error);
          return cachedCrsmSessions;
        }
        throw error;
      })
      .finally(() => {
        crsmSessionsRequests.delete(key);
      });
    crsmSessionsRequests.set(key, request);
  }
  return request;
}

export function isCrsmCacheFresh(cache: CrsmCacheMetadata | undefined, elapsedMs = 0): boolean {
  return Boolean(cache && Number.isFinite(cache.cacheAgeMs) && cache.cacheAgeMs >= 0
    && cache.cacheAgeMs + Math.max(0, elapsedMs) < cache.cacheTtlMs);
}

export function autoRefreshCrsmSessions(): Promise<CrsmSessionEntry[]> {
  if (cachedCrsmSessions && !cachedCrsmMetadata?.refreshing && (cachedCrsmMetadata?.cacheTtlMs == null
    || isCrsmCacheFresh(cachedCrsmMetadata, Date.now() - cachedCrsmSessionsFetchedAt))) {
    return Promise.resolve(cachedCrsmSessions);
  }
  // Recheck the server snapshot before scanning: the background job may have
  // completed since the cached response. If it is still running, join it.
  return fetchCrsmSessions("auto");
}

export function preloadCrsmSessions(): void {
  if (cachedCrsmSessions || crsmSessionsRequests.size > 0 || typeof window === "undefined") return;
  const start = () => {
    void fetchCrsmSessions()
      .then(() => autoRefreshCrsmSessions().catch(() => undefined))
      .catch(() => undefined);
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(start, { timeout: 2500 });
  } else {
    window.setTimeout(start, 900);
  }
}

export default function CrsmPalette({ open, onClose }: CrsmPaletteProps) {
  const serviceVisible = useAgentServiceVisibility();
  const tabSweepShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["tab.sweep"]));
  const { mounted, closing } = useDeferredUnmount(open, OVERLAY_EXIT_MS);
  const [recentSessions, setSessions] = useState<CrsmSessionEntry[]>([]);
  const [history, setHistory] = useState<CrsmSessionList | null>(null);
  const sessions = history ?? recentSessions;
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [pinnedTarget, setPinnedTarget] = useState<OpenTargetKind | null>(null);
  const opening = useRef<number | null>(null);
  const [sessionFilter, setSessionFilter] = useState<SessionFilterKind>("all");
  const [error, setError] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(LIST_VIEWPORT_FALLBACK);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cwdFilters, setCwdFilters] = useState<string[]>([]);
  const [showAllCwds, setShowAllCwds] = useState(false);
  const [summaryOnlyConfirmKey, setSummaryOnlyConfirmKey] = useState<string | null>(null);
  const shortenCwdForDisplay = useShortenCwd();
  const listRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const isFront = () => backdropRef.current?.contains(frontDialog());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const sweepButtonRef = useRef<HTMLButtonElement>(null);
  const dismissing = useRef(false);
  const returnFocus = useRef<(() => void) | null>(null);
  const openWhenFound = useRef<string | null>(null);
  const listKeyboardFocusPendingRef = useRef(false);
  const requestIdRef = useRef(0);
  const showingHistory = useRef(false);
  const selectedKeyRef = useRef<string | null>(null);
  const pendingSelectionKeyRef = useRef<string | null>(null);
  const cwdFilterTouchedRef = useRef(false);
  const cwdFilterAutoAppliedRef = useRef(false);
  const activeWorkspace = useWorkspaceListStore((s) => s.getActiveWorkspace());
  const activePaneId = useUiStore((s) => s.activePaneId);
  const activePaneMetadataCwd = usePaneMetadataStore((s) =>
    activePaneId ? s.metadata[activePaneId]?.cwd : undefined,
  );
  const addPaneToWorkspaceWithOptions = useWorkspaceLayoutStore((s) => s.addPaneToWorkspaceWithOptions);

  // Per-kind visibility from Settings (right-side gear menu). When the
  // user disables a kind, that kind disappears from both the session
  // list and the filter chips.
  const showClaude = useSettingsStore((s) => s.crsmShowClaude);
  const showCodex = useSettingsStore((s) => s.crsmShowCodex);
  const showGrok = useSettingsStore((s) => !s.launcherHiddenIds.includes("grok-resume"));
  const resumeRowsHidden = useSettingsStore((s) => s.launcherHiddenIds.includes("resume"));
  const hasCodexAccount = useCliAccountStore((s) => s.profiles.some((profile) => profile.provider === "codex"));
  const hasGrokAccount = useCliAccountStore((s) => s.profiles.some((profile) => profile.provider === "grok"));
  const showClaudeCodex = useSettingsStore((s) => s.crsmShowClaudeCodex);
  const hideSessionsWithoutUserMessages = useSettingsStore(
    (s) => s.hideSessionsWithoutUserMessages,
  );
  const enabledKinds = useMemo(() => {
    const set = new Set<TargetKind>();
    if (showClaude) set.add("claude");
    if (showCodex) set.add("codex");
    if (showClaudeCodex) set.add("claude-codex");
    if (showGrok && serviceVisible("grok")) set.add("grok");
    return set;
  }, [showClaude, showCodex, showClaudeCodex, showGrok, serviceVisible]);
  const sessionFilters = useMemo<Array<[SessionFilterKind, string]>>(() => {
    const filters: Array<[SessionFilterKind, string]> = [["all", SESSION_FILTER_LABELS.all]];
    for (const kind of OPEN_TARGETS) {
      if (enabledKinds.has(kind) && serviceVisible(kind)) {
        filters.push([kind, SESSION_FILTER_LABELS[kind]]);
      }
    }
    return filters;
  }, [enabledKinds, serviceVisible]);
  // The 引き継ぎ先 (handoff target) row in the palette must mirror the
  // Settings toggles too — kinds the user disabled there should not be
  // an option to hand off into.
  const enabledTargets = useMemo<OpenTargetKind[]>(
    () => [
      ...OPEN_TARGETS.filter((kind) => enabledKinds.has(kind) && serviceVisible(kind)),
      ...HANDOFF_ONLY_TARGETS.filter((kind) => serviceVisible(kind)),
    ],
    [enabledKinds, serviceVisible],
  );

  // Reopening must not paint the last request's empty state for a frame.
  useLayoutEffect(() => {
    if (!open) {
      showingHistory.current = false;
      setHistory(null);
      setLoadingMore(false);
      return;
    }
    setLoadingSessions(true);
    setError(null);
    setSelectedIndex(0);
    setScrollTop(0);
    setPinnedTarget(null);
    setSessionFilter("all");
    setCwdFilters([]);
    setShowAllCwds(false);
    setSummaryOnlyConfirmKey(null);
    selectedKeyRef.current = null;
    pendingSelectionKeyRef.current = null;
    cwdFilterTouchedRef.current = false;
    cwdFilterAutoAppliedRef.current = false;
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
    if (cachedCrsmSessions) {
      setSessions(cachedCrsmSessions);
    }
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const applySessions = (nextSessions: CrsmSessionEntry[]) => {
      // A late first-page refresh may update the cache, but must not move the
      // selection or clear a verification error in the expanded list.
      if (showingHistory.current) return;
      pendingSelectionKeyRef.current = selectedKeyRef.current;
      setSessions(nextSessions);
      if (cachedCrsmSessionsError) setError("履歴を更新できませんでした。一覧を開き直してください。");
    };
    fetchCrsmSessions()
      .then((nextSessions) => {
        if (requestIdRef.current !== requestId) return undefined;
        applySessions(nextSessions);
        return autoRefreshCrsmSessions();
      })
      .then((nextSessions) => {
        if (!nextSessions || requestIdRef.current !== requestId) return;
        applySessions(nextSessions);
        setLoadingSessions(false);
      })
      .catch((err) => {
        if (requestIdRef.current !== requestId || showingHistory.current) return;
        setLoadingSessions(false);
        setError(String(err));
      });
    return () => {
      requestIdRef.current += 1;
    };
  }, [open]);

  // If the active filter chip points at a kind the user has just disabled
  // in Settings, fall back to "all" so the palette is never stuck on an
  // empty filter the user can no longer clear.
  useEffect(() => {
    if (sessionFilter !== "all" && (!enabledKinds.has(sessionFilter) || !serviceVisible(sessionFilter))) {
      setSessionFilter("all");
    }
  }, [enabledKinds, sessionFilter, serviceVisible]);

  // Same idea for the 引き継ぎ先 selection: if the currently-pinned
  // target kind is no longer enabled in Settings, snap to the first
  // remaining enabled target so the user is never stuck pointing at a
  // hidden option.
  useEffect(() => {
    if (pinnedTarget && !enabledTargets.includes(pinnedTarget)) {
      setPinnedTarget(enabledTargets[0] ?? null);
    }
  }, [enabledTargets, pinnedTarget]);

  const activePaneCwd = useMemo(() => {
    if (!activeWorkspace) return activePaneMetadataCwd;
    const pane = activeWorkspace.panes.find((candidate) => paneContainsSession(candidate, activePaneId));
    const activeTab = pane?.tabs.find((tab) => tab.id === pane.activeTabId)
      ?? pane?.tabs.find((tab) => tab.sessionId === activePaneId)
      ?? pane?.tabs[0];
    return activePaneMetadataCwd ?? activeTab?.cwd ?? pane?.cwd;
  }, [activePaneId, activePaneMetadataCwd, activeWorkspace]);

  const filteredByAgent = useMemo(() => {
    const visible = sessions.filter((session) =>
      enabledKinds.has(session.kind) && session.account_id == null
    );
    if (sessionFilter === "all") return visible;
    return visible.filter((session) => session.kind === sessionFilter);
  }, [sessionFilter, sessions, enabledKinds]);

  const filteredByUserMsg = useMemo(() => {
    if (!hideSessionsWithoutUserMessages) return filteredByAgent;
    return filteredByAgent.filter((s) => s.has_user_messages !== false);
  }, [filteredByAgent, hideSessionsWithoutUserMessages]);

  const cwdCounts = useMemo(() => {
    const map = new Map<string, [string, number]>();
    for (const { cwd } of filteredByUserMsg) {
      const key = cwdFilterKey(cwd);
      const group = map.get(key);
      if (group) group[1]++;
      else map.set(key, [cwd, 1]);
    }
    return Array.from(map.values()).sort((a, b) => b[1] - a[1]);
  }, [filteredByUserMsg]);

  const cwdCountsForDisplay = useMemo(() => {
    const activeKey = normalizeCwdKey(activePaneCwd);
    if (!activeKey) return cwdCounts;
    const activeIndex = cwdCounts.findIndex(([cwd]) => normalizeCwdKey(cwd) === activeKey);
    if (activeIndex <= 0) return cwdCounts;
    const next = [...cwdCounts];
    const [active] = next.splice(activeIndex, 1);
    return [active, ...next];
  }, [activePaneCwd, cwdCounts]);

  useEffect(() => {
    if (!open || cwdFilterTouchedRef.current || cwdFilterAutoAppliedRef.current) return;
    if (cwdFilters.length > 0) return;
    const activeKey = normalizeCwdKey(activePaneCwd);
    if (!activeKey) return;
    const match = cwdCounts.find(([cwd]) => normalizeCwdKey(cwd) === activeKey);
    if (!match) return;
    cwdFilterAutoAppliedRef.current = true;
    setCwdFilters([cwdFilterKey(match[0])]);
    setSelectedIndex(0);
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [activePaneCwd, cwdCounts, cwdFilters.length, open]);

  const filteredByCwd = useMemo(() => {
    if (cwdFilters.length === 0) return filteredByUserMsg;
    const set = new Set(cwdFilters);
    return filteredByUserMsg.filter((s) => set.has(cwdFilterKey(s.cwd)));
  }, [filteredByUserMsg, cwdFilters]);

  const ordered = useMemo(() => sortSessionsByLastActivity(filteredByCwd), [filteredByCwd]);
  const { listed, displayedQuery, searching } = useHistorySearch(ordered, open && query.trim() ? query : "");
  const visibleCount = Math.ceil(listViewportHeight / ITEM_HEIGHT) + LIST_OVERSCAN * 2;
  const virtualStart = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - LIST_OVERSCAN);
  const virtualEnd = Math.min(listed.length, virtualStart + visibleCount);
  const virtualSessions = useMemo(() => listed.slice(virtualStart, virtualEnd), [listed, virtualStart, virtualEnd]);

  // Only visible titles need match ranges. Keep the last results while typing.
  const single = displayedQuery.length === 1 ? displayedQuery.toLowerCase() : "";
  const labelMatchRanges = useMemo(() => {
    const result = new Map<string | null, readonly (readonly [number, number])[]>();
    if (displayedQuery && !single) {
      const fuse = new Fuse(virtualSessions, {
        keys: ["label"], threshold: SEARCH_THRESHOLD, ignoreLocation: true, includeMatches: true, shouldSort: false,
      });
      for (const { item, matches } of fuse.search(displayedQuery)) {
        if (matches?.[0]) result.set(sessionKey(item), matches[0].indices);
      }
    }
    return result;
  }, [displayedQuery, single, virtualSessions]);

  function labelFor(session: CrsmSessionEntry) {
    if (!single) return highlightedLabel(session.label, labelMatchRanges.get(sessionKey(session)));
    const label = session.label.toLowerCase();
    const ranges: [number, number][] = [];
    for (let i = label.indexOf(single); i >= 0; i = label.indexOf(single, i + 1)) ranges.push([i, i]);
    return highlightedLabel(session.label, ranges);
  }

  function toggleCwd(cwd: string) {
    cwdFilterTouchedRef.current = true;
    setCwdFilters((prev) => (prev.includes(cwd) ? prev.filter((c) => c !== cwd) : [...prev, cwd]));
    setSelectedIndex(0);
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  const loadingHistory = loadingSessions || loadingMore;
  const loadMoreVisible = !history && (!loadingSessions || sessions.length > 0);

  async function loadMore() {
    if (loadingMore || history || !isFront()) return;
    inputRef.current?.focus();
    const requestId = requestIdRef.current;
    setLoadingMore(true);
    setError(null);
    try {
      const all = await crsmListSessions(undefined, SESSION_FETCH_LIMIT_DEEP, "auto", "deep");
      if (requestId !== requestIdRef.current) return;
      showingHistory.current = true;
      pendingSelectionKeyRef.current = selectedKeyRef.current;
      setLoadingSessions(false);
      setHistory(all);
    } catch {
      if (requestId === requestIdRef.current) setError("過去分を読み込めませんでした。もう一度読み込んでください。");
    } finally {
      if (requestId === requestIdRef.current) setLoadingMore(false);
    }
  }
  const selected = listed[selectedIndex];

  useEffect(() => {
    if (searching) return;
    const pendingKey = pendingSelectionKeyRef.current;
    if (pendingKey) {
      pendingSelectionKeyRef.current = null;
      const index = listed.findIndex((session) => sessionKey(session) === pendingKey);
      setSelectedIndex(index >= 0 ? index : 0);
      return;
    }
    setSelectedIndex((value) => Math.min(value, Math.max(listed.length - 1, 0)));
  }, [listed, searching]);

  useEffect(() => {
    if (searching || pendingSelectionKeyRef.current) return;
    selectedKeyRef.current = sessionKey(selected);
  }, [selected, searching, query]);

  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    setListViewportHeight(list.clientHeight || LIST_VIEWPORT_FALLBACK);
  }, [listed.length, open]);

  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    const itemTop = selectedIndex * ITEM_HEIGHT;
    const itemBottom = itemTop + ITEM_HEIGHT;
    if (itemTop < list.scrollTop) {
      list.scrollTop = itemTop;
      setScrollTop(itemTop);
    } else if (itemBottom > list.scrollTop + list.clientHeight) {
      const nextTop = itemBottom - list.clientHeight;
      list.scrollTop = nextTop;
      setScrollTop(nextTop);
    }
  }, [open, selectedIndex]);

  // A click can reach a row before hover or focus changes the selection.
  function targetFor(session: CrsmSessionEntry | undefined): OpenTargetKind | undefined {
    if (session && handoffRestriction(session)) return session.kind;
    const preferred = pinnedTarget ?? session?.kind ?? "claude";
    return enabledTargets.includes(preferred) ? preferred : enabledTargets[0];
  }
  const selectedTarget = targetFor(selected);
  const restricted = !!handoffRestriction(selected);

  useEffect(() => {
    if (summaryOnlyConfirmKey && sessionKey(selected) !== summaryOnlyConfirmKey) {
      setSummaryOnlyConfirmKey(null);
    }
  }, [selected, summaryOnlyConfirmKey]);

  function dismiss(): void {
    dismissing.current = true;
    onClose();
  }

  function openTabSweepCommand(): void {
    if (!isFront()) return;
    onClose();
    window.setTimeout(openTabSweepInDashboard, OVERLAY_EXIT_MS);
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // On a Mac the key that ends a conversion comes after its end, marked only by the key code.
      if (closing || event.isComposing || event.keyCode === 229) return;
      const navigation = ["ArrowDown", "ArrowUp", "PageUp", "PageDown", "Home", "End"].includes(event.key);
      if (!navigation && event.key !== "Escape" && event.key !== "Tab" && event.key !== "Enter") return;
      if (!isFront()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        openWhenFound.current = null;
        if (resolveCrsmEscapeAction(query) === "clear-query") {
          pendingSelectionKeyRef.current = null;
          setQuery("");
          setSelectedIndex(0);
          setScrollTop(0);
          if (listRef.current) listRef.current.scrollTop = 0;
          setPinnedTarget(null);
        } else {
          dismiss();
        }
        return;
      }
      if (event.key === "Tab") {
        // Preserve native Tab order between the two ends of the dialog.
        const active = document.activeElement;
        const first = inputRef.current;
        const last = sweepButtonRef.current;
        if (!backdropRef.current?.contains(active) || active === (event.shiftKey ? first : last)) {
          event.preventDefault();
          event.stopPropagation();
          (event.shiftKey ? last : first)?.focus();
        }
        return;
      }
      const target = event.target as HTMLElement | null;
      const inList = target?.closest(".cmux-crsm-item") != null;
      if (target !== inputRef.current && !inList) return;
      if (inList && navigation) {
        listKeyboardFocusPendingRef.current = true;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((value) => Math.min(value + 1, Math.max(listed.length - 1, 0)));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((value) => Math.max(value - 1, 0));
        return;
      }
      if (
        event.key === "PageUp"
        || event.key === "PageDown"
        || event.key === "Home"
        || event.key === "End"
      ) {
        if (!inList && (event.shiftKey || event.ctrlKey)) return;
        event.preventDefault();
        const key = event.key as CrsmPageJumpKey;
        setSelectedIndex((value) => pageJumpIndex(
          value,
          key,
          listed.length,
          listViewportHeight,
        ));
        return;
      }
      if (event.key === "Enter") {
        if (inList) return;
        event.preventDefault();
        if (matchesTabSweepCommand(query)) {
          openTabSweepCommand();
          return;
        }
        if (searching) openWhenFound.current = query;
        else void openSelected();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closing, listViewportHeight, listed.length, open, onClose, query, searching, selected, pinnedTarget, enabledTargets, summaryOnlyConfirmKey]);

  useEffect(() => {
    if (listKeyboardFocusPendingRef.current) {
      const item = listRef.current?.querySelector<HTMLButtonElement>(".cmux-crsm-item.is-active");
      if (item) {
        if (isFront()) item.focus();
        listKeyboardFocusPendingRef.current = false;
      }
    }
  }, [selectedIndex, virtualStart, virtualEnd]);

  useLayoutEffect(() => {
    if (!open) {
      returnFocus.current = null;
      return;
    }
    const backdrop = backdropRef.current;
    const root = backdrop?.parentElement;
    if (!backdrop || !root) return;
    const previous = document.activeElement;
    returnFocus.current ??= captureInputFocusReturn();
    if (!confirmationCovers(root) && isFront()) inputRef.current?.focus();
    const release = isolateOverlayBackground(root, "overlay", previous instanceof HTMLElement ? previous : null);
    return () => {
      release();
      const active = document.activeElement;
      if (dismissing.current && (active === document.body || backdrop.contains(active))) returnFocus.current?.();
      dismissing.current = false;
    };
  }, [open]);

  // Enter pressed while a long history is still being searched waits for the result.
  useEffect(() => {
    if (searching) return;
    const wanted = openWhenFound.current;
    openWhenFound.current = null;
    if (open && !closing && wanted === query && listed[0] && isFront()) {
      // Confirmation or retry must use the same result even after hovering a stale row.
      setSelectedIndex(0);
      selectedKeyRef.current = sessionKey(listed[0]);
      void openSelected(listed[0]);
    }
  }, [searching, open, closing, query, listed]);

  async function openSelected(sessionToOpen = selected): Promise<void> {
    const targetKind = targetFor(sessionToOpen);
    if (searching || !sessionToOpen || !targetKind || !enabledTargets.includes(targetKind) || !isFront()) return;
    const requestId = requestIdRef.current;
    if (isPreparingLayoutQuit() || opening.current === requestId) return;
    opening.current = requestId;
    const finish = beginLayoutOperation()!;
    // Grok can be hidden while its session is being checked.
    const current = () => requestId === requestIdRef.current && !isPreparingLayoutQuit() && serviceVisible(targetKind)
      && !(sessionToOpen.kind === "grok" && useSettingsStore.getState().launcherHiddenIds.includes("grok-resume"));
    setError(null);

    try {
      let cwd = sessionToOpen.cwd;
      let agentSessionId: string | undefined;
      const launchEnv: Record<string, string> = {};
      const sameKind = sessionToOpen.kind === targetKind;
      const createHandoff = () => withTimeout(
        crsmCreateHandoff(sessionToOpen.id, sessionToOpen.kind, targetKind, 20),
        HANDOFF_TIMEOUT_MS,
        "CRSM handoff",
      );
      if (sameKind) {
        if (isSummaryOnlyClaudeSession(sessionToOpen)) {
          const focused = await focusHistoryOwner(sessionToOpen, current);
          if (!current()) return;
          if (focused) {
            onClose();
            return;
          }
          const selectedKey = sessionKey(sessionToOpen);
          if (summaryOnlyConfirmKey !== selectedKey) {
            setSummaryOnlyConfirmKey(selectedKey);
            setError("会話記録がないため、要約から新しいセッションを開きます。同じ履歴をもう一度クリックするか、Enter を押してください。");
            return;
          }
          const result = await createHandoff();
          if (!current()) return;
          Object.assign(launchEnv, buildCrsmHandoffLaunchEnv(sessionToOpen, targetKind, result.path));
        } else {
          const folder = await checkedHistoryFolder(sessionToOpen, current);
          if (!current()) return;
          if (!folder) {
            onClose();
            return;
          }
          cwd = folder.cwd;
          Object.assign(launchEnv, folder.launchEnv);
          agentSessionId = sessionToOpen.id;
          launchEnv.MYCMUX_AGENT_KIND = targetKind;
          launchEnv.MYCMUX_LAUNCH_KIND = "list-resume";
          launchEnv.MYCMUX_RESUME = targetKind;
          launchEnv.MYCMUX_SESSION_ID = sessionToOpen.id;
        }
      } else {
        if (handoffRestriction(sessionToOpen)) return;
        const result = await createHandoff();
        if (!current()) return;
        Object.assign(launchEnv, buildCrsmHandoffLaunchEnv(sessionToOpen, targetKind, result.path));
      }

      let workspace = activeWorkspace;
      if (!workspace) {
        const createdId = createWorkspaceAtCwd(cwd ?? "", { activate: true });
        workspace = useWorkspaceListStore.getState().getWorkspace(createdId);
      }
      if (!workspace) return;
      // No pane is active while the dashboard is open.
      const here = activePaneId ?? useUiStore.getState().lastActivePaneId;
      const anchorPane = workspace.panes.find((pane) => pane.sessionId === here)
        ?? workspace.panes[0];
      if (!anchorPane) return;
      if (launchEnv.MYCMUX_RESUME === "codex") void warnIfCodexOwnerUnknown();
      const sessionId = addPaneToWorkspaceWithOptions(workspace.id, anchorPane.id, "right", {
        agentId: "shell-starter",
        label: sessionToOpen.label,
        cwd,
        agentKind: sameKind ? sessionToOpen.kind : undefined,
        agentSessionId,
        launchEnv,
      });
      if (!sessionId) return;
      // The fading palette still owns focus when the new terminal mounts.
      const active = document.activeElement;
      if (active instanceof HTMLElement && backdropRef.current?.contains(active)) active.blur();
      focusController.requestFocusOnOpen(sessionId);
      // Release the background in the same commit as the new pane, even on a fast attach.
      flushSync(() => {
        const dashboard = useDashboardViewStore.getState();
        if (dashboard.open) dashboard.close();
        onClose();
      });
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : launcherStrings.resumeCheckFailed);
    } finally {
      if (opening.current === requestId) opening.current = null;
      finish();
    }
  }

  if (!mounted) return null;

  const showAccountNote = (hasCodexAccount && showCodex && serviceVisible("codex"))
    || (hasGrokAccount && showGrok && serviceVisible("grok"));
  // Hiding 「続きから」 removes the rows the longer line points at.
  const describeUnlisted = resumeRowsHidden
    ? launcherStrings.listScopeNotListed : launcherStrings.listScopeContinueElsewhere;
  const listScopeLines = [
    serviceVisible("agy") ? describeUnlisted(["agy"]) : null,
    showAccountNote ? launcherStrings.listScopeAccount : null,
  ].filter((line): line is string => line !== null);

  return (
    <div
      className={`cmux-overlay-backdrop${closing ? " is-closing" : ""}`}
      ref={backdropRef}
      data-history-palette
      data-cmux-overlay-root="true"
      style={styles.backdrop}
      onMouseDown={event => { event.preventDefault(); dismiss(); }}
      inert={closing ? true : undefined}
      aria-hidden={closing ? true : undefined}
    >
      <div className={`cmux-overlay-panel${closing ? " is-closing" : ""}`} style={styles.panel}
        role="dialog" aria-modal="true" aria-label="履歴を検索" tabIndex={-1} onMouseDown={(event) => event.stopPropagation()}>
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            openWhenFound.current = null;
            pendingSelectionKeyRef.current = null;
            selectedKeyRef.current = null;
            setQuery(event.target.value);
            setSelectedIndex(0);
            setScrollTop(0);
            if (listRef.current) {
              listRef.current.scrollTop = 0;
            }
            setPinnedTarget(null);
          }}
          placeholder="履歴を検索"
          style={styles.input}
        />
        <div style={styles.targetRow} role="radiogroup" aria-label={resumeStrings.targetKind} onKeyDown={moveKindRadio}>
          {enabledTargets.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`cmux-crsm-target-button${selectedTarget === kind ? " is-active" : ""}`}
              role="radio"
              aria-checked={selectedTarget === kind}
              tabIndex={selectedTarget === kind ? 0 : -1}
              disabled={restricted && kind !== selected?.kind}
              style={restricted && kind !== selected?.kind ? { opacity: 0.5 } : undefined}
              onClick={() => {
                if (!restricted) setPinnedTarget(kind);
              }}
            >
              <span style={styles.targetTitle}>{agentTitle(kind)}</span>
              <span style={styles.targetSubtitle}>{agentSubtitle(selected, kind)}</span>
            </button>
          ))}
          <span style={restricted ? { ...styles.targetText, whiteSpace: "normal" } : styles.targetText}>
            {selectedTarget ? targetSummary(selected, selectedTarget) : null}
          </span>
        </div>
        <div style={styles.filterRow} role="radiogroup" aria-label={resumeStrings.sessionKind} onKeyDown={moveKindRadio}>
          {sessionFilters.map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              className={`cmux-crsm-filter-button${sessionFilter === kind ? " is-active" : ""}`}
              role="radio"
              aria-checked={sessionFilter === kind}
              tabIndex={sessionFilter === kind ? 0 : -1}
              onClick={() => {
                setSessionFilter(kind);
                setSelectedIndex(0);
                setScrollTop(0);
                if (listRef.current) {
                  listRef.current.scrollTop = 0;
                }
                setPinnedTarget(null);
                cwdFilterTouchedRef.current = true;
                setCwdFilters([]);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {listScopeLines.length > 0 ? (
          <div style={styles.scopeNote}>{listScopeLines.map((line) => <span key={line} style={{ display: "block" }}>{line}</span>)}</div>
        ) : null}
        {cwdCountsForDisplay.length > 0 ? (
          <div style={styles.cwdRow}>
            <span style={styles.cwdLabel}>作業フォルダ</span>
            {(showAllCwds ? cwdCountsForDisplay : cwdCountsForDisplay.slice(0, TOP_CWD_CHIPS)).map(([cwd, count]) => {
              const key = cwdFilterKey(cwd);
              const active = cwdFilters.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  title={cwd}
                  className={`cmux-crsm-cwd-chip${active ? " is-active" : ""}`}
                  onClick={() => toggleCwd(key)}
                >
                  {shortenCwdForDisplay(cwd)}
                  <span style={styles.cwdCount}>{count}</span>
                </button>
              );
            })}
            {cwdCountsForDisplay.length > TOP_CWD_CHIPS ? (
              <button
                type="button"
                className="cmux-crsm-cwd-action"
                onClick={() => setShowAllCwds((v) => !v)}
              >
                {showAllCwds ? "閉じる ▴" : `他 ${cwdCountsForDisplay.length - TOP_CWD_CHIPS} 件 ▾`}
              </button>
            ) : null}
            {cwdFilters.length > 0 ? (
              <button
                type="button"
                className="cmux-crsm-cwd-action cmux-crsm-cwd-action--clear"
                onClick={() => {
                  cwdFilterTouchedRef.current = true;
                  setCwdFilters([]);
                }}
              >
                クリア
              </button>
            ) : null}
          </div>
        ) : null}
        {error ? <div style={styles.error}>{error}</div> : null}
          {loadMoreVisible ? (
            <button
              type="button"
              className="cmux-crsm-load-more"
              style={{ position: "relative", flexShrink: 0, margin: "3px 6px", height: LOAD_MORE_HEIGHT - 6 }}
              onClick={() => void loadMore()}
              disabled={loadingMore}
            >
              {loadingMore
                ? <><span className="cmux-spinner" aria-hidden="true" />読み込み中...</>
                : query.trim()
                  ? `${STR_DEEP_SEARCH_CTA} (現在 ${listed.length} 件)`
                  : `過去のセッションをさらに読み込む (表示中 ${listed.length} 件)`}
            </button>
          ) : null}
        <div style={styles.mainArea}>
        <div
          ref={listRef}
          aria-busy={searching}
          style={styles.list}
          onScroll={(event) => {
            setScrollTop(event.currentTarget.scrollTop);
            setListViewportHeight(event.currentTarget.clientHeight || LIST_VIEWPORT_FALLBACK);
          }}
        >
          {listed.length === 0 && (loadingHistory || sessions.length === 0) && !error ? (
            <div className="cmux-crsm-loading" role="status">
              {loadingHistory && <span className="cmux-spinner" aria-hidden="true" />}
              {loadingHistory ? launcherStrings.resumeLoading : launcherStrings.resumeEmpty}
            </div>
          ) : (
          <div style={{ ...styles.virtualTrack, height: listed.length * ITEM_HEIGHT }}>
          {virtualSessions.map((session, offset) => {
            const index = virtualStart + offset;
            const kindColor = KIND_COLORS[session.kind];
            return (
            <button
              key={`${session.kind}:${session.id}`}
              type="button"
              className={`cmux-crsm-item${index === selectedIndex ? " is-active" : ""}`}
              tabIndex={index === selectedIndex ? 0 : -1}
              onFocus={() => setSelectedIndex(index)}
              style={{ top: index * ITEM_HEIGHT, height: ITEM_HEIGHT - 2 }}
              onMouseMove={() => {
                if (selectedIndex !== index) {
                  setSelectedIndex(index);
                }
              }}
              onClick={() => void openSelected(session)}
            >
              <span
                style={{
                  ...styles.kind,
                  color: kindColor.fg,
                  background: kindColor.bg,
                }}
              >
                {agentBadge(session.kind)}
              </span>
              <span style={styles.itemBody}>
                <span style={styles.itemRow1}>
                  <span style={styles.label} title={session.label}>
                    {labelFor(session)}
                  </span>
                  <span style={styles.itemTimeSingle} title={formatStamp(session.last_activity)}>
                    {formatRelative(session.last_activity)}
                  </span>
                </span>
                <span style={styles.itemRow2}>
                  <span style={styles.itemRow2Cwd} title={session.cwd}>{shortenCwdForDisplay(session.cwd)}</span>
                  <span style={styles.itemRow2Sep}>·</span>
                  <span style={styles.itemRow2Source}>{sourceShort(session.source)}</span>
                  <ClaudeLaunchBadge profile={session.launch_profile} />
                  {(session.files_modified?.length ?? 0) > 0 ? (
                    <span style={styles.itemRow2Tag} aria-label={launcherTabStrings.crsmModifiedFilesAria(session.files_modified.length)}>
                      <PencilIcon />
                      <span style={styles.metadataCount}>{session.files_modified.length}</span>
                    </span>
                  ) : null}
                  {(session.incomplete_tasks?.length ?? 0) > 0 ? (
                    <span style={styles.itemRow2Tag} aria-label={launcherTabStrings.crsmIncompleteTasksAria(session.incomplete_tasks.length)}>
                      <TaskIcon />
                      <span style={styles.metadataCount}>{session.incomplete_tasks.length}</span>
                    </span>
                  ) : null}
                  {isSummaryOnlyClaudeSession(session) ? (
                    <span style={styles.itemRow2Tag}>要約のみ</span>
                  ) : null}
                  {session.summary_file ? <span style={styles.itemRow2Tag} aria-label="要約あり"><DocumentIcon /></span> : null}
                </span>
              </span>
            </button>
            );
          })}
          </div>
          )}
        </div>
        <div style={styles.detail}>
          {selected ? (
            (() => {
              const dColor = KIND_COLORS[selected.kind];
              const dur = formatDuration(selected.started_at, selected.last_activity);
              const filesMod = selected.files_modified ?? [];
              const incTasks = selected.incomplete_tasks ?? [];
              const hasMeta = filesMod.length > 0 || incTasks.length > 0 || !!selected.summary_file;
              return (
                <>
                  <div style={styles.detailTopBar}>
                    <span
                      style={{
                        ...styles.kind,
                        color: dColor.fg,
                        background: dColor.bg,
                      }}
                    >
                      {agentBadge(selected.kind)}
                    </span>
                    <span style={styles.detailTitle}>{agentTitle(selected.kind)}</span>
                    <ClaudeLaunchBadge profile={selected.launch_profile} />
                    <span style={styles.detailTopBarSep}>·</span>
                    <span style={styles.detailTopBarTime}>
                      {formatStamp(selected.started_at ?? selected.last_activity)}
                      <span style={styles.detailMetaSep}>→</span>
                      {formatStamp(selected.last_activity)}
                      {dur ? <span style={styles.detailDuration}>({dur})</span> : null}
                    </span>
                  </div>
                  <div style={styles.detailLocation}>
                    <span style={styles.detailCwd} title={selected.cwd}>
                      {selected.cwd}
                    </span>
                    <span style={styles.detailSourceLabel}>{selected.kind === "grok" || selected.source === "codex-state" ? sourceShort(selected.source) : selected.source}</span>
                  </div>
                  <div style={styles.detailPreview}>
                    {(() => {
                      const turns = splitPreviewTurns(selected.preview);
                      if (turns.length === 0) {
                        return <span style={styles.detailPreviewEmpty}>(プレビューなし)</span>;
                      }
                      return turns.map((turn, idx) => {
                        const turnStyle =
                          turn.role === "user"
                            ? styles.previewTurnUser
                            : turn.role === "assistant"
                            ? styles.previewTurnAssistant
                            : styles.previewTurnOther;
                        const labelText =
                          turn.role === "user"
                            ? "あなた"
                            : turn.role === "assistant"
                            ? "AI"
                            : "—";
                        const labelStyle =
                          turn.role === "user"
                            ? styles.previewRoleUser
                            : turn.role === "assistant"
                            ? styles.previewRoleAssistant
                            : styles.previewRoleOther;
                        return (
                          <div key={idx} style={turnStyle}>
                            <div style={labelStyle}>{labelText}</div>
                            <div style={styles.previewText}>{turn.text}</div>
                          </div>
                        );
                      });
                    })()}
                  </div>
                  {hasMeta ? (
                    <div style={styles.detailMetaBlock}>
                      {filesMod.length > 0 ? (
                        <div style={styles.detailSection}>
                          <div style={styles.detailSectionTitle}>
                            <PencilIcon />
                            変更ファイル <span style={styles.detailSectionCount}>{filesMod.length}</span>
                          </div>
                          <div style={styles.detailListWrap}>
                            {filesMod.map((f) => (
                              <div key={f} style={{ ...styles.detailListItem, ...styles.detailFilePath }} title={f}>
                                {f}
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      {incTasks.length > 0 ? (
                        <div style={styles.detailSection}>
                          <div style={styles.detailSectionTitle}>
                            <TaskIcon />
                            未完了 <span style={styles.detailSectionCount}>{incTasks.length}</span>
                          </div>
                          <div style={styles.detailListWrap}>
                            {incTasks.map((t) => (
                              <div key={t} style={styles.detailListItem} title={t}>
                                {t}
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      {selected.summary_file ? (
                        <div style={styles.detailSection}>
                          <div style={styles.detailSectionTitle}>
                            <DocumentIcon />
                            要約: <span style={styles.detailSummaryPath}>{selected.summary_file}</span>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {selected.source_path ? (
                    <div style={styles.detailSourcePath} title={selected.source_path}>
                      {shortenPath(selected.source_path, 90)}
                    </div>
                  ) : null}
                </>
              );
            })()
          ) : (
            <div style={styles.detailEmpty}>セッションを選択してください</div>
          )}
        </div>
        </div>
        {showCodex && history?.cache?.codexNotice ? (
          <div style={styles.scopeNote} role="status">{history.cache.codexNotice}</div>
        ) : null}
        <button
          type="button"
          ref={sweepButtonRef}
          aria-label="タブ掃除を開く"
          onClick={openTabSweepCommand}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            margin: "8px 12px 0",
            padding: "7px 10px",
            border: `1px solid ${matchesTabSweepCommand(query) ? "var(--cmux-accent)" : "var(--cmux-border)"}`,
            borderRadius: 6,
            background: matchesTabSweepCommand(query) ? "var(--cmux-hover)" : "transparent",
            color: "var(--cmux-text)",
            cursor: "pointer",
            fontSize: "var(--cmux-text-11)",
            textAlign: "left",
          }}
        >
          <span><strong>操作</strong> · タブ掃除を開く</span>
          <kbd style={{ color: "var(--cmux-text-tertiary)", fontFamily: "inherit", fontSize: "var(--cmux-text-10)" }}>{tabSweepShortcut}</kbd>
        </button>
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 1000,
    background: "var(--cmux-backdrop)",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "center",
    paddingTop: "9vh",
  },
  panel: {
    width: "min(1200px, calc(100vw - 32px))",
    maxHeight: "82vh",
    background: "var(--cmux-popover)",
    color: "var(--cmux-text)",
    border: "1px solid var(--cmux-border)",
    borderRadius: "var(--cmux-radius-lg)",
    boxShadow: "var(--cmux-shadow-palette)",
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
  },
  input: {
    width: "100%",
    boxSizing: "border-box",
    padding: "14px 16px",
    border: 0,
    outline: 0,
    borderBottom: "1px solid var(--cmux-border-hairline)",
    background: "color-mix(in srgb, var(--cmux-text) 6%, transparent)",
    color: "var(--cmux-text)",
    fontSize: "var(--cmux-text-16)",
  },
  targetRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: 8,
    alignItems: "center",
    padding: "10px 12px",
    borderBottom: "1px solid var(--cmux-border-hairline)",
  },
  targetTitle: {
    fontSize: "var(--cmux-text-13)",
    fontWeight: 650,
    lineHeight: 1.15,
  },
  targetSubtitle: {
    fontSize: "var(--cmux-text-11)",
    lineHeight: 1.2,
    opacity: 0.66,
    whiteSpace: "nowrap",
  },
  targetText: {
    opacity: 0.72,
    fontSize: "var(--cmux-text-13)",
    marginLeft: 2,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  filterRow: {
    display: "flex",
    gap: 6,
    alignItems: "center",
    padding: "8px 12px",
    borderBottom: "1px solid var(--cmux-border-hairline)",
  },
  scopeNote: {
    padding: "4px 12px",
    flexShrink: 0,
    fontSize: "var(--cmux-font-size-xs)",
    color: "var(--cmux-text-tertiary)",
    borderBottom: "1px solid var(--cmux-border-hairline)",
  },
  mainArea: {
    display: "flex",
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
  },
  list: {
    flex: "0 0 480px",
    overflowY: "auto",
    padding: 6,
    borderRight: "1px solid var(--cmux-border-hairline)",
  },
  detail: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
    padding: "8px 12px",
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  detailTopBar: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
    fontSize: "var(--cmux-text-12)",
    flexShrink: 0,
  },
  detailTitle: {
    fontWeight: 600,
  },
  detailTopBarSep: {
    opacity: 0.3,
  },
  detailTopBarTime: {
    display: "inline-flex",
    alignItems: "baseline",
    gap: 3,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
    fontVariantNumeric: "tabular-nums",
    opacity: 0.78,
  },
  detailMetaSep: {
    opacity: 0.4,
    margin: "0 3px",
  },
  detailDuration: {
    marginLeft: 4,
    opacity: 0.55,
    fontSize: "var(--cmux-font-size-xs)",
  },
  detailLocation: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    fontSize: "var(--cmux-text-11)",
    opacity: 0.7,
    flexWrap: "wrap",
    flexShrink: 0,
  },
  detailCwd: {
    wordBreak: "break-all",
    userSelect: "text",
    flex: 1,
    minWidth: 0,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
  },
  detailSourceLabel: {
    padding: "0 5px",
    borderRadius: 3,
    background: "color-mix(in srgb, var(--cmux-text) 6%, transparent)",
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
    opacity: 0.85,
    flexShrink: 0,
  },
  detailSourcePath: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: 0,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
    opacity: 0.42,
    userSelect: "text",
    flexShrink: 0,
  },
  detailPreview: {
    flex: 1,
    minHeight: 80,
    margin: 0,
    padding: "4px 2px",
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  },
  detailPreviewEmpty: {
    opacity: 0.4,
    fontSize: "var(--cmux-text-12)",
    padding: "8px 10px",
  },
  previewTurnUser: {
    padding: "5px 9px",
    borderLeft: "3px solid color-mix(in srgb, var(--status-working) 60%, transparent)",
    background: "color-mix(in srgb, var(--status-working) 5%, transparent)",
    borderRadius: "0 4px 4px 0",
    userSelect: "text",
  },
  previewTurnAssistant: {
    padding: "5px 9px",
    borderLeft: "3px solid color-mix(in srgb, var(--status-done) 60%, transparent)",
    background: "color-mix(in srgb, var(--status-done) 5%, transparent)",
    borderRadius: "0 4px 4px 0",
    userSelect: "text",
  },
  previewTurnOther: {
    padding: "5px 9px",
    borderLeft: "3px solid color-mix(in srgb, var(--cmux-text) 18%, transparent)",
    background: "color-mix(in srgb, var(--cmux-text) 3%, transparent)",
    borderRadius: "0 4px 4px 0",
    userSelect: "text",
  },
  previewRoleUser: {
    fontSize: "var(--cmux-text-10)",
    fontWeight: 600,
    letterSpacing: "0.08em",
    color: "color-mix(in srgb, var(--status-working) 85%, var(--cmux-text))",
    marginBottom: 3,
  },
  previewRoleAssistant: {
    fontSize: "var(--cmux-text-10)",
    fontWeight: 600,
    letterSpacing: "0.08em",
    color: "color-mix(in srgb, var(--status-done) 85%, var(--cmux-text))",
    marginBottom: 3,
  },
  previewRoleOther: {
    fontSize: "var(--cmux-text-10)",
    fontWeight: 600,
    letterSpacing: "0.08em",
    opacity: 0.5,
    marginBottom: 3,
  },
  previewText: {
    fontSize: "var(--cmux-text-12)",
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    opacity: 0.92,
  },
  detailMetaBlock: {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    flexShrink: 0,
    maxHeight: "38%",
    overflowY: "auto",
  },
  detailSection: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  detailSectionTitle: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: "var(--cmux-text-11)",
    fontWeight: 600,
    opacity: 0.7,
    letterSpacing: "0.03em",
  },
  detailSectionCount: {
    marginLeft: 3,
    opacity: 0.5,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
  },
  detailSummaryPath: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
  },
  detailListWrap: {
    display: "flex",
    flexDirection: "column",
    paddingLeft: 12,
    fontSize: "var(--cmux-font-size-xs)",
    lineHeight: 1.4,
  },
  detailFilePath: {
    fontFamily: "var(--cmux-font-mono)",
  },
  detailListItem: {
    opacity: 0.78,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    userSelect: "text",
  },
  detailEmpty: {
    flex: 1,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    opacity: 0.4,
    fontSize: "var(--cmux-text-13)",
  },
  cwdRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: 6,
    alignItems: "center",
    padding: "6px 12px",
    borderBottom: "1px solid var(--cmux-border-hairline)",
  },
  cwdLabel: {
    fontSize: "var(--cmux-text-10)",
    opacity: 0.55,
    letterSpacing: "0.06em",
    marginRight: 2,
  },
  cwdCount: {
    opacity: 0.5,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
    fontVariantNumeric: "tabular-nums",
  },
  virtualTrack: {
    position: "relative",
    minHeight: "100%",
  },
  kind: {
    minWidth: 52,
    padding: "1px 6px",
    borderRadius: 3,
    fontSize: "var(--cmux-text-10)",
    fontWeight: 500,
    letterSpacing: "0.02em",
    textAlign: "center",
    flexShrink: 0,
  },
  itemBody: {
    flex: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  itemRow1: {
    display: "flex",
    alignItems: "baseline",
    gap: 8,
    minWidth: 0,
  },
  itemRow2: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    fontSize: "var(--cmux-text-11)",
    opacity: 0.55,
    lineHeight: 1.2,
    minWidth: 0,
  },
  label: {
    flex: 1,
    minWidth: 0,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  itemRow2Cwd: {
    minWidth: 0,
    maxWidth: 200,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
  },
  itemRow2Sep: {
    opacity: 0.4,
  },
  itemRow2Source: {
    flexShrink: 0,
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
  },
  itemRow2Tag: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
    padding: "0 4px",
    borderRadius: 3,
    background: "color-mix(in srgb, var(--cmux-text) 6%, transparent)",
    fontSize: "var(--cmux-font-size-xs)",
  },
  metadataCount: {
    fontFamily: "var(--cmux-font-mono)",
    fontVariantNumeric: "tabular-nums",
  },
  itemTimeSingle: {
    fontSize: "var(--cmux-font-size-xs)",
    fontFamily: "var(--cmux-font-mono)",
    opacity: 0.65,
    minWidth: 56,
    whiteSpace: "nowrap",
    textAlign: "right",
    flexShrink: 0,
  },
  error: {
    padding: "10px 12px",
    color: "var(--cmux-red)",
  },
};
