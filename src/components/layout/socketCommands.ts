import { matchesQuestionConversation } from "../../lib/askQuestionPrompt";
import { hasDirtyArtifactDrafts, unsavedArtifactDraftError } from "../../stores/artifactDraftStore";
import { hasClaudeLaunchOptions, socketClaudeLaunchEnv } from "../../lib/claudeLaunchProfile";
import { applyTabAccountToLaunchEnv } from "../terminal/terminalLaunchParams";
import {
  writeToSession,
  writeToSessionGuarded,
  getWindowFragments,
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
import { buildTerminalPaneLaunch } from "../../lib/terminalPaneLaunch";
import { consumeCodexRestoreReason } from "../../lib/codexRestore";
import { otherWindowWorkspaces, requestPeerTabStart, serializeOtherWindowPanes, type TabStartResult } from "../../lib/socketTabWindows";
import {
  listenForPeerSocketCommandEvent, PEER_COMMAND_TIMEOUT_MS, requestPeerSocketCommand, SocketCommandDeadlineError,
  type PeerSocketCommandRequest, type SocketArgs,
} from "../../lib/socketCommandWindows";
import type { TerminalLaunchRequest } from "../terminal/terminalLaunchParams";
import { isDeclarableTarget, isDeclaredTab, isRestorableTab, type RestorablePaneTab } from "../../lib/tabLifecycle";
import { paneKindCapabilities, paneTabKind, isPersistentTab, canTransferTab } from "../../lib/paneKindCapabilities";
import type { PaneMetadata } from "../../stores/paneMetadataStore";
import { deriveEffectiveStatus } from "../../lib/notificationStatus";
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
import { usePaneMetadataStore as delegationMetadataStore } from "../../stores/paneMetadataStore";
import { delegationForCaller } from "../dashboard/delegationModel";
import { preparePaneMessage, writePaneMessage, verifyPaneMessage, type MessageSendGuard } from "../../lib/livebrief";
import { buildComposerPayload, composerAgentExited, normalizeComposerText, resolveComposerAgentLabelKind, resolveComposerTarget, shiftEnterSequence } from "../../lib/composerSend";
import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { TERMINAL_IPC_TIMEOUT_MS } from "../../lib/terminalDeadline";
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

function executePeerSocketCommand(request: PeerSocketCommandRequest): Promise<unknown> {
  return handleSocketCommand(request.cmd, request.args, request);
}

export function listenForPeerSpawns(ready: () => Promise<void> = async () => {}) {
  return listenForPeerSocketCommandEvent(request => request.cmd === "pane.spawn" || request.cmd === "pane.spawn_tab", executePeerSocketCommand, ready, SPAWN_EVENTS);
}

export function listenForPeerSocketCommands(ready: (request: PeerSocketCommandRequest) => Promise<void> = async () => {}) {
  return listenForPeerSocketCommandEvent(request => SOCKET_COMMAND_NAMES.includes(request.cmd as SocketCommandName)
    && socketCommandTargets(request.cmd, request.args).length > 0, executePeerSocketCommand, ready);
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
        display_name: tab.displayName ?? null,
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
        agentStatus: tabMetadata?.agentStatus ?? deriveEffectiveStatus(tabMetadata),
        agentStatusAt: tabMetadata?.agentStatusAt ?? null,
        agentStatusStale: !screenObserved,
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
  tab: RestorablePaneTab, launch: TerminalLaunchRequest,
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
    { backgroundOnly: true, reason: "background", restoreReason: launch.restoreReason },
  );
  if (launch.env?.MYCMUX_HANDOFF?.trim()) consumeHandoffLaunchEnv(tab.sessionId);
  if (launch.restoreReason) consumeCodexRestoreReason(tab.sessionId);
}

async function startTab(args: SocketArgs): Promise<TabStartResult> {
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
  const launch = buildTerminalPaneLaunch(target.pane, target.tab, agents);
  await attachBackgroundTabSession(target.tab, {
    command: launch.launchCommand, args: launch.launchArgs,
    restoreReason: launch.restoreReason,
    cwd: launch.paneCwd, env: launch.launchEnv,
  });
  return { started: true, sessionId };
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
    socketArgString(args, "anchorTabId", "anchor_tab_id"));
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
    socketArgString(args, "anchorTabId", "anchor_tab_id"));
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
  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import("../../stores/workspaceStore");
  const target = findTabById(useWorkspaceListStore.getState().workspaces, tabId);
  if (!target) throw new Error(`web tab not found: ${tabId}`);
  if (target.tab.type !== "web") throw new Error("web.close requires a web tab");
  cancelWebPaneCommandWaiters(tabId);
  useWorkspaceLayoutStore.getState().removeTabFromPane(target.workspace.id, target.pane.id, tabId);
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
    socketArgString(args, "anchorTabId", "anchor_tab_id"));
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

  const { useWorkspaceLayoutStore, useWorkspaceListStore } = await import(
    "../../stores/workspaceStore"
  );
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.sessionId === sessionId);
      if (!tab) continue;
      useWorkspaceLayoutStore.getState().setTabLabel(
        workspace.id,
        pane.id,
        tab.id,
        label,
      );
      return {
        workspaceId: workspace.id,
        paneId: pane.id,
        tabId: tab.id,
        sessionId,
        label: label.trim() || null,
      };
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
const SEND_ENTER_CONFIRM_TIMEOUT_MS = 1_200;
const SEND_SNAPSHOT_TIMEOUT_MS = 250;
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
    return { text: JSON.stringify(rows), targetMounted, compact, imageIds };
  } catch {
    return { text: null, targetMounted };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

// On ConPTY, Codex can echo a burst while Enter still means newline. At
// 20,000 characters the prompt can stay motionless for more than 20 seconds.
const CODEX_LINE_BREAK = shiftEnterSequence({ command: "codex" });
const CODEX_LONG_PASTE = 1_000;
const CODEX_PROMPT_QUIET_MS = 400;
const CODEX_IMAGE_QUIET_MS = 800;
const CODEX_PASTE_FALLBACK_MS = 8_000;
const CODEX_PASTE_MAX_MS = 60_000;

// Twice the slowest loaded ConPTY launch to an editable prompt (34.3808 s), rounded up.
const CODEX_STARTUP_TIMEOUT_MS = 68_762;

const CODEX_STARTUP_STABLE_MS = 3_000;

function codexStartupChoice(line: string): boolean {
  return /^(?:[›❯>]\s*)?\d+[.)]\s/.test(line.trim());
}

/** True when the marked row is a menu's choice, not the start or a quoted line of the message just written. */
function codexMenuSelected(rows: readonly string[] | undefined, text: string): boolean {
  if (!rows) return false;
  let active = rows.length - 1;
  while (active >= 0 && !/^[›❯>]/.test(rows[active].trimStart())) active--;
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

function codexWaitingForStartup(line: string): boolean {
  return /^Waiting for startup\b/i.test(line.trimStart());
}

function codexLoading(line: string): boolean {
  const row = line.trim();
  return codexWaitingForStartup(row) || (!/^[›❯>]/.test(row)
    && /^[\s\p{P}\p{S}]*loading(?:[\s\p{P}\p{S}]*\d+(?:\.\d+)?\s*(?:s|秒))?[\s\p{P}\p{S}]*$/iu.test(row));
}

function codexInputReady(rows: readonly string[] = []): boolean {
  // The launcher, scrollback and choice menus can all precede the editor.
  // Even the editor placeholder appears while Codex still says "loading".
  let bottom = rows.length - 1;
  while (bottom > 0 && !/^─{3,}$/.test(rows[bottom].trim())) bottom--;
  if (bottom < 1) return false;
  const line = rows[bottom - 1].trim();
  return /^›(?:\s|$)/.test(line) && !codexStartupChoice(line)
    && !rows.slice(Math.max(0, bottom - 5)).some(codexLoading);
}

let codexStartupWaiters = 0;

async function waitForCodexInput(
  sessionId: string, preferHeadless: boolean, validateTarget: () => void, expiresAt?: number,
): Promise<(PaneSnapshot & { waited?: boolean }) | null> {
  const deadline = Math.min(Date.now() + CODEX_STARTUP_TIMEOUT_MS, expiresAt ?? Infinity);
  let snapshot = await readPaneSnapshot(sessionId, preferHeadless);
  if (codexInputReady(snapshot.rows)) return snapshot;

  const { useToastStore } = await import("../../stores/toastStore");
  const toast = useToastStore.getState();
  const notice = expiresAt === undefined
    ? toast.pushToast("Codex の起動を待っています。", "info", undefined, undefined, CODEX_STARTUP_TIMEOUT_MS)
    : undefined;
  if (notice) codexStartupWaiters++;
  let stableSince = Date.now();
  try {
    while (true) {
      validateTarget();
      await waitForSendConfirmationPoll(Math.min(100, Math.max(0, deadline - Date.now())));
      if (Date.now() >= (expiresAt ?? Infinity)) return null;
      const current = await readPaneSnapshot(sessionId, preferHeadless);
      if (codexInputReady(current.rows)) return { ...current, waited: true };

      const now = Date.now();
      if (current.text !== snapshot.text) stableSince = now;
      snapshot = current;
      if (now >= deadline) {
        // A newer Codex may change the editor layout. Only fall back at
        // our own timeout, with a readable screen and the same write guard.
        const rows = current.rows ?? [];
        return now - stableSince >= CODEX_STARTUP_STABLE_MS && rows.some(row => row.trim())
          && !rows.some(row => codexStartupChoice(row) || codexLoading(row)) ? { ...current, waited: true } : null;
      }
    }
  } finally {
    // Identical actionless notices share a toast across concurrent tabs.
    if (notice && --codexStartupWaiters === 0) toast.dismissToast(notice);
  }
}

function codexEndsInImage(text: string): boolean {
  return IMAGE_PATH_LINE.test(text.split(CODEX_LINE_BREAK).pop()!);
}

function codexSubmitDelay(text: string): number {
  if (text.length < CODEX_LONG_PASTE) {
    const minimum = codexEndsInImage(text) ? CODEX_IMAGE_QUIET_MS : CODEX_PROMPT_QUIET_MS;
    return Math.max(minimum, text.length * 3);
  }
  // Bound the fallback when a background terminal has no readable prompt.
  return Math.min(CODEX_PASTE_MAX_MS, Math.max(CODEX_PASTE_FALLBACK_MS, text.length * 3));
}

function codexPrompt(rows: readonly string[] = [], shell = false): string {
  // A tall composer can push the leading › out of the last 24 rows.
  // Read up to the bottom rule, even if the pasted text contains another rule.
  let end = rows.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i].trim();
    // In shell mode the ! replaces the prompt marker, but is part of our input.
    if (row.startsWith("›") || (shell && row.startsWith("! "))) {
      const first = row.startsWith("›") ? row.slice(1).trimStart() : row;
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

function codexPromptMatcher(text: string, before: string): (prompt: string) => boolean {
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
  let images = 0;
  for (let i = lines.length - 1; i >= 0 && IMAGE_PATH_LINE.test(lines[i]); i--) images++;
  const previous = before.replace(/\s/g, "");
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
    if ((compact && shown === compact) || (unique && shown.endsWith(suffix))) return true;
    if (!images || !/\[Image#\d+\]$/.test(shown)) return false;
    const fresh = (shown.match(/\[Image#\d+\]/g) ?? []).filter(tag => !previous.includes(tag) && !compact.includes(tag));
    return new Set(fresh).size >= images;
  };
}

async function waitForCodexSubmit(
  sessionId: string, text: string, submitAfter: number, before: string,
  preferHeadless: boolean, expiresAt?: number,
): Promise<void> {
  const long = text.length >= CODEX_LONG_PASTE;
  // Under load even a short group of paths can outlast the minimum delay.
  const watchImage = !long && !!before && codexEndsInImage(text);
  const writtenAt = submitAfter - codexSubmitDelay(text);
  const hardLimit = writtenAt + CODEX_PASTE_MAX_MS;
  let limit = watchImage ? writtenAt + CODEX_PASTE_FALLBACK_MS : submitAfter;
  const matches = long || watchImage ? codexPromptMatcher(text, before) : undefined;
  const body = long && !codexEndsInImage(text) ? text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "") : "";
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
      if (quiet >= CODEX_PROMPT_QUIET_MS && (long || performance.now() >= submitAfter) && matches(current)) return;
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
  codex?: { before: string; sawText: boolean; preferHeadless: boolean };
  // The last successful read found the text waiting in the agent's queue.
  queued?: boolean;
}

function codexEcho(text: string, before: string) {
  const matches = codexPromptMatcher(text, before);
  const body = text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "");
  const shell = text.startsWith("!");
  return (rows?: string[]) => {
    const prompt = codexPrompt(rows, shell);
    const shown = prompt.replace(/\s/g, "");
    // The clipped fallback in codexPrompt is useful for timing a paste,
    // but a transcript line above a rule does not establish a visible input.
    if (!rows?.some(row => row.trimStart().startsWith("›") || (shell && row.trimStart().startsWith("! ")))) return "unavailable";
    if (prompt !== before && body && (shown === body || matches(prompt))) return "present";
    if (/^\d+[.)]\s/.test(prompt) || (shown && prompt !== before
      && (body.startsWith(shown) || (body && shown.includes(body))))) return "unavailable";
    return "clear";
  };
}

// A PTY write can finish well before Codex consumes the burst. Only time a
// quiet interval on the editor itself, including across a change of view.
async function codexEchoBeforeEnter(
  sessionId: string, text: string, before: string, preferHeadless: boolean, submitAfter: number,
  watchPrompt: boolean, expiresAt?: number,
): Promise<boolean> {
  const echo = codexEcho(text, before);
  const body = text.split(CODEX_LINE_BREAK).join("").replace(/\s/g, "");
  const chars = Array.from(body);
  const writtenAt = submitAfter - codexSubmitDelay(text);
  const hardLimit = writtenAt + CODEX_PASTE_MAX_MS;
  let limit = writtenAt + CODEX_PASTE_FALLBACK_MS;
  let previous: string | undefined;
  let changedAt = 0;
  let completeAt: number | undefined;
  const matches = codexPromptMatcher(text, before);
  while (true) {
    const { rows } = await readPaneSnapshot(sessionId, preferHeadless);
    const prompt = codexPrompt(rows, text.startsWith("!"));
    const marker = rows?.some(row => row.trimStart().startsWith("›"));
    // A tall editor can push the leading marker out of the snapshot. Its
    // unique end can time Enter, but cannot prove delivery afterwards.
    const present = echo(rows) === "present" || (!!prompt && prompt !== before
      && rows?.length === SEND_CONFIRM_LINES && !marker && matches(prompt));
    if (text.length >= CODEX_LONG_PASTE || codexEndsInImage(text)) return present;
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
  "sessionId" | "sessionEpoch" | "inputRevision" | typeof MESSAGE_IDENTITY[number]> & { tabId: string };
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
  check: DeliveryCheck, deadline: number, validateTarget?: () => void,
): Promise<string | null | undefined> {
  const { guard, text, codex } = check;
  // Claude, claude-codex and Grok have no reliable prompt reader. Only use their transcript.
  const echo = codex && codexEcho(text, codex.before);
  const background = !validateTarget;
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
        && later.inputRevision >= guard.inputRevision + 2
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
        const { sessionId, sessionEpoch, inputRevision, agentKind, agentSessionId, agentPid, agentStartedAt } = guard;
        const receipt = { tabId: check.tabId, sessionId, sessionEpoch, inputRevision,
          agentKind, agentSessionId, agentPid, agentStartedAt };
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
      if (background) {
        // Later reads can belong to another input, even on the same terminal.
        current = await preparePaneMessage(guard.sessionId, true);
        // Give the concurrent receipt a chance to disprove a stale echo.
        if (state === "present" && verifying && !finished) {
          await Promise.race([verifying, waitForSendConfirmationPoll(SEND_SNAPSHOT_TIMEOUT_MS)]);
        }
        if (!valid() || !current.guard || !sameMessageTarget(guard, current.guard)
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
          check.queued = !!evidence?.queued;
          if (evidence?.confirmed && valid()) finish(null);
        }).catch(() => {}).finally(() => { verifying = undefined; });
      }
      if (sample && !reading) {
        reading = true;
        void sample().catch(() => {}).finally(() => { reading = false; });
      }
    };
    schedule();
    const expire = () => {
      if (finished) return;
      if (Date.now() < deadline) timeout = setTimeout(expire, deadline - Date.now());
      else finish(check.queued ? SEND_QUEUED_MESSAGE : SEND_UNCONFIRMED_MESSAGE);
    };
    let timeout = setTimeout(expire, Math.max(0, deadline - Date.now()));
  });
}

// Keep the guard inside the app. A peer transports plain data back to the
// initiating window. Only a composer starts the delayed check, outside the send queue.
function withDeliveryCheck(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("deliveryCheck" in result)) return result;
  const { deliveryCheck, ...reply } = result;
  const check = deliveryCheck as DeliveryCheck;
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
): Promise<{ snapshot: string | null; settled: boolean; targetMounted: boolean; imageTimeout?: boolean }> {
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
    if (stableSamples >= 1) return { snapshot: current.text, settled: true, targetMounted };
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
const paneMessageDrafts = new Map<string, {
  guard: MessageSendGuard; text: string; tabId?: string; submitAfter: number; continuations: number; kind?: string;
}>();
const MAX_MESSAGE_CONTINUATIONS = 5;
const MESSAGE_IDENTITY = ["agentKind", "agentSessionId", "agentPid", "agentStartedAt"] as const;

function sameMessageTarget(original: MessageSendGuard, current: MessageSendGuard, fillingIdentity = false): boolean {
  if (original.sessionId !== current.sessionId || original.sessionEpoch !== current.sessionEpoch) return false;
  let filled = false;
  for (const key of MESSAGE_IDENTITY) {
    if (original[key] === current[key]) continue;
    if (!fillingIdentity || original[key] !== null || current[key] == null) return false;
    filled = true;
  }
  // A target_changed refusal with no new identity can also mean the source changed.
  return !fillingIdentity || filled;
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
): Promise<{ sent: false; reason: string } | null> {
  validateTarget();
  if (messageGuard) {
    const result = await writePaneMessage(messageGuard, data, expectedInputRevision === messageGuard.inputRevision + 1);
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
  // A numbered answer or navigation key bypasses ordinary message preparation.
  // Recheck the tab binding for every key after waiting in the write queue.
  if (args?.expectedAgentSessionId !== undefined || args?.expectedAgentKind !== undefined) {
    if (!await matchesQuestionConversation(sessionId, args.expectedAgentKind, args.expectedAgentSessionId)) {
      return { sent: false, reason: "target_changed" };
    }
    validateTarget();
  }
  const result = await writeToSessionGuarded(
    sessionId,
    data,
    expectedAttentionId,
    expectedSessionEpoch,
    expectedSessionRevision,
    expectedInputRevision,
  );
  return result.sent ? null : { sent: false, reason: result.reason ?? "ambiguous" };
}

async function sendPaneText(args: SocketArgs, expiresAt?: number, peerRequest = false, receivedAt = Date.now()) {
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
  const replyBy = expiresAt !== undefined && textValue && (enter || key === "enter") ? expiresAt - 500 : undefined;
  // Charge routing and hydration to elapsed time, not to the message length.
  const requestedAt = peerRequest && expiresAt !== undefined
    ? Math.max(receivedAt, expiresAt - PEER_COMMAND_TIMEOUT_MS) : receivedAt;
  let textWritten = false;
  let writing = false;
  let enterWritten = false;
  let expired = false;
  const startupTimeout = () => ({
    sent: false as const, reason: "codex_startup_timeout", confirmed: false, textWritten: false, enterWritten: false,
    message: "Codex の起動を確認できなかったため、文は書き込んでいません。",
  });
  const deadlineResult = () => writing || enterWritten
    ? { sessionId, ok: false, confirmed: false, attempts: 1, outcome: "unknown",
      reason: enterWritten ? "submit_unconfirmed" : "write_unconfirmed", writeMayHaveOccurred: true,
      textWritten, enterWritten: enterWritten || null,
      message: "書き込みを確認できません。再送せず、端末を確かめてください。" }
    : { sent: false as const, reason: "send_deadline", confirmed: false, textWritten, enterWritten: false,
      message: textWritten ? "本文は書き込みましたが、時間切れで Enter を送っていません。端末を確認してください。"
        : "時間切れのため、文は書き込んでいません。" };
  const validateTarget = () => {
    if (expired || (expiresAt !== undefined && Date.now() >= expiresAt)) throw new Error("pane.send_text owner request expired");
    const live = useWorkspaceListStore.getState().workspaces;
    const current = findTabBySessionId(live, sessionId);
    if (!isKnownPaneSession(live, sessionId) || (target && current?.tab.id !== target.tab.id)) {
      throw new Error("pane.send_text session is not a known pane");
    }
    if (current && isDeclaredTab(current.tab)) throw new Error("pane.send_text cannot target a declared tab");
    if (current && !paneKindCapabilities(current.tab).sendable) throw new Error("pane.send_text requires a terminal tab");
  };
  const operation = serializePaneSend(sessionId, async () => {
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
    const staged = !textValue && (enter || key === "enter")
      ? paneMessageDrafts.get(sessionId) : undefined;
    // A staged submit is single-use, including every refusal and unknown outcome.
    if (staged) paneMessageDrafts.delete(sessionId);
    const stale = staleSendTextFromFrontend(
      args,
      useSessionAttentionStore.getState().attentionBySession[sessionId],
      Boolean(staged),
    );
    if (stale) return staged ? { ...stale, textWritten: false, enterWritten: false, confirmed: false } : stale;
    const currentAttention = useSessionAttentionStore.getState().attentionBySession[sessionId];
    const dedicatedAnswer = !enter && key === null && guarded && expectedAttentionId != null
      && (currentAttention?.kind === "input" || currentAttention?.kind === "approval");
    const editingKeys = !enter && key === null && /^[\b\x7f]+$/.test(textValue);
    const ordinaryMessage = textValue.length > 0 && (key === null || key === "enter") && !dedicatedAnswer && !editingKeys;
    const { metadata, volatileMetadata } = delegationMetadataStore.getState();
    const meta = metadata[sessionId];
    const live = volatileMetadata[sessionId];
    const launch = { command: target?.tab.commandArgv?.[0] ?? meta?.processTitle ?? "",
      agentKind: target?.tab.agentKind ?? meta?.agentKind, agentId: target?.tab.agentId,
      launchEnv: target?.tab.launchEnv, processTitle: live?.processTitle, live };
    // The native guard can keep the name of a CLI that has since exited.
    const exited = composerAgentExited(launch) && resolveComposerTarget(launch) === "shell";
    const shownAgent = resolveComposerAgentLabelKind(launch);
    const antigravity = shownAgent === "antigravity";
    // agy takes several lines as one paste; the CLI and API callers send them bare.
    if (antigravity && ordinaryMessage && !textValue.includes("\x1b") && normalizeComposerText(textValue).includes("\n")) {
      textValue = buildComposerPayload({ text: textValue, target: "claude" }).body;
    }
    // Echo/output may advance the session revision after staging. Keep the
    // original epoch, attention, identity/source fences and input revision.
    let messageGuard: MessageSendGuard | undefined = staged ? { ...staged.guard, strictRevision: false } : undefined;
    const submittedText = staged?.text ?? textValue;
    const messageRejected = (reason: string, textWritten = false) => ({
      sent: false as const, reason, confirmed: false, enterWritten: false, textWritten,
      message: reason === "pending_prompt"
        // Grok's and agy's questions make no card.
        ? antigravity || shownAgent === "grok"
          ? "質問・承認への回答待ちです。対象のターミナルで回答してください。"
          : "質問・承認への回答待ちです。対象のターミナルか、ダッシュボードの質問カードから回答してください。"
        : "対象の状態が変わったため送信を止めました。再送せず、対象を確認してください。",
    });
    const imageNames: string[] = [];
    let kind = staged?.kind;
    let submitDelay = 0;
    let submitAfter = staged?.submitAfter ?? 0;
    if (ordinaryMessage) {
      paneMessageDrafts.delete(sessionId);
      // agy has no transcript to verify against, so the native guard only fences it.
      const agentTarget = !antigravity && resolveComposerTarget(launch) !== "shell";
      validateTarget();
      const preparation = await preparePaneMessage(sessionId, agentTarget, guarded);
      if (!preparation?.guard) return messageRejected(preparation?.reason ?? "unknown_session");
      messageGuard = preparation.guard;
      // The tab may still be showing a previous conversation on the same PTY.
      // Check its binding after the send queue, before writing the first byte.
      // Explicit null pins an unbound retry to a plain shell. An agent with
      // no observable conversation ID cannot prove it is still the recipient.
      if ((args?.expectedAgentSessionId === null && messageGuard.agentMessage && !exited)
        || (args?.expectedAgentSessionId !== undefined && args.expectedAgentSessionId !== messageGuard.agentSessionId)
        || (args?.expectedAgentKind !== undefined && args.expectedAgentKind !== messageGuard.agentKind)) {
        return messageRejected("target_changed");
      }
      // What runs now outranks the native metadata, which lags behind a switch of CLIs.
      kind = exited || antigravity || live?.liveAgentKind ? shownAgent : messageGuard.agentKind ?? shownAgent;
      const bracketed = textValue.startsWith("\x1b[200~") && textValue.endsWith("\x1b[201~");
      if (kind === "codex" && messageGuard.agentMessage && !bracketed) submitDelay = codexSubmitDelay(textValue);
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
    // Keep enough time for the normal echo budget, the Enter IPC and its
    // confirmation. A progressing paste can still run longer than estimated.
    const bodyBy = submitDelay && replyBy !== undefined
      ? replyBy - Math.max(CODEX_PASTE_FALLBACK_MS, submitDelay) - 2_000 : undefined;
    if (bodyBy !== undefined && requestedAt >= bodyBy) {
      return { sent: false as const, reason: "text_too_long", confirmed: false, textWritten: false, enterWritten: false,
        message: "文が長いため、時間内に送り切れません。文は書き込んでいません。短く分けるか、ファイルに保存して場所を伝えてください。" };
    }
    if (bodyBy !== undefined && Date.now() >= bodyBy) return deadlineResult();
    let waitedForStartup = false;
    let continuations = staged?.continuations ?? 0;
    const writeBytes = async (data: string, revision?: number) => {
      let rejected: Awaited<ReturnType<typeof writePaneBytes>>;
      while (true) {
        if (messageGuard) {
          try {
            validateTarget();
            if (submitAfter && revision === messageGuard.inputRevision + 1) {
              // Even a timed-out paste must not select an item. Check again
              // after a native refusal, since refreshing the guard can block.
              const { rows } = await readPaneSnapshot(sessionId, preferHeadless);
              if (codexMenuSelected(rows, submittedText)) return messageRejected("pending_prompt", true);
              validateTarget();
            }
          } catch {
            return messageRejected("target_changed", textWritten);
          }
        }
        if (bodyBy !== undefined && !textWritten && Date.now() >= bodyBy) {
          return waitedForStartup ? startupTimeout() : deadlineResult();
        }
        if (replyBy !== undefined && Date.now() >= replyBy) return deadlineResult();
        try {
          writing = true;
          rejected = await writePaneBytes(sessionId, data, args, revision, validateTarget, messageGuard);
          writing = false;
          if (!rejected && messageGuard && revision === messageGuard.inputRevision + 1) enterWritten = true;
        } catch (error) {
          if (!messageGuard) throw error;
          return { sessionId, ok: false, confirmed: false, attempts: 1, outcome: "unknown", reason: "write_unconfirmed",
            textWritten, enterWritten: null, writeMayHaveOccurred: true,
            message: "入力を書き込んだ可能性があります。再送せず、対象の状態を確認してください。" };
        }
        // Both refusals precede queue admission. Staged Enter relaxes
        // strictRevision, so also check the original caller's expectations.
        if (!rejected || (rejected.reason !== "attention_id" && rejected.reason !== "target_changed")
          || !messageGuard?.agentMessage || guarded || staged?.guard.strictRevision
          || continuations >= MAX_MESSAGE_CONTINUATIONS) break;
        continuations++;
        try { validateTarget(); } catch { return messageRejected("target_changed", textWritten); }
        const fresh = await preparePaneMessage(sessionId, true).catch(() => null);
        if (!fresh?.guard) return messageRejected(fresh?.reason ?? rejected.reason, textWritten);
        if (!sameMessageTarget(messageGuard, fresh.guard, rejected.reason === "target_changed")) {
          return messageRejected("target_changed", textWritten);
        }
        if (fresh.guard.inputRevision !== revision) {
          return messageRejected(staged ? "stale_staged_draft" : "input_revision", textWritten);
        }
        // Keep the original source offset and base input revision for both Enter and verification.
        // A conversation first identified now has neither; Enter is still unwritten,
        // so the fresh send time cannot admit an earlier input.
        messageGuard = { ...messageGuard, attentionId: fresh.guard.attentionId,
          agentKind: fresh.guard.agentKind, agentSessionId: fresh.guard.agentSessionId,
          agentPid: fresh.guard.agentPid, agentStartedAt: fresh.guard.agentStartedAt,
          firstRecordAfter: messageGuard.source ? messageGuard.firstRecordAfter
            : messageGuard.firstRecordAfter ?? fresh.guard.firstRecordAfter };
      }
      if (!rejected && messageGuard && revision === messageGuard.inputRevision) {
        textWritten = true;
        if (submitDelay) submitAfter = performance.now() + submitDelay;
      }
      if (rejected && messageGuard) {
        const reason = staged && (rejected.reason === "input_revision"
          || rejected.reason.startsWith("PTY_INPUT_REVISION_CONFLICT:")) ? "stale_staged_draft" : rejected.reason;
        return messageRejected(reason, textWritten);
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
    // terminal query can advance inputRevision before the first conversation.
    // After waiting, renew the input revision only on the same empty editor.
    let ready: PaneSnapshot | undefined;
    if (submitDelay && messageGuard && (!messageGuard.inputRevision || messageGuard.agentSessionId === null)) {
      try {
        const snapshot = await waitForCodexInput(sessionId, preferHeadless, validateTarget, bodyBy ?? expiresAt);
        if (!snapshot) return startupTimeout();
        ready = snapshot;
        if (snapshot.waited) {
          waitedForStartup = true;
          validateTarget();
          const fresh = await preparePaneMessage(sessionId, true, guarded);
          if (!fresh?.guard) return messageRejected(fresh?.reason ?? "unknown_session");
          const next = fresh.guard;
          if (!next.agentMessage || (next.agentKind != null && next.agentKind !== "codex")
            || (!sameMessageTarget(messageGuard, next) && !sameMessageTarget(messageGuard, next, true))) {
            return messageRejected("target_changed");
          }
          if (guarded && (next.attentionId !== expectedAttentionId || next.sessionRevision !== expectedSessionRevision
            || next.inputRevision !== expectedInputRevision)) return messageRejected("stale_expectations");
          ready = await readPaneSnapshot(sessionId, preferHeadless);
          validateTarget();
          // An unknown future layout permits the stable-screen fallback, but
          // cannot prove a changed input revision was just a terminal reply.
          if (!codexInputReady(ready.rows) && (codexInputReady(snapshot.rows) || ready.text !== snapshot.text
            || next.inputRevision !== messageGuard.inputRevision)) return messageRejected("input_revision");
          messageGuard = next;
        }
        // Nothing was typed into this terminal yet: what the editor shows is Codex's own hint.
        if (messageGuard.inputRevision && ready.rows?.some(row => row.trimStart().startsWith("›"))
          && !/^(?:Ask Codex(?: to do anything)?)?$/.test(codexPrompt(ready.rows))) {
          return { ...messageRejected("input_revision"), message: "Codex の入力欄に文があります。端末を確認してください。" };
        }
      } catch {
        return messageRejected("target_changed");
      }
    }
    if (!enter && key === null) {
      const rejected = await writeBytes(textValue, messageGuard?.inputRevision ?? expectedInputRevision);
      if (rejected) return rejected;
      if (messageGuard?.agentMessage) {
        if (paneMessageDrafts.size >= 128) paneMessageDrafts.delete(paneMessageDrafts.keys().next().value!);
        paneMessageDrafts.set(sessionId, { guard: messageGuard, text: textValue, tabId: target?.tab.id, submitAfter, continuations, kind });
      }
      return {
        sessionId,
        queuedBytes: new TextEncoder().encode(textValue).byteLength,
        unverified: true,
        note: SEND_UNVERIFIED_NOTE,
      };
    }

    const imageDeadline = imageNames.length ? Math.min(Date.now() + IMAGE_PASTE_TIMEOUT_MS,
      (expiresAt ?? Infinity) - IMAGE_PASTE_PEER_RESERVE_MS) : undefined;
    let beforeText = ready ?? await readPaneSnapshot(sessionId, preferHeadless, imageDeadline);
    if (imageDeadline !== undefined) {
      for (let retry = 0; retry < 2 && beforeText.text === null; retry++) {
        if (Date.now() + SEND_CONFIRM_POLL_MS >= imageDeadline) break;
        await waitForSendConfirmationPoll();
        beforeText = await readPaneSnapshot(sessionId, preferHeadless, imageDeadline);
      }
    }
    let imageNotice: { reason: string; message: string } | undefined;
    let beforeEnter = beforeText.text;
    let canConfirm = beforeEnter !== null;
    let targetMounted = beforeText.targetMounted;
    // A bound Codex session can lose even the prompt marker during a
    // view switch. Keep observing until the editor is readable again.
    const watchPrompt = !!submitDelay && !codexEndsInImage(textValue)
      && (ready ? codexInputReady(ready.rows)
        : !!messageGuard?.agentSessionId || !!beforeText.rows?.some(row => row.trimStart().startsWith("›")));
    if (textValue) {
      const rejected = await writeBytes(textValue, messageGuard?.inputRevision ?? expectedInputRevision);
      if (rejected) return rejected;
    }
    // Streaming output can move indefinitely or briefly freeze during a
    // redraw. A readable Codex editor has its own completion signal.
    if (textValue && !watchPrompt) {
      const settled = await waitForTypedTextToSettle(sessionId, beforeText, preferHeadless, imageNames, imageDeadline);
      if (settled.imageTimeout) imageNotice = {
        reason: "image_load_unconfirmed",
        message: "画像の読み込みを確認できないまま Enter を送りました。端末の入力欄に文が残っていないか確認してください。自動では再送しません",
      };
      beforeEnter = settled.snapshot;
      canConfirm = settled.settled && beforeEnter !== null;
      targetMounted = settled.targetMounted;
    }

    let inputRevision = messageGuard?.inputRevision ?? expectedInputRevision;
    if ((guarded || messageGuard) && (textValue || staged)) inputRevision = inputRevision === undefined ? undefined : inputRevision + 1;

    if (messageGuard?.agentMessage && !exited && !antigravity) {
      // Count echo polling and time between staged writes towards the same delay.
      const before = staged ? "" : codexPrompt(beforeText.rows);
      if (submitAfter && (!watchPrompt || submittedText.length >= CODEX_LONG_PASTE)) {
        await waitForCodexSubmit(sessionId, submittedText, submitAfter, before, preferHeadless, expiresAt);
      }
      const sawText = !!submitAfter && await codexEchoBeforeEnter(
        sessionId, submittedText, before, preferHeadless, submitAfter, watchPrompt, expiresAt,
      );
      const rejected = await writeBytes(keyBytes, inputRevision);
      if (rejected) return rejected;
      const submittedAt = Date.now();
      paneMessageDrafts.delete(sessionId);
      recordRecentInputText(sessionId, submittedText);
      noteTurnSubmit(sessionId, turnLabelFrom(submittedText));
      clearTurnDraft(sessionId);
      const submittedKind = kind ?? messageGuard.agentKind;
      if (submitAfter || submittedKind === "claude" || submittedKind === "claude-codex" || submittedKind === "grok") {
        const deliveryCheck: DeliveryCheck = { tabId: target?.tab.id, guard: messageGuard, text: submittedText, submittedAt,
          codex: submitAfter ? { before, sawText, preferHeadless } : undefined };
        const message = await checkDelivery(deliveryCheck,
          Math.min(submittedAt + SEND_ENTER_CONFIRM_TIMEOUT_MS, expiresAt ?? Infinity), validateTarget);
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
    if (!canConfirm || beforeEnter === null) {
      const rejected = await writeBytes(keyBytes, inputRevision);
      if (rejected) return rejected;
      if (textValue) {
        recordRecentInputText(sessionId, textValue);
        noteTurnSubmit(sessionId, turnLabelFrom(textValue));
        clearTurnDraft(sessionId);
      }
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

    const rejected = await writeBytes(keyBytes, inputRevision);
    if (rejected) return rejected;
    if (textValue) {
      recordRecentInputText(sessionId, textValue);
      noteTurnSubmit(sessionId, turnLabelFrom(textValue));
      clearTurnDraft(sessionId);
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
  let timer: ReturnType<typeof setTimeout> | undefined;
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

export async function readPaneTail(
  sessionId: string,
  lines: unknown,
  preferHeadless = false,
  options?: { headlessFetchTimeoutMs?: number; purpose?: "observation"; isCurrent?: () => boolean },
): Promise<string[]> {
  if (options?.isCurrent && !options.isCurrent()) throw new Error("pane read lifetime changed");
  const { getTerminalBufferLines, isTerminalParsingCurrentOutput } = await import("../terminal/XTermWrapper");
  // Preserve parsed empty screens (including cleared TUIs), but never let an
  // unparsed prewarm/cache entry conceal backend output.
  if (!preferHeadless && isTerminalParsingCurrentOutput(sessionId)) {
    return getTerminalBufferLines(sessionId, clampPaneReadLines(lines));
  }

  const [{ getSessionScrollback }, { readHeadlessBufferLines }, { terminalSizeCache }] = await Promise.all([
    import("../../lib/ipc"),
    import("../terminal/headlessBuffer"),
    import("../terminal/terminalCache"),
  ]);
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
  const [{ captureTerminalScreen }, { useWorkspaceListStore }, { ptyReadGeneration, currentPtyRead }] = await Promise.all([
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
  const [{ getSessionScrollback }, { readHeadlessBufferScreen }, { terminalSizeCache }] = await Promise.all([
    import("../../lib/ipc"), import("../terminal/headlessBuffer"), import("../terminal/terminalCache"),
  ]);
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
): Promise<unknown> {
  const dispatch = async (): Promise<unknown> => {
    const context = execution
      ? { ...execution.context, deadline: Math.min(execution.context.deadline, execution.expiresAt) }
      : webPaneCommandContext(cmd);
    if (!execution) {
      if (socketDeadline !== undefined) context.deadline = Math.min(context.deadline, socketDeadline);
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
          await getWindowFragments(), new Set(workspaceState.workspaces.map((ws) => ws.id)),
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
          !!execution, context.receivedAt);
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
  if (!execution && cmd === "pane.send_text") return withDeliveryCheck(await dispatch());
  return isSocketLayoutMutation(cmd)
    ? runSocketLayoutOperation(dispatch)
    : dispatch();
}
