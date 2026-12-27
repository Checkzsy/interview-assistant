from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture
def setup_retriever(tmp_path, monkeypatch):
    from core import config as cfg_mod
    from services.kb import indexer, retriever

    kb_dir = tmp_path / "kb"
    kb_dir.mkdir()
    (kb_dir / "redis.md").write_text(
        "# Redis 持久化\n\n## RDB\n\nRDB 是 Redis 快照持久化方式。\n\n## AOF\n\nAOF 追加日志。",
        encoding="utf-8",
    )

    cfg = cfg_mod.get_config()
    monkeypatch.setattr(cfg, "kb_dir", str(kb_dir), raising=False)
    monkeypatch.setattr(cfg, "kb_db_path", str(tmp_path / "kb.sqlite"), raising=False)
    monkeypatch.setattr(cfg, "kb_enabled", True, raising=False)
    monkeypatch.setattr(cfg, "kb_min_score", 0.0, raising=False)
    monkeypatch.setattr(cfg, "kb_asr_min_query_chars", 6, raising=False)
    monkeypatch.setattr(
        cfg,
        "kb_trigger_modes",
        ["asr_realtime", "manual_text", "written_exam"],
        raising=False,
    )

    indexer.reset()
    indexer.reindex()
    retriever.reset()
    yield retriever
    indexer.reset()


def test_keyword_hit(setup_retriever):
    hits = setup_retriever.retrieve("RDB 快照", k=3, deadline_ms=500)
    assert hits, "应至少命中 1 条"
    assert any("RDB" in h.text for h in hits)
    assert all(h.section_path for h in hits)
    assert all(h.path == "redis.md" for h in hits)


def test_disabled_returns_empty(setup_retriever, monkeypatch):
    from core.config import get_config
    monkeypatch.setattr(get_config(), "kb_enabled", False, raising=False)
    assert setup_retriever.retrieve("RDB", k=3, deadline_ms=500) == []


def test_mode_not_in_trigger_modes_returns_empty(setup_retriever, monkeypatch):
    from core.config import get_config
    monkeypatch.setattr(get_config(), "kb_trigger_modes", ["manual_text"], raising=False)
    hits = setup_retriever.retrieve("RDB", k=3, deadline_ms=500, mode="asr_realtime")
    assert hits == []


def test_short_asr_query_early_return(setup_retriever):
    hits = setup_retriever.retrieve("嗯", k=3, deadline_ms=80, mode="asr_realtime")
    assert hits == []


def test_noisy_asr_query_normalized(setup_retriever, monkeypatch):
    """含大量 ASR 噪声词; 归一化后应至少剩 'RDB 快照持久化' 足够触发检索。"""
    from core.config import get_config
    # 让这条 query 归一化后有效字符 (RDB+快照持久化=8) 超过默认 min_chars
    monkeypatch.setattr(get_config(), "kb_asr_min_query_chars", 6, raising=False)
    hits = setup_retriever.retrieve(
        "呃 那个 RDB 快照持久化 呃", k=3, deadline_ms=500, mode="asr_realtime"
    )
    assert hits


def test_empty_query_returns_empty(setup_retriever):
    assert setup_retriever.retrieve("   ", k=3, deadline_ms=500) == []


def test_manual_text_ignores_asr_min_chars(setup_retriever, monkeypatch):
    """manual_text 模式不受 kb_asr_min_query_chars 限制。"""
    from core.config import get_config
    monkeypatch.setattr(get_config(), "kb_asr_min_query_chars", 100, raising=False)
    hits = setup_retriever.retrieve("RDB", k=3, deadline_ms=500, mode="manual_text")
    assert hits


def test_long_cjk_query_partial_match(setup_retriever):
    """长 CJK query 不应因为多了几个 bigram 失配就整段命中失败。

    回归用例: 2026-04-17 真实 smoke 中发现 "Redis 快照持久化方式" 比
    "Redis 快照持久化" 多 bigrams ['化方', '方式'] 而 chunk 没这两个词,
    AND 语义把整个 query 撞空。修复后改成 OR 让 bm25 去排序。
    """
    hits = setup_retriever.retrieve(
        "Redis 快照持久化方式是什么", k=3, deadline_ms=500, mode="manual_text"
    )
    assert hits, "长 CJK query 应允许部分 bigram 匹配, 否则真实问答永远 0 命中"
    assert any("RDB" in h.text or "快照" in h.text for h in hits)


def test_deadline_enforced(setup_retriever, monkeypatch):
    """人为让 fts_search sleep，验证 deadline 到期返回空。"""
    from services.kb import store as store_mod

    def slow(self, *args, **kwargs):
        time.sleep(0.3)
        return []

    monkeypatch.setattr(store_mod.KBStore, "fts_search", slow)
    t0 = time.monotonic()
    hits = setup_retriever.retrieve("RDB", k=3, deadline_ms=50)
    elapsed_ms = (time.monotonic() - t0) * 1000
    assert hits == []
    # 允许 watchdog 再等 50ms 让子线程退出 + 一点调度延迟
    assert elapsed_ms < 250, f"deadline 超时保护失效, 实际 {elapsed_ms:.0f}ms"


def test_deadline_interrupts_without_main_thread_close(setup_retriever, monkeypatch):
    from services.kb import retriever

    query_started = threading.Event()
    release_query = threading.Event()
    query_returning = threading.Event()
    worker_closed = threading.Event()
    interrupt_active = threading.Event()
    close_during_interrupt = threading.Event()
    close_threads = []
    interrupt_threads = []
    fts_calls = []

    class FakeConnection:
        def interrupt(self):
            interrupt_threads.append(threading.current_thread())
            interrupt_active.set()
            release_query.set()
            assert query_returning.wait(2)
            close_during_interrupt.wait(0.05)
            interrupt_active.clear()

        def close(self):
            close_threads.append(threading.current_thread())
            if interrupt_active.is_set():
                close_during_interrupt.set()
            worker_closed.set()

    connection = FakeConnection()

    class FakeStore:
        def open_connection(self):
            return connection

        def fts_search(self, query, limit, *, interrupt_connection):
            fts_calls.append((query, limit, interrupt_connection))
            query_started.set()
            assert release_query.wait(2)
            query_returning.set()
            return []

    monkeypatch.setattr(retriever, "_get_store", lambda: FakeStore())
    caller = threading.current_thread()
    try:
        result = retriever.retrieve("RDB", k=3, deadline_ms=100)
        assert query_started.is_set()
        assert result == []
        assert interrupt_threads == [caller]
        assert not close_during_interrupt.is_set()
    finally:
        release_query.set()
        assert worker_closed.wait(2)

    assert len(fts_calls) == 1
    assert len(close_threads) == 1
    assert close_threads[0] is not caller


def test_connection_opened_after_timeout_is_closed_without_search(setup_retriever, monkeypatch):
    from services.kb import retriever

    open_started = threading.Event()
    release_open = threading.Event()
    worker_closed = threading.Event()
    fts_calls = []
    close_threads = []
    caller = threading.current_thread()

    class FakeConnection:
        def interrupt(self):
            pytest.fail("unregistered connection must not be interrupted")

        def close(self):
            close_threads.append(threading.current_thread())
            worker_closed.set()

    connection = FakeConnection()

    class FakeStore:
        def open_connection(self):
            open_started.set()
            assert release_open.wait(2)
            return connection

        def fts_search(self, *args, **kwargs):
            fts_calls.append((args, kwargs))
            return []

    monkeypatch.setattr(retriever, "_get_store", lambda: FakeStore())
    try:
        result = retriever.retrieve("RDB", k=3, deadline_ms=100)
        assert open_started.is_set()
        assert result == []
        assert close_threads == []
    finally:
        release_open.set()
        assert worker_closed.wait(2)

    assert fts_calls == []
    assert len(close_threads) == 1
    assert close_threads[0] is not caller


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("memory 泄漏", "memory 泄漏"),
        ("um memory", "memory"),
        ("number", "number"),
        ("semaphore", "semaphore"),
        ("enum", "enum"),
        ("嗯 em uh um Redis", "Redis"),
        ("UM memory", "memory"),
        ("em_value um2", "em_value um2"),
        ("ｅｍ memory", "memory"),
        ("ｅｍ　memory 快照", "memory 快照"),
        ("em２", "em2"),
    ],
)
def test_normalize_query_preserves_english_words(query, expected):
    from services.kb.retriever import _normalize_query

    assert _normalize_query(query) == expected


@pytest.fixture
def retriever_store(tmp_path, monkeypatch):
    from core.config import get_config
    from services.kb import retriever
    from services.kb.store import KBStore

    store = KBStore(str(tmp_path / "kb.sqlite"))
    store.init_schema()
    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_enabled", True)
    monkeypatch.setattr(cfg, "kb_trigger_modes", ["manual_text"])
    monkeypatch.setattr(cfg, "kb_min_score", 0.0)
    monkeypatch.setattr(cfg, "kb_semantic_enabled", False)
    monkeypatch.setattr(retriever, "_get_store", lambda: store)
    yield retriever, store
    store.close()


def _add_doc(store, path, texts):
    from services.kb.types import Chunk

    doc_id = store.upsert_doc(path, 1.0, 1, "markdown", None)
    store.replace_chunks(
        doc_id,
        [Chunk(section_path="", text=text, ord=order) for order, text in enumerate(texts)],
    )


@pytest.mark.parametrize("word", ["memory", "number", "semaphore", "enum"])
def test_english_words_retrieve_from_real_store(retriever_store, word):
    retriever, store = retriever_store
    _add_doc(store, "english.md", [word])
    hits = retriever.retrieve(word, deadline_ms=500)
    assert [hit.text for hit in hits] == [word]
    assert hits[0].focus == word


def test_single_cjk_fts_prefix_expression():
    from services.kb.retriever import _build_fts_expr

    assert _build_fts_expr("快") == '"快"*'
    assert _build_fts_expr("快 RDB 快照 7") == '"快"* OR "RDB" OR "快照" OR "7"'
    assert _build_fts_expr('a"b') == '"a""b"'


def test_single_cjk_prefix_hits_real_store(retriever_store):
    retriever, store = retriever_store
    _add_doc(store, "snapshot.md", ["RDB 快照持久化"])
    _add_doc(store, "tail.md", ["愉快"])
    _add_doc(store, "other.md", ["AOF 追加日志"])
    hits = retriever.retrieve("快", deadline_ms=500)
    assert [hit.path for hit in hits] == ["snapshot.md"]
    assert [hit.path for hit in retriever.retrieve("快照", deadline_ms=500)] == ["snapshot.md"]
    assert [hit.path for hit in retriever.retrieve("AOF", deadline_ms=500)] == ["other.md"]


@pytest.mark.parametrize(
    ("body", "query"),
    [("Redis 快照", "Ｒｅｄｉｓ"), ("Ｒｅｄｉｓ 快照", "Redis")],
)
def test_fullwidth_queries_and_indexed_text(retriever_store, body, query):
    retriever, store = retriever_store
    _add_doc(store, "redis.md", [body])
    assert [hit.text for hit in retriever.retrieve(query, deadline_ms=500)] == [body]


def test_fts_equal_scores_have_deterministic_order(retriever_store):
    _, store = retriever_store
    _add_doc(store, "z.md", ["Redis", "Redis"])
    _add_doc(store, "a.md", ["Redis", "Redis"])
    doc_id = store.get_doc("a.md")["id"]
    with store.open_connection() as conn:
        conn.execute("UPDATE kb_chunk SET ord=1-ord WHERE doc_id=?", (doc_id,))
        conn.execute(
            "UPDATE kb_chunk SET section_path='first' WHERE doc_id=? AND ord=0",
            (doc_id,),
        )
    hits = store.fts_search('"Redis"', limit=3)
    assert [hit["path"] for hit in hits] == ["a.md", "a.md", "z.md"]
    assert hits[0]["section_path"] == "first"
    assert len({hit["score"] for hit in hits}) == 1


@pytest.fixture
def lexical_candidates(retriever_store, monkeypatch):
    retriever, store = retriever_store

    def configure(paths):
        rows = [
            {
                "path": path,
                "section_path": str(order),
                "text": "Redis",
                "score": -(100 - order),
            }
            for order, path in enumerate(paths)
        ]
        limits = []

        def search(query, limit, **kwargs):
            limits.append(limit)
            return rows[:limit]

        monkeypatch.setattr(store, "fts_search", search)
        return retriever, limits

    return configure


def test_diversity_keeps_two_per_doc_when_enough_docs(lexical_candidates):
    retriever, limits = lexical_candidates(["a.md"] * 6 + ["b.md"] * 2)
    hits = retriever.retrieve("Redis", k=4, deadline_ms=500)
    assert [hit.path for hit in hits] == ["a.md", "a.md", "b.md", "b.md"]
    assert [hit.score for hit in hits] == [100, 99, 94, 93]
    assert limits == [16]


def test_diversity_backfills_after_covering_other_doc(lexical_candidates):
    retriever, _ = lexical_candidates(["a.md"] * 6 + ["b.md"])
    hits = retriever.retrieve("Redis", k=4, deadline_ms=500)
    assert [hit.path for hit in hits] == ["a.md", "a.md", "b.md", "a.md"]
    assert [hit.section_path for hit in hits] == ["0", "1", "6", "2"]


def test_diversity_backfills_single_doc(lexical_candidates):
    retriever, _ = lexical_candidates(["a.md"] * 6)
    hits = retriever.retrieve("Redis", k=4, deadline_ms=500)
    assert [hit.section_path for hit in hits] == ["0", "1", "2", "3"]


@pytest.mark.parametrize(("count", "limit"), [(1, 12), (4, 16), (20, 40)])
def test_lexical_candidate_limit_is_bounded(lexical_candidates, count, limit):
    retriever, limits = lexical_candidates(["a.md"] * 6)
    hits = retriever.retrieve("Redis", k=count, deadline_ms=500)
    assert limits == [limit]
    assert len(hits) == min(count, 6)


def test_rrf_final_results_apply_diversity(retriever_store, monkeypatch):
    from core.config import get_config
    from services.kb.types import KBHit

    retriever, _ = retriever_store
    semantic_hits = [
        KBHit(path=path, section_path=str(order), text="Redis", score=0.9)
        for order, path in enumerate(["a.md"] * 6 + ["b.md"] * 2)
    ]
    monkeypatch.setattr(get_config(), "kb_semantic_enabled", True)
    monkeypatch.setattr(retriever, "_semantic_search", lambda query, count: semantic_hits)
    hits = retriever.retrieve("Redis", k=4, deadline_ms=500)
    assert [hit.path for hit in hits] == ["a.md", "a.md", "b.md", "b.md"]
    assert all(hit.score == 0.9 for hit in hits)


def test_rrf_overlapping_candidates_keep_cross_doc_coverage(lexical_candidates, monkeypatch):
    from core.config import get_config
    from services.kb.types import KBHit

    retriever, _ = lexical_candidates(["a.md"] * 6 + ["b.md"] * 2)
    semantic_hits = [
        KBHit(path=path, section_path=str(order), text="Redis", score=0.9)
        for order, path in enumerate(["a.md"] * 6 + ["b.md"] * 2)
    ]
    monkeypatch.setattr(get_config(), "kb_semantic_enabled", True)
    monkeypatch.setattr(retriever, "_semantic_search", lambda query, count: semantic_hits)
    hits = retriever.retrieve("Redis", k=4, deadline_ms=500)
    assert [hit.path for hit in hits] == ["a.md", "a.md", "b.md", "b.md"]
    assert len({(hit.path, hit.section_path) for hit in hits}) == 4


def test_semantic_hit_receives_normalized_focus(retriever_store, monkeypatch):
    from core.config import get_config
    from services.llm import streaming
    from services.kb.embeddings import OpenAICompatibleEmbedder

    retriever, store = retriever_store
    _add_doc(store, "memory.md", ["甲" * 700 + "memory" + "乙" * 94])
    chunk = store.get_chunk_rows(store.get_doc("memory.md")["id"])[0]
    store.save_embeddings({chunk["id"]: [1.0, 0.0]})
    monkeypatch.setattr(get_config(), "kb_semantic_model", "test-model")
    monkeypatch.setattr(streaming, "get_client_for_model", lambda model: object())
    monkeypatch.setattr(OpenAICompatibleEmbedder, "embed_texts", lambda self, texts: [[1.0, 0.0]])
    hits = retriever._semantic_search("um memory", 4)
    assert len(hits) == 1
    assert hits[0].focus == "memory"
    assert "memory" in hits[0].excerpt(300)


def test_absolute_min_score_keeps_existing_filter(retriever_store, monkeypatch):
    from core.config import get_config

    retriever, store = retriever_store
    _add_doc(store, "redis.md", ["Redis"])
    hits = retriever.retrieve("Redis", deadline_ms=500)
    assert hits
    monkeypatch.setattr(get_config(), "kb_min_score", hits[0].score * 2)
    assert retriever.retrieve("Redis", deadline_ms=500) == []


def test_excerpt_focus_finds_late_keyword():
    from services.kb.types import KBHit

    text = "甲" * 700 + "关键词" + "乙" * 97
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus="缺失 关键词")
    excerpt = hit.excerpt(300)
    assert "关键词" in excerpt
    assert excerpt.startswith("…" + "甲" * 75 + "关键词")
    assert excerpt.endswith("乙" * 97)


@pytest.mark.parametrize("focus", ["", "   ", "缺失"])
def test_excerpt_without_matching_focus_keeps_head(focus):
    from services.kb.types import KBHit

    text = "甲" * 700 + "关键词" + "乙" * 97
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus=focus)
    assert hit.excerpt(300) == "甲" * 300 + "…"


def test_excerpt_focus_matches_fullwidth_source_text():
    from services.kb.types import KBHit

    text = "甲" * 700 + "Ｒｅｄｉｓ 快照" + "乙" * 50
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus="Redis 快照")
    excerpt = hit.excerpt(300)
    assert "Ｒｅｄｉｓ 快照" in excerpt
    assert excerpt != "甲" * 300 + "…"


def test_excerpt_focus_maps_nfkc_offset_across_width_changes():
    from services.kb.types import KBHit

    # 40 个 `…` 在 NFKC 后会展开为 120 个 `.`，直接用归一化下标会越过 `Ｒｅｄｉｓ`
    text = "…" * 40 + "Ｒｅｄｉｓ" + "A" * 200
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus="Redis")
    excerpt = hit.excerpt(60)
    assert "Ｒｅｄｉｓ" in excerpt


def test_excerpt_focus_uses_earliest_occurrence_and_marks_both_sides():
    from services.kb.types import KBHit

    text = "甲" * 100 + "first" + "乙" * 500 + "later" + "丙" * 100
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus="later first")
    excerpt = hit.excerpt(100)
    assert excerpt == "…" + "甲" * 25 + "first" + "乙" * 70 + "…"


@pytest.mark.parametrize("focus", ["", "关键词"])
def test_short_excerpt_has_no_ellipsis(focus):
    from services.kb.types import KBHit

    hit = KBHit(path="a.md", section_path="", text="短文关键词", score=1.0, focus=focus)
    assert hit.excerpt(300) == "短文关键词"


def test_semantic_hits_respect_min_score(setup_retriever, monkeypatch):
    from core.config import get_config
    from services.kb import retriever as retriever_mod
    from services.kb.types import KBHit

    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_semantic_enabled", True, raising=False)
    monkeypatch.setattr(cfg, "kb_min_score", 0.5, raising=False)
    monkeypatch.setattr(
        retriever_mod,
        "_semantic_search",
        lambda q, k: [
            KBHit(path="sem.md", section_path="", text="RDB", score=0.4)
        ],
    )

    hits = setup_retriever.retrieve("RDB 快照", k=3, deadline_ms=500)
    assert all(h.path != "sem.md" for h in hits)


def test_semantic_budget_times_out(setup_retriever, monkeypatch):
    from core.config import get_config
    from services.kb import retriever as retriever_mod
    from services.kb.types import KBHit

    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_semantic_enabled", True, raising=False)
    monkeypatch.setattr(cfg, "kb_semantic_deadline_ms", 10, raising=False)

    def slow(q, k):
        time.sleep(0.5)
        return [KBHit(path="sem.md", section_path="", text="RDB", score=0.9)]

    monkeypatch.setattr(retriever_mod, "_semantic_search", slow)

    started = time.monotonic()
    hits = setup_retriever.retrieve("RDB 快照", k=3, deadline_ms=500)
    elapsed = time.monotonic() - started
    assert elapsed < 0.3
    assert all(h.path != "sem.md" for h in hits)


def test_rrf_keeps_distinct_chunks_in_same_section():
    from services.kb import retriever as retriever_mod
    from services.kb.types import KBHit

    first = KBHit(path="a.md", section_path="s", text="第一块", score=0.9)
    second = KBHit(path="a.md", section_path="s", text="第二块", score=0.8)
    fused = retriever_mod._rrf_fuse([[first], [second]], k=2)
    assert {hit.text for hit in fused} == {"第一块", "第二块"}


def test_min_score_precedence_filters_before_lexical_topk(retriever_store, monkeypatch):
    from core.config import get_config

    retriever, store = retriever_store
    cfg = get_config()
    rows = [
        {
            "path": "low.md",
            "section_path": "",
            "text": "Redis",
            "score": -0.4,
            "page": None,
            "origin": "text",
        },
        {
            "path": "high.md",
            "section_path": "",
            "text": "Redis",
            "score": -0.8,
            "page": None,
            "origin": "text",
        },
    ]
    monkeypatch.setattr(store, "fts_search", lambda query, limit, **kwargs: rows)

    monkeypatch.setattr(cfg, "kb_min_score", 0.0)
    assert retriever.retrieve("Redis", k=1, deadline_ms=500)[0].path == "low.md"

    monkeypatch.setattr(cfg, "kb_min_score", 0.5)
    hits = retriever.retrieve("Redis", k=1, deadline_ms=500)
    assert [(hit.path, hit.score) for hit in hits] == [("high.md", 0.8)]

    # 请求阈值不能放宽配置地板：max(0.5, 0.1) 仍为 0.5。
    hits = retriever.retrieve("Redis", k=1, deadline_ms=500, min_score=0.1)
    assert [hit.path for hit in hits] == ["high.md"]

    # 请求阈值提高配置地板；等于阈值保留，略高则过滤。
    hits = retriever.retrieve("Redis", k=1, deadline_ms=500, min_score=0.8)
    assert [hit.path for hit in hits] == ["high.md"]
    assert retriever.retrieve("Redis", k=1, deadline_ms=500, min_score=0.81) == []


def test_request_min_score_filters_channels_before_fusion(retriever_store, monkeypatch):
    from core.config import get_config
    from services.kb.types import KBHit

    retriever, store = retriever_store
    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_semantic_enabled", True)
    rows = [
        {
            "path": "z-lex.md",
            "section_path": "",
            "text": "Redis",
            "score": -0.6,
            "page": None,
            "origin": "text",
        }
    ]
    monkeypatch.setattr(store, "fts_search", lambda query, limit, **kwargs: rows)
    monkeypatch.setattr(
        retriever,
        "_semantic_search",
        lambda query, k: [KBHit(path="a-sem.md", section_path="", text="Redis", score=0.2)],
    )

    hits = retriever.retrieve("Redis", k=1, deadline_ms=500, min_score=0.5)
    assert [(hit.path, hit.score) for hit in hits] == [("z-lex.md", 0.6)]


def test_rrf_overlap_preserves_lexical_score():
    from services.kb import retriever as retriever_mod
    from services.kb.types import KBHit

    lexical = KBHit(path="b.md", section_path="s", text="Redis", score=2.0)
    semantic = [
        KBHit(path="a.md", section_path="s", text="RDB", score=0.2),
        KBHit(path="b.md", section_path="s", text="Redis", score=0.1),
    ]
    fused = retriever_mod._rrf_fuse([[lexical], semantic], k=2)
    by_path = {hit.path: hit for hit in fused}
    assert by_path["b.md"].score == 2.0
    assert by_path["a.md"].score == 0.2


def test_rrf_equal_scores_have_deterministic_order():
    from services.kb import retriever as retriever_mod
    from services.kb.types import KBHit

    a = KBHit(path="a.md", section_path="s", text="1", score=1.0)
    b = KBHit(path="b.md", section_path="s", text="2", score=1.0)
    assert [hit.path for hit in retriever_mod._rrf_fuse([[a], [b]], k=2)] == ["a.md", "b.md"]
    assert [hit.path for hit in retriever_mod._rrf_fuse([[b], [a]], k=2)] == ["a.md", "b.md"]


def test_recent_hits_distinguish_empty_timeout_and_error(setup_retriever, monkeypatch):
    from services.kb import recent_hits, store as store_mod

    reset = recent_hits.reset_global_recent_hits

    reset()
    assert setup_retriever.retrieve("zzzznotfound", k=3, deadline_ms=500) == []
    item = recent_hits.global_recent_hits().list(limit=1)[0]
    assert item["timed_out"] is False
    assert item["error"] is None

    reset()

    def slow(self, *args, **kwargs):
        time.sleep(0.15)
        return []

    monkeypatch.setattr(store_mod.KBStore, "fts_search", slow)
    assert setup_retriever.retrieve("Redis", k=3, deadline_ms=20) == []
    item = recent_hits.global_recent_hits().list(limit=1)[0]
    assert item["timed_out"] is True
    assert item["error"] is None

    reset()

    def boom(self, *args, **kwargs):
        raise RuntimeError("fts exploded")

    monkeypatch.setattr(store_mod.KBStore, "fts_search", boom)
    assert setup_retriever.retrieve("Redis", k=3, deadline_ms=500) == []
    item = recent_hits.global_recent_hits().list(limit=1)[0]
    assert item["timed_out"] is False
    assert "fts exploded" in item["error"]


def test_semantic_slots_skip_when_busy(monkeypatch):
    import threading

    from services.kb import retriever as retriever_mod

    release = threading.Event()
    monkeypatch.setattr(
        retriever_mod, "_SEMANTIC_SLOTS", threading.BoundedSemaphore(1)
    )
    monkeypatch.setattr(
        retriever_mod, "_semantic_search", lambda q, k: release.wait(1.0) or []
    )

    assert retriever_mod._semantic_search_bounded("Redis", 1, 10) == []
    started = time.monotonic()
    assert retriever_mod._semantic_search_bounded("Redis", 1, 10) == []
    assert time.monotonic() - started < 0.05
    release.set()


def test_deadline_covers_slow_store_init(setup_retriever, monkeypatch):
    """首次检索的 store 初始化/旧库迁移也必须受 deadline 约束，不能同步阻塞。"""
    from services.kb import retriever as retriever_mod

    def slow_get_store():
        time.sleep(0.4)
        raise RuntimeError("store init must not run on the caller thread")

    monkeypatch.setattr(retriever_mod, "_get_store", slow_get_store)
    t0 = time.monotonic()
    hits = setup_retriever.retrieve("RDB", k=3, deadline_ms=50)
    elapsed_ms = (time.monotonic() - t0) * 1000
    assert hits == []
    assert elapsed_ms < 250, f"store 初始化阻塞了检索, 实际 {elapsed_ms:.0f}ms"


def test_excerpt_does_not_split_combining_cluster():
    import unicodedata

    from services.kb.types import KBHit

    text = "é" * 400 + "needle"
    hit = KBHit(path="a.md", section_path="", text=text, score=1.0, focus="needle")
    for limit in range(30, 60):
        body = hit.excerpt(limit).lstrip("…")
        assert not unicodedata.combining(body[0]), f"limit={limit} 起点是孤立组合符"
