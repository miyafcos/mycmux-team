"""The GUI agent catalog and the two launchers must describe the same menu.

`src/lib/agentCatalog.ts` is what the New Workspace dialog offers; the launchers
are what actually starts a process. They drifted before this catalog existed --
the old BUILT_IN_AGENTS list still offered a Gemini CLI that was sunset in June
2026 and never offered claude-codex, agy, or any web tab -- so every row is
walked against both launchers here.

The model / effort translation is checked twice: once statically (every CLI in
the catalog has an arm in both launchers) and once by execution (bash and
PowerShell are handed the same input and must produce the same command line).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
from functools import lru_cache
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "src" / "lib" / "agentCatalog.ts"
LAUNCHER_PS1 = ROOT / "src-tauri" / "src" / "launcher.ps1"
LAUNCHER_SH = ROOT / "src-tauri" / "src" / "launcher.sh"

# Fixed model snapshots from the checked CLIs (id, display label).
REFRESHED_MODELS = {
    "codex": [
        ("gpt-6.3-astra", "Astra (6.3)"),
        ("gpt-6.2-sol", "Sol (6.2)"),
        ("gpt-6.2-astra", "Astra (6.2)"),
        ("gpt-6.1-terra", "Terra (6.1)"),
        ("gpt-6.1-sol", "Sol (6.1)"),
        ("gpt-6-astra", "Astra (6 flagship)"),
        ("gpt-6-sol", "Sol (6)"),
        ("gpt-6-luna", "Luna (6 light)"),
        ("gpt-5.6-sol", "Sol (5.6)"),
        ("gpt-5.6-terra", "Terra (5.6)"),
        ("gpt-5.6-luna", "Luna (5.6)"),
    ],
    "agy": [
        ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
        ("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"),
        ("gemini-4-neon-medium", "Gemini 4 Neon (Medium)"),
        ("gemini-4-neon-low", "Gemini 4 Neon (Low)"),
        ("gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"),
        ("gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
        ("gemini-4-carbon-low", "Gemini 4 Carbon (Low)"),
        ("gemini-helium-high", "Gemini Helium (High)"),
        ("gemini-helium-xhigh", "Gemini Helium (XHigh)"),
        ("gemini-helium-medium", "Gemini Helium (Medium)"),
        ("gemini-helium-low", "Gemini Helium (Low)"),
        ("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"),
        ("gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"),
        ("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"),
        ("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"),
        ("gemini-pro-orchestrator-neon", "Orchestrator (Neon)"),
        ("gemini-pro-orchestrator", "Orchestrator (Carbon)"),
        ("claude-opus-5-5-low", "Claude Opus 5.5 (Low)"),
        ("claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"),
        ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ("claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"),
        ("claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"),
        ("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
    ],
    "omp": [
        ("openai-codex/gpt-5.6-luna", "Luna (5.6)"),
        ("openai-codex/gpt-5.6-sol", "Sol (5.6)"),
        ("openai-codex/gpt-5.6-terra", "Terra (5.6)"),
        ("openai-codex/gpt-6-astra", "Astra (6 flagship)"),
        ("openai-codex/gpt-6-luna", "Luna (6 light)"),
        ("openai-codex/gpt-6-sol", "Sol (6)"),
    ],
    "grok": [
        ("grok-4.7", "Grok 4.7"),
        ("grok-4.7-build-fast", "Grok 4.7 Fast"),
        ("grok-4.6", "Grok 4.6"),
        ("grok-4.5", "Grok 4.5"),
    ],
}

# Rows a new workspace has no use for: resuming needs a session that does not
# exist yet, "Custom..." prompts for a command, and "shell" skips the launcher.
LAUNCHER_ONLY_TARGETS = {
    "claude-resume",
    "codex-resume",
    "claude-codex-resume",
    "grok-resume",
    "agy-resume",
    "custom",
    "shell",
    "aider",
    # External apps do not create a pane; the GUI supports agents/webviews only.
    "app-grokbot",
    # Dropped from the dialog on 2026-09-18 (the open models are claude-codex
    # chips now), but kept as the launchers' own "claude-codex (Open Models)"
    # menu row and MYCMUX_LAUNCH_TARGET value for the FCC-only profile.
    "claude-codex-open",
}

# Launcher-only rows that still carry a model / effort menu in both launchers.
LAUNCHER_ONLY_SPEC_TARGETS = {"claude-codex-open"}

# Aliases the launchers keep for older callers; the catalog names one of each.
TARGET_ALIASES = {
    "fcc": "claude-codex-open",
    "fcc-claude": "claude-codex-open",
    "gemini": "agy",
    "antigravity": "agy",
    "chatgpt": "web-chatgpt",
    "gemini-web": "web-gemini",
    "grok-web": "web-grok",
    "claude-web": "web-claude",
    "claude-ai": "web-claude",
    "notebooklm": "web-notebooklm",
}


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def catalog_entries() -> list[dict[str, str]]:
    """Pulls target/label/kind/cli out of the AGENT_CATALOG literal."""
    source = read(CATALOG)
    body = source.split("export const AGENT_CATALOG", 1)[1]
    body = body.split("\n];", 1)[0]
    entries: list[dict[str, str]] = []
    for block in re.findall(r"\{(.*?)\}", body, re.S):
        fields = dict(re.findall(r'(\w+):\s*"([^"]*)"', block))
        if "target" not in fields or "label" not in fields:
            continue
        # models / efforts point at a shared const rather than an inline list.
        for field in ("models", "efforts"):
            reference = re.search(rf"{field}:\s*([A-Z_]+)", block)
            if reference:
                fields[f"{field}_ref"] = reference.group(1)
        entries.append(fields)
    assert entries, "AGENT_CATALOG entries could not be parsed"
    return entries


@lru_cache(maxsize=1)
def catalog_model_pairs() -> dict[str, list[tuple[str, str]]]:
    pairs = {
        name: re.findall(r'\{ value: "([^"]*)", label: "([^"]*)" \}', block)
        for name, block in re.findall(
            r"const (\w+): readonly ModelChoice\[\] = \[(.*?)\n\];", read(CATALOG), re.S
        )
    }
    launch_catalog = json.loads(read(CATALOG.with_name("claudeLaunchCatalog.json")))
    pairs["CLAUDE_MODELS"] = [(row["value"], row["label"]) for row in launch_catalog["subagentModels"]]
    for tool in launch_catalog["tools"]:
        pairs[f"{tool['id'].upper()}_MODELS"] = [(row["value"], row["label"]) for row in tool["models"]]
    return pairs


@lru_cache(maxsize=1)
def catalog_choice_lists() -> dict[str, tuple[str, ...]]:
    """The shared model / effort consts, as the values they put on a command line."""
    source = read(CATALOG)
    lists: dict[str, tuple[str, ...]] = {"NO_CHOICES": (), "NO_EFFORTS": ()}
    for name, choices in catalog_model_pairs().items():
        lists[name] = tuple(value for value, _ in choices)
    for name, block in re.findall(r"const (\w+) = \[(.*?)\] as const;", source, re.S):
        lists[name] = tuple(re.findall(r'"([^"]+)"', block))
    for tool in json.loads(read(CATALOG.with_name("claudeLaunchCatalog.json")))["tools"]:
        lists[f"{tool['id'].upper()}_EFFORTS"] = tuple(tool["efforts"])
    assert len(lists) > 4, f"AGENT_CATALOG choice lists parsed thin: {sorted(lists)}"
    return lists


def catalog_choices_by_target() -> dict[str, dict[str, tuple[str, ...]]]:
    lists = catalog_choice_lists()
    out: dict[str, dict[str, tuple[str, ...]]] = {}
    for entry in catalog_entries():
        if entry.get("kind") != "agent":
            continue
        out[entry["target"]] = {
            "models": lists[entry["models_ref"]],
            "labels": tuple(label for _, label in catalog_model_pairs().get(entry["models_ref"], [])),
            "efforts": lists[entry["efforts_ref"]],
        }
    assert out, "no agent rows carried model/effort lists"
    return out


def test_claude_launch_profile_generation_is_owned_by_rust() -> None:
    for path in (LAUNCHER_SH, LAUNCHER_PS1):
        source = read(path)
        assert "settings.json" in source and "prompt.txt" in source
        assert "Collaboration for this session" not in source
    assert "Collaboration for this session" in read(ROOT / "src-tauri/src/claude_launch.rs")


def powershell_launch_targets() -> set[str]:
    match = re.search(r"\$LaunchTargets\s*=\s*@\{(?P<body>.*?)\n\}", read(LAUNCHER_PS1), re.S)
    assert match is not None, "launcher.ps1 $LaunchTargets table is missing"
    keys = set(re.findall(r'"([^"]+)"\s*=\s*\$Options', match.group("body")))
    assert keys, "launcher.ps1 $LaunchTargets table parsed empty"
    return keys


def powershell_menu_labels() -> list[str]:
    labels = re.findall(r'New-MycmuxOption\s+"([^"]+)"', read(LAUNCHER_PS1))
    assert labels, "launcher.ps1 menu labels parsed empty"
    return labels


def shell_launch_targets() -> set[str]:
    source = read(LAUNCHER_SH)
    match = re.search(
        r'if \[ -n "\$MYCMUX_LAUNCH_TARGET" \]; then.*?case "\$MYCMUX_LAUNCH_TARGET" in'
        r"(?P<body>.*?)\n  esac",
        source,
        re.S,
    )
    assert match is not None, "launcher.sh MYCMUX_LAUNCH_TARGET case is missing"
    targets: set[str] = set()
    for line in match.group("body").splitlines():
        pattern = re.match(r"\s{4}([A-Za-z0-9|_-]+)\)\s*$", line)
        if pattern:
            targets.update(pattern.group(1).split("|"))
    assert targets, "launcher.sh MYCMUX_LAUNCH_TARGET case parsed empty"
    return targets


def canonical(target: str) -> str:
    return TARGET_ALIASES.get(target, target)


def test_every_catalog_target_is_dispatchable_by_both_launchers() -> None:
    ps1_targets = powershell_launch_targets()
    sh_targets = shell_launch_targets()
    for entry in catalog_entries():
        target = entry["target"]
        assert target in ps1_targets, f"launcher.ps1 cannot dispatch {target}"
        assert target in sh_targets, f"launcher.sh cannot dispatch {target}"


def test_every_launcher_target_is_offered_by_the_catalog() -> None:
    """The reverse direction: a launcher row the dialog never shows."""
    known = {entry["target"] for entry in catalog_entries()}
    for target in powershell_launch_targets() | shell_launch_targets():
        # An alias of a launcher-only row is launcher-only too (fcc ->
        # claude-codex-open), so resolve before deciding to skip.
        if target in LAUNCHER_ONLY_TARGETS or canonical(target) in LAUNCHER_ONLY_TARGETS:
            continue
        assert canonical(target) in known, (
            f"{target} can be launched but is missing from AGENT_CATALOG"
        )


def test_catalog_labels_match_the_launcher_menu() -> None:
    labels = set(powershell_menu_labels())
    for entry in catalog_entries():
        assert entry["label"] in labels, (
            f'catalog label "{entry["label"]}" is not a launcher menu row'
        )


def test_omp_uses_the_installer_path_only_in_windows_git_bash() -> None:
    sh = read(LAUNCHER_SH)
    assert 'cmd="$__MYCMUX_OMP_COMMAND --allow-home"' in sh
    assert '"$__MYCMUX_OMP_COMMAND --allow-home"' in sh
    ps1 = read(LAUNCHER_PS1)
    assert 'New-MycmuxOption "Oh My Pi" @("$env:LOCALAPPDATA\\omp\\omp.exe", "--allow-home") $null "omp"' in ps1

    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    header = read(LAUNCHER_SH).split("\n__mycmux_is_windows_shell()", 1)[0]
    for fake_uname, msystem, expected in (
        ("MINGW64_NT", "MINGW64", "/c/Users/me/AppData/Local/omp/omp.exe"),
        ("Darwin", "", "omp"),
        ("Linux", "", "omp"),
    ):
        # Git Bash assigns MSYSTEM during startup, including when the child
        # environment passed an empty value. Set the simulated OS afterwards.
        script = f'MSYSTEM={shlex.quote(msystem)}\nuname() {{ printf "%s" "{fake_uname}"; }}\n{header}\nprintf "%s\\n" "$__MYCMUX_OMP_COMMAND"\n'
        result = subprocess.run(
            [bash, "-s"], input=script, capture_output=True, text=True, encoding="utf-8",
            env={"PATH": os.environ.get("PATH", ""), "HOME": "/c/Users/me", "MSYSTEM": msystem},
            timeout=30,
        )
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == expected


def test_every_catalog_cli_has_a_translation_arm_in_both_launchers() -> None:
    """A new agent without an arm would silently ignore its model and effort."""
    ps1 = read(LAUNCHER_PS1)
    ps1_arm = ps1.split("function Add-MycmuxLaunchSpecToCommandArray", 1)[1].split("\nfunction ", 1)[0]
    sh_arm = read(LAUNCHER_SH).split("__add_launch_spec_to_cmd() {", 1)[1].split("\n}", 1)[0]

    for entry in catalog_entries():
        cli = entry.get("cli")
        if not cli:
            continue
        assert f'"{cli}"' in ps1_arm, f"launcher.ps1 has no model/effort arm for {cli}"
        assert re.search(rf"(^|\||\s){re.escape(cli)}(\||\))", sh_arm, re.M), (
            f"launcher.sh has no model/effort arm for {cli}"
        )


def test_both_launchers_read_the_launch_spec_environment() -> None:
    for path in (LAUNCHER_PS1, LAUNCHER_SH):
        source = read(path)
        for key in ("MYCMUX_LAUNCH_MODEL", "MYCMUX_LAUNCH_EFFORT"):
            assert key in source, f"{path.name} never reads {key}"


# --- The launcher's own model / effort menu -----------------------------------


@lru_cache(maxsize=1)
def powershell_spec_catalog() -> dict[str, dict[str, list[str]]]:
    """Evaluates only the catalog assignments out of launcher.ps1.

    Reading them with a regex would mean re-implementing PowerShell's array
    syntax; running the file itself would open the menu.
    """
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell is not available")
    harness = r"""
$src = Get-Content -LiteralPath $env:MYCMUX_LAUNCHER_PS1 -Raw -Encoding utf8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$functions = @("New-MycmuxModelChoice", "Get-MycmuxLaunchSpecValue")
$fn = $ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $functions -contains $n.Name
}, $true)
if ($fn.Count -ne $functions.Count) { throw "model choice or validator function not found" }
foreach ($f in $fn) { Invoke-Expression $f.Extent.Text }
$want = @(
  "ClaudeModels","CodexModels","AgyModels","GrokModels","OmpModels","CursorModels",
  "ClaudeEfforts","CodexEfforts","AgyEfforts","GrokEfforts","OmpEfforts","LaunchSpecCatalog"
)
foreach ($a in $ast.FindAll({
  param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst]
}, $true)) {
  $name = $a.Left.VariablePath.UserPath
  if ($want -contains $name) { Invoke-Expression $a.Extent.Text }
}
$out = @{}
foreach ($key in $LaunchSpecCatalog.Keys) {
  foreach ($choice in $LaunchSpecCatalog[$key].Models) {
    if ((Get-MycmuxLaunchSpecValue $choice.Value) -cne $choice.Value) {
      throw "launcher.ps1 rejects a catalog model: $($choice.Value)"
    }
  }
  $out[$key] = @{
    models = @($LaunchSpecCatalog[$key].Models | ForEach-Object { $_.Value })
    labels = @($LaunchSpecCatalog[$key].Models | ForEach-Object { $_.Label })
    efforts = @($LaunchSpecCatalog[$key].Efforts)
  }
}
$out | ConvertTo-Json -Depth 5 -Compress
"""
    result = subprocess.run(
        [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", harness],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
        env={
            "MYCMUX_LAUNCHER_PS1": str(LAUNCHER_PS1),
            "PATH": os.environ.get("PATH", ""),
            "SystemRoot": os.environ.get("SystemRoot", ""),
        },
    )
    assert result.returncode == 0, f"powershell failed: {result.stderr}"
    return json.loads(result.stdout)


@lru_cache(maxsize=1)
def shell_spec_catalog() -> dict[str, dict[str, list[str]]]:
    """Runs launcher.sh's own lookup functions rather than reading their case arms."""
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    functions = extract_named_sh_functions(["__spec_models_for", "__spec_efforts_for", "__launch_spec_value"])
    targets = sorted(set(catalog_choices_by_target()) | LAUNCHER_ONLY_SPEC_TARGETS)
    script = [functions]
    for target in targets:
        script.append(
            f'echo "== {target} models"\n'
            "while IFS='|' read -r label value; do\n"
            '  if [ "$(__launch_spec_value "$value")" != "$value" ]; then\n'
            '    printf "launcher.sh rejects a catalog model: %s\\n" "$value" >&2; exit 1\n'
            "  fi\n"
            "  printf '%s|%s\\n' \"$label\" \"$value\"\n"
            f"done < <(__spec_models_for {shlex.quote(target)})\n"
            f'echo "== {target} efforts"\n'
            f"__spec_efforts_for {shlex.quote(target)}\n"
        )
    result = subprocess.run(
        [bash, "-s"], input="\n".join(script), capture_output=True, text=True, encoding="utf-8", timeout=60
    )
    assert result.returncode == 0, f"bash failed: {result.stderr}"

    out: dict[str, dict[str, list[str]]] = {t: {"models": [], "labels": [], "efforts": []} for t in targets}
    current: list[str] | None = None
    labels: list[str] | None = None
    for line in result.stdout.splitlines():
        header = re.match(r"== (\S+) (models|efforts)$", line)
        if header:
            current = out[header.group(1)][header.group(2)]
            labels = out[header.group(1)]["labels"] if header.group(2) == "models" else None
            continue
        if current is None or not line.strip():
            continue
        # Model rows are "label|value"; effort rows are the value itself.
        current.append(line.split("|", 1)[1] if "|" in line else line)
        if labels is not None and "|" in line:
            labels.append(line.split("|", 1)[0])
    return out


def extract_named_sh_functions(names: list[str]) -> str:
    source = read(LAUNCHER_SH)
    chunks = []
    for name in names:
        match = re.search(rf"^{re.escape(name)}\(\) \{{.*?^\}}", source, re.S | re.M)
        assert match is not None, f"launcher.sh {name} not found"
        chunks.append(match.group(0))
    return "\n\n".join(chunks)


def assert_fixed_model_labels_have_no_selection_state(labels: list[str] | tuple[str, ...]) -> None:
    for label in labels:
        assert re.search(r"\((?:current|default)\)", label, re.I) is None, label


def assert_spec_catalog_matches_gui(name: str, catalog: dict[str, dict[str, list[str]]]) -> None:
    expected = catalog_choices_by_target()
    assert sorted(set(catalog) - LAUNCHER_ONLY_TARGETS) == sorted(expected), (
        f"{name} covers a different set of targets"
    )
    for choices in catalog.values():
        assert_fixed_model_labels_have_no_selection_state(choices["labels"])
    for target, choices in expected.items():
        assert_fixed_model_labels_have_no_selection_state(choices["labels"])
        for field in ("models", "labels", "efforts"):
            assert catalog[target][field] == list(choices[field]), (
                f"{name} {target} {field} differs from AGENT_CATALOG"
            )


def test_fixed_model_ids_pass_both_shell_value_rules() -> None:
    powershell = read(LAUNCHER_PS1)
    bash_source = read(LAUNCHER_SH)
    reserved = {"__default__", "__type__"} | set(
        re.findall(r"\b__[a-z][a-z0-9_]*__\b", powershell + "\n" + bash_source, re.I)
    )
    powershell_rule = re.search(r"\$trimmed -cnotmatch '([^']+)'", powershell)
    assert powershell_rule is not None, "PowerShell launch value rule not found"

    # Read the fixed PowerShell rows even on machines that only have Bash.
    powershell_ids = []
    for row in re.findall(r"^[ \t]*New-MycmuxModelChoice[ \t]+(.+)$", powershell, re.M):
        fields = re.fullmatch(r'"[^"]*"[ \t]+"([^"]*)"[ \t]*', row)
        assert fields is not None, f"expected a literal PowerShell catalog row: {row}"
        powershell_ids.append(fields[1])

    ids_by_source = {
        "agentCatalog.ts": [value for choices in catalog_model_pairs().values() for value, _ in choices],
        "launcher.sh": [value for choices in shell_spec_catalog().values() for value in choices["models"]],
        "launcher.ps1": powershell_ids,
    }
    for source, ids in ids_by_source.items():
        assert ids, source
        for value in ids:
            assert value, f"{source} contains an empty model ID"
            assert value not in reserved, (source, value)
            assert re.fullmatch(powershell_rule[1], value), (source, value)

    validator = extract_named_sh_functions(["__launch_spec_value"])
    script = validator + """
for value; do
  if [ "$(__launch_spec_value "$value")" != "$value" ]; then
    printf 'launcher.sh rejects a catalog model: %s\n' "$value" >&2
    exit 1
  fi
done
"""
    bash = shutil.which("bash")
    assert bash is not None  # shell_spec_catalog already needed Bash.
    ids = dict.fromkeys(value for values in ids_by_source.values() for value in values)
    result = subprocess.run(
        [bash, "-c", script, "catalog-ids", *ids], capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    assert result.returncode == 0, result.stderr


def test_the_bash_menu_matches_the_dialog() -> None:
    assert_spec_catalog_matches_gui("launcher.sh", shell_spec_catalog())


def test_the_powershell_menu_matches_the_dialog() -> None:
    assert_spec_catalog_matches_gui("launcher.ps1", powershell_spec_catalog())


def test_the_menu_offers_the_same_models_and_efforts_as_the_dialog() -> None:
    ps1 = powershell_spec_catalog()
    sh = shell_spec_catalog()
    # This also pins the launcher-only rows, which have no GUI counterpart.
    assert ps1 == sh


@pytest.mark.parametrize("target,expected", REFRESHED_MODELS.items())
def test_refreshed_cli_model_ids_labels_and_order(target: str, expected: list[tuple[str, str]]) -> None:
    reference = next(entry["models_ref"] for entry in catalog_entries() if entry["target"] == target)
    assert catalog_model_pairs()[reference] == expected


@pytest.mark.parametrize("target,expected", [
    ("grok", ["low", "medium", "high", "xhigh"]),
    ("agy", ["low", "medium", "high", "xhigh", "max"]),
])
def test_refreshed_cli_effort_steps(target: str, expected: list[str]) -> None:
    assert list(catalog_choices_by_target()[target]["efforts"]) == expected


def test_cursor_retains_the_base_candidates_and_effort_exceptions() -> None:
    rows = catalog_choices_by_target()["cursor"]["models"]
    ids = set(rows)
    assert 0 < len(rows) <= 25
    assert len(ids) == len(rows), "the Cursor catalog contains duplicate IDs"
    assert {
        "composer-2.5",
        "grok-4.7-low", "grok-4.7-medium", "grok-4.7-high", "grok-4.7-xhigh",
        "claude-opus-5-5-high", "claude-opus-5-5-max", "claude-sonnet-5-5-high",
        "gpt-5.6-sol-high", "gpt-5.6-sol-xhigh", "gemini-3.1-pro",
    } <= ids
    for family, steps in {
        "grok-4.7": {"low", "medium", "high", "xhigh"},
        "gpt-5.6-sol": {"high", "xhigh"},
        "gpt-5.6-luna": {"high"},
    }.items():
        assert {value for value in ids if value == family or value.startswith(f"{family}-")} == {
            f"{family}-{step}" for step in steps
        }


def test_fixed_effort_ids_show_the_effort_in_their_labels() -> None:
    effort_suffixes = {"low", "medium", "high", "xhigh", "max", "ultra"}
    label_effort = re.compile(r"\b(extra high|xhigh|low|medium|high|max|ultra)\b")
    for choices in catalog_model_pairs().values():
        for value, label in choices:
            suffix = value.rsplit("-", 1)[-1]
            if suffix in effort_suffixes:
                displayed = ["xhigh" if step == "extra high" else step for step in label_effort.findall(label.lower())]
                assert displayed == [suffix], (value, label)


def test_the_spec_menu_is_reachable_without_changing_the_existing_keys() -> None:
    """Enter and the number keys must still launch at the CLI's own default."""
    ps1 = read(LAUNCHER_PS1)
    sh = read(LAUNCHER_SH)

    # Right / m is the new door, in both launchers.
    assert "[ConsoleKey]::RightArrow -or $key.Key -eq [ConsoleKey]::M" in ps1
    assert "'[C'|'OC') __MENU_EVENT=right" in sh
    assert "m|M) __MENU_EVENT=right" in sh

    # Enter and digits keep their old arms.
    assert "if ($key.Key -eq [ConsoleKey]::Enter) {\n    break\n  }" in ps1
    assert "enter)\n        __try_selected_menu_command" in sh

    # Every list starts on the default, so backing out costs nothing.
    assert '"(default)"' in ps1
    assert '__SPEC_LABELS=("(default)")' in sh

    # And the main menu says the door is there.
    assert "-> model" in ps1
    assert "->/m: model" in sh


# --- Behavioural parity ------------------------------------------------------
# Identical input, identical command line. Static reading cannot catch a flag
# spelled `--reasoning_effort` on one side and `--reasoning-effort` on the other.

CLAUDE_CMD = "claude --allow-dangerously-skip-permissions"

# (id, command, model, effort)
PARITY_CASES = [
    ("claude", CLAUDE_CMD, "opus", "high"),
    ("codex", "codex --no-alt-screen", "gpt-5.6-terra", "xhigh"),
    ("codex-terra-61", "codex --no-alt-screen", "gpt-6.1-terra", "max"),
    ("codex-resume-terra-61", "codex resume --no-alt-screen --last", "gpt-6.1-terra", "max"),
    ("claude-codex-terra-61", "claude-codex --backend gpt", "gpt-6.1-terra", "max"),
    ("codex-positional", "codex resume --no-alt-screen --last", "gpt-5.6-sol", "max"),
    ("grok", "grok --no-alt-screen --permission-mode auto", "grok-4.7", "high"),
    ("agy-default-model", "agy", "", "high"),
    ("agy-custom-model", "agy", "custom-agy-model", "high"),
    ("cursor", "cursor-agent", "composer-2.5", "high"),
    ("cursor-cmd", "C:/Tools/cursor-agent.cmd", "grok-4.7-high", "max"),
    ("cursor-default", "cursor-agent", "", ""),
    ("omp", "omp --allow-home", "openai-codex/gpt-6-sol", "xhigh"),
    ("omp-astra-max", "omp --allow-home", "openai-codex/gpt-6-astra", "max"),
    ("omp-exe", "C:/Users/me/AppData/Local/omp/omp.exe --allow-home", "openai-codex/gpt-6-sol", "xhigh"),
    ("omp-default", "omp --allow-home", "", ""),
    ("claude-codex", "claude-codex --backend gpt", "gpt-5.6-sol", "max"),
    # An OpenRouter model reaches claude-codex only in the gateway spelling,
    # slashes and all (a bare "grok-4.3" is routed to codex and refused).
    ("claude-codex-gateway", "claude-codex --backend gpt", "anthropic/gateway/fcc/open_router/x-ai/grok-4.3", "max"),
    # No spec, an unknown executable, and values that must be refused because
    # they could be read as a flag or as shell syntax.
    ("no-spec", CLAUDE_CMD, "", ""),
    ("unknown-cli", "aider", "opus", "high"),
    ("reject-flag", CLAUDE_CMD, "--evil-flag", "high"),
    ("reject-semicolon", CLAUDE_CMD, "a; echo pwned", "high"),
    ("reject-substitution", CLAUDE_CMD, "$(echo sub)", "high"),
    ("reject-leading-slash", CLAUDE_CMD, "/etc/passwd", "high"),
    ("reject-too-long", CLAUDE_CMD, "a" * 129, "high"),
    # The Kelvin sign folds to "K" under a case-insensitive match.
    ("reject-kelvin", CLAUDE_CMD, "\u212aimi", "high"),
    ("accept-128", CLAUDE_CMD, "a" * 128, "high"),
    # Surrounding whitespace is trimmed, not treated as a bad value.
    ("trim", CLAUDE_CMD, "  opus  ", " high "),
    # Whitespace only is the same as saying nothing.
    ("blank", CLAUDE_CMD, "   ", ""),
]

PARITY_CASES.extend((model, "agy", model, "high") for model, _ in REFRESHED_MODELS["agy"])

CASE_IDS = [case[0] for case in PARITY_CASES]


def extract_sh_functions() -> str:
    source = read(LAUNCHER_SH)
    start = source.index("__launch_spec_value() {")
    end = source.index("__read_launch_spec_from_env\n", start)
    return source[start:end]


@lru_cache(maxsize=1)
def run_shell_translation() -> tuple[str, ...]:
    """Drives the real path: values arrive in the environment, get validated,
    and the environment is cleared before the command is assembled."""
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    script = [extract_sh_functions()]
    for _case_id, command, model, effort in PARITY_CASES:
        script.append(
            f"export MYCMUX_LAUNCH_MODEL={shlex.quote(model)}\n"
            f"export MYCMUX_LAUNCH_EFFORT={shlex.quote(effort)}\n"
            "__read_launch_spec_from_env\n"
            f"__add_launch_spec_to_cmd {shlex.quote(command)}\n"
            'printf "\\n"\n'
            # Reading must consume them, or a later launch would inherit the
            # first pick.
            'if [ -n "${MYCMUX_LAUNCH_MODEL:-}${MYCMUX_LAUNCH_EFFORT:-}" ]; then\n'
            '  echo "LEAKED" >&2; exit 3\n'
            "fi\n"
        )
    result = subprocess.run(
        [bash, "-s"],
        input="\n".join(script),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert result.returncode == 0, f"bash failed: {result.stderr}"
    return tuple(line for line in result.stdout.splitlines() if line.strip())


def shell_translation_by_id() -> dict[str, str]:
    lines = run_shell_translation()
    assert len(lines) == len(PARITY_CASES), f"expected one line per case, got {lines}"
    return dict(zip(CASE_IDS, lines))


PS_HARNESS = r"""
# -Encoding utf8 is required: PS 5.1 reads as ANSI by default and would mangle
# any non-ASCII in the launcher before the parser ever sees it.
$src = Get-Content -LiteralPath $env:MYCMUX_LAUNCHER_PS1 -Raw -Encoding utf8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @(
  "Get-MycmuxCommandLeaf",
  "Get-MycmuxLaunchSpecValue",
  "Read-MycmuxLaunchSpecFromEnv",
  "Add-MycmuxLaunchSpecToCommandArray"
)
$fns = $ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $n.Name
}, $true)
if ($fns.Count -ne $want.Count) { throw "expected $($want.Count) functions, found $($fns.Count)" }
foreach ($f in $fns) { Invoke-Expression $f.Extent.Text }
$script:MycmuxLaunchModel = ""
$script:MycmuxLaunchEffort = ""
$cases = ConvertFrom-Json $env:MYCMUX_PARITY_CASES
foreach ($case in $cases) {
  $env:MYCMUX_LAUNCH_MODEL = $case[2]
  $env:MYCMUX_LAUNCH_EFFORT = $case[3]
  Read-MycmuxLaunchSpecFromEnv
  if ($env:MYCMUX_LAUNCH_MODEL -or $env:MYCMUX_LAUNCH_EFFORT) { throw "launch spec leaked" }
  $out = Add-MycmuxLaunchSpecToCommandArray ($case[1] -split " ")
  Write-Output ($out -join " ")
}
"""


def run_powershell_translation() -> list[str]:
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell is not available")
    result = subprocess.run(
        [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_HARNESS],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
        env={
            "MYCMUX_LAUNCHER_PS1": str(LAUNCHER_PS1),
            "MYCMUX_PARITY_CASES": json.dumps([list(case) for case in PARITY_CASES]),
            "PATH": os.environ.get("PATH", ""),
            "SystemRoot": os.environ.get("SystemRoot", ""),
        },
    )
    assert result.returncode == 0, f"powershell failed: {result.stderr}"
    return [line for line in result.stdout.splitlines() if line.strip()]


def test_the_two_launchers_translate_a_launch_spec_identically() -> None:
    sh_lines = list(run_shell_translation())
    ps_lines = run_powershell_translation()
    assert len(sh_lines) == len(PARITY_CASES), sh_lines
    assert sh_lines == ps_lines, (
        "launcher.sh and launcher.ps1 disagree:\n"
        + "\n".join(
            f"  {case_id}\n    sh: {s}\n    ps: {p}"
            for case_id, s, p in zip(CASE_IDS, sh_lines, ps_lines)
            if s != p
        )
    )


def test_a_launch_spec_translates_to_the_flags_each_cli_documents() -> None:
    """Pins the actual flags, so parity alone cannot make both sides wrong."""
    by_id = shell_translation_by_id()

    assert by_id["claude"].startswith("claude --model opus --effort high ")
    assert by_id["codex"] == (
        "codex --model gpt-5.6-terra -c model_reasoning_effort=xhigh --no-alt-screen"
    )
    # A positional argument must survive: flags go after the executable, not at
    # the end where `codex resume <id>` would lose its id.
    assert by_id["codex-positional"].endswith("resume --no-alt-screen --last")
    assert "--reasoning-effort high" in by_id["grok"]
    assert by_id["agy-default-model"] == "agy --effort high"
    assert by_id["agy-custom-model"] == "agy --model custom-agy-model --effort high"
    for model, _ in REFRESHED_MODELS["agy"]:
        assert by_id[model] == f"agy --model {model} --effort high"
    assert by_id["omp"] == "omp --model openai-codex/gpt-6-sol --thinking xhigh --allow-home"
    assert by_id["omp-astra-max"] == "omp --model openai-codex/gpt-6-astra --thinking max --allow-home"
    assert by_id["omp-exe"] == "C:/Users/me/AppData/Local/omp/omp.exe --model openai-codex/gpt-6-sol --thinking xhigh --allow-home"
    assert by_id["omp-default"] == "omp --allow-home"
    assert by_id["cursor"] == "cursor-agent --model composer-2.5"
    assert by_id["cursor-cmd"] == "C:/Tools/cursor-agent.cmd --model grok-4.7-high"
    assert by_id["cursor-default"] == "cursor-agent"
    assert by_id["claude-codex"].startswith("claude-codex --model gpt-5.6-sol --effort max ")
    assert by_id["accept-128"].startswith(f"claude --model {'a' * 128} --effort high ")
    assert by_id["claude-codex-gateway"].startswith(
        "claude-codex --model anthropic/gateway/fcc/open_router/x-ai/grok-4.3 --effort max "
    )
    # No spec: untouched. Unknown executable: untouched rather than handed flags
    # it may reject.
    assert by_id["no-spec"] == CLAUDE_CMD
    assert by_id["unknown-cli"] == "aider"
    # Whitespace is trimmed off a good value, and is nothing on its own.
    assert by_id["trim"].startswith("claude --model opus --effort high ")
    assert by_id["blank"] == CLAUDE_CMD


@pytest.mark.parametrize(
    "case_id",
    [
        "reject-flag",
        "reject-semicolon",
        "reject-substitution",
        "reject-leading-slash",
        "reject-too-long",
        "reject-kelvin",
    ],
)
def test_a_model_that_could_be_read_as_a_flag_is_dropped(case_id: str) -> None:
    rejected = next(case[2] for case in PARITY_CASES if case[0] == case_id)
    line = shell_translation_by_id()[case_id]
    assert "--model" not in line, f"a rejected model still produced a flag: {line}"
    assert rejected not in line, f"rejected model leaked into the command: {line}"
    # The effort next to it is well-formed and must still apply.
    assert "--effort high" in line


# --- The model menu, driven ---------------------------------------------------
# Both launchers get the same scripted keystrokes and must record the same
# choice. Reading the two implementations side by side would not catch a row
# that is off by one on one side, which is exactly what a menu gets wrong.

# (id, target, POSIX key bytes, PowerShell key names, typed lines, expected)
# Codex: default, Astra 6.3, Sol 6.2, Astra 6.2, Terra 6.1, Sol 6.1, Astra 6,
# Sol 6, Luna 6, Sol 5.6, Terra 5.6, Luna 5.6, type-in (shortcut 0).
# Efforts: 1 default, 2 low, 3 medium, 4 high, 5 xhigh, 6 max, 7 ultra,
# 8 persistent on Astra 6.3 only (Luna has no ultra; its type-in row is 7).
MENU_CASES = [
    ("omp-sol-xhigh", "omp", "75", ["7", "5"], [], "openai-codex/gpt-6-sol|xhigh"),
    ("omp-terra-56", "omp", "46", ["4", "6"], [], "openai-codex/gpt-5.6-terra|max"),
    ("astra-63-ultra", "codex", "27", ["2", "7"], [], "gpt-6.3-astra|ultra"),
    ("astra-63-persistent", "codex", "28", ["2", "8"], [], "gpt-6.3-astra|persistent"),
    # Up twice skips type-in and selects the last offered effort.
    ("astra-63-cap", "codex", "2\\x1b[A\\x1b[A\\n", ["2", "up", "up", "enter"], [], "gpt-6.3-astra|persistent"),
    ("astra-62-cap", "codex", "4\\x1b[A\\x1b[A\\n", ["4", "up", "up", "enter"], [], "gpt-6.2-astra|ultra"),
    ("sol-62-ultra", "codex", "37", ["3", "7"], [], "gpt-6.2-sol|ultra"),
    ("astra-62-ultra", "codex", "47", ["4", "7"], [], "gpt-6.2-astra|ultra"),
    ("sol-61-max", "codex", "66", ["6", "6"], [], "gpt-6.1-sol|max"),
    ("terra-61-max", "codex", "56", ["5", "6"], [], "gpt-6.1-terra|max"),
    ("terra-61-claude-codex", "claude-codex", "56", ["5", "6"], [], "gpt-6.1-terra|max"),
    ("digits", "codex", "94", ["9", "4"], [], "gpt-6-luna|high"),
    (
        "arrows",
        "codex",
        "\\x1b[B" * 8 + "\\n\\x1b[B\\n",
        ["down"] * 8 + ["enter", "down", "enter"],
        [],
        "gpt-6-luna|low",
    ),
    ("astra-ultra", "codex", "77", ["7", "7"], [], "gpt-6-astra|ultra"),
    ("sol-ultra", "codex", "87", ["8", "7"], [], "gpt-6-sol|ultra"),
    ("luna-max", "codex", "96", ["9", "6"], [], "gpt-6-luna|max"),
    ("legacy-luna-max", "codex", "\\x1b[A\\x1b[A\\n6", ["up", "up", "enter", "6"], [], "gpt-5.6-luna|max"),
    ("terra-56-arrows", "codex", "\\x1b[A" * 3 + "\\n4", ["up"] * 3 + ["enter", "4"], [], "gpt-5.6-terra|high"),
    # Up from default selects type-in, then max: Luna's last effort.
    ("luna-cap", "codex", "9\\x1b[A\\x1b[A\\n", ["9", "up", "up", "enter"], [], "gpt-6-luna|max"),
    # Enter twice is the launch that happened before this menu existed.
    ("defaults", "claude", "\\n\\n", ["enter", "enter"], [], "|"),
    ("escape", "claude", "\\x1b", ["esc"], [], "CANCELLED"),
    ("typed", "codex", "0gpt-5.6-custom\\n1", ["0", "1"], ["gpt-5.6-custom"], "gpt-5.6-custom|"),
    ("typed-claude-codex", "claude-codex", "0gpt-6.1-terra\\n6", ["0", "6"], ["gpt-6.1-terra"], "gpt-6.1-terra|max"),
    ("typed-effort", "codex", "60high\\n", ["6", "0"], ["high"], "gpt-6.1-sol|high"),
    ("typed-arrows", "codex", "\\x1b[A\\ngpt-5.6-custom\\n1", ["up", "enter", "1"], ["gpt-5.6-custom"], "gpt-5.6-custom|"),
    # Grok: default, 4.7, 4.7 Fast, 4.6, 4.5, type-in (row 6; shortcut 0 also works).
    ("typed-grok", "grok", "6grok-4-fast\\n4", ["6", "4"], ["grok-4-fast"], "grok-4-fast|high"),
    ("grok-47-xhigh", "grok", "25", ["2", "5"], [], "grok-4.7|xhigh"),
    ("grok-fast-xhigh", "grok", "35", ["3", "5"], [], "grok-4.7-build-fast|xhigh"),
    ("grok-46-xhigh", "grok", "45", ["4", "5"], [], "grok-4.6|xhigh"),
    # Up twice skips type-in and selects the last offered effort: high for 4.5.
    ("grok-45-cap", "grok", "5\\x1b[A\\x1b[A\\n", ["5", "up", "up", "enter"], [], "grok-4.5|high"),
    ("typed-grok-45-cap", "grok", "0grok-4.5\\n\\x1b[A\\x1b[A\\n", ["0", "up", "up", "enter"], ["grok-4.5"], "grok-4.5|high"),
    ("grok-default-xhigh", "grok", "15", ["1", "5"], [], "|xhigh"),
    # An id that names its effort offers only the default on the effort screen.
    ("agy-neon-fixed", "agy", "21", ["2", "1"], [], "gemini-4-neon-high|"),
    ("agy-carbon-fixed", "agy", "61", ["6", "1"], [], "gemini-4-carbon-medium|"),
    ("agy-hydrogen-fixed", "agy", "\\x1b[B" * 13 + "\\n1", ["down"] * 13 + ["enter", "1"], [], "gemini-4-hydrogen-xhigh|"),
    ("agy-orchestrator-max", "agy", "\\x1b[B" * 16 + "\\n6", ["down"] * 16 + ["enter", "6"], [], "gemini-pro-orchestrator-neon|max"),
    ("agy-custom-typed", "agy", "0custom-agy-model\\n4", ["0", "4"], ["custom-agy-model"], "custom-agy-model|high"),
    ("cursor-default", "cursor", "\\n\\n", ["enter", "enter"], [], "|"),
    ("cursor-last-model", "cursor", "\\x1b[A\\x1b[A\\n\\n", ["up", "up", "enter", "enter"], [], "gemini-3.1-pro|"),
    ("agy-sonnet-fixed", "agy", "\\x1b[A\\x1b[A\\n1", ["up", "up", "enter", "1"], [], "claude-sonnet-5-5-high|"),
    (
        "typed-trim",
        "codex",
        "\\x1b[A\\n  gpt-5.6-luna  \\n1",
        ["up", "enter", "1"],
        ["  gpt-5.6-luna  "],
        "gpt-5.6-luna|",
    ),
    # Typing nothing takes the default rather than stranding the user there.
    ("typed-blank", "codex", "\\x1b[A\\n\\n1", ["up", "enter", "1"], [""], "|"),
    # A typed value that could pass as a flag is refused and the menu stays put,
    # so the scripted keys run out and it backs out instead of launching.
    ("typed-refused", "codex", "\\x1b[A\\n--evil\\n", ["up", "enter"], ["--evil"], "CANCELLED"),
    ("invalid-fixed-model", "cursor", "2\n", ["2", "enter"], [], "CANCELLED"),
    ("invalid-fixed-effort", "cursor", "12", ["1", "2"], [], "CANCELLED"),
    # Web and directory rows carry no target; the key does nothing.
    ("no-target", "", "\\n\\n", ["enter", "enter"], [], "CANCELLED"),
]

SPEC_MENU_SH_FUNCTIONS = [
    "__mycmux_read_key_with_timeout",
    "__open_menu_fd",
    "__read_menu_event",
    "__launch_spec_value",
    "__spec_models_for",
    "__spec_efforts_for",
    "__spec_has_target",
    "__spec_menu",
    "__launch_spec_menu",
]

# Only the two input primitives are swapped out; the menu logic under test is
# the shipped code, pulled straight out of launcher.ps1 by its AST.
PS_MENU_HARNESS = r"""
$ErrorActionPreference = "Stop"
$src = Get-Content -LiteralPath $env:MYCMUX_LAUNCHER_PS1 -Raw -Encoding utf8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)

$script:TestKeys = @(); $script:TestKeyIndex = 0
$script:TestLines = @(); $script:TestLineIndex = 0

function Get-MycmuxTestKey {
  if ($script:TestKeyIndex -ge $script:TestKeys.Count) {
    return [System.ConsoleKeyInfo]::new([char]27, [ConsoleKey]::Escape, $false, $false, $false)
  }
  $spec = $script:TestKeys[$script:TestKeyIndex]
  $script:TestKeyIndex++
  switch ($spec) {
    "down"  { return [System.ConsoleKeyInfo]::new([char]0, [ConsoleKey]::DownArrow, $false, $false, $false) }
    "up"    { return [System.ConsoleKeyInfo]::new([char]0, [ConsoleKey]::UpArrow, $false, $false, $false) }
    "enter" { return [System.ConsoleKeyInfo]::new([char]13, [ConsoleKey]::Enter, $false, $false, $false) }
    "esc"   { return [System.ConsoleKeyInfo]::new([char]27, [ConsoleKey]::Escape, $false, $false, $false) }
    default { return [System.ConsoleKeyInfo]::new([char]$spec, [ConsoleKey]::NoName, $false, $false, $false) }
  }
}

function Get-MycmuxTestLine {
  if ($script:TestLineIndex -ge $script:TestLines.Count) { return "" }
  $line = $script:TestLines[$script:TestLineIndex]
  $script:TestLineIndex++
  return $line
}

$wantFunctions = @(
  "New-MycmuxModelChoice", "Get-MycmuxCommandLeaf", "Get-MycmuxLaunchSpecValue",
  "Read-MycmuxTypedSpecValue", "Show-MycmuxSpecMenu", "Invoke-MycmuxLaunchSpecMenu"
)
$found = 0
foreach ($f in $ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $wantFunctions -contains $n.Name
}, $true)) {
  $text = $f.Extent.Text
  $text = $text -replace '\[Console\]::ReadKey\(\$true\)', '(Get-MycmuxTestKey)'
  $text = $text -replace 'Read-Host "  >"', '(Get-MycmuxTestLine)'
  $text = $text -replace 'Clear-Host', '$null = $null'
  $text = $text -replace 'Write-Host', 'Write-Verbose'
  $text = $text -replace 'Start-Sleep -Milliseconds 1200', '$null = $null'
  Invoke-Expression $text
  $found++
}
if ($found -ne $wantFunctions.Count) { throw "expected $($wantFunctions.Count) functions, ran $found" }

function Get-MycmuxClaudeCodexModelChoices { return @() }

$wantVars = @("ClaudeModels","CodexModels","AgyModels","GrokModels","OmpModels","CursorModels","ClaudeEfforts","CodexEfforts","CodexPersistentModels","AgyEfforts","GrokEfforts","OmpEfforts","LaunchSpecCatalog")
foreach ($a in $ast.FindAll({
  param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst]
}, $true)) {
  if ($wantVars -contains $a.Left.VariablePath.UserPath) { Invoke-Expression $a.Extent.Text }
}
$MYCMUX_SPEC_DEFAULT = "__default__"
$MYCMUX_SPEC_TYPE_IN = "__type__"

foreach ($case in (ConvertFrom-Json $env:MYCMUX_MENU_CASES)) {
  $script:TestKeys = @($case.keys); $script:TestKeyIndex = 0
  $script:TestLines = @($case.lines); $script:TestLineIndex = 0
  $script:MycmuxLaunchModel = ""; $script:MycmuxLaunchEffort = ""
  $option = [pscustomobject]@{ Label = "probe"; Target = $case.target }
  $usesFixture = $case.id -in @("invalid-fixed-model", "invalid-fixed-effort")
  if ($usesFixture) {
    $original = $LaunchSpecCatalog[$case.target]
    $LaunchSpecCatalog[$case.target] = if ($case.id -eq "invalid-fixed-model") {
      [pscustomobject]@{ Models = @(New-MycmuxModelChoice "probe" "-not-model"); Efforts = @() }
    } else {
      [pscustomobject]@{ Models = @(); Efforts = @("-not-effort") }
    }
  }
  if (Invoke-MycmuxLaunchSpecMenu $option) {
    Write-Output ("{0}|{1}" -f $script:MycmuxLaunchModel, $script:MycmuxLaunchEffort)
  } else {
    Write-Output "CANCELLED"
  }
  if ($usesFixture) { $LaunchSpecCatalog[$case.target] = $original }
}
"""


@lru_cache(maxsize=1)
def run_shell_menu() -> tuple[str, ...]:
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    functions = extract_named_sh_functions(SPEC_MENU_SH_FUNCTIONS)
    # A terminal is duplex; this fixture key file is read-only. Keep the
    # shipped key/menu logic, and direct only its drawing to stderr. Failed
    # writes to the read-only FD pollute process-substitution output on Bash 3.2.
    functions = functions.replace(">&$__CMUX_MENU_FD", ">&2")
    script = [functions, 'K="$(mktemp)"']
    fixed_row_fixtures = {
        "invalid-fixed-model": "__spec_models_for() { printf '%s\\n' 'probe|-not-model'; }",
        "invalid-fixed-effort": "__spec_efforts_for() { printf '%s\\n' '-not-effort'; }",
    }
    for case_id, target, keys, _ps_keys, _lines, _expected in MENU_CASES:
        fixture = fixed_row_fixtures.get(case_id)
        if fixture:
            script.extend(["(", fixture])
        script.append(
            "__MYCMUX_LAUNCH_MODEL=''; __MYCMUX_LAUNCH_EFFORT=''\n"
            f"printf '%b' {shlex.quote(keys)} > \"$K\"\n"
            'exec 9< "$K"\n'
            "__CMUX_MENU_FD=9\n"
            f"if __launch_spec_menu {shlex.quote(target)} probe 2>/dev/null; then\n"
            '  printf "__MYCMUX_TEST_RESULT__:%s|%s\\n" "$__MYCMUX_LAUNCH_MODEL" "$__MYCMUX_LAUNCH_EFFORT"\n'
            "else\n"
            '  printf "__MYCMUX_TEST_RESULT__:CANCELLED\\n"\n'
            "fi\n"
            "exec 9<&-\n"
        )
        if fixture:
            script.append(")")
    result = subprocess.run(
        [bash, "-s"],
        input="\n".join(script),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert result.returncode == 0, f"bash failed: {result.stderr}"
    # Bash 3.2 may also print the terminal drawing while the input FD is a
    # fixture file. Parse only marked decisions, and require one per case.
    prefix = "__MYCMUX_TEST_RESULT__:"
    decisions = tuple(line[len(prefix):] for line in result.stdout.splitlines() if line.startswith(prefix))
    assert len(decisions) == len(MENU_CASES), result.stdout
    return decisions


@lru_cache(maxsize=1)
def run_powershell_menu() -> tuple[str, ...]:
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell is not available")
    cases = [
        {"id": case_id, "target": target, "keys": ps_keys, "lines": lines}
        for case_id, target, _keys, ps_keys, lines, _expected in MENU_CASES
    ]
    result = subprocess.run(
        [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_MENU_HARNESS],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=180,
        env={
            "MYCMUX_LAUNCHER_PS1": str(LAUNCHER_PS1),
            "MYCMUX_MENU_CASES": json.dumps(cases),
            "PATH": os.environ.get("PATH", ""),
            "SystemRoot": os.environ.get("SystemRoot", ""),
        },
    )
    assert result.returncode == 0, f"powershell failed: {result.stderr}"
    return tuple(line for line in result.stdout.splitlines() if line.strip())


def test_the_two_launchers_run_their_model_menu_identically() -> None:
    sh_lines = list(run_shell_menu())
    ps_lines = list(run_powershell_menu())
    assert len(sh_lines) == len(MENU_CASES), sh_lines
    assert len(ps_lines) == len(MENU_CASES), ps_lines
    assert sh_lines == ps_lines, (
        "the two model menus disagree:\n"
        + "\n".join(
            f"  {case[0]}\n    sh: {s}\n    ps: {p}"
            for case, s, p in zip(MENU_CASES, sh_lines, ps_lines)
            if s != p
        )
    )


@pytest.mark.parametrize("index", range(len(MENU_CASES)))
def test_the_model_menu_records_what_was_picked(index: int) -> None:
    case_id, _target, keys, _ps_keys, _lines, expected = MENU_CASES[index]
    assert run_shell_menu()[index] == expected, f"{case_id} [{keys}] in launcher.sh"


# --- claude-codex's installed model table --------------------------------------
# The GUI chips (claude_codex_models.rs) and the Windows terminal menu
# (Get-MycmuxClaudeCodexModelChoices) both read ~/.claude-codex/config/models.json.
# One fixture and one expected list keep the two readers from drifting; the Rust
# side checks the same pair in its unit test.

CLAUDE_CODEX_FIXTURE_DIR = ROOT / "tests" / "fixtures" / "claude_codex_models"

PS_CLAUDE_CODEX_HARNESS = r"""
$ErrorActionPreference = "Stop"
$src = Get-Content -LiteralPath $env:MYCMUX_LAUNCHER_PS1 -Raw -Encoding utf8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @(
  "New-MycmuxModelChoice", "Get-MycmuxLaunchSpecValue", "Get-MycmuxJsonField",
  "Get-MycmuxCleanLabel", "Get-MycmuxClaudeCodexModelChoices"
)
$fns = $ast.FindAll({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $n.Name
}, $true)
if ($fns.Count -ne $want.Count) { throw "expected $($want.Count) functions, found $($fns.Count)" }
foreach ($f in $fns) { Invoke-Expression $f.Extent.Text }
$out = [ordered]@{
  fixture = @(Get-MycmuxClaudeCodexModelChoices $env:MYCMUX_FIXTURE | ForEach-Object { [ordered]@{ value = $_.Value; label = $_.Label } })
  shapes = @(Get-MycmuxClaudeCodexModelChoices $env:MYCMUX_SHAPES | ForEach-Object { [ordered]@{ value = $_.Value; label = $_.Label } })
  missing = @(Get-MycmuxClaudeCodexModelChoices (Join-Path $env:MYCMUX_EMPTY_HOME "nope.json")).Count
  broken = @(Get-MycmuxClaudeCodexModelChoices $env:MYCMUX_BROKEN).Count
  home = @(Get-MycmuxClaudeCodexModelChoices | ForEach-Object { $_.Value })
}
$out | ConvertTo-Json -Depth 5 -Compress
"""


def test_the_terminal_menu_reads_claude_codex_models_like_the_gui(tmp_path: Path) -> None:
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell is not available")
    fixture = CLAUDE_CODEX_FIXTURE_DIR / "models.json"
    expected = json.loads((CLAUDE_CODEX_FIXTURE_DIR / "expected.json").read_text(encoding="utf-8"))

    # CLAUDE_CODEX_HOME is honoured, the same base the claude-codex launcher uses.
    home = tmp_path / "home"
    (home / ".claude-codex" / "config").mkdir(parents=True)
    (home / ".claude-codex" / "config" / "models.json").write_bytes(
        b"\xef\xbb\xbf" + fixture.read_bytes()
    )
    broken = tmp_path / "broken.json"
    broken.write_text("{ not json", encoding="utf-8")

    result = subprocess.run(
        [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PS_CLAUDE_CODEX_HARNESS],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
        env={
            "MYCMUX_LAUNCHER_PS1": str(LAUNCHER_PS1),
            "MYCMUX_FIXTURE": str(fixture),
            "MYCMUX_SHAPES": str(CLAUDE_CODEX_FIXTURE_DIR / "shapes.json"),
            "MYCMUX_EMPTY_HOME": str(tmp_path),
            "MYCMUX_BROKEN": str(broken),
            "CLAUDE_CODEX_HOME": str(home),
            "PATH": os.environ.get("PATH", ""),
            "SystemRoot": os.environ.get("SystemRoot", ""),
        },
    )
    assert result.returncode == 0, f"powershell failed: {result.stderr}"
    out = json.loads(result.stdout)
    assert out["fixture"] == expected
    assert out["shapes"] == json.loads(
        (CLAUDE_CODEX_FIXTURE_DIR / "shapes_expected.json").read_text(encoding="utf-8")
    )
    assert out["missing"] == 0
    assert out["broken"] == 0
    assert out["home"] == [choice["value"] for choice in expected]


def test_the_claude_codex_fixture_values_pass_the_launch_spec_check() -> None:
    """Every expected chip must survive the check both launchers apply."""
    expected = json.loads((CLAUDE_CODEX_FIXTURE_DIR / "expected.json").read_text(encoding="utf-8"))
    by_id = shell_translation_by_id()
    assert by_id["claude-codex-gateway"].split()[2] in {choice["value"] for choice in expected}
    for choice in expected:
        assert re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,127}", choice["value"]), choice


def test_account_home_codex_start_failure_explains_the_reason_and_next_action() -> None:
    message = (
        "  Codex could not start for the account chosen for this tab "
        "(the codex command was not found or could not run). "
        "Nothing was started with another account. "
        "Fix the codex command, then reopen this tab."
    )
    ps1 = read(LAUNCHER_PS1)
    sh = read(LAUNCHER_SH)
    assert ps1.count(f"Write-Host '{message}'") == 1
    assert sh.count(f"printf '%s\\n' '{message}'") == 1
    for source in (ps1, sh):
        emitted_lines = re.findall(
            r"(?im)^\s*(?:Write-(?:Host|Warning|Error|Output)|printf|echo)\b[^\n]*",
            source,
        )
        assert not any("cli_account.error." in line for line in emitted_lines)
