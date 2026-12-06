"""Windows 鼠标钩子线程的生命周期：只替换 SetWindowsHookExW/UnhookWindowsHookEx，
消息循环、PostThreadMessageW 与线程消息队列全部走真实 Win32。"""
import ctypes
import os
import sys
import threading
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows only")

from services.gesture.mouse_watch import MouseWatch  # noqa: E402


class FakeFunc:
    """模拟 ctypes 函数对象：_run 会写 restype/argtypes。"""

    def __init__(self, impl):
        self._impl = impl
        self.restype = None
        self.argtypes = None

    def __call__(self, *args):
        return self._impl(*args)


class HookStub:
    def __init__(self, delay=0.0, handle=12345):
        self.delay = delay
        self.handle = handle
        self.unhooked = []

    def install(self, *args):
        if self.delay:
            time.sleep(self.delay)
        return self.handle

    def unhook(self, handle):
        self.unhooked.append(handle)
        return 1


@pytest.fixture()
def user32(monkeypatch):
    stub = HookStub()
    lib = ctypes.windll.user32
    monkeypatch.setattr(lib, "SetWindowsHookExW", FakeFunc(stub.install))
    monkeypatch.setattr(lib, "UnhookWindowsHookEx", FakeFunc(stub.unhook))
    return stub


def test_start_then_stop_unhooks(user32):
    watch = MouseWatch(lambda x, y: None)
    assert watch.start(timeout=2.0) is True
    watch.stop()
    assert user32.unhooked == [user32.handle]
    assert watch._hook is None
    assert watch._thread is not None and watch._thread.is_alive() is False


def test_stop_during_install_unhooks_and_reports_failure(user32):
    user32.delay = 0.3
    watch = MouseWatch(lambda x, y: None)
    stopper = threading.Timer(0.1, watch.stop)
    stopper.start()
    try:
        assert watch.start(timeout=2.0) is False
    finally:
        stopper.join()
    assert user32.unhooked == [user32.handle]
    assert watch._hook is None


def test_install_failure_reports_error(monkeypatch):
    lib = ctypes.windll.user32
    monkeypatch.setattr(lib, "SetWindowsHookExW", FakeFunc(lambda *args: 0))
    watch = MouseWatch(lambda x, y: None)
    assert watch.start(timeout=2.0) is False
    assert "SetWindowsHookEx failed" in watch.error
