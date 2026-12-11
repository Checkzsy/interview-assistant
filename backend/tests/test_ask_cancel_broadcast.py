"""Cancelling an answer broadcasts a final event without waiting for the worker."""

from __future__ import annotations

import asyncio
import importlib
from pathlib import Path
import sys

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

routes = importlib.import_module("api.assist.routes")
streaming_registry = importlib.import_module("api.assist.streaming_registry")
ws = importlib.import_module("api.realtime.ws")


def _register(answer_id: str, *, active=True) -> None:
    streaming_registry.register(
        answer_id,
        "question",
        "manual_text",
        "model",
        is_active=lambda: active,
    )


def test_cancel_broadcasts_active_answers_immediately_and_clears_them(monkeypatch):
    streaming_registry.clear()
    _register("qa-active-1")
    _register("qa-active-2")
    events: list[object] = []

    monkeypatch.setattr(routes, "_bump_generation", lambda: events.append("bump"))
    monkeypatch.setattr(
        routes,
        "cancel_answer_work",
        lambda reset_session_data=False: events.append(("cancel", reset_session_data)),
    )
    monkeypatch.setattr(ws, "broadcast", lambda payload: events.append(("broadcast", payload)))

    assert asyncio.run(routes.api_ask_cancel()) == {"ok": True}

    cancelled = [
        event[1]
        for event in events
        if isinstance(event, tuple) and event[0] == "broadcast"
    ]
    assert cancelled == [
        {"type": "answer_cancelled", "id": "qa-active-1"},
        {"type": "answer_cancelled", "id": "qa-active-2"},
    ]
    assert events.index(("cancel", False)) < events.index(("broadcast", cancelled[0]))
    assert streaming_registry.snapshot() == []


def test_cancel_does_not_broadcast_inactive_registry_entries(monkeypatch):
    streaming_registry.clear()
    _register("qa-stale", active=False)
    broadcasts: list[dict] = []

    monkeypatch.setattr(routes, "_bump_generation", lambda: None)
    monkeypatch.setattr(routes, "cancel_answer_work", lambda reset_session_data=False: None)
    monkeypatch.setattr(ws, "broadcast", broadcasts.append)

    assert asyncio.run(routes.api_ask_cancel()) == {"ok": True}
    assert broadcasts == []
