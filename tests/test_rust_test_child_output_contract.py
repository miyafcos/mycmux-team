"""Rust tests and their children must keep libtest's result stream intact."""

import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TAURI = ROOT / "src-tauri"

# Keep offsets into the original source for diagnostics, #[path] and include!.
LITERAL = re.compile(
    r'//[^\n]*|/\*|(?:br|cr|r)(?P<fence>\#*)".*?"(?P=fence)'
    r'''|"(?:\\.|[^"\\])*"|'(?:\\(?:u\{[\da-fA-F_]+\}|x[\da-fA-F]{2}|.)|[^'\\\n])' ''',
    re.DOTALL | re.VERBOSE,
)
ITEM_BOUNDARY = re.compile(r"[(){}\[\];]")
ATTRIBUTES = re.compile(r"(?:#\s*!?\s*\[[^\]]*\]\s*)+")
MODULE = re.compile(r'\bmod\s+(\w+)\s*;|\binclude!\s*\(\s*"([^"]+\.rs)"\s*\)')
CALL = re.compile(r"(\.|::)\s*(stdout|stderr|output|status|spawn)\s*\(")
BINDING = r"\b(?:let\s+(?:mut\s+)?)?(\w+)\s*(?::\s*[\w: &<>,']+)?\s*=(?![=>])"
EVENTS = re.compile(BINDING + r"|[{}]|" + CALL.pattern)
# println!/eprintln! go through libtest. write!/writeln! and Write methods use
# the writer supplied by the caller, as do io::copy and serializers.
WRITE = re.compile(r"\b(?:write|writeln)\s*!(?=\s*[(\[{])"
                   r"|\b(?:std\s*::\s*)?io\s*::\s*copy(?=\s*\()"
                   r"|(\.|::)\s*write(?:_all(?:_vectored|_buf)?|_fmt|_vectored|_buf)?(?=\s*\()"
                   r"|\bto_writer(?:_pretty)?(?=\s*\()")
WRITE_EVENTS = re.compile(BINDING + r"|[{}]|" + WRITE.pattern)
WRITER_HEAD = re.compile(r"(?:\s*(?:&\s*(?:mut\b)?|\())*\s*(?:::)?\s*(\w+(?:\s*::\s*\w+)*)")
CALL_OPEN = re.compile(r"\s*[(\[{]")
IDENT = re.compile(r"\w+(?:\s*::\s*\w+)*$")
PATH = re.compile(r"\s*(\w+(?:\s*::\s*\w+)*)")
SAFE_STREAM = re.compile(r"(?:[\w:]+::)?(?:null|piped)\s*\(\s*\)")


def mask_literals(source):
    masked = list(source)
    end = 0
    while match := LITERAL.search(source, end):
        end = match.end()
        if match[0] == "/*":
            depth = 1
            for delimiter in re.finditer(r"/\*|\*/", source[end:]):
                depth += 1 if delimiter[0] == "/*" else -1
                if depth == 0:
                    end += delimiter.end()
                    break
        masked[match.start():end] = " " * (end - match.start())
    return "".join(masked)


def bracket_pairs(code):
    pairs, stack = {}, []
    for match in re.finditer(r"[(){}\[\]]", code):
        pos = match.start()
        if code[pos] in "([{":
            stack.append(pos)
        else:
            opening = stack.pop()
            pairs[opening] = pos
            pairs[pos] = opening
    return pairs


def item_end(code, pairs, start):
    """Skip parameter/argument lists, including blocks inside Command::new()."""
    let_statement = re.match(r"\s*let\b", code[start:]) is not None
    pos = start
    while match := ITEM_BOUNDARY.search(code, pos):
        pos = match.start()
        if code[pos] in "([" or (let_statement and code[pos] == "{"):
            pos = pairs[pos] + 1
        elif code[pos] == "{":
            return pairs[pos] + 1
        else:
            return pos + 1
    return len(code)


def gated_regions(code, pairs, whole_file):
    if whole_file:
        yield 0, len(code)
        return
    end = 0
    for attrs in ATTRIBUTES.finditer(code):
        if attrs.start() < end:
            continue
        positive = re.sub(r"\bnot\s*\(\s*test\s*\)", "", attrs[0])
        if not re.search(r"#\s*!?\s*\[\s*(?:(?:\w+::)*test\b|cfg\s*\([^]]*\btest\b)", positive):
            continue
        if re.search(r"#\s*!", attrs[0]):
            yield attrs.start(), len(code)
            return
        end = item_end(code, pairs, attrs.end())
        yield attrs.start(), end


def module_files(path, source, code, pairs, start, end):
    nested = [(m.end() - 1, pairs[m.end() - 1], m[1]) for m in
              re.finditer(r"\bmod\s+(\w+)\s*\{", code)]
    module_dir = path.parent if path.stem in {"lib", "main", "mod"} else path.with_suffix("")
    for match in MODULE.finditer(source, start, end):
        if not code.startswith(("mod", "include!"), match.start()):
            continue
        name, include = match.groups()
        if include:
            yield (path.parent / include).resolve()
            continue
        parents = [name for left, right, name in nested if left < match.start() < right]
        attrs = re.search(r'(?:#\s*\[[^]]*\]\s*)+(?:pub(?:\([^)]*\))?\s+)?$', source[start:match.start()])
        override = attrs and re.search(r'\bpath\s*=\s*"([^"]+)"', attrs[0])
        if override:
            base = module_dir.joinpath(*parents) if parents else path.parent
            yield (base / override[1]).resolve()
        else:
            base = module_dir.joinpath(*parents)
            yield base / f"{name}.rs"
            yield base / name / "mod.rs"


def receiver(code, pairs, pos):
    """Walk back along one method chain without crediting calls inside arguments."""
    calls = []
    while True:
        prefix = code[:pos].rstrip().rstrip("?").rstrip()
        args = None
        if prefix.endswith(")"):
            opening = pairs[len(prefix) - 1]
            args = code[opening + 1:len(prefix) - 1].strip()
            prefix = code[:opening].rstrip()
        name = IDENT.search(prefix)
        if not name:
            if args is not None:  # parenthesized receiver, e.g. (&mut cmd)
                pos = pairs[opening]
                continue
            return "", pos, calls
        before = prefix[:name.start()].rstrip()
        if args is None or not before.endswith("."):
            return re.sub(r"\s+", "", name[0]), name.start(), calls
        calls.append((name[0], args))
        pos = len(before) - 1


def child_violations(source, code, pairs, start, end, command_types, factories):
    # Block-local bindings prevent a shadowed or conditionally redirected
    # builder from supplying the streams of the command actually launched.
    scopes = [{}]
    owners = {}
    command_type = "(?:" + "|".join(map(re.escape, command_types)) + ")"
    constructor = re.compile(r"(?:\w+::)*" + command_type + r"::(?:new|from)$")
    param = re.compile(r"\b(\w+)\s*:\s*(?:&\s*(?:mut\s+)?)?(?:\w+::)*" + command_type + r"\b")
    parameters = {m[1] for m in param.finditer(code, start, end)}

    def binding(name):
        return next((scope[name] for scope in reversed(scopes) if name in scope),
                    (name in parameters, {}))

    def is_builder(name):
        return bool(constructor.fullmatch(name) or name.rsplit("::", 1)[-1] in factories)

    for event in EVENTS.finditer(code, start, end):
        if event[0] == "{":
            scopes.append({})
            continue
        if event[0] == "}":
            if len(scopes) > 1:
                scopes.pop()
            continue
        variable, op, method = event.groups()
        if variable:
            head = PATH.match(code, event.end())
            name = re.sub(r"\s+", "", head[1]) if head else ""
            known, streams = binding(name)
            scopes[-1][variable] = (known or is_builder(name), streams.copy())
            if head:
                owners[head.start(1)] = variable
            continue

        opening = event.end() - 1
        close = pairs[opening]
        args = code[opening + 1:close].strip()
        name, anchor, calls = receiver(code, pairs, event.start())
        if op == "::":  # Also cover Command::status(&mut cmd) and its aliases.
            if name.rsplit("::", 1)[-1] not in command_types:
                continue
            receiver_end = close
            if method in ("stdout", "stderr"):
                # Find the separator after the receiver, skipping nested calls.
                pos = opening + 1
                while pos < close and code[pos] != ",":
                    pos = pairs[pos] + 1 if code[pos] in "([{" else pos + 1
                receiver_end = pos
                args = code[pos + 1:close].strip()
            name, anchor, calls = receiver(code, pairs, receiver_end)
        elif method not in ("stdout", "stderr") and args:
            continue  # thread/task spawning and response builders take arguments

        known, streams = binding(name)
        streams = streams.copy()
        for setter, value in reversed(calls):
            if setter in ("stdout", "stderr"):
                streams[setter] = bool(SAFE_STREAM.fullmatch(value))
        if method in ("stdout", "stderr"):
            safe = bool(SAFE_STREAM.fullmatch(args))
            streams[method] = safe
            targets = {owners.get(anchor)}
            if name.isidentifier():
                targets.add(name)
            for target in targets - {None}:
                # A conditional override can introduce inheritance even on
                # .output(). Never count a conditional redirect as guaranteed.
                if not safe:
                    for scope in reversed(scopes):
                        if target in scope:
                            scope[target][1][method] = False
                            break
                scopes[-1][target] = (True, streams.copy())
            continue

        if method == "status" and not (known or is_builder(name) or streams or op == "::"):
            continue  # e.g. an HTTP response or application state
        missing = [stream for stream in ("stdout", "stderr") if not streams.get(stream, method == "output")]
        if missing:
            yield source.count("\n", 0, event.start()) + 1, method, ", ".join(missing)


def stream_constructors(code):
    streams = {name: name for name in ("stdout", "stderr")}
    io_paths = {"io", "std::io", "tokio::io"}
    for use in re.findall(r"\buse\s+([^;]+);", code):
        if not re.search(r"\bio\b", use):
            continue
        io_paths.update(re.findall(r"\bio\s+as\s+(\w+)", use))
        if re.search(r"\bio\s*::\s*\{", use):
            io_paths.update(re.findall(r"\bself\s+as\s+(\w+)", use))
        for stream, alias in re.findall(r"\b(stdout|stderr)\s+as\s+(\w+)", use):
            streams[alias] = stream
    for local in re.findall(r"\bfn\s+(stdout|stderr)\s*\(", code):
        streams.pop(local, None)
    for path in io_paths:
        for stream in ("stdout", "stderr"):
            streams[f"{path}::{stream}"] = stream
    return streams


def direct_writes(code, pairs, start, end, constructors):
    """Resolve the writer operand, keeping format arguments and unrelated files out."""
    scopes = [{}]
    parameters = {}
    for fn in re.finditer(r"\bfn\s+\w+(?:\s*<[^;{}()]*>)?\s*\(", code[start:end]):
        opening = start + fn.end() - 1
        close = pairs[opening]
        body = re.match(r"[^;{}]*\{", code[close + 1:end])
        if body:
            parameters[close + body.end()] = {
                name: f"std{stream}" for name, stream in re.findall(
                    r"\b(\w+)\s*:\s*(?:&\s*(?:'\w+\s*)?(?:mut\s+)?)?"
                    r"(?:(?:(?:std|tokio)\s*::\s*)?io\s*::\s*)?Std(out|err)(?:Lock)?\b", code[opening + 1:close]
                )
            }

    def second_arg(pos, close):
        while pos < close and code[pos] != ",":
            pos = pairs[pos] + 1 if code[pos] in "([{" else pos + 1
        return pos + 1

    def stream_at(pos):
        while match := WRITER_HEAD.match(code, pos, end):
            name = re.sub(r"\s+", "", match[1])
            opening = CALL_OPEN.match(code, match.end(), end)
            if not opening:
                return next((scope[name] for scope in reversed(scopes) if name in scope), None)
            pos = opening.end()
            close = pairs[pos - 1]
            adapter = "::".join(name.split("::")[-2:])
            if adapter in {"BufWriter::new", "LineWriter::new", "Box::new"}:
                continue
            if adapter in {"BufWriter::with_capacity", "LineWriter::with_capacity"}:
                pos = second_arg(pos, close)
                continue
            if not code[pos:close].strip():
                return constructors.get(name)
            break
        return None

    for event in WRITE_EVENTS.finditer(code, start, end):
        if event[0] == "{":
            scopes.append(parameters.get(event.start(), {}))
        elif event[0] == "}":
            if len(scopes) > 1:
                scopes.pop()
        elif name := event[1]:
            stream = stream_at(event.end())
            if stream and not re.match(r"let\b", event[0]):
                # An assignment in a conditional block may reach an outer binding.
                for scope in reversed(scopes):
                    if name in scope:
                        scope[name] = stream
                        break
            scopes[-1][name] = stream
        else:
            if event[2] == ".":
                _, pos, _ = receiver(code, pairs, event.start())
            else:
                pos = CALL_OPEN.match(code, event.end(), end).end()
                if event[0].endswith("copy"):
                    pos = second_arg(pos, pairs[pos - 1])
            if stream := stream_at(pos):
                yield event.start(), stream


def include_private_helpers(codes, regions):
    """Follow private helpers whose uses all belong to tests, including ungated helpers."""
    definitions, uses = defaultdict(list), defaultdict(list)
    private_fn = re.compile(
        r"(?m)^[ \t]*(?:pub\s*\([^)]*\)\s+)?(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)\b"
    )
    for path, code in codes.items():
        if regions[path] == [(0, len(code))]:
            continue
        pairs = bracket_pairs(code)
        for match in private_fn.finditer(code):
            if not any(a <= match.start() < b for a, b in regions[path]):
                definitions[match[1]].append((path, match, item_end(code, pairs, match.end())))

    for path, code in codes.items():
        declarations = {m.start(1) for m in re.finditer(r"\bfn\s+(\w+)", code)}
        for word in re.finditer(r"\b\w+\b", code):
            if word[0] in definitions and word.start() not in declarations:
                uses[word[0]].append((path, word.start()))

    while True:
        owned = [name for name in definitions if uses[name] and all(
            any(a <= pos < b for a, b in regions[path]) for path, pos in uses[name]
        )]
        if not owned:
            return
        for name in owned:
            for path, match, end in definitions.pop(name):
                regions[path].append((match.start(), end))


def test_rust_test_children_isolate_stdout_and_stderr():
    files = set((ROOT / "tests").rglob("*.rs"))
    for crate in [TAURI, *(TAURI / "crates").iterdir()]:
        files.update(crate.glob("*.rs"))
        for directory in ("src", "tests", "examples"):
            files.update((crate / directory).rglob("*.rs"))

    pending = [(path, "tests" in path.relative_to(ROOT).parts or path.stem.endswith("_tests")) for path in sorted(files)]
    seen, failures = set(), set()
    regions = defaultdict(list)
    # Also recognize typed command factories and aliases used outside their
    # declaring module. Only first-party source participates in this contract.
    sources = {path: path.read_text(encoding="utf-8") for path in files}
    codes = {path: mask_literals(source) for path, source in sources.items()}
    types = {"Command"}
    factories = set()
    for code in codes.values():
        types.update(re.findall(r"\bCommand\s+as\s+(\w+)", code))
        types.update(re.findall(r"\btype\s+(\w+)\s*=\s*(?:\w+::)*Command\b", code))
    command_type = "(?:" + "|".join(map(re.escape, types)) + ")"
    factory = re.compile(r"\bfn\s+(\w+)\b[^;{}]*?->\s*(?:(?:\w+::)*Result\s*<\s*)?"
                         r"(?:&\s*(?:mut\s+)?)?(?:\w+::)*" + command_type + r"\b")
    for code in codes.values():
        factories.update(factory.findall(code))

    while pending:
        path, whole_file = pending.pop()
        if (path, whole_file) in seen or path not in sources:
            continue
        seen.add((path, whole_file))
        source, code = sources[path], codes[path]
        pairs = bracket_pairs(code)
        spans = list(gated_regions(code, pairs, whole_file))
        if whole_file or path not in regions:
            regions[path] = spans
        for start, end in spans:
            pending.extend((child, True) for child in module_files(path, source, code, pairs, start, end))

    include_private_helpers(codes, regions)
    for path, spans in regions.items():
        code = codes[path]
        if not spans:
            continue
        pairs = bracket_pairs(code)
        constructors = stream_constructors(code)
        for start, end in spans:
            if WRITE.search(code, start, end):
                for pos, stream in direct_writes(code, pairs, start, end, constructors):
                    line = sources[path].count("\n", 0, pos) + 1
                    failures.add(f"{path.relative_to(ROOT).as_posix()}:{line}: direct write to {stream}")
            if not CALL.search(code, start, end):
                continue
            for line, method, streams in child_violations(sources[path], code, pairs, start, end, types, factories):
                failures.add(f"{path.relative_to(ROOT).as_posix()}:{line}: .{method}() inherits {streams}")

    assert not failures, "\n" + "\n".join(sorted(failures))
