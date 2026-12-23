from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.fixture
def setup_kb(tmp_path, monkeypatch):
    kb_dir = tmp_path / "kb"
    kb_dir.mkdir()
    db = tmp_path / "kb.sqlite"

    from core import config as cfg_mod
    cfg = cfg_mod.get_config()
    monkeypatch.setattr(cfg, "kb_dir", str(kb_dir), raising=False)
    monkeypatch.setattr(cfg, "kb_db_path", str(db), raising=False)
    monkeypatch.setattr(cfg, "kb_cache_dir", str(tmp_path / "kb_cache"), raising=False)

    from services.kb import indexer
    indexer.reset()
    yield indexer, kb_dir, db
    indexer.reset()


def test_reindex_creates_schema_and_indexes_md(setup_kb):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "redis.md").write_text("# Redis\n\nRedis hits", encoding="utf-8")
    info = indexer.reindex()
    assert info["total_docs"] == 1
    assert info["total_chunks"] >= 1
    assert info["reindexed_files"] == 1


def test_reindex_skips_unchanged_file(setup_kb):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\ntext", encoding="utf-8")
    indexer.reindex()
    info2 = indexer.reindex()
    assert info2["reindexed_files"] == 0
    assert info2["total_docs"] == 1


def test_reindex_reruns_on_mtime_change(setup_kb):
    indexer, kb_dir, _ = setup_kb
    f = kb_dir / "a.md"
    f.write_text("# A\n\nfirst", encoding="utf-8")
    indexer.reindex()
    # 改内容 + 改 mtime
    f.write_text("# A\n\nsecond version", encoding="utf-8")
    os.utime(f, (f.stat().st_atime, f.stat().st_mtime + 10))
    info = indexer.reindex()
    assert info["reindexed_files"] == 1


def test_reindex_file_only_processes_requested_path(setup_kb):
    indexer, kb_dir, _ = setup_kb
    requested = kb_dir / "a.md"
    retained = kb_dir / "b.md"
    requested.write_text("# A\n\nfirst", encoding="utf-8")
    retained.write_text("# B\n\nretained", encoding="utf-8")
    indexer.reindex()

    retained.unlink()
    (kb_dir / "unindexed.md").write_text("# New\n\nnot requested", encoding="utf-8")
    requested.write_text("# A\n\nupdated", encoding="utf-8")
    os.utime(requested, (requested.stat().st_atime, requested.stat().st_mtime + 10))

    indexer.reindex_file("a.md")

    docs = {doc["path"]: doc for doc in indexer.list_docs()}
    assert set(docs) == {"a.md", "b.md"}
    assert indexer.get_doc_full_text("a.md")["full_text"] == "updated"


def test_reindex_marks_doc_as_failed_on_broken_loader(setup_kb, monkeypatch):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nt", encoding="utf-8")

    from services.kb.loaders import markdown as md_mod

    def boom(self, file_path, *, rel_path):
        raise RuntimeError("boom")

    monkeypatch.setattr(md_mod.MarkdownLoader, "load", boom)
    indexer.reindex()
    docs = indexer.list_docs()
    assert len(docs) == 1
    assert docs[0]["status"] == "failed"
    assert "boom" in (docs[0]["error"] or "")


def test_doc_file_rejected_with_clear_message(setup_kb):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "legacy.doc").write_bytes(b"fake")
    indexer.reindex()
    docs = {d["path"]: d for d in indexer.list_docs()}
    assert "legacy.doc" in docs
    assert docs["legacy.doc"]["status"] == "failed"
    assert ".docx" in (docs["legacy.doc"]["error"] or "")


def test_remove_file_drops_doc(setup_kb):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nt", encoding="utf-8")
    indexer.reindex()
    os.remove(kb_dir / "a.md")
    indexer.reindex()
    assert indexer.list_docs() == []


def test_reindex_force_reloads_unchanged_file(setup_kb, monkeypatch):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nt", encoding="utf-8")
    indexer.reindex()

    from services.kb.loaders import markdown as md_mod

    calls = 0
    orig_load = md_mod.MarkdownLoader.load

    def counting_load(self, file_path, *, rel_path):
        nonlocal calls
        calls += 1
        return orig_load(self, file_path, rel_path=rel_path)

    monkeypatch.setattr(md_mod.MarkdownLoader, "load", counting_load)
    assert indexer.reindex()["reindexed_files"] == 0
    assert calls == 0
    info = indexer.reindex(force=True)
    assert info["reindexed_files"] == 1
    assert calls == 1


def test_unknown_extension_silently_skipped(setup_kb):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "weird.xyz").write_text("abc", encoding="utf-8")
    (kb_dir / "ok.md").write_text("# A\n\nt", encoding="utf-8")
    info = indexer.reindex()
    assert info["total_docs"] == 1  # weird.xyz 不应进库


def test_cli_list_outputs_indexed_docs(setup_kb, capsys):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nt", encoding="utf-8")
    indexer.reindex()
    from services.kb import cli
    exit_code = cli.main(["list"])
    out = capsys.readouterr().out
    assert exit_code == 0
    assert "a.md" in out
    assert "markdown" in out


def test_cli_reindex_outputs_stats(setup_kb, capsys):
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nt", encoding="utf-8")
    from services.kb import cli
    exit_code = cli.main(["reindex"])
    out = capsys.readouterr().out
    assert exit_code == 0
    assert "total_docs" in out


def test_get_store_retries_after_transient_init_failure(setup_kb, monkeypatch):
    """初始化失败（database is locked）不能把半初始化的 store 留在缓存里。"""
    import sqlite3

    from services.kb.store import KBStore

    indexer, _, _ = setup_kb
    real_init = KBStore.init_schema
    calls = {"n": 0}

    def flaky_init(self):
        calls["n"] += 1
        if calls["n"] == 1:
            raise sqlite3.OperationalError("database is locked")
        return real_init(self)

    monkeypatch.setattr(KBStore, "init_schema", flaky_init)
    with pytest.raises(sqlite3.OperationalError):
        indexer._get_store()
    store = indexer._get_store()
    assert calls["n"] == 2
    assert "total_docs" in store.stats()


def test_force_reindex_keeps_embeddings_when_embedder_unavailable(
    setup_kb, monkeypatch
):
    """强制重建时 embedding 不可用，也不能把未变文本的旧向量清空。"""
    indexer, kb_dir, _ = setup_kb
    (kb_dir / "a.md").write_text("# A\n\nRedis 持久化", encoding="utf-8")
    indexer.reindex()

    from core.config import get_config

    store = indexer._get_store()
    doc = store.get_doc("a.md")
    old_ids = [r["id"] for r in store.get_chunk_rows(doc["id"])]
    store.save_embeddings({old_ids[0]: [0.5, 0.5]})

    monkeypatch.setattr(get_config(), "kb_semantic_model", "embed-test", raising=False)
    monkeypatch.setattr(indexer, "embed_doc_chunks", lambda *a, **k: None)
    info = indexer.reindex(force=True)
    assert info["reindexed_files"] == 1

    new_ids = [r["id"] for r in store.get_chunk_rows(doc["id"])]
    assert store.load_embeddings(new_ids) != {}
