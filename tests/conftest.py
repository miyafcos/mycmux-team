"""Do not let a test process act on the terminal that started pytest."""
from __future__ import annotations

import os

import pytest


# These select test inputs, not a running pane or its runtime directory.
_TEST_CONTROLS = {"MYCMUX_CONTRACT_ROOT", "MYCMUX_REQUIRE_PS51", "MYCMUX_TEST_BASH"}


def pytest_configure(config: pytest.Config) -> None:
    # Some modules capture os.environ or start a subprocess during collection.
    # Scrub before import. Fixtures can then supply their own pane and runtime.
    patch = pytest.MonkeyPatch()
    config.add_cleanup(patch.undo)
    for key in tuple(os.environ):
        name = key.upper()
        if name == "__CMUX_LAUNCHER_DONE" or (name.startswith("MYCMUX_") and name not in _TEST_CONTROLS):
            patch.delenv(key)
