import importlib.util
import os
import sys
from pathlib import Path
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[2]
QUICK_START = ROOT / "quick-start.py"


def load_quick_start():
    spec = importlib.util.spec_from_file_location("quick_start", QUICK_START)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def test_find_npm_prefers_cmd_on_windows(monkeypatch):
    quick_start = load_quick_start()
    monkeypatch.setattr(quick_start.os, "name", "nt")
    candidates = {"npm.cmd": r"C:\Node\npm.cmd", "npm": r"C:\Node\npm"}
    monkeypatch.setattr(quick_start.shutil, "which", candidates.get)

    assert quick_start._find_npm() == candidates["npm.cmd"]


def test_find_node_prefers_cmd_on_windows(monkeypatch):
    quick_start = load_quick_start()
    monkeypatch.setattr(quick_start.os, "name", "nt")
    candidates = {"node.cmd": r"C:\Node\node.cmd", "node": r"C:\Node\node"}
    monkeypatch.setattr(quick_start.shutil, "which", candidates.get)

    assert quick_start._find_node() == candidates["node.cmd"]


def test_check_node_version_accepts_node_26(monkeypatch):
    quick_start = load_quick_start()
    monkeypatch.setattr(quick_start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        quick_start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v26.1.0\n", stderr=""),
    )

    assert quick_start._check_node_version() is True


def test_install_dependencies_rejects_old_node_before_install(monkeypatch):
    quick_start = load_quick_start()
    calls = []
    monkeypatch.setattr(quick_start, "_find_node", lambda: "node")
    monkeypatch.setattr(quick_start, "_find_npm", lambda: "npm")

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return SimpleNamespace(returncode=0, stdout="v20.19.0\n", stderr="")

    monkeypatch.setattr(quick_start.subprocess, "run", fake_run)

    assert quick_start.install_dependencies() is False
    assert calls == [["node", "--version"]]


def test_check_node_version_reports_missing_node_distinctly(monkeypatch, capsys):
    quick_start = load_quick_start()
    monkeypatch.setattr(quick_start, "_find_node", lambda: None)

    assert quick_start._check_node_version() is False
    missing_output = capsys.readouterr().out
    assert "未找到 Node.js" in missing_output

    monkeypatch.setattr(quick_start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        quick_start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v20.19.0\n", stderr=""),
    )
    assert quick_start._check_node_version() is False
    old_version_output = capsys.readouterr().out
    assert "Node.js 版本过低" in old_version_output
    assert old_version_output != missing_output


def test_main_skip_install_rejects_missing_node_before_launch(monkeypatch, capsys):
    quick_start = load_quick_start()
    launches = []
    monkeypatch.setattr(quick_start, "_find_node", lambda: None)
    monkeypatch.setattr(
        quick_start,
        "launch_start_command",
        lambda *args, **kwargs: launches.append((args, kwargs)),
    )

    assert quick_start.main(["--skip-install"]) == 1
    assert "未找到 Node.js" in capsys.readouterr().out
    assert launches == []


def test_main_skip_install_rejects_old_node_before_launch(monkeypatch, capsys):
    quick_start = load_quick_start()
    launches = []
    monkeypatch.setattr(quick_start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        quick_start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v20.19.0\n", stderr=""),
    )
    monkeypatch.setattr(
        quick_start,
        "launch_start_command",
        lambda *args, **kwargs: launches.append((args, kwargs)),
    )

    assert quick_start.main(["--skip-install"]) == 1
    assert "Node.js 版本过低" in capsys.readouterr().out
    assert launches == []


def test_main_skip_install_launches_with_supported_node(monkeypatch):
    quick_start = load_quick_start()
    launches = []
    monkeypatch.setattr(quick_start, "_find_node", lambda: "node")
    monkeypatch.setattr(
        quick_start.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="v26.1.0\n", stderr=""),
    )
    monkeypatch.setattr(
        quick_start,
        "launch_start_command",
        lambda *args, **kwargs: launches.append((args, kwargs)) or 0,
    )

    assert quick_start.main(["--skip-install", "--port", "9090"]) == 0
    assert launches == [((["--port", "9090"],), {"foreground": False})]


def test_build_start_command_preserves_port_and_adds_rebuild():
    quick_start = load_quick_start()

    cmd = quick_start.build_start_command(["--port", "9090"])

    assert cmd == [
        sys.executable,
        os.path.join(str(ROOT), "start.py"),
        "--mode",
        "desktop",
        "--rebuild",
        "--port",
        "9090",
    ]


def test_install_dependencies_runs_python_and_frontend_installs(monkeypatch):
    quick_start = load_quick_start()
    calls = []

    monkeypatch.setattr(quick_start, "_find_npm", lambda: "npm")
    monkeypatch.setattr(quick_start, "_check_node_version", lambda: True)

    def fake_run(cmd, cwd=None, check=False):
        calls.append((cmd, cwd))

        class Result:
            returncode = 0

        return Result()

    monkeypatch.setattr(quick_start.subprocess, "run", fake_run)

    assert quick_start.install_dependencies() is True
    assert calls == [
        ([sys.executable, "-m", "pip", "install", "-r", quick_start.REQUIREMENTS], quick_start.ROOT),
        (["npm", "install"], quick_start.FRONTEND_DIR),
    ]


def test_launch_start_command_hides_windows_console(monkeypatch):
    quick_start = load_quick_start()
    popen_calls = []
    hide_calls = []
    wait_calls = []

    monkeypatch.setattr(quick_start, "_is_windows", lambda: True)
    monkeypatch.setattr(quick_start, "_hidden_creationflags", lambda: 1234)
    monkeypatch.setattr(quick_start, "_hide_console_window", lambda: hide_calls.append(True))
    monkeypatch.setattr(quick_start, "_wait_for_app_ready", lambda port: wait_calls.append(port) or True)

    def fake_popen(cmd, **kwargs):
        popen_calls.append((cmd, kwargs))

        class Proc:
            pass

        return Proc()

    monkeypatch.setattr(quick_start.subprocess, "Popen", fake_popen)

    assert quick_start.launch_start_command(["--port", "9090"]) == 0
    assert popen_calls[0][0] == quick_start.build_start_command(["--port", "9090"])
    assert popen_calls[0][1]["cwd"] == quick_start.ROOT
    assert popen_calls[0][1]["creationflags"] == 1234
    assert popen_calls[0][1]["env"][quick_start.HIDE_CONSOLE_ENV] == "1"
    assert popen_calls[0][1]["stdin"] == quick_start.subprocess.DEVNULL
    assert popen_calls[0][1]["stdout"] == quick_start.subprocess.DEVNULL
    assert popen_calls[0][1]["stderr"] == quick_start.subprocess.DEVNULL
    assert wait_calls == [9090]
    assert hide_calls == [True]


def test_launch_start_command_keeps_console_when_ready_wait_times_out(monkeypatch):
    quick_start = load_quick_start()
    hide_calls = []

    monkeypatch.setattr(quick_start, "_is_windows", lambda: True)
    monkeypatch.setattr(quick_start.subprocess, "Popen", lambda *args, **kwargs: object())
    monkeypatch.setattr(quick_start, "_wait_for_app_ready", lambda port: False)
    monkeypatch.setattr(quick_start, "_hide_console_window", lambda: hide_calls.append(True))

    assert quick_start.launch_start_command([]) == 0
    assert hide_calls == []


def test_extract_port_supports_separate_and_equals_forms():
    quick_start = load_quick_start()

    assert quick_start._extract_port(["--port", "9090"]) == 9090
    assert quick_start._extract_port(["--port=19090"]) == 19090
    assert quick_start._extract_port(["--port", "bad"]) == 18080
    assert quick_start._extract_port([]) == 18080


def test_launch_start_command_foreground_uses_blocking_call(monkeypatch):
    quick_start = load_quick_start()
    calls = []

    monkeypatch.setattr(quick_start, "_is_windows", lambda: True)

    def fake_call(cmd, cwd=None):
        calls.append((cmd, cwd))
        return 7

    monkeypatch.setattr(quick_start.subprocess, "call", fake_call)

    assert quick_start.launch_start_command(["--port", "9090"], foreground=True) == 7
    assert calls == [(quick_start.build_start_command(["--port", "9090"]), quick_start.ROOT)]
