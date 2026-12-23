"""索引调度器：扫 kb_dir → dispatch loader → chunker → store。"""
from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Optional

from core.config import get_config
from core.logger import get_logger
from services.storage.paths import data_dir

from . import loaders as _loaders  # noqa: F401  触发 register 副作用
from .chunker import chunk_doc
from .store import KBStore

_log = get_logger(__name__)

_store: Optional[KBStore] = None
_lock = threading.RLock()

_FAILED_DOC_EXTENSIONS = {".doc"}
_DOC_FAIL_MSG = "不支持 .doc，请在 Word 里另存为 .docx 后再上传"


def resolve_path(path_str: str) -> Path:
    """相对路径解析到数据目录（IA_DATA_DIR）; 绝对路径原样返回。

    配置里的 data/kb、data/kb.sqlite 一直写作相对 backend/ 的路径，这里把开头的
    data 段映射到 data_dir()，老配置不用迁移。若按 backend/ 解析，打包后知识库会
    落在安装目录里，而 NSIS 升级会整目录删除 $INSTDIR，用户的文档和索引随之丢失。
    """
    p = Path(path_str)
    if p.is_absolute():
        return p
    parts = p.parts
    if parts and parts[0] == "data":
        return Path(data_dir()).joinpath(*parts[1:])
    return Path(data_dir()) / p


def _resolved_db_path() -> str:
    return str(resolve_path(get_config().kb_db_path))


def _get_store() -> KBStore:
    global _store
    with _lock:
        db_path = _resolved_db_path()
        if _store is None or _store.db_path != db_path:
            # 先完成 init_schema 再写入单例：初始化若因 database is locked 抛错，
            # 不能让半初始化的 store 留在缓存里，否则后续调用永远不再迁移。
            candidate = KBStore(db_path)
            candidate.init_schema()
            _store = candidate
        return _store


def reset() -> None:
    """测试辅助：丢弃单例，下次 _get_store() 会按当前 config 重建。"""
    global _store
    with _lock:
        _store = None


def list_docs(limit: Optional[int] = None) -> list[dict[str, Any]]:
    return _get_store().list_docs(limit=limit)


def stats() -> dict[str, Any]:
    return _get_store().stats()


def _reindex_path(
    path: Path, rel: str, store: KBStore, cfg: Any, *, force: bool = False
) -> bool:
    ext = path.suffix.lower()
    if ext in _FAILED_DOC_EXTENSIONS:
        try:
            stat = path.stat()
            store.upsert_doc(rel, stat.st_mtime, stat.st_size, "unsupported", None)
            store.set_status(rel, "failed", _DOC_FAIL_MSG)
        except Exception as e:  # pragma: no cover
            _log.warning("kb indexer 记录 .doc 失败 %s: %s", rel, e)
        return False

    allowed = {ext.lower() for ext in cfg.kb_file_extensions}
    if ext not in allowed:
        return False

    loader = _loaders.dispatch_loader(path)
    if loader is None:
        return False

    try:
        stat = path.stat()
    except OSError as e:
        _log.warning("kb indexer stat 失败 %s: %s", rel, e)
        return False

    existing = store.get_doc(rel)
    if (
        not force
        and existing
        and existing["mtime"] == stat.st_mtime
        and existing["size"] == stat.st_size
        and existing["status"] == "ok"
    ):
        return False

    try:
        raw = loader.load(path, rel_path=rel)
        doc_id = store.upsert_doc(
            path=rel,
            mtime=stat.st_mtime,
            size=stat.st_size,
            loader=getattr(loader, "name", "unknown"),
            title=raw.title,
        )
        chunks = chunk_doc(raw, max_chars=cfg.kb_chunk_max_chars)
        store.replace_chunks(doc_id, chunks)
        if str(getattr(cfg, "kb_semantic_model", "") or "").strip():
            chunk_rows = store.get_chunk_rows(doc_id)
            embed_doc_chunks(doc_id, [int(r["id"]) for r in chunk_rows])
        return True
    except Exception as e:
        _log.warning("kb indexer 加载 %s 失败：%s", rel, e)
        try:
            store.upsert_doc(
                rel,
                stat.st_mtime,
                stat.st_size,
                getattr(loader, "name", "unknown"),
                None,
            )
            store.set_status(rel, "failed", str(e)[:500])
        except Exception as inner:  # pragma: no cover
            _log.warning("kb indexer 记录失败状态时再次失败 %s: %s", rel, inner)
        return False


def reindex(force: bool = False) -> dict[str, Any]:
    cfg = get_config()
    kb_dir = resolve_path(cfg.kb_dir)
    kb_dir.mkdir(parents=True, exist_ok=True)
    store = _get_store()
    reindexed = 0
    on_disk: set[str] = set()

    for path in sorted(kb_dir.rglob("*")):
        if not path.is_file():
            continue
        try:
            rel = str(path.relative_to(kb_dir)).replace(os.sep, "/")
        except ValueError:
            continue
        on_disk.add(rel)
        if _reindex_path(path, rel, store, cfg, force=force):
            reindexed += 1

    for row in store.list_docs():
        if row["path"] not in on_disk:
            store.delete_doc(row["path"])

    info = store.stats()
    info["reindexed_files"] = reindexed
    return info


def embed_doc_chunks(doc_id: int, chunk_ids: list[int]) -> None:
    """为指定 doc 的 chunks 生成并写入向量；不可用时静默降级。"""
    cfg = get_config()
    model = str(getattr(cfg, "kb_semantic_model", "") or "").strip()
    if not model or not chunk_ids:
        return

    store = _get_store()
    try:
        rows = store.load_chunk_texts(chunk_ids)
        if not rows:
            return
        from services.llm.streaming import get_client_for_model
        from services.kb.embeddings import OpenAICompatibleEmbedder

        embedder = OpenAICompatibleEmbedder(
            client=get_client_for_model(cfg.get_review_model()),
            model=model,
        )
        texts = [row["text"] for row in rows]
        vectors = embedder.embed_texts(texts)
        store.save_embeddings(
            {int(row["id"]): vector for row, vector in zip(rows, vectors)}
        )
    except Exception as exc:  # pragma: no cover - semantic index is optional
        _log.warning("kb indexer embedding skipped doc_id=%s: %s", doc_id, exc)


def get_doc_preview(rel_path: str, max_chars: int = 600, max_chunks: int = 3) -> dict[str, Any]:
    """文档预览：前 max_chunks 个 chunk 拼接，截断到 max_chars。"""
    store = _get_store()
    doc = store.get_doc(rel_path)
    if doc is None:
        return {"path": rel_path, "found": False}
    chunks = store.get_doc_chunks(rel_path, limit=max_chunks)
    parts: list[str] = []
    total = 0
    for c in chunks:
        text = (c.get("text") or "").strip()
        if not text:
            continue
        if total >= max_chars:
            break
        remaining = max_chars - total
        if len(text) > remaining:
            text = text[:remaining] + "…"
        parts.append(text)
        total += len(text)
    return {
        "path": rel_path,
        "title": doc.get("title"),
        "found": True,
        "chunk_count": doc.get("chunk_count", 0),
        "preview": "\n\n".join(parts),
    }


def get_doc_full_text(rel_path: str) -> dict[str, Any]:
    """文档全文：按 chunk 顺序拼接全部文本。"""
    store = _get_store()
    doc = store.get_doc(rel_path)
    if doc is None:
        return {"path": rel_path, "found": False}
    chunks = store.get_doc_chunks(rel_path, limit=9999)
    parts: list[str] = []
    for c in chunks:
        text = (c.get("text") or "").strip()
        if text:
            parts.append(text)
    return {
        "path": rel_path,
        "title": doc.get("title"),
        "found": True,
        "chunk_count": doc.get("chunk_count", 0),
        "full_text": "\n\n".join(parts),
    }


def reindex_file(rel_path: str) -> dict[str, Any]:
    """按相对路径重建单文件索引；文件不存在时删除记录。"""
    cfg = get_config()
    kb_dir = resolve_path(cfg.kb_dir)
    path = kb_dir / rel_path
    store = _get_store()
    if not path.exists():
        store.delete_doc(rel_path)
        return store.stats()

    rel = str(path.relative_to(kb_dir)).replace(os.sep, "/")
    _reindex_path(path, rel, store, cfg, force=True)
    return store.stats()


def remove_file(rel_path: str) -> None:
    """删除索引 + 磁盘文件。失败不抛。"""
    store = _get_store()
    store.delete_doc(rel_path)
    full = resolve_path(get_config().kb_dir) / rel_path
    try:
        if full.exists():
            full.unlink()
    except Exception as e:  # pragma: no cover
        _log.warning("kb indexer remove_file 删除磁盘文件失败 %s: %s", rel_path, e)


__all__ = [
    "reset",
    "list_docs",
    "stats",
    "reindex",
    "reindex_file",
    "remove_file",
    "resolve_path",
    "get_doc_preview",
    "get_doc_full_text",
]
