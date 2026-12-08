import type { ConversationRef, WireConversationStatus, WireFileEdit, WireNotice, WireRateLimits, WireRequest, WireText } from "./agentWireTypes";

export interface TrialItem {
  id: string;
  position: string;
  sequence: string;
  role: "user" | "assistant" | "detail";
  title: string;
  text: string;
  details: string[];
  complete: boolean;
  truncated: boolean;
}

export interface TrialConversationState {
  status: WireConversationStatus;
  items: TrialItem[];
  omitted: boolean;
  error?: string;
  rateLimits?: WireRateLimits;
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

export function trialRequestDetails(request: WireRequest): string[] {
  switch (request.type) {
    case "commandApproval": {
      const network = request.networkContext;
      const context = network && typeof network === "object" ? network as Record<string, unknown> : null;
      return [
        ...(request.command ? [request.command] : []),
        ...(request.cwd ? ["作業フォルダ " + request.cwd] : []),
        ...(context ? ["接続先 " + String(context.protocol ?? "") + " " + String(context.host ?? ""),
          JSON.stringify(context, null, 2)] : []),
        ...(request.additionalPermissions ? ["追加の許可", JSON.stringify(request.additionalPermissions, null, 2)] : []),
        ...(request.reason ? [request.reason] : []),
      ];
    }
    case "fileApproval":
      return [
        ...request.changes.flatMap(fileEditDetails),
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

function renderNotice(event: WireNotice, old: TrialItem): TrialItem | undefined {
  const replace = (text: string, complete = old.complete) => ({ ...old, text, complete });
  const append = (text: string) => old.complete ? old : replace(old.text + text);
  switch (event.kind) {
    case "messageStarted": return { ...old, role: event.role };
    case "messageDelta": return { ...append(event.text), role: "assistant" };
    case "messageCompleted": return { ...replace(event.text || old.text, true), role: event.role,
      truncated: event.text ? false : old.truncated };
    case "commandOutput":
    case "fileOutputDelta":
    case "planDelta": return { ...append(event.text), title: old.title || (event.kind === "planDelta" ? "計画" : "出力") };
    case "toolProgress": return append((old.text ? "\n" : "") + event.message);
    case "toolStarted":
    case "toolCompleted": {
      const tool = event.tool;
      const complete = event.kind === "toolCompleted";
      const title = trialToolTitle(tool.name) ?? "処理";
      return {
        ...old, title, complete,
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
      text: event.output ?? old.text };
    case "plan": return { ...replace(event.text ?? old.text, event.completed), title: "計画",
      details: event.steps.map(({ status, step }) => (status === "completed" ? "完了 " : status === "inProgress" ? "進行中 " : "未着手 ") + step) };
    case "reasoning": return { ...replace(event.completed ? event.text || old.text : old.text + event.text, event.completed),
      title: event.summary ? "考え方の要約" : "考え方" };
    case "subagent": return { ...old, title: event.action === "wait" ? "待機" : "エージェント",
      details: event.agents.map((_, index) => "協力先 " + (index + 1)) };
    case "hookStarted":
    case "hookCompleted": return { ...old, title: "フック", complete: event.kind === "hookCompleted",
      details: event.hook.eventName ? [event.hook.eventName] : [] };
    case "contextCompaction": return { ...old, title: "会話の要約", complete: event.completed };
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
  if (old && (BigInt(old.sequence) > BigInt(text.sequence) ||
    (text.truncated && old.text.length > text.text.length && old.text.startsWith(text.text)))) return items;
  return putItem(items, {
    ...(old ?? emptyItem(id, text.position ?? text.sequence)), sequence: text.sequence, role: text.role, text: text.text,
    complete: text.completed, truncated: text.truncated,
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
  } else if (notice.kind === "turnStarted") {
    next.activeTurnId = notice.turnId;
    next.activity = "turning";
  } else if (notice.kind === "turnCompleted" && notice.turnId && notice.turnId === next.activeTurnId) {
    next.lastTurn = { turnId: notice.turnId, status: notice.status };
    next.activeTurnId = null;
    next.activity = "ready";
  } else if (notice.kind === "approval" || notice.kind === "question") {
    next.pending = [...next.pending.filter(request => request.requestId !== notice.request.requestId), notice.request];
  } else if (notice.kind === "requestResolved") {
    next.pending = next.pending.filter(request => request.requestId !== notice.requestId);
  } else if (notice.kind === "configurationChanged") {
    next.configuration = notice.configuration;
  } else if (notice.kind === "tokenUsage") {
    next.tokenUsage = notice.usage;
  }
  const { items, omitted } = capItems(withNoticeItem(state.items, notice));
  return { status: next, items, omitted: state.omitted || omitted,
    error: notice.kind === "error" ? notice.message : state.error,
    rateLimits: notice.kind === "rateLimit" ? notice.limits : state.rateLimits };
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
    if (replayed.status.sequence === status.sequence) return { ...replayed, status };
  }
  const detailed = status.snapshotNotices.filter(event => belongsToConversation(event, status.conversation));
  const notes = detailed.reduce(withNoticeItem, sameThread ? previous?.items ?? [] : []);
  const sorted = status.snapshotText.reduce(withSnapshotText, notes).sort((left, right) => {
    const a = BigInt(left.position);
    const b = BigInt(right.position);
    return a === b ? 0 : a < b ? -1 : 1;
  });
  const { items, omitted } = capItems(sorted);
  return { status, items, omitted: omitted || status.snapshotOmitted || (sameThread && previous?.omitted === true),
    error: sameThread ? previous?.error : undefined, rateLimits: same ? previous?.rateLimits : undefined };
}

export function findTrialItems(items: readonly TrialItem[], query: string): string[] {
  const needle = query.trim().toLocaleLowerCase();
  return needle ? items.filter(item => [item.title, item.text, ...item.details]
    .some(value => value.toLocaleLowerCase().includes(needle))).map(item => item.id) : [];
}
