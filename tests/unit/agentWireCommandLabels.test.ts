import { expect, it } from "vitest";
import { reconcileTrialConversation, trialRequestDetails } from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireNotice } from "../../src/lib/agentWireTypes";
import { combineTrialHistory, projectTrialHistory } from "../../src/lib/trialHistory";
import { trialToolLabel } from "../../src/lib/trialWorkLog";

const outer = '"C:\\fixture\\pwsh.exe" -Command "Get-Location"';
const inner = "Get-Location";
const conversation = { tabId: "tab", threadId: "thread", generation: "gen", subscriptionId: "sub" };
const preferences = { model: null, effort: null, mode: null };

function live(kind: "toolStarted" | "toolCompleted", commandLabel?: string) {
  const tool = { name: "commandExecution", status: kind === "toolStarted" ? "inProgress" : "completed", command: outer,
    commandLabel, cwd: "/fixture", output: null, exitCode: null, changes: [] };
  const notice: WireNotice = { ...conversation, turnId: "turn", itemId: "call", sequence: "1", kind, tool };
  const status: WireConversationStatus = {
    conversation, cwd: "/fixture", sequence: "1", activity: "ready", pending: [], replay: null, activeTurnId: null,
    lastTurn: null, snapshotText: [], snapshotNotices: [notice], snapshotOmitted: false, tokenUsage: null,
    configuration: { requested: preferences, effective: preferences, source: null, requestState: null, observedTurnId: null },
  };
  return reconcileTrialConversation(undefined, status).items[0]!;
}

it("uses the inner command only for the work label, never for the command detail or approval", () => {
  for (const kind of ["toolStarted", "toolCompleted"] as const) {
    expect(trialToolLabel(live(kind, inner))).toBe("コマンド " + inner);
    expect(live(kind, inner).details).toContain(outer);
    expect(trialToolLabel(live(kind))).toBe("コマンド " + outer);
  }
  expect(trialRequestDetails({ type: "commandApproval", requestId: "req", itemId: "call", command: outer, cwd: "/fixture",
    networkContext: null, additionalPermissions: null, reason: null, canAccept: true,
    approvalDetails: { commandActions: [{ type: "unknown", command: inner }] } })).toContain(outer);
});

function saved(actions?: unknown) {
  const line = (payload: object) => JSON.stringify({ type: "response_item", payload }) + "\n";
  return projectTrialHistory([{ start: "0", text:
    line({ type: "function_call", name: "exec_command", call_id: "call", turn_id: "turn",
      arguments: JSON.stringify({ cmd: outer }), command: outer, commandActions: actions })
    + line({ type: "function_call_output", call_id: "call", output: "result" }),
  }]);
}

it("uses the only nonblank action in saved work, leaving other saved calls unchanged", () => {
  const [item] = saved([{ command: inner }]);
  expect(trialToolLabel(item!)).toBe("コマンド " + inner);
  expect(item!.details).toContain(outer);
  expect(item!.text).toBe("result");
  for (const actions of [undefined, null, [], [{}], [{ command: " " }], [{ command: 5 }], [{ command: inner }, {}]]) {
    expect(trialToolLabel(saved(actions)[0]!)).toBe("ツール exec_command");
  }
});

it("keeps the live command label and verbatim detail when the same finished call is read back", () => {
  const items = combineTrialHistory(saved(), [live("toolCompleted", inner)],
    { subscriptionId: "sub", fixedEnd: "1000", liveAfter: "1" }, "sub", false);
  expect(items).toHaveLength(1);
  expect(trialToolLabel(items[0]!)).toBe("コマンド " + inner);
  expect(items[0]!.details).toContain(outer);
  expect(items[0]!.text).toBe("result");
});
