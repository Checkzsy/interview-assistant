from __future__ import annotations

import importlib
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services import prediction
from services.storage import prediction as storage


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("IA_DATA_DIR", str(tmp_path / "data"))
    storage.init_db()
    router_module = importlib.import_module("api.prediction.router")
    app = FastAPI()
    app.include_router(router_module.router, prefix="/api")
    with TestClient(app) as test_client:
        yield test_client


def test_generate_list_get_delete(client, monkeypatch):
    def generate(jd_text):
        return storage.save_report(
            jd_text=jd_text,
            resume_summary="真实简历",
            model="test-model",
            draft={
                "title": "后端押题",
                "summary": "优先准备系统设计",
                "questions": [{
                    "question": "缓存如何保持一致？",
                    "points": ["策略", "失效", "权衡"],
                    "category": "系统设计",
                    "difficulty": "medium",
                }] * 8,
            },
        )

    monkeypatch.setattr(prediction, "generate_report", generate)
    response = client.post("/api/prediction/reports", json={"jd_text": "  " + "岗位要求" * 6 + "  "})
    assert response.status_code == 201
    report = response.json()
    assert report["jd_text"] == "岗位要求" * 6
    assert len(report["questions"]) == 8
    report_id = report["id"]
    listing = client.get("/api/prediction/reports?limit=1")
    assert listing.status_code == 200
    assert listing.json()["items"][0]["id"] == report_id
    detail = client.get(f"/api/prediction/reports/{report_id}")
    assert detail.status_code == 200
    assert detail.json() == report
    deleted = client.delete(f"/api/prediction/reports/{report_id}")
    assert deleted.status_code == 204
    assert deleted.content == b""
    assert client.get(f"/api/prediction/reports/{report_id}").status_code == 404
    assert client.delete(f"/api/prediction/reports/{report_id}").status_code == 404


@pytest.mark.parametrize("jd_text", ["", " " * 30, "short", "x" * 20001])
def test_invalid_jd_is_bad_request(client, jd_text):
    response = client.post("/api/prediction/reports", json={"jd_text": jd_text})
    assert response.status_code == 400
    assert response.json()["detail"]


@pytest.mark.parametrize("length", [20, 20000])
def test_jd_length_boundaries_apply_after_stripping(client, monkeypatch, length):
    captured = []

    def generate(jd_text):
        captured.append(jd_text)
        return {"id": "boundary-report", "jd_text": jd_text}

    monkeypatch.setattr(prediction, "generate_report", generate)
    response = client.post("/api/prediction/reports", json={"jd_text": "  " + "岗" * length + "  "})
    assert response.status_code == 201
    assert captured == ["岗" * length]


def test_generation_failure_is_bad_gateway(client, monkeypatch):
    def generate(_jd_text):
        raise prediction.PredictionLLMError("模型返回的报告无法解析")

    monkeypatch.setattr(prediction, "generate_report", generate)
    response = client.post("/api/prediction/reports", json={"jd_text": "岗位要求" * 6})
    assert response.status_code == 502
    assert response.json()["detail"] == "模型返回的报告无法解析"


def test_busy_lane_returns_429(client, monkeypatch):
    from core.resource_lanes import ResourceLaneBusyError

    async def busy(*_args):
        raise ResourceLaneBusyError("busy")

    router_module = importlib.import_module("api.prediction.router")
    monkeypatch.setattr(router_module, "run_low_priority", busy)
    response = client.post("/api/prediction/reports", json={"jd_text": "岗位要求" * 6})
    assert response.status_code == 429
    assert response.json()["detail"]
