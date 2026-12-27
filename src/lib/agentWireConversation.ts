import type {
  ConversationRef, WireApprovalDetails, WireConversationStatus, WireFileEdit, WireModelChoice, WireNotice, WireRateLimits, WireRequest,
  WireSlashCommand, WireText, WireTranscriptEntry,
} from "./agentWireTypes";
import type { TrialAgent } from "./agentWireProduct";
import { combineTrialHistory } from "./trialHistory";

export interface TrialItem {
  id: string;
  position: string;
  sequence: string;
  role: "user" | "assistant" | "detail" | "information" | "error";
  title: string;
  text: string;
  details: string[];
  complete: boolean;
  truncated: boolean;
  /** A queued user addition keeps its original text and its own cancellation mark. */
  cancelled?: boolean;
  savedAddition?: boolean;
  /** What a tool acted on, for its one-line label and its failure mark (C3f1 step 5). */
  tool?: TrialToolFacts;
  /**
   * How many Markdown blocks the message had when it first came by a snapshot (a status read), not as a notice. The
   * view draws those as they are and fades only the blocks added after them. A row that first came as a notice
   * has none (C3f1 stage review, round 2, F1A2-07).
   */
  restoredBlocks?: number;
}

export interface TrialToolFacts {
  originalCommand?: string;
  kind: "command" | "file" | "other";
  command: string | null;
  exitCode: string | null;
  status: string | null;
  paths: string[];
}

export interface TrialConversationState {
  status: WireConversationStatus;
  items: TrialItem[];
  omitted: boolean;
  error?: string;
  rateLimits?: WireRateLimits;
  models?: WireModelChoice[];
  commands?: WireSlashCommand[];
  unverifiedVersion?: { port: string; version: string };
  /** How each turn this view heard end, by turn id. A turn whose end never came is not in it (F1A-11). */
  turnEnds?: Readonly<Record<string, string>>;
}

/** Rows without a stable wire id use their position in the saved transcript. */
export const TRIAL_SAVED_PREFIX = "saved:";

export function isTrialSavedItem(item: TrialItem): boolean {
  return item.savedAddition === true || item.id.startsWith(TRIAL_SAVED_PREFIX) || "nativeId" in item;
}

/** A notice of a replay (`session/load`): its turn is named `acp-replay-<n>`, whatever else it says (C3a step 6). */
export function isTrialReplayTurn(turnId: string | null | undefined): boolean {
  return typeof turnId === "string" && turnId.startsWith("acp-replay-");
}

// How a saved reply ended, by the words of `turn_status` (transcript.rs). One that ended as usual says nothing.
const savedTurnEnds: Readonly<Record<string, string>> = { interrupted: "途中で止めました", failed: "途中で失敗しました" };
const savedTurnEndUnknown = "最後まで届いたか分かりません";
const savedOmitted = "これより前は省きました";

/** The rows of a saved transcript that are not a message or a tool: each one says by itself what happened. */
export const trialSavedNotes: ReadonlySet<string> = new Set([...Object.values(savedTurnEnds), savedTurnEndUnknown, savedOmitted]);

/**
 * A saved addition and its snapshot share [null, itemId]. Its place comes from the transcript,
 * and the null turn keeps it out of the work log of the reply that happened to be active.
 */
export function savedTranscriptItems(
  entries: readonly WireTranscriptEntry[] | undefined, live: readonly TrialItem[] = [], omitted = false,
): TrialItem[] {
  const saved = (entries ?? []).flatMap((entry, index): TrialItem[] => {
    const identity = "turnId" in entry && entry.turnId && entry.itemId
      ? { id: itemKey(entry.turnId, entry.itemId), nativeId: entry.itemId, turnId: entry.turnId }
      : { id: TRIAL_SAVED_PREFIX + index };
    const base = { ...identity, position: "0", sequence: "0", complete: true, truncated: false };
    switch (entry.kind) {
      case "user": return [{ ...base, role: "user", title: "", text: entry.text, details: [], truncated: entry.cut === true,
        ...(entry.itemId && !entry.turnId ? { id: itemKey(null, entry.itemId), savedAddition: true, cancelled: entry.cancelled === true } : {}) }];
      case "agent": return [{ ...base, role: "assistant", title: "", text: entry.text, details: [], truncated: entry.cut === true }];
      case "tool": return [{ ...base, role: "detail", title: "処理", text: "", details: [entry.line],
        tool: { kind: "other", command: null, exitCode: null, status: entry.status, paths: [] } }];
      case "turnEnd": return entry.status === "completed" ? []
        : [{ ...base, role: "detail", title: savedTurnEnds[entry.status] ?? savedTurnEndUnknown, text: "", details: [] }];
      case "omitted": return [{ ...base, role: "detail", title: savedOmitted, text: "", details: [] }];
    }
  });
  if (!live.length) return saved;
  const additions = new Map(saved.filter(row => row.savedAddition).map(row => [row.id, row]));
  const carried = live.filter(item => {
    const row = additions.get(item.id);
    if (!row || item.role !== "user") return !isTrialSavedItem(item);
    // Keep the saved position, the fullest known text and a cancellation seen from either source.
    if (item.cancelled) row.cancelled = true;
    if (row.truncated && item.complete && item.text.length > row.text.length && item.text.startsWith(row.text)) {
      row.text = item.text;
      row.truncated = item.truncated;
    }
    return false;
  });
  if (!saved.some(row => "nativeId" in row)) return [...saved, ...carried];
  // These are mycmux rows, not JSONL offsets. Only exact turn/item pairs may match.
  return combineTrialHistory(saved.map(row => ({ ...row, archiveEnd: "0" })), carried, undefined, undefined, omitted);
}

const itemLimit = 512;
const textLimit = 1024 * 1024;
const transcriptLimit = 8 * textLimit;

export function sameSubscription(a: ConversationRef | undefined, b: ConversationRef | undefined): boolean {
  return !!a && !!b && a.tabId === b.tabId && a.threadId === b.threadId
    && a.generation === b.generation && a.subscriptionId === b.subscriptionId;
}

export function belongsToConversation(notice: WireNotice, ref: ConversationRef): boolean {
  return notice.generation === ref.generation && notice.threadId === ref.threadId
    && notice.subscriptionId === ref.subscriptionId;
}

function itemKey(turn: string | null, item: string): string {
  return JSON.stringify([turn, item]);
}

export function fileEditDetails(edit: WireFileEdit): string[] {
  const kind = edit.kind && typeof edit.kind === "object" ? edit.kind as Record<string, unknown> : {};
  const operation = kind.type === "add" ? "追加" : kind.type === "delete" ? "削除"
    : kind.type === "update" && typeof kind.movePath === "string" ? "移動"
    : kind.type === "update" ? "変更" : "ファイル操作";
  return [
    operation + " " + edit.path,
    ...(operation === "移動" ? ["移動先 " + String(kind.movePath)] : []),
    edit.diff,
  ];
}

const approvalLabels: Record<keyof WireApprovalDetails, string> = {
  environmentId: "実行する場所",
  commandActions: "コマンドが行う操作",
  availableDecisions: "Codex が出した選択肢（ここで選べるのは「今回だけ許可」と「拒否」だけです）",
  proposedExecpolicyAmendment: "次から確認しないコマンドの案（ここでは使いません）",
  proposedNetworkPolicyAmendments: "次からの接続の許可と拒否の案（ここでは使いません）",
};

export function approvalNetworkTarget(network: unknown): string {
  if (!network || typeof network !== "object") return "";
  const { protocol, host } = network as Record<string, unknown>;
  return typeof protocol === "string" && protocol.trim() && typeof host === "string" && host.trim()
    ? protocol + " " + host : "";
}

/** Use the same decision at the button and at dispatch. Rust checked the original JSON before projecting it here,
 * and lets a version of the CLI that was not checked allow only a request it read whole. */
export function trialApprovalAllowed(request: WireRequest): boolean {
  if (request.type === "question" || request.canAccept !== true) return false;
  if (request.type === "fileApproval") return !request.grantRoot && request.changes.length > 0;
  const permissions = request.additionalPermissions;
  if (permissions != null && (typeof permissions !== "object" || Array.isArray(permissions) || Object.keys(permissions).length)) return false;
  if (request.networkContext != null) return !!approvalNetworkTarget(request.networkContext);
  return !!request.command?.trim();
}

/** Escape once, when rendering. Keep line endings, tabs and the joiners used by emoji and scripts.
 * A literal escape in the original must look different from an actual hidden character. */
export function visibleApprovalText(text: string): string {
  const hidden = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u2069\u3164\uFEFF\u{E0000}-\u{E007F}]|\r(?!\n)|\\(?=u\{[0-9a-fA-F]{4,6}\})/gu;
  return text.replace(hidden, character => "\\u{" + character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "}");
}

export function trialRequestDetails(request: WireRequest, agent: TrialAgent = "codex"): string[] {
  switch (request.type) {
    case "commandApproval": {
      const network = request.networkContext;
      const context = network && typeof network === "object" ? network as Record<string, unknown> : null;
      return [
        ...(request.command ? [request.command] : []),
        ...(request.cwd ? ["作業フォルダ " + request.cwd] : agent === "codex" ? ["作業フォルダは分かりません"] : []),
        ...(context ? ["接続先 " + String(context.protocol ?? "") + " " + String(context.host ?? ""),
          JSON.stringify(context, null, 2)] : []),
        ...(request.additionalPermissions ? ["追加の許可", JSON.stringify(request.additionalPermissions, null, 2)] : []),
        ...Object.entries(request.approvalDetails ?? {}).flatMap(([key, value]) =>
          key === "environmentId" && value === "local"
            ? [approvalLabels.environmentId + ": この PC"]
            : [approvalLabels[key as keyof WireApprovalDetails] ?? key, JSON.stringify(value, null, 2)]),
        ...(request.reason ? [request.reason] : []),
      ];
    }
    case "fileApproval":
      return [
        ...request.changes.flatMap(fileEditDetails),
        ...(request.patchEmittedAtMs != null ? ["Codex が変更を知らせた時刻（ミリ秒） " + request.patchEmittedAtMs] : []),
        ...(request.grantRoot ? ["対象フォルダ " + request.grantRoot] : []),
        ...(request.reason ? [request.reason] : []),
      ];
    case "question":
      return request.questions.flatMap(q => [q.header, q.question, ...(q.options ?? []).flatMap(o => [o.label, o.description])]);
  }
}

const toolNames: Record<string, string> = {
  commandExecution: "コマンド", fileChange: "ファイルの変更", webSearch: "ウェブ検索",
  mcpToolCall: "ツール", dynamicToolCall: "ツール", imageGeneration: "画像の生成",
  imageView: "画像の表示", contextCompaction: "会話の要約", collabAgentToolCall: "エージェント",
  wait: "待機", sleep: "待機", collab_wait: "待機", enteredReviewMode: "レビュー開始", exitedReviewMode: "レビュー終了",
};

export function trialToolTitle(name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(toolNames, name) ? toolNames[name] : undefined;
}

// The words a tool's or a helper agent's state comes in, one table for the shine and for the finish: a word that is
// not in it is unknown, and an unknown state is neither running nor finished (C3f1 stage review, round 3, F1A3-22).
const stateWords: Readonly<Record<string, "running" | "finished" | "failed">> = {
  inprogress: "running", "in progress": "running", in_progress: "running", "in-progress": "running", running: "running", started: "running",
  completed: "finished", complete: "finished", finished: "finished", done: "finished",
  failed: "failed", errored: "failed", error: "failed",
};

export function trialStateKind(status: string | null | undefined): "running" | "finished" | "failed" | "unknown" {
  const word = (status ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(stateWords, word) ? stateWords[word]! : "unknown";
}

function renderNotice(event: WireNotice, old: TrialItem): TrialItem | undefined {
  const replace = (text: string, complete = old.complete) => ({ ...old, text, complete });
  const append = (text: string) => old.complete ? old : replace(old.text + text);
  switch (event.kind) {
    case "messageStarted": return { ...old, role: event.role };
    case "messageCancelled":
      return event.turnId === null && old.role === "user" && old.complete && !old.cancelled
        ? { ...old, cancelled: true } : undefined;
    case "messageDelta": return { ...append(event.text), role: "assistant" };
    // `cleared`: the full text is empty on purpose and replaces what was shown; an empty `text` without it
    // carried no text, and what was shown stays (C3f1 stage review F1A-03).
    case "messageCompleted": return { ...replace(event.cleared === true ? "" : event.text || old.text, true), role: event.role,
      truncated: event.text || event.cleared === true ? false : old.truncated };
    case "commandOutput":
    case "fileOutputDelta":
    case "planDelta": return { ...append(event.text), title: old.title || (event.kind === "planDelta" ? "計画" : "出力") };
    case "agentError": return { ...replace(event.message, true), role: "error", title: "エラー" };
    case "information": return { ...replace(event.message, true), role: "information" };
    case "toolProgress": return append((old.text ? "\n" : "") + event.message);
    case "toolStarted":
    case "toolCompleted": {
      const tool = event.tool;
      const complete = event.kind === "toolCompleted";
      const title = trialToolTitle(tool.name) ?? "処理";
      return {
        ...old, title, complete,
        tool: { kind: tool.name === "commandExecution" ? "command" : tool.name === "fileChange" ? "file" : "other",
          command: tool.commandLabel ?? tool.command,
          ...(tool.commandLabel && tool.command ? { originalCommand: tool.command } : {}),
          exitCode: tool.exitCode, status: tool.status, paths: tool.changes.map(change => change.path) },
        text: tool.output ?? old.text,
        details: [
          ...(title === "処理" ? [tool.name] : []),
          ...(tool.command ? [tool.command] : []),
          ...(tool.cwd ? ["作業フォルダ " + tool.cwd] : []),
          ...(tool.exitCode !== null ? ["終了コード " + tool.exitCode] : []),
          ...tool.changes.flatMap(fileEditDetails),
        ],
      };
    }
    case "fileChange": return { ...old, title: "ファイルの変更", details: event.changes.flatMap(fileEditDetails),
      tool: { kind: "file", command: null, exitCode: null, status: old.tool?.status ?? null, paths: event.changes.map(change => change.path) },
      text: event.output ?? old.text };
    case "plan": return { ...replace(event.text ?? old.text, event.completed), title: "計画",
      details: event.steps.map(({ status, step }) => (status === "completed" ? "完了 " : status === "inProgress" ? "進行中 " : "未着手 ") + step) };
    case "reasoning": return { ...replace(event.completed ? event.text || old.text : old.text + event.text, event.completed),
      title: event.summary ? "考え方の要約" : "考え方" };
    case "subagent": {
      // A helper agent's own state is the row's state: only an "in progress" one runs, a finished or failed one is
      // complete, and a state nobody knows is neither running nor finished (F1A2-14).
      const state = trialStateKind(event.status);
      const failed = state === "failed";
      const finished = failed || state === "finished";
      return { ...old, title: event.action === "wait" ? "待機" : "エージェント", complete: finished,
        tool: { kind: "other", command: null, exitCode: null, status: failed ? "failed" : finished ? "completed" : event.status ?? "unknown", paths: [] },
        details: event.agents.map((_, index) => "サブエージェント " + (index + 1)) };
    }
    case "hookStarted":
    case "hookCompleted": return { ...old, title: "フック", complete: event.kind === "hookCompleted",
      details: event.hook.eventName ? [event.hook.eventName] : [] };
    case "contextCompaction": return { ...old, title: "会話の要約", complete: event.completed, text: event.summary ?? old.text };
    case "requestResolved": return { ...old, title: event.source === "localUi" ? "あなたが応答しました" : "応答済み", complete: true };
    default: return undefined;
  }
}

function emptyItem(id: string, sequence: string): TrialItem {
  return { id, position: sequence, sequence, role: "detail", title: "", text: "", details: [], complete: false, truncated: false };
}

function withNoticeItem(items: TrialItem[], event: WireNotice): TrialItem[] {
  const item = "itemId" in event ? event.itemId ?? event.kind
    : event.kind === "requestResolved" ? event.requestId : event.kind;
  const id = itemKey(event.turnId, item);
  const existing = items.find(row => row.id === id);
  if (existing && BigInt(existing.sequence) >= BigInt(event.sequence)) return items;
  const next = renderNotice(event, existing ?? emptyItem(id, event.sequence));
  return next ? putItem(items, { ...next, sequence: event.sequence }) : items;
}

function putItem(items: TrialItem[], next: TrialItem): TrialItem[] {
  if (next.text.length > textLimit) {
    const last = next.text.charCodeAt(textLimit - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? textLimit - 1 : textLimit;
    next = { ...next, text: next.text.slice(0, end), truncated: true };
  }
  if (items.some(item => item.id === next.id)) return items.map(item => item.id === next.id ? next : item);
  return [...items, next];
}

/** The turns the rows belong to (the id of a live row is its [turn, item] pair). */
export function trialTurnsOf(items: readonly TrialItem[]): Set<string> {
  const turns = new Set<string>();
  for (const item of items) {
    if (!item.id.startsWith("[")) continue;
    try {
      const [turn] = JSON.parse(item.id) as [unknown];
      if (typeof turn === "string") turns.add(turn);
    } catch {
      // A row whose id is not a pair names no turn.
    }
  }
  return turns;
}

/**
 * The table of ends with only the turns that have a row on the screen: the rows are capped, and an end of a turn
 * that left them is read again from the saved history when it is shown (F1A2-25).
 */
function boundEnds(
  ends: Readonly<Record<string, string>> | undefined, items: readonly TrialItem[],
): Readonly<Record<string, string>> | undefined {
  if (!ends) return ends;
  const shown = trialTurnsOf(items);
  const kept: Record<string, string> = {};
  let dropped = false;
  for (const turn of Object.keys(ends)) {
    if (shown.has(turn)) kept[turn] = ends[turn]!;
    else dropped = true;
  }
  return dropped ? kept : ends;
}

function capItems(items: TrialItem[]): { items: TrialItem[]; omitted: boolean } {
  let remaining = transcriptLimit;
  let start = items.length;
  while (start > Math.max(0, items.length - itemLimit)) {
    const item = items[start - 1]!;
    const size = item.text.length + item.details.reduce((sum, detail) => sum + detail.length, 0);
    if (size > remaining) break;
    remaining -= size;
    start--;
  }
  return { items: start ? items.slice(start) : items, omitted: start > 0 };
}

function withSnapshotText(items: TrialItem[], text: WireText): TrialItem[] {
  const id = itemKey(text.turnId, text.itemId);
  const old = items.find(item => item.id === id);
  const cancelled = text.turnId === null && text.role === "user" && text.completed && text.cancelled === true;
  if (old && (BigInt(old.sequence) > BigInt(text.sequence) ||
    (text.truncated && old.text.length > text.text.length && old.text.startsWith(text.text)))) {
    // A shorter snapshot can still carry the first news that this message was cancelled.
    return cancelled && old.role === "user" && old.complete && !old.cancelled
      ? putItem(items, { ...old, cancelled: true }) : items;
  }
  return putItem(items, {
    ...(old ?? emptyItem(id, text.position ?? text.sequence)), sequence: text.sequence, role: text.role, text: text.text,
    complete: text.completed, truncated: text.truncated, ...(cancelled ? { cancelled: true } : {}),
  });
}

export function trialConnectionLost(notice: WireNotice): boolean {
  return notice.kind === "error" && !notice.willRetry
    && (notice.code === "trial_connection_unconfirmed" || notice.message === "trial_connection_unconfirmed");
}

export function applyTrialNotice(state: TrialConversationState, notice: WireNotice): TrialConversationState {
  const current = state.status;
  if (!belongsToConversation(notice, current.conversation) || BigInt(notice.sequence) !== BigInt(current.sequence) + 1n) return state;
  const next = { ...current, sequence: notice.sequence };
  if (trialConnectionLost(notice)) {
    next.activity = "unknown";
    next.activeTurnId = null;
    next.noResponse = false;
  } else if (notice.kind === "turnStarted") {
    next.activeTurnId = notice.turnId;
    next.activity = "turning";
  } else if (notice.kind === "turnCompleted" && notice.turnId && notice.turnId === next.activeTurnId) {
    next.lastTurn = { turnId: notice.turnId, status: notice.status };
    next.activeTurnId = null;
    next.activity = "ready";
    next.noResponse = false;
  } else if (notice.kind === "noResponse") {
    // A notice of the conversation's state only (C3a step 5g): it is not a row and is not saved.
    next.noResponse = notice.silent;
  } else if (notice.kind === "replayEnded") {
    next.replaying = false;
  } else if (notice.kind === "approval" || notice.kind === "question") {
    next.pending = [...next.pending.filter(request => request.requestId !== notice.request.requestId), notice.request];
  } else if (notice.kind === "requestResolved") {
    next.pending = next.pending.filter(request => request.requestId !== notice.requestId);
  } else if (notice.kind === "configurationChanged") {
    next.configuration = notice.configuration;
  } else if (notice.kind === "tokenUsage") {
    next.tokenUsage = notice.usage;
  }
  // The first row of a replay takes the place of the saved rows shown so far (the same words must not show twice); a replay
  // that ended with no row (`replayEnded` with 0 items) leaves them.
  const shown = isTrialReplayTurn(notice.turnId) && state.items.some(isTrialSavedItem)
    ? state.items.filter(item => !isTrialSavedItem(item)) : state.items;
  const { items, omitted } = capItems(withNoticeItem(shown, notice));
  // Rows pushed off the screen by this notice take the ends of their turns with them (F1A3-21).
  const turnEnds = notice.kind === "turnCompleted" && notice.turnId
    ? boundEnds({ ...state.turnEnds, [notice.turnId]: notice.status }, items)
    : omitted ? boundEnds(state.turnEnds, items) : state.turnEnds;
  return { status: next, items, omitted: state.omitted || omitted, ...(turnEnds ? { turnEnds } : {}),
    error: notice.kind === "error" ? notice.message : state.error,
    rateLimits: notice.kind === "rateLimit" ? notice.limits : state.rateLimits,
    models: notice.kind === "modelsAvailable" ? notice.models : state.models,
    commands: notice.kind === "slashCommands" ? notice.commands : state.commands,
    unverifiedVersion: notice.kind === "versionUnverified" ? { port: notice.port, version: notice.version } : state.unverifiedVersion };
}

function withLastTurn(
  ends: Readonly<Record<string, string>> | undefined, lastTurn: { turnId: string; status: string } | null,
  items: readonly TrialItem[],
): { turnEnds: Readonly<Record<string, string>> } | undefined {
  const merged = boundEnds(lastTurn ? { ...ends, [lastTurn.turnId]: lastTurn.status } : ends, items);
  return merged ? { turnEnds: merged } : undefined;
}

export function reconcileTrialConversation(
  previous: TrialConversationState | undefined, status: WireConversationStatus,
): TrialConversationState {
  const old = previous?.status.conversation;
  const sameThread = old?.tabId === status.conversation.tabId && old.threadId === status.conversation.threadId;
  const same = sameSubscription(old, status.conversation);
  if (same && previous && BigInt(previous.status.sequence) > BigInt(status.sequence)) return previous;
  if (same && previous && status.replay) {
    const replayed = status.replay.reduce(applyTrialNotice, previous);
    if (replayed.status.sequence === status.sequence) {
      // A trimmed Claude transcript can reach into the live subscription even on a replay read.
      const merged = status.transcript?.some(entry => "turnId" in entry && entry.turnId && entry.itemId)
        ? capItems(savedTranscriptItems(status.transcript, replayed.items, replayed.omitted)) : replayed;
      return { ...replayed, status, items: merged.items, omitted: merged.omitted || replayed.omitted,
        models: status.models ?? replayed.models, commands: status.slashCommands ?? replayed.commands,
        ...withLastTurn(replayed.turnEnds, status.lastTurn, merged.items) };
    }
  }
  const detailed = status.snapshotNotices.filter(event => belongsToConversation(event, status.conversation));
  const prior = sameThread ? previous?.items.filter(row => !("nativeId" in row)) ?? [] : [];
  const notes = detailed.reduce(withNoticeItem, prior);
  const sorted = status.snapshotText.reduce(withSnapshotText, notes).sort((left, right) => {
    const a = BigInt(left.position);
    const b = BigInt(right.position);
    return a === b ? 0 : a < b ? -1 : 1;
  });
  const { items, omitted } = capItems(savedTranscriptItems(status.transcript, sorted, status.snapshotOmitted));
  return { status, items, omitted: omitted || status.snapshotOmitted || (sameThread && previous?.omitted === true),
    ...withLastTurn(sameThread ? previous?.turnEnds : undefined, status.lastTurn, items),
    error: sameThread ? previous?.error : undefined, rateLimits: same ? previous?.rateLimits : undefined,
    models: status.models ?? (same ? previous?.models : undefined),
    commands: status.slashCommands ?? (same ? previous?.commands : undefined),
    unverifiedVersion: same ? previous?.unverifiedVersion : undefined };
}

export function findTrialItems(items: readonly TrialItem[], query: string): string[] {
  const needle = query.trim().toLocaleLowerCase();
  return needle ? items.filter(item => [item.title, item.text, ...item.details]
    .some(value => value.toLocaleLowerCase().includes(needle))).map(item => item.id) : [];
}
