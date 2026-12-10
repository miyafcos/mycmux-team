"""Cross-language defaults and the display-text spacing contract."""
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parents[1]


def test_terminal_font_default_matches_in_rust_and_typescript():
    typescript = (ROOT / "src/stores/themeStore.ts").read_text(encoding="utf-8")
    rust = (ROOT / "src-tauri/src/db/storage.rs").read_text(encoding="utf-8")
    frontend = re.search(r'export const DEFAULT_TERMINAL_FONT_FAMILY\s*=\s*"([^"]+)";', typescript)
    backend = re.search(r'fn default_font_family\(\) -> String\s*\{\s*"([^"]+)"\.to_string\(\)', rust)
    assert frontend and backend
    assert frontend.group(1) == backend.group(1)


def test_display_source_has_no_ideographic_spaces():
    extensions = {".ts", ".tsx", ".js", ".jsx", ".css", ".scss", ".html", ".json"}
    test_dirs = {"test", "tests", "__tests__", "__fixtures__", "__mocks__"}
    wide_space = re.compile(r"\u3000|\\u(?:3000|\{3000\})")
    offenders = []
    for file in (ROOT / "src").rglob("*"):
        if file.suffix not in extensions or not file.is_file():
            continue
        relative = file.relative_to(ROOT)
        if test_dirs.intersection(relative.parts) or file.stem.endswith((".test", ".spec")):
            continue
        for number, line in enumerate(file.read_text(encoding="utf-8").splitlines(), 1):
            if wide_space.search(line):
                offenders.append(f"{relative.as_posix()}:{number}")
    assert not offenders, offenders
