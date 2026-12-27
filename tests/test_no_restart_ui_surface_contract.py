from __future__ import annotations

import re
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]


def read_repo_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def assert_contains(text: str, snippet: str, source: str) -> None:
    assert snippet in text, f"Missing snippet in {source}: {snippet}"


def assert_snippets(relative_path: str, snippets: list[str]) -> None:
    text = read_repo_text(relative_path)
    for snippet in snippets:
        assert_contains(text, snippet, relative_path)


ACCOUNTS_PANEL = "src/components/layout/AccountsPanel.tsx"


def assert_usage_badge_tracks_row_provider(source: str) -> None:
    assert_contains(source, "const provider = row.provider;", ACCOUNTS_PANEL)
    assert_contains(source, 'const usageOnly = provider === "gemini";', ACCOUNTS_PANEL)
    assert_contains(source, "{usageOnly ? row.label : PROVIDER_SHORT[provider]}", ACCOUNTS_PANEL)


def test_usage_badge_contract_rejects_a_substituted_provider() -> None:
    source = read_repo_text(ACCOUNTS_PANEL)
    mutated = source.replace('const provider = row.provider;', 'const provider = "codex";', 1)
    assert mutated != source
    assert_usage_badge_tracks_row_provider(source)
    with pytest.raises(AssertionError, match="const provider = row.provider"):
        assert_usage_badge_tracks_row_provider(mutated)


def test_pane_and_workspace_ui_surfaces_remain_wired() -> None:
    assert_snippets(
        "src/components/layout/TabBar.tsx",
        [
            "const workspaces = useWorkspaceListStore((s) => s.workspaces);",
            "const activeId = useWorkspaceListStore((s) => s.activeWorkspaceId);",
            "const setActive = useWorkspaceListStore((s) => s.setActiveWorkspace);",
            "const reorder = useWorkspaceListStore((s) => s.reorderWorkspaces);",
            "notificationCount={totalWsNotifications || undefined}",
            "onClick={setActive}",
            "if (suppressRowClick.current || draggingRef.current || paneDragActive) return;\n          onClick(ws.id);",
            "onClose={onCloseWorkspace}",
            "onClose={() => onClose(ws.id)}",
            # The shortcut is rendered from the live binding rather than written
            # out, so it follows a rebind and prints the macOS glyphs. The
            # tooltip still has to be there, which is what this pins. Its words
            # come from sidebarStrings, so pin the wiring, not the wording.
            "title={withKey(sidebarStrings.newWorkspace, newWorkspaceShortcut)}",
        ],
    )
    assert_snippets(
        "src/components/layout/TabItem.tsx",
        [
            "notificationCount?: number;",
            "{notificationCount}",
            'title="ワークスペースを閉じる"',
        ],
    )
    # These four controls used to be pinned by their English tooltips, which
    # made the contract fail the moment the toolbar stopped speaking two
    # languages. What has to stay wired is the button, so pin the string key.
    assert_snippets(
        "src/components/workspace/PaneTabBar.tsx",
        [
            "label: paneToolbarStrings.newTab",
            "label: paneToolbarStrings.splitRight",
            "label: paneToolbarStrings.splitDown",
            # The heading buttons came back on 2026-10-14 after they had
            # silently become menu-only; keep them wired, not just the menu.
            "title={paneToolbarStrings.splitRightAt(splitRightShortcut)}",
            "title={paneToolbarStrings.splitDownAt(splitDownShortcut)}",
            "paneToolbarStrings.closePaneWithHidden(hiddenTabs.length)",
            "paneToolbarStrings.closePane(Math.max(0, pane.tabs.length - 1))",
        ],
    )
    # ...and the keys themselves have to resolve to Japanese, so an English
    # literal cannot creep back in through the string table.
    assert_snippets(
        "src/components/workspace/terminalPaneStrings.ts",
        [
            'newTab: "新しいタブを開く"',
            'splitRight: "右にタブを開く"',
            'splitDown: "下にタブを開く"',
            'closePane: (behindCount: number)',
        ],
    )
    assert_snippets(
        "src/components/workspace/TerminalPane.tsx",
        [
            "const addTabToPane = useWorkspaceLayoutStore((s) => s.addTabToPane);",
            "const setActivePaneTab = useWorkspaceLayoutStore((s) => s.setActivePaneTab);",
            "addTabToPane(workspaceId, pane.id, agentId, type);",
            "setActivePaneTab(workspaceId, pane.id, tabId);",
        ],
    )
    assert_snippets(
        "src/stores/workspaceLayoutStore.ts",
        [
            "moveTabToPane: (",
            "moveTabToSplit: (",
            "movePaneToPane: (",
            "movePaneToSplit: (",
            "moveTabToNewWorkspace: (",
            "movePaneToNewWorkspace: (",
        ],
    )


def test_terminal_search_notifications_and_settings_surfaces_remain_wired() -> None:
    assert_snippets(
        "src/components/terminal/XTermWrapper.tsx",
        [
            'import { SearchAddon } from "@xterm/addon-search";',
            "const searchAddon = new SearchAddon();",
            "term.loadAddon(searchAddon);",
            "const addon = searchAddonRef.current;",
            "previous ? addon?.findPrevious(searchQuery) : addon?.findNext(searchQuery)",
            "useSettingsStore.getState().notificationsEnabled",
        ],
    )
    # The flat SettingsMenu popover was replaced by the tabbed SettingsDialog
    # (2026-07-13); the phone and notification surfaces now live in tab files.
    # RemoteTab (the built-in phone server's token panel) became PocketTab when
    # that server was removed in 2026-09 — the tab now only points at the
    # separate phone app, so there is no token or client list to assert.
    assert_snippets(
        "src/components/settings/tabs/PocketTab.tsx",
        [
            "const [entry, setEntry] = useState<PocketEntry | null>(null);",
            "await getPocketEntry()",
            "svg={entry.qr_svg}",
            "settingsStrings.pocketMissingHeading",
            "settingsStrings.pocketEntryError",
        ],
    )
    assert_snippets(
        "src/components/settings/tabs/NotificationsTab.tsx",
        [
            "const notificationsEnabled = useSettingsStore((s) => s.notificationsEnabled);",
            "const setNotificationSoundEnabled = useSettingsStore((s) => s.setNotificationSoundEnabled);",
            "onChange={setNotificationSoundEnabled}",
        ],
    )


def test_settings_navigation_keeps_its_width_and_narrows_beside_the_look_preview() -> None:
    dialog = read_repo_text("src/components/settings/SettingsDialog.tsx")
    # The list keeps its own width beside the preview, and moves above when the window is narrow.
    assert "const navWidth = Math.round(196 * Math.max(1, uiFontScale));" in dialog
    assert "const navAbove = settingsNavAbove(dock, viewportWidth, navWidth);" in dialog
    assert 'width: navAbove ? "100%" : dock ? navWidth : `clamp(${navWidth}px, 16vw, 280px)`,' in dialog


def test_savepoints_and_the_phone_entry_have_separate_settings_destinations() -> None:
    assert_snippets(
        "src/components/settings/SettingsDialog.tsx",
        [
            'import { SavepointsTab } from "./tabs/SavepointsTab";',
            '| "savepoints"',
            '{ id: "savepoints", label: onlineStrings.settingsTabLabel }',
            "label: settingsStrings.sections.integrationsAndSystem",
            '{ id: "pocket", label: settingsStrings.pocketTabLabel }',
            "onOpenOnlinePanel: () => void;",
            'activeTab === "savepoints"',
            "onOpenOnlinePanel();",
        ],
    )
    assert_snippets(
        "src/components/settings/settingsStrings.ts",
        [
            'integrationsAndSystem: "連携とシステム"',
        ],
    )
    assert_snippets(
        "src/components/settings/tabs/SavepointsTab.tsx",
        [
            "getSavepointStorageSettings",
            "onlineStrings.settingsDescription",
            "onlineStrings.settingsStorageCurrentLabel",
            "storageSettings?.legacy_directory",
            "onlineStrings.settingsLegacyStorageLabel",
            "onlineStrings.settingsLegacyStorageNote",
            "onlineStrings.openPanelLabel",
        ],
    )
    assert "<ul" not in read_repo_text("src/components/settings/tabs/SavepointsTab.tsx")
    assert_snippets(
        "src/components/online/onlineStrings.ts",
        [
            'settingsStorageCurrentLabel: "保存先"',
            'settingsStorageReadyOnFirstSave: "最初に残したときにフォルダを作る"',
            'settingsLegacyStorageLabel: "前の保存先"',
            "この PC の中だけに残る (人へ渡すのは、選んで渡した物だけ)",
            "前の記録はそのまま残る",
        ],
    )
    assert_snippets(
        "src/lib/ipc.ts",
        [
            "export interface SavepointStorageSettings",
            "legacy_directory: string | null;",
            'invoke<SavepointStorageSettings>("get_savepoint_storage_settings")',
        ],
    )
    assert_snippets(
        "src-tauri/src/lib.rs",
        [
            "commands::online::get_savepoint_storage_settings",
            "commands::online::transfer::export_savepoint_transfer",
            "commands::online::transfer::import_savepoint_transfer",
        ],
    )
    assert_snippets(
        "src-tauri/src/commands/online.rs",
        [
            "fn existing_directory_inside_mycmux_home",
                'runtime_dir_from_home(home).join("savepoints")',
            "legacy_directory",
        ],
    )
    assert "setSavepointStorageDirectory" not in read_repo_text(
        "src/components/settings/tabs/SavepointsTab.tsx"
    )
    assert 'invoke("set_savepoint_storage_directory"' not in read_repo_text("src/lib/ipc.ts")
    assert "commands::online::set_savepoint_storage_directory" not in read_repo_text(
        "src-tauri/src/lib.rs"
    )
    assert_snippets(
        "src-tauri/src/commands/online_publish.rs",
        ["pub(crate) static PUBLISH_LOCK"],
    )
    assert_snippets(
        "src/components/layout/TitleBar.tsx",
        [
            "title={onlineStrings.openPanelLabel}",
            "aria-label={onlineStrings.openPanelLabel}",
            "onOpenOnlinePanel={onOpenOnlinePanel}",
        ],
    )
    assert_snippets(
        "src/components/online/OnlinePanel.tsx",
        [
            "{onlineStrings.panelTitle}",
            'view === "active" ? onlineStrings.panelDescription : onlineStrings.trashDescription',
        ],
    )
    assert_snippets(
        "src/components/settings/tabs/PocketTab.tsx",
        [
            "{settingsStrings.pocketTabLabel}",
            "settingsStrings.pocketDescription",
        ],
    )


def test_pocket_backend_distinguishes_lookup_failure_from_unpublished_route() -> None:
    pocket_rs = read_repo_text("src-tauri/src/pocket.rs")
    pocket_tab = read_repo_text("src/components/settings/tabs/PocketTab.tsx")
    assert "pub async fn resolve_entry() -> Result<PocketEntry, String>" in pocket_rs
    assert "resolve_entry().await" in pocket_rs
    assert "Ok(resolve_entry().await)" not in pocket_rs
    assert "pub fn parse_pocket_url_from_serve(json: &str, dns_name: &str) -> Result<Option<String>, String>" in pocket_rs
    assert "setLookupError(true);" in pocket_tab
    assert "settingsStrings.pocketEntryError" in pocket_tab
    assert "settingsStrings.pocketMissingHeading" in pocket_tab


def test_file_preview_agent_usage_and_fault_surfaces_remain_wired() -> None:
    # PathJumper / fileExplorerStore were deleted with the dead-code sweep:
    # the only renderer of PathJumper was FileExplorerSidebar (removed in
    # b7f0238), so both files had zero reachable callers. Their contracts are
    # replaced by an existence check so the dead surface cannot silently return.
    for removed in (
        "src/components/layout/PathJumper.tsx",
        "src/components/layout/pathJumperWatch.ts",
        "src/stores/fileExplorerStore.ts",
    ):
        assert not (REPO_ROOT / removed).exists(), f"unreachable UI surface returned: {removed}"
    assert_snippets(
        "src/stores/workspaceLayoutStore.ts",
        [
            "openOrReloadHtmlPreviewPane: (workspaceId: string, sourcePaneId: string, info: string | BrowserPreviewInfo) => void;",
            "function bumpBrowserTabReloadCounter(tab: PaneTab, info?: Required<BrowserPreviewInfo>): PaneTab {",
            "applyStructuralActivation(updatedTab.sessionId);",
            "applyStructuralActivation(openedTab.sessionId);",
        ],
    )
    assert_snippets(
        "src/components/workspace/TerminalPane.tsx",
        [
            "const pendingPreviewUriRef = useRef<string | null>(null);",
            "if (pendingPreviewUriRef.current) return;",
            "reportOpenFailure(terminalPaneStrings.previewFallbackFailed, openError)",
            "{previewActionError && (",
        ],
    )
    assert_snippets(
        "src/lib/agents.ts",
        [
            "export const BUILT_IN_AGENTS: AgentDefinition[] = [",
            'name: "Claude Code"',
            'name: "Codex"',
            "export function getDefaultAgent(integratedShell = false): AgentDefinition {", "const launcher = BUILT_IN_AGENTS[0];", "if (!integratedShell) return launcher;",
        ],
    )
    assert_snippets(
        "src/components/layout/AccountsButton.tsx",
        [
            "export function AccountsButton({ onOpenUsageSettings",
            "<AccountsPanel",
            "onOpenUsageSettings={openUsageSettings}",
            "resolveMeterMode(flags, hasAccountChips)",
        ],
    )
    assert_snippets(
        ACCOUNTS_PANEL,
        [
            "export function AccountsPanel(",
            "switchWarningText(",
        ],
    )
    assert_usage_badge_tracks_row_provider(read_repo_text(ACCOUNTS_PANEL))
    assert_snippets(
        "src-tauri/src/commands/usage.rs",
        [
            "pub async fn get_account_usage(",
            "fn planned_rows(",
            "fn classify_live_identity(",
        ],
    )
    assert_snippets(
        "src/components/common/ErrorBoundary.tsx",
        [
            "export default class ErrorBoundary extends Component<Props, State>",
            "画面の表示が停止しました",
        ],
    )
    assert_snippets(
        "src/components/workspace/WorkspaceView.tsx",
        [
            "import ErrorBoundary from \"../common/ErrorBoundary\";",
            "<ErrorBoundary>",
        ],
    )
