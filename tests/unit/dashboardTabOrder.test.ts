import { describe, expect, it } from "vitest";
import { activitySections, orderSource, projectHierarchy, tabRole, type OrderSection } from "../../src/components/dashboard/dashboardTabOrder";
import type { SeatSection } from "../../src/lib/seatPresentation";
import type { PaneTab, Workspace } from "../../src/types";

function seat(n: number, data: Partial<PaneTab> = {}): PaneTab {
  return { id: String(n), sessionId: "s" + n, agentId: "shell", type: "terminal", ...data };
}

function place(id: string, name: string, ...rows: PaneTab[][]): Workspace {
  const panes = rows.map((tabs, i) => ({ id: id + i, agentId: "shell", sessionId: tabs[0].sessionId, activeTabId: tabs[0].id, tabs }));
  return { id, name, gridTemplateId: "1x1", panes, splitColumns: panes.map(p => [p.id]), status: "running", createdAt: 0 };
}

function cards(...places: Workspace[]) {
  return places.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.map(tab => ({ workspace, tab }))));
}

const names: Record<number, string> = {
  2: "見本講座｜撮影用の差し替え", 3: "見本講座｜制作進捗と副題", 6: "claude-124115", 10: "業務基盤｜記録の見直し",
  14: "親の席", 15: "0.91.4 開発の母艦", 16: "0914-kit", 17: "0914-chatview", 18: "0914-fix1", 19: "0914-mocks",
  20: "MD 0.91.4の始め方_261221.md", 21: "MD notes-current.md", 24: "claude-214132",
  25: "PDF 1_進め方の見本.pdf", 26: "PDF 2_印刷用の見本.pdf",
  27: "PDF 0_話すことの見本.pdf", 28: "PDF 3_報告書の見本.pdf",
};

function sample() {
  const row = (...numbers: number[]) => numbers.map(n => seat(n, {
    label: names[n], labelSource: [2, 3, 10].includes(n) ? "user" : undefined,
    type: [20, 21, 25, 26, 27, 28].includes(n) ? "browser" : [22, 29].includes(n) ? "launcher" : "terminal",
    cwd: [24, 30].includes(n) ? "D:/shirakaba" : "C:/Users/example",
  }));
  return [
    place("a", "見本　別冊", row(1), row(2), row(3), row(4), row(5), row(6)),
    place("b", "請求書", row(7), row(8), row(9)),
    place("c", "整理　基盤", row(10), row(11), row(12), row(13)),
    place("d", "mycmux", row(14, 15, 16, 17, 18, 19), row(20, 21)),
    place("e", "書架", row(22, 23)), place("f", "白樺", row(24), row(25, 26, 27, 28), row(29, 30)),
    place("g", "請求書", row(31)),
  ];
}
const registry = [{ label: "白樺（制作）", section: "book", path: "D:/shirakaba" }];
const links = new Map([["15", "14"], ...[16, 17, 18, 19].map(n => [String(n), "15"] as const)] as const);
function ids(sections: OrderSection[]) { return sections.map(section => section.rows.map(r => Number(r.id))); }
function states(pairs: Array<[number, SeatSection]>) {
  return new Map(pairs.map(([id, state]) => [String(id), state]));
}

describe("dashboard project and activity lists", () => {
  it("places each of the 31 tabs once, with both invoice locations and one 白樺 heading", () => {
    const input = sample();
    expect(input.flatMap(ws => ws.panes)).toHaveLength(20);
    const { sections } = projectHierarchy(orderSource(cards(...input)), registry, links);
    expect(sections.map(s => s.title)).toEqual(["見本講座", "見本　別冊", "請求書 ①", "業務基盤", "整理　基盤", "mycmux", "書架", "白樺", "請求書 ②"]);
    expect(ids(sections)).toEqual([[2, 3], [1, 4, 5, 6], [7, 8, 9], [10], [11, 12, 13],
      [14, 15, 16, 17, 18, 19, 20, 21], [23, 22], [24, 30, 25, 26, 27, 28, 29], [31]]);
    expect(sections[5].rows.map(row => row.depth)).toEqual([0, 1, 2, 2, 2, 2, 0, 0]);
  });

  it("matches the full activity order, including documents and launchers at their original locations", () => {
    const source = orderSource(cards(...sample()));
    const status = new Map<string, SeatSection>(source.tabs.map(t => [t.id, "idle"]));
    for (const n of [6, 10, 16, 17, 18, 19]) status.set(String(n), "running");
    for (const n of [15, 23, 30]) status.set(String(n), "ended");
    const sections = activitySections(source, status, new Set());
    expect(sections.map(s => s.title)).toEqual(["作業中", "返答終了", "待機", "mycmux の資料", "書架のランチャー", "白樺の資料とランチャー"]);
    expect(ids(sections)).toEqual([[6, 10, 16, 17, 18, 19], [15, 23, 30],
      [1, 2, 3, 4, 5, 7, 8, 9, 11, 12, 13, 14, 24, 31], [20, 21], [22], [25, 26, 27, 28, 29]]);
  });

  it("lists the headings in the order of the request, answers first", () => {
    const source = orderSource(cards(place("a", "A", Array.from({ length: 13 }, (_, i) => seat(i + 1)))));
    const status = states([[1, "running"], [2, "idle"], [3, "needsAnswer"], [4, "ended"], [5, "review"], [6, "limit"],
      [7, "done"], [8, "dormant"], [9, "stopped"], [10, "unknown"], [11, "idle"], [13, "needsAnswer"]]);
    const sections = activitySections(source, status, new Set(["11", "13"]));
    expect(sections.map(s => s.title)).toEqual(
      ["要回答", "要確認", "作業中", "返答終了", "待機", "利用上限", "完了", "休止", "終了済み", "状態確認不能", "未起動", ""]);
    expect(ids(sections)).toEqual([[3, 13], [5], [1], [4], [2], [6], [7], [8], [9], [10], [11], [12]]);
  });

  it("groups only unopened unknown seats under not started", () => {
    const source = orderSource(cards(place("a", "A", [seat(1), seat(2, { lifecycle: "declared" }), seat(3)])));
    const sections = activitySections(source, states([[1, "unknown"], [2, "unknown"], [3, "unknown"]]), new Set(["1", "2"]));
    expect(sections.map(s => s.title)).toEqual(["状態確認不能", "未起動"]);
    expect(ids(sections)).toEqual([[3], [1, 2]]);
  });

  it("keeps conversations on the Web and separates viewers", () => {
    expect(tabRole({ type: "web", presetId: "chatgpt" })).toBe("seat");
    expect(tabRole({ type: "web", presetId: "browser" })).toBe("document");
    expect(tabRole({ type: "online" })).toBe("document");
    expect(tabRole({ type: "browser" })).toBe("document");
    expect(tabRole({ type: "launcher" })).toBe("launcher");
  });

  it("uses visual columns and rows in both modes even after a manual move", () => {
    const ws = place("w", "W", [seat(1)], [seat(2)], [seat(3), seat(4)]);
    ws.splitColumns = [["w2", "w0"], ["w1"]];
    const source = orderSource(cards(ws));
    expect(ids(projectHierarchy(source, [], new Map()).sections)).toEqual([[3, 4, 1, 2]]);
    expect(ids(activitySections(source, new Map(), new Set()))).toEqual([[3, 4, 1, 2]]);
    ws.splitColumns = [["w1"], ["w2", "w0"]];
    expect(ids(projectHierarchy(orderSource(cards(ws)), [], new Map()).sections)).toEqual([[2, 3, 4, 1]]);
  });

  it("is repeatable and leaves panes, pins and widths untouched", () => {
    const input = sample();
    input[3].panes[0].pinnedTabId = "18";
    input[3].columnWidths = [0.75, 0.25];
    const before = structuredClone(input);
    const source = orderSource(cards(...input));
    const initial = projectHierarchy(source, registry, links);
    activitySections(source, states([[14, "done"]]), new Set());
    expect(projectHierarchy(source, registry, links, initial)).toEqual(initial);
    expect(input).toEqual(before);
  });

  it("merges equal full registrations at the first location even with different paths", () => {
    const input = orderSource(cards(place("a", "A", [seat(1, { cwd: "D:/first" }), seat(2)]),
      place("b", "B", [seat(3, { cwd: "D:/other" })])));
    const result = projectHierarchy(input, [
      { label: "東 / 本 / 小学（制作）", section: "a", path: "D:/first" },
      { label: "東 / 本 / 小学 (確認)", section: "a", path: "D:/other" },
    ], new Map());
    expect(ids(result.sections)).toEqual([[1, 3], [2]]);
  });

  it("keeps registrations with different sections or different prefixes separate", () => {
    const input = orderSource(cards(place("a", "A", [1, 2, 3].map(n => seat(n, { cwd: "D:/" + n })))));
    const result = projectHierarchy(input, ["東 / 本 / 小学", "西 / 本 / 小学", "東 / 本 / 小学"].map((label, i) =>
      ({ label, section: i < 2 ? "a" : "b", path: "D:/" + (i + 1) })), new Map());
    expect(ids(result.sections)).toEqual([[1], [2], [3]]);
  });

  it("does not merge two unregistered manual prefixes across workspaces", () => {
    const info = { labelSource: "user" as const, label: "請求書｜入力" };
    const source = orderSource(cards(place("a", "A", [seat(1, info)]), place("b", "B", [seat(2, info)])));
    expect(ids(projectHierarchy(source, [], new Map()).sections)).toEqual([[1], [2]]);
  });

  it("uses document paths and respects a mixed workspace", () => {
    const source = orderSource(cards(place("a", "白樺", [seat(1), seat(2, { type: "launcher" }),
      seat(3, { type: "browser", sourcePath: "D:/shirakaba/doc.pdf" }), seat(4, { label: "別案件｜校正", labelSource: "user" })])));
    expect(ids(projectHierarchy(source, registry, new Map()).sections)).toEqual([[3], [4], [1, 2]]);
  });

  it("keeps a child's conflicting direct evidence and the link to its requester", () => {
    const source = orderSource(cards(place("a", "A", [seat(1, { cwd: "D:/shirakaba" }),
      seat(2, { label: "別案件｜校正", labelSource: "user" })])));
    const { sections } = projectHierarchy(source, registry, new Map([["2", "1"]]));
    expect(ids(sections)).toEqual([[1], [2]]);
    expect(sections[1].rows[0]).toMatchObject({ depth: 0, parentId: "1" });
  });

  it("walks whole families before solo work, with visual sibling order and deep links", () => {
    const source = orderSource(cards(place("a", "A", [7, 2, 3, 1, 4, 5, 6, 8].map(n => seat(n)))));
    const { sections } = projectHierarchy(source, [], new Map([["2", "1"], ["3", "1"], ["4", "2"], ["5", "4"], ["6", "5"], ["8", "7"]]));
    expect(ids(sections)).toEqual([[7, 8, 1, 2, 4, 5, 6, 3]]);
    expect(sections[0].rows[6]).toEqual({ id: "6", depth: 4, parentId: "5" });
  });

  it("keeps every tab when a parent is missing or a cycle is present", () => {
    const source = orderSource(cards(place("a", "A", [1, 2, 3, 4].map(n => seat(n)))));
    const { sections } = projectHierarchy(source, [], new Map([["1", "never"], ["2", "3"], ["3", "2"], ["4", "4"]]));
    expect(ids(sections)).toEqual([[1, 2, 3, 4]]);
    expect(sections[0].rows.every(r => !r.depth)).toBe(true);
  });

  it("preserves the inherited project through promotion, including a subsequent empty tail read", () => {
    const tabs = [seat(14), seat(15, { cwd: "D:/shirakaba" }), ...[16, 17, 18, 19].map(n => seat(n, { delegatedByTabId: "15" }))];
    const initial = projectHierarchy(orderSource(cards(place("a", "A", tabs))), registry, links);
    const source = orderSource(cards(place("a", "A", tabs.filter(t => t.id !== "15"))));
    const pending = projectHierarchy(source, registry, links, initial);
    const reread = projectHierarchy(source, registry, new Map(), pending);
    for (const { sections } of [pending, reread]) {
      expect(sections.map(s => s.title)).toEqual(["白樺"]);
      expect(ids(sections)).toEqual([[14, 16, 17, 18, 19]]);
      expect(sections[0].rows.slice(1).map(r => [r.depth, r.parentId])).toEqual(Array(4).fill([1, "14"]));
    }
  });

  it("upgrades an inherited local name if the registration arrives after promotion", () => {
    const label = (n: number) => seat(n, { label: "白樺｜担当" + n, labelSource: "user" });
    const all = orderSource(cards(place("a", "A", [label(14), label(15), seat(16)])));
    const initial = projectHierarchy(all, [], links);
    const remaining = orderSource(cards(place("a", "A", [label(14), seat(16)])));
    const promoted = projectHierarchy(remaining, [], links, initial);
    const after = projectHierarchy(remaining, registry, new Map([["16", "14"]]), promoted);
    expect(after.sections.map(s => s.title)).toEqual(["白樺"]);
    expect(ids(after.sections)).toEqual([[14, 16]]);
    expect(after.sections[0].rows[1].depth).toBe(1);
  });

  it("accepts an exact, unique short registered workspace name", () => {
    const source = orderSource(cards(place("a", "ＡＢＣ", [seat(1, { cwd: "D:/book" }), seat(2, { type: "launcher" })])));
    const after = projectHierarchy(source, [{ label: "ABC", section: "book", path: "D:/book" }], new Map());
    expect(ids(after.sections)).toEqual([[1, 2]]);
  });

  it("passes a registered workspace project to unnamed descendants in a neutral place", () => {
    const source = orderSource(cards(place("a", "白樺", [seat(14)]), place("b", "作業用", [seat(15), seat(16), seat(20)])));
    expect(ids(projectHierarchy(source, registry, links).sections)).toEqual([[14, 15, 16], [20]]);
  });

  it("falls back to place on restart and incorporates missing cwd and parent information later", () => {
    const input = cards(place("a", "A", [seat(1), seat(2), seat(3)]));
    const before = projectHierarchy(orderSource(input), registry, new Map());
    expect(ids(before.sections)).toEqual([[1, 2, 3]]);
    const withCwd = orderSource(input.map(c => c.tab.id === "2" ? { ...c, metadata: { cwd: "D:/shirakaba" } } : c));
    const after = projectHierarchy(withCwd, registry, new Map([["3", "2"]]), before);
    expect(ids(after.sections)).toEqual([[2, 3], [1]]);
    expect(after.sections[0].title).toBe("白樺");
  });
});
