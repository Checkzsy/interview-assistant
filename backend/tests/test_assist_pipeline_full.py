from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
import sys
import threading
from threading import Thread as _RealThread

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.session import get_session, reset_session  # noqa: E402
from api.assist import answer_worker, pipeline  # noqa: E402


class _DeferredThread:
    started: list["_DeferredThread"] = []

    def __init__(self, target, args=(), kwargs=None, daemon=None, name=None):
        self.target = target
        self.args = args
        self.kwargs = kwargs or {}
        self.daemon = daemon
        self.name = name

    def start(self):
        self.started.append(self)

    def is_alive(self):
        return False

    def join(self, timeout=None):
        return None

    def run(self):
        self.target(*self.args, **self.kwargs)


class _DeferredTimer(_DeferredThread):
    started: list["_DeferredTimer"] = []

    def __init__(self, interval, function, args=None, kwargs=None, daemon=None):
        super().__init__(function, args=tuple(args or ()), kwargs=kwargs or {}, daemon=daemon)
        self.interval = interval
        self.cancelled = False

    def cancel(self):
        self.cancelled = True


def _cfg():
    models = [
        SimpleNamespace(
            name="模型一",
            api_key="k1",
            model="fake-1",
            enabled=True,
            supports_vision=False,
        ),
        SimpleNamespace(
            name="模型二",
            api_key="k2",
            model="fake-2",
            enabled=True,
            supports_vision=False,
        ),
    ]
    cfg = SimpleNamespace(
        models=models,
        active_model=0,
        max_parallel_answers=2,
        written_exam_mode=False,
        written_exam_think=False,
        screen_capture_region="left_half",
        kb_enabled=False,
        kb_trigger_modes=[],
        assist_asr_interrupt_running=False,
    )
    cfg.get_active_model = lambda: cfg.models[cfg.active_model]
    return cfg


@pytest.fixture(autouse=True)
def reset_pipeline_state(monkeypatch: pytest.MonkeyPatch):
    reset_session()
    pipeline._answer_generation = 0
    pipeline._pending.clear()
    pipeline._dispatch_timer = None
    pipeline._answer_worker_threads.clear()
    pipeline._in_flight_tasks.clear()
    pipeline._latest_asr_turn_id = 0
    pipeline._reset_asr_merge_buffer()
    pipeline._reset_pending_asr_group()
    pipeline._recent_asr_turn_monos = []
    pipeline._commit_buffer.clear()
    pipeline._skipped_commit_seqs.clear()
    pipeline._next_commit_seq = 0
    with pipeline._commit_lock:
        pipeline._commit_failures.clear()
    pipeline._next_submit_seq = 0
    pipeline._task_session_version = 0
    monkeypatch.setattr(pipeline, "_recording_group", None)
    pipeline._interview_thread = None
    pipeline._candidate_thread = None
    pipeline._stop_event.clear()
    pipeline._pause_event.clear()
    pipeline._candidate_flush_event.clear()
    pipeline._flush_stop_event.clear()
    _DeferredThread.started = []
    _DeferredTimer.started = []

    cfg = _cfg()
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "get_model_health", lambda _idx: None)
    monkeypatch.setattr(pipeline.threading, "Thread", _DeferredThread)
    monkeypatch.setattr(pipeline.threading, "Timer", _DeferredTimer)
    monkeypatch.setattr(pipeline, "_submit_knowledge_record", lambda _q, _a, *_rest: True)
    monkeypatch.setattr(answer_worker, "build_system_prompt", lambda **_kwargs: "system")
    monkeypatch.setattr(
        answer_worker,
        "get_token_stats",
        lambda: {"prompt": 1, "completion": 2, "total": 3, "by_model": {}},
    )


def test_submit_answer_task_runs_through_dispatch_worker_and_commit(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    def fake_stream(model_cfg, messages, **_kwargs):
        question = messages[-1]["content"]
        yield ("text", f"{model_cfg.name}:{question}")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    accepted = pipeline.submit_answer_task(
        ("Redis 怎么持久化？", None, True, "manual_text", {"origin": "manual"})
    )

    assert accepted is True
    assert len(_DeferredThread.started) == 1

    _DeferredThread.started[0].run()

    event_types = [event["type"] for event in broadcasts]
    assert event_types == ["answer_start", "answer_chunk", "answer_done", "token_update"]
    assert pipeline._pending == []
    assert pipeline._in_flight_tasks == {}
    assert pipeline._next_submit_seq == 1
    assert pipeline._next_commit_seq == 1

    session = get_session()
    assert [qa.question for qa in session.qa_pairs] == ["Redis 怎么持久化？"]
    assert [qa.answer for qa in session.qa_pairs] == ["模型一:Redis 怎么持久化？"]


def test_commit_queue_isolates_callback_error_records_it_and_drains_later():
    committed: list[str] = []
    lock_states: list[bool] = []

    def fail_commit():
        lock_states.append(pipeline._commit_lock.locked())
        raise RuntimeError("commit boom")

    def commit_seq1():
        lock_states.append(pipeline._commit_lock.locked())
        committed.append("seq1")

    pipeline._flush_commit(1, commit_seq1)
    assert pipeline._next_commit_seq == 0, "seq1 must wait for seq0"

    pipeline._flush_commit(0, fail_commit)

    assert committed == ["seq1"]
    assert lock_states == [True, True]
    assert pipeline._next_commit_seq == 2
    assert pipeline._commit_buffer == {}
    assert not pipeline._commit_lock.locked()
    assert [(failure.seq, failure.message) for failure in pipeline._commit_failure_snapshot()] == [(0, "commit boom")]
    assert not isinstance(pipeline._commit_failure_snapshot()[0], BaseException)


def test_commit_failure_snapshot_is_lock_protected_and_reset_clears_failures():
    pipeline._flush_commit(0, lambda: (_ for _ in ()).throw(RuntimeError("before reset")))
    pipeline._reset_answer_state()
    assert pipeline._commit_failure_snapshot() == ()

    pipeline._flush_commit(0, lambda: (_ for _ in ()).throw(ValueError("after reset")))
    snapshot = pipeline._commit_failure_snapshot()
    assert len(snapshot) == 1
    assert snapshot[0].seq == 0
    assert snapshot[0].error_type == "ValueError"
    assert snapshot[0].message == "after reset"


def test_commit_failure_callback_does_not_deadlock_when_commit_lock_is_held():
    pipeline._flush_commit(0, lambda: (_ for _ in ()).throw(RuntimeError("held lock")))
    assert pipeline._commit_failure_snapshot()[0].seq == 0


def test_commit_failure_record_and_reset_linearize_across_threads(
    monkeypatch: pytest.MonkeyPatch,
):
    reset_waiting_on_commit_lock = threading.Event()
    reset_finished = threading.Event()
    original_merge_reset = pipeline._reset_asr_merge_buffer_locked

    def notify_before_commit_lock():
        original_merge_reset()
        reset_waiting_on_commit_lock.set()

    monkeypatch.setattr(
        pipeline, "_reset_asr_merge_buffer_locked", notify_before_commit_lock
    )

    def run_reset():
        pipeline._reset_answer_state()
        reset_finished.set()

    reset_thread = _RealThread(target=run_reset, daemon=True)
    with pipeline._commit_lock:
        reset_thread.start()
        assert reset_waiting_on_commit_lock.wait(timeout=2)
        pipeline._record_commit_failure(7, RuntimeError("before reset"))
        assert not reset_finished.is_set()

    reset_thread.join(timeout=2)
    assert not reset_thread.is_alive()
    assert reset_finished.is_set()
    assert pipeline._commit_failure_snapshot() == ()

    writer_finished = threading.Event()

    def fail_after_reset():
        pipeline._flush_commit(0, lambda: (_ for _ in ()).throw(ValueError("after reset")))
        writer_finished.set()

    writer_thread = _RealThread(target=fail_after_reset, daemon=True)
    writer_thread.start()
    writer_thread.join(timeout=2)
    assert not writer_thread.is_alive()
    assert writer_finished.is_set()
    snapshot = pipeline._commit_failure_snapshot()
    assert [(item.seq, item.error_type, item.message) for item in snapshot] == [
        (0, "ValueError", "after reset")
    ]


def test_dispatched_worker_keeps_selected_model_when_settings_reorder_models(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)

    def fake_stream(model_cfg, messages, **_kwargs):
        question = messages[-1]["content"]
        yield ("text", f"{model_cfg.name}:{question}")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    cfg = pipeline.get_config()
    assert pipeline.submit_answer_task(
        ("配置更新期间的问题", None, True, "manual_text", {"origin": "manual"})
    )
    assert len(_DeferredThread.started) == 1

    cfg.models = [cfg.models[1], cfg.models[0]]
    cfg.active_model = 0
    _DeferredThread.started[0].run()

    session = get_session()
    assert [qa.answer for qa in session.qa_pairs] == ["模型一:配置更新期间的问题"]


def test_dispatched_worker_keeps_full_config_snapshot_when_settings_change(
    monkeypatch: pytest.MonkeyPatch,
):
    """Queued work must not switch prompt/generation settings mid-flight."""

    cfg = pipeline.get_config()
    cfg.written_exam_mode = True
    cfg.written_exam_think = False
    cfg.screen_capture_region = "left_half"
    cfg.max_tokens = 777
    cfg.models[0].supports_vision = True

    captured: dict[str, object] = {}
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)

    def fake_prompt(**kwargs):
        captured["prompt_mode"] = kwargs["mode"]
        captured["screen_region"] = kwargs["screen_region"]
        return "system"

    def fake_stream(_model_cfg, _messages, **kwargs):
        captured["override_think_mode"] = kwargs.get("override_think_mode")
        captured["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("text", "截图答案")

    monkeypatch.setattr(answer_worker, "build_system_prompt", fake_prompt)
    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    assert pipeline.submit_answer_task(
        (
            "截图题",
            "data:image/png;base64,queued",
            True,
            "server_screen_left",
            {"origin": "server_screen", "image_count": 1},
        )
    )
    assert len(_DeferredThread.started) == 1

    # Simulate a settings save while the worker is queued.
    cfg.written_exam_mode = False
    cfg.written_exam_think = True
    cfg.screen_capture_region = "right_half"
    cfg.max_tokens = 2048

    _DeferredThread.started[0].run()

    assert captured["prompt_mode"] == answer_worker.PROMPT_MODE_WRITTEN_EXAM
    assert captured["screen_region"] == "left_half"
    assert captured["override_think_mode"] is False
    assert captured["override_max_tokens"] == 777


def test_parallel_answers_commit_in_submit_order_when_workers_finish_out_of_order(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)

    def fake_stream(model_cfg, messages, **_kwargs):
        question = messages[-1]["content"]
        yield ("text", f"{model_cfg.name}:{question}")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    assert pipeline.submit_answer_task(
        ("第一个问题", None, True, "manual_text", {"origin": "manual"})
    )
    assert pipeline.submit_answer_task(
        ("第二个问题", None, True, "manual_text", {"origin": "manual"})
    )
    assert len(_DeferredThread.started) == 2

    _DeferredThread.started[1].run()
    assert get_session().qa_pairs == []
    assert pipeline._next_commit_seq == 0

    _DeferredThread.started[0].run()

    session = get_session()
    assert [qa.question for qa in session.qa_pairs] == ["第一个问题", "第二个问题"]
    assert [qa.answer for qa in session.qa_pairs] == [
        "模型一:第一个问题",
        "模型二:第二个问题",
    ]
    assert pipeline._next_commit_seq == 2
    assert pipeline._commit_buffer == {}


def test_cancel_after_dispatch_before_worker_start_suppresses_stale_answer(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    def fail_stream(*_args, **_kwargs):
        raise AssertionError("cancelled worker must not call the LLM")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fail_stream)

    assert pipeline.submit_answer_task(
        ("取消前的问题", None, True, "manual_text", {"origin": "manual"})
    )
    assert len(_DeferredThread.started) == 1

    pipeline.cancel_answer_work(reset_session_data=False)
    _DeferredThread.started[0].run()

    assert broadcasts == []
    assert get_session().qa_pairs == []
    assert pipeline._pending == []
    assert pipeline._in_flight_tasks == {}


def test_running_asr_worker_is_not_cancelled_by_new_asr_turn_by_default(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    def fake_stream(*_args, **_kwargs):
        yield ("text", "旧回答继续提交")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    pipeline._latest_asr_turn_id = 1
    assert pipeline.submit_answer_task(
        (
            "旧 ASR 问题",
            None,
            False,
            "conversation_mic",
            {"origin": "asr", "asr_turn_id": 1},
        )
    )
    assert len(_DeferredThread.started) == 1

    assert pipeline._begin_asr_turn() == 2
    _DeferredThread.started[0].run()

    event_types = [event["type"] for event in broadcasts]
    assert event_types == ["answer_start", "answer_chunk", "answer_done", "token_update"]
    assert [qa.answer for qa in get_session().qa_pairs] == ["旧回答继续提交"]
    assert pipeline._next_commit_seq == 1
    assert pipeline._in_flight_tasks == {}


def test_running_asr_worker_can_still_be_cancelled_when_interrupt_enabled(
    monkeypatch: pytest.MonkeyPatch,
):
    cfg = _cfg()
    cfg.assist_asr_interrupt_running = True
    cfg.max_parallel_answers = 1
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    def fake_stream(*_args, **_kwargs):
        yield ("text", "旧回答不应提交")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    pipeline._latest_asr_turn_id = 1
    assert pipeline.submit_answer_task(
        (
            "旧 ASR 问题",
            None,
            False,
            "conversation_mic",
            {"origin": "asr", "asr_turn_id": 1},
        )
    )
    assert pipeline._begin_asr_turn() == 2
    _DeferredThread.started[0].run()

    event_types = [event["type"] for event in broadcasts]
    assert event_types == ["answer_start", "answer_cancelled"]
    assert get_session().qa_pairs == []


def test_running_asr_worker_is_not_cancelled_when_parallel_slots_available(
    monkeypatch: pytest.MonkeyPatch,
):
    cfg = _cfg()
    cfg.assist_asr_interrupt_running = True
    cfg.max_parallel_answers = 2
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    def fake_stream(*_args, **_kwargs):
        yield ("text", "旧回答应继续提交")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    pipeline._latest_asr_turn_id = 1
    assert pipeline.submit_answer_task(
        (
            "旧 ASR 问题",
            None,
            False,
            "conversation_mic",
            {"origin": "asr", "asr_turn_id": 1},
        )
    )
    assert pipeline._begin_asr_turn() == 2
    _DeferredThread.started[0].run()

    event_types = [event["type"] for event in broadcasts]
    assert event_types == ["answer_start", "answer_chunk", "answer_done", "token_update"]
    assert [qa.answer for qa in get_session().qa_pairs] == ["旧回答应继续提交"]


def test_late_asr_constraint_tail_updates_deferred_pending_task(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)
    now_values = iter([100.0, 100.0])
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: next(now_values))

    task = (
        "rules 和 skills 的区别是什么",
        None,
        False,
        "conversation_loopback",
        {
            "origin": "asr",
            "asr_turn_id": 1,
            "utterances": ["rules 和 skills 的区别是什么"],
            "dispatch_after_mono": 101.2,
            "asr_tail_grace_until_mono": 101.2,
        },
    )

    assert pipeline.submit_answer_task(task)
    assert _DeferredThread.started == []
    assert len(_DeferredTimer.started) == 1

    merged = pipeline._append_late_asr_constraint_tail(
        "不要结合项目",
        "conversation_loopback",
        now_mono=100.6,
    )

    assert merged is True
    assert len(pipeline._pending) == 1
    updated_task = pipeline._pending[0][0]
    assert "rules 和 skills 的区别是什么" in updated_task[0]
    assert "不要结合项目" in updated_task[0]
    assert updated_task[4]["utterances"] == [
        "rules 和 skills 的区别是什么",
        "不要结合项目",
    ]


def test_immediate_submit_dispatches_without_timer(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: 100.0)
    task = ("immediate question", None, False, "manual_text", {"origin": "manual"})

    assert pipeline.submit_answer_task(task)
    assert len(_DeferredThread.started) == 1
    assert _DeferredTimer.started == []


def test_submit_answer_task_starts_daemon_timer_for_delayed_task(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: 100.0)
    task = (
        "delayed question",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.2},
    )

    assert pipeline.submit_answer_task(task)

    assert _DeferredThread.started == []
    assert len(_DeferredTimer.started) == 1
    timer = _DeferredTimer.started[0]
    assert timer.daemon is True
    assert timer.interval == pytest.approx(1.2)
    assert timer.target == pipeline._on_dispatch_timer


def test_stale_timer_dispatches_later_due_task_probe(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    first_task = (
        "first delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.0},
    )
    assert pipeline.submit_answer_task(first_task)
    stale_timer = _DeferredTimer.started[0]

    pipeline._reset_answer_state()

    second_task = (
        "second delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 102.0},
    )
    assert pipeline.submit_answer_task(second_task)
    assert pipeline._pending == [(second_task, 1, 1)]
    assert _DeferredThread.started == []
    state_before = (
        pipeline._answer_generation,
        pipeline._task_session_version,
        pipeline._next_submit_seq,
        pipeline._next_commit_seq,
        list(pipeline._in_flight_tasks.items()),
        list(pipeline._commit_buffer.keys()),
        set(pipeline._skipped_commit_seqs),
    )

    now[0] = 103.0
    stale_timer.run()

    assert _DeferredThread.started == []
    assert pipeline._pending == [(second_task, 1, 1)]
    assert broadcasts == []
    assert (
        pipeline._answer_generation,
        pipeline._task_session_version,
        pipeline._next_submit_seq,
        pipeline._next_commit_seq,
        list(pipeline._in_flight_tasks.items()),
        list(pipeline._commit_buffer.keys()),
        set(pipeline._skipped_commit_seqs),
    ) == state_before

    second_timer = _DeferredTimer.started[1]
    second_timer.run()

    assert len(_DeferredThread.started) == 1


def test_stale_timer_after_cancel_does_not_dispatch_later_due_task(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    first_task = (
        "first delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.0},
    )
    assert pipeline.submit_answer_task(first_task)
    stale_timer = _DeferredTimer.started[0]

    pipeline.cancel_answer_work(reset_session_data=False)

    second_task = (
        "second delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 102.0},
    )
    assert pipeline.submit_answer_task(second_task)
    assert pipeline._pending == [(second_task, 1, 1)]
    assert _DeferredThread.started == []
    state_before = (
        pipeline._answer_generation,
        pipeline._task_session_version,
        pipeline._next_submit_seq,
        pipeline._next_commit_seq,
        list(pipeline._in_flight_tasks.items()),
        list(pipeline._commit_buffer.keys()),
        set(pipeline._skipped_commit_seqs),
    )

    now[0] = 103.0
    stale_timer.run()

    assert _DeferredThread.started == []
    assert pipeline._pending == [(second_task, 1, 1)]
    assert broadcasts == []
    assert (
        pipeline._answer_generation,
        pipeline._task_session_version,
        pipeline._next_submit_seq,
        pipeline._next_commit_seq,
        list(pipeline._in_flight_tasks.items()),
        list(pipeline._commit_buffer.keys()),
        set(pipeline._skipped_commit_seqs),
    ) == state_before


def test_timer_early_fire_reschedules_remaining_delay(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    task = (
        "delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.2},
    )
    assert pipeline.submit_answer_task(task)
    first_timer = _DeferredTimer.started[0]
    assert first_timer.interval == pytest.approx(1.2)

    now[0] = 100.4
    first_timer.run()

    assert _DeferredThread.started == []
    assert len(_DeferredTimer.started) == 2
    second_timer = _DeferredTimer.started[1]
    assert second_timer.daemon is True
    assert second_timer.interval == pytest.approx(0.8)

    now[0] = 101.2
    second_timer.run()

    assert len(_DeferredThread.started) == 1
    assert _DeferredThread.started[0].target is pipeline._run_answer_worker


def test_delayed_dispatch_does_not_lose_wakeup_between_claim_and_schedule(
    monkeypatch: pytest.MonkeyPatch,
):
    monotonic_values = iter([100.0, 101.0])
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: next(monotonic_values))

    task = (
        "delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.0},
    )
    assert pipeline.submit_answer_task(task)
    assert len(pipeline._pending) == 1
    assert len(_DeferredTimer.started) == 1
    assert _DeferredTimer.started[0].interval == pytest.approx(1.0)


def test_worker_thread_start_failure_releases_claim_and_restores_pending(
    monkeypatch: pytest.MonkeyPatch,
):
    class _FailingThread:
        def __init__(self, *args, **kwargs):
            pass

        def start(self):
            raise RuntimeError("thread start failed")

    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)
    monkeypatch.setattr(pipeline.threading, "Thread", _FailingThread)
    task = ("immediate task", None, False, "manual_text", {"origin": "manual"})

    with pytest.raises(RuntimeError, match="thread start failed"):
        pipeline.submit_answer_task(task)

    assert pipeline._in_flight_tasks == {}
    assert pipeline._answer_worker_threads == {}
    assert pipeline._pending == [(task, 0, 0)]


def test_old_worker_finally_does_not_dispatch_new_session_task(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    first_task = ("old session task", None, False, "manual_text", {"origin": "manual"})
    assert pipeline.submit_answer_task(first_task)
    old_worker = _DeferredThread.started[0]

    pipeline._reset_answer_state()
    second_task = (
        "new delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 102.0},
    )
    assert pipeline.submit_answer_task(second_task)
    assert _DeferredThread.started == [old_worker]

    now[0] = 103.0
    old_worker.run()

    assert _DeferredThread.started == [old_worker]
    assert pipeline._pending == [(second_task, 1, 1)]
    assert broadcasts == []


def test_stale_worker_aborts_before_model_error_broadcast(monkeypatch: pytest.MonkeyPatch):
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline._reset_answer_state()
    task = ("stale task", None, False, "manual_text", {"origin": "manual"})
    pipeline._run_answer_worker(task, 0, 999, 0)

    assert broadcasts == []
    assert _DeferredThread.started == []


def test_shutdown_background_workers_joins_inflight_worker(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: 100.0)
    worker_started = threading.Event()
    worker_release = threading.Event()
    join_called = threading.Event()
    join_release = threading.Event()
    join_calls: list[object] = []

    class _JoinProbeThread(_RealThread):
        def join(self, timeout=None):
            join_calls.append(timeout)
            join_called.set()
            join_release.wait(timeout=1.0)
            return super().join(timeout=1.0)

    monkeypatch.setattr(pipeline.threading, "Thread", _JoinProbeThread)

    def blocking_worker(*_args, **_kwargs):
        worker_started.set()
        worker_release.wait(timeout=2.0)

    monkeypatch.setattr(pipeline, "_run_answer_worker", blocking_worker)
    monkeypatch.setattr(
        pipeline,
        "_knowledge_worker",
        SimpleNamespace(stop=lambda: None),
    )
    task = ("immediate question", None, False, "manual_text", {"origin": "manual"})
    assert pipeline.submit_answer_task(task)
    assert worker_started.wait(timeout=1.0)

    shutdown_done = threading.Event()

    def run_shutdown():
        pipeline.shutdown_background_workers()
        shutdown_done.set()

    shutdown_thread = _RealThread(target=run_shutdown)
    shutdown_thread.start()
    assert join_called.wait(timeout=1.0)
    assert not shutdown_done.is_set()
    assert join_calls == [pytest.approx(1.0)]
    worker_release.set()
    join_release.set()
    assert shutdown_done.wait(timeout=1.0)
    shutdown_thread.join(timeout=1.0)
    assert not shutdown_thread.is_alive()


def test_shutdown_background_workers_bounds_stuck_worker_join(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    class _StuckThread:
        def __init__(self):
            self.join_timeouts: list[float] = []

        def is_alive(self):
            return True

        def join(self, timeout=None):
            self.join_timeouts.append(timeout)
            now[0] += timeout

    stuck = _StuckThread()
    monkeypatch.setattr(pipeline, "_answer_worker_threads", {1: stuck})
    monkeypatch.setattr(
        pipeline,
        "_knowledge_worker",
        SimpleNamespace(stop=lambda: None),
    )

    assert pipeline.shutdown_background_workers() is None
    assert stuck.join_timeouts == [pytest.approx(1.0)]
    assert pipeline._answer_worker_threads == {1: stuck}


def test_shutdown_background_workers_cancels_pending_delayed_timer(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    task = (
        "delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.0},
    )
    assert pipeline.submit_answer_task(task)
    answer_timer = _DeferredTimer.started[0]
    stopped: list[bool] = []
    monkeypatch.setattr(
        pipeline,
        "_knowledge_worker",
        SimpleNamespace(stop=lambda: stopped.append(True)),
    )

    assert pipeline.shutdown_background_workers() is None
    assert stopped == [True]
    assert answer_timer.cancelled is True
    assert pipeline._pending == []
    assert _DeferredTimer.started == [answer_timer]
    assert _DeferredThread.started == []
    assert broadcasts == []

    now[0] = 101.0
    answer_timer.run()

    assert _DeferredThread.started == []
    assert broadcasts == []


def test_shutdown_with_pending_delayed_task_is_bounded_and_quiescent_probe(monkeypatch: pytest.MonkeyPatch):
    now = [100.0]
    broadcasts: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline.time, "monotonic", lambda: now[0])

    task = (
        "delayed task",
        None,
        False,
        "manual_text",
        {"origin": "manual", "dispatch_after_mono": 101.0},
    )
    assert pipeline.submit_answer_task(task)
    answer_timer = _DeferredTimer.started[0]
    stopped: list[bool] = []
    monkeypatch.setattr(
        pipeline,
        "_knowledge_worker",
        SimpleNamespace(stop=lambda: stopped.append(True)),
    )

    result: list[object] = []
    finished = threading.Event()

    def run_shutdown() -> None:
        result.append(pipeline.shutdown_background_workers())
        finished.set()

    worker = _RealThread(target=run_shutdown, daemon=True)
    worker.start()
    assert finished.wait(timeout=1.0)
    worker.join(timeout=1.0)
    assert not worker.is_alive()
    assert result == [None]
    assert stopped == [True]
    assert answer_timer.cancelled is True
    assert pipeline._pending == []
    assert _DeferredTimer.started == [answer_timer]
    assert _DeferredThread.started == []
    assert broadcasts == []

    now[0] = 101.0
    answer_timer.run()

    assert _DeferredThread.started == []
    assert broadcasts == []


def test_main_prepare_error_is_not_overwritten_by_loading_status(monkeypatch: pytest.MonkeyPatch):
    """A terminal preparation error must reach the client with its reason.

    Publishing loading=True right after the error leaves the legacy status
    channel spinning forever: the ASR worker skips every segment and the lane
    emits nothing more until an explicit retry.
    """
    broadcasts: list[dict] = []
    engine = SimpleNamespace(is_loaded=False)
    cfg = SimpleNamespace(stt_provider="whisper", whisper_model="medium", whisper_language="zh")
    monkeypatch.setattr(pipeline, "get_preparation_snapshot", lambda: {"runtime_id": "rt"}, raising=False)
    monkeypatch.setattr(
        pipeline,
        "request_prepare_configured",
        lambda *args, **kwargs: {"phase": "error", "error": "medium 下载失败：连接超时", "attempt_id": "a1"},
        raising=False,
    )
    monkeypatch.setattr(pipeline, "get_ready", lambda *args, **kwargs: None, raising=False)

    from services.stt import factory
    assert pipeline._prepare_main_engine(cfg, engine, broadcasts.append) is None
    assert [item for item in broadcasts if item["type"] == "stt_status"] == [
        factory.legacy_status_payload(
            "stt_status",
            loaded=False,
            loading=False,
            provider="whisper",
            error="medium 下载失败：连接超时",
        )
    ]


def test_main_prepare_does_not_publish_a_transient_frame(monkeypatch: pytest.MonkeyPatch):
    """Progress comes from the lane bridge; a transient frame here can race an error.

    Reading the state and then publishing it leaves a window where the worker
    fails in between, so the last legacy frame would say loading=True after the
    terminal error.
    """
    broadcasts: list[dict] = []
    engine = SimpleNamespace(is_loaded=False)
    cfg = SimpleNamespace(stt_provider="whisper", whisper_model="medium", whisper_language="zh")
    monkeypatch.setattr(pipeline, "get_preparation_snapshot", lambda: {"runtime_id": "rt"}, raising=False)
    monkeypatch.setattr(pipeline, "request_prepare_configured", lambda *args, **kwargs: {"phase": "downloading"}, raising=False)
    monkeypatch.setattr(pipeline, "get_ready", lambda *args, **kwargs: None, raising=False)

    assert pipeline._prepare_main_engine(cfg, engine, broadcasts.append) is None
    assert broadcasts == []


def test_main_prepare_adopts_the_ready_engine_without_a_loading_frame(monkeypatch: pytest.MonkeyPatch):
    broadcasts: list[dict] = []
    engine = SimpleNamespace(is_loaded=False)
    ready = SimpleNamespace(is_loaded=True)
    cfg = SimpleNamespace(stt_provider="whisper", whisper_model="medium", whisper_language="zh")
    monkeypatch.setattr(pipeline, "get_preparation_snapshot", lambda: {"runtime_id": "rt"}, raising=False)
    monkeypatch.setattr(pipeline, "request_prepare_configured", lambda *args, **kwargs: {"phase": "ready"}, raising=False)
    monkeypatch.setattr(pipeline, "get_ready", lambda *args, **kwargs: ready, raising=False)

    assert pipeline._prepare_main_engine(cfg, engine, broadcasts.append) is None
    assert [item for item in broadcasts if item.get("loading") is True] == []


def test_candidate_whisper_preload_requests_managed_preparation(monkeypatch: pytest.MonkeyPatch):
    requests = []
    broadcasts = []
    monkeypatch.setattr(pipeline, "request_prepare", lambda *args, **kwargs: requests.append((args, kwargs)) or {"phase": "queued"}, raising=False)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline._preload_candidate_whisper_async("whisper", "base", "auto")

    assert requests == [(("base", "auto"), {"consumer": "candidate"})]
    assert _DeferredThread.started == []
    assert broadcasts[-1]["type"] == "candidate_asr_status"
    assert broadcasts[-1]["loaded"] is False
    assert broadcasts[-1]["loading"] is True


def test_candidate_whisper_preload_failure_never_reports_microphone_error(monkeypatch: pytest.MonkeyPatch):
    broadcasts = []
    warnings = []
    monkeypatch.setattr(pipeline, "request_prepare", lambda *args, **kwargs: {"phase": "error", "error": "candidate model bad"}, raising=False)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline._elog, "warning", lambda *args: warnings.append(args))

    pipeline._preload_candidate_whisper_async("whisper", "base", "auto")

    assert _DeferredThread.started == []
    from services.stt import factory
    assert broadcasts[-1] == factory.legacy_status_payload(
        "candidate_asr_status", loaded=False, loading=False, provider="whisper"
    )
    assert "error" not in broadcasts[-1]
    assert warnings[-1][-1] == "candidate model bad"


def test_startup_preloads_candidate_whisper_when_enabled(monkeypatch: pytest.MonkeyPatch):
    broadcasts: list[dict] = []
    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    cfg.candidate_stt_provider = "whisper"
    cfg.candidate_whisper_model = "tiny"
    cfg.candidate_whisper_language = "zh"

    calls: list[str] = []

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(
        pipeline,
        "request_prepare_configured",
        lambda consumer: calls.append(consumer) or {"phase": "ready"},
        raising=False,
    )

    pipeline.preload_candidate_asr_if_enabled()

    from services.stt import factory
    assert broadcasts == [factory.legacy_status_payload(
        "candidate_asr_status", loaded=True, loading=False, provider="whisper"
    )]
    assert calls == ["candidate"]


def test_startup_candidate_preload_skips_when_disabled(monkeypatch: pytest.MonkeyPatch):
    cfg = _cfg()
    cfg.candidate_asr_enabled = False
    cfg.candidate_stt_provider = "whisper"
    calls: list[str] = []

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(
        pipeline,
        "request_prepare_configured",
        lambda consumer: calls.append(consumer) or {"phase": "queued"},
        raising=False,
    )

    pipeline.preload_candidate_asr_if_enabled()

    assert calls == []


def test_stop_waits_for_worker_flush_before_review_archive(monkeypatch: pytest.MonkeyPatch):
    session = get_session()
    session.is_recording = True
    archived_counts: list[int] = []

    class JoinAddsQa:
        def is_alive(self):
            return True

        def join(self, timeout=None):
            session.add_qa(
                "最后 flush 出来的问题",
                "最后生成完成的答案",
                qa_id="qa-final",
            )

    pipeline._interview_thread = JoinAddsQa()
    monkeypatch.setattr(pipeline, "broadcast", lambda _data: None)
    monkeypatch.setattr(pipeline.audio_capture, "stop", lambda owner=None: None)
    monkeypatch.setattr(pipeline._candidate_audio_capture, "stop", lambda owner=None: None)
    monkeypatch.setattr(
        pipeline.review_integration,
        "on_assist_stop",
        lambda archived_session: archived_counts.append(len(archived_session.qa_pairs)),
    )

    pipeline.stop_interview_loop()

    assert archived_counts == [1]


def test_candidate_whisper_preload_delegates_repeated_requests_to_lane(monkeypatch: pytest.MonkeyPatch):
    requests = []
    monkeypatch.setattr(
        pipeline,
        "request_prepare",
        lambda *args, **kwargs: requests.append((args, kwargs)) or {"phase": "queued"},
        raising=False,
    )

    pipeline._preload_candidate_whisper_async("whisper", "base", "auto")
    pipeline._preload_candidate_whisper_async("whisper", "base", "auto")

    assert requests == [
        (("base", "auto"), {"consumer": "candidate"}),
        (("base", "auto"), {"consumer": "candidate"}),
    ]
    assert _DeferredThread.started == []


def test_candidate_audio_start_failure_does_not_block_interviewer_chain(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []
    review_calls: list[dict] = []

    class _MainAudio:
        SAMPLE_RATE = 16000

        def __init__(self):
            self.start_calls = []
            self.stop_calls = []

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))

        def stop(self, owner=None):
            self.stop_calls.append(owner)

    class _BrokenCandidateAudio(_MainAudio):
        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            raise RuntimeError("mic unavailable")

    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    main_audio = _MainAudio()
    candidate_audio = _BrokenCandidateAudio()
    session = get_session()

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(
        pipeline.review_integration,
        "on_assist_start",
        lambda **kwargs: review_calls.append(kwargs),
    )

    pipeline.start_nonblocking(10, 11)

    assert session.is_recording is True
    assert main_audio.start_calls == [(10, "assist", {})]
    assert candidate_audio.start_calls == [(11, "assist-candidate", {"mic_compatibility_mode": True})]
    assert len(_DeferredThread.started) == 1
    assert _DeferredThread.started[0].target is pipeline._interview_worker
    assert any(
        event.get("type") == "candidate_asr_status"
        and event.get("provider") == "off"
        and event.get("safe_degraded") is True
        and "mic unavailable" in event.get("error", "")
        for event in broadcasts
    )
    assert review_calls == [
        {
            "interviewer_device_id": 10,
            "candidate_device_id": None,
            "candidate_asr_enabled": True,
            "written_exam_mode": False,
        }
    ]


def test_unpause_restarts_candidate_audio_from_last_device_when_worker_stopped(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = False

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            self._is_running = True

        @property
        def is_running(self):
            return self._is_running

    class _AliveThread:
        def is_alive(self):
            return True

    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = 10
    session.last_candidate_mic_device_id = 11

    pipeline._interview_thread = _AliveThread()
    pipeline._candidate_thread = None
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview()

    assert main_audio.start_calls == [(10, "assist", {})]
    assert candidate_audio.start_calls == [(11, "assist-candidate", {"mic_compatibility_mode": True})]
    assert session.last_candidate_mic_device_id == 11
    assert _DeferredThread.started[-1].target is pipeline._candidate_worker


def test_unpause_written_exam_ignores_audio_devices_and_clears_stale_state(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = True

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))

        @property
        def is_running(self):
            return self._is_running

    cfg = _cfg()
    cfg.written_exam_mode = True
    cfg.candidate_asr_enabled = True
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = 20
    session.last_candidate_mic_device_id = 21
    session.capture_is_loopback = True
    session.is_paused = True

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview(10, 11)

    assert main_audio.start_calls == []
    assert candidate_audio.start_calls == []
    assert session.last_device_id == -1
    assert session.last_candidate_mic_device_id == -1
    assert session.capture_is_loopback is False
    assert session.is_paused is False
    assert broadcasts[-1] == {"type": "paused", "value": False}


def test_unpause_restarts_interviewer_from_last_device_when_worker_stopped(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = False

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            self._is_running = True

        @property
        def is_running(self):
            return self._is_running

    cfg = _cfg()
    cfg.candidate_asr_enabled = False
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = 10
    session.last_candidate_mic_device_id = -1
    session.is_paused = True

    pipeline._interview_thread = None
    pipeline._candidate_thread = None
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview()

    assert main_audio.start_calls == [(10, "assist", {})]
    assert candidate_audio.start_calls == []
    assert session.last_device_id == 10
    assert session.is_paused is False
    assert any(t.target is pipeline._interview_worker for t in _DeferredThread.started)
    assert broadcasts[-1] == {"type": "paused", "value": False}


def test_unpause_skips_interviewer_when_last_device_is_unset(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = False

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            self._is_running = True

        @property
        def is_running(self):
            return self._is_running

    cfg = _cfg()
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = -1
    session.last_candidate_mic_device_id = -1
    session.is_paused = True

    pipeline._interview_thread = None
    pipeline._candidate_thread = None
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview()

    assert main_audio.start_calls == []
    assert candidate_audio.start_calls == []
    assert session.last_device_id == -1
    assert session.is_paused is False
    assert _DeferredThread.started == []
    assert broadcasts[-1] == {"type": "paused", "value": False}


def test_unpause_restarts_interviewer_from_device_zero(
    monkeypatch: pytest.MonkeyPatch,
):
    """PortAudio index 0 is a real device; resume must not treat it as unset."""
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = False

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            self._is_running = True

        @property
        def is_running(self):
            return self._is_running

    cfg = _cfg()
    cfg.candidate_asr_enabled = False
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = 0
    session.last_candidate_mic_device_id = -1
    session.is_paused = True

    pipeline._interview_thread = None
    pipeline._candidate_thread = None
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview()

    assert main_audio.start_calls == [(0, "assist", {})]
    assert candidate_audio.start_calls == []
    assert session.last_device_id == 0
    assert session.is_paused is False
    assert any(t.target is pipeline._interview_worker for t in _DeferredThread.started)
    assert broadcasts[-1] == {"type": "paused", "value": False}


@pytest.mark.parametrize(
    ("candidate_enabled", "last_candidate_id", "expected_reason"),
    [
        (False, 11, "disabled"),
        (True, 10, "missing_or_same_device"),
    ],
)
def test_unpause_clears_invalid_candidate_audio_state(
    monkeypatch: pytest.MonkeyPatch,
    candidate_enabled: bool,
    last_candidate_id: int,
    expected_reason: str,
):
    broadcasts: list[dict] = []

    class _Audio:
        def __init__(self):
            self.start_calls = []
            self._is_running = False

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))
            self._is_running = True

        @property
        def is_running(self):
            return self._is_running

    class _AliveThread:
        def is_alive(self):
            return True

    cfg = _cfg()
    cfg.candidate_asr_enabled = candidate_enabled
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()
    session.last_device_id = 10
    session.last_candidate_mic_device_id = last_candidate_id

    pipeline._interview_thread = _AliveThread()
    pipeline._candidate_thread = None
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)

    pipeline.unpause_interview()

    assert main_audio.start_calls == [(10, "assist", {})]
    assert candidate_audio.start_calls == []
    assert session.last_candidate_mic_device_id == -1
    assert any(
        event.get("type") == "candidate_asr_status"
        and event.get("provider") == "off"
        and event.get("reason") == expected_reason
        for event in broadcasts
    )


class _PartialGroup:
    def __init__(self):
        self.stop_event = threading.Event()
        self.pause_event = threading.Event()
        self.accept_results = True


def test_partial_transcription_publishes_only_for_current_active_group(monkeypatch):
    group = _PartialGroup()
    events: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", events.append)
    monkeypatch.setattr(pipeline, "_recording_group", group)
    monkeypatch.setattr(pipeline, "_partial_transcription", "")

    pipeline._publish_partial_transcription(group, "面试官正在提问")
    assert pipeline.get_partial_transcription() == "面试官正在提问"
    assert events == [{"type": "transcription_partial", "text": "面试官正在提问"}]

    group.pause_event.set()
    pipeline._publish_partial_transcription(group, "暂停后的迟到文本")
    assert pipeline.get_partial_transcription() == "面试官正在提问"
    assert len(events) == 1


def test_partial_transcription_is_dropped_for_superseded_group(monkeypatch):
    old, new = _PartialGroup(), _PartialGroup()
    events: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", events.append)
    monkeypatch.setattr(pipeline, "_recording_group", new)
    monkeypatch.setattr(pipeline, "_partial_transcription", "新组的部分文字")

    pipeline._publish_partial_transcription(old, "旧组迟到文本")
    pipeline._clear_partial_transcription(old)

    assert pipeline.get_partial_transcription() == "新组的部分文字"
    assert events == []


def test_partial_transcription_clears_and_broadcasts_for_current_group(monkeypatch):
    group = _PartialGroup()
    events: list[dict] = []
    monkeypatch.setattr(pipeline, "broadcast", events.append)
    monkeypatch.setattr(pipeline, "_recording_group", group)
    monkeypatch.setattr(pipeline, "_partial_transcription", "残留文字")

    pipeline._clear_partial_transcription(group)

    assert pipeline.get_partial_transcription() == ""
    assert events == [{"type": "transcription_partial", "text": ""}]


def test_start_nonblocking_rolls_back_capture_when_worker_start_fails(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        SAMPLE_RATE = 16000

        def __init__(self):
            self.start_calls = []
            self.stop_calls = []

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))

        def stop(self, owner=None, **kwargs):
            self.stop_calls.append((owner, kwargs))

    class _FailingThread(_DeferredThread):
        def start(self):
            raise RuntimeError("thread start failed")

    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline, "stop_interview_loop", lambda: None)
    monkeypatch.setattr(pipeline.threading, "Thread", _FailingThread)

    with pytest.raises(RuntimeError, match="thread start failed"):
        pipeline.start_nonblocking(10, 11)

    assert main_audio.start_calls == [(10, "assist", {})]
    assert main_audio.stop_calls == [("assist", {"clear_queue": False})]
    assert candidate_audio.start_calls == []
    assert session.is_recording is False
    assert session.is_paused is False
    assert session.last_device_id == -1
    assert session.last_candidate_mic_device_id == -1
    assert pipeline._recording_group is None
    assert pipeline._interview_thread is None
    assert pipeline._candidate_thread is None
    assert any(
        event.get("type") == "recording" and event.get("value") is False
        for event in broadcasts
    )


def test_start_nonblocking_candidate_thread_failure_degrades_without_stopping_main(
    monkeypatch: pytest.MonkeyPatch,
):
    broadcasts: list[dict] = []

    class _Audio:
        SAMPLE_RATE = 16000

        def __init__(self):
            self.start_calls = []
            self.stop_calls = []

        def start(self, device_id, owner=None, **kwargs):
            self.start_calls.append((device_id, owner, kwargs))

        def stop(self, owner=None, **kwargs):
            self.stop_calls.append((owner, kwargs))

    class _FailCandidateThread(_DeferredThread):
        def start(self):
            if self.target is pipeline._candidate_worker:
                raise RuntimeError("candidate thread start failed")
            super().start()

    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    main_audio = _Audio()
    candidate_audio = _Audio()
    session = get_session()

    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    monkeypatch.setattr(pipeline, "audio_capture", main_audio)
    monkeypatch.setattr(pipeline, "_candidate_audio_capture", candidate_audio)
    monkeypatch.setattr(pipeline, "_device_is_loopback", lambda _device_id: True)
    monkeypatch.setattr(pipeline, "broadcast", broadcasts.append)
    monkeypatch.setattr(pipeline, "stop_interview_loop", lambda: None)
    monkeypatch.setattr(pipeline.threading, "Thread", _FailCandidateThread)
    monkeypatch.setattr(
        pipeline.review_integration,
        "on_assist_start",
        lambda **kwargs: None,
    )

    pipeline.start_nonblocking(10, 11)

    assert session.is_recording is True
    assert session.last_device_id == 10
    assert session.last_candidate_mic_device_id == -1
    assert main_audio.stop_calls == []
    assert candidate_audio.start_calls == [(11, "assist-candidate", {"mic_compatibility_mode": True})]
    assert candidate_audio.stop_calls == [("assist-candidate", {"clear_queue": True})]
    assert pipeline._candidate_thread is None
    assert any(
        event.get("type") == "candidate_asr_status"
        and event.get("reason") == "mic_unavailable"
        and event.get("safe_degraded") is True
        for event in broadcasts
    )


def test_candidate_finalize_stale_token_does_not_clear_newer_qa(monkeypatch):
    session = get_session()
    session.clear()
    group = pipeline._RecordingGroup()
    pipeline._recording_group = group
    group.accept_results = True
    session.mark_candidate_asr_busy("qa-old")

    class _Capture:
        def __init__(self):
            self.calls = 0

        def drain_audio_chunks(self, timeout=0.1, max_chunks=6):
            self.calls += 1
            if self.calls == 1:
                return [[0.0]]
            group.stop_event.set()
            return []

    class _Vad:
        def __init__(self, **_kwargs):
            pass

        def feed(self, _chunk):
            return [0.0] * 8000

        def flush(self):
            return None

        has_pending_audio = False

    cfg = _cfg()
    cfg.candidate_asr_enabled = True
    cfg.position = "auto"
    cfg.language = "zh"
    monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
    group.candidate_capture = _Capture()
    monkeypatch.setattr(pipeline, "VADBuffer", _Vad)
    monkeypatch.setattr(pipeline, "_candidate_local_ready", lambda *_a: True)
    monkeypatch.setattr(pipeline, "_preload_candidate_whisper_async", lambda *_a, **_k: None)
    monkeypatch.setattr(pipeline, "_submit_candidate_knowledge_update", lambda *_a, **_k: None)
    monkeypatch.setattr(pipeline, "broadcast", lambda *_a, **_k: None)

    def fake_transcribe(*_args, **_kwargs):
        session.mark_candidate_asr_busy("qa-new")
        return "candidate answer long enough"

    monkeypatch.setattr(pipeline, "transcribe_with_fallback", fake_transcribe)

    pipeline._run_candidate_worker(group)

    assert session.candidate_asr_busy is True
    assert session.candidate_asr_active_qa_id == "qa-new"
