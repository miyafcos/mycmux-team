"""The manual WebView check must use a single known fixture on all three pages."""

from importlib import util
from pathlib import Path, PurePosixPath, PureWindowsPath


SCRIPT = Path(__file__).parent / "e2e" / "web_pane_file_access.py"


def test_web_pane_sample_urls_and_isolated_pages(tmp_path, monkeypatch) -> None:
    spec = util.spec_from_file_location("web_pane_file_access", SCRIPT)
    fixture = util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    assert fixture.sample_url(PureWindowsPath("C:/test files/sample.txt")) == (
        "http://asset.localhost/C%3A/test%20files/sample.txt"
    )
    assert fixture.sample_url(PurePosixPath("/tmp/test files/sample.txt")) == (
        "asset://localhost/%2Ftmp/test%20files/sample.txt"
    )

    pages = {}

    def serve(stage, html):
        pages[stage] = html
        return f"http://127.0.0.1:{8000 + len(pages)}/{stage}"

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(fixture, "serve", serve)
    monkeypatch.setattr("builtins.input", lambda _: "")
    fixture.main()
    (folder,) = tmp_path.glob("mycmux-web-*")
    sample = folder / "sample.txt"
    marker = sample.read_text(encoding="utf-8")
    assert marker
    pages["preview"] = (folder / "control.html").read_text(encoding="utf-8")
    assert set(pages) == {"preview", "first", "next"}
    assert 'href="http://127.0.0.1:8001/next"' in pages["first"]
    for stage, html in pages.items():
        assert f'data-stage="{stage}"' in html
        assert f'data-asset="{fixture.sample_url(sample)}"' in html
        assert f'data-marker="{marker}"' in html
        assert f"<script>{fixture.PROBE}</script>" in html
        assert ("<noscript>SCRIPTS DISABLED</noscript>" in html) == (stage == "preview")
        assert ('href="http://127.0.0.1:8002/ready"' in html) == (stage == "preview")
        assert ('src="image.svg"' in html) == (stage == "preview")
        assert ('src="clip.mp4"' in html) == (stage == "preview")
