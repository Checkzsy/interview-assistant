"""Unit tests for bench_prompt helpers (no LLM API calls)."""
from __future__ import annotations

import sys
from types import SimpleNamespace

import pytest

from core import config as core_config
from scripts import bench_prompt
from scripts.bench_prompt import (
    BENCH_CASES,
    RESUME_FIXTURE,
    RESUME_KEYWORDS,
    RunResult,
    has_info_insufficient_phrase,
    has_preamble_phrase,
    first_sentence_is_compliant,
    resume_keyword_hits,
    ngram_overlap_3,
    word_count_cn,
)


def test_bench_cases_has_30_balanced():
    cats = [c["category"] for c in BENCH_CASES]
    assert len(BENCH_CASES) == 30
    for cat in ("complete", "guessable", "smalltalk", "resume_deepdive", "followup"):
        assert cats.count(cat) == 6, f"{cat} should have 6 cases"


def test_bench_cases_have_required_fields():
    for c in BENCH_CASES:
        assert {"id", "category", "input", "mode", "high_churn", "context"}.issubset(c.keys())
        assert c["mode"] in ("asr_realtime", "manual_text")
        assert isinstance(c["high_churn"], bool)


def test_resume_fixture_present():
    assert "Kafka" in RESUME_FIXTURE
    assert "字节" in RESUME_FIXTURE


def test_has_info_insufficient_phrase():
    assert has_info_insufficient_phrase("信息不足，先等待更完整的问题")
    assert has_info_insufficient_phrase("暂时信息不足")
    assert not has_info_insufficient_phrase("Redis 的 RDB 是快照")


def test_has_preamble_phrase():
    assert has_preamble_phrase("我理解你问的是 Redis 的持久化")
    assert has_preamble_phrase("想先确认一下你指的是什么")
    assert has_preamble_phrase("这是一个经典问题")
    assert not has_preamble_phrase("先止血：把 Redis 切到主从")


def test_first_sentence_is_compliant():
    assert first_sentence_is_compliant("用 Redis 做缓存穿透防护")
    assert first_sentence_is_compliant("先止血再定位根因")
    assert first_sentence_is_compliant("答案是使用 AOF")
    assert first_sentence_is_compliant("先按大概率问 Redis 持久化来理解")
    assert not first_sentence_is_compliant("我理解你问的是 Redis")
    assert not first_sentence_is_compliant("想先确认一下")


def test_first_sentence_compliant_handles_empty():
    assert first_sentence_is_compliant("") is True
    assert first_sentence_is_compliant("   ") is True


def test_resume_keyword_hits():
    kws = ["Kafka", "字节", "Redis"]
    answer = "你之前在字节做过 Kafka 的迁移，类似场景我会……"
    assert resume_keyword_hits(answer, kws) == 2
    assert resume_keyword_hits("", kws) == 0


def test_resume_keywords_constant_covers_deepdive_topics():
    assert "Kafka" in RESUME_KEYWORDS
    assert "字节" in RESUME_KEYWORDS
    assert "Redis" in RESUME_KEYWORDS


def test_ngram_overlap_3_identifies_repeat():
    prev = "Redis 的 RDB 是内存快照，每隔一段时间刷盘"
    same = "Redis 的 RDB 是内存快照，每隔一段时间刷盘"
    different = "追问关键是 AOF 的写入时机和持久化强度"
    assert ngram_overlap_3(prev, same) > 0.9
    assert ngram_overlap_3(prev, different) < 0.35
    assert ngram_overlap_3("", prev) == 0.0


def test_word_count_cn_counts_chinese_and_english():
    assert word_count_cn("Redis 的 RDB 是快照") >= 5
    assert word_count_cn("") == 0
    assert word_count_cn("纯中文测试") == 5


def _setup_isolated_bench_config(monkeypatch, tmp_path, preset):
    config_path = tmp_path / "config.json"
    config_path.write_text(
        '{\n  "answer_style_preset": "' + preset + '"\n}\n',
        encoding="utf-8",
    )
    before = config_path.read_bytes()
    monkeypatch.setattr(core_config, "CONFIG_FILE", str(config_path))
    monkeypatch.setattr(core_config, "_config", None)

    def _forbid_persist(*_args, **_kwargs):
        raise AssertionError("bench_prompt must not persist config")

    monkeypatch.setattr(core_config, "update_config", _forbid_persist)
    monkeypatch.setattr(core_config, "_save_config", _forbid_persist)
    cfg = core_config.get_config()
    assert cfg.answer_style_preset == preset
    return config_path, before, cfg


def _run_bench_main(
    monkeypatch,
    tmp_path,
    extra_args,
    observed_presets,
    *,
    fail_during_run=False,
):
    out_path = tmp_path / "bench_report.md"
    monkeypatch.setattr(bench_prompt, "_disable_ws_broadcast", lambda: None)
    monkeypatch.setattr(bench_prompt, "_set_resume", lambda _resume: None)
    monkeypatch.setattr(
        bench_prompt,
        "_load_enabled_models",
        lambda _model_filter: [SimpleNamespace(name="stub-model")],
    )

    def _run_one_case_stub(model_cfg, case, variant, prompts_by_variant):
        observed_presets.append(core_config.get_config().answer_style_preset)
        if fail_during_run:
            raise RuntimeError("boom")
        return RunResult(
            case_id=case["id"],
            model_name=model_cfg.name,
            variant=variant,
            text="stub answer",
            elapsed_ms=1,
        )

    monkeypatch.setattr(bench_prompt, "_run_one_case", _run_one_case_stub)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "bench_prompt",
            "--only-new",
            "--cases",
            "1",
            "--out",
            str(out_path),
            *extra_args,
        ],
    )
    if fail_during_run:
        with pytest.raises(RuntimeError, match="boom"):
            bench_prompt.main()
    else:
        bench_prompt.main()
    return out_path


def test_bench_style_preset_override_keeps_disk_config_unchanged(monkeypatch, tmp_path):
    config_path, before, _cfg = _setup_isolated_bench_config(
        monkeypatch, tmp_path, "concise_conversational"
    )
    _run_bench_main(
        monkeypatch,
        tmp_path,
        ["--style-preset", "structured_star"],
        [],
    )
    assert config_path.read_bytes() == before


def test_bench_style_preset_override_restores_memory_and_reports_effective(
    monkeypatch, tmp_path
):
    config_path, before, cfg = _setup_isolated_bench_config(
        monkeypatch, tmp_path, "default"
    )
    observed = []
    out_path = _run_bench_main(
        monkeypatch,
        tmp_path,
        ["--style-preset", "structured_star"],
        observed,
    )
    assert observed == ["structured_star"]
    assert cfg.answer_style_preset == "default"
    assert core_config.get_config() is cfg
    assert config_path.read_bytes() == before
    report_lines = out_path.read_text(encoding="utf-8").splitlines()
    assert report_lines[0].endswith("(style_preset=structured_star)")
    assert "- Variants: NEW (style_preset=structured_star)" in report_lines
    assert any(
        line.startswith("**NEW (style_preset=structured_star)** (")
        for line in report_lines
    )


def test_bench_no_style_preset_flag_preserves_non_default_config(monkeypatch, tmp_path):
    config_path, before, cfg = _setup_isolated_bench_config(
        monkeypatch, tmp_path, "technical_deep_dive"
    )
    observed = []
    out_path = _run_bench_main(monkeypatch, tmp_path, [], observed)
    assert observed == ["technical_deep_dive"]
    assert cfg.answer_style_preset == "technical_deep_dive"
    assert config_path.read_bytes() == before
    assert "style_preset=technical_deep_dive" in out_path.read_text(encoding="utf-8")


def test_bench_style_preset_override_restores_after_exception(monkeypatch, tmp_path):
    config_path, before, cfg = _setup_isolated_bench_config(
        monkeypatch, tmp_path, "concise_conversational"
    )
    observed = []
    _run_bench_main(
        monkeypatch,
        tmp_path,
        ["--style-preset", "structured_star"],
        observed,
        fail_during_run=True,
    )
    assert observed == ["structured_star"]
    assert cfg.answer_style_preset == "concise_conversational"
    assert config_path.read_bytes() == before


def test_bench_no_models_writes_not_run_report(monkeypatch, tmp_path):
    _setup_isolated_bench_config(monkeypatch, tmp_path, "default")
    monkeypatch.setattr(bench_prompt, "_disable_ws_broadcast", lambda: None)
    monkeypatch.setattr(bench_prompt, "_load_enabled_models", lambda _model_filter: [])
    out_path = tmp_path / "no_models.md"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "bench_prompt",
            "--style-preset",
            "structured_star",
            "--category",
            "complete,resume_deepdive,followup",
            "--out",
            str(out_path),
        ],
    )

    with pytest.raises(SystemExit) as exc_info:
        bench_prompt.main()

    assert exc_info.value.code == 2
    report = out_path.read_text(encoding="utf-8")
    assert "未运行（缺可用模型）" in report
    assert "style_preset=structured_star" in report
    assert "complete,resume_deepdive,followup" in report
    assert "没有可用的启用模型" in report
    for metric in (
        "first_sentence_is_compliant",
        "has_preamble_phrase",
        "word_count_cn",
        "Total requests",
        "## Summary",
    ):
        assert metric not in report


def test_bench_no_models_reports_out_write_failure(monkeypatch, tmp_path, capsys):
    _setup_isolated_bench_config(monkeypatch, tmp_path, "default")
    monkeypatch.setattr(bench_prompt, "_disable_ws_broadcast", lambda: None)
    monkeypatch.setattr(bench_prompt, "_load_enabled_models", lambda _model_filter: [])
    out_path = tmp_path / "out_is_directory"
    out_path.mkdir()
    monkeypatch.setattr(
        sys,
        "argv",
        ["bench_prompt", "--out", str(out_path)],
    )

    with pytest.raises(SystemExit) as exc_info:
        bench_prompt.main()

    assert exc_info.value.code == 2
    err = capsys.readouterr().err
    assert "没有可用的启用模型" in err
    assert "写入未运行报告失败" in err
    assert str(out_path) in err
