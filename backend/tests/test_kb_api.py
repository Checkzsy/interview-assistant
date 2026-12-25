"""KB HTTP API 集成测试 (用 minimal FastAPI app 挂载 router, 避开 main lifespan)。"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


@pytest.fixture
def app_client(tmp_path: Path, monkeypatch):
    from core.config import get_config
    from services.kb import indexer
    from services.kb.recent_hits import reset_global_recent_hits
    from api import kb as kb_api

    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_enabled", True, raising=False)
    monkeypatch.setattr(cfg, "kb_dir", str(tmp_path / "kb"), raising=False)
    monkeypatch.setattr(cfg, "kb_db_path", str(tmp_path / "kb.sqlite"), raising=False)
    monkeypatch.setattr(cfg, "kb_cache_dir", str(tmp_path / "kb_cache"), raising=False)
    monkeypatch.setattr(cfg, "kb_min_score", 0.0, raising=False)
    monkeypatch.setattr(cfg, "kb_max_upload_bytes", 1024 * 1024, raising=False)

    kb_dir = Path(cfg.kb_dir)
    kb_dir.mkdir(parents=True, exist_ok=True)
    (kb_dir / "redis.md").write_text(
        "# Redis\n\n## RDB\n\nRedis 支持 RDB 快照持久化。\n", encoding="utf-8"
    )

    indexer._store = None
    reset_global_recent_hits()
    indexer.reindex()

    app = FastAPI()
    app.include_router(kb_api.router, prefix="/api")
    with TestClient(app) as client:
        yield client

    indexer._store = None
    reset_global_recent_hits()


def test_status_ok(app_client):
    r = app_client.get("/api/kb/status")
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is True
    assert body["total_docs"] >= 1
    assert body["total_chunks"] >= 1
    assert "deps" in body and "docx" in body["deps"]
    assert "trigger_modes" in body


def test_docs_list_ok(app_client):
    r = app_client.get("/api/kb/docs")
    assert r.status_code == 200
    items = r.json()["items"]
    assert any(d["path"] == "redis.md" for d in items)


def test_search_returns_hits(app_client):
    r = app_client.post("/api/kb/search", json={"query": "RDB 持久化", "k": 3})
    assert r.status_code == 200
    body = r.json()
    assert body["hits"], "应命中 RDB 内容"
    assert body["hits"][0]["path"] == "redis.md"
    assert body["hits"][0]["excerpt"]


def test_search_empty_query_returns_no_hits(app_client):
    r = app_client.post("/api/kb/search", json={"query": "  ", "k": 3})
    assert r.status_code == 200
    assert r.json()["hits"] == []


def test_search_diagnostics_distinguish_empty_timeout_and_error(app_client, monkeypatch):
    from services.kb import store as store_mod

    r = app_client.post(
        "/api/kb/search", json={"query": "zzzznotfound", "k": 3, "deadline_ms": 500}
    )
    assert r.status_code == 200
    assert r.json()["hits"] == []
    item = app_client.get("/api/kb/hits/recent").json()["items"][0]
    assert item["timed_out"] is False
    assert item["error"] is None

    def slow(self, *args, **kwargs):
        import time

        time.sleep(0.15)
        return []

    monkeypatch.setattr(store_mod.KBStore, "fts_search", slow)
    r = app_client.post(
        "/api/kb/search", json={"query": "Redis", "k": 3, "deadline_ms": 10}
    )
    assert r.status_code == 200
    assert r.json()["hits"] == []
    item = app_client.get("/api/kb/hits/recent").json()["items"][0]
    assert item["timed_out"] is True
    assert item["error"] is None

    def boom(self, *args, **kwargs):
        raise RuntimeError("fts exploded")

    monkeypatch.setattr(store_mod.KBStore, "fts_search", boom)
    r = app_client.post("/api/kb/search", json={"query": "Redis", "k": 3})
    assert r.status_code == 200
    assert r.json()["hits"] == []
    item = app_client.get("/api/kb/hits/recent").json()["items"][0]
    assert item["timed_out"] is False
    assert "fts exploded" in item["error"]


def test_search_forwards_min_score_to_retriever(app_client, monkeypatch):
    from api.kb import routes as kb_routes

    captured = {}
    real_retrieve = kb_routes.retriever.retrieve

    def spy(query, k=4, deadline_ms=150, **kwargs):
        captured.update(kwargs)
        return real_retrieve(query, k, deadline_ms, **kwargs)

    monkeypatch.setattr(kb_routes.retriever, "retrieve", spy)
    r = app_client.post("/api/kb/search", json={"query": "RDB", "k": 3})
    assert r.status_code == 200
    assert captured["min_score"] == 0.0
    r = app_client.post(
        "/api/kb/search", json={"query": "RDB", "k": 3, "min_score": 0.8}
    )
    assert r.status_code == 200
    assert captured["min_score"] == 0.8


def test_search_lane_saturation_returns_429(app_client, monkeypatch):
    from api.kb import routes as kb_routes
    from core.resource_lanes import ResourceLaneBusyError

    async def busy(*args, **kwargs):
        raise ResourceLaneBusyError("kb lane full")

    monkeypatch.setattr(kb_routes, "run_low_priority", busy)
    r = app_client.post("/api/kb/search", json={"query": "RDB", "k": 3})
    assert r.status_code == 429
    assert "繁忙" in r.json()["detail"]


def test_hits_recent_after_search(app_client):
    app_client.post("/api/kb/search", json={"query": "RDB"})
    r = app_client.get("/api/kb/hits/recent")
    assert r.status_code == 200
    items = r.json()["items"]
    assert items, "search 之后应留下命中记录"
    assert items[0]["query"]


def test_upload_rejects_doc_extension(app_client):
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("legacy.doc", b"fake", "application/octet-stream")},
    )
    assert r.status_code == 415
    assert ".docx" in r.json()["detail"]


def test_upload_rejects_unknown_extension(app_client):
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("x.csv", b"a,b,c", "text/csv")},
    )
    assert r.status_code == 415


@pytest.mark.parametrize("extension", [".txt", ".log"])
def test_upload_rejects_index_only_extensions(app_client, monkeypatch, extension):
    from core.config import get_config

    monkeypatch.setattr(get_config(), "kb_file_extensions", [".md", ".txt", ".log", ".docx", ".pdf"])
    r = app_client.post(
        "/api/kb/upload",
        files={"file": (f"notes{extension}", b"plain text", "text/plain")},
    )
    assert r.status_code == 415
    assert ".md / .docx / .pdf" in r.json()["detail"]


def test_upload_allows_md_independently_of_index_extensions(app_client, monkeypatch):
    from core.config import get_config

    monkeypatch.setattr(get_config(), "kb_file_extensions", [".txt", ".log"])
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("notes.md", b"# Notes\n\nMarkdown content\n", "text/markdown")},
    )
    assert r.status_code == 200
    assert r.json()["path"] == "notes.md"


def test_upload_rejects_oversize(app_client, monkeypatch):
    from core.config import get_config

    monkeypatch.setattr(get_config(), "kb_max_upload_bytes", 5, raising=False)
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("big.md", b"12345678901234567890", "text/markdown")},
    )
    assert r.status_code == 413


def test_upload_rejects_path_traversal_in_subdir(app_client):
    r = app_client.post(
        "/api/kb/upload",
        data={"subdir": "../../etc"},
        files={"file": ("passwd.md", b"# content", "text/markdown")},
    )
    assert r.status_code == 400


def test_upload_rejects_filename_with_separators(app_client):
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("a/b.md", b"# x", "text/markdown")},
    )
    assert r.status_code == 400


def test_upload_ok_then_visible_in_docs_and_search(app_client):
    r = app_client.post(
        "/api/kb/upload",
        files={"file": ("redlock.md", "# Redlock\n\n互斥锁实现\n".encode("utf-8"), "text/markdown")},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["path"] == "redlock.md"
    assert body["size"] > 0

    docs = app_client.get("/api/kb/docs").json()["items"]
    assert any(d["path"] == "redlock.md" for d in docs)

    s = app_client.post("/api/kb/search", json={"query": "Redlock 互斥"})
    assert any(h["path"] == "redlock.md" for h in s.json()["hits"])


def test_reindex_endpoint_ok(app_client):
    r = app_client.post("/api/kb/reindex", json={})
    assert r.status_code == 200
    body = r.json()
    assert "total_docs" in body


def test_reindex_endpoint_forwards_force(app_client, monkeypatch):
    from services.kb import indexer

    calls: list[bool] = []

    def fake_reindex(force=False):
        calls.append(force)
        return {"force": force}

    monkeypatch.setattr(indexer, "reindex", fake_reindex)
    r = app_client.post("/api/kb/reindex", json={"force": True})
    assert r.status_code == 200
    assert r.json()["force"] is True
    r = app_client.post("/api/kb/reindex", json={})
    assert r.status_code == 200
    assert r.json()["force"] is False
    assert calls == [True, False]


def test_delete_doc_ok(app_client):
    app_client.post(
        "/api/kb/upload",
        files={"file": ("tmp.md", b"# tmp\n\nbody\n", "text/markdown")},
    )
    r = app_client.request("DELETE", "/api/kb/docs", params={"path": "tmp.md"})
    assert r.status_code == 200
    assert r.json()["ok"] is True

    docs = app_client.get("/api/kb/docs").json()["items"]
    assert not any(d["path"] == "tmp.md" for d in docs)


def test_delete_doc_rejects_traversal(app_client):
    r = app_client.request("DELETE", "/api/kb/docs", params={"path": "../etc/x"})
    assert r.status_code == 400


def test_delete_doc_rejects_empty_path(app_client):
    r = app_client.request("DELETE", "/api/kb/docs", params={"path": ""})
    assert r.status_code == 400
