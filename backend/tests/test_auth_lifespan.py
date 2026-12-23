from __future__ import annotations

import asyncio
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core import auth
import main


@pytest.fixture

def clear_auth(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(auth, "_token", None)
    monkeypatch.setattr(auth, "_initialized", False)
    for name in ("IA_AUTH_DISABLE", "IA_AUTH_ENABLE", "IA_AUTH_TOKEN"):
        monkeypatch.delenv(name, raising=False)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("1", True),
        (" true ", True),
        ("YES", True),
        ("on", True),
        ("", False),
        ("false", False),
        ("0", False),
        (None, False),
    ],
)
def test_env_truthy(clear_auth, monkeypatch: pytest.MonkeyPatch, value, expected):
    if value is None:
        monkeypatch.delenv("IA_AUTH_TEST", raising=False)
    else:
        monkeypatch.setenv("IA_AUTH_TEST", value)

    assert auth._env_truthy("IA_AUTH_TEST") is expected


def test_resolve_token_prefers_trimmed_environment_token(clear_auth, monkeypatch):
    monkeypatch.setenv("IA_AUTH_TOKEN", "  configured-token  ")

    assert auth._resolve_token() == "configured-token"


def test_resolve_token_generates_fallback(clear_auth, monkeypatch):
    generated = iter(("first-generated-token", "second-generated-token"))
    monkeypatch.setattr(auth.secrets, "token_urlsafe", lambda size: next(generated))

    assert auth._resolve_token() == "first-generated-token"
    assert auth._resolve_token() == "second-generated-token"


def test_init_auth_is_idempotent_and_get_token_initializes_lazily(clear_auth, monkeypatch):
    monkeypatch.setenv("IA_AUTH_TOKEN", "initial-token")

    assert auth.get_token() == "initial-token"
    monkeypatch.setenv("IA_AUTH_TOKEN", "replacement-token")
    assert auth.init_auth() == "initial-token"
    assert auth.get_token() == "initial-token"


@pytest.mark.parametrize(
    ("disable", "enable", "token", "expected"),
    [
        ("1", "1", None, True),
        (None, "true", None, False),
        (None, None, "configured-token", False),
        (None, None, "  ", True),
        ("off", None, None, True),
    ],
)
def test_is_auth_disabled_precedence(clear_auth, monkeypatch, disable, enable, token, expected):
    for name, value in (
        ("IA_AUTH_DISABLE", disable),
        ("IA_AUTH_ENABLE", enable),
        ("IA_AUTH_TOKEN", token),
    ):
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)

    assert auth.is_auth_disabled() is expected


@pytest.mark.parametrize(
    ("host", "expected"),
    [
        ("127.0.0.1", True),
        ("127.0.0.2", True),
        ("::1", True),
        (" localhost ", True),
        ("LOCALHOST", True),
        ("192.168.1.10", False),
        ("not-an-ip", False),
        ("", False),
        (None, False),
    ],
)
def test_is_loopback_host(host, expected):
    assert auth.is_loopback_host(host) is expected


@pytest.mark.parametrize(
    ("origin", "host", "scheme", "port", "expected"),
    [
        (None, "127.0.0.1", "http", 18080, True),
        ("http://localhost:18080", "127.0.0.1", "http", 18080, True),
        ("http://localhost:5173", "127.0.0.1", "http", 18080, False),
        ("http://127.0.0.1", "localhost", "http", None, True),
        ("https://[::1]", "::1", "https", None, True),
        ("https://localhost", "localhost", "https", 443, True),
        ("https://localhost:444", "localhost", "https", 443, False),
        ("https://example.com", "localhost", "https", 443, False),
        ("http://localhost:18080", "192.168.1.10", "http", 18080, False),
        ("file://localhost", "localhost", "http", 80, False),
        ("not-an-origin", "localhost", "http", 80, False),
    ],
)
def test_origin_allows_loopback_bypass(origin, host, scheme, port, expected):
    assert auth.origin_allows_loopback_bypass(origin, host, scheme, port) is expected


def test_loopback_bypass_requires_loopback_client():
    assert auth.loopback_bypass_allowed("192.168.1.10", None, "localhost") is False
    assert auth.loopback_bypass_allowed("127.0.0.1", None, "localhost") is True


def test_verify_token_rejects_empty_and_trims_candidate(clear_auth, monkeypatch):
    monkeypatch.setenv("IA_AUTH_TOKEN", "expected-token")

    assert auth.verify_token(None) is False
    assert auth.verify_token("") is False
    assert auth.verify_token("   ") is False
    assert auth.verify_token(" expected-token ") is True
    assert auth.verify_token("wrong-token") is False


@pytest.mark.parametrize(
    ("authorization", "expected"),
    [
        ("Bearer token-value", "token-value"),
        ("bearer token-value", "token-value"),
        ("BEARER token-value", "token-value"),
        (None, None),
        ("", None),
        ("Bearer", None),
        ("Basic token-value", None),
        ("Bearer   ", None),
    ],
)
def test_extract_token_from_headers(authorization, expected):
    assert auth.extract_token_from_headers(authorization) == expected


def test_lifespan_initializes_and_shuts_down_runtime(monkeypatch: pytest.MonkeyPatch):
    events: list[str] = []
    config = SimpleNamespace(
        models=[],
        stt_provider="test",
        position="test",
        language="en",
        temperature=0.0,
        max_tokens=128,
        think_mode=False,
        resume_active_history_id=None,
    )
    auth_calls: list[str] = []
    monkeypatch.setattr(main, "init_auth", lambda: auth_calls.append("init_auth") or "test-token")
    monkeypatch.setattr(main, "is_auth_disabled", lambda: auth_calls.append("is_auth_disabled") or False)
    monkeypatch.setattr(main, "get_config", lambda: config)

    for name, storage in (
        ("mock_interview", main.mock_interview),
        ("prediction", main.prediction),
        ("job_tracker", main.job_tracker),
        ("knowledge", main.knowledge),
        ("resume_history", main.resume_history),
        ("review_storage", main.review_storage),
    ):
        monkeypatch.setattr(storage, "init_db", lambda name=name: events.append(f"db:{name}"))

    monkeypatch.setattr(
        main.ws,
        "init_broadcast",
        lambda loop, queue: events.append(f"broadcast:{queue.maxsize}"),
    )

    async def run_dispatcher():
        events.append("dispatcher_started")
        try:
            await asyncio.Event().wait()
        finally:
            events.append("dispatcher_cancelled")

    async def run_heartbeat():
        events.append("heartbeat_started")
        try:
            await asyncio.Event().wait()
        finally:
            events.append("heartbeat_cancelled")

    monkeypatch.setattr(main.ws, "ws_dispatcher", run_dispatcher)
    monkeypatch.setattr(main.ws, "ws_heartbeat", run_heartbeat)

    async def shutdown_clients():
        events.append("ws_shutdown")

    monkeypatch.setattr(main.ws, "shutdown_clients", shutdown_clients)
    monkeypatch.setattr(main, "init_preparation_lane", lambda callback: events.append("preparation_started"))
    monkeypatch.setattr(main, "shutdown_preparation_lane", lambda: events.append("preparation_stopped"))
    monkeypatch.setattr(main, "shutdown_low_priority_lane", lambda: events.append("resource_lane_stopped"))
    monkeypatch.setattr(main.assist, "init_background_workers", lambda: events.append("workers_started"))
    monkeypatch.setattr(
        main.assist,
        "init_translate_worker",
        lambda broadcast: events.append(f"translate_started:{broadcast is main.ws.broadcast}"),
    )
    monkeypatch.setattr(main.assist, "preload_candidate_asr_if_enabled", lambda: events.append("candidate_preload"))
    monkeypatch.setattr(main.assist, "stop_interview_loop", lambda: events.append("interview_stopped"))
    monkeypatch.setattr(main.assist, "shutdown_background_workers", lambda: events.append("workers_stopped"))
    monkeypatch.setattr(main.assist, "stop_translate_worker", lambda: events.append("translate_stopped"))
    monkeypatch.setattr(main.resume_history, "restore_active_resume", lambda: events.append("resume_restored") or True)

    class NoStartThread:
        def __init__(self, target, daemon):
            events.append(f"thread_created:{target is main._preload_stt}:{daemon}")

        def start(self):
            events.append("thread_started")

    monkeypatch.setattr(main.threading, "Thread", NoStartThread)

    async def skip_to_thread(func, *args, **kwargs):
        events.append(f"to_thread:{func.__name__}")

    monkeypatch.setattr(main.asyncio, "to_thread", skip_to_thread)

    app = FastAPI(lifespan=main.lifespan)
    with TestClient(app) as client:
        assert client.get("/unconfigured").status_code == 404
        assert "dispatcher_started" in events
        assert "heartbeat_started" in events
        assert f"broadcast:{main._BQ_SIZE}" in events
        assert "preparation_started" in events
        assert "workers_started" in events
        assert "translate_started:True" in events
        assert "candidate_preload" in events
        assert "thread_created:True:True" in events
        assert "resume_restored" in events

    assert events[-9:] == [
        "to_thread:shutdown",
        "interview_stopped",
        "workers_stopped",
        "translate_stopped",
        "preparation_stopped",
        "resource_lane_stopped",
        "dispatcher_cancelled",
        "heartbeat_cancelled",
        "ws_shutdown",
    ]
    assert auth_calls == ["init_auth", "is_auth_disabled"]
    assert events[:6] == [
        "db:mock_interview",
        "db:prediction",
        "db:job_tracker",
        "db:knowledge",
        "db:resume_history",
        "db:review_storage",
    ]
