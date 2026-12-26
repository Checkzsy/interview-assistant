from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import importlib  # noqa: E402

from core.session import get_session, reset_session  # noqa: E402
from api.assist import answer_worker, pipeline  # noqa: E402


class _Logger:
    def info(self, *args, **kwargs):
        pass

    def warning(self, *args, **kwargs):
        pass

    def error(self, *args, **kwargs):
        pass


def _cfg():
    return SimpleNamespace(
        models=[
            SimpleNamespace(
                name="模型一",
                api_key="k",
                model="fake",
                enabled=True,
                supports_vision=False,
            )
        ],
        written_exam_mode=False,
        written_exam_think=False,
        screen_capture_region="left_half",
        kb_enabled=False,
        kb_trigger_modes=[],
        assist_realtime_max_tokens=720,
        assist_realtime_high_churn_max_tokens=320,
    )


def _deps(
    *, broadcasts: list[dict], knowledge: list | None = None, skips: list[int] | None = None
):
    knowledge = knowledge if knowledge is not None else []
    skips = skips if skips is not None else []

    def _submit_knowledge_record(question, answer, qa_id="", candidate_answer=""):
        knowledge.append((question, answer, qa_id, candidate_answer))
        return True

    return answer_worker.AnswerWorkerDeps(
        abort_check=lambda: False,
        is_session_current=lambda _version: True,
        flush_commit=lambda _seq, apply_fn: apply_fn(),
        mark_seq_skipped=skips.append,
        submit_knowledge_record=_submit_knowledge_record,
        broadcast=broadcasts.append,
        logger=_Logger(),
        error_logger=_Logger(),
        model_cfg_snapshot=_cfg().models[0],
        config_snapshot=_cfg(),
    )


def _seed_original_qa():
    reset_session()
    session = get_session()
    session.add_user_message("原始问题")
    session.add_assistant_message("原始回答")
    session.add_qa(
        "原始问题",
        "原始回答",
        qa_id="orig-1",
        source="manual_text",
        model_name="模型一",
    )
    return session


def test_refine_creates_new_qa_without_touching_history_or_knowledge(
    monkeypatch: pytest.MonkeyPatch,
):
    session = _seed_original_qa()
    history_before = [dict(item) for item in session.conversation_history]
    broadcasts: list[dict] = []
    knowledge: list = []
    captured: dict[str, Any] = {}

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        captured["messages"] = messages
        captured["system_prompt"] = system_prompt
        yield ("text", "更简洁的答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=7,
        model_idx=0,
        sess_v=0,
        deps=_deps(broadcasts=broadcasts, knowledge=knowledge),
    )

    assert [event["type"] for event in broadcasts] == [
        "answer_start",
        "answer_chunk",
        "answer_done",
        "token_update",
    ]
    assert broadcasts[0]["question"] == "原始问题 · 更简洁"
    assert broadcasts[-2]["answer"] == "更简洁的答案"
    assert knowledge == []
    assert session.conversation_history == history_before
    assert len(session.qa_pairs) == 2
    original, refined = session.qa_pairs
    assert original.id == "orig-1" and original.answer == "原始回答"
    assert refined.id == broadcasts[0]["id"]
    assert refined.question == "原始问题 · 更简洁"
    assert refined.answer == "更简洁的答案"
    assert "更简洁" in (captured["system_prompt"] or "")
    assert "原始回答" in str(captured["messages"])


def test_refine_regenerate_does_not_send_original_answer(monkeypatch: pytest.MonkeyPatch):
    _seed_original_qa()
    broadcasts: list[dict] = []
    captured: dict[str, Any] = {}

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        captured["messages"] = messages
        captured["system_prompt"] = system_prompt
        yield ("text", "重新生成的答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "regenerate",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=8,
        model_idx=0,
        sess_v=0,
        deps=_deps(broadcasts=broadcasts),
    )

    payload = str(captured["messages"])
    assert "原始问题" in payload
    assert "原始回答" not in payload
    assert broadcasts[0]["question"] == "原始问题 · 重答"
    assert len(get_session().qa_pairs) == 2


def test_refine_routes_submit_task_and_validate(monkeypatch: pytest.MonkeyPatch):
    assist_routes = importlib.import_module("api.assist.routes")
    reset_session()
    session = get_session()
    session.add_qa("怎么设计缓存？", "用 Redis。", qa_id="orig-1", source="manual_text")
    submitted = []
    monkeypatch.setattr(
        assist_routes, "submit_answer_task", lambda task: submitted.append(task) or True
    )

    res = asyncio.run(
        assist_routes.api_refine(
            assist_routes.RefineQuestion(qa_id="orig-1", action="structured")
        )
    )

    assert res == {"ok": True}
    assert len(submitted) == 1
    text, image, manual, source, meta = submitted[0]
    assert text == "怎么设计缓存？"
    assert image is None
    assert manual is True
    assert source == "manual_text"
    assert meta["refine_qa_id"] == "orig-1"
    assert meta["refine_action"] == "structured"
    assert meta["refine_original_answer"] == "用 Redis。"
    assert meta["origin"] == "manual_refine"

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            assist_routes.api_refine(
                assist_routes.RefineQuestion(qa_id="missing", action="shorter")
            )
        )
    assert exc_info.value.status_code == 404

    monkeypatch.setattr(assist_routes, "submit_answer_task", lambda task: False)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            assist_routes.api_refine(
                assist_routes.RefineQuestion(qa_id="orig-1", action="shorter")
            )
        )
    assert exc_info.value.status_code == 503


def test_refine_route_is_mounted_under_assist_prefix():
    assist_routes = importlib.import_module("api.assist.routes")
    paths = {getattr(route, "path", "") for route in assist_routes.router.routes}
    assert "/assist/refine" in paths


def test_refine_strips_previous_action_suffix(monkeypatch: pytest.MonkeyPatch):
    assist_routes = importlib.import_module("api.assist.routes")
    reset_session()
    session = get_session()
    session.add_qa("怎么设计缓存？ · 更简洁 · 更口语", "用 Redis。", qa_id="refined-1", source="manual_text")
    submitted = []
    monkeypatch.setattr(
        assist_routes, "submit_answer_task", lambda task: submitted.append(task) or True
    )

    asyncio.run(
        assist_routes.api_refine(
            assist_routes.RefineQuestion(qa_id="refined-1", action="structured")
        )
    )

    assert submitted[0][0] == "怎么设计缓存？"
    assert submitted[0][4]["refine_original_question"] == "怎么设计缓存？"


def test_refine_rejects_duplicate_in_flight_refine(monkeypatch: pytest.MonkeyPatch):
    assist_routes = importlib.import_module("api.assist.routes")
    reset_session()
    session = get_session()
    session.add_qa("怎么设计缓存？", "用 Redis。", qa_id="orig-1", source="manual_text")
    monkeypatch.setattr(assist_routes, "has_pending_refine", lambda qa_id: qa_id == "orig-1")

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            assist_routes.api_refine(
                assist_routes.RefineQuestion(qa_id="orig-1", action="shorter")
            )
        )
    assert exc_info.value.status_code == 409


def test_refine_prompt_build_failure_skips_commit_seq(monkeypatch: pytest.MonkeyPatch):
    session = _seed_original_qa()
    del session
    broadcasts: list[dict] = []
    skips: list[int] = []
    monkeypatch.setattr(
        answer_worker,
        "build_refine_system_prompt",
        lambda _action: (_ for _ in ()).throw(RuntimeError("boom")),
    )

    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=9,
        model_idx=0,
        sess_v=0,
        deps=_deps(broadcasts=broadcasts, skips=skips),
    )

    assert skips == [9]
    assert broadcasts and broadcasts[0]["type"] == "answer_error"


def test_refine_commit_failure_reports_error_and_clears_registry(
    monkeypatch: pytest.MonkeyPatch,
):
    session = _seed_original_qa()
    broadcasts: list[dict] = []
    skips: list[int] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_add_qa(*_args, **_kwargs):
        raise RuntimeError("db down")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    monkeypatch.setattr(session, "add_qa", fail_add_qa)

    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=10,
        model_idx=0,
        sess_v=0,
        deps=_deps(broadcasts=broadcasts, skips=skips),
    )

    assert skips == []
    assert any(item.get("type") == "answer_error" for item in broadcasts)
    assert not any(item.get("type") == "answer_done" for item in broadcasts)
    assert len(session.qa_pairs) == 1
    from api.assist import streaming_registry

    assert not any(
        str(entry.get("question", "")).endswith("· 更简洁")
        for entry in streaming_registry.snapshot()
    )


def test_refine_persistence_failure_does_not_block_next_commit(
    monkeypatch: pytest.MonkeyPatch,
):
    from api.assist import streaming_registry

    session = _seed_original_qa()
    broadcasts: list[dict] = []
    skips: list[int] = []
    commit_buffer: dict[int, Any] = {}
    skipped_commit_seqs: set[int] = set()
    commit_lock = threading.Lock()
    original_add_qa = session.add_qa
    add_qa_calls = 0

    def fail_refine_once(question, answer, **kwargs):
        nonlocal add_qa_calls
        add_qa_calls += 1
        if add_qa_calls == 1:
            raise RuntimeError("db down")
        return original_add_qa(question, answer, **kwargs)

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    monkeypatch.setattr(session, "add_qa", fail_refine_once)
    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    monkeypatch.setattr(pipeline, "_commit_buffer", commit_buffer)
    monkeypatch.setattr(pipeline, "_skipped_commit_seqs", skipped_commit_seqs)
    monkeypatch.setattr(pipeline, "_next_commit_seq", 10)
    monkeypatch.setattr(pipeline, "_commit_lock", commit_lock)

    next_commit_effects: list[str] = []
    thread_errors: list[BaseException] = []
    thread: threading.Thread | None = None
    try:
        pipeline._flush_commit(
            11,
            lambda: (
                session.add_qa(
                    "后续问题", "后续答案", qa_id="next-11", source="manual_text"
                ),
                next_commit_effects.append("N+1"),
            ),
        )

        def submit_refine():
            try:
                deps = replace(
                    _deps(broadcasts=broadcasts, skips=skips),
                    flush_commit=pipeline._flush_commit,
                    mark_seq_skipped=pipeline._mark_seq_skipped,
                )
                answer_worker.process_question_parallel(
                    (
                        "原始问题",
                        None,
                        True,
                        "manual_text",
                        {
                            "origin": "manual_refine",
                            "refine_qa_id": "orig-1",
                            "refine_action": "shorter",
                            "refine_original_question": "原始问题",
                            "refine_original_answer": "原始回答",
                        },
                    ),
                    seq=10,
                    model_idx=0,
                    sess_v=0,
                    deps=deps,
                )
            except BaseException as exc:
                thread_errors.append(exc)

        thread = threading.Thread(target=submit_refine, daemon=True)
        thread.start()
        thread.join(timeout=5)

        assert not thread.is_alive(), "refine commit callback deadlocked on the commit lock"
        assert add_qa_calls == 2
        assert next_commit_effects == ["N+1"]
        assert [qa.id for qa in session.qa_pairs] == ["orig-1", "next-11"]
        assert pipeline._next_commit_seq == 12
        assert not commit_buffer
        assert not skipped_commit_seqs
        assert 10 not in commit_buffer and 11 not in commit_buffer
        assert 10 not in skipped_commit_seqs and 11 not in skipped_commit_seqs
        assert commit_lock.acquire(blocking=False)
        commit_lock.release()
        assert skips == []
        assert any(item.get("type") == "answer_error" for item in broadcasts)
        assert not any(item.get("type") == "answer_done" for item in broadcasts)
        assert session.qa_pairs[0].question == "原始问题"
        assert session.qa_pairs[0].answer == "原始回答"
        assert not any(
            str(entry.get("question", "")).endswith("· 更简洁")
            for entry in streaming_registry.snapshot()
        )
    finally:
        if thread is not None and thread.is_alive():
            try:
                commit_lock.release()
            except RuntimeError:
                pass
            thread.join(timeout=1)
        if thread is not None and thread.is_alive():
            raise AssertionError("refine worker remained alive during cleanup")
        monkeypatch.undo()


def test_refine_commit_session_lookup_failure_preserves_existing_qa(
    monkeypatch: pytest.MonkeyPatch,
):
    session = _seed_original_qa()
    original_pairs = list(session.qa_pairs)
    broadcasts: list[dict] = []
    errors: list[str] = []

    class ErrorRecorder:
        def info(self, *args, **kwargs):
            pass

        def warning(self, *args, **kwargs):
            pass

        def error(self, message, *args, **kwargs):
            errors.append(message % args if args else str(message))

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_get_session():
        raise RuntimeError("session lookup failed")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    monkeypatch.setattr(answer_worker, "get_session", fail_get_session)
    deps = replace(_deps(broadcasts=broadcasts), error_logger=ErrorRecorder())

    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=9,
        model_idx=0,
        sess_v=0,
        deps=deps,
    )

    assert session.qa_pairs == original_pairs
    assert [qa.id for qa in session.qa_pairs] == ["orig-1"]
    assert any("_commit_refine failed" in message for message in errors)
    assert any("session lookup failed" in message for message in errors)
    assert any(event.get("type") == "answer_error" for event in broadcasts)
    assert not any(event.get("type") == "answer_done" for event in broadcasts)


def test_refine_commit_failure_preserves_concurrent_qa(
    monkeypatch: pytest.MonkeyPatch,
):
    session = _seed_original_qa()
    broadcasts: list[dict] = []
    writer_started = threading.Event()
    writer_done = threading.Event()
    writer_completed_before_failure: list[bool] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_after_concurrent_writer(event):
        broadcasts.append(event)
        if event.get("type") == "answer_done":
            writer_started.set()
            writer_completed_before_failure.append(writer_done.wait(timeout=2))
            raise RuntimeError("broadcast failed after concurrent write")

    def concurrent_writer():
        if writer_started.wait(timeout=2):
            with answer_worker.conversation_lock:
                session.add_qa("并发问题", "并发回答", qa_id="concurrent-1")
            writer_done.set()

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    deps = replace(_deps(broadcasts=broadcasts), broadcast=fail_after_concurrent_writer)
    writer = threading.Thread(target=concurrent_writer)
    writer.start()
    answer_worker.process_question_parallel(
        (
            "原始问题", None, True, "manual_text",
            {"origin": "manual_refine", "refine_qa_id": "orig-1", "refine_action": "shorter",
             "refine_original_question": "原始问题", "refine_original_answer": "原始回答"},
        ),
        seq=9, model_idx=0, sess_v=0, deps=deps,
    )
    writer.join(timeout=2)
    assert not writer.is_alive()
    assert writer_completed_before_failure == [True]
    assert [qa.id for qa in session.qa_pairs] == ["orig-1", "concurrent-1"]


def test_refine_commit_failure_restores_evicted_qa_and_preserves_concurrent_qa(
    monkeypatch: pytest.MonkeyPatch,
):
    reset_session()
    session = get_session()
    for index in range(80):
        session.add_qa(f"问题 {index}", f"回答 {index}", qa_id=f"original-{index}")
    broadcasts: list[dict] = []
    writer_started = threading.Event()
    writer_done = threading.Event()
    writer_completed_before_failure: list[bool] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_after_concurrent_writer(event):
        broadcasts.append(event)
        if event.get("type") == "answer_done":
            writer_started.set()
            writer_completed_before_failure.append(writer_done.wait(timeout=2))
            raise RuntimeError("broadcast failed after concurrent write")

    def concurrent_writer():
        if writer_started.wait(timeout=2):
            with answer_worker.conversation_lock:
                session.add_qa("并发问题", "并发回答", qa_id="concurrent-1")
            writer_done.set()

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    deps = replace(_deps(broadcasts=broadcasts), broadcast=fail_after_concurrent_writer)
    writer = threading.Thread(target=concurrent_writer)
    writer.start()
    answer_worker.process_question_parallel(
        (
            "问题 0", None, True, "manual_text",
            {"origin": "manual_refine", "refine_qa_id": "original-0", "refine_action": "shorter",
             "refine_original_question": "问题 0", "refine_original_answer": "回答 0"},
        ),
        seq=9, model_idx=0, sess_v=0, deps=deps,
    )
    writer.join(timeout=2)
    assert not writer.is_alive()
    assert writer_completed_before_failure == [True]
    assert len(session.qa_pairs) == session.MAX_QA_PAIRS
    ids = [qa.id for qa in session.qa_pairs]
    assert "original-79" in ids
    assert "original-0" not in ids
    assert "original-1" in ids
    assert "concurrent-1" in ids
    assert len(ids) == len(set(ids)) == session.MAX_QA_PAIRS
    assert not any(qa.id.startswith("qa-9-") for qa in session.qa_pairs)


def test_refine_commit_failure_restores_full_qa_snapshot_at_capacity(
    monkeypatch: pytest.MonkeyPatch,
):
    reset_session()
    session = get_session()
    session.add_qa(
        "原始问题",
        "原始回答",
        qa_id="orig-1",
        source="manual_text",
        model_name="模型一",
    )
    for index in range(79):
        session.add_qa(
            f"填充问题 {index}",
            f"填充回答 {index}",
            qa_id=f"filler-{index}",
            source="manual_text",
            model_name="模型一",
        )
    original_pairs = list(session.qa_pairs)
    original_ids = [qa.id for qa in original_pairs]
    assert len(original_pairs) == 80
    broadcasts: list[dict] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_on_answer_done(event):
        broadcasts.append(event)
        if event.get("type") == "answer_done":
            raise RuntimeError("broadcast failed after add_qa")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    deps = replace(_deps(broadcasts=broadcasts), broadcast=fail_on_answer_done)

    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=9,
        model_idx=0,
        sess_v=0,
        deps=deps,
    )

    assert len(session.qa_pairs) == 80
    assert [qa.id for qa in session.qa_pairs] == original_ids
    assert [id(qa) for qa in session.qa_pairs] == [id(qa) for qa in original_pairs]
    assert any(event.get("type") == "answer_error" for event in broadcasts)
    assert not any(qa.id not in set(original_ids) for qa in session.qa_pairs)


def test_refine_commit_failure_restores_qa_evicted_by_temporary_refine_slot(
    monkeypatch: pytest.MonkeyPatch,
):
    reset_session()
    session = get_session()
    for index in range(session.MAX_QA_PAIRS - 1):
        session.add_qa(f"问题 {index}", f"回答 {index}", qa_id=f"original-{index}")
    broadcasts: list[dict] = []
    writer_started = threading.Event()
    writer_done = threading.Event()
    writer_completed_before_failure: list[bool] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    def fail_after_concurrent_writer(event):
        broadcasts.append(event)
        if event.get("type") == "answer_done":
            writer_started.set()
            writer_completed_before_failure.append(writer_done.wait(timeout=2))
            raise RuntimeError("broadcast failed after concurrent write")

    def concurrent_writer():
        if writer_started.wait(timeout=2):
            with answer_worker.conversation_lock:
                session.add_qa("并发问题", "并发回答", qa_id="concurrent-1")
            writer_done.set()

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    deps = replace(_deps(broadcasts=broadcasts), broadcast=fail_after_concurrent_writer)
    writer = threading.Thread(target=concurrent_writer)
    writer.start()
    answer_worker.process_question_parallel(
        (
            "问题 0", None, True, "manual_text",
            {"origin": "manual_refine", "refine_qa_id": "original-0", "refine_action": "shorter",
             "refine_original_question": "问题 0", "refine_original_answer": "回答 0"},
        ),
        seq=9, model_idx=0, sess_v=0, deps=deps,
    )
    writer.join(timeout=2)
    assert not writer.is_alive()
    assert writer_completed_before_failure == [True]
    expected_ids = [f"original-{index}" for index in range(session.MAX_QA_PAIRS - 1)]
    assert [qa.id for qa in session.qa_pairs] == expected_ids + ["concurrent-1"]
    assert len(session.qa_pairs) == session.MAX_QA_PAIRS
    assert any(event.get("type") == "answer_error" for event in broadcasts)


def test_refine_commit_skips_when_session_is_no_longer_current(
    monkeypatch: pytest.MonkeyPatch,
):
    session = _seed_original_qa()
    original_pairs = list(session.qa_pairs)
    broadcasts: list[dict] = []

    def fake_stream(model_cfg, messages, system_prompt=None, **_kwargs):
        yield ("text", "改写后的答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    deps = replace(
        _deps(broadcasts=broadcasts),
        is_session_current=lambda _version: False,
    )

    answer_worker.process_question_parallel(
        (
            "原始问题",
            None,
            True,
            "manual_text",
            {
                "origin": "manual_refine",
                "refine_qa_id": "orig-1",
                "refine_action": "shorter",
                "refine_original_question": "原始问题",
                "refine_original_answer": "原始回答",
            },
        ),
        seq=9,
        model_idx=0,
        sess_v=0,
        deps=deps,
    )

    assert session.qa_pairs == original_pairs
    assert [qa.id for qa in session.qa_pairs] == ["orig-1"]
    assert not any(event.get("type") == "answer_done" for event in broadcasts)


def test_refine_routes_reject_qa_still_streaming(monkeypatch: pytest.MonkeyPatch):
    assist_routes = importlib.import_module("api.assist.routes")
    from api.assist import streaming_registry

    reset_session()
    session = get_session()
    session.add_qa("怎么设计缓存？", "正在生成", qa_id="active-1", source="manual_text")
    monkeypatch.setattr(streaming_registry, "snapshot", lambda: [{"id": "active-1"}])

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            assist_routes.api_refine(
                assist_routes.RefineQuestion(qa_id="active-1", action="shorter")
            )
        )
    assert exc_info.value.status_code == 409
