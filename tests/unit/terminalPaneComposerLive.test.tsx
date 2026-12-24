// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane, PaneTab, Workspace } from "../../src/types";
import { resolveComposerAgentLabelKind, resolveComposerTarget, type ComposerTargetInput } from "../../src/lib/composerSend";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { crsmListSessions, onSavepointPublishProgress } from "../../src/lib/ipc";

const composer = vi.hoisted(() => ({ target: undefined as unknown }));

vi.mock("../../src/lib/ipc");
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null), isTauri: () => false, Channel: class {} }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("../../src/components/composer/PaneComposer", () => ({
  PaneComposer: ({ target }: { target: unknown }) => { composer.target = target; return null; },
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({ default: () => null, hasTerminalBuffer: () => false }));
import TerminalPane from "../../src/components/workspace/TerminalPane";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.mocked(onSavepointPublishProgress).mockResolvedValue(() => {});
  vi.mocked(crsmListSessions).mockResolvedValue([]);
  useSettingsStore.setState({ paneComposerEnabled: true });
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  composer.target = undefined;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TerminalPane composer target", () => {
  it("follows the CLI that runs now instead of the one the tab launched", async () => {
    const tab: PaneTab = { id: "tab", sessionId: "live-target-session", agentId: "shell-starter", type: "terminal",
      launchEnv: { MYCMUX_LAUNCH_TARGET: "codex" } };
    const pane: Pane = { id: "pane", agentId: tab.agentId, sessionId: tab.sessionId, activeTabId: tab.id, tabs: [tab] };
    const workspace: Workspace = { id: "workspace", name: "Workspace", gridTemplateId: "1x1", status: "running",
      createdAt: 1, panes: [pane], splitColumns: [[pane.id]] };
    useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, lastActivePaneByWorkspace: {} });
    await act(async () => root.render(<TerminalPane pane={pane} workspaceId={workspace.id} />));
    const observe = (kind: string | null) =>
      act(async () => usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, kind, true));
    const shaped = () => {
      const target = composer.target as ComposerTargetInput;
      return [resolveComposerTarget(target), resolveComposerAgentLabelKind(target)];
    };

    expect(shaped()).toEqual(["codex", "codex"]);
    await observe("codex");
    expect(shaped()).toEqual(["codex", "codex"]);
    await observe("claude");
    expect(shaped()).toEqual(["claude", "claude"]);
    await observe(null);
    expect(shaped()).toEqual(["shell", "shell"]);
  });
});
