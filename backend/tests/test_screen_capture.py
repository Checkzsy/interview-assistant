"""截屏子进程：打包后没有独立 python 解释器与 .py 脚本，必须复用 backend.exe 的 worker 模式。"""
from __future__ import annotations

import json
import sys
import types

import pytest

from services.capture import ScreenCaptureError
from services.capture import screen_capture as capture_mod


class _Completed:
    def __init__(self, returncode: int = 0, stdout: bytes = b"", stderr: bytes = b""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def _capture_run(monkeypatch, stdout: bytes) -> list[dict]:
    calls: list[dict] = []

    def fake_run(**kwargs):
        calls.append(kwargs)
        return _Completed(stdout=stdout)

    monkeypatch.setattr(capture_mod.subprocess, "run", fake_run)
    return calls


_PAYLOAD = b'{"data":"' + b"a" * 120 + b'","mime":"image/png"}'


def test_frozen_backend_reuses_its_own_exe_in_capture_worker_mode(monkeypatch):
    calls = _capture_run(monkeypatch, _PAYLOAD)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", r"C:\App\backend.exe")

    url = capture_mod.capture_primary_region_data_url("full", 800)

    assert url == "data:image/png;base64," + "a" * 120
    assert calls[0]["args"] == [r"C:\App\backend.exe", "--screen-capture-worker", "full", "800"]


def test_source_mode_still_runs_the_worker_script_directly(monkeypatch):
    calls = _capture_run(monkeypatch, _PAYLOAD)
    monkeypatch.setattr(sys, "frozen", False, raising=False)

    capture_mod.capture_primary_region_data_url("left_half", 1600)

    args = calls[0]["args"]
    assert args[0] == sys.executable
    assert args[1].endswith("_screen_capture_worker.py")
    assert args[2:] == ["left_half", "1600"]


def test_source_mode_reports_a_missing_worker_script(monkeypatch):
    monkeypatch.setattr(sys, "frozen", False, raising=False)
    monkeypatch.setattr(capture_mod, "__file__", r"C:\repo\missing\screen_capture.py")

    with pytest.raises(ScreenCaptureError, match="截屏子进程脚本缺失"):
        capture_mod.capture_primary_region_data_url()


def test_entrypoint_runs_the_capture_worker_without_starting_the_server(monkeypatch):
    import entrypoint
    from services.capture import _screen_capture_worker

    recorded: list[list[str]] = []
    monkeypatch.setattr(_screen_capture_worker, "main", lambda argv=None: recorded.append(list(argv or [])))
    monkeypatch.setattr(sys, "argv", ["backend.exe", "--screen-capture-worker", "top_half", "640"])

    def boom(*_args, **_kwargs):
        raise AssertionError("capture worker mode must not start uvicorn")

    monkeypatch.setattr("core.server_runner.run_managed", boom)

    entrypoint.main()

    assert recorded == [["top_half", "640"]]


def test_rect_capture_spawns_worker_with_absolute_geometry(monkeypatch):
    calls = _capture_run(monkeypatch, _PAYLOAD)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", r"C:\App\backend.exe")

    url = capture_mod.capture_rect_data_url(10, 20, 300, 200, 900)

    assert url.startswith("data:image/png;base64,")
    assert calls[0]["args"] == [
        r"C:\App\backend.exe",
        "--screen-capture-worker",
        "rect",
        "10",
        "20",
        "300",
        "200",
        "900",
    ]


@pytest.mark.parametrize("rect", [(0, 0, 0, 10), (0, 0, 10, 0), (0, 0, 10001, 10), (200000, 0, 10, 10)])
def test_rect_capture_rejects_invalid_geometry(monkeypatch, rect):
    _capture_run(monkeypatch, _PAYLOAD)
    with pytest.raises(ScreenCaptureError, match="截图区域无效"):
        capture_mod.capture_rect_data_url(*rect)


def test_worker_main_grabs_the_requested_rect(monkeypatch, capsys):
    from services.capture import _screen_capture_worker as worker

    grabbed: list[dict] = []

    class _Shot:
        rgb = b""
        size = (100, 80)

    class _Sct:
        monitors = [None, {"left": 0, "top": 0, "width": 100, "height": 80}]

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def grab(self, region):
            grabbed.append(region)
            return _Shot

    fake_mss = types.ModuleType("mss")
    fake_tools = types.ModuleType("mss.tools")
    fake_mss.tools = fake_tools
    fake_mss.mss = lambda: _Sct()
    monkeypatch.setitem(sys.modules, "mss", fake_mss)
    monkeypatch.setitem(sys.modules, "mss.tools", fake_tools)
    monkeypatch.setattr(worker, "_encode_capture", lambda rgb, size, limit: {"data": "y", "mime": "image/png"})

    worker.main(["rect", "10", "20", "300", "200", "900"])

    assert grabbed == [{"left": 10, "top": 20, "width": 300, "height": 200}]
    assert json.loads(capsys.readouterr().out) == {"data": "y", "mime": "image/png"}


def test_worker_main_rejects_invalid_rect(capsys):
    from services.capture import _screen_capture_worker as worker

    with pytest.raises(SystemExit) as exc:
        worker.main(["rect", "1", "2", "0", "5", "800"])
    assert exc.value.code == 4
    assert "invalid rect" in capsys.readouterr().err


def test_worker_main_reads_the_region_from_its_argument_list(monkeypatch, capsys):
    from services.capture import _screen_capture_worker as worker

    grabbed: list[dict] = []

    class _Shot:
        rgb = b""
        size = (100, 80)

    class _Sct:
        monitors = [None, {"left": 0, "top": 0, "width": 100, "height": 80}]

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def grab(self, region):
            grabbed.append(region)
            return _Shot

    fake_mss = types.ModuleType("mss")
    fake_tools = types.ModuleType("mss.tools")
    fake_mss.tools = fake_tools
    fake_mss.mss = lambda: _Sct()
    monkeypatch.setitem(sys.modules, "mss", fake_mss)
    monkeypatch.setitem(sys.modules, "mss.tools", fake_tools)
    monkeypatch.setattr(worker, "_encode_capture", lambda rgb, size, limit: {"data": "x", "mime": "image/png"})

    worker.main(["right_half", "0"])

    assert grabbed[0]["left"] == 50
    assert grabbed[0]["width"] == 50
    assert json.loads(capsys.readouterr().out) == {"data": "x", "mime": "image/png"}
