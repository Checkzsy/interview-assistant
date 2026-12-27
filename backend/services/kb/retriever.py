"""KB 检索：FTS5 + 双预算 + 碎句 early-return + 子线程 watchdog。

`retrieve(...)` 是**同步**函数；调用方（pipeline/HTTP）需要 `await run_in_threadpool(retrieve, ...)`。
deadline_ms 作为**硬上限**：超时时用 `sqlite3.Connection.interrupt()` 打断查询，返回空。
"""
from __future__ import annotations

import re
import threading
import time
from typing import Optional

from core.config import get_config
from core.logger import get_logger

from ._tokenize import _is_cjk, _normalize_nfkc, cjk_bigram_query_tokens
from .indexer import _get_store
from .types import KBHit

_log = get_logger(__name__)

_CJK_NOISE_WORDS = (
    "嗯", "呃", "那个", "然后", "就是", "啊", "吧", "呢", "的话",
)
_ENGLISH_NOISE_WORDS = ("em", "uh", "um")
_MAX_QUERY_CHARS = 128
_MAX_CHUNKS_PER_DOC = 2
_SEMANTIC_SLOTS = threading.BoundedSemaphore(2)


def reset() -> None:
    """测试辅助。retriever 目前无自己单例。"""
    return


def _semantic_search(query: str, k: int) -> list[KBHit]:
    """可选语义检索。使用 OpenAI-compatible Embedding + 本地向量余弦检索。

    失败或未配置时返回空列表，调用方会降级到纯 BM25，不影响主流程。
    """
    cfg = get_config()
    model = str(getattr(cfg, "kb_semantic_model", "") or "").strip()
    if not model:
        return []

    try:
        from services.llm.streaming import get_client_for_model
        from services.kb.embeddings import OpenAICompatibleEmbedder

        client = get_client_for_model(cfg.get_review_model())
        embedder = OpenAICompatibleEmbedder(client=client, model=model)
        vectors = embedder.embed_texts([query])
        if not vectors:
            return []
        store = _get_store()
        rows = store.semantic_search_by_vector(vectors[0], limit=k)
        hits: list[KBHit] = []
        focus = _focus_terms(query)
        for r in rows:
            hits.append(
                KBHit(
                    path=r["path"],
                    section_path=r.get("section_path") or "",
                    text=r["text"],
                    score=float(r.get("score") or 0.0),
                    page=r.get("page"),
                    origin=r.get("origin") or "text",
                    focus=focus,
                )
            )
        return hits
    except Exception as exc:  # pragma: no cover - defensive degradation
        _log.warning("kb semantic search unavailable q=%r: %s", query, exc)
        return []


def _semantic_search_bounded(query: str, k: int, deadline_ms: int) -> list[KBHit]:
    """在 deadline 内跑语义检索；超时丢弃该通道，不阻塞词法结果。

    端点挂死时预算只能让调用方脱身，线程会继续跑；用两个槽位限制这类遗留线程，
    槽位满时直接跳过语义通道。
    """
    slots = _SEMANTIC_SLOTS
    if not slots.acquire(blocking=False):
        _log.info("kb semantic skipped: all slots busy q=%r", query)
        return []
    result: list[KBHit] = []
    done = threading.Event()

    def _runner() -> None:
        try:
            result.extend(_semantic_search(query, k))
        except Exception as exc:  # pragma: no cover - defensive degradation
            _log.warning("kb semantic search failed q=%r: %s", query, exc)
        finally:
            done.set()
            slots.release()

    thread = threading.Thread(target=_runner, name="kb-semantic", daemon=True)
    thread.start()
    if not done.wait(max(0.0, deadline_ms / 1000.0)):
        _log.info("kb semantic timeout q=%r deadline=%dms", query, deadline_ms)
        return []
    return result


def _rrf_fuse(lists: list[list[KBHit]], k: int, constant: int = 60) -> list[KBHit]:
    """Reciprocal Rank Fusion：按文档在每路结果中的排名打分后合并去重。"""
    scores: dict[tuple[str, str, str], float] = {}
    by_key: dict[tuple[str, str, str], KBHit] = {}
    for hits in lists:
        for rank, hit in enumerate(hits):
            key = (hit.path, hit.section_path, hit.text)
            # lists[0] 是词法通道：重叠候选中保留先出现的 KBHit，避免语义分数覆盖 BM25 分数。
            by_key.setdefault(key, hit)
            scores[key] = scores.get(key, 0.0) + 1.0 / (constant + rank + 1)
    # 同分时按候选键排序，避免依赖输入列表/数据库扫描顺序。
    ordered = sorted(by_key.items(), key=lambda item: (-scores[item[0]], item[0]))
    return [by_key[key] for key, _ in ordered[:k]]


def _normalize_query(query: str) -> str:
    """清理 ASR 噪声，截断超长查询。"""
    q = _normalize_nfkc(query or "").strip()
    if not q:
        return ""
    for w in _CJK_NOISE_WORDS:
        q = q.replace(w, " ")
    for w in _ENGLISH_NOISE_WORDS:
        q = re.sub(
            rf"(?<![A-Za-z0-9_]){re.escape(w)}(?![A-Za-z0-9_])",
            " ",
            q,
            flags=re.IGNORECASE | re.ASCII,
        )
    q = re.sub(r"\s+", " ", q).strip()
    if len(q) > _MAX_QUERY_CHARS:
        q = q[:_MAX_QUERY_CHARS]
    return q


def _focus_terms(query: str) -> str:
    """把查询拆成可在原文中直接定位的词（CJK bigram + 非 CJK 词）。"""
    q = _normalize_query(query)
    return " ".join(cjk_bigram_query_tokens(q)) or q


def _should_early_return_asr(q: str, min_chars: int) -> bool:
    """ASR 模式：去掉空白和标点后有效字符不足就直接丢。"""
    sig = re.sub(r"[\s\W_]+", "", q, flags=re.UNICODE)
    return len(sig) < max(1, min_chars)


def _build_fts_expr(q: str) -> str:
    """query → FTS5 MATCH: CJK 走 bigram, 非 CJK 按空白切词, token 之间用 ``OR`` 连接。

    用 ``OR`` 而不是隐式 ``AND`` 是因为长 CJK query 的 bigram 数量很容易超过任何
    单个 chunk 同时包含的数量(例如 "持久化方式" 拆出 4 个 bigram, 文档里只有 3 个)
    AND 会导致整段 query 一个结果都查不到; OR 让 bm25 自动按命中数 + 词频排序,
    top_k 截断后效果更稳定。

    用 ``"..."`` 包住每个 token 避免 ``-`` / ``OR`` / ``NEAR`` 被当成运算符。
    单个 CJK 字无法命中 bigram 索引，改用 FTS5 前缀查询 ``"字"*``；这只是前缀召回，
    只能覆盖以该字开头的词，不是全文单字扫描。
    """
    toks = cjk_bigram_query_tokens(q)
    if not toks:
        return ""
    safe: list[str] = []
    for t in toks:
        s = t.replace('"', '""').strip()
        if not s:
            continue
        # FTS5 不允许把纯标点/数字当成 phrase 主体, 但 unicode61 会把非字母数字当分隔符,
        # 这里再过一遍去除只剩标点的 token。
        if not any(ch.isalnum() or _is_cjk(ch) for ch in s):
            continue
        if len(s) == 1 and _is_cjk(s):
            safe.append(f'"{s}"*')
        else:
            safe.append(f'"{s}"')
    return " OR ".join(safe)


def _diversify_by_doc(hits: list[KBHit], k: int) -> list[KBHit]:
    """按分数顺序优先选每文档前 ``_MAX_CHUNKS_PER_DOC`` 块，不足 k 时再按原序补齐。"""
    selected: list[KBHit] = []
    remaining: list[KBHit] = []
    per_doc: dict[str, int] = {}
    for hit in hits:
        if per_doc.get(hit.path, 0) >= _MAX_CHUNKS_PER_DOC:
            remaining.append(hit)
            continue
        selected.append(hit)
        per_doc[hit.path] = per_doc.get(hit.path, 0) + 1
    return (selected + remaining)[:k]


def retrieve(
    query: str,
    k: int = 4,
    deadline_ms: int = 150,
    *,
    mode: str = "manual_text",
    force: bool = False,
    min_score: Optional[float] = None,
) -> list[KBHit]:
    """同步 FTS5 检索；deadline 到期立刻中断返回空。

    ``force=True`` 时跳过 ``kb_enabled`` / ``kb_trigger_modes`` 这两道开关;
    专给手动测试面板 (`/api/kb/search`) 用 —— 用户既然在 Drawer 里点了搜索,
    就不该被「主流程总开关」拦住。pipeline 默认 ``force=False``,行为不变。

    ``kb_min_score`` 是配置级绝对分数阈值，请求级 ``min_score`` 只能收紧不能放宽：
    有效阈值为两者最大值，并在词法/语义各自通道进入 RRF 融合与最终 top-k 前过滤。
    阈值为 0 表示不额外过滤；语料变化后需要重新标定。
    """
    cfg = get_config()
    config_min_score = max(0.0, float(getattr(cfg, "kb_min_score", 0.0) or 0.0))
    request_min_score = max(0.0, float(min_score)) if min_score is not None else 0.0
    effective_min_score = max(config_min_score, request_min_score)
    if not force:
        if not getattr(cfg, "kb_enabled", False):
            return []
        if mode not in getattr(cfg, "kb_trigger_modes", []):
            return []

    q = _normalize_query(query)
    if not q:
        return []
    if mode == "asr_realtime" and _should_early_return_asr(
        q, int(getattr(cfg, "kb_asr_min_query_chars", 6))
    ):
        return []

    fts_expr = _build_fts_expr(q)
    if not fts_expr:
        return []

    hit_rows: list[dict] = []
    error: dict = {}
    done = threading.Event()
    lock = threading.Lock()
    abandoned = False
    conns: list = []
    candidate_limit = min(40, max(k * 4, 12))

    def _runner() -> None:
        # store 初始化（含旧库 tokenizer 迁移）放在看门狗线程里，首次检索不会被
        # 整库重写拖过 deadline；迁移本身继续在后台完成。
        conn = None
        try:
            store = _get_store()
            conn = store.open_connection()
            with lock:
                if abandoned:
                    return
                conns.append(conn)
            rows = store.fts_search(
                fts_expr, limit=candidate_limit, interrupt_connection=conn
            )
            hit_rows.extend(rows)
        except Exception as e:
            with lock:
                error["e"] = str(e)
        finally:
            with lock:
                if conn is not None:
                    if conn in conns:
                        conns.remove(conn)
                    try:
                        conn.close()
                    except Exception:
                        pass
            done.set()

    t = threading.Thread(target=_runner, name="kb-fts", daemon=True)
    t.start()
    t0 = time.monotonic()
    timed_out = not done.wait(max(0.0, deadline_ms / 1000.0))
    if timed_out:
        with lock:
            abandoned = True
            for conn in conns:
                try:
                    conn.interrupt()
                except Exception:
                    pass
    with lock:
        error_message = error.get("e", "")
    elapsed_ms = int((time.monotonic() - t0) * 1000)

    if error_message:
        _log.warning("kb retrieve error q=%r: %s", q, error_message)

    hits: list[KBHit] = []

    if not timed_out and hit_rows:
        focus = _focus_terms(q)
        for r in hit_rows:
            raw_score = float(r.get("score") or 0.0)
            # SQLite FTS5 bm25() 返回非正数，越负越相关；翻正后越大越相关。
            pos = -raw_score if raw_score < 0 else raw_score
            if effective_min_score > 0 and pos < effective_min_score:
                continue
            hits.append(
                KBHit(
                    path=r["path"],
                    section_path=r.get("section_path") or "",
                    text=r["text"],
                    score=pos,
                    page=r.get("page"),
                    origin=r.get("origin") or "text",
                    focus=focus,
                )
            )
        hits = _diversify_by_doc(hits, k)

    semantic_enabled = bool(getattr(cfg, "kb_semantic_enabled", False))
    if semantic_enabled:
        try:
            semantic_deadline_ms = int(
                getattr(cfg, "kb_semantic_deadline_ms", 200) or 200
            )
            semantic_hits = _semantic_search_bounded(
                q,
                int(getattr(cfg, "kb_semantic_top_k", 4) or 4),
                semantic_deadline_ms,
            )
            if effective_min_score > 0:
                semantic_hits = [
                    h for h in semantic_hits if h.score >= effective_min_score
                ]
            if semantic_hits:
                hits = _rrf_fuse([hits, semantic_hits], len(hits) + len(semantic_hits))
        except Exception as exc:  # pragma: no cover - defensive degradation
            _log.warning("kb semantic search degraded q=%r: %s", q, exc)
    hits = _diversify_by_doc(hits, k)

    if timed_out:
        _log.info(
            "kb retrieve timeout q=%r mode=%s deadline=%dms elapsed=%dms",
            q, mode, deadline_ms, elapsed_ms,
        )
    else:
        _log.info(
            "kb retrieve q=%r mode=%s hits=%d latency=%dms",
            q, mode, len(hits), elapsed_ms,
        )

    try:
        from .recent_hits import global_recent_hits

        global_recent_hits().push(
            {
                "ts": time.time(),
                "query": q,
                "mode": mode,
                "hit_count": len(hits),
                "latency_ms": elapsed_ms,
                "timed_out": timed_out,
                "error": error_message or None,
                "top_section_paths": [h.section_path for h in hits[:3]],
            }
        )
    except Exception:  # pragma: no cover
        pass

    return hits


__all__ = ["retrieve", "reset"]
