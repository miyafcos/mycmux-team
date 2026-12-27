"""C3g (design 3.1 C3D-002): the conversation view opens no sign-in file.

The conversation's Codex app-server reports its own sign-in through account/read
without refreshing a token. Only history looks up an existing terminal home.
All agents in the conversation view must leave sign-in files to the CLI.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WIRE = ROOT / "src-tauri" / "src" / "agent_wire"

# The account list's readers of sign-in files and the names of those files, and a renamed import
# of the account module (which would hide the references below).
FORBIDDEN = [
    r"\bread_live_identity\b",
    r"\bCodexPaths\b",
    r"auth\.json",
    r"\.credentials\.json",
    r"oauth_creds",
    # Review F-09: Claude's account file (design 3.1 names it), the OS credential stores (Windows'
    # credential API, macOS's keychain command, the keyring crate).
    r"\.claude\.json",
    r"\bCredRead",
    r"Security::Credentials",
    r'Command::new\(\s*"security"',
    r"\bkeyring\b",
    # Review SA-07 no. 3: macOS's keychain command by any way of starting it (`Child { image }` too).
    r'"security"',
    r'/security"',
]

# Checked over the whole file with the comments taken out, so a line break cannot hide them
# (review F-09): a renamed import of the account module or of the usage readers, and the usage
# module itself. The conversation view uses nothing of the usage module (review SA-07 no. 1: was
# its readers of sign-ins only, which `usage::{self as u}` and then `u::credentials` went around).
FORBIDDEN_IN_FILE = [
    r"\b(cli_accounts|usage|credentials|oauth_codex|oauth_gemini|grok_keepalive)\s+as\b",
    r"\busage\s*::",
]

# The usage module's readers of sign-ins. Re-exported anywhere in the crate, they could be reached
# under another name (review SA-07 no. 2); a type of theirs may be (it reads nothing).
USAGE_READERS = r"usage(::(credentials|oauth_\w+|grok_keepalive))?"

# What the conversation view may use from the account module: data types, error codes and the one
# path helper that only decides where the default Codex home is. Everything else there (switch,
# list, the readers of live sign-ins) is refused by name, whatever it is called (review R2-7 no. 5).
ALLOWED = [
    r"CliProvider",
    r"CliAccountProfile",
    r"CliAccountsSnapshot",
    r"CliLiveLogin",
    r"CliSwitchResult",
    r"ERR_[A-Z0-9_]+",
    r"api::ALREADY_ACTIVE",
    r"codex::default_codex_home",
    r"gemini::ERR_GEMINI_[A-Z0-9_]+",
    r"gemini::(GeminiSwitchResult|GeminiProfile)",
]

IDENT = re.compile(r"\s*([A-Za-z_]\w*)")


def _paths(text: str, start: int, prefix: str) -> tuple[list[str], int]:
    """The full names a `use` tree or a path starting at `start` names, and where it ends."""
    index = start
    while text[index].isspace():
        index += 1
    if text[index] == "*":
        # A glob would bring in every name, which no allowed pattern is (review F-09 no. 5).
        return [prefix + "*"], index + 1
    if text[index] == "{":
        index += 1
        names: list[str] = []
        while True:
            while text[index].isspace() or text[index] == ",":
                index += 1
            if text[index] == "}":
                return names, index + 1
            more, index = _paths(text, index, prefix)
            names += more
    match = IDENT.match(text, index)
    assert match, text[index:index + 40]
    name, index = prefix + match.group(1), match.end()
    rest = text[index:]
    following = rest.lstrip()
    if following.startswith("::"):
        return _paths(text, index + (len(rest) - len(following)) + 2, name + "::")
    alias = re.match(r"\s+as\s+(\w+)", rest)
    if alias:
        return [f"{name} as {alias.group(1)}"], index + alias.end()
    return [name], index


def without_comments(text: str) -> str:
    return "\n".join("" if line.lstrip().startswith("//") else line for line in text.splitlines())


def account_module_references(text: str) -> list[str]:
    code = without_comments(text)
    names: list[str] = []
    for match in re.finditer(r"\bcli_accounts\s*::", code):
        names += _paths(code, match.end(), "")[0]
    return names


def test_c3g_the_conversation_view_opens_no_sign_in_file():
    found = []
    for path in sorted(WIRE.rglob("*.rs")):
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if line.lstrip().startswith("//"):
                continue
            for pattern in FORBIDDEN:
                if re.search(pattern, line):
                    found.append(f"{path.relative_to(ROOT).as_posix()}:{number}: {line.strip()}")
    for path in sorted(WIRE.rglob("*.rs")):
        code = without_comments(path.read_text(encoding="utf-8"))
        for pattern in FORBIDDEN_IN_FILE:
            for match in re.finditer(pattern, code):
                found.append(f"{path.relative_to(ROOT).as_posix()}: {' '.join(match.group(0).split())}")
    assert found == []


def reexported_usage_readers(text: str) -> list[str]:
    """What the `pub use` statements of `text` re-export of the usage module and its readers of
    sign-ins: the module, a reader, a glob, or a function or module of a reader (review SA-07 no. 2).
    A type of a reader (its name in CamelCase) is not one."""
    code = without_comments(text)
    found = []
    for match in re.finditer(r"\bpub(\([^)]*\))?\s+use\s+", code):
        # Only a statement that names the module is read (others may use forms the reader does not know).
        if not re.search(r"\busage\b", code[match.end():code.find(";", match.end())]):
            continue
        for name in _paths(code, match.end(), "")[0]:
            path = re.sub(r"^((crate|super|self)::)+", "", name.split(" as ", 1)[0])
            if not path.startswith("usage"):
                continue
            last = path.rsplit("::", 1)[-1]
            within = path.rsplit("::", 1)[0] if "::" in path else ""
            if re.fullmatch(USAGE_READERS, path) or re.fullmatch(USAGE_READERS + r"::(self|\*)", path) \
                    or (re.fullmatch(USAGE_READERS, within) and within != "usage" and not last[:1].isupper()):
                found.append(name)
    return found


def crate_files(source: Path) -> dict[str, str]:
    """Every `.rs` file below `source` by its path from `source`."""
    return {path.relative_to(source).as_posix(): path.read_text(encoding="utf-8") for path in sorted(source.rglob("*.rs"))}


READER_MODULE = re.compile(r"credentials|oauth_\w+|grok_keepalive")


def _module_of(relative: str) -> tuple[str, ...]:
    """The module a file of the crate's source folder is the body of, from its path."""
    parts = relative[:-3].split("/")
    if parts[-1] == "mod" or (len(parts) == 1 and parts[0] in ("lib", "main")):
        parts.pop()
    return tuple(parts)


class ReExports:
    """The `use` statements that start a line, over all the files of a crate, read as a graph of where each
    name a module imports comes from. A re-export is followed to the module that defines the name
    (relative paths, `self::`, `super::`, a name imported first and re-exported after, any number of
    modules between), so a line that names no usage module still ends at one (review SA2-08)."""

    def __init__(self, files: dict[str, str]):
        self.code = {relative: without_comments(text) for relative, text in files.items()}
        self.module_of = {relative: _module_of(relative) for relative in files}
        self.modules = set(self.module_of.values()) | {()}
        self.bindings: dict[tuple[str, ...], dict[str, tuple[tuple[str, ...], bool]]] = {}
        self.globs: dict[tuple[str, ...], list[tuple[tuple[str, ...], bool]]] = {}
        self.statements: list[tuple[str, tuple[str, ...], str, bool]] = []
        for relative, code in self.code.items():
            module = self.module_of[relative]
            for match in re.finditer(r"^(pub(?:[ \t]*\([^)\n]*\))?[ \t]+)?use[ \t\n]+", code, re.M):
                public = match.group(1) is not None
                try:
                    written, _ = _paths(code, match.end(), "")
                except (AssertionError, IndexError):
                    # A form the reader does not know is not skipped when it names the usage module.
                    assert "usage" not in code[match.start():code.find(";", match.end())], (relative, code[match.start():match.start() + 80])
                    continue
                for name in written:
                    target, _, alias = name.partition(" as ")
                    segments = tuple(target.split("::"))
                    if segments[-1] == "*":
                        self.globs.setdefault(module, []).append((segments[:-1], public))
                    else:
                        if segments[-1] == "self":
                            segments = segments[:-1]
                        if (alias or segments[-1]) != "_":
                            self.bindings.setdefault(module, {})[alias or segments[-1]] = (segments, public)
                    self.statements.append((relative, module, name, public))

    def absolute(self, written: tuple[str, ...], module: tuple[str, ...], seen: tuple[str, ...] = ()):
        """`written`, a path as a `use` of `module` wrote it, from the crate's root; None outside the crate."""
        first, rest = written[0], written[1:]
        if first == "crate":
            return rest
        if first == "self":
            return module + rest
        if first == "super":
            base = module
            while written and written[0] == "super":
                base, written = base[:-1], written[1:]
            return base + written
        bound = self.bindings.get(module, {}).get(first)
        if bound and first not in seen:
            target = self.absolute(bound[0], module, seen + (first,))
            return None if target is None else target + rest
        return module + written if module + (first,) in self.modules else None

    def _hop(self, path: tuple[str, ...]):
        """`path` with its first name that a module imports replaced by what it imports, or None."""
        for index in range(len(path)):
            owner = path[:index]
            if owner not in self.modules:
                return None
            bound = self.bindings.get(owner, {}).get(path[index])
            if bound:
                target = self.absolute(bound[0], owner)
                return None if target is None else target + path[index + 1:]
        return None

    def definition(self, path: tuple[str, ...]) -> tuple[str, ...]:
        for _ in range(40):
            hop = self._hop(path)
            if hop is None:
                break
            path = hop
        return path

    def is_type(self, path: tuple[str, ...]) -> bool:
        """Whether the module that holds `path` declares its last name as a type (what it reads nothing of);
        the case of the name is only the answer when the module is not found (review SA2-08)."""
        name = re.escape(path[-1])
        for relative, module in self.module_of.items():
            if module == path[:-1]:
                if re.search(rf"\b(?:struct|enum|union|type|trait)\s+{name}\b", self.code[relative]):
                    return True
                if re.search(rf"\b(?:fn|const|static|mod)\s+{name}\b", self.code[relative]):
                    return False
        return path[-1][:1].isupper()

    def is_reader(self, path: tuple[str, ...]) -> bool:
        """The usage module, one of its readers of sign-ins, or a function or module in one."""
        if not path or path[0] != "usage":
            return False
        if len(path) == 1:
            return True
        return bool(READER_MODULE.fullmatch(path[1])) and (len(path) == 2 or not self.is_type(path))

    def glob_reaches_reader(self, path: tuple[str, ...], seen: tuple[tuple[str, ...], ...] = ()) -> bool:
        """Whether `path::*` brings in the usage module, a reader, or what a module of its own re-exports of one."""
        path = self.definition(path)
        if self.is_reader(path):
            return True
        if path in seen or path not in self.modules:
            return False
        for written, public in self.bindings.get(path, {}).values():
            target = self.absolute(written, path)
            if public and target is not None and self.is_reader(self.definition(target)):
                return True
        for written, public in self.globs.get(path, []):
            target = self.absolute(written, path)
            if public and target is not None and self.glob_reaches_reader(target, seen + (path,)):
                return True
        return False

    def reexported_readers(self) -> list[tuple[str, str]]:
        found = []
        for relative, module, name, public in self.statements:
            if not public or module[:1] == ("usage",):
                continue
            target = tuple(name.partition(" as ")[0].split("::"))
            glob = target[-1] == "*"
            absolute = self.absolute(target[:-1] if glob or target[-1] == "self" else target, module)
            if absolute is None:
                continue
            if self.glob_reaches_reader(absolute) if glob else self.is_reader(self.definition(absolute)):
                found.append((relative, name))
        return found


def reexported_by_definition(files: dict[str, str]) -> list[tuple[str, str]]:
    """(file, name) for each `pub use` outside the usage module whose definition, found by following the
    re-exports, is the usage module or one of its readers of sign-ins (review SA2-08)."""
    return ReExports(files).reexported_readers()


# The macros every module of the crate may use whatever they expand to; any other macro (and `include!`,
# `include_str!`, `concat!`, a `#[path]` module) puts source into the folder that the text patterns
# above do not see as the folder's own (review SA2-09).
STANDARD_MACROS = {
    "assert", "assert_eq", "assert_ne", "debug_assert", "debug_assert_eq", "debug_assert_ne", "cfg", "dbg",
    "eprint", "eprintln", "format", "format_args", "json", "serde_json::json", "matches", "panic", "print",
    "println", "todo", "unimplemented", "unreachable", "vec", "write", "writeln",
}
NOT_A_MACRO = {"if", "while", "match", "return", "else", "in", "as", "let", "for", "loop", "move", "mut", "ref",
               "unsafe", "break", "continue", "where"}


def imports_and_macros(folder: Path) -> dict[str, dict[str, int]]:
    """What the `.rs` files below `folder` take in other than by `mod` and `use`: macro by name (the path
    it is called by, without the `!`), each `macro_rules!` it defines, and `#[path]` modules, with the
    number of each in each file."""
    taken: dict[str, dict[str, int]] = {}
    for path in sorted(folder.rglob("*.rs")):
        relative = path.relative_to(folder).as_posix()
        code = without_comments(path.read_text(encoding="utf-8"))
        names = [re.sub(r"\s+", "", match.group(1))
                 for match in re.finditer(r"(?<![\w!:.])((?:\w+\s*::\s*)*\w+)\s*!\s*[\(\[\{]", code)]
        names += ["macro_rules!" + match.group(1) for match in re.finditer(r"\bmacro_rules\s*!\s*(\w+)", code)]
        names += ["#[path]" for _ in re.finditer(r"#\s*\[\s*path\s*=", code)]
        for name in names:
            if name not in STANDARD_MACROS and name not in NOT_A_MACRO:
                files = taken.setdefault(name, {})
                files[relative] = files.get(relative, 0) + 1
    return taken


# These #[path] modules are all inside agent_wire, which the sign-in
# checks scan. core.rs shares the ports, child environment, protocol, RPC,
# history and recovery with the standalone tests. lifecycle_tests.rs takes
# durable, ownership and recovery. codex_schema.rs takes approval and its
# tests. rpc.rs adds its flush tests. env! reads CARGO_PKG_VERSION only.
#
# include! compiles the Codex and ACP delivery tests and the local approval
# replay tests in recordings.rs and early_flush.rs. The latter use add.jsonl,
# commands.json, short.jsonl and files.json. The existing lifecycle tests
# compare window.rs (twice) and lifecycle.rs as text. The eight redacted
# ACP recordings are checked separately below.
#
# thread_local! holds the directory-read counter in rollouts/search_tests.rs
# and test hooks for history, ledger saves and streaming. tokio::join! runs
# both sides of a test pipe: ACP cancellation, command/file replies before a
# flush, opening an empty tab, login checks, closing or replacing a thread,
# restoring compressed history, delivery across layout changes, and a failed
# RPC flush. The old login child and its select! waits are gone.
TEST_INCLUDES = {
    "direct.rs": ["direct/approval_cases/recordings.rs", "direct/delivery_tests.rs"],
    "direct/acp_tests.rs": ["acp_delivery_tests.rs"],
    "direct/approval_cases/recordings.rs": ["early_flush.rs"],
}
ALLOWED_TAKEN_IN = {
    "#[path]": {"core.rs": 14, "lifecycle_tests.rs": 3, "codex_schema.rs": 2, "rpc.rs": 1,
                "acp_port.rs": 1},
    "concat": {"claude_startup.rs": 1},
    # Writes a fixed sentence to diag.log; it takes no value of a conversation or an account.
    "crate::diag_warn": {"close.rs": 1},
    "env": {"codex_schema.rs": 1, "claude_loopback.rs": 1},
    "include": {file: len(paths) for file, paths in TEST_INCLUDES.items()},
    "include_str": {
        "acp_port.rs": 8, "lifecycle.rs": 1, "lifecycle_tests.rs": 3, "direct.rs": 3, "direct/approval_cases/recordings.rs": 1,
        "acp_port/approval.rs": 1, "claude_control_tests.rs": 1, "claude_permission.rs": 2, "claude_port.rs": 3,
        "claude_tests.rs": 1, "direct/claude_tests.rs": 2,
    },
    "thread_local": {"rollouts.rs": 1, "rollouts/search_tests.rs": 1, "store.rs": 1, "streaming.rs": 1},
    "tokio::join": {
        "direct/acp_tests.rs": 1, "direct/approval_cases/early_flush.rs": 3, "direct/empty_tests.rs": 1,
        "direct/acp_delivery_tests.rs": 2, "direct/delivery_tests.rs": 5,
        "direct/login_tests.rs": 2, "direct.rs": 5, "rpc.rs": 1,
        "claude_control_tests.rs": 10, "claude_loopback.rs": 1, "claude_resume.rs": 1, "claude_tests.rs": 6,
        "claude_wire.rs": 3, "direct/claude_tests.rs": 13,
    },
    "tokio::select": {
        "claude_control_tests.rs": 1, "claude_loopback.rs": 1, "claude_wire.rs": 1, "direct/claude_tests.rs": 2,
        "direct/empty_tests.rs": 1,
    },
}


def test_c3g_no_module_of_the_crate_gives_the_account_module_another_name():
    # Review F-09 no. 4: `pub use cli_accounts as accounts;` anywhere in the crate would let the
    # conversation view reach it as `crate::accounts::...`, which the reader below does not see.
    # Review SA-07 no. 2: the usage module and its readers of sign-ins likewise.
    found = []
    files = sorted((ROOT / "src-tauri" / "src").rglob("*.rs"))
    assert len(files) > 300, len(files)
    for path in files:
        code = without_comments(path.read_text(encoding="utf-8"))
        for pattern in (r"\bcli_accounts\s+as\b", r"\bpub(\([^)]*\))?\s+use\s+(crate::|super::|self::)?cli_accounts\b",
                        r"\busage\s+as\b", r"\b(credentials|oauth_codex|oauth_gemini|grok_keepalive)\s+as\s+[a-z_]"):
            for match in re.finditer(pattern, code):
                found.append(f"{path.relative_to(ROOT).as_posix()}: {' '.join(match.group(0).split())}")
        found += [f"{path.relative_to(ROOT).as_posix()}: pub use {name}" for name in reexported_usage_readers(code)]
    # Review SA2-08: a re-export whose line names no usage module is read by where it is defined.
    found += [f"src-tauri/src/{relative}: pub use {name}"
              for relative, name in reexported_by_definition(crate_files(ROOT / "src-tauri" / "src"))]
    assert found == []


def test_c3g_review_the_reader_of_re_exports_refuses_the_usage_module_and_its_readers():
    # Review SA-07 no. 2, the self-test: what is refused and what a type re-export keeps.
    refused = reexported_usage_readers(
        "pub use crate::usage::credentials;\n"
        "pub(crate) use super::usage::{oauth_codex, pricing};\n"
        "pub use crate::usage as u;\n"
        "pub use crate::usage::grok_keepalive::*;\n"
        "pub(crate) use crate::usage::credentials::read_token as token;\n"
        "pub(crate) use crate::usage::oauth_gemini::{self};\n")
    assert refused == ["crate::usage::credentials", "super::usage::oauth_codex", "crate::usage as u",
                       "crate::usage::grok_keepalive::*", "crate::usage::credentials::read_token as token",
                       "crate::usage::oauth_gemini::self"]
    assert reexported_usage_readers(
        "pub(crate) use crate::usage::grok_keepalive::HistoryObservation as GrokHistory;\n"
        "pub use crate::usage::pricing::price_of;\n"
        "// pub use crate::usage::credentials;\n"
        "use crate::usage::credentials;\n") == []


def test_c3g_review_a_reader_re_exported_through_modules_is_found_by_where_it_is_defined(tmp_path):
    # Review SA2-08, the self-test: a harmless dummy reader and dummy types, re-exported through
    # intermediate modules (two steps; `self::` and `super::` paths; a name imported first and re-exported
    # after; a glob; and through the usage module's own re-export). The line that re-exports it names
    # no usage module, so only the definition tells.
    crate = {
        "lib.rs": "".join(f"mod {name};\n" for name in (
            "usage", "shim_a", "shim_b", "shim_c", "shim_d", "shim_e", "shim_f", "shim_g", "shim_h", "shim_i", "sub")),
        "usage/mod.rs": "pub mod credentials;\npub mod other;\npub mod pricing;\n",
        "usage/credentials.rs": "pub fn read_dummy() {}\npub fn Shouty() {}\npub struct DummyType;\npub struct lowercase_type;\n",
        "usage/other.rs": "pub use super::credentials::read_dummy;\n",
        "usage/pricing.rs": "pub fn price_of() {}\n",
        "shim_a.rs": "pub use crate::shim_b::read_dummy;\n",
        "shim_b.rs": "pub use crate::shim_c::read_dummy;\n",
        "shim_c.rs": "pub use crate::usage::credentials::read_dummy;\n",
        "shim_d.rs": "pub use crate::usage::other::read_dummy;\n",
        "shim_e.rs": "pub mod inner;\npub use self::inner::read_dummy;\n",
        "shim_e/inner.rs": "pub use super::super::shim_a::read_dummy;\n",
        "shim_f.rs": "use crate::usage::credentials;\npub use credentials::Shouty;\n",
        "shim_g.rs": "pub use crate::shim_c::*;\n",
        "shim_h.rs": "pub use crate::shim_i::{DummyType, lowercase_type};\npub use crate::usage::pricing::price_of;\n",
        "shim_i.rs": "pub use crate::usage::credentials::{DummyType, lowercase_type};\n",
        "sub/mod.rs": "pub mod inside;\n",
        "sub/inside.rs": "pub(crate) use super::super::shim_b::read_dummy;\n",
    }
    for relative, text in crate.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text, encoding="utf-8", newline="\n")
    assert sorted(reexported_by_definition(crate_files(tmp_path))) == [
        ("shim_a.rs", "crate::shim_b::read_dummy"),
        ("shim_b.rs", "crate::shim_c::read_dummy"),
        ("shim_c.rs", "crate::usage::credentials::read_dummy"),
        ("shim_d.rs", "crate::usage::other::read_dummy"),
        ("shim_e.rs", "self::inner::read_dummy"),
        ("shim_e/inner.rs", "super::super::shim_a::read_dummy"),
        ("shim_f.rs", "credentials::Shouty"),
        ("shim_g.rs", "crate::shim_c::*"),
        ("sub/inside.rs", "super::super::shim_b::read_dummy"),
    ]


def test_c3g_review_a_dummy_include_and_a_macro_from_outside_change_what_the_folder_takes_in(tmp_path):
    # Review SA2-09, the self-test: an `include!`, a `#[path]` module, a macro defined elsewhere
    # (called by path and by name) and a local `macro_rules!` are counted; the standard macros the
    # folder uses and what a comment says are not.
    (tmp_path / "dummy.rs").write_text(
        "include!(\"../elsewhere/part.rs\");\n"
        "#[path = \"../elsewhere/other.rs\"]\nmod other;\n"
        "fn run() {\n"
        "    crate::elsewhere::hidden!(1);\n"
        "    hidden_start!{ arg }\n"
        "    let text = format!(\"{}\", 1); assert_eq!(text, \"1\"); let v = vec![1]; matches!(v.len(), 1);\n"
        "    if !(text.is_empty()) {}\n"
        "    // include!(\"in_a_comment.rs\");\n"
        "}\n"
        "macro_rules! local { () => {} }\n", encoding="utf-8", newline="\n")
    taken = imports_and_macros(tmp_path)
    assert taken == {"include": {"dummy.rs": 1}, "#[path]": {"dummy.rs": 1},
                     "crate::elsewhere::hidden": {"dummy.rs": 1}, "hidden_start": {"dummy.rs": 1},
                     "macro_rules!local": {"dummy.rs": 1}}, taken
    assert taken != ALLOWED_TAKEN_IN


def test_c3g_the_conversation_view_takes_in_only_what_is_listed():
    # Review SA2-09: an `include!`, a `#[path]` module or a macro that is not a standard one is
    # source this contract's text patterns do not read as the conversation view's own; each one added
    # is told here, and then classified (read for the patterns above) before the list is changed.
    assert imports_and_macros(WIRE) == ALLOWED_TAKEN_IN
    # Swapping an approved source for an outside path would keep the count.
    # Require each compiled source to remain inside the scanned Rust tree.
    for kind, pattern in (
        ("#[path]", r'#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]'),
        ("include", r'\binclude!\(\s*"([^"]+)"\s*\)'),
    ):
        for file, count in ALLOWED_TAKEN_IN[kind].items():
            owner = WIRE / file
            paths = re.findall(pattern, without_comments(owner.read_text(encoding="utf-8")))
            assert len(paths) == count, (file, paths)
            if kind == "include":
                assert sorted(paths) == sorted(TEST_INCLUDES[file]), file
            for relative in paths:
                target = (owner.parent / relative).resolve()
                assert target.is_relative_to(WIRE.resolve()) and target.suffix == ".rs" and target.is_file(), target

    for file, expected in {
        "direct.rs": ["direct/approval_cases/add.jsonl", "direct/approval_cases/commands.json",
                      "direct/approval_cases/short.jsonl"],
        "direct/approval_cases/recordings.rs": ["files.json"],
        "lifecycle_tests.rs": ["../commands/window.rs", "lifecycle.rs", "../commands/window.rs"],
        "acp_port/approval.rs": ["../../../../tests/fixtures/agent-wire/acp-gemini-stage0-permissions.jsonl"],
        "claude_control_tests.rs": ["claude_cases/ask.jsonl"],
        "claude_permission.rs": ["claude_cases/ask.jsonl", "claude_cases/requests.jsonl"],
        "claude_port.rs": ["claude_cases/text.jsonl", "claude_cases/tool.jsonl",
                           "../../../tests/fixtures/claudeHistory.json"],
        "claude_tests.rs": ["../../../tests/fixtures/claudeHistory.json"],
        "direct/claude_tests.rs": ["../claude_cases/ask.jsonl", "../claude_cases/requests.jsonl"],
    }.items():
        owner = WIRE / file
        data = re.findall(r'include_str!\(\s*"([^"]*)"\s*\)', without_comments(owner.read_text(encoding="utf-8")))
        assert sorted(data) == sorted(expected), file
        assert all((owner.parent / target).is_file() for target in data), file
    # C3a step 2: what acp_port.rs takes in is the redacted ACP recordings and nothing else.
    read = re.findall(r'include_str!\(\s*"([^"]*)"\s*\)', (WIRE / "acp_port.rs").read_text(encoding="utf-8"))
    assert len(read) == 8, read
    assert all(re.fullmatch(r"\.\./\.\./\.\./tests/fixtures/agent-wire/acp-[a-z0-9.-]+\.jsonl", path) for path in read), read
    assert all((WIRE / path).resolve().is_file() for path in read), read


def test_c3g_the_whole_file_patterns_find_what_a_line_break_hides():
    # Review SA-07 no. 1: the conversation view uses nothing of the usage module, so `usage::pricing`
    # is refused now too (it was allowed) and so is the way around through `self as u`.
    samples = {
        "use crate::cli_accounts\n    as accounts;": [0],
        "use crate::usage::{\n    pricing,\n    oauth_codex,\n};": [1],
        "let token = crate::usage::credentials::read();": [1],
        "use crate::usage::pricing;": [1],
        "use crate::usage::{self as u};\nlet token = u::credentials::read();": [1],
        "use crate::usage\n    ::pricing;": [1],
        "// crate::usage::credentials::read()": [],
        "let usage = notice.usage();": [],
    }
    for sample, expected in samples.items():
        hits = [index for index, rule in enumerate(FORBIDDEN_IN_FILE) if re.search(rule, without_comments(sample))]
        assert hits == expected, sample


def test_c3g_review_the_keychain_command_is_refused_however_it_is_started():
    # Review SA-07 no. 3: `Child { image: Path::new("/usr/bin/security"), .. }` is a way of starting it.
    for sample in ['image: Path::new("/usr/bin/security"),', 'Command::new("security")', 'let tool = "security";']:
        assert any(re.search(pattern, sample) for pattern in FORBIDDEN), sample
    for sample in ['let level = "secure";', "// security"]:
        assert not any(re.search(pattern, sample) for pattern in FORBIDDEN), sample


def test_c3g_the_conversation_view_uses_only_types_codes_and_the_home_s_place_from_the_account_module():
    used: dict[str, list[str]] = {}
    for path in sorted(WIRE.rglob("*.rs")):
        for name in account_module_references(path.read_text(encoding="utf-8")):
            used.setdefault(name, []).append(path.name)
    refused = {name: files for name, files in used.items()
               if not any(re.fullmatch(pattern, name) for pattern in ALLOWED)}
    assert refused == {}
    # The reader finds what is there, so an empty result is not a parser that saw nothing.
    assert {"CliProvider", "CliAccountsSnapshot", "api::ALREADY_ACTIVE"} <= set(used)


def test_c3g_the_reader_of_account_module_references_refuses_what_it_should():
    names = account_module_references(
        "use crate::cli_accounts::{CliProvider, gemini::{self, switch}, codex::read_live_identity as x};\n"
        "// crate::cli_accounts::claude::read_token in a comment\n"
        "let a = crate::cli_accounts::ERR_BACKUP_FAILED.to_owned(); crate::cli_accounts::api::switch_resolved(b);\n")
    assert names == ["CliProvider", "gemini::self", "gemini::switch", "codex::read_live_identity as x",
                     "ERR_BACKUP_FAILED", "api::switch_resolved"]
    allowed = [name for name in names if any(re.fullmatch(pattern, name) for pattern in ALLOWED)]
    assert allowed == ["CliProvider", "ERR_BACKUP_FAILED"]
    # A glob is named, and refused, rather than failing the reader (review F-09 no. 5).
    globbed = account_module_references("use crate::cli_accounts::*;\nuse crate::cli_accounts::claude::*;\n")
    assert globbed == ["*", "claude::*"]
    assert not any(re.fullmatch(pattern, name) for name in globbed for pattern in ALLOWED)


def _wire_source(name: str) -> str:
    code = without_comments((WIRE / name).read_text(encoding="utf-8"))
    # A cfg(test) attribute can introduce a module declaration near the top.
    # Only the inline test module at the end contains sample RPC requests.
    return re.split(r"(?m)^#\[cfg\(test\)\]\s*mod tests\s*\{", code, maxsplit=1)[0]


def _function(code: str, name: str) -> str:
    """Return a top-level or impl method body, independent of line wrapping."""
    match = re.search(
        rf"^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+{name}\s*\([^{{;]*\{{(.*?)^\1\}}",
        code, re.MULTILINE | re.DOTALL,
    )
    assert match, f"missing Rust function {name}"
    return re.sub(r"\s+", "", match[2])


def test_c3g_the_default_account_is_asked_from_codex():
    direct = _wire_source("direct.rs")
    port = _wire_source("codex_port.rs")
    prepare = _function(direct, "prepare_connection")
    check = _function(direct, "run_preparation")

    # Both a reused connection and a new one supply the conversation's own RPC.
    assert "Some((true,rpc))=>" in prepare and "(rpc,false,before,preparation)" in prepare
    assert "letrpc=connection.rpc.clone();state.direct.connection=Some(connection);" in prepare
    assert "self.run_preparation(preparation,rpc,spawned,before).await" in prepare
    assert prepare.count(".spawn(") == 1 and "self.spawn(app,store,command,Vec::new())" in prepare
    assert prepare.count("connection::command(") == 1 and "letcommand=connection::command(&cwd)?;" in prepare
    assert "Command::" not in prepare and "default_account::" not in prepare
    assert "let(method,params)=codex_port::account_read();" in check
    # Only look at the calls after account_read, not the earlier initialize request.
    question = check.split("codex_port::account_read();", 1)[1]
    assert "rpc.scoped_request(method,params,rpc::SHORT_CALL," in question
    assert "rpc.short(method,params).await" in question
    assert "letcheck=account_check::check(&reply);" in question
    assert _function(port, "account_read") == '("account/read",json!({"refreshToken":false}))'
    assert port.count('"account/read"') == 1
    assert len(re.findall(r"\baccount_read\s*\(", direct)) == 1

    helpers = [_wire_source(name) for name in ("default_account.rs", "account_check.rs")]
    for source in [direct, *helpers]:
        assert '"account/read"' not in source
        assert not re.search(r"\b(default_codex_email|default_account_command)\b", source)
    for source in [check, port, *helpers]:
        assert not re.search(r"\b(?:Command\s*::|spawn\s*\(|command\s*\()", source)


def test_c3g_the_default_account_question_uses_the_home_that_exists_and_its_waits():
    paths = _wire_source("default_account.rs")
    direct = _wire_source("direct.rs")
    connection = _wire_source("connection.rs")
    for source in [paths, direct, connection, _wire_source("account_check.rs"), _wire_source("codex_port.rs")]:
        assert not re.search(r"\bdefault_codex_home\b", source)

    # History may name an existing directory only after checking it. The
    # terminal path is also a boundary for the read-only legacy home, never
    # an argument or an environment override for the conversation child.
    assert _function(paths, "history_home") == (
        'lethome=terminal_home(directory)?;'
        'super::store::directory(&home).map_err(|_|"trial_history_unavailable")?;'
        'dunce::canonicalize(home).map_err(|_|"trial_home_unverified")'
    )
    assert not re.search(r"\bcreate_dir(?:_all)?\b", paths)
    assert "default_account::history_home(" in _function(direct, "history_at")
    assert not re.search(r"\bterminal_home\b", direct)
    assert connection.count("terminal_home") == 1
    assert "default_account::terminal_home(directory)?" in _function(connection, "dedicated_home")
    assert _function(connection, "command") == "app_server_command(locate()?,cwd)"
    assert _function(connection, "app_server_command") == "codex_command(codex,cwd,&APP_SERVER_ARGS)"
    child = _function(connection, "codex_command")
    assert "added:&[]" in child and "codex_home:None" in child
    assert "CODEX_HOME" not in child and "history_home" not in child
