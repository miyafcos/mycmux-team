"""Product entrances for the startup-only conversation trial."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


def source(path):
    return (ROOT / path).read_text(encoding="utf-8")


class AgentWireC2CEntrances(unittest.TestCase):
    def test_settings_are_an_explicit_separate_slot(self):
        settings = source("src/components/settings/tabs/TabsAndInputTab.tsx")
        self.assertNotIn("TrialConversationSetting", settings)
        self.assertNotIn("agent_wire_", source("src/stores/settingsStore.ts"))

    def test_terminal_projection_uses_the_existing_tab_strip(self):
        terminal = source("src/components/workspace/TerminalPane.tsx")
        tabs = source("src/components/workspace/PaneTabBar.tsx")
        self.assertIn("<TrialConversation", terminal)
        self.assertIn("onStartTrialConversation", tabs)
        self.assertNotIn("agentWire", source("src/stores/workspaceListStore.ts"))

    def test_dashboard_parent_passes_owned_trial_tabs_to_the_same_view(self):
        dashboard = source("src/components/dashboard/DashboardView.tsx")
        self.assertIn("<TrialConversation", dashboard)
        self.assertIn("activeTrialTab", dashboard)

    def test_menu_and_restore_share_one_closed_tab_selection(self):
        self.assertIn("selectClosedTab", source("src/components/workspace/PaneTabBar.tsx"))
        self.assertIn("const selected = selectClosedTab()", source("src/lib/trialClosedTab.ts"))
        for path in ("src/components/layout/AppShell.tsx", "src/components/layout/NativePaneShell.tsx"):
            with self.subTest(path=path):
                self.assertIn("reopenClosedTrialWindow()", source(path))
        ipc = source("src-tauri/src/agent_wire/ipc.rs")
        self.assertIn("ClosedTab {", ipc)
        self.assertIn("RestoreTab {", ipc)

    def test_isolated_update_reaches_existing_request_and_native_reservation(self):
        update = source("src-tauri/src/commands/update.rs")
        self.assertIn("e2e_fixture::active()", update)
        self.assertIn("reserve_trial_update", update)
        self.assertIn("update_restart_pending", source("src/lib/forcedAutoUpdater.ts"))

    def test_isolated_switch_checks_fixture_before_touching_the_live_account(self):
        native = source("src-tauri/src/commands/cli_accounts.rs")
        switch = native.split("async fn switch_cli_account_inner", 1)[1].split("pub async fn remove_cli_account", 1)[0]
        self.assertIn("e2e_fixture::active()", switch)
        self.assertLess(switch.index("e2e_fixture::active()"), switch.index("app_data_dir(&app)?"))
        # C3g: the reservation covers every agent's switch (was reserve_codex_switch, Codex only).
        self.assertIn("reserve_account_switch(&app, provider)", switch)
        self.assertLess(switch.index("e2e_fixture::active()"), switch.index("reserve_account_switch(&app, provider)"))
        self.assertIn("switchTo(profile.provider, profile.id)", source("src/components/settings/CliAccountsPanel.tsx"))
