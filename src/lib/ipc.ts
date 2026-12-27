import { claudeProfileIssue, type ClaudeLaunchProfile } from "./claudeLaunchProfile";
import { agentWireTrialBoot, publishTrialWindowFragment } from "./agentWireProduct";
import { invoke, Channel } from "@tauri-apps/api/core";
import type { PaneSendDraft } from "../stores/composerStore";
import { takeTerminalCommandEnv } from "./terminalShellCommand";
import { isGrokContinueCommand } from "./grokFork";
import { withoutImageMarks } from "./imageMarks";
import { buildAgentRecoveryLaunch } from "../components/terminal/terminalLaunchParams";
import { beginPtyReadTransition, currentPtyRead, finishPtyReadTransition, ptyReadGeneration, retainPtyReads, validatePtySnapshot } from "./ptyReadGeneration";
export {
  setDshExperimentEnabled, startDshExperiment, getDshExperimentStatus, readDshExperiment,
  sendDshPrompt, cancelDshPrompt, answerDshPermission, closeDshSession, stopDshOwnedProcess,
  type DshRunRef, type DshRead, type DshState, type DshDelivery,
  type DshStartRequest, type DshPromptRequest, type DshPermissionAnswer,
} from "./agentAdapterApi";
import { PtyOutputChannel } from "./ptyOutputChannel";
import { queueTerminalOutputObservation } from "../stores/terminalObservationStore";
import { withTerminalDeadline, TERMINAL_ATTACH_TIMEOUT_MS } from "./terminalDeadline";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  beginSessionAttach,
  getCurrentSessionEpoch,
  type FrontendDataBatch,
} from "./attachEpoch";
import {
  decodeFrontendDataBatch,
  decodeScrollbackSnapshot,
  type BinaryScrollbackSnapshot,
} from "./terminalWire";
import type { AgentSessionKind, ArtifactSourceKind, ThemeTweaks, TurnMarkPersistSnapshot } from "../types";
import type { OnlineSavepointEntry } from "../components/online/onlineSavepoints";
import { clearSessionDormancy, markSessionFrontendActivity, markSessionStarted, type DormancyWork } from "./agentDormancy";
import { windowLabel, hasWindowRole, setWindowRole } from "./windowContext";
import { macPrewarmAttachGuard, macPrewarmSessionOwned, captureSessionAttachment, sameAttachmentContext, failTearoutSessionAttachment, type AttachmentContext, type SessionAttachmentAttempt, type SessionAttachmentResult } from "./tearout/sessionAttachment";
import { needsCodexNoticePreparation, invalidateCodexRestoreNotice, codexRestoreNoticeEpoch, codexRestoreNoticeRevision, confirmPtyExit } from "./codexRestoreLifecycle";
import type { ResetTickets, ResetTicketOutcome } from "./resetTickets";

export { getCurrentSessionEpoch, type FrontendDataBatch };

interface SessionIdArgs { sessionId: string }
interface WorkspaceIdArgs { workspaceId: string }
interface WorkspaceScrollbackArgs extends WorkspaceIdArgs { sessionIds: string[] }
interface PathArgs { path: string }
interface SourcePathArgs { sourcePath: string }
interface BundleDirArgs { bundleDir: string }
interface DuplicateAgentSessionArgs {
  kind: AgentSessionKind;
  sessionId: string;
  cwd?: string;
}
interface CreateSessionArgs {
  sessionId: string;
  command: string;
  args: string[];
  cols: number;
  rows: number;
  onData: Channel<ArrayBuffer>;
  backgroundOnly?: boolean;
  attachReason?: string;
  restoreConfirmed?: boolean;
  restoreReason?: "saved-codex-pane";
  grokTabsReady?: boolean;
  grokNoTurnsSince?: number;
  attachmentContext?: AttachmentContext;
  cwd: string | null;
  env: Record<string, string> | null;
}
interface AckFrontendDataArgs extends SessionIdArgs { generation: number; seq: number; bytes: number }
interface SetFrontendVisibleArgs extends SessionIdArgs { visible: boolean; channelId?: number }
interface SetAppFrontendVisibleArgs { visible: boolean }
interface WriteToSessionArgs extends SessionIdArgs { data: string; terminalReply?: boolean; promptAnswer?: boolean }
interface ResizeSessionArgs extends SessionIdArgs { cols: number; rows: number }
interface ArtifactUriArgs extends SessionIdArgs { uri: string }
interface SaveEditableArtifactArgs extends SourcePathArgs {
  sourceKind: ArtifactSourceKind;
  content: string;
  markdownInput?: "source" | "htmlFragment";
  expectedMtimeMs?: number;
  expectedSourceRevision?: number;
  expectedSourceIdentity?: string;
  previewPath?: string;
}
interface ExportSavepointTransferArgs extends BundleDirArgs { destinationPath: string }
interface PublishSavepointArgs {
  cwd: string;
  agentKind: "claude" | "codex" | "claude-codex";
  agentSessionId: string;
  claudeSessionId: string | null;
  summary: string | null;
  nextStep: string | null;
  /** Scope the progress stream to the window that started the publish. */
  windowLabel: string | null;
}
interface FinalizeSavepointArgs extends PublishSavepointArgs { closedReason: SavepointCloseReason }
interface CrsmListSessionsArgs {
  query: string | null;
  limit: number;
  refresh: boolean;
  autoRefresh: boolean;
  scope?: "launcher" | "deep";
  launcherKinds?: CrsmSessionEntry["kind"][];
}
interface CrsmCreateHandoffArgs {
  sessionId: string;
  fromKind: CrsmSessionEntry["kind"];
  targetKind: CrsmHandoffTarget;
  recentTurns: number;
}
interface SessionIdsArgs { sessionIds: string[] }
interface SavePersistentDataArgs { data: PersistentData; selectionChanged?: true; finalSave?: true }
interface SocketResponseArgs { id: number; result: any; error: string | null }
interface CandidatesArgs { candidates: string[] }
interface PathsArgs { paths: string[] }
interface UriArgs { uri: string }
interface CaptureCliAccountArgs { provider: SwitchableCliProvider; label?: string }
interface SwitchCliAccountArgs { provider: SwitchableCliProvider; profileId: string; apiRequest?: boolean }
interface ProfileIdArgs { profileId: string }
interface RenameCliAccountArgs extends ProfileIdArgs { label: string }
interface ResolveCliAccountOrphanArgs {
  orphanId: string;
  action: CliOrphanAction;
  label?: string;
}
interface BeginCliLoginArgs {
  provider: SwitchableCliProvider;
  mode: CliLoginMode;
  expectedProfileId?: string;
  purpose?: CliLoginPurpose;
}
interface LoginIdArgs { loginId: string }

// Lifecycle tails also include kills so a later create cannot overtake a close.
const sessionCreateTails = new Map<string, Promise<unknown>>();
const sessionKillGenerations = new Map<string, number>();
const activePtyChannels = new Map<string, { channel: PtyOutputChannel; context: AttachmentContext }>();

export function getSessionChannelId(sessionId: string, context?: AttachmentContext): number | undefined {
  const active = activePtyChannels.get(sessionId);
  return active && (!context || sameAttachmentContext(active.context, context)) ? active.channel.id : undefined;
}
export function getSessionClickRevision(sessionId: string): number | null {
  return activePtyChannels.get(sessionId)?.channel.clickRevision() ?? null;
}
export function retireSessionAttachment(sessionId: string, result: SessionAttachmentResult): void {
  const active = activePtyChannels.get(sessionId);
  if (active?.channel.id === result.channelId && sameAttachmentContext(active.context, result.context)) {
    active.channel.retire(); activePtyChannels.delete(sessionId);
  }
}

export function terminalReconnectSuppression(error: unknown) {
  const match = typeof error === "string"
    && /^terminal_reconnect_suppressed:(\d{1,6})(?::(?:(\d+)|reload:(\d+):(\d+)))?$/.exec(error);
  if (!match) return undefined;
  return {
    delayMs: Number(match[1]),
    pauseUntil: match[2] ? Number(match[2]) : undefined,
    reload: match[3] ? { documentId: match[3], requestId: match[4] } : undefined,
  };
}

export interface SessionAttachOptions {
  reason?: "mount" | "channel-stall" | "write-stall" | "background";
  restoreConfirmed?: boolean;
  restoreReason?: "saved-codex-pane";
  backgroundOnly?: boolean;
  stillOwned?: () => boolean;
  beforeLayoutLaunch?: () => boolean;
  beforeAttachmentCommit?: () => void;
  attachment?: SessionAttachmentAttempt;
}

export class SessionClosedError extends Error {
  constructor(sessionId: string) {
    super(`Session closed before start: ${sessionId}`);
    this.name = "SessionClosedError";
  }
}

export interface DispatchEntry {
  slug: string;
  label?: string | null;
  dir?: string | null;
  cwd?: string | null;
  tabSessionId?: string | null;
  tabId?: string | null;
  target?: string | null;
  status?: string | null;
  verify?: string | null;
  workstream?: string | null;
  stage?: string | null;
  ts?: string | null;
  hasDone: boolean;
  hasAsk: boolean;
  hasVerdict: boolean;
  doneMtimeMs?: number | null;
  askMtimeMs?: number | null;
  verdictMtimeMs?: number | null;
  dirMtimeMs?: number | null;
  sessionLogName?: string | null;
  sessionLogAgeMinutes: number;
  sessionLogMtimeMs?: number | null;
  sessionLogUnknown?: boolean;
  liveState: "CLOSED" | "DONE" | "DONE_NEEDS_REVIEW" | "ASK" | "NO_LOG" | "RUNNING" | "RATE_LIMITED" | "STALL" | "UNKNOWN";
}

export async function dispatchScan(includeClosed?: boolean): Promise<DispatchEntry[]> {
  return invoke<DispatchEntry[]>("dispatch_scan", { includeClosed: includeClosed ?? null });
}

export async function dispatchClaimWatchdog(ttlMs: number): Promise<boolean> {
  return invoke<boolean>("dispatch_claim_watchdog", { ttlMs });
}

export interface WorkOrderSpawnResult {
  sessionId?: string;
  error?: string;
}

export type WorkOrderSessionRole = "source" | "worker" | "integrator" | "reviewer";
export type WorkOrderState = "draft" | "awaiting_go" | "running" | "needs_decision" | "integrating" | "verifying" | "done" | "failed" | "cancelled";
export type WorkOrderItemState = "pending" | "ready" | "dispatched" | "running" | "reported" | "verified" | "failed" | "cancelled";

export interface WorkOrderCriterion {
  id: string;
  description: string;
}

export interface WorkOrderSessionBinding {
  logicalSessionId: string;
  roles: WorkOrderSessionRole[];
  labelSnapshot: string | null;
  snapshotEventId: string | null;
}

export interface WorkOrderArtifactSpec {
  path: string;
  description: string;
}

export interface WorkOrderPathScope {
  pathPrefix: string;
  worktree: string | null;
  branch: string | null;
}

export interface WorkOrderGate {
  id: string;
  description: string;
}

export interface WorkOrderItem {
  id: string;
  objective: string;
  assignee: string | null;
  dependencies: string[];
  expectedArtifacts: WorkOrderArtifactSpec[];
  writeScope: WorkOrderPathScope[];
  gates: WorkOrderGate[];
  required: boolean;
  state: WorkOrderItemState;
}

export interface WorkOrderBudget {
  maxNewPty: number;
  maxWorkItems: number;
  maxReplans: number;
  maxPackets: number;
  maxRoundtripsPerEdge: number;
}

export interface WorkOrderPlanDraft {
  goal: string;
  acceptanceCriteria: WorkOrderCriterion[];
  bindings: WorkOrderSessionBinding[];
  workItems: WorkOrderItem[];
  budgets: WorkOrderBudget;
}

export interface WorkOrderPlanSnapshot extends WorkOrderPlanDraft {
  id: string;
  planVersion: number;
  sealedAt: number | null;
}

export interface WorkOrderSourceDigest {
  logicalSessionId: string;
  label: string | null;
  snapshotEventId: string | null;
  currentTask: string | null;
  latestInstruction: string | null;
  activity: string | null;
  openQuestions: string[];
  acquired: boolean;
  failureReason: string | null;
}

export interface WorkOrderCoverage {
  target: number;
  acquired: number;
  missing: number;
  failed: number;
}

export interface WorkOrderOutboxStatus {
  workItemId: string;
  intentKind: "spawn" | "send";
  status: "pending" | "in_flight" | "delivered" | "failed";
  reason: string | null;
}

export type WorkOrderWriteTarget = { branch: string; path: string } | { unavailable: string } | null;

export interface WorkOrderPreview {
  plan: WorkOrderPlanSnapshot;
  coverage: WorkOrderCoverage;
  outbox: WorkOrderOutboxStatus[];
  sources: WorkOrderSourceDigest[];
  integratorPrompt: string;
  writeTarget: WorkOrderWriteTarget;
}

export interface WorkOrderGoOptions {
  cwd: string;
  overrideMissingSources?: boolean;
  agentKind?: AgentSessionKind;
}

export interface WorkOrderIdResponse {
  workOrderId: string;
}

export interface WorkOrderSourcesResponse {
  coverage: WorkOrderCoverage;
  sources: WorkOrderSourceDigest[];
}

export interface WorkOrderGoResponse {
  sealed: "sealed" | "alreadySealed";
  spawnRequestId: string | null;
  coverage: WorkOrderCoverage;
}

export interface WorkOrderCancelResponse {
  deletedDraft: boolean;
  stopTargets: string[];
}

export interface WorkOrderRetrySpawnResponse {
  spawnRequestId: string;
}

export async function workorderSpawnResult(
  requestId: string,
  result: WorkOrderSpawnResult,
): Promise<void> {
  return invoke<void>("workorder_spawn_result", { requestId, result });
}

export async function workorderCreateDraft(plan: WorkOrderPlanDraft): Promise<WorkOrderIdResponse> {
  return invoke<WorkOrderIdResponse>("workorder_create_draft", { plan });
}

export async function workorderRefreshSources(id: string): Promise<WorkOrderSourcesResponse> {
  return invoke<WorkOrderSourcesResponse>("workorder_refresh_sources", { id });
}

export async function workorderPreview(id: string, cwd: string): Promise<WorkOrderPreview> {
  return invoke<WorkOrderPreview>("workorder_preview", { id, cwd });
}

export async function workorderGo(
  id: string,
  options: WorkOrderGoOptions,
): Promise<WorkOrderGoResponse> {
  return invoke<WorkOrderGoResponse>("workorder_go", { id, options });
}

export async function workorderCancel(id: string): Promise<WorkOrderCancelResponse> {
  return invoke<WorkOrderCancelResponse>("workorder_cancel", { id });
}

export async function workorderActivateVersion(id: string, planVersion: number): Promise<void> {
  return invoke<void>("workorder_activate_version", { id, planVersion });
}

export async function workorderRetrySpawn(workOrderId: string): Promise<WorkOrderRetrySpawnResponse> {
  return invoke<WorkOrderRetrySpawnResponse>("workorder_retry_spawn", { workOrderId });
}

export interface LayoutLaunchCheck {
  kind: string;
  accountId: string | null;
  conversationId: string;
  sessionId: string | null;
  tabId: string | null;
  createdAt: number;
  hasTurns: boolean;
}

interface DeferredLayoutLaunch {
  check: () => Promise<boolean | "new_grok">;
  record?: LayoutLaunchCheck;
}

// Only the first start of a tab recovered from a backup joins this queue.
// A session that is never opened must not reserve a slot.
const pendingLayoutLaunches = new Map<string, DeferredLayoutLaunch>();
const layoutLaunchListeners = new Set<() => void>();
let layoutLaunchTail = Promise.resolve();
let nextLayoutLaunchAt = 0;

export function deferLayoutLaunch(sessionId: string, check: DeferredLayoutLaunch["check"], record?: LayoutLaunchCheck): void {
  pendingLayoutLaunches.set(sessionId, { check, record });
}

// Include in-flight checks in snapshots until create_session actually succeeds.
export function pendingLayoutCheck(sessionId: string): LayoutLaunchCheck | undefined {
  return pendingLayoutLaunches.get(sessionId)?.record;
}

export function forgetLayoutLaunch(sessionId: string): void {
  pendingLayoutLaunches.delete(sessionId);
}

export function onLayoutLaunchCompleted(listener: () => void): () => void {
  layoutLaunchListeners.add(listener);
  return () => { layoutLaunchListeners.delete(listener); };
}

export function isLayoutLaunchPending(sessionId: string): boolean {
  return pendingLayoutLaunches.has(sessionId) && !sessionCreateTails.has(sessionId);
}

export async function createSession(
  sessionId: string,
  command: string,
  args: string[],
  cols: number,
  rows: number,
  onData: (batch: FrontendDataBatch) => void,
  cwd?: string,
  env?: Record<string, string>,
  reattachOnly = false,
  options: SessionAttachOptions = {},
): Promise<SessionAttachmentResult | undefined> {
  if (options.beforeLayoutLaunch && (reattachOnly || !isLayoutLaunchPending(sessionId))) {
    throw new SessionClosedError(sessionId);
  }
  const attachmentAttempt = options.attachment ?? captureSessionAttachment(sessionId, reattachOnly);
  // A refused reconnect leaves the old channel and its outstanding parse callbacks valid.
  const reconnect = options.reason === "channel-stall" || options.reason === "write-stall";
  let readTransition = reattachOnly || reconnect ? undefined : beginPtyReadTransition(sessionId);
  const generation = sessionKillGenerations.get(sessionId) ?? 0;
  const prewarmGuard = typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform)
    ? macPrewarmAttachGuard(sessionId) : null;
  const previous = sessionCreateTails.get(sessionId) ?? Promise.resolve();
  const deferred = reattachOnly ? undefined : pendingLayoutLaunches.get(sessionId);
  const earlier = layoutLaunchTail;
  const operation = previous.catch(() => {}).then(async () => {
    if (deferred) {
      await earlier;
      const wait = nextLayoutLaunchAt - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if (!attachmentAttempt.current() || (options.stillOwned && !options.stillOwned())
        || (sessionKillGenerations.get(sessionId) ?? 0) !== generation) throw new SessionClosedError(sessionId);
      const pending = pendingLayoutLaunches.get(sessionId) === deferred;
      if (options.beforeLayoutLaunch && (!pending || !options.beforeLayoutLaunch())) throw new SessionClosedError(sessionId);
      if (pending) {
        const result = await deferred.check();
        if (!result) throw new SessionClosedError(sessionId);
        if (result === "new_grok") {
          const id = crypto.randomUUID();
          const launch = buildAgentRecoveryLaunch({ command, args, cwd, launchEnv: env }, "grok", id, true);
          args = launch.args;
          env = launch.launchEnv;
          if (env?.MYCMUX_LAUNCH_TARGET === "grok") env.MYCMUX_SESSION_ID = id;
        }
      }
    }
    const latestGrok = !reattachOnly && !reconnect && env?.MYCMUX_RESUME !== "grok"
      && (isGrokContinueCommand([command, ...args]) || (env?.MYCMUX_LAUNCH_TARGET === "grok-resume"
        && env.MYCMUX_HANDOFF === undefined && !env.MYCMUX_SESSION_ID?.trim()));
    const grokSync: Pick<CreateSessionArgs, "grokTabsReady" | "grokNoTurnsSince"> = {};
    if (latestGrok) {
      grokSync.grokTabsReady = await import("./seatTabs").then(m => m.syncSeatTabsForGrok()).catch(() => false);
    } else if (!reattachOnly && !reconnect && env?.MYCMUX_RESUME === "grok" && env.MYCMUX_SESSION_ID) {
      const { grokNoTurnsSince } = await import("./grokUnsent");
      const since = grokNoTurnsSince(sessionId, env);
      if (since !== undefined) grokSync.grokNoTurnsSince = since;
    }
    const preparation = import("./codexRestore").then(async restore => { await restore.ensureCodexRestoreNoticeListener(); return restore; });
    if (needsCodexNoticePreparation(command, args, env, options.restoreReason)) {
      await withTerminalDeadline(preparation, "Codex restore preparation").catch(() => {});
    } else void preparation.catch(() => {});
    if ((sessionKillGenerations.get(sessionId) ?? 0) !== generation) {
      throw new SessionClosedError(sessionId);
    }
    // Recheck the actual source ownership when a queued Mac prewarm reaches
    // the backend. A destination may already own the channel by this point.
    // Windows retains the established create/reattach ordering unchanged.
    if (typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform)
      && !macPrewarmSessionOwned(sessionId)) throw new SessionClosedError(sessionId);
    if (prewarmGuard && !prewarmGuard()) throw new SessionClosedError(sessionId);
    if (options.stillOwned && !options.stillOwned()) throw new SessionClosedError(sessionId);
    if (!attachmentAttempt.current()) throw new SessionClosedError(sessionId);
    const attachmentContext = await attachmentAttempt.context;
    if ((sessionKillGenerations.get(sessionId) ?? 0) !== generation
      || !attachmentAttempt.current()
      || (options.stillOwned && !options.stillOwned())
      || (prewarmGuard && !prewarmGuard())
      || (typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform) && !macPrewarmSessionOwned(sessionId))) {
      throw new SessionClosedError(sessionId);
    }
    invalidateCodexRestoreNotice(sessionId);
    if (options.backgroundOnly) {
      // Starting a headless PTY is not a renderer attachment. In particular it
      // must not commit an epoch that silences an already mounted renderer.
      const channel = new PtyOutputChannel();
      try {
        await withTerminalDeadline(invoke<void>("create_session", {
          sessionId, command, args, cols, rows, onData: channel,
          cwd: cwd ?? null, env: takeTerminalCommandEnv(env) ?? null, backgroundOnly: true, attachReason: "background", attachmentContext,
          ...grokSync, ...(options.restoreReason ? { restoreReason: options.restoreReason } : {}),
        } satisfies CreateSessionArgs), "background create_session", TERMINAL_ATTACH_TIMEOUT_MS);
        // Rust ends this transient channel after a successful headless create.
        // Let queued frames and that end notification drain before unregistering
        // its callback; the invoke response can arrive ahead of both.
      } catch (error) {
        channel.retire();
        throw error;
      }
      return;
    }
    let staleNoticeCount = 0;
    const attach = beginSessionAttach(sessionId, {
      deliver: (batch) => {
        queueTerminalOutputObservation({ sessionId, epoch: batch.generation, startOffset: batch.scrollbackStart,
          endOffset: batch.scrollbackEnd, data: batch.data, baseline: batch.resync });
        onData(batch);
      },
      ackStale: (batch, current) => {
        ackFrontendData(sessionId, batch.generation, batch.seq, batch.bytes).catch((err) => {
          if (import.meta.env.DEV) {
            console.warn("[mycmux-diag ipc] failed to ack stale PTY batch:", err);
          }
        });
        // Throttle stale notices: log every 25 stale messages to avoid console flood.
        // Debug builds only (Vite drops this in production).
        if (import.meta.env.DEV && staleNoticeCount % 25 === 0) {
          console.log(
            `[mycmux-diag ipc] stale_message session=${sessionId} attached_epoch=${attach.epoch} current=${current ?? "none"} stale_count=${staleNoticeCount + 1} bytes_this_msg=${batch.bytes}`,
          );
        }
        staleNoticeCount += 1;
      },
    });
    const channel = new PtyOutputChannel();

    channel.onmessage = (frame) => {
      try {
        if (channel.consumeGap()) {
          const view = new DataView(frame);
          view.setUint32(4, view.getUint32(4, true) | 1, true);
        }
        attach.ingest(decodeFrontendDataBatch(frame));
      } catch (error) {
        console.error("[mycmux] Invalid PTY data frame:", error);
      }
    };
    if (import.meta.env.DEV) {
      console.log(
        `[mycmux-diag ipc] create_session session=${sessionId} epoch=${attach.epoch} prev_messages=${attach.messageCount}`,
      );
    }
    try {
      let response: AttachmentContext;
      if (reattachOnly) {
        const attachment = withTerminalDeadline(invoke<AttachmentContext>("tearout_attach", { sessionId, onData: channel, attachmentContext }), "tearout_attach", TERMINAL_ATTACH_TIMEOUT_MS);
        void preparation.then(restore => restore.synchronizeCodexRestoreNoticeEpoch(sessionId, attachment.then(() => {}), () =>
          (sessionKillGenerations.get(sessionId) ?? 0) === generation
          && (!options.stillOwned || options.stillOwned()) && (!prewarmGuard || prewarmGuard())
          && (typeof navigator === "undefined" || !/^Mac/i.test(navigator.platform) || macPrewarmSessionOwned(sessionId))
        )).catch(() => {});
        response = await attachment;
      } else {
      response = await withTerminalDeadline(invoke<AttachmentContext>("create_session", {
        sessionId,
        command,
        args,
        cols,
        rows,
        onData: channel,
        cwd: cwd ?? null,
        env: takeTerminalCommandEnv(env) ?? null,
        attachReason: options.reason ?? "mount", attachmentContext,
        ...(options.restoreConfirmed ? { restoreConfirmed: true } : {}),
        ...grokSync, ...(options.restoreReason ? { restoreReason: options.restoreReason } : {}),
      } satisfies CreateSessionArgs), "create_session", TERMINAL_ATTACH_TIMEOUT_MS);
      }
      if (!sameAttachmentContext(response, attachmentContext) || !attachmentAttempt.current()
        || (options.stillOwned && !options.stillOwned())) throw new SessionClosedError(sessionId);
      options.beforeAttachmentCommit?.();
      if (reconnect) readTransition = beginPtyReadTransition(sessionId);
      const previousChannel = activePtyChannels.get(sessionId);
      activePtyChannels.set(sessionId, { channel, context: attachmentContext });
      attach.commit();
      previousChannel?.channel.retire();
      return { context: attachmentContext, channelId: channel.id };
    } catch (err) {
      attach.fail();
      channel.retire();
      failTearoutSessionAttachment(sessionId, attachmentAttempt, err);
      throw err;
    }
  });
  if (deferred) {
    layoutLaunchTail = operation.then(() => {
      nextLayoutLaunchAt = performance.now() + 1000;
      if (pendingLayoutLaunches.get(sessionId) !== deferred) return;
      pendingLayoutLaunches.delete(sessionId);
      if (deferred.record) for (const listener of layoutLaunchListeners) {
        try { listener(); } catch { /* A failed autosave notification cannot block the next launch. */ }
      }
    }, () => {});
  }
  sessionCreateTails.set(sessionId, operation);
  let created = false;
  try {
    const result = await operation;
    created = true;
    markSessionStarted(sessionId);
    clearSessionDormancy(sessionId);
    return result;
  } finally {
    if (readTransition) finishPtyReadTransition(sessionId, readTransition, created ? true : undefined);
    if (sessionCreateTails.get(sessionId) === operation) {
      sessionCreateTails.delete(sessionId);
    }
  }
}

export async function ackFrontendData(
  sessionId: string,
  generation: number,
  seq: number,
  bytes: number,
): Promise<void> {
  return invoke<void>("ack_frontend_data", { sessionId, generation, seq, bytes } satisfies AckFrontendDataArgs);
}

export async function setFrontendVisible(
  sessionId: string, visible: boolean, channelId = getSessionChannelId(sessionId),
): Promise<void> {
  return withTerminalDeadline(invoke<void>("set_frontend_visible", {
    sessionId, visible, ...(channelId === undefined ? {} : { channelId }),
  } satisfies SetFrontendVisibleArgs), "set_frontend_visible");
}

export async function setAppFrontendVisible(visible: boolean): Promise<void> {
  return invoke<void>("set_app_frontend_visible", { visible } satisfies SetAppFrontendVisibleArgs);
}

export interface ScrollbackSnapshot extends BinaryScrollbackSnapshot {}

export interface ScrollbackCursor {
  endOffset: number;
  sessionEpoch: number;
  sizeRevision: number;
}

export async function getSessionScrollback(
  sessionId: string, since?: ScrollbackCursor,
): Promise<ScrollbackSnapshot> {
  const release = retainPtyReads(sessionId);
  try {
    const generation = ptyReadGeneration(sessionId);
    if (!currentPtyRead(sessionId, generation)) throw new SessionClosedError(sessionId);
    const frame = await invoke<ArrayBuffer>("get_session_scrollback", {
      sessionId, ...(since === undefined ? {} : { since }),
    } satisfies SessionIdArgs & { since?: ScrollbackCursor });
    const snapshot = decodeScrollbackSnapshot(frame);
    validatePtySnapshot(sessionId, generation, snapshot.sessionEpoch);
    return snapshot;
  } finally { release(); }
}

export async function hasPersistedScrollback(sessionId: string): Promise<boolean> {
  return invoke<boolean>("has_persisted_scrollback", { sessionId } satisfies SessionIdArgs);
}

/** What a terminal writes when it gains or loses the focus. */
const FOCUS_REPORTS = /^(?:\x1b\[[IO])+$/;

export async function writeToSession(
  sessionId: string,
  data: string,
  terminalReply = false,
  promptAnswer = false,
): Promise<void> {
  markSessionFrontendActivity(sessionId, Date.now(), !terminalReply && !FOCUS_REPORTS.test(data));
  return invoke<void>("write_to_session", {
    sessionId, data, ...(terminalReply ? { terminalReply } : {}), ...(promptAnswer ? { promptAnswer } : {}),
  } satisfies WriteToSessionArgs);
}

export interface GuardedWriteResult {
  sent: boolean;
  reason: "attention_id" | "session_epoch" | "session_revision" | "input_revision" | "unknown_session" | "send_deadline" | null;
}

export async function getSessionInputRevision(sessionId: string): Promise<number> {
  return invoke<number>("get_session_input_revision", { sessionId } satisfies SessionIdArgs);
}

export async function writeToSessionGuarded(
  sessionId: string,
  data: string,
  expectedAttentionId: string | null,
  expectedSessionEpoch: number,
  expectedSessionRevision: number,
  expectedInputRevision: number,
  guardDeadlineMs?: number,
): Promise<GuardedWriteResult> {
  markSessionFrontendActivity(sessionId);
  return invoke<GuardedWriteResult>("write_to_session_guarded", {
    sessionId,
    data,
    expectedAttentionId,
    expectedSessionEpoch,
    expectedSessionRevision,
    expectedInputRevision,
    ...(guardDeadlineMs !== undefined && { guardDeadlineMs }),
  });
}

export async function isSessionAlive(sessionId: string): Promise<boolean> {
  return invoke<boolean>("is_session_alive", { sessionId } satisfies SessionIdArgs);
}

export async function resizeSession(
  sessionId: string,
  cols: number,
  rows: number,
): Promise<void> {
  return withTerminalDeadline(invoke<void>("resize_session", { sessionId, cols, rows } satisfies ResizeSessionArgs), "resize_session");
}

export async function getAgentConversationOwner(kind: string, agentSessionId: string): Promise<string | null> {
  return invoke<string | null>("get_agent_conversation_owner", { kind, agentSessionId });
}

export async function killSession(sessionId: string): Promise<void> {
  // A failed or cancelled close can leave the tab in the layout. Retire its check with the tab.
  if (!pendingLayoutCheck(sessionId)) pendingLayoutLaunches.delete(sessionId);
  const readTransition = beginPtyReadTransition(sessionId);
  let closed = false;
  invalidateCodexRestoreNotice(sessionId);
  sessionKillGenerations.set(sessionId, (sessionKillGenerations.get(sessionId) ?? 0) + 1);
  activePtyChannels.get(sessionId)?.channel.retire();
  activePtyChannels.delete(sessionId);
  const previous = sessionCreateTails.get(sessionId) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(() =>
    invoke<void>("kill_session", { sessionId } satisfies SessionIdArgs),
  );
  sessionCreateTails.set(sessionId, operation);
  try {
    await operation;
    closed = true;
  } finally {
    finishPtyReadTransition(sessionId, readTransition, closed ? false : undefined);
    if (sessionCreateTails.get(sessionId) === operation) {
      sessionCreateTails.delete(sessionId);
    }
  }
}

export async function removeWorkspaceScrollback(
  workspaceId: string, sessionIds: string[], trialTabIds?: string[], layoutSessionIds = sessionIds,
  snapshot?: WorkspaceConfig,
): Promise<void> {
  // Only an explicit workspace close reaches here, not a tab sweep or an empty pane.
  await noteLayoutClose([workspaceId], { workspace: layoutSessionIds }, trialTabIds, snapshot && [snapshot]);
  return invoke<void>("remove_workspace_scrollback", { workspaceId, sessionIds } satisfies WorkspaceScrollbackArgs);
}

export async function discardSessionScrollback(sessionId: string): Promise<void> {
  return invoke<void>("discard_session_scrollback", { sessionId } satisfies SessionIdArgs);
}

export interface PreviewArtifactInfo {
  previewPath: string;
  sourcePath: string;
  sourceKind: ArtifactSourceKind;
  /** When the source file was last written, or null if it would not say. */
  sourceMtimeMs?: number | null;
}

export interface EditableArtifactSource {
  sourcePath: string;
  sourceKind: ArtifactSourceKind;
  content: string;
  rawContent?: string;
  sourceMtimeMs?: number | null;
  /** Successful saves to this source in this app process, independent of mtime. */
  sourceRevision?: number;
  /** The file the path led to. A drive letter can move to another share before the save. */
  sourceIdentity?: string;
}

export interface SaveEditableArtifactResult {
  previewWarning?: boolean;
  sourcePath: string;
  backupPath: string;
  previewPath: string;
  sourceMtimeMs?: number | null;
  sourceRevision?: number;
}

export async function previewArtifactUriForSessionV2(
  sessionId: string,
  uri: string,
): Promise<PreviewArtifactInfo> {
  return invoke<PreviewArtifactInfo>("preview_artifact_uri_for_session_v2", { sessionId, uri } satisfies ArtifactUriArgs);
}

export async function takePendingOpenPaths(): Promise<string[]> {
  return invoke<string[]>("take_pending_open_paths");
}

// The tab stores "/" separators. A verbatim Windows drive path requires
// backslashes to remain a local drive under the shared OS path check.
function editableArtifactPath(path: string): string {
  return /^\/\/\?\/[A-Za-z]:\//.test(path) ? path.replace(/\//g, "\\") : path;
}

export async function readEditableArtifact(sourcePath: string): Promise<EditableArtifactSource> {
  return invoke<EditableArtifactSource>("read_editable_artifact", {
    sourcePath: editableArtifactPath(sourcePath),
  } satisfies SourcePathArgs);
}

export async function saveEditableArtifact(
  sourcePath: string,
  sourceKind: ArtifactSourceKind,
  content: string,
  previewPath?: string,
  expectedMtimeMs?: number,
  expectedSourceRevision?: number,
  expectedSourceIdentity?: string,
): Promise<SaveEditableArtifactResult> {
  return invoke<SaveEditableArtifactResult>("save_editable_artifact", {
    sourcePath: editableArtifactPath(sourcePath), sourceKind, content, previewPath,
    markdownInput: sourceKind === "markdown" ? "source" : undefined,
    ...(expectedMtimeMs === undefined ? {} : { expectedMtimeMs }),
    ...(expectedSourceRevision === undefined ? {} : { expectedSourceRevision }),
    ...(expectedSourceIdentity === undefined ? {} : { expectedSourceIdentity }),
  } satisfies SaveEditableArtifactArgs);
}

export async function onPtyExit(
  sessionId: string,
  callback: () => void,
): Promise<UnlistenFn> {
  let active = true;
  let deliveredEpoch: number | undefined;
  const accept = (epoch?: number): void => {
    if (!active || (epoch !== undefined && deliveredEpoch === epoch)) return;
    if (epoch !== undefined) { deliveredEpoch = epoch; confirmPtyExit(sessionId, epoch); }
    callback();
  };
  const settle = async (epoch: number): Promise<void> => {
    // Native lookup waits on the existing lifecycle gate. Recheck a changed
    // renderer revision; bound both lost replies and transport retries.
    for (let attempt = 0; active && attempt < 3; attempt++) {
      const current = codexRestoreNoticeEpoch(sessionId);
      if (current != null) { if (current === epoch) accept(epoch); return; }
      const revision = codexRestoreNoticeRevision(sessionId);
      try {
        const owner = await withTerminalDeadline(invoke<number | null>("get_codex_restore_epoch", { sessionId }), "PTY exit epoch");
        if (!active) return;
        if (revision !== codexRestoreNoticeRevision(sessionId)) continue;
        if (owner === epoch) accept(epoch);
        return;
      } catch { if (active && attempt < 2) await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (codexRestoreNoticeEpoch(sessionId) === epoch) accept(epoch);
  };
  const unlisten = await listen<{ session_epoch?: number } | null>(`pty-exit-${sessionId}`, event => {
    const epoch = event.payload?.session_epoch;
    const current = codexRestoreNoticeEpoch(sessionId);
    if (current != null) { if (current === epoch) accept(epoch); }
    else if (epoch !== undefined) void settle(epoch);
    else if (current === undefined) accept(); // Legacy only before ownership is known.
  });
  return () => { active = false; return unlisten(); };
}

export interface PtyMetadata {
  session_id: string;
  /** Native PTY owner, independent of process birth and observation time. */
  session_epoch?: number;
  cwd: string;
  git_branch?: string;
  process_name?: string;
  process_status?: "working" | "idle";
  process_status_at?: number;
  last_output_at?: number;
  agent_active: boolean;
  /** Rust always sends null for absence; optional for older queued payloads. */
  live_agent_kind?: string | null;
  claude_session_id?: string;
  agent_kind?: AgentSessionKind;
  agent_session_id?: string;
  agent_session_trusted?: boolean;
  /** Actual monitor observation and agent process birth, in epoch milliseconds. */
  observed_at?: number | null;
  agent_started_at?: number | null;
}

export type PtyMetadataSnapshot = Record<string, PtyMetadata>;
export type SessionOutputSnapshot = Record<string, number | null>;

/** Available physical memory in MiB; null means this environment cannot measure it. */
export function getAvailableMemoryMiB(): Promise<number | null> {
  return invoke<number | null>("get_available_memory_mib");
}

/** Milliseconds the PC has been awake: still during a sleep, and not moved by its clock. */
export async function getAwakeMs(): Promise<number> {
  return invoke<number>("get_awake_ms");
}

export interface DormancyRecordReceipt {
  ptySessionId: string;
  agentKind: "claude" | "codex";
  agentSessionId: string;
  ptyGeneration: number;
  savedAt: number;
  bytes: number;
}

export function getAgentDormancyWork(ptySessionId: string, agentKind: "claude" | "codex", agentSessionId: string): Promise<DormancyWork> {
  return invoke<DormancyWork>("get_agent_dormancy_work", { ptySessionId, agentKind, agentSessionId });
}

export function saveAgentDormancyRecord(ptySessionId: string, agentKind: "claude" | "codex", agentSessionId: string,
  allowUnknownWork = false): Promise<DormancyRecordReceipt> {
  return invoke<DormancyRecordReceipt>("save_agent_dormancy_record", { ptySessionId, agentKind, agentSessionId, allowUnknownWork });
}

export function getAgentDormancyRecord(receipt: DormancyRecordReceipt): Promise<import("./livebrief").LiveSessionEvents> {
  return invoke<import("./livebrief").LiveSessionEvents>("get_agent_dormancy_record", {
    ptySessionId: receipt.ptySessionId, agentKind: receipt.agentKind, agentSessionId: receipt.agentSessionId,
  });
}

export type SessionAttentionKind = "none" | "input" | "approval" | "rate_limited" | "error" | "done";
export type SessionUiState = "working" | "idle" | "waiting" | "done" | "unknown";
export type SessionLifecycle = "alive" | "exited" | "orphaned" | "unknown";

export interface SessionAttentionPayload {
  attention_id: string | null;
  kind: SessionAttentionKind;
  detail: string | null;
  state_since: number;
}

export interface SessionStatusPayload {
  session_epoch: number | null;
  lifecycle: SessionLifecycle;
  attention: SessionAttentionPayload;
  ui_state: SessionUiState;
  /** Read it with `readSeat`. Absent until the backend has decided once. */
  seat?: unknown;
}

export interface FeedSessionPayload {
  session_id: string;
  session_revision: number;
  status: SessionStatusPayload;
}

export interface SessionStatusSnapshotPayload {
  server_epoch: string;
  seq: number;
  sessions: FeedSessionPayload[];
}

export interface SessionStatusChangedPayload extends FeedSessionPayload {
  v: number;
  kind: "event";
  event: "status.changed";
  server_epoch: string;
  seq: number;
}

export async function getPtyMetadataSnapshot(): Promise<PtyMetadataSnapshot> {
  const { ownedTerminalSessions } = await import("./liveAgentMetadata");
  const before = new Map([...ownedTerminalSessions()].map(id => [id, codexRestoreNoticeEpoch(id)] as const));
  const snapshot = await invoke<PtyMetadataSnapshot>("get_pty_metadata_snapshot");
  for (const id of new Set([...Object.keys(snapshot), ...ownedTerminalSessions()])) {
    const owner = codexRestoreNoticeEpoch(id);
    if (owner === null) delete snapshot[id];
    else if (owner !== undefined && owner !== snapshot[id]?.session_epoch && (snapshot[id] || owner !== before.get(id)))
      snapshot[id] = { session_id: id, session_epoch: owner, cwd: "", agent_active: false, agent_session_trusted: false };
  }
  return snapshot;
}

export async function listRunningSessionIds(): Promise<string[]> {
  return invoke<string[]>("list_running_session_ids");
}

export async function getSessionOutputSnapshot(): Promise<SessionOutputSnapshot> {
  return invoke<SessionOutputSnapshot>("get_session_output_snapshot");
}

export async function getSessionStatusSnapshot(): Promise<SessionStatusSnapshotPayload> {
  return invoke<SessionStatusSnapshotPayload>("get_session_status_snapshot");
}

export interface ResumeTarget {
  sessionId: string;
  tabId: string;
  agentSessionId: string;
  kind: AgentSessionKind;
  accountId: string | null;
}

type ResumeCandidate = import("./resumeSelection").ResumeCandidate;
export interface ResumeList {
  rows: Pick<ResumeCandidate, "agentSessionId" | "state" | "at" | "workCount" | "result" | "reason" | "running" | "dismissed">[];
  pending: string[];
}

export type ResumeAction =
  | { op: "pending"; ids: string[] }
  | { op: "begin" | "probe"; id: string }
  | { op: "check" | "verify"; id: string; sentAt: number }
  | { op: "finish"; id: string; sentAt: number; result: NonNullable<ResumeCandidate["result"]> }
  | { op: "close" };

export interface ResumeReply {
  sentAt?: number | null;
  reason?: string | null;
  delivered: boolean;
  duplicate?: boolean;
}

export function resumeSessions(targets: ResumeTarget[], prepare: boolean): Promise<ResumeList> {
  return invoke("resume_sessions", { targets, prepare });
}

export function resumeAction(action: ResumeAction): Promise<ResumeReply> {
  return invoke("resume_action", { action });
}

/** One tab as this window knows it. Tabs without a running terminal are listed too. */
export interface SeatTab {
  tabId: string;
  /** The tab's terminal id, the same as `FeedSessionPayload.session_id`. */
  sessionId: string;
  agentKind: string | null;
  agentSessionId: string | null;
  accountId: string | null;
  /** The tab whose conversation asked for this one. It can be in another window, or closed. */
  parentTabId: string | null;
  /** That conversation, if known. After `/clear` its tab shows another one. */
  parentAgentSessionId: string | null;
  dormant: boolean;
  /** The user wrote to this tab, so it counts as an ordinary conversation. */
  humanWrote: boolean;
}

/** Who the user has written to (`human_sent.rs`). Screens use `humanSent.ts`. */
export function getHumanSentRecord(): Promise<{ since: number; sent: Record<string, number> }> {
  return invoke("human_sent_snapshot");
}

export function noteHumanSentIds(ids: string[]): Promise<void> {
  return invoke("human_sent_note", { ids });
}

export function forgetHumanSentIds(ids: string[]): Promise<void> {
  return invoke("human_sent_forget", { ids });
}

/** Closed tabs, shared by every window (`closed_tabs.rs`). `closedPaneStore.ts` owns the entry fields. */
export interface ClosedTabList {
  revision: number;
  entries: unknown[];
}

export function getClosedTabs(): Promise<ClosedTabList> {
  return invoke("closed_tabs_list");
}

/** Returns the entries the list no longer holds. */
export function addClosedTabs(entries: object[]): Promise<unknown[]> {
  return invoke("closed_tabs_add", { entries });
}

/** Returns only the entries that were still there. */
export function takeClosedTabs(ids: string[]): Promise<unknown[]> {
  return invoke("closed_tabs_take", { ids });
}

/** Sends the whole list of this window. Call it when the list changes. */
export function setSeatTabs(tabs: SeatTab[]): Promise<void> {
  return invoke("seat_set_tabs", { tabs, publicationId: layoutPublicationId() });
}

/** Each reply belongs to the session at the same index, as it was on screen. */
export function markSeatsOpened(
  sessionIds: string[],
  replies: { turn_ended_at: number; attention_id: string | null; agent_session_id?: string }[],
): Promise<void> {
  return invoke("seat_opened", { sessionIds, replies });
}

/**
 * `at` is when the tab's conversation was marked as done; null takes the mark away. With
 * `brought` the window hands over an old mark, and what the user did since then counts.
 */
export function setSeatDone(sessionId: string, at: number | null, brought = false, tabId?: string): Promise<void> {
  return invoke("seat_set_done", { sessionId, at, brought, tabId });
}

/** "Do not show again" for conversations that were cut off. */
export function dismissSeats(agentSessionIds: string[]): Promise<void> {
  return invoke("seat_dismiss", { agentSessionIds });
}

/** Records when a new state reached this window, so the delay can be read from diag.log. */
export function noteSeatShown(sessionId: string, state: string, previous: string | null, since: number | null,
  checkedAt: number | null): Promise<void> {
  return invoke("seat_shown", { sessionId, state, previous, since, checkedAt, hidden: document.visibilityState === "hidden" });
}

export function onSessionStatusChanged(
  callback: (payload: SessionStatusChangedPayload) => void,
): Promise<UnlistenFn> {
  return listen<SessionStatusChangedPayload>("mycmux://session-status-changed", (event) => {
    callback(event.payload);
  });
}

export function onPtyMetadata(
  callback: (meta: PtyMetadata) => void,
): Promise<UnlistenFn> {
  return listen<PtyMetadata>("pty_metadata", (event) => {
    callback(event.payload);
  });
}

export interface PtyWorkDone {
  session_id: string;
  session_epoch?: number;
  prev_process: string;
  current_process: string;
}

export function onPtyWorkDone(
  callback: (evt: PtyWorkDone) => void,
): Promise<UnlistenFn> {
  return listen<PtyWorkDone>("pty_work_done", (event) => {
    const owner = codexRestoreNoticeEpoch(event.payload.session_id);
    if (owner !== undefined && (owner === null || owner !== event.payload.session_epoch)) return;
    callback(event.payload);
  });
}

// ─── Terminal config ─────────────────────────────────────────────────────────

export interface TerminalConfig {
  font_family: string;
  font_size: number;
  shell: string;
  background: string;
  foreground: string;
  ansi: string[];
  windows_build_number: number | null;
}

export async function getTerminalConfig(): Promise<TerminalConfig> {
  return invoke<TerminalConfig>("get_terminal_config");
}

// Preload config so it's cached before first terminal mounts
let _configCache: Promise<TerminalConfig> | null = null;
export function preloadTerminalConfig(): void {
  if (!_configCache) {
    _configCache = getTerminalConfig().catch(() => null as never);
  }
}

// ─── Path utilities ─────────────────────────────────────────────────────────

export async function isDirectory(path: string): Promise<boolean> {
  return invoke<boolean>("is_directory", { path } satisfies PathArgs);
}

export async function getLaunchCwd(): Promise<string | null> {
  return invoke<string | null>("get_launch_cwd");
}

export interface JoinSavepointSummaryResult {
  resolved_cwd: string;
  handoff_path: string;
  cwd_missing: boolean;
  source_checkpoint_id?: string | null;
  launch_profile?: ClaudeLaunchProfile;
}

export interface JoinSavepointFullResult {
  resolved_cwd: string;
  cwd_missing: boolean;
  resume_session_id: string | null;
  command_argv: string[];
  agent_kind: "claude" | "codex" | "claude-codex";
  source_checkpoint_id?: string | null;
  launch_profile?: ClaudeLaunchProfile;
}

export interface ToggleSavepointPinResult {
  pinned: boolean;
}

export interface CleanupOnlineSavepointsResult {
  online_dir: string;
  machine: string;
  deleted_count: number;
  expired_count: number;
  stale_count: number;
  kept_count: number;
}

export interface SavepointStorageSettings {
  directory: string | null;
  directory_exists: boolean;
  legacy_directory: string | null;
}

export interface ExportSavepointTransferResult {
  path: string;
  transfer_id: string;
}

export interface ImportSavepointTransferResult {
  bundle_dir: string;
  transfer_id: string;
  summary_line: string;
  imported: boolean;
}

export async function listOnlineSavepoints(): Promise<OnlineSavepointEntry[]> {
  return invoke<OnlineSavepointEntry[]>("list_online_savepoints");
}

export async function listTrashedOnlineSavepoints(): Promise<OnlineSavepointEntry[]> {
  return invoke<OnlineSavepointEntry[]>("list_trashed_online_savepoints");
}

export async function getSavepointStorageSettings(): Promise<SavepointStorageSettings> {
  return invoke<SavepointStorageSettings>("get_savepoint_storage_settings");
}

export async function exportSavepointTransfer(
  bundleDir: string,
  destinationPath: string,
): Promise<ExportSavepointTransferResult> {
  return invoke<ExportSavepointTransferResult>("export_savepoint_transfer", { bundleDir, destinationPath } satisfies ExportSavepointTransferArgs);
}

export async function importSavepointTransfer(
  sourcePath: string,
): Promise<ImportSavepointTransferResult> {
  return invoke<ImportSavepointTransferResult>("import_savepoint_transfer", { sourcePath } satisfies SourcePathArgs);
}

function validateJoinedProfile(profile?: ClaudeLaunchProfile | null): void {
  if (!profile) return;
  const issue = claudeProfileIssue(profile);
  if (issue) throw new Error(issue);
}

export async function joinSavepointSummary(bundleDir: string): Promise<JoinSavepointSummaryResult> {
  const summary = await invoke<JoinSavepointSummaryResult>("join_savepoint_summary", { bundleDir } satisfies BundleDirArgs);
  validateJoinedProfile(summary.launch_profile);
  return summary;
}

export async function joinSavepointFull(bundleDir: string): Promise<JoinSavepointFullResult> {
  const expectedProfile = await invoke<ClaudeLaunchProfile | null>("inspect_savepoint_launch_profile", { bundleDir } satisfies BundleDirArgs);
  validateJoinedProfile(expectedProfile);
  return invoke<JoinSavepointFullResult>("join_savepoint_full", { bundleDir, expectedProfile });
}

export interface DuplicateAgentSessionResult {
  agent_kind: AgentSessionKind;
  source_session_id: string;
  new_session_id: string;
  resolved_cwd: string;
}

export async function duplicateAgentSession(
  kind: AgentSessionKind,
  sessionId: string,
  cwd?: string,
): Promise<DuplicateAgentSessionResult> {
  return invoke<DuplicateAgentSessionResult>(
    "duplicate_agent_session",
    { kind, sessionId, cwd } satisfies DuplicateAgentSessionArgs,
  );
}

export async function toggleSavepointPin(bundleDir: string): Promise<ToggleSavepointPinResult> {
  return invoke<ToggleSavepointPinResult>("toggle_savepoint_pin", { bundleDir } satisfies BundleDirArgs);
}

export async function cleanupOnlineSavepoints(): Promise<CleanupOnlineSavepointsResult> {
  return invoke<CleanupOnlineSavepointsResult>("cleanup_online_savepoints");
}

export interface PublishSavepointResult {
  bundle_dir: string;
  session_id: string;
  summary_line: string;
  files_written: number;
  files_read: number;
  warnings: string[];
  updated: boolean;
  record_kind: "current" | "final";
  checkpoint_id: string;
  parent_checkpoint_id?: string | null;
}

export type SavepointCloseReason =
  | "manual"
  | "tab_closed"
  | "pane_closed"
  | "workspace_closed"
  | "app_closed";

export type SavepointPublishStage = "digest" | "handoff" | "bundle" | "register" | "done";

export interface SavepointPublishProgress {
  stage: SavepointPublishStage;
  agent_kind: "claude" | "codex" | "claude-codex";
  agent_session_id: string;
  claude_session_id?: string | null;
}

export function onSavepointPublishProgress(
  callback: (progress: SavepointPublishProgress) => void,
): Promise<UnlistenFn> {
  return listen<SavepointPublishProgress>("mycmux:savepoint-publish-progress", (event) => {
    callback(event.payload);
  });
}

export async function publishSavepoint(options: {
  cwd: string;
  agentKind: "claude" | "codex" | "claude-codex";
  agentSessionId: string;
  summary?: string;
  nextStep?: string;
}): Promise<PublishSavepointResult> {
  return invoke<PublishSavepointResult>("publish_savepoint", {
    cwd: options.cwd,
    agentKind: options.agentKind,
    agentSessionId: options.agentSessionId,
    claudeSessionId: options.agentKind === "claude" ? options.agentSessionId : null,
    summary: options.summary ?? null,
    nextStep: options.nextStep ?? null,
    windowLabel: windowLabel(),
  } satisfies PublishSavepointArgs);
}

export async function finalizeSavepoint(options: {
  cwd: string;
  agentKind: "claude" | "codex" | "claude-codex";
  agentSessionId: string;
  summary?: string;
  nextStep?: string;
  closedReason?: SavepointCloseReason;
}): Promise<PublishSavepointResult> {
  return invoke<PublishSavepointResult>("finalize_savepoint", {
    cwd: options.cwd,
    agentKind: options.agentKind,
    agentSessionId: options.agentSessionId,
    claudeSessionId: options.agentKind === "claude" ? options.agentSessionId : null,
    summary: options.summary ?? null,
    nextStep: options.nextStep ?? null,
    closedReason: options.closedReason ?? "manual",
    windowLabel: windowLabel(),
  } satisfies FinalizeSavepointArgs);
}

// ─── CRSM commands ─────────────────────────────────────────────────────────

export interface CrsmSessionEntry {
  kind: "claude" | "codex" | "claude-codex" | "grok";
  id: string;
  account_id?: string | null;
  compressed?: boolean;
  cwd: string;
  label: string;
  preview: string;
  last_activity: string;
  started_at?: string | null;
  source: string;
  source_path: string;
  transcript_path?: string | null;
  summary_file?: string | null;
  files_modified: string[];
  incomplete_tasks: string[];
  has_user_messages?: boolean;
  launch_profile?: ClaudeLaunchProfile;
}

/** agy keeps no sessions crsm lists, but it can be handed one. */
export type CrsmHandoffTarget = CrsmSessionEntry["kind"] | "agy";

export interface CrsmHandoffResult {
  path: string;
  bootstrap_prompt: string;
  from_kind: "claude" | "codex" | "claude-codex" | "grok";
  target_kind: CrsmHandoffTarget;
  from_session_id: string;
  cwd: string;
}

export type SessionOpenCheck =
  | { status: "ready"; kind: CrsmSessionEntry["kind"]; id: string; account_id: string | null; cwd: string }
    & { codex_source?: string }
  | { status: "already_open"; window_label: string; tab_id: string }
  | { status: "missing_record" | "ambiguous_record" | "account_mismatch" | "missing_account" | "missing_folder"; message: string };

export function sessionOpenCheck(
  row: Pick<CrsmSessionEntry, "kind" | "id" | "account_id" | "cwd">,
): Promise<SessionOpenCheck> {
  const { source_path }: Partial<CrsmSessionEntry> = row;
  return invoke<SessionOpenCheck>("session_open_check", {
    kind: row.kind,
    id: row.id,
    accountId: row.account_id ?? null,
    cwd: row.cwd,
    ...(row.kind === "codex" && source_path ? { sourcePath: source_path } : {}),
  });
}

export interface CrsmCacheMetadata {
  codexNotice?: string;
  cacheGeneratedAtMs: number;
  cacheAgeMs: number;
  cacheTtlMs: number;
  refreshing: boolean;
}

// Array callers (launcher and exact lookup) retain their existing contract.
export type CrsmSessionList = CrsmSessionEntry[] & { cache?: CrsmCacheMetadata };

export async function crsmListSessions(
  query?: string,
  limit = 200,
  refresh: boolean | "auto" = false,
  scope?: CrsmListSessionsArgs["scope"],
  launcherKinds?: CrsmListSessionsArgs["launcherKinds"],
): Promise<CrsmSessionList> {
  const { sessions, ...cache } = await invoke<CrsmCacheMetadata & { sessions: CrsmSessionEntry[] }>("crsm_list_sessions", {
    query: query?.trim() ? query : null,
    limit,
    refresh: refresh === true,
    autoRefresh: refresh === "auto",
    ...(scope && { scope }),
    ...(launcherKinds && { launcherKinds }),
  } satisfies CrsmListSessionsArgs);
  for (const session of sessions) {
    const { label, preview } = session;
    if (label?.includes("[Image")) session.label = withoutImageMarks(label);
    if (preview?.includes("[Image")) session.preview = withoutImageMarks(preview);
  }
  return Object.assign(sessions, { cache });
}

export async function checkGrokResume(id: string): Promise<string> {
  type Check =
    | { status: "ready"; kind: string; id: string; account_id: string | null; cwd: string }
    | { status: "missing_folder" | "missing_record" | "ambiguous_record" };
  const result = await invoke<Check>("crsm_check_grok_resume", { id }).catch(() => null);
  if (result?.status === "ready" && result.kind === "grok" && result.id === id
    && result.account_id === null && result.cwd) return result.cwd;
  if (result?.status === "missing_folder") {
    throw new Error("元のフォルダがありません。フォルダを戻してから、もう一度選んでください。");
  }
  if (result?.status === "ambiguous_record") {
    throw new Error("同じ番号の会話が複数あります。Grok で会話を選んでください。");
  }
  if (!result) throw new Error("会話を確認できませんでした。もう一度選んでください。");
  throw new Error("この会話の記録が見つかりません。一覧を開き直してください。");
}

export function readClaudeLaunchProfile(sessionId: string): Promise<ClaudeLaunchProfile | null> {
  return invoke("claude_launch_profile", { sessionId });
}

export async function crsmCreateHandoff(
  sessionId: string,
  fromKind: CrsmSessionEntry["kind"],
  targetKind: CrsmHandoffTarget,
  recentTurns = 20,
): Promise<CrsmHandoffResult> {
  return invoke<CrsmHandoffResult>("crsm_create_handoff", {
    sessionId,
    fromKind,
    targetKind,
    recentTurns,
  } satisfies CrsmCreateHandoffArgs);
}

// ─── Phone entry (ポケットmycmux) ────────────────────────────────────────────

export interface PocketEntry {
  /** URL the phone should open. Empty when nothing is being served. */
  url: string;
  /** What the QR encodes: `pocketios://pair?u=<url>&m=<PC name>` (opens the app). Empty when `url` is empty. */
  pair_url: string;
  /** QR for `pair_url`. Empty when `url` is empty. */
  qr_svg: string;
  /** False with a non-empty `url`: published, but not answering right now. */
  reachable: boolean;
}

/**
 * Where the phone app is reachable, read from `tailscale serve` each time.
 */
export async function getPocketEntry(): Promise<PocketEntry> {
  return invoke<PocketEntry>("get_pocket_entry");
}

/** `waiting`: cannot be judged until an earlier step is done. */
export type PocketStage = "ok" | "todo" | "waiting";

export interface PocketStages {
  tailscale_installed: PocketStage;
  tailscale_login: PocketStage;
  https_certificate: PocketStage;
  server: PocketStage;
  published: PocketStage;
}

export interface PocketSetup {
  /** The user turned the feature on. */
  enabled: boolean;
  /** This build carries the phone server, independently of any external route. */
  bundle_present: boolean;
  /** mycmux itself runs the server. */
  managed: boolean;
  /** An already published server on this PC is used as it is. */
  external: boolean;
  /** A start or a retry is running right now. */
  starting?: boolean;
  stages: PocketStages;
  /** no_bundle | spawn_failed | start_timeout | server_exited | serve_failed | foreign_route | foreign_route_remote | "" */
  error: string;
  /** The phone server's own log file (empty when mycmux does not run it). */
  log_path?: string;
  /** Where the iPhone app can be installed from. Empty hides the install QR. */
  app_install_url: string;
  app_install_qr_svg: string;
}

/** Setup progress of the bundled phone server (read only). */
export async function getPocketSetup(): Promise<PocketSetup> {
  return invoke<PocketSetup>("get_pocket_setup");
}

/** Retry the saved choice without turning on a server that was off. */
export async function retryPocketSettings(): Promise<PocketSetup> {
  return invoke<PocketSetup>("get_pocket_setup", { retrySettings: true });
}

/** Turn the bundled phone server on (start + publish) or off (stop + unpublish). */
export async function setPocketEnabled(enabled: boolean): Promise<PocketSetup> {
  return invoke<PocketSetup>("set_pocket_enabled", { enabled });
}

export interface AgentSessionMapping {
  agent_kind?: AgentSessionKind | null;
  session_id: string;
}

export async function readAgentSessionMappings(
  sessionIds: string[],
): Promise<Record<string, AgentSessionMapping>> {
  return invoke<Record<string, AgentSessionMapping>>("read_agent_session_mappings", { sessionIds: Array.from(new Set(sessionIds)) } satisfies SessionIdsArgs);
}

export interface DefaultShellInfo {
  command: string;
  args: string[];
}

export async function getDefaultShell(): Promise<DefaultShellInfo> {
  return invoke<DefaultShellInfo>("get_default_shell");
}

// ─── Window / leader election ────────────────────────────────────────────────

export async function releaseLeader(): Promise<void> {
  const owned = hasWindowRole();
  setWindowRole(false);
  try {
    await invoke<void>("release_leader");
  } catch (error) {
    setWindowRole(owned);
    throw error;
  }
}

export async function claimLeader(): Promise<boolean> {
  return invoke<boolean>("claim_leader");
}

export async function revealMainWindow(): Promise<void> {
  return invoke<void>("reveal_main_window");
}

export const OPEN_DASHBOARD_EVENT = "mycmux://open-dashboard";

export interface OpenDashboardTarget {
  tabId?: string;
  sessionId?: string;
  turn?: "latest";
}

export async function openMainDashboard(target: OpenDashboardTarget = {}): Promise<boolean> {
  return invoke<boolean>("open_main_dashboard", {
    tabId: target.tabId ?? null,
    sessionId: target.sessionId ?? null,
    turn: target.turn ?? null,
  });
}

export async function focusWindow(label: string, options?: {
  focusPrimary?: boolean;
  expiresAt?: number;
  accountManagementSubscription?: WindowAccountManagementSubscription;
}): Promise<void> {
  return invoke<void>("focus_window", { label, ...options });
}

/** A display-only projection: no terminal snapshots or launch secrets. */
export interface WindowTabIndexTab {
  tab_id: string;
  session_id: string;
  agent_id: string;
  label?: string | null;
  label_source?: PaneTabConfig["label_source"];
  agent_account_id?: string | null;
  display_name?: string | null;
  display_name_source?: "auto" | null;
  type?: PaneTabConfig["type"];
  preset_id?: string | null;
  cwd?: string | null;
  agent_kind?: AgentSessionKind | null;
  agent_session_id?: string | null;
  claude_session_id?: string | null;
  source_kind?: ArtifactSourceKind | null;
  source_path?: string | null;
  command_argv?: string[];
  launch_env?: { MYCMUX_LAUNCH_TARGET?: string };
  lifecycle?: "declared" | null;
  delegated_by_tab_id?: string | null;
  delegated_by_agent_session_id?: string | null;
  delegated_at?: number | null;
  pty_alive: boolean;
  live_agent_kind?: string | null;
}

export interface WindowAccountManagementSubscription {
  publication_id: string;
  subscription_id: string;
}

export interface WindowTabIndex {
  window_label: string;
  pending: boolean;
  account_management_ready?: boolean;
  account_management_subscription?: WindowAccountManagementSubscription | null;
  workspaces: Array<{ id: string; name: string; panes: Array<{ id: string; tabs: WindowTabIndexTab[] }> }>;
}

interface WindowTabIndexSnapshot {
  windows: WindowTabIndex[];
  quitting?: boolean;
}

export function getWindowTabIndex(): Promise<WindowTabIndex[]>;
export function getWindowTabIndex(options: { includeQuitState: true }): Promise<WindowTabIndexSnapshot | WindowTabIndex[]>;
export async function getWindowTabIndex(options?: { includeQuitState: true }): Promise<WindowTabIndexSnapshot | WindowTabIndex[]> {
  if (options) return invoke("get_window_tab_index", options);
  const index = await invoke<WindowTabIndexSnapshot | WindowTabIndex[]>("get_window_tab_index");
  return Array.isArray(index) ? index : index.windows;
}

let windowCloseIntentSequence = 0;
let windowCloseIntentDocument: Promise<number> | undefined;

export function readWindowCloseIntentDocument(publicationId: string | undefined): Promise<number> {
  // A document keeps its generation even if an individual request is delayed.
  return windowCloseIntentDocument ??= invoke<number>("publish_window_fragment", {
    publicationId, readCloseIntentDocument: true,
  }).catch(error => {
    windowCloseIntentDocument = undefined;
    throw error;
  });
}

export async function setWindowCloseIntent(closing: boolean, destroy = false, closedTabs?: readonly object[]): Promise<void> {
  const publicationId = layoutPublicationId();
  const sequence = ++windowCloseIntentSequence;
  const document = await readWindowCloseIntentDocument(publicationId);
  return invoke<void>("set_window_close_intent", {
    closing, sequence, publicationId, document, ...(destroy ? { destroy } : {}), ...(closedTabs ? { closedTabs } : {}),
  });
}

export async function quitApp(): Promise<void> {
  return invoke<void>("quit_app");
}

export interface OpenChildWindowOptions {
  /** `mycmux-w<n>`; omit to take the lowest free index. */
  label?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

/**
 * Phase 3a: open an additional (child) app window and return its label. The
 * window boots hidden and reveals itself after first paint — see App.tsx.
 */
export async function openChildWindow(
  options: OpenChildWindowOptions = {},
): Promise<string> {
  return invoke<string>("open_child_window", {
    label: options.label ?? null,
    x: options.x ?? null,
    y: options.y ?? null,
    width: options.width ?? null,
    height: options.height ?? null,
  });
}

// ─── Multi-window workspace registry (Phase 3b) ──────────────────────────────

/** Broadcast revision counter — ownership changed somewhere. */
export const WINDOW_REGISTRY_CHANGED_EVENT = "mycmux://window-registry-changed";
/** Targeted at the window that has workspaces waiting in its adoption queue. */
export const WINDOW_ADOPT_EVENT = "mycmux://window-adopt";
/** Emitted after the receiver publishes and a dock has committed. */
export const DOCK_SAVE_EVENT = "mycmux://dock-save";

/** One window's published workspace list + its active selection. */
export interface WindowFragment {
  window_label: string;
  /** Synthetic entry: workspaces queued for that window but not yet adopted. */
  pending?: boolean;
  workspaces: WorkspaceConfig[];
  active_workspace_id?: string | null;
  active_pane_id?: string | null;
  active_tab_id?: string | null;
}

export interface WindowAdoptPayload {
  from_label: string;
  to_label: string;
  workspace_ids: string[];
}

export interface OpenWorkspaceWindowOptions extends OpenChildWindowOptions {
  /** The window handing the workspaces over (`windowLabel()`). */
  fromLabel: string;
  /** Serialized workspaces — the same shape `save_persistent_data` stores. */
  workspaces: WorkspaceConfig[];
  /** Startup may meet a native peer that already owns these rows after a reload. */
  startupRestore?: boolean;
  /** The source retains ownership until an addressed receiver acknowledges. */
  deferredAdoption?: boolean;
  creationId?: string;
}

/**
 * Open a window that adopts `workspaces` on boot, and return its label. The
 * caller removes them from its own stores afterwards **without killing any
 * session** — see `tearOutWorkspaceToNewWindow`.
 */
export async function openWorkspaceWindow(
  options: OpenWorkspaceWindowOptions,
): Promise<string> {
  return invoke<string>("open_workspace_window", {
    fromLabel: options.fromLabel,
    workspaces: options.workspaces,
    ...(options.startupRestore ? { startupRestore: true } : {}),
    ...(options.deferredAdoption ? { deferredAdoption: true } : {}),
    ...(options.creationId ? { creationId: options.creationId } : {}),
    label: options.label ?? null,
    x: options.x ?? null,
    y: options.y ?? null,
    width: options.width ?? null,
    height: options.height ?? null,
  });
}

/**
 * Every window publishes its own workspaces here. Main merges the non-main
 * fragments into `data.json`; children never call `savePersistentData`.
 */
export const WINDOW_OPEN_FAILED_EVENT = "mycmux://window-open-failed";
export interface WindowOpenFailure {
  label: string;
  creation_id?: string | null;
  kind: "move" | "restore";
  moved_count: number;
}

/** Sent to every window when the app is quitting: publish, then answer. */
export const QUIT_PREPARE_EVENT = "mycmux://prepare-quit";
export type QuitEvent =
  | { attempt: number; phase: "prepare" | "seal" | "cancel" | "check-update" }
  | { attempt: number; phase: "apply-update"; approvedAttempt: number };
/** Sent to the window that owns data.json once its peers have published. */
export const QUIT_SAVE_EVENT = "mycmux://save-and-quit";

/** What quitting would end or lose in one window. */
export interface QuitImpact {
  runningTabs: number;
  unsentDrafts: boolean;
}

/** The draft answer belongs to this preparation, never an earlier window notification. */
export async function quitPrepared(
  attempt: number, fragmentPublished: boolean, sealed: boolean, timedOut: boolean, dirtyArtifacts: boolean,
  impact?: QuitImpact,
): Promise<void> {
  return invoke<void>("quit_prepared", { attempt, fragmentPublished, sealed, timedOut, dirtyArtifacts, ...impact });
}

/** data.json is written; the app may exit. */
export async function quitSaved(attempt: number): Promise<void> {
  return invoke<void>("quit_saved", { attempt });
}

export function layoutPublicationId(): string | undefined {
  return (globalThis as typeof globalThis & { __MYCMUX_LAYOUT_PUBLICATION_ID__?: string }).__MYCMUX_LAYOUT_PUBLICATION_ID__;
}

export async function publishWindowFragment(fragment: WindowFragment): Promise<void> {
  const publicationId = layoutPublicationId();
  if (agentWireTrialBoot()) return publishTrialWindowFragment(fragment, publicationId);
  return invoke<void>("publish_window_fragment", { fragment, publicationId });
}

export const WINDOW_PUBLISHER_REPLACED_ERROR = "window publisher has been replaced or destroyed";

/** Read the reload generation before this document starts advertising its listener. */
export function readWindowAccountManagementDocument(publicationId: string | undefined): Promise<number> {
  return invoke<number>("publish_window_fragment", { publicationId, readAccountManagementDocument: true });
}

/** Publish the window's listener status independently of its workspace data. */
export function publishWindowAccountManagementReady(
  publicationId: string | undefined,
  accountManagementDocument: number,
  accountManagementSequence: number,
  accountManagementSubscriptionId: string | undefined,
): Promise<void> {
  return invoke<void>("publish_window_fragment", {
    publicationId, accountManagementDocument, accountManagementSequence, accountManagementSubscriptionId,
    accountManagementReady: accountManagementSubscriptionId !== undefined,
  });
}

export type PendingWorkspaceConfig = WorkspaceConfig & {
  detached_dock_receipt?: { token: string; sends: PaneSendDraft[] };
};

/** Read queued workspaces. Legacy dock text remains in native escrow until confirmed. */
export async function takePendingAdoption(label: string): Promise<PendingWorkspaceConfig[]> {
  const publicationId = layoutPublicationId();
  const document = await readWindowCloseIntentDocument(publicationId);
  if (typeof document !== "number") return invoke<WorkspaceConfig[]>("take_pending_adoption", { label });
  return invoke<PendingWorkspaceConfig[]>("take_pending_adoption", { label, publicationId, document });
}

export async function confirmDetachedDockAdoptions(label: string, tokens: string[]): Promise<string[]> {
  const publicationId = layoutPublicationId();
  const document = await readWindowCloseIntentDocument(publicationId);
  return invoke<string[]>("take_pending_adoption", { label, publicationId, document, confirmDockAdoptions: tokens });
}

/** Hand workspaces to another window; returns how many actually moved. */
export async function releaseWorkspaces(
  fromLabel: string,
  workspaceIds: string[],
  toLabel: string,
  composerSends?: readonly PaneSendDraft[],
): Promise<number> {
  if (!composerSends?.length) return invoke<number>("release_workspaces", { fromLabel, workspaceIds, toLabel });
  return invoke<number>("release_workspaces", { fromLabel, workspaceIds, toLabel, composerSends });
}

export async function getWindowFragments(scope: boolean | "pane.list_all" = false): Promise<WindowFragment[]> {
  if (scope === "pane.list_all") return invoke<WindowFragment[]>("get_window_fragments", { forPaneList: true });
  return scope
    ? invoke<WindowFragment[]>("get_window_fragments", { currentWindowOnly: true })
    : invoke<WindowFragment[]>("get_window_fragments");
}

export interface ReloadDraftsLoaded {
  /** The page continues numbering its writes above this. */
  nextSeq: number;
  document?: number;
  recoveryMessage?: string | null;
  reconnectPause?: number | null;
  entries: { tabId: string; payload: string | null; stale?: boolean }[];
}

/**
 * Keep (or, with `null`, delete) one tab's unsent input-box draft in the app
 * process's memory for the page that replaces this one after a renderer reload.
 * With `pending`, a null payload marks an edit and leaves the last copy intact.
 * Never written to disk or WebView storage. Rejects when the text was not kept
 * or the write was superseded by a later sequence.
 */
export async function putReloadDraft(tabId: string, seq: number, payload: string | null, pending?: boolean): Promise<void> {
  return invoke<void>("reload_drafts_put", { tabId, seq, payload, ...(pending && { pending }) });
}

export type ReloadLoss = "artifact" | "image" | "inbox" | "unsent" | "trial" | "launcher" | "terminal" | "sending";

/** Only the page generation and categories cross this boundary. */
export async function putReloadLosses(document: number, seq: number, kinds: ReloadLoss[]): Promise<void> {
  return invoke<void>("reload_drafts_put", { tabId: "", seq, payload: null, losses: { document, kinds } });
}

type WindowReloadResult = "reloaded" | "unsaved" | "layout" | "cooldown" | "failed";

export async function reloadCurrentWindow(allowDraftLoss: boolean): Promise<WindowReloadResult> {
  return invoke<WindowReloadResult>("reload_current_window", { allowDraftLoss });
}

export async function resumeTerminalReconnects(until: number): Promise<boolean> {
  return invoke<boolean>("resume_terminal_reconnects", { until });
}

export async function loadReloadDrafts(): Promise<ReloadDraftsLoaded> {
  return invoke<ReloadDraftsLoaded>("reload_drafts_load");
}

/** Settings-only hydration for windows that must not load workspaces. */
export async function getAppSettings(): Promise<AppSettings & { schema_version: number }> {
  return invoke<AppSettings & { schema_version: number }>("get_app_settings");
}

export async function setAilogMirrorFullTextRoot(root: string | null): Promise<{ root: string | null; revision: number }> {
  return invoke<{ root: string | null; revision: number }>("set_ailog_mirror_full_text_root", { root });
}

/** Hands changed settings to the other windows and to the AI calls; see sharedSettings.ts. */
export function setSharedSettings(patch: Record<string, unknown>): Promise<void> {
  return invoke("set_shared_settings", { patch });
}

export function onAilogMirrorFullTextRootChanged(callback: (revision: number) => void): Promise<UnlistenFn> {
  return listen<number>("ailog-mirror-full-text-root-changed", ({ payload }) => callback(payload));
}

// ─── Persistence commands ────────────────────────────────────────────────────

export interface SuppressedAgentSessionConfig {
  agent_kind: AgentSessionKind;
  agent_session_id: string;
  claude_session_id?: string | null;
}

export interface PaneTabConfig {
  pending_layout_check?: LayoutLaunchCheck;
  agent_account_id?: string | null;
  tab_id?: string | null;
  session_id?: string | null;
  agent_id: string;
  label?: string | null;
  label_source?: "user" | "ai" | "launch" | null;
  launch_label?: string | null;
  display_name?: string | null;
  display_name_source?: "auto" | null;
  /**
   * "launcher" holds no PTY, so a caller that reads this over the socket must
   * not send keystrokes to it. It used to be reported as "terminal", which made
   * a delegation script's `send` look like it succeeded while going nowhere.
   */
  type?: "terminal" | "web" | "browser" | "launcher" | null;
  preset_id?: string | null;
  html_path?: string | null;
  source_path?: string | null;
  source_kind?: ArtifactSourceKind | null;
  preview_path?: string | null;
  cwd?: string | null;
  last_process?: string | null;
  claude_session_id?: string | null;
  agent_kind?: AgentSessionKind | null;
  agent_session_id?: string | null;
  suppressed_agent_sessions?: SuppressedAgentSessionConfig[] | null;
  launch_env?: Record<string, string> | null;
  terminal_snapshot?: string[] | null;
  turn_marks?: TurnMarkPersistSnapshot[] | null;
  lifecycle?: "declared" | null;
  origin?: { kind: "human" | "agent"; parent_tab_id?: string | null } | null;
  delegated_by_tab_id?: string | null;
  delegated_by_agent_session_id?: string | null;
  delegated_at?: number | null;
  declared_prompt?: string | null;
  declared_target?: string | null;
}

export interface PaneConfig {
  pane_id?: string | null;
  /** Runtime PTY identity for tab-less configs during save-time dedupe. */
  session_id?: string | null;
  agent_id: string;
  label: string | null;
  cwd?: string | null;
  last_process?: string | null;
  claude_session_id?: string | null;
  agent_kind?: AgentSessionKind | null;
  agent_session_id?: string | null;
  suppressed_agent_sessions?: SuppressedAgentSessionConfig[] | null;
  launch_env?: Record<string, string> | null;
  active_tab_id?: string | null;
  pinned_tab_id?: string | null;
  tabs?: PaneTabConfig[] | null;
}

export interface DetachedPaneOrigin {
  workspace_id: string;
  pane_id: string;
  tab_id: string;
  index: number;
  column?: number;
  row?: number;
  /** Distinguishes a removed column from a removed row in a surviving column. */
  column_size?: number;
}

export interface WorkspaceConfig {
  /** Keeps the saved ID until the receiver publishes a rescued startup row. */
  preserve_workspace_identity?: boolean;
  detached?: boolean | null;
  detached_from?: DetachedPaneOrigin | null;
  /**
   * Where the window showing this detached workspace sat, in logical pixels.
   * Written by the Rust save path from the live window; read at startup to open
   * the window again where the user left it.
   */
  window_frame?: { x: number; y: number; width: number; height: number } | null;
  id: string;
  name: string;
  name_source?: "auto" | null;
  grid_template_id: string;
  panes: PaneConfig[];
  created_at: number;
  color?: string | null;
  pet?: string | null;
  split_columns?: number[][] | null;
  column_widths?: number[] | null;
  row_heights_per_col?: number[][] | null;
  /** One flag per divider between the columns; `true` = the user dragged it. */
  column_divider_pins?: boolean[] | null;
  /** The same, for the dividers between the panes inside each column. */
  row_divider_pins_per_col?: boolean[][] | null;
  // Legacy fields (read-only, for migration from older data formats)
  split_rows?: number[][] | null;
  row_sizes?: number[] | null;
  column_sizes?: number[][] | null;
  layout_tree?: unknown | null;
}

/** A provider, model and effort one AI feature uses instead of the shared set. */
export interface AiFeatureSet {
  provider: string;
  model: string;
  family?: string | null;
  effort: string;
}

export interface AppSettings {
  font_size: number;
  line_height: number;
  font_family: string;
  theme_id: string;
  theme_tweaks?: ThemeTweaks;
  keybindings?: Record<string, string>;
  ui_density?: string;
  ui_font_scale?: number;
  ui_font_source?: string | null;
  sidebar_width?: number;
  pet_display_mode?: "ws" | "both" | "none";
  pet_new_ws_mode?: "random" | "random-repeat" | "choose" | "fixed";
  pet_disabled?: string[];
  pet_fixed_id?: string | null;
  pet_random_bag?: import("./petAssignment").PetAssignmentBag | null;
  ai_provider?: string;
  ai_model?: string;
  ai_enabled?: boolean;
  ai_link_enabled?: boolean | null;
  ai_model_family?: string | null;
  ai_effort?: string | null;
  ai_feature_sets?: Record<string, AiFeatureSet>;
  chat_font_size?: number | null;
  ailog_auto_summary_enabled?: boolean | null;
  tab_naming_ai_enabled?: boolean | null;
  tab_name_version?: number;
  auto_pane_naming_enabled?: boolean | null;
  auto_workspace_naming_enabled?: boolean | null;
  reply_draft_suggestions_enabled?: boolean | null;
  ailog_usd_jpy_rate?: number;
  ailog_mirror_full_text_root?: string | null;
}

export interface PersistentData {
  schema_version?: number;
  workspaces: WorkspaceConfig[];
  settings: AppSettings;
  active_workspace_id?: string | null;
  active_pane_id?: string | null;
  active_tab_id?: string | null;
}

export interface PersistentDataEnvelope {
  schemaVersion: number;
  data: PersistentData | null;
  supported: boolean;
}

export type NonRetryablePersistentStorageError =
  | { kind: "unsupportedSchema"; schemaVersion: number; message: string }
  | { kind: "invalidPayloadSchema"; schemaVersion: number; message: string }
  | { kind: "unsupportedPlatform"; message: string };

export function nonRetryablePersistentStorageError(
  error: unknown,
): NonRetryablePersistentStorageError | null {
  if (error === null || typeof error !== "object" || Array.isArray(error)) return null;
  const candidate = error as Record<string, unknown>;
  if (typeof candidate.message !== "string") return null;
  if (candidate.kind === "unsupportedPlatform") {
    return { kind: candidate.kind, message: candidate.message };
  }
  if (
    (candidate.kind === "unsupportedSchema" || candidate.kind === "invalidPayloadSchema")
    && typeof candidate.schemaVersion === "number"
    && Number.isInteger(candidate.schemaVersion)
    && candidate.schemaVersion >= 0
  ) {
    return {
      kind: candidate.kind,
      schemaVersion: candidate.schemaVersion,
      message: candidate.message,
    };
  }
  return null;
}

export function unsupportedPersistentSchemaVersion(error: unknown): number | null {
  if (error !== null && typeof error === "object" && !Array.isArray(error)) {
    const candidate = error as Record<string, unknown>;
    if (
      candidate.kind === "unsupportedSchema"
      && typeof candidate.schemaVersion === "number"
      && Number.isInteger(candidate.schemaVersion)
      && candidate.schemaVersion >= 0
    ) {
      return candidate.schemaVersion;
    }
  }
  if (typeof error === "string") {
    const match = /^data\.json schema version (\d+) is not supported by this mycmux build$/.exec(error);
    if (match) return Number(match[1]);
  }
  return null;
}

export function persistentStorageErrorMessage(error: unknown): string {
  if (error !== null && typeof error === "object" && !Array.isArray(error)) {
    const candidate = error as Record<string, unknown>;
    if (
      (candidate.kind === "unsupportedSchema"
        || candidate.kind === "unsupportedPlatform"
        || candidate.kind === "invalidPayloadSchema"
        || candidate.kind === "storage")
      && typeof candidate.message === "string"
    ) {
      return candidate.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export interface LayoutTrialTab {
  tabId: string;
  order: string;
  workspaceId: string;
  paneId: string;
}

export interface LayoutBackupSummary {
  hasGemini?: boolean;
  trialTabs?: LayoutTrialTab[];
  id: string;
  timestampMs: number;
  tabCount: number;
  workspaceNames: string[];
}

export interface LayoutRecoveryList {
  startup: LayoutBackupSummary | null;
  startupUnavailable?: string;
  backups: LayoutBackupSummary[];
}

export async function noteLayoutClose(
  workspaceIds: string[], tabs: { window: string[] } | { workspace: string[] }, trialTabIds?: string[],
  snapshot?: WorkspaceConfig[],
): Promise<void> {
  if (workspaceIds.length === 0) return;
  try {
    await invoke<void>("note_layout_close", {
      workspaceIds, tabs, ...(trialTabIds?.length ? { trialTabIds } : {}), ...(snapshot?.length ? { snapshot } : {}),
    });
  } catch {
    console.warn("[persist] Could not record the layout close");
  }
}

export async function listLayoutBackups(): Promise<LayoutRecoveryList> {
  return invoke<LayoutRecoveryList>("list_layout_backups");
}

export async function readLayoutBackup(id: string, startup = false): Promise<WorkspaceConfig[]> {
  return invoke<WorkspaceConfig[]>("read_layout_backup", { id, startup });
}

export async function loadPersistentData(): Promise<PersistentDataEnvelope> {
  return invoke<PersistentDataEnvelope>("load_persistent_data");
}

export async function savePersistentData(
  data: PersistentData, selectionChanged?: true, finalSave?: true,
): Promise<{ savedSeparately: boolean } | void> {
  return invoke<{ savedSeparately: boolean }>("save_persistent_data", {
    data, ...(selectionChanged ? { selectionChanged } : {}), ...(finalSave ? { finalSave } : {}),
  } satisfies SavePersistentDataArgs);
}

import type { ListedPet } from "./pets";
export type { ListedPet } from "./pets";

export async function listPets(): Promise<ListedPet[]> {
  return invoke<ListedPet[]>("list_pets");
}

export interface GalleryPet {
  id: string;
  displayName: string;
  description: string;
  tags: string[];
  likeCount: number;
  downloadCount: number;
  /** The whole animation side by side — thousands of px wide, not a thumbnail. */
  previewUrl: string;
  /** A single frame: this is the one to show on a card. */
  posterUrl: string;
  atlasSize: string;
  statesDetected: number;
}

export interface GalleryPage {
  pets: GalleryPet[];
  total: number;
}

export interface QuarantinedPet {
  folder: string;
  name: string;
  atlas_width?: number | null;
  atlas_height?: number | null;
  rows?: number | null;
  valid: boolean;
  warning?: string | null;
}

export async function fetchPetGallery(query = "", page = 1, pageSize = 24, sort = "new"): Promise<GalleryPage> {
  return invoke<GalleryPage>("fetch_pet_gallery", { query: query.trim() || null, page, pageSize, sort });
}

export async function installPetFromGallery(id: string): Promise<ListedPet> {
  return invoke<ListedPet>("install_pet_from_gallery", { id });
}

export async function quarantinePet(folder: string): Promise<string> {
  return invoke<string>("quarantine_pet", { folder });
}

export async function restorePet(folder: string): Promise<void> {
  return invoke<void>("restore_pet", { folder });
}

export async function listQuarantinedPets(): Promise<QuarantinedPet[]> {
  return invoke<QuarantinedPet[]>("list_quarantined_pets");
}

export async function sendSocketResponse(id: number, result: any, error: string | null): Promise<void> {
  return invoke<void>("socket_response", { id, result, error } satisfies SocketResponseArgs);
}

// ─── Local path commands ─────────────────────────────────────────────────────

export interface ResolvedLocalPathLink {
  existingPrefix: string;
  isDir: boolean;
}

export async function isLocalDocumentPath(path: string): Promise<boolean> {
  return invoke<boolean>("is_local_document_path", { path } satisfies PathArgs);
}

export async function localLinkDrives(): Promise<string> {
  return invoke<string>("local_link_drives");
}

export async function clickedFileExists(path: string): Promise<boolean> {
  return invoke<boolean>("clicked_file_exists", { path } satisfies PathArgs);
}

export async function resolveLocalPathLinks(
  candidates: string[],
): Promise<Array<ResolvedLocalPathLink | null>> {
  return invoke<Array<ResolvedLocalPathLink | null>>("resolve_local_path_links", { candidates } satisfies CandidatesArgs);
}

export interface LocalFileTime {
  path: string;
  changedAt: number;
}

export async function localFileTimes(paths: string[]): Promise<LocalFileTime[]> {
  return invoke<LocalFileTime[]>("local_file_times", { paths } satisfies PathsArgs);
}

export async function revealInExplorer(path: string): Promise<void> {
  return invoke<void>("reveal_in_explorer", { path } satisfies PathArgs);
}

export async function revealPathInExplorer(uri: string): Promise<void> {
  return invoke<void>("reveal_path_in_explorer", { uri } satisfies UriArgs);
}

export async function openPathWithDefaultApp(uri: string): Promise<void> {
  return invoke<void>("open_path_with_default_app", { uri } satisfies UriArgs);
}

export async function openWithDefault(path: string): Promise<void> {
  return invoke<void>("open_with_default", { path } satisfies PathArgs);
}

// ─── Usage / usage accounts ─────────────────────────────────────────────────

export interface WindowStat {
  pct: number;
  resets_at: string;
}

/** A usage window the API named beyond the fixed four (per-model limits etc.). */
export interface NamedWindowStat {
  key: string;
  window: WindowStat;
}

export type UsageRowState = "ok" | "wait_for_cli" | "cooldown" | "needs_relogin" | "unsupported" | "error";

export interface AccountSubscription {
  plan: string | null;
  source: "claude_profile" | "codex_usage" | "codex_subscription";
  checked_at: string;
  started_at: string | null;
  renews_at: string | null;
  ends_at: string | null;
  will_renew: boolean | null;
}

export interface ProfileUsage {
  subscription?: AccountSubscription | null;
  token_owner_email?: string | null;
  profile_id: string;
  provider: CliProvider;
  label: string;
  email: string | null;
  plan: string | null;
  registered: boolean;
  is_active: boolean;
  /** For Grok, this describes the saved login. Live notices use state and error_code. */
  needs_relogin: boolean;
  state: UsageRowState;
  five_hour: WindowStat | null;
  seven_day: WindowStat | null;
  seven_day_sonnet: WindowStat | null;
  seven_day_opus: WindowStat | null;
  model_windows: NamedWindowStat[];
  reset_tickets?: ResetTickets | null;
  error_code: string | null;
  retry_at: string | null;
  fetched_at: string;
}

export interface AccountUsageReport {
  accounts: ProfileUsage[];
  generated_at: string;
  inventory_error?: string;
  gemini_revision?: number;
}

export type ApiUsageCommand = "account.switch" | "account.use_reset_ticket" | "account.usage";

export async function getAccountUsage(
  refreshMetadata = false, apiCommand?: ApiUsageCommand, afterSwitch = false,
): Promise<AccountUsageReport> {
  if (apiCommand || afterSwitch) return invoke<AccountUsageReport>("get_account_usage", {
    ...(refreshMetadata ? { refreshMetadata: true } : {}),
    ...(apiCommand ? { apiCommand } : {}),
    ...(afterSwitch ? { afterSwitch: true } : {}),
  });
  return refreshMetadata
    ? invoke<AccountUsageReport>("get_account_usage", { refreshMetadata: true })
    : invoke<AccountUsageReport>("get_account_usage");
}

export function getCachedGeminiUsageForApi(): Promise<AccountUsageReport> {
  return invoke<AccountUsageReport>("get_account_usage", {
    apiCommand: "account.usage", geminiOnly: true, afterSwitch: true,
  });
}

export async function getGeminiUsage(refreshMetadata = false): Promise<AccountUsageReport> {
  return invoke<AccountUsageReport>("get_account_usage", {
    geminiOnly: true,
    ...(refreshMetadata ? { refreshMetadata: true } : {}),
  });
}

export async function claimResetTicket(profileId: string, requestId: string, expectedEmail: string | null): Promise<ResetTicketOutcome> {
  return invoke<ResetTicketOutcome>("use_reset_ticket", { profileId, requestId, expectedEmail });
}

/** Same backend executor/state as PC, with API provider binding and logging policy. */
export async function claimResetTicketForApi(provider: SwitchableCliProvider, profileId: string, requestId: string, expectedEmail: string | null): Promise<ResetTicketOutcome> {
  return invoke<ResetTicketOutcome>("use_reset_ticket", {
    profileId, requestId, expectedEmail, apiRequest: true, apiProvider: provider,
  });
}

export type SwitchableCliProvider = "claude" | "codex" | "grok";
export type CliProvider = SwitchableCliProvider | "gemini";

export interface CliAccountProfile {
  foreign_token_owner?: { account_uuid: string; email: string | null; detected_at: string } | null;
  id: string;
  provider: SwitchableCliProvider;
  label: string;
  email: string | null;
  identity_key: string;
  plan: string | null;
  org_name: string | null;
  captured_at: string;
  last_switched_at: string | null;
  needs_relogin: boolean;
}

export interface CliLiveLogin {
  provider: SwitchableCliProvider;
  present: boolean;
  email: string | null;
  identity_key: string | null;
  plan: string | null;
  org_name: string | null;
  matched_profile_id: string | null;
  error: string | null;
}

export interface CliAccountActivePointers {
  claude: string | null;
  codex: string | null;
  grok: string | null;
}

export interface CliOrphanSnapshot {
  id: string;
  provider: SwitchableCliProvider | null;
  captured_at: string | null;
  email: string | null;
  identity_key: string | null;
  plan: string | null;
  org_name: string | null;
  needs_relogin: boolean;
  error: string | null;
}

export interface CliAccountsSnapshot {
  profiles: CliAccountProfile[];
  live: CliLiveLogin[];
  active: CliAccountActivePointers;
  orphans: CliOrphanSnapshot[];
  backup_root: string;
  generated_at: string;
}

export interface CliSwitchResult {
  profile: CliAccountProfile;
  wrote_back_to: string | null;
  backup_dir: string;
  warnings: string[];
}

/** Non-secret launch-token registration status; secrets are write-only over IPC. */
export interface CliLaunchTokenStatus {
  profile_id: string;
  registered_at: string;
  expires_at: string;
  owner_check: "verified" | "org_matched" | "org_shared" | "unverified" | "mismatch";
  owner_checked_at?: string;
  owner_method?: "profile" | "org";
  owner_check_status?: number;
  fingerprint: string;
}

/** Session-only, non-secret proof of the login used at the PTY boundary. */
export interface TabAccountEvidence {
  provider: SwitchableCliProvider;
  profile_id: string;
  method: "claude_launch_token" | "account_home";
  result: CliLaunchTokenStatus["owner_check"] | "matched" | "stale";
  checked_at: string;
  launched_at: string;
  fingerprint?: string;
  owner_email?: string;
  owner_method?: "profile" | "org";
  owner_check_status?: number;
}

export async function getTabAccountEvidence(sessionId: string): Promise<TabAccountEvidence | null> {
  return invoke<TabAccountEvidence | null>("get_tab_account_evidence", { sessionId });
}

export async function recheckTabAccount(sessionId: string): Promise<TabAccountEvidence | null> {
  return invoke<TabAccountEvidence | null>("recheck_tab_account", { sessionId });
}


/** Only public progress; the hidden PTY and its secret output stay native. */
export interface ClaudeSetupTokenEvent {
  login_id: string;
  profile_id: string;
  state: "starting" | "waiting_browser" | "code_available" | "confirming" | "checking_owner" | "saved" | "mismatch" | "failed" | "cancelled" | "timeout";
  url?: string;
  reason?: string;
  status?: CliLaunchTokenStatus;
}
export async function startClaudeSetupToken(profileId: string): Promise<ClaudeSetupTokenEvent> {
  return invoke<ClaudeSetupTokenEvent>("start_claude_setup_token", { profileId });
}
export async function submitClaudeSetupCode(loginId: string, code: string): Promise<void> {
  return invoke<void>("submit_claude_setup_code", { loginId, code });
}
export async function cancelClaudeSetupToken(loginId: string): Promise<void> {
  return invoke<void>("cancel_claude_setup_token", { loginId });
}
export async function getClaudeSetupTokenState(): Promise<ClaudeSetupTokenEvent | null> {
  return invoke<ClaudeSetupTokenEvent | null>("get_claude_setup_token_state");
}
export function onClaudeSetupToken(callback: (event: ClaudeSetupTokenEvent) => void): Promise<() => void> {
  return listen<ClaudeSetupTokenEvent>("claude-setup-token", event => callback(event.payload));
}

export async function getCliLaunchTokens(): Promise<CliLaunchTokenStatus[]> {
  return invoke<CliLaunchTokenStatus[]>("get_cli_launch_tokens");
}

type LaunchTokenUpdate = CliLaunchTokenStatus & { notification_sent?: boolean };

export async function setCliLaunchToken(profileId: string, token: string, writeId?: string): Promise<LaunchTokenUpdate> {
  return invoke<LaunchTokenUpdate>("set_cli_launch_token", writeId ? { profileId, token, writeId } : { profileId, token });
}

export async function recheckCliLaunchToken(profileId: string, writeId?: string): Promise<LaunchTokenUpdate> {
  return invoke<LaunchTokenUpdate>("recheck_cli_launch_token", writeId ? { profileId, writeId } : { profileId });
}

export async function removeCliLaunchToken(profileId: string): Promise<void> {
  return invoke<void>("remove_cli_launch_token", { profileId });
}

export async function listCliAccounts(): Promise<CliAccountsSnapshot> {
  return invoke<CliAccountsSnapshot>("list_cli_accounts");
}

export async function captureCliAccount(provider: SwitchableCliProvider, label?: string): Promise<CliAccountProfile> {
  return invoke<CliAccountProfile>("capture_cli_account", { provider, label } satisfies CaptureCliAccountArgs);
}

export async function switchCliAccount(provider: SwitchableCliProvider, profileId: string, apiRequest = false): Promise<CliSwitchResult> {
  const args = apiRequest ? { provider, profileId, apiRequest: true } : { provider, profileId };
  return invoke<CliSwitchResult>("switch_cli_account", args satisfies SwitchCliAccountArgs);
}

export async function removeCliAccount(profileId: string): Promise<void> {
  return invoke<void>("remove_cli_account", { profileId } satisfies ProfileIdArgs);
}

export async function renameCliAccount(profileId: string, label: string): Promise<CliAccountProfile> {
  return invoke<CliAccountProfile>("rename_cli_account", { profileId, label } satisfies RenameCliAccountArgs);
}

export type CliOrphanAction = "register" | "discard";

export async function resolveCliAccountOrphan(
  orphanId: string,
  action: CliOrphanAction,
  label?: string,
): Promise<CliAccountProfile | null> {
  return invoke<CliAccountProfile | null>("resolve_cli_account_orphan", {
    orphanId,
    action,
    label,
  } satisfies ResolveCliAccountOrphanArgs);
}

// ─── Isolated CLI login (add an account without touching the live one) ───────

export type CliLoginMode = "new" | "reauth";
export type CliLoginPurpose = { kind: "global_staging" } | { kind: "account_home"; profile_id: string };
export type CliAccountHomeState = "created" | "awaiting_login" | "ready" | "needs_login";
export interface CliAccountHomeStatus {
  provider: SwitchableCliProvider;
  profile_id: string;
  state: CliAccountHomeState;
  owner: string;
  generation: number;
}
export interface CliAccountHomeLoginStatus {
  login_id: string;
  provider: SwitchableCliProvider;
  profile_id: string;
  state: "pending" | "ready" | "failed";
  reason: string | null;
  home: CliAccountHomeStatus;
}
export async function listCliAccountHomes(): Promise<CliAccountHomeStatus[]> {
  return invoke<CliAccountHomeStatus[]>("list_cli_account_homes");
}
export async function getCliAccountHomeLogin(loginId: string): Promise<CliAccountHomeLoginStatus> {
  return invoke<CliAccountHomeLoginStatus>("get_cli_account_home_login", { loginId });
}
export async function unregisterCliAccountHome(provider: SwitchableCliProvider, profileId: string): Promise<void> {
  return invoke<void>("unregister_cli_account_home", { provider, profileId });
}

/**
 * Opaque login reservation. The tab sends only MYCMUX_CLI_LOGIN_ID;
 * create_session resolves its command, arguments and home inside Rust.
 * Legacy command/args/env/staging_dir fields are empty for wire compatibility.
 * They must never be used to choose a home in the UI.
 */
export interface CliLoginSession {
  login_id: string;
  provider: SwitchableCliProvider;
  command: string;
  args: string[];
  env: Record<string, string>;
  staging_dir: string;
}

export interface CliLoginSessionStatus {
  login_id: string;
  provider: SwitchableCliProvider;
  mode: string;
  staging_dir: string;
  elapsed_secs: number;
}

export interface CliLoginCompletedPayload {
  login_id: string;
  profile: CliAccountProfile;
  updated_existing: boolean;
  purpose?: CliLoginPurpose;
}

export interface CliLoginFailedPayload {
  login_id: string;
  code: string;
}

export interface CliLoginIdentityMismatchPayload {
  login_id: string;
  email: string | null;
}

export const CLI_LOGIN_COMPLETED_EVENT = "mycmux://cli-login-completed";
export const CLI_LOGIN_FAILED_EVENT = "mycmux://cli-login-failed";
export const CLI_LOGIN_IDENTITY_MISMATCH_EVENT = "mycmux://cli-login-identity-mismatch";

/** Rust gives up on an unfinished login after this long and emits login_timeout. */
export const CLI_LOGIN_TIMEOUT_MS = 600_000;

export async function beginCliLogin(
  provider: SwitchableCliProvider,
  mode: CliLoginMode,
  expectedProfileId?: string,
  purpose?: CliLoginPurpose,
): Promise<CliLoginSession> {
  return invoke<CliLoginSession>("begin_cli_login", {
    provider,
    mode,
    expectedProfileId,
    ...(purpose ? { purpose } : {}),
  } satisfies BeginCliLoginArgs);
}

export async function cancelCliLogin(loginId: string): Promise<void> {
  return invoke<void>("cancel_cli_login", { loginId } satisfies LoginIdArgs);
}

// ─── Launcher commands ─────────────────────────────────────────────

export interface LauncherDirSection {
  id: string;
  label: string;
}

export interface LauncherDirEntry {
  id: string;
  section: string;
  label: string;
  path: string;
  source: "manual" | "auto";
  added_at: string;
  rule_id?: string;
  signal?: "git" | "folder" | "session" | "mention";
  seen_at?: string;
}

export interface LauncherDirsDoc {
  version: number;
  sections: LauncherDirSection[];
  entries: LauncherDirEntry[];
  ignored_paths: string[];
  rules: unknown[];
  last_scan: unknown | null;
  export: {
    roots_txt_mtime_ms: number | null;
    roots_txt_written_at: string | null;
    last_external_merge_at: string | null;
  };
}

export interface LauncherDirsView {
  doc: LauncherDirsDoc;
  entries_exist: Array<[string, boolean]>;
  json_path: string;
  roots_txt_path: string;
  home_path: string;
  test_profile_active: boolean;
}

export async function launcherDirsGet(): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_get");
}

export async function launcherDirsSetSectionLabel(sectionId: string, label: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_set_section_label", { sectionId, label });
}

export async function launcherDirsAddEntry(sectionId: string, path: string, label?: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_add_entry", { sectionId, path, label });
}

export async function launcherDirsUpdateEntry(id: string, label: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_update_entry", { id, label });
}

export async function launcherDirsRemoveEntry(id: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_remove_entry", { id });
}

export async function launcherDirsMoveEntry(id: string, direction: "up" | "down"): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_move_entry", { id, direction });
}

export async function launcherDirsPinEntry(id: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_pin_entry", { id });
}

export async function launcherDirsIgnorePath(path: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_ignore_path", { path });
}

export async function launcherDirsUnignorePath(path: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_unignore_path", { path });
}

export async function launcherDirsExportRoots(): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_export_roots");
}

export interface LauncherDirCandidate {
  path: string;
  label: string;
  section: string;
  signal: NonNullable<LauncherDirEntry["signal"]>;
  seen_at: string | null;
  rule_id: string | null;
  source: "rule" | "mru";
}

export interface LauncherDirsLastScan {
  at: string;
  duration_ms: number;
  results: Record<string, { count: number; truncated: boolean; error: string | null }>;
  candidates: LauncherDirCandidate[];
  more: number;
}

export async function launcherDirsScanNow(): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_scan_now");
}

export async function launcherDirsUpsertRule(rule: unknown): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_upsert_rule", { rule });
}

export async function launcherDirsDeleteRule(id: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_delete_rule", { id });
}

export async function launcherDirsSetRuleEnabled(id: string, enabled: boolean): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_set_rule_enabled", { id, enabled });
}

export async function launcherDirsSetRuleMode(id: string, mode: "auto" | "suggest"): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_set_rule_mode", { id, mode });
}

export async function launcherDirsRegisterCandidate(sectionId: string, path: string): Promise<LauncherDirsView> {
  return invoke<LauncherDirsView>("launcher_dirs_register_candidate", { sectionId, path });
}

export async function launcherRecordDirMru(path: string): Promise<void> {
  return invoke<void>("launcher_record_dir_mru", { path });
}

export interface FeedbackDestinationStatus { configured: boolean }
export interface FeedbackImage { mime: "image/png" | "image/jpeg"; data: string }
export interface FeedbackRequest {
  category: string; feature: string; problem: string; want: string; urgency: string; sender: string;
  images: FeedbackImage[];
}
export {
  getFeedbackDestinationStatus, saveFeedbackDestination, removeFeedbackDestination, captureFeedbackMain, sendFeedback,
} from "../components/feedback/feedbackApi";

export interface TabNameRequest {
  id: string; tabId: string; sessionId: string; agentKind: string; agentSessionId?: string; accountId?: string; cwd: string;
  now: string; label: string; commandLabel?: string; title: string; passed: string[]; count: number; countedTo: number;
  project?: string; redo?: string; textAt?: number; passedRun?: string;
}
export interface TabNameRow {
  id: string; first: string; recent: string[]; spec: string; title: string; label: string; folder: string; now: string;
  commandLabel?: string; specTimedOut?: boolean;
  count: number; countedTo: number; withheld: boolean;
  project?: string; redo?: string; textAt?: number; passedRun?: string;
  /** When the record was last written, in milliseconds. */
  usedAt?: number;
}
export interface TabNameMaterials { rows: TabNameRow[]; projects: string[]; others: string[] }
export async function tabNameMaterials(requests: TabNameRequest[], projects: string[], others: string[], countOnly: boolean): Promise<TabNameMaterials> {
  return invoke<TabNameMaterials>("tab_name_materials", { requests, projects, others, countOnly });
}
/** A text sent to a terminal whose CLI keeps no record mycmux can read. */
export async function noteNamingText(sessionId: string, text: string, agentSessionId?: string, accountId?: string, launch?: boolean): Promise<void> {
  return invoke<void>("tab_name_note_passed", { sessionId, text, agentSessionId, accountId, launch });
}
export interface StoredTabName {
  name: string; number: number; project: string; attribute: string; previous: string;
  namedAt: number; askedAt: number; textAt: number; count: number; countedTo: number;
  reviewAt?: number; passedRun?: string; revision?: number;
}
export async function loadTabNames(): Promise<Record<string, StoredTabName>> {
  return invoke<Record<string, StoredTabName>>("tab_names_load");
}
export type TabNameChange = Partial<StoredTabName> & { expectedNamedAt?: number };
export async function saveTabNames(entries: Record<string, TabNameChange>): Promise<Record<string, StoredTabName>> {
  return invoke<Record<string, StoredTabName>>("tab_names_save", { entries });
}
