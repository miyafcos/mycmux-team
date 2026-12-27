import { namingBinding } from "./autoNameMaterial";
import type { Pane, PaneTab, Workspace } from "../types";
import { fitPresentedName, isPresentedMeaning, nameGraphemes, shortAutomaticName, UNKNOWN_AUTO_NAME, type AutoNameMeaning } from "./autoNamePolicy";

import { autoNameDescription } from "./autoNameStatus";
import { availableWorkspaceName, workspaceName } from "../components/layout/kindGrouping";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { getWindowTabIndex } from "./ipc";
import { windowLabel } from "./windowContext";
import { useTabNameStore } from "./tabNameStore";
import { aiNamingOn, isConversationTab, tabNameKey } from "./tabNames";

export interface WorkspaceNameSummary {
  name: string | null;
  key: string;
  description: string;
  jobs: number;
  unknown: number;
  /** Weight-independent semantic composition of eligible known and unknown owners. */
  support: ReadonlyArray<readonly [string, string]>;
  onlyHeld: boolean;
}
function matchesOwner(tab: PaneTab, meaning?: AutoNameMeaning, includeUnknown = false): meaning is AutoNameMeaning {
  if (!meaning || (!includeUnknown && meaning.strength === "unknown")) return false;
  try {
    const binding = JSON.parse(meaning.binding) as unknown[];
    return binding[0] === tab.id && binding[1] === tab.sessionId
      && (!tab.agentKind || binding[2] === tab.agentKind)
      && (!tab.agentSessionId || binding[3] === tab.agentSessionId);
  } catch { return false; }
}
/** Transferring a workspace must not free the name it still uses in its new window. */
export async function peerWorkspaceNames(): Promise<ReadonlySet<string> | null> {
  if (!aiNamingOn()) return new Set();
  try {
    const here = windowLabel();
    const windows = await getWindowTabIndex();
    return new Set(windows.filter(w => w.window_label !== here).flatMap(w => w.workspaces.map(ws => ws.name)));
  } catch {
    // Preserve a disambiguating number until we can tell the conflict is gone.
    return null;
  }
}

/** Reserve both existing and proposed names while updates settle independently. */
export function workspaceNameAllocator(workspaces: readonly Workspace[], peers?: ReadonlySet<string> | null) {
  const owners = new Map<string, string>();
  for (const w of workspaces) {
    if (!owners.has(w.name) || w.nameSource !== "auto" || w.status === "stopped") owners.set(w.name, w.id);
  }
  return (workspace: Workspace, base: string): string => {
    if (!aiNamingOn()) return base;
    const current = workspace.name;
    const taken = (name: string) => (owners.has(name) && owners.get(name) !== workspace.id)
      || (name !== current && peers?.has(name) === true);
    const keepNumber = (peers === null || taken(base)) && !taken(current) && current.startsWith(base + " ")
      && /^(?:[2-9]|[1-9]\d+)$/.test(current.slice(base.length + 1));
    const name = keepNumber ? current : availableWorkspaceName(base, taken, Infinity);
    owners.set(name, workspace.id);
    return name;
  };
}

/** The sidebar tooltip follows the visible names even between workspace naming scans. */
export function frontConversationNames(workspace: Workspace) {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  return workspace.panes.flatMap(pane => {
    const front = pane.tabs.find(candidate => candidate.id === pane.activeTabId) ?? pane.tabs[0];
    if (!front) return [];
    const tab = { ...front, launchEnv: front.launchEnv ?? pane.launchEnv };
    if (!isConversationTab(tab, metadata[tab.sessionId], volatileMetadata[tab.sessionId])) return [];
    return [{ tab, name: getTabDisplayLabel(tab, true, metadata, volatileMetadata) }];
  });
}

function frontName(workspace: Workspace): WorkspaceNameSummary {
  const { names } = useTabNameStore.getState();
  const rows = frontConversationNames(workspace).map(({ tab, name }) => {
    const key = tabNameKey(tab);
    const kept = names[key];
    return { id: tab.id, key, name, project: kept?.project ?? "", attribute: kept?.attribute ?? "" };
  });
  const support = rows.map(row => [row.id, JSON.stringify([row.key, row.project, row.attribute, row.name])] as const);
  return {
    name: rows.length && workspace.status !== "stopped" ? workspaceName(rows, Infinity) : null,
    key: JSON.stringify(support), support, description: rows.map(row => row.name).join("\n"),
    jobs: rows.length, unknown: rows.filter(row => !row.project && !row.attribute).length, onlyHeld: false,
  };
}
export function aggregateWorkspaceName(workspace: Workspace, meanings: ReadonlyMap<string, AutoNameMeaning>,
  bindingFor: (tab: PaneTab, pane: Pane) => string = namingBinding,
  unreadable: (tab: PaneTab) => boolean = () => false): WorkspaceNameSummary {
  if (aiNamingOn()) return frontName(workspace);
  // Under the older rules every tab votes, including tabs behind the active one.
  const members = workspace.panes.flatMap(pane => pane.tabs.filter(tab => tab.type !== "launcher" && tab.lifecycle !== "declared" && !tab.ephemeral)
    .map(tab => ({ tab, pane })));
  const byId = new Map(members.map(({ tab }) => [tab.id, tab]));
  const jobs = new Map<string, { topic: string; weight: number; names: Set<string>; presented: boolean }>();
  let unknown = 0, labelled = 0;
  const reasons = new Map<string, number>();
  const composition: string[] = [];
  const support: Array<readonly [string, string]> = [];
  for (const { tab, pane } of members) {
    const meaning = meanings.get(tab.id);
    const reason = autoNameDescription(meaning);
    if (reason && (meaning?.strength === "unknown" || meaning?.staleSince !== undefined)) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    // A launch label stands in for a tab's name only; letting it vote would swap the
    // workspace name whenever the tab moves between its label and a rule name.
    if (!matchesOwner(tab, meaning) || meaning.source === "label") {
      // Unknown owners need a current binding even without accepted task evidence.
      const key = JSON.stringify([bindingFor(tab, pane), "unknown"]);
      if (meaning?.source === "label") labelled++;
      unknown++; support.push([tab.id, key]); composition.push(key); continue;
    }
    let root = tab.id;
    let parent = tab.origin?.parentTabId;
    const visited = new Set([root]);
    let cycle = false;
    while (parent) {
      if (visited.has(parent)) { cycle = true; break; }
      visited.add(parent);
      const ancestor = byId.get(parent); const ancestorMeaning = meanings.get(parent);
      if (!ancestor || !matchesOwner(ancestor, ancestorMeaning) || ancestorMeaning.meaningKey !== meaning.meaningKey) break;
      root = ancestor.id; parent = ancestor.origin?.parentTabId;
    }
    // A malformed lineage cycle never merges two otherwise independent owners.
    if (cycle) root = tab.id;
    const key = root + "|" + meaning.meaningKey;
    const weight = meaning.fresh && workspace.status === "running" ? 1 : 0.5;
    const job = jobs.get(key) ?? { topic: meaning.topic, weight: 0, names: new Set<string>(), presented: isPresentedMeaning(meaning) };
    job.weight = Math.max(job.weight, weight); job.names.add(meaning.fullName); jobs.set(key, job);
    support.push([tab.id, JSON.stringify([meaning.binding, meaning.meaningKey, root])]);
    composition.push(JSON.stringify([tab.id, key, meaning.binding, weight]));
  }
  const topics = new Map<string, { weight: number; count: number; names: Set<string>; presented: boolean }>();
  for (const job of jobs.values()) {
    const topic = topics.get(job.topic) ?? { weight: 0, count: 0, names: new Set<string>(), presented: job.presented };
    topic.weight += job.weight; topic.count++; for (const name of job.names) topic.names.add(name); topics.set(job.topic, topic);
  }
  const previousOrder = workspace.name.split("・");
  const order = (topic: string) => { const index = previousOrder.indexOf(topic); return index < 0 ? Infinity : index; };
  const ranked = [...topics].sort((a, b) => b[1].weight - a[1].weight || order(a[0]) - order(b[0]) || a[0].localeCompare(b[0], "ja"));
  const count = jobs.size + unknown;
  const totalWeight = ranked.reduce((sum, [, topic]) => sum + topic.weight, 0);
  const covered = count ? totalWeight / count : 0;
  const dominant = ranked[0] && covered >= 0.8 && ranked[0][1].weight / totalWeight >= 0.7;
  // Unknown and held jobs are recomposed; policy decides whether prior support
  // is unchanged. No visible saved name is decoded into evidence here.
  let name: string | null = null;
  const onlyHeld = jobs.size > 0 && [...jobs.values()].every(job => job.weight < 1);
  if (ranked.length) {
    const selected = dominant ? ranked.slice(0, 1) : ranked.slice(0, 2);
    // Session titles have no task suffix for shortAutomaticName to keep; shorten them at a boundary.
    const fit = (text: string, presented: boolean, cap = 20) => presented ? fitPresentedName(text, cap) : shortAutomaticName(text, cap);
    const only = jobs.size === 1 && unknown === 0 ? [...jobs.values()][0] : undefined;
    name = only
      ? fit(only.names.values().next().value ?? selected[0][0], only.presented)
      : selected.map(([topic]) => topic).join("・");
    // Workspace names use complete topic phrases, bounded separately from pane full names.
    if (nameGraphemes(name).length > 20) name = fit(selected[0][0], selected[0][1].presented);
  } else {
    // A shell alone has no conversation whose missing content could replace the workspace name.
    const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
    const hasConversation = members.some(({ tab, pane }) => !unreadable(tab) && isConversationTab(
      { ...tab, launchEnv: tab.launchEnv ?? pane.launchEnv }, metadata[tab.sessionId], volatileMetadata[tab.sessionId],
    ));
    if (hasConversation) name = UNKNOWN_AUTO_NAME;
  }
  const description = ranked.map(([topic, info]) => `${topic} ${info.count}件: ${[...info.names].sort().join("、")}`)
    .concat(labelled ? [`起動時の名前 ${labelled}件`] : [])
    .concat(unknown - labelled ? [`名前を決められないタブ ${unknown - labelled}件`] : [])
    .concat([...reasons].map(([reason, count]) => `${reason} ${count}件`))
    .concat(onlyHeld ? ["最新の作業内容を確認できないため、前回の情報を表示しています。"] : []).join("\n");
  return { name: workspace.status === "stopped" ? null : name, key: JSON.stringify(composition.sort()), description, jobs: count, unknown,
    support: support.sort(([a], [b]) => a.localeCompare(b)), onlyHeld };
}
export function createAutoWorkspaceNamePolicy(now: () => number = Date.now) {
  const pending = new Map<string, { key: string; supportKey: string; since: number; observed: number; count: number }>();
  const lastCommit = new Map<string, number>();
  const committedSupport = new Map<string, ReadonlyMap<string, string>>();
  return {
    candidate(workspace: Workspace, summary: WorkspaceNameSummary): string | null {
      const prior = committedSupport.get(workspace.id);
      const unchangedSupport = prior && prior.size === summary.support.length && summary.support.every(([id, key]) => prior.get(id) === key);
      if (workspace.nameSource !== "auto" || workspace.status === "stopped" || !summary.name || workspace.name === summary.name
        || (summary.onlyHeld && unchangedSupport)) { pending.delete(workspace.id); return null; }
      const stamp = now(); const key = JSON.stringify([summary.name, summary.key]);
      const supportKey = JSON.stringify([summary.name, summary.support]);
      let proposal = pending.get(workspace.id);
      if (!proposal || (proposal.key !== key && proposal.supportKey !== supportKey)) { proposal = { key, supportKey, since: stamp, observed: stamp, count: 1 }; pending.set(workspace.id, proposal); }
      proposal.key = key;
      if (stamp - proposal.observed >= 30_000) { proposal.count++; proposal.observed = stamp; }
      const wait = stamp - workspace.createdAt < 120_000 ? 30_000 : 120_000;
      if (proposal.count < 2 || stamp - proposal.since < wait || stamp - (lastCommit.get(workspace.id) ?? -Infinity) < 300_000) return null;
      return summary.name;
    },
    committed(id: string, summary: WorkspaceNameSummary) {
      committedSupport.set(id, new Map(summary.support)); lastCommit.set(id, now()); pending.delete(id);
    },
    reset(ids: readonly string[]) { for (const id of ids) { pending.delete(id); lastCommit.delete(id); committedSupport.delete(id); } },
    prune(ids: ReadonlySet<string>) {
      for (const id of pending.keys()) if (!ids.has(id)) pending.delete(id);
      for (const id of lastCommit.keys()) if (!ids.has(id)) lastCommit.delete(id);
      for (const id of committedSupport.keys()) if (!ids.has(id)) committedSupport.delete(id);
    },
  };
}
