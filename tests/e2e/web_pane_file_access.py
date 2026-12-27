"""Serve two local test origins for one isolated browser tab. Run from a scratch directory."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePath
from tempfile import mkdtemp
from threading import Thread
from urllib.parse import quote
from uuid import uuid4


PROBE = Path(__file__).with_name("webPaneFileAccess.js").read_text(encoding="utf-8")


def sample_url(sample: PurePath) -> str:
    path = sample.as_posix()
    if path.startswith("/"):
        return "asset://localhost/%2F" + quote(path[1:])
    return "http://asset.localhost/" + quote(path)


def page(stage: str, asset: str, marker: str, extra: str = "") -> str:
    return (
        f'<!doctype html><meta charset="utf-8"><h1>{stage}</h1>'
        f'<output id="result" data-stage="{stage}" data-asset="{asset}" '
        f'data-marker="{marker}">PENDING</output><p>{extra}</p><script>{PROBE}</script>'
    )


def serve(stage: str, html: str) -> str:
    # Never expose a directory or accept a file name from a request.
    route = f"/{uuid4().hex}/"
    routes = {
        route + stage: ("text/html", html.encode("utf-8")),
        route + "ready": ("text/plain", stage.encode("ascii")),
    }

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in routes or self.headers.get("Host") != host:
                self.send_error(404)
                return
            mime, body = routes[self.path]
            self.send_response(200)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    host = f"127.0.0.1:{server.server_port}"
    Thread(target=server.serve_forever, daemon=True).start()
    return f"http://{host}{route}{stage}"


def main() -> None:
    folder = Path(mkdtemp(prefix="mycmux-web-", dir=Path.cwd()))
    marker = uuid4().hex
    sample = folder / "sample.txt"
    sample.write_text(marker, encoding="utf-8")
    asset = sample_url(sample)
    preview = folder / "control.html"
    (folder / "image.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">'
        '<circle cx="32" cy="32" r="30" fill="green"/></svg>', encoding="utf-8",
    )
    next_url = serve("next", page("next", asset, marker))
    first = serve("first", page("first", asset, marker, f'<a href="{next_url}">Next</a>'))
    # The link and script-disabled indicator must work without page JavaScript.
    ready_url = first.rsplit("/", 1)[0] + "/ready"
    controls = (
        '<noscript>SCRIPTS DISABLED</noscript>'
        f'<a href="{ready_url}">Check link</a>'
        '<img src="image.svg" alt="missing image"><video controls src="clip.mp4"></video>'
    )
    preview.write_text(page("preview", asset, marker, controls), encoding="utf-8", newline="\n")
    print("Preview (add a test clip.mp4 beside it):", preview)
    print("Initial browser URL:", first)
    input("Record preview, first and next results, then press Enter to stop. ")


if __name__ == "__main__":
    main()
