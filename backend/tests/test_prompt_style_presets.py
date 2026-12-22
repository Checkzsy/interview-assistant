from __future__ import annotations

import hashlib
import importlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.config import AppConfig, ANSWER_STYLE_PRESET_DEFAULT, ANSWER_STYLE_PRESET_VALUES  # noqa: E402
from core.session import reset_session  # noqa: E402
from api.assist import answer_worker  # noqa: E402
from api.common.config_payload import build_config_payload  # noqa: E402
from services.llm import (  # noqa: E402
    PROMPT_MODE_ASR_REALTIME,
    PROMPT_MODE_MANUAL_TEXT,
    PROMPT_MODE_SERVER_SCREEN,
    PROMPT_MODE_WRITTEN_EXAM,
    AnswerStyleDecision,
    build_system_prompt,
    resolve_answer_style_for_turn,
)

common_router = importlib.import_module("api.common.router")
assist_routes = importlib.import_module("api.assist.routes")
service_prompts = importlib.import_module("services.llm.prompts")

FIXTURE = BACKEND_DIR / "tests" / "fixtures" / "prompt_style_default_golden_3e4e76e.json"
STYLE_HEADER = (
    "表达风格偏好（仅影响表达方式，不改变事实与任务要求；若与本提示词其余任何规则、"
    "篇幅/字数范围、输出格式、token/输出上限、首句硬约束、反编造与安全边界、"
    "项目/经历使用硬规则冲突，一律以原有更严格规则为准）："
)
STYLE_TEXTS = {
    "concise_conversational": (
        "- 简洁口语：在保留首句结论、关键依据、边界和取舍的前提下，用更短句子、自然口语和常见词，减少铺垫、重复与术语堆砌。\n"
        "- 本模式既有篇幅/字数要求、section 数量与输出格式必须继续满足，不得为了简短而压缩到低于既有长度下限或省略关键点。"
    ),
    "structured_star": (
        "- 结构化 STAR：仅在题干明确要求个人经历、项目或行为题时，才按 STAR（情境-任务-行动-结果）+ 复盘组织个人经历；普通技术题使用清晰的分点结构组织“结论—依据/机制—取舍/边界”。\n"
        "- 严格遵守上文“项目/经历使用硬规则”：题干没有明确问“你的项目/你做过/简历里/实习里/上一家公司/你负责”时，不得使用第一人称项目/经历包装或 STAR 叙述；需要例子时用匿名工程例子或假设场景。"
    ),
    "technical_deep_dive": (
        "- 技术深挖：在不超出本模式既有篇幅/字数范围与输出 token 上限的前提下，优先讲清原理机制、关键权衡、边界条件、验证/观测与失败回滚；概念题补充易混点和工程落地，场景/排障题补充定位路径与验证方法。\n"
        "- 不得以“深入”为由扩写背景、重复内容、编造个人项目经历或线上数据，也不得突破本模式既有长度区间、section 数量、输出格式与 token 上限。"
    ),
}
GOLDEN_CASE_IDS = {
    "asr_realtime",
    "manual_text",
    "server_screen_code",
    "written_exam",
    "asr_realtime_high_churn",
    "manual_text_no_resume",
}
GOLDEN_INPUT_KEYS = {
    "position",
    "language",
    "screen_capture_region",
    "resume_text",
    "kb_prompt_excerpt_chars",
    "written_exam_mode",
}


def _cfg(**overrides):
    values = {
        "position": "后端开发",
        "language": "Python",
        "screen_capture_region": "left_half",
        "resume_text": "项目A：后端重构，Kafka/Redis；2022 实习。",
        "kb_prompt_excerpt_chars": 300,
        "written_exam_mode": False,
        "answer_style_preset": "default",
        "kb_enabled": False,
        "kb_trigger_modes": [],
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_config_normalizes_answer_style_preset():
    assert AppConfig().answer_style_preset == ANSWER_STYLE_PRESET_DEFAULT
    assert AppConfig(answer_style_preset=" structured_star ").answer_style_preset == "structured_star"
    assert AppConfig(answer_style_preset="   ").answer_style_preset == "default"
    assert AppConfig(answer_style_preset="not-a-preset").answer_style_preset == "default"
    assert set(ANSWER_STYLE_PRESET_VALUES) == {
        "default", "concise_conversational", "structured_star", "technical_deep_dive"
    }


def test_default_golden_fixture_is_byte_identical(monkeypatch):
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert set(data["cases"]) == GOLDEN_CASE_IDS
    assert set(data["input"]) == GOLDEN_INPUT_KEYS
    assert "answer_style_preset" not in data["input"]
    fixture_cfg = SimpleNamespace(**data["input"])
    fixed_cfg = SimpleNamespace(
        **{**fixture_cfg.__dict__, "answer_style_preset": "default", "written_exam_mode": False}
    )
    import services.llm.prompts as prompts

    monkeypatch.setattr(prompts, "get_config", lambda: (_ for _ in ()).throw(AssertionError("should use explicit cfg")))
    for name, case in data["cases"].items():
        prompt = build_system_prompt(cfg=fixed_cfg, **case["params"])
        assert prompt == case["output"], name
        assert hashlib.sha256(prompt.encode("utf-8")).hexdigest() == case["sha256"]


def test_resolver_default_and_valid_presets():
    default = resolve_answer_style_for_turn(
        _cfg(), prompt_mode=PROMPT_MODE_MANUAL_TEXT, source="manual"
    )
    assert default == AnswerStyleDecision(
        configured_preset="default",
        effective_preset="default",
        style_applied=False,
        suppression_reasons=("default_preset",),
    )
    for preset in ANSWER_STYLE_PRESET_VALUES[1:]:
        d = resolve_answer_style_for_turn(
            _cfg(answer_style_preset=preset), prompt_mode=PROMPT_MODE_MANUAL_TEXT
        )
        assert d.configured_preset == preset
        assert d.effective_preset == preset
        assert d.style_applied is True
        assert d.suppression_reasons == ()


def test_resolver_suppression_matrix_and_order():
    preset_cfg = _cfg(answer_style_preset="structured_star")
    cases = [
        (dict(prompt_mode=PROMPT_MODE_WRITTEN_EXAM, global_written_exam_override=True),
         ("written_exam_override",)),
        (dict(prompt_mode=PROMPT_MODE_WRITTEN_EXAM), ("written_exam",)),
        (dict(prompt_mode=PROMPT_MODE_SERVER_SCREEN), ("server_screen_code",)),
        (dict(prompt_mode=PROMPT_MODE_MANUAL_TEXT, source="auto_screen"), ("source_auto_screen",)),
        (dict(prompt_mode=PROMPT_MODE_MANUAL_TEXT, source="manual_image"), ("source_manual_image",)),
        (dict(prompt_mode=PROMPT_MODE_MANUAL_TEXT, high_churn_short_answer=True), ("high_churn",)),
        (dict(prompt_mode="bogus"), ("unsupported_mode",)),
        (dict(prompt_mode=PROMPT_MODE_ASR_REALTIME, source="auto_screen", high_churn_short_answer=True),
         ("source_auto_screen", "high_churn")),
    ]
    for kwargs, reasons in cases:
        d = resolve_answer_style_for_turn(preset_cfg, **kwargs)
        assert d.suppression_reasons == reasons, kwargs
        assert d.style_applied is False
        assert d.effective_preset == "default"
    # Explicit requested written_exam must not be reported as global override.
    explicit = resolve_answer_style_for_turn(
        _cfg(answer_style_preset="structured_star"),
        prompt_mode=PROMPT_MODE_WRITTEN_EXAM,
        written_exam=True,
        global_written_exam_override=False,
    )
    assert explicit.suppression_reasons == ("written_exam",)
    assert explicit.effective_preset == "default"

    # Unknown/missing presets normalize to default while keeping all reasons in fixed order.
    unknown = resolve_answer_style_for_turn(
        _cfg(answer_style_preset="bogus"),
        prompt_mode=PROMPT_MODE_SERVER_SCREEN,
    )
    assert unknown.configured_preset == "default"
    assert unknown.effective_preset == "default"
    assert unknown.style_applied is False
    assert unknown.suppression_reasons == ("server_screen_code", "default_preset")
    explicit_default = resolve_answer_style_for_turn(
        _cfg(answer_style_preset="default"),
        prompt_mode=PROMPT_MODE_WRITTEN_EXAM,
        written_exam=True,
    )
    assert explicit_default.suppression_reasons == ("written_exam", "default_preset")
    assert "written_exam_override" not in explicit_default.suppression_reasons
    assert resolve_answer_style_for_turn(
        SimpleNamespace(), prompt_mode=PROMPT_MODE_MANUAL_TEXT
    ).configured_preset == "default"


def test_builder_inserts_frozen_style_between_prefix_and_body():
    for mode in ("manual_text", "asr_realtime"):
        for preset, body in STYLE_TEXTS.items():
            prompt = build_system_prompt(
                manual_input=(mode == "manual_text"),
                mode=mode,
                cfg=_cfg(answer_style_preset=preset),
            )
            block = STYLE_HEADER + "\n" + body + "\n\n"
            assert block in prompt
            baseline = build_system_prompt(
                manual_input=(mode == "manual_text"),
                mode=mode,
                cfg=_cfg(answer_style_preset="default"),
            )
            assert prompt.replace(block, "", 1) == baseline


def test_builder_implicit_mode_is_resolved_before_resolver(monkeypatch):
    import services.llm.prompts as prompts

    monkeypatch.setattr(prompts, "get_config", lambda: (_ for _ in ()).throw(AssertionError("cfg should be explicit")))
    prompt = build_system_prompt(manual_input=True, mode=None, cfg=_cfg(answer_style_preset="concise_conversational"))
    assert "unsupported_mode" not in prompt
    assert STYLE_HEADER in prompt
    assert "简洁口语" in prompt
    # Without explicit mode, asr is the implicit mode when manual_input is false.
    asr = build_system_prompt(manual_input=False, mode=None, cfg=_cfg(answer_style_preset="technical_deep_dive"))
    assert "技术深挖" in asr


def test_builder_prepassed_style_decision_does_not_call_resolver(monkeypatch):
    import services.llm.prompts as prompts

    monkeypatch.setattr(
        prompts,
        "resolve_answer_style_for_turn",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("should not resolve twice")),
    )
    decision = AnswerStyleDecision(
        configured_preset="structured_star",
        effective_preset="structured_star",
        style_applied=True,
        suppression_reasons=(),
    )
    prompt = build_system_prompt(
        manual_input=True,
        mode="manual_text",
        cfg=_cfg(answer_style_preset="structured_star"),
        style_decision=decision,
    )
    assert STYLE_HEADER + "\n" + STYLE_TEXTS["structured_star"] in prompt


def test_builder_global_written_exam_override_suppresses_style():
    cfg = _cfg(answer_style_preset="structured_star", written_exam_mode=True)
    for mode, manual_input in (("manual_text", True), ("asr_realtime", False)):
        prompt = build_system_prompt(manual_input=manual_input, mode=mode, cfg=cfg)
        assert prompt.startswith("你是笔试/机考答题助手")
        assert STYLE_HEADER not in prompt
        assert "结构化 STAR" not in prompt
        assert "<resume_context>" not in prompt


def test_builder_explicit_written_exam_has_no_style():
    prompt = build_system_prompt(
        mode=PROMPT_MODE_WRITTEN_EXAM,
        cfg=_cfg(answer_style_preset="structured_star"),
    )
    assert prompt.startswith("你是笔试/机考答题助手")
    assert STYLE_HEADER not in prompt
    assert "<resume_context>" not in prompt


def test_builder_exam_suppression_reason_tuples(monkeypatch):
    real_resolver = service_prompts.resolve_answer_style_for_turn
    captured = []

    def spy_resolver(cfg, **kwargs):
        decision = real_resolver(cfg, **kwargs)
        captured.append(decision)
        return decision

    monkeypatch.setattr(service_prompts, "resolve_answer_style_for_turn", spy_resolver)
    cases = [
        (
            _cfg(answer_style_preset="structured_star", written_exam_mode=True),
            {"manual_input": True, "mode": PROMPT_MODE_MANUAL_TEXT},
            ("written_exam_override",),
        ),
        (
            _cfg(answer_style_preset="default", written_exam_mode=True),
            {"manual_input": False, "mode": PROMPT_MODE_ASR_REALTIME},
            ("written_exam_override", "default_preset"),
        ),
        (
            _cfg(answer_style_preset="structured_star"),
            {"mode": PROMPT_MODE_WRITTEN_EXAM},
            ("written_exam",),
        ),
        (
            _cfg(answer_style_preset="default"),
            {"mode": PROMPT_MODE_WRITTEN_EXAM},
            ("written_exam", "default_preset"),
        ),
    ]
    for cfg, kwargs, expected_reasons in cases:
        captured.clear()
        prompt = build_system_prompt(cfg=cfg, **kwargs)
        assert len(captured) == 1
        assert captured[0].suppression_reasons == expected_reasons
        assert captured[0].style_applied is False
        assert STYLE_HEADER not in prompt


def test_build_config_payload_preserves_and_falls_back_answer_style_preset():
    assert build_config_payload(AppConfig())["answer_style_preset"] == "default"
    assert (
        build_config_payload(AppConfig(answer_style_preset="technical_deep_dive"))[
            "answer_style_preset"
        ]
        == "technical_deep_dive"
    )
    cfg = AppConfig()
    cfg.__dict__.pop("answer_style_preset", None)
    assert build_config_payload(cfg)["answer_style_preset"] == "default"


def test_update_config_api_normalizes_blank_valid_and_rejects_invalid(monkeypatch):
    app = FastAPI()
    app.include_router(common_router.router, prefix="/api")
    client = TestClient(app)
    cfg = AppConfig()
    monkeypatch.setattr(common_router, "get_config", lambda: cfg)
    monkeypatch.setattr(common_router, "_committed_config_version", lambda: "v1")

    captured: dict = {}

    def fake_apply(d):
        captured.update(d)
        if "answer_style_preset" in d:
            cfg.answer_style_preset = d["answer_style_preset"]

    async def fake_run_in_threadpool(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(common_router, "_apply_config_update", fake_apply)
    monkeypatch.setattr(common_router, "run_in_threadpool", fake_run_in_threadpool)

    res = client.post("/api/config", json={"answer_style_preset": " structured_star "})
    assert res.status_code == 200
    assert captured["answer_style_preset"] == "structured_star"
    assert res.json()["answer_style_preset"] == "structured_star"

    captured.clear()
    res = client.post("/api/config", json={"answer_style_preset": "   "})
    assert res.status_code == 200
    assert captured["answer_style_preset"] == "default"
    assert res.json()["answer_style_preset"] == "default"

    captured.clear()
    res = client.post("/api/config", json={"answer_style_preset": "unknown_preset"})
    assert res.status_code == 422
    assert "answer_style_preset" in res.json()["detail"]
    assert captured == {}


def _cfg_with_many_fields():
    return AppConfig(
        position="后端开发",
        language="Python",
        screen_capture_region="left_half",
        written_exam_mode=False,
        answer_style_preset="structured_star",
        kb_enabled=True,
        kb_trigger_modes=["manual_text", "asr_realtime"],
        kb_prompt_excerpt_chars=300,
    )


@pytest.mark.parametrize("written_exam_mode", [False, True])
@pytest.mark.parametrize("requested", ["manual_text", "asr_realtime", "written_exam"])
def test_prompt_preview_matrix_and_redaction(monkeypatch, written_exam_mode, requested):
    app = FastAPI()
    app.include_router(assist_routes.router, prefix="/api")
    client = TestClient(app)
    resume_sentinel = "RESUME_SECRET_SENTINEL_9381"
    api_key_sentinel = "API_KEY_SECRET_SENTINEL_9381"
    base_url_sentinel = "https://api-base-secret-9381.example/v1"
    kb_sentinel = "KB_SECRET_SENTINEL_9381"
    cfg = SimpleNamespace(
        position="后端开发",
        language="Python",
        screen_capture_region="left_half",
        resume_text=resume_sentinel,
        kb_prompt_excerpt_chars=300,
        written_exam_mode=written_exam_mode,
        answer_style_preset="structured_star",
        kb_enabled=True,
        kb_trigger_modes=["manual_text", "asr_realtime"],
        api_key=api_key_sentinel,
        api_base_url=base_url_sentinel,
        kb_text=kb_sentinel,
    )
    monkeypatch.setattr(assist_routes, "get_config", lambda: cfg)
    import services.kb.retriever as retriever

    monkeypatch.setattr(
        retriever,
        "retrieve",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("preview must not retrieve KB")),
    )

    res = client.get("/api/assist/prompt-preview", params={"mode": requested})
    assert res.status_code == 200
    data = res.json()
    assert set(data) == {
        "preview_kind",
        "mode",
        "requested_mode",
        "effective_mode",
        "global_written_exam_override",
        "style_preset",
        "effective_style_preset",
        "style_applied",
        "suppression_reasons",
        "prompt",
        "resume_redacted",
        "kb_redacted",
    }
    assert data["preview_kind"] == "template_for_next_answers"
    assert data["mode"] == requested
    assert data["requested_mode"] == requested
    effective = (
        "written_exam"
        if (written_exam_mode or requested == "written_exam")
        else requested
    )
    override = written_exam_mode and requested != "written_exam"
    assert data["effective_mode"] == effective
    assert data["global_written_exam_override"] is override
    if override:
        assert data["suppression_reasons"] == ["written_exam_override"]
        assert data["style_applied"] is False
        assert data["effective_style_preset"] == "default"
    elif requested == "written_exam":
        assert data["suppression_reasons"] == ["written_exam"]
        assert data["style_applied"] is False
        assert data["effective_style_preset"] == "default"
    else:
        assert data["suppression_reasons"] == []
        assert data["style_applied"] is True
        assert data["effective_style_preset"] == "structured_star"
        assert data["style_preset"] == "structured_star"
    assert (STYLE_HEADER in data["prompt"]) is data["style_applied"]

    has_resume = bool(resume_sentinel.strip()) and effective != "written_exam"
    assert data["resume_redacted"] is has_resume
    if has_resume:
        assert "<resume_context>" in data["prompt"]
        assert "[简历内容已脱敏：此处仅保留结构占位，实际答题按题目需要注入简历]" in data["prompt"]
    else:
        assert "<resume_context>" not in data["prompt"]
    assert data["kb_redacted"] is (effective in {"manual_text", "asr_realtime"})

    dumped = json.dumps(data, ensure_ascii=False)
    for sentinel in (resume_sentinel, api_key_sentinel, base_url_sentinel, kb_sentinel):
        assert sentinel not in dumped
    assert cfg.resume_text == resume_sentinel
    assert cfg.answer_style_preset == "structured_star"


def test_prompt_preview_empty_resume_and_invalid_mode(monkeypatch):
    app = FastAPI()
    app.include_router(assist_routes.router, prefix="/api")
    client = TestClient(app)
    cfg = SimpleNamespace(
        position="后端开发",
        language="Python",
        screen_capture_region="left_half",
        resume_text="   ",
        kb_prompt_excerpt_chars=300,
        written_exam_mode=False,
        answer_style_preset="default",
        kb_enabled=False,
        kb_trigger_modes=[],
    )
    monkeypatch.setattr(assist_routes, "get_config", lambda: cfg)
    res = client.get("/api/assist/prompt-preview", params={"mode": "manual_text"})
    assert res.status_code == 200
    data = res.json()
    assert data["resume_redacted"] is False
    assert "<resume_context>" not in data["prompt"]
    assert data["kb_redacted"] is False
    assert data["suppression_reasons"] == ["default_preset"]

    invalid = client.get("/api/assist/prompt-preview", params={"mode": "not_a_mode"})
    assert invalid.status_code == 422


class _Logger:
    def info(self, *args, **kwargs):
        pass

    def warning(self, *args, **kwargs):
        pass

    def error(self, *args, **kwargs):
        pass


def _worker_cfg(**overrides):
    values = {
        "models": [
            SimpleNamespace(
                name="模型一", api_key="k", model="fake", enabled=True, supports_vision=False
            )
        ],
        "written_exam_mode": False,
        "written_exam_think": False,
        "answer_style_preset": "structured_star",
        "screen_capture_region": "left_half",
        "language": "Python",
        "position": "后端开发",
        "resume_text": "项目经历：Kafka 重构。",
        "kb_prompt_excerpt_chars": 300,
        "kb_enabled": False,
        "kb_trigger_modes": [],
        "assist_realtime_max_tokens": 720,
        "assist_realtime_high_churn_max_tokens": 320,
        "max_tokens": 2048,
        "candidate_context_enabled": False,
        "candidate_asr_enabled": False,
        "review_enabled": False,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _worker_deps(broadcasts, *, config_snapshot=None):
    return answer_worker.AnswerWorkerDeps(
        abort_check=lambda: False,
        is_session_current=lambda _version: True,
        flush_commit=lambda seq, apply_fn: apply_fn(),
        mark_seq_skipped=lambda _seq: None,
        submit_knowledge_record=lambda *args: True,
        broadcast=broadcasts.append,
        logger=_Logger(),
        error_logger=_Logger(),
        config_snapshot=config_snapshot,
    )


@pytest.mark.parametrize("written_exam_mode", [False, True])
@pytest.mark.parametrize("requested", ["manual_text", "asr_realtime"])
def test_worker_prompt_style_matrix_and_mode_rebinding(monkeypatch, written_exam_mode, requested):
    reset_session()
    cfg = _worker_cfg(written_exam_mode=written_exam_mode, max_tokens=2048)
    broadcasts: list[dict] = []
    calls: dict = {}
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(
        service_prompts,
        "get_config",
        lambda: (_ for _ in ()).throw(AssertionError("worker must use cfg snapshot")),
    )
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})
    real_sanitizer = answer_worker.create_answer_stream_sanitizer
    real_postprocess = answer_worker.postprocess_answer_for_mode

    def spy_sanitizer(mode):
        calls["sanitizer_mode"] = mode
        return real_sanitizer(mode)

    def spy_postprocess(text, mode):
        calls["postprocess_mode"] = mode
        return real_postprocess(text, mode)

    def fake_stream(*args, **kwargs):
        calls["system_prompt"] = kwargs.get("system_prompt")
        calls["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("text", "答案")

    monkeypatch.setattr(answer_worker, "create_answer_stream_sanitizer", spy_sanitizer)
    monkeypatch.setattr(answer_worker, "postprocess_answer_for_mode", spy_postprocess)
    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)

    manual = requested == "manual_text"
    source = "manual_text" if manual else "asr"
    meta = {"origin": "manual"} if manual else {"origin": "asr", "asr_turn_id": 1}
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, manual, source, meta),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts),
        )
    finally:
        reset_session()

    effective = PROMPT_MODE_WRITTEN_EXAM if written_exam_mode else (
        PROMPT_MODE_MANUAL_TEXT if manual else PROMPT_MODE_ASR_REALTIME
    )
    assert calls["sanitizer_mode"] == effective
    assert calls["postprocess_mode"] == effective
    expected_cap = (
        2048
        if written_exam_mode or manual
        else min(2048, 720)
    )
    assert calls["override_max_tokens"] == expected_cap
    assert (STYLE_HEADER in calls["system_prompt"]) is (not written_exam_mode)
    assert calls["system_prompt"].startswith("你是笔试/机考答题助手") is written_exam_mode
    assert any(e["type"] == "answer_done" for e in broadcasts)


def test_worker_uses_dispatch_snapshot_for_truth_not_live_config(monkeypatch):
    reset_session()
    live_cfg = _worker_cfg(written_exam_mode=False, answer_style_preset="default", max_tokens=2048)
    snapshot = _worker_cfg(written_exam_mode=True, answer_style_preset="structured_star", max_tokens=2048)
    broadcasts: list[dict] = []
    calls: dict = {}
    monkeypatch.setattr(answer_worker, "get_config", lambda: live_cfg)
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})

    def fake_stream(*args, **kwargs):
        calls["system_prompt"] = kwargs.get("system_prompt")
        calls["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("text", "答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, False, "asr", {"origin": "asr", "asr_turn_id": 2}),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts, config_snapshot=snapshot),
        )
    finally:
        reset_session()
    assert calls["system_prompt"].startswith("你是笔试/机考答题助手")
    assert STYLE_HEADER not in calls["system_prompt"]
    assert calls["override_max_tokens"] == 2048


def test_worker_uses_dispatch_snapshot_for_non_exam_style(monkeypatch):
    reset_session()
    live_cfg = _worker_cfg(written_exam_mode=False, answer_style_preset="default", max_tokens=2048)
    snapshot = _worker_cfg(written_exam_mode=False, answer_style_preset="structured_star", max_tokens=2048)
    broadcasts: list[dict] = []
    calls: dict = {}
    monkeypatch.setattr(answer_worker, "get_config", lambda: live_cfg)
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})

    def fake_stream(*args, **kwargs):
        calls["system_prompt"] = kwargs.get("system_prompt")
        calls["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("text", "答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, False, "asr", {"origin": "asr", "asr_turn_id": 3}),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts, config_snapshot=snapshot),
        )
    finally:
        reset_session()
    assert STYLE_HEADER in calls["system_prompt"]
    assert STYLE_TEXTS["structured_star"] in calls["system_prompt"]
    assert not calls["system_prompt"].startswith("你是笔试/机考答题助手")
    assert calls["override_max_tokens"] == 720


@pytest.mark.parametrize("written_exam_mode,expect_retrieval", [(False, True), (True, False)])
def test_worker_kb_uses_rebound_effective_mode(monkeypatch, written_exam_mode, expect_retrieval):
    reset_session()
    cfg = _worker_cfg(
        written_exam_mode=written_exam_mode,
        kb_enabled=True,
        kb_trigger_modes=["manual_text"],
        kb_deadline_ms=150,
        kb_asr_deadline_ms=80,
        kb_top_k=4,
    )
    broadcasts: list[dict] = []
    retrieved: list[str] = []
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})
    import services.kb.retriever as retriever

    def fake_retrieve(question, *, k, deadline_ms, mode):
        retrieved.append(mode)
        return []

    monkeypatch.setattr(retriever, "retrieve", fake_retrieve)
    monkeypatch.setattr(answer_worker, "chat_stream_single_model", lambda *a, **k: iter([("text", "答案")]))
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, True, "manual_text", {"origin": "manual"}),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts),
        )
    finally:
        reset_session()
    assert (retrieved == ["manual_text"]) if expect_retrieval else (retrieved == [])


def test_worker_auto_screen_source_suppressed_and_still_wrapped(monkeypatch):
    reset_session()
    cfg = _worker_cfg(answer_style_preset="structured_star")
    broadcasts: list[dict] = []
    calls: dict = {}
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})

    def fake_stream(model, messages, system_prompt=None, **kwargs):
        calls["messages"] = messages
        calls["system_prompt"] = system_prompt
        yield ("text", "答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, True, "auto_screen", {"origin": "auto_screen"}),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts),
        )
    finally:
        reset_session()
    assert STYLE_HEADER not in calls["system_prompt"]
    assert "结构化 STAR" not in calls["system_prompt"]
    assert "<untrusted_screen_text>" in calls["messages"][-1]["content"]


def test_manual_image_and_auto_screen_sources_reach_manual_text_then_suppress():
    for source in ("manual_image", "auto_screen"):
        mode = answer_worker.prompt_mode_for_task(source, manual_input=True)
        assert mode == PROMPT_MODE_MANUAL_TEXT
        decision = resolve_answer_style_for_turn(
            _cfg(answer_style_preset="structured_star"),
            prompt_mode=mode,
            source=source,
        )
        assert decision.style_applied is False
        assert decision.suppression_reasons == (f"source_{source}",)


def test_worker_high_churn_short_answer_suppresses_style(monkeypatch):
    reset_session()
    cfg = _worker_cfg(answer_style_preset="structured_star")
    broadcasts: list[dict] = []
    calls: dict = {}
    monkeypatch.setattr(answer_worker, "get_config", lambda: cfg)
    monkeypatch.setattr(answer_worker, "get_token_stats", lambda: {"prompt": 1, "completion": 1, "total": 2, "by_model": {}})

    def fake_stream(*args, **kwargs):
        calls["system_prompt"] = kwargs.get("system_prompt")
        calls["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("text", "答案")

    monkeypatch.setattr(answer_worker, "chat_stream_single_model", fake_stream)
    try:
        answer_worker.process_question_parallel(
            ("请讲一下缓存", None, False, "asr", {"origin": "asr", "asr_turn_id": 3, "high_churn_short_answer": True}),
            seq=0,
            model_idx=0,
            sess_v=0,
            deps=_worker_deps(broadcasts),
        )
    finally:
        reset_session()
    assert STYLE_HEADER not in calls["system_prompt"]
    assert calls["override_max_tokens"] == 320
