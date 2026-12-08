/**
 * The launch picker a fresh tab opens on.
 *
 * Replaces the ANSI menu `launcher.sh` drew inside the PTY, which mouse reports
 * never reached and which listed 19 rows flat with no scroll. This pane only
 * decides *what* to start: the choice leaves as `MYCMUX_LAUNCH_TARGET` and
 * `launcher.sh` still does the spawning, so session numbering, cwd restore and
 * env preprocessing stay where they are.
 *
 * Designed against 240px — the width one pane gets in an eight-way split, which
 * is the real working layout. Everything here is a single column for that
 * reason.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { AgentKindIcon } from "../icons/AgentIcons";
import {
  buildLaunchSpecEnv,
  getCatalogEntry,
  getLaunchEfforts,
  isLaunchAccountTarget,
  isValidLaunchSpecValue,
} from "../../lib/agentCatalog";
import { agentIdForSessionKind } from "../../lib/agentSessionConfig";
import { buildTerminalShellLaunchEnv, terminalCommandError } from "../../lib/terminalShellCommand";
import { useLaunchModels } from "../../lib/claudeCodexModels";
import {
  crsmListSessions,
  launcherRecordDirMru,
  type CrsmSessionEntry,
} from "../../lib/ipc";
import { useWorkspaceLayoutStore } from "../../stores/workspaceLayoutStore";
import { closePaneOperation } from "../../lib/paneCloseOperation";
import { useUiStore } from "../../stores/uiStore";
import { useLauncherDirsStore } from "../../stores/launcherDirsStore";
import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { isAgentServiceVisible, normalizeAgentServiceVisibility } from "../../lib/agentServiceVisibility";
import { useAgentServiceDetectionStore } from "../../stores/agentServiceDetectionStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { applyExternalStoreUpdate, readSyncedPersistedState } from "../../stores/syncedPersist";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { usePaneHoverFocus } from "../../hooks/usePaneHoverFocus";
import { isRestorableTab } from "../../lib/tabLifecycle";
import { isStartupSessionPending } from "../../lib/startupSessionGate";
import { isTearoutSessionDormant } from "../../lib/tearout/sessionAttachment";
import {
  cycleChoice,
  dirSections,
  dirCandidateCount,
  launchItems,
  middleEllipsis,
  moveSpecRow,
  previewLine,
  searchItems,
  specRowsFor,
  terminalLaunchItem,
  tailPath,
  type LauncherDirItem,
  type LauncherItem,
  type LauncherLaunchItem,
  type LauncherResumeItem,
  type SpecRow,
} from "./launcherModel";
import { launcherStrings as S } from "./launcherStrings";
import { LauncherCoveredContext, useLaunchAccountCheck } from "../../lib/tabAccounts";
import { ACCOUNT_MANAGEMENT_CHIP, LaunchAccountRow, useLaunchAccounts } from "./LaunchAccountRow";

interface LauncherPaneProps {
  workspaceId: string;
  paneId: string;
  /** This launcher tab; it is removed once something is launched. */
  tabId: string;
  /** Claims the pane focus on click, the way a terminal does when typed into. */
  sessionId: string;
  /**
   * Whether this pane holds the app focus. Only the focused pane draws a
   * selection: every launcher showing its own ring at once made it look like
   * all of them were selected, and the arrow keys only ever reach one.
   */
  isActive: boolean;
  /** Where a launch lands until a directory row changes it. */
  cwd?: string;
}

/** How many rows a section shows before "すべて" expands it. */
const SECTION_PREVIEW = 5;

/**
 * How many sessions the launcher asks CRSM for.
 *
 * Ctrl+P fetches a thousand and pages through them; this list only ever shows
 * the first handful, and the pane has to paint immediately. Anything past the
 * preview is the palette's job, which is what the "すべて" link opens.
 */
const RESUME_FETCH_LIMIT = 40;

interface LauncherGateSnapshot {
  agentServiceVisibility: Record<string, boolean>;
  launcherHiddenIds: string[];
  crsmShowClaude: boolean;
  crsmShowCodex: boolean;
  crsmShowClaudeCodex: boolean;
  hideSessionsWithoutUserMessages: boolean;
}

function isLauncherResumeAllowed(
  kind: CrsmSessionEntry["kind"],
  hasUserMessages: boolean,
  gate: {
    showResume: boolean;
    isServiceVisible: (target: string) => boolean;
    crsmShowClaude: boolean;
    crsmShowCodex: boolean;
    crsmShowClaudeCodex: boolean;
    hideSessionsWithoutUserMessages: boolean;
  },
): boolean {
  if (!gate.showResume || !gate.isServiceVisible(kind)) return false;
  if (gate.hideSessionsWithoutUserMessages && !hasUserMessages) return false;
  if (kind === "claude") return gate.crsmShowClaude;
  if (kind === "codex") return gate.crsmShowCodex;
  if (kind === "claude-codex") return gate.crsmShowClaudeCodex;
  // grok has no CRSM transcript support, the same exclusion CrsmPalette makes.
  return false;
}

/**
 * Clicking anything in this pane must not move the focus off the search box.
 *
 * A button that takes focus keeps the browser's focus ring after the click, so
 * every chip that had been pressed looked selected at once — and worse, the
 * arrow keys then went to that button instead of the pane, which is why the
 * selection ring stopped moving. Suppressing mousedown's default keeps the
 * caret where it is; the click itself still fires.
 */
const keepFocus = (event: React.MouseEvent) => event.preventDefault();

const row: CSSProperties = {
  outline: "none",
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "5px 10px",
  cursor: "pointer",
  background: "transparent",
  border: "none",
  // The selected row marks itself with this edge, so the gutter is reserved on
  // every row — otherwise selecting one would shift the whole list sideways.
  borderLeftWidth: 2,
  borderLeftStyle: "solid",
  borderLeftColor: "transparent",
  width: "100%",
  textAlign: "left",
  font: "inherit",
  color: "var(--cmux-text)",
};

const rowSelected: CSSProperties = {
  background: "var(--cmux-selected)",
  borderLeftColor: "var(--cmux-accent)",
};

const primaryText: CSSProperties = {
  fontSize: "var(--cmux-font-size-sm)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  flex: "1 1 auto",
  minWidth: 0,
};

/** Second line of a resume row: what the conversation opened with. */
const secondaryText: CSSProperties = {
  display: "block",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-dim)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const markText: CSSProperties = {
  flex: "0 0 auto",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-tertiary)",
  fontFamily: "var(--cmux-font-mono)",
};

// A section heading carried only size and colour, which at 11px in the quietest
// text tier left it barely present — on macOS, where CoreText hints almost
// nothing, 新規に起動 / Web / 開発 were close to invisible. Weight and a little
// tracking are what a sidebar heading is made of on this platform: it stays
// small and quiet, but it reads as a label rather than as faded body text. The
// colour tier is unchanged, so the hierarchy the theme drew still holds.
const sectionHeading: CSSProperties = {
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-tertiary)",
  fontWeight: 600,
  letterSpacing: "0.02em",
  padding: "14px 10px 6px",
  display: "flex",
  justifyContent: "space-between",
  alignItems: "baseline",
};

const moreButton: CSSProperties = {
  outline: "none",
  background: "none",
  border: "none",
  padding: 0,
  font: "inherit",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-dim)",
  cursor: "pointer",
};

/**
 * The pill's outline lives on the wrapper, not on the two buttons inside it,
 * so a focused chip lights up as one shape. Drawing a border per button left
 * the label ringed in accent while the "⋯" beside it kept the idle grey, and
 * read as two controls that happened to touch.
 */
const chipShell: CSSProperties = {
  outline: "none",
  display: "inline-flex",
  alignItems: "stretch",
  // Longhand on purpose: the selected state overrides borderColor, and a
  // shorthand "border" declared alongside it can win the cascade instead,
  // which left every chip in the idle grey no matter what was picked.
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--cmux-border)",
  borderRadius: 999,
  overflow: "hidden",
  maxWidth: "100%",
  background: "transparent",
};

const chipBody: CSSProperties = {
  outline: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  border: 0,
  borderRadius: 0,
  padding: "3px 4px",
  fontFamily: "inherit",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-secondary)",
  cursor: "pointer",
  background: "transparent",
  minWidth: 0,
};

const chipMore: CSSProperties = {
  outline: "none",
  border: 0,
  borderLeftWidth: 1,
  borderLeftStyle: "solid",
  borderLeftColor: "var(--cmux-border)",
  borderRadius: 0,
  padding: "0 6px",
  fontFamily: "inherit",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-tertiary)",
  cursor: "pointer",
  background: "transparent",
  flex: "0 0 auto",
};

/**
 * Model and effort are picked from buttons, not a <datalist> or a <select>.
 * Those are drawn by WebView2 itself: the popup ignores the pane width and
 * arrives in the browser's own light palette, so on a 240px dark pane it
 * spilled sideways in pale text on white.
 */
const specChip: CSSProperties = {
  outline: "none",
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--cmux-border)",
  borderRadius: 999,
  padding: "3px 8px",
  fontFamily: "inherit",
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-secondary)",
  cursor: "pointer",
  background: "transparent",
  maxWidth: "100%",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const specChipOn: CSSProperties = {
  borderColor: "var(--cmux-accent)",
  color: "var(--cmux-text)",
  background: "var(--cmux-selected)",
};

const specLabel: CSSProperties = {
  fontSize: "var(--cmux-font-size-xs)",
  color: "var(--cmux-text-tertiary)",
};


const specControl: CSSProperties = {
  backgroundColor: "transparent",
  color: "var(--cmux-text)",
  colorScheme: "inherit",
  border: "1px solid var(--cmux-border)",
  borderRadius: 4,
  padding: "4px 6px",
  fontSize: "var(--cmux-font-size-xs)",
  fontFamily: "var(--cmux-font-mono)",
  outline: "none",
  boxSizing: "border-box",
  width: "100%",
};

function FolderGlyph({ anken }: { anken: boolean }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke={anken ? "var(--cmux-accent)" : "currentColor"}
      strokeWidth="1.4"
      style={{ opacity: 0.65, flex: "0 0 auto" }}
      aria-hidden="true"
    >
      <path d="M1.5 4.5h5l1.5 2h6.5v7h-13z" />
    </svg>
  );
}

export default function LauncherPane(props: LauncherPaneProps) {
  return <LauncherTab key={props.tabId} {...props} />;
}

function LauncherTab({
  workspaceId,
  paneId,
  tabId,
  sessionId,
  isActive,
  cwd,
}: LauncherPaneProps) {
  const covered = useContext(LauncherCoveredContext);
  const [query, setQuery] = useState("");
  const view = useLauncherDirsStore((state) => state.view);
  const loadDirs = useLauncherDirsStore((state) => state.load);
  const [targetCwd, setTargetCwd] = useState<string | undefined>(cwd);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [specTarget, setSpecTarget] = useState<string | null>(null);
  const [specRow, setSpecRow] = useState<SpecRow>("model");
  const [model, setModel] = useState("");
  const [specOpening, setSpecOpening] = useState(0);
  const [manualModel, setManualModel] = useState(false);
  const [effort, setEffort] = useState("");
  const [selectedAccount, setSelectedAccount] = useState({ id: "" });
  const account = selectedAccount.id;
  const setAccount = (id: string) => setSelectedAccount(previous => previous.id === id ? previous : { id });
  const [accountCursor, setAccountCursor] = useState("");
  const [cursor, setCursor] = useState(0);
  const [sessions, setSessions] = useState<CrsmSessionEntry[]>([]);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const terminalLaunchStartedRef = useRef(false);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const accountCursorChipRef = useRef<HTMLButtonElement | null>(null);
  const selectedModelChipRef = useRef<HTMLButtonElement | null>(null);
  const selectedEffortChipRef = useRef<HTMLButtonElement | null>(null);
  const accountLabelRef = useRef<HTMLDivElement | null>(null);
  const modelLabelRef = useRef<HTMLDivElement | null>(null);
  const effortLabelRef = useRef<HTMLDivElement | null>(null);
  const unavailableChoicesRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const hoverListRef = useRef<HTMLDivElement | null>(null);
  const hoverFocusGuardRef = useRef<(() => boolean) | null>(null);
  const zoomedPaneId = useUiStore((s) => s.zoomedPaneId);
  const hoverWorkspaceVisible = useWorkspaceListStore((s) => {
    const pane = s.workspaces.find((w) => w.id === workspaceId)?.panes.find((p) => p.id === paneId);
    const tab = pane?.tabs.find((t) => t.id === pane.activeTabId) ?? pane?.tabs[0];
    return s.activeWorkspaceId === workspaceId && tab?.id === tabId && tab.sessionId === sessionId
      && tab.type === "launcher" && isRestorableTab(tab);
  });
  const specEntry = specTarget ? getCatalogEntry(specTarget) : undefined;
  const specModels = useLaunchModels(specEntry, specOpening);
  const specTypesModel = manualModel || specModels.length === 0;
  const modelUnavailable = specEntry?.cli === "codex" && model !== "" && !specTypesModel
    && !specModels.some((choice) => choice.value === model);
  const specEfforts = getLaunchEfforts(specEntry, model, specModels);
  const effortUnavailable = specEntry?.cli === "codex" && effort !== "" && !specEfforts.includes(effort);
  const modelRejected = model.trim().length > 0 && !isValidLaunchSpecValue(model.trim());
  const hasUnavailableChoices = modelUnavailable || effortUnavailable;
  const specLaunchBlocked = hasUnavailableChoices || (manualModel && modelRejected);
  const selected = useMemo(() => selectedAccount.id
    ? [{ slot: 0, target: specTarget ?? undefined, account: selectedAccount.id }] : [], [selectedAccount, specTarget]);
  const draft = useMemo(() => specTarget && !specLaunchBlocked && !covered
    ? { workspaceId, paneId, specOpening, specTarget, model, effort, targetCwd, isActive } : null,
    [workspaceId, paneId, specOpening, specTarget, model, effort, targetCwd, isActive, specLaunchBlocked, covered]);
  const accountCheck = useLaunchAccountCheck(selected, draft);
  const { clearError: clearAccountError } = accountCheck;
  const launchAccounts = useLaunchAccounts(specTarget, true, isActive, accountCheck.onListRead);
  const refreshAccounts = launchAccounts.refresh;
  useEffect(() => {
    const pane = paneRef.current;
    const scope = pane?.closest(".terminal-pane-border") ?? pane;
    if (!scope) return;
    const onFocusIn = (event: Event) => {
      const previous = (event as FocusEvent).relatedTarget;
      if (!(previous instanceof Node) || !scope.contains(previous)) refreshAccounts();
    };
    scope.addEventListener("focusin", onFocusIn);
    return () => scope.removeEventListener("focusin", onFocusIn);
  }, [refreshAccounts]);
  // Leave an effort row for clearing a selection even if the current model has no effort choices.
  const rowEfforts = effortUnavailable && specEfforts.length === 0 ? [effort] : specEfforts;
  const specRows = specRowsFor({ models: specModels, efforts: rowEfforts }, isLaunchAccountTarget(specTarget));
  const chooseModel = (next: string) => {
    setSpecRow("model");
    setModel(next);
    // A supported effort can survive a model change; an unsupported one
    // returns to the CLI default rather than failing when the pane starts.
    if (effort && !getLaunchEfforts(specEntry, next, specModels).includes(effort)) setEffort("");
  };
  const selectModelChip = (next: string) => {
    setManualModel(false);
    chooseModel(next);
  };
  const openManualModel = () => {
    if (manualModel) {
      modelInputRef.current?.focus();
      return;
    }
    setManualModel(true);
    chooseModel("");
  };
  useEffect(() => {
    let selection: HTMLElement | null = null;
    if (specRow === "account") selection = accountCursorChipRef.current ?? accountLabelRef.current;
    else if (specRow === "model") selection = (specTypesModel ? modelInputRef.current : selectedModelChipRef.current) ?? modelLabelRef.current;
    else if (specRow === "effort") selection = selectedEffortChipRef.current ?? effortLabelRef.current;
    selection?.scrollIntoView?.({ block: "nearest" });
  }, [accountCursor, effort, launchAccounts.choices, model, specModels, specRow, specTypesModel]);
  useEffect(() => {
    if (hasUnavailableChoices) unavailableChoicesRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [hasUnavailableChoices]);
  useEffect(() => {
    if (specRow === "effort" && rowEfforts.length === 0) setSpecRow("model");
  }, [specRow, rowEfforts.length]);

  const serviceVisible = useAgentServiceVisibility();
  useEffect(() => { if (specTarget && !serviceVisible(specTarget)) setSpecTarget(null); }, [specTarget, serviceVisible]);
  const hiddenIds = useSettingsStore((s) => s.launcherHiddenIds);
  const hidden = useMemo(() => new Set(hiddenIds), [hiddenIds]);
  // Kind filters are shared with Ctrl+P on purpose: the same session should not
  // be listed in one place and hidden in the other.
  const crsmShowClaude = useSettingsStore((s) => s.crsmShowClaude);
  const crsmShowCodex = useSettingsStore((s) => s.crsmShowCodex);
  const crsmShowClaudeCodex = useSettingsStore((s) => s.crsmShowClaudeCodex);
  const hideSessionsWithoutUserMessages = useSettingsStore((s) => s.hideSessionsWithoutUserMessages);

  const addTabToPaneWithOptions = useWorkspaceLayoutStore((s) => s.addTabToPaneWithOptions);
  const addWebTabToPane = useWorkspaceLayoutStore((s) => s.addWebTabToPane);

  const setActivePaneId = useUiStore((s) => s.setActivePaneId);

  /**
   * A terminal claims the pane when it is typed into; this pane has to say so
   * itself. Without it, clicking a launcher left the app focus on whichever
   * pane held it before — the pane border never moved, and the arrow keys kept
   * going somewhere else.
   */
  const claimFocus = useCallback(() => {
    setActivePaneId(sessionId);
    inputRef.current?.focus();
  }, [setActivePaneId, sessionId]);

  const hoverFocusEnabled = usePaneHoverFocus(hoverListRef, {
    enabled: hoverWorkspaceVisible && (zoomedPaneId === null || zoomedPaneId === paneId)
      && !isStartupSessionPending(sessionId) && !isTearoutSessionDormant(sessionId),
    workspaceId, paneId, tabId, sessionId, kind: "launcher",
    onActivate: (focusGuard) => {
      hoverFocusGuardRef.current = focusGuard;
      claimFocus();
    },
  });

  // S2: the pane is opened to be typed into — but only once it is the focused
  // one, or opening a background pane would steal the caret.
  useEffect(() => {
    if (!isActive) { hoverFocusGuardRef.current = null; return; }
    const guard = hoverFocusGuardRef.current;
    if (guard && !guard()) return;
    // Only the first active effect belongs to hover. Later spec edits are explicit.
    hoverFocusGuardRef.current = null;
    if (specEntry && specRow === "model" && specTypesModel) {
      modelInputRef.current?.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [isActive, specEntry, specTypesModel, specRow]);

  useEffect(() => {
    void loadDirs();
  }, [loadDirs]);

  const allLaunch = useMemo(
    () => [...launchItems(), terminalLaunchItem()].filter((item) => !hidden.has(item.target) && (item.kind !== "agent" || serviceVisible(item.target))),
    [hidden, serviceVisible],
  );
  const agents = useMemo(() => allLaunch.filter((item) => item.kind === "agent" || item.kind === "shell"), [allLaunch]);
  const webs = useMemo(() => allLaunch.filter((item) => item.kind === "web"), [allLaunch]);
  const sections = useMemo(() => dirSections(view, hiddenIds), [view, hiddenIds]);

  const showResume = !hidden.has("resume");

  useEffect(() => {
    if (!showResume) {
      setSessions([]);
      setResumeError(null);
      return undefined;
    }
    let cancelled = false;
    // Not awaited before the first paint: the catalog is already on screen and
    // this list drops in when it arrives.
    crsmListSessions(undefined, RESUME_FETCH_LIMIT, false)
      .then((list) => { if (!cancelled) { setSessions(list); setResumeError(null); } })
      .catch((error: unknown) => {
        // The reason used to be swallowed here, so a failed read and an empty
        // history both rendered as "再開できるセッションがありません" — which is
        // how the macOS builds spent weeks looking like they had no history.
        if (cancelled) return;
        setSessions([]);
        setResumeError(error instanceof Error ? error.message : String(error));
      });
    return () => { cancelled = true; };
  }, [showResume]);

  const resumes: LauncherResumeItem[] = useMemo(() => {
    return sessions
      .filter((s) =>
        isLauncherResumeAllowed(s.kind, s.has_user_messages !== false, {
          showResume,
          isServiceVisible: serviceVisible,
          crsmShowClaude,
          crsmShowCodex,
          crsmShowClaudeCodex,
          hideSessionsWithoutUserMessages,
        }),
      )
      .map((s) => ({
        kind: "resume" as const,
        id: s.id,
        agentKind: s.kind,
        // The folder names the row; CRSM's label is the opening prompt again,
        // which the second line already carries.
        label: tailPath(s.cwd) || s.label,
        preview: previewLine(s.preview || s.label || ""),
        path: s.cwd,
        when: S.relativeWhen(s.last_activity),
        iconKind: s.kind === "claude-codex" ? "claude-codex" : s.kind,
      }));
  }, [
    showResume, sessions, serviceVisible, crsmShowClaude, crsmShowCodex, crsmShowClaudeCodex,
    hideSessionsWithoutUserMessages,
  ]);

  const trimmed = query.trim();
  const commandError = query ? terminalCommandError(query) : null;
  const commandErrorText = commandError === "too-long" ? S.commandTooLong : commandError ? S.commandSingleLine : null;
  const matchedLaunch = useMemo(
    () => searchItems(allLaunch, trimmed),
    [allLaunch, trimmed],
  );
  const matchedDirs = useMemo(
    () => searchItems(sections.flatMap((section) => section.items), trimmed),
    [sections, trimmed],
  );
  const matchedResumes = useMemo(
    () => searchItems(resumes, trimmed),
    [resumes, trimmed],
  );

  /** Keyboard order (S12). Mirrors what the body renders, top to bottom. */
  const navigable = useMemo<LauncherItem[]>(() => {
    if (trimmed) return [...matchedLaunch, ...matchedDirs, ...matchedResumes, { kind: "command", command: query }];
    const slice = <T,>(items: T[], key: string) =>
      expanded[key] ? items : items.slice(0, SECTION_PREVIEW);
    return [
      ...agents,
      ...webs,
      ...sections.flatMap((section) => slice(section.items, section.id)),
      ...slice(resumes, "resume"),
    ];
  }, [
    trimmed, query, matchedLaunch, matchedDirs, matchedResumes,
    agents, webs, sections, resumes, expanded,
  ]);

  useEffect(() => {
    setCursor(0);
  }, [trimmed]);

  // Twenty-odd entries do not fit 240px, so walking past the fold has to bring
  // the selection with it. `nearest` keeps the list still while the cursor is
  // already on screen.
  useEffect(() => {
    const node = paneRef.current?.querySelector(`[data-nav="${cursor}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const closeLauncherTab = useCallback(() => {
    void closePaneOperation({ kind: "tab", workspaceId, paneId, tabId }, "ui");
  }, [workspaceId, paneId, tabId]);

  const readLatestLauncherGate = useCallback((): {
    gate: LauncherGateSnapshot;
    isServiceVisible: (target: string) => boolean;
    syncBlockedView: () => void;
  } => {
    const current = typeof useSettingsStore.getState === "function" ? useSettingsStore.getState() : null;
    const persisted = readSyncedPersistedState(useSettingsStore);
    const gate: LauncherGateSnapshot = {
      agentServiceVisibility:
        persisted && Object.prototype.hasOwnProperty.call(persisted, "agentServiceVisibility")
          ? normalizeAgentServiceVisibility(persisted.agentServiceVisibility)
          : (current?.agentServiceVisibility ?? {}),
      launcherHiddenIds:
        persisted && Array.isArray(persisted.launcherHiddenIds)
          ? persisted.launcherHiddenIds.filter((entry): entry is string => typeof entry === "string")
          : (current?.launcherHiddenIds ?? hiddenIds),
      crsmShowClaude:
        persisted && typeof persisted.crsmShowClaude === "boolean"
          ? persisted.crsmShowClaude
          : (current?.crsmShowClaude ?? crsmShowClaude),
      crsmShowCodex:
        persisted && typeof persisted.crsmShowCodex === "boolean"
          ? persisted.crsmShowCodex
          : (current?.crsmShowCodex ?? crsmShowCodex),
      crsmShowClaudeCodex:
        persisted && typeof persisted.crsmShowClaudeCodex === "boolean"
          ? persisted.crsmShowClaudeCodex
          : (current?.crsmShowClaudeCodex ?? crsmShowClaudeCodex),
      hideSessionsWithoutUserMessages:
        persisted && typeof persisted.hideSessionsWithoutUserMessages === "boolean"
          ? persisted.hideSessionsWithoutUserMessages
          : (current?.hideSessionsWithoutUserMessages ?? hideSessionsWithoutUserMessages),
    };
    const detection =
      typeof useAgentServiceDetectionStore.getState === "function"
        ? useAgentServiceDetectionStore.getState()?.detection
        : undefined;
    const isServiceVisible = (target: string) =>
      persisted
        ? isAgentServiceVisible(target, gate.agentServiceVisibility, detection)
        : serviceVisible(target);
    const syncBlockedView = () => {
      if (!persisted || typeof useSettingsStore.setState !== "function") return;
      applyExternalStoreUpdate(useSettingsStore, gate);
    };
    return { gate, isServiceVisible, syncBlockedView };
  }, [
    hiddenIds,
    crsmShowClaude,
    crsmShowCodex,
    crsmShowClaudeCodex,
    hideSessionsWithoutUserMessages,
    serviceVisible,
  ]);

  const confirmServiceVisibleForAction = useCallback(
    (target: string): boolean => {
      const { isServiceVisible, syncBlockedView } = readLatestLauncherGate();
      if (!isServiceVisible(target)) {
        syncBlockedView();
        return false;
      }
      return true;
    },
    [readLatestLauncherGate],
  );

  const launchAgent = useCallback(
    (target: string, spec?: { model?: string; effort?: string; account?: string }) => {
      if (!confirmServiceVisibleForAction(target)) return;
      // L1: never assemble the env by hand — sanitizeLaunchSpecValue lives in
      // here and is what stops `--model -x` reaching the CLI.
      const launchEnv = buildLaunchSpecEnv({ target, account: spec?.account, model: spec?.model, effort: spec?.effort });
      if (!launchEnv) return;
      const entry = getCatalogEntry(target);
      addTabToPaneWithOptions(workspaceId, paneId, {
        agentId: agentIdForSessionKind(entry?.agentKind) ?? "shell-starter",
        agentKind: entry?.agentKind,
        cwd: targetCwd,
        launchEnv,
      });
      closeLauncherTab();
    },
    [addTabToPaneWithOptions, workspaceId, paneId, targetCwd, closeLauncherTab, confirmServiceVisibleForAction],
  );

  const launchTerminal = useCallback((command?: string) => {
    if (terminalLaunchStartedRef.current || (command !== undefined && terminalCommandError(command))) return;
    terminalLaunchStartedRef.current = true;
    addTabToPaneWithOptions(workspaceId, paneId, {
      agentId: "shell-starter",
      cwd: targetCwd,
      launchEnv: buildTerminalShellLaunchEnv(command),
    });
    closeLauncherTab();
  }, [addTabToPaneWithOptions, workspaceId, paneId, targetCwd, closeLauncherTab]);

  const launchWeb = useCallback(
    (item: LauncherLaunchItem) => {
      // L3: web rows are a child webview, not a PTY, so they go the web route.
      addWebTabToPane(workspaceId, paneId, {
        presetId: item.target.replace(/^web-/, ""),
        label: item.short,
      });
      closeLauncherTab();
    },
    [addWebTabToPane, workspaceId, paneId, closeLauncherTab],
  );

  const launchResume = useCallback(
    (item: LauncherResumeItem) => {
      const { gate, isServiceVisible, syncBlockedView } = readLatestLauncherGate();
      const sourceSession = sessions.find((s) => s.id === item.id);
      const hasUserMessages = sourceSession ? sourceSession.has_user_messages !== false : true;
      if (
        !isLauncherResumeAllowed(item.agentKind, hasUserMessages, {
          showResume: !gate.launcherHiddenIds.includes("resume"),
          isServiceVisible,
          crsmShowClaude: gate.crsmShowClaude,
          crsmShowCodex: gate.crsmShowCodex,
          crsmShowClaudeCodex: gate.crsmShowClaudeCodex,
          hideSessionsWithoutUserMessages: gate.hideSessionsWithoutUserMessages,
        })
      ) {
        syncBlockedView();
        return;
      }
      // Same env pair CrsmPalette sends (CrsmPalette.tsx:912): launcher.sh
      // resolves the session file, restores its cwd and picks the resume flags
      // per CLI, so none of that is rebuilt here.
      addTabToPaneWithOptions(workspaceId, paneId, {
        agentId: "shell-starter",
        label: item.label,
        labelSource: "ai",
        cwd: item.path,
        agentKind: item.agentKind,
        agentSessionId: item.id,
        launchEnv: { MYCMUX_RESUME: item.agentKind, MYCMUX_SESSION_ID: item.id },
      });
      closeLauncherTab();
    },
    [addTabToPaneWithOptions, workspaceId, paneId, closeLauncherTab, readLatestLauncherGate, sessions],
  );

  const activate = useCallback(
    (item: LauncherItem) => {
      if (item.kind === "command" || item.kind === "shell") {
        launchTerminal(item.kind === "command" ? item.command : undefined);
        return;
      }
      if (item.kind === "resume") {
        launchResume(item);
        return;
      }
      if (item.kind === "dir") {
        // Changing where a launch lands, not launching (§2.1 ordering).
        setTargetCwd(item.path);
        void launcherRecordDirMru(item.path).catch(() => {});
        inputRef.current?.focus();
        return;
      }
      if (item.kind === "web") {
        launchWeb(item);
        return;
      }
      launchAgent(item.target);
    },
    [launchAgent, launchWeb, launchResume, launchTerminal],
  );

  const openSpec = useCallback((target: string) => {
    const entry = getCatalogEntry(target);
    if (!entry || entry.kind !== "agent" || !confirmServiceVisibleForAction(target)) return;
    setSpecTarget(target);
    setSpecOpening((opening) => opening + 1);
    setSpecRow(specRowsFor(entry, isLaunchAccountTarget(target))[0]);
    setManualModel(false);
    setModel("");
    setEffort("");
    setSelectedAccount(previous => previous.id ? { id: "" } : previous);
    setAccountCursor("");
    clearAccountError();
  }, [serviceVisible, clearAccountError]);

  const closeSpec = () => {
    accountCheck.cancel();
    setSpecTarget(null);
    inputRef.current?.focus();
  };

  const launchSpec = () => {
    if (!specTarget) return;
    void accountCheck.run(
      () => paneRef.current !== null && !paneRef.current.closest("[inert]"),
      () => launchAgent(specTarget, { model, effort, account }),
    );
  };

  const onManualModelKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "F2" || !isActive || !specEntry || specModels.length === 0
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    openManualModel();
  };

  const onModelKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isActive || !specEntry || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (!["Enter", "Escape", "ArrowDown", "ArrowUp", "Tab"].includes(event.key)) return;
    event.preventDefault();
    // Focus can change below; do not let the document listener handle this key again.
    event.stopPropagation();
    if (event.key === "Enter") void launchSpec();
    else if (event.key === "Escape") {
      if (manualModel) selectModelChip("");
      else closeSpec();
    } else {
      const step = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
      const next = moveSpecRow(specRows, "model", step);
      setSpecRow(next);
      if (next !== "model") inputRef.current?.focus();
    }
  };

  const onKeyDown = (event: React.KeyboardEvent | KeyboardEvent) => {
    const native = "nativeEvent" in event ? event.nativeEvent : event;
    if (native.isComposing || native.keyCode === 229) return;
    if (commandError && event.key === "Enter" && !specTarget) {
      event.preventDefault();
      return;
    }
    if (specTarget) {
      if (!specEntry) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Tab") {
        event.preventDefault();
        const step = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
        setSpecRow((current) => moveSpecRow(specRows, current, step));
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const step = event.key === "ArrowLeft" ? -1 : 1;
        if (specRow === "account") {
          const ids = launchAccounts.choices.map(choice => choice.id);
          if (launchAccounts.showManagement) ids.push(ACCOUNT_MANAGEMENT_CHIP);
          const next = cycleChoice(accountCursor, ids, step);
          setAccountCursor(next);
          if (!next || launchAccounts.choices.some(choice => choice.id === next && choice.available)) {
            setAccount(next);
            clearAccountError();
          }
        } else if (specRow === "model" && specModels.length > 0) {
          selectModelChip(cycleChoice(model, specModels.map((choice) => choice.value), step));
        } else if (specRow === "effort") {
          setEffort((current) => cycleChoice(current, specEfforts, step));
        }
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (specRow === "account") {
          if (accountCursor === ACCOUNT_MANAGEMENT_CHIP && launchAccounts.showManagement) {
            accountCursorChipRef.current?.click();
            return;
          }
          if (accountCursor !== account && launchAccounts.choices.some(choice => choice.id === accountCursor && !choice.available)) return;
        }
        void launchSpec();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeSpec();
      }
      return;
    }
    if (event.key === "Tab" || (event.key === "Enter" && event.shiftKey)) {
      event.preventDefault();
      const item = navigable[cursor];
      if (item?.kind === "agent" && getCatalogEntry(item.target)) openSpec(item.target);
      return;
    }
    // Left/right walk the list too, because the launch rows are pills laid out
    // across — but only while nothing is typed, or they would stop moving the
    // caret inside the query.
    const horizontal = query.length === 0;
    if (event.key === "ArrowDown" || (horizontal && event.key === "ArrowRight")) {
      event.preventDefault();
      setCursor((c) => Math.min(c + 1, Math.max(navigable.length - 1, 0)));
    } else if (event.key === "ArrowUp" || (horizontal && event.key === "ArrowLeft")) {
      event.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (event.key === "Enter") {
      const item = navigable[cursor];
      if (item) {
        event.preventDefault();
        activate(item);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      setQuery("");
    }
  };

  /**
   * Keys are taken at the document, not on this element.
   *
   * The pane that holds the app focus is the border div wrapping this one
   * (`DIV.terminal-pane-border` owns document.activeElement), and events land
   * on it — a handler down here is above the target and never sees them, which
   * is why the selection sat on the first chip no matter what was pressed.
   * Only the focused pane listens, and anything typed into a real input is left
   * alone.
   */
  // The handler closes over cursor and navigable, so it is replaced on every
  // render — but re-subscribing that often drops keys pressed while the
  // listener is being swapped (three arrow presses moved the cursor once).
  // The subscription is keyed on isActive alone and reads the current handler
  // through this ref.
  const keyHandlerRef = useRef(onKeyDown);
  keyHandlerRef.current = onKeyDown;

  useEffect(() => {
    if (!isActive) return undefined;
    const handler = (event: KeyboardEvent) => {
      const pane = paneRef.current;
      const active = document.activeElement as HTMLElement | null;
      if (event.defaultPrevented || !pane || !active || pane.closest("[inert]")) return;
      if (!pane.contains(active) && active !== pane.closest(".terminal-pane-border")) return;
      const typingElsewhere = active !== inputRef.current
        && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
      if (typingElsewhere && !(event.key === "Escape" && pane.contains(active) && active.closest("[data-claude-setup-token]"))) return;
      keyHandlerRef.current(event);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [isActive]);

  const chipFor = (item: LauncherLaunchItem, index: number) => {
    const entry = getCatalogEntry(item.target);
    const configurable = item.kind === "agent" && Boolean(entry);
    return (
      <span
        key={item.target}
        data-nav={index}
        style={{
          ...chipShell,
          // The ring alone is a 1px edge on a small pill; the fill is what makes
          // the keyboard position findable at a glance.
          ...(isActive && index === cursor
            ? { borderColor: "var(--cmux-accent)", background: "var(--cmux-selected)" }
            : null),
        }}
      >
        <button
          type="button"
          onMouseDown={keepFocus}
          title={item.label}
          onClick={() => activate(item)}
          style={{
            ...chipBody,
            paddingRight: configurable ? 4 : 9,
            ...(isActive && index === cursor ? { color: "var(--cmux-text)" } : null),
          }}
        >
          <AgentKindIcon kind={item.iconKind} size={17} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {item.short}
          </span>
        </button>
        {configurable && (
          // §6.3: model and effort must stay reachable — delegation routing
          // depends on picking a tier here. Left-click only (no context menu).
          <button
            type="button"
            onMouseDown={keepFocus}
            title={S.specTooltip(item.label)}
            aria-label={S.specTooltip(item.label)}
            onClick={() => {
              // Opening the spec is also a way of pointing at a row, so the
              // keyboard position follows the click instead of staying behind.
              setCursor(index);
              openSpec(item.target);
            }}
            style={{
              ...chipMore,
              ...(isActive && index === cursor ? { borderLeftColor: "var(--cmux-accent)" } : null),
            }}
          >
            ⋯
          </button>
        )}
      </span>
    );
  };

  const dirRow = (item: LauncherDirItem, index: number) => (
    <button
      type="button"
      onMouseDown={keepFocus}
      key={item.id}
      data-nav={index}
      title={item.path}
      onClick={() => activate(item)}
      style={{
        ...row,
        ...(isActive && index === cursor ? rowSelected : null),
        ...(item.exists === false ? { color: "var(--cmux-text-dim)" } : null),
      }}
    >
      <FolderGlyph anken={item.section === "anken"} />
      <span style={primaryText}>{middleEllipsis(item.label, 26)}</span>
      {item.mark && <span style={{ ...markText, ...(item.exists === false ? { color: "var(--cmux-text-dim)" } : null) }}>{item.mark}</span>}
    </button>
  );

  const resumeRow = (item: LauncherResumeItem, index: number) => (
    <button
      type="button"
      onMouseDown={keepFocus}
      key={item.id}
      data-nav={index}
      title={`${item.label}\n${item.path}`}
      onClick={() => activate(item)}
      style={{
        ...row,
        ...(isActive && index === cursor ? rowSelected : null),
        alignItems: "flex-start",
      }}
    >
      <AgentKindIcon kind={item.iconKind} size={16} />
      <span style={{ flex: "1 1 auto", minWidth: 0 }}>
        <span style={{ ...primaryText, display: "block" }}>{middleEllipsis(item.label, 22)}</span>
        {item.preview ? <span style={secondaryText}>{item.preview}</span> : null}
      </span>
      <span style={markText}>{item.when}</span>
    </button>
  );

  const heading = (title: string, total: number, key: string) => (
    <div style={sectionHeading}>
      <span>{title}</span>
      {total > SECTION_PREVIEW && (
        <button
          type="button"
          onMouseDown={keepFocus}
          style={moreButton}
          onClick={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
        >
          {expanded[key] ? S.collapse : S.showAll(total)}
        </button>
      )}
    </div>
  );

  // Carries the reason, not just the fact: "no history" and "the history could
  // not be read" send you looking in completely different places.
  const resumeFailedNote = resumeError ? (
    <div
      key="resume-failed"
      style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}
    >
      <span style={{ display: "block" }}>{S.resumeFailed}</span>
      <span style={{ ...secondaryText, whiteSpace: "normal" }}>{resumeError}</span>
    </div>
  ) : null;

  let offset = 0;
  const body: React.ReactNode[] = [];
  if (trimmed) {
    // S4: the section walls come down and the list becomes one crossing run.
    if (matchedLaunch.length > 0) {
      body.push(
        <div key="h-launch" style={sectionHeading}>
          <span>{S.launch}</span>
        </div>,
        <div key="launch" style={{ display: "flex", flexWrap: "wrap", gap: 5, padding: "3px 10px 6px" }}>
          {matchedLaunch.map((item, i) => chipFor(item, offset + i))}
        </div>,
      );
      offset += matchedLaunch.length;
    }
    if (matchedDirs.length + matchedResumes.length > 0) {
      body.push(
        <div key="flat" style={{ fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-accent)", padding: "6px 10px 2px", fontFamily: "var(--cmux-font-mono)" }}>
          {S.flatCount(matchedDirs.length + matchedResumes.length)}
        </div>,
        ...matchedDirs.map((item, i) => dirRow(item, offset + i)),
      );
      offset += matchedDirs.length;
      body.push(...matchedResumes.map((item, i) => resumeRow(item, offset + i)));
      offset += matchedResumes.length;
    }
    body.push(
      <button
        key="terminal-command"
        type="button"
        data-nav={offset}
        data-terminal-command="true"
        onMouseDown={keepFocus}
        onClick={() => launchTerminal(query)}
        aria-disabled={Boolean(commandError)}
        style={{ ...row, ...(isActive && cursor === offset ? rowSelected : null) }}
      >
        <AgentKindIcon kind="shell" size={17} />
        <span style={primaryText}>{S.runInTerminal(query)}</span>
      </button>,
    );
    // The crossing run is missing its 続きから half here, so say so rather than
    // let "一致なし" stand for a list that was never read.
    if (resumeFailedNote) body.push(resumeFailedNote);
  } else {
    body.push(
      <div key="h-agents" style={sectionHeading}><span>{S.launch}</span></div>,
      <div key="agents" style={{ display: "flex", flexWrap: "wrap", gap: 5, padding: "3px 10px 6px" }}>
        {agents.map((item, i) => chipFor(item, offset + i))}
      </div>,
    );
    offset += agents.length;
    body.push(
      <div key="h-web" style={sectionHeading}><span>{S.web}</span></div>,
      <div key="web" style={{ display: "flex", flexWrap: "wrap", gap: 5, padding: "3px 10px 6px" }}>
        {webs.map((item, i) => chipFor(item, offset + i))}
      </div>,
    );
    offset += webs.length;
    for (const section of sections) {
      const shown = expanded[section.id] ? section.items : section.items.slice(0, SECTION_PREVIEW);
      body.push(
        <div key={`h-${section.id}`}>{heading(section.label, section.items.length, section.id)}</div>,
        ...shown.map((item, i) => dirRow(item, offset + i)),
      );
      offset += shown.length;
      if (section.items.length === 0) {
        body.push(
          <div key={`empty-${section.id}`} style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-dim)" }}>
            {S.dirEmpty}{" "}
            <button
              type="button"
              onMouseDown={keepFocus}
              onClick={() => useUiStore.getState().requestSettingsTab("launcher")}
              title={S.dirEmptyTooltip}
              style={moreButton}
            >
              {S.dirEmptyAction}
              {dirCandidateCount(view) > 0 && ` ${S.dirEmptyCandidates(dirCandidateCount(view))}`}
            </button>
          </div>,
        );
      }
    }
    if (showResume) {
      const resumeShown = expanded.resume ? resumes : resumes.slice(0, SECTION_PREVIEW);
      // "すべて" expands to what was fetched (RESUME_FETCH_LIMIT). Past that,
      // Ctrl+P is the tool — it pages through thousands, and this list is
      // deliberately a shortcut to the recent few.
      body.push(
        <div key="h-resume">{heading(S.resume, resumes.length, "resume")}</div>,
        ...resumeShown.map((item, i) => resumeRow(item, offset + i)),
      );
      offset += resumeShown.length;
      if (resumeFailedNote) {
        body.push(resumeFailedNote);
      } else if (resumes.length === 0) {
        body.push(
          <div key="resume-empty" style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>
            {S.resumeEmpty}
          </div>,
        );
      }
    }
  }

  return (
    <div
      ref={paneRef}
      data-launcher-pane="true"
      // No onKeyDown here: the document listener above already has it, and both
      // would fire for anything typed into the search box, moving the cursor
      // two at a time.
      //
      // Bubbles up from the chips: each one suppresses the default to keep the
      // caret, and the pane still learns it was clicked.
      onMouseDown={() => { hoverFocusGuardRef.current = null; claimFocus(); }}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--cmux-surface)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          flex: "0 0 auto",
          padding: 8,
          borderBottom: "1px solid var(--cmux-border-hairline)",
          display: "flex",
          alignItems: "center",
          gap: 7,
        }}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" style={{ flex: "0 0 auto", opacity: 0.45 }} aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.5 10.5L14 14" />
        </svg>
        <input
          ref={inputRef}
          value={query}
          onKeyDown={onManualModelKeyDown}
          onChange={(event) => setQuery(event.target.value)}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text");
            if (terminalCommandError(pasted)) {
              // A text input silently removes newlines from a paste. Keep the
              // rejected value so it can never turn into a different command.
              event.preventDefault();
              setQuery(pasted);
            }
          }}
          placeholder={S.searchPlaceholder}
          aria-label={S.searchPlaceholder}
          autoComplete="off"
          spellCheck={false}
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            background: "transparent",
            border: 0,
            outline: 0,
            color: "var(--cmux-text)",
            fontSize: "var(--cmux-font-size-sm)",
            padding: "3px 0",
          }}
        />
      </div>

      {specEntry && (
        <div
          data-launcher-spec="true"
          style={{
            flex: "0 1 auto",
            minHeight: 0,
            padding: "8px 10px",
            borderBottom: "1px solid var(--cmux-border-hairline)",
            display: "flex",
            flexDirection: "column",
            gap: 5,
            background: "var(--cmux-popover)",
          }}
        >
          <div style={{ flex: "0 0 auto", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-secondary)" }}>
            {specEntry.label}
          </div>
          <div
            data-launcher-spec-options="true"
            style={{ flex: "0 1 auto", minHeight: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 5, overflowY: "auto" }}
          >
            {hasUnavailableChoices && (
              <div ref={unavailableChoicesRef} role="status" style={{ ...specLabel, color: "var(--cmux-red)", overflowWrap: "anywhere" }}>
                {modelUnavailable && <div>{S.modelUnavailable(model)}</div>}
                {effortUnavailable && <div>{S.effortUnavailable(effort)}</div>}
              </div>
            )}
            <LaunchAccountRow key={specTarget} accounts={launchAccounts} value={account} cursorId={accountCursor} error={accountCheck.error}
              onChange={id => { setAccount(id); setAccountCursor(id); setSpecRow("account"); clearAccountError(); }}
              onOpenManagement={accountCheck.cancel}
              highlighted={isActive && specRow === "account"} cursorChipRef={accountCursorChipRef} labelRef={accountLabelRef} onMouseDown={keepFocus} />
            <div ref={modelLabelRef} style={{ ...specLabel, ...(isActive && specRow === "model" ? { color: "var(--cmux-accent-text)" } : null) }}>{S.modelLabel}</div>
            {specModels.length > 0 && (
              <div onKeyDown={onManualModelKeyDown} style={{ display: "flex", flexWrap: "wrap", gap: 4, maxHeight: 104, overflowY: "auto" }}>
                <button
                  ref={!manualModel && model === "" ? selectedModelChipRef : undefined}
                  type="button"
                  onMouseDown={keepFocus}
                  onClick={() => selectModelChip("")}
                  style={{ ...specChip, ...(!manualModel && model === "" ? specChipOn : null) }}
                >
                  {S.specDefault}
                </button>
                {specModels.map((choice) => (
                  <button
                    ref={!manualModel && model === choice.value ? selectedModelChipRef : undefined}
                    key={choice.value}
                    type="button"
                    onMouseDown={keepFocus}
                    title={choice.value}
                    onClick={() => selectModelChip(choice.value)}
                    style={{ ...specChip, ...(!manualModel && model === choice.value ? specChipOn : null) }}
                  >
                    {choice.label}
                  </button>
                ))}
                <button
                  type="button"
                  onMouseDown={keepFocus}
                  onClick={openManualModel}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      openManualModel();
                    }
                  }}
                  aria-pressed={manualModel}
                  style={{ ...specChip, ...(manualModel ? specChipOn : null) }}
                >
                  {S.modelManual}
                </button>
              </div>
            )}
            {specTypesModel && (
              <input
                ref={modelInputRef}
                value={model}
                onFocus={() => setSpecRow("model")}
                onKeyDown={onModelKeyDown}
                onChange={(event) => chooseModel(event.target.value)}
                placeholder={S.modelDefault}
                aria-label={S.modelLabel}
                aria-invalid={modelRejected || undefined}
                spellCheck={false}
                style={{ ...specControl, borderColor: modelRejected ? "var(--cmux-red)" : "var(--cmux-border)" }}
              />
            )}
            {rowEfforts.length > 0 && (
              <>
                <div ref={effortLabelRef} style={{ ...specLabel, ...(isActive && specRow === "effort" ? { color: "var(--cmux-accent-text)" } : null) }}>{S.effortLabel}</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  <button
                    type="button"
                    onMouseDown={keepFocus}
                    onClick={() => { setEffort(""); setSpecRow("effort"); }}
                    ref={effort === "" ? selectedEffortChipRef : undefined}
                    style={{ ...specChip, ...(effort === "" ? specChipOn : null) }}
                  >
                    {S.specDefault}
                  </button>
                  {specEfforts.map((value) => (
                    <button
                      ref={effort === value ? selectedEffortChipRef : undefined}
                      key={value}
                      type="button"
                      onMouseDown={keepFocus}
                      onClick={() => { setEffort(value); setSpecRow("effort"); }}
                      style={{ ...specChip, ...(effort === value ? specChipOn : null) }}
                    >
                      {value}
                    </button>
                  ))}
                </div>
              </>
            )}
            <div style={{ fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>{S.specKeyHint(specModels.length > 0)}</div>
          </div>
          <div style={{ display: "flex", flex: "0 0 auto", gap: 5 }}>
            <button
              type="button"
              disabled={specLaunchBlocked || accountCheck.checking}
              onMouseDown={keepFocus}
              onClick={() => void launchSpec()}
              style={{ ...specControl, cursor: "pointer", borderColor: "var(--cmux-accent)", color: "var(--cmux-accent)", width: "auto", flex: 1, ...(isActive && specRow === "launch" ? { backgroundColor: "var(--cmux-selected)" } : null) }}
            >
              {S.launchButton}
            </button>
            <button
              type="button"
              onMouseDown={keepFocus}
              onClick={closeSpec}
              style={{ ...specControl, cursor: "pointer", width: "auto", flex: "0 0 auto", color: "var(--cmux-text-tertiary)" }}
            >
              {S.cancel}
            </button>
          </div>
        </div>
      )}

      {commandErrorText && <div role="alert" style={{ padding: "6px 10px", color: "var(--cmux-red)", fontSize: "var(--cmux-font-size-xs)" }}>{commandErrorText}</div>}

      <div ref={hoverListRef} data-pane-hover-focus-surface={hoverFocusEnabled ? "launcher" : undefined}
        style={{ flex: "1 1 0", overflowY: "auto", padding: "2px 0 10px" }}>{body}</div>

      <div
        style={{
          flex: "0 0 auto",
          borderTop: "1px solid var(--cmux-border-hairline)",
          padding: "6px 10px",
          fontSize: "var(--cmux-font-size-xs)",
          color: "var(--cmux-text-dim)",
          display: "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        <FolderGlyph anken={false} />
        <span
          title={targetCwd ?? ""}
          style={{
            fontFamily: "var(--cmux-font-mono)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: "var(--cmux-text-secondary)",
          }}
        >
          {targetCwd ? middleEllipsis(targetCwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/"), 24) : S.cwdUnset}
        </span>
        {/* S11: the footer is also where the launch directory is changed. It
            clears the query and opens both directory sections, because that is
            where the choices are. */}
        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={() => {
            setQuery("");
            setExpanded((prev) => ({
              ...prev,
              ...Object.fromEntries((view?.doc.sections ?? []).map((section) => [section.id, true])),
            }));
            inputRef.current?.focus();
          }}
          style={{ ...moreButton, marginLeft: "auto", flex: "0 0 auto" }}
          title={S.changeCwdTooltip}
        >
          {S.changeCwd}
        </button>
      </div>
    </div>
  );
}
