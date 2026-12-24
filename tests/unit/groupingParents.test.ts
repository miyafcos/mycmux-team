import { describe, expect, it, vi } from "vitest";
import { readDashboardParents, withGroupingParents } from "../../src/lib/groupingParents";
import type { PaneTab } from "../../src/types";

function tab(id: string, parentTabId?: string): PaneTab {
  return { id, sessionId: "s-" + id, agentId: "shell", origin: parentTabId ? { kind: "agent", parentTabId } : undefined };
}

describe("dashboard parent links", () => {
  it("bridges a saved or delegated closed parent without rewriting the saved tab", () => {
    const tabs = [tab("14"), tab("16", "15"), { ...tab("17"), delegatedByTabId: "15" }];
    const original = structuredClone(tabs);
    const links = new Map([["16", "14"], ["17", "14"]]);
    expect(withGroupingParents({ tabs, bridgeClosed: true }, links)).toEqual(links);
    expect(tabs).toEqual(original);
  });

  it("keeps the nearest known ancestor while the log read is pending", () => {
    const tabs = [tab("14"), tab("16", "15"), tab("17")];
    const previous = new Map([["15", "14"], ["16", "15"], ["17", "15"]]);
    expect(withGroupingParents({ tabs, bridgeClosed: true, previous }, previous))
      .toEqual(new Map([["16", "14"], ["17", "14"]]));
  });

  it("prefers live origins and skips manual, missing, self and cyclic edges", () => {
    const tabs: PaneTab[] = [tab("a"), tab("b", "a"), tab("c", "d"), tab("d", "c"), tab("e", "e"),
      { ...tab("f"), origin: { kind: "human" } }, tab("g", "absent"), tab("h", "c")];
    const logged = new Map([["b", "e"], ["f", "a"], ["e", "a"]]);
    expect(withGroupingParents({ tabs, bridgeClosed: true }, logged)).toEqual(new Map([["b", "a"]]));
  });

  it("only sends IDs and requests the opt-in log reader", async () => {
    const invoke = vi.fn(async () => ({ child: "parent" }));
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    try {
      expect(await readDashboardParents(["parent"])).toEqual(new Map());
      expect(await readDashboardParents(["parent", "child"])).toEqual(new Map([["child", "parent"]]));
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("read_grouping_spawn_parents", { tabIds: ["parent", "child"], bridgeClosed: true }, undefined);
    } finally { vi.unstubAllGlobals(); }
  });
});
