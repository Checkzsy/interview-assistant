from __future__ import annotations

import importlib
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

sound_test = importlib.import_module("api.assist.sound_test")
ws = importlib.import_module("api.realtime.ws")


@pytest.fixture
def diagnostic(monkeypatch, tmp_path):
    monkeypatch.setenv("IA_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("IA_CONFIG_PATH", str(tmp_path / "config.json"))
    events, threads, timers = [], [], []

    class DeferredThread:
        def __init__(self, *, target, args=(), **kwargs):
            self.target, self.args = target, args
            threads.append(self)

        def start(self):
            pass

        def run(self):
            self.target(*self.args)

    class ManualTimer:
        def __init__(self, interval, function, args=(), kwargs=None):
            self.interval, self.function, self.args = interval, function, args
            self.started = self.cancelled = False
            timers.append(self)

        def start(self):
            self.started = True

        def cancel(self):
            self.cancelled = True

        def fire(self):
            return self.function(*self.args)

    class FakeCapture:
        SAMPLE_RATE = 16000

        def start(self, device_id):
            pass

        def stop(self):
            pass

        @staticmethod
        def compute_energy(audio):
            return 0.1

    cfg = SimpleNamespace(
        active_model=0,
        models=[SimpleNamespace(name="text", model="text-model", api_key="test", enabled=True, supports_vision=False)],
    )
    monkeypatch.setattr(sound_test, "_running", False)
    monkeypatch.setattr(sound_test, "_status", {"running": False, "steps": {}})
    monkeypatch.setattr(sound_test.threading, "Thread", DeferredThread)
    monkeypatch.setattr(sound_test.threading, "Timer", ManualTimer)
    monkeypatch.setattr(sound_test, "broadcast", events.append)
    monkeypatch.setattr(sound_test, "get_config", lambda: cfg)
    monkeypatch.setattr(sound_test, "get_model_health", lambda index: None, raising=False)
    monkeypatch.setattr(sound_test, "AudioCapture", FakeCapture)
    monkeypatch.setattr(sound_test.time, "sleep", lambda seconds: None)
    monkeypatch.setattr(sound_test, "build_system_prompt", lambda **kwargs: "system")
    monkeypatch.setattr(sound_test, "transcribe_with_fallback", lambda *args, **kwargs: sound_test.PREFLIGHT_EXPECTED_PHRASE)
    monkeypatch.setattr(
        sound_test, "collect_capture_audio_during_playback",
        lambda *args, **kwargs: (np.ones(1600, dtype=np.float32), 0.1),
    )
    monkeypatch.setattr(sound_test, "chat_stream_single_model", lambda *args, **kwargs: iter([("text", "test answer")]))
    monkeypatch.setattr(ws, "ws_clients", {object()})
    return SimpleNamespace(cfg=cfg, events=events, threads=threads, timers=timers)


def test_timeout_releases_running_and_old_watchdog_cannot_expire_retry(diagnostic):
    assert sound_test.start_preflight(1)
    assert len(diagnostic.timers) == 1
    timer = diagnostic.timers[0]
    assert timer.started
    assert timer.fire() is True
    status = sound_test.get_preflight_status()
    assert status["running"] is False
    assert sound_test._running is False
    assert "180 秒" in status["error"]
    assert status["steps"]["error"]["status"] == "fail"
    assert any(event["step"] == "error" for event in diagnostic.events)
    assert sound_test.start_preflight(1)
    retry = sound_test.get_preflight_status()
    assert timer.fire() is False
    assert sound_test.get_preflight_status() == retry
    diagnostic.threads[0].run()
    assert sound_test.get_preflight_status() == retry


def test_cancel_drops_late_stream_chunk_and_preserves_retry(monkeypatch, diagnostic):
    observed = []

    def stream(*args, abort_check=None, **kwargs):
        assert callable(abort_check)
        assert not abort_check()
        assert sound_test.cancel_preflight() is True
        cancelled = sound_test.get_preflight_status()
        assert cancelled["cancelled"] is True
        assert cancelled["running"] is False
        assert abort_check()
        assert sound_test.start_preflight(1)
        observed.append(sound_test.get_preflight_status())
        yield "text", "迟到的回答"

    monkeypatch.setattr(sound_test, "chat_stream_single_model", stream)
    assert sound_test.start_preflight(1)
    diagnostic.threads[0].run()
    assert observed
    assert sound_test.get_preflight_status() == observed[0]
    assert sound_test._running is True
    assert not any(event["step"] == "done" for event in diagnostic.events)


@pytest.mark.parametrize("clients, expected", [(0, "fail"), (1, "pass")])
def test_ws_step_probes_connected_clients(monkeypatch, diagnostic, clients, expected):
    monkeypatch.setattr(ws, "ws_clients", {object() for _ in range(clients)})
    assert sound_test.start_preflight(1)
    diagnostic.threads[0].run()
    status = sound_test.get_preflight_status()
    assert status["steps"]["ws"]["status"] == expected
    if not clients:
        assert "无已连接的实时客户端" in status["steps"]["ws"]["detail"]
        assert status["error"]
        assert "done" not in status["steps"]


@pytest.mark.parametrize("unavailable", ["disabled", "missing_key", "placeholder_key", "unhealthy"])
def test_unavailable_models_fail_before_audio(monkeypatch, diagnostic, unavailable):
    model = diagnostic.cfg.models[0]
    if unavailable == "disabled":
        model.enabled = False
    elif unavailable == "missing_key":
        model.api_key = ""
    elif unavailable == "placeholder_key":
        model.api_key = "sk-your-api-key-here"
    else:
        monkeypatch.setattr(sound_test, "get_model_health", lambda index: "error", raising=False)
    monkeypatch.setattr(sound_test, "AudioCapture", lambda: pytest.fail("unavailable model reached audio hardware"))
    assert sound_test.start_preflight(1)
    diagnostic.threads[0].run()
    status = sound_test.get_preflight_status()
    assert status["running"] is False
    assert "模型" in status["error"]
    assert status["steps"]["error"]["status"] == "fail"
    assert sound_test._running is False


def test_model_selection_prefers_active_then_eligible(monkeypatch, diagnostic):
    fallback = SimpleNamespace(name="fallback", enabled=True, supports_vision=False, api_key="test")
    diagnostic.cfg.models.append(fallback)
    diagnostic.cfg.active_model = 1
    index, model = sound_test.select_preflight_model(diagnostic.cfg)
    assert index == 1 and model is fallback
    monkeypatch.setattr(sound_test, "get_model_health", lambda index: "error" if index == 1 else None)
    index, model = sound_test.select_preflight_model(diagnostic.cfg)
    assert index == 0 and model is diagnostic.cfg.models[0]


def test_cancel_route_idle_running_and_retry(diagnostic):
    routes = importlib.import_module("api.assist.routes")
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    with TestClient(app) as client:
        response = client.post("/api/assist/preflight/cancel")
        assert response.status_code == 200
        assert response.json() == {"ok": False}
        assert sound_test.start_preflight(1)
        assert client.post("/api/assist/preflight/cancel").json() == {"ok": True}
        assert client.post("/api/assist/preflight/cancel").json() == {"ok": False}
        assert sound_test.start_preflight(1)
