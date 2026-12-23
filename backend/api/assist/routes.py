"""Interview assist HTTP routes."""

import copy
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from core.config import get_config
from core.logger import get_logger
from core.session import conversation_lock, get_session, snapshot_session
from services.audio import AudioBusyError
from services.llm.prompts import (
    PROMPT_MODE_MANUAL_TEXT,
    PROMPT_MODE_WRITTEN_EXAM,
    PromptMode,
    build_system_prompt,
    resolve_answer_style_for_turn,
)
from .pipeline import (
    cancel_answer_work,
    has_active_answer_work,
    has_pending_refine,
    is_paused,
    pause_interview,
    pick_model_index,
    prompt_server_screen_code,
    start_nonblocking,
    stop_interview_loop,
    submit_answer_task,
    unpause_interview,
    _bump_generation,
)

router = APIRouter()
_rlog = get_logger("assist.routes")

_PREVIEW_RESUME_PLACEHOLDER = (
    "[简历内容已脱敏：此处仅保留结构占位，实际答题按题目需要注入简历]"
)


@router.get("/assist/prompt-preview")
async def api_prompt_preview(mode: PromptMode = PROMPT_MODE_MANUAL_TEXT):
    cfg = get_config()
    preview_cfg = copy.deepcopy(cfg)
    requested_mode = mode
    global_written_exam_enabled = bool(getattr(cfg, "written_exam_mode", False))
    global_written_exam_override = (
        global_written_exam_enabled and requested_mode != PROMPT_MODE_WRITTEN_EXAM
    )
    effective_mode = (
        PROMPT_MODE_WRITTEN_EXAM
        if (requested_mode == PROMPT_MODE_WRITTEN_EXAM or global_written_exam_enabled)
        else requested_mode
    )
    style_decision = resolve_answer_style_for_turn(
        cfg,
        prompt_mode=effective_mode,
        source="",
        high_churn_short_answer=False,
        written_exam=(effective_mode == PROMPT_MODE_WRITTEN_EXAM),
        global_written_exam_override=global_written_exam_override,
    )
    raw_resume = getattr(cfg, "resume_text", "") or ""
    resume_redacted = (
        effective_mode != PROMPT_MODE_WRITTEN_EXAM and bool(raw_resume.strip())
    )
    if resume_redacted:
        preview_cfg.resume_text = _PREVIEW_RESUME_PLACEHOLDER
    else:
        preview_cfg.resume_text = ""
    prompt = build_system_prompt(
        manual_input=requested_mode == PROMPT_MODE_MANUAL_TEXT,
        mode=effective_mode,
        screen_region=getattr(cfg, "screen_capture_region", "left_half"),
        kb_hits=None,
        include_resume=True if resume_redacted else False,
        cfg=preview_cfg,
        style_decision=style_decision,
    )
    kb_redacted = bool(getattr(cfg, "kb_enabled", False)) and effective_mode in set(
        getattr(cfg, "kb_trigger_modes", []) or []
    )
    return {
        "preview_kind": "template_for_next_answers",
        "mode": requested_mode,
        "requested_mode": requested_mode,
        "effective_mode": effective_mode,
        "global_written_exam_override": global_written_exam_override,
        "style_preset": style_decision.configured_preset,
        "effective_style_preset": style_decision.effective_preset,
        "style_applied": style_decision.style_applied,
        "suppression_reasons": list(style_decision.suppression_reasons),
        "prompt": prompt,
        "resume_redacted": resume_redacted,
        "kb_redacted": kb_redacted,
    }


class ManualQuestion(BaseModel):
    text: str = Field(..., max_length=10000)
    image: Optional[str] = None
    override_think_mode: Optional[bool] = None


class RefineQuestion(BaseModel):
    qa_id: str = Field(..., min_length=1, max_length=128)
    action: Literal["shorter", "conversational", "structured", "regenerate"]


class MultiServerScreenQuestion(BaseModel):
    images: list[str]
    override_think_mode: Optional[bool] = None


class ServerScreenQuestion(BaseModel):
    override_think_mode: Optional[bool] = None


class GestureSetting(BaseModel):
    enabled: bool


@router.post("/start")
async def api_start(body: dict):
    from .exam_test import is_exam_preflight_running

    if is_exam_preflight_running():
        raise HTTPException(409, "笔试链路检测正在运行，请等待检测结束后再开始")
    cfg = get_config()
    written_exam = bool(getattr(cfg, "written_exam_mode", False))
    device_id = body.get("device_id")
    candidate_mic_device_id = body.get("candidate_mic_device_id")
    if not written_exam and device_id is None:
        raise HTTPException(400, "\u8bf7\u9009\u62e9\u97f3\u9891\u8bbe\u5907")
    if device_id is not None:
        try:
            dev = int(device_id)
        except (TypeError, ValueError):
            raise HTTPException(400, "device_id \u5fc5\u987b\u662f\u6574\u6570")
    else:
        dev = None
    if candidate_mic_device_id is not None:
        try:
            candidate_dev = int(candidate_mic_device_id)
        except (TypeError, ValueError):
            raise HTTPException(400, "candidate_mic_device_id \u5fc5\u987b\u662f\u6574\u6570")
    else:
        candidate_dev = None
    try:
        if candidate_dev is None:
            await run_in_threadpool(start_nonblocking, dev)
        else:
            await run_in_threadpool(start_nonblocking, dev, candidate_dev)
        return {"ok": True}
    except AudioBusyError as e:
        raise HTTPException(409, str(e))
    except Exception as e:
        _rlog.error("api_start failed: %s", e, exc_info=True)
        raise HTTPException(500, "启动失败，请重试")


@router.post("/stop")
async def api_stop():
    await run_in_threadpool(stop_interview_loop)
    return {"ok": True}


@router.post("/pause")
async def api_pause():
    session = get_session()
    if not session.is_recording:
        raise HTTPException(400, "\u9762\u8bd5\u672a\u5728\u8fdb\u884c\u4e2d")
    if is_paused():
        raise HTTPException(400, "\u5df2\u7ecf\u5904\u4e8e\u6682\u505c\u72b6\u6001")
    await run_in_threadpool(pause_interview)
    return {"ok": True}


@router.post("/unpause")
async def api_resume_interview(body: Optional[dict] = None):
    session = get_session()
    if not session.is_recording:
        raise HTTPException(400, "\u9762\u8bd5\u672a\u5728\u8fdb\u884c\u4e2d")
    if not is_paused():
        raise HTTPException(400, "\u9762\u8bd5\u672a\u5904\u4e8e\u6682\u505c\u72b6\u6001")
    device_id = (body or {}).get("device_id")
    candidate_mic_device_id = (body or {}).get("candidate_mic_device_id")
    if device_id is not None:
        try:
            int(device_id)
        except (TypeError, ValueError):
            raise HTTPException(400, "device_id \u5fc5\u987b\u662f\u6574\u6570")
    if candidate_mic_device_id is not None:
        try:
            int(candidate_mic_device_id)
        except (TypeError, ValueError):
            raise HTTPException(400, "candidate_mic_device_id \u5fc5\u987b\u662f\u6574\u6570")
    try:
        if candidate_mic_device_id is None:
            await run_in_threadpool(
                unpause_interview,
                int(device_id) if device_id is not None else None,
            )
        else:
            await run_in_threadpool(
                unpause_interview,
                int(device_id) if device_id is not None else None,
                int(candidate_mic_device_id),
            )
    except AudioBusyError as e:
        raise HTTPException(409, str(e))
    return {"ok": True}


@router.post("/clear")
async def api_clear():
    from api.realtime.ws import broadcast
    cancel_answer_work(reset_session_data=True)
    broadcast({"type": "session_cleared"})
    return {"ok": True}


@router.post("/ask/cancel")
async def api_ask_cancel():
    from api.assist import streaming_registry
    from api.realtime.ws import broadcast

    # Snapshot before bumping the generation: is_active() flips to False as soon
    # as cancel_answer_work runs, so a post-cancel snapshot would see nothing.
    active_answers = streaming_registry.snapshot()
    _bump_generation()
    cancel_answer_work(reset_session_data=False)
    for entry in active_answers:
        answer_id = entry.get("id")
        if not answer_id:
            continue
        broadcast({"type": "answer_cancelled", "id": answer_id})
        streaming_registry.clear(answer_id)
    return {"ok": True}


@router.post("/ask")
async def api_ask(body: ManualQuestion):
    if not body.text.strip() and not body.image:
        raise HTTPException(400, "问题不能为空")
    text = body.text.strip() or "请分析这张图片中的题目，并给出面试回答"
    src = "manual_image" if body.image else "manual_text"
    meta = {"origin": "manual"}
    if body.override_think_mode is not None:
        meta["override_think_mode"] = bool(body.override_think_mode)
    queued = submit_answer_task((text, body.image, True, src, meta))
    if not queued:
        raise HTTPException(503, "没有可用的答题模型，请先启用并配置至少一个模型")
    return {"ok": True}


@router.post("/assist/refine")
async def api_refine(body: RefineQuestion):
    from api.assist import streaming_registry
    from services.llm.prompts import strip_refine_suffixes

    with conversation_lock:
        session = get_session()
        qa = next((item for item in session.qa_pairs if item.id == body.qa_id), None)
    if qa is None:
        raise HTTPException(404, "原始答案不存在，可能已被清空")
    question = strip_refine_suffixes(qa.question or "")
    answer = (qa.answer or "").strip()
    if not question:
        raise HTTPException(409, "原始问题为空，无法改写")
    if not answer:
        raise HTTPException(409, "原始答案为空，无法改写")
    if any(entry.get("id") == qa.id for entry in streaming_registry.snapshot()) or has_pending_refine(qa.id):
        raise HTTPException(409, "答案仍在生成中，请稍后再试")
    meta = {
        "origin": "manual_refine",
        "refine_qa_id": qa.id,
        "refine_action": body.action,
        "refine_original_question": question,
        "refine_original_answer": answer,
    }
    queued = submit_answer_task((question, None, True, qa.source or "manual_text", meta))
    if not queued:
        raise HTTPException(503, "没有可用的答题模型，请先启用并配置至少一个模型")
    return {"ok": True}


@router.post("/ask-from-server-screen")
async def api_ask_from_server_screen(body: Optional[ServerScreenQuestion] = None):
    from services.llm import has_vision_model
    from services.capture import ScreenCaptureError, capture_primary_left_half_data_url

    if not has_vision_model():
        raise HTTPException(400, "请至少配置一个支持识图且已填写 API Key 的模型")
    try:
        data_url = await run_in_threadpool(capture_primary_left_half_data_url)
    except ScreenCaptureError as e:
        raise HTTPException(503, str(e))
    cfg = get_config()
    region = getattr(cfg, "screen_capture_region", "left_half") or "left_half"
    text = prompt_server_screen_code(cfg.language, region)
    meta = {"origin": "server_screen"}
    if body is not None and body.override_think_mode is not None:
        meta["override_think_mode"] = bool(body.override_think_mode)
    if pick_model_index((text, data_url, True, "server_screen_left", meta), set()) is None:
        raise HTTPException(400, "没有可用的识图模型，请检查启用状态与 API Key")
    # Written exam: keep in-flight answers so multi-shot screenshots can run in parallel.
    # Non-exam interview: cancel previous generation (screenshot replaces the live answer).
    if not bool(getattr(cfg, "written_exam_mode", False)):
        cancel_answer_work(reset_session_data=False)
    queued = submit_answer_task((text, data_url, True, "server_screen_left", meta))
    if not queued:
        raise HTTPException(503, "没有可用的识图模型，请检查启用状态与 API Key")
    return {"ok": True}


def _submit_rect_answer(rect: dict) -> dict:
    """手势矩形截图 → 识图答题；在网络线程外同步执行，返回给 WS 反馈。"""
    from services.llm import has_vision_model
    from services.capture import ScreenCaptureError, capture_rect_data_url

    if not has_vision_model():
        return {"ok": False, "message": "请至少配置一个支持识图且已填写 API Key 的模型"}
    try:
        data_url = capture_rect_data_url(rect["x"], rect["y"], rect["width"], rect["height"])
    except ScreenCaptureError as e:
        return {"ok": False, "message": str(e)}
    cfg = get_config()
    text = prompt_server_screen_code(cfg.language, "rect")
    meta = {"origin": "gesture_rect", "rect": dict(rect)}
    task = (text, data_url, True, "server_screen_rect", meta)
    if pick_model_index(task, set()) is None:
        return {"ok": False, "message": "没有可用的识图模型，请检查启用状态与 API Key"}
    if not bool(getattr(cfg, "written_exam_mode", False)):
        cancel_answer_work(reset_session_data=False)
    if not submit_answer_task(task):
        return {"ok": False, "message": "没有可用的识图模型，请检查启用状态与 API Key"}
    return {"ok": True, "message": "已按手势区域提问"}


@router.post("/gesture")
async def api_gesture(body: GestureSetting):
    from api.realtime.ws import broadcast
    from services.gesture import gesture_service

    if body.enabled:
        gesture_service.configure(submit=_submit_rect_answer, broadcast=broadcast)
    ok = await run_in_threadpool(gesture_service.set_enabled, body.enabled)
    if body.enabled and not ok:
        raise HTTPException(503, f"无法启用鼠标手势: {gesture_service.error}")
    return {"ok": True, "enabled": gesture_service.enabled}


@router.post("/capture-server-screen")
async def api_capture_server_screen():
    from services.capture import ScreenCaptureError, capture_primary_left_half_data_url

    try:
        image = await run_in_threadpool(capture_primary_left_half_data_url)
        return {"ok": True, "image": image}
    except ScreenCaptureError as e:
        raise HTTPException(503, str(e))


@router.post("/ask-from-server-screens")
async def api_ask_from_server_screens(body: MultiServerScreenQuestion):
    from services.llm import has_vision_model

    images = [img for img in body.images if img]
    if not images:
        raise HTTPException(400, "至少需要一张截图")
    if len(images) > 8:
        raise HTTPException(400, "一次最多提交 8 张截图")
    if not has_vision_model():
        raise HTTPException(400, "请至少配置一个支持识图且已填写 API Key 的模型")

    cfg = get_config()
    region = getattr(cfg, "screen_capture_region", "left_half") or "left_half"
    text = f"{prompt_server_screen_code(cfg.language, region)}\n\n本次包含 {len(images)} 张连续截图，请按页序合并理解题目。"
    meta = {"origin": "server_screen", "image_count": len(images)}
    if body.override_think_mode is not None:
        meta["override_think_mode"] = bool(body.override_think_mode)
    task = (text, images, True, "server_screen_multi", meta)
    if pick_model_index(task, set()) is None:
        raise HTTPException(400, "没有可用的识图模型，请检查启用状态与 API Key")
    if not bool(getattr(cfg, "written_exam_mode", False)):
        cancel_answer_work(reset_session_data=False)
    queued = submit_answer_task(task)
    if not queued:
        raise HTTPException(503, "没有可用的识图模型，请检查启用状态与 API Key")
    return {"ok": True}


@router.get("/preflight/scenarios")
async def api_preflight_scenarios():
    from .sound_test import get_scenarios
    return {"scenarios": get_scenarios()}


@router.post("/preflight/run")
async def api_preflight_run(body: dict):
    from .sound_test import start_preflight
    scenario_id = body.get("scenario_id", "self_intro")
    device_id = body.get("device_id")
    if device_id is not None:
        try:
            device_id = int(device_id)
        except (TypeError, ValueError):
            raise HTTPException(400, "device_id 必须是整数")
    ok = start_preflight(
        device_id=device_id,
        scenario_id=scenario_id,
    )
    if not ok:
        raise HTTPException(409, "链路检测已在运行中")
    return {"ok": True}


@router.get("/preflight/status")
async def api_preflight_status():
    from .sound_test import get_preflight_status
    return get_preflight_status()


@router.post("/assist/preflight/cancel")
async def api_preflight_cancel():
    from .sound_test import cancel_preflight
    return {"ok": cancel_preflight()}


@router.post("/preflight/replay")
async def api_preflight_replay(body: dict):
    session = get_session()
    if session.is_recording and not session.is_paused:
        raise HTTPException(409, "请先暂停或结束面试，再做高频回放检测")
    device_id = body.get("device_id")
    if device_id is None:
        raise HTTPException(400, "device_id 必须提供")
    try:
        device_id = int(device_id)
    except (TypeError, ValueError):
        raise HTTPException(400, "device_id 必须是整数")
    repeats = body.get("repeats", 3)
    gap_sec = body.get("gap_sec", 0.25)
    audio_path = body.get("audio_path")
    expected_phrase = body.get("expected_phrase")
    try:
        repeats = int(repeats)
    except (TypeError, ValueError):
        raise HTTPException(400, "repeats 必须是整数")
    try:
        gap_sec = float(gap_sec)
    except (TypeError, ValueError):
        raise HTTPException(400, "gap_sec 必须是数字")
    try:
        from .sound_test import replay_preflight_capture_stt
        return await run_in_threadpool(
            replay_preflight_capture_stt,
            device_id,
            repeats=repeats,
            gap_sec=gap_sec,
            audio_path=audio_path,
            expected_phrase=expected_phrase,
        )
    except AudioBusyError as e:
        raise HTTPException(409, str(e))
    except Exception as e:
        _rlog.warning("preflight replay failed device=%s: %s", device_id, e, exc_info=True)
        raise HTTPException(503, f"高频回放检测失败: {e}")


@router.post("/exam-preflight/run")
async def api_exam_preflight_run():
    from .exam_test import start_exam_preflight

    session = get_session()
    if session.is_recording:
        raise HTTPException(409, "请先结束当前面试或笔试，再运行链路检测")
    preflight_id = start_exam_preflight()
    if not preflight_id:
        if get_session().is_recording:
            raise HTTPException(409, "请先结束当前面试或笔试，再运行链路检测")
        raise HTTPException(409, "笔试链路检测已在运行中")
    return {"ok": True, "preflight_id": preflight_id}


@router.get("/exam-preflight/status")
async def api_exam_preflight_status():
    from .exam_test import get_exam_preflight_status
    return get_exam_preflight_status()


@router.post("/assist/exam-preflight/cancel")
async def api_exam_preflight_cancel():
    from .exam_test import cancel_exam_preflight
    return {"ok": cancel_exam_preflight()}


@router.post("/audio-test/output")
async def api_audio_test_output():
    session = get_session()
    if session.is_recording and not session.is_paused:
        raise HTTPException(409, "请先暂停或结束面试，再测试音频输出")
    try:
        from .sound_test import play_preflight_audio
        elapsed_sec = await run_in_threadpool(play_preflight_audio)
        return {"ok": True, "elapsed_sec": elapsed_sec}
    except Exception as e:
        _rlog.warning("audio output test failed: %s", e, exc_info=True)
        raise HTTPException(503, f"测试音频播放失败: {e}")


@router.post("/audio-test/input")
async def api_audio_test_input(body: dict):
    session = get_session()
    if session.is_recording and not session.is_paused:
        raise HTTPException(409, "请先暂停或结束面试，再测试麦克风输入")
    device_id = body.get("device_id")
    if device_id is None:
        raise HTTPException(400, "device_id 必须提供")
    try:
        device_id = int(device_id)
    except (TypeError, ValueError):
        raise HTTPException(400, "device_id 必须是整数")
    duration_sec = body.get("duration_sec", 1.2)
    try:
        duration_sec = float(duration_sec)
    except (TypeError, ValueError):
        duration_sec = 1.2
    try:
        from .sound_test import test_input_audio
        return await run_in_threadpool(test_input_audio, device_id, duration_sec)
    except AudioBusyError as e:
        raise HTTPException(409, str(e))
    except Exception as e:
        _rlog.warning("audio input test failed device=%s: %s", device_id, e, exc_info=True)
        raise HTTPException(503, f"麦克风输入测试失败: {e}")


@router.post("/audio-test/input/start")
async def api_audio_test_input_start(body: dict):
    session = get_session()
    if session.is_recording and not session.is_paused:
        raise HTTPException(409, "请先暂停或结束面试，再测试麦克风输入")
    device_id = body.get("device_id")
    if device_id is None:
        raise HTTPException(400, "device_id 必须提供")
    try:
        device_id = int(device_id)
    except (TypeError, ValueError):
        raise HTTPException(400, "device_id 必须是整数")
    try:
        from .sound_test import start_input_level_monitor
        return await run_in_threadpool(start_input_level_monitor, device_id)
    except Exception as e:
        _rlog.warning("audio input monitor start failed device=%s: %s", device_id, e, exc_info=True)
        raise HTTPException(503, f"麦克风输入监听失败: {e}")


@router.get("/audio-test/input/status")
async def api_audio_test_input_status():
    from .sound_test import get_input_level_status
    return get_input_level_status()


@router.post("/audio-test/input/stop")
async def api_audio_test_input_stop():
    from .sound_test import stop_input_level_monitor
    return await run_in_threadpool(stop_input_level_monitor)


@router.get("/session")
async def api_session():
    return snapshot_session()


class ScreenPerceptionSetting(BaseModel):
    enabled: bool


def _submit_auto_screen_answer(text: str) -> bool | None:
    """屏幕感知识别出的题目 → 文本答题任务。"""
    if is_paused() or has_active_answer_work():
        return None
    task = (text, None, True, "auto_screen", {"origin": "auto_screen"})
    if pick_model_index(task, set()) is None:
        return False
    return bool(submit_answer_task(task))


@router.get("/screen-perception")
async def api_screen_perception_status():
    from services.screen_perception import screen_perception_service

    thread = getattr(screen_perception_service, "_thread", None)
    return {
        "ok": True,
        "enabled": screen_perception_service.enabled,
        "running": bool(thread and thread.is_alive()),
        "pending_restart": bool(getattr(screen_perception_service, "_pending_restart", False)),
        "error": screen_perception_service.error,
    }


@router.post("/screen-perception")
async def api_screen_perception(body: ScreenPerceptionSetting):
    from services.screen_perception import screen_perception_service

    if body.enabled:
        screen_perception_service.configure(submit=_submit_auto_screen_answer)
    ok = await run_in_threadpool(screen_perception_service.set_enabled, body.enabled)
    if body.enabled and not ok:
        raise HTTPException(503, f"无法启用屏幕感知: {screen_perception_service.error}")
    return {"ok": True, "enabled": screen_perception_service.enabled}
