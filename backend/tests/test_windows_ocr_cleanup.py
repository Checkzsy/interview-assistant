import logging
import os
import queue
import sys
import threading
import time
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services.screen_perception import windows_ocr


class _FakeStdin:
    def __init__(self, fail_flush=False):
        self.commands = []
        self.paths = []
        self.saw_existing = []
        self._fail_flush = fail_flush

    def write(self, text):
        self.commands.append(text)
        path = text.rstrip("\n").split("\t")[-1]
        self.paths.append(path)
        self.saw_existing.append(os.path.exists(path))

    def flush(self):
        if self._fail_flush:
            raise OSError("broken pipe")


class _FakeProc:
    def __init__(self, fail_flush=False):
        self.stdin = _FakeStdin(fail_flush=fail_flush)
        self.killed = False
        self._alive = True

    def poll(self):
        return None if self._alive else 0

    def kill(self):
        self.killed = True
        self._alive = False

    def wait(self, timeout=None):
        return 0


def _worker_with_fake_proc(monkeypatch, proc, timeout=0.05):
    monkeypatch.setattr(
        windows_ocr,
        "os",
        SimpleNamespace(name="nt", close=os.close, remove=os.remove),
    )
    worker = windows_ocr.WindowsOcrWorker(timeout=timeout)
    worker._proc = proc
    return worker


class _FakeClock:
    def __init__(self):
        self.now = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class _ScheduledQueue:
    def __init__(self, clock, items):
        self._clock = clock
        self._items = sorted(items, key=lambda item: item[0])

    def get(self, timeout=None):
        due, value = self._items[0]
        if timeout is not None and due > self._clock.now + timeout:
            self._clock.now += timeout
            raise queue.Empty
        self._clock.now = max(self._clock.now, due)
        return self._items.pop(0)[1]


def test_first_ocr_after_ready_gets_full_timeout(monkeypatch):
    clock = _FakeClock()
    lines = _ScheduledQueue(
        clock,
        [
            (0.0, "__IA_OCR_READY__"),
            (6.0, windows_ocr._BEGIN),
            (6.0, "recognized text"),
            (6.0, windows_ocr._END),
        ],
    )
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=12.0)
    worker._lines = lines
    monkeypatch.setattr(windows_ocr, "time", clock)

    assert worker.recognize("full", 1600) == "recognized text"


def test_region_command_carries_owned_png_path_and_timeout_cleans_it(monkeypatch):
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=0.05)

    with pytest.raises(windows_ocr.OcrUnavailableError, match="超时"):
        worker.recognize("left_half", 1600)

    parts = proc.stdin.commands[0].rstrip("\n").split("\t")
    assert parts[:2] == ["left_half", "1600"]
    assert len(parts) == 3
    assert parts[2].endswith(".png")
    assert proc.stdin.saw_existing == [True]
    assert proc.killed
    assert not os.path.exists(parts[2])


def test_rect_command_carries_owned_png_path_and_success_cleans_it(monkeypatch):
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=0.5)
    worker._lines.put(windows_ocr._BEGIN)
    worker._lines.put("识别结果")
    worker._lines.put(windows_ocr._END)

    result = worker.recognize("rect", 800, rect=(10, 20, 300, 400))

    assert result == "识别结果"
    parts = proc.stdin.commands[0].rstrip("\n").split("\t")
    assert parts[:6] == ["rect", "10", "20", "300", "400", "800"]
    assert len(parts) == 7
    assert parts[6].endswith(".png")
    assert proc.stdin.saw_existing == [True]
    assert not os.path.exists(parts[6])


def test_recognize_deletes_png_when_communication_raises(monkeypatch):
    proc = _FakeProc(fail_flush=True)
    worker = _worker_with_fake_proc(monkeypatch, proc)

    with pytest.raises(windows_ocr.OcrUnavailableError, match="无法与 Windows OCR 通信"):
        worker.recognize("full", 1600)

    assert proc.stdin.saw_existing == [True]
    assert proc.killed
    assert not os.path.exists(proc.stdin.paths[0])


def test_recognize_deletes_png_when_worker_reports_error(monkeypatch):
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=0.5)
    worker._lines.put(windows_ocr._BEGIN)
    worker._lines.put(windows_ocr._ERROR)
    worker._lines.put("ocr failed")
    worker._lines.put(windows_ocr._END)

    with pytest.raises(windows_ocr.OcrUnavailableError, match="ocr failed"):
        worker.recognize("full", 1600)

    assert proc.stdin.saw_existing == [True]
    assert not os.path.exists(proc.stdin.paths[0])


def test_script_disposes_native_resources_before_emitting_end_marker():
    script = windows_ocr._PS_SCRIPT
    loop = script[script.index("while ($true)"):]
    finally_pos = loop.index("} finally {")
    end_pos = loop.index("__IA_OCR_END__")
    assert loop.count("__IA_OCR_END__") == 1
    for dispose in ("$bitmap.Dispose()", "$decoder.Dispose()", "$stream.Dispose()"):
        assert finally_pos < loop.index(dispose) < end_pos


def test_cleanup_retries_failed_unlink_until_success(monkeypatch, tmp_path, caplog):
    image = tmp_path / "frame.png"
    image.write_bytes(b"png")
    attempts = []

    def flaky_remove(path):
        attempts.append(path)
        if len(attempts) < 3:
            raise PermissionError("file still locked")
        os.remove(path)

    monkeypatch.setattr(
        windows_ocr,
        "os",
        SimpleNamespace(name="nt", close=os.close, remove=flaky_remove),
    )
    monkeypatch.setattr(
        windows_ocr,
        "time",
        SimpleNamespace(monotonic=time.monotonic, sleep=lambda _: None),
    )
    with caplog.at_level(logging.WARNING, logger=windows_ocr.__name__):
        windows_ocr._cleanup_image(str(image))

    assert len(attempts) == 3
    assert not image.exists()
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


def test_timeout_cleanup_retries_and_logs_persistent_unlink_failure(monkeypatch, caplog):
    proc = _FakeProc()
    removed = []
    retries = []

    def failing_remove(path):
        removed.append(path)
        raise PermissionError("file still locked")

    monkeypatch.setattr(
        windows_ocr,
        "os",
        SimpleNamespace(name="nt", close=os.close, remove=failing_remove),
    )
    monkeypatch.setattr(
        windows_ocr,
        "time",
        SimpleNamespace(monotonic=time.monotonic, sleep=lambda s: retries.append(s)),
    )
    worker = windows_ocr.WindowsOcrWorker(timeout=0.05)
    worker._proc = proc
    with caplog.at_level(logging.WARNING, logger=windows_ocr.__name__):
        with pytest.raises(windows_ocr.OcrUnavailableError, match="超时"):
            worker.recognize("left_half", 1600)

    leaked = set(removed)
    for path in leaked:
        if os.path.exists(path):
            os.remove(path)
    assert len(leaked) == 1
    assert len(removed) == 5
    assert proc.killed
    warnings = [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert warnings and any(removed[0] in r.getMessage() for r in warnings)


def test_worker_shutdown_closes_process_and_blocks_restart(monkeypatch):
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=0.5)

    worker.shutdown()

    assert proc.killed
    with pytest.raises(windows_ocr.OcrUnavailableError, match="shut down"):
        worker.recognize("full", 1600)
    assert proc.stdin.commands == []


def test_worker_shutdown_returns_while_recognize_is_blocked(monkeypatch):
    proc = _FakeProc()
    worker = _worker_with_fake_proc(monkeypatch, proc, timeout=5.0)
    errors = []

    def run():
        try:
            worker.recognize("full", 1600)
        except Exception as exc:
            errors.append(exc)

    thread = threading.Thread(target=run)
    thread.start()
    try:
        deadline = time.monotonic() + 2.0
        while not proc.stdin.commands and time.monotonic() < deadline:
            time.sleep(0.005)
        assert proc.stdin.commands

        started = time.monotonic()
        worker.shutdown()
        assert time.monotonic() - started < 0.5
        assert proc.killed

        worker._lines.put("")
        thread.join(timeout=2.0)
        assert not thread.is_alive()
        assert errors and isinstance(errors[0], windows_ocr.OcrUnavailableError)
    finally:
        worker._lines.put("")
        thread.join(timeout=2.0)


def test_service_shutdown_initiates_ocr_shutdown_when_poll_thread_blocked(monkeypatch):
    from core import config as config_module
    from services.screen_perception import service as service_module
    from services.screen_perception.service import ScreenPerceptionService

    entered = threading.Event()
    release = threading.Event()
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=0.0,
        ),
    )
    monkeypatch.setattr(service_module, "_SHUTDOWN_JOIN_TIMEOUT", 0.05)

    def blocked_ocr(region, edge):
        entered.set()
        release.wait(timeout=5.0)
        return ""

    svc = ScreenPerceptionService(
        interval=10,
        ocr_fn=blocked_ocr,
        capture_fn=lambda region, edge: "",
        vision_fn=lambda image: "",
        session_texts_fn=lambda: [],
    )
    shutdown_calls = []
    svc._shutdown_ocr = lambda: shutdown_calls.append(1)
    old_thread = None
    try:
        assert svc.set_enabled(True)
        old_thread = svc._thread
        assert old_thread is not None
        assert entered.wait(timeout=2.0)

        started = time.monotonic()
        svc.shutdown()
        assert time.monotonic() - started < 0.5
        assert shutdown_calls == [1]
        assert not svc.enabled
        assert old_thread.is_alive()
    finally:
        release.set()
        if old_thread is not None:
            old_thread.join(timeout=2.0)
