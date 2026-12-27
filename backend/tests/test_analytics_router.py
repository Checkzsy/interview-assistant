from __future__ import annotations

import asyncio
import importlib
from pathlib import Path
import sys

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi import FastAPI
from fastapi.testclient import TestClient

analytics_router = importlib.import_module("api.analytics.router")


def test_knowledge_summary_defaults_to_assist(monkeypatch: pytest.MonkeyPatch):
    seen: dict[str, tuple[str, ...]] = {}

    def fake_get_summary(session_types):
        seen["session_types"] = session_types
        return [{"tag": "Redis", "count": 1, "avg_score": 8, "trend": "stable"}]

    monkeypatch.setattr(analytics_router, "get_summary", fake_get_summary)

    result = asyncio.run(analytics_router.api_knowledge_summary())

    assert seen["session_types"] == ("assist",)
    assert result["tags"][0]["tag"] == "Redis"


def test_knowledge_history_defaults_to_assist(monkeypatch: pytest.MonkeyPatch):
    seen: dict[str, object] = {}

    def fake_get_history(page, page_size, session_types):
        seen["page"] = page
        seen["page_size"] = page_size
        seen["session_types"] = session_types
        return {"records": [], "total": 0, "page": page, "page_size": page_size}

    monkeypatch.setattr(analytics_router, "get_history", fake_get_history)

    result = asyncio.run(analytics_router.api_knowledge_history(page=2, page_size=10))

    assert seen == {
        "page": 2,
        "page_size": 10,
        "session_types": ("assist",),
    }
    assert result["page"] == 2


@pytest.mark.parametrize(
    ("query",),
    [
        ("page=0",),
        ("page=-1",),
        ("page_size=0",),
        ("page_size=101",),
    ],
)
def test_knowledge_history_rejects_out_of_range_pagination(
    monkeypatch: pytest.MonkeyPatch, query: str
):
    app = FastAPI()
    app.include_router(analytics_router.router, prefix="/api/analytics")
    seen = []

    def fake_get_history(page, page_size, session_types):
        seen.append((page, page_size, session_types))
        return {"records": [], "total": 0, "page": page, "page_size": page_size}

    monkeypatch.setattr(analytics_router, "get_history", fake_get_history)

    with TestClient(app) as client:
        response = client.get(f"/api/analytics/knowledge/history?{query}")

    assert response.status_code == 422
    assert seen == []


@pytest.mark.parametrize(
    ("query", "expected_page", "expected_page_size"),
    [
        ("", 1, 20),
        ("page=1&page_size=1", 1, 1),
        ("page=1&page_size=100", 1, 100),
    ],
)
def test_knowledge_history_accepts_valid_pagination(
    monkeypatch: pytest.MonkeyPatch,
    query: str,
    expected_page: int,
    expected_page_size: int,
):
    app = FastAPI()
    app.include_router(analytics_router.router, prefix="/api/analytics")
    seen = {}

    def fake_get_history(page, page_size, session_types):
        seen.update(page=page, page_size=page_size, session_types=session_types)
        return {"records": [], "total": 0, "page": page, "page_size": page_size}

    monkeypatch.setattr(analytics_router, "get_history", fake_get_history)

    with TestClient(app) as client:
        response = client.get(f"/api/analytics/knowledge/history?{query}" if query else "/api/analytics/knowledge/history")

    assert response.status_code == 200
    assert seen == {
        "page": expected_page,
        "page_size": expected_page_size,
        "session_types": ("assist",),
    }
    assert response.json() == {
        "records": [],
        "total": 0,
        "page": expected_page,
        "page_size": expected_page_size,
    }
