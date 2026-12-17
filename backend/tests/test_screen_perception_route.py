import asyncio
import os
import sys

import pytest
from fastapi import HTTPException

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import api.assist.routes as routes
import services.screen_perception as screen_perception_pkg
from api.assist.routes import ScreenPerceptionSetting, api_screen_perception, api_screen_perception_status


class FakeThread:
    def __init__(self, running):
        self.running = running

    def is_alive(self):
        return self.running


class FakeService:
    def __init__(self, ok=True):
        self.ok = ok
        self.enabled = False
        self.error = ""
        self._thread = FakeThread(False)
        self._pending_restart = False
        self.calls = []

    def configure(self, **kwargs):
        self.calls.append(("configure", sorted(kwargs)))

    def set_enabled(self, enabled):
        self.calls.append(("set_enabled", enabled))
        if not enabled:
            self.enabled = False
            return True
        if not self.ok:
            self.error = "screen perception unavailable"
            return False
        self.enabled = True
        return True


def test_get_screen_perception_status_reports_enabled_and_running(monkeypatch):
    fake = FakeService()
    fake.enabled = True
    fake._thread = FakeThread(True)
    fake._pending_restart = True
    fake.error = "capture restart pending"
    monkeypatch.setattr(screen_perception_pkg, "screen_perception_service", fake)

    result = asyncio.run(api_screen_perception_status())

    assert result == {
        "ok": True,
        "enabled": True,
        "running": True,
        "pending_restart": True,
        "error": "capture restart pending",
    }
    assert fake.calls == []


def test_get_screen_perception_status_reports_disabled_state(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(screen_perception_pkg, "screen_perception_service", fake)

    result = asyncio.run(api_screen_perception_status())

    assert result == {
        "ok": True,
        "enabled": False,
        "running": False,
        "pending_restart": False,
        "error": "",
    }
    assert fake.calls == []


def test_enable_tunes_service_and_returns_state(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(screen_perception_pkg, "screen_perception_service", fake)

    result = asyncio.run(api_screen_perception(ScreenPerceptionSetting(enabled=True)))

    assert result == {"ok": True, "enabled": True}
    assert ("configure", ["submit"]) in fake.calls
    assert ("set_enabled", True) in fake.calls


def test_enable_failure_maps_to_503(monkeypatch):
    fake = FakeService(ok=False)
    monkeypatch.setattr(screen_perception_pkg, "screen_perception_service", fake)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(api_screen_perception(ScreenPerceptionSetting(enabled=True)))

    assert exc.value.status_code == 503
    assert "screen perception unavailable" in str(exc.value.detail)


def test_disable_does_not_reconfigure(monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(screen_perception_pkg, "screen_perception_service", fake)

    result = asyncio.run(api_screen_perception(ScreenPerceptionSetting(enabled=False)))

    assert result == {"ok": True, "enabled": False}
    assert fake.calls == [("set_enabled", False)]


def test_submit_auto_screen_answer_builds_text_task(monkeypatch):
    calls = {}
    monkeypatch.setattr(routes, "is_paused", lambda: False)
    monkeypatch.setattr(routes, "has_active_answer_work", lambda: False)
    monkeypatch.setattr(routes, "pick_model_index", lambda task, busy: 0)

    def cancel(**kwargs):
        calls["cancel"] = kwargs

    def submit(task):
        calls["task"] = task
        return True

    monkeypatch.setattr(routes, "cancel_answer_work", cancel)
    monkeypatch.setattr(routes, "submit_answer_task", submit)

    assert routes._submit_auto_screen_answer("请简述 TCP 三次握手的过程") is True
    text, image, manual, source, meta = calls["task"]
    assert text == "请简述 TCP 三次握手的过程"
    assert image is None
    assert manual is True
    assert source == "auto_screen"
    assert meta == {"origin": "auto_screen"}
    assert "cancel" not in calls


def test_submit_auto_screen_answer_defers_when_paused(monkeypatch):
    monkeypatch.setattr(routes, "is_paused", lambda: True)
    monkeypatch.setattr(routes, "submit_answer_task", lambda task: pytest.fail("should not submit"))

    assert routes._submit_auto_screen_answer("请简述 TCP 三次握手的过程") is None


def test_submit_auto_screen_answer_defers_while_answer_work_is_active(monkeypatch):
    monkeypatch.setattr(routes, "is_paused", lambda: False)
    monkeypatch.setattr(routes, "has_active_answer_work", lambda: True)
    monkeypatch.setattr(routes, "cancel_answer_work", lambda **kwargs: pytest.fail("must not cancel active answer"))
    monkeypatch.setattr(routes, "submit_answer_task", lambda task: pytest.fail("must defer submission"))

    assert routes._submit_auto_screen_answer("请简述 TCP 三次握手的过程") is None


def test_submit_auto_screen_answer_submits_after_work_becomes_idle(monkeypatch):
    busy = iter([True, False])
    submitted = []
    monkeypatch.setattr(routes, "is_paused", lambda: False)
    monkeypatch.setattr(routes, "has_active_answer_work", lambda: next(busy))
    monkeypatch.setattr(routes, "pick_model_index", lambda task, busy: 0)
    monkeypatch.setattr(routes, "cancel_answer_work", lambda **kwargs: pytest.fail("idle submission must not cancel"))
    monkeypatch.setattr(routes, "submit_answer_task", lambda task: submitted.append(task) or True)

    text = "请简述 TCP 三次握手的过程"
    assert routes._submit_auto_screen_answer(text) is None
    assert routes._submit_auto_screen_answer(text) is True
    assert len(submitted) == 1


def test_submit_auto_screen_answer_returns_false_without_model(monkeypatch):
    monkeypatch.setattr(routes, "is_paused", lambda: False)
    monkeypatch.setattr(routes, "pick_model_index", lambda task, busy: None)
    monkeypatch.setattr(routes, "submit_answer_task", lambda task: pytest.fail("should not submit"))

    assert routes._submit_auto_screen_answer("请简述 TCP 三次握手的过程") is False
