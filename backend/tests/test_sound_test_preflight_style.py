from __future__ import annotations

from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from api.assist import sound_test  # noqa: E402
from services.llm import prompts  # noqa: E402


def _preflight_cfg(**overrides):
    values = {
        "position": "后端开发",
        "language": "Python",
        "screen_capture_region": "left_half",
        "resume_text": "项目经历：Kafka 重构。",
        "kb_prompt_excerpt_chars": 300,
        "written_exam_mode": False,
        "written_exam_think": False,
        "answer_style_preset": "structured_star",
        "max_tokens": 2048,
        "assist_realtime_max_tokens": 720,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _run_preflight(monkeypatch, cfg):
    calls: dict = {}
    real_builder = prompts.build_system_prompt
    real_sanitizer = sound_test.create_answer_stream_sanitizer
    real_postprocess = sound_test.postprocess_answer_for_mode

    monkeypatch.setattr(
        prompts,
        "get_config",
        lambda: (_ for _ in ()).throw(AssertionError("preflight must not read global config")),
    )

    def spy_builder(**kwargs):
        calls["builder_kwargs"] = kwargs
        return real_builder(**kwargs)

    def spy_sanitizer(mode):
        calls["sanitizer_mode"] = mode
        return real_sanitizer(mode)

    def spy_postprocess(text, mode):
        calls["postprocess_mode"] = mode
        return real_postprocess(text, mode)

    def fake_stream(model, messages, system_prompt=None, **kwargs):
        calls["system_prompt"] = system_prompt
        calls["override_max_tokens"] = kwargs.get("override_max_tokens")
        yield ("think", "internal")
        yield ("text", "真实回答")

    monkeypatch.setattr(sound_test, "build_system_prompt", spy_builder)
    monkeypatch.setattr(sound_test, "create_answer_stream_sanitizer", spy_sanitizer)
    monkeypatch.setattr(sound_test, "postprocess_answer_for_mode", spy_postprocess)
    monkeypatch.setattr(sound_test, "chat_stream_single_model", fake_stream)
    model_cfg = SimpleNamespace(name="demo", model="demo-model", supports_vision=False)
    result = sound_test.generate_preflight_answer(cfg, model_cfg, "请做一下自我介绍")
    return calls, result


def test_preflight_written_exam_mode_uses_cfg_everywhere(monkeypatch):
    cfg = _preflight_cfg(written_exam_mode=True, written_exam_think=True)
    calls, result = _run_preflight(monkeypatch, cfg)
    assert result["answer"] == "真实回答"
    assert calls["builder_kwargs"]["cfg"] is cfg
    assert calls["builder_kwargs"]["mode"] == sound_test.PROMPT_MODE_WRITTEN_EXAM
    assert calls["builder_kwargs"]["style_decision"].style_applied is False
    assert calls["builder_kwargs"]["style_decision"].suppression_reasons == (
        "written_exam_override",
    )
    assert calls["system_prompt"].startswith("你是笔试/机考答题助手")
    assert "表达风格偏好" not in calls["system_prompt"]
    assert "结构化 STAR" not in calls["system_prompt"]
    assert talks_resume_not_leaked(calls["system_prompt"])
    assert calls["sanitizer_mode"] == sound_test.PROMPT_MODE_WRITTEN_EXAM
    assert calls["postprocess_mode"] == sound_test.PROMPT_MODE_WRITTEN_EXAM
    assert calls["override_max_tokens"] == 2048


def talks_resume_not_leaked(prompt: str) -> bool:
    # Written exam mode must not include the resume context section.
    return "<resume_context>" not in prompt


def test_preflight_manual_mode_applies_style_and_uses_manual_mode(monkeypatch):
    cfg = _preflight_cfg(written_exam_mode=False)
    calls, result = _run_preflight(monkeypatch, cfg)
    assert result["answer"] == "真实回答"
    assert calls["builder_kwargs"]["cfg"] is cfg
    assert calls["builder_kwargs"]["mode"] == sound_test.PROMPT_MODE_MANUAL_TEXT
    assert calls["builder_kwargs"]["style_decision"].style_applied is True
    assert "表达风格偏好" in calls["system_prompt"]
    assert "结构化 STAR" in calls["system_prompt"]
    assert calls["sanitizer_mode"] == sound_test.PROMPT_MODE_MANUAL_TEXT
    assert calls["postprocess_mode"] == sound_test.PROMPT_MODE_MANUAL_TEXT
    assert calls["override_max_tokens"] == 2048
