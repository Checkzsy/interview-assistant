import asyncio
import os
import sys
import threading

import pytest
from fastapi import HTTPException

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import services.gesture as gesture_pkg
from api.assist.routes import GestureSetting, api_gesture


class FakeService:
    def __init__(self, ok=True):
        self.ok = ok
        self.enabled = False
        self.error = ""
        self.calls = []
        self.set_enabled_thread_id = None

    def configure(self, **kwargs):
        self.calls.append(("configure", sorted(kwargs)))

    def set_enabled(self, enabled):
        self.set_enabled_thread_id = threading.get_ident()
        self.calls.append(("set_enabled", enabled))
        if not enabled:
            self.enabled = False
            return True
        if not self.ok:
            self.error = "mouse hook unavailable"
            return False
        self.enabled = True
        return True


def test_enable_tunes_service_and_returns_state(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(gesture_pkg, "gesture_service", fake)

    result = asyncio.run(api_gesture(GestureSetting(enabled=True)))

    assert result == {"ok": True, "enabled": True}
    assert ("configure", ["broadcast", "submit"]) in fake.calls
    assert ("set_enabled", True) in fake.calls


def test_enable_failure_maps_to_503(monkeypatch):
    fake = FakeService(ok=False)
    monkeypatch.setattr(gesture_pkg, "gesture_service", fake)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(api_gesture(GestureSetting(enabled=True)))

    assert exc.value.status_code == 503
    assert "mouse hook unavailable" in str(exc.value.detail)


def test_disable_does_not_reconfigure(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(gesture_pkg, "gesture_service", fake)

    result = asyncio.run(api_gesture(GestureSetting(enabled=False)))

    assert result == {"ok": True, "enabled": False}
    assert fake.calls == [("set_enabled", False)]


def test_enable_offloads_blocking_watch_startup(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(gesture_pkg, "gesture_service", fake)

    async def run_route():
        loop_thread_id = threading.get_ident()
        result = await api_gesture(GestureSetting(enabled=True))
        return loop_thread_id, result

    loop_thread_id, result = asyncio.run(run_route())

    assert result == {"ok": True, "enabled": True}
    assert fake.set_enabled_thread_id is not None
    assert fake.set_enabled_thread_id != loop_thread_id
