from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import importlib
from pathlib import Path
import sys

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture
def registry():
    module = importlib.import_module("api.assist.streaming_registry")
    module.clear()
    yield module
    module.clear()


def test_register_append_snapshot_and_clear(registry):
    registry.register("qa-1", "问题", "manual_text", "模型")
    registry.append_answer("qa-1", "答")
    registry.append_answer("qa-1", "案")
    registry.append_think("qa-1", "思考")
    result = registry.snapshot()
    assert result == [{
        "id": "qa-1", "question": "问题", "answer": "答案", "think": "思考",
        "source": "manual_text", "model_name": "模型",
    }]
    result[0]["answer"] = "外部修改"
    assert registry.snapshot()[0]["answer"] == "答案"
    registry.clear("qa-1")
    registry.append_answer("qa-1", "迟到的片段")
    registry.append_think("qa-1", "迟到的思考")
    assert registry.snapshot() == []
    registry.clear("qa-1")
    registry.register("qa-2", "问题二", "asr", "模型")
    registry.clear()
    assert registry.snapshot() == []


def test_snapshot_is_bounded_and_ordered_by_start(registry):
    for index in range(10):
        registry.register(f"qa-{index}", str(index), "asr", "模型")
    assert [entry["id"] for entry in registry.snapshot()] == [
        "qa-2", "qa-3", "qa-4", "qa-5", "qa-6", "qa-7", "qa-8", "qa-9",
    ]
    registry.append_answer("qa-2", "更新不改变顺序")
    assert registry.snapshot()[0]["id"] == "qa-2"


def test_concurrent_appends_do_not_lose_chunks(registry):
    registry.register("qa", "问题", "asr", "模型")

    def append_chunks():
        for _index in range(1000):
            registry.append_answer("qa", "答")
            registry.append_think("qa", "想")

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(append_chunks) for _index in range(8)]
        for future in futures:
            future.result()
    entry = registry.snapshot()[0]
    assert entry["answer"] == "答" * 8000
    assert entry["think"] == "想" * 8000


def test_cancelled_deferred_commit_is_removed_and_cannot_be_revived(registry):
    active = True
    registry.register("qa", "问题", "asr", "模型", is_active=lambda: active)
    active = False
    assert registry.snapshot() == []
    active = True
    registry.append_answer("qa", "迟到的片段")
    assert registry.snapshot() == []


@pytest.mark.parametrize("outcome", ["done", "error", "cancelled", "empty", "unexpected", "stale"])
def test_worker_tracks_published_chunks_and_clears_terminal_paths(registry, monkeypatch, outcome):
    helpers = importlib.import_module("test_assist_answer_worker")
    worker = helpers.answer_worker
    helpers.reset_session()
    monkeypatch.setattr(worker, "get_config", helpers._cfg)
    monkeypatch.setattr(worker, "build_system_prompt", lambda **_kwargs: "system")
    monkeypatch.setattr(worker, "get_token_stats", lambda: {"prompt": 0, "completion": 0, "total": 0})
    cancelled = False
    current = True
    observed = []

    def broadcast(event):
        if event["type"] == "answer_start":
            assert registry.snapshot()[0]["question"] == "问题"
        if event["type"] == "answer_chunk" and outcome == "done":
            observed.append(registry.snapshot()[0])
        if outcome == "unexpected" and event["type"] == "answer_start":
            raise RuntimeError("广播异常")

    def stream(*_args, **_kwargs):
        nonlocal cancelled, current
        yield "think", "分析"
        yield "text", "" if outcome == "empty" else "答案"
        if outcome == "error":
            raise RuntimeError("生成异常")
        if outcome == "cancelled":
            cancelled = True
        if outcome == "stale":
            current = False

    monkeypatch.setattr(worker, "chat_stream_single_model", stream)
    deps = helpers._deps(broadcasts=[], abort_check=lambda: cancelled)
    deps = replace(deps, broadcast=broadcast, is_session_current=lambda _version: current)
    if outcome == "unexpected":
        with pytest.raises(RuntimeError, match="广播异常"):
            worker.process_question_parallel(("问题", None, True, "manual_text", {}), 1, 0, 0, deps)
    else:
        worker.process_question_parallel(("问题", None, True, "manual_text", {}), 1, 0, 0, deps)
    assert registry.snapshot() == []
    if outcome == "done":
        assert observed[0]["answer"] == "答案"
        assert observed[0]["think"] == "分析"


@pytest.mark.parametrize("cancel", [False, True])
def test_worker_keeps_snapshot_until_deferred_commit_or_cancellation(registry, monkeypatch, cancel):
    helpers = importlib.import_module("test_assist_answer_worker")
    pipeline = importlib.import_module("api.assist.pipeline")
    worker = helpers.answer_worker
    helpers.reset_session()
    monkeypatch.setattr(worker, "get_config", helpers._cfg)
    monkeypatch.setattr(worker, "build_system_prompt", lambda **_kwargs: "system")
    monkeypatch.setattr(worker, "chat_stream_single_model", lambda *_args, **_kwargs: iter([("text", "答案")]))
    pending = []
    version = pipeline._task_session_version
    deps = replace(
        helpers._deps(broadcasts=[], flush_commit=lambda _seq, commit: pending.append(commit)),
        is_session_current=lambda captured: captured == pipeline._task_session_version,
    )
    worker.process_question_parallel(("问题", None, True, "manual_text", {}), 1, 0, version, deps)
    assert registry.snapshot()[0]["answer"] == "答案"
    monkeypatch.setattr(pipeline, "_task_session_version", version)
    if cancel:
        pipeline.cancel_answer_work()
        assert registry.snapshot() == []
    pending[0]()
    assert registry.snapshot() == []


def test_cancel_discards_queued_commit_and_releases_registry_entry(registry, monkeypatch):
    helpers = importlib.import_module("test_assist_answer_worker")
    pipeline = importlib.import_module("api.assist.pipeline")
    worker = helpers.answer_worker
    helpers.reset_session()
    monkeypatch.setattr(worker, "get_config", helpers._cfg)
    monkeypatch.setattr(worker, "build_system_prompt", lambda **_kwargs: "system")
    monkeypatch.setattr(worker, "chat_stream_single_model", lambda *_args, **_kwargs: iter([("text", "答案")]))
    monkeypatch.setattr(pipeline, "_commit_buffer", {})
    monkeypatch.setattr(pipeline, "_next_commit_seq", 0)
    monkeypatch.setattr(pipeline, "_task_session_version", pipeline._task_session_version)
    deps = helpers._deps(broadcasts=[], flush_commit=pipeline._flush_commit)
    worker.process_question_parallel(("问题", None, True, "manual_text", {}), 1, 0, 0, deps)
    assert registry.snapshot()[0]["answer"] == "答案"
    assert 1 in pipeline._commit_buffer
    pipeline.cancel_answer_work()
    assert not registry._entries
