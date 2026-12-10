"""`/api/devices` 性能与刷新语义回归。

设备枚举会触碰声卡（Windows 上 soundcard/WASAPI 可能要上百毫秒），
因此端点必须把枚举放到线程池，并用短 TTL 缓存避免同一页面
（bootstrap + 控制栏刷新）重复枚举。热插拔事件必须让缓存失效。
"""

from __future__ import annotations

import asyncio
import importlib
import sys
import threading
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

audio_mod = importlib.import_module("services.audio")
common_router = importlib.import_module("api.common.router")


@pytest.fixture(autouse=True)
def _reset_device_cache():
    audio_mod.invalidate_device_cache()
    yield
    audio_mod.invalidate_device_cache()


def _fake_devices() -> list[dict]:
    return [{"id": 1, "name": "Test Mic", "is_loopback": False, "category": "microphone"}]


def _install_fakes(monkeypatch, calls: list[tuple[str, object]]) -> None:
    def fake_list_devices() -> list[dict]:
        calls.append(("list", threading.get_ident()))
        return [dict(device) for device in _fake_devices()]

    def fake_platform_info(devices=None) -> dict:
        calls.append(("platform", devices))
        return {
            "platform": "Linux",
            "needs_virtual_device": False,
            "instructions": "",
            "has_loopback": False,
        }

    monkeypatch.setattr(
        audio_mod.AudioCapture, "list_devices", staticmethod(fake_list_devices)
    )
    monkeypatch.setattr(
        audio_mod.AudioCapture, "get_platform_info", staticmethod(fake_platform_info)
    )


def test_devices_endpoint_enumerates_off_event_loop(monkeypatch):
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)
    main_thread_id = threading.get_ident()

    result = asyncio.run(common_router.api_devices())

    assert result["devices"] == _fake_devices()
    assert result["platform"]["platform"] == "Linux"
    assert [name for name, _ in calls] == ["list", "platform"]
    assert calls[0][1] != main_thread_id


def test_devices_endpoint_enumerates_once_per_request(monkeypatch):
    """冷缓存下一次请求只枚举一次设备，平台信息复用同一份列表。"""
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)

    asyncio.run(common_router.api_devices())

    assert [name for name, _ in calls] == ["list", "platform"]
    platform_arg = calls[1][1]
    assert platform_arg == _fake_devices()


def test_devices_endpoint_serves_short_ttl_cache(monkeypatch):
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)

    first = asyncio.run(common_router.api_devices())
    second = asyncio.run(common_router.api_devices())

    assert first == second
    assert [name for name, _ in calls] == ["list", "platform"]


def test_devices_endpoint_refresh_bypasses_cache(monkeypatch):
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)

    asyncio.run(common_router.api_devices())
    asyncio.run(common_router.api_devices(refresh=True))

    assert [name for name, _ in calls] == ["list", "platform", "list", "platform"]


def test_devices_endpoint_refresh_query_param_via_route(monkeypatch):
    """兼容旧前端：不带参数时行为不变；带 refresh=1 时强制重新枚举。"""
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)

    app = FastAPI()
    app.include_router(common_router.router, prefix="/api")
    with TestClient(app) as client:
        assert client.get("/api/devices").status_code == 200
        assert client.get("/api/devices?refresh=1").status_code == 200

    assert [name for name, _ in calls] == ["list", "platform", "list", "platform"]


def test_device_hotplug_event_invalidates_cache(monkeypatch):
    calls: list[tuple[str, object]] = []
    _install_fakes(monkeypatch, calls)

    asyncio.run(common_router.api_devices())

    capture = audio_mod.AudioCapture()
    events: list[dict] = []
    capture.on_device_event = events.append
    capture._emit_device_event({"type": "mic_device_lost", "device_id": 1})

    assert events and events[0]["type"] == "mic_device_lost"

    asyncio.run(common_router.api_devices())
    assert [name for name, _ in calls] == ["list", "platform", "list", "platform"]


def test_devices_endpoint_keeps_error_payload(monkeypatch):
    def boom() -> list[dict]:
        raise RuntimeError("enumeration failed")

    monkeypatch.setattr(
        audio_mod.AudioCapture, "list_devices", staticmethod(boom)
    )

    result = asyncio.run(common_router.api_devices())

    assert result["devices"] == []
    assert result["platform"]["platform"] == "unknown"
    assert result["platform"]["error"] == "enumeration failed"
