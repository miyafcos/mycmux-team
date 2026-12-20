import { describe, expect, it, vi } from "vitest";
import { composeEvidencePlans, runEvidenceGroupingAnalysis } from "../../src/components/layout/evidenceGrouping";
import { buildJevRoleRequests } from "../../src/components/layout/jevGroupingDecisions";
import { validateEditedPlan, parseGroupingOutput, type GroupingScan } from "../../src/components/layout/tabGrouping";
import { withGroupingParents, readGroupingParents } from "../../src/lib/groupingParents";
import { buildLocalGroupingAnalysis } from "../../src/components/layout/groupingLocalPlan";
import { useLauncherDirsStore } from "../../src/stores/launcherDirsStore";
import type { PaneTab, Pane, Workspace } from "../../src/types";

const registry = [
  { section: "開発", label: "toolx (master)", path: "C:/toolx" },
  { section: "開発", label: "harbor (master)", path: "C:/harbor" },
  ...Array.from({ length: 12 }, (_, i) => ({ section: "別枠", label: "架空案件" + i, path: "D:/other/" + i })),
];
function pane(id: string, cwd: string): Pane {
  const tab: PaneTab = { id, sessionId: "session-" + id, agentId: "shell-starter", type: "terminal", cwd, label: "toolx-test-" + id, labelSource: "ai" };
  return { id: "p-" + id, tabs: [tab], activeTabId: id, sessionId: tab.sessionId, agentId: "shell-starter" };
}
function workspace(id: string, name: string, panes: Pane[]): Workspace {
  return { id, name, panes, gridTemplateId: "4x4", splitColumns: panes.map(p => [p.id]), status: "running", createdAt: 1 };
}
function scan(workspaces: Workspace[]): GroupingScan {
  const tabs = workspaces.flatMap(w => w.panes.flatMap((p, col) => p.tabs.map(t => ({
    id: t.id, sessionId: t.sessionId, label: t.label ?? "", labelSource: t.labelSource,
    cwd: t.cwd ?? "", agentKind: "codex", workspaceId: w.id, workspaceName: w.name,
    paneId: p.id, column: col + 1, lastOutputAt: 0, tail: ["unused terminal output"], origin: t.origin,
    taskTitle: "toolx 検査 " + t.id,
  }))));
  return { scannedAt: 1, tabs, workspaces, workspaceIds: workspaces.map(w => w.id),
    baseline: tabs.map(t => ({ tabId: t.id, paneId: t.paneId, sessionId: t.sessionId, workspaceId: t.workspaceId })), lineageClusters: [] };
}
function checkPlans(s: GroupingScan, plans = composeEvidencePlans(s, registry)) {
  for (const plan of plans) expect(validateEditedPlan(plan, s.tabs.map(t => t.id), s.workspaceIds, s.workspaces.map(w => w.name))).toEqual([]);
  expect(parseGroupingOutput(JSON.stringify({ schemaVersion: 1, plans }), s.tabs.map(t => t.id), s.workspaceIds, s.workspaces.map(w => w.name)).status).toBe("ok");
  const parsed = parseGroupingOutput(JSON.stringify({ schemaVersion: 1, plans }), s.tabs.map(t => t.id), s.workspaceIds, s.workspaces.map(w => w.name));
  expect(parsed.status === "ok" ? parsed.droppedPlans : parsed.issues).toEqual([]);
  return plans;
}
describe("material grouping", () => {
  it("returns three immediate plans with only one out-of-home pane moved and no new workspace", () => {
    const s = scan([workspace("today", "今日", [pane("away", "C:/toolx/task")]), workspace("home", "toolx", [pane("resident", "C:/toolx")])]);
    const plans = checkPlans(s);
    expect(plans.map(p => p.strategy)).toEqual(["minimal_move", "project", "role"]);
    const move = plans[0].groups.filter(g => g.disposition === "reorganize");
    expect(move).toHaveLength(1);
    expect(move[0].tabIds).toEqual(["away"]);
    expect(move[0].destination).toEqual({ kind: "existing_workspace", workspaceId: "home" });
    expect(plans[0].groups.some(g => g.destination.kind === "new_workspace")).toBe(false);
    expect(plans[0].rationale).toContain("1 タブ");
  });
  it("stacks into a matching resident at four columns, otherwise the last resident", () => {
    const home = workspace("home", "toolx", [pane("resident", "C:/toolx"), ...["b", "c", "d"].map(id => pane(id, ""))]);
    const s = scan([workspace("today", "今日", [pane("away", "C:/toolx/task")]), home]);
    const plan = checkPlans(s)[0];
    expect(plan.groups[0].layout?.columns[0].panes[0].existingPaneId).toBe("p-resident");
    home.panes[0].tabs[0].cwd = "";
    const fallback = scan([s.workspaces[0], home]);
    fallback.tabs.filter(t => t.workspaceId === "home").forEach(t => { t.taskTitle = ""; });
    expect(checkPlans(fallback)[0].groups[0].layout?.columns[0].panes[0].existingPaneId).toBe("p-d");
  });
  it("keeps unknown and unscattered projects, reuses a matching workspace name and never numbers the home", () => {
    const s = scan([workspace("today", "今日", [pane("one", "C:/toolx"), pane("unknown", "")]), workspace("existing", "toolx", [])]);
    s.tabs.find(t => t.id === "unknown")!.taskTitle = "";
    const plan = checkPlans(s)[0];
    expect(plan.groups[0].destination).toEqual({ kind: "existing_workspace", workspaceId: "existing" });
    expect(plan.groups.find(g => g.disposition === "keep")?.tabIds).toEqual(["unknown"]);
    expect(plan.groups.some(g => / \d+$/.test(g.title))).toBe(false);
    expect(checkPlans(scan([workspace("only", "今日", [pane("one", "C:/toolx")])]))[0].groups[0].disposition).toBe("keep");
  });
  it("uses lineage and review titles for roles while retaining material-free panes", () => {
    const parent = pane("parent", "C:/toolx");
    const child = pane("child", "C:/toolx");
    child.tabs[0].origin = { kind: "agent", parentTabId: "parent" };
    const s = scan([workspace("today", "今日", [parent, child, pane("review", "C:/harbor"), pane("unknown", "")])]);
    s.tabs[2].taskTitle = "harbor 検収";
    s.tabs[3].taskTitle = "";
    const plan = checkPlans(s)[2];
    const moving = plan.groups.filter(g => g.disposition === "reorganize");
    expect(moving.flatMap(g => g.tabIds).sort()).toEqual(["child", "parent", "review"]);
    expect(moving.every(g => /toolx|harbor/.test(g.title))).toBe(true);
    expect(moving.every(g => g.tabIds.length <= 8)).toBe(true);
  });
  it("preserves material punctuation, generic registered words and Unicode clipping", () => {
    for (const name of ["toolx-beta", "work", "ひかり出版のとても長い登録案件についての検査"]) {
      const s = scan([workspace("today", "今日", [pane("one", "C:/special")])]);
      const plans = checkPlans(s, composeEvidencePlans(s, [{ section: "登録", label: name, path: "C:/special" }]));
      const group = plans[1].groups[0];
      expect([...group.title].length).toBeLessThanOrEqual(20);
      expect(group.title).toBe(name.length > 20 ? [...name].slice(0, 19).join("") + "…" : name);
      expect(plans[1].nameSource).toBe("evidence");
    }
  });
  it("gives a shared home to the project with the strongest evidence and keeps other projects separate", () => {
    const r = [...registry, { section: "教材", label: "北斗学院/ひかりスタ/数学", path: "C:/math" },
      { section: "教材", label: "北斗学院/ひかりスタ/理科", path: "C:/science" }];
    const s = scan([workspace("today", "今日", [pane("math", "C:/math"), pane("science", "C:/science")]),
      workspace("home", "ひかりスタ 数学", [])]);
    const plans = checkPlans(s, composeEvidencePlans(s, r));
    expect(plans[0].groups.filter(g => g.disposition === "reorganize")).toHaveLength(1);
    expect(plans[1].groups.find(g => g.tabIds.includes("math"))?.destination).toEqual({ kind: "existing_workspace", workspaceId: "home" });
    expect(plans[1].groups.find(g => g.tabIds.includes("science"))?.destination.kind).toBe("new_workspace");
  });
  it("uses facet names before numbering role groups that cannot fit together", () => {
    const r = [...registry, { section: "教材", label: "ひかりスタ/数学", path: "C:/math" },
      { section: "教材", label: "ひかりスタ/理科", path: "C:/science" }];
    const s = scan([workspace("today", "今日", Array.from({ length: 8 }, (_, i) => pane("r" + i, i < 4 ? "C:/math" : "C:/science")))]);
    s.tabs.forEach(t => { t.taskTitle = "検収"; });
    const role = checkPlans(s, composeEvidencePlans(s, r))[2];
    const names = role.groups.filter(g => g.disposition === "reorganize").map(g => g.title);
    expect(names).toHaveLength(2);
    expect(names[0]).toBe("ひかりスタ 確認・判断");
    expect(names[1]).toBe("ひかりスタ 理科 確認・判断");
    expect(names.some(n => / \d+$/.test(n))).toBe(false);
  });
  it("does not call a judge with Jev off and sends only role questions without tails with Jev on", async () => {
    const s = scan([workspace("today", "今日", [pane("one", "C:/toolx")])]);
    const judge = vi.fn(async (prompt: string) => {
      const { requests } = JSON.parse(prompt) as { requests: ReturnType<typeof buildJevRoleRequests> };
      return JSON.stringify({ answers: Object.fromEntries(requests.flatMap(r => Object.entries(r.questions).map(([key, question]) => [key, {
        type: "choice", choice: "review", confidence: 1,
        probabilities: Object.fromEntries(Object.keys(question.criteria).map(role => [role, Number(role === "review")])),
      }]))) });
    });
    useLauncherDirsStore.setState({ view: { doc: { entries: registry } } as unknown as NonNullable<ReturnType<typeof useLauncherDirsStore.getState>["view"]> });
    const deps = { scan: async () => s, judge, requestId: () => "request" };
    const local = await runEvidenceGroupingAnalysis(deps, false);
    expect(judge).not.toHaveBeenCalled();
    const updated = await runEvidenceGroupingAnalysis(deps, true);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(buildJevRoleRequests(s))).not.toContain("unused terminal output");
    expect(buildJevRoleRequests(s).flatMap(r => Object.keys(r.questions)).every(k => /^role_\d+$/.test(k))).toBe(true);
    if (local.parsed.status === "ok" && updated.parsed.status === "ok") expect(updated.parsed.plans.slice(0, 2)).toEqual(local.parsed.plans.slice(0, 2));
    const instant = buildLocalGroupingAnalysis(s, {})!;
    expect(instant.parsed.status === "ok" && instant.parsed.plans.map(p => p.strategy)).toEqual(["minimal_move", "project", "role"]);
  });
});

describe("project evidence and minimal moves", () => {
  const entries = [
    { section: "anken", label: "サンプル企画", path: "D:/case/sample" },
    { section: "anken", label: "北斗学院", path: "D:/case/hokuto" },
  ];
  function scenario(workspaces: Workspace[]) {
    const result = scan(workspaces);
    for (const tab of result.tabs) { tab.taskTitle = "校正の確認"; tab.label = "review-last"; }
    return result;
  }
  function moves(s: GroupingScan, registrations = entries) {
    const [plan] = checkPlans(s, composeEvidencePlans(s, registrations));
    return plan.groups.filter(g => g.disposition === "reorganize")
      .map(g => [g.destination.kind === "existing_workspace" ? g.destination.workspaceId : g.title, g.tabIds]);
  }

  it("uses a full distinctive name even in a two-project registry, never a shared job or an ambiguous comparison", () => {
    const s = scenario([
      workspace("desk", "今日", [pane("a", ""), pane("b", ""), pane("both", ""), pane("plain", "")]),
      workspace("sample", "サンプル企画", [pane("local", "D:/case/sample")]),
      workspace("school", "北斗学院", [pane("resident", "D:/case/hokuto")]),
    ]);
    s.tabs[0].taskTitle = "サンプル企画　春号の校正";
    s.tabs[1].sessionTitle = "北斗学院の校正";
    s.tabs[2].taskTitle = "サンプル企画と北斗学院を比較";
    expect(moves(s)).toEqual([["sample", ["a"]], ["school", ["b"]]]);
  });

  it("reunites a scattered project at its majority without creating a new workspace or moving the residents", () => {
    const s = scenario([
      workspace("desk", "制作中", [pane("a", "D:/case/sample/text"), pane("b", "D:/case/sample/art")]),
      workspace("else", "別の作業", [pane("proof", "D:/case/sample/proof"), pane("other", "D:/case/hokuto")]),
    ]);
    expect(moves(s)).toEqual([["desk", ["proof"]]]);
    const reversed = { ...s, tabs: [...s.tabs].reverse() };
    expect(moves(reversed)).toEqual(moves(s));
  });

  it("uses a named workspace with independent folder evidence even before a project is registered", () => {
    const s = scenario([
      workspace("desk", "今日の作業", [pane("proof", "D:/jobs/北斗学院/校正"), pane("other", "D:/jobs/北斗学院別館")]),
      workspace("home", "北斗学院", [pane("resident", "D:/jobs/北斗学院/原稿")]),
    ]);
    expect(moves(s, [])).toEqual([["home", ["proof"]]]);
  });

  it("keeps a pin in place and prioritizes a registered folder over a conflicting title or parent", () => {
    const locked = pane("locked", "D:/case/sample");
    locked.pinnedTabId = "locked";
    const s = scenario([
      workspace("desk", "制作中", [locked, pane("x", "D:/case/hokuto/text")]),
      workspace("sample", "サンプル企画", [pane("parent", "D:/case/sample")]),
      workspace("school", "北斗学院", [pane("resident", "D:/case/hokuto")]),
    ]);
    s.tabs[1].taskTitle = "サンプル企画の例に合わせて校正";
    const linked = withGroupingParents(s, new Map([["x", "parent"]]));
    expect(moves(linked)).toEqual([["school", ["x"]]]);
    for (const plan of composeEvidencePlans(linked, entries)) {
      expect(plan.groups.find(g => g.tabIds.includes("locked"))?.disposition).toBe("keep");
    }
  });

  it("treats a repeated role alias used by another case's worker as ambiguous", () => {
    const s = scenario([
      workspace("school", "北斗学院", [pane("one", "D:/case/hokuto/1"), pane("two", "D:/case/hokuto/2"), pane("three", "D:/case/hokuto/3")]),
      workspace("sample", "サンプル企画", [pane("parent", "D:/case/sample"), pane("worker", "")]),
      workspace("desk", "手元", [pane("unknown", "")]),
    ]);
    for (const tab of s.tabs) tab.label = tab.id === "parent" ? "agent" : "nimbus-" + tab.id;
    const linked = withGroupingParents(s, new Map([["worker", "parent"]]));
    expect(moves(linked)).toEqual([]);
  });

  it("resolves delegated and logged children, ignores human, missing and cyclic links and never rewrites the layout", async () => {
    const parent = pane("parent", "D:/case/sample");
    const direct = pane("direct", "");
    direct.tabs[0].delegatedByTabId = "parent";
    const s = scenario([
      workspace("desk", "別の作業", [direct, pane("via", ""), pane("human", ""), pane("missing", "")]),
      workspace("temp", "確認", [pane("x", ""), pane("y", "")]),
      workspace("home", "サンプル企画", [parent]),
    ]);
    s.tabs.forEach(tab => { tab.label = "review-nimbus"; });
    s.tabs[2].origin = { kind: "human" };
    const before = structuredClone(s);
    const call = vi.fn(async (command: string) => {
      expect(command).toBe("read_grouping_spawn_parents");
      return { via: "direct", direct: "human", human: "parent", missing: "closed", x: "y", y: "x" };
    });
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke: call } });
    try {
      const linked = await readGroupingParents(s);
      expect(call).toHaveBeenCalledTimes(1);
      expect(linked.lineageClusters.map(c => c.tabIds)).toEqual([["direct", "parent", "via"]]);
      expect(moves(linked)).toEqual([["home", ["direct", "via"]]]);
      expect(moves(withGroupingParents(s))).toEqual(moves(linked));
      expect(s).toEqual(before);
    } finally { vi.unstubAllGlobals(); }
  });
});
