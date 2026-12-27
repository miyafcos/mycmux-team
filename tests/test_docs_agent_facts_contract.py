"""README and docs statements about the five CLIs stay tied to the code that decides them."""
from __future__ import annotations

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def read(name: str) -> str:
    return (ROOT / name).read_text(encoding="utf-8")


def line_with(text: str, marker: str) -> str:
    return next(line for line in text.splitlines() if marker in line)


def test_readme_says_a_new_claude_codex_session_gets_its_id_before_it_starts():
    for launcher in ("src-tauri/src/launcher.ps1", "src-tauri/src/launcher.sh"):
        assert "claude-codex:$sessionId" in read(launcher) or "'claude-codex:%s\\n'" in read(launcher)
    readme = read("README.md")
    assert "claude-codex の新規の対話起動は、起動前に `--session-id`" in line_with(readme, "セッション ID の採番方式")
    assert "`claude-codex --session-id " in line_with(readme, "| `MYCMUX_HANDOFF=claude-codex` |")


def test_readme_names_every_title_bar_account_meter():
    block = re.search(r"PROVIDER_SHORT[^{]*\{(.*?)\}", read("src/lib/cliAccounts.ts"), re.S).group(1)
    shorts = re.findall(r'"([A-Z]{2})"', block)
    assert "GM" in shorts
    meters = " / ".join(f"`{short}`" for short in shorts)
    assert meters in read("README.md")


def test_readme_shows_codex_usage_for_accounts_that_are_not_in_use():
    assert "fetch_codex_profile(" in read("src-tauri/src/commands/usage.rs")
    rows = read("src/lib/accountRows.ts")
    message = re.search(r'"usage\.error\.codex_unsupported": "([^"]+)"', rows).group(1)
    relogin = re.search(r'"usage\.error\.needs_relogin":\s*"([^"。]+)', rows).group(1)
    readme = read("README.md")
    assert "Codex はアカウントごとの使用量を取得する手段がありません" not in readme
    line = line_with(readme, "Codex の使用中でないアカウント")
    assert f"「{message}」" in line
    assert f"「{relogin}" in line


def test_integration_guide_names_the_conversation_ports_the_app_declares():
    guide = read("docs/agent-integration.md")
    section = guide.split("### 会話を直接つなぐ試し")[1].split("\n### ")[0]
    adapters = read("src-tauri/src/agent_adapters.rs")
    for mode in ("appServer", "acp", "streamJson"):
        assert f'mode: "{mode}".into()' in adapters
        assert f"`{mode}`" in section
    assert "sdkSidecar" not in section


def test_agent_overview_covers_grok_restart_resume():
    resume = read("docs/features/implemented/agents.md").split("## Session Resume")[1]
    assert "Grok Build も再起動時の自動 resume の対象" in resume
