// The record reader reports replies, commands and permission waits as "midway".
const order = ["midway", "background", "question", "error", "stopped", "limit", "unknown",
  "waiting", "finished", "missing", "exited"] as const;
type ResumeState = typeof order[number];

export interface ResumeCandidate {
  tabId: string | null;
  agentSessionId: string;
  delegatedByTabId?: string;
  delegatedByAgentSessionId?: string;
  title: string;
  workspace: string;
  at: number | null;
  state: Exclude<ResumeState, "waiting">;
  workCount?: number;
  running?: boolean;
  dismissed?: boolean;
  reason?: string;
  result?: "continued" | "notDelivered" | "uncertain";
}

export interface ResumeRow extends Omit<ResumeCandidate, "state"> {
  state: ResumeState;
  depth: number;
  checked: boolean;
  selectable: boolean;
  covered: boolean;
}

function interrupted(row: ResumeCandidate): boolean {
  return row.state === "midway" || row.state === "background";
}

export function resumeRows(
  candidates: readonly ResumeCandidate[], choices: ReadonlyMap<string, boolean> = new Map(),
): ResumeRow[] {
  const tabs = new Map<string, ResumeCandidate>();
  const unique = new Map<string, ResumeCandidate>();
  for (const candidate of candidates) {
    if (!candidate.tabId || candidate.state === "exited") continue;
    const id = candidate.agentSessionId;
    if (!unique.has(id)) unique.set(id, candidate);
    tabs.set(candidate.tabId, unique.get(id)!);
  }

  // Dismissing a child hides its row but does not change what its parent was waiting for.
  const parents = new Map<ResumeCandidate, ResumeCandidate>();
  const waiting = new Set<ResumeCandidate>();
  for (const row of unique.values()) {
    const parent = row.delegatedByTabId && tabs.get(row.delegatedByTabId);
    if (!parent || parent === row || parent.agentSessionId !== row.delegatedByAgentSessionId) continue;
    parents.set(row, parent);
    if ((parent.state === "finished" && interrupted(row)) ||
        (parent.state === "background" && (interrupted(row) || ["question", "error", "limit", "unknown"].includes(row.state)))) {
      waiting.add(parent);
    }
  }

  const children = new Map<ResumeCandidate, ResumeCandidate[]>();
  const roots: ResumeCandidate[] = [];
  for (const row of unique.values()) {
    if (row.dismissed) continue;
    const parent = parents.get(row);
    if (parent && !parent.dismissed && displayState(parent) !== "missing"
        && (displayState(parent) !== "finished" || parent.result)) {
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
    } else {
      roots.push(row);
    }
  }

  function displayState(row: ResumeCandidate): ResumeState {
    return waiting.has(row) ? "waiting" : row.state;
  }
  function compare(a: ResumeCandidate, b: ResumeCandidate) {
    return order.indexOf(displayState(a)) - order.indexOf(displayState(b)) || (b.at ?? 0) - (a.at ?? 0);
  }

  const rows: ResumeRow[] = [];
  const visited = new Set<ResumeCandidate>();
  function visit(row: ResumeCandidate, depth: number, covered: boolean) {
    if (row.dismissed || visited.has(row)) return;
    visited.add(row);
    const state = displayState(row);
    const selectable = !row.running && state !== "missing" && (!row.result || row.result === "notDelivered");
    const midway = interrupted(row) && state !== "waiting";
    const auto = !row.running && midway && !row.result;
    const checked = selectable && (choices.get(row.agentSessionId) ?? (auto && !covered));
    rows.push({ ...row, state, checked, selectable, depth, covered: covered && auto && !checked });
    const handlesChildren = midway && (row.running || checked || row.result === "continued" || row.result === "uncertain");
    for (const child of children.get(row)?.sort(compare) ?? []) visit(child, depth + 1, covered || handlesChildren);
  }
  for (const row of roots.sort(compare)) visit(row, 0, false);
  // A cycle in saved delegation metadata must not make the conversations disappear.
  for (const row of unique.values()) visit(row, 0, false);
  return rows;
}
