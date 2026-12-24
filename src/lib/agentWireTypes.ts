// Data shared by the trial conversation views. Large counters and offsets are decimal strings.
export interface ConversationRef {
  generation: string;
  subscriptionId: string;
  tabId: string;
  threadId: string;
}

export type WireActivity = "ready" | "sending" | "turning" | "awaitingAnswer" | "closing" | "unknown";
export type WirePhase = "releasingTerminal" | "stopped" | "openingConversation" | "conversation"
  | "releasingConversation" | "openingTerminal" | "terminalSpawning" | "closed" | "unknown";

export interface WireTabStatus {
  tabId: string;
  phase: WirePhase | null;
  revision: string | null;
  threadId: string | null;
  cwd: string;
  terminalEpoch: string | null;
  terminalActivity?: "working" | "idle" | "waiting" | "done" | "unknown" | null;
  terminalSessionId: string | null;
}

export interface WireFileEdit {
  path: string;
  kind: unknown;
  diff: string;
}

export interface WireTool {
  name: string;
  status: string | null;
  command: string | null;
  commandLabel?: string;
  cwd: string | null;
  output: string | null;
  exitCode: string | null;
  changes: WireFileEdit[];
}

export interface WireQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  multiSelect?: boolean;
  reason?: string;
  options: { label: string; description: string }[] | null;
}

/** Rust checks the raw request. Show the execution host and every option, including those we do not send. */
export interface WireApprovalDetails {
  environmentId?: "local";
  commandActions?: unknown[];
  availableDecisions?: unknown[];
  proposedExecpolicyAmendment?: string[];
  proposedNetworkPolicyAmendments?: unknown[];
}

interface RequestIdentity { requestId: string; itemId: string; needsConfirmation?: boolean }
export type WireRequest = RequestIdentity & (
  | { type: "commandApproval"; command: string | null; cwd: string | null; reason: string | null;
      networkContext: unknown; additionalPermissions: unknown; canAccept: boolean; approvalDetails?: WireApprovalDetails }
  | { type: "fileApproval"; changes: WireFileEdit[]; reason: string | null; grantRoot: string | null; canAccept: boolean;
      patchEmittedAtMs?: string }
  | { type: "question"; questions: WireQuestion[] }
);

export type WireAnswer =
  | { decision: "accept" | "decline" }
  | { decision: "respond"; answers: Record<string, string[]> };

export interface WirePreferences {
  model: string | null;
  effort: string | null;
  mode: string | null;
}

export interface WireConfiguration {
  requested: WirePreferences;
  effective: WirePreferences;
  source: string | null;
  requestState: "sending" | "accepted" | "rejected" | "unknown" | null;
  observedTurnId: string | null;
}

export interface WireTokenBreakdown {
  totalTokens: string;
  inputTokens: string | null;
  cachedInputTokens: string | null;
  outputTokens: string | null;
  reasoningOutputTokens: string | null;
}

export interface WireTokenUsage {
  total: WireTokenBreakdown;
  last: WireTokenBreakdown | null;
  modelContextWindow: string | null;
}
export interface WireRateWindow { name: string | null; usedPercent: number | null; windowMinutes: string | null; resetsAt: string | null }
export interface WireRateLimits { name: string | null; windows: WireRateWindow[] }
export interface WireSlashCommand { name: string; description: string | null; source: "builtin" | "port" | "skill" }
export interface WireModelChoice { id: string; name: string | null; efforts: string[]; defaultEffort: string | null }
type Role = "assistant" | "user";

interface NoticeLocation {
  generation: string;
  subscriptionId: string | null;
  sequence: string;
  threadId: string | null;
  turnId: string | null;
  /** The notice is part of a replay (`session/load`): drawn at once, with no live light or sound (C3a step 5). */
  replay?: boolean;
}

export type WireNotice = NoticeLocation & (
  | { kind: "messageStarted"; itemId: string; role: Role }
  | { kind: "messageDelta"; itemId: string; text: string }
  | { kind: "messageCancelled"; itemId: string; turnId: null }
  | { kind: "messageCompleted"; itemId: string; role: Role; text: string; cleared?: boolean }
  | { kind: "toolStarted" | "toolCompleted"; itemId: string; tool: WireTool }
  | { kind: "commandOutput"; itemId: string; text: string }
  | { kind: "agentError"; itemId: string; message: string }
  | { kind: "information"; itemId: string; message: string }
  | { kind: "toolProgress"; itemId: string; message: string }
  | { kind: "fileChange"; itemId: string | null; changes: WireFileEdit[]; output: string | null }
  | { kind: "fileOutputDelta" | "planDelta"; itemId: string; text: string }
  | { kind: "reasoning"; itemId: string; text: string; summary: boolean; completed: boolean }
  | { kind: "plan"; itemId: string | null; text: string | null; steps: { step: string; status: string }[]; completed: boolean }
  | { kind: "subagent"; itemId: string; action: string; status: string | null; agents: string[] }
  | { kind: "hookStarted" | "hookCompleted"; hook: { id: string | null; eventName: string | null; status: string | null } }
  | { kind: "contextCompaction"; itemId: string | null; completed: boolean; summary: string | null }
  | { kind: "approval" | "question"; request: WireRequest }
  | { kind: "requestResolved"; requestId: string; source: "localUi" | null }
  | { kind: "configurationChanged"; configuration: WireConfiguration }
  | { kind: "error"; message: string; code: string | null; willRetry: boolean }
  | { kind: "tokenUsage"; usage: WireTokenUsage }
  | { kind: "rateLimit"; limits: WireRateLimits }
  | { kind: "turnCompleted"; status: string }
  | { kind: "conversationId" | "turnStarted" }
  | { kind: "slashCommands"; commands: WireSlashCommand[] }
  | { kind: "modelsAvailable"; models: WireModelChoice[] }
  | { kind: "versionUnverified"; port: string; version: string }
  | { kind: "noResponse"; silent: boolean }
  | { kind: "replayEnded"; items: number }
);

/** mycmux transcript. Claude preserves the notification's turn/item pair across subscriptions. */
export type WireTranscriptEntry =
  | { kind: "user"; text: string; cut?: boolean; turnId?: string; itemId?: string; cancelled?: boolean }
  | { kind: "agent"; text: string; cut?: boolean; turnId?: string; itemId?: string }
  | { kind: "tool"; line: string; status: string | null; turnId?: string; itemId?: string }
  | { kind: "turnEnd"; status: string }
  | { kind: "omitted" };

export interface WireText {
  sequence: string;
  position?: string;
  turnId: string | null;
  itemId: string;
  role: Role;
  text: string;
  completed: boolean;
  cancelled?: boolean;
  truncated: boolean;
}

export interface WireConversationStatus {
  conversation: ConversationRef;
  cwd: string;
  sequence: string;
  activity: WireActivity;
  activeTurnId: string | null;
  lastTurn: { turnId: string; status: string } | null;
  pending: WireRequest[];
  snapshotText: WireText[];
  snapshotNotices: WireNotice[];
  snapshotOmitted: boolean;
  replay: WireNotice[] | null;
  configuration: WireConfiguration;
  tokenUsage: WireTokenUsage | null;
  /** Codex reports this only when its effective policy skips approval prompts. */
  noApproval?: boolean;
  /** The version is advisory for Codex approvals. Gemini and Grok keep their existing version check. */
  verifiedVersion?: boolean;
  versionUnverified?: string | null;
  /** Gemini and Grok conversations only (C3a step 5): steering support, listed models and commands. */
  steer?: boolean;
  models?: WireModelChoice[];
  slashCommands?: WireSlashCommand[];
  /** Gemini and Grok only (C3a step 5): a turn has heard nothing for 120 seconds, and a replay of the saved
   *  conversation (`session/load`) has not ended (the send waits for it). */
  noResponse?: boolean;
  replaying?: boolean;
  /** Rows saved by mycmux before this subscription (Gemini, Grok and Claude). */
  transcript?: WireTranscriptEntry[];
}

export interface ClosedWireTab {
  tabId: string;
  sessionId: string;
  operationId: string;
  cwd: string;
  threadId: string | null;
}

export interface WireStatus {
  closedTab?: ClosedWireTab | null;
  enabled: boolean;
  process: "recovering" | "running" | "stopped" | "unknown";
  version: { executable: string; verified: boolean } | null;
  error: string | null;
  exitCode: number | null;
  stderrTail: string;
  stopScope: { generation: string; conversations: ConversationRef[]; openingTabs: string[] } | null;
  rateLimits: WireRateLimits | null;
  projectedTabIds: string[];
  conversations: WireConversationStatus[];
  tab: WireTabStatus | null;
}

export interface WireHistoryBoundary {
  archiveMatches?: { start: string; end: string; sequence: string }[];
  subscriptionId: string;
  fixedEnd: string;
  liveAfter: string;
  anchorSha256?: number[];
}

export interface WireHistoryRecord {
  start: string;
  end: string;
  row: unknown;
}

export interface WireHistoryPage {
  boundary: WireHistoryBoundary;
  start: string;
  next: string;
  records?: WireHistoryRecord[];
  text?: string;
}
