"""Launcher behaviour when backend dependencies are missing.

A managed backend child must fail directly when uvicorn is absent.  The old
fallback silently re-launched a subprocess, which detached the real server
from Electron's stdin EOF lifeline.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def test_launcher_imports_when_uvicorn_is_absent_without_creating_stub(monkeypatch):
    import start  # noqa: F401 - the launcher must be importable to even run

    # None in sys.modules makes `import uvicorn` raise ImportError, and it
    # proves the launcher does not install a fake module in its place.
    monkeypatch.setitem(sys.modules, "uvicorn", None)

    spec = importlib.util.spec_from_file_location("start_without_uvicorn", ROOT / "start.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)

    assert module.uvicorn is None
    assert sys.modules["uvicorn"] is None
    assert module.get_local_ip()


def test_launcher_prefers_npm_cmd_on_windows(monkeypatch):
    import start

    monkeypatch.setattr(start.platform, "system", lambda: "Windows")
    candidates = {"npm.cmd": r"C:\Node\npm.cmd", "npm": r"C:\Node\npm"}
    monkeypatch.setattr(start.shutil, "which", candidates.get)

    assert start._find_npm() == candidates["npm.cmd"]


def test_launcher_prefers_node_cmd_on_windows(monkeypatch):
    import start

    monkeypatch.setattr(start.platform, "system", lambda: "Windows")
    candidates = {"node.cmd": r"C:\Node\node.cmd", "node": r"C:\Node\node"}
    monkeypatch.setattr(start.shutil, "which", candidates.get)

    assert start._find_node() == candidates["node.cmd"]


def test_launcher_accepts_node_26(monkeypatch):
    import start

    monkeypatch.setattr(start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v26.1.0\n", stderr=""),
    )

    assert start._check_node_version() is True


def test_launcher_rejects_old_node_before_frontend_commands(monkeypatch):
    import start

    calls = []
    monkeypatch.setattr(start, "_find_node", lambda: "node")
    monkeypatch.setattr(start, "_find_npm", lambda: "npm")
    monkeypatch.setattr(start.os.path, "isdir", lambda _path: False)

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return SimpleNamespace(returncode=0, stdout="v20.19.0\n", stderr="")

    monkeypatch.setattr(start.subprocess, "run", fake_run)

    assert start.build_frontend(force=True) is False
    assert calls == [["node", "--version"]]


def test_launcher_reports_missing_node_distinctly(monkeypatch, capsys):
    import start

    monkeypatch.setattr(start, "_find_node", lambda: None)

    assert start._check_node_version() is False
    missing_output = capsys.readouterr().out
    assert "未找到 Node.js" in missing_output

    monkeypatch.setattr(start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v20.19.0\n", stderr=""),
    )
    assert start._check_node_version() is False
    old_version_output = capsys.readouterr().out
    assert "Node.js 版本过低" in old_version_output
    assert old_version_output != missing_output


def test_launcher_node_help_recommends_node_26_and_nvmrc(capsys):
    import start

    start._print_node_help()

    output = capsys.readouterr().out
    assert "Node.js 26+" in output
    assert ".nvmrc" in output
    assert "apt install nodejs" not in output
    assert "dnf install nodejs" not in output


def test_launcher_prefers_npx_cmd_on_windows(monkeypatch):
    import start

    monkeypatch.setattr(start.platform, "system", lambda: "Windows")
    candidates = {"npx.cmd": r"C:\Node\npx.cmd", "npx": r"C:\Node\npx"}
    monkeypatch.setattr(start.shutil, "which", candidates.get)

    assert start._find_npx() == candidates["npx.cmd"]


def test_hosted_backend_without_uvicorn_fails_clearly_without_subprocess_fallback(monkeypatch):
    import start

    monkeypatch.setattr(start, "uvicorn", None)
    monkeypatch.setenv("IA_MANAGED_BACKEND", "1")
    monkeypatch.setattr(start, "ensure_port_free", lambda *_args: None)
    calls = []
    monkeypatch.setattr(start.subprocess, "run", lambda *args, **kwargs: calls.append((args, kwargs)))
    monkeypatch.setattr(
        start.importlib,
        "import_module",
        lambda _name: (_ for _ in ()).throw(ImportError("missing")),
    )

    with pytest.raises(SystemExit) as excinfo:
        start.start_server("127.0.0.1", 18080)

    assert excinfo.value.code == 1
    assert calls == []
