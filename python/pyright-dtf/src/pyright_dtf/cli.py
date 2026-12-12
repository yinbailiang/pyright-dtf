"""Console entry points for the bundled pyright-dtf CLI."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

_cli_dir = Path(__file__).resolve().parent / "_cli"


def _find_node() -> str:
    node = os.environ.get("PYRIGHT_DTF_NODE") or shutil.which("node")
    if node:
        return node

    sys.stderr.write(
        "pyright-dtf requires a Node.js runtime (>= 18) on PATH.\n"
        "Install Node.js or set PYRIGHT_DTF_NODE to the node executable.\n"
    )
    raise SystemExit(1)


def _run(entry_point: str, args: list[str]) -> None:
    entry = _cli_dir / entry_point
    if not entry.is_file():
        sys.stderr.write(
            f"pyright-dtf is not bundled correctly: {entry} is missing.\n"
        )
        raise SystemExit(1)

    raise SystemExit(subprocess.call([_find_node(), str(entry), *args]))


def main() -> None:
    _run("index.js", sys.argv[1:])


def langserver_main() -> None:
    _run("langserver.index.js", sys.argv[1:])
