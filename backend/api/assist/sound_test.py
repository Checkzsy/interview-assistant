"""Pre-flight real audio diagnostic: Playback → Capture → STT → LLM → WebSocket."""

from __future__ import annotations

import math
import os
import queue
import threading
import time
import uuid
from pathlib import Path
from typing import Callable, Optional

import numpy as np

from api.common.model_health import get_model_health
from api.realtime import ws
from api.realtime.ws import broadcast
from core.config import get_config
from core.logger import get_logger
from services.audio import AudioCapture, play_audio_file
from services.llm import (
    PROMPT_MODE_MANUAL_TEXT,
    PROMPT_MODE_WRITTEN_EXAM,
    build_system_prompt,
    chat_stream_single_model,
    create_answer_stream_sanitizer,
    postprocess_answer_for_mode,
    resolve_answer_style_for_turn,
)
from services.stt import transcribe_with_fallback
from .answer_worker import _max_tokens_for_prompt
from .scheduler import model_eligible

PREFLIGHT_SCENARIOS = [
    {
        "id": "self_intro",
        "label": "项目经历",
        "question": "请介绍一下你最近做过的项目",
        "recommended": True,
    }
]

PREFLIGHT_EXPECTED_PHRASE = "请介绍一下你最近做过的项目"
PREFLIGHT_AUDIO_PATH = Path(__file__).resolve().parents[2] / "assets" / "preflight_phrase.wav"

_running = False
_lock = threading.RLock()
_cancel_event = threading.Event()
_watchdog: Optional[threading.Timer] = None
PREFLIGHT_TIMEOUT_SEC = 180.0
_log = get_logger("assist.preflight")
_status: dict = {
    "running": False,
    "scenario_id": None,
    "device_id": None,
    "expected_phrase": PREFLIGHT_EXPECTED_PHRASE,
    "captured_transcript": None,
    "match_ok": None,
    "steps": {},
    "error": None,
    "started_at": None,
    "finished_at": None,
}
_level_lock = threading.Lock()
_level_stop_event = threading.Event()
_level_thread: Optional[threading.Thread] = None
_level_status: dict = {
    "running": False,
    "device_id": None,
    "rms": 0.0,
    "peak": 0.0,
    "level_pct": 0,
    "has_signal": False,
    "error": None,
    "started_at": None,
    "updated_at": None,
}


def normalize_phrase(text: str) -> str:
    text = (text or "").strip().lower()
    if not text:
        return ""
    punctuation = "，。！？；：、,.!?;:'\"()[]{}<>-—_~`"
    return "".join(ch for ch in text if ch not in punctuation and not ch.isspace())


def match_phrase(expected: str, actual: str) -> tuple[bool, str]:
    expected_norm = normalize_phrase(expected)
    actual_norm = normalize_phrase(actual)
    if not actual_norm:
        return False, "未识别到有效文本"
    if expected_norm in actual_norm or actual_norm in expected_norm:
        return True, "识别匹配"
    overlap = sum(1 for ch in expected_norm if ch in actual_norm)
    if expected_norm and overlap / max(len(expected_norm), 1) >= 0.7:
        return True, "识别近似匹配"
    return False, f"识别未匹配（识别结果：{actual.strip() or '空'}）"


def _set_status(*, generation: Optional[str] = None, **updates):
    with _lock:
        if generation is not None and (
            _status.get("preflight_id") != generation or not _status.get("running")
        ):
            return
        _status.update(updates)


def _set_step(
    step: str, status: str, detail: str = "", extra: Optional[dict] = None,
    *, generation: Optional[str] = None,
):
    entry = {"status": status, "detail": detail}
    extra = dict(extra or {})
    if generation is not None:
        extra["preflight_id"] = generation
    if extra:
        entry.update(extra)
    with _lock:
        if generation is not None and (
            _status.get("preflight_id") != generation or not _status.get("running")
        ):
            return
        steps = dict(_status.get("steps") or {})
        steps[step] = entry
        _status["steps"] = steps
        msg = {"type": "preflight_step", "step": step, "status": status, "detail": detail}
        if extra:
            msg.update(extra)
        broadcast(msg)


def get_preflight_status() -> dict:
    with _lock:
        return {
            "running": _status.get("running", False),
            "preflight_id": _status.get("preflight_id"),
            "cancelled": _status.get("cancelled", False),
            "scenario_id": _status.get("scenario_id"),
            "device_id": _status.get("device_id"),
            "expected_phrase": _status.get("expected_phrase", PREFLIGHT_EXPECTED_PHRASE),
            "captured_transcript": _status.get("captured_transcript"),
            "match_ok": _status.get("match_ok"),
            "steps": dict(_status.get("steps") or {}),
            "error": _status.get("error"),
            "started_at": _status.get("started_at"),
            "finished_at": _status.get("finished_at"),
        }


def collect_capture_audio(cap: AudioCapture, duration_sec: float, poll_interval: float = 0.05) -> Optional[np.ndarray]:
    deadline = time.monotonic() + duration_sec
    chunks: list[np.ndarray] = []
    while time.monotonic() < deadline:
        chunk = cap.get_audio_chunk()
        if chunk is not None and len(chunk) > 0:
            chunks.append(chunk)
        time.sleep(poll_interval)
    if not chunks:
        return None
    return np.concatenate(chunks)


def play_audio_fixture(audio_path: str | Path | None = None) -> float:
    target = Path(audio_path) if audio_path else PREFLIGHT_AUDIO_PATH
    if not target.exists():
        raise RuntimeError(f"测试音频不存在: {target}")
    started = time.monotonic()
    play_audio_file(target)
    return time.monotonic() - started


def play_preflight_audio() -> float:
    return play_audio_fixture(PREFLIGHT_AUDIO_PATH)


def collect_capture_audio_during_playback(
    cap: AudioCapture,
    play_fn,
    *,
    trailing_sec: float = 0.45,
    poll_interval: float = 0.02,
) -> tuple[Optional[np.ndarray], float]:
    chunks: list[np.ndarray] = []
    playback_queue: queue.Queue[tuple[str, float | Exception]] = queue.Queue(maxsize=1)

    def _append_chunk(timeout: float) -> None:
        chunk = cap.get_audio_chunk(timeout=max(0.0, timeout))
        if chunk is not None and len(chunk) > 0:
            chunks.append(chunk)

    def _drain_ready_chunks() -> None:
        drain_chunks = getattr(cap, "drain_audio_chunks", None)
        if callable(drain_chunks):
            try:
                ready_chunks = drain_chunks(timeout=0.0, max_chunks=32) or []
            except TypeError:
                ready_chunks = drain_chunks(timeout=0.0) or []
            for chunk in ready_chunks:
                if chunk is not None and len(chunk) > 0:
                    chunks.append(chunk)
            return
        while True:
            chunk = cap.get_audio_chunk(timeout=0.0)
            if chunk is None or len(chunk) <= 0:
                return
            chunks.append(chunk)

    def _runner():
        try:
            playback_queue.put(("ok", float(play_fn() or 0.0)))
        except Exception as exc:
            playback_queue.put(("err", exc))

    thread = threading.Thread(target=_runner, daemon=True)
    started = time.monotonic()
    thread.start()

    while thread.is_alive():
        _append_chunk(poll_interval)
    thread.join(timeout=0.1)
    playback_elapsed = max(0.0, time.monotonic() - started)
    try:
        status, payload = playback_queue.get_nowait()
    except queue.Empty:
        status, payload = ("ok", playback_elapsed)
    if status == "err":
        raise payload  # type: ignore[misc]

    # Playback completion and scheduler jitter can leave queued chunks unread
    # even when trailing_sec is 0; drain all currently available chunks first.
    _drain_ready_chunks()

    trailing_deadline = time.monotonic() + max(0.0, float(trailing_sec or 0.0))
    while time.monotonic() < trailing_deadline:
        _append_chunk(poll_interval)
        _drain_ready_chunks()

    if not chunks:
        return None, float(payload or playback_elapsed)
    return np.concatenate(chunks), float(payload or playback_elapsed)


def replay_preflight_capture_stt(
    device_id: int,
    *,
    repeats: int = 3,
    gap_sec: float = 0.25,
    audio_path: str | Path | None = None,
    expected_phrase: Optional[str] = None,
) -> dict:
    rounds: list[dict] = []
    cfg = get_config()
    cap = AudioCapture()
    normalized_repeats = max(1, min(20, int(repeats or 1)))
    normalized_gap_sec = max(0.0, min(2.0, float(gap_sec or 0.0)))
    target_phrase = (expected_phrase or PREFLIGHT_EXPECTED_PHRASE or "").strip()
    try:
        cap.start(int(device_id), owner="audio-preflight-replay", mic_compatibility_mode=True)
        time.sleep(0.15)
        for idx in range(normalized_repeats):
            round_started = time.monotonic()
            captured, playback_elapsed = collect_capture_audio_during_playback(
                cap,
                lambda: play_audio_fixture(audio_path),
                trailing_sec=0.45,
            )
            transcript = ""
            rms = 0.0
            peak = 0.0
            stt_ms = 0
            capture_stats = {}
            if captured is not None and len(captured) > 0:
                audio = captured.astype(np.float32)
                rms = float(AudioCapture.compute_energy(audio))
                peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
                snapshot_fn = getattr(cap, "capture_stats_snapshot", None)
                if callable(snapshot_fn):
                    try:
                        capture_stats = dict(snapshot_fn() or {})
                    except Exception:
                        capture_stats = {}
                stt_started = time.monotonic()
                transcript = transcribe_with_fallback(
                    audio,
                    AudioCapture.SAMPLE_RATE,
                    position=getattr(cfg, "position", ""),
                    language=getattr(cfg, "language", ""),
                    scope="interviewer",
                    fallback_on_empty_remote=True,
                ) or ""
                stt_ms = int((time.monotonic() - stt_started) * 1000)
            ok, detail = match_phrase(target_phrase, transcript)
            total_ms = int((time.monotonic() - round_started) * 1000)
            rounds.append(
                {
                    "round": idx + 1,
                    "ok": ok,
                    "detail": detail,
                    "transcript": transcript,
                    "rms": rms,
                    "peak": peak,
                    "playback_sec": playback_elapsed,
                    "stt_ms": stt_ms,
                    "total_ms": total_ms,
                    "provider": getattr(cfg, "stt_provider", "whisper"),
                    "capture": capture_stats,
                }
            )
            if idx + 1 < normalized_repeats and normalized_gap_sec > 0:
                time.sleep(normalized_gap_sec)
    finally:
        cap.stop(owner="audio-preflight-replay")

    success_count = sum(1 for item in rounds if item["ok"])
    stt_values = [int(item.get("stt_ms", 0)) for item in rounds if int(item.get("stt_ms", 0)) > 0]
    total_values = [int(item.get("total_ms", 0)) for item in rounds if int(item.get("total_ms", 0)) > 0]
    raw_drop_values = [
        int((item.get("capture") or {}).get("dropped_chunks_count", 0))
        for item in rounds
    ]
    discontinuity_values = [
        int((item.get("capture") or {}).get("loopback_discontinuity_count", 0))
        for item in rounds
    ]
    return {
        "device_id": int(device_id),
        "repeats": normalized_repeats,
        "success_count": success_count,
        "failure_count": len(rounds) - success_count,
        "provider": getattr(cfg, "stt_provider", "whisper"),
        "expected_phrase": target_phrase,
        "audio_path": str(Path(audio_path)) if audio_path else str(PREFLIGHT_AUDIO_PATH),
        "summary": {
            "avg_stt_ms": int(sum(stt_values) / len(stt_values)) if stt_values else 0,
            "max_stt_ms": max(stt_values) if stt_values else 0,
            "avg_total_ms": int(sum(total_values) / len(total_values)) if total_values else 0,
            "max_total_ms": max(total_values) if total_values else 0,
            "max_raw_queue_drop_count": max(raw_drop_values) if raw_drop_values else 0,
            "max_loopback_discontinuity_count": max(discontinuity_values) if discontinuity_values else 0,
        },
        "rounds": rounds,
    }


def test_input_audio(device_id: int, duration_sec: float = 1.2) -> dict:
    cap = AudioCapture()
    started = time.monotonic()
    try:
        cap.start(int(device_id), owner="audio-test", mic_compatibility_mode=True)
        time.sleep(0.1)
        captured = collect_capture_audio(
            cap,
            duration_sec=max(0.5, min(3.0, float(duration_sec or 1.2))),
        )
    finally:
        cap.stop(owner="audio-test")

    elapsed_sec = time.monotonic() - started
    if captured is None or len(captured) == 0:
        return {
            "ok": False,
            "device_id": int(device_id),
            "elapsed_sec": elapsed_sec,
            "rms": 0.0,
            "peak": 0.0,
            "has_signal": False,
            "detail": "未捕获到音频，请检查麦克风权限或设备选择",
        }

    audio = captured.astype(np.float32)
    rms = float(AudioCapture.compute_energy(audio))
    peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    has_signal = rms > 0.003 or peak > 0.02
    return {
        "ok": True,
        "device_id": int(device_id),
        "elapsed_sec": elapsed_sec,
        "samples": int(len(audio)),
        "rms": rms,
        "peak": peak,
        "has_signal": has_signal,
        "detail": (
            f"已捕获输入信号（RMS {rms:.4f}，峰值 {peak:.3f}）"
            if has_signal
            else f"已打开麦克风，但音量偏低（RMS {rms:.4f}，峰值 {peak:.3f}）"
        ),
    }


test_input_audio.__test__ = False


def _input_level_pct(rms: float, peak: float) -> int:
    return max(0, min(100, int(round(max(rms * 2500, peak * 250)))))


def _set_level_status(**updates) -> None:
    with _level_lock:
        _level_status.update(updates)
        _level_status["updated_at"] = time.time()


def get_input_level_status() -> dict:
    with _level_lock:
        return dict(_level_status)


def _run_input_level_monitor(device_id: int, stop_event: threading.Event) -> None:
    cap = AudioCapture()
    rms = 0.0
    peak = 0.0
    try:
        cap.start(int(device_id), owner="audio-level-test", mic_compatibility_mode=True)
        _set_level_status(running=True, error=None)
        while not stop_event.is_set():
            chunk = cap.get_audio_chunk(max_chunks=4)
            if chunk is not None and len(chunk) > 0:
                audio = chunk.astype(np.float32)
                next_rms = float(AudioCapture.compute_energy(audio))
                next_peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
                rms = (rms * 0.35) + (next_rms * 0.65)
                peak = max(next_peak, peak * 0.72)
            else:
                rms *= 0.82
                peak *= 0.72
            _set_level_status(
                rms=rms,
                peak=peak,
                level_pct=_input_level_pct(rms, peak),
                has_signal=rms > 0.003 or peak > 0.02,
            )
            stop_event.wait(0.08)
    except Exception as exc:
        _log.warning("input level monitor failed device=%s: %s", device_id, exc, exc_info=True)
        _set_level_status(error=str(exc), running=False)
    finally:
        try:
            cap.stop(owner="audio-level-test")
        finally:
            _set_level_status(running=False)


def start_input_level_monitor(device_id: int) -> dict:
    global _level_thread, _level_stop_event, _level_status
    stop_input_level_monitor()
    with _level_lock:
        _level_stop_event = threading.Event()
        _level_status = {
            "running": True,
            "device_id": int(device_id),
            "rms": 0.0,
            "peak": 0.0,
            "level_pct": 0,
            "has_signal": False,
            "error": None,
            "started_at": time.time(),
            "updated_at": time.time(),
        }
        thread = threading.Thread(
            target=_run_input_level_monitor,
            args=(int(device_id), _level_stop_event),
            daemon=True,
            name="audio-level-test",
        )
        _level_thread = thread
    thread.start()
    return get_input_level_status()


def stop_input_level_monitor() -> dict:
    global _level_thread
    with _level_lock:
        thread = _level_thread
        _level_stop_event.set()
    if thread and thread.is_alive():
        thread.join(timeout=1.5)
    with _level_lock:
        if _level_thread is thread:
            _level_thread = None
        _level_status["running"] = False
        _level_status["updated_at"] = time.time()
    return get_input_level_status()


def resolve_preflight_scenario(scenario_id: str) -> dict:
    for scenario in PREFLIGHT_SCENARIOS:
        if scenario.get("id") == scenario_id:
            return scenario
    for scenario in PREFLIGHT_SCENARIOS:
        if scenario.get("recommended"):
            return scenario
    return PREFLIGHT_SCENARIOS[0]


def select_preflight_model(cfg):
    models = list(getattr(cfg, "models", []) or [])
    try:
        active_idx = int(getattr(cfg, "active_model", 0) or 0)
    except (TypeError, ValueError):
        active_idx = 0
    order = [active_idx] if 0 <= active_idx < len(models) else []
    order.extend(index for index in range(len(models)) if index != active_idx)
    for index in order:
        model = models[index]
        if model_eligible(index, model, need_vision=False, get_model_health=get_model_health):
            return index, model
    raise RuntimeError("没有可用的答题模型，请检查模型启用状态、API Key 与健康状态")


def generate_preflight_answer(
    cfg, model_cfg, question: str, abort_check: Optional[Callable[[], bool]] = None,
) -> dict:
    written_exam_enabled = bool(getattr(cfg, "written_exam_mode", False))
    prompt_mode = (
        PROMPT_MODE_WRITTEN_EXAM if written_exam_enabled else PROMPT_MODE_MANUAL_TEXT
    )
    style_decision = resolve_answer_style_for_turn(
        cfg,
        prompt_mode=prompt_mode,
        written_exam=prompt_mode == PROMPT_MODE_WRITTEN_EXAM,
        global_written_exam_override=written_exam_enabled,
    )
    system_prompt = build_system_prompt(
        manual_input=True,
        mode=prompt_mode,
        cfg=cfg,
        style_decision=style_decision,
        screen_region=getattr(cfg, "screen_capture_region", "left_half"),
    )
    sanitizer = create_answer_stream_sanitizer(prompt_mode)
    raw_answer = ""
    started = time.monotonic()
    first_token_mono: Optional[float] = None
    for chunk_type, chunk_text in chat_stream_single_model(
        model_cfg,
        [{"role": "user", "content": question}],
        system_prompt=system_prompt,
        abort_check=abort_check,
        override_max_tokens=_max_tokens_for_prompt(prompt_mode, cfg),
    ):
        if abort_check is not None and abort_check():
            break
        if chunk_type != "text":
            continue
        if first_token_mono is None and chunk_text:
            first_token_mono = time.monotonic()
        raw_answer += chunk_text
        sanitizer.push(chunk_text)
    sanitizer.finish()
    total_ms = int((time.monotonic() - started) * 1000)
    first_token_ms = int((first_token_mono - started) * 1000) if first_token_mono is not None else total_ms
    return {
        "answer": postprocess_answer_for_mode(raw_answer, prompt_mode).strip(),
        "first_token_ms": first_token_ms,
        "total_ms": total_ms,
    }


def _preflight_timeout_sec() -> float:
    try:
        timeout = float(os.environ.get("IA_PREFLIGHT_TIMEOUT_SEC", PREFLIGHT_TIMEOUT_SEC))
    except (TypeError, ValueError):
        return PREFLIGHT_TIMEOUT_SEC
    return timeout if math.isfinite(timeout) and timeout > 0 else PREFLIGHT_TIMEOUT_SEC


def _terminate_preflight(generation: str, message: Optional[str] = None, *, cancelled: bool = False) -> bool:
    global _running
    with _lock:
        if _status.get("preflight_id") != generation or not _status.get("running"):
            return False
        _status.update(running=False, cancelled=cancelled, error=message, finished_at=time.time())
        step = "error" if message else "done"
        entry = {
            "status": "fail" if message else "done",
            "detail": f"检测异常: {message}" if message else "真实音频链路检测完成",
            "preflight_id": generation,
        }
        _status["steps"] = {**_status.get("steps", {}), step: entry}
        _cancel_event.set()
        if _watchdog is not None:
            _watchdog.cancel()
        broadcast({"type": "preflight_step", "step": step, **entry})
        _running = False
    return True


def _expire_preflight(generation: str) -> bool:
    with _lock:
        timeout = _status.get("timeout_sec", PREFLIGHT_TIMEOUT_SEC)
    message = f"链路检测超时（{timeout:g} 秒），请检查模型网络后重试。"
    return _terminate_preflight(generation, message)


def cancel_preflight() -> bool:
    with _lock:
        generation = _status.get("preflight_id")
    return _terminate_preflight(generation, "链路检测已取消，请重试。", cancelled=True)


def _run_preflight(device_id: Optional[int], scenario_id: str, generation: str, cancel_event: threading.Event):
    started_mono = time.monotonic()
    scenario = resolve_preflight_scenario(scenario_id)
    resolved_scenario_id = scenario.get("id", scenario_id)
    expected_phrase = scenario.get("expected_phrase") or PREFLIGHT_EXPECTED_PHRASE
    llm_question = scenario.get("question") or expected_phrase
    def aborted() -> bool:
        if cancel_event.is_set():
            return True
        with _lock:
            return _status.get("preflight_id") != generation or not _status.get("running")

    def set_step(step, status, detail="", extra=None):
        _set_step(step, status, detail, extra, generation=generation)

    def set_status(**updates):
        _set_status(generation=generation, **updates)

    try:
        if aborted():
            return
        _log.info("PREFLIGHT_START scenario=%s requested=%s device_id=%s", resolved_scenario_id, scenario_id, device_id)
        if device_id is None:
            raise RuntimeError("未选择音频设备，无法进行真实音频链路测试")

        cfg = get_config()
        _, model_cfg = select_preflight_model(cfg)
        if aborted():
            return
        cap = AudioCapture()
        set_step("playback", "running", "准备播放测试音频…")
        set_step("capture", "running", "准备捕获真实音频…")
        try:
            if aborted():
                return
            cap.start(device_id)
            time.sleep(0.15)
            if aborted():
                return
            captured, playback_elapsed = collect_capture_audio_during_playback(
                cap,
                play_preflight_audio,
                trailing_sec=0.45,
            )
            if aborted():
                return
            set_step("playback", "pass", f"测试音频已播放（{playback_elapsed:.2f}s）")
        finally:
            cap.stop()

        if captured is None or len(captured) == 0:
            set_step("capture", "fail", "未捕获到有效音频")
            raise RuntimeError("未捕获到有效音频")

        energy = float(AudioCapture.compute_energy(captured))
        if energy <= 0.003:
            set_step("capture", "fail", f"捕获音量过低（RMS {energy:.4f}）")
            raise RuntimeError("捕获音量过低，请确认选择带 ★ 的当前系统输出设备，并调高播放音量；Windows soundcard 模式无需 Stereo Mix")
        set_step("capture", "pass", f"已捕获真实音频（RMS {energy:.4f}）")

        if aborted():
            return
        set_step("stt", "running", "正在识别测试音频…")
        transcript = transcribe_with_fallback(
            captured.astype(np.float32),
            AudioCapture.SAMPLE_RATE,
            position=getattr(cfg, "position", ""),
            language=getattr(cfg, "language", ""),
            scope="interviewer",
            fallback_on_empty_remote=True,
        ) or ""
        if aborted():
            return
        set_status(captured_transcript=transcript)
        ok, detail = match_phrase(expected_phrase, transcript)
        set_step("stt", "pass" if transcript.strip() else "fail", transcript.strip() or "识别结果为空", {"transcript": transcript})
        set_status(match_ok=ok)
        set_step("match", "pass" if ok else "fail", detail, {"transcript": transcript, "expected_phrase": expected_phrase})
        if not ok:
            raise RuntimeError(detail)

        if aborted():
            return
        set_step("llm", "running", "正在通过真实答题链路检测 LLM…")
        llm_result = generate_preflight_answer(cfg, model_cfg, llm_question, abort_check=aborted)
        if aborted():
            return
        answer = llm_result["answer"]
        if not answer:
            raise RuntimeError("模型回答为空")
        _log.info(
            "PREFLIGHT_LLM_OK model=%s question=%r first_token=%dms total=%dms answer_len=%d",
            model_cfg.name,
            llm_question,
            llm_result["first_token_ms"],
            llm_result["total_ms"],
            len(answer),
        )
        set_step(
            "llm",
            "pass",
            f"首 token {llm_result['first_token_ms']}ms · 完整 {llm_result['total_ms']}ms",
            {
                "answer": answer,
                "question": llm_question,
                "first_token_ms": llm_result["first_token_ms"],
                "total_ms": llm_result["total_ms"],
                "model_name": model_cfg.name,
            },
        )

        if aborted():
            return
        if ws.client_count() <= 0:
            set_step("ws", "fail", "无已连接的实时客户端")
            raise RuntimeError("无已连接的实时客户端，请连接实时页面后重试")
        set_step("ws", "pass", "已检测到连接中的实时客户端")
        _terminate_preflight(generation)
        _log.info("PREFLIGHT_DONE scenario=%s elapsed=%.0fms", resolved_scenario_id, (time.monotonic() - started_mono) * 1000)
    except Exception as e:
        _log.error("PREFLIGHT_ERROR scenario=%s requested=%s device_id=%s: %s", resolved_scenario_id, scenario_id, device_id, e, exc_info=True)
        _terminate_preflight(generation, str(e))


def start_preflight(device_id: Optional[int] = None, scenario_id: str = "self_intro"):
    global _running, _cancel_event, _watchdog
    with _lock:
        if _running:
            return False
        generation = f"preflight-{uuid.uuid4().hex}"
        scenario = resolve_preflight_scenario(scenario_id)
        timeout = _preflight_timeout_sec()
        _status.update(
            running=True, preflight_id=generation, cancelled=False,
            scenario_id=scenario.get("id", scenario_id), device_id=device_id,
            expected_phrase=scenario.get("expected_phrase") or PREFLIGHT_EXPECTED_PHRASE,
            captured_transcript=None, match_ok=None, steps={}, error=None,
            started_at=time.time(), finished_at=None, timeout_sec=timeout,
        )
        _cancel_event = threading.Event()
        cancel_event = _cancel_event
        _running = True
        _watchdog = threading.Timer(timeout, _expire_preflight, args=(generation,))
        _watchdog.daemon = True
        _watchdog.name = "preflight-timeout"
        _watchdog.start()
    try:
        thread = threading.Thread(target=_run_preflight, args=(device_id, scenario_id, generation, cancel_event), daemon=True)
        thread.start()
    except Exception as exc:
        _terminate_preflight(generation, str(exc))
        raise
    return True


def get_scenarios():
    return PREFLIGHT_SCENARIOS
