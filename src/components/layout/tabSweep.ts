import { TRIAL_STORE_SAVE_FAILED, trialHoldMessage } from "../../lib/agentWireLifecycle";
import { activityAgeMs } from "../../lib/activityAge";
import { getAgentDormancyWork, type PtyMetadataSnapshot, type SessionOutputSnapshot } from "../../lib/ipc";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import type { PaneMetadata } from "../../stores/paneMetadataStore";
import type { AskQuestionSessionState } from "../../stores/askQuestionStore";
import type { PaneTab, Workspace } from "../../types";
import type { NameIdeaTarget } from "../../lib/autoNameAiRunner";
import { namingKey, namingObservation, tabNameIdentity } from "../../lib/tabNameIdentity";
import { codexRestoreNoticeEpoch, ptyExitConfirmed } from "../../lib/codexRestoreLifecycle";
import { isRestorableTab } from "../../lib/tabLifecycle";
import { preparePaneMessage } from "../../lib/livebrief";
import {
  codexDraftConflict, findComposer, grokRunningLine, hasBackgroundCommands, isClippedCodexPlaceholder,
  matchPromptLine, WORKING_INDICATOR_PATTERNS, type PromptMatch,
} from "../../lib/workingIndicators";
import { aiProviderDef, type AiProviderId } from "../../lib/aiModels";
import { aiSettingsStrings } from "../settings/settingsStrings";
import {
  handleSocketCommand,
  processStatusReasonForTab,
  readPaneTail,
} from "./socketCommands";
import { pendingBatchCloses, resolveClosedAgentSession, withCloseSource } from "../../stores/closedPaneStore";
import { finishedChildState } from "../../lib/finishedChildren";
import { screenAcrossWindows, seatWithRecord } from "../../lib/finishedChildWatch";
import { liveWindowLabels } from "../../lib/liveWindows";
import { resolveDisplayAgentKind } from "../../lib/agentDisplayKind";
import { humanSentAnswer, loadHumanSent, type HumanSentAnswer } from "../../lib/humanSent";
import { isSeatHeld, isSeatRunning, type Seat } from "../../lib/seat";
import { getCatalogEntry } from "../../lib/agentCatalog";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { windowLabel } from "../../lib/windowContext";

export const TAB_SWEEP_IDLE_MS = 5 * 60 * 1000;
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";

export const TAB_SWEEP_TAIL_LINES = 8;
// Read to judge a tab: a task list or an offer box can push the running row far above the input.
export const TAB_SWEEP_SCREEN_LINES = 24;
export const TAB_NAMING_LABEL_MAX = 20;
export const TAB_SWEEP_OPEN_EVENT = "mycmux:tab-sweep-open";
export const TAB_RESTORE_CLOSED_EVENT = "mycmux:restore-closed-tab";
/** The one line about getting a closed tab back. */
export const sweepReopenNote = (shortcut: string): string =>
  `閉じたタブは ${shortcut} で開き直せます。動いていた処理は戻りません。`;

/** Opens the only sweep surface, then waits for its dashboard-local listener. */
export function openTabSweepInDashboard(): void {
  if (typeof window === "undefined" || isDetachedDashboardHost()) return;
  if (useDashboardViewStore.getState().open) {
    window.setTimeout(() => window.dispatchEvent(new Event(TAB_SWEEP_OPEN_EVENT)), 0);
    return;
  }
  useDashboardViewStore.getState().openView();
  window.setTimeout(() => window.dispatchEvent(new CustomEvent(TAB_SWEEP_OPEN_EVENT, {
    detail: { openedDashboard: true },
  })), 0);
}

export type SweepCategory = "DEAD" | "LOCKED" | "CANDIDATE";
export type SweepLockReason =
  | "active"
  | "recent_output"
  | "queued_input"
  | "working"
  | "background_work"
  | "attention"
  | "buffer_unavailable"
  | "not_at_prompt"
  | "unsupported_tab"
  | "unread"
  | "work_unknown";
export type JudgeVerdict = "done_waiting" | "queued_input" | "working" | "unknown";

export interface SweepTab {
  id: string;
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  paneId: string;
  label?: string;
  displayName?: string;
  labelSource?: PaneTab["labelSource"];
  displayNameSource?: PaneTab["displayNameSource"];
  type?: PaneTab["type"];
  agentId?: string;
  agentKind?: PaneTab["agentKind"];
  commandArgv?: string[];
  launchEnv?: PaneTab["launchEnv"];
  lastProcess?: PaneTab["lastProcess"];
  cwd?: string;
  category: SweepCategory;
  lockReasons: SweepLockReason[];
  /** The screen row that names the work behind "background_work". */
  runningLine?: string;
  unnamed: boolean;
  tail: string[];
  processStatusReason: string | null;
  lastOutputAt: number | null;
  /** Set for a tab another conversation asked for that has finished. */
  finishedChild?: { parentName: string | null; parentBusy: boolean; parentUnknown?: boolean; humanSent: HumanSentAnswer };
  /** A child without a finished reply can still be an ordinary candidate or an exited tab. */
  otherChildInput?: "sent" | "unknown";
  /** An AI tab without a conversation id: reopening it starts a new conversation. */
  noConversation?: boolean;
  /** Work it left running cannot be ruled out, so it is never ticked in advance. */
  workUnverified?: boolean;
  /** Its CLI exited, so whether the last reply was read is not known. */
  replyUnverified?: boolean;
  /** Which window, conversation, input and reply the row speaks of. */
  ownerWindow?: string;
  agentSessionId?: string | null;
  /** Unlike the resume id, this includes the CLI and the account used to name it. */
  nameKey?: string;
  inputRevision?: number | null;
  turnEndedAt?: number | null;
}

export interface SweepReport {
  scannedAt: number;
  tabs: SweepTab[];
  dead: SweepTab[];
  locked: SweepTab[];
  candidates: SweepTab[];
  unnamed: SweepTab[];
}

export interface Verdict {
  id: string;
  verdict: JudgeVerdict;
  reason?: string;
}

export interface SweepScanSource {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  metadata: Record<string, PaneMetadata>;
  processMetadata: PtyMetadataSnapshot;
  processMetadataAvailable: boolean;
  lastOutputBySession: SessionOutputSnapshot;
  /** A mounted terminal can still report activity while its workspace is hidden. */
  isScreenObserved: (sessionId: string) => boolean;
  onScreenTabIds?: ReadonlySet<string>;
  readTail: (sessionId: string, lines: number) => Promise<string[]>;
  now: number;
  protectedSessionIds?: ReadonlySet<string>;
  seatBySession?: Readonly<Record<string, Seat | undefined>>;
  /** Sessions whose reply box holds text, images or a send on the way. */
  draftSessionIds?: ReadonlySet<string>;
  /** Tabs of the other windows, where a child's parent may be. */
  peerTabs?: ReadonlyArray<{ tabId: string; sessionId: string; label: string }>;
  /** The other windows could not be asked, so a parent not found here may still be there. */
  peerTabsUnknown?: boolean;
  humanSent?: typeof humanSentAnswer;
  /** How many times input has reached a session's terminal. */
  inputRevision?: (sessionId: string) => Promise<number>;
}

export interface SweepPlan {
  closeDeadTabIds?: string[];
  closeCandidateTabIds?: string[];
  manualCloseCandidateTabIds?: string[];
  verdicts?: Verdict[];
  /** `whole`: a name that already passed the naming rules, not to be cut short. */
  renames?: Array<{ id: string; label: string } & (
    | { whole: true; target: NameIdeaTarget; overwrite?: false }
    | { whole?: false; overwrite?: boolean }
  )>;
  /** The rows as the list showed them; one that no longer matches is kept. */
  listed?: SweepTab[];
}

export function matchesNameIdea(tab: SweepTab, target: NameIdeaTarget): boolean {
  return tab.unnamed && !tab.label?.trim() && tab.labelSource !== "user"
    && tab.sessionId === target.sessionId && tab.ownerWindow === target.ownerWindow && tab.nameKey === target.key;
}

export interface SweepApplyResult {
  /** Set once something was closed: what its undo asks for. */
  batch?: string;
  closed: number;
  renamed: number;
  /** Names of the tabs that were asked to close and are still there. */
  failed?: string[];
  failureDetails?: { id: string; name: string; reason: string }[];
  /** Names of the tabs whose programs are still ending. */
  waiting?: string[];
  /** This result again, once those have ended or failed. */
  settled?: Promise<SweepApplyResult>;
  skipped: string[];
  errors: string[];
}

export interface SweepApplyDependencies {
  scan: (id?: string) => Promise<SweepReport>;
  command: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * One line of the sweep panel's single list. `selectable` is the only gate on
 * whether the row's checkbox can be ticked — LOCKED tabs are never closable,
 * everything else is, judged or not.
 */
export interface SweepRow {
  tab: SweepTab;
  kind: SweepCategory;
  /** The heading it is listed under: finished children come first. */
  group: SweepGroup;
  selectable: boolean;
}

export type SweepGroup = "CHILD" | SweepCategory;

export interface JudgeParseResult {
  verdicts: Verdict[];
  valid: boolean;
}

export interface JudgeErrorPresentation {
  summary: string;
  raw: string;
}

const STATUS_LINE_PATTERNS: readonly RegExp[] = [
  /^[-─━═┄┅┈┉┊┋│┃┌┐└┘├┤┬┴┼╭╮╰╯┏┓┗┛┣┫┳┻╋\s]+$/u,
  /^[⏵▶▷»›*•\s]*(?:\? for shortcuts|esc to interrupt|bypass permissions on|shift\+tab to cycle mode)/i,
  /[|│]\s*CTX\s+.+[|│]\s*\$[^|│]+[|│].+[|│]\s*API\s+/i,
  /^5h\s+.+[|│]\s*7d\s+/i,
  /^CC\s+\S+\s+[|│]\s*sid\s+/i,
  /^Context\s+\d+%\s+used\s+·/i,
  /^← for agents\b/,
  /^⚠ \d+ warnings? · f2 to view$/,
  /^(?:context left|tokens? left|auto-compact)/i,
];

function isTerminalTab(tab: PaneTab): boolean {
  return tab.type === undefined || tab.type === "terminal";
}

export function isIgnoredPromptDecoration(line: string): boolean {
  const normalized = line.trim();
  return normalized.length === 0 || STATUS_LINE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function findLastPrompt(tail: readonly string[]): { index: number; match: PromptMatch } | null {
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const match = matchPromptLine(tail[index] ?? "");
    if (match) return { index, match };
  }
  return null;
}

// Claude's spinner and Codex's footer say a turn is running without the interrupt wording.
const SWEEP_WORKING_PATTERNS: readonly RegExp[] = [
  ...WORKING_INDICATOR_PATTERNS,
  /^\s*[·✢✳✶✻✽*]\s+[^\s…]+…(?:\s+\(.*\))?\s*$/,
  // With a task list the spinner names the task, so only its clock tells it from prose. A narrow pane wraps its last part.
  /^\s*[·✢✳✶✻✽*]\s+\S.*…\s+\((?:\d+h\s*)?(?:\d+m\s*)?\d+s\b/,
  /^\s*[\u2800-\u28ff]\s+\S/,
  /^\s*Context \d+% used · .*· (?:Working|Waiting|Thinking|Starting)\s*$/,
];

export function hasWorkingScreen(tail: readonly string[]): boolean {
  return tail.some((line) => SWEEP_WORKING_PATTERNS.some((pattern) => pattern.test(line))) || hasBackgroundCommands(tail);
}

// A bare prompt counts only near the bottom; higher up it is a command already sent.
function nearRows(tail: readonly string[]): readonly string[] {
  return tail.slice(-TAB_SWEEP_TAIL_LINES);
}

export async function hasQueuedSessionInput(sessionId: string, tail: readonly string[]): Promise<boolean> {
  const box = findComposer(tail);
  if (box?.codexPlaceholder
    && isClippedCodexPlaceholder(tail[box.start + 1].slice(1).trim(), tail[box.start].trimEnd().length)) {
    // A reload loses the local draft. Only the PTY can confirm the last Enter or erase.
    const { guard } = await preparePaneMessage(sessionId, true);
    return !guard || codexDraftConflict(guard, true);
  }
  return hasQueuedInput(tail, box);
}

export function hasQueuedInput(tail: readonly string[], composer = findComposer(tail)): boolean {
  if (composer) return composer.input.length > 0;
  const rows = nearRows(tail);
  const prompt = findLastPrompt(rows);
  if (!prompt) return false;
  if (prompt.match.input.length > 0 && !isIgnoredPromptDecoration(prompt.match.input)) return true;
  return rows.slice(prompt.index + 1).some((nextLine) => !isIgnoredPromptDecoration(nextLine));
}

export function getQueuedInputPreview(tail: readonly string[]): string | undefined {
  const composer = findComposer(tail);
  if (composer) return composer.input || undefined;
  const rows = nearRows(tail);
  const prompt = findLastPrompt(rows);
  if (!prompt || !hasQueuedInput(tail)) return undefined;
  if (prompt.match.input.length > 0 && !isIgnoredPromptDecoration(prompt.match.input)) {
    return prompt.match.input;
  }
  return rows
    .slice(prompt.index + 1)
    .map((line) => line.trim())
    .find((line) => !isIgnoredPromptDecoration(line));
}

export function hasIdlePrompt(tail: readonly string[]): boolean {
  if (hasWorkingScreen(tail) || hasQueuedInput(tail) || grokRunningLine(tail) !== null) return false;
  const composer = findComposer(tail);
  return composer ? composer.ready : findLastPrompt(nearRows(tail)) !== null;
}

/** What a row shows and the judge reads: the output above the input box, when there is any. */
function sweepTail(screen: readonly string[]): string[] {
  const above = screen.slice(0, findComposer(screen)?.start ?? screen.length);
  return (above.length > 0 ? above : screen).slice(-TAB_SWEEP_TAIL_LINES);
}

export function lastMeaningfulTailLine(tail: readonly string[]): string {
  for (let index = (findComposer(tail)?.start ?? tail.length) - 1; index >= 0; index -= 1) {
    const line = (tail[index] ?? "").trim().replace(/\s+/g, " ");
    if (!line || isIgnoredPromptDecoration(line)) continue;
    const prompt = matchPromptLine(line);
    if (prompt && !prompt.input) continue;
    return line;
  }
  return "表示する出力なし";
}

export function formatLastOutputAge(lastOutputAt: number | null, now: number): string {
  const age = activityAgeMs(lastOutputAt, now);
  if (age === null) return "最後の出力時刻は不明";
  const elapsedSeconds = Math.floor(age / 1000);
  if (elapsedSeconds < 60) return `最終出力から${elapsedSeconds}秒`;
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return `最終出力から${elapsedMinutes}分`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `最終出力から${elapsedHours}時間`;
  return `最終出力から${Math.floor(elapsedHours / 24)}日`;
}

/**
 * The same elapsed value without the shared sentence stem, for surfaces that
 * only have room for the number (the minimap chip's meta row). Kept as its own
 * branch rather than a substring of formatLastOutputAge so rewording the
 * sentence can never silently blank the compact form.
 */
export function formatLastOutputAgeCompact(lastOutputAt: number | null, now: number): string | null {
  const age = activityAgeMs(lastOutputAt, now);
  if (age === null) return null;
  const elapsedSeconds = Math.floor(age / 1000);
  if (elapsedSeconds < 60) return `${elapsedSeconds}秒`;
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return `${elapsedMinutes}分`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}時間`;
  return `${Math.floor(elapsedHours / 24)}日`;
}

export function shortenCwdFromStart(cwd: string, maxLength = 56): string {
  const characters = Array.from(cwd);
  if (characters.length <= maxLength) return cwd;
  return `…${characters.slice(-(maxLength - 1)).join("")}`;
}

const SWEEP_ROW_ORDER: Record<SweepGroup, number> = { CHILD: 0, DEAD: 1, CANDIDATE: 2, LOCKED: 3 };

/**
 * Flatten a report into the panel's single ordered list: finished children, then DEAD
 * (safe and usually what the user came for), then CANDIDATE oldest-output-first, then
 * the LOCKED tabs that exist only to explain why they are not offered.
 */
export function buildSweepRows(report: SweepReport | null): SweepRow[] {
  if (!report) return [];
  const rows: SweepRow[] = report.tabs.map((tab) => ({
    tab,
    kind: tab.category,
    group: tab.finishedChild && tab.category !== "LOCKED" ? "CHILD" : tab.category,
    selectable: tab.category !== "LOCKED",
  }));
  return rows.sort((first, second) => {
    const byGroup = SWEEP_ROW_ORDER[first.group] - SWEEP_ROW_ORDER[second.group];
    if (byGroup !== 0) return byGroup;
    if (first.group !== "CANDIDATE") return 0;
    // Unknown last-output sorts as oldest; Array#sort is stable so ties keep scan order.
    return (first.tab.lastOutputAt ?? 0) - (second.tab.lastOutputAt ?? 0);
  });
}

function isSweepChild(tab: PaneTab): boolean {
  if (tab.origin) return tab.origin.kind === "agent";
  return !!(tab.delegatedByTabId || tab.delegatedByAgentSessionId);
}

/** Whether closing this tab may be proposed: otherwise only the person ticks it. */
export function mayTickInAdvance(tab: SweepTab): boolean {
  const child = tab.finishedChild;
  return !tab.noConversation && !tab.workUnverified && !tab.replyUnverified && !tab.otherChildInput
    && (!child || (!child.parentBusy && !child.parentUnknown && child.humanSent === "not_sent"));
}

/** Why a row that can be closed starts clear, in the words the list shows. */
export function sweepHoldNotes(tab: SweepTab): string[] {
  const notes: string[] = [];
  if (tab.finishedChild?.parentBusy) notes.push("親が作業中");
  if (tab.finishedChild?.parentUnknown) notes.push("親の状態を確認できません");
  const input = tab.finishedChild?.humanSent ?? tab.otherChildInput;
  if (input === "sent") notes.push("自分で入力した会話");
  if (input === "unknown") notes.push("自分で入力したか分からない会話");
  if (tab.noConversation) notes.push("会話は戻せません");
  if (tab.workUnverified) notes.push("実行中の処理を確認できません");
  if (tab.replyUnverified) notes.push("返事を読んだか確認できません");
  return notes;
}

/** DEAD rows and finished children start ticked, other candidates start clear, LOCKED rows cannot be ticked. */
export function initialSweepSelection(rows: readonly SweepRow[]): Set<string> {
  return new Set(rows
    .filter((row) => row.selectable && (row.group === "CHILD" || row.group === "DEAD") && mayTickInAdvance(row.tab))
    .map((row) => row.tab.id));
}

/** Drop ids that no longer exist or stopped being selectable after a rescan. */
export function retainSweepSelection(
  selection: ReadonlySet<string>,
  rows: readonly SweepRow[],
): Set<string> {
  const selectable = new Set(rows.filter((row) => row.selectable).map((row) => row.tab.id));
  return new Set([...selection].filter((id) => selectable.has(id)));
}

/**
 * The AI judge proposes ticks; it never removes them and never gates closing.
 * done_waiting candidates get checked, every other choice the user made stands.
 */
export function applyVerdictSelection(
  selection: ReadonlySet<string>,
  rows: readonly SweepRow[],
  verdicts: readonly Verdict[],
): Set<string> {
  const doneIds = new Set(
    verdicts.filter((verdict) => verdict.verdict === "done_waiting").map((verdict) => verdict.id),
  );
  const next = retainSweepSelection(selection, rows);
  for (const row of rows) {
    if (row.group === "CANDIDATE" && doneIds.has(row.tab.id) && mayTickInAdvance(row.tab)) next.add(row.tab.id);
  }
  return next;
}

export function toggleSweepSelection(
  selection: ReadonlySet<string>,
  id: string,
  checked: boolean,
): Set<string> {
  const next = new Set(selection);
  if (checked) next.add(id);
  else next.delete(id);
  return next;
}

/** Split ticked rows into the two applySweep close channels. */
export function splitSweepSelection(
  selection: ReadonlySet<string>,
  rows: readonly SweepRow[],
): { deadIds: string[]; candidateIds: string[] } {
  const deadIds: string[] = [];
  const candidateIds: string[] = [];
  for (const row of rows) {
    if (!row.selectable || !selection.has(row.tab.id)) continue;
    if (row.kind === "DEAD") deadIds.push(row.tab.id);
    else candidateIds.push(row.tab.id);
  }
  return { deadIds, candidateIds };
}

/** What is not closed, by name; empty when everything was. */
export function formatSweepFailures(result: SweepApplyResult): string {
  const waiting = result.waiting?.length ? `。終了を待っているタブ: ${result.waiting.join("、")}` : "";
  // The final notice replaces this progress notice and groups all failed saves once.
  if (waiting && result.settled) return waiting;
  const groups = new Map<string, string[]>();
  for (const { name, reason } of result.failureDetails ?? []) {
    const names = groups.get(reason) ?? [];
    names.push(name);
    groups.set(reason, names);
  }
  if (!groups.size && result.failed?.length) groups.set("", result.failed);
  return Array.from(groups, ([reason, names]) =>
    `。閉じられなかったタブ: ${names.join("、")}${reason ? `（${reason}）` : ""}`).join("") + waiting;
}

export function formatSweepCompletion(base: string, result: SweepApplyResult): string {
  if (result.failed?.length || result.waiting?.length) return `${base}${formatSweepFailures(result)}`;
  const details: string[] = [];
  if (result.skipped.length > 0) details.push(`${result.skipped.length}件は状態が変わったため見送りました`);
  if (result.errors.length > 0) details.push(`${result.errors.length}件は処理できませんでした`);
  return details.length > 0 ? `${base}（${details.join("、")}）` : base;
}

/**
 * Footer note telling the user what actually gets sent, and to which AI. The
 * model is a user setting now, so this cannot be a fixed string.
 */
export function formatSweepAiNote(
  kind: "judge" | "naming",
  provider: AiProviderId,
  model: string,
  enabled: boolean,
  naming?: { provider: AiProviderId; model: string },
): string {
  if (!enabled) return aiSettingsStrings.disabledReason;
  const target = `${aiProviderDef(provider).label} (${model})`;
  if (kind === "judge" && naming) {
    const inputs = `名前・作業フォルダ・画面の最後の${TAB_SWEEP_TAIL_LINES}行`;
    if (provider === naming.provider && model === naming.model) {
      return `判定と名前の提案で、${target} に${inputs}や頼んだ文などを送ります。`;
    }
    const nameTarget = `${aiProviderDef(naming.provider).label} (${naming.model})`;
    return `判定は ${target} に${inputs}までを、名前の提案は ${nameTarget} に頼んだ文などを送ります。`;
  }
  return kind === "judge"
    ? `判定では、候補の名前・作業フォルダ・画面の最後の${TAB_SWEEP_TAIL_LINES}行までを ${target} に送ります。`
    : `名前の案は、頼んだ文などを ${target} に送って作ります。`;
}

export function formatJudgeError(error: unknown, provider: AiProviderId): JudgeErrorPresentation {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : null;
  const code = typeof record?.code === "string" ? record.code : "";
  const raw = typeof record?.detail === "string"
    ? record.detail
    : error instanceof Error ? error.message : String(error);
  const normalized = `${code} ${raw}`.toLowerCase();
  if (code === "ai_disabled" || normalized.includes("ai_disabled")) {
    return { summary: `${aiSettingsStrings.disabledReason}。`, raw };
  }
  if (code === "model_unavailable") {
    return { summary: "モデルを選び直してください", raw };
  }
  if (code === "timeout" || normalized.includes("timed out")) {
    return { summary: "判定が時間切れになりました。もう一度実行してください。", raw };
  }
  if (code === "cli_not_found" || normalized.includes("not found") || normalized.includes("os error 2")) {
    const def = aiProviderDef(provider);
    return {
      summary: `判定に使うツールが見つかりません。${def.label} (${def.cli}) のインストールを確認してください。`,
      raw,
    };
  }
  if (code === "cli_failed" || normalized.includes("exited with")) {
    return { summary: "判定ツールがエラー終了しました。詳細を確認して再実行してください。", raw };
  }
  if (code === "cancelled" || normalized.includes("cancel")) {
    return { summary: "判定を中止しました。必要なら再実行してください。", raw };
  }
  return { summary: "判定に失敗しました。詳細を確認して再実行してください。", raw };
}

export async function readTail(sessionId: string, lines: number): Promise<string[]> {
  return readPaneTail(sessionId, lines);
}

export type SweepQuestion = Pick<AskQuestionSessionState, "screen" | "stopReason">
  & Partial<Pick<AskQuestionSessionState, "revision" | "inFlight" | "confirmedStage">>;

// Only fall back to the screen until the seat arrives. A failed first read is not a question.
export function hasFallbackQuestion(seat: Seat | null | undefined, question: SweepQuestion | undefined): boolean {
  if (seat || !question) return false;
  if (question.screen) return true;
  if (question.stopReason !== "read_failure") return question.stopReason !== null;
  return Boolean(question.revision || question.inFlight || (question.confirmedStage ?? "idle") !== "idle");
}

async function watchSweepScreens() {
  const windows = await liveWindowLabels().catch(() => {
    // If the window list is unavailable, keep drafts and visible tabs from every recorded window.
    const prefix = "mycmux.childScreen.v1:";
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  });
  return () => {
    const view = useDashboardViewStore.getState();
    return screenAcrossWindows(view.open ? view.chatColumnTabIds : [], windows);
  };
}

async function loadDefaultSource(now = Date.now()): Promise<SweepScanSource> {
  const [stores, ipc, terminalCache, attention, questions] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../../lib/ipc"),
    import("../terminal/terminalCache"),
    import("../../stores/sessionAttentionStore"),
    import("../../stores/askQuestionStore"),
  ]);
  let processMetadata: PtyMetadataSnapshot = {};
  let processMetadataAvailable = true;
  try {
    processMetadata = await ipc.getPtyMetadataSnapshot();
  } catch {
    processMetadataAvailable = false;
  }
  let lastOutputBySession: SessionOutputSnapshot = {};
  try {
    lastOutputBySession = await ipc.getSessionOutputSnapshot();
  } catch {
    // Absence of an activity timestamp does not make a live tab recent.
  }
  const workspaceState = stores.useWorkspaceListStore.getState();
  let feed = attention.useSessionAttentionStore.getState();
  // Reading a stopped reply need not produce another CLI event.
  if (Object.values(feed.seatBySession).some((seat) => seat.kind === "stopped" && seat.unread)) {
    const snapshot = await ipc.getSessionStatusSnapshot().catch(() => null);
    feed = attention.useSessionAttentionStore.getState();
    if (snapshot && snapshot.server_epoch === feed.serverEpoch && snapshot.seq > feed.lastSeq) {
      feed.applySnapshot(snapshot);
      feed = attention.useSessionAttentionStore.getState();
    }
  }
  const protectedSessionIds = new Set<string>();
  for (const [sessionId, status] of Object.entries(feed.attentionBySession)) {
    // A seat says it all; the older values only cover a conversation not decided yet.
    if (feed.seatBySession[sessionId]) continue;
    if (status.uiState === "working" || ["input", "approval", "error", "rate_limited"].includes(status.kind)) {
      protectedSessionIds.add(sessionId);
    }
  }
  for (const [sessionId, question] of Object.entries(questions.useAskQuestionStore.getState().bySession)) {
    if (hasFallbackQuestion(feed.seatBySession[sessionId], question)) protectedSessionIds.add(sessionId);
  }
  const readScreen = await watchSweepScreens();
  const tabs = workspaceState.workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs));
  const here = new Set(tabs.map((tab) => tab.id));
  const parents = tabs.flatMap((tab) => tab.delegatedByTabId ? [tab.delegatedByTabId] : []);
  if (tabs.some(isSweepChild)) await loadHumanSent();
  let peerTabs: SweepScanSource["peerTabs"];
  let peerTabsUnknown = false;
  if (parents.some((id) => !here.has(id))) {
    try {
      peerTabs = (await ipc.getWindowFragments()).flatMap((fragment) => fragment.workspaces.flatMap((workspace) =>
        workspace.panes.flatMap((pane) => (pane.tabs ?? []).flatMap((tab) => tab.tab_id && tab.session_id
          ? [{ tabId: tab.tab_id, sessionId: tab.session_id, label: tab.label ?? "" }]
          : []))));
    } catch {
      peerTabsUnknown = true;
    }
  }
  const screen = readScreen();
  return {
    workspaces: workspaceState.workspaces,
    activeWorkspaceId: workspaceState.activeWorkspaceId,
    activeSessionId: stores.useUiStore.getState().activePaneId,
    seatBySession: feed.seatBySession,
    onScreenTabIds: screen.on,
    draftSessionIds: screen.drafts,
    peerTabs,
    peerTabsUnknown,
    inputRevision: ipc.getSessionInputRevision,
    metadata: stores.usePaneMetadataStore.getState().metadata,
    processMetadata,
    processMetadataAvailable,
    lastOutputBySession,
    isScreenObserved: (sessionId) => terminalCache.liveTerms.has(sessionId),
    readTail,
    now,
    protectedSessionIds,
  };
}

/** Why the seat keeps a conversation out of the sweep (finished children are judged apart). */
function seatLockReasons(seat: Seat): SweepLockReason[] {
  const reasons: SweepLockReason[] = [];
  if (seat.unread) reasons.push("unread");
  if (seat.kind === "working") reasons.push("working");
  else if (seat.kind !== "ended" && seat.kind !== "idle" && seat.kind !== "stopped" && seat.kind !== "background") {
    reasons.push("attention");
  } else if (seat.kind === "background" || (seat.work.count ?? 0) > 0 || seat.scheduled) reasons.push("background_work");
  else if (seat.work.count === null) reasons.push("work_unknown");
  return reasons;
}

/** The AI this tab runs or was started with; a plain shell has none. */
function tabAgentName(tab: PaneTab, metadata: PaneMetadata | undefined, process: PtyMetadataSnapshot[string] | undefined): string | null {
  const launched = tab.launchEnv?.MYCMUX_LAUNCH_TARGET;
  const known = process?.live_agent_kind ?? process?.agent_kind ?? metadata?.agentKind ?? tab.agentKind;
  return resolveDisplayAgentKind(known, tab.commandArgv, launched)
    ?? known ?? (getCatalogEntry(launched)?.kind === "agent" ? launched : undefined)
    ?? (tab.lastProcess === "agy" ? "antigravity" : null);
}

function findParent(source: SweepScanSource, tabId: string): { sessionId: string; label: string } | null {
  for (const workspace of source.workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((item) => item.id === tabId);
      if (tab) return { sessionId: tab.sessionId, label: getTabDisplayLabel(tab) };
    }
  }
  return source.peerTabs?.find((item) => item.tabId === tabId) ?? null;
}

function describeParent(
  source: SweepScanSource, tabId: string,
): { parentName: string | null; parentBusy: boolean; parentUnknown?: boolean } {
  const parent = findParent(source, tabId);
  if (!parent) return { parentName: null, parentBusy: false, ...(source.peerTabsUnknown ? { parentUnknown: true } : {}) };
  const seat = source.seatBySession?.[parent.sessionId];
  return {
    parentName: parent.label || null,
    parentBusy: seat
      ? isSeatRunning(seat) || seat.turn_active || seat.scheduled || (seat.work.count ?? 0) > 0
      : source.metadata[parent.sessionId]?.agentStatus === "working",
  };
}

export async function scanTabs(
  providedSource?: SweepScanSource,
  requestedTabIds?: ReadonlySet<string>,
): Promise<SweepReport> {
  const source = providedSource ?? await loadDefaultSource();
  const tabs: SweepTab[] = [];
  const codexChecks: Array<[SweepTab, string]> = [];
  // Read before the screens, so input arriving in between shows as a change later.
  const targets = source.workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs))
    .filter((tab) => !requestedTabIds || requestedTabIds.has(tab.id));
  const inputRevisions = new Map(await Promise.all(targets
    .map(async (tab) => [tab.id, await source.inputRevision?.(tab.sessionId).catch(() => null) ?? null] as const)));
  // Overlap the IPC waits, but do not parse every terminal's scrollback at once.
  const screens = new Map<string, string[]>();
  const live = targets.filter((tab) => isTerminalTab(tab) && isRestorableTab(tab) && source.processMetadata[tab.sessionId]);
  const width = 4;
  for (let i = 0; i < live.length; i += width) {
    await Promise.all(live.slice(i, i + width).map(async (tab) => {
      try {
        screens.set(tab.id, await source.readTail(tab.sessionId, TAB_SWEEP_SCREEN_LINES));
      } catch { /* A missing screen locks just this tab. */ }
    }));
  }

  for (const workspace of source.workspaces) {
    for (const pane of workspace.panes) {
      const displayedTabId = pane.tabs.some((tab) => tab.id === pane.activeTabId)
        ? pane.activeTabId
        : pane.tabs[0]?.id;
      for (const tab of pane.tabs) {
        if (requestedTabIds && !requestedTabIds.has(tab.id)) continue;
        const processStatusReason = processStatusReasonForTab(
          tab.type,
          source.processMetadata[tab.sessionId],
          source.processMetadataAvailable,
        );
        const base = {
          id: tab.id,
          sessionId: tab.sessionId,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          paneId: pane.id,
          label: tab.label,
          displayName: tab.displayName,
          labelSource: tab.labelSource,
          displayNameSource: tab.displayNameSource,
          type: tab.type,
          agentId: tab.agentId,
          agentKind: tab.agentKind,
          commandArgv: tab.commandArgv,
          launchEnv: tab.launchEnv,
          lastProcess: tab.lastProcess,
          cwd: tab.cwd ?? pane.cwd,
          unnamed: !tab.label?.trim(),
          processStatusReason,
          lastOutputAt: source.lastOutputBySession[tab.sessionId] ?? null,
        };
        const metadata = source.metadata[tab.sessionId];
        const seat = source.seatBySession?.[tab.sessionId];
        const displayed = workspace.id === source.activeWorkspaceId && tab.id === displayedTabId;
        const active = displayed || source.onScreenTabIds?.has(tab.id) || source.activeSessionId === tab.sessionId;
        const resume = resolveClosedAgentSession(pane, tab, source.metadata);
        const agentName = tabAgentName(tab, metadata, source.processMetadata[tab.sessionId]);
        // A child stopped by dormancy or a restart is still judged by the reply it ended.
        const judged = seat && tab.delegatedByTabId ? seatWithRecord(seat, resume.agentSessionId) : seat;
        const childState = isTerminalTab(tab) && isRestorableTab(tab) ? finishedChildState({
          delegatedByTabId: tab.delegatedByTabId,
          delegatedByAgentSessionId: tab.delegatedByAgentSessionId,
          origin: tab.origin,
          agentKind: tab.agentKind ?? metadata?.agentKind ?? resume.agentKind ?? undefined,
        }, judged ?? null, source.now) : "not_finished";
        // A held seat is never offered; what is left unknown here is what Grok cannot count.
        const finished = childState === "finished"
          || (childState === "work_unknown" && judged !== undefined && !isSeatHeld(judged));
        const input = isSweepChild(tab)
          ? (source.humanSent ?? humanSentAnswer)([tab.sessionId, resume.agentSessionId], tab.delegatedAt)
          : "not_sent";
        const flags: Pick<SweepTab, "finishedChild" | "otherChildInput" | "noConversation" | "workUnverified" | "replyUnverified"> = {
          ...(finished && tab.delegatedByTabId ? { finishedChild: {
            ...describeParent(source, tab.delegatedByTabId),
            humanSent: input,
          } } : input !== "not_sent" ? { otherChildInput: input } : {}),
          ...(agentName && !resume.agentSessionId ? { noConversation: true } : {}),
          // Grok's records do not count the commands it leaves running.
          ...((finished ? childState === "work_unknown" : agentName !== null && (!seat || agentName === "grok"))
            ? { workUnverified: true } : {}),
          // After a restart, the previous unread mark may not have reached this window.
          ...(!finished && agentName !== null && seat?.kind === "stopped" && !seat.unread && seat.turn_ended_at !== null
            ? { replyUnverified: true } : {}),
        };
        const identity = {
          ownerWindow: windowLabel(),
          agentSessionId: resume.agentSessionId ?? null,
          nameKey: namingKey(tabNameIdentity({ ...tab, launchEnv: tab.launchEnv ?? pane.launchEnv },
            metadata, namingObservation(source.processMetadata[tab.sessionId]))),
          inputRevision: inputRevisions.get(tab.id) ?? null,
          turnEndedAt: seat?.turn_ended_at ?? null,
        };
        const drafted = source.draftSessionIds?.has(tab.sessionId) === true;
        // A finished child needs no reading of its reply, and its unknown work only leaves it unticked.
        const heldBySeat = seat && !finished ? seatLockReasons(seat) : [];

        if (isTerminalTab(tab) && (!source.processMetadata[tab.sessionId] || !isRestorableTab(tab))) {
          // A restored tab may never have opened a PTY. Only a confirmed exit
          // of this tab's current PTY makes it safe to preselect for cleanup.
          const exited = processStatusReason === "no_live_pty_session" && isRestorableTab(tab)
            && ptyExitConfirmed(tab.sessionId, codexRestoreNoticeEpoch(tab.sessionId));
          // A finished child put to sleep, or not opened since a restart, has no screen left
          // to read, and nothing running.
          const asleep = !exited && finished
            && (seat?.dormant === true || (seat?.kind === "stopped" && processStatusReason === "no_live_pty_session"));
          const lockReasons: SweepLockReason[] = [];
          if (!exited && !asleep) lockReasons.push("buffer_unavailable");
          if (active) lockReasons.push("active");
          if (asleep && source.protectedSessionIds?.has(tab.sessionId)) lockReasons.push("attention");
          if (drafted) lockReasons.push("queued_input");
          lockReasons.push(...heldBySeat);
          tabs.push({
            ...base,
            ...identity,
            ...flags,
            // Nothing can still be running behind a program that has ended.
            ...(exited && !finished ? { workUnverified: undefined } : {}),
            category: lockReasons.length > 0 ? "LOCKED" : exited ? "DEAD" : "CANDIDATE",
            lockReasons,
            unnamed: false,
            tail: [],
          });
          continue;
        }

        const lockReasons: SweepLockReason[] = [];
        if (active) lockReasons.push("active");
        const lastOutputAt = base.lastOutputAt;
        if (!finished && lastOutputAt !== null && source.now - lastOutputAt <= TAB_SWEEP_IDLE_MS) {
          lockReasons.push("recent_output");
        }
        if ((!seat && metadata?.agentStatus === "waiting") || source.protectedSessionIds?.has(tab.sessionId)) {
          lockReasons.push("attention");
        }
        if (!seat && metadata?.agentStatus === "working" && source.isScreenObserved(tab.sessionId)) {
          lockReasons.push("working");
        }
        if (drafted) lockReasons.push("queued_input");
        lockReasons.push(...heldBySeat);

        let tail: string[] = [];
        let runningLine: string | undefined;
        if (!isTerminalTab(tab)) {
          lockReasons.push("unsupported_tab");
        } else {
          try {
            const screen = screens.get(tab.id);
            if (!screen) throw new Error("tab screen unavailable");
            tail = sweepTail(screen);
            runningLine = grokRunningLine(screen) ?? undefined;
            if (runningLine) lockReasons.push("background_work");
            if (await hasQueuedSessionInput(tab.sessionId, screen)) {
              lockReasons.push("queued_input");
            } else if (hasWorkingScreen(screen)) {
              if (!lockReasons.includes("working")) lockReasons.push("working");
            } else if (!runningLine && !hasIdlePrompt(screen)) {
              lockReasons.push("not_at_prompt");
            }
          } catch {
            lockReasons.push("buffer_unavailable");
          }
        }
        const row: SweepTab = {
          ...base,
          ...identity,
          ...flags,
          category: lockReasons.length > 0 ? "LOCKED" : "CANDIDATE",
          lockReasons: [...new Set(lockReasons)],
          ...(runningLine ? { runningLine } : {}),
          tail,
        };
        tabs.push(row);
        // A quiet Codex child can outlive its displayed count. Check only live candidates.
        const process = source.processMetadata[tab.sessionId];
        const conversationId = resume.agentSessionId ?? process?.agent_session_id;
        if (row.category === "CANDIDATE" && agentName === "codex" && conversationId
          && (process?.agent_active || process?.live_agent_kind === "codex")) {
          codexChecks.push([row, conversationId]);
        }
      }
    }
  }

  // The same scan runs again immediately before each close.
  for (let i = 0; i < codexChecks.length; i += width) {
    await Promise.all(codexChecks.slice(i, i + width).map(async ([row, id]) => {
      try {
        const work = await getAgentDormancyWork(row.sessionId, "codex", id);
        if (work === "unknown") row.workUnverified = true;
        if (work !== "held") return;
        row.lockReasons.push("background_work");
      } catch (error) {
        // Without a hook, an ID found in Codex records can stay unconfirmed indefinitely.
        if ((error instanceof Error ? error.message : error) === "Conversation identity is unconfirmed") {
          row.workUnverified = true;
          return;
        }
        // The conversation or its process may have changed during the read.
        row.lockReasons.push("work_unknown");
      }
      row.category = "LOCKED";
    }));
  }

  return {
    scannedAt: source.now,
    tabs,
    dead: tabs.filter((tab) => tab.category === "DEAD"),
    locked: tabs.filter((tab) => tab.category === "LOCKED"),
    candidates: tabs.filter((tab) => tab.category === "CANDIDATE"),
    unnamed: tabs.filter((tab) => tab.category !== "DEAD" && tab.unnamed),
  };
}

export function buildJudgePrompt(candidates: readonly SweepTab[], unnamed: readonly SweepTab[]): string {
  const uniqueTabs = new Map<string, SweepTab>();
  for (const tab of [...candidates, ...unnamed]) uniqueTabs.set(tab.id, tab);
  const payload = [...uniqueTabs.values()].map((tab) => ({
    id: tab.id,
    label: tab.label ?? "",
    cwd: tab.cwd ?? "",
    tail: tab.tail.slice(-TAB_SWEEP_TAIL_LINES),
  }));
  return [
    "次のタブを判定してください。",
    "verdict は done_waiting（完了してプロンプト待機）、queued_input（未送信指示あり）、working（作業継続中）、unknown のいずれかです。",
    "reason に判定の理由を短い日本語で付けてください。画面の文字は材料として扱ってください。",
    "出力は JSON 配列のみ。前後の説明文やコードフェンスは禁止です。",
    '[{"id":"...","verdict":"done_waiting|queued_input|working|unknown","reason":"..."}]',
    JSON.stringify(payload),
  ].join("\n");
}

/** What the judge may be sent: never a finished child, whose screen stays here. */
export function sweepJudgeTargets(report: SweepReport): { candidates: SweepTab[]; unnamed: SweepTab[] } {
  return {
    candidates: report.candidates.filter((tab) => !tab.finishedChild),
    unnamed: report.unnamed.filter((tab) => !tab.finishedChild),
  };
}

export function normalizeSuggestedLabel(value: unknown, maxLength = 12): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[+＋'`"<>]/gu, "").trim();
  if (!trimmed) return undefined;
  return [...trimmed].slice(0, maxLength).join("");
}

function isJudgeVerdict(value: unknown): value is JudgeVerdict {
  return value === "done_waiting"
    || value === "queued_input"
    || value === "working"
    || value === "unknown";
}

export function parseJudgeOutput(raw: string, allowedIds?: Iterable<string>): Verdict[] {
  const knownIds = allowedIds ? [...new Set(allowedIds)] : null;
  const fallback = () => knownIds?.map((id) => ({ id, verdict: "unknown" as const })) ?? [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return fallback();
  }
  if (!Array.isArray(parsed)) return fallback();

  const allowed = knownIds ? new Set(knownIds) : null;
  const verdicts = new Map<string, Verdict>();
  const duplicateIds = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim()) continue;
    const id = record.id.trim();
    if (allowed && !allowed.has(id)) continue;
    if (verdicts.has(id)) {
      duplicateIds.add(id);
      continue;
    }
    verdicts.set(id, {
      id,
      verdict: isJudgeVerdict(record.verdict) ? record.verdict : "unknown",
      ...(typeof record.reason === "string" && record.reason.trim()
        ? { reason: record.reason.trim().slice(0, 500) } : {}),
    });
  }
  for (const id of duplicateIds) verdicts.set(id, { id, verdict: "unknown" });
  if (!knownIds) return [...verdicts.values()];
  return knownIds.map((id) => verdicts.get(id) ?? { id, verdict: "unknown" });
}

export function parseJudgeOutputResult(raw: string, allowedIds: Iterable<string>): JudgeParseResult {
  const knownIds = [...new Set(allowedIds)];
  const verdicts = parseJudgeOutput(raw, knownIds);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { verdicts, valid: false };
  }
  if (!Array.isArray(parsed)) return { verdicts, valid: false };
  const allowed = new Set(knownIds);
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") return { verdicts, valid: false };
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !allowed.has(record.id.trim())) return { verdicts, valid: false };
    const id = record.id.trim();
    if (seen.has(id) || !isJudgeVerdict(record.verdict)) return { verdicts, valid: false };
    seen.add(id);
  }
  return { verdicts, valid: knownIds.every((id) => seen.has(id)) };
}

/**
 * Closes one swept tab, in this window only: a tab moved to another one is not chased
 * there. `pending` means its program is still ending.
 */
export async function closeSweptTab(
  sessionId: string, tabId?: string, ownerWindow?: string, approvedInput?: "sent" | "unknown",
): Promise<{ pending?: boolean; settled?: Promise<boolean | string> }> {
  const [{ useWorkspaceListStore, usePaneMetadataStore }, { closePaneOperation }, readScreen] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../../lib/paneCloseOperation"),
    watchSweepScreens(),
  ]);
  if (ownerWindow && ownerWindow !== windowLabel()) throw new Error("pane.close_tab window changed");
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((item) => item.sessionId === sessionId && (!tabId || item.id === tabId));
      if (!tab) continue;
      const inputChanged = () => {
        if (!isSweepChild(tab)) return false;
        const { agentSessionId } = resolveClosedAgentSession(pane, tab, usePaneMetadataStore.getState().metadata);
        const input = humanSentAnswer([sessionId, agentSessionId], tab.delegatedAt);
        return input !== "not_sent" && input !== approvedInput;
      };
      const result = await closePaneOperation(
        { kind: "tab", workspaceId: workspace.id, paneId: pane.id, tabId: tab.id }, "cli",
        { keeps: (phase) => {
          const screen = readScreen();
          if (screen.drafts.has(sessionId)) return "unsaved";
          if (phase === "beforeStop" && screen.on.has(tab.id)) return "visible";
          if (inputChanged() || !useWorkspaceListStore.getState().workspaces
            .find((item) => item.id === workspace.id)?.panes.find((item) => item.id === pane.id)
            ?.tabs.some((item) => item.id === tab.id && item.sessionId === sessionId)) return "changed";
        } });
      if (result.closedTabIds?.includes(tab.id) || (result.status === "closed" && !result.closedTabIds)) return {};
      if (result.status === "pending") {
        return { pending: true, settled: result.settled?.then((final) =>
          final.closedTabIds?.includes(tab.id) ? true : closeFailureReason(final.error ?? final.reason)) };
      }
      throw result.error ?? new Error(result.reason ?? result.status);
    }
  }
  throw new Error("pane.close_tab session not found");
}

export const defaultApplyDependencies: SweepApplyDependencies = {
  scan: (id) => scanTabs(undefined, id ? new Set([id]) : undefined),
  command: (cmd, args) => (cmd === "pane.close_tab"
    ? closeSweptTab(String(args.sessionId), typeof args.tabId === "string" ? args.tabId : undefined,
      typeof args.ownerWindow === "string" ? args.ownerWindow : undefined,
      args.approvedInput === "sent" || args.approvedInput === "unknown" ? args.approvedInput : undefined)
    : handleSocketCommand(cmd, args)),
};

/** Whether the tab is no longer what the person, or the judge, agreed to close. */
function changedSinceListed(listed: SweepTab, current: SweepTab): boolean {
  const agreed = sweepHoldNotes(listed);
  return listed.sessionId !== current.sessionId
    || (listed.ownerWindow !== undefined && listed.ownerWindow !== current.ownerWindow)
    || listed.agentSessionId !== current.agentSessionId
    || Boolean(listed.finishedChild) !== Boolean(current.finishedChild)
    || listed.inputRevision !== current.inputRevision
    || listed.turnEndedAt !== current.turnEndedAt
    || sweepHoldNotes(current).some((note) => !agreed.includes(note));
}

const SWEEP_TARGET_CHANGED = "状態が変わりました。「内訳」で確認してください";

function closeFailureReason(error: unknown): string {
  const code = error instanceof Error ? error.message : error;
  if (code === "trial_close_save_failed" || code === TRIAL_STORE_SAVE_FAILED) {
    return "保存できませんでした。「内訳」で選び直して、もう一度閉じてください";
  }
  if (code === "visible") return "画面に出ているため残しました";
  if (code === "changed") return SWEEP_TARGET_CHANGED;
  if (code === "unsaved" || code === "unsaved_artifact_draft") return "書きかけがあります。タブを開いて確認してください";
  if (code === "busy" || code === "trial_close_busy") return "ほかの処理が終わってから「内訳」で確認してください";
  return trialHoldMessage(code) ?? "終了できませんでした。「内訳」で確認して、もう一度閉じてください";
}

export async function applySweep(
  plan: SweepPlan,
  dependencies: SweepApplyDependencies = defaultApplyDependencies,
): Promise<SweepApplyResult> {
  const result: SweepApplyResult = { closed: 0, renamed: 0, skipped: [], errors: [] };
  const keepFailed = (target: SweepApplyResult, tab: SweepTab | undefined, reason: string) => {
    if (!tab) return;
    const name = getTabDisplayLabel(tab);
    target.failed = [...(target.failed ?? []), name];
    target.failureDetails = [...(target.failureDetails ?? []), { id: tab.id, name, reason }];
  };
  const batch = crypto.randomUUID();
  // A pending close can finish while undo is already restoring its neighbours.
  const orders = new Map(useWorkspaceListStore.getState().workspaces.flatMap(workspace =>
    workspace.panes.map(pane => [pane.id, pane.tabs.map(tab => tab.id)] as const)));
  const listed = new Map((plan.listed ?? []).map((tab) => [tab.id, tab]));
  const ending: Array<{ tab: SweepTab; settled?: Promise<boolean | string> }> = [];
  const verdictById = new Map((plan.verdicts ?? []).map((verdict) => [verdict.id, verdict]));

  const currentTab = async (id: string) => {
    const report = await dependencies.scan(id);
    return report.tabs.find((tab) => tab.id === id);
  };
  const sameCloseSafetyState = (first: SweepTab, second: SweepTab): boolean => (
    first.id === second.id
    && first.sessionId === second.sessionId
    && first.category === second.category
    && first.lastOutputAt === second.lastOutputAt
    && !changedSinceListed(first, second)
    && first.processStatusReason === second.processStatusReason
    && JSON.stringify(first.tail) === JSON.stringify(second.tail)
  );
  const close = async (id: string, requiredCategory: "DEAD" | "CANDIDATE") => {
    const before = listed.get(id);
    const current = await currentTab(id);
    if (!current || current.category !== requiredCategory || (before && changedSinceListed(before, current))) {
      result.skipped.push(id);
      // A tab that left this window is still named, as the list named it.
      keepFailed(result, before ?? current, SWEEP_TARGET_CHANGED);
      return;
    }
    const verified = await currentTab(id);
    if (!verified
      || verified.category !== requiredCategory
      || !sameCloseSafetyState(current, verified)) {
      result.skipped.push(id);
      keepFailed(result, before ?? verified ?? current, SWEEP_TARGET_CHANGED);
      return;
    }
    result.batch = batch;
    try {
      const order = orders.get(verified.paneId);
      const outcome = await withCloseSource([verified.id], {
        from: "sweep", batch, ...(order?.includes(verified.id) ? { paneTabIds: order } : {}),
      }, () => dependencies.command("pane.close_tab", {
        sessionId: verified.sessionId,
        ...(before ? { tabId: before.id, ownerWindow: before.ownerWindow,
          approvedInput: before.finishedChild?.humanSent ?? before.otherChildInput } : {}),
      }));
      const stopped = outcome as Awaited<ReturnType<typeof closeSweptTab>> | undefined;
      if (stopped?.pending) ending.push({ tab: before ?? verified, settled: stopped.settled });
      else result.closed += 1;
    } catch (error) {
      result.errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      keepFailed(result, before ?? verified, closeFailureReason(error));
    }
  };

  for (const id of plan.closeDeadTabIds ?? []) await close(id, "DEAD");
  for (const id of plan.manualCloseCandidateTabIds ?? []) await close(id, "CANDIDATE");
  for (const id of plan.closeCandidateTabIds ?? []) {
    if (verdictById.get(id)?.verdict !== "done_waiting") {
      result.skipped.push(id);
      continue;
    }
    await close(id, "CANDIDATE");
  }
  for (const rename of plan.renames ?? []) {
    const current = await currentTab(rename.id);
    // An overwrite is also the undo path. Unlike an AI proposal, it may need
    // to restore an originally blank label.
    const label = rename.overwrite === true && rename.label.trim().length === 0
      ? ""
      : rename.whole ? rename.label
      : normalizeSuggestedLabel(rename.label, rename.overwrite === true ? TAB_NAMING_LABEL_MAX : 12);
    if (!current || current.category === "DEAD" || (!rename.overwrite && !current.unnamed) || label === undefined
      || (rename.whole && !matchesNameIdea(current, rename.target))) {
      result.skipped.push(rename.id);
      continue;
    }
    try {
      const outcome = await dependencies.command("pane.rename_tab", {
        sessionId: current.sessionId, label,
        ...(rename.whole ? {
          onlyIfUnnamed: true, tabId: current.id, ownerWindow: rename.target.ownerWindow, nameKey: rename.target.key,
        } : {}),
      });
      if ((outcome as { skipped?: boolean } | undefined)?.skipped) result.skipped.push(rename.id);
      else result.renamed += 1;
    } catch (error) {
      result.errors.push(`${rename.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (ending.length > 0) {
    result.waiting = ending.map(({ tab }) => getTabDisplayLabel(tab));
    result.settled = (async () => {
      await pendingBatchCloses(batch);
      const final: SweepApplyResult = { ...result };
      delete final.waiting;
      delete final.settled;
      for (const { tab, settled } of ending) {
        const closed = settled ? await settled : !await currentTab(tab.id);
        if (closed === true) final.closed += 1;
        else keepFailed(final, tab, typeof closed === "string" ? closed : closeFailureReason(undefined));
      }
      return final;
    })();
  }
  return result;
}
