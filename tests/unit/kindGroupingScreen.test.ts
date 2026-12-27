// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { askKindAgain, askKindProjects, buildKindAnalysis, forgetKindAnswers, kindChoice, kindLabels, kindPlanSpaces, kindScan }
  from "../../src/components/layout/kindGroupingScreen";
import { applyEditCommand, beginGroupingEdit } from "../../src/components/layout/groupingEdit";
import { buildLocalGroupingScan } from "../../src/components/layout/groupingLocalPlan";
import { compileGroupingPlan } from "./helpers/groupingTestEntrypoint";
import { collectKindTabs, countOtherWindowConversations, kindBaseline, kindBlockedReason } from "../../src/components/layout/kindGroupingPlan";
import type { StoredTabName, WindowFragment } from "../../src/lib/ipc";
import { tabNameKey } from "../../src/lib/tabNames";
import type { Pane, PaneTab, Workspace } from "../../src/types";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => ({})),
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

const REGISTRY = [{ id: "r1", section: "anken", label: "北斗学院", path: "C:/work/hokuto" }];

function tab(id: string, more: Partial<PaneTab> = {}): PaneTab {
  return { id, sessionId: `session-${id}`, agentId: "shell-starter", type: "terminal", label: `会話${id}`, labelSource: "user",
    agentKind: "claude", agentSessionId: `conversation-${id}`, origin: { kind: "human" }, ...more };
}
const pane = (id: string, tabs: PaneTab[], pinnedTabId?: string): Pane =>
  ({ id, agentId: "shell-starter", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs, ...(pinnedTabId ? { pinnedTabId } : {}) });
const workspace = (id: string, name: string, panes: Pane[], nameSource?: "auto"): Workspace => ({
  id, name, nameSource, gridTemplateId: "1x1", status: "running", createdAt: 1, panes, splitColumns: panes.map((item) => [item.id]),
});
const named = (project: string, attribute: string): StoredTabName => ({
  name: "仕事", number: 0, project, attribute, previous: "", namedAt: 1, askedAt: 1, textAt: 1, count: 1, countedTo: 0,
});

function layout(): Workspace[] {
  return [
    workspace("a", "机 A", [pane("a1", [tab("t1")]), pane("a2", [tab("t2", { cwd: "C:/work/hokuto" })])], "auto"),
    workspace("b", "名前の机", [pane("b1", [tab("t3")])]),
  ];
}
const NAMES = { [tabNameKey(tab("t1"))]: named("ひかりスタ", "編集・制作") };
const answer = (entries: Record<string, string>) => JSON.stringify({
  projects: [{ name: "ひかりスタ", short: "ひかり", attribute: "編集・制作" }, { name: "北斗学院", short: "北斗", attribute: "整理・事務" }],
  panes: Object.entries(entries).map(([id, project]) => ({ id, project })),
  bundles: [],
});

beforeEach(() => forgetKindAnswers());

describe("kind screen: the first number", () => {
  it("makes panes about 80 half-width characters wide, and keeps a chosen number", () => {
    // 10 px terminal text is 5 px a character; 275 px is the workspace list.
    expect(kindChoice(undefined, 3440 - 275, 5)).toEqual({ count: 8, rows: 1 });
    expect(kindChoice(undefined, 2048 - 275, 5)).toEqual({ count: 4, rows: 1 });
    expect(kindChoice({ count: 6, rows: 2 }, 3440, 5)).toEqual({ count: 6, rows: 2 });
    expect(kindChoice({ count: 1, rows: 2 }, 3440, 5)).toEqual({ count: 1, rows: 1 });
    expect(kindChoice({ count: 40, rows: 1 }, 2048 - 275, 5)).toEqual({ count: 4, rows: 1 });
  });
});

describe("kind screen: conversations", () => {
  it("reads a two-row layout from the top left across each row", () => {
    const desk = workspace("a", "机", ["a", "b", "c", "d"].map(id => pane(id, [tab(id)])), "auto");
    desk.splitColumns = [["a", "c"], ["b", "d"]];
    expect(kindScan([desk], {}).tabs.map(item => item.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("uses the same live and saved marks when scanning and bringing a hidden tab forward", () => {
    const terminal = { agentKind: undefined, agentSessionId: undefined };
    const workspaces = [workspace("a", "机", [pane("p", [
      tab("front"), tab("running", terminal), tab("saved", { ...terminal, lastProcess: "agy" }),
      tab("launcher", { ...terminal, launchEnv: { MYCMUX_LAUNCH_TARGET: "agy" } }),
      tab("shell", { ...terminal, lastProcess: "agy" }), tab("web", { type: "web", presetId: "chatgpt" }),
    ])])];
    const volatileMetadata = {
      "session-running": { ptyAlive: true, liveAgentKind: "agy" },
      "session-shell": { ptyAlive: true, liveAgentKind: null },
    };
    const scan = kindScan(workspaces, {}, 1, volatileMetadata);
    expect(scan.tabs.map((item) => item.agentKind)).toEqual([
      "claude", "antigravity", "antigravity", "antigravity", "", "",
    ]);
    expect(kindLabels(scan, [], {}).undecided).toEqual(["front", "running", "saved", "launcher"]);
    const tabs = collectKindTabs({
      workspaces, activeWorkspaceId: "a", activeSessionId: "session-front", metadata: {}, volatileMetadata,
    });
    expect(tabs.filter((item) => item.human).map((item) => item.id)).toEqual(["front", "running", "saved", "launcher"]);
  });

  it("counts live marks, launch targets and saved marks in other windows", () => {
    const fragments: WindowFragment[] = [{ window_label: "w2", workspaces: [{
      id: "b", name: "机", grid_template_id: "1x1", created_at: 1,
      panes: [{ agent_id: "shell", label: null, tabs: [
        { agent_id: "shell", session_id: "running" },
        { agent_id: "shell", launch_env: { MYCMUX_LAUNCH_TARGET: "agy-resume" } },
        { agent_id: "shell", last_process: "agy" },
        { agent_id: "shell", session_id: "shell", last_process: "agy" },
        { agent_id: "shell", type: "web", agent_kind: "codex" },
      ] }],
    }] }];
    expect(countOtherWindowConversations(fragments, "main", [], {
      running: { session_id: "running", cwd: "", agent_active: true, live_agent_kind: "agy" },
      shell: { session_id: "shell", cwd: "", agent_active: false, process_name: "bash", live_agent_kind: null },
    })).toBe(3);
  });
});

describe("kind screen: projects", () => {
  it("takes a registered folder first, then the saved project, and leaves the rest to ask", () => {
    const names = { ...NAMES, [tabNameKey(tab("t2"))]: named("ひかりスタ", "編集・制作") };
    const { labels, undecided } = kindLabels(kindScan(layout(), {}), REGISTRY, names);
    expect(labels.get("t1")).toEqual({ project: "ひかりスタ", attribute: "編集・制作" });
    expect(labels.get("t2")).toEqual({ project: "北斗学院", attribute: "編集・制作" });
    expect(labels.get("t3")).toEqual({ project: "", attribute: "不明" });
    expect(undecided).toEqual(["t3"]);
  });

  it("asks once about the undecided tabs, and again only when asked to", async () => {
    const scan = kindScan(layout(), {});
    const judge = vi.fn(async (_prompt: string) => answer({ p1: "ひかりスタ", p2: "北斗学院", p3: "" }));
    const classify = () => kindLabels(scan, REGISTRY, NAMES);
    await askKindProjects(classify(), judge);
    await askKindProjects(classify(), judge);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0][0]).toContain("案件=ひかりスタ (確定)");
    askKindAgain();
    await askKindProjects(classify(), judge);
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it("looks up the saved name under the same key as the naming screen", () => {
    const scan = kindScan(layout(), { "session-t1": { claudeSessionId: "log-only" } });
    expect(kindLabels(scan, REGISTRY, NAMES).labels.get("t1")?.project).toBe("ひかりスタ");
  });

  it.each(["kind", "general"])("keeps projects and answers separate across accounts in a %s scan", async (source) => {
    const first = tab("a", { agentSessionId: "same", agentAccountId: "one" });
    const second = tab("b", { agentSessionId: "same", agentAccountId: "two" });
    const workspaces = [workspace("w", "机", [pane("p", [first, second])])];
    const scan = source === "kind" ? kindScan(workspaces, {})
      : await buildLocalGroupingScan({ workspaces, metadata: {}, attentionByTabId: {}, now: 1 });
    const { labels, keys, undecided } = kindLabels(scan, [], {
      [tabNameKey(first)]: named("ひかりスタ", "編集・制作"),
      [tabNameKey(second)]: named("北斗学院", "整理・事務"),
    });
    expect(labels.get("a")).toEqual({ project: "ひかりスタ", attribute: "編集・制作" });
    expect(labels.get("b")).toEqual({ project: "北斗学院", attribute: "整理・事務" });
    expect(keys.get("a")).toBe(tabNameKey(first));
    expect(keys.get("b")).toBe(tabNameKey(second));
    expect(undecided).toEqual([]);
  });

  it("does not reuse an AI project after switching accounts with the same conversation number", async () => {
    const classify = (agentAccountId: string) => {
      const item = tab("a", { agentAccountId, label: "ひかりスタの原稿" });
      return kindLabels(kindScan([workspace("w", "机", [pane("p", [item])])], {}), [], {});
    };
    await askKindProjects(classify("one"), async () => answer({ p1: "ひかりスタ" }));
    expect(classify("one").labels.get("a")?.project).toBe("ひかりスタ");
    expect(classify("two").undecided).toEqual(["a"]);
  });

  it("uses the live Gemini mark from the same scan as the grouping decision", () => {
    const running = tab("live", { agentKind: undefined, agentSessionId: undefined });
    const scan = kindScan([workspace("w", "机", [pane("p", [running])])], {}, 1, {
      [running.sessionId]: { ptyAlive: true, liveAgentKind: "agy" },
    });
    const key = tabNameKey({ ...running, lastProcess: "agy" });
    const { keys, labels } = kindLabels(scan, [], { [key]: named("ひかりスタ", "編集・制作") });
    expect(keys.get("live")).toBe(key);
    expect(labels.get("live")?.project).toBe("ひかりスタ");
  });

  it("asks again when a saved name has an unknown attribute but no project", async () => {
    const names = { ...NAMES, [tabNameKey(tab("t3"))]: named("", "不明") };
    const classify = () => kindLabels(kindScan(layout(), {}), REGISTRY, names);
    const judge = vi.fn(async () => answer({ p3: "" }));
    expect(classify().undecided).toEqual(["t3"]);
    await askKindProjects(classify(), judge);
    askKindAgain();
    await askKindProjects(classify(), judge);
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it("shares a pending question across reopen and ignores its answer after reanalysis", async () => {
    const workspaces = layout();
    workspaces[1].panes[0].tabs[0].label = "ひかりスタと北斗学院";
    const classify = () => kindLabels(kindScan(workspaces, {}), [], NAMES);
    let reply!: (raw: string) => void;
    const judge = vi.fn(() => new Promise<string>((resolve) => { reply = resolve; }));
    const first = askKindProjects(classify(), judge);
    await Promise.resolve();
    const reopened = classify();
    expect(reopened.pending).toBe(first);
    expect(reopened.undecided).toEqual([]);
    expect(askKindProjects(reopened, judge)).toBe(first);
    expect(judge).toHaveBeenCalledTimes(1);
    askKindAgain();
    await askKindProjects(classify(), async () => answer({ p3: "北斗学院" }));
    reply(answer({ p3: "ひかりスタ" }));
    await first;
    expect(classify().pending).toBeUndefined();
    expect(classify().labels.get("t3")?.project).toBe("北斗学院");
  });

  it("uses the answer for the tabs it asked about", async () => {
    const tabs = layout();
    tabs[1].panes[0].tabs[0].label = "ひかりスタの原稿";
    const scan = kindScan(tabs, {});
    await askKindProjects(kindLabels(scan, REGISTRY, {}), async () => answer({ p1: "", p2: "北斗学院", p3: "ひかりスタ" }));
    expect(kindLabels(scan, REGISTRY, {}).labels.get("t3")).toEqual({ project: "ひかりスタ", attribute: "編集・制作" });
  });

  it("does not ask when every conversation has a project", async () => {
    const judge = vi.fn(async () => answer({}));
    const names = { ...NAMES, [tabNameKey(tab("t3"))]: named("ひかりスタ", "編集・制作") };
    await askKindProjects(kindLabels(kindScan(layout(), {}), REGISTRY, names), judge);
    expect(judge).not.toHaveBeenCalled();
  });
});

describe("kind screen: plans", () => {
  const build = (workspaces: Workspace[], count: number, rows: 1 | 2 = 1) => {
    const scan = kindScan(workspaces, {});
    const result = buildKindAnalysis({
      scan, labels: kindLabels(scan, REGISTRY, NAMES).labels, choice: { count, rows },
      activeWorkspaceId: "a", activeSessionId: "session-t1", metadata: {},
    });
    if (result.parsed.status !== "ok") throw new Error(result.parsed.reason);
    return result.parsed.plans;
  };

  const preview = (plan: ReturnType<typeof build>[number]) => {
    const workspaces = layout();
    const result = compileGroupingPlan(plan, workspaces, {
      baseline: kindBaseline(workspaces), activeWorkspaceId: "a", activeSessionId: "session-t1",
      allocationSeed: "preview", createdAt: 1,
    });
    if (!result.ok) throw new Error(result.errors.join(" / "));
    return kindPlanSpaces(result.transaction.workspaces);
  };

  it("lists the workspaces and how many tabs each shows", () => {
    const [kind] = build(layout(), 8);
    expect(kind.planId).toBe("kind-kind");
    expect(preview(kind).map((space) => space.count)).toEqual([3]);
    expect(preview(build(layout(), 1)[0])).toHaveLength(3);
  });

  it("lists the named workspaces that stay in the plan that keeps them", () => {
    const keep = build(layout(), 8).find((plan) => plan.planId === "kind-keep_named")!;
    expect(preview(keep).map((space) => [space.name, space.count]))
      .toEqual([expect.arrayContaining([2]), ["名前の机", 1]]);
  });

  it("counts two edited groups sent to one workspace only once", () => {
    const [plan] = build(layout(), 2);
    let edit = beginGroupingEdit(plan);
    for (const group of plan.groups) {
      edit = applyEditCommand(edit, {
        kind: "set_group_destination", groupId: group.groupId,
        destination: { kind: "existing_workspace", workspaceId: "b" },
      });
    }
    expect(preview(edit.plan)).toEqual([{ id: "b", name: "名前の机", count: 3 }]);
  });

  it("stacks the same number in two rows", () => {
    const [kind] = build(layout(), 4, 2);
    expect(kind.groups[0].layout!.columns.map((column) => column.panes.length)).toEqual([2, 1]);
  });

  it("says why pinned tabs beyond ten columns cannot be applied", () => {
    const pinned = workspace("a", "机 A", Array.from({ length: 11 }, (_, i) => pane(`p${i}`, [tab(`k${i}`)], `k${i}`)), "auto");
    expect(kindBlockedReason(build([pinned], 10)[0])).toContain("固定を外してください");
  });

  it("builds the plans for 45 tabs in under a second", () => {
    const many = Array.from({ length: 9 }, (_, w) => workspace(`w${w}`, `机 ${w}`,
      Array.from({ length: 5 }, (_, p) => pane(`p${w}-${p}`, [tab(`n${w}-${p}`)])), "auto"));
    // The quickest of three. Another program on the PC can only make a try slower.
    const took = [1, 2, 3].map(() => {
      const started = performance.now();
      expect(build(many, 8).length).toBeGreaterThan(0);
      return performance.now() - started;
    });
    expect(Math.min(...took)).toBeLessThan(1000);
  });

  it("moves a tab between two workspaces of ten side by side, and renames one", () => {
    const many = [workspace("a", "机 A", Array.from({ length: 12 }, (_, i) => pane(`m${i}`, [tab(`m${i}`)])), "auto")];
    const [kind] = build(many, 10);
    const [first, second] = kind.groups;
    expect(first.layout!.columns).toHaveLength(10);
    const moved = applyEditCommand(beginGroupingEdit(kind), {
      kind: "reassign_tabs", tabIds: [first.tabIds[0]], target: { kind: "group", groupId: second.groupId },
    });
    expect(moved.plan.groups[1].tabIds).toContain(first.tabIds[0]);
    const renamed = applyEditCommand(moved, { kind: "rename_group", groupId: second.groupId, title: "残りの机" });
    expect(renamed.plan.groups[1].destination).toMatchObject({ proposedName: "残りの机", nameEdited: true });
  });
});
