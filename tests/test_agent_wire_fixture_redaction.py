"""C3a (design 4.3): the agent-wire fixtures carry no private detail.

The ACP fixtures are copies of the stage 0 and C3a probe records, with the probe's own notes left out and
the user's home, the session identifiers and the user's MCP names replaced. Before a copy comes in, this
test stops an address, a key, a user's home and, where the private release policy is present, anything that
policy names. The public mirror carries no policy, so there only the public checks run.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "agent-wire"
POLICY = ROOT / "scripts" / "public_export" / "patterns.txt"

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})")
ALLOWED_EMAIL_DOMAINS = {"example.test", "example.com", "example.org"}
KEY = re.compile(
    r"(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-)?[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}"
    r"|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|ya29\.[A-Za-z0-9_-]{20,}"
    r"|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,})"
)
BEARER = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/-]{20,}")
# A home folder in any spelling a record holds: C:\Users\x, C:\\Users\\x (JSON), C:/Users/x, /c/Users/x,
# /Users/x, /home/x.
HOME = re.compile(r"(?i)(?:\b[A-Z]:(?:\\\\|\\|/)+|/(?:[a-z]/)?)(?:Users|home)(?:\\\\|\\|/)+([^\\/\"\s:]+)")
ALLOWED_HOMES = {"example"}
# The product's own identifier and repository are not private. `user_home` is the shape of any home
# folder, the placeholder `C:\Users\example` too; the public check above lets only that one through, and
# the author's own home stays checked (`author_home`).
POLICY_KEPT_CATEGORIES = {"bundle_identifier", "public_repository", "user_home"}
PLACEHOLDER_COMMAND = "A command (name and description redacted)."
PLACEHOLDER_URL = "http://localhost/mcp"
PLACEHOLDER_TIER = {"id": "example-tier", "name": "Example plan"}
# The copies C3a's tests replay (C3a-plan step 2), so a missing one fails here rather than there.
ACP_COPIES = [
    "acp-gemini-stage0-basic.jsonl",
    "acp-gemini-stage0-addendum.jsonl",
    "acp-gemini-stage0-permissions.jsonl",
    "acp-gemini-stage0-boot-failed.jsonl",
    "acp-gemini-1.5.24-reject-once.jsonl",
    "acp-gemini-1.5.24-two-sessions.jsonl",
    "acp-grok-stage0-basic.jsonl",
    "acp-grok-stage0-addendum.jsonl",
]


def public_findings(text: str) -> list[str]:
    """The kinds of private detail the public checks find in `text` (never the values)."""
    found = []
    found += ["email" for match in EMAIL.finditer(text) if match.group(1).lower() not in ALLOWED_EMAIL_DOMAINS]
    found += ["key" for _ in KEY.finditer(text)]
    found += ["bearer" for _ in BEARER.finditer(text)]
    found += ["home" for match in HOME.finditer(text) if match.group(1).lower() not in ALLOWED_HOMES]
    return found


def fixture_files() -> list[Path]:
    return sorted(path for path in FIXTURES.rglob("*") if path.is_file())


def test_the_acp_copies_are_in_place():
    present = {path.name for path in fixture_files()}
    assert [name for name in ACP_COPIES if name not in present] == []


@pytest.mark.parametrize("path", fixture_files(), ids=lambda path: path.name)
def test_a_fixture_carries_no_address_key_or_home(path: Path):
    assert public_findings(path.read_text(encoding="utf-8")) == []


def test_the_public_checks_catch_each_kind_and_let_the_placeholders_through():
    # Built at run time, so this file holds nothing a secret scan would take for a real key.
    key_body = "Ab1" * 10
    planted = {
        "email": "contact: someone@" + "mail" + ".invalid-domain.jp",
        "key": '"apiKey": "' + "xai-" + key_body + '"',
        "bearer": "Authorization: Bearer " + key_body,
        "home": '"cwd": "C:\\\\Users\\\\' + "someone" + '\\\\work"',
    }
    for kind, text in planted.items():
        assert kind in public_findings(text), kind
    for text in ("/home/" + "someone/x", "/c/Users/" + "someone/x", "C:/Users/" + "someone/x", "/Users/" + "someone/x"):
        assert public_findings(text) == ["home"], text
    for text in ("sk-" + key_body, "sk-ant-" + key_body, "AIza" + key_body + "xyz", "ghp_" + key_body + "x",
                 "eyJ" + key_body + ".eyJ" + key_body):
        assert public_findings(text) == ["key"], text
    allowed = ('{"email": "user@example.test", "cwd": "C:\\\\Users\\\\example\\\\work", '
               '"flag": "--xai-api-base-url", "posix": "/Users/example/x"}')
    assert public_findings(allowed) == []


def test_the_acp_copies_hold_no_command_mcp_server_or_plan_of_the_user():
    # The commands an agent lists include the user's own skills and MCP prompts, Grok lists the user's MCP
    # servers, and Gemini names the account's plan; a record cannot tell the user's commands from the
    # built-in ones, so every one, at any depth, is a placeholder.
    import json

    found = []

    def walk(name, value):
        if isinstance(value, list):
            for item in value:
                walk(name, item)
        if not isinstance(value, dict):
            return
        for command in value.get("availableCommands") or []:
            if command != {"name": command.get("name"), "description": PLACEHOLDER_COMMAND} \
                    or not re.fullmatch(r"command-[0-9]+", command.get("name") or ""):
                found.append((name, "command"))
        for server in value.get("mcpServers") or []:
            if not re.fullmatch(r"mcp-server-[0-9]+", server.get("name") or "") \
                    or server.get("url") not in (None, PLACEHOLDER_URL):
                found.append((name, "mcp server"))
        if "tier" in value and value["tier"] != PLACEHOLDER_TIER:
            found.append((name, "plan"))
        for item in value.values():
            walk(name, item)

    for name in ACP_COPIES:
        for line in (FIXTURES / name).read_text(encoding="utf-8").splitlines():
            walk(name, json.loads(line)["message"])
    assert found == []


@pytest.mark.skipif(not POLICY.is_file(), reason="private release policy is not part of this checkout")
def test_the_private_policy_names_nothing_in_the_fixtures():
    sys.path.insert(0, str(ROOT / "scripts"))
    sys.dont_write_bytecode = True
    import public_scrub_gate

    patterns = [pattern for pattern in public_scrub_gate.load_patterns(POLICY)
                if pattern[1] not in POLICY_KEPT_CATEGORIES]
    assert patterns, "the policy has patterns"
    found = []
    for path in fixture_files():
        text = path.read_text(encoding="utf-8")
        # Category and file only: the policy's words stay out of the test output.
        found += [(path.name, pattern[1]) for pattern in patterns if pattern[3].search(text)]
    assert found == []
