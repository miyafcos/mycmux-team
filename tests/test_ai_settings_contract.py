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


def test_settings_dialog_separates_ai_and_automation_tabs() -> None:
    assert_snippets(
        "src/components/settings/SettingsDialog.tsx",
        [
            '| "ai"',
            '| "automation"',
            '{ id: "ai", label: aiSettingsStrings.tabLabel }',
            '{ id: "automation", label: aiSettingsStrings.automationTabLabel }',
            'activeTab === "ai" && <AiTab onNavigate={navigateFromBody} />',
            'activeTab === "automation" && <AutomationTab />',
        ],
    )


def test_ai_tab_lists_the_eight_declared_features() -> None:
    text = read_repo_text("src/components/settings/tabs/AiTab.tsx")
    tabs_and_input = read_repo_text("src/components/settings/tabs/TabsAndInputTab.tsx")
    strings = read_repo_text("src/components/settings/settingsStrings.ts")
    expected_copy = (
        "AI機能を有効にする",
        "オフにするとAIを使う機能が止まります。AIを使わないタブの自動命名は利用できます。",
        "使用する AI",
        "モデル",
        "カスタム…",
        "選択したAIを使う機能",
        "自動",
        "ボタンで実行",
        "タブの自動命名",
        "Claude Code の会話の題名、直近の依頼、起動時の名前の順に短い表示名を付けます。手で付けた名前は保持します。 (AI は使いません)",
        "ワークスペース名を中身から自動で付ける",
        "すべてのタブの作業から名前をまとめます。既存の名前と手で付けた名前は、自動では変更しません。 (AI は使いません)",
        "返信案の準備",
        "会話の最後の部分と、タブの名前、作業フォルダ、セッションIDを送ります。",
        "報告インボックスの要約",
        "指示の種類、各タブの名前、報告が届いた件数や報告内容の抜粋などを送ります。",
        "タブ整理のAI判定",
        "判定するタブのID、名前、作業フォルダに加え、画面の末尾を最大8行送ります。",
        "AIログのセッション要約",
        "セッションIDと、発言、返答、エラー、ファイルのパス、再実行したコマンド、使用量などの抜粋（最大12,000文字）を送ります。トークンを多く消費します。",
        "AIログの一括要約",
        "指定した期間の対象セッションごとに、IDとログの抜粋（発言、エラー、ファイルのパスなど）を送ります。件数が増えるほどトークンを使います。",
        "タブ再配置",
        "案件登録、作業フォルダ、会話の題名から作る配置案は、AIがオフでも使えます。AIがオンのときは、「属性でまとめる」で会話の題名、ラベル、作業フォルダ、案件登録を「使用する AI」に送ります。Jevもオンにすると、「役割で見渡す」と「属性でまとめる」の両方で、タブの名前、作業フォルダ、題名、親子関係などをOpenRouterに送って役割を判定します。",
        "保存しました。Jevによる役割判定をオフにしました。",
    )
    for snippet in expected_copy:
        assert snippet in strings, f"Missing approved copy: {snippet}"
    assert text.count("<FeatureRow") == 1
    assert tuple(re.findall(r"label=\{aiSettingsStrings\.features\.(\w+)\.label\}", text)) == ("replyDraft",)
    fixed_features = (
        "reportInboxSummary",
        "tabSweep",
        "ailogSession",
        "ailogBatch",
        "tabRelayout",
    )
    paired_defs = tuple(
        re.findall(
            r"key:\s*\"(\w+)\"[\s\S]*?label:\s*aiSettingsStrings\.features\.(\w+)\.label[\s\S]*?disclosure:\s*aiSettingsStrings\.features\.(\w+)\.disclosure",
            text,
        )
    )
    assert paired_defs == tuple((name, name, name) for name in fixed_features)
    ul_block = re.search(r"<ul\b[^>]*>([\s\S]*?)</ul>", text)
    assert ul_block, "Missing fixed AI features <ul> in AiTab.tsx"
    assert "{FIXED_AI_FEATURES.map((item) => (" in ul_block.group(1)
    assert "filter(" not in ul_block.group(1) and "slice(" not in ul_block.group(1)
    assert "{item.label}" in ul_block.group(1) and "{item.disclosure}" in ul_block.group(1)
    for feature in ("autoPaneNaming", "autoWorkspaceNaming"):
        block = re.search(rf"\b{feature}: \{{(.*?)\n\s*\}},", strings, re.S)
        assert block, f"Missing declared feature: {feature}"
        disclosure = re.search(r'disclosure: "([^"]+)"', block.group(1))
        assert disclosure and "AI は使いません" in disclosure.group(1), feature
        assert f"disclosure={{aiSettingsStrings.features.{feature}.disclosure}}" in tabs_and_input
        assert f"aiSettingsStrings.features.{feature}" not in text
    assert "AutomationTab" not in text
    assert 'checked={replyDraftSuggestionsEnabled}' in text
    assert 'checked={autoPaneNamingEnabled}' in tabs_and_input
    assert 'checked={autoWorkspaceNamingEnabled}' in tabs_and_input
    assert 'onNavigate("tabsAndInput")' in text
    assert "aiSettingsStrings.presendReadingLinkAction" in text
    assert "JevSettingsSection" in text
    assert "ペイン再配置（準備中）" not in strings
    assert "監査完了まで利用できません" not in strings


def test_watchdog_settings_keep_the_existing_store_keys_and_setters() -> None:
    text = read_repo_text("src/components/settings/tabs/AutomationTab.tsx")
    for snippet in (
        "dispatchWatchdogEnabled",
        "dispatchWatchdogIntervalMinutes",
        "dispatchStallMinutes",
        "setDispatchWatchdogEnabled",
        "setDispatchWatchdogIntervalMinutes",
        "setDispatchStallMinutes",
        "setDispatchWatchdogNotify",
    ):
        assert snippet in text, f"Watchdog store contract changed: {snippet}"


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


def test_ai_tab_uses_provider_bound_selects_with_a_custom_escape() -> None:
    assert_snippets(
        "src/components/settings/tabs/AiTab.tsx",
        [
            "<select",
            "AI_PROVIDERS.map",
            "def.presets.map",
            "CUSTOM_MODEL_VALUE",
            "customModelMode",
            'aria-label={aiSettingsStrings.customModelLabel}',
        ],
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
    # The catalog is TypeScript-only on purpose; the default pair is the one
    # value that exists on both sides, so pin the two together.
    runner = read_repo_text("src-tauri/src/ai/mod.rs")
    catalog = read_repo_text("src/lib/aiModels.ts")

    rust_defaults = {
        "codex": re.search(r'Self::Codex\s*=>\s*"(gpt-[^"]+)"', runner),
        "claude-code": re.search(r'Self::ClaudeCode\s*=>\s*"(claude-[^"]+)"', runner),
    }
    ts_defaults = dict(re.findall(
        r'id: "(codex|claude-code)",(?:(?!\bid:).)*?defaultModel: "([^"]+)"', catalog, re.S
    ))
    for provider, expected in {"codex": "gpt-5.6-luna", "claude-code": "claude-haiku-4-5-20251001"}.items():
        rust_default = rust_defaults[provider]
        assert rust_default and rust_default.group(1) == expected
        assert ts_defaults[provider] == expected

    ts_provider = re.search(
        r'DEFAULT_AI_PROVIDER:\s*AiProviderId\s*=\s*"([^"]+)"', catalog,
    )
    ts_model = re.search(r'DEFAULT_AI_MODEL\s*=\s*"([^"]+)"', catalog)
    assert ts_provider, "src/lib/aiModels.ts: DEFAULT_AI_PROVIDER not found"
    assert ts_model, "src/lib/aiModels.ts: DEFAULT_AI_MODEL not found"

    assert ts_provider.group(1) == "codex", "the default provider must stay codex on both sides"
    assert ts_model.group(1) == ts_defaults["codex"], "the global and Codex defaults must agree"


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
