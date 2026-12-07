from __future__ import annotations

from pathlib import Path
import sys
import threading
import time

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.audio import AudioCapture  # noqa: E402


class FakeStream:
    def __init__(self, active: bool = True):
        self.active = active
        self.stopped = False
        self.closed = False

    def stop(self) -> None:
        self.stopped = True

    def close(self) -> None:
        self.closed = True


def make_running_capture(device_id: int = 1, active: bool = False) -> AudioCapture:
    capture = AudioCapture()
    capture._running = True
    capture._owner = "assist"
    capture._watchdog_device_id = device_id
    capture._watchdog_mic_compat = False
    capture._last_audio_cb_monotonic = capture._monotonic()
    capture._stream = FakeStream(active=active)
    return capture


def test_watchdog_tick_healthy_stream_emits_nothing():
    capture = make_running_capture(active=True)
    events: list[dict] = []
    capture.on_device_event = events.append

    assert capture._mic_watchdog_tick() is True
    assert events == []


def test_watchdog_tick_inactive_stream_recovers_and_emits_events():
    capture = make_running_capture(active=False)
    events: list[dict] = []
    capture.on_device_event = events.append
    capture._try_reopen_mic = lambda force=False: True  # type: ignore[method-assign]

    assert capture._mic_watchdog_tick() is True
    types = [event["type"] for event in events]
    assert types == ["mic_device_lost", "mic_device_recovered"]
    assert events[0]["device_id"] == 1
    assert events[0]["owner"] == "assist"
    assert capture._device_lost is False


def test_watchdog_tick_reports_failure_after_three_open_failures():
    capture = make_running_capture(active=False)
    events: list[dict] = []
    capture.on_device_event = events.append
    capture._try_reopen_mic = lambda force=False: False  # type: ignore[method-assign]
    # 让重试循环在第 3 次等待时收到停止信号，避免真实 sleep
    wait_calls = {"n": 0}
    original_set = capture._watchdog_stop.set

    def fake_wait(timeout=None):
        wait_calls["n"] += 1
        if wait_calls["n"] >= 3:
            original_set()
            return True
        return False

    capture._watchdog_stop.wait = fake_wait  # type: ignore[method-assign]

    assert capture._mic_watchdog_tick() is False
    types = [event["type"] for event in events]
    assert types == ["mic_device_lost", "mic_device_failed"]
    assert wait_calls["n"] == 3


def test_watchdog_tick_stale_callback_reopens_even_if_stream_active():
    capture = make_running_capture(active=True)
    old_stream = capture._stream
    events: list[dict] = []
    capture.on_device_event = events.append
    # 回调时间戳被冻结在 20 秒前 → stale
    capture._monotonic = lambda: capture._last_audio_cb_monotonic + 20.0
    opened: list[int] = []

    def open_stream(device_id, mic_compatibility_mode=False):
        opened.append(device_id)
        capture._stream = FakeStream(active=True)

    capture._start_sounddevice = open_stream  # type: ignore[method-assign]

    assert capture._mic_watchdog_tick() is True
    # 旧实现 _try_reopen_mic 在 :600 直接短路返回 True，永远不会真正重开
    assert opened == [1]
    assert old_stream.stopped is True
    assert old_stream.closed is True
    assert [event["type"] for event in events] == ["mic_device_lost", "mic_device_recovered"]


def test_try_reopen_mic_closes_inactive_stream_before_reopen():
    capture = make_running_capture(active=False)
    old_stream = capture._stream
    opened: list[int] = []

    def open_stream(device_id, mic_compatibility_mode=False):
        opened.append(device_id)
        capture._stream = FakeStream(active=True)

    capture._start_sounddevice = open_stream  # type: ignore[method-assign]

    assert capture._try_reopen_mic() is True
    assert opened == [1]
    assert old_stream.stopped is True
    assert old_stream.closed is True
    assert capture._stream is not old_stream


def test_try_reopen_mic_keeps_active_stream_without_force():
    capture = make_running_capture(active=True)
    old_stream = capture._stream
    opened: list[int] = []

    def open_stream(device_id, mic_compatibility_mode=False):
        opened.append(device_id)

    capture._start_sounddevice = open_stream  # type: ignore[method-assign]

    assert capture._try_reopen_mic() is True
    assert opened == []
    assert old_stream.closed is False


def test_try_reopen_mic_restores_running_flag_on_open_failure():
    capture = make_running_capture(active=False)

    def failing_open(device_id, mic_compatibility_mode=False):
        raise RuntimeError("无法查询麦克风设备: unplugged")

    capture._start_sounddevice = failing_open  # type: ignore[method-assign]

    with capture._lock:
        pass

    assert capture._try_reopen_mic() is False
    # 关键：_running 不应被置 False，否则看门狗和会话状态都断掉
    assert capture._running is True


def test_try_reopen_mic_success_reopens_stream():
    capture = make_running_capture(active=False)
    opened = {"device_id": None}

    def fake_open(device_id, mic_compatibility_mode=False):
        opened["device_id"] = device_id
        capture._stream = FakeStream(active=True)

    capture._start_sounddevice = fake_open  # type: ignore[method-assign]

    assert capture._try_reopen_mic() is True
    assert opened["device_id"] == 1


def test_emit_device_event_handler_exception_is_swallowed():
    capture = make_running_capture(active=True)

    def bad_handler(event):
        raise ValueError("handler boom")

    capture.on_device_event = bad_handler

    # 不应抛出
    capture._emit_device_event({"type": "mic_device_lost", "device_id": 1, "owner": None})


def test_start_mic_watchdog_spawns_thread_and_stop_joins_it():
    capture = AudioCapture()
    capture._running = True
    capture._owner = "assist"
    capture._watchdog_device_id = 1
    capture._last_audio_cb_monotonic = capture._monotonic()
    capture._stream = FakeStream(active=True)

    capture._start_mic_watchdog()
    thread = capture._watchdog_thread
    assert thread is not None and thread.is_alive()

    # 重复 start 不应生成第二个线程
    capture._start_mic_watchdog()
    assert capture._watchdog_thread is thread

    capture.stop(owner=None)
    assert capture._watchdog_stop.is_set()
    assert capture._watchdog_thread is None
    assert not thread.is_alive()
    assert capture._device_lost is False


def test_watchdog_tick_exits_when_stop_set():
    capture = make_running_capture(active=False)
    capture._watchdog_stop.set()

    assert capture._mic_watchdog_tick() is False


def test_watchdog_tick_skips_when_not_running():
    capture = AudioCapture()
    capture._running = False
    capture._watchdog_device_id = 1
    events: list[dict] = []
    capture.on_device_event = events.append

    assert capture._mic_watchdog_tick() is True
    assert events == []


def test_watchdog_tick_stale_reopen_failure_emits_failed_and_keeps_session_alive():
    capture = make_running_capture(active=True)
    capture._last_audio_cb_monotonic = (
        capture._monotonic() - capture.MIC_WATCHDOG_STALE_SECONDS - 1.0
    )
    old_stream = capture._stream
    events: list[dict] = []
    capture.on_device_event = events.append
    attempts: list[int] = []

    def failing_open(device_id: int, mic_compatibility_mode: bool = False):
        attempts.append(device_id)
        raise RuntimeError("boom")

    capture._start_sounddevice = failing_open  # type: ignore[method-assign]

    def stop_when_exhausted(timeout=None):
        # 生产循环只在 stop 事件被置位时退出；重试期间失败的次数不终止循环。
        if len(attempts) >= capture.MIC_WATCHDOG_MAX_OPEN_FAILURES:
            capture._watchdog_stop.set()
        return capture._watchdog_stop.is_set()

    capture._watchdog_stop.wait = stop_when_exhausted  # type: ignore[method-assign]

    assert capture._mic_watchdog_tick() is False
    types = [event["type"] for event in events]
    assert types == ["mic_device_lost", "mic_device_failed"]
    assert attempts == [1] * capture.MIC_WATCHDOG_MAX_OPEN_FAILURES
    assert old_stream.stopped is True
    assert old_stream.closed is True
    assert capture._stream is None
    assert capture._running is True
    assert capture._device_lost is True
