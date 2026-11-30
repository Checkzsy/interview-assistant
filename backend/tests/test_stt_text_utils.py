from pathlib import Path
import sys

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.stt.text_utils import (
    _build_hotwords,
    _build_initial_prompt,
    _postprocess,
    build_asr_question_group_text,
    classify_asr_question_candidate,
    join_transcription_fragments,
    postprocess_interview_transcription,
    transcription_for_publish,
)


def test_postprocess_merges_slow_speech_intraword_period_for_chinese_phrase():
    assert _postprocess("请介绍。一下你最近做过的项目。") == "请介绍一下你最近做过的项目。"


def test_postprocess_removes_mid_sentence_period_before_short_followup_without_rewriting_content():
    assert _postprocess("请介绍。1下你最近做过的项目。") == "请介绍1下你最近做过的项目。"


def test_postprocess_removes_mid_sentence_period_before_short_cjk_followup():
    assert _postprocess("我最近在做。一个支付项目。") == "我最近在做一个支付项目。"


def test_postprocess_repairs_common_asr_number_followup_noise():
    assert _postprocess("你能说1。下为什么？") == "你能说一下为什么？"


def test_transcription_for_publish_filters_interview_boilerplate():
    assert transcription_for_publish("欢迎参与AI面试，如果音量过大或过小请调整你的设备音量", 2) is None
    assert transcription_for_publish("请介绍一下 Redis 持久化", 2) == "请介绍一下 Redis 持久化"


def test_join_transcription_fragments_dedupes_overlap_boundary():
    joined = join_transcription_fragments([
        "如果线上性能突然下降，你会先看",
        "你会先看什么指标",
    ])

    assert joined == "如果线上性能突然下降，你会先看什么指标"


def test_classify_asr_question_candidate_ignores_interview_ending_boilerplate():
    kind, cleaned = classify_asr_question_candidate("时间差不多了咱们今天的面试就先。", 2)
    assert kind == "ignore"
    assert cleaned == "时间差不多了咱们今天的面试就先"


def test_classify_asr_question_candidate_keeps_problem_statement():
    kind, cleaned = classify_asr_question_candidate("题目就是找出不重复的最长子串。", 2)
    assert kind == "candidate"
    assert "最长子串" in cleaned


def test_classify_asr_question_candidate_keeps_concept_comparison():
    kind, cleaned = classify_asr_question_candidate("rules 跟 skills 有什么区别呢？", 2)
    assert kind == "promote"
    assert "skills" in cleaned


def test_project_negation_tail_is_candidate_and_kept_in_question_group():
    kind, cleaned = classify_asr_question_candidate("不要结合项目", 2)
    assert kind == "candidate"
    assert cleaned == "不要结合项目"

    grouped = build_asr_question_group_text([
        "rules 和 skills 的区别是什么",
        "不要结合项目",
    ])
    assert "rules 和 skills 的区别是什么" in grouped
    assert "不要结合项目" in grouped


def test_postprocess_repairs_whisper_boundary_terms_from_tts_replay():
    assert _postprocess("Rose和Skills的区别是什么?") == "rules和Skills的区别是什么?"
    assert _postprocess("Rose和SQL的区别是什么?") == "rules和Skills的区别是什么?"
    assert _postprocess("如 Redis和SQL的区别也是什么?") == "rules和Skills的区别是什么?"
    assert _postprocess("如 Redis和SQL的区别试试什么?") == "rules和Skills的区别是什么?"
    assert _postprocess("不要结合效果母。") == "不要结合项目。"
    assert _postprocess("SQL所以失效你会怎么排查。") == "SQL 索引失效你会怎么排查。"
    assert _postprocess("那准备的验重。") == "那怎么验证。"


def test_postprocess_does_not_rewrite_legitimate_redis_questions():
    question = "如 Redis、ZSET的区别是什么?"
    assert _postprocess(question) == question
    assert _postprocess("如 Redis 和 SQL 的区别是什么?") == "如 Redis 和 SQL 的区别是什么?"


def test_postprocess_does_not_eat_compound_prefixes():
    for question in (
        "比如 Redis 和 SQL 的区别也是什么?",
        "例如 Redis 和 SQL 的区别试试什么?",
    ):
        assert _postprocess(question) == question


def test_postprocess_keeps_common_words_that_resemble_asr_noise():
    assert _postprocess("把数组平分成两半。") == "把数组平分成两半。"
    assert "角色吧" in _postprocess("用户的角色吧，需要权限。")
    assert "颜色吧" in _postprocess("这个颜色吧有点深。")
    assert postprocess_interview_transcription("他表现得很出色吧") == "他表现得很出色吧"


def test_interview_corrections_keep_child_process_and_fix_index():
    assert postprocess_interview_transcription("子 child process 是怎么创建的") == "子 child process 是怎么创建的"
    assert postprocess_interview_transcription("MySQL 所引优化怎么做") == "MySQL 索引优化怎么做"
    assert postprocess_interview_transcription("他所引用的是旧版本") == "他所引用的是旧版本"


def test_hotwords_keep_chinese_terms_and_cover_each_bank():
    hotwords = _build_hotwords("后端开发", "Python")
    terms = hotwords.split()

    assert "索引" in terms
    assert "B+树" in terms
    assert "Docker" in terms
    assert terms.index("索引") < terms.index("Python") < terms.index("Docker")
    assert len(set(terms)) == len(terms)
    assert len(hotwords) <= 500


def test_hotwords_restore_common_english_terms():
    terms = _build_hotwords("后端开发", "Python").split()

    for term in ("WebSocket", "Linux", "Git", "Elasticsearch"):
        assert term in terms


def test_hotwords_fall_back_to_position_and_general_for_unknown_language():
    terms = _build_hotwords("后端开发", "Rust").split()

    assert "索引" in terms
    assert "Docker" in terms


def test_hotwords_break_stops_a_bank_without_partial_terms(monkeypatch):
    from services.stt import text_utils

    monkeypatch.setitem(
        text_utils.TECH_VOCAB,
        "岗位X",
        " ".join(f"t{i:03d}" for i in range(30)) + " 溢",
    )
    monkeypatch.setitem(text_utils.TECH_VOCAB, "语言Y", "")
    monkeypatch.setitem(text_utils.TECH_VOCAB, "通用", "")

    terms = _build_hotwords("岗位X", "语言Y").split()

    assert len(terms) == 30
    assert "溢" not in terms


def test_hotwords_never_emit_a_partial_term(monkeypatch):
    from services.stt import text_utils

    oversized = "超长术语" * 40
    monkeypatch.setitem(text_utils.TECH_VOCAB, "岗位X", oversized)
    monkeypatch.setitem(text_utils.TECH_VOCAB, "语言Y", "")
    monkeypatch.setitem(text_utils.TECH_VOCAB, "通用", "")

    assert _build_hotwords("岗位X", "语言Y") == ""


def test_initial_prompt_uses_job_position_and_language():
    prompt = _build_initial_prompt("后端开发", "Python")

    assert "后端开发" in prompt
    assert "Python" in prompt
    assert len(prompt) <= 100


def test_initial_prompt_ignores_asr_language_codes():
    for code in ("auto", "zh", "zh-CN"):
        prompt = _build_initial_prompt("后端开发", code)
        assert f"技术栈是{code}" not in prompt
        assert "岗位是后端开发" in prompt

    assert "技术栈是Python" in _build_initial_prompt("后端开发", "Python")


def test_initial_prompt_tolerates_missing_position_and_language():
    prompt = _build_initial_prompt("", "")

    assert "技术面试语音" in prompt
    assert len(prompt) <= 100
