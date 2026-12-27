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
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import {
  CLAUDE_COLLAB_TOOLS, CLAUDE_SUBAGENT_MODELS, claudeLaunchProfileEnv, claudeProfileIssue,
  claudeProfileSummary, normalizeClaudeLaunchName, selectedClaudeCollabTools, collabEfforts, collabModelChoices, toggleClaudeModel,
  type ClaudeLaunchProfile, type SavedClaudeLaunch,
} from "../../lib/claudeLaunchProfile";
import { ClaudeLaunchRows } from "./ClaudeLaunchRows";
import { ClaudeLaunchBadge } from "../layout/ClaudeLaunchBadge";
import { AgentKindIcon } from "../icons/AgentIcons";
import {
  buildLaunchSpecEnv,
  type PaneLaunchSpec,
  getCatalogEntry,
  getLaunchEfforts,
  isLaunchAccountTarget,
  isValidLaunchSpecValue,
} from "../../lib/agentCatalog";
import { agentIdForSessionKind } from "../../lib/agentSessionConfig";
import { buildTerminalShellLaunchEnv, terminalCommandError } from "../../lib/terminalShellCommand";
import { loadCodexModels, useLaunchModelCatalog, useLaunchModels } from "../../lib/claudeCodexModels";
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
import { useCliAccountStore } from "../../stores/cliAccountStore";
import { applyExternalStoreUpdate, readSyncedPersistedState } from "../../stores/syncedPersist";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { usePaneHoverFocus } from "../../hooks/usePaneHoverFocus";
import { warnIfCodexOwnerUnknown } from "../../lib/codexHookNotice";
import { isRestorableTab } from "../../lib/tabLifecycle";
import { isPreparingLayoutQuit } from "../../lib/layoutQuit";
import { isStartupSessionPending } from "../../lib/startupSessionGate";
import { isTearoutSessionDormant } from "../../lib/tearout/sessionAttachment";
import { clearLauncherDraft, useLauncherDraft } from "../../lib/launcherDrafts";
import {
  checkedHistoryFolder,
  continueItems,
  cycleChoice,
  dirSections,
  dirCandidateCount,
  launchItems,
  middleEllipsis,
  moveSpecRow,
  previewLine,
  resumeIdentityKey,
  searchItems,
  specRowsFor,
  terminalLaunchItem,
  tailPath,
  type LauncherContinueItem,
  type LauncherDirItem,
  type LauncherItem,
  type LauncherLaunchItem,
  type LauncherResumeItem,
  type LauncherSavedItem,
  type SpecRow,
} from "./launcherModel";
import { launcherStrings as S } from "./launcherStrings";
import { useToastStore } from "../../stores/toastStore";
import { LauncherCoveredContext, useLaunchAccountCheck } from "../../lib/tabAccounts";
import { DashboardColumnContext } from "../dashboard/dashboardColumnContext";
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
  onDashboardLaunch?: (create: () => void) => boolean;
  /** Where a launch lands until a directory row changes it. */
  cwd?: string;
}

/** How many rows a section shows before "すべて" expands it. */
const SECTION_PREVIEW = 5;
const EMPTY_SAVED_COMBINATIONS: readonly SavedClaudeLaunch[] = [];

/**
 * How many sessions the launcher asks CRSM for.
 *
 * Ctrl+P fetches a thousand and pages through them; this list only ever shows
 * the first handful, and the pane has to paint immediately. Anything past the
 * preview is the palette's job, which is what the "すべて" link opens.
 */
const RESUME_FETCH_LIMIT = 40;

// The last conversation picked in any launch menu; it outlives the menu that took the pick.
let lastResumePick: symbol | undefined;

// Only the history rows and the shortcuts below them move when history arrives.
function historyCursorKey(item: LauncherItem | undefined): string | undefined {
  if (item?.kind === "resume") return resumeIdentityKey(item.agentKind, item.id);
  if (item?.kind === "continue") return item.target;
  return item?.kind === "command" ? "command" : undefined;
}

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
    crsmShowGrok: boolean;
    hideSessionsWithoutUserMessages: boolean;
  },
): boolean {
  if (!gate.showResume || !gate.isServiceVisible(kind)) return false;
  if (gate.hideSessionsWithoutUserMessages && !hasUserMessages) return false;
  if (kind === "claude") return gate.crsmShowClaude;
  if (kind === "codex") return gate.crsmShowCodex;
  if (kind === "claude-codex") return gate.crsmShowClaudeCodex;
  return kind === "grok" && gate.crsmShowGrok;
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
  onDashboardLaunch,
  cwd,
}: LauncherPaneProps) {
  const covered = useContext(LauncherCoveredContext);
  const preview = useContext(DashboardColumnContext) === "launcherPreview";
  const [query, setQuery] = useLauncherDraft(tabId, "query");
  const view = useLauncherDirsStore((state) => state.view);
  const loadDirs = useLauncherDirsStore((state) => state.load);
  const [movedCwd, setMovedCwd] = useLauncherDraft(tabId, "targetCwd");
  const targetCwd = movedCwd ?? cwd;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [draftTarget, setSpecTarget] = useLauncherDraft(tabId, "specTarget");
  const resumeGrok = draftTarget === "grok-resume";
  const specTarget = resumeGrok ? "grok" : draftTarget;
  const [specRow, setSpecRow] = useState<SpecRow>(resumeGrok ? "account" : "model");
  // DOM focus stays in the search box while the user navigates the chips.
  const [showChipCursor, setShowChipCursor] = useState(false);
  const [model, setModel] = useLauncherDraft(tabId, "model");
  const [specOpening, setSpecOpening] = useState(0);
  const [manualModel, setManualModel] = useLauncherDraft(tabId, "manualModel");
  const [effort, setEffort] = useLauncherDraft(tabId, "effort");
  const [profile, setProfile] = useLauncherDraft(tabId, "profile");
  const [profileCursors, setProfileCursors] = useState<Record<string, string>>({});
  const [invalidFields, setInvalidFields] = useLauncherDraft(tabId, "invalidFields");
  const moveProfileCursor = (row: SpecRow, value: string) => setProfileCursors((current) => ({ ...current, [row]: value }));
  const [name, setName] = useLauncherDraft(tabId, "name");
  // The input outlives this component while its tab does; a closed or launched tab takes it along.
  useEffect(() => () => {
    const listed = useWorkspaceListStore.getState?.()?.workspaces.some((workspace) => (
      workspace.panes.some((pane) => pane.tabs.some((tab) => tab.id === tabId))));
    if (!listed) clearLauncherDraft(tabId);
  }, [tabId]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  // A reopened field or an edit back to the same text is still a new draft.
  const nameGeneration = useRef(0);
  const updateName = useCallback((next: string | null) => {
    nameGeneration.current += 1;
    setName(next);
    setSaveError(null);
  }, []);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const detection = useAgentServiceDetectionStore((state) => state.detection);
  const pathSearch = useAgentServiceDetectionStore((state) => state.pathSearch);
  const searching = pathSearch !== "idle" || detection.status === "detecting" || detection.status === "idle";
  const detectionMessage = searching ? S.collabSearching : detection.status === "success" ? undefined : S.collabCheckFailed;
  const toolMissing = (id: string) => detectionMessage !== undefined || (detection.collab ?? detection.installed)?.[id] !== true;
  const showRetry = searching ? pathSearch === "slow" : CLAUDE_COLLAB_TOOLS.some(({ id }) => toolMissing(id));
  const [account, setAccount] = useLauncherDraft(tabId, "account");
  const [accountCursor, setAccountCursor] = useState(account);
  const [cursor, setCursor] = useState(0);
  const [sessions, setSessions] = useState<CrsmSessionEntry[]>([]);
  const [resumeLoading, setResumeLoading] = useState(true);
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
  const pendingSaved = useRef<symbol | null>(null);
  const pendingResume = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { pendingSaved.current = null; pendingResume.current = null; },
    [workspaceId, paneId, tabId, sessionId, isActive, covered, specTarget, targetCwd]);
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
  const specModels = useLaunchModels(resumeGrok ? undefined : specEntry, specOpening);
  const { choices: localCodexModels, pending: codexModelsPending } = useLaunchModelCatalog(specTarget === "claude" ? getCatalogEntry("codex") : undefined, specOpening);
  const specTypesModel = manualModel || specModels.length === 0;
  const modelUnavailable = (specEntry?.cli === "codex" || specTarget === "claude") && model !== "" && !specTypesModel
    && !specModels.some((choice) => choice.value === model);
  const specEfforts = getLaunchEfforts(specEntry, model, specModels);
  const effortUnavailable = (specEntry?.cli === "codex" || specTarget === "claude") && effort !== "" && !specEfforts.includes(effort);
  const modelRejected = model.trim().length > 0 && !isValidLaunchSpecValue(model.trim());
  const blockedTool = specTarget === "claude" && selectedClaudeCollabTools(profile).some(({ id }) => toolMissing(id));
  const profileUnavailable = specTarget === "claude" && (invalidFields !== null || Boolean(claudeProfileIssue(profile, localCodexModels))
    || (blockedTool && !detectionMessage));
  const hasUnavailableChoices = modelUnavailable || effortUnavailable || profileUnavailable;
  const specLaunchBlocked = blockedTool || (codexModelsPending && Boolean(profile.collab?.codex)) || hasUnavailableChoices || (manualModel && modelRejected);
  const selected = useMemo(() => account
    ? [{ slot: 0, target: specTarget ?? undefined, account }] : [], [account, specTarget]);
  const draft = useMemo(() => specTarget && !specLaunchBlocked && !covered
    ? { workspaceId, paneId, specOpening, specTarget, model, effort, profile, targetCwd, isActive } : null,
    [workspaceId, paneId, specOpening, specTarget, model, effort, profile, targetCwd, isActive, specLaunchBlocked, covered]);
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
  const toolRows = selectedClaudeCollabTools(profile).flatMap((tool): SpecRow[] => {
    const modelRow = ("collab:" + tool.id + ":model") as SpecRow;
    const effortRow = ("collab:" + tool.id + ":effort") as SpecRow;
    return collabEfforts(tool.cli, profile.collab?.[tool.id]?.models, localCodexModels).length
      ? [modelRow, effortRow] : [modelRow];
  });
  const specRows: SpecRow[] = resumeGrok ? ["account", "launch"] : specRowsFor({ target: specTarget, models: specModels, efforts: rowEfforts }, isLaunchAccountTarget(specTarget), toolRows);
  const selectProfileOption = (row: SpecRow, value: string) => {
    setSpecRow(row);
    moveProfileCursor(row, value);
    if (row === "subagent") {
      setProfile((current) => ({ ...current, subagent_models: toggleClaudeModel(current.subagent_models, value, CLAUDE_SUBAGENT_MODELS) }));
    } else if (row === "collab") {
      if (value && toolMissing(value)) return;
      setProfile((current) => {
        const collab = { ...current.collab };
        if (!value) return { ...current, collab: {} };
        if (collab[value]) delete collab[value];
        else collab[value] = {};
        return { ...current, collab };
      });
    } else {
      const [, id, axis] = row.split(":");
      const tool = CLAUDE_COLLAB_TOOLS.find((item) => item.id === id);
      if (!tool) return;
      setProfile((current) => {
        const pick = { ...current.collab?.[id] };
        if (axis === "model") pick.models = toggleClaudeModel(pick.models, value, tool.models);
        else pick.effort = value || undefined;
        if (pick.effort && !collabEfforts(tool.cli, pick.models, localCodexModels).includes(pick.effort)) {
          delete pick.effort;
        }
        return { ...current, collab: { ...current.collab, [id]: pick } };
      });
    }
  };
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
    else selection = paneRef.current?.querySelector<HTMLElement>(
      '[data-profile-row="' + specRow + '"] [data-profile-current="true"]',
    ) ?? null;
    selection?.scrollIntoView?.({ block: "nearest" });
  }, [accountCursor, effort, profile, profileCursors, launchAccounts.choices, model, specModels, specRow, specTypesModel]);
  useEffect(() => {
    if (hasUnavailableChoices) unavailableChoicesRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [hasUnavailableChoices]);
  useEffect(() => {
    if (specRow === "effort" && rowEfforts.length === 0) setSpecRow("model");
  }, [specRow, rowEfforts.length]);

  const serviceVisible = useAgentServiceVisibility();
  useEffect(() => { if (specTarget && !serviceVisible(specTarget)) setSpecTarget(null); }, [specTarget, serviceVisible]);
  const hiddenIds = useSettingsStore((s) => s.launcherHiddenIds);
  const hasGrokAccount = useCliAccountStore((s) => s.profiles.some((profile) => profile.provider === "grok"));
  const hasCodexAccount = useCliAccountStore((s) => s.profiles.some((profile) => profile.provider === "codex"));
  const savedCombinations = useSettingsStore((s) => s.savedClaudeLaunches) ?? EMPTY_SAVED_COMBINATIONS;
  const addSaved = useSettingsStore((s) => s.addSavedClaudeLaunch);
  const removeSaved = useSettingsStore((s) => s.removeSavedClaudeLaunch);
  const hidden = useMemo(() => new Set(hiddenIds), [hiddenIds]);
  // Kind filters are shared with Ctrl+P on purpose: the same session should not
  // be listed in one place and hidden in the other.
  const crsmShowClaude = useSettingsStore((s) => s.crsmShowClaude);
  const crsmShowCodex = useSettingsStore((s) => s.crsmShowCodex);
  const crsmShowClaudeCodex = useSettingsStore((s) => s.crsmShowClaudeCodex);
  const crsmShowGrok = !hidden.has("grok-resume");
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
    if (!onDashboardLaunch) setActivePaneId(sessionId);
    inputRef.current?.focus();
  }, [onDashboardLaunch, setActivePaneId, sessionId]);

  const hoverFocusEnabled = usePaneHoverFocus(hoverListRef, {
    enabled: !onDashboardLaunch && hoverWorkspaceVisible && (zoomedPaneId === null || zoomedPaneId === paneId)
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
    if (preview && !paneRef.current?.contains(document.activeElement)) return;
    const guard = hoverFocusGuardRef.current;
    if (guard && !guard()) return;
    // Only the first active effect belongs to hover. Later spec edits are explicit.
    hoverFocusGuardRef.current = null;
    if (specEntry && specRow === "save") {
      saveButtonRef.current?.focus();
    } else if (specEntry && specRow === "model" && specTypesModel) {
      modelInputRef.current?.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [isActive, preview, specEntry, specTypesModel, specRow]);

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
  const resumeGate = useMemo(() => ({
    showResume, isServiceVisible: serviceVisible,
    crsmShowClaude, crsmShowCodex, crsmShowClaudeCodex, crsmShowGrok, hideSessionsWithoutUserMessages,
  }), [
    showResume, serviceVisible, crsmShowClaude, crsmShowCodex, crsmShowClaudeCodex, crsmShowGrok,
    hideSessionsWithoutUserMessages,
  ]);

  // A detection update should only reload the page if the visible services changed.
  const resumeKind = (kind: CrsmSessionEntry["kind"]) =>
    isLauncherResumeAllowed(kind, true, resumeGate) ? kind : null;
  const claudeHistory = resumeKind("claude");
  const codexHistory = resumeKind("codex");
  const hybridHistory = resumeKind("claude-codex");
  const grokHistory = resumeKind("grok");

  useLayoutEffect(() => {
    const kinds = [claudeHistory, codexHistory, hybridHistory, grokHistory].filter(kind => kind !== null);
    setResumeError(null);
    setResumeLoading(kinds.length > 0);
    if (kinds.length === 0) {
      setSessions([]);
      return undefined;
    }
    let cancelled = false;
    crsmListSessions(undefined, RESUME_FETCH_LIMIT, false, "launcher", kinds)
      .then(async (list) => {
        if (cancelled) return;
        setSessions(list);
        const cache = list.cache;
        if (cache && (cache.refreshing || cache.cacheAgeMs >= cache.cacheTtlMs)) {
          const updated = await crsmListSessions(undefined, RESUME_FETCH_LIMIT, "auto", "launcher", kinds);
          if (cancelled) return;
          setSessions(updated);
        }
        setResumeLoading(false);
      })
      .catch((error: unknown) => {
        // The reason used to be swallowed here, so a failed read and an empty
        // history both rendered as "再開できるセッションがありません" — which is
        // how the macOS builds spent weeks looking like they had no history.
        if (cancelled) return;
        setResumeLoading(false);
        setResumeError(error instanceof Error ? error.message : String(error));
      });
    return () => { cancelled = true; };
  }, [claudeHistory, codexHistory, hybridHistory, grokHistory]);

  const resumes: LauncherResumeItem[] = useMemo(() => {
    return sessions
      .filter((s) =>
        s.account_id == null && isLauncherResumeAllowed(s.kind, s.has_user_messages !== false, resumeGate),
      )
      .map((s) => ({
        kind: "resume" as const,
        id: s.id,
        agentKind: s.kind,
        // Grok supplies a title separate from the opening prompt.
        label: s.kind === "grok" ? s.label : tailPath(s.cwd) || s.label,
        preview: s.kind === "grok" && s.label === s.preview ? tailPath(s.cwd) : previewLine(s.preview || s.label || ""),
        path: s.cwd,
        when: S.relativeWhen(s.last_activity),
        iconKind: s.kind,
        profile: s.launch_profile,
      }));
  }, [sessions, resumeGate]);

  const saved: LauncherSavedItem[] = useMemo(() => hidden.has("claude") || !serviceVisible("claude")
    ? [] : savedCombinations.map((entry) => ({ kind: "saved", entry, label: entry.name })),
  [hidden, savedCombinations, serviceVisible]);
  const continues = useMemo(
    () => (showResume ? continueItems().filter((item) =>
      serviceVisible(item.service) && (item.service !== "grok" || crsmShowGrok)) : []),
    [showResume, serviceVisible, crsmShowGrok],
  );
  const trimmed = query.trim();
  const matchedContinues = useMemo(() => searchItems(continues, trimmed), [continues, trimmed]);
  const matchedSaved = useMemo(() => searchItems(saved, trimmed), [saved, trimmed]);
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
    if (trimmed) return [...matchedLaunch, ...matchedSaved, ...matchedDirs, ...matchedResumes, ...matchedContinues, { kind: "command", command: query }];
    const slice = <T,>(items: T[], key: string) =>
      expanded[key] ? items : items.slice(0, SECTION_PREVIEW);
    return [
      ...agents,
      ...saved,
      ...webs,
      ...sections.flatMap((section) => slice(section.items, section.id)),
      ...slice(resumes, "resume"),
      ...continues,
    ];
  }, [
    trimmed, query, matchedLaunch, matchedDirs, matchedResumes, matchedContinues,
    agents, saved, matchedSaved, webs, sections, resumes, continues, expanded,
  ]);

  const selectedKey = historyCursorKey(navigable[cursor]);
  const lastSelection = useRef({ sessions, trimmed, key: selectedKey });
  useLayoutEffect(() => {
    const previous = lastSelection.current;
    if (previous.trimmed !== trimmed) {
      setCursor(0);
    } else if (previous.sessions !== sessions && previous.key && previous.key !== selectedKey) {
      const index = navigable.findIndex((item) => historyCursorKey(item) === previous.key);
      if (index < 0 && !trimmed && !expanded.resume
        && resumes.some((item) => historyCursorKey(item) === previous.key)) {
        // Keep the old key until the row is visible in the expanded section.
        setExpanded((current) => ({ ...current, resume: true }));
        return;
      }
      // If the search now starts with another conversation or a shell command,
      // leave the cursor just above it until the user chooses a row.
      setCursor(index < 0 && !historyCursorKey(navigable[0]) ? 0 : index);
    }
    lastSelection.current = { sessions, trimmed, key: selectedKey };
  }, [sessions, trimmed, selectedKey, navigable, resumes, expanded.resume]);

  // Twenty-odd entries do not fit 240px, so walking past the fold has to bring
  // the selection with it. `nearest` keeps the list still while the cursor is
  // already on screen.
  useEffect(() => {
    const node = paneRef.current?.querySelector(`[data-nav="${Math.max(cursor, 0)}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const startFromLauncher = useCallback((create: () => void) => {
    if (onDashboardLaunch) {
      if (!isActive || covered || !paneRef.current?.isConnected || paneRef.current.closest("[inert]")
        || !onDashboardLaunch(create)) return false;
    } else create();
    void closePaneOperation({ kind: "tab", workspaceId, paneId, tabId }, "ui", { launcherSessionId: sessionId });
    return true;
  }, [workspaceId, paneId, tabId, sessionId, onDashboardLaunch, isActive, covered]);

  const readLatestLauncherGate = useCallback((): {
    gate: LauncherGateSnapshot;
    isServiceVisible: (target: string) => boolean;
    syncBlockedView: () => void;
  } => {
    const current = typeof useSettingsStore.getState === "function" ? useSettingsStore.getState() : null;
    // Persistence handles broken JSON. If storage itself cannot be accessed,
    // use the settings already on screen.
    let persisted: ReturnType<typeof readSyncedPersistedState<ReturnType<typeof useSettingsStore.getState>>> = null;
    try {
      persisted = readSyncedPersistedState(useSettingsStore);
    } catch {
      useToastStore.getState().pushToast(S.resumeSettingsUnreadable, "warning");
    }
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
    (target: string, spec?: Omit<PaneLaunchSpec, "target">, claudeProfile?: ClaudeLaunchProfile) => {
      if (!confirmServiceVisibleForAction(target)) return;
      // L1: never assemble the env by hand — sanitizeLaunchSpecValue lives in
      // here and is what stops `--model -x` reaching the CLI.
      const launchEnv = buildLaunchSpecEnv({ ...spec, target });
      if (!launchEnv) return;
      if (target === "claude" && claudeProfile && (claudeProfile.subagent_models?.length || selectedClaudeCollabTools(claudeProfile).length)) {
        Object.assign(launchEnv, claudeLaunchProfileEnv(claudeProfile));
      }
      const entry = getCatalogEntry(target);
      startFromLauncher(() => addTabToPaneWithOptions(workspaceId, paneId, {
        agentId: agentIdForSessionKind(entry?.agentKind) ?? "shell-starter",
        agentKind: entry?.agentKind,
        cwd: targetCwd,
        launchEnv,
      }));
    },
    [addTabToPaneWithOptions, workspaceId, paneId, targetCwd, startFromLauncher, confirmServiceVisibleForAction],
  );

  const launchTerminal = useCallback((command?: string) => {
    if (terminalLaunchStartedRef.current || (command !== undefined && terminalCommandError(command))) return;
    terminalLaunchStartedRef.current = true;
    const started = startFromLauncher(() => addTabToPaneWithOptions(workspaceId, paneId, {
      agentId: "shell-starter",
      cwd: targetCwd,
      launchEnv: buildTerminalShellLaunchEnv(command),
    }));
    if (!started) terminalLaunchStartedRef.current = false;
  }, [addTabToPaneWithOptions, workspaceId, paneId, targetCwd, startFromLauncher]);

  const launchWeb = useCallback(
    (item: LauncherLaunchItem) => {
      // L3: web rows are a child webview, not a PTY, so they go the web route.
      startFromLauncher(() => addWebTabToPane(workspaceId, paneId, {
        presetId: item.target.replace(/^web-/, ""),
        label: item.short,
      }));
    },
    [addWebTabToPane, workspaceId, paneId, startFromLauncher],
  );

  const launchResume = useCallback(
    async (item: LauncherResumeItem) => {
      const source = sessions.find(s => s.account_id == null && s.kind === item.agentKind && s.id === item.id);
      if (!source) return;
      const allowed = () => {
        const { gate, isServiceVisible, syncBlockedView } = readLatestLauncherGate();
        const ok = isLauncherResumeAllowed(source.kind, source.has_user_messages !== false, {
          ...gate, showResume: !gate.launcherHiddenIds.includes("resume"),
          crsmShowGrok: !gate.launcherHiddenIds.includes("grok-resume"), isServiceVisible,
        });
        if (!ok) syncBlockedView();
        return ok;
      };
      if (!allowed()) return;
      const request = Symbol();
      pendingResume.current = lastResumePick = request;
      const current = () => pendingResume.current === request && !isPreparingLayoutQuit()
        && !!paneRef.current?.isConnected && !paneRef.current.closest("[inert]") && serviceVisible(source.kind);
      let checked: Awaited<ReturnType<typeof checkedHistoryFolder>>;
      try {
        checked = await checkedHistoryFolder(source, current);
        if (!checked || !current() || !allowed()) return;
      } catch (error) {
        const message = error instanceof Error ? error.message : S.resumeCheckFailed;
        const wayOut = message === S.resumeTabWithoutAgent;
        // The way out follows bringing that tab to the front, which can take this
        // menu off screen. Only picking another conversation makes it stale.
        if (wayOut ? lastResumePick === request && !isPreparingLayoutQuit() : current()) {
          // The tab in front now can be in another window, with this one behind it.
          useToastStore.getState().pushToast(message, "warning", undefined, undefined,
            wayOut ? Infinity : undefined);
        }
        return;
      } finally {
        if (pendingResume.current === request) pendingResume.current = null;
      }
      const { cwd, launchEnv } = checked;
      if (item.agentKind === "codex") void warnIfCodexOwnerUnknown();
      startFromLauncher(() => addTabToPaneWithOptions(workspaceId, paneId, {
        agentId: "shell-starter",
        label: item.label,
        labelSource: "ai",
        cwd,
        agentKind: item.agentKind,
        agentSessionId: item.id,
        launchEnv: {
          ...launchEnv,
          MYCMUX_LAUNCH_KIND: "list-resume",
          MYCMUX_RESUME: item.agentKind,
          MYCMUX_SESSION_ID: item.id,
        },
      }));
    },
    [addTabToPaneWithOptions, workspaceId, paneId, startFromLauncher, readLatestLauncherGate, serviceVisible, sessions],
  );

  const launchContinue = useCallback(
    (item: LauncherContinueItem, selectedAccount?: string) => {
      const { gate, isServiceVisible, syncBlockedView } = readLatestLauncherGate();
      if (gate.launcherHiddenIds.includes("resume") || !isServiceVisible(item.service)
        || (item.service === "grok" && gate.launcherHiddenIds.includes(item.target))) {
        syncBlockedView();
        return;
      }
      startFromLauncher(() => addTabToPaneWithOptions(workspaceId, paneId, {
        agentId: agentIdForSessionKind(item.agentKind) ?? "shell-starter",
        agentKind: item.agentKind,
        cwd: targetCwd,
        launchEnv: {
          ...(selectedAccount ? buildLaunchSpecEnv({ target: item.service, account: selectedAccount }) : undefined),
          MYCMUX_LAUNCH_TARGET: item.target,
        },
      }));
    },
    [addTabToPaneWithOptions, workspaceId, paneId, targetCwd, startFromLauncher, readLatestLauncherGate],
  );

  const openSpec = useCallback((requested: string, saved?: SavedClaudeLaunch) => {
    const target = requested === "grok-resume" ? "grok" : requested;
    const entry = getCatalogEntry(target);
    if (!entry || entry.kind !== "agent" || !confirmServiceVisibleForAction(target)) return;
    pendingSaved.current = null;
    setSpecTarget(requested);
    if (target === "claude") void useAgentServiceDetectionStore.getState().refresh({ path: "check" });
    updateName(null);
    setSpecOpening((opening) => opening + 1);
    setSpecRow(specRowsFor(entry, isLaunchAccountTarget(target))[0]);
    setManualModel(false);
    setModel(saved?.model ?? "");
    setEffort(saved?.effort ?? "");
    setProfile(saved?.profile ?? {});
    setProfileCursors({});
    setInvalidFields(saved?.unavailable ? saved.invalidFields ?? [] : null);
    setAccount("");
    setAccountCursor("");
    clearAccountError();
  }, [serviceVisible, clearAccountError, updateName]);

  const activate = useCallback(
    async (item: LauncherItem) => {
      pendingResume.current = null;
      if (item.kind === "saved") {
        if (!isActive || covered || pendingSaved.current || !paneRef.current?.isConnected) return;
        const request = Symbol();
        pendingSaved.current = request;
        const { entry } = item;
        const catalog = getCatalogEntry("claude");
        const tools = selectedClaudeCollabTools(entry.profile);
        const localModels = tools.some(({ cli }) => cli === "codex") ? await loadCodexModels() : undefined;
        if (pendingSaved.current !== request) return;
        pendingSaved.current = null;
        if (!paneRef.current?.isConnected || paneRef.current.closest("[inert]")) return;
        const { detection, pathSearch } = useAgentServiceDetectionStore.getState();
        const unavailable = entry.unavailable || (entry.model && !catalog?.models.some(({ value }) => value === entry.model))
          || (entry.effort && !getLaunchEfforts(catalog, entry.model).includes(entry.effort))
          || claudeProfileIssue(entry.profile, localModels)
          || tools.some(({ id }) => pathSearch !== "idle" || detection.status !== "success" || (detection.collab ?? detection.installed)?.[id] !== true);
        if (unavailable) openSpec("claude", entry);
        else launchAgent("claude", { model: entry.model, effort: entry.effort }, entry.profile);
        return;
      }
      pendingSaved.current = null;
      if (item.kind === "command" || item.kind === "shell") {
        launchTerminal(item.kind === "command" ? item.command : undefined);
        return;
      }
      if (item.kind === "resume") {
        await launchResume(item);
        return;
      }
      if (item.kind === "continue") {
        if (item.service === "grok" && hasGrokAccount) openSpec(item.target);
        else launchContinue(item);
        return;
      }
      if (item.kind === "dir") {
        // Changing where a launch lands, not launching (§2.1 ordering).
        setMovedCwd(item.path === cwd ? undefined : item.path);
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
    [isActive, covered, cwd, launchAgent, launchWeb, launchResume, launchContinue, launchTerminal, openSpec, hasGrokAccount],
  );

  const closeSpec = () => {
    accountCheck.cancel();
    setSpecTarget(null);
    inputRef.current?.focus();
  };

  const launchSpec = () => {
    if (!specTarget || specLaunchBlocked) return;
    void accountCheck.run(
      () => paneRef.current !== null && !paneRef.current.closest("[inert]"),
      () => {
        if (resumeGrok) {
          const item = continues.find(row => row.target === draftTarget);
          if (item) launchContinue(item, account);
        } else {
          launchAgent(specTarget, { model, effort, account }, specTarget === "claude" ? profile : undefined);
        }
      },
    );
  };

  // Only the view that opened the name field takes the caret, not one that shows it again.
  const focusName = useRef(false);
  const openNameField = () => {
    focusName.current = true;
    updateName("");
  };
  const editingName = name !== null;
  useEffect(() => {
    if (editingName && focusName.current) nameRef.current?.focus();
    focusName.current = false;
  }, [editingName]);

  const saving = useRef(false);
  const saveCombination = async () => {
    if (name === null || specLaunchBlocked || saving.current) return;
    const normalized = normalizeClaudeLaunchName(name);
    if (!normalized) { setSaveError(S.combinationNameLength); return; }
    const generation = nameGeneration.current;
    let error: string | null = null;
    saving.current = true;
    try {
      const added = await addSaved({ name: normalized, model, effort, profile });
      if (!added) error = S.combinationNameDuplicate;
    } catch {
      error = S.combinationSaveFailed;
    } finally { saving.current = false; }
    if (generation !== nameGeneration.current || !nameRef.current) return;
    if (error) {
      setSaveError(error);
      return;
    }
    updateName(null);
    inputRef.current?.focus();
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
      setShowChipCursor(true);
      setSpecRow(next);
      if (next !== "model") inputRef.current?.focus();
    }
  };

  const onKeyDown = (event: React.KeyboardEvent | KeyboardEvent) => {
    const native = "nativeEvent" in event ? event.nativeEvent : event;
    if (native.isComposing || native.keyCode === 229) return;
    if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Tab", " ", "Enter"].includes(event.key)) {
      setShowChipCursor(true);
    }
    if (commandError && event.key === "Enter" && !specTarget) {
      event.preventDefault();
      return;
    }
    if (specTarget) {
      if (!specEntry) return;
      if (event.key === "Enter" || event.key === " ") {
        if (native.target instanceof Element && native.target.closest("[data-save-combination]")) return;
        if (specRow === "save") {
          event.preventDefault();
          if (!specLaunchBlocked) openNameField();
          return;
        }
      }
      if (event.key === " ") {
        event.preventDefault();
        if (specRow === "subagent" || specRow === "collab" || specRow.endsWith(":model")) {
          selectProfileOption(specRow, profileCursors[specRow] ?? "");
        }
        return;
      }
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
        } else if (specRow === "subagent") {
          moveProfileCursor(specRow, cycleChoice(profileCursors[specRow] ?? "", CLAUDE_SUBAGENT_MODELS.map(({ value }) => value), step));
        } else if (specRow === "collab") {
          moveProfileCursor(specRow, cycleChoice(profileCursors[specRow] ?? "", CLAUDE_COLLAB_TOOLS.filter(({ id }) => !toolMissing(id)).map(({ id }) => id), step));
        } else if (specRow.startsWith("collab:")) {
          const [, id, axis] = specRow.split(":");
          const tool = CLAUDE_COLLAB_TOOLS.find((item) => item.id === id);
          const pick = profile.collab?.[id];
          if (!tool) return;
          if (axis === "model") {
            moveProfileCursor(specRow, cycleChoice(profileCursors[specRow] ?? "", collabModelChoices(tool, localCodexModels).map(({ value }) => value), step));
          } else {
            selectProfileOption(specRow, cycleChoice(pick?.effort ?? "", collabEfforts(tool.cli, pick?.models, localCodexModels), step));
          }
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
      if (item?.kind === "continue" && item.service === "grok") openSpec(item.target);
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
          title={item.target === "claude-codex" ? S.hybridLaunchTooltip : item.label}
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
      key={resumeIdentityKey(item.agentKind, item.id)}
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
      <ClaudeLaunchBadge profile={item.profile} />
      <span style={markText}>{item.when}</span>
    </button>
  );

  const continueRow = (item: LauncherContinueItem, index: number) => (
    <button
      type="button"
      onMouseDown={keepFocus}
      key={item.target}
      data-nav={index}
      onClick={() => activate(item)}
      style={{
        ...row,
        ...(isActive && index === cursor ? rowSelected : null),
        alignItems: "flex-start",
      }}
    >
      <AgentKindIcon kind={item.iconKind} size={16} />
      <span style={{ flex: "1 1 auto", minWidth: 0 }}>
        <span style={{ ...primaryText, display: "block" }}>{item.label}</span>
        <span style={secondaryText}>{item.preview}</span>
      </span>
    </button>
  );

  // The session list has no records for these, so say where they are instead of
  // letting an absent conversation read as a lost one.
  const listScopeLines = [
    continues.some((item) => item.service === "agy") ? S.listScopeContinueRows(["agy"]) : null,
    (hasCodexAccount && serviceVisible("codex") && crsmShowCodex) || (hasGrokAccount && crsmShowGrok && serviceVisible("grok"))
      ? S.listScopeAccount : null,
  ].filter((line): line is string => line !== null);

  const savedRows = (items: LauncherSavedItem[], start: number) => [
    <div key="h-saved" style={{ ...sectionHeading, borderTop: "1px solid var(--cmux-border-hairline)" }}>
      <span>{S.savedCombinations}</span>
    </div>,
    ...items.map((item, index) => {
      const { entry } = item;
      const summary = [entry.model, entry.effort, claudeProfileSummary(entry.profile)].filter(Boolean).join(" · ") || S.specDefault;
      return (
        <div key={entry.name} style={{ display: "flex", alignItems: "center" }}>
          <button type="button" aria-label={entry.name} title={entry.name + " · " + summary} data-nav={start + index}
            onMouseDown={keepFocus} onClick={() => activate(item)}
            style={{ ...row, flex: "1 1 0", minWidth: 0, ...(isActive && cursor === start + index ? rowSelected : null) }}>
            <AgentKindIcon kind="claude" size={16} />
            <span style={{ ...primaryText, overflow: "hidden", textOverflow: "ellipsis" }}>{entry.name}</span>
            <span style={{ ...markText, marginLeft: "auto", overflow: "hidden", textOverflow: "ellipsis" }}>{summary}</span>
          </button>
          <button type="button" style={{ ...moreButton, marginRight: 8 }} title={S.combinationDelete(entry.name)}
            aria-label={S.combinationDelete(entry.name)} onMouseDown={keepFocus} onClick={() => void Promise.resolve(removeSaved(entry.name)).catch(() => useToastStore.getState().pushToast(S.combinationSaveFailed, "warning"))}>×</button>
        </div>
      );
    }),
  ];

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
  const resumeNote = resumeError ? (
    <div
      key="resume-failed"
      style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}
    >
      <span style={{ display: "block" }}>{S.resumeFailed}</span>
      <span style={{ ...secondaryText, whiteSpace: "normal" }}>{resumeError}</span>
    </div>
  ) : showResume && resumes.length === 0 && (resumeLoading || !trimmed) ? (
    <div key="resume-status" role="status" style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>
      {resumeLoading ? S.resumeLoading : S.resumeEmpty}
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
    if (matchedSaved.length) {
      body.push(...savedRows(matchedSaved, offset));
      offset += matchedSaved.length;
    }
    const flatTotal = matchedDirs.length + matchedResumes.length + matchedContinues.length;
    if (flatTotal > 0) {
      body.push(
        <div key="flat" style={{ fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-accent)", padding: "6px 10px 2px", fontFamily: "var(--cmux-font-mono)" }}>
          {S.flatCount(flatTotal)}
        </div>,
        ...matchedDirs.map((item, i) => dirRow(item, offset + i)),
      );
      offset += matchedDirs.length;
      body.push(...matchedResumes.map((item, i) => resumeRow(item, offset + i)));
      offset += matchedResumes.length;
      body.push(...matchedContinues.map((item, i) => continueRow(item, offset + i)));
      offset += matchedContinues.length;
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
    if (resumeNote) body.push(resumeNote);
  } else {
    body.push(
      <div key="h-agents" style={sectionHeading}><span>{S.launch}</span></div>,
      <div key="agents" style={{ display: "flex", flexWrap: "wrap", gap: 5, padding: "3px 10px 6px" }}>
        {agents.map((item, i) => chipFor(item, offset + i))}
      </div>,
    );
    offset += agents.length;
    if (saved.length) {
      body.push(...savedRows(saved, offset));
      offset += saved.length;
    }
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
      if (resumeNote) body.push(resumeNote);
      body.push(...continues.map((item, i) => continueRow(item, offset + i)));
      offset += continues.length;
      if (listScopeLines.length > 0) {
        body.push(
          <div key="resume-scope" style={{ padding: "6px 12px", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>
            {listScopeLines.map((line) => <span key={line} style={{ display: "block" }}>{line}</span>)}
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
      onMouseDown={() => {
        setShowChipCursor(false);
        hoverFocusGuardRef.current = null;
        claimFocus();
      }}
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
            {specEntry.label}{resumeGrok && ` · ${S.continuePreview}`}
          </div>
          <div
            data-launcher-spec-options="true"
            style={{ flex: "0 1 auto", minHeight: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 5, overflowY: "auto" }}
          >
            {hasUnavailableChoices && (
              <div ref={unavailableChoicesRef} role="status" style={{ ...specLabel, color: "var(--cmux-red)", overflowWrap: "anywhere" }}>
                {modelUnavailable && <div>{S.modelUnavailable(model)}</div>}
                {effortUnavailable && <div>{S.effortUnavailable(effort)}</div>}
                {profileUnavailable && <div>{S.combinationUnavailable} {invalidFields?.join(", ")}</div>}
                {invalidFields !== null && <button type="button" onClick={() => setInvalidFields(null)}>{S.resetInvalidFields}</button>}
              </div>
            )}
            <LaunchAccountRow key={specTarget} accounts={launchAccounts} value={account} cursorId={accountCursor} error={accountCheck.error}
              onChange={id => { setAccount(id); setAccountCursor(id); setSpecRow("account"); clearAccountError(); }}
              onOpenManagement={accountCheck.cancel}
              highlighted={isActive && specRow === "account"} showCursor={showChipCursor}
              cursorChipRef={accountCursorChipRef} labelRef={accountLabelRef} onMouseDown={keepFocus} />
            {!resumeGrok && <div ref={modelLabelRef} style={{ ...specLabel, ...(isActive && specRow === "model" ? { color: "var(--cmux-accent-text)" } : null) }}>{S.modelLabel}</div>}
            {!resumeGrok && specModels.length > 0 && (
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
            {!resumeGrok && specTypesModel && (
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
            {!resumeGrok && rowEfforts.length > 0 && (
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
            {specTarget === "claude" && (
              <>
                <ClaudeLaunchRows profile={profile} activeRow={isActive ? specRow : null} showCursor={showChipCursor}
                  cursors={profileCursors} localCodexModels={localCodexModels} missing={toolMissing} detectionMessage={detectionMessage}
                  onSelect={selectProfileOption} keepFocus={keepFocus}
                  labelStyle={specLabel} chipStyle={specChip} pressedStyle={specChipOn} />
                {detectionMessage && <div role="status" style={specLabel}>{detectionMessage}</div>}
                {showRetry && (
                  <button type="button" onMouseDown={keepFocus} onClick={() => void useAgentServiceDetectionStore.getState().refresh({ path: "retry" })}>
                    {S.detectToolsAgain}
                  </button>
                )}
                <div style={specLabel}>{S.saveCombinationHint}</div>
              </>
            )}
            <div data-launcher-spec-key-hints
              style={{ display: "flex", flexWrap: "wrap", columnGap: "1em", fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>
              {S.specKeyHint(specModels.length > 0, specTarget === "claude").map((hint) => <span key={hint}>{hint}</span>)}
            </div>
          </div>
          {specTarget === "claude" && name !== null && (
            <form onSubmit={(event) => { event.preventDefault(); saveCombination(); }}>
              <input ref={nameRef} value={name} placeholder={S.combinationName} aria-label={S.combinationName}
                onChange={(event) => updateName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  if (event.key === "Enter") { event.preventDefault(); saveCombination(); }
                  if (event.key === "Escape") { event.preventDefault(); updateName(null); inputRef.current?.focus(); }
                }}
                style={{ ...specControl, width: "100%" }} />
              <button type="submit" onMouseDown={keepFocus} style={moreButton}>{S.save}</button>
              {saveError && <span role="alert" style={{ ...specLabel, color: "var(--cmux-red)" }}>{saveError}</span>}
            </form>
          )}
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
            {specTarget === "claude" && name === null && (
              <button type="button" data-save-combination ref={saveButtonRef} disabled={specLaunchBlocked} onMouseDown={keepFocus}
                onFocus={() => setSpecRow("save")} onClick={openNameField}
                style={{ ...specControl, width: "auto", ...(isActive && specRow === "save" ? { backgroundColor: "var(--cmux-selected)" } : null) }}>
                {S.saveCombination}
              </button>
            )}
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
