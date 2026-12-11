"""回归测试：soundcard 枚举必须在线程内完成 COM 初始化。

模块导入 soundcard 时只在导入线程初始化 COM；HTTP 线程池线程直接枚举会抛
CO_E_NOTINITIALIZED（0x800401f0），异常被吞掉后回环设备全部消失。
"""
from __future__ import annotations

import sys
import threading
from pathlib import Path
from types import SimpleNamespace

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _fake_ctypes(calls: list[int]) -> SimpleNamespace:
    def co_initialize_ex(_reserved, _mode):
        calls.append(threading.get_ident())

    return SimpleNamespace(
        windll=SimpleNamespace(ole32=SimpleNamespace(CoInitializeEx=co_initialize_ex))
    )


def test_com_initialized_once_per_thread(monkeypatch):
    from services import audio

    calls: list[int] = []
    monkeypatch.setattr(audio, "ctypes", _fake_ctypes(calls))
    monkeypatch.setattr(audio.platform, "system", lambda: "Windows")
    monkeypatch.setattr(audio, "_COM_INIT_THREADS", set())

    audio._ensure_com_initialized()
    audio._ensure_com_initialized()
    assert len(calls) == 1

    worker = threading.Thread(target=audio._ensure_com_initialized)
    worker.start()
    worker.join()
    assert len(calls) == 2
    assert calls[0] != calls[1]


def test_com_init_skipped_off_windows(monkeypatch):
    from services import audio

    calls: list[int] = []
    monkeypatch.setattr(audio, "ctypes", _fake_ctypes(calls))
    monkeypatch.setattr(audio.platform, "system", lambda: "Linux")
    monkeypatch.setattr(audio, "_COM_INIT_THREADS", set())

    audio._ensure_com_initialized()

    assert calls == []
    assert audio._COM_INIT_THREADS == set()


def test_loopback_enumeration_initializes_com(monkeypatch):
    import pytest

    from services import audio

    if not getattr(audio, "_HAS_SC", False):
        pytest.skip("soundcard 不可用（Linux CI 无音频后端）")

    calls: list[int] = []
    monkeypatch.setattr(audio, "ctypes", _fake_ctypes(calls))
    monkeypatch.setattr(audio.platform, "system", lambda: "Windows")
    monkeypatch.setattr(audio, "_COM_INIT_THREADS", set())
    monkeypatch.setattr(audio, "_HAS_SC", True)
    monkeypatch.setattr(audio, "_SC_DEVICE_CACHE", {})

    def boom():
        raise RuntimeError("Error 0x800401f0")

    monkeypatch.setattr(
        audio, "_sc", SimpleNamespace(default_speaker=boom, all_speakers=boom)
    )

    result: list[list[dict]] = []
    worker = threading.Thread(target=lambda: result.append(audio._get_sc_loopback_devices()))
    worker.start()
    worker.join()

    assert result == [[]]
    assert len(calls) == 1
