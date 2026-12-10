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
  options: { label: string; description: string }[] | null;
}

interface RequestIdentity { requestId: string; itemId: string; needsConfirmation?: boolean }
export type WireRequest = RequestIdentity & (
  | { type: "commandApproval"; command: string | null; cwd: string | null; reason: string | null;
      networkContext: unknown; additionalPermissions: unknown; canAccept: boolean }
  | { type: "fileApproval"; changes: WireFileEdit[]; reason: string | null; grantRoot: string | null; canAccept: boolean }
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
  inputTokens: string;
  cachedInputTokens: string;
  outputTokens: string;
  reasoningOutputTokens: string;
}

export interface WireTokenUsage {
  total: WireTokenBreakdown;
  last: WireTokenBreakdown;
  modelContextWindow: string | null;
}
interface RateWindow { usedPercent: number; windowDurationMins: string | null; resetsAt: string | null }
export interface WireRateLimits { limitId: string | null; limitName: string | null; primary: RateWindow | null; secondary: RateWindow | null }
type Role = "assistant" | "user";

interface NoticeLocation {
  generation: string;
  subscriptionId: string | null;
  sequence: string;
  threadId: string | null;
  turnId: string | null;
}

export type WireNotice = NoticeLocation & (
  | { kind: "messageStarted"; itemId: string; role: Role }
  | { kind: "messageDelta"; itemId: string; text: string }
  | { kind: "messageCompleted"; itemId: string; role: Role; text: string }
  | { kind: "toolStarted" | "toolCompleted"; itemId: string; tool: WireTool }
  | { kind: "commandOutput"; itemId: string; text: string }
  | { kind: "toolProgress"; itemId: string; message: string }
  | { kind: "fileChange"; itemId: string | null; changes: WireFileEdit[]; output: string | null }
  | { kind: "fileOutputDelta" | "planDelta"; itemId: string; text: string }
  | { kind: "reasoning"; itemId: string; text: string; summary: boolean; completed: boolean }
  | { kind: "plan"; itemId: string | null; text: string | null; steps: { step: string; status: string }[]; completed: boolean }
  | { kind: "subagent"; itemId: string; action: string; status: string | null; agents: string[] }
  | { kind: "hookStarted" | "hookCompleted"; hook: { id: string | null; eventName: string | null; status: string | null } }
  | { kind: "contextCompaction"; itemId: string | null; completed: boolean }
  | { kind: "approval" | "question"; request: WireRequest }
  | { kind: "requestResolved"; requestId: string; source: "localUi" | null }
  | { kind: "configurationChanged"; configuration: WireConfiguration }
  | { kind: "error"; message: string; code: string | null; willRetry: boolean }
  | { kind: "tokenUsage"; usage: WireTokenUsage }
  | { kind: "rateLimit"; limits: WireRateLimits }
  | { kind: "turnCompleted"; status: string }
  | { kind: "conversationId" | "turnStarted" }
  | { kind: "slashCommands"; commands: string[] }
);

export interface WireText {
  sequence: string;
  position?: string;
  turnId: string;
  itemId: string;
  role: Role;
  text: string;
  completed: boolean;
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

export interface WireHistoryPage {
  boundary: WireHistoryBoundary;
  start: string;
  next: string;
  text: string;
}
