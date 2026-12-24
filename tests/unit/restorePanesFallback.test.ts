import { afterEach, describe, expect, it, vi } from "vitest";

import { getAgent, getDefaultAgent } from "../../src/lib/agents";
import { buildTerminalPaneLaunch } from "../../src/lib/terminalPaneLaunch";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import type { PaneConfig } from "../../src/lib/ipc";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";

function paneConfig(index: number): PaneConfig {
  const paneId = `pane-${index}`;
  const tabId = `tab-${index}`;
  return {
    pane_id: paneId,
    agent_id: "claude-code",
    label: null,
    agent_kind: null,
    agent_session_id: null,
    claude_session_id: null,
    active_tab_id: tabId,
    tabs: [{
      tab_id: tabId,
      agent_id: "claude-code",
      type: "terminal",
      agent_kind: null,
      agent_session_id: null,
      claude_session_id: null,
    }],
  } as PaneConfig;
}

function configs(count: number): PaneConfig[] {
  return Array.from({ length: count }, (_, index) => paneConfig(index));
}

function restore(
  count: number,
  savedSplitColumns: number[][] | undefined,
  gridTemplateId: "1x1" | "2x2" | "3x1",
) {
  return useWorkspaceLayoutStore
    .getState()
    .restorePanes("workspace", configs(count), savedSplitColumns, gridTemplateId);
}

describe("restorePanes split-column fallback", () => {
  // A workspace keeps the grid template it was created with, so splitting panes
  // leaves "1x1" on a workspace that now holds five of them. The fallback used
  // to append the leftovers to the last column, which restored every pane as a
  // single vertical stack.
  it("gives each leftover pane its own column when the template is 1x1", () => {
    const restored = restore(5, undefined, "1x1");

    expect(restored.panes).toHaveLength(5);
    expect(restored.splitColumns).toHaveLength(5);
    for (const column of restored.splitColumns) {
      expect(column).toHaveLength(1);
    }
  });

  it("fills the template first and spreads the rest into new columns", () => {
    const restored = restore(6, [], "2x2");

    // 2x2 places four panes as two columns of two; the last two panes each get
    // their own column rather than being stacked onto column two.
    expect(restored.splitColumns.map((column) => column.length)).toEqual([2, 2, 1, 1]);
  });

  it("respects saved split columns instead of rebuilding them", () => {
    const restored = restore(3, [[0, 1], [2]], "1x1");

    const idOf = (index: number) => restored.panes[index].id;
    expect(restored.splitColumns).toEqual([[idOf(0), idOf(1)], [idOf(2)]]);
  });

  it("keeps every pane exactly once in the rebuilt columns", () => {
    for (const template of ["1x1", "2x2", "3x1"] as const) {
      const restored = restore(7, undefined, template);
      const placed = restored.splitColumns.flat();

      expect([...placed].sort()).toEqual(restored.panes.map((pane) => pane.id).sort());
      expect(new Set(placed).size).toBe(placed.length);
    }
  });
});

describe("restoring saved agy model choices", () => {
  afterEach(__resetToastStoreForTests);

  function restoredLaunch(target: string, model: string, source: "tab" | "pane" | "legacy") {
    const env = { MYCMUX_LAUNCH_TARGET: target, MYCMUX_LAUNCH_MODEL: model, MYCMUX_LAUNCH_EFFORT: "high", KEEP: "kept" };
    const config: PaneConfig = {
      agent_id: "shell-starter",
      label: null,
      launch_env: source === "tab" ? null : env,
      tabs: source === "legacy" ? null : [{ agent_id: "shell-starter", launch_env: source === "tab" ? env : null }],
    };
    const [pane] = useWorkspaceLayoutStore.getState().restorePanes("workspace", [config], null, "1x1").panes;
    return buildTerminalPaneLaunch(pane, pane.tabs[0], { getAgent, getDefaultAgent }).launchEnv;
  }

  it.each([
    ["agy", "gemini-4-argon-high", "tab"],
    ["gemini", "gemini-4-argon-medium", "pane"],
    ["antigravity", "gemini-4-argon-low", "legacy"],
    ["agy", "gemini-3.8-flash-high", "legacy"],
    ["gemini", "gemini-3.8-flash-medium", "pane"],
    ["antigravity", "gemini-3.8-flash-low", "tab"],
    ["antigravity", "gpt-oss-120b-medium", "legacy"],
    ["agy", "gemini-pro-orchestrator-argon", "tab"],
    ["agy", "unlisted-agy-model", "legacy"],
  ] as const)("uses the default for %s model %s saved on the %s", (target, model, source) => {
    const env = restoredLaunch(target, model, source);
    expect(env).toMatchObject({ MYCMUX_LAUNCH_TARGET: target, MYCMUX_LAUNCH_EFFORT: "high", KEEP: "kept" });
    expect(env).not.toHaveProperty("MYCMUX_LAUNCH_MODEL");
    expect(useToastStore.getState().toasts).toMatchObject([{ kind: "info", message: expect.stringContaining(model) }]);
  });

  it("retains a model the installed agy listed", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => JSON.stringify([{ value: "gemini-neon-next-high", label: "Gemini Neon Next (High)" }]),
    });
    try {
      expect(restoredLaunch("agy", "gemini-neon-next-high", "tab")).toMatchObject({ MYCMUX_LAUNCH_MODEL: "gemini-neon-next-high" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["agy", "gemini-4-neon-xhigh"],
    ["agy", "gemini-helium-xhigh"],
    ["agy", "claude-opus-5-5-low"],
    ["agy", "claude-opus-5-5-medium"],
    ["agy", "claude-opus-5-5-high"],
    ["agy", "claude-sonnet-5-5-low"],
    ["agy", "claude-sonnet-5-5-medium"],
    ["agy", "claude-sonnet-5-5-high"],
    ["cursor", "gemini-4-argon-high"],
  ])("retains %s model %s on restore", (target, model) => {
    expect(restoredLaunch(target, model, "tab")).toMatchObject({
      MYCMUX_LAUNCH_TARGET: target,
      MYCMUX_LAUNCH_MODEL: model,
      MYCMUX_LAUNCH_EFFORT: "high",
      KEEP: "kept",
    });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
