from __future__ import annotations

import importlib
from pathlib import Path
import sys
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

ws_mod = importlib.import_module("api.realtime.ws")


def _session_snapshot():
    return {
        "is_recording": True,
        "is_paused": False,
        "transcriptions": ["已确认转写"],
        "candidate_transcriptions": ["候选人回答"],
        "candidate_answer_segments": [{"id": "segment-1", "text": "候选人回答"}],
        "qa_pairs": [{"id": "done", "question": "上一题", "answer": "上一答"}],
        "stt_loaded": True,
        "stt_config_version": "version-1",
        "stt_preparation": {"revision": 2, "states": []},
    }


@pytest.mark.parametrize("streaming, partial", [
    ([], ""),
    ([{"id": "live", "question": "当前题", "answer": "生成中", "think": "思考中",
       "source": "manual_text", "model_name": "模型"}], "面试官正在提问"),
])
def test_build_init_payload_preserves_existing_fields_and_adds_snapshot(streaming, partial):
    snapshot = _session_snapshot()
    payload = ws_mod.build_init_payload(snapshot, streaming, partial)
    assert payload == {
        "type": "init", **snapshot,
        "streaming_answers": streaming, "transcription_partial": partial,
    }
    assert "type" not in snapshot


def test_build_init_payload_defaults_candidate_fields():
    snapshot = _session_snapshot()
    del snapshot["candidate_transcriptions"]
    del snapshot["candidate_answer_segments"]
    payload = ws_mod.build_init_payload(snapshot, [], "")
    assert payload["candidate_transcriptions"] == []
    assert payload["candidate_answer_segments"] == []


def test_websocket_init_contains_live_answer_and_partial(monkeypatch):
    registry = importlib.import_module("api.assist.streaming_registry")
    pipeline = importlib.import_module("api.assist.pipeline")
    snapshot = _session_snapshot()
    streaming = [{"id": "live", "question": "当前题", "answer": "生成中", "think": "思考中",
                  "source": "manual_text", "model_name": "模型"}]
    monkeypatch.setenv("IA_AUTH_DISABLE", "1")
    monkeypatch.setattr(ws_mod, "snapshot_session", lambda: snapshot)
    monkeypatch.setattr(ws_mod, "get_stt_engine", lambda: SimpleNamespace(is_loaded=True))
    monkeypatch.setattr(ws_mod, "stt_config_fingerprint", lambda _cfg: "version-1")
    monkeypatch.setattr(ws_mod, "get_preparation_snapshot", lambda: snapshot["stt_preparation"])
    monkeypatch.setattr(registry, "snapshot", lambda: streaming)
    monkeypatch.setattr(pipeline, "get_partial_transcription", lambda: "面试官正在提问")
    app = FastAPI()
    app.include_router(ws_mod.router)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as websocket:
            payload = websocket.receive_json()
            assert payload == {
                "type": "init", **snapshot,
                "streaming_answers": streaming, "transcription_partial": "面试官正在提问",
            }


def test_pausing_clears_partial_without_changing_broadcast(monkeypatch):
    pipeline = importlib.import_module("api.assist.pipeline")
    broadcasts = []
    monkeypatch.setattr(pipeline, "_partial_transcription", "未完成的面试官提问")
    monkeypatch.setattr(pipeline, "_pause_event", threading.Event())
    monkeypatch.setattr(pipeline, "_candidate_flush_event", threading.Event())
    monkeypatch.setattr(pipeline, "_stop_capture_compat", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline, "get_session", lambda: SimpleNamespace(is_paused=False))
    assert pipeline.get_partial_transcription() == "未完成的面试官提问"
    pipeline.pause_interview()
    assert pipeline.get_partial_transcription() == ""
    assert broadcasts == [{"type": "paused", "value": True}]
