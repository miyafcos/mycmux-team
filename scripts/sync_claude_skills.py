#!/usr/bin/env python3
"""Synchronize portable Claude skills and verify their content manifest."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "skills" / "claude"
NAMES = ("session-dispatch", "mycmux-bridge", "oracmux", "mycmux-collab")
EXCLUDES = ("__pycache__", ".pytest_cache", "*.pyc", "*.bak*", "_backup*", "_prev", ".mycmux-pack.json")
# A skill keeps personal or machine-bound files out of the portable pack by
# listing them in `.packignore` at its root: one rule per line, `#` comments,
# a rule ending in `/` covers that directory, any other rule names one file.
# Honoured here, by src-tauri/build.rs (the embedded pack) and by the app's
# installer walk (src-tauri/src/claude_skills/install.rs), so the three views
# of a skill never disagree. mycmux embeds the pack in a published installer.
PACKIGNORE = ".packignore"
# Names and addresses the live skills use for their owner. The rules live in
# the private export-policy directory, which the public mirror never carries;
# without the file (a public checkout) nothing is substituted.
PRIVATE_SUBSTITUTIONS = ROOT / "scripts" / "public_export" / "pack_substitutions.txt"
# Names that must never appear anywhere in the pack once the substitutions have
# been applied (one per line, `#` comments). A substitution rule only covers the
# sentences it was written for; this list checks the whole pack for the names
# themselves, so a later edit of a live skill that mentions one in another
# context stops `--check`. Private like the substitutions; absent in a public checkout.
# The folder is the marker of a private checkout: there the list must exist and
# name something, or the check would pass by checking nothing.
PRIVATE_POLICY_DIR = ROOT / "scripts" / "public_export"
PRIVATE_PACK_NAMES = PRIVATE_POLICY_DIR / "pack_private_names.txt"
VERSION = "1.0.0"
TEXT_EXTENSIONS = frozenset((".py", ".md", ".json", ".txt", ".yaml", ".yml",
                             ".sh", ".ps1", ".toml", ".cfg", ".ini"))

# Embedded in each standalone skill: installation never requires another skill
# merely to locate the CLI. Discovery is based on __file__, never the cwd.
RESOLVER = '''
def resolve_agent_cli() -> Path:
    import os
    import sys
    explicit = os.environ.get("MYCMUX_AGENT_CLI")
    candidates = [lambda: Path(explicit).expanduser()] if explicit else []
    candidates.append(lambda: Path.home() / ".mycmux" / "bin" / "mycmux_agent_cli.py")
    try:
        parents = list(Path(__file__).resolve().parents)
    except (OSError, RuntimeError):
        parents = []
    candidates.extend(lambda parent=parent: parent / "scripts" / "mycmux_agent_cli.py" for parent in parents)
    for locate in candidates:
        try:
            candidate = locate()
            if candidate.is_file():
                return candidate
        except (OSError, RuntimeError, ValueError):
            continue  # a path that cannot be expanded or checked is not a candidate
    print("mycmux agent CLI not found. From the mycmux checkout run: "
          "python scripts/install_claude_skills.py install", file=sys.stderr)
    raise SystemExit(7)

'''


def excluded(rel: Path) -> bool:
    return any(fnmatch.fnmatch(part, pattern) for part in rel.parts for pattern in EXCLUDES)


def packignore_rules(root: Path) -> tuple[str, ...]:
    path = root / PACKIGNORE
    if not path.is_file():
        return ()
    rules = []
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip().replace("\\", "/")
        if line and not line.startswith("#"):
            rules.append(line)
    return tuple(rules)


def packignored(rel: str, rules: tuple[str, ...]) -> bool:
    for rule in rules:
        if rule.endswith("/"):
            if rel == rule[:-1] or rel.startswith(rule):
                return True
        elif rel == rule:
            return True
    return False


def files(root: Path) -> dict[str, bytes]:
    result = {}
    rules = packignore_rules(root)
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root)
        if excluded(rel) or packignored(rel.as_posix(), rules):
            continue
        if path.is_symlink():
            raise ValueError(f"symlink is not supported: {path}")
        if path.is_file():
            result[rel.as_posix()] = path.read_bytes()
    return result


def is_text(path: str | Path) -> bool:
    # `.packignore` has no extension but is a text rule file; mirrored by
    # pack_rules::is_text so a CRLF checkout installs and verifies the same.
    return Path(path).suffix.lower() in TEXT_EXTENSIONS or Path(path).name == PACKIGNORE


def normalized_bytes(path: str | Path, data: bytes) -> bytes:
    """Canonical manifest/install bytes; non-text extensions stay byte-exact."""
    if is_text(path):
        return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
    return data


def sha(data: bytes, path: str | Path) -> str:
    return hashlib.sha256(normalized_bytes(path, data)).hexdigest()


def hashes(items: dict[str, bytes]) -> dict[str, str]:
    return {name: sha(data, name) for name, data in sorted(items.items())}


def write(path: Path, data: bytes) -> bool:
    data = normalized_bytes(path, data)
    if path.is_file() and path.read_bytes() == data:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    if is_text(path):
        content = data.decode("utf-8")
        if content.startswith("\ufeff") or "\ufffd" in content:
            raise ValueError(f"text must be UTF-8 without BOM or replacement characters: {path}")
        with open(path, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        assert path.read_text(encoding="utf-8").count("\ufffd") == 0, path
    else:
        path.write_bytes(data)
    assert path.read_bytes() == data, path
    return True


def json_bytes(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def private_substitutions() -> list[tuple[str, str]]:
    try:
        lines = PRIVATE_SUBSTITUTIONS.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    rules = []
    for number, line in enumerate(lines, 1):
        if not line.strip() or line.startswith("#"):
            continue
        old, tab, new = line.partition("\t")
        if not tab or not old or "\t" in new:
            raise ValueError(f"pack substitution line {number}: expected <old><TAB><new>")
        rules.append((old, new))
    return rules


def private_pack_names() -> list[str]:
    """The private names to keep out of the pack.

    A public checkout (no private policy folder) has none to check. In a private checkout a missing or
    empty list is an error: the name check would otherwise pass silently (SK-r2-12).
    """
    if not PRIVATE_POLICY_DIR.is_dir():
        return []
    try:
        lines = PRIVATE_PACK_NAMES.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        raise ValueError(f"private pack name list is missing: {PRIVATE_PACK_NAMES}") from None
    names = [line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#")]
    if not names:
        raise ValueError(f"private pack name list names nothing: {PRIVATE_PACK_NAMES}")
    return names


def check_private_names() -> list[str]:
    """Search every file of the pack for the private names (reports file, line and the name found)."""
    errors = []
    try:
        names = private_pack_names()
    except ValueError as exc:
        return [str(exc)]
    if not names:
        return errors
    for path in sorted(PACK.rglob("*")):
        if not path.is_file():
            continue
        text = path.read_bytes().decode("utf-8", errors="ignore")
        for number, line in enumerate(text.splitlines(), 1):
            for name in names:
                if name in line:
                    errors.append(f"private name in pack: {path.relative_to(PACK).as_posix()}:{number}: {name}")
    return errors


def replace_once(text: str, old: str, new: str) -> str:
    if old not in text:
        if new in text:
            return text
        raise ValueError(f"live source changed; review portable adaptation: {old[:70]}")
    return text.replace(old, new)


# Exact fixture lines already shipped in the portable pack. Their source
# locations and literal text both matter when the maintainer is named example.
_PUBLIC_HOME_FIXTURES = {
    "session-dispatch/scripts/tests/test_dispatch_ledger.py": (
        r'''            "spec": r"C:\Users\example\.claude\dispatch\260813-foo\spec.md",''',
        r'''        '"spec":"C:\\Users\\example\\.claude\\dispatch\\260810-newbook\\spec.md",''' + "'",
    ),
    "session-dispatch/scripts/tests/fixtures/screens/normal_working.txt": (
        r'''"C:\Users\example\Samples\planetarium\north-gallery\edition-one\sample-star-map
\display\preview\labels.md" and compare the first two sample guides for the''',
    ),
}


def personal_home_pattern(source_user: str) -> re.Pattern[str]:
    return re.compile(r"Users([/\\]+)" + re.escape(source_user) + r"(?![\w.-])", re.I)


def has_personal_home_path(pack_path: str, text: str, source_user: str) -> bool:
    if source_user.casefold() == "example":
        text = "\n" + text + "\n"
        for fixture in _PUBLIC_HOME_FIXTURES.get(pack_path, ()):
            text = text.replace("\n" + fixture + "\n", "\n", 1)
    return personal_home_pattern(source_user).search(text) is not None


def portable(name: str, rel: str, data: bytes, source_user: str | None = None) -> tuple[str, bytes]:
    if not is_text(rel):
        return rel, data
    text = normalized_bytes(rel, data).decode("utf-8-sig")
    if rel.endswith(".py"):
        text = text.replace("\ufffd", "\\ufffd")  # intentional invalid-text test fixture
    if name == "oracmux" and rel == "scripts/guard.json":
        cfg = json.loads(text)
        cfg["deny_roots"] = []
        rel = "scripts/guard.example.json"
        text = json_bytes(cfg).decode("utf-8")
    if rel.endswith(".py"):
        if name == "session-dispatch" and rel in ("scripts/dispatch_send.py", "scripts/dispatch_watch.py"):
            key = "AGENT_CLI" if rel.endswith("dispatch_send.py") else "CLOSE_CLI"
            text = re.sub(r'^' + key + r' = Path\(.*mycmux_agent_cli\.py.*\)$',
                          lambda _: RESOLVER + key + " = resolve_agent_cli()", text, flags=re.M)
            if key == "AGENT_CLI":
                text = re.sub(r'^BRIDGE_SCRIPT = Path\(.*\)$',
                              'BRIDGE_SCRIPT = Path(__file__).resolve().parents[2] / "mycmux-bridge" / "scripts" / "mycmux_bridge.py"', text, flags=re.M)
        elif name == "session-dispatch" and rel == "scripts/dispatch_ledger.py":
            # The CLI location is a module constant (also used by close/reconcile).
            # Resolve it without exiting; bind reports a missing CLI in its JSON
            # and can still record a goal, so _mycmux_json raises before it runs.
            live_cli = (
                '_MYCMUX_CLI = Path.home() / "cmux-for-linux-dev-master" / "scripts" / "mycmux_agent_cli.py"'
            )
            resolver = RESOLVER.split('    print("mycmux agent CLI not found.', 1)[0]
            resolver = resolver.replace("def resolve_agent_cli() -> Path:", "def resolve_agent_cli() -> Path | None:")
            resolver += "    return None"
            text = replace_once(text, live_cli, resolver.strip() + "\n\n\n_MYCMUX_CLI = resolve_agent_cli()")
            # The guard sits before the try: inside it, the except below would
            # rewrite the message to "returned invalid JSON".
            signature = (
                "def _mycmux_json(\n"
                "    source: str, *command: str, fixture: str | None = None, timeout: float | None = None,\n"
                "    hidden: bool = False,\n"
                ") -> Any:\n"
                "    timeout = timeout or _MYCMUX_TIMEOUT\n"
            )
            live_json = signature + "    try:\n"
            portable_json = (
                signature
                + "    if not fixture and _MYCMUX_CLI is None:\n"
                + '        raise ValueError("mycmux agent CLI not found. Install the bundled CLI first.")\n'
                + "    try:\n"
            )
            text = replace_once(text, live_json, portable_json)
        elif name == "mycmux-bridge" and rel == "scripts/mycmux_bridge.py":
            text = re.sub(r'^KNOWN_REPO = .*\nREPO_ENV_VARS = .*\n', "", text, flags=re.M)
            start = text.find("def resolve_repo(")
            end = text.find("def load_agent_cli(", start)
            if start >= 0 and end >= 0:
                text = text[:start] + RESOLVER + text[end:]
            text = replace_once(text, '    path = repo / "scripts" / "mycmux_agent_cli.py"', '    path = repo  # already resolved CLI file')
            text = text.replace("repo = resolve_repo(args.repo)", "repo = resolve_agent_cli()")
            text = text.replace('    parser.add_argument("--repo", help="Fallback mycmux source checkout")\n', "")
        elif name == "mycmux-bridge" and rel == "scripts/tests/test_ask_safety_261213.py":
            # The portable bridge resolves a CLI file without taking a checkout argument.
            text = replace_once(text, 'monkeypatch.setattr(BRIDGE, "resolve_repo", lambda _: None)',
                                'monkeypatch.setattr(BRIDGE, "resolve_agent_cli", lambda: None)')
        elif name == "oracmux" and rel == "scripts/oracmux_lib/paths.py":
            text = re.sub(r'^DEFAULT_MYCMUX_CLI = .*\n', lambda _: RESOLVER, text, flags=re.M)
            text = replace_once(text, '    return Path(value) if value else SCRIPTS_DIR / "guard.json"',
                                '    if value:\n        return Path(value).expanduser()\n    local = SCRIPTS_DIR / "guard.json"\n    return local if local.exists() else SCRIPTS_DIR / "guard.example.json"')
            text = replace_once(text, '    value = os.environ.get("MYCMUX_AGENT_CLI")\n    return Path(value) if value else DEFAULT_MYCMUX_CLI', '    return resolve_agent_cli()')
        elif name == "oracmux" and rel == "scripts/tests/conftest.py":
            line = '    monkeypatch.setenv("MYCMUX_AGENT_CLI", str(tmp_path / "mycmux_agent_cli.py"))'
            text = replace_once(text, line, line + '\n    (tmp_path / "mycmux_agent_cli.py").touch()') if '.touch()' not in text else text
    # Python regression fixtures retain Windows path syntax and escaping.
    if source_user is None:
        source_user = Path.home().name
    if "/tests/" in rel:
        if source_user.casefold() != "example":
            text = personal_home_pattern(source_user).sub(lambda m: "Users" + m[1] + "example", text)
    else:
        windows_home = f"C:/Users/{source_user}"
        source_repo = windows_home + "/cmux-for-linux-dev-master/"
        text = text.replace(source_repo + "scripts/mycmux_agent_cli.py", "<resolved-mycmux-agent-cli>")
        text = text.replace(source_repo, "<mycmux-repository>/")
        text = re.sub(r"\bC:[/\\]Users[/\\]" + re.escape(source_user) + r"(?![\w.-])", "~", text, flags=re.I)
        if rel.endswith(".md"):
            text = re.sub(r'~\\[^`"\s]+', lambda m: m[0].replace("\\", "/"), text)
    for old, new in private_substitutions():
        text = text.replace(old, new)
    if has_personal_home_path(f"{name}/{rel}", text, source_user):
        raise ValueError(f"personal path remains: {name}/{rel}")
    return rel, text.encode("utf-8")


def live_view(root: Path, name: str, source_user: str | None = None) -> dict[str, bytes]:
    result = {}
    for rel, data in files(root).items():
        target, portable_data = portable(name, rel, data, source_user)
        if target in result and result[target] != portable_data:
            raise ValueError(f"conflicting live inputs: {name}/{target}")
        result[target] = portable_data
    return result


def known_cli_hashes(current: str) -> list[str]:
    """Keep shipped hashes across regeneration; never derive them from live files."""
    path = PACK / "manifest.json"
    previous = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(previous, dict) or not isinstance(previous.get("cli", {}), dict):
        raise ValueError("invalid CLI hash history: expected a CLI entry")
    cli = previous.get("cli", {})
    known = cli.get("known_sha256", [])
    if not isinstance(known, list):
        raise ValueError("invalid CLI hash history: expected a list")
    candidates = [*known, current]
    if "sha256" in cli:
        candidates.append(cli["sha256"])
    if any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value)
           for value in candidates):
        raise ValueError("invalid CLI hash history: expected lowercase SHA-256")
    return sorted(set(candidates))


def manifest() -> dict:
    cli_sha = sha((ROOT / "scripts/mycmux_agent_cli.py").read_bytes(), "mycmux_agent_cli.py")
    return {
        "pack_version": VERSION,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "cli": {"path": "scripts/mycmux_agent_cli.py", "sha256": cli_sha,
                "known_sha256": known_cli_hashes(cli_sha)},
        "skills": [{"name": name, "files": hashes(files(PACK / name))} for name in NAMES],
    }


def check_manifest() -> list[str]:
    stored = json.loads((PACK / "manifest.json").read_text(encoding="utf-8"))
    actual = manifest()
    errors = []
    for key in ("pack_version", "cli", "skills"):
        if stored.get(key) != actual[key]:
            errors.append(f"manifest mismatch: {key}")
    for path in PACK.rglob("*"):
        rel = path.relative_to(PACK)
        if excluded(rel):
            errors.append(f"excluded artifact in pack: {rel}")
        elif rel.parts[0] not in (*NAMES, "README.md", "manifest.json"):
            errors.append(f"unmanaged pack path: {rel}")
    for name in NAMES:
        rules = packignore_rules(PACK / name)
        for path in (PACK / name).rglob("*"):
            rel = path.relative_to(PACK / name).as_posix()
            if path.is_file() and packignored(rel, rules):
                errors.append(f"packignored file present in pack: {name}/{rel}")
    return errors + check_private_names()


def check_live(home: Path) -> list[str]:
    errors = []
    for name in NAMES:
        source = home / ".claude" / "skills" / name
        if not source.is_dir():
            print(f"SKIP live {name}: not installed")
            continue
        expected = hashes(live_view(source, name, home.name))
        actual = hashes(files(PACK / name))
        changed = sorted(key for key in expected.keys() | actual.keys() if expected.get(key) != actual.get(key))
        if changed:
            errors.append(f"live drift {name}: {', '.join(changed)}")
        else:
            print(f"OK live {name}: {len(expected)} files")
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    direction = parser.add_mutually_exclusive_group()
    direction.add_argument("--from-live", action="store_true")
    direction.add_argument("--to-live", action="store_true", help="Maintainer-only: copy portable pack to live")
    parser.add_argument("--write-manifest", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--home", type=Path, default=Path.home())
    args = parser.parse_args(argv)
    if not any((args.from_live, args.to_live, args.write_manifest, args.check)):
        parser.error("select a sync, manifest, or check operation")
    try:
        plans = []
        for name in NAMES if args.from_live or args.to_live else ():
            live = args.home.expanduser() / ".claude" / "skills" / name
            source, dest = (live, PACK / name) if args.from_live else (PACK / name, live)
            if not source.is_dir():
                if args.from_live:
                    # Pack-maintained skills (mycmux-collab) may not be installed live;
                    # keep the bundled copy, as --check does.
                    print(f"SKIP live {name}: not installed; bundled copy kept")
                    continue
                raise ValueError(f"source missing: {source}")
            incoming = live_view(source, name, args.home.expanduser().name) if args.from_live else files(source)
            extra = set(files(dest)) - set(incoming)
            if args.to_live:
                extra.discard("scripts/guard.json")  # preserve user configuration
            if extra:
                raise ValueError(f"stale destination files require review: {dest}: {sorted(extra)}")
            plans.append((name, dest, incoming))
        for name, dest, incoming in plans:
            count = sum(write(dest / rel, data) for rel, data in incoming.items())
            print(f"SYNC {name}: {count} files changed")
        if args.write_manifest:
            value = manifest()
            path = PACK / "manifest.json"
            if path.exists():
                old = json.loads(path.read_text(encoding="utf-8"))
                if all(old.get(key) == value[key] for key in ("pack_version", "cli", "skills")):
                    value["generated_at"] = old["generated_at"]
            write(path, json_bytes(value))
            print("OK manifest written")
        if args.check:
            errors = check_manifest() + check_live(args.home.expanduser())
            for error in errors:
                print(f"ERROR {error}", file=sys.stderr)
            if errors:
                return 1
            print("OK pack manifest and live drift")
    except (OSError, ValueError, KeyError) as exc:
        print(f"ERROR {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
