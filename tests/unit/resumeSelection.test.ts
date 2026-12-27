import { describe, expect, it } from "vitest";
import { resumeRows, type ResumeCandidate } from "../../src/lib/resumeSelection";

function row(id: string, state: ResumeCandidate["state"] = "midway", parent?: string): ResumeCandidate {
  return {
    tabId: "tab-" + id, agentSessionId: id, title: id, workspace: "ひかりスタ", state, at: 100,
    delegatedByTabId: parent && "tab-" + parent, delegatedByAgentSessionId: parent,
  };
}

describe("resume selection", () => {
  it("orders the states, checks interrupted work and leaves finished replies optional", () => {
    const states = ["finished", "exited", "missing", "unknown", "limit", "stopped", "error",
      "question", "background", "midway"] as const;
    const rows = resumeRows(states.map(state => row(state, state)));
    expect(rows.map(r => r.state)).toEqual([
      "midway", "background", "question", "error", "stopped", "limit", "unknown", "finished", "missing",
    ]);
    expect(rows.filter(r => r.checked).map(r => r.state)).toEqual(["midway", "background"]);
    expect(resumeRows(states.map(state => row(state, state)), new Map(states.map(s => [s, true])))
      .filter(r => !r.checked).map(r => r.state)).toEqual(["missing"]);
  });

  it("keeps a family together and hands selection down without undoing manual choices", () => {
    const family = [row("grandchild", "midway", "child"), row("child", "midway", "parent"), row("parent")];
    const rows = resumeRows(family);
    expect(rows.map(r => [r.title, r.depth, r.checked])).toEqual([
      ["parent", 0, true], ["child", 1, false], ["grandchild", 2, false],
    ]);
    const manual = new Map([["parent", false]]);
    const selected = () => resumeRows(family, manual).filter(r => r.checked).map(r => r.title);
    expect(selected()).toEqual(["child"]);
    manual.set("child", false);
    expect(selected()).toEqual(["grandchild"]);
    manual.set("grandchild", true);
    manual.set("parent", true);
    expect(selected()).toEqual(["parent", "grandchild"]);
  });

  it("does not suppress a child if its parent tab now holds another conversation", () => {
    const parent = { ...row("parent"), agentSessionId: "replacement" };
    const rows = resumeRows([parent, row("child", "midway", "parent")]);
    expect(rows.every(r => r.depth === 0 && r.checked)).toBe(true);
  });

  it.each(["finished", "background"] as const)("keeps the %s parent watching a child out of the fold", state => {
    const family = [row("parent", state), row("child", "midway", "parent")];
    expect(resumeRows(family).map(r => [r.state, r.checked])).toEqual([["waiting", false], ["midway", true]]);
    const selected = resumeRows(family, new Map([["parent", true]]));
    expect(selected.map(r => r.checked)).toEqual([true, true]);
    expect(selected[1].covered).toBe(false);
  });

  it.each(["question", "error", "limit", "unknown"] as const)(
    "keeps the child selected when a %s parent is checked manually", state => {
      const rows = resumeRows([row("parent", state), row("child", "midway", "parent")], new Map([["parent", true]]));
      expect(rows.map(r => [r.checked, r.covered])).toEqual([[true, false], [true, false]]);
    },
  );

  it.each(["question", "error", "limit", "unknown"] as const)(
    "does not preselect a background parent monitoring a %s child", state => {
      const rows = resumeRows([row("parent", "background"), row("child", state, "parent")]);
      expect(rows.map(r => [r.state, r.checked])).toEqual([["waiting", false], [state, false]]);
    },
  );

  it("retains a dismissed child only as evidence that the parent was waiting", () => {
    const child = { ...row("child", "midway", "parent"), dismissed: true };
    const rows = resumeRows([row("parent", "background"), child], new Map([["child", true]]));
    expect(rows.map(r => [r.title, r.state, r.checked])).toEqual([["parent", "waiting", false]]);
    const visible = resumeRows([child, row("next", "midway", "child")], new Map([["child", true]]));
    expect(visible.map(r => [r.title, r.depth, r.checked])).toEqual([["next", 0, true]]);
  });

  it.each([["finished", "question"], ["missing", "midway"]] as const)(
    "sorts a %s parent's separate child at its own level", (parentState, childState) => {
      const rows = resumeRows([row("parent", parentState), row("other", "unknown"), row("child", childState, "parent")]);
      expect(rows.map(r => [r.title, r.depth])).toEqual([["child", 0], ["other", 0], ["parent", 0]]);
    },
  );

  it("keeps a child available but never automatically sends it after continuing the parent", () => {
    const family = [{ ...row("parent"), result: "continued" as const }, row("child", "midway", "parent")];
    expect(resumeRows(family).map(r => r.checked)).toEqual([false, false]);
    expect(resumeRows(family, new Map([["child", true]]))[1].checked).toBe(true);
  });

  it("ignores tabless records and lists a conversation only once", () => {
    expect(resumeRows([{ ...row("gone"), tabId: null }, row("one"), { ...row("one"), tabId: "copy" }])
      .map(r => r.agentSessionId)).toEqual(["one"]);
  });
});
