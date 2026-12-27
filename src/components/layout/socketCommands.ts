import { resumeMessage } from "./resumeStrings";
import { sessionDraft, type InputLineDraft } from "../../lib/inputLineDraft";
import { isTerminalBufferWritePending, isTerminalDrawing, terminalSizeCache } from "../terminal/terminalCache";
import { matchesQuestionConversation } from "../../lib/askQuestionPrompt";
import { hasDirtyArtifactDrafts, unsavedArtifactDraftError } from "../../stores/artifactDraftStore";
import { hasClaudeLaunchOptions, socketClaudeLaunchEnv } from "../../lib/claudeLaunchProfile";
import { applyTabAccountToLaunchEnv } from "../terminal/terminalLaunchParams";
import {
  writeToSession,
  writeToSessionGuarded,
  getSessionInputRevision,
  getSessionScrollback,
  noteNamingText,
  readAgentSessionMappings,
  resolveLocalPathLinks,
  getWindowFragments,
  type ResumeTarget,
  type PtyMetadataSnapshot,
  type SessionOutputSnapshot,
  type SessionStatusSnapshotPayload,
} from "../../lib/ipc";
import type { AgentSessionKind, Pane, PaneTab, Workspace } from "../../types";
import {
  SHELL_TARGET,
  buildLaunchSpecEnv,
  getCatalogEntry,
  isValidLaunchSpecValue,
} from "../../lib/agentCatalog";
import { agentIdForSessionKind } from "../../lib/agentSessionConfig";
import { requiresLauncherDispatch } from "../../lib/launcherDispatch";
import { buildSpawnLaunchEnv } from "../../lib/spawnLaunchEnv";
import { consumeHandoffLaunchEnv } from "../../lib/handoffLaunchEnv";
import { buildTerminalPaneLaunch, findUnnamedConversation } from "../../lib/terminalPaneLaunch";
import { consumeCodexRestoreReason } from "../../lib/codexRestore";
import { otherWindowWorkspaces, requestPeerTabStart, serializeOtherWindowPanes, type TabStartResult } from "../../lib/socketTabWindows";
import {
  listenForPeerSocketCommandEvent, PEER_COMMAND_TIMEOUT_MS, requestPeerSocketCommand, SocketCommandDeadlineError,
  type PeerSocketCommandRequest, type ResumeWait, type SocketArgs,
} from "../../lib/socketCommandWindows";
import type { TerminalLaunchRequest } from "../terminal/terminalLaunchParams";
import { isDeclarableTarget, isDeclaredTab, isRestorableTab, type RestorablePaneTab } from "../../lib/tabLifecycle";
import { paneKindCapabilities, paneTabKind, isPersistentTab, canTransferTab } from "../../lib/paneKindCapabilities";
import type { PaneMetadata } from "../../stores/paneMetadataStore";
import { seatForControl } from "../../lib/seat";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { resolveTabMark, tabMarkSource } from "../../lib/tabMark";
import { paneContainsSession, workspaceContainsSession } from "../../stores/workspaceListStore";
import {
  DEFAULT_LAYOUT_SIZE,
  columnWidthsMatch,
  rowHeightsMatch,
} from "../../lib/layoutMetrics";
import {
  normalizeReadableSplitColumns,
  reconcileSplitColumnsForPanes,
} from "../../lib/layoutColumns";
import { collectPaneCloseVictims } from "../../lib/paneCloseImpact";
import { beginLayoutOperation, isPreparingLayoutQuit } from "../../lib/layoutQuit";
import { invoke } from "@tauri-apps/api/core";
import { postInboxMessage } from "../../lib/inbox";
import { exitedCli, noteCliExitCommand, usePaneMetadataStore as delegationMetadataStore } from "../../stores/paneMetadataStore";
import { delegationForCaller } from "../dashboard/delegationModel";
import { preparePaneMessage, writePaneMessage, verifyPaneMessage, sendIntervention, type InterventionExpectation, type MessageSendGuard } from "../../lib/livebrief";
import { interventionResultText } from "../dashboard/interventionRouting";
import { buildComposerPayload, composerAgentExited, expandCodexTabs, normalizeComposerText, resolveComposerAgentLabelKind, resolveComposerTarget, shiftEnterSequence } from "../../lib/composerSend";
import { AGENT_DISPLAY_NAMES } from "../../lib/agentDisplayKind";
import { browserTabTitle } from "../../lib/tabDisplayLabel";
import { IMAGE_PATH_LINE, matchComposerMessage } from "../../lib/composerMessageMatch";
import { CODEX_DRAFT_REMAINING, isAttachedImagePath, markPartialDraft, partialDraftEpoch } from "../composer/draftImages";
import { codexDraftConflict, findComposer, isClippedCodexPlaceholder, isCodexPlaceholder, type CodexDraftGuard } from "../../lib/workingIndicators";
import { claudeAsks, scanAskQuestion } from "../../lib/askQuestionScan";
import { ptyReadGeneration, type PtyReadGeneration } from "../../lib/ptyReadGeneration";
import { finishedRows, opensCodexQuestion, scanForApproval } from "../../lib/approvalScan";
import { TERMINAL_IPC_TIMEOUT_MS, withTerminalDeadline } from "../../lib/terminalDeadline";
import type { TerminalScreenSnapshot } from "../terminal/terminalScreenSnapshot";

import type { WebPaneBounds, WebPaneTarget, WebPaneTargetInfo, WebPaneWaitResult, WebPaneModifier, WebPaneNativeBudget } from "../workspace/webPaneApi";

import {
  acquireWebPaneCommandLock, cancelWebPaneCommandWaiters, webPaneCommandContext,
  withWebPaneCommandLock, type WebPaneCommandContext,
} from "../workspace/webPaneCommandQueue";

type SpawnCommand = "pane.spawn" | "pane.spawn_tab";
const SPAWN_EVENTS = { request: "mycmux://socket-spawn", response: "mycmux://socket-spawn-result" };
interface SocketTarget {
  kind: "session" | "pane" | "tab" | "workspace";
  id: string;
  workspaceId?: string;
  missingError: string;
}
class SocketTargetNotFound extends Error {}

/** Only identifiers that choose an operation's location are routing anchors.
 * Conversation ids, parentTabId and activation-restore tokens are not targets. */
function socketCommandTargets(cmd: string, args: SocketArgs): SocketTarget[] {
  const sessionId = socketArgString(args, "sessionId", "session_id");
  const paneId = socketArgString(args, "paneId", "pane_id");
  const tabId = socketArgString(args, "tabId", "tab_id");
  const workspaceId = socketArgString(args, "workspaceId", "workspace_id", "id");
  const explicitWorkspaceId = socketArgString(args, "workspaceId", "workspace_id");
  const anchor = socketArgString(args, "anchorSessionId", "anchor_session_id");
  const target = (kind: SocketTarget["kind"], id: string | undefined, missingError: string, scope?: string): SocketTarget[] =>
    id ? [{ kind, id, missingError, workspaceId: scope }] : [];
  if (["workspace.select", "select_workspace", "workspace.rename", "rename_workspace", "workspace.close", "close_workspace", "pane.list", "list_panes"].includes(cmd)) {
    return target("workspace", workspaceId, `workspace not found: ${workspaceId}`);
  }
  if (cmd === "pane.spawn" || cmd === "pane.spawn_tab") {
    const anchorPaneId = cmd === "pane.spawn" ? socketArgString(args, "anchorPaneId", "anchor_pane_id") : undefined;
    return [
      ...target("workspace", explicitWorkspaceId, `workspace not found: ${explicitWorkspaceId}`),
      ...target("session", anchor, `${cmd} anchor session not found`, explicitWorkspaceId),
      ...target("pane", anchorPaneId, `${cmd} anchor pane not found`, explicitWorkspaceId),
    ];
  }
  if (cmd === "pane.close_tabs") {
    const ids = Array.isArray(args?.tabIds) ? args.tabIds.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
    return [...new Set(ids)].flatMap(id => target("tab", id, `pane.close_tabs tab not found: ${id}`));
  }
  if (cmd === "pane.declare_tab") return paneId
    ? target("pane", paneId, "pane.declare_tab requires paneId or sessionId")
    : target("session", sessionId, "pane.declare_tab requires paneId or sessionId");
  if (cmd === "pane.launch_declared") return socketArgString(args, "requestId", "request_id")
    ? target("tab", tabId, "pane.launch_declared tab not found") : [];
  if (cmd === "pane.move") {
    if (Boolean(sessionId) === Boolean(paneId)) return [];
    return [
      ...target("workspace", explicitWorkspaceId, `workspace not found: ${explicitWorkspaceId}`),
      ...target(paneId ? "pane" : "session", paneId ?? sessionId, `pane not found: ${paneId ?? sessionId}`, explicitWorkspaceId),
    ];
  }
  if (["pane.read", "pane.screen", "pane.capture", "pane.send_text", "pane.close_tab", "pane.rename_tab", "pane.activate_tab", "pane.start_tab"].includes(cmd)) {
    return target("session", sessionId, cmd === "pane.read" || cmd === "pane.screen" || cmd === "pane.capture" || cmd === "pane.send_text"
      ? `${cmd === "pane.capture" ? "pane.screen" : cmd} session is not a known pane` : `${cmd} session not found`);
  }
  if (cmd === "web.open") return target("session", anchor, "web.open anchor session not found");
  if (cmd.startsWith("web.") && cmd !== "web.list" && SOCKET_COMMAND_NAMES.includes(cmd as SocketCommandName)) {
    if (tabId) return target("tab", tabId, `${cmd === "web.read" || cmd === "web.focus" || cmd === "web.close" || cmd === "web.push" ? "" : cmd + " "}web tab not found: ${tabId}`);
    if (cmd !== "web.focus" && cmd !== "web.close") return target("session", anchor, `${cmd} found no matching web tab in the target workspace`);
  }
  return [];
}

function ownsSocketTarget(target: SocketTarget, workspace: Workspace): boolean {
  if (target.workspaceId && workspace.id !== target.workspaceId) return false;
  if (target.kind === "workspace") return workspace.id === target.id;
  return workspace.panes.some(pane => target.kind === "pane" ? pane.id === target.id
    : target.kind === "session" ? paneContainsSession(pane, target.id)
      : pane.tabs.some(tab => tab.id === target.id));
}

function fragmentOwnsSocketTarget(target: SocketTarget, workspace: import("../../lib/ipc").WorkspaceConfig): boolean {
  if (target.workspaceId && workspace.id !== target.workspaceId) return false;
  if (target.kind === "workspace") return workspace.id === target.id;
  return workspace.panes.some(pane => target.kind === "pane" ? pane.pane_id === target.id
    : target.kind === "session" ? pane.session_id === target.id || pane.tabs?.some(tab => tab.session_id === target.id)
      : pane.tabs?.some(tab => tab.tab_id === target.id));
}

/** Ignore our own published snapshot, but never deduplicate two different
 * owners by workspace id: a transfer in progress must fail closed. */
export function socketCommandWindowsForRequest(
  cmd: string, args: SocketArgs, own: readonly Workspace[],
  fragments: readonly import("../../lib/ipc").WindowFragment[], ownLabel: string,
): Map<string, SocketTarget[]> {
  const groups = new Map<string, SocketTarget[]>();
  for (const target of socketCommandTargets(cmd, args)) {
    const owners = new Set<string>();
    if (own.some(workspace => ownsSocketTarget(target, workspace))) owners.add(ownLabel);
    for (const fragment of fragments) {
      if (fragment.window_label !== ownLabel && fragment.workspaces.some(workspace => fragmentOwnsSocketTarget(target, workspace))) owners.add(fragment.window_label);
    }
    if (owners.size > 1) throw new Error(`${cmd} target has conflicting window owners`);
    if (owners.size === 0) throw new SocketTargetNotFound(target.missingError);
    const owner = [...owners][0];
    groups.set(owner, [...(groups.get(owner) ?? []), target]);
  }
  if (cmd !== "pane.close_tabs" && groups.size > 1) throw new Error(`${cmd} targets belong to different windows`);
  return groups;
}

export function spawnWindowForRequest(
  cmd: SpawnCommand, args: SocketArgs, own: readonly Workspace[],
  fragments: readonly import("../../lib/ipc").WindowFragment[], ownLabel: string,
): string {
  return socketCommandWindowsForRequest(cmd, args, own, fragments, ownLabel).keys().next().value ?? ownLabel;
}

export async function requestPeerSpawn(targetWindow: string, cmd: SpawnCommand, args: SocketArgs): Promise<unknown> {
  return requestPeerSocketCommand(targetWindow, cmd, args, webPaneCommandContext(cmd), { events: SPAWN_EVENTS });
}

function executePeerSocketCommand(request: PeerSocketCommandRequest, wait?: ResumeWait): Promise<unknown> {
  if (request.cmd === "resume.trial") return resumeTrialHere(request.args?.target as ResumeTarget);
  if (request.cmd === "resume.send") return resumeHere(request.args?.target as ResumeTarget,
    request.args?.sentAt as number, request.expiresAt, wait);
  return handleSocketCommand(request.cmd, request.args, request);
}

export function listenForPeerSpawns(ready: () => Promise<void> = async () => {}) {
  return listenForPeerSocketCommandEvent(request => request.cmd === "pane.spawn" || request.cmd === "pane.spawn_tab", executePeerSocketCommand, ready, SPAWN_EVENTS);
}

export function listenForPeerSocketCommands(ready: (request: PeerSocketCommandRequest) => Promise<void> = async () => {}) {
  return listenForPeerSocketCommandEvent(request => request.cmd === "resume.trial" || request.cmd === "resume.send"
    || (SOCKET_COMMAND_NAMES.includes(request.cmd as SocketCommandName)
      && socketCommandTargets(request.cmd, request.args).length > 0), executePeerSocketCommand, ready);
}

async function preflightCloseTabs(args: SocketArgs): Promise<void> {
  const [{ preflightPaneClose }, { useWorkspaceListStore }, { windowLabel }] = await Promise.all([
    import("../../lib/paneClosePreflight"), import("../../stores/workspaceStore"), import("../../lib/windowContext"),
  ]);
  const tabIds = socketCommandTargets("pane.close_tabs", args).map(target => target.id);
  const workspaces = useWorkspaceListStore.getState().workspaces;
  socketCommandWindowsForRequest("pane.close_tabs", args, workspaces, [], windowLabel());
  if (hasDirtyArtifactDrafts(tabIds)) throw new Error(unsavedArtifactDraftError);
  const plan = preflightPaneClose(workspaces, { kind: "tabs", tabIds });
  if (!plan.ok) requireClosedResult({ status: "refused", reason: plan.reason });
}

const SOCKET_LAYOUT_QUIT_REFUSAL = "Window is preparing to quit";

async function routeSocketCommand(cmd: string, args: SocketArgs, context: WebPaneCommandContext): Promise<{ result: unknown } | null> {
  if (socketCommandTargets(cmd, args).length === 0) return null;
  const [{ useWorkspaceListStore }, { windowLabel }] = await Promise.all([
    import("../../stores/workspaceStore"), import("../../lib/windowContext"),
  ]);
  const label = windowLabel();
  let fragments: import("../../lib/ipc").WindowFragment[] = [];
  try {
    const snapshot = await getWindowFragments();
    if (!Array.isArray(snapshot)) throw new Error("window fragment registry unavailable");
    fragments = snapshot;
  }
  catch { /* A known local target still works if the fragment registry is unavailable.
             A missing local target will fail below, never fall back to the foreground. */ }
  let groups: Map<string, SocketTarget[]>;
  try {
    groups = socketCommandWindowsForRequest(cmd, args, useWorkspaceListStore.getState().workspaces, fragments, label);
  } catch (error) {
    if (cmd === "pane.launch_declared" && error instanceof SocketTargetNotFound) {
      const { useSettingsStore } = await import("../../stores/settingsStore");
      return { result: { ok: false, reason: useSettingsStore.getState().declaredLaunchEnabled ? "not-found" : "flag-disabled" } };
    }
    throw error;
  }
  if (groups.size === 1 && groups.has(label)) return null;
  if (cmd === "pane.close_tabs" && groups.size > 1) {
    // Resolve every id and check every owner's structural guard before the first
    // kill. Termination remains sequential; this is not a distributed transaction.
    const requests = Array.from(groups, ([owner, targets]) => ({
      owner, groupArgs: { tabIds: targets.map(target => target.id), ...(args?.force === undefined ? {} : { force: args.force }) },
    }));
    for (const { owner, groupArgs } of requests) {
      if (owner === label) await preflightCloseTabs(groupArgs);
      else await requestPeerSocketCommand(owner, cmd, groupArgs, context, { preflightOnly: true });
    }
    const results: Awaited<ReturnType<typeof closeTabs>>[] = [];
    let partial: { unexecutedTabIds: string[]; unknownTabIds?: string[]; reason: string } | undefined;
    for (const [index, { owner, groupArgs }] of requests.entries()) {
      try {
        results.push(await (owner === label ? handleSocketCommand(cmd, groupArgs, {
          context, expiresAt: context.deadline,
        }) : requestPeerSocketCommand(owner, cmd, groupArgs, context)) as Awaited<ReturnType<typeof closeTabs>>);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const reason = error instanceof SocketCommandDeadlineError
          ? (error.phase === "before_dispatch" ? "window_deadline" : "window_no_response")
          : message === SOCKET_LAYOUT_QUIT_REFUSAL ? "window_quitting"
            : message === "socket command owner window is closing" ? "window_closing"
              : results.length > 0 && message.startsWith("pane.close_tabs tab not found: ") ? "window_target_changed"
                : results.length > 0 ? "window_close_failed" : null;
        if (!reason) throw error;
        const unknown = reason === "window_no_response" || reason === "window_close_failed";
        partial = {
          unexecutedTabIds: requests.slice(index + (unknown ? 1 : 0)).flatMap(({ groupArgs }) => groupArgs.tabIds),
          ...(unknown ? { unknownTabIds: groupArgs.tabIds } : {}),
          reason,
        };
        break;
      }
    }
    return { result: {
      moved: results.flatMap(result => result.moved ?? []),
      closed: results.flatMap(result => result.closed ?? []),
      skipped: results.flatMap(result => result.skipped ?? []),
      removedPanes: results.flatMap(result => result.removedPanes ?? []),
      retainedEmptyPanes: results.flatMap(result => result.retainedEmptyPanes ?? []),
      removedColumns: results.reduce((count, result) => count + (result.removedColumns ?? 0), 0),
      affectedWorkspaces: [...new Set(results.flatMap(result => result.affectedWorkspaces ?? []))],
      staleRevision: results.some(result => result.staleRevision),
      victims: results.flatMap(result => result.victims),
      ...partial,
    } };
  }
  const owner = groups.keys().next().value!;
  return { result: await (cmd === "pane.spawn" || cmd === "pane.spawn_tab"
    ? requestPeerSocketCommand(owner, cmd, args, context, { events: SPAWN_EVENTS })
    : cmd === "pane.start_tab" ? requestPeerTabStart(owner, socketArgString(args, "sessionId", "session_id")!, context)
      : requestPeerSocketCommand(owner, cmd, args, context)) };
}
// Every launchable catalog row, not only the four kinds mycmux tracks a
// session identity for: `agy`, `hermes`, and `omp` are agents the launcher starts and
// keeps no session file for, and they were unreachable from the socket while
// this was typed as AgentSessionKind (2026-09-16).
type SpawnTarget = string;
export type SpawnMode = "handoff" | "prompt" | "resume" | "shell" | "launch" | "web";

export interface SpawnPlan {
  target: SpawnTarget;
  mode: SpawnMode;
  launchEnv?: Record<string, string>;
  paneOptions: {
    agentId: string;
    label?: string;
    cwd?: string;
    agentKind?: AgentSessionKind;
    agentSessionId?: string;
    launchEnv?: Record<string, string>;
    activate?: boolean;
    /** Web tabs have no PTY; the preset says which site to open. */
    webPresetId?: string;
  };
}

export interface SpawnTabPlan {
  mode: SpawnMode | "command";
  paneOptions: SpawnPlan["paneOptions"] & {
    commandArgv?: string[];
  };
}

interface ActivationLocation {
  workspace: Workspace;
  pane: Pane;
  tab: PaneTab;
}

export interface ActivationSessionIdentity {
  server_epoch: string;
  session_epoch: number | null;
  pane_id: string;
  tab_id: string;
}

interface ActivationTokenInput {
  previous_session_id: string | null;
  target_session_id: string;
  focus_revision: number;
  previous_session_identity: ActivationSessionIdentity | null;
  target_session_identity: ActivationSessionIdentity;
}

export interface ActivationToken extends ActivationTokenInput {
  /** Socket activation never moves the operator's foreground selection. */
  foreground_changed: false;
  /** True only when a tab was activated inside a non-visible workspace. */
  activation_applied: boolean;
}

function socketArgString(args: SocketArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function socketArgBoolean(args: SocketArgs, key: string, fallback: boolean): boolean {
  const value = args?.[key];
  return typeof value === "boolean" ? value : fallback;
}

function isAgentKind(value: string): value is AgentSessionKind {
  return value === "claude" || value === "codex" || value === "claude-codex" || value === "grok";
}

function spawnTarget(args: SocketArgs): SpawnTarget {
  const target = socketArgString(args, "target");
  if (!target) throw new Error("pane.spawn requires target");
  if (target === "shell" || target === "web") return target;
  // The catalog is the same list the launcher menu draws, so a socket caller
  // can start anything a mouse can. Rows the catalog calls "web" are opened by
  // web.open, not by a target, and are rejected above by the plain "web" arm.
  const entry = getCatalogEntry(target);
  if (!entry || entry.kind !== "agent") {
    throw new Error(`unsupported pane.spawn target: ${target}`);
  }
  return target;
}

/**
 * The model / effort a launch carries, refused rather than dropped when it
 * could be read as a flag: `sanitizeLaunchSpecValue` would silently discard
 * `--model -x`, and a caller that asked for Opus and got the default without
 * being told would have no way to notice.
 */
function launchSpecValue(args: SocketArgs, key: string): string | undefined {
  const value = socketArgString(args, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!isValidLaunchSpecValue(trimmed)) {
    throw new Error(`pane.spawn ${key} is not a usable value: ${value}`);
  }
  return trimmed;
}

function optionalAgentKind(args: SocketArgs, ...keys: string[]): AgentSessionKind | undefined {
  const value = socketArgString(args, ...keys);
  if (!value) return undefined;
  if (!isAgentKind(value)) throw new Error(`unsupported agent kind: ${value}`);
  return value;
}

function agentIdForSpawnTarget(target: SpawnTarget): string {
  // `shell` means a shell, not the launch menu. `shell-starter` runs
  // launcher.sh, which only skips its own ANSI menu when it is given a target
  // in launchEnv — and a plain shell spawn deliberately sets none, so every
  // `pane.spawn --target shell` used to land in the retired TUI menu.
  if (target === SHELL_TARGET) return SHELL_TARGET;
  return agentIdForSessionKind(trackedKind(target)) ?? "shell-starter";
}

/**
 * The session identity mycmux keeps for this target, when it keeps one. `agy`
 * `hermes` and `omp` launch fine and have none, so everything that writes an
 * agentKind has to tolerate undefined rather than assume the target is one.
 */
function trackedKind(target: SpawnTarget): AgentSessionKind | undefined {
  return isAgentKind(target) ? target : getCatalogEntry(target)?.agentKind;
}

/**
 * Handoff, prompt and resume all address a previous session by id, which only
 * exists for a target mycmux tracks.
 */
function requireTrackedKind(target: SpawnTarget, mode: string): AgentSessionKind {
  const kind = trackedKind(target);
  if (!kind) throw new Error(`pane.spawn ${mode} requires a target mycmux tracks sessions for`);
  return kind;
}

/** agy keeps no session to track, but it can start by reading a handoff note. */
function requireHandoffTarget(target: SpawnTarget): AgentSessionKind | "agy" {
  return target === "agy" ? target : requireTrackedKind(target, "handoff");
}

export function resolveSpawnPlan(args: SocketArgs, handoffPromptPath?: string): SpawnPlan {
  const target = spawnTarget(args);
  const label = socketArgString(args, "label");
  const cwd = socketArgString(args, "cwd");
  const model = launchSpecValue(args, "model");
  const effort = launchSpecValue(args, "effort");
  const requestedSpec = model !== undefined || effort !== undefined;
  if (requestedSpec && (target === "shell" || target === "web" || !getCatalogEntry(target)?.cli)) {
    throw new Error(`pane.spawn launch spec is unsupported for target: ${target}`);
  }
  const profileEnv = socketClaudeLaunchEnv(args, target, hasSocketArg(args, "resumeSessionId", "resume_session_id"));
  const specEnv = {
    ...profileEnv,
    ...(model ? { MYCMUX_LAUNCH_MODEL: model } : {}),
    ...(effort ? { MYCMUX_LAUNCH_EFFORT: effort } : {}),
  };

  // A web tab is not a process: no PTY, no agent kind, no launch env. Decided
  // before anything that reads an agent kind, because it has none to read.
  if (target === "web") {
    const preset = socketArgString(args, "preset", "presetId") ?? "chatgpt";
    return {
      target,
      mode: "web",
      paneOptions: { agentId: "shell-starter", label, cwd, webPresetId: preset },
    };
  }

  const handoffFromSessionId = socketArgString(
    args,
    "handoffFromSessionId",
    "handoff_from_session_id",
  );
  const promptFile = socketArgString(args, "promptFile", "prompt_file");
  const resumeSessionId = socketArgString(args, "resumeSessionId", "resume_session_id");
  const paneOptions: SpawnPlan["paneOptions"] = {
    agentId: agentIdForSpawnTarget(target),
    ...(label ? { label } : {}),
    ...(cwd ? { cwd } : {}),
  };

  if (handoffFromSessionId) {
    const kind = requireHandoffTarget(target);
    if (!handoffPromptPath) throw new Error("pane.spawn handoff prompt path is unavailable");
    const handoffFromKind = optionalAgentKind(
      args,
      "handoffFromKind",
      "handoff_from_kind",
    );
    const launchEnv: Record<string, string> = {
      ...(kind === "agy" ? { MYCMUX_LAUNCH_TARGET: kind } : { MYCMUX_AGENT_KIND: kind }),
      MYCMUX_HANDOFF: kind,
      MYCMUX_HANDOFF_PROMPT_FILE: handoffPromptPath,
      MYCMUX_HANDOFF_FROM_SESSION: handoffFromSessionId,
      MYCMUX_HANDOFF_LAUNCH_KIND: "handoff",
      ...(handoffFromKind ? { MYCMUX_HANDOFF_FROM: handoffFromKind } : {}),
      ...specEnv,
    };
    return {
      target,
      mode: "handoff",
      launchEnv,
      paneOptions: { ...paneOptions, ...(kind === "agy" ? {} : { agentKind: kind }), launchEnv },
    };
  }

  // Cursor and agy take a first prompt but keep no session to track.
  if (promptFile && (target === "cursor" || target === "agy") && !resumeSessionId) {
    if (target === "cursor" && /[&|<>^%"`\r\n]/.test(promptFile)) {
      throw new Error("pane.spawn Cursor instruction file path contains unsupported shell characters");
    }
    // The source marks an explicit prompt; it is not a conversation identity.
    const fromSessionId = socketArgString(args, "fromSessionId", "from_session_id") ?? "external";
    const launchEnv = {
      MYCMUX_LAUNCH_TARGET: target,
      MYCMUX_HANDOFF: target,
      MYCMUX_HANDOFF_PROMPT_FILE: promptFile,
      MYCMUX_HANDOFF_FROM_SESSION: fromSessionId,
      MYCMUX_HANDOFF_LAUNCH_KIND: "new",
      ...specEnv,
    };
    return { target, mode: "prompt", launchEnv, paneOptions: { ...paneOptions, launchEnv } };
  }

  if (promptFile) {
    const kind = requireTrackedKind(target, "prompt");
    const fromSessionId = socketArgString(args, "fromSessionId", "from_session_id") ?? "external";
    const fromKind = optionalAgentKind(args, "fromKind", "from_kind");
    const launchEnv: Record<string, string> = {
      MYCMUX_AGENT_KIND: kind,
      MYCMUX_HANDOFF: kind,
      MYCMUX_HANDOFF_PROMPT_FILE: promptFile,
      MYCMUX_HANDOFF_FROM_SESSION: fromSessionId,
      MYCMUX_HANDOFF_LAUNCH_KIND: "new",
      ...(fromKind ? { MYCMUX_HANDOFF_FROM: fromKind } : {}),
      ...specEnv,
    };
    return {
      target,
      mode: "prompt",
      launchEnv,
      paneOptions: { ...paneOptions, agentKind: kind, launchEnv },
    };
  }

  if (resumeSessionId) {
    const kind = requireTrackedKind(target, "resume");
    if (requestedSpec && (kind === "codex" || kind === "grok")) {
      throw new Error(`pane.spawn launch spec on ${kind} resume is unsupported`);
    }
    const launchEnv: Record<string, string> = {
      MYCMUX_AGENT_KIND: kind,
      MYCMUX_RESUME: kind,
      MYCMUX_SESSION_ID: resumeSessionId,
      ...specEnv,
    };
    return {
      target,
      mode: "resume",
      launchEnv,
      paneOptions: {
        ...paneOptions,
        agentKind: kind,
        agentSessionId: resumeSessionId,
        launchEnv,
      },
    };
  }

  if (target === "shell") return { target, mode: "shell", paneOptions };

  // L1 of the launcher pane applies here too: the env is never assembled by
  // hand, so the same sanitiser guards a socket launch and a clicked one.
  const launchEnv = buildLaunchSpecEnv({
    target,
    model,
    effort,
  });
  if (!launchEnv) throw new Error(`pane.spawn cannot launch target: ${target}`);
  Object.assign(launchEnv, profileEnv);
  const agentKind = trackedKind(target);
  return {
    target,
    mode: "launch",
    launchEnv,
    paneOptions: { ...paneOptions, ...(agentKind ? { agentKind } : {}), launchEnv },
  };
}

function socketArgInteger(args: SocketArgs, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) {
      return value;
    }
  }
  return undefined;
}

function hasSocketArg(args: SocketArgs, ...keys: string[]): boolean {
  return keys.some((key) => args != null && Object.prototype.hasOwnProperty.call(args, key));
}

/**
 * A raw command spawn, shared by pane.spawn and pane.spawn_tab. Both accept
 * commandArgv: `spawn-tab --detach` puts a long-running agent in its own pane
 * so closing the caller's pane cannot take it down, and that only helps if the
 * agent can be launched by argv the way the same-pane route already allows.
 */
function resolveCommandArgvPlan(args: SocketArgs, command: string): SpawnTabPlan {
  if (socketArgString(args, "model", "effort") || hasClaudeLaunchOptions(args)) {
    throw new Error(`${command} launch spec is unsupported with commandArgv`);
  }
  const value = args?.commandArgv ?? args?.command_argv;
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.some((item) => typeof item !== "string" || item.trim().length === 0)
  ) {
    throw new Error(`${command} commandArgv must be a non-empty array of non-empty strings`);
  }
  const label = socketArgString(args, "label");
  const cwd = socketArgString(args, "cwd");
  return {
    mode: "command",
    paneOptions: {
      agentId: "shell-starter",
      ...(label ? { label } : {}),
      ...(cwd ? { cwd } : {}),
      commandArgv: value,
    },
  };
}

export function resolveSpawnTabPlan(
  args: SocketArgs,
  handoffPromptPath?: string,
): SpawnTabPlan {
  const hasCommandArgv = hasSocketArg(args, "commandArgv", "command_argv");
  const target = socketArgString(args, "target");
  if (hasCommandArgv && target) {
    throw new Error("pane.spawn_tab accepts either commandArgv or target, not both");
  }

  if (hasCommandArgv) return resolveCommandArgvPlan(args, "pane.spawn_tab");

  if (!target) throw new Error("pane.spawn_tab requires commandArgv or target");
  // A background tab is created by addTabToPaneWithOptions, which only makes
  // terminal tabs: a web target would silently drop its preset and open a
  // shell. Refusing loudly beats shipping a launcher entry that opens the
  // wrong thing (2026-09-02). web.open is the route that can build a web tab.
  if (target === "web") {
    throw new Error(
      "pane.spawn_tab cannot create a web tab; use web.open (or pane.spawn with a split)",
    );
  }
  const plan = resolveSpawnPlan(args, handoffPromptPath);
  return { mode: plan.mode, paneOptions: plan.paneOptions };
}

export function resolveSpawnOrigin(
  args: SocketArgs,
  anchorTabId: string | undefined,
): PaneTab["origin"] | undefined {
  const explicitParent = socketArgString(args, "parentTabId", "parent_tab_id");
  const explicitKind = socketArgString(args, "origin");
  const parentTabId = explicitParent ?? anchorTabId;
  if (!parentTabId && !explicitKind) return undefined;
  const kind = explicitKind ? resolveExplicitOriginKind(explicitKind) : "agent";
  if (!kind) return undefined;
  return { kind, ...(parentTabId ? { parentTabId } : {}) };
}

function resolveExplicitOriginKind(value: string): "human" | "agent" | undefined {
  if (value === "human" || value === "agent") return value;
  console.warn(`[pane origin] ignoring unsupported origin: ${value}`);
  return undefined;
}

export function resolveSpawnPanePlan(
  args: SocketArgs,
  handoffPromptPath?: string,
): SpawnTabPlan {
  const hasCommandArgv = hasSocketArg(args, "commandArgv", "command_argv");
  const target = socketArgString(args, "target");
  if (hasCommandArgv && target) {
    throw new Error("pane.spawn accepts either commandArgv or target, not both");
  }
  if (hasCommandArgv) return resolveCommandArgvPlan(args, "pane.spawn");
  const plan = resolveSpawnPlan(args, handoffPromptPath);
  return { mode: plan.mode, paneOptions: plan.paneOptions };
}

function spawnLaunchSpec(args: SocketArgs, plan: SpawnTabPlan) {
  const model = socketArgString(args, "model")?.trim();
  const effort = socketArgString(args, "effort")?.trim();
  const requested = {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
  const env = plan.paneOptions.launchEnv;
  const forwarded = {
    ...(env?.MYCMUX_LAUNCH_MODEL ? { model: env.MYCMUX_LAUNCH_MODEL } : {}),
    ...(env?.MYCMUX_LAUNCH_EFFORT ? { effort: env.MYCMUX_LAUNCH_EFFORT } : {}),
  };
  return { requested, forwarded, observed: false as const };
}

export function clampPaneReadLines(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 80;
  return Math.min(400, Math.max(1, Math.trunc(value)));
}

function serializeWorkspaceForSocket(
  workspace: Workspace,
  activeWorkspaceId: string | null,
) {
  return {
    id: workspace.id,
    name: workspace.name,
    active: workspace.id === activeWorkspaceId,
    status: workspace.status,
    gridTemplateId: workspace.gridTemplateId,
    paneCount: workspace.panes.length,
    tabCount: workspace.panes.reduce((count, pane) => count + pane.tabs.length, 0),
  };
}

export function findPaneBySessionId(
  workspaces: Workspace[],
  sessionId: string,
): { workspace: Workspace; pane: Pane } | null {
  for (const workspace of workspaces) {
    const pane = workspace.panes.find((candidate) => paneContainsSession(candidate, sessionId));
    if (pane) return { workspace, pane };
  }
  return null;
}

function findTabBySessionId(workspaces: Workspace[], sessionId: string): ActivationLocation | null {
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (tab) return { workspace, pane, tab };
    }
  }
  return null;
}

function findActiveTabLocation(
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
  activeSessionId: string | null,
): ActivationLocation | null {
  const workspace = workspaces.find((candidate) => candidate.id === activeWorkspaceId);
  if (!workspace || !activeSessionId) return null;
  const pane = workspace.panes.find((candidate) => paneContainsSession(candidate, activeSessionId));
  if (!pane) return null;
  const tab = pane.tabs.find((candidate) => candidate.id === pane.activeTabId);
  return tab ? { workspace, pane, tab } : null;
}

function isTerminalLocation(location: ActivationLocation): boolean {
  return location.tab.type === undefined || location.tab.type === "terminal";
}

function snapshotSession(
  snapshot: SessionStatusSnapshotPayload,
  sessionId: string,
) {
  return snapshot.sessions.find((session) => session.session_id === sessionId);
}

function sessionEpoch(
  snapshot: SessionStatusSnapshotPayload,
  sessionId: string,
): number | null {
  return snapshotSession(snapshot, sessionId)?.status.session_epoch ?? null;
}

async function activationSnapshot(
  target: ActivationLocation,
  getSnapshot: () => Promise<SessionStatusSnapshotPayload>,
  initialSnapshot: SessionStatusSnapshotPayload,
): Promise<SessionStatusSnapshotPayload> {
  let snapshot = initialSnapshot;
  if (!isTerminalLocation(target)) return snapshot;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = snapshotSession(snapshot, target.tab.sessionId)?.status;
    if (status?.lifecycle === "alive" && status.session_epoch !== null) {
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      snapshot = await getSnapshot();
    } catch {
      continue;
    }
  }
  return snapshot;
}

function activationIdentity(
  location: ActivationLocation,
  snapshot: SessionStatusSnapshotPayload,
): ActivationSessionIdentity {
  return {
    server_epoch: snapshot.server_epoch,
    session_epoch: sessionEpoch(snapshot, location.tab.sessionId),
    pane_id: location.pane.id,
    tab_id: location.tab.id,
  };
}

function parseActivationIdentity(value: unknown, name: string): ActivationSessionIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`pane.restore_activation requires ${name}`);
  }
  const identity = value as Record<string, unknown>;
  const serverEpoch = identity.server_epoch;
  const sessionEpochValue = identity.session_epoch;
  const paneId = identity.pane_id;
  const tabId = identity.tab_id;
  if (
    typeof serverEpoch !== "string"
    || !serverEpoch
    || (sessionEpochValue !== null
      && (typeof sessionEpochValue !== "number"
        || !Number.isFinite(sessionEpochValue)
        || !Number.isInteger(sessionEpochValue)))
    || typeof paneId !== "string"
    || !paneId
    || typeof tabId !== "string"
    || !tabId
  ) {
    throw new Error(`pane.restore_activation has invalid ${name}`);
  }
  return {
    server_epoch: serverEpoch,
    session_epoch: sessionEpochValue as number | null,
    pane_id: paneId,
    tab_id: tabId,
  };
}

function parseActivationToken(args: SocketArgs): ActivationTokenInput {
  const previousSessionIdValue = args?.previous_session_id;
  const targetSessionId = socketArgString(args, "target_session_id");
  const focusRevision = socketArgInteger(args, "focus_revision");
  if (
    previousSessionIdValue !== null
    && (typeof previousSessionIdValue !== "string" || !previousSessionIdValue.trim())
  ) {
    throw new Error("pane.restore_activation has invalid previous_session_id");
  }
  if (!targetSessionId) {
    throw new Error("pane.restore_activation requires target_session_id");
  }
  if (focusRevision === undefined || focusRevision < 0) {
    throw new Error("pane.restore_activation requires focus_revision");
  }
  const previousIdentityValue = args?.previous_session_identity;
  const previousIdentity = previousSessionIdValue === null
    ? null
    : parseActivationIdentity(previousIdentityValue, "previous_session_identity");
  if (previousSessionIdValue === null && previousIdentityValue !== null) {
    throw new Error("pane.restore_activation has invalid previous_session_identity");
  }
  return {
    previous_session_id: previousSessionIdValue,
    target_session_id: targetSessionId,
    focus_revision: focusRevision,
    previous_session_identity: previousIdentity,
    target_session_identity: parseActivationIdentity(
      args?.target_session_identity,
      "target_session_identity",
    ),
  };
}

function activateLocation(
  location: ActivationLocation,
  stores: typeof import("../../stores/workspaceStore"),
): { activationApplied: boolean } {
  const { useWorkspaceLayoutStore, useWorkspaceListStore } = stores;
  const workspaceState = useWorkspaceListStore.getState();
  // A socket request must never replace the tab the operator is looking at.
  // Background workspaces may still keep their own active tab for later use.
  if (workspaceState.activeWorkspaceId === location.workspace.id) {
    return { activationApplied: false };
  }
  useWorkspaceLayoutStore.getState().setActivePaneTab(
    location.workspace.id,
    location.pane.id,
    location.tab.id,
  );
  return { activationApplied: true };
}

export function serializeWorkspaceLayoutForSocket(workspace: Workspace) {
  const splitColumns = reconcileSplitColumnsForPanes(
    normalizeReadableSplitColumns(workspace.splitColumns ?? []),
    workspace.panes.map((pane) => pane.id),
  );
  const columnWidths = columnWidthsMatch(splitColumns, workspace.columnWidths)
    ? [...workspace.columnWidths!]
    : splitColumns.map(() => DEFAULT_LAYOUT_SIZE);
  const rowHeightsPerCol = rowHeightsMatch(splitColumns, workspace.rowHeightsPerCol)
    ? workspace.rowHeightsPerCol!.map((row) => [...row])
    : splitColumns.map((column) => column.map(() => DEFAULT_LAYOUT_SIZE));
  return {
    splitColumns,
    columnWidths,
    rowHeightsPerCol,
    gridTemplateId: workspace.gridTemplateId,
  };
}

interface PaneSocketSerializationContext {
  activeSessionId: string | null;
  metadata: Record<string, PaneMetadata>;
  processMetadata: PtyMetadataSnapshot;
  processMetadataAvailable: boolean;
  lastOutputBySession: SessionOutputSnapshot;
  isTerminalMounted: (sessionId: string) => boolean;
}

interface ProcessMetadataSnapshotResult {
  metadata: PtyMetadataSnapshot;
  available: boolean;
}

async function loadProcessMetadataSnapshot(): Promise<ProcessMetadataSnapshotResult> {
  try {
    const { getPtyMetadataSnapshot } = await import("../../lib/ipc");
    return { metadata: await getPtyMetadataSnapshot(), available: true };
  } catch {
    return { metadata: {}, available: false };
  }
}

async function loadSessionOutputSnapshot(): Promise<SessionOutputSnapshot> {
  try {
    const { getSessionOutputSnapshot } = await import("../../lib/ipc");
    return await getSessionOutputSnapshot();
  } catch {
    return {};
  }
}

export function processStatusReasonForTab(
  type: PaneTab["type"],
  process: PtyMetadataSnapshot[string] | undefined,
  snapshotAvailable: boolean,
): string | null {
  if (type === "browser" || type === "online" || process?.process_status) return null;
  if (process) return "no_foreground_process";
  return snapshotAvailable ? "no_live_pty_session" : "snapshot_unavailable";
}

export function serializePaneForSocket(
  pane: Pane,
  context: PaneSocketSerializationContext,
  workspace?: Pick<Workspace, "id" | "name">,
) {
  const {
    activeSessionId,
    metadata,
    processMetadata,
    processMetadataAvailable,
    lastOutputBySession,
    isTerminalMounted,
  } = context;
  return {
    ...(workspace ? { workspaceId: workspace.id, workspaceName: workspace.name } : {}),
    id: pane.id,
    active: pane.sessionId === activeSessionId
      || pane.tabs.some((tab) => tab.sessionId === activeSessionId),
    label: pane.label,
    cwd: pane.cwd,
    agentId: pane.agentId,
    agentKind: pane.agentKind,
    tabCount: pane.tabs.length,
    activeTabId: pane.activeTabId,
    tabs: pane.tabs.map((tab) => {
      const tabMetadata = metadata[tab.sessionId];
      const process = processMetadata[tab.sessionId];
      const screenObserved = isTerminalMounted(tab.sessionId);
      const ptyAlive = process !== undefined;
      const mark = resolveTabMark(tab, process?.live_agent_kind, ptyAlive);
      return {
        id: tab.id,
        sessionId: tab.sessionId,
        label: tab.label,
        // Who set the label: a person's name is the one other screens show.
        labelSource: tab.labelSource,
        display_name: browserTabTitle(tab) ?? tab.displayName ?? null,
        type: tab.type,
        cwd: tab.cwd,
        agentId: tab.agentId,
        agentKind: tab.agentKind,
        displayKind: mark?.kind ?? null,
        liveAgentKind: ptyAlive ? process?.live_agent_kind ?? null : null,
        markSource: tabMarkSource(tab, ptyAlive),
        claudeSessionId: tab.claudeSessionId,
        agentSessionId: tab.agentSessionId,
        lifecycle: tab.lifecycle,
        declaredTarget: tab.declaredTarget,
        lastProcess: tab.lastProcess,
        ...seatForControl(useSessionAttentionStore.getState().seatBySession[tab.sessionId]),
        processStatus: process?.process_status ?? null,
        // Stable selected-agent (or foreground fallback) start time, not activity.
        processStatusAt: process?.process_status_at ?? null,
        lastOutputAt: lastOutputBySession[tab.sessionId] ?? null,
        processStatusReason: processStatusReasonForTab(
          tab.type,
          process,
          processMetadataAvailable,
        ),
        screenStatus: screenObserved ? tabMetadata?.agentStatus ?? null : null,
        screenStatusAt: screenObserved ? tabMetadata?.screenStatusAt ?? null : null,
        screenObserved,
      };
    }),
  };
}

export async function startBackgroundTabSession(tab: RestorablePaneTab, pane: Pane): Promise<void> {
  const { getAgent, getDefaultAgent } = await import("../../lib/agents");
  const launchEnv: Record<string, string> = {
    ...(tab.launchEnv ?? buildSpawnLaunchEnv(pane.launchEnv)),
    MYCMUX_PANE_SESSION_ID: tab.sessionId,
    MYCMUX_TAB_ID: tab.id,
  };
  applyTabAccountToLaunchEnv(launchEnv, launchEnv.MYCMUX_LAUNCH_TARGET ?? tab.agentKind
    ?? (tab.agentId === "claude-code" ? "claude" : tab.agentId), tab.agentAccountId);
  const launchThroughLauncher = !tab.commandArgv?.length && requiresLauncherDispatch(launchEnv);
  const agent = launchThroughLauncher
    ? getDefaultAgent()
    : getAgent(tab.agentId) ?? getDefaultAgent();
  const command = tab.commandArgv?.[0] ?? agent.command;
  const commandArgs = tab.commandArgv?.length ? tab.commandArgv.slice(1) : agent.args;
  if (launchThroughLauncher || tab.agentId === "shell-starter") {
    launchEnv.__CMUX_LAUNCHER_DONE = "1";
  }

  await attachBackgroundTabSession(tab, {
    command, args: commandArgs, cwd: tab.cwd ?? pane.cwd, env: launchEnv,
  });
}

async function attachBackgroundTabSession(
  tab: RestorablePaneTab, launch: TerminalLaunchRequest, beforeLayoutLaunch?: () => boolean,
): Promise<void> {
  const { createSession } = await import("../../lib/ipc");
  await createSession(
    tab.sessionId,
    launch.command,
    launch.args,
    80,
    24,
    // Headless output lives in scrollback. No renderer consumed this batch.
    () => {},
    launch.cwd,
    launch.env,
    false,
    { backgroundOnly: true, reason: "background", restoreReason: launch.restoreReason, beforeLayoutLaunch },
  );
  if (launch.env?.MYCMUX_HANDOFF?.trim()) consumeHandoffLaunchEnv(tab.sessionId);
  if (launch.restoreReason) consumeCodexRestoreReason(tab.sessionId);
}

async function startTab(
  args: SocketArgs, resume?: ResumeTarget, beforeLayoutLaunch?: () => boolean,
): Promise<TabStartResult> {
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.start_tab requires sessionId");
  const [{ useWorkspaceListStore }, agents, ipc] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../../lib/agents"),
    import("../../lib/ipc"),
  ]);
  const findTarget = () => {
    const target = findTabBySessionId(useWorkspaceListStore.getState().workspaces, sessionId);
    if (!target) throw new Error("pane.start_tab session not found");
    if (resume && !sameResumeTab(target.tab, resume)) throw new Error(resumeChanged);
    if (!isTerminalLocation(target)) throw new Error("pane.start_tab requires a terminal tab");
    if (!isRestorableTab(target.tab)) {
      throw new Error("pane.start_tab requires a restorable tab; use pane.launch_declared for declared tabs");
    }
    return { ...target, tab: target.tab };
  };
  findTarget();
  const [running, snapshot] = await Promise.all([
    ipc.listRunningSessionIds(), ipc.getSessionStatusSnapshot(),
  ]);
  // A close or tab rewrite can land while the backend snapshots are in flight.
  const target = findTarget();
  if (running.includes(sessionId) || snapshotSession(snapshot, sessionId)?.status.lifecycle === "alive") {
    return { started: false, reason: "already_running", sessionId };
  }
  // Starting it here would open another conversation without asking.
  if (findUnnamedConversation(useWorkspaceListStore.getState().workspaces, sessionId)) {
    throw new Error("この会話の番号が分かりません。タブを開いて「新しい会話で始める」を選んでください。");
  }
  const launch = buildTerminalPaneLaunch(target.pane, target.tab, agents);
  await attachBackgroundTabSession(target.tab, {
    command: launch.launchCommand, args: launch.launchArgs,
    restoreReason: launch.restoreReason,
    cwd: launch.paneCwd, env: launch.launchEnv,
  }, beforeLayoutLaunch);
  return { started: true, sessionId };
}

export function startRecoveredTabSession(sessionId: string, beforeLayoutLaunch: () => boolean): Promise<TabStartResult> {
  return startTab({ sessionId }, undefined, beforeLayoutLaunch);
}

/** Peer requests execute against the owning window's store and never route again. */
export function startLocalTabSession(sessionId: string): Promise<TabStartResult> {
  return runSocketLayoutOperation(() => startTab({ sessionId }));
}

function isKnownPaneSession(workspaces: Workspace[], sessionId: string): boolean {
  return findPaneBySessionId(workspaces, sessionId) !== null;
}

async function resolveHandoffPrompt(args: SocketArgs) {
  const handoffFromSessionId = socketArgString(
    args,
    "handoffFromSessionId",
    "handoff_from_session_id",
  );
  if (!handoffFromSessionId) return undefined;

  socketClaudeLaunchEnv(args, spawnTarget(args), hasSocketArg(args, "resumeSessionId", "resume_session_id"));
  const { crsmCreateHandoff } = await import("../../lib/ipc");
  // A handoff carries a conversation between agents; a shell has none to carry,
  // a web tab is not an agent at all, and hermes / omp cannot be started with
  // one. agy keeps no session file, so it only receives.
  const target = requireHandoffTarget(spawnTarget(args));
  const handoffFromKind = optionalAgentKind(
    args,
    "handoffFromKind",
    "handoff_from_kind",
  );
  const result = await crsmCreateHandoff(
    handoffFromSessionId,
    handoffFromKind as AgentSessionKind,
    target,
    20,
  );
  return result;
}

async function spawnPane(args: SocketArgs) {
  const [stores, { liveTerms }, { useSavepointDragStore }] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../terminal/terminalCache"),
    import("../../stores/savepointDragStore"),
  ]);
  const { useUiStore, useWorkspaceLayoutStore, useWorkspaceListStore } = stores;
  const hasCommandArgv = hasSocketArg(args, "commandArgv", "command_argv");
  const handoff = hasCommandArgv
    ? undefined
    : await resolveHandoffPrompt(args);

  const plan = resolveSpawnPanePlan(handoff ? { ...args, handoffFromKind: handoff.from_kind } : args, handoff?.path);
  const callerSessionId = socketArgString(args, "anchorSessionId", "anchor_session_id");
  const delegation = plan.mode === "web" ? {} : delegationForCaller(
    useWorkspaceListStore.getState().workspaces, delegationMetadataStore.getState().volatileMetadata, callerSessionId,
    socketArgString(args, "anchorTabId", "anchor_tab_id"), socketArgString(args, "anchorAgentSessionId"));
  const workspaceState = useWorkspaceListStore.getState();
  // Prefer the caller's own location over whatever the human is looking at.
  // Falling straight back to activeWorkspaceId meant an agent sitting in a
  // background workspace split the pane the operator was working in.
  const requestedAnchorId = socketArgString(args, "anchorPaneId", "anchor_pane_id");
  const callerWorkspaceId = callerSessionId
    ? workspaceState.workspaces.find((candidate) =>
        workspaceContainsSession(candidate, callerSessionId),
      )?.id
    : requestedAnchorId ? workspaceState.workspaces.find(candidate =>
        candidate.panes.some(pane => pane.id === requestedAnchorId))?.id : undefined;
  if (callerSessionId && !callerWorkspaceId) throw new Error("pane.spawn anchor session not found");
  const workspaceId = socketArgString(args, "workspaceId", "workspace_id")
    ?? callerWorkspaceId
    ?? workspaceState.activeWorkspaceId
    ?? undefined;
  if (!workspaceId) throw new Error("pane.spawn requires an active workspace or workspaceId");
  const workspace = workspaceState.getWorkspace(workspaceId);
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
  if (callerSessionId && !workspaceContainsSession(workspace, callerSessionId)) throw new Error("pane.spawn anchor session not found");
  if (workspace.panes.length === 0) throw new Error("pane.spawn requires a workspace with panes");

  const activeSessionId = useUiStore.getState().activePaneId;
  const anchorPane = requestedAnchorId
    ? workspace.panes.find((pane) => pane.id === requestedAnchorId)
    : (callerSessionId
        ? workspace.panes.find((pane) => paneContainsSession(pane,callerSessionId))
        : undefined)
      ?? (activeSessionId
        ? workspace.panes.find((pane) => paneContainsSession(pane,activeSessionId))
        : undefined)
      ?? workspace.panes[0];
  if (!anchorPane) throw new Error("pane.spawn anchor pane not found");
  const anchorTabId = callerSessionId
    ? anchorPane.tabs.find((tab) => tab.sessionId === callerSessionId)?.id
    : undefined;

  const directionArg = socketArgString(args, "direction") ?? "right";
  if (directionArg !== "right" && directionArg !== "down") {
    throw new Error(`unsupported pane.spawn direction: ${directionArg}`);
  }

  // Take the snapshot immediately before each split. Loading web presets can
  // yield to another pane creation, just like the earlier handoff read.
  const snapshotPaneIds = () => new Set(
    (useWorkspaceListStore.getState().getWorkspace(workspaceId)?.panes ?? [])
      .map((pane) => pane.id),
  );
  const activate = socketArgBoolean(args, "activate", false);

  // A web tab has no PTY to launch, so it splits the pane and then gets added
  // as a web tab rather than going through the terminal launch path.
  if (plan.mode === "web") {
    const presetId = plan.paneOptions.webPresetId ?? "chatgpt";
    const { loadWebPanePresets } = await import("../workspace/webPaneApi");
    const presets = await loadWebPanePresets().catch(() => []);
    const preset = presets.find((candidate) => candidate.id === presetId);
    if (!preset) throw new Error(`unknown web preset: ${presetId}`);
    // addPaneToWorkspace and addWebTabToPane are human-oriented actions that
    // activate globally, so the operator's pane and focus target are put back
    // afterwards — the same restore web.open already does. The terminal branch
    // below never moves them (the store skips activation for
    // activationSource: "socket"), and this branch was the one place a socket
    // spawn could still drag the keyboard target into a background workspace.
    const foregroundUi = {
      activePaneId: useUiStore.getState().activePaneId,
      lastActivePaneId: useUiStore.getState().lastActivePaneId,
      focusRevision: useUiStore.getState().focusRevision,
    };
    const layout = useWorkspaceLayoutStore.getState();
    const beforePaneIds = snapshotPaneIds();
    layout.addPaneToWorkspace(workspaceId, anchorPane.id, directionArg);
    const created = useWorkspaceListStore.getState().getWorkspace(workspaceId)?.panes
      .find((pane) => !beforePaneIds.has(pane.id));
    if (!created) {
      useUiStore.setState(foregroundUi);
      throw new Error("pane.spawn could not create a pane for the web tab");
    }
    // The split already has a launcher tab. Report only the web tab we add.
    const beforeTabIds = new Set(created.tabs.map((tab) => tab.id));
    try {
      layout.addWebTabToPane(workspaceId, created.id, {
        presetId,
        label: plan.paneOptions.label ?? preset.label,
      });
      const updated = useWorkspaceListStore.getState().getWorkspace(workspaceId)?.panes
        .find((pane) => pane.id === created.id);
      const added = updated?.tabs.filter((tab) => !beforeTabIds.has(tab.id)) ?? [];
      if (added.length !== 1 || added[0].type !== "web") {
        throw new Error("pane.spawn could not identify the new web tab");
      }
      return { paneId: created.id, tabId: added[0].id, presetId, launchSpec: spawnLaunchSpec(args, plan) };
    } catch (error) {
      layout.removePaneFromWorkspace(workspaceId, created.id);
      throw error;
    } finally {
      useUiStore.setState(foregroundUi);
    }
  }

  // A workspace whose only pane is an unused launcher menu is not in use yet:
  // the first agent takes that pane over instead of splitting it, so a
  // workspace.new + pane.spawn pair leaves exactly one working pane and no
  // leftover menu (2026-09-11 作者の裁定).
  const lonePane = workspace.panes.length === 1 ? workspace.panes[0] : undefined;
  const unusedLauncherTab = lonePane?.tabs.length === 1 && lonePane.tabs[0].type === "launcher"
    ? lonePane.tabs[0]
    : undefined;
  if (lonePane && unusedLauncherTab) {
    const beforeTabIds = new Set(lonePane.tabs.map((tab) => tab.id));
    useWorkspaceLayoutStore.getState().addTabToPaneWithOptions(workspaceId, lonePane.id, {
      ...plan.paneOptions,
      labelSource: "launch",
      launchEnv: buildSpawnLaunchEnv(lonePane.launchEnv, plan.paneOptions.launchEnv),
      origin: resolveSpawnOrigin(args, undefined),
      ...delegation,
      activate,
      activationSource: "socket",
    });
    const updatedPane = useWorkspaceListStore.getState().getWorkspace(workspaceId)
      ?.panes.find((pane) => pane.id === lonePane.id);
    const newTabs = updatedPane?.tabs.filter((tab) => !beforeTabIds.has(tab.id)) ?? [];
    const rollbackNewTabs = () => {
      for (const tab of newTabs) {
        useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, lonePane.id, tab.id);
      }
    };
    if (newTabs.length !== 1 || !updatedPane) {
      rollbackNewTabs();
      throw new Error("pane.spawn could not identify the new tab");
    }
    const newTab = newTabs[0];
    if (!isRestorableTab(newTab)) {
      rollbackNewTabs();
      throw new Error("pane.spawn created a non-restorable tab");
    }
    try {
      await startBackgroundTabSession(newTab, updatedPane);
    } catch (error) {
      const { killSession } = await import("../../lib/ipc");
      await killSession(newTab.sessionId).catch(() => {});
      rollbackNewTabs();
      throw error;
    }
    useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, lonePane.id, unusedLauncherTab.id);
    return {
      workspaceId,
      paneId: lonePane.id,
      tabId: newTab.id,
      sessionId: newTab.sessionId,
      mode: plan.mode,
      launchSpec: spawnLaunchSpec(args, plan),
      foregroundChanged: false,
      activationRequested: activate,
      replacedLauncherPane: true,
    };
  }

  // WorkspaceView mounts the foreground, a drag source, and briefly its
  // previous workspace. Existing live renderers cover that transition.
  const workspaceMounted = useWorkspaceListStore.getState().activeWorkspaceId === workspaceId
    || useSavepointDragStore.getState().item?.sourceWorkspaceId === workspaceId
    || workspace.panes.some((pane) => pane.tabs.some((tab) => liveTerms.has(tab.sessionId)));
  const beforePaneIds = snapshotPaneIds();
  useWorkspaceLayoutStore.getState().addPaneToWorkspaceWithOptions(
    workspaceId,
    anchorPane.id,
    directionArg,
    {
      ...plan.paneOptions,
      labelSource: "launch",
      launchEnv: buildSpawnLaunchEnv(anchorPane.launchEnv, plan.paneOptions.launchEnv),
      origin: resolveSpawnOrigin(args, anchorTabId),
      ...delegation,
      activate,
      activationSource: "socket",
    },
  );
  const updatedWorkspace = useWorkspaceListStore.getState().getWorkspace(workspaceId);
  const newPanes = updatedWorkspace?.panes.filter((pane) => !beforePaneIds.has(pane.id)) ?? [];
  // A pane left behind by a failed spawn has no PTY, so it sits there until
  // somebody clicks it and unwittingly starts the stale spec. Undo before
  // reporting the failure.
  const rollbackNewPanes = () => {
    for (const pane of newPanes) {
      useWorkspaceLayoutStore.getState().removePaneFromWorkspace(workspaceId, pane.id);
    }
  };
  if (newPanes.length !== 1) {
    rollbackNewPanes();
    throw new Error("pane.spawn could not identify the new pane");
  }
  const newPane = newPanes[0];
  const newTab = newPane.tabs.find((tab) => tab.sessionId === newPane.sessionId);
  if (!newTab || !isRestorableTab(newTab)) {
    rollbackNewPanes();
    throw new Error("pane.spawn created a non-restorable tab");
  }
  if (!workspaceMounted) {
    try {
      // The UI later attaches with this same sessionId; the backend reuses the
      // existing PTY under its per-session create lock.
      await startBackgroundTabSession(newTab, newPane);
    } catch (error) {
      rollbackNewPanes();
      const { killSession } = await import("../../lib/ipc");
      await killSession(newTab.sessionId).catch((cleanupError) => {
        console.warn("[pane.spawn] failed to clean up new PTY", cleanupError);
      });
      throw error;
    }
  }

  return {
    workspaceId,
    paneId: newPane.id,
    tabId: newTab.id,
    sessionId: newPane.sessionId,
    mode: plan.mode,
    launchSpec: spawnLaunchSpec(args, plan),
    foregroundChanged: false,
    activationRequested: activate,
    replacedLauncherPane: false,
  };
}

async function spawnTab(args: SocketArgs) {
  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  const anchorSessionId = socketArgString(args, "anchorSessionId", "anchor_session_id");
  if (!anchorSessionId) throw new Error("pane.spawn_tab requires anchorSessionId");

  const owner = findPaneBySessionId(
    useWorkspaceListStore.getState().workspaces,
    anchorSessionId,
  );
  if (!owner) throw new Error("pane.spawn_tab anchor session not found");

  const target = socketArgString(args, "target");
  const hasCommandArgv = hasSocketArg(args, "commandArgv", "command_argv");
  const handoff = hasCommandArgv || !target ? undefined : await resolveHandoffPrompt(args);
  const plan = resolveSpawnTabPlan(handoff ? { ...args, handoffFromKind: handoff.from_kind } : args, handoff?.path);
  const delegation = delegationForCaller(useWorkspaceListStore.getState().workspaces,
    delegationMetadataStore.getState().volatileMetadata, anchorSessionId,
    socketArgString(args, "anchorTabId", "anchor_tab_id"), socketArgString(args, "anchorAgentSessionId"));
  // Re-resolve after the existing handoff read, before diffing the current tabs.
  const current = findPaneBySessionId(
    useWorkspaceListStore.getState().workspaces,
    anchorSessionId,
  );
  if (!current) throw new Error("pane.spawn_tab anchor session not found");
  const { workspace, pane } = current;
  const anchorTabId = pane.tabs.find((tab) => tab.sessionId === anchorSessionId)?.id;
  const beforeTabIds = new Set(pane.tabs.map((tab) => tab.id));
  const activate = socketArgBoolean(args, "activate", false);
  // dbfabc76 stops an agent from taking the screen the operator is using. The
  // phone is the operator, not an agent: when somebody taps "bring it forward"
  // the tab has to actually come forward, in the visible workspace too. Only a
  // caller that is relaying a person's tap may set `operator`.
  const operatorRequest = activate && socketArgBoolean(args, "operator", false);
  const backgroundWorkspace = useWorkspaceListStore.getState().activeWorkspaceId !== workspace.id;
  useWorkspaceLayoutStore.getState().addTabToPaneWithOptions(
    workspace.id,
    pane.id,
    {
      ...plan.paneOptions,
      labelSource: "launch",
      launchEnv: buildSpawnLaunchEnv(pane.launchEnv, plan.paneOptions.launchEnv),
      origin: resolveSpawnOrigin(args, anchorTabId),
      ...delegation,
      activate,
      // Stays on the socket contract even for an operator request: nothing on
      // screen moves until the PTY is up, so a spawn that fails and rolls back
      // never leaves the operator staring at a tab that is about to vanish.
      activationSource: "socket",
    },
  );
  const updatedPane = useWorkspaceListStore.getState()
    .getWorkspace(workspace.id)
    ?.panes.find((candidate) => candidate.id === pane.id);
  const newTabs = updatedPane?.tabs.filter((tab) => !beforeTabIds.has(tab.id)) ?? [];
  // A tab left behind by a failed spawn has no PTY, so it sits there until
  // somebody clicks it and unwittingly starts the stale spec. Undo before
  // reporting the failure.
  const rollbackNewTabs = () => {
    for (const tab of newTabs) {
      useWorkspaceLayoutStore.getState().removeTabFromPane(workspace.id, pane.id, tab.id);
    }
  };
  if (newTabs.length !== 1) {
    rollbackNewTabs();
    throw new Error("pane.spawn_tab could not identify the new tab");
  }
  const newTab = newTabs[0];
  if (!isRestorableTab(newTab)) {
    rollbackNewTabs();
    throw new Error("pane.spawn_tab created a non-restorable tab");
  }
  if (updatedPane) {
    try {
      await startBackgroundTabSession(newTab, updatedPane);
    } catch (error) {
      const { killSession } = await import("../../lib/ipc");
      await killSession(newTab.sessionId).catch(() => {});
      rollbackNewTabs();
      throw error;
    }
  }
  // The PTY is up, so the tab is safe to show. setActiveWorkspace restores that
  // workspace's own last active pane, so the new tab has to be selected after
  // the switch rather than before it.
  if (operatorRequest) {
    useWorkspaceLayoutStore.getState().setActivePaneTab(workspace.id, pane.id, newTab.id);
    // Switching workspaces from a socket stays banned (test_socket_api_contract),
    // so only a spawn into the workspace already on screen moves the foreground.
    // A background one keeps the old behaviour: its tab is simply the one waiting
    // when that workspace is opened.
    if (!backgroundWorkspace) {
      const { applyStructuralActivation } = await import("../../lib/focusController");
      applyStructuralActivation(newTab.sessionId);
    }
  }
  return {
    workspaceId: workspace.id,
    paneId: pane.id,
    tabId: newTab.id,
    sessionId: newTab.sessionId,
    mode: plan.mode,
    launchSpec: spawnLaunchSpec(args, plan),
    foregroundChanged: operatorRequest && !backgroundWorkspace,
    activationRequested: activate,
    activationApplied: operatorRequest || (activate && backgroundWorkspace),
  };
}

type DeclaredLaunchResult = {
  ok: boolean;
  reason?: "flag-disabled" | "not-found" | "not-declared" | "unsupported-target";
  tabId?: string;
  sessionId?: string;
  pending?: boolean;
};
const declaredLaunchRequests = new Map<string, Promise<DeclaredLaunchResult>>();
const DECLARED_LAUNCH_REQUEST_LIMIT = 256;

function retainDeclaredLaunchRequest(requestId: string, result: Promise<DeclaredLaunchResult>): void {
  declaredLaunchRequests.set(requestId, result);
  if (declaredLaunchRequests.size > DECLARED_LAUNCH_REQUEST_LIMIT) {
    const oldest = declaredLaunchRequests.keys().next().value;
    if (oldest) declaredLaunchRequests.delete(oldest);
  }
}

function findTabById(workspaces: Workspace[], tabId: string): { workspace: Workspace; pane: Pane; tab: PaneTab } | null {
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { workspace, pane, tab };
    }
  }
  return null;
}

const WEB_PUSH_NO_MATCH_ERROR = "web.push found no matching web tab in the target workspace";

function socketOptionalBoolean(args: SocketArgs, key: string): boolean | undefined {
  const value = args?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function webWorkspaceForArgs(
  args: SocketArgs,
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
): Workspace | null {
  const anchorSessionId = socketArgString(args, "anchorSessionId", "anchor_session_id");
  if (anchorSessionId) {
    return findTabBySessionId(workspaces, anchorSessionId)?.workspace ?? null;
  }
  return workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? null;
}

async function openWebPane(args: SocketArgs) {
  const presetId = socketArgString(args, "presetId", "preset_id");
  if (!presetId) throw new Error("web.open requires presetId");
  const replaceAnchor = socketOptionalBoolean(args, "replaceAnchor") ?? false;
  const background = socketOptionalBoolean(args, "background") ?? false;
  if (replaceAnchor && background) throw new Error("web.open cannot combine replaceAnchor and background");
  const url = typeof args?.url === "string" ? args.url : undefined;
  if (url !== undefined) {
    if (presetId === "browser") {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new Error("web.open invalid URL"); }
      if (!(url === "about:blank" || parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))))
        throw new Error("web.open browser URL must be HTTPS or local HTTP");
    } else if (!url.startsWith("https://")) throw new Error("web.open url must be https");
  }
  const { loadWebPanePresets } = await import("../workspace/webPaneApi");
  const preset = (await loadWebPanePresets()).find((candidate) => candidate.id === presetId);
  if (!preset) throw new Error(`unknown web preset: ${presetId}`);

  const { useUiStore, useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  const workspaceState = useWorkspaceListStore.getState();
  const foregroundWorkspaceId = workspaceState.activeWorkspaceId;
  const foregroundUi = {
    activePaneId: useUiStore.getState().activePaneId,
    lastActivePaneId: useUiStore.getState().lastActivePaneId,
    focusRevision: useUiStore.getState().focusRevision,
  };
  const explicitAnchorSessionId = socketArgString(args, "anchorSessionId", "anchor_session_id");
  const activeSessionId = useUiStore.getState().activePaneId;
  const anchor = explicitAnchorSessionId
    ? findTabBySessionId(workspaceState.workspaces, explicitAnchorSessionId)
    : activeSessionId
      ? findTabBySessionId(workspaceState.workspaces, activeSessionId)
      : null;
  if (explicitAnchorSessionId && !anchor) throw new Error("web.open anchor session not found");

  const workspace = anchor?.workspace
    ?? workspaceState.getWorkspace(workspaceState.activeWorkspaceId ?? "");
  if (!workspace) throw new Error("web.open requires an active workspace or anchorSessionId");
  const pane = anchor?.pane
    ?? workspace.panes.find((candidate) => candidate.sessionId === activeSessionId)
    ?? workspace.panes[0];
  if (!pane) throw new Error("web.open requires a workspace with panes");
  const anchorTab = anchor?.tab
    ?? pane.tabs.find((candidate) => candidate.id === pane.activeTabId)
    ?? pane.tabs[0];
  if (replaceAnchor && !anchorTab) throw new Error("web.open replaceAnchor requires an anchor tab");
  if (replaceAnchor && anchorTab?.type !== "terminal") {
    throw new Error("web.open replaceAnchor only supports terminal tabs");
  }

  const beforeTabIds = new Set(pane.tabs.map((tab) => tab.id));
  const layout = useWorkspaceLayoutStore.getState();
  layout.addWebTabToPane(workspace.id, pane.id, {
    presetId, label: preset.label, initialUrl: url,
    ...(background ? { activate: false, background: true } : {}),
  });
  if (!background && workspace.id === foregroundWorkspaceId) {
    useUiStore.getState().setActivePaneId(null);
  } else if (!background) {
    // addWebTabToPane is a human-oriented action and activates globally. A
    // socket open in a background workspace must restore the operator state.
    useUiStore.setState(foregroundUi);
  }
  const updatedPane = useWorkspaceListStore.getState().getWorkspace(workspace.id)?.panes
    .find((candidate) => candidate.id === pane.id);
  const created = updatedPane?.tabs.filter((tab) => !beforeTabIds.has(tab.id)) ?? [];
  if (created.length !== 1 || created[0].type !== "web") {
    for (const tab of created) layout.removeTabFromPane(workspace.id, pane.id, tab.id);
    throw new Error("web.open could not identify the new web tab");
  }

  if (replaceAnchor && anchorTab) {
    layout.removeTabFromPane(workspace.id, pane.id, anchorTab.id);
    if (anchorTab.type === "terminal" && !isDeclaredTab(anchorTab)) {
      const [{ evictTerminalCache }, { killSession }, { usePaneMetadataStore }] = await Promise.all([
        import("../terminal/terminalCache"),
        import("../../lib/ipc"),
        import("../../stores/workspaceStore"),
      ]);
      evictTerminalCache(anchorTab.sessionId);
      usePaneMetadataStore.getState().removeMetadata(anchorTab.sessionId);
      void killSession(anchorTab.sessionId).catch((error) =>
        console.warn("[mycmux] killSession failed", anchorTab.sessionId, error),
      );
    }
  }
  return { tabId: created[0].id, background };
}

async function listWebPanes() {
  const { loadWebPanePresets } = await import("../workspace/webPaneApi");
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const presets = new Map((await loadWebPanePresets()).map((preset) => [preset.id, preset]));
  return useWorkspaceListStore.getState().workspaces.flatMap((workspace) => (
    workspace.panes.flatMap((pane) => pane.tabs.flatMap((tab) => {
      if (tab.type !== "web" || !tab.presetId) return [];
      const preset = presets.get(tab.presetId);
      if (!preset) return [];
      return [{
        tabId: tab.id,
        presetId: tab.presetId,
        url: preset.url,
        title: tab.label ?? preset.label,
        workspaceId: workspace.id,
        background: tab.webBackground === true,
        active: pane.activeTabId === tab.id,
      }];
    }))
  ));
}

async function focusWebPane(args: SocketArgs, context: WebPaneCommandContext) {
  const tabId = socketArgString(args, "tabId", "tab_id");
  if (!tabId) throw new Error("web.focus requires tabId");
  const { useUiStore, useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  const target = findTabById(useWorkspaceListStore.getState().workspaces, tabId);
  if (!target || target.tab.type !== "web") throw new Error(`web tab not found: ${tabId}`);
  return withWebPaneCommandLock(tabId, context, () => {
    // web.focus is the explicit foreground-changing socket command. Other socket
    // activation paths continue to preserve the operator's visible workspace.
    useWorkspaceListStore.getState().setActiveWorkspace(target.workspace.id);
    useWorkspaceLayoutStore.getState().setActivePaneTab(
      target.workspace.id,
      target.pane.id,
      target.tab.id,
    );
    useUiStore.getState().setActivePaneId(null);
    return { tabId, workspaceId: target.workspace.id };
  });
}

async function resolveWebPaneTarget(args: SocketArgs, command = "web.read") {
  const tabId = socketArgString(args, "tabId", "tab_id");
  const presetId = socketArgString(args, "presetId", "preset_id");
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const workspaceState = useWorkspaceListStore.getState();
  let target = tabId ? findTabById(workspaceState.workspaces, tabId) : null;
  if (tabId && (!target || target.tab.type !== "web")) {
    throw new Error(`${command === "web.read" ? "" : command + " "}web tab not found: ${tabId}`);
  }
  if (!tabId) {
    const workspace = webWorkspaceForArgs(
      args,
      workspaceState.workspaces,
      workspaceState.activeWorkspaceId,
    );
    if (!workspace) throw new Error(`${command} found no matching web tab in the target workspace`);
    const matchingPreset = presetId ?? "chatgpt";
    const candidates = workspace.panes.flatMap((pane) => (
      pane.tabs
        .filter((tab) => tab.type === "web" && tab.presetId === matchingPreset)
        .map((tab) => ({ workspace, pane, tab }))
    ));
    // PaneTab has no creation timestamp; append order is the persisted ordering
    // available in Phase 1, so the last matching tab is the latest candidate.
    target = candidates[candidates.length - 1] ?? null;
  }
  if (!target) throw new Error(`${command} found no matching web tab in the target workspace`);

  return target;
}

async function readWebPane(args: SocketArgs, context: WebPaneCommandContext) {
  const target = await resolveWebPaneTarget(args);
  return withWebPaneCommandLock(target.tab.id, context, () => invoke("webpane_read", { tabId: target.tab.id }));
}


function webString(args: SocketArgs, key: string, command: string, required = false, allowEmpty = false): string | undefined {
  const value = args?.[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) throw new Error(command + " " + key + " must be a string" + (allowEmpty ? "" : " with content"));
  return value;
}
function webNumber(args: SocketArgs, key: string, command: string, fallback: number, min = -Infinity, max = Infinity, integer = false): number {
  const value = args?.[key] === undefined ? fallback : args[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    throw new Error(command + " " + key + " must be a finite " + (integer ? "integer" : "number") + " in range");
  return value;
}
function webTimeout(args: SocketArgs, command: string, fallback: number): number {
  const timeoutMs = webNumber(args, "timeoutMs", command, fallback, 0, Infinity, true);
  if (timeoutMs > 25000) throw new Error(command + " timeoutMs must be <= 25000 (socket response deadline is 30s); poll again instead");
  return timeoutMs;
}
function webBoolean(args: SocketArgs, key: string, command: string, fallback = false): boolean {
  if (args?.[key] === undefined) return fallback;
  if (typeof args[key] !== "boolean") throw new Error(command + " " + key + " must be a boolean");
  return args[key];
}
function webChoice<T extends string>(args: SocketArgs, key: string, command: string, choices: readonly T[], fallback?: T): T {
  const value = args?.[key] === undefined ? fallback : args[key];
  if (typeof value !== "string" || !choices.includes(value as T)) throw new Error(command + " " + key + " must be " + choices.join("|"));
  return value as T;
}
function webTarget(args: SocketArgs, command: string, coordinates = false, optional = false): WebPaneTarget | undefined {
  const ref = webString(args, "ref", command);
  const selector = webString(args, "selector", command);
  if (ref !== undefined && !/^r\d+$/.test(ref)) throw new Error(command + " ref must be r followed by digits");
  const hasPoint = args?.x !== undefined || args?.y !== undefined;
  const count = Number(ref !== undefined) + Number(selector !== undefined) + Number(hasPoint);
  if (count === 0 && optional) return undefined;
  if (count !== 1 || (hasPoint && !coordinates)) throw new Error(command + " requires exactly one of ref, selector" + (coordinates ? ", or x,y" : ""));
  if (ref !== undefined) return { ref };
  if (selector !== undefined) return { selector };
  if (args?.x === undefined || args?.y === undefined) throw new Error(command + " requires both x and y");
  return { x: webNumber(args, "x", command, 0), y: webNumber(args, "y", command, 0) };
}

function webGeneration(value: unknown, command: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new Error(command + " page changed since the target was resolved; snapshot again");
  return value;
}

async function automationWebPane(command: string, args: SocketArgs, context: WebPaneCommandContext) {
  // Validate completely before resolving a tab or dispatching an operation.
  for (const key of ["tabId", "tab_id", "presetId", "preset_id", "anchorSessionId", "anchor_session_id"])
    webString(args, key, command);
  const api = await import("../workspace/webPaneApi");
  let release = () => {};
  const getTabId = async () => {
    const tabId = (await resolveWebPaneTarget(args, command)).tab.id;
    release = await acquireWebPaneCommandLock(tabId, context);
    return tabId;
  };
  const nativeError = () => new Error(command + " exceeded the 20s native budget");
  const nativeBudget = (): WebPaneNativeBudget => {
    // The whole trusted operation, including queueing and target resolution,
    // has one 20s cap inside the 25s socket deadline; no stage restarts it.
    const budgetMs = Math.min(context.deadline, context.receivedAt + 20000) - Date.now();
    if (budgetMs <= 0) throw nativeError();
    return { budgetMs, command };
  };
  const nativeCall = async <T>(dispatch: (budget: WebPaneNativeBudget) => Promise<T>): Promise<T> => {
    const budget = nativeBudget();
    let timer!: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        dispatch(budget),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(nativeError()), budget.budgetMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const targetInfo = async (tabId: string, target: WebPaneTarget, options = {}) => {
    const script = "return window.__mycmux.target(" + JSON.stringify({ target, ...options }) + ");";
    const info = (await api.evalWebPane<WebPaneTargetInfo>(tabId, script, Math.min(5000, nativeBudget().budgetMs), true)).value;
    webGeneration(info.generation, command);
    return info;
  };
  const run = async () => {
    switch (command) {
      case "web.navigate": {
        const url = webString(args, "url", command);
        const action = args?.action === undefined ? undefined : webChoice(args, "action", command, ["back", "forward", "reload"] as const);
        if (Number(url !== undefined) + Number(action !== undefined) !== 1) throw new Error(command + " requires url or action");
        return api.navigateWebPane(await getTabId(), { ...(url === undefined ? {} : { url }), ...(action === undefined ? {} : { action }) });
      }
      case "web.eval": {
        const script = webString(args, "script", command, true, true)!;
        if (new TextEncoder().encode(script).length > 256 * 1024) throw new Error("web.eval script exceeds 256 KB");
        const timeoutMs = webTimeout(args, command, 5000);
        const tabId = await getTabId();
        return api.evalWebPane(tabId, script, Math.min(timeoutMs, context.deadline - Date.now()));
      }
      case "web.wait": {
        const state = webChoice(args, "state", command, ["load", "idle", "selector"] as const, "load");
        const selector = webString(args, "selector", command, state === "selector");
        if (state !== "selector" && selector !== undefined) throw new Error(command + " selector requires state selector");
        const timeoutMs = webTimeout(args, command, 15000);
        const intervalMs = webNumber(args, "intervalMs", command, 250, 1, Number.MAX_SAFE_INTEGER, true);
        const tabId = await getTabId();
        const start = context.receivedAt;
        const waitDeadline = Math.min(context.deadline, start + timeoutMs);
        let url = "", ready = false;
        const script = api.buildWebPaneWaitScript(state, selector);
        while (Date.now() < waitDeadline) {
          const remaining = waitDeadline - Date.now();
          if (remaining <= 0) break;
          try {
            const result = await api.evalWebPane<{ ready: boolean; url: string }>(tabId, script, Math.min(5000, remaining), true);
            url = result.value.url;
            ready = Boolean(result.value.ready);
            if (ready) break;
          } catch (error) {
            const message = String(error);
            if (!message.includes("web pane does not exist:") && !message.includes("web.eval failed: timed out")) throw error;
          }
          const delay = Math.min(intervalMs, waitDeadline - Date.now());
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        }
        return { tabId, state, ready, url, elapsedMs: Date.now() - start } satisfies WebPaneWaitResult;
      }
      case "web.snapshot": {
        const mode = webChoice(args, "mode", command, ["ax", "text"] as const, "ax");
        const maxBytes = webNumber(args, "maxBytes", command, 262144, 4096, 524288, true);
        return api.snapshotWebPane(await getTabId(), { mode, maxBytes });
      }
      case "web.find": {
        const text = webString(args, "text", command, false, true);
        const role = webString(args, "role", command);
        const selector = webString(args, "selector", command);
        if (text === undefined && role === undefined && selector === undefined) throw new Error(command + " requires text, role, or selector");
        const exact = webBoolean(args, "exact", command);
        const limit = webNumber(args, "limit", command, 20, 1, 800, true);
        return api.findWebPane(await getTabId(), {
          ...(text === undefined ? {} : { text }), ...(role === undefined ? {} : { role }),
          ...(selector === undefined ? {} : { selector }), exact, limit,
        });
      }
      case "web.click": {
        const target = webTarget(args, command, true)!;
        const button = webChoice(args, "button", command, ["left", "right", "middle"] as const, "left");
        const clickCount = webNumber(args, "clickCount", command, 1, 1, 3, true);
        const trusted = webBoolean(args, "trusted", command);
        const tabId = await getTabId();
        if (!trusted) return api.clickWebPane(tabId, target, { button, clickCount });
        const info = await targetInfo(tabId, target);
        const x = "x" in target ? target.x : info.rect.x + info.rect.width / 2;
        const y = "y" in target ? target.y : info.rect.y + info.rect.height / 2;
        await nativeCall(budget => api.inputTrustedWebPane(tabId, { kind: "click", x, y, button, clickCount, expectedGeneration: info.generation }, budget));
        return { tabId, target: info, trusted: true };
      }
      case "web.type": {
        const target = webTarget(args, command)!;
        const text = webString(args, "text", command, true, true)!;
        const mode = webChoice(args, "mode", command, ["replace", "append"] as const, "replace");
        const submit = webBoolean(args, "submit", command);
        const trusted = webBoolean(args, "trusted", command);
        const tabId = await getTabId();
        if (!trusted) return api.typeWebPane(tabId, target, { text, mode, submit });
        const info = await targetInfo(tabId, target, { focus: true, select: mode === "replace", append: mode === "append", editable: true });
        const expectedGeneration = info.generation;
        if (info.appendWithEndKey) await nativeCall(budget => api.inputTrustedWebPane(tabId, { kind: "key", key: "End", code: "End", expectedGeneration }, budget));
        await nativeCall(budget => api.inputTrustedWebPane(tabId, { kind: "insertText", text, expectedGeneration }, budget));
        if (submit) await nativeCall(budget => api.inputTrustedWebPane(tabId, { kind: "key", key: "Enter", code: "Enter", expectedGeneration }, budget));
        return { tabId, target: info, chars: [...text].length, submitted: submit };
      }
      case "web.key": {
        const key = webString(args, "key", command, true)!;
        const code = webString(args, "code", command);
        const ref = webString(args, "ref", command);
        if (args?.selector !== undefined || args?.x !== undefined || args?.y !== undefined) throw new Error(command + " target accepts only ref");
        if (ref !== undefined) webTarget({ ref }, command);
        const raw = args?.modifiers;
        if (raw !== undefined && (!Array.isArray(raw) || !raw.every(m => ["ctrl", "shift", "alt", "meta"].includes(m))))
          throw new Error(command + " modifiers must be an array of ctrl|shift|alt|meta");
        const modifiers = raw as WebPaneModifier[] | undefined;
        const trusted = webBoolean(args, "trusted", command);
        const options = { key, ...(code === undefined ? {} : { code }), ...(modifiers === undefined ? {} : { modifiers }) };
        const tabId = await getTabId();
        if (!trusted) return api.keyWebPane(tabId, { ...options, ...(ref === undefined ? {} : { target: { ref } }) });
        const expectedGeneration = ref
          ? (await targetInfo(tabId, { ref }, { focus: true })).generation
          : webGeneration((await api.evalWebPane<number>(tabId, "return window.__mycmux.generation;", Math.min(5000, nativeBudget().budgetMs), true)).value, command);
        await nativeCall(budget => api.inputTrustedWebPane(tabId, { kind: "key", ...options, expectedGeneration }, budget));
        return { tabId, key, trusted: true };
      }
      case "web.scroll": {
        const target = webTarget(args, command, false, true);
        const deltaX = webNumber(args, "deltaX", command, 0);
        const deltaY = webNumber(args, "deltaY", command, 600);
        return api.scrollWebPane(await getTabId(), { ...(target === undefined ? {} : { target }), deltaX, deltaY });
      }
      case "web.upload": {
        const target = webTarget(args, command)!;
        const paths = args?.paths;
        if (!Array.isArray(paths) || paths.length === 0 || !paths.every(path => typeof path === "string" && path.trim()))
          throw new Error(command + " paths must be a nonempty array of strings");
        const mode = webChoice(args, "mode", command, ["input", "drop"] as const, "input");
        const trusted = webBoolean(args, "trusted", command);
        if (trusted && mode === "drop") throw new Error(command + " trusted supports only mode input");
        const tabId = await getTabId();
        if (!trusted) return api.uploadWebPane(tabId, target, paths as string[], mode);
        const info = await targetInfo(tabId, target);
        const selector = "ref" in target ? '[data-mycmux-ref="' + target.ref + '"]' : (target as { selector: string }).selector;
        const result = await nativeCall(budget => api.setWebPaneFileInput(tabId, selector, paths as string[], info.generation, budget));
        return { ...result, mode, trusted: true };
      }
      case "web.screenshot": {
        const path = webString(args, "path", command);
        let clip: WebPaneBounds | undefined;
        if (args?.clip !== undefined) {
          if (!args.clip || typeof args.clip !== "object" || Array.isArray(args.clip)) throw new Error(command + " clip must be a rectangle");
          const raw = args.clip as Record<string, unknown>;
          for (const key of ["x", "y", "width", "height"]) if (raw[key] === undefined) throw new Error(command + " clip requires " + key);
          clip = {
            x: webNumber(raw, "x", command, 0, 0), y: webNumber(raw, "y", command, 0, 0),
            width: webNumber(raw, "width", command, 0, Number.MIN_VALUE),
            height: webNumber(raw, "height", command, 0, Number.MIN_VALUE),
          };
        }
        const tabId = await getTabId();
        return nativeCall(budget => api.screenshotWebPane(tabId, { ...(path === undefined ? {} : { path }), ...(clip === undefined ? {} : { clip }) }, budget));
      }
      case "web.downloads": return api.downloadsWebPane(await getTabId());
      case "web.dialogs": {
        const clear = webBoolean(args, "clear", command);
        return api.dialogsWebPane(await getTabId(), clear);
      }
      default: throw new Error(command + " is not supported");
    }
  };
  try {
    return await run();
  } finally {
    release();
  }
}

async function closeWebPane(args: SocketArgs) {
  const tabId = socketArgString(args, "tabId", "tab_id");
  if (!tabId) throw new Error("web.close requires tabId");
  const { useWorkspaceLayoutStore, useWorkspaceListStore, usePaneMetadataStore } = await import("../../stores/workspaceStore");
  const target = findTabById(useWorkspaceListStore.getState().workspaces, tabId);
  if (!target) throw new Error(`web tab not found: ${tabId}`);
  if (target.tab.type !== "web") throw new Error("web.close requires a web tab");
  cancelWebPaneCommandWaiters(tabId);
  useWorkspaceLayoutStore.getState().removeTabFromPane(target.workspace.id, target.pane.id, tabId);
  if (target.tab.presetId === "browser") usePaneMetadataStore.getState().removeMetadata(target.tab.sessionId);
  return { tabId, closed: true };
}

async function pushWebPane(args: SocketArgs, context: WebPaneCommandContext) {
  if (hasSocketArg(args, "files")) {
    throw new Error("web.push files are not supported in this phase");
  }
  const tabId = socketArgString(args, "tabId", "tab_id");
  const presetId = socketArgString(args, "presetId", "preset_id");
  if (tabId && presetId) throw new Error("web.push accepts tabId or presetId, not both");
  const submit = socketOptionalBoolean(args, "submit") ?? false;
  const hasText = hasSocketArg(args, "text");
  const text = args?.text;
  if (hasText && typeof text !== "string") throw new Error("web.push text must be a string");
  if (!hasText && !submit) throw new Error("web.push requires text or submit=true");

  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const workspaceState = useWorkspaceListStore.getState();
  let target = tabId ? findTabById(workspaceState.workspaces, tabId) : null;
  if (tabId && (!target || target.tab.type !== "web")) {
    throw new Error(`web tab not found: ${tabId}`);
  }
  if (!tabId) {
    const workspace = webWorkspaceForArgs(
      args,
      workspaceState.workspaces,
      workspaceState.activeWorkspaceId,
    );
    if (!workspace) throw new Error(WEB_PUSH_NO_MATCH_ERROR);
    const matchingPreset = presetId ?? "chatgpt";
    const candidates = workspace.panes.flatMap((pane) => (
      pane.tabs
        .filter((tab) => tab.type === "web" && tab.presetId === matchingPreset)
        .map((tab) => ({ workspace, pane, tab }))
    ));
    // PaneTab has no creation timestamp; append order is the persisted ordering
    // available in Phase 1, so the last matching tab is the latest candidate.
    target = candidates[candidates.length - 1] ?? null;
  }
  if (!target) throw new Error(WEB_PUSH_NO_MATCH_ERROR);

  const resolvedTabId = target.tab.id;
  return withWebPaneCommandLock(resolvedTabId, context, () => invoke("webpane_push", {
    tabId: resolvedTabId,
    ...(hasText ? { text } : {}),
    submit,
  }));
}

async function declareTab(args: SocketArgs) {
  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const paneId = socketArgString(args, "paneId", "pane_id");
  const sessionId = socketArgString(args, "sessionId", "session_id");
  const label = socketArgString(args, "label");
  if (!label) throw new Error("pane.declare_tab requires a non-empty label");
  const match = paneId
    ? useWorkspaceListStore.getState().workspaces.map((workspace) => ({ workspace, pane: workspace.panes.find((candidate) => candidate.id === paneId) })).find((candidate) => candidate.pane)
    : sessionId ? findPaneBySessionId(useWorkspaceListStore.getState().workspaces, sessionId) : null;
  if (!match?.pane) throw new Error("pane.declare_tab requires paneId or sessionId");
  const declaredTarget = socketArgString(args, "declaredTarget", "declared_target");
  if (declaredTarget && !isDeclarableTarget(declaredTarget)) {
    throw new Error(`unsupported pane.declare_tab target: ${declaredTarget}`);
  }
  const explicitOriginKind = socketArgString(args, "origin");
  const originKind = explicitOriginKind
    ? resolveExplicitOriginKind(explicitOriginKind)
    : "human";
  const parentTabId = socketArgString(args, "parentTabId", "parent_tab_id");
  const delegation = delegationForCaller(useWorkspaceListStore.getState().workspaces,
    delegationMetadataStore.getState().volatileMetadata, socketArgString(args, "anchorSessionId", "anchor_session_id"),
    socketArgString(args, "anchorTabId", "anchor_tab_id"), socketArgString(args, "anchorAgentSessionId"));
  const tab = useWorkspaceLayoutStore.getState().declareTab(match.workspace.id, match.pane.id, {
    label,
    ...delegation,
    declaredPrompt: socketArgString(args, "declaredPrompt", "declared_prompt"),
    declaredTarget,
    origin: originKind ? { kind: originKind, parentTabId } : undefined,
  });
  if (!tab) throw new Error("pane.declare_tab could not add tab");
  return { tabId: tab.id, workspaceId: match.workspace.id, paneId: match.pane.id };
}

/** Socket-declared launches never replace the operator's active tab. */
async function launchDeclared(args: SocketArgs): Promise<DeclaredLaunchResult> {
  const tabId = socketArgString(args, "tabId", "tab_id");
  const requestId = socketArgString(args, "requestId", "request_id");
  if (!tabId || !requestId) throw new Error("pane.launch_declared requires tabId and requestId");
  const cacheKey = JSON.stringify([tabId, requestId]);
  const cached = declaredLaunchRequests.get(cacheKey);
  if (cached) return cached;
  const run = (async (): Promise<DeclaredLaunchResult> => {
    const { useSettingsStore } = await import("../../stores/settingsStore");
    if (!useSettingsStore.getState().declaredLaunchEnabled) return { ok: false, reason: "flag-disabled" };
    const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import("../../stores/workspaceStore");
    const owner = findTabById(useWorkspaceListStore.getState().workspaces, tabId);
    if (!owner) return { ok: false, reason: "not-found" };
    if (!isDeclaredTab(owner.tab)) return { ok: false, reason: "not-declared" };
    if (owner.tab.declaredTarget && !isDeclarableTarget(owner.tab.declaredTarget)) {
      return { ok: false, reason: "unsupported-target" };
    }
    const backgroundWorkspace = useWorkspaceListStore.getState().activeWorkspaceId !== owner.workspace.id;
    const launched = useWorkspaceLayoutStore.getState().launchDeclaredTab(
      owner.workspace.id,
      owner.pane.id,
      tabId,
      { activationSource: "socket" },
    );
    if (!launched) return { ok: false, reason: "not-declared" };
    return {
      ok: true,
      tabId: launched.id,
      sessionId: launched.sessionId,
      // A background workspace can record its active tab for later. In the
      // displayed workspace the operator must choose the newly launched tab.
      pending: backgroundWorkspace,
    };
  })();
  retainDeclaredLaunchRequest(cacheKey, run);
  void run.then(
    (result) => {
      if (!result.ok && declaredLaunchRequests.get(cacheKey) === run) {
        declaredLaunchRequests.delete(cacheKey);
      }
    },
    () => {
      if (declaredLaunchRequests.get(cacheKey) === run) {
        declaredLaunchRequests.delete(cacheKey);
      }
    },
  );
  return run;
}

async function activateTab(args: SocketArgs): Promise<ActivationToken> {
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.activate_tab requires sessionId");
  const [stores, { getSessionStatusSnapshot }] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../../lib/ipc"),
  ]);
  const initialSnapshot = await getSessionStatusSnapshot();
  const { useUiStore, useWorkspaceListStore } = stores;
  const workspaceState = useWorkspaceListStore.getState();
  const target = findTabBySessionId(workspaceState.workspaces, sessionId);
  if (!target) throw new Error("pane.activate_tab session not found");

  const uiState = useUiStore.getState();
  const previous = findActiveTabLocation(
    workspaceState.workspaces,
    workspaceState.activeWorkspaceId,
    uiState.activePaneId,
  );
  const previousSessionId = previous?.tab.sessionId ?? null;
  const activation = activateLocation(target, stores);
  const focusRevision = useUiStore.getState().focusRevision;
  const snapshot = await activationSnapshot(target, getSessionStatusSnapshot, initialSnapshot);
  return {
    previous_session_id: previousSessionId,
    target_session_id: target.tab.sessionId,
    focus_revision: focusRevision,
    previous_session_identity: previous ? activationIdentity(previous, initialSnapshot) : null,
    target_session_identity: activationIdentity(target, snapshot),
    foreground_changed: false,
    activation_applied: activation.activationApplied,
  };
}

async function restoreActivation(args: SocketArgs) {
  parseActivationToken(args);
  return {
    restored: false,
    reason: "foreground_preserved",
    foreground_changed: false,
  };
}

async function closeTab(args: SocketArgs) {
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.close_tab requires sessionId");
  const owner = useWorkspaceListStore.getState().workspaces.flatMap(workspace =>
    workspace.panes.flatMap(pane => pane.tabs.map(tab => ({ workspace, pane, tab }))))
    .find(candidate => candidate.tab.sessionId === sessionId);
  if (!owner) throw new Error("pane.close_tab session not found");
  const { workspace, pane, tab } = owner;
  const { closePaneOperation } = await import("../../lib/paneCloseOperation");
  const force = socketOptionalBoolean(args, "force") ?? false;
  if (hasDirtyArtifactDrafts([tab.id])) throw new Error(unsavedArtifactDraftError);
  const result = await closePaneOperation({ kind: "tab", workspaceId: workspace.id, paneId: pane.id, tabId: tab.id }, "cli", { force });
  if (result.status !== "needs_confirmation") requireClosedResult(result);
  const capabilities = paneKindCapabilities(tab);
  return {
    workspaceId: workspace.id, paneId: pane.id, tabId: tab.id,
    kind: paneTabKind(tab), ...capabilities, persistent: isPersistentTab(tab), transferable: canTransferTab(tab),
    closed: result.status === "closed",
    effect: result.status === "needs_confirmation" ? "needs_confirmation"
      : capabilities.closeEffect === "kill" && !isDeclaredTab(tab) ? "killed" : "hidden",
    reason: result.reason ?? null,
  };
}

function requireClosedResult(result: import("../../lib/paneCloseOperation").PaneCloseResult): void {
  if (result.status === "closed") return;
  if (result.reason === "unsaved_artifact_draft") throw new Error(unsavedArtifactDraftError);
  if (result.reason === "last") throw new Error("refusing to close the last tab of the last pane");
  if (result.status === "failed") throw new Error("pane close termination failed: " + String(result.error));
  if (result.status === "pending") throw new Error("pane close termination pending; the pane remains visible");
  throw new Error("pane close target unavailable: " + (result.reason ?? result.status));
}

/** Explicit automation keeps its existing confirmation-free bulk-close policy. */
async function closeTabs(args: SocketArgs) {
  const tabIds = Array.isArray(args?.tabIds)
    ? args.tabIds.filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  if (tabIds.length === 0) throw new Error("pane.close_tabs requires tabIds");
  const { usePaneMetadataStore, useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const selected = new Set(tabIds);
  const panes = useWorkspaceListStore.getState().workspaces.flatMap(workspace =>
    workspace.panes.map(pane => ({ ...pane, tabs: pane.tabs.filter(tab => selected.has(tab.id)) })))
    .filter(pane => pane.tabs.length > 0);
  const metadata = usePaneMetadataStore.getState();
  const victims = collectPaneCloseVictims(panes, metadata.metadata, metadata.volatileMetadata);
  const { closePaneOperation } = await import("../../lib/paneCloseOperation");
  const { windowLabel } = await import("../../lib/windowContext");
  socketCommandWindowsForRequest("pane.close_tabs", args, useWorkspaceListStore.getState().workspaces, [], windowLabel());
  if (isPreparingLayoutQuit()) throw new Error(SOCKET_LAYOUT_QUIT_REFUSAL);
  if (hasDirtyArtifactDrafts(tabIds)) throw new Error(unsavedArtifactDraftError);
  const result = await closePaneOperation({ kind: "tabs", tabIds }, "cli", {
    force: socketOptionalBoolean(args, "force") ?? false,
    commitBulkLayout: workspaces => useWorkspaceListStore.getState()._replaceWorkspaces(workspaces),
  });
  requireClosedResult(result);
  return { ...result.summary, victims };
}

async function renameTab(args: SocketArgs) {
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.rename_tab requires sessionId");
  const label = args?.label;
  if (typeof label !== "string") throw new Error("pane.rename_tab requires label");

  // Resolve imports before checking ownership so a concurrent manual rename wins.
  const guarded = args?.onlyIfUnnamed === true;
  const names = guarded || args?.source === "ai" ? await import("../../lib/tabNames") : undefined;
  const owner = guarded ? (await import("../../lib/windowContext")).windowLabel() : undefined;
  const agentNames = args?.source === "ai" ? names : undefined;
  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (!tab) continue;
      const target = { workspaceId: workspace.id, paneId: pane.id, tabId: tab.id, sessionId };
      if (guarded && names) {
        const current = { ...tab, launchEnv: tab.launchEnv ?? pane.launchEnv };
        if (tab.id !== args?.tabId || owner !== args?.ownerWindow || tab.lifecycle || tab.label?.trim()
          || tab.labelSource === "user" || names.tabNameKey(current) !== args?.nameKey || names.shownTabName(current)) {
          return { ...target, skipped: true };
        }
      }
      if (agentNames && tab.labelSource === "user") return { ...target, label: tab.label ?? null };
      useWorkspaceLayoutStore.getState().setTabLabel(
        workspace.id, pane.id, tab.id, label, agentNames ? "ai" : undefined,
      );
      agentNames?.keepCommandName({ ...tab, label: label.trim(), labelSource: "ai" });
      return { ...target, label: label.trim() || null };
    }
  }
  throw new Error("pane.rename_tab session not found");
}

const SEND_CONFIRM_LINES = 24;
const IMAGE_PASTE_LINES = 160;
const IMAGE_PASTE_TIMEOUT_MS = 15_000;
const IMAGE_PASTE_PEER_RESERVE_MS = 4_000;
const SEND_CONFIRM_POLL_MS = 50;
const SEND_TEXT_SETTLE_TIMEOUT_MS = 2_000;
const SEND_FIRST_PROMPT_TIMEOUT_MS = 5_000;
const SEND_ENTER_CONFIRM_TIMEOUT_MS = 1_200;
const SEND_SNAPSHOT_TIMEOUT_MS = 250;
// How long to look for the editor once something was typed there and not sent.
const UNSENT_EDITOR_WAIT_MS = 2_000;
// A redraw takes milliseconds. One that a CLI left open when it ended must not hold up every read.
const WHOLE_FRAME_WAIT_MS = 60;
const SEND_UNVERIFIED_NOTE = "no delivery verification; use --enter or --key to get confirmation";
const AGY_UNVERIFIABLE_MESSAGE = "agy は会話の記録がないため、届いたかは確かめられません。端末で確認してください。";

const SEND_KEY_BYTES = {
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  "ctrl-c": "\x03",
  space: " ",
  backspace: "\x7f",
} as const;

type SendKey = keyof typeof SEND_KEY_BYTES;

function socketSendKey(value: unknown): SendKey | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !(value in SEND_KEY_BYTES)) {
    throw new Error("pane.send_text key is not supported");
  }
  return value as SendKey;
}

/** How long a guarded write waits for this window to hear of the state its caller has read. */
const SESSION_STATE_LAG_MS = 500;

function waitForSendConfirmationPoll(delay = SEND_CONFIRM_POLL_MS): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delay));
}

interface PaneSnapshot {
  text: string | null;
  rows?: string[];
  compact?: string;
  imageIds?: Set<string>;
  targetMounted: boolean;
}

function peerPaneNeedsHeadlessRead(
  sessionId: string, workspaces: Workspace[], activeWorkspaceId: string | null,
): boolean {
  const target = findTabBySessionId(workspaces, sessionId);
  if (!target) return false;
  const displayedTab = target.pane.tabs.find(tab => tab.id === target.pane.activeTabId) ?? target.pane.tabs[0];
  return target.workspace.id !== activeWorkspaceId || displayedTab?.id !== target.tab.id;
}

async function readPaneSnapshot(sessionId: string, preferHeadless = false, imageDeadline?: number): Promise<PaneSnapshot> {
  const { hasMountedTerminal } = await import("../terminal/XTermWrapper");
  const targetMounted = hasMountedTerminal(sessionId);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const budget = Math.min(SEND_SNAPSHOT_TIMEOUT_MS, (imageDeadline ?? Infinity) - Date.now());
    if (budget <= 0) return { text: null, targetMounted };
    const lines = imageDeadline === undefined ? SEND_CONFIRM_LINES : IMAGE_PASTE_LINES;
    const read = readPaneTail(sessionId, lines, preferHeadless || !targetMounted);
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("pane snapshot timed out")), budget);
    });
    const rows = await Promise.race([read, deadline]);
    if (imageDeadline === undefined) return { text: JSON.stringify(rows), rows, targetMounted };
    if (!rows.length) return { text: null, targetMounted };
    const compact = rows.join("").replace(/\s/g, "");
    const imageIds = new Set(Array.from(compact.matchAll(/\[Image#(\d+)\]/g), match => match[1]));
    return { text: JSON.stringify(rows), rows, targetMounted, compact, imageIds };
  } catch {
    return { text: null, targetMounted };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

// One wait per terminal: a command that never prints must not delay every send to it.
const firstPromptBy = new WeakMap<PtyReadGeneration, number>();

/** Git Bash can read Enter before text typed ahead of its first prompt. */
async function waitForFirstPrompt(
  sessionId: string, preferHeadless: boolean, expiresAt = Infinity, seen?: PaneSnapshot,
): Promise<PaneSnapshot> {
  let snapshot = seen ?? await readPaneSnapshot(sessionId, preferHeadless);
  const terminal = ptyReadGeneration(sessionId);
  const by = firstPromptBy.get(terminal) ?? Date.now() + SEND_FIRST_PROMPT_TIMEOUT_MS;
  firstPromptBy.set(terminal, by);
  while (!snapshot.rows?.some(row => row.trim()) && Date.now() < Math.min(by, expiresAt)) {
    await waitForSendConfirmationPoll();
    snapshot = await readPaneSnapshot(sessionId, preferHeadless);
  }
  return snapshot;
}

// On ConPTY, Codex can echo a burst while Enter still means newline. At
// 20,000 characters the prompt can stay motionless for more than 20 seconds.
const CODEX_LINE_BREAK = shiftEnterSequence({ command: "codex" });
const CODEX_LONG_PASTE = 1_000;
const CODEX_MS_PER_CHAR = 3;
const CODEX_PROMPT_QUIET_MS = 400;
const CODEX_IMAGE_QUIET_MS = 800;
const CODEX_PASTE_FALLBACK_MS = 8_000;
const CODEX_PASTE_MAX_MS = 60_000;

// Twice the slowest loaded ConPTY launch to an editable prompt (34.3808 s), rounded up.
const CODEX_STARTUP_TIMEOUT_MS = 68_762;
const AGENT_STARTUP_LIMIT_MS = 70_000;
// A launcher can start another CLI after its first one ended, but not later than this.
const AGENT_GONE_MS = 10_000;
const CODEX_RESUME_LIMIT_MS = 180_000;

const CODEX_STARTUP_STABLE_MS = 3_000;

function codexPromptRow(row: string): boolean {
  return /^\s*[›»]/.test(row);
}

// For startup, require the space after the marker as well.
function codexInputLine(row: string): boolean {
  return codexPromptRow(row) && /^.(?:\s|$)/.test(row.trimStart());
}

function codexStartupChoice(line: string): boolean {
  return /^(?:[›❯>]\s*)?\d+[.)]\s/.test(line.trim());
}

/** True when the marked row is a menu's choice, not the start or a quoted line of the message just written. */
function codexMenuSelected(rows: readonly string[] | undefined, text: string): boolean {
  if (!rows) return false;
  let active = rows.length - 1;
  while (active >= 0 && !codexPromptRow(rows[active]) && !/^[❯>]/.test(rows[active].trimStart())) active--;
  if (active < 0 || !codexStartupChoice(rows[active])) return false;
  const message = text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "");
  // A message can quote one choice ("1. Yes ..."), so its neighbors must be the message too.
  const inBlock = (row: string | undefined) => !!row?.trim() && !/^─{3,}$/.test(row.trim());
  let first = active, last = active;
  while (inBlock(rows[first - 1])) first--;
  while (inBlock(rows[last + 1])) last++;
  return rows.slice(first, last + 1).some((row, index) => codexStartupChoice(row)
    && !message.includes((first + index === active ? row.trim().slice(1) : row).replace(/\s/g, "")));
}

// A Codex menu replaces the editor and ends with its keys, such as "enter select · esc back".
// Enter there picks the marked row: in the update menu, it installs a new version.
// The editor stays below a banner, and questions ("enter to confirm or esc to cancel") are refused elsewhere.
function codexSelectionMenu(rows: readonly string[] = [], cols = Infinity): boolean {
  const shown = rows.map(row => row.trim()).filter(Boolean);
  // The model picker can wrap "enter default · s session · esc back" onto three rows.
  const endings = [shown.slice(-1), shown.slice(-2)];
  if (cols > 0 && cols < 40 && shown.length >= 3) {
    const wrapped = shown.slice(-3);
    // Do not pull a complete hint above two lines of output into the match.
    if (wrapped.slice(1).some(row => /\besc\b/i.test(row))
      && !wrapped.some(row => codexStartupChoice(row) || /type to continue$/i.test(row))) endings.push(wrapped);
  }
  return endings.some(end => {
    const keys = end.join(" ");
    return keys.includes("·") && /\benter\b/i.test(keys) && /\besc\b/i.test(keys)
      && !/type to continue$/i.test(keys) && !end.some(row => /^[›»│]/.test(row) || codexFooter(row));
  });
}

// "Shell mode" follows the keys on the left ("esc to interrupt") and can be followed by other modes.
const CODEX_SHELL_HINT = /(?:^\s*|\s{2,}|\s[·|]\s+|\bto (?:queue(?: message)?|interrupt)\s+)Shell mode(?:\s+[·|]\s.*)?$/;

function codexBodyRefusal(
  rows: readonly string[] | undefined, sessionId: string,
): "limit_menu" | "question_open" | "terminal_draft" | undefined {
  if (!rows) return;
  if (codexSelectionMenu(rows, terminalSizeCache.get(sessionId)?.cols)) return "limit_menu";
  if (opensCodexQuestion(rows)) return "question_open";

  // In shell mode the text would run as a command. The hints take one or two rows, and the mode is in the first.
  const shown = rows.filter(row => row.trim());
  const last = shown[shown.length - 1] ?? "";
  let at = shown.length - (CODEX_SHELL_HINT.test(last) ? 1 : 2);
  if (at < 0 || codexPromptRow(last) || !CODEX_SHELL_HINT.test(shown[at])) return;
  // The editor is above: the bang, then wrapped rows two spaces in. The status line and the rule can come between.
  while (--at >= 0 && !shown[at].trimStart().startsWith("!")) {
    if (!/^(?: {2}|\s*─{3,}\s*$)/.test(shown[at])) return;
  }
  return "terminal_draft";
}

function codexWaitingForStartup(line: string): boolean {
  // A resumed conversation shows an empty editor before its history has loaded.
  return /^(?:Waiting for startup|Resuming session)\b/i.test(line.trimStart());
}

function codexLoading(line: string): boolean {
  const row = line.trim();
  return codexWaitingForStartup(row) || (!codexPromptRow(row) && !/^[❯>]/.test(row)
    && /^[\s\p{P}\p{S}]*loading(?:[\s\p{P}\p{S}]*\d+(?:\.\d+)?\s*(?:s|秒))?[\s\p{P}\p{S}]*$/iu.test(row));
}

function codexInputReady(rows: readonly string[] = []): boolean {
  // The launcher, scrollback and choice menus can all precede the editor.
  // Even the editor placeholder appears while Codex still says "loading".
  let bottom = rows.length - 1;
  while (bottom > 0 && !/^─{3,}$/.test(rows[bottom].trim())) bottom--;
  if (bottom < 1 || rows.slice(bottom + 1).some(row => codexInputLine(row) || /^\s*[❯>](?:\s|$)/.test(row))) return false;
  const line = rows[bottom - 1].trim();
  return codexInputLine(line) && !codexStartupChoice(line)
    && !rows.slice(Math.max(0, bottom - 5)).some(codexLoading);
}

// A prompt in scrollback is not an editor. Only known footer rows may
// follow an unruled, empty prompt, and the whole view must have settled.
function codexFooter(row: string): boolean {
  return /^(?:\? for shortcuts\b.*|← for agents\b.*|Context \d+% used · .*|\d+% context left\b.*|tab to queue\b.*|gpt-[\w.-]+\s+[^·]+·\s+.+|⚠ \d+ warnings? · .*)$/i.test(row.trim());
}

// A Claude Code notice takes the place of the editor. Typed text goes nowhere, and Enter only closes it.
function claudeNotice(rows: readonly string[]): boolean {
  const end = rows.map(row => row.trim()).filter(Boolean).slice(-3).join(" ");
  return /(?:^|\s)enter to continue · esc to cancel$/i.test(end);
}

// It says this last when the folder is not trusted. Typed text would wait for the shell.
function claudeEnds(rows: readonly string[]): boolean {
  return !findComposer(rows) && /^\s*Claude Code didn't start because\b/.test(rows[finishedRows(rows) - 1] ?? "");
}

function borderlessCodexTail(rows: readonly string[]): string | undefined {
  let last = rows.length - 1;
  while (last >= 0 && (!rows[last].trim() || codexFooter(rows[last]))) last--;
  if (last < 0 || rows.slice(Math.max(0, last - 4)).some(codexLoading)) return;
  // A menu can end with instructions. Numbered lists above the current prompt are history.
  for (let i = last; i >= 0; i--) {
    const line = rows[i].trim();
    if (codexStartupChoice(line) || /^(?:Press )?Enter to (?:select|confirm)\b/i.test(line)) return;
    if (!line || codexInputLine(line) || codexFooter(line)) break;
  }
  return rows[last];
}

function borderlessCodexPrompt(rows: readonly string[] = []): string | undefined {
  const line = borderlessCodexTail(rows);
  if (line && codexInputLine(line)) return line;
}

// The same editor when its text wraps. In the history a blank row ends a message.
function borderlessCodexEditor(rows: readonly string[]): boolean {
  const tail = borderlessCodexTail(rows);
  let row = tail === undefined ? -1 : rows.lastIndexOf(tail);
  while (row >= 0 && rows[row].trim() && !codexInputLine(rows[row])) row--;
  return row >= 0 && !!rows[row].trim();
}

function borderlessCodexReady(rows: readonly string[] | undefined, sessionId: string): boolean {
  const prompt = borderlessCodexPrompt(rows);
  return prompt !== undefined && emptyCodexEditor([prompt], sessionId);
}

function monitoredAgent(kind: string | null | undefined): kind is AgentSessionKind {
  return kind === "codex" || kind === "claude" || kind === "claude-codex" || kind === "grok";
}

function sameAgentKind(kind: AgentSessionKind, observed?: string | null): boolean {
  return observed === kind || (kind === "claude-codex" && observed === "claude");
}

// A launch request and the last conversation can both outlive the CLI.
export function isPaneAgentRunning(sessionId: string, kind: AgentSessionKind,
  guard?: Pick<MessageSendGuard, "sessionId" | "foreground" | "foregroundStartedAt">): boolean {
  const live = delegationMetadataStore.getState().volatileMetadata[sessionId];
  if (guard?.foreground === null || (guard?.foreground && !sameAgentKind(kind, guard.foreground[0]))) return false;
  if (live?.liveAgentKind) return live.ptyAlive !== false && sameAgentKind(kind, live.liveAgentKind);
  // A new PTY can be absent even from the initial metadata snapshot.
  // The native writer checks its epoch and process again on every write.
  return !!guard && guard.sessionId === sessionId && !!guard.foreground && !!guard.foregroundStartedAt;
}

// A first prompt can precede the conversation ID. Remember just the live PTY and process.
const codexEditors = new Map<string, { epoch: number; pid: number; birth: number; conversation: string | null }>();

function sawCodexEditor(guard: MessageSendGuard, rows?: string[]): boolean {
  const { sessionId, sessionEpoch, foreground, foregroundStartedAt, agentSessionId } = guard;
  if (foreground?.[0] !== "codex" || !foregroundStartedAt) return false;
  const seen = codexEditors.get(sessionId);
  if (seen && seen.epoch === sessionEpoch && seen.pid === foreground[1] && seen.birth === foregroundStartedAt
    && (!seen.conversation || seen.conversation === agentSessionId)) {
    seen.conversation ??= agentSessionId;
    return true;
  }
  if (!rows || (!codexInputReady(rows) && !borderlessCodexPrompt(rows))) return false;
  if (codexEditors.size >= 128 && !seen) codexEditors.delete(codexEditors.keys().next().value!);
  codexEditors.set(sessionId, { epoch: sessionEpoch, pid: foreground[1], birth: foregroundStartedAt, conversation: agentSessionId });
  return true;
}

const startupWaiters = new Map<string, number>();

export async function waitForPaneAgent(
  sessionId: string, kind: AgentSessionKind,
  { preferHeadless = false, validateTarget = () => {}, expiresAt, requestedAt = Date.now(), checkEditor = kind === "codex", guard }: {
    preferHeadless?: boolean; validateTarget?: () => void; expiresAt?: number; requestedAt?: number; checkEditor?: boolean;
    guard?: MessageSendGuard;
  } = {},
): Promise<{ snapshot?: PaneSnapshot; waited: boolean; observed?: MessageSendGuard; refusal?: string } | null> {
  const limit = checkEditor ? CODEX_STARTUP_TIMEOUT_MS : AGENT_STARTUP_LIMIT_MS;
  const deadline = Math.min(requestedAt + limit, expiresAt ?? Infinity);
  if (Date.now() >= deadline) return null;
  let observed = guard;
  let probeAt = Date.now() + 500;
  const running = () => isPaneAgentRunning(sessionId, kind) || isPaneAgentRunning(sessionId, kind, observed);
  // A CLI can ask about the folder before it shows an editor, and typed text could answer that. The monitor
  // may list it before either is on the screen. Codex waits for its editor on its own.
  const starting = () => {
    const age = Date.now() - ((observed ?? guard)?.foregroundStartedAt ?? 0);
    return !!guard && kind !== "codex" && age >= 0 && age < AGENT_STARTUP_LIMIT_MS;
  };
  const shown = async () => {
    const { rows } = await readPaneSnapshot(sessionId, preferHeadless);
    return !!rows && (!!findComposer(rows)?.ready || claudeInput(rows) !== undefined || claudeNotice(rows)
      || claudeEnds(rows) || !!promptRefusal(rows, kind, "startup"));
  };
  validateTarget();
  const checkPrompt = (rows?: string[]) => {
    if (kind !== "codex" || !guard || !rows) return;
    sawCodexEditor(observed ?? guard, rows);
    return codexBodyRefusal(rows, sessionId);
  };
  let snapshot = checkEditor && running() ? await readPaneSnapshot(sessionId, preferHeadless) : undefined;
  const refusal = checkPrompt(snapshot?.rows);
  if (refusal) return { waited: false, refusal };
  if (running() && (!checkEditor || codexInputReady(snapshot?.rows))) {
    if (!starting()) return { snapshot, waited: false };
    if (await shown()) return { waited: true, observed };
  }

  const { useToastStore } = await import("../../stores/toastStore");
  const toast = useToastStore.getState();
  const notice = expiresAt === undefined && !(kind === "codex" && guard && sawCodexEditor(guard))
    ? toast.pushToast(`${AGENT_DISPLAY_NAMES[kind]} の起動を待っています。`, "info", undefined, undefined, limit)
    : undefined;
  if (notice) startupWaiters.set(notice, (startupWaiters.get(notice) ?? 0) + 1);
  // A live conversation can be restored before the first keystroke on this PTY.
  const established = expiresAt !== undefined && kind === "codex" && !!guard?.agentSessionId
    && (!!guard.inputRevision || !!guard.source) && isPaneAgentRunning(sessionId, kind, guard);
  let stableSince = Date.now();
  let goneSince: number | undefined;
  try {
    while (true) {
      validateTarget();
      await waitForSendConfirmationPoll(Math.min(100, Math.max(0, deadline - Date.now())));
      if (Date.now() >= (expiresAt ?? Infinity)) return null;
      validateTarget();
      // The monitor can sleep longer than a peer's entire startup budget.
      if ((!running() || starting()) && Date.now() >= probeAt && Date.now() < deadline) {
        const probe = await withTerminalDeadline(preparePaneMessage(sessionId, true, false, true),
          "prepare_pane_message", Math.min(TERMINAL_IPC_TIMEOUT_MS, deadline - Date.now()));
        validateTarget();
        if (Date.now() >= deadline || (guard && probe.guard && guard.sessionEpoch !== probe.guard.sessionEpoch)) return null;
        if (guard && kind !== "codex" && probe.reason === "pending_prompt") return { waited: true, observed };
        observed = probe.guard ?? undefined;
        probeAt = Date.now() + 500;
      }
      if (!running()) {
        const now = Date.now();
        goneSince = exitedCli(sessionId) ? goneSince ?? now : undefined;
        if (now >= Math.min(deadline, (goneSince ?? Infinity) + AGENT_GONE_MS)) return null;
        snapshot = undefined;
        continue;
      }
      if (!checkEditor) {
        if (!starting() || await shown()) return { waited: true, observed };
        if (Date.now() >= deadline) return null;
        continue;
      }
      const current = await readPaneSnapshot(sessionId, preferHeadless);
      const now = Date.now();
      if (!running() || now >= (expiresAt ?? Infinity)) return null;
      const issue = checkPrompt(current.rows);
      if (issue) return { waited: true, refusal: issue };
      if (codexInputReady(current.rows)) return { snapshot: current, waited: true, observed };
      // A running turn may redraw only once a second and show no activity indicator.
      if (current.text !== snapshot?.text) stableSince = now;
      snapshot = current;
      if (now - stableSince >= CODEX_STARTUP_STABLE_MS) {
        const rows = current.rows ?? [];
        // A first send still needs an editor until the local startup limit.
        if (borderlessCodexReady(rows, sessionId) || ((established || now >= deadline) && borderlessCodexTail(rows))) {
          return { snapshot: current, waited: true, observed };
        }
      }
      if (now >= deadline) return null;
    }
  } finally {
    if (notice) {
      const remaining = startupWaiters.get(notice)! - 1;
      if (remaining) startupWaiters.set(notice, remaining);
      else {
        startupWaiters.delete(notice);
        toast.dismissToast(notice);
      }
    }
  }
}

// The monitor lists a CLI seconds after it starts where another one has ended.
async function nextPaneAgent(sessionId: string, ended: AgentSessionKind): Promise<AgentSessionKind | undefined> {
  const { guard, reason } = await preparePaneMessage(sessionId, true, false, true);
  if (reason === "pending_prompt") return ended;
  const found = guard?.foreground?.[0];
  return !monitoredAgent(found) ? undefined : sameAgentKind(ended, found) ? ended : found;
}

async function codexImageParts(text: string) {
  const paste = text.startsWith("\x1b[200~") && text.endsWith("\x1b[201~") ? text.slice(6, -6) : text;
  const lines = paste.replace(/\r\n?|\n/g, CODEX_LINE_BREAK).split(CODEX_LINE_BREAK);
  let end = lines.length;
  while (end && IMAGE_PATH_LINE.test(lines[end - 1])) end--;
  if (end === lines.length) return undefined;
  // A requested output path can be the last line of the caption. Only
  // explicit attachments and complete, existing file names start a paste.
  const candidates = lines.slice(end).filter(path => !isAttachedImagePath(path));
  if (candidates.length) {
    const links = await withTerminalDeadline(resolveLocalPathLinks(candidates), "resolve_local_path_links");
    const files = new Set(candidates.filter((path, i) => links[i]?.existingPrefix === path && !links[i]?.isDir));
    for (let i = lines.length - 1; i >= end; i--) {
      if (!isAttachedImagePath(lines[i]) && !files.has(lines[i])) { end = i + 1; break; }
    }
  }
  return { body: lines.slice(0, end).join(CODEX_LINE_BREAK), paths: lines.slice(end) };
}

function codexEditorWidth(rows: string[], text: string, sessionId?: string): number | undefined {
  const rule = [...rows].reverse().find(row => /^─{8,}$/.test(row.trim()));
  if (rule) return rule.trimEnd().length;
  const cols = sessionId ? terminalSizeCache.get(sessionId)?.cols : undefined;
  // A wrapped draft can start with the same words but exceeds the width of a single hint.
  return cols && text.length + 2 <= cols ? cols : undefined;
}

export function emptyCodexEditor(rows?: string[], sessionId?: string): boolean {
  if (!rows?.some(codexPromptRow)) return false;
  const shown = codexPrompt(rows).trim();
  return !shown || shown === "Ask Codex" || isCodexPlaceholder(shown, codexEditorWidth(rows, shown, sessionId));
}

/** Something reached the editor after the last Enter and was not erased. */
function unsentInput({ inputRevision, lastEnterRevision, clearedInputRevision }: CodexDraftGuard): boolean {
  return inputRevision == null || (inputRevision > 0 && lastEnterRevision !== inputRevision && clearedInputRevision !== inputRevision);
}

// Proof that nothing waits in the editor. A marker alone can also be a row that is still being drawn.
function codexEditorEmpty(rows: string[] | undefined, sessionId: string): boolean {
  if (!rows || !emptyCodexEditor(rows, sessionId)) return false;
  const end = rows.filter(row => row.trim()).pop() ?? "";
  return !!codexPrompt(rows).trim() || codexFooter(end) || /^─{3,}$/.test(end.trim());
}

function codexDraftVisible(rows: string[] | undefined, guard: CodexDraftGuard, terminalDraft?: InputLineDraft): boolean {
  if (!rows?.some(codexPromptRow)) return false;
  const prompt = codexPrompt(rows).trim();
  const squash = (text: string) => text.replace(/\s/g, "");
  const matches = (draft: InputLineDraft) => draft.clean && !!draft.text.trim() && squash(draft.text) === squash(prompt);
  if (isClippedCodexPlaceholder(prompt, codexEditorWidth(rows, prompt, guard.sessionId))
    && (codexDraftConflict(guard, true) || (terminalDraft && matches(terminalDraft)))) return true;
  // An untouched editor can show other suggestions. A lone prompt above a
  // rule can be the previous turn during a redraw.
  if (!guard.inputRevision || emptyCodexEditor(rows, guard.sessionId)) return false;
  const framed = wrappedPrompt(rows, "›", false);
  if (framed) return !!framed.input && framed.footer.every(row => !row.trim() || codexFooter(row));
  const end = rows.filter(row => row.trim()).pop()?.trim() ?? "";
  if (!codexFooter(end)) return false;
  // Codex offers to queue only what its editor holds. A menu takes the place of
  // the footer, so a numbered row above it was typed as well.
  const last = [...rows].reverse().find(codexPromptRow);
  if (/^tab to queue\b/i.test(end) || borderlessCodexPrompt(rows) || codexStartupChoice(last ?? "")) return true;
  // The previous turn can look like a wrapped draft during a redraw. Compare it with what was typed here.
  return (!!terminalDraft && matches(terminalDraft)) || matches(sessionDraft(guard.sessionId));
}

async function readCodexImageSnapshot(sessionId: string, preferHeadless: boolean, deadline: number): Promise<PaneSnapshot> {
  let snapshot = await readPaneSnapshot(sessionId, preferHeadless, deadline);
  while (!snapshot.rows && Date.now() + SEND_CONFIRM_POLL_MS < deadline) {
    await waitForSendConfirmationPoll();
    snapshot = await readPaneSnapshot(sessionId, preferHeadless, deadline);
  }
  return snapshot;
}

function sameCodexImagePrompt(previous: string, prompt: string, clipped: boolean): boolean {
  if (!clipped) return previous === prompt;
  // Wrapping a new marker can push the start out of view. Require a caption
  // suffix as well as the earlier markers, never just a row of image numbers.
  const tail = prompt.replace(/\s/g, "");
  return tail.replace(/(?:\[Image#\d+\])+$/, "").length >= 20 && previous.replace(/\s/g, "").endsWith(tail);
}

// Only the active prompt counts. A path, scrollback or a repeated number
// cannot acknowledge the next file.
export function codexImageAttached(previous: string, prompt: string, clipped = false): boolean {
  const prior = previous.replace(/\s/g, "");
  const shown = prompt.replace(/\s/g, "");
  const added = /\[Image#\d+\]$/.exec(shown);
  return !!added && !prior.includes(added[0]) && sameCodexImagePrompt(prior, shown.slice(0, added.index), clipped);
}

async function waitForCodexPart(
  guard: Pick<MessageSendGuard, "sessionId" | "inputRevision" | "foreground" | "foregroundStartedAt">,
  preferHeadless: boolean, deadline: number, quietMs: number,
  matches: (prompt: string, clipped: boolean) => boolean, progressLimit = deadline,
): Promise<{ prompt: string; deadline: number } | { interrupted: boolean }> {
  let last: string | undefined;
  let since: number | undefined;
  while (Date.now() < deadline) {
    const { rows } = await readPaneSnapshot(guard.sessionId, preferHeadless, deadline);
    const now = Date.now();
    if (now >= deadline || !isPaneAgentRunning(guard.sessionId, "codex", guard)) break;
    const prompt = codexPrompt(rows);
    // A busy terminal can still be drawing a path at the original deadline.
    if (prompt && prompt !== last && progressLimit > deadline) {
      deadline = Math.min(progressLimit, now + IMAGE_PASTE_TIMEOUT_MS);
    }
    const clipped = !rows?.some(codexPromptRow);
    if (prompt && matches(prompt, clipped)) {
      if (prompt !== last || since === undefined) since = now;
      if (now - since >= quietMs) return { prompt, deadline };
    } else {
      since = undefined;
      // Detect typing while an image is still loading. Only the native write
      // lock can rule out a keystroke between this observation and the write.
      if (prompt !== last) {
        const input = await withTerminalDeadline(getSessionInputRevision(guard.sessionId),
          "get_session_input_revision", Math.min(SEND_SNAPSHOT_TIMEOUT_MS, deadline - now)).catch(() => undefined);
        if (input !== undefined && input > guard.inputRevision + 1) return { interrupted: true };
      }
    }
    last = prompt;
    await waitForSendConfirmationPoll(Math.max(0, Math.min(SEND_CONFIRM_POLL_MS, deadline - Date.now())));
  }
  return { interrupted: false };
}

function codexSubmitDelay(text: string): number {
  // One typed line break can arrive as CRLF or a Shift+Enter report.
  const chars = Array.from(text.split(CODEX_LINE_BREAK).join("\n").replace(/\r\n/g, "\n")).length;
  const estimate = chars * CODEX_MS_PER_CHAR;
  if (chars < CODEX_LONG_PASTE) return Math.max(CODEX_PROMPT_QUIET_MS, estimate);
  // Bound the fallback when a background terminal has no readable prompt.
  return Math.min(CODEX_PASTE_MAX_MS, Math.max(CODEX_PASTE_FALLBACK_MS, estimate));
}

function codexPrompt(rows: readonly string[] = [], shell = false): string {
  // A tall composer can push the prompt marker out of the last 24 rows.
  // Read up to the bottom rule, even if the pasted text contains another rule.
  let end = rows.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i].trim();
    // In shell mode the ! replaces the prompt marker, but is part of our input.
    const editor = codexPromptRow(row);
    if (editor || (shell && row.startsWith("! "))) {
      const first = editor ? row.slice(1).trimStart() : row;
      if (end === rows.length) {
        while (end > i + 1 && (!rows[end - 1].trim() || codexFooter(rows[end - 1]))) end--;
      }
      return first + rows.slice(i + 1, end).map(s => s.trim()).join("");
    }
    if (end === rows.length && /^─{3,}$/.test(row)) end = i;
  }
  return end < rows.length ? rows.slice(0, end).join("") : "";
}

function codexPromptLength(prompt: string): number {
  // A single write can turn into several markers separated by literal text.
  let pasted = 0;
  const literal = prompt.replace(/\[Pasted\s*Content\s*(\d+)\s*chars\]/g, (_, count) => {
    pasted += Number(count);
    return "";
  });
  return pasted + Array.from(literal).length;
}

function codexPromptMatcher(text: string): (prompt: string) => boolean {
  const lines = text.split(CODEX_LINE_BREAK);
  const body = lines.join("\n");
  const chars = Array.from(body);
  const compact = body.replace(/\s/g, "");
  // A repeated final phrase may only become unique at the line number.
  const tailChars = Array.from(compact).slice(-160);
  let suffix = tailChars.slice(-40).join("");
  for (const width of [80, 160]) {
    if (compact.indexOf(suffix) === compact.length - suffix.length) break;
    suffix = tailChars.slice(-width).join("");
  }
  // An earlier occurrence can be stationary while Codex processes the rest.
  const unique = suffix.length >= 20 && compact.indexOf(suffix) === compact.length - suffix.length;
  const literalMarker = /\[PastedContent\d+chars\]/.test(compact);
  return prompt => {
    const shown = prompt.replace(/\s/g, "");
    if (/\[PastedContent\d+chars\]/.test(shown)) {
      if (!literalMarker && codexPromptLength(prompt) === chars.length) return true;
      // A literal prefix may have lost newlines and indentation in the snapshot.
      // Count back from the end and require the entire visible prefix to agree.
      const tail = /(?:\[PastedContent\d+chars\])+$/.exec(shown);
      if (tail) {
        const split = chars.length - codexPromptLength(tail[0]);
        return !literalMarker && split > 0 && tail.index > 0
          && chars.slice(0, split).join("").replace(/\s/g, "") === shown.slice(0, tail.index);
      }
    }
    return (!!compact && shown === compact) || (unique && shown.endsWith(suffix));
  };
}

type CodexSubmitTiming = { writtenAt: number; submitAfter: number; long: boolean };

async function waitForCodexSubmit(
  sessionId: string, text: string, { writtenAt, submitAfter, long }: CodexSubmitTiming, before: string,
  preferHeadless: boolean, expiresAt?: number,
): Promise<void> {
  const hardLimit = writtenAt + CODEX_PASTE_MAX_MS;
  let limit = submitAfter;
  const matches = long ? codexPromptMatcher(text) : undefined;
  const body = long ? text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "") : "";
  let last = before;
  let changedAt = performance.now();
  while (true) {
    const remaining = Math.min(limit - performance.now(), (expiresAt ?? Infinity) - Date.now());
    if (remaining <= 0) return;
    await waitForSendConfirmationPoll(Math.ceil(matches ? Math.min(100, remaining) : remaining));
    if (!matches || performance.now() >= hardLimit || Date.now() >= (expiresAt ?? Infinity)) return;
    const current = codexPrompt((await readPaneSnapshot(sessionId, preferHeadless)).rows);
    if (current !== last) {
      last = current;
      changedAt = performance.now();
      // A busy ConPTY can still be drawing earlier lines at the size estimate.
      // Give a progressing paste time to settle without moving a peer deadline.
      if (current && current !== before) {
        const shown = current.replace(/\s/g, "");
        limit = shown && body.startsWith(shown) ? hardLimit
          : Math.min(hardLimit, Math.max(limit, changedAt + SEND_TEXT_SETTLE_TIMEOUT_MS));
      }
    } else if (current && current !== before) {
      const quiet = performance.now() - changedAt;
      if (quiet >= CODEX_PROMPT_QUIET_MS && matches(current)) return;
      // A message that ends in a repeated passage has no unique ending to match. A scrolled
      // editor that rests on that ending after the estimated paste time has all of it.
      const shown = current.replace(/\s/g, "");
      if (quiet >= SEND_TEXT_SETTLE_TIMEOUT_MS && performance.now() >= submitAfter && shown.length >= 20
        && !body.startsWith(shown) && body.endsWith(shown.slice(-40))) return;
    }
  }
}

const CODEX_REMAINING_MESSAGE = "文が Codex の入力欄に残っていて、まだ送られていません。端末を開き、文を確かめてから Enter を押してください。";
const SEND_UNCONFIRMED_MESSAGE = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
const SEND_QUEUED_MESSAGE = "順番待ちに入りました。今の返事が終わると送られます。";
const CODEX_REMAINING_AFTER_MS = 3_000;
const SEND_FOLLOW_UP_MS = 30_000;

interface DeliveryCheck {
  tabId?: string;
  guard: MessageSendGuard;
  text: string;
  submittedAt: number;
  claudeBody?: boolean;
  monitorAt?: number;
  codex?: { before: string; sawText: boolean; preferHeadless: boolean; attachedPrompt?: string; requireEmptyPrompt?: boolean };
  // The last successful read found the text waiting in the agent's queue.
  queued?: boolean;
}

function codexEcho(sessionId: string, text: string, before: string, attachedPrompt?: string) {
  const matches = codexPromptMatcher(text);
  const body = text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "");
  const shell = text.startsWith("!");
  return (rows?: string[]) => {
    const prompt = codexPrompt(rows, shell);
    const shown = prompt.replace(/\s/g, "");
    // The clipped fallback in codexPrompt is useful for timing a paste,
    // but a transcript line above a rule does not establish a visible input.
    if (!rows?.some(row => codexPromptRow(row) || (shell && row.trimStart().startsWith("! ")))) return "unavailable";
    if (attachedPrompt !== undefined) {
      if (prompt === attachedPrompt) return "present";
      return emptyCodexEditor(rows, sessionId) || prompt === before ? "clear" : "unavailable";
    }
    if (prompt !== before && body && (shown === body || matches(prompt))) return "present";
    if (/^\d+[.)]\s/.test(prompt) || (shown && prompt !== before
      && (body.startsWith(shown) || (body && shown.includes(body))))) return "unavailable";
    return "clear";
  };
}

// A PTY write can finish well before Codex consumes the burst. Only time a
// quiet interval on the editor itself, including across a change of view.
async function codexEchoBeforeEnter(
  sessionId: string, text: string, before: string, preferHeadless: boolean,
  { writtenAt, submitAfter, long }: CodexSubmitTiming, watchPrompt: boolean, expiresAt?: number,
): Promise<boolean> {
  const echo = codexEcho(sessionId, text, before);
  const body = text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "");
  const chars = Array.from(body);
  const hardLimit = writtenAt + CODEX_PASTE_MAX_MS;
  let limit = writtenAt + CODEX_PASTE_FALLBACK_MS;
  let previous: string | undefined;
  let changedAt = 0;
  let completeAt: number | undefined;
  const matches = codexPromptMatcher(text);
  while (true) {
    const { rows } = await readPaneSnapshot(sessionId, preferHeadless);
    const prompt = codexPrompt(rows, text.startsWith("!"));
    const marker = rows?.some(codexPromptRow);
    // A tall editor can push the leading marker out of the snapshot. Its
    // unique end can time Enter, but cannot prove delivery afterwards.
    const present = echo(rows) === "present" || (!!prompt && prompt !== before
      && rows?.length === SEND_CONFIRM_LINES && !marker && matches(prompt));
    if (long) return present;
    if (!watchPrompt && !marker && !present) return false;
    watchPrompt = true;
    const now = performance.now();
    const changed = prompt !== previous;
    if (changed) {
      previous = prompt;
      changedAt = now;
      completeAt = undefined;
    }
    if (present) {
      completeAt ??= now;
      if (now >= submitAfter && now - completeAt >= CODEX_PROMPT_QUIET_MS) return true;
      limit = Math.min(hardLimit, Math.max(limit, completeAt + CODEX_PROMPT_QUIET_MS));
    } else {
      completeAt = undefined;
      const shown = prompt.replace(/\s/g, "");
      // A visible prefix rules out the unreadable-screen fallback. On a
      // loaded ConPTY even a single glyph can take more than two seconds.
      if (shown && changed && prompt !== before && body.startsWith(shown)) limit = hardLimit;
      // A joined emoji can lose glyphs in ConPTY. Require both ends and a
      // quiet prompt. This approximation is never evidence of delivery.
      if (marker && shown && chars.length && prompt !== before && !body.startsWith(shown)
        && now - Math.max(changedAt, submitAfter) >= CODEX_PROMPT_QUIET_MS
        && shown.startsWith(chars[0]) && shown.endsWith(chars[chars.length - 1])
        && Array.from(shown).length >= chars.length * 0.8) return false;
    }
    const remaining = Math.min(limit - now, (expiresAt ?? Infinity) - Date.now());
    if (remaining <= 0) return present;
    await waitForSendConfirmationPoll(Math.min(SEND_CONFIRM_POLL_MS, Math.ceil(remaining)));
  }
}

// Keep notification suppression separate from delivery evidence. A later
// receipt only retires earlier UI checks, never an in-flight send or a draft.
type DeliveryReceipt = Pick<MessageSendGuard,
  "sessionId" | "sessionEpoch" | "inputRevision" | "foreground" | "foregroundStartedAt" | typeof MESSAGE_IDENTITY[number]> & { tabId: string };
const pendingDeliveryChecks = new Set<(receipt: DeliveryReceipt) => void>();

// A peer can confirm on the terminal's window while the initiating window
// is still waiting. Only send the ordering and identity fields, not the text or source.
function openDeliveryChannel(): BroadcastChannel | undefined {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  try { return new BroadcastChannel("mycmux-pane-delivery"); }
  catch { return; }
}

// Neither a stalled verification IPC nor an unreadable terminal may hold
// the next write past the synchronous deadline. Keep just one read of each kind in flight.
function checkDelivery(
  check: DeliveryCheck, deadline: number, validateTarget?: () => void, stopOnQueue = false,
): Promise<string | null | undefined> {
  const { guard, text, codex } = check;
  // Claude, claude-codex and Grok have no reliable prompt reader. Only use their transcript.
  const echo = codex && codexEcho(guard.sessionId, text, codex.before, codex.attachedPrompt);
  const background = !validateTarget;
  const receiptDeadline = deadline;
  return new Promise(resolve => {
    let finished = false;
    let reading = false;
    let verifying: Promise<void> | undefined;
    let warnAt = check.submittedAt + CODEX_REMAINING_AFTER_MS;
    let retried = false;
    let extraEnters = 0;
    let timer: ReturnType<typeof setTimeout>;
    const onReceipt = (later: DeliveryReceipt) => {
      if (later?.tabId === check.tabId && later.sessionId === guard.sessionId
        && later.sessionEpoch === guard.sessionEpoch && Number.isSafeInteger(later.inputRevision)
        && later.inputRevision >= guard.inputRevision + 2 && sameForeground(guard, later)
        && MESSAGE_IDENTITY.every(key => guard[key] == null || guard[key] === later[key])) finish(undefined);
    };
    const channel = check.tabId && background ? openDeliveryChannel() : undefined;
    if (background && check.tabId) {
      pendingDeliveryChecks.add(onReceipt);
      if (channel) channel.onmessage = event => onReceipt(event.data);
    }
    // null is a receipt for this message. undefined just stops its reminder.
    const finish = (message: string | null | undefined) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(timeout);
      pendingDeliveryChecks.delete(onReceipt);
      if (message === null && check.tabId) {
        const { sessionId, sessionEpoch, inputRevision, agentKind, agentSessionId, agentPid, agentStartedAt,
          foreground, foregroundStartedAt } = guard;
        const receipt = { tabId: check.tabId, sessionId, sessionEpoch, inputRevision,
          agentKind, agentSessionId, agentPid, agentStartedAt, foreground, foregroundStartedAt };
        for (const notify of pendingDeliveryChecks) notify(receipt);
        const sender = channel ?? openDeliveryChannel();
        try { sender?.postMessage(receipt); } catch { /* Local checks have already received it. */ }
        sender?.close();
      } else channel?.close();
      resolve(message);
    };
    const valid = () => {
      if (finished) return false;
      try { validateTarget?.(); return true; }
      catch { finish(SEND_UNCONFIRMED_MESSAGE); return false; }
    };
    const readRows = async () => {
      // The tab can leave the screen after the send, and its terminal then
      // stops following the output. Choose the reader again for every read.
      const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
      const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
      return readPaneSnapshot(guard.sessionId, !!codex?.preferHeadless
        || (background && peerPaneNeedsHeadlessRead(guard.sessionId, workspaces, activeWorkspaceId)));
    };
    // A loaded Codex can drop the Enter that follows a burst and keep the whole
    // message in its editor. The guard still proves that nothing else was typed
    // and no question is open. On an editor that did empty, Enter does nothing.
    const pressEnterAgain = (current: MessageSendGuard) => serializePaneSend(guard.sessionId, async () => {
      const { rows } = await readRows();
      if (!valid() || !echo || echo(rows) !== "present" || codexMenuSelected(rows, text)) return false;
      if (codex?.requireEmptyPrompt && promptRefusal(rows ?? [], "codex", "list", text, current)) return false;
      if (!isPaneAgentRunning(guard.sessionId, "codex", current)) return false;
      const result = await writePaneMessage({ ...current, inputRevision: guard.inputRevision + 1 }, "\r", true);
      return result.sent;
    });
    const sample = codex && echo && (async () => {
      // Only a fresh snapshot taken at least three seconds after Enter can establish retention.
      const canWarn = Date.now() >= warnAt;
      const { rows } = await readRows();
      if (!valid()) return;
      // Codex has accepted Enter and will submit by itself. Its footer
      // briefly disappears during redraws, before the queued text clears.
      if (rows?.some(codexWaitingForStartup)) {
        // It took this Enter. A text that stays was canceled, not dropped.
        retried = true;
        warnAt = Date.now() + CODEX_REMAINING_AFTER_MS;
        if (background) deadline = Math.min(check.submittedAt + 90_000, Math.max(deadline, warnAt + 500));
        return;
      }
      const state = echo(rows);
      if (state === "unavailable" || (state === "clear" ? !codex.sawText : !canWarn)) return;
      let current: Awaited<ReturnType<typeof preparePaneMessage>> | undefined;
      if (background || guard.foreground) {
        // Even the first clear screen can already belong to a different process.
        current = await preparePaneMessage(guard.sessionId, true, false, true);
        // Give the concurrent receipt a chance to disprove a stale echo.
        if (state === "present" && verifying && !finished) {
          await Promise.race([verifying, waitForSendConfirmationPoll(SEND_SNAPSHOT_TIMEOUT_MS)]);
        }
        if (!valid() || !current.guard || !sameCodexDeliveryTarget(guard, current.guard)
          || current.guard.inputRevision !== guard.inputRevision + 2 + extraEnters) return;
      }
      if (state === "clear") return finish(null);
      if (current?.guard && !retried) {
        retried = true;
        if (await pressEnterAgain(current.guard).catch(() => false)) {
          extraEnters = 1;
          warnAt = Date.now() + CODEX_REMAINING_AFTER_MS;
          deadline = Math.max(deadline, warnAt + 500);
        }
        return;
      }
      finish(CODEX_REMAINING_MESSAGE);
    });
    const schedule = () => {
      // Observe the transition to an empty prompt, then slow down after the retention check.
      const untilWarning = warnAt - Date.now();
      const delay = codex && untilWarning > 0 ? Math.min(200, untilWarning) : 500;
      timer = setTimeout(poll, background ? delay : SEND_CONFIRM_POLL_MS);
    };
    const poll = () => {
      if (Date.now() >= deadline || !valid()) return;
      schedule();
      if (!verifying) {
        verifying = verifyPaneMessage(guard, text).then(evidence => {
          if (finished) return;
          check.queued = !!evidence?.queued;
          if (check.monitorAt !== undefined && evidence?.foregroundObserved) {
            check.monitorAt = undefined;
            deadline = receiptDeadline;
          }
          if (evidence?.confirmed && valid()) finish(null);
          else if (stopOnQueue && check.queued && valid()) finish(SEND_QUEUED_MESSAGE);
          else if (background && check.monitorAt !== undefined) finish(SEND_UNCONFIRMED_MESSAGE);
        }).catch(() => {}).finally(() => { verifying = undefined; });
      }
      if (sample && !reading) {
        reading = true;
        void sample().catch(() => {}).finally(() => { reading = false; });
      }
    };
    // The writer can probe the CLI before the monitor sees it. Recheck outside
    // the send queue, bounding even a stuck IPC without extending the caller's limit.
    if (background && check.monitorAt !== undefined) {
      deadline = Math.min(deadline, check.monitorAt + SEND_SNAPSHOT_TIMEOUT_MS);
      timer = setTimeout(poll, Math.max(0, check.monitorAt - Date.now()));
    } else schedule();
    const expire = () => {
      if (finished) return;
      if (Date.now() < deadline) timeout = setTimeout(expire, deadline - Date.now());
      else finish(check.queued ? SEND_QUEUED_MESSAGE : SEND_UNCONFIRMED_MESSAGE);
    };
    let timeout = setTimeout(expire, Math.max(0, deadline - Date.now()));
  });
}

// A peer returns plain data to the initiating window. Keep the guard inside
// the app and wait for slow Claude hooks only after releasing the send queue.
async function withDeliveryCheck(result: unknown, replyBy?: number): Promise<unknown> {
  if (!result || typeof result !== "object" || !("deliveryCheck" in result)) return result;
  const { deliveryCheck, ...reply } = result;
  const check = deliveryCheck as DeliveryCheck;
  if (replyBy !== undefined && "bytes" in reply) {
    if (check.claudeBody && !check.queued) {
      const deadline = Math.min(replyBy, check.submittedAt + SEND_FOLLOW_UP_MS);
      if (Date.now() < deadline && await checkDelivery(check, deadline, undefined, true) === null) {
        return { sessionId: check.guard.sessionId, bytes: reply.bytes, ok: true, confirmed: true, attempts: 1 };
      }
    }
    if (check.queued) return { ...reply, ...(check.claudeBody && { textWritten: true }),
      queued: true, message: SEND_QUEUED_MESSAGE };
    if (check.claudeBody) return reply;
  }
  return Object.defineProperty(reply, "checkDelivery", {
    value: () => checkDelivery(check, check.submittedAt + SEND_FOLLOW_UP_MS),
  });
}

async function waitForTypedTextToSettle(
  sessionId: string,
  before: PaneSnapshot,
  preferHeadless: boolean,
  imageNames: readonly string[],
  imageDeadline?: number,
): Promise<{ snapshot: string | null; rows?: string[]; settled: boolean; targetMounted: boolean; imageTimeout?: boolean }> {
  const imageCount = imageNames.length;
  if (!imageCount && before.text === null) return { snapshot: null, settled: false, targetMounted: before.targetMounted };

  let last = before.text;
  let targetMounted = before.targetMounted;
  let observedEcho = false;
  let stableSamples = 0;
  let imagesSeen = false;
  let deadline = imageDeadline;
  const polls = imageCount ? Infinity : Math.ceil(SEND_TEXT_SETTLE_TIMEOUT_MS / SEND_CONFIRM_POLL_MS);
  for (let poll = 0; poll < polls; poll += 1) {
    const remaining = (deadline ?? Infinity) - Date.now();
    if (remaining <= 0) break;
    await waitForSendConfirmationPoll(Math.min(SEND_CONFIRM_POLL_MS, remaining));
    if (deadline !== undefined && Date.now() >= deadline) break;
    const current = await readPaneSnapshot(sessionId, preferHeadless, deadline);
    targetMounted = current.targetMounted;
    if (current.text === null) continue;
    if (imageCount) {
      // A motionless "Pasting…" is not an echo. Without a readable baseline
      // none of the visible numbers can be proven to belong to this paste.
      const previous = before.imageIds;
      const fresh = previous && current.imageIds
        ? [...current.imageIds].filter(id => !previous.has(id)).length : 0;
      // A path that cannot be read comes back as typed text, without a number.
      const { compact: earlier } = before, shown = current.compact;
      const typed = earlier !== undefined && shown !== undefined
        ? imageNames.filter(name => !earlier.includes(name) && shown.includes(name)).length : 0;
      if (fresh + typed < imageCount) {
        last = current.text;
        stableSamples = 0;
        continue;
      }
      // Output from a busy turn may never stand still; the images are already in.
      if (!imagesSeen && deadline !== undefined) deadline = Math.min(deadline, Date.now() + SEND_TEXT_SETTLE_TIMEOUT_MS);
      imagesSeen = true;
    }
    if (current.text !== before.text) observedEcho = true;
    stableSamples = observedEcho && current.text === last ? stableSamples + 1 : 0;
    last = current.text;
    if (stableSamples >= 1) return { snapshot: current.text, rows: current.rows, settled: true, targetMounted };
  }
  return { snapshot: last, settled: false, targetMounted, imageTimeout: imageCount > 0 && !imagesSeen };
}

async function waitForPaneToAdvance(
  sessionId: string,
  beforeEnter: string,
  targetMountedAtStart: boolean,
  preferHeadless: boolean,
): Promise<{ outcome: "advanced" | "unchanged" | "unavailable"; targetMounted: boolean }> {
  let readable = false;
  let unavailable = false;
  let targetMounted = targetMountedAtStart;
  const polls = Math.ceil(SEND_ENTER_CONFIRM_TIMEOUT_MS / SEND_CONFIRM_POLL_MS);
  for (let poll = 0; poll < polls; poll += 1) {
    await waitForSendConfirmationPoll();
    const current = await readPaneSnapshot(sessionId, preferHeadless);
    targetMounted = current.targetMounted;
    if (current.text === null) {
      unavailable = true;
      continue;
    }
    readable = true;
    if (current.text !== beforeEnter) return { outcome: "advanced", targetMounted };
  }
  return { outcome: readable && !unavailable ? "unchanged" : "unavailable", targetMounted };
}

function unavailableSendReason(targetMounted: boolean): "target_unmounted" | "verification_unavailable" {
  return targetMounted ? "verification_unavailable" : "target_unmounted";
}

const paneSendTails = new Map<string, Promise<unknown>>();
// A text-only API call can be followed by Enter in another call. Retain its
// native fence, never treat that submit as proof from a changing screen.
const DRAFT_HOLD_MS = 70_000;
const paneMessageDrafts = new Map<string, {
  writtenAt: number;
  refreshIdentity?: boolean;
  attached?: { before: string; prompt: string };
  requireEmptyPrompt?: boolean;
  guard: MessageSendGuard; text: string; tabId?: string; submitAfter: number; continuations: number; kind?: string;
}>();
export function resetPaneMessageDraftsForTests(): void {
  paneMessageDrafts.clear();
}
// A manually opened menu can look like a limit before any status arrives.
type StoppedPrompt = "limit" | "menu" | "account";
const stoppedPrompts = new Map<string, {
  check: StoppedPrompt; tabId?: string; epoch?: number; conversation?: string | null;
  seenAt: number; source?: MessageSendGuard["source"];
}>();

const promptRefusals: Record<string, string> = {
  send_in_progress: "ほかの文を送っている途中です。送信が終わってから、もう一度送ってください。",
  limit_menu: "タブを開いてメニューを閉じてください。",
  question_open: "端末で質問の画面が開いています。質問に答えるか、入力欄に戻してから、もう一度送ってください。",
  already_running: "もう動いています。タブを開いて返事を確認してください。",
  limit_record_unavailable: "再開したか確認できません。タブを開いて会話を確認してください。",
  terminal_draft: "端末に書きかけの文があります。タブを開いて入力欄を確認してください。",
  prompt_unavailable: "入力欄が見つかりません。タブを開いて端末を確認してください。",
  account_choice: "アカウントの選択を待っています。タブを開いて確認してください。",
};

const CLAUDE_CLIPPED_RULE = /^[─━]{3,}\s*↑\s*\d+\s+more\b/;

// A narrow terminal can wrap the echo. Read only the last framed box.
function wrappedPrompt(rows: string[], marker: "❯" | "›", allowClipped: boolean) {
  const rule = (row: string) => /^[─━]{3,}$/.test(row.trim());
  let bottom = rows.length - 1;
  while (bottom >= 0 && !rule(rows[bottom])) bottom--;
  if (bottom < 2 || rows.length - bottom > 5) return;
  const footer = rows.slice(bottom + 1);
  if (footer.some(row => /^\s*[❯›>]/.test(row) || (marker === "›" && codexPromptRow(row)))) return;

  for (let top = bottom - 1; top >= 0; top--) {
    const line = rows[top].trim();
    const prompt = marker === "❯" ? rows[top + 1].trimStart().startsWith(marker) : codexPromptRow(rows[top + 1]);
    // Claude puts the session name in the top rule or hides the prompt above a long draft.
    const named = marker === "❯" && prompt && (/^[─━]{3,}/.test(line) || line.endsWith(" ─"));
    const clipped = CLAUDE_CLIPPED_RULE.test(line);
    if (clipped && !allowClipped) return;
    if (!rule(line) && !named && !clipped) continue;
    if (top + 1 === bottom || (!prompt && !clipped)) return;
    const body = rows.slice(top + 1, bottom).map(row => row.trim());
    if (prompt) body[0] = body[0].slice(1).trimStart();
    return { input: body.join(""), clipped, footer };
  }
}

/** What the editor holds, or undefined when the whole of it is not on the screen. */
function claudeInput(rows: string[]): string | undefined {
  const box = findComposer(rows);
  return box?.ready && rows[box.start + 1]?.startsWith("❯") ? box.input : wrappedPrompt(rows, "❯", true)?.input;
}

// The text snapshot loses dim styling. A suggestion or a stale echo can
// remain in the frame until the first edit after Enter or a line clear.
function claudeHasDraft(rows: string[], guard: MessageSendGuard): boolean {
  if (guard.lastEnterRevision === guard.inputRevision || guard.clearedInputRevision === guard.inputRevision) return false;
  const input = claudeInput(rows);
  if (!input) return false;
  const draft = sessionDraft(guard.sessionId);
  if (draft.clean && draft.text.trim() === input) return true;
  return guard.inputRevision > 0 && !/^Try "[^"]*"?$/u.test(input);
}

// A manually opened menu may have no status yet. Don't combine old output with a later question.
function claudeChoiceMenu(footer: string[]): string | undefined {
  const lines = footer.map(row => row.trim()).filter(Boolean);
  const option = (row: string) => codexStartupChoice(row) || /^[❯›>]\s/.test(row);
  let end = lines.length;
  while (end && !option(lines[end - 1])) end--;
  let start = end;
  while (start && option(lines[start - 1])) start--;
  const choices = lines.slice(start, end);
  if (!choices.length || (!lines.slice(end).some(row => /Enter to (?:select|confirm)/i.test(row))
    && (choices.length < 2 || !choices.some(row => /^[❯›>]/.test(row))))) return;
  const menu = lines.slice(Math.max(0, start - 1), end);
  if (menu.some(row => /(?:rate|usage|weekly|5.hour)[ -]limit|extra usage|利用上限/i.test(row))) return "limit_menu";
  if (menu.some(row => /(?:select|choose|switch).*account|アカウント.*選/i.test(row))) return "account_choice";
}

function matchesClaudeEcho(sent: string, input: string, clipped = false): boolean {
  let shown = input.replace(/\s/g, "");
  if (!shown) return false;
  if (shown === sent.replace(/\s/g, "")) return true;

  // Claude can put the image markers before the caption, even when the
  // original paths came last. Match the whole attachment count first.
  const lines = normalizeComposerText(sent).split("\n");
  let end = lines.length;
  while (end && IMAGE_PATH_LINE.test(lines[end - 1])) end--;
  if (end < lines.length) {
    const images = shown.match(/\[Image#\d+\]/g) ?? [];
    if (images.length !== lines.length - end || new Set(images).size !== images.length) return false;
    shown = shown.replace(/\[Image#\d+\]/g, "");
  }
  const caption = lines.slice(0, end).join("").replace(/\s/g, "");
  if (shown === caption) return true;
  // Only an explicit scroll indicator permits a partial echo.
  if (clipped && shown && caption.endsWith(shown)) return true;
  const paste = /^\[Pastedtext#\d+(?:\+(\d+)lines?)?\]$/.exec(shown);
  if (!paste) return !!matchComposerMessage(sent, input, "submitted");
  if (!caption) return false;
  if (paste[1] === undefined) return end === 1;
  return Number(paste[1]) === end || Number(paste[1]) === end - 1;
}

function promptRefusal(
  rows: string[], kind: AgentSessionKind, check: "limit" | "account" | "list" | "startup" | "stash" | undefined,
  submitted?: string, guard?: MessageSendGuard,
): string | undefined {
  const claude = kind === "claude" || kind === "claude-codex";
  const framed = findComposer(rows);
  const box = claude && framed && CLAUDE_CLIPPED_RULE.test(rows[framed.start].trim()) ? null : framed;
  const wrapped = !box && (claude || (check && kind === "codex"))
    ? wrappedPrompt(rows, claude ? "❯" : "›", claude && (check === "stash" || submitted !== undefined)) : undefined;
  // A numbered draft can look like a selected answer inside the box. Without a box,
  // a CLI that ended may have left its question on the screen.
  const footer = wrapped?.footer ?? (box ? rows.slice(box.start + 2) : rows.slice(finishedRows(rows)).slice(-8));
  const choosing = footer.some(row => /^\s*[❯›>]\s*\d+[.)]\s|Enter to (?:select|confirm)/i.test(row));
  if (claude && choosing && check !== "limit" && check !== "account") {
    const menu = claudeChoiceMenu(footer);
    if (menu) return menu;
  }
  // Enter by itself may be meant for the list.
  if (claude && submitted !== undefined && check !== "limit" && check !== "account" && claudeAsks(rows)) return "pending_prompt";
  if (!check) return;
  if (choosing || scanAskQuestion(footer) || scanForApproval(footer)) {
    return check === "limit" ? "limit_menu" : check === "account" ? "account_choice" : "pending_prompt";
  }
  if (kind === "codex" && guard && (check === "list" || check === "startup")) {
    const placeholder = box ? !!box.codexPlaceholder : emptyCodexEditor(rows, guard.sessionId) && !!codexPrompt(rows);
    if ((placeholder && submitted !== undefined) || codexDraftConflict(guard, placeholder)) return "terminal_draft";
  }
  if (check === "startup") return;
  let input = wrapped?.input;
  if (box?.ready && (kind === "grok" || (claude ? rows[box.start + 1]?.startsWith("❯") : codexPromptRow(rows[box.start + 1])))) {
    input = box.input;
  } else if (kind === "codex" && (codexInputReady(rows) || borderlessCodexPrompt(rows))) {
    input = emptyCodexEditor(rows, guard?.sessionId) ? "" : codexPrompt(rows);
  }
  if (input === undefined) {
    return check === "limit" ? "limit_menu" : check === "account" ? "account_choice" : "prompt_unavailable";
  }
  if (check === "stash") {
    // A second stash can overwrite the first draft.
    return (input || wrapped?.clipped) && !rows.some(row => /\bdraft stashed\b/i.test(row)) ? undefined : "pending_prompt";
  }
  if (submitted === undefined) return input ? "terminal_draft" : undefined;
  // At Enter the only permissible draft is our own echo.
  const sent = submitted.replace(/^\x1b\[200~([\s\S]*)\x1b\[201~$/, "$1").split(CODEX_LINE_BREAK).join("\n");
  const matches = claude ? matchesClaudeEcho(sent, input, wrapped?.clipped) : matchComposerMessage(sent, input, "submitted");
  if (!matches) return input ? "terminal_draft" : "prompt_unavailable";
}

const MAX_MESSAGE_CONTINUATIONS = 5;
const MESSAGE_IDENTITY = ["agentKind", "agentSessionId", "agentPid", "agentStartedAt"] as const;

function sameForeground(original: MessageSendGuard, current: DeliveryReceipt | MessageSendGuard): boolean {
  return (!original.foreground || (original.foreground[0] === current.foreground?.[0]
    && original.foreground[1] === current.foreground?.[1]))
    && (original.foregroundStartedAt == null || original.foregroundStartedAt === current.foregroundStartedAt);
}

function unboundCodex(guard: MessageSendGuard): boolean {
  return guard.agentSessionId === null && !guard.source && guard.foreground?.[0] === "codex"
    && !!guard.foregroundStartedAt;
}

function codexOwnerMatchesProcess(guard: MessageSendGuard): boolean {
  return guard.agentKind === "codex" && (guard.agentPid == null || guard.agentPid === guard.foreground?.[1])
    && (guard.agentStartedAt == null || guard.agentStartedAt * 1000 === guard.foregroundStartedAt);
}

function sameCodexDeliveryTarget(original: MessageSendGuard, current: MessageSendGuard): boolean {
  if (sameMessageTarget(original, current)) return true;
  // An ID assigned after Enter can complete an unbound first send only on
  // the very process we saw before typing. A different bound ID never fits.
  return unboundCodex(original) && !!current.agentSessionId && codexOwnerMatchesProcess(current)
    && sameMessageTarget(original, current, true);
}

function sameMessageTarget(original: MessageSendGuard, current: MessageSendGuard, fillingIdentity = false): boolean {
  if (original.sessionId !== current.sessionId || original.sessionEpoch !== current.sessionEpoch) return false;
  if (!sameForeground(original, current)) return false;
  let filled = false;
  for (const key of MESSAGE_IDENTITY) {
    if (original[key] === current[key]) continue;
    if (!fillingIdentity || original[key] !== null || current[key] == null) return false;
    filled = true;
  }
  // A target_changed refusal with no new identity can also mean the source changed.
  return !fillingIdentity || filled;
}

// Preserve the source offset and base input revision. An owner first identified
// before Enter can only supply evidence from the new observation onwards.
function continuedMessageGuard(guard: MessageSendGuard, fresh: MessageSendGuard): MessageSendGuard {
  return { ...guard, attentionId: fresh.attentionId,
    agentKind: fresh.agentKind, agentSessionId: fresh.agentSessionId,
    agentPid: fresh.agentPid, agentStartedAt: fresh.agentStartedAt,
    ...(!guard.promptCheck && fresh.promptCheck ? { promptCheck: fresh.promptCheck } : {}),
    firstRecordAfter: guard.source ? guard.firstRecordAfter : guard.firstRecordAfter ?? fresh.firstRecordAfter };
}

async function serializePaneSend<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previous = paneSendTails.get(sessionId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  paneSendTails.set(sessionId, current);
  try {
    return await current;
  } finally {
    if (paneSendTails.get(sessionId) === current) paneSendTails.delete(sessionId);
  }
}

type ResumeDelivery = { result: "continued" | "uncertain" | "notDelivered"; reason?: string };
const resumeChanged = "元の会話を確認できません。タブを開いて確認してください。";
const resumePrompt = "選択や回答を待っています。端末で確認してください。";
const resumeEchoPending = "入力した文を確認できません。タブを開いて確認してください。";
const resumeDraft = "端末に文があります。入力欄を確認してください。";
const resumeStopped = "再開を止めました。";
const resumeStartup = "AI の起動を確認できません。タブを開いて確認してください。";
const resumeUncertain: ResumeDelivery = { result: "uncertain", reason: "タブを開いて確かめてください。" };
const resumeRefused = (reason: string): ResumeDelivery => ({ result: "notDelivered", reason });

function sameResumeTab(tab: PaneTab, target: ResumeTarget): boolean {
  return tab.id === target.tabId && tab.sessionId === target.sessionId
    && (tab.agentKind ?? (tab.claudeSessionId ? "claude" : null)) === target.kind
    && (tab.agentSessionId ?? tab.claudeSessionId) === target.agentSessionId
    && (tab.agentAccountId ?? null) === target.accountId;
}

// Trial subscriptions are private to the owning window. Return only the conflict bit.
async function resumeTrialHere(target: ResumeTarget): Promise<boolean> {
  const { readTrialPlacement, readTrialConversation } = await import("../../lib/agentWireProduct");
  const { tabs } = await readTrialPlacement();
  for (const tab of tabs) {
    if ((tab.agent ?? "codex") !== target.kind || tab.activity === "stopped") continue;
    const status = await readTrialConversation(tab.tabId);
    if ("conversation" in status) {
      if (status.conversation.threadId === target.agentSessionId) return true;
    } else if (status.activity !== "stopped") return true;
  }
  return false;
}

async function resumeTrialOpen(target: ResumeTarget): Promise<boolean> {
  const { trialUiEnabled } = await import("../../lib/agentWireProduct");
  if (!trialUiEnabled) return false;
  const { windowLabel } = await import("../../lib/windowContext");
  const labels = new Set((await getWindowFragments()).map(fragment => fragment.window_label));
  labels.delete(windowLabel());
  const checks = await Promise.all([resumeTrialHere(target), ...Array.from(labels, label =>
    requestPeerSocketCommand(label, "resume.trial", { target }, webPaneCommandContext("resume.trial")))]);
  return checks.some(value => value !== false);
}

function resumeEditor(
  rows: string[], target: ResumeTarget, phase: "body" | "echo" | "enter", guard?: MessageSendGuard,
): string | undefined {
  const { kind, sessionId } = target;
  const submit = phase !== "body";
  // A suggestion can linger during redraw, but must never replace the confirmed echo.
  const expected = kind === "codex" && phase === "enter" ? resumeMessage : undefined;
  const issue = promptRefusal(rows, kind, "startup", expected, guard);
  if (issue) return promptRefusals[issue] ?? resumePrompt;
  const box = findComposer(rows);
  const framed = box?.ready && (kind === "grok" ? rows.slice(box.start).some(row => row.trimStart().startsWith("┌"))
    : kind === "codex" ? codexPromptRow(rows[box.start + 1]) : rows[box.start + 1]?.startsWith("❯")) ? box : undefined;
  // Codex drops the rules around its editor once a conversation has loaded.
  let input = framed?.input;
  if (kind === "codex" && !framed && borderlessCodexEditor(rows)) {
    input = borderlessCodexReady(rows, sessionId) ? "" : codexPrompt(rows).replace(/\s/g, "");
  }
  // The screen can show the first characters of our text before the rest.
  const partial = submit && input !== undefined && input !== resumeMessage && resumeMessage.startsWith(input);
  if (input === undefined || rows.some(codexLoading)) {
    if (partial) return resumeStartup;
    // A draft too long for the frame is still a draft, not a CLI that is starting.
    return promptRefusal(rows, kind, "list", submit ? resumeMessage : undefined) === "terminal_draft" ? resumeDraft : resumeStartup;
  }

  // Claude can draw an example in a fresh editor. A reloaded window can lose
  // its draft mirror, so check the PTY's input revision as well before writing.
  if ((kind === "claude" || kind === "claude-codex") && /^Try "[^"]+"$/u.test(input)) {
    const draft = sessionDraft(sessionId);
    if (draft.clean && !draft.text && !draft.pending && !draft.inPaste && (!guard || guard.inputRevision === 0)) input = "";
  }
  if (partial) return resumeEchoPending;
  if (input !== (submit ? resumeMessage : "")) return resumeDraft;
  return undefined;
}

async function resumeHere(
  target: ResumeTarget, sentAt: number, expiresAt: number, { signal, extend }: ResumeWait = {},
): Promise<ResumeDelivery> {
  const { sessionId, kind } = target;
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const { resumeAction } = await import("../../lib/ipc");
  const validateTarget = () => {
    const current = findTabBySessionId(useWorkspaceListStore.getState().workspaces, sessionId);
    if (signal?.aborted || Date.now() >= expiresAt || !current || !sameResumeTab(current.tab, target) || isPreparingLayoutQuit()) {
      throw new Error(resumeChanged);
    }
  };
  const check = async () => {
    validateTarget();
    const { reason } = await resumeAction({ op: "check", id: target.agentSessionId, sentAt });
    if (reason) return reason;
    if (await resumeTrialOpen(target)) return "会話の表示で開いています。そちらで続けてください。";
    validateTarget();
  };
  let written = false;
  let writing = false;
  let submitted = false;
  const delivery = serializePaneSend(sessionId, async () => {
    try {
      const refusal = await check();
      if (refusal) return resumeRefused(refusal);
      if (kind === "codex" && sessionDraft(sessionId).text) return resumeRefused(promptRefusals.terminal_draft);
      await runSocketLayoutOperation(() => {
        validateTarget();
        return startTab({ sessionId }, target);
      });
      const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
      const headless = peerPaneNeedsHeadlessRead(sessionId, workspaces, activeWorkspaceId);
      // Check the editor here so a visible draft can be refused before waiting for an empty prompt.
      if (!await waitForPaneAgent(sessionId, kind, { expiresAt, validateTarget, checkEditor: false })) {
        return resumeRefused(resumeStartup);
      }
      const startBy = expiresAt;
      let probeAt = startBy - TERMINAL_IPC_TIMEOUT_MS;
      let lastLoading = 0;
      let loadingProcess: MessageSendGuard | undefined;
      let previous: string | null = null;
      let stableSince = Date.now();
      let guard: MessageSendGuard;
      while (true) {
        validateTarget();
        const { rows = [], text } = await readPaneSnapshot(sessionId, headless);
        const now = Date.now();
        if (text !== previous) stableSince = now;
        previous = text;
        if (kind === "codex" && sessionDraft(sessionId).text) return resumeRefused(promptRefusals.terminal_draft);
        const refusal = resumeEditor(rows, target, "body");
        // Until the editor appears, an old prompt in the history can look like an unruled draft.
        const possibleHistory = kind === "codex" && refusal === resumeDraft && now - stableSince < SEND_TEXT_SETTLE_TIMEOUT_MS
          && !findComposer(rows)?.input && !wrappedPrompt(rows, "›", false)?.input;
        if (refusal && refusal !== resumeStartup && !possibleHistory) return resumeRefused(refusal);
        // Only an explicit loading line can extend the deadline. Keep probing through the following redraw.
        const loading = kind === "codex" && (rows.some(codexWaitingForStartup) || (loadingProcess && possibleHistory));
        if (loading) lastLoading = now;
        if (loading && extend && now >= probeAt) {
          // A stale screen can outlive the CLI. Recheck the foreground process throughout a long restore.
          const probe = await withTerminalDeadline(preparePaneMessage(sessionId, true, false, true),
            "prepare_pane_message", Math.min(TERMINAL_IPC_TIMEOUT_MS, expiresAt - now));
          validateTarget();
          const live = probe.guard;
          if (live?.foreground?.[0] !== kind || !isPaneAgentRunning(sessionId, kind, live)) {
            return resumeRefused(probe.reason === "pending_prompt" ? resumePrompt : resumeStartup);
          }
          if ((live.agentSessionId && live.agentSessionId !== target.agentSessionId)
            || (loadingProcess && (!sameForeground(loadingProcess, live) || live.sessionEpoch !== loadingProcess.sessionEpoch))) {
            return resumeRefused(resumeChanged);
          }
          if (!loadingProcess) {
            expiresAt = await extend();
            loadingProcess = live;
          }
          probeAt = Date.now() + 2_000;
        }
        const ready = kind !== "codex" || codexInputReady(rows);
        const borderless = !ready && borderlessCodexReady(rows, sessionId);
        // The loading line can disappear one repaint before the editor.
        if (now >= startBy && !ready && !borderless && now - lastLoading >= SEND_TEXT_SETTLE_TIMEOUT_MS) {
          return resumeRefused(resumeStartup);
        }
        if (!refusal && (ready || (borderless && now - stableSince >= CODEX_STARTUP_STABLE_MS))) {
          // The monitor can take ten seconds to list a CLI whose hook has already named it.
          const prepared = await preparePaneMessage(sessionId, true, false, true);
          const candidate = prepared.guard;
          if (!candidate) return resumeRefused(prepared.reason === "pending_prompt" ? resumePrompt : resumeChanged);
          if (candidate.agentSessionId && (candidate.agentSessionId !== target.agentSessionId
            || candidate.agentKind !== kind)) return resumeRefused(resumeChanged);
          if (loadingProcess && (candidate.sessionEpoch !== loadingProcess.sessionEpoch
            || !sameForeground(loadingProcess, candidate))) return resumeRefused(resumeChanged);
          if (candidate.agentSessionId && candidate.agentPid != null && candidate.agentStartedAt != null
            && candidate.foreground && sameAgentKind(kind, candidate.foreground[0])) {
            guard = candidate;
            break;
          }
        }
        const poll = kind === "codex" ? 100 : SEND_CONFIRM_POLL_MS;
        if (Date.now() + poll >= expiresAt) return resumeRefused(resumeStartup);
        await waitForSendConfirmationPoll(poll);
      }
      const readEditor = async (phase: "body" | "echo" | "enter") => {
        let echoBy = Math.min(expiresAt, Date.now() + SEND_TEXT_SETTLE_TIMEOUT_MS);
        while (true) {
          validateTarget();
          const editor = await readPaneSnapshot(sessionId, headless);
          const rows = editor.rows ?? [];
          const refusal = resumeEditor(rows, target, phase, guard);
          if (!refusal || phase === "body") return { editor, refusal };
          if (kind === "codex") {
            // During a repaint even a previous prompt or part of a suggestion can be visible.
            if (refusal !== resumeEchoPending && refusal !== resumeStartup && refusal !== resumeDraft
              && refusal !== promptRefusals.terminal_draft) return { editor, refusal };
            if (codexDraftConflict(guard, false)) return { editor, refusal: promptRefusals.terminal_draft };
            if (rows.some(codexWaitingForStartup)) echoBy = Math.min(expiresAt, Date.now() + SEND_TEXT_SETTLE_TIMEOUT_MS);
            const revision = await withTerminalDeadline(getSessionInputRevision(sessionId),
              "get_session_input_revision", echoBy - Date.now()).catch(() => undefined);
            if (revision === undefined) return { editor, refusal: resumeEchoPending };
            if (revision !== guard.inputRevision + 1) return { editor, refusal: promptRefusals.terminal_draft };
          } else if (phase === "enter" || refusal !== resumeEchoPending) return { editor, refusal };
          if (Date.now() + SEND_CONFIRM_POLL_MS >= echoBy) {
            return { editor, refusal: refusal === resumeStartup ? resumeEchoPending : refusal };
          }
          await waitForSendConfirmationPoll();
        }
      };
      // Use one native guard for both writes. Never renew its input revision or replay Enter.
      for (const submit of [false, true]) {
        const reason = await check();
        if (reason) return resumeRefused(reason);
        const { editor, refusal } = await readEditor(submit ? "enter" : "body");
        if (refusal) return resumeRefused(refusal);
        validateTarget();
        // The process list can be older than the CLI. The guard already saw it running.
        if (!isPaneAgentRunning(sessionId, kind, guard)) return resumeRefused(resumeChanged);
        writing = true;
        const result = await writePaneMessage(guard, submit ? "\r" : resumeMessage, submit);
        writing = false;
        if (!result.sent) {
          if (kind === "codex" && (result.reason === "input_revision" || result.reason?.startsWith("PTY_INPUT_REVISION_CONFLICT:"))) {
            return resumeRefused(promptRefusals.terminal_draft);
          }
          return resumeRefused(result.reason === "pending_prompt" ? resumePrompt : resumeChanged);
        }
        written = true;
        submitted = submit;
        if (!submit) {
          if (signal?.aborted) return resumeRefused(resumeDraft);
          const waitUntil = Date.now() + (kind === "codex" ? CODEX_PROMPT_QUIET_MS : 0);
          await waitForTypedTextToSettle(sessionId, editor, headless, []);
          if (Date.now() < waitUntil) await waitForSendConfirmationPoll(waitUntil - Date.now());
          const echo = await readEditor("echo");
          if (echo.refusal) return resumeRefused(echo.refusal);
        }
      }
      const submittedAt = Date.now();
      const receipt = await checkDelivery({ guard, text: resumeMessage, submittedAt, tabId: target.tabId },
        Math.min(submittedAt + SEND_ENTER_CONFIRM_TIMEOUT_MS, expiresAt), validateTarget);
      return receipt === null ? { result: "continued" as const } : resumeUncertain;
    } catch {
      if (signal?.aborted && !writing && !submitted) return resumeRefused(written ? resumeDraft : resumeStopped);
      if (writing || written) return resumeUncertain;
      return resumeRefused(Date.now() >= expiresAt ? resumeStartup : resumeChanged);
    }
  });
  if (!signal) return delivery;
  // A slow probe can finish after Stop. validateTarget still guards both writes in the serialized operation.
  return new Promise<ResumeDelivery>((resolve, reject) => {
    const stop = () => {
      if (!writing && !submitted) resolve(resumeRefused(written ? resumeDraft : resumeStopped));
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    delivery.finally(() => signal.removeEventListener("abort", stop)).then(resolve, reject);
  });
}

/** A private owner-window request, never an external socket command or a human send. */
export async function sendResumeMessage(target: ResumeTarget, sentAt: number, signal?: AbortSignal): Promise<ResumeDelivery> {
  if (signal?.aborted) return resumeRefused(resumeStopped);
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const { windowLabel } = await import("../../lib/windowContext");
  const label = windowLabel();
  const receivedAt = Date.now();
  const deadline = receivedAt + AGENT_STARTUP_LIMIT_MS;
  const resumeUntil = target.kind === "codex" ? receivedAt + CODEX_RESUME_LIMIT_MS : undefined;
  try {
    const groups = socketCommandWindowsForRequest("pane.start_tab", { sessionId: target.sessionId },
      useWorkspaceListStore.getState().workspaces, await getWindowFragments(), label);
    const owner = groups.keys().next().value!;
    if (signal?.aborted) return resumeRefused(resumeStopped);
    if (owner === label) return await resumeHere(target, sentAt, deadline,
      { signal, extend: resumeUntil ? async () => resumeUntil : undefined });
    return await requestPeerSocketCommand(owner, "resume.send", { target, sentAt },
      { command: "resume.send", receivedAt, deadline }, { signal, resumeUntil }) as ResumeDelivery;
  } catch (error) {
    if (error instanceof SocketCommandDeadlineError && error.phase === "before_dispatch") {
      return resumeRefused(signal?.aborted ? resumeStopped : resumeStartup);
    }
    return error instanceof SocketTargetNotFound ? resumeRefused(resumeChanged) : resumeUncertain;
  }
}

function optionalExpectationString(
  args: SocketArgs,
  snake: string,
  camel: string,
): string | null | undefined {
  const hasSnake = hasSocketArg(args, snake);
  const hasCamel = hasSocketArg(args, camel);
  if (hasSnake && hasCamel && args?.[snake] !== args?.[camel]) {
    throw new Error(`pane.send_text ${snake} and ${camel} must match`);
  }
  const value = hasCamel ? args?.[camel] : hasSnake ? args?.[snake] : undefined;
  if (value === undefined) return undefined;
  if (value !== null && typeof value !== "string") {
    throw new Error(`pane.send_text ${snake} must be a string or null`);
  }
  return value;
}

function optionalExpectationInteger(args: SocketArgs, snake: string, camel: string): number | undefined {
  const hasSnake = hasSocketArg(args, snake);
  const hasCamel = hasSocketArg(args, camel);
  if (hasSnake && hasCamel && args?.[snake] !== args?.[camel]) {
    throw new Error(`pane.send_text ${snake} and ${camel} must match`);
  }
  const value = hasCamel ? args?.[camel] : hasSnake ? args?.[snake] : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`pane.send_text ${snake} must be a non-negative integer`);
  }
  return value;
}

function guardedWriteExpectations(args: SocketArgs): {
  expectedAttentionId?: string | null;
  expectedSessionEpoch?: number;
  expectedSessionRevision?: number;
  expectedInputRevision?: number;
} {
  return {
    expectedAttentionId: optionalExpectationString(
      args,
      "expected_attention_id",
      "expectedAttentionId",
    ),
    expectedSessionEpoch: optionalExpectationInteger(
      args,
      "expected_session_epoch",
      "expectedSessionEpoch",
    ),
    expectedSessionRevision: optionalExpectationInteger(
      args,
      "expected_session_revision",
      "expectedSessionRevision",
    ),
    expectedInputRevision: optionalExpectationInteger(
      args,
      "expected_input_revision",
      "expectedInputRevision",
    ),
  };
}

function guardedWriteIsPartial(args: SocketArgs): boolean {
  const values = Object.values(guardedWriteExpectations(args));
  const provided = values.filter((value) => value !== undefined).length;
  return provided > 0 && provided < values.length;
}

/**
 * Frontend bridge for the native atomic optimistic lock. Any guarded send must
 * carry the complete screen-bound expectation tuple; partial locks fail closed.
 */
function staleSendTextFromFrontend(
  args: SocketArgs,
  attention: { attentionId: string | null; kind: string; sessionEpoch: number | null; sessionRevision: number } | undefined,
  stagedSubmit = false,
): { sent: false; reason: string; current: unknown } | null {
  const {
    expectedAttentionId,
    expectedSessionEpoch,
    expectedSessionRevision,
    expectedInputRevision,
  } = guardedWriteExpectations(args);
  if (
    expectedAttentionId === undefined
    && expectedSessionEpoch === undefined
    && expectedSessionRevision === undefined
    && expectedInputRevision === undefined
  ) {
    return null;
  }
  if (guardedWriteIsPartial(args)) {
    return { sent: false, reason: "incomplete_expectations", current: null };
  }
  if (!attention) {
    return { sent: false, reason: "unknown_session", current: null };
  }
  if (attention.attentionId !== expectedAttentionId) {
    return { sent: false, reason: "attention_id", current: null };
  }
  if (attention.sessionEpoch !== expectedSessionEpoch) {
    return { sent: false, reason: "session_epoch", current: null };
  }
  if (!stagedSubmit && attention.sessionRevision !== expectedSessionRevision) {
    return { sent: false, reason: "session_revision", current: null };
  }
  return null;
}

async function writePaneBytes(
  sessionId: string,
  data: string,
  args: SocketArgs,
  expectedInputRevision?: number,
  validateTarget: () => void = () => {},
  messageGuard?: MessageSendGuard,
  options?: { holdBody: boolean; guardDeadlineMs?: number },
): Promise<{ sent: false; reason: string } | null> {
  validateTarget();
  if (messageGuard) {
    const submit = expectedInputRevision === messageGuard.inputRevision + 1;
    const result = options ? await writePaneMessage(messageGuard, data, submit, options)
      : await writePaneMessage(messageGuard, data, submit);
    return result.sent ? null : { sent: false, reason: result.reason ?? "ambiguous" };
  }
  const { expectedAttentionId, expectedSessionEpoch, expectedSessionRevision } = guardedWriteExpectations(args);
  if (
    expectedAttentionId === undefined
    && expectedSessionEpoch === undefined
    && expectedSessionRevision === undefined
    && expectedInputRevision === undefined
  ) {
    await writeToSession(sessionId, data);
    return null;
  }
  if (
    expectedAttentionId === undefined
    || expectedSessionEpoch === undefined
    || expectedSessionRevision === undefined
    || expectedInputRevision === undefined
  ) {
    return { sent: false, reason: "incomplete_expectations" };
  }
  const deadline: [number?] = options?.guardDeadlineMs === undefined ? [] : [options.guardDeadlineMs];
  const result = await writeToSessionGuarded(
    sessionId,
    data,
    expectedAttentionId,
    expectedSessionEpoch,
    expectedSessionRevision,
    expectedInputRevision,
    ...deadline,
  );
  return result.sent ? null : { sent: false, reason: result.reason ?? "ambiguous" };
}

async function sendPaneText(
  args: SocketArgs, expiresAt?: number, peerRequest = false, receivedAt = Date.now(), claudeReplyBy?: number,
  terminalDraft?: InputLineDraft,
) {
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const { recordRecentInputText } = await import("../../stores/recentInputStore");
  const { clearTurnDraft, noteTurnSubmit } = await import("../terminal/terminalTurnMarkers");
  const { turnLabelFrom } = await import("../terminal/terminalTurnModel");
  const { useSessionAttentionStore } = await import("../../stores/sessionAttentionStore");
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.send_text requires sessionId");
  const rawText = args?.text;
  const enterValue = args?.enter;
  const key = socketSendKey(args?.key);
  if (enterValue !== undefined && typeof enterValue !== "boolean") {
    throw new Error("pane.send_text enter must be a boolean");
  }
  const enter = enterValue ?? false;
  if (key !== null && enter) {
    throw new Error("pane.send_text key cannot be combined with enter");
  }
  if (typeof rawText !== "string" || (!rawText && !enter && key === null)) {
    throw new Error("pane.send_text requires text, unless enter or key is set");
  }
  const expectedAgentSessionId = optionalExpectationString(args, "expected_agent_session_id", "expectedAgentSessionId");
  let textValue: string = rawText;
  const workspaces = useWorkspaceListStore.getState().workspaces;
  const target = findTabBySessionId(workspaces, sessionId);
  if (target && isDeclaredTab(target.tab)) {
    throw new Error("pane.send_text cannot target a declared tab");
  }
  if (target && !paneKindCapabilities(target.tab).sendable) throw new Error("pane.send_text requires a terminal tab");
  if (!isKnownPaneSession(workspaces, sessionId)) {
    throw new Error("pane.send_text session is not a known pane");
  }
  // The local composer has no transport deadline. When a caller is waiting
  // for a combined write, reply even if a native write has not returned.
  const enterOnly = !textValue && (enter || key === "enter");
  let staged = enterOnly ? paneMessageDrafts.get(sessionId) : undefined;
  const readLaunch = () => {
    const { metadata, volatileMetadata } = delegationMetadataStore.getState();
    const meta = metadata[sessionId];
    const live = volatileMetadata[sessionId];
    const pane = target?.pane.sessionId === sessionId ? target.pane : undefined;
    const launch = { command: target?.tab.commandArgv?.[0] ?? meta?.processTitle ?? "",
      args: target?.tab.commandArgv?.slice(1), agentKind: target?.tab.agentKind ?? pane?.agentKind ?? meta?.agentKind,
      agentId: target?.tab.agentId, launchEnv: target?.tab.launchEnv ?? pane?.launchEnv, processTitle: live?.processTitle, live };
    return { meta, live, launch };
  };
  // Use the same target as the send, then read it again after waiting in the queue.
  const agent = textValue && claudeReplyBy !== undefined ? resolveComposerAgentLabelKind(readLaunch().launch) : undefined;
  const replyBy = expiresAt !== undefined && (enter || key === "enter") && (textValue || staged)
    ? Math.min(expiresAt - 500, agent === "claude" || agent === "claude-codex" ? claudeReplyBy ?? Infinity : Infinity)
    : undefined;
  // Charge routing and hydration to elapsed time, not to the message length.
  const requestedAt = peerRequest && expiresAt !== undefined
    ? Math.max(receivedAt, expiresAt - PEER_COMMAND_TIMEOUT_MS) : receivedAt;
  let textWritten = false;
  let writing = false;
  let submitting = false;
  const imageAnswer = args?.codexImageAnswer as InterventionExpectation | undefined;
  let sendingImages = !!imageAnswer;
  const imageFailed = () => ({
    sent: false as const, reason: "codex_image_failed", confirmed: false, enterWritten: false,
    textWritten, restoreDraft: true, ...(writing ? { writeMayHaveOccurred: true } : {}),
    message: "画像を付けられませんでした。端末の入力欄を確認し、空にしてからもう一度送ってください。",
  });
  let enterWritten = false;
  let expired = false;
  let waitingForAgent: AgentSessionKind | undefined;
  let codexGuard: MessageSendGuard | undefined;
  const startupTimeout = (kind: AgentSessionKind) => {
    const known = kind === "codex" && codexGuard && (sawCodexEditor(codexGuard)
      || (codexGuard.agentSessionId && (codexGuard.inputRevision || codexGuard.source)
        && isPaneAgentRunning(sessionId, kind, codexGuard)));
    return {
      sent: false as const, reason: known ? "prompt_unavailable" : `${kind}_startup_timeout`,
      confirmed: false, textWritten: false, enterWritten: false, restoreDraft: true,
      message: known ? "Codex の入力欄を確認できなかったため、文は書き込んでいません。タブを開いて端末を確認してください。"
        : `${AGENT_DISPLAY_NAMES[kind]} の起動を確認できなかったため、文は書き込んでいません。`
          + (isPaneAgentRunning(sessionId, kind) ? "" : "起動方法を確認し、ランチャーから開き直してください。"),
    };
  };
  const deadlineResult = () => {
    if (waitingForAgent) return startupTimeout(waitingForAgent);
    if (staged && !writing && !enterWritten && paneMessageDrafts.get(sessionId) === staged) {
      return { sent: false as const, reason: "still_pasting", confirmed: false, textWritten: false, enterWritten: false,
        message: "時間切れで Enter を送っていません。端末を確認し、本文を送り直さずに Enter だけを送ってください。" };
    }
    if (sendingImages && !submitting && !enterWritten) return imageFailed();
    if (writing || enterWritten) {
      if (submitting) paneMessageDrafts.delete(sessionId);
      return { sessionId, ok: false, confirmed: false, attempts: 1, outcome: "unknown",
        reason: enterWritten ? "submit_unconfirmed" : "write_unconfirmed", writeMayHaveOccurred: true,
        textWritten, enterWritten: enterWritten || null,
        message: "書き込みを確認できません。再送せず、端末を確かめてください。" };
    }
    return { sent: false as const, reason: "send_deadline", confirmed: false, textWritten, enterWritten: false,
      message: textWritten ? "本文は書き込みましたが、時間切れで Enter を送っていません。端末を確認してください。"
        : "時間切れのため、文は書き込んでいません。" };
  };
  const outOfTime = () => expired || Date.now() >= (replyBy ?? expiresAt ?? Infinity);
  const validateTarget = () => {
    if (outOfTime()) throw new Error("pane.send_text owner request expired");
    const live = useWorkspaceListStore.getState().workspaces;
    const current = findTabBySessionId(live, sessionId);
    if (!isKnownPaneSession(live, sessionId) || (target && current?.tab.id !== target.tab.id)) {
      throw new Error("pane.send_text session is not a known pane");
    }
    if (current && isDeclaredTab(current.tab)) throw new Error("pane.send_text cannot target a declared tab");
    if (current && !paneKindCapabilities(current.tab).sendable) throw new Error("pane.send_text requires a terminal tab");
  };
  const currentSeat = () => useSessionAttentionStore.getState().seatBySession?.[sessionId];
  const requestedLimit = args?.resumeFromLimit === true || currentSeat()?.kind === "limit";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = serializePaneSend(sessionId, async () => {
    // A peer request can expire in the queue after dispatch checked it.
    // The earlier reply cutoff still leaves time to report an unsent body or a retained draft.
    if (peerRequest && expiresAt !== undefined && Date.now() >= expiresAt) {
      throw new SocketCommandDeadlineError("pane.send_text", "before_dispatch");
    }
    if (outOfTime()) return deadlineResult();
    validateTarget();
    const {
      expectedAttentionId,
      expectedSessionEpoch,
      expectedSessionRevision,
      expectedInputRevision,
    } = guardedWriteExpectations(args);
    const guarded = expectedAttentionId !== undefined
      || expectedSessionEpoch !== undefined
      || expectedSessionRevision !== undefined
      || expectedInputRevision !== undefined;
    // The caller read the native state; this window's copy of it follows by event. A redraw reports
    // the state again, so without this wait the next key of the same answer could be refused.
    if (guarded && !guardedWriteIsPartial(args)) {
      const until = Date.now() + SESSION_STATE_LAG_MS;
      const behind = () => {
        const mine = useSessionAttentionStore.getState().attentionBySession[sessionId];
        return mine !== undefined && mine.sessionEpoch === expectedSessionEpoch
          && mine.sessionRevision < expectedSessionRevision!;
      };
      while (behind() && Date.now() < until && !outOfTime()) await waitForSendConfirmationPoll(20);
      if (outOfTime()) return deadlineResult();
    }
    const draft = paneMessageDrafts.get(sessionId);
    // A late caller can refer to an older body. The native lock checks the
    // live revision again even when the preliminary read is unavailable.
    staged = enterOnly ? draft : undefined;
    const liveInput = staged ? await withTerminalDeadline(getSessionInputRevision(sessionId),
      "get_session_input_revision").catch(() => undefined) : undefined;
    if (outOfTime()) return deadlineResult();
    const currentAttention = useSessionAttentionStore.getState().attentionBySession[sessionId];
    const answerPrompt = currentAttention?.kind === "input" || currentAttention?.kind === "approval";
    const answering = guarded && expectedAttentionId != null && answerPrompt;
    if (staged && ((currentAttention?.sessionEpoch != null && currentAttention.sessionEpoch !== staged.guard.sessionEpoch)
      || (liveInput !== undefined && liveInput !== staged.guard.inputRevision + 1))) {
      paneMessageDrafts.delete(sessionId);
      // Without expectations, this Enter can only be meant for the body that is gone.
      if (!guarded) {
        return { sent: false as const, reason: "stale_staged_draft", confirmed: false, textWritten: false, enterWritten: false,
          message: "本文を書いた後に端末の入力が変わったため、Enter を送っていません。端末の入力欄を確認してください。" };
      }
      staged = undefined;
    }
    // An explicit answer must pass all four current expectations, even for Enter.
    if (answering) staged = undefined;
    const stale = staleSendTextFromFrontend(args, currentAttention, Boolean(staged));
    if (stale) return staged ? { ...stale, textWritten: false, enterWritten: false, confirmed: false } : stale;
    const { meta, live, launch } = readLaunch();
    const eraseKeys = !enter && key === null && /^[\b\x7f]+$/.test(textValue);
    // The native guard can keep the name of a CLI that has since exited.
    let exited = composerAgentExited(launch) && resolveComposerTarget(launch) === "shell";
    let waitedForStartup = false;
    if (exited && ((textValue && !eraseKeys) || enter || key === "enter")) {
      const last = exitedCli(sessionId);
      const intended = last?.kind ?? resolveComposerAgentLabelKind({ ...launch, live: undefined, processTitle: undefined });
      if (!last?.hadConversation && !last?.exitRequested && monitoredAgent(intended)) {
        const next = textValue ? await nextPaneAgent(sessionId, intended).catch(() => undefined) : undefined;
        if (outOfTime()) return deadlineResult();
        if (!next) return startupTimeout(intended);
        launch.live = { ...live, liveAgentKind: next };
        exited = false;
        waitedForStartup = true;
      }
    }
    const shownAgent = resolveComposerAgentLabelKind(launch);
    const antigravity = shownAgent === "antigravity";
    const hasCtrlS = textValue.includes("\x13");
    const dedicatedAnswer = !enter && key === null && answering
      && (!hasCtrlS || /[^\s\x00-\x1f\x7f-\x9f]/.test(textValue));
    // These go through the four-revision answer writer. Preparing a new message
    // would reject the very prompt the caller is answering.
    const promptAnswer = dedicatedAnswer || (answering && !textValue);
    // Partial expectations have already failed. A saved launch kind cannot authorize Ctrl+S in a shell.
    const stashKey = !enter && key === null && guarded && textValue === "\x13"
      && (shownAgent === "claude" || shownAgent === "claude-codex") && isPaneAgentRunning(sessionId, shownAgent);
    const editingKeys = eraseKeys || stashKey;
    const messageBody = !imageAnswer && textValue.length > 0 && !dedicatedAnswer && !editingKeys;
    const ordinaryMessage = messageBody && (key === null || key === "enter");
    const recordSent = (sent: string) => {
      const label = turnLabelFrom(sent);
      if (enter || key === "enter") noteCliExitCommand(sessionId, label);
      recordRecentInputText(sessionId, sent);
      // agy keeps no record mycmux can read, so tab naming takes what went through here.
      if (antigravity && (enter || key === "enter")) {
        void import("../../lib/tabNames").then(({ tabNameIdentity }) => {
          const identity = target && tabNameIdentity({ ...target.tab, launchEnv: launch.launchEnv }, meta, live);
          return noteNamingText(sessionId, sent, identity?.kind === "agy" ? identity.agentSessionId : undefined, identity?.accountId);
        }).catch(() => undefined);
      }
      noteTurnSubmit(sessionId, label);
      clearTurnDraft(sessionId);
    };
    // Echo/output may advance the session revision after staging. Keep the
    // original epoch, attention, identity/source fences and input revision.
    let messageGuard: MessageSendGuard | undefined = staged ? { ...staged.guard, strictRevision: false } : undefined;
    const pendingPromptMessage = () => {
      const ask = currentSeat()?.ask;
      if (ask?.kind === "approval") return "タブを開いて、端末で許可するかどうかを選んでください。";
      // agy and Grok have no question card.
      if (ask?.kind === "input" && !antigravity && shownAgent !== "grok") return "質問には、タブの端末かダッシュボードの質問カードで答えてください。";
      return "タブを開いて、端末で質問や許可の依頼に答えてください。";
    };
    const messageRejected = (refusal: string, textWritten = false) => {
      const reason = refusal === "pending_prompt" && shownAgent === "claude"
        && (requestedLimit || currentSeat()?.kind === "limit") ? "limit_menu" : refusal;
      return {
        sent: false as const, reason, confirmed: false, enterWritten: false, textWritten,
        ...(sendingImages || waitingForAgent || (!textWritten && !staged && promptRefusals[reason]) ? { restoreDraft: true } : {}),
        message: promptRefusals[reason] ?? (sendingImages && (reason === "input_revision" || reason.startsWith("PTY_INPUT_REVISION_CONFLICT:"))
          ? "端末に入力があったため、送信を止めました。端末の入力欄を確認してください。"
          : reason === "pending_prompt" ? pendingPromptMessage()
          : "対象の状態が変わったため送信を止めました。再送せず、対象を確認してください。"),
      };
    };
    const matchesRecipient = () => args?.expectedAgentKind !== undefined
      ? matchesQuestionConversation(sessionId, args.expectedAgentKind, expectedAgentSessionId)
      : !!expectedAgentSessionId && readAgentSessionMappings([sessionId])
        .then(map => map[sessionId]?.session_id === expectedAgentSessionId).catch(() => false);
    // A pending question can prevent preparation from returning a guard at all.
    // Only report it to the sender if it still belongs to the pinned recipient.
    const checkedRefusal = async (reason: string, written = false) => {
      if (reason === "pending_prompt" && expectedAgentSessionId !== undefined && !await matchesRecipient()) {
        return messageRejected("target_changed", written);
      }
      if (reason === "pending_prompt" && !written && messageBody && shownAgent === "codex") {
        const state = useWorkspaceListStore.getState();
        const headless = peerRequest && peerPaneNeedsHeadlessRead(sessionId, state.workspaces, state.activeWorkspaceId);
        const issue = codexBodyRefusal((await readPaneSnapshot(sessionId, headless)).rows, sessionId);
        if (issue) return messageRejected(issue);
      }
      return messageRejected(reason, written);
    };
    // A completed reply still needs a record check on the first retry after a limit menu.
    const forgetResumedPrompt = () => {
      const saved = stoppedPrompts.get(sessionId);
      if (!saved) return false;
      const seat = currentSeat();
      const sameTab = saved.tabId === target?.tab.id;
      const active = seat?.turn_active || seat?.kind === "working";
      if (!sameTab || active) stoppedPrompts.delete(sessionId);
      return sameTab && active && saved.check !== "account";
    };
    const resumedLimit = forgetResumedPrompt();
    let pendingPrompt = hasCtrlS && (answerPrompt || currentSeat()?.kind === "needs_answer" || !!currentSeat()?.ask);
    if (pendingPrompt && !stashKey && !dedicatedAnswer) return checkedRefusal("pending_prompt");
    if (expectedAgentSessionId != null && (antigravity || exited || !expectedAgentSessionId.trim())) {
      return { ...messageRejected("target_changed"),
        message: "この AI では会話を確かめられません。送信先の端末を確認してください。" };
    }
    const imageNames: string[] = [];
    let images: Awaited<ReturnType<typeof codexImageParts>>;
    let codexImageCount: number | undefined;
    const imageLimit = (ms = IMAGE_PASTE_TIMEOUT_MS) =>
      Math.min(Date.now() + ms, (expiresAt ?? Infinity) - IMAGE_PASTE_PEER_RESERVE_MS);
    let attached = staged?.attached;
    let attachBy = attached ? imageLimit() : undefined;
    sendingImages = !!imageAnswer || !!attached;
    let kind = staged?.kind;
    if (imageAnswer) {
      if (!enter || guarded || !textValue || key !== null || shownAgent !== "codex" || args?.expectedAgentKind !== "codex"
        || imageAnswer.ptySessionId !== sessionId || imageAnswer.agentSessionId !== expectedAgentSessionId
        || !imageAnswer.promptEventId || !imageAnswer.promptHash) return messageRejected("target_changed");
      kind = "codex";
      images = await codexImageParts(textValue).catch(() => undefined);
      if (!images?.paths.length) return imageFailed();
    }
    let submitDelay = 0;
    let writtenAt = staged?.writtenAt ?? 0;
    let submitAfter = staged?.submitAfter ?? 0;
    if (ordinaryMessage || (hasCtrlS && !dedicatedAnswer && !pendingPrompt)) {
      // agy has no transcript to verify against, so the native guard only fences it.
      const agentTarget = !antigravity && resolveComposerTarget(launch) !== "shell";
      validateTarget();
      const preparation = monitoredAgent(shownAgent)
        ? await preparePaneMessage(sessionId, agentTarget, guarded, true)
        : await preparePaneMessage(sessionId, agentTarget, guarded);
      if (!preparation?.guard) {
        // A prompt can reach the native reader before the status feed.
        if (!stashKey || preparation?.reason !== "pending_prompt") return checkedRefusal(preparation?.reason ?? "unknown_session");
        pendingPrompt = true;
      } else if (ordinaryMessage) messageGuard = preparation.guard;
    }
    // A separate Enter must still match the original receipt. The native write
    // also checks that the conversation hasn't changed since that receipt.
    if (messageGuard && ((expectedAgentSessionId === null && messageGuard.agentMessage && !exited)
      || (expectedAgentSessionId !== undefined && expectedAgentSessionId !== messageGuard.agentSessionId)
      || (args?.expectedAgentKind !== undefined && args.expectedAgentKind !== messageGuard.agentKind))) {
      return messageRejected("target_changed");
    }
    // A guarded Ctrl-U clears a corrupt paste before the guard replaces it.
    const clearing = !enter && key === null && guarded && textValue === "\x15";
    // A guarded Ctrl-L repaints the screen. It waits like a body, but leaves none that waits for its Enter.
    const repainting = !enter && key === null && guarded && textValue === "\x0c";
    const hasBody = !!textValue && !editingKeys && !dedicatedAnswer && !clearing;
    // A text-plus-navigation request also writes a body, but uses the raw key path.
    // Image replies use the question guard since normal preparation rejects pending prompts.
    const bodyGuard = hasBody && !imageAnswer
      ? messageGuard ?? (await preparePaneMessage(sessionId, false))?.guard : undefined;
    const held = bodyGuard?.sendInProgress;
    if (held) return messageRejected("send_in_progress");
    if (hasBody && held === undefined && draft && draft.tabId === target?.tab.id && performance.now() - draft.writtenAt < DRAFT_HOLD_MS
      && (!messageGuard || draft.guard.sessionEpoch === messageGuard.sessionEpoch)) {
      const input = messageGuard?.inputRevision ?? await getSessionInputRevision(sessionId).catch(() => undefined);
      if (input === undefined || input === draft.guard.inputRevision + 1) {
        return messageRejected("send_in_progress");
      }
    }
    if (ordinaryMessage && messageGuard) {
      // What runs now outranks the native metadata, which lags behind a switch of CLIs.
      kind = exited || antigravity || live?.liveAgentKind || monitoredAgent(shownAgent)
        ? shownAgent : messageGuard.agentKind ?? shownAgent;
      if (kind === "codex" && messageGuard.agentMessage) textValue = expandCodexTabs(textValue);
      // A CR in plain API text acts like Enter. Keep terminal sequences and newline-only input intact.
      const plainMultiline = (monitoredAgent(kind) || antigravity) && /[\r\n]/.test(textValue)
        && /[^\t\r\n]/.test(textValue) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(textValue);
      if (plainMultiline) {
        textValue = textValue.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
        // Preserve agy's bracketed paste for multiple lines.
        if (antigravity && normalizeComposerText(textValue).includes("\n")) {
          textValue = buildComposerPayload({ text: textValue, target: "claude" }).body;
        }
      }
      const bracketed = textValue.startsWith("\x1b[200~") && textValue.endsWith("\x1b[201~");
      if (kind === "codex" && messageGuard.agentMessage) {
        try {
          // The sender of a guarded body counts one write before its Enter, so image paths stay in the text.
          const parts = guarded && !enter && key === null ? { body: textValue, paths: [] } : await codexImageParts(textValue);
          codexImageCount = parts?.paths.length;
          if (codexImageCount) images = parts;
        } catch {
          return imageFailed();
        }
        // codexImageParts already encodes the caption. Keep path separators intact for verification.
        if (plainMultiline && !images) textValue = textValue.replace(/\n/g, CODEX_LINE_BREAK);
        sendingImages = !!images;
        if (!bracketed || images) submitDelay = codexSubmitDelay(rawText);
      }
      if ((enter || key === "enter") && bracketed) {
        // Grok and other TUIs accept the same paste bytes, but not Claude's image markers.
        if (kind === "claude" || kind === "claude-codex") {
          const lines = textValue.slice(6, -6).split(/\r?\n/);
          for (let i = lines.length - 1; i >= 0 && IMAGE_PATH_LINE.test(lines[i]); i--) {
            imageNames.push(lines[i].split(/[\\/]/).pop()!.replace(/\s/g, ""));
          }
        }
      }
      if (guarded && (messageGuard.attentionId !== expectedAttentionId
        || messageGuard.sessionEpoch !== expectedSessionEpoch
        || messageGuard.sessionRevision !== expectedSessionRevision
        || messageGuard.inputRevision !== expectedInputRevision)) return messageRejected("stale_expectations");
    }
    if (staged && staged.tabId !== target?.tab.id) return messageRejected("target_changed");
    // A late Enter must not borrow the input revision of a newer draft.
    if (staged && expectedInputRevision !== undefined && expectedInputRevision !== staged.guard.inputRevision + 1) {
      return messageRejected("input_revision");
    }
    // A later, independently guarded Enter can see an owner first identified
    // during startup. Keep every known field and require the full current lock.
    if (staged?.refreshIdentity && guarded && expectedAgentSessionId === undefined) {
      const fresh = (await preparePaneMessage(sessionId, true, true).catch(() => null))?.guard;
      if (outOfTime()) return deadlineResult();
      if (fresh && fresh.sessionEpoch === expectedSessionEpoch && fresh.inputRevision === expectedInputRevision
        && fresh.sessionRevision === expectedSessionRevision && fresh.attentionId === expectedAttentionId
        && fresh.attentionId === staged.guard.attentionId && sameMessageTarget(staged.guard, fresh, true)
        && (!unboundCodex(staged.guard) || codexOwnerMatchesProcess(fresh))) {
        staged.guard = continuedMessageGuard(staged.guard, fresh);
        staged.refreshIdentity = false;
        messageGuard = { ...staged.guard, strictRevision: false };
      }
    }
    const submittedText = staged?.text ?? textValue;
    const intended = kind ?? shownAgent;
    const requiredAgent = monitoredAgent(intended) && ((textValue && !eraseKeys) || enter || key === "enter")
      ? intended : undefined;
    const claudeBody = ordinaryMessage && (requiredAgent === "claude" || requiredAgent === "claude-codex");
    const plainClaudeBody = claudeBody && /[^\t\r\n]/.test(textValue) && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(textValue);
    // Keep enough time for the normal echo budget, the Enter IPC and its
    // confirmation. A progressing paste can still run longer than estimated.
    let bodyBy: number | undefined;
    if (submitDelay && replyBy !== undefined) {
      const budget = replyBy - requestedAt - 2_000;
      if (budget <= CODEX_PASTE_FALLBACK_MS) return deadlineResult();
      if (submitDelay >= budget) {
        const maxChars = Math.ceil(budget / CODEX_MS_PER_CHAR) - 1;
        return { sent: false as const, reason: "text_too_long", maxChars, confirmed: false, textWritten: false, enterWritten: false,
          message: `文が長いため、書き込んでいません。この送り方で送れるのは ${maxChars.toLocaleString("ja-JP")} 字までです。短く分けるか、ファイルに保存して場所を伝えてください。` };
      }
      // At the exact limit only 1–3 ms remain. Allow preparation to use up to
      // 500 ms of the reserve, keeping the caller's reply deadline unchanged.
      bodyBy = requestedAt + Math.max(500, budget - Math.max(CODEX_PASTE_FALLBACK_MS, submitDelay));
    }
    if (bodyBy !== undefined && Date.now() >= bodyBy) return deadlineResult();
    let continuations = staged?.continuations ?? 0;
    const requireEmptyPrompt = staged?.requireEmptyPrompt || args?.requireEmptyPrompt === true || args?.resumeFromLimit === true;
    if (requireEmptyPrompt && !requiredAgent) return messageRejected("prompt_unavailable");
    if (args?.resumeFromLimit === true && requiredAgent !== "claude") return messageRejected("target_changed");
    const rememberPrompt = (check: StoppedPrompt, guard = messageGuard) => {
      stoppedPrompts.set(sessionId, { check, tabId: target?.tab.id, epoch: guard?.sessionEpoch,
        conversation: guard?.agentSessionId, seenAt: Date.now(),
        source: check === "menu" ? guard?.source : undefined });
    };
    const guardDeadlineMs = typeof args?.guardDeadlineMs === "number" ? expiresAt : undefined;
    // The composer sets the typed line aside before it sends, and hands it over.
    const typedAndKept = () => {
      const { text, inPaste } = terminalDraft ?? sessionDraft(sessionId);
      return inPaste || !!text.trim();
    };
    const writeBytes = async (data: string, revision?: number, justRead?: string[], finalBodyPart = true) => {
      let rejected: Awaited<ReturnType<typeof writePaneBytes>>;
      // A new Codex can acquire its kind, conversation and owner in separate observations.
      const firstCodexEnter = requiredAgent === "codex" && expectedAgentSessionId === undefined
        && (textWritten || !!staged) && messageGuard && revision === messageGuard.inputRevision + 1
        && unboundCodex(messageGuard);
      while (true) {
        // Answers and navigation bypass message preparation, including keys
        // without the four revision fields. Check each write after queueing.
        if (!messageGuard && (expectedAgentSessionId !== undefined || (guarded && args?.expectedAgentKind !== undefined))) {
          if (!await matchesRecipient()) return messageRejected("target_changed", textWritten);
        }
        if (outOfTime()) return deadlineResult();
        if (messageGuard) {
          try {
            validateTarget();
            if (submitAfter && revision === messageGuard.inputRevision + 1) {
              // Even a timed-out paste must not select an item. Check again
              // after a native refusal, since refreshing the guard can block.
              const { rows } = attached && attachBy !== undefined
                ? await readCodexImageSnapshot(sessionId, preferHeadless, attachBy)
                : await readPaneSnapshot(sessionId, preferHeadless);
              if (codexMenuSelected(rows, submittedText)) return checkedRefusal("pending_prompt", true);
              if (rows && opensCodexQuestion(rows)) return messageRejected("question_open", true);
              if (attached && !sameCodexImagePrompt(attached.prompt, codexPrompt(rows),
                !rows?.some(codexPromptRow))) return imageFailed();
              validateTarget();
            }
          } catch {
            return outOfTime() ? deadlineResult() : messageRejected("target_changed", textWritten);
          }
        }
        let writeGuard: MessageSendGuard | undefined = messageGuard;
        let checkedAccount = false;
        const checkClaudePrompt = requiredAgent === "claude" && !promptAnswer;
        if (checkClaudePrompt && (resumedLimit || forgetResumedPrompt())) {
          return messageRejected("already_running", textWritten);
        }
        // A raw Enter without a staged receipt still needs a live process.
        if (requiredAgent && !writeGuard && !guarded) {
          const prepared = await preparePaneMessage(sessionId, true, false, true);
          if (!prepared.guard) return checkedRefusal(prepared.reason ?? "unknown_session", textWritten);
          writeGuard = prepared.guard;
          if (requiredAgent !== "codex") justRead = undefined;
        }
        const beforeText = hasBody && !textWritten;
        // A reply that is being drawn can hide the editor, and a busy PC can miss a read. Neither means
        // that the editor is empty, so look again, and in the end go by what was typed.
        const lookBy = Math.min(Date.now() + UNSENT_EDITOR_WAIT_MS,
          (bodyBy ?? replyBy ?? expiresAt ?? Infinity) - SEND_SNAPSHOT_TIMEOUT_MS);
        if (requiredAgent === "codex" && beforeText) {
          // A separate body write may not have needed a startup or echo snapshot.
          let rows = justRead ?? ready?.rows;
          if (!rows && !enter && key === null) rows = (await readPaneSnapshot(sessionId, preferHeadless)).rows;
          // A raw key uses the live write guard or the caller's four expectations.
          const draftGuard = writeGuard ?? bodyGuard ?? { sessionId, inputRevision: expectedInputRevision! };
          while (true) {
            // A tall draft may have pushed its opening rule and prompt above the normal tail.
            if (draftGuard.inputRevision && rows?.length === SEND_CONFIRM_LINES
              && !rows.some(codexPromptRow)
              && rows.slice(-5).some(row => /^─{3,}$/.test(row.trim()))) {
              rows = (await readPaneSnapshot(sessionId, preferHeadless, Date.now() + SEND_SNAPSHOT_TIMEOUT_MS)).rows ?? rows;
            }
            const issue = codexBodyRefusal(rows, sessionId);
            if (issue) return messageRejected(issue);
            if (codexDraftVisible(rows, draftGuard, terminalDraft)) return messageRejected("terminal_draft");
            if (!unsentInput(draftGuard) || codexEditorEmpty(rows, sessionId)) break;
            if (Date.now() >= lookBy) {
              if (typedAndKept()) return messageRejected("terminal_draft");
              break;
            }
            await waitForSendConfirmationPoll();
            rows = (await readPaneSnapshot(sessionId, preferHeadless)).rows ?? rows;
          }
        }
        // Enter to Claude Code is checked with the rest of its prompt below, and so is the menu of a limit.
        if (!promptAnswer && (requiredAgent === "claude" ? beforeText : requiredAgent === "claude-codex" && (hasBody || staged))) {
          justRead ??= (await readPaneSnapshot(sessionId, preferHeadless)).rows;
          // A staged API body has its own 70-second hold. Only a later edit can turn it into a user draft.
          const ownBody = draft && draft.tabId === target?.tab.id && draft.guard.sessionEpoch === writeGuard?.sessionEpoch
            && draft.guard.inputRevision + 1 === writeGuard?.inputRevision;
          while (true) {
            if (justRead && beforeText && claudeNotice(justRead)) return messageRejected("prompt_unavailable");
            if (requiredAgent && justRead && beforeText && claudeEnds(justRead)) return startupTimeout(requiredAgent);
            const asks = !!justRead && claudeAsks(justRead);
            if (justRead && asks) {
              const menu = claudeChoiceMenu(justRead.slice(-8));
              if (!menu) return checkedRefusal("pending_prompt", textWritten);
              if (requiredAgent === "claude-codex") return messageRejected(menu, textWritten);
            }
            if (!beforeText || !writeGuard || requireEmptyPrompt || ownBody
              || !(plainClaudeBody || (claudeBody && textValue.startsWith("\x1b[200~")))) break;
            if (justRead && claudeHasDraft(justRead, writeGuard)) return messageRejected("terminal_draft");
            if (asks || !unsentInput(writeGuard) || (justRead && claudeInput(justRead) !== undefined)) break;
            if (Date.now() >= lookBy) {
              if (typedAndKept()) return messageRejected("terminal_draft");
              break;
            }
            await waitForSendConfirmationPoll();
            justRead = (await readPaneSnapshot(sessionId, preferHeadless)).rows ?? justRead;
          }
        }
        const startup = waitedForStartup && requiredAgent !== "codex" && !!messageGuard?.agentMessage;
        if (requiredAgent && (checkClaudePrompt || requireEmptyPrompt || stashKey || startup)) {
          const saved = stoppedPrompts.get(sessionId);
          if (saved && (saved.tabId !== target?.tab.id
            || (messageGuard && ((saved.epoch != null && saved.epoch !== messageGuard.sessionEpoch)
              || (saved.conversation && messageGuard.agentSessionId && saved.conversation !== messageGuard.agentSessionId))))) {
            stoppedPrompts.delete(sessionId);
          }
          const previous = stoppedPrompts.get(sessionId)?.check;
          // A standalone Enter has no staged guard. Pin its input revision
          // before inspecting the editor, just as for a combined message.
          if (!writeGuard && (previous || requestedLimit || requireEmptyPrompt || currentSeat()?.kind === "limit")) {
            const prepared = await preparePaneMessage(sessionId, true, guarded, true);
            writeGuard = prepared?.guard ?? undefined;
            if (!writeGuard) return checkedRefusal(prepared?.reason ?? "unknown_session", textWritten);
            if (guarded && (writeGuard.attentionId !== expectedAttentionId || writeGuard.sessionEpoch !== expectedSessionEpoch
              || writeGuard.sessionRevision !== expectedSessionRevision || writeGuard.inputRevision !== expectedInputRevision)) {
              return messageRejected("stale_expectations", textWritten);
            }
            justRead = undefined;
          }
          const seat = currentSeat();
          // Without a record cursor, a reply ending after the menu still needs the full check.
          const menu = requiredAgent === "claude" && previous === "menu";
          const limit = requiredAgent === "claude" && (requestedLimit || previous === "limit"
            || seat?.kind === "limit" || writeGuard?.promptCheck === "limit"
            || (menu && saved && !saved.source && (seat?.turn_ended_at ?? 0) > saved.seenAt));
          const started = seat?.turn_active || seat?.kind === "working";
          const checkStash = stashKey && (pendingPrompt || seat?.kind === "needs_answer" || seat?.ask);
          const check = limit || menu ? "limit" : previous === "account" && !started ? "account"
            : requireEmptyPrompt ? "list" : checkStash ? "stash" : startup ? "startup" : undefined;
          if ((limit || menu) && started) {
            stoppedPrompts.delete(sessionId);
            return messageRejected("already_running", textWritten);
          }
          const submitted = textWritten || staged ? submittedText : undefined;
          let rows = (!check && justRead) || (await readPaneSnapshot(sessionId, preferHeadless)).rows || [];
          justRead = undefined;
          let issue = promptRefusal(rows, requiredAgent, check, submitted, writeGuard);
          // A dropped snapshot or an empty editor can precede the paste echo.
          // Never wait through a visible choice or a different draft.
          if (submitted !== undefined && (check === "limit" || check === "account")) {
            // An unrelated status redraw can end the initial settle wait early.
            const unused = Math.max(0, SEND_TEXT_SETTLE_TIMEOUT_MS - (performance.now() - writtenAt));
            const retryBy = Math.min(replyBy ?? expiresAt ?? Infinity, Date.now() + unused + SEND_TEXT_SETTLE_TIMEOUT_MS);
            while ((issue === "prompt_unavailable" || !rows.some(row => row.trim()))
              && Date.now() + SEND_SNAPSHOT_TIMEOUT_MS <= retryBy) {
              await waitForSendConfirmationPoll(SEND_SNAPSHOT_TIMEOUT_MS);
              if (outOfTime()) return deadlineResult();
              rows = (await readPaneSnapshot(sessionId, preferHeadless)).rows ?? [];
              issue = promptRefusal(rows, requiredAgent, check, submitted);
            }
          }
          if (issue) {
            if (limit) rememberPrompt("limit", writeGuard);
            else if (!menu && requiredAgent === "claude" && issue === "limit_menu") rememberPrompt("menu", writeGuard);
            const refusal = await checkedRefusal(issue, textWritten);
            return startup && !textWritten ? { ...refusal, restoreDraft: true } : refusal;
          }
          const latest = currentSeat();
          if (requireEmptyPrompt && (latest?.kind === "needs_answer" || latest?.ask)) return checkedRefusal("pending_prompt", textWritten);
          // A chooser can replace the editor after the body but before Enter.
          checkedAccount = check === "account";
          if (started && previous === "account") stoppedPrompts.delete(sessionId);
          if (writeGuard && requiredAgent === "claude") {
            const stalled = latest?.kind === "error" && (latest.error_reason === "result_not_taken" || latest.error_reason === "schedule_not_taken");
            if (limit || stalled) {
              writeGuard = { ...writeGuard, promptCheck: limit ? "limit" : "stalled" };
              if (messageGuard) messageGuard = writeGuard;
            } else if (menu && saved?.source) {
              // Check the interval since the menu, but prove delivery from the new send only.
              writeGuard = { ...writeGuard, promptCheck: "menu", source: saved.source };
            }
          }
        }
        if (bodyBy !== undefined && !textWritten && Date.now() >= bodyBy) {
          return waitedForStartup && requiredAgent ? startupTimeout(requiredAgent) : deadlineResult();
        }
        if (attachBy !== undefined && Date.now() >= attachBy) return imageFailed();
        if (outOfTime()) return deadlineResult();
        if (requiredAgent && (!isPaneAgentRunning(sessionId, requiredAgent, writeGuard)
          || (!textWritten && !staged && Date.now() >= requestedAt + AGENT_STARTUP_LIMIT_MS))) {
          return textWritten || staged ? messageRejected("target_changed", textWritten) : startupTimeout(requiredAgent);
        }
        try {
          // Echo can advance the screen revision before the next image or Enter.
          // Keep the caller's original guard for a separately submitted draft.
          if (textWritten && writeGuard?.strictRevision && !exited && (writeGuard.agentMessage || antigravity)) {
            writeGuard = { ...writeGuard, strictRevision: false };
          }
          submitting = enterOnly || (!!messageGuard && revision === messageGuard.inputRevision + 1);
          writing = true;
          // Only the last body part can start a hold. A following key must clear it.
          const options = guardDeadlineMs !== undefined || clearing || repainting || (!submitting && (!finalBodyPart || antigravity))
            ? { holdBody: hasBody && !repainting && !submitting && finalBodyPart && (!!writeGuard?.agentMessage || antigravity), guardDeadlineMs }
            : undefined;
          rejected = await writePaneBytes(sessionId, data, args, revision, validateTarget, writeGuard, options);
          writing = false;
          if (rejected?.reason === "send_deadline") {
            submitting = false;
            return deadlineResult();
          }
          // The native writer can spot the menu before the window receives the limit status.
          if (writeGuard && rejected?.reason === "limit_menu") rememberPrompt("limit", writeGuard);
          if (writeGuard?.promptCheck === "limit" || writeGuard?.promptCheck === "menu") {
            if (rejected?.reason === "already_running" || (!rejected && submitting)
              || (rejected?.reason === "limit_record_unavailable" && currentSeat()?.kind !== "limit")) {
              stoppedPrompts.delete(sessionId);
            }
          }
          if (!rejected && submitting) {
            enterWritten = true;
            if (checkedAccount) stoppedPrompts.delete(sessionId);
            else if (writeGuard?.promptCheck === "stalled") rememberPrompt("account");
            else if (stoppedPrompts.get(sessionId)?.check === "menu") stoppedPrompts.delete(sessionId);
          }
          submitting = false;
        } catch (error) {
          if (submitting) paneMessageDrafts.delete(sessionId);
          if (!writeGuard) throw error;
          if (submitting && writeGuard.promptCheck === "stalled") rememberPrompt("account", writeGuard);
          if (sendingImages && !submitting) {
            markPartialDraft(sessionId, writeGuard.sessionEpoch);
            return imageFailed();
          }
          return { sessionId, ok: false, confirmed: false, attempts: 1, outcome: "unknown", reason: "write_unconfirmed",
            textWritten, enterWritten: null, writeMayHaveOccurred: true,
            message: "入力を書き込んだ可能性があります。再送せず、対象の状態を確認してください。" };
        }
        // A refused write never reached the PTY. Only a first Codex Enter can
        // acquire missing identity under the caller's original expectations.
        if (!rejected || (rejected.reason !== "attention_id" && rejected.reason !== "target_changed")
          || !messageGuard?.agentMessage || continuations >= MAX_MESSAGE_CONTINUATIONS) break;
        const bindingCodex = firstCodexEnter && rejected.reason === "target_changed";
        if ((guarded || staged?.guard.strictRevision) && !bindingCodex) break;
        continuations++;
        try { validateTarget(); } catch { return outOfTime() ? deadlineResult() : messageRejected("target_changed", textWritten); }
        const fresh = await preparePaneMessage(sessionId, true, false, !!requiredAgent).catch(() => null);
        if (!fresh?.guard) return checkedRefusal(fresh?.reason ?? rejected.reason, textWritten);
        if (!sameMessageTarget(messageGuard, fresh.guard, rejected.reason === "target_changed")
          || (bindingCodex && (!codexOwnerMatchesProcess(fresh.guard) || !fresh.guard.agentMessage
            || fresh.guard.attentionId !== messageGuard.attentionId
            || (guarded && fresh.guard.attentionId !== expectedAttentionId)))) {
          return messageRejected("target_changed", textWritten);
        }
        if (fresh.guard.inputRevision !== revision) {
          if (staged || textWritten) paneMessageDrafts.delete(sessionId);
          return messageRejected(staged ? "stale_staged_draft" : "input_revision", textWritten);
        }
        messageGuard = continuedMessageGuard(messageGuard, fresh.guard);
      }
      // A refused Enter leaves the body in the editor. Only a write or a
      // conflict with the draft's own epoch/input proves it has moved on.
      if (!rejected || ((staged || textWritten) && (rejected.reason === "session_epoch"
        || rejected.reason === "input_revision" || rejected.reason.startsWith("PTY_INPUT_REVISION_CONFLICT:")))) {
        paneMessageDrafts.delete(sessionId);
      } else if ((staged || textWritten) && rejected.reason === "target_changed" && expectedAgentSessionId === undefined) {
        const pending = paneMessageDrafts.get(sessionId);
        if (pending?.guard.agentMessage && MESSAGE_IDENTITY.some(key => pending.guard[key] === null)) {
          pending.refreshIdentity = true;
        }
      }
      if (!rejected && messageGuard && revision === messageGuard.inputRevision) {
        textWritten = true;
        writtenAt = performance.now();
        if (submitDelay) submitAfter = writtenAt + submitDelay;
      }
      if (rejected && messageGuard) {
        if (rejected.reason === "agent_not_running" && requiredAgent && !textWritten && !staged) return startupTimeout(requiredAgent);
        const reason = staged && (rejected.reason === "input_revision"
          || rejected.reason.startsWith("PTY_INPUT_REVISION_CONFLICT:")) ? "stale_staged_draft" : rejected.reason;
        return checkedRefusal(reason, textWritten);
      }
      return rejected;
    };
    const keyBytes = key === null ? "\r" : SEND_KEY_BYTES[key];
    const bytes = textValue.length + (enter || key !== null ? keyBytes.length : 0);
    // A retained background xterm can be mounted and parsed but stop consuming
    // live output. Choose the owner's backend before the first snapshot and keep
    // that source for echo and Enter, so switching readers cannot confirm a send.
    const verificationState = useWorkspaceListStore.getState();
    const preferHeadless = peerRequest && peerPaneNeedsHeadlessRead(
      sessionId, verificationState.workspaces, verificationState.activeWorkspaceId,
    );
    // The PTY accepts writes while PowerShell is still launching Codex. A
    // startup guard must survive both the wait and the final editor check.
    let ready: PaneSnapshot | undefined;
    const partialEpoch = !dedicatedAnswer && !attached && requiredAgent === "codex" ? partialDraftEpoch(sessionId) : undefined;
    if (partialEpoch !== undefined) {
      // A bare Enter can also submit the previous partial paste.
      if (!messageGuard || partialEpoch === messageGuard.sessionEpoch) {
        const snapshot = images
          ? await readCodexImageSnapshot(sessionId, preferHeadless, Math.min(imageLimit(), bodyBy ?? Infinity))
          : await readPaneSnapshot(sessionId, preferHeadless);
        if (!emptyCodexEditor(snapshot.rows, sessionId)) {
          return { ...messageRejected("codex_draft_remaining"), restoreDraft: true,
            message: CODEX_DRAFT_REMAINING };
        }
      }
      markPartialDraft(sessionId);
    }
    if (requiredAgent && !staged && !imageAnswer) {
      const checkEditor = requiredAgent === "codex" && !!messageGuard?.agentMessage && (
        (expiresAt !== undefined && ordinaryMessage) || (!!submitDelay && (!messageGuard.inputRevision
          || messageGuard.agentSessionId === null || !isPaneAgentRunning(sessionId, requiredAgent))));
      // At the length limit only 500 ms of setup time remains. A borderless
      // editor needs a full quiet interval; echo and Enter still share replyBy.
      const startupBy = bodyBy === undefined ? replyBy ?? expiresAt
        : Math.max(bodyBy, requestedAt + CODEX_STARTUP_STABLE_MS + 500);
      if (requiredAgent === "codex") codexGuard = messageGuard;
      try {
        waitingForAgent = requiredAgent;
        const result = await waitForPaneAgent(sessionId, requiredAgent, {
          preferHeadless, validateTarget, expiresAt: startupBy, requestedAt, checkEditor, guard: messageGuard,
        });
        if (!result) return startupTimeout(requiredAgent);
        if (result.refusal) return messageRejected(result.refusal);
        ready = result.snapshot;
        if (bodyBy !== undefined && ready && !codexInputReady(ready.rows)) bodyBy = startupBy;
        if (messageGuard && (result.waited || messageGuard.foreground === null)) {
          waitedForStartup = true;
          validateTarget();
          const fresh = await preparePaneMessage(sessionId, true, guarded, true);
          if (!fresh?.guard) return checkedRefusal(fresh?.reason ?? "unknown_session");
          const next = fresh.guard;
          if ((result.observed && !sameForeground(result.observed, next))
            || !next.agentMessage || (next.agentKind != null && !sameAgentKind(requiredAgent, next.agentKind))
            || (!sameMessageTarget(messageGuard, next) && !sameMessageTarget(messageGuard, next, true))) {
            return messageRejected("target_changed");
          }
          if (guarded && (next.attentionId !== expectedAttentionId || next.sessionRevision !== expectedSessionRevision
            || next.inputRevision !== expectedInputRevision)) return messageRejected("stale_expectations");
          // Terminal replies do not count as edits. Even an empty-looking
          // editor can still be waiting to echo the user's keystroke.
          if (next.inputRevision !== messageGuard.inputRevision) return messageRejected("input_revision");
          if (requiredAgent === "codex") {
            codexGuard = next;
            sawCodexEditor(next, ready?.rows);
          }
          if (ready) {
            const snapshot = ready;
            ready = await readPaneSnapshot(sessionId, preferHeadless);
            validateTarget();
            const issue = requiredAgent === "codex" && codexBodyRefusal(ready.rows, sessionId);
            if (issue) return messageRejected(issue);
            if (expiresAt !== undefined && !codexInputReady(snapshot.rows) && ready.text !== snapshot.text) {
              return startupTimeout(requiredAgent);
            }
            if (!codexInputReady(ready.rows) && (codexInputReady(snapshot.rows) || ready.text !== snapshot.text)) {
              return borderlessCodexReady(snapshot.rows, sessionId)
                ? startupTimeout(requiredAgent) : messageRejected("input_revision");
            }
          }
          messageGuard = next;
        }
        if (ready && (messageGuard?.inputRevision || (expiresAt !== undefined && messageGuard?.source))
          && ready.rows?.some(codexPromptRow) && !emptyCodexEditor(ready.rows, sessionId)) {
          return { ...messageRejected("input_revision"), message: "Codex の入力欄に文があります。端末を確認してください。" };
        }
      } catch {
        return messageRejected("target_changed");
      } finally {
        waitingForAgent = undefined;
      }
    }
    if (messageGuard && codexImageCount !== undefined) messageGuard = { ...messageGuard, codexImageCount };
    const imageGuard = imageAnswer ? {
      sessionId, sessionEpoch: imageAnswer.ptyGeneration, inputRevision: imageAnswer.ptyInputRevision,
    } : messageGuard;
    if (images && imageGuard) {
      attachBy = imageLimit();
      if (!ready?.rows?.length) {
        ready = await readCodexImageSnapshot(sessionId, preferHeadless, Math.min(attachBy, bodyBy ?? Infinity));
      }
      const issue = !imageAnswer && codexBodyRefusal(ready.rows, sessionId);
      if (issue) return messageRejected(issue);
      if (!emptyCodexEditor(ready.rows, sessionId) && (imageAnswer || imageGuard.inputRevision || !codexInputReady(ready.rows)
        || /\[Image\s*#\d+\]/.test(codexPrompt(ready.rows)))) {
        return imageFailed();
      }
      // Keep every part on the original question. A successful part write
      // advances just the input revision and is never itself a submission.
      const writeAnswer = async (answer: InterventionExpectation, revision: number, part?: string) => {
        if (outOfTime() || attachBy === undefined || Date.now() >= attachBy) return imageFailed();
        try { validateTarget(); } catch { return messageRejected("target_changed", textWritten); }
        submitting = part === undefined;
        writing = true;
        const result = await sendIntervention({
          ...answer, interventionId: answer.interventionId + "-" + revision, ptyInputRevision: revision,
        }, part === undefined ? { type: "submitImageReply" } : { type: "replyImagePart", text: part })
          .catch(() => ({ type: "indeterminatePartial" as const }));
        writing = submitting = false;
        if (result.type === "indeterminatePartial" || result.type === "writtenAwaitingEvidence") {
          markPartialDraft(sessionId, answer.ptyGeneration);
          if (part !== undefined) return { ...imageFailed(), writeMayHaveOccurred: true };
          return { confirmed: false, writeMayHaveOccurred: true, message: interventionResultText(result) };
        }
        if (result.type !== "writtenUnconfirmed" && result.type !== "confirmed") {
          return { ...messageRejected("target_changed", textWritten), message: interventionResultText(result) };
        }
        if (part !== undefined) {
          textWritten = true;
          return null;
        }
        markPartialDraft(sessionId);
        enterWritten = true;
        return { confirmed: result.type === "confirmed", enterWritten, message: interventionResultText(result) };
      };
      const before = codexPrompt(ready.rows);
      const parts = images.body ? [images.body, ...images.paths] : images.paths;
      let previous = "";
      let imageProgressLimit: number | undefined;
      for (const [index, part] of parts.entries()) {
        if (Date.now() >= attachBy) return imageFailed();
        // Advance only for our own acknowledged writes. Keep the original
        // source fence and let the native input lock catch intervening keys.
        if (textWritten && messageGuard) messageGuard = { ...messageGuard, inputRevision: messageGuard.inputRevision + 1 };
        const receipt = messageGuard ?? { ...imageGuard, inputRevision: imageGuard.inputRevision + index };
        const caption = !textWritten && !!images.body;
        const rejected = imageAnswer ? await writeAnswer(imageAnswer, receipt.inputRevision, part)
          : await writeBytes(part, receipt.inputRevision, undefined, index === parts.length - 1);
        if (rejected) return rejected;
        markPartialDraft(sessionId, receipt.sessionEpoch);
        // The paths share one bounded wait, starting after the caption has settled.
        if (caption && codexSubmitDelay(part) >= CODEX_PASTE_FALLBACK_MS) attachBy = imageLimit(CODEX_PASTE_MAX_MS);
        if (!caption) imageProgressLimit ??= imageLimit(CODEX_PASTE_MAX_MS);
        const result = await waitForCodexPart(receipt, preferHeadless, attachBy,
          caption ? CODEX_PROMPT_QUIET_MS : CODEX_IMAGE_QUIET_MS,
          caption ? codexPromptMatcher(part) : (current, clipped) => codexImageAttached(previous, current, clipped),
          imageProgressLimit);
        if ("interrupted" in result) return result.interrupted ? messageRejected("input_revision", true) : imageFailed();
        attachBy = caption ? imageLimit() : result.deadline;
        previous = result.prompt;
      }
      if (imageAnswer) {
        const { rows } = await readCodexImageSnapshot(sessionId, preferHeadless, attachBy);
        if (codexMenuSelected(rows, submittedText) || !sameCodexImagePrompt(previous, codexPrompt(rows),
          !rows?.some(codexPromptRow))) return imageFailed();
        return writeAnswer(imageAnswer, imageGuard.inputRevision + parts.length);
      }
      attached = { before, prompt: previous };
    }
    const retainDraft = (guard: MessageSendGuard | undefined) => {
      if (!hasBody || repainting || !guard || (!guard.agentMessage && !antigravity)) return;
      if (paneMessageDrafts.size >= 128 && !paneMessageDrafts.has(sessionId)) {
        paneMessageDrafts.delete(paneMessageDrafts.keys().next().value!);
      }
      paneMessageDrafts.set(sessionId, { guard, text: textValue, tabId: target?.tab.id,
        writtenAt, submitAfter, continuations, kind, attached, requireEmptyPrompt });
    };
    if (!enter && key === null) {
      if (!attached) {
        if (textValue && !requiredAgent) await waitForFirstPrompt(sessionId, preferHeadless, expiresAt);
        const rejected = await writeBytes(textValue, messageGuard?.inputRevision ?? expectedInputRevision);
        if (rejected) return rejected;
      }
      retainDraft(messageGuard);
      return {
        sessionId,
        queuedBytes: new TextEncoder().encode(textValue).byteLength,
        unverified: true,
        note: SEND_UNVERIFIED_NOTE,
      };
    }

    const imageDeadline = imageNames.length ? imageLimit() : undefined;
    let beforeText = ready ?? await readPaneSnapshot(sessionId, preferHeadless, imageDeadline);
    if (imageDeadline !== undefined) {
      for (let retry = 0; retry < 2 && beforeText.text === null; retry++) {
        if (Date.now() + SEND_CONFIRM_POLL_MS >= imageDeadline) break;
        await waitForSendConfirmationPoll();
        beforeText = await readPaneSnapshot(sessionId, preferHeadless, imageDeadline);
      }
    }
    if (textValue && !requiredAgent) beforeText = await waitForFirstPrompt(sessionId, preferHeadless, expiresAt, beforeText);
    let imageNotice: { reason: string; message: string } | undefined;
    let beforeEnter = beforeText.text;
    let submitRows = beforeText.rows;
    let canConfirm = beforeEnter !== null;
    let targetMounted = beforeText.targetMounted;
    // A bound Codex session can lose even the prompt marker during a
    // view switch. Keep observing until the editor is readable again.
    const watchPrompt = !!submitDelay && !attached
      && (ready ? codexInputReady(ready.rows) || borderlessCodexReady(ready.rows, sessionId)
        : !!messageGuard?.agentSessionId || !!beforeText.rows?.some(codexPromptRow));
    if (textValue && !attached) {
      // Vim normal mode consumes plain text as commands. Frame the whole
      // external body like the composer without trimming spaces or wrapping raw keys.
      const body = expiresAt !== undefined && plainClaudeBody ? "\x1b[200~" + textValue + "\x1b[201~" : textValue;
      const rejected = await writeBytes(body, messageGuard?.inputRevision ?? expectedInputRevision, beforeText.rows);
      if (rejected) return rejected;
      textWritten = true;
    }
    if (textValue) retainDraft(messageGuard);
    // Streaming output can move indefinitely or briefly freeze during a
    // redraw. A readable Codex editor has its own completion signal.
    if (textValue && !watchPrompt && !attached) {
      const settled = await waitForTypedTextToSettle(sessionId, beforeText, preferHeadless, imageNames, imageDeadline);
      if (settled.imageTimeout) imageNotice = {
        reason: "image_load_unconfirmed",
        message: "画像の読み込みを確認できないまま Enter を送りました。端末の入力欄に文が残っていないか確認してください。自動では再送しません",
      };
      beforeEnter = settled.snapshot;
      submitRows = settled.rows;
      canConfirm = settled.settled && beforeEnter !== null;
      targetMounted = settled.targetMounted;
    }

    let inputRevision = messageGuard?.inputRevision ?? expectedInputRevision;
    if ((guarded || messageGuard) && (textValue || staged)) inputRevision = inputRevision === undefined ? undefined : inputRevision + 1;

    if (messageGuard?.agentMessage && !exited && !antigravity) {
      // Count echo polling and time between staged writes towards the same delay.
      const before = attached?.before ?? (staged ? "" : codexPrompt(beforeText.rows));
      // The original estimate survives a separate Enter, even if tab expansion changed the length.
      const timing = { writtenAt, submitAfter, long: Math.round(submitAfter - writtenAt) >= CODEX_PASTE_FALLBACK_MS };
      if (!attached && submitAfter && (!watchPrompt || timing.long)) {
        await waitForCodexSubmit(sessionId, submittedText, timing, before, preferHeadless, replyBy ?? expiresAt);
      }
      if (outOfTime()) return deadlineResult();
      const sawText = !!attached || !!submitAfter && await codexEchoBeforeEnter(
        sessionId, submittedText, before, preferHeadless, timing, watchPrompt, replyBy ?? expiresAt,
      );
      const rejected = await writeBytes(keyBytes, inputRevision, submitRows, false);
      if (rejected) return rejected;
      const submittedAt = Date.now();
      if (attached) markPartialDraft(sessionId);
      recordSent(submittedText);
      const submittedKind = kind ?? messageGuard.agentKind;
      if (submitAfter || submittedKind === "claude" || submittedKind === "claude-codex" || submittedKind === "grok") {
        const deliveryCheck: DeliveryCheck = { tabId: target?.tab.id, guard: messageGuard, text: submittedText, submittedAt,
          claudeBody,
          monitorAt: claudeBody && claudeReplyBy !== undefined && messageGuard.foreground
            && args?.replyTimeoutMs === undefined && args?.reply_timeout_ms === undefined ? submittedAt + 1_500 : undefined,
          codex: submitAfter ? { before, sawText, preferHeadless, attachedPrompt: attached?.prompt, requireEmptyPrompt } : undefined };
        // Enter is acknowledged. Only the receipt can time out from here.
        let receiptBy = Math.min(submittedAt + SEND_ENTER_CONFIRM_TIMEOUT_MS, expiresAt ?? Infinity);
        if (claudeBody && claudeReplyBy !== undefined) {
          clearTimeout(timer);
          receiptBy = Math.min(receiptBy, claudeReplyBy, replyBy ?? Infinity);
        }
        const message = await checkDelivery(deliveryCheck, receiptBy, validateTarget, claudeReplyBy !== undefined);
        if (message === null) return { sessionId, bytes, ok: true, confirmed: true, attempts: 1 };
        return { sessionId, bytes, ok: false, confirmed: false, attempts: 1,
          enterWritten: true, outcome: "unknown",
          ...(imageNotice ?? { reason: "submit_unconfirmed", deliveryCheck }) };
      }
      const polls = Math.ceil(SEND_ENTER_CONFIRM_TIMEOUT_MS / SEND_CONFIRM_POLL_MS);
      for (let poll = 0; poll < polls; poll += 1) {
        await waitForSendConfirmationPoll();
        try { validateTarget(); } catch { break; }
        const evidence = await verifyPaneMessage(messageGuard, submittedText).catch(() => null);
        if (evidence?.confirmed) return { sessionId, bytes, ok: true, confirmed: true, attempts: 1 };
      }
      return { sessionId, bytes, ok: false, confirmed: false, attempts: 1,
        enterWritten: true, outcome: "unknown", reason: "submit_unconfirmed", ...imageNotice };
    }

    // A moving screen says nothing about whether agy took the message.
    const unverifiable = antigravity && (enter || key === "enter")
      ? { reason: "delivery_unverifiable", message: AGY_UNVERIFIABLE_MESSAGE } : undefined;
    const rejected = await writeBytes(keyBytes, inputRevision, undefined, false);
    if (rejected) return rejected;
    if (submittedText) {
      recordSent(submittedText);
    }
    if (!canConfirm || beforeEnter === null) {
      return {
        sessionId,
        bytes,
        ok: false,
        confirmed: false,
        attempts: 1,
        enterWritten: true,
        outcome: "unknown",
        reason: unavailableSendReason(targetMounted),
        ...imageNotice,
        ...unverifiable,
      };
    }

    const advance = await waitForPaneToAdvance(sessionId, beforeEnter, targetMounted, preferHeadless);
    targetMounted = advance.targetMounted;
    if (advance.outcome === "advanced" && !unverifiable) {
      return { sessionId, bytes, ok: true, confirmed: true, attempts: 1 };
    }

    return {
      sessionId,
      bytes,
      ok: false,
      confirmed: false,
      attempts: 1,
      enterWritten: true,
      outcome: "unknown",
      reason: advance.outcome === "unavailable"
        ? unavailableSendReason(targetMounted)
        : "submit_unconfirmed",
      // An unchanged screen still means the Enter was probably not taken.
      ...(advance.outcome === "advanced" ? unverifiable : undefined),
    };
  });
  if (replyBy === undefined) return operation;
  // Retain the queue slot until the real operation settles. A late completion
  // cannot resume submission, even if it was waiting on another tab or an IPC.
  const timeout = new Promise<ReturnType<typeof deadlineResult>>(resolve => {
    timer = setTimeout(() => {
      expired = true;
      resolve(deadlineResult());
    }, Math.max(0, replyBy - Date.now()));
  });
  try { return await Promise.race([operation, timeout]); }
  finally { clearTimeout(timer); }
}

async function readPane(args: SocketArgs, peerRequest = false) {
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.read requires sessionId");
  const workspaceState = useWorkspaceListStore.getState();
  const workspaces = workspaceState.workspaces;
  const target = findTabBySessionId(workspaces, sessionId);
  if (target && isDeclaredTab(target.tab)) {
    throw new Error("pane.read cannot target a declared tab");
  }
  if (!isKnownPaneSession(workspaces, sessionId)) {
    throw new Error("pane.read session is not a known pane");
  }
  const preferHeadless = peerRequest && peerPaneNeedsHeadlessRead(sessionId, workspaces, workspaceState.activeWorkspaceId);
  return { sessionId, lines: await readPaneTail(sessionId, args?.lines, preferHeadless) };
}

/** Rows read while an application draws can lack what its screen shows, such as the line being typed. */
async function waitForWholeFrame(sessionId: string): Promise<void> {
  const until = performance.now() + WHOLE_FRAME_WAIT_MS;
  while ((isTerminalBufferWritePending(sessionId) || isTerminalDrawing(sessionId)) && performance.now() < until) {
    await waitForSendConfirmationPoll(5);
  }
}

export async function readPaneTail(
  sessionId: string,
  lines: unknown,
  preferHeadless = false,
  options?: { headlessFetchTimeoutMs?: number; purpose?: "observation"; isCurrent?: () => boolean },
): Promise<string[]> {
  if (options?.isCurrent && !options.isCurrent()) throw new Error("pane read lifetime changed");
  const { getTerminalBufferLines, isTerminalParsingCurrentOutput } = await import("../terminal/XTermWrapper");
  if (!preferHeadless) await waitForWholeFrame(sessionId);
  // Preserve parsed empty screens (including cleared TUIs), but never let an
  // unparsed prewarm/cache entry conceal backend output.
  if (!preferHeadless && isTerminalParsingCurrentOutput(sessionId)) {
    return getTerminalBufferLines(sessionId, clampPaneReadLines(lines));
  }

  const { readHeadlessBufferLines } = await import("../terminal/headlessBuffer");
  return readHeadlessBufferLines(sessionId, async (since) => {
    let snapshot;
    try {
      snapshot = since === undefined
        ? await getSessionScrollback(sessionId)
        : await getSessionScrollback(sessionId, since);
    } catch {
      throw new Error("no terminal buffer for session");
    }
    // An empty delta means the parsed screen is unchanged; an empty full ring
    // still has no screen to read, preserving the existing error contract.
    if (snapshot.data.byteLength === 0 && !snapshot.isDelta) throw new Error("no terminal buffer for session");
    return snapshot;
  }, clampPaneReadLines(lines), terminalSizeCache.get(sessionId), options?.headlessFetchTimeoutMs, options?.purpose, options?.isCurrent);
}

async function readPaneScreen(args: SocketArgs, peerRequest = false, expiresAt = Infinity) {
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const sessionId = socketArgString(args, "sessionId", "session_id");
  if (!sessionId) throw new Error("pane.screen requires sessionId");
  const state = useWorkspaceListStore.getState();
  const target = findTabBySessionId(state.workspaces, sessionId);
  if (target && isDeclaredTab(target.tab)) throw new Error("pane.screen cannot target a declared tab");
  if (!isKnownPaneSession(state.workspaces, sessionId)) throw new Error("pane.screen session is not a known pane");
  const isCurrent = () => {
    const workspaces = useWorkspaceListStore.getState().workspaces;
    const current = findTabBySessionId(workspaces, sessionId);
    return Date.now() < expiresAt && isKnownPaneSession(workspaces, sessionId)
      && (!target || (current?.tab.id === target.tab.id && !isDeclaredTab(current.tab)));
  };
  const preferHeadless = peerRequest && peerPaneNeedsHeadlessRead(sessionId, state.workspaces, state.activeWorkspaceId);
  return { sessionId, ...await readPaneScreenBuffer(sessionId, args?.scrollback, preferHeadless, isCurrent) };
}

async function readPaneCapture(args: SocketArgs, peerRequest = false, expiresAt = Infinity) {
  const [{ captureTerminalScreen }, { useWorkspaceListStore }, { currentPtyRead }] = await Promise.all([
    import("../terminal/terminalCapture"), import("../../stores/workspaceStore"), import("../../lib/ptyReadGeneration"),
  ]);
  const sessionId = socketArgString(args, "sessionId", "session_id");
  // Let pane.screen supply its existing validation and acquisition error words.
  const original = sessionId ? findTabBySessionId(useWorkspaceListStore.getState().workspaces, sessionId) : null;
  const generation = sessionId ? ptyReadGeneration(sessionId) : null;
  const isCurrent = () => {
    if (!sessionId) return true;
    const workspaces = useWorkspaceListStore.getState().workspaces;
    const current = findTabBySessionId(workspaces, sessionId);
    return Date.now() < expiresAt && currentPtyRead(sessionId, generation!)
      && isKnownPaneSession(workspaces, sessionId)
      && (!original || (current?.tab.id === original.tab.id && !isDeclaredTab(current.tab)));
  };
  // The initial guard belongs to pane.screen, so missing/declared targets keep
  // its exact error contract. Later guards also cover the PNG encoding window.
  let acquired = false;
  return captureTerminalScreen(async () => {
    const screen = await readPaneScreen({ ...args, scrollback: 0 }, peerRequest, expiresAt);
    acquired = true;
    return screen;
  }, args?.scale, () => !acquired || isCurrent());
}

export async function readPaneScreenBuffer(
  sessionId: string, scrollback: unknown, preferHeadless = false, isCurrent = () => true,
): Promise<TerminalScreenSnapshot> {
  const { getTerminalBufferScreen, isTerminalParsingCurrentOutput } = await import("../terminal/XTermWrapper");
  if (!isCurrent()) throw new Error("pane read lifetime changed");
  if (!preferHeadless && isTerminalParsingCurrentOutput(sessionId)) return getTerminalBufferScreen(sessionId, scrollback);
  const { readHeadlessBufferScreen } = await import("../terminal/headlessBuffer");
  return readHeadlessBufferScreen(sessionId, async since => {
    let snapshot;
    try {
      snapshot = since === undefined ? await getSessionScrollback(sessionId) : await getSessionScrollback(sessionId, since);
    } catch { throw new Error("no terminal buffer for session"); }
    if (snapshot.data.byteLength === 0 && !snapshot.isDelta) throw new Error("no terminal buffer for session");
    return snapshot;
  }, scrollback, terminalSizeCache.get(sessionId), TERMINAL_IPC_TIMEOUT_MS, isCurrent);
}

async function movePane(args: SocketArgs) {
  const sessionId = socketArgString(args, "sessionId", "session_id");
  const paneId = socketArgString(args, "paneId", "pane_id");
  if (Boolean(sessionId) === Boolean(paneId)) {
    throw new Error("pane.move requires exactly one of sessionId or paneId");
  }
  const toColumn = socketArgInteger(args, "toColumn", "to_column");
  const toRow = socketArgInteger(args, "toRow", "to_row");
  if (toColumn === undefined) throw new Error("pane.move requires integer toColumn");
  if (toRow === undefined) throw new Error("pane.move requires integer toRow");

  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  const workspaceState = useWorkspaceListStore.getState();
  const requestedWorkspaceId = socketArgString(args, "workspaceId", "workspace_id");
  const workspaces = requestedWorkspaceId
    ? workspaceState.workspaces.filter((workspace) => workspace.id === requestedWorkspaceId)
    : workspaceState.workspaces;
  if (requestedWorkspaceId && workspaces.length === 0) {
    throw new Error(`workspace not found: ${requestedWorkspaceId}`);
  }

  const match = paneId
    ? workspaces
      .map((workspace) => ({
        workspace,
        pane: workspace.panes.find((candidate) => candidate.id === paneId),
      }))
      .find((candidate) => candidate.pane)
    : findPaneBySessionId(workspaces, sessionId!);
  if (!match?.pane) {
    throw new Error(`pane not found: ${paneId ?? sessionId}`);
  }

  const splitColumns = useWorkspaceLayoutStore.getState().movePaneToPosition(
    match.workspace.id,
    match.pane.id,
    toColumn,
    toRow,
  );
  if (!splitColumns) throw new Error(`pane not found: ${match.pane.id}`);
  return {
    workspaceId: match.workspace.id,
    paneId: match.pane.id,
    splitColumns,
  };
}

/**
 * workspace.new — create an empty workspace for an external agent.
 *
 * Never moves the operator's foreground (dbfabc76): the new workspace is
 * created in the background and the caller is expected to follow up with
 * pane.spawn --split --workspace <id>, which starts a background PTY.
 * The one exception is a first workspace: with activeWorkspaceId still null
 * the workspace area renders nothing (AppShell hides the empty state as soon
 * as workspaceCount > 0), and there is no foreground to preserve.
 */
async function newWorkspace(args: SocketArgs) {
  const name = socketArgString(args, "name");
  if (!name) throw new Error("workspace.new requires name");
  const requestedGrid = socketArgString(args, "gridTemplateId", "grid_template_id", "grid");
  const [{ createWorkspaceAtCwd, DEFAULT_WORKSPACE_GRID, normalizeCwd }, { GRID_TEMPLATES }] = await Promise.all([
    import("../../lib/workspaceBootstrap"),
    import("../../lib/gridTemplates"),
  ]);
  if (requestedGrid && !Object.prototype.hasOwnProperty.call(GRID_TEMPLATES, requestedGrid)) {
    throw new Error(`unsupported workspace.new gridTemplateId: ${requestedGrid}`);
  }
  const gridTemplateId = (requestedGrid as keyof typeof GRID_TEMPLATES | undefined)
    ?? DEFAULT_WORKSPACE_GRID;
  const cwd = socketArgString(args, "cwd") ?? "";
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const bootstrapping = useWorkspaceListStore.getState().activeWorkspaceId === null;
  const workspaceId = createWorkspaceAtCwd(cwd, { name, gridTemplateId, activate: bootstrapping });
  const created = useWorkspaceListStore.getState().getWorkspace(workspaceId);
  if (!created) throw new Error("workspace.new could not read back the new workspace");
  return {
    workspaceId,
    name: created.name,
    gridTemplateId: created.gridTemplateId,
    cwd: normalizeCwd(cwd),
    panes: created.panes.map((pane) => ({ paneId: pane.id, sessionId: pane.sessionId })),
    activeWorkspaceId: useWorkspaceListStore.getState().activeWorkspaceId,
    foregroundChanged: bootstrapping,
  };
}

/**
 * workspace.close — let an agent tidy up a workspace it no longer needs.
 *
 * There is no dialog on this route, so the guard is structural instead: the
 * active workspace is refused, because removing it would hand the operator a
 * different workspace than the one they were looking at (dbfabc76). A human
 * closes the displayed workspace with its own close button.
 */
async function closeWorkspace(args: SocketArgs) {
  const workspaceId = socketArgString(args, "workspaceId", "workspace_id", "id");
  if (!workspaceId) throw new Error("workspace.close requires workspaceId");
  const { useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const workspace = useWorkspaceListStore.getState().getWorkspace(workspaceId);
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
  if (hasDirtyArtifactDrafts(workspace.panes.flatMap(pane => pane.tabs.map(tab => tab.id)))) {
    throw new Error(unsavedArtifactDraftError);
  }
  if (useWorkspaceListStore.getState().activeWorkspaceId === workspaceId) {
    throw new Error(
      "workspace.close refuses the active workspace: closing it would move the operator's foreground",
    );
  }
  if (workspace.panes.some(pane => pane.tabs.some(tab => tab.type === "browser" && tab.isDirty))) {
    throw new Error("workspace.close refuses unsaved document edits");
  }
  const { closeWorkspaceAfterConfirmation } = await import("../../lib/workspaceClose");
  const result = await closeWorkspaceAfterConfirmation(workspaceId, undefined, "cli");
  return {
    workspaceId,
    name: result.name,
    closedPanes: result.paneCount,
    closedTabs: result.tabCount,
    killedSessions: result.killedSessionIds.length,
    undoRecorded: result.undoRecorded,
    activeWorkspaceId: useWorkspaceListStore.getState().activeWorkspaceId,
    foregroundChanged: false,
  };
}

// Public socket names, including compatibility aliases. Dispatch and contracts share this table.
export const SOCKET_COMMAND_NAMES = [
  "account.switch",
  "account.use_reset_ticket",
  "account.usage",
  "usage",
  "inbox.post",
  "workspace.list",
  "list_workspaces",
  "workspace.select",
  "select_workspace",
  "workspace.rename",
  "rename_workspace",
  "workspace.new",
  "new_workspace",
  "workspace.close",
  "close_workspace",
  "pane.list",
  "list_panes",
  "pane.list_all",
  "pane.live_tails",
  "live_tails",
  "list_all_panes",
  "pane.spawn",
  "pane.spawn_tab",
  "pane.declare_tab",
  "pane.launch_declared",
  "pane.start_tab",
  "pane.activate_tab",
  "pane.restore_activation",
  "pane.close_tab",
  "pane.close_tabs",
  "pane.rename_tab",
  "pane.send_text",
  "pane.read",
  "pane.screen",
  "pane.capture",
  "pane.move",
  "web.open",
  "web.list",
  "web.focus",
  "web.navigate",
  "web.wait",
  "web.eval",
  "web.snapshot",
  "web.find",
  "web.click",
  "web.type",
  "web.key",
  "web.scroll",
  "web.upload",
  "web.screenshot",
  "web.downloads",
  "web.dialogs",
  "web.read",
  "web.close",
  "web.push",
] as const;
type SocketCommandName = (typeof SOCKET_COMMAND_NAMES)[number];

const layoutSocketCommands = new Set<SocketCommandName>([
  "workspace.new", "new_workspace", "workspace.close", "close_workspace",
  "workspace.rename", "rename_workspace",
  "pane.spawn", "pane.spawn_tab", "pane.declare_tab", "pane.launch_declared",
  "pane.start_tab", "pane.activate_tab", "pane.close_tab", "pane.close_tabs",
  "pane.rename_tab", "pane.move", "web.open", "web.focus", "web.close",
]);

export function isSocketLayoutMutation(cmd: string): boolean {
  return layoutSocketCommands.has(cmd as SocketCommandName);
}

async function runSocketLayoutOperation<T>(dispatch: () => Promise<T>): Promise<T> {
  const finish = beginLayoutOperation();
  if (!finish) throw new Error(SOCKET_LAYOUT_QUIT_REFUSAL);
  try {
    return await dispatch();
  } finally {
    finish();
  }
}

export async function handleSocketCommand(
  cmd: string, args: SocketArgs,
  execution?: Pick<PeerSocketCommandRequest, "context" | "expiresAt" | "preflightOnly">,
  socketDeadline?: number,
  terminalDraft?: InputLineDraft,
): Promise<unknown> {
  let claudeReplyBy: number | undefined;
  const dispatch = async (): Promise<unknown> => {
    if (cmd === "pane.send_text" && args?.guardDeadlineMs !== undefined) {
      if (typeof args.guardDeadlineMs !== "number" || !Number.isSafeInteger(args.guardDeadlineMs)) {
        throw new Error("pane.send_text guardDeadlineMs must be an integer");
      }
      socketDeadline = Math.min(socketDeadline ?? Infinity, args.guardDeadlineMs);
    }
    const context = execution
      ? { ...execution.context, deadline: Math.min(execution.context.deadline, execution.expiresAt) }
      : webPaneCommandContext(cmd);
    if (socketDeadline !== undefined) context.deadline = Math.min(context.deadline, socketDeadline);
    if (!execution && cmd === "pane.send_text" && socketDeadline !== undefined) {
      const timeout = optionalExpectationInteger(args, "reply_timeout_ms", "replyTimeoutMs");
      if (timeout !== undefined) context.deadline = Math.min(context.deadline, context.receivedAt + timeout);
      // Older relays stop reading after ten seconds. Include routing and writing.
      claudeReplyBy = Math.min(context.deadline - 500, timeout === undefined ? context.receivedAt + 8_000 : Infinity);
      context.claudeReplyBy = claudeReplyBy;
    }
    if (!execution) {
      const routed = await routeSocketCommand(cmd, args, context);
      if (routed) return routed.result;
    }
    const { usePaneMetadataStore, useUiStore, useWorkspaceListStore } = await import(
      "../../stores/workspaceStore"
    );
    if (execution) {
      if (Date.now() >= execution.expiresAt) throw new SocketCommandDeadlineError(cmd, "before_dispatch");
      const { windowLabel } = await import("../../lib/windowContext");
      socketCommandWindowsForRequest(cmd, args, useWorkspaceListStore.getState().workspaces, [], windowLabel());
      if (execution.preflightOnly) {
        if (cmd !== "pane.close_tabs") throw new Error("unsupported peer preflight command");
        await preflightCloseTabs(args);
        return {};
      }
    }
    const workspaceState = useWorkspaceListStore.getState();

    switch (cmd as SocketCommandName) {
      case "account.switch": {
        const { switchAccountForApi } = await import("../../lib/accountSwitchApi");
        return switchAccountForApi(args, context.deadline);
      }
      case "account.use_reset_ticket": {
        const { useResetTicketForApi } = await import("../../lib/accountResetTicketApi");
        return useResetTicketForApi(args, context.deadline);
      }
      case "inbox.post":
        return postInboxMessage(args);
      // Read-only: the account usage report mycmux already fetches for the Usage
      // tab. Exposed over the socket so an agent can see how much room each
      // registered CLI account has left without touching the credential store.
      case "account.usage":
      case "usage": {
        const { getAccountUsageForApi } = await import("../../lib/accountUsageApi");
        return getAccountUsageForApi(args);
      }

      case "workspace.list":
      case "list_workspaces":
        return {
          activeWorkspaceId: workspaceState.activeWorkspaceId,
          workspaces: workspaceState.workspaces.map((workspace) =>
            serializeWorkspaceForSocket(workspace, workspaceState.activeWorkspaceId),
          ),
        };

      case "workspace.select":
      case "select_workspace": {
        const workspaceId = socketArgString(args, "workspaceId", "workspace_id", "id");
        if (!workspaceId) throw new Error("workspace.select requires workspaceId");
        const workspace = workspaceState.getWorkspace(workspaceId);
        if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
        return {
          activeWorkspaceId: workspaceState.activeWorkspaceId,
          requestedWorkspaceId: workspaceId,
          foregroundChanged: false,
        };
      }

      case "workspace.rename":
      case "rename_workspace": {
        const workspaceId = socketArgString(args, "workspaceId", "workspace_id", "id");
        const name = socketArgString(args, "name");
        if (!workspaceId) throw new Error("workspace.rename requires workspaceId");
        if (!name) throw new Error("workspace.rename requires name");
        const workspace = workspaceState.getWorkspace(workspaceId);
        if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
        workspaceState.renameWorkspace(workspaceId, name);
        return { id: workspaceId, name };
      }

      case "workspace.new":
      case "new_workspace":
        return newWorkspace(args);

      case "workspace.close":
      case "close_workspace":
        return closeWorkspace(args);

      case "pane.list":
      case "list_panes": {
        const workspaceId = socketArgString(args, "workspaceId", "workspace_id", "id")
          ?? workspaceState.activeWorkspaceId
          ?? undefined;
        if (!workspaceId) throw new Error("pane.list requires an active workspace or workspaceId");
        const workspace = workspaceState.getWorkspace(workspaceId);
        if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
        const activePaneId = useUiStore.getState().activePaneId;
        const paneMetadata = usePaneMetadataStore.getState().metadata;
        const { liveTerms } = await import("../terminal/terminalCache");
        const [processSnapshot, lastOutputBySession] = await Promise.all([
          loadProcessMetadataSnapshot(),
          loadSessionOutputSnapshot(),
        ]);
        const serializationContext: PaneSocketSerializationContext = {
          activeSessionId: activePaneId,
          metadata: paneMetadata,
          processMetadata: processSnapshot.metadata,
          processMetadataAvailable: processSnapshot.available,
          lastOutputBySession,
          isTerminalMounted: (sessionId) => liveTerms.has(sessionId),
        };
        return {
          workspaceId,
          activePaneId,
          activeSessionId: activePaneId,
          ...serializeWorkspaceLayoutForSocket(workspace),
          panes: workspace.panes.map((pane) =>
            serializePaneForSocket(pane, serializationContext)
          ),
        };
      }

      case "pane.list_all":
      case "list_all_panes": {
        const { getWindowFragments } = await import("../../lib/ipc");
        const peers = otherWindowWorkspaces(
          await getWindowFragments("pane.list_all"), new Set(workspaceState.workspaces.map((ws) => ws.id)),
        );
        const activePaneId = useUiStore.getState().activePaneId;
        const paneMetadata = usePaneMetadataStore.getState().metadata;
        const { liveTerms } = await import("../terminal/terminalCache");
        const [processSnapshot, lastOutputBySession] = await Promise.all([
          loadProcessMetadataSnapshot(),
          loadSessionOutputSnapshot(),
        ]);
        const serializationContext: PaneSocketSerializationContext = {
          activeSessionId: activePaneId,
          metadata: paneMetadata,
          processMetadata: processSnapshot.metadata,
          processMetadataAvailable: processSnapshot.available,
          lastOutputBySession,
          isTerminalMounted: (sessionId) => liveTerms.has(sessionId),
        };
        return {
          activeWorkspaceId: workspaceState.activeWorkspaceId,
          activePaneId,
          activeSessionId: activePaneId,
          workspaces: [
            ...workspaceState.workspaces.map((workspace) => ({
              workspaceId: workspace.id,
              workspaceName: workspace.name,
              zoomedPaneId: workspace.panes.some(pane => pane.id === useUiStore.getState().zoomedPaneId)
                ? useUiStore.getState().zoomedPaneId : null,
              ...serializeWorkspaceLayoutForSocket(workspace),
            })),
            ...peers.map(({ workspace, windowLabel }) => ({
              workspaceId: workspace.id, workspaceName: workspace.name, windowLabel, zoomedPaneId: null,
            })),
          ],
          panes: [
            ...workspaceState.workspaces.flatMap((workspace) =>
              workspace.panes.map((pane) => serializePaneForSocket(pane, serializationContext, workspace))
            ),
            ...serializeOtherWindowPanes(peers, processSnapshot.metadata),
          ],
        };
      }

      case "pane.live_tails":
      case "live_tails": {
        const { getLiveTailsForApi } = await import("../../stores/liveTailStore");
        return getLiveTailsForApi();
      }

      case "pane.spawn":
      case "pane.spawn_tab":
        return cmd === "pane.spawn" ? spawnPane(args) : spawnTab(args);
      case "pane.declare_tab":
        return declareTab(args);
      case "pane.launch_declared":
        return launchDeclared(args);
      case "pane.start_tab":
        return startTab(args);
      case "pane.activate_tab":
        return activateTab(args);
      case "pane.restore_activation":
        return restoreActivation(args);
      case "pane.close_tab":
        return closeTab(args);
      case "pane.close_tabs":
        return closeTabs(args);
      case "pane.rename_tab":
        return renameTab(args);
      case "pane.send_text":
        return sendPaneText(args, execution || socketDeadline !== undefined ? context.deadline : undefined,
          !!execution, context.receivedAt, context.claudeReplyBy, terminalDraft);
      case "pane.read":
        return readPane(args, execution !== undefined);
      case "pane.screen":
        return readPaneScreen(args, execution !== undefined, execution?.expiresAt);
      case "pane.capture":
        return readPaneCapture(args, execution !== undefined, execution?.expiresAt);
      case "pane.move":
        return movePane(args);
      case "web.open":
        return openWebPane(args);
      case "web.list":
        return listWebPanes();
      case "web.focus":
        return focusWebPane(args, context);
      case "web.navigate":
      case "web.wait":
      case "web.eval":
      case "web.snapshot":
      case "web.find":
      case "web.click":
      case "web.type":
      case "web.key":
      case "web.scroll":
      case "web.upload":
      case "web.screenshot":
      case "web.downloads":
      case "web.dialogs":
        return automationWebPane(cmd, args, context);
      case "web.read":
        return readWebPane(args, context);
      case "web.close":
        return closeWebPane(args);
      case "web.push":
        return pushWebPane(args, context);
      default:
        throw new Error(`Unknown socket command: ${cmd}`);
    }
  };
  if (!execution && cmd === "pane.send_text") {
    const result = await dispatch();
    return withDeliveryCheck(result, claudeReplyBy);
  }
  return isSocketLayoutMutation(cmd)
    ? runSocketLayoutOperation(dispatch)
    : dispatch();
}
