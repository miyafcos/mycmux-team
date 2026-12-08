"""R3-004: the e2e fake Grok CLI writes the sign-in mode the real Grok CLI writes.

v0.90.17 shipped a fake "oauth" that hid the real "oidc". The unit fixture
(`grok_auth_sample.json`) carries the value read from a real auth.json; the e2e
fake must write the same value so a later narrowing of the accepted modes fails
the e2e login flow instead of passing it.
"""

import ast
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FAKE = ROOT / "e2e" / "fixtures" / "fake-cli" / "grok"
SAMPLE = ROOT / "src-tauri" / "src" / "cli_accounts" / "fixtures" / "grok_auth_sample.json"


def fake_auth_modes() -> list[str]:
    tree = ast.parse(FAKE.read_text(encoding="utf-8"))
    modes = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values):
                if isinstance(key, ast.Constant) and key.value == "auth_mode":
                    assert isinstance(value, ast.Constant), "auth_mode must be a literal"
                    modes.append(value.value)
    return modes


def test_c2i_r3_004_fake_grok_writes_the_real_sign_in_mode() -> None:
    sample = json.loads(SAMPLE.read_text(encoding="utf-8"))
    real = {entry["auth_mode"] for entry in sample.values()}
    assert real == {"oidc"}
    modes = fake_auth_modes()
    assert modes, "the fake Grok CLI no longer writes auth_mode"
    assert set(modes) == real
