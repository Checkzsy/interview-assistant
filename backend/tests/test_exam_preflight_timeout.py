from __future__ import annotations

import importlib
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

exam_test = importlib.import_module("api.assist.exam_test")
pipeline = importlib.import_module("api.assist.pipeline")


@pytest.fixture
def diagnostic(monkeypatch, tmp_path):
    monkeypatch.setenv("IA_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("IA_CONFIG_PATH", str(tmp_path / "config.json"))
    events, threads, timers, cancellations, submitted = [], [], [], [], []

    class DeferredThread:
        def __init__(self, *, target, args=(), **kwargs):
            self.target, self.args = target, args
            threads.append(self)

        def start(self):
            pass

        def run(self):
            self.target(*self.args)

    class ManualTimer:
        def __init__(self, interval, function, args=(), kwargs=None):
            self.interval, self.function, self.args = interval, function, args
            self.started = self.cancelled = False
            timers.append(self)

        def start(self):
            self.started = True

        def cancel(self):
            self.cancelled = True

        def fire(self):
            return self.function(*self.args)

    cfg = SimpleNamespace(
        active_model=0,
        models=[SimpleNamespace(name="vision", enabled=True, supports_vision=True, api_key="test")],
    )
    monkeypatch.setattr(exam_test, "_running", False)
    monkeypatch.setattr(exam_test, "_status", {"running": False, "steps": {}})
    monkeypatch.setattr(exam_test, "_Thread", DeferredThread)
    monkeypatch.setattr(exam_test, "_Timer", ManualTimer)
    monkeypatch.setattr(exam_test, "broadcast", events.append)
    monkeypatch.setattr(exam_test, "get_session", lambda: SimpleNamespace(is_recording=False))
    monkeypatch.setattr(exam_test, "get_config", lambda: cfg)
    monkeypatch.setattr(exam_test, "get_model_health", lambda index: None)
    monkeypatch.setattr(exam_test, "build_fixed_code_question_image_data_url", lambda: "data:image/png;base64,fake")
    monkeypatch.setattr(pipeline, "pick_model_index", lambda task, busy: 0)
    monkeypatch.setattr(pipeline, "submit_answer_task", lambda task: submitted.append(task) or True)
    monkeypatch.setattr(pipeline, "cancel_answer_work", lambda **kwargs: cancellations.append(kwargs))
    return SimpleNamespace(events=events, threads=threads, timers=timers, cancellations=cancellations, submitted=submitted)


def done_event(preflight_id):
    return {"type": "answer_done", "exam_preflight_id": preflight_id, "answer": "def two_sum(): pass"}


def test_stale_cancel_never_cancels_a_newer_submission(diagnostic):
    old_id, new_id = "old-preflight", "new-preflight"
    with exam_test._lock:
        exam_test._status.update(running=True, preflight_id=old_id, submitted=True, steps={})

    class SwapLock:
        def __enter__(self):
            with exam_test._lock:
                exam_test._status.update(preflight_id=new_id, submitted=True)
            return self

        def __exit__(self, *exc):
            return False

    original_lock = exam_test._submission_lock
    exam_test._submission_lock = SwapLock()
    try:
        assert exam_test._cancel_exam_preflight(old_id, "超时") is True
    finally:
        exam_test._submission_lock = original_lock

    assert diagnostic.cancellations == []
    assert exam_test._submitted_for(old_id) is False
    assert exam_test._submitted_for(new_id) is True


def test_timeout_cancels_worker_and_late_done_is_discarded(monkeypatch, diagnostic):
    preflight_id = exam_test.start_exam_preflight()
    diagnostic.threads[0].run()

    def cancel(**kwargs):
        diagnostic.cancellations.append(kwargs)
        assert any(
            event.get("step") == "error" and event.get("timed_out")
            for event in diagnostic.events
        )
        exam_test.record_exam_preflight_answer_event(done_event(preflight_id))

    monkeypatch.setattr(pipeline, "cancel_answer_work", cancel)
    assert exam_test._expire_exam_preflight(preflight_id) is True
    status = exam_test.get_exam_preflight_status()
    assert diagnostic.cancellations == [{"reset_session_data": False}]
    assert status["running"] is False
    assert exam_test._running is False
    assert exam_test._status["terminal_claimed"] is True
    assert status["steps"]["error"]["status"] == "fail"
    assert "180 秒" in status["error"]
    assert "done" not in status["steps"]
    assert not any(event["step"] == "done" for event in diagnostic.events)
    assert exam_test._expire_exam_preflight(preflight_id) is False
    assert len(diagnostic.cancellations) == 1
    assert exam_test.start_exam_preflight()


def test_manual_cancel_cancels_once_and_ignores_all_late_events(diagnostic):
    preflight_id = exam_test.start_exam_preflight()
    diagnostic.threads[0].run()
    assert exam_test.cancel_exam_preflight() is True
    cancelled = exam_test.get_exam_preflight_status()
    assert cancelled["running"] is False
    assert cancelled["cancelled"] is True
    assert cancelled["steps"]["error"]["status"] == "skip"
    for event_type in ("answer_start", "answer_chunk", "answer_done", "answer_error", "answer_cancelled"):
        exam_test.record_exam_preflight_answer_event({**done_event(preflight_id), "type": event_type})
    assert exam_test.get_exam_preflight_status() == cancelled
    assert diagnostic.cancellations == [{"reset_session_data": False}]
    assert exam_test.cancel_exam_preflight() is False
    assert exam_test.start_exam_preflight()


def test_timeout_converges_running_steps_and_skips_unstarted_steps(diagnostic):
    preflight_id = "preflight-screenshot-stuck"
    with exam_test._lock:
        exam_test._status.update(
            running=True,
            terminal_claimed=False,
            preflight_id=preflight_id,
            submitted=False,
            steps={"screenshot": {"status": "running", "detail": "正在生成固定截图代码题…"}},
        )
    exam_test._running = True

    assert exam_test._expire_exam_preflight(preflight_id, timeout_sec=8) is True

    status = exam_test.get_exam_preflight_status()
    steps = status["steps"]
    assert status["running"] is False
    assert status["cancelled"] is False
    assert status["timed_out"] is True
    assert steps["screenshot"]["status"] == "warn"
    assert "未在限定时间内完成" in steps["screenshot"]["detail"]
    for key in ("submit", "llm", "ws", "ui"):
        assert steps[key]["status"] == "skip"
        assert "未执行" in steps[key]["detail"]
        assert steps[key]["status"] != "fail"
    assert steps["error"]["status"] == "fail"
    assert "未在限定时间内完成" in steps["error"]["detail"]

    broadcast_steps = {
        (event.get("step"), event.get("status"))
        for event in diagnostic.events
        if event.get("type") == exam_test.EXAM_PREFLIGHT_EVENT_TYPE
    }
    assert ("screenshot", "warn") in broadcast_steps
    for key in ("submit", "llm", "ws", "ui"):
        assert (key, "skip") in broadcast_steps
    assert ("error", "fail") in broadcast_steps
    error_event = next(
        event for event in diagnostic.events
        if event.get("type") == exam_test.EXAM_PREFLIGHT_EVENT_TYPE
        and event.get("step") == "error"
    )
    assert error_event["timed_out"] is True
    assert error_event["cancelled"] is False
    assert set(exam_test.EXAM_PREFLIGHT_STEP_KEYS).issubset(error_event["steps"])
    assert error_event["steps"]["llm"]["status"] == "skip"


def test_timeout_converges_answer_steps_without_false_failures(diagnostic):
    preflight_id = "preflight-answer-stuck"
    with exam_test._lock:
        exam_test._status.update(
            running=True,
            terminal_claimed=False,
            preflight_id=preflight_id,
            submitted=True,
            steps={
                "screenshot": {"status": "pass", "detail": "已生成固定截图代码题"},
                "submit": {"status": "pass", "detail": "已进入真实截图答题 worker"},
                "llm": {"status": "running", "detail": "正在通过真实答题流生成代码答案…"},
                "ws": {"status": "running", "detail": "等待模型流式片段…"},
            },
        )
    exam_test._running = True

    assert exam_test._expire_exam_preflight(preflight_id, timeout_sec=8) is True

    steps = exam_test.get_exam_preflight_status()["steps"]
    assert steps["screenshot"]["status"] == "pass"
    assert steps["submit"]["status"] == "pass"
    assert steps["llm"]["status"] == "warn"
    assert steps["ws"]["status"] == "warn"
    assert steps["ui"]["status"] == "skip"
    assert steps["llm"]["status"] != "fail"
    assert steps["ws"]["status"] != "fail"
    assert steps["ui"]["status"] != "fail"


def test_manual_cancel_converges_running_steps_to_neutral_skips(diagnostic):
    preflight_id = "preflight-manual-cancel"
    with exam_test._lock:
        exam_test._status.update(
            running=True,
            terminal_claimed=False,
            preflight_id=preflight_id,
            submitted=True,
            steps={
                "screenshot": {"status": "pass", "detail": "已生成固定截图代码题"},
                "submit": {"status": "pass", "detail": "已进入真实截图答题 worker"},
                "llm": {"status": "running", "detail": "正在通过真实答题流生成代码答案…"},
                "ws": {"status": "running", "detail": "等待模型流式片段…"},
            },
        )
    exam_test._running = True

    assert exam_test.cancel_exam_preflight() is True

    status = exam_test.get_exam_preflight_status()
    steps = status["steps"]
    assert status["cancelled"] is True
    assert status["timed_out"] is False
    assert steps["screenshot"]["status"] == "pass"
    assert steps["submit"]["status"] == "pass"
    for key in ("llm", "ws", "ui"):
        assert steps[key]["status"] == "skip"
        assert "取消" in steps[key]["detail"]
    assert steps["error"]["status"] == "skip"
    assert steps["error"]["detail"] == "检测已取消，可重新检测"
    assert not any(
        steps[key]["status"] == "fail"
        for key in ("screenshot", "submit", "llm", "ws", "ui")
    )
    broadcast_steps = {
        (event.get("step"), event.get("status"))
        for event in diagnostic.events
        if event.get("type") == exam_test.EXAM_PREFLIGHT_EVENT_TYPE
    }
    assert ("llm", "skip") in broadcast_steps
    assert ("ws", "skip") in broadcast_steps
    assert ("ui", "skip") in broadcast_steps


def test_answer_error_attributes_failure_to_llm_and_skips_unstarted_ui(diagnostic):
    preflight_id = exam_test.start_exam_preflight()
    diagnostic.threads[0].run()
    exam_test.record_exam_preflight_answer_event({
        "type": "answer_start",
        "exam_preflight_id": preflight_id,
        "id": "qa-1",
        "model_name": "vision-model",
    })
    exam_test.record_exam_preflight_answer_event({
        "type": "answer_error",
        "exam_preflight_id": preflight_id,
        "message": "模型调用超时",
    })

    status = exam_test.get_exam_preflight_status()
    steps = status["steps"]
    assert status["running"] is False
    assert steps["screenshot"]["status"] == "pass"
    assert steps["submit"]["status"] == "pass"
    assert steps["llm"]["status"] == "fail"
    assert steps["ws"]["status"] == "pass"
    assert steps["ui"]["status"] == "skip"
    assert steps["error"]["status"] == "fail"
    assert "模型调用超时" in steps["error"]["detail"]


def test_retry_after_completed_run_submits_again(diagnostic):
    first = exam_test.start_exam_preflight()
    diagnostic.threads[0].run()
    exam_test.record_exam_preflight_answer_event(done_event(first))
    assert exam_test.get_exam_preflight_status()["running"] is False

    second = exam_test.start_exam_preflight()
    assert second and second != first
    diagnostic.threads[1].run()
    assert len(diagnostic.submitted) == 2


def test_watchdog_registered_before_worker_and_expired_worker_cannot_restart(diagnostic):
    preflight_id = exam_test.start_exam_preflight()
    assert len(diagnostic.timers) == 1
    assert diagnostic.timers[0].started
    assert exam_test.get_exam_preflight_status()["preflight_id"] == preflight_id
    assert diagnostic.timers[0].fire() is True
    expired = exam_test.get_exam_preflight_status()
    diagnostic.threads[0].run()
    assert exam_test.get_exam_preflight_status() == expired
    assert not diagnostic.submitted


@pytest.mark.parametrize("stage", ["screenshot", "selection", "pick"])
def test_timeout_during_startup_prevents_submission(monkeypatch, diagnostic, stage):
    preflight_id = exam_test.start_exam_preflight()

    def expire_then(result):
        assert diagnostic.timers[0].started
        assert exam_test._expire_exam_preflight(preflight_id)
        return result

    if stage == "screenshot":
        monkeypatch.setattr(exam_test, "build_fixed_code_question_image_data_url", lambda: expire_then("data:image/png;base64,fake"))
    elif stage == "selection":
        model = SimpleNamespace(name="vision")
        monkeypatch.setattr(exam_test, "select_exam_preflight_model", lambda cfg: expire_then((0, model)))
    else:
        monkeypatch.setattr(pipeline, "pick_model_index", lambda *args: expire_then(0))
    diagnostic.threads[0].run()
    status = exam_test.get_exam_preflight_status()
    assert status["running"] is False
    assert status["steps"]["error"]["status"] == "fail"
    assert not diagnostic.submitted
    # 尚未提交答题任务时超时不能取消无关的在途生成（可能是用户手动提问）。
    assert diagnostic.cancellations == []


def test_done_claims_terminal_before_publishing_success(monkeypatch, diagnostic):
    preflight_id = exam_test.start_exam_preflight()
    diagnostic.threads[0].run()
    original = exam_test._set_step
    expiration_results = []

    def interleaved_step(step, *args, **kwargs):
        if step == "llm":
            expiration_results.append(exam_test._expire_exam_preflight(preflight_id))
        return original(step, *args, **kwargs)

    monkeypatch.setattr(exam_test, "_set_step", interleaved_step)
    exam_test.record_exam_preflight_answer_event(done_event(preflight_id))
    status = exam_test.get_exam_preflight_status()
    assert expiration_results == [False]
    assert status["running"] is False
    assert status["error"] is None
    assert status["steps"]["done"]["status"] == "done"
    assert not diagnostic.cancellations


def test_old_timeout_and_events_cannot_change_retry(diagnostic):
    previous_id = exam_test.start_exam_preflight()
    assert exam_test._expire_exam_preflight(previous_id)
    current_id = exam_test.start_exam_preflight()
    current = exam_test.get_exam_preflight_status()
    assert current_id != previous_id
    assert exam_test._expire_exam_preflight(previous_id) is False
    exam_test.record_exam_preflight_answer_event(done_event(previous_id))
    diagnostic.threads[0].run()
    assert exam_test.get_exam_preflight_status() == current
    assert diagnostic.cancellations == []


def test_cancel_route_idle_running_and_retry(diagnostic):
    routes = importlib.import_module("api.assist.routes")
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    with TestClient(app) as client:
        response = client.post("/api/assist/exam-preflight/cancel")
        assert response.status_code == 200
        assert response.json() == {"ok": False}
        assert exam_test.start_exam_preflight()
        assert client.post("/api/assist/exam-preflight/cancel").json() == {"ok": True}
        assert client.post("/api/assist/exam-preflight/cancel").json() == {"ok": False}
        assert exam_test.start_exam_preflight()
