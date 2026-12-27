"""Contracts for the background-AI provider/model settings and UI."""

from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def read_repo_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def assert_snippets(relative_path: str, snippets: list[str]) -> None:
    text = read_repo_text(relative_path)
    for snippet in snippets:
        assert snippet in text, f"Missing snippet in {relative_path}: {snippet}"


def test_settings_dialog_puts_ai_and_automation_on_one_screen() -> None:
    assert_snippets(
        "src/components/settings/SettingsDialog.tsx",
        [
            '| "features"',
            '{ id: "features", label: settingsStrings.tabs.features }',
            'ai: "features",',
            'automation: "features",',
            'activeTab === "features" && <FeaturesTab />',
        ],
    )
    assert_snippets(
        "src/components/settings/tabs/FeaturesTab.tsx",
        ["<AiTab />", "<AutomationTab />"],
    )


def test_each_call_outside_the_tab_judge_names_its_feature() -> None:
    # Which set a call runs on is not visible to the tests of the sets themselves.
    resolve = r"crate::ai::resolve\(&\w+, crate::ai::AiFeature::(\w+)\)"
    ailog = read_repo_text("src-tauri/src/commands/ailog.rs")
    # The summary batch, one summary, and the daily digest.
    assert re.findall(resolve, ailog) == ["SessionSummary"] * 3
    assert ailog.count("crate::ai::resolve(") == 3
    jev = read_repo_text("src-tauri/src/commands/jev.rs")
    assert re.findall(resolve, jev) == ["TabRearrange"]


def test_ai_card_lists_the_six_features_and_what_each_sends() -> None:
    text = read_repo_text("src/components/settings/tabs/AiTab.tsx")
    strings = read_repo_text("src/components/settings/settingsStrings.ts")
    listed = re.search(r"const FEATURES: readonly AiFeature\[\] = \[(.*?)\];", text, re.S)
    assert listed, "Missing the feature list in AiTab.tsx"
    assert re.findall(r'"(\w+)"', listed.group(1)) == [
        "reply_draft", "presend", "session_summary", "tab_naming", "tab_sweep", "tab_rearrange",
    ]
    for feature in re.findall(r'"(\w+)"', listed.group(1)):
        block = re.search(rf"\n    {feature}: \{{(.*?)\n    \}},", strings, re.S)
        assert block, f"Missing copy for {feature}"
        for field in ("name", "note", "sent"):
            assert re.search(rf'{field}: "[^"]+"', block.group(1)), f"{feature}.{field}"
    assert "text.sent(sent)" in text
    assert "AutomationTab" not in text


def test_watchdog_settings_keep_the_existing_store_keys_and_setters() -> None:
    text = read_repo_text("src/components/settings/tabs/AutomationTab.tsx")
    for snippet in (
        "dispatchWatchdogEnabled",
        "dispatchWatchdogIntervalMinutes",
        "setDispatchWatchdogNotifyEnabled",
        "setDispatchWatchdogIntervalMinutes",
        "setDispatchStallMinutes",
    ):
        assert snippet in text, f"Watchdog store contract changed: {snippet}"
    store = read_repo_text("src/stores/settingsStore.ts")
    for setter in ("setDispatchWatchdogEnabled", "setDispatchWatchdogNotify", "setDispatchWatchdogNotifyEnabled"):
        assert f"{setter}:" in store


def test_ai_feature_flags_use_option_semantics_with_approved_defaults() -> None:
    storage = read_repo_text("src-tauri/src/db/storage.rs")
    ipc = read_repo_text("src/lib/ipc.ts")
    ai_store = read_repo_text("src/stores/aiSettingsStore.ts")

    for field in ("auto_pane_naming_enabled", "reply_draft_suggestions_enabled"):
        assert f"pub {field}: Option<bool>" in storage
        assert f"{field}?: boolean | null" in ipc
    assert "auto_pane_naming_enabled: None" in storage
    assert "reply_draft_suggestions_enabled: None" in storage
    assert "DEFAULT_AUTO_PANE_NAMING_ENABLED = true" in ai_store
    assert "DEFAULT_REPLY_DRAFT_SUGGESTIONS_ENABLED = false" in ai_store


def test_ai_card_picks_the_model_from_the_families_of_the_service() -> None:
    assert_snippets(
        "src/components/settings/tabs/AiTab.tsx",
        ["AI_PROVIDERS.map", "aiModelChoices", "STORED_MODEL", "AI_EFFORTS.map"],
    )


def test_storage_defaults_delegate_instead_of_repeating_a_model_name() -> None:
    # Keeping the literal in ai/mod.rs alone is what lets
    # test_no_hardcoded_ai_models.py keep a tight allowlist.
    storage = read_repo_text("src-tauri/src/db/storage.rs")
    for fn in ("default_ai_provider", "default_ai_model"):
        body = re.search(rf"fn {fn}\(\)[^{{]*\{{(.*?)\}}", storage, re.S)
        assert body, f"src-tauri/src/db/storage.rs: {fn}() not found"
        assert "crate::ai" in body.group(1), (
            f"{fn}() should take its value from crate::ai, not a literal"
        )


def test_defaults_agree_across_the_rust_typescript_boundary() -> None:
    # The catalog is TypeScript-only on purpose; the initial pair is the one
    # value that exists on both sides, so pin the two together.
    runner = read_repo_text("src-tauri/src/ai/mod.rs")
    catalog = read_repo_text("src/lib/aiModels.ts")

    rust = {
        "codex": re.search(r'INITIAL_CODEX_MODEL: &str = "([^"]+)"', runner),
        "claude-code": re.search(r'INITIAL_CLAUDE_MODEL: &str = "([^"]+)"', runner),
    }
    initial = re.search(r"INITIAL_AI_SETS[^=]*=\s*\{(.*?)\n\};", catalog, re.S)
    assert initial, "src/lib/aiModels.ts: INITIAL_AI_SETS not found"
    screen = dict(re.findall(r'"?(codex|claude-code)"?: \{ model: "([^"]+)"', initial.group(1)))
    for provider, expected in {"codex": "gpt-6.3-astra", "claude-code": "haiku"}.items():
        assert rust[provider] and rust[provider].group(1) == expected
        assert screen[provider] == expected

    ts_provider = re.search(
        r'DEFAULT_AI_PROVIDER:\s*AiProviderId\s*=\s*"([^"]+)"', catalog,
    )
    assert ts_provider, "src/lib/aiModels.ts: DEFAULT_AI_PROVIDER not found"
    assert ts_provider.group(1) == "codex", "the default provider must stay codex on both sides"
    assert "DEFAULT_AI_MODEL = INITIAL_AI_SETS.codex.model" in catalog


def test_ai_settings_round_trip_through_data_json() -> None:
    text = read_repo_text("src/components/layout/SocketListener.tsx")
    for snippet in (
        "ai_provider: aiSettings.aiProvider",
        "ai_model: aiSettings.aiModel",
        "ai_enabled: aiSettings.aiEnabled",
        "auto_pane_naming_enabled: aiSettings.persistedAutoPaneNamingEnabled",
        "reply_draft_suggestions_enabled: aiSettings.persistedReplyDraftSuggestionsEnabled",
    ):
        assert snippet in text, f"buildSnapshot does not persist {snippet}"

    # Leader and child-window boot both pass through the shared migration-aware helper.
    assert text.count("hydrateAiSettingsFromDataJson(") == 3, (
        "expected one helper definition plus leader and child-window hydrate calls"
    )

    # Without this subscription the dialog accepts edits that are never saved.
    assert "useAiSettingsStore.subscribe(" in text, "missing markDirty subscription"
    assert "unsubAi()" in text, "markDirty subscription is never cleaned up"


def test_watchdog_notification_control_lives_only_in_automation() -> None:
    automation = read_repo_text("src/components/settings/tabs/AutomationTab.tsx")
    notifications = read_repo_text("src/components/settings/tabs/NotificationsTab.tsx")
    tabs_and_input = read_repo_text("src/components/settings/tabs/TabsAndInputTab.tsx")

    assert not (REPO_ROOT / "src/components/settings/tabs/NotificationsLayoutTab.tsx").exists()
    assert "dispatchWatchdogNotify" in automation
    assert "setDispatchWatchdogNotify" in automation
    assert "dispatchWatchdogNotify" not in notifications
    assert "setDispatchWatchdogNotify" not in notifications
    assert "dispatchWatchdogNotify" not in tabs_and_input
    assert "setDispatchWatchdogNotify" not in tabs_and_input
    assert 'onNavigate("automation")' in notifications


def test_backend_owned_settings_survive_a_snapshot_save() -> None:
    # buildSnapshot cannot carry settings that have no frontend store, and
    # save_persistent_data replaces the whole struct, so they must be kept
    # explicitly or they revert to serde defaults on every save.
    workspace = read_repo_text("src-tauri/src/commands/workspace.rs")
    snapshot = read_repo_text("src/components/layout/SocketListener.tsx")
    for field in ("dirty_save_mode", "osc7_tracking_enabled"):
        assert field not in snapshot, (
            f"{field} is now in buildSnapshot; drop it from the preserve list in workspace.rs"
        )
        assert field in workspace, f"save_persistent_data does not preserve {field}"
