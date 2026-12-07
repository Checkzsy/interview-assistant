from __future__ import annotations

import json
import sqlite3
import sys
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services import prediction
from services.storage import prediction as storage
from services.storage.paths import sqlite_path


def report_draft():
    return {
        "title": " 后端岗位押题 ",
        "summary": "围绕岗位与项目经历准备",
        "questions": [
            {
                "question": f"如何设计缓存方案 {index}？",
                "points": ["说明一致性策略", "分析失效机制", "结合项目权衡"],
                "category": "系统设计",
                "difficulty": "medium",
            }
            for index in range(8)
        ],
    }


@pytest.fixture(autouse=True)
def isolated_storage(tmp_path, monkeypatch):
    monkeypatch.setenv("IA_DATA_DIR", str(tmp_path / "data"))
    config = SimpleNamespace(
        resume_text="真实项目经历" * 2000,
        get_active_model=lambda: SimpleNamespace(model="active-test-model"),
    )
    monkeypatch.setattr(prediction, "get_config", lambda: config)
    storage.init_db()


def test_generates_validated_report_from_fenced_json_and_current_resume():
    prompts = []

    def chat_json(prompt):
        prompts.append(prompt)
        return "```json\n" + json.dumps(report_draft(), ensure_ascii=False) + "\n```"

    result = prediction.generate_report(" 后端岗位需要缓存设计与性能调优经验 ", chat_json=chat_json)
    assert result["title"] == "后端岗位押题"
    assert result["jd_text"] == "后端岗位需要缓存设计与性能调优经验"
    assert result["model"] == "active-test-model"
    assert len(result["questions"]) == 8
    assert result["questions"][0]["ord"] == 1
    assert result["questions"][0]["points"] == report_draft()["questions"][0]["points"]
    assert "已截取前 8000 字符" in result["resume_summary"]
    assert result["resume_summary"] in prompts[0]
    assert result["jd_text"] in prompts[0]
    assert storage.get_report(result["id"]) == result
    assert storage.list_reports()[0]["question_count"] == 8


@pytest.mark.parametrize("invalid", ["not json", {"title": "incomplete"}])
def test_retries_invalid_output_once_then_succeeds(invalid):
    outputs = iter([invalid, report_draft()])
    result = prediction.generate_report("后端岗位" * 6, chat_json=lambda _: next(outputs))
    assert len(result["questions"]) == 8


@pytest.mark.parametrize("field,value", [
    ("points", ["valid", " ", "valid"]),
    ("points", []),
    ("points", ["only one"]),
    ("points", ["point"] * 6),
    ("question", " "),
    ("category", " "),
    ("difficulty", "unknown"),
])
def test_rejects_invalid_question_fields_without_saving(field, value):
    draft = deepcopy(report_draft())
    draft["questions"][0][field] = value
    calls = []

    def chat_json(prompt):
        calls.append(prompt)
        return draft

    with pytest.raises(prediction.PredictionLLMError):
        prediction.generate_report("后端岗位" * 6, chat_json=chat_json)
    assert len(calls) == 2
    assert storage.list_reports() == []


@pytest.mark.parametrize("count", [7, 13])
def test_rejects_question_counts_outside_eight_to_twelve(count):
    draft = report_draft()
    draft["questions"] = [draft["questions"][0]] * count
    with pytest.raises(prediction.PredictionLLMError):
        prediction.generate_report("后端岗位" * 6, chat_json=lambda _: draft)


def test_llm_transport_failure_is_wrapped_without_saving():
    def chat_json(_prompt):
        raise RuntimeError("upstream unavailable")

    with pytest.raises(prediction.PredictionLLMError):
        prediction.generate_report("后端岗位" * 6, chat_json=chat_json)
    assert storage.list_reports() == []


def test_configured_llm_uses_active_model_and_existing_chat_wrapper(monkeypatch):
    from services import llm, resume_optimizer

    model = SimpleNamespace(model="configured-model", api_key="configured-key")
    config = SimpleNamespace(resume_text="", get_active_model=lambda: model)
    monkeypatch.setattr(prediction, "get_config", lambda: config)
    client = object()
    requested_models = []
    chat_calls = []

    def get_client(active_model):
        requested_models.append(active_model)
        return client

    def non_stream_chat(active_client, active_model, prompt, **kwargs):
        chat_calls.append((active_client, active_model, prompt, kwargs))
        return json.dumps(report_draft(), ensure_ascii=False)

    monkeypatch.setattr(llm, "get_client_for_model", get_client)
    monkeypatch.setattr(resume_optimizer, "_non_stream_chat", non_stream_chat)
    result = prediction.generate_report("后端岗位" * 6)
    assert result["model"] == "configured-model"
    assert result["resume_summary"] == ""
    assert requested_models == [model]
    assert chat_calls[0][:2] == (client, model)
    assert "（未上传简历）" in chat_calls[0][2]
    assert chat_calls[0][3]["max_tokens"] >= 5000


def test_missing_api_key_fails_without_saving(monkeypatch):
    model = SimpleNamespace(model="unconfigured-model", api_key="")
    monkeypatch.setattr(prediction, "get_config", lambda: SimpleNamespace(
        resume_text="", get_active_model=lambda: model,
    ))
    with pytest.raises(prediction.PredictionLLMError, match="API Key"):
        prediction.generate_report("后端岗位" * 6)
    assert storage.list_reports() == []


def test_storage_keeps_latest_fifty_and_cascades_deleted_questions(monkeypatch):
    for index in range(52):
        monkeypatch.setattr(storage.time, "time", lambda index=index: float(index))
        prediction.generate_report("后端岗位" * 6, chat_json=lambda _: report_draft())
    items = storage.list_reports(limit=50)
    assert len(items) == 50
    assert items[0]["created_at"] == 51
    assert items[-1]["created_at"] == 2
    assert "jd_text" not in items[0]
    assert "resume_summary" not in items[0]
    assert storage.delete_report(items[0]["id"]) is True
    assert storage.get_report(items[0]["id"]) is None
    assert storage.delete_report(items[0]["id"]) is False
    with sqlite3.connect(sqlite_path("prediction.db")) as connection:
        assert connection.execute("SELECT COUNT(*) FROM questions").fetchone()[0] == 49 * 8
