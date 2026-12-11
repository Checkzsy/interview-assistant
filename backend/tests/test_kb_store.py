from __future__ import annotations

import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.kb.store import KBStore  # noqa: E402
from services.kb.types import Chunk  # noqa: E402


@pytest.fixture
def store():
    d = tempfile.mkdtemp()
    s = KBStore(db_path=str(Path(d) / "kb.sqlite"))
    s.init_schema()
    yield s
    import gc
    del s
    gc.collect()
    db_file = Path(d) / "kb.sqlite"
    for f in Path(d).iterdir():
        try:
            f.unlink()
        except PermissionError:
            pass
    try:
        Path(d).rmdir()
    except OSError:
        pass


def test_init_schema_creates_tables(store: KBStore):
    tables = store.list_tables()
    assert {"kb_doc", "kb_chunk", "kb_attachment", "kb_fts"}.issubset(tables)


@pytest.fixture
def legacy_store(store: KBStore):
    doc_id = store.upsert_doc("legacy.md", 1000.0, 128, "markdown", "Legacy")
    with store.open_connection() as conn:
        conn.execute("PRAGMA user_version = 0")
        conn.executemany(
            "INSERT INTO kb_chunk(id, doc_id, section_path, page, ord, text, origin) "
            "VALUES(?, ?, ?, ?, ?, ?, ?)",
            [
                (41, doc_id, "Ｒｅｄｉｓ", 2, 0, "ＲＤＢ 快照持久化", "ocr"),
                (73, doc_id, "Ｍｅｍｏｒｙ", None, 1, "ＳＱＬ 数据库原理", "text"),
            ],
        )
        # 旧版只有 CJK bigram 化，保留全角拉丁字符。
        conn.executemany(
            "INSERT INTO kb_fts(rowid, chunk_text) VALUES(?, ?)",
            [
                (41, "Ｒｅｄｉｓ\nＲＤＢ 快照 照持 持久 久化"),
                (73, "Ｍｅｍｏｒｙ\nＳＱＬ 数据 据库 库原 原理"),
            ],
        )
        conn.execute(
            "INSERT INTO kb_attachment(chunk_id, kind, mime, path) "
            "VALUES(41, 'image', 'image/png', 'legacy.png')"
        )
    store.save_embeddings({41: [0.25, 0.75], 73: [1.0, 0.0]})
    return store


def test_init_schema_upgrades_legacy_fts_and_preserves_source_rows(legacy_store: KBStore):
    store = legacy_store
    assert store.fts_search("RDB", limit=5) == []
    assert len(store.fts_search("ＲＤＢ", limit=5)) == 1
    source_tables = ("kb_doc", "kb_chunk", "kb_attachment", "kb_chunk_embedding")
    with store.open_connection() as conn:
        before = {
            table: [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY 1")]
            for table in source_tables
        }

    KBStore(store.db_path).init_schema()

    assert [hit["text"] for hit in store.fts_search("RDB", limit=5)] == ["ＲＤＢ 快照持久化"]
    assert len(store.fts_search("Redis", limit=5)) == 1
    assert len(store.fts_search("SQL", limit=5)) == 1
    assert len(store.fts_search("快照", limit=5)) == 1
    assert store.load_embeddings([41, 73]) == {41: [0.25, 0.75], 73: [1.0, 0.0]}
    with store.open_connection() as conn:
        after = {
            table: [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY 1")]
            for table in source_tables
        }
        fts_ids = [row["rowid"] for row in conn.execute("SELECT rowid FROM kb_fts ORDER BY rowid")]
    assert after == before
    assert fts_ids == [41, 73]


def test_legacy_fts_upgrade_is_noop_on_repeated_init(legacy_store: KBStore, monkeypatch):
    store = legacy_store
    KBStore(store.db_path).init_schema()
    writes: list[str] = []
    orig_connect = KBStore._connect

    def traced_connect(self):
        conn = orig_connect(self)
        conn.set_trace_callback(
            lambda sql: writes.append(sql)
            if sql.lstrip().upper().startswith(("DELETE", "INSERT"))
            else None
        )
        return conn

    monkeypatch.setattr(KBStore, "_connect", traced_connect)
    KBStore(store.db_path).init_schema()
    KBStore(store.db_path).init_schema()
    assert writes == []
    assert len(store.fts_search("RDB", limit=5)) == 1


def test_legacy_fts_upgrade_rolls_back_atomically(legacy_store: KBStore):
    store = legacy_store
    with store.open_connection() as conn:
        conn.execute(
            "CREATE TRIGGER fail_fts BEFORE INSERT ON kb_fts_content "
            "WHEN NEW.id = 73 BEGIN "
            "SELECT RAISE(ABORT, 'injected'); END"
        )
    with pytest.raises(sqlite3.DatabaseError):
        KBStore(store.db_path).init_schema()
    with store.open_connection() as conn:
        conn.execute("DROP TRIGGER fail_fts")
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 0
        assert [r["rowid"] for r in conn.execute("SELECT rowid FROM kb_fts ORDER BY rowid")] == [41, 73]
        assert conn.execute("SELECT COUNT(*) FROM kb_chunk").fetchone()[0] == 2
    assert len(store.fts_search("ＲＤＢ", limit=5)) == 1
    assert store.fts_search("RDB", limit=5) == []


def test_upsert_doc_and_read_back(store: KBStore):
    doc_id = store.upsert_doc(
        path="redis/persistence.md",
        mtime=1000.0,
        size=123,
        loader="markdown",
        title="Redis 持久化",
    )
    assert doc_id > 0
    rows = store.list_docs()
    assert len(rows) == 1
    assert rows[0]["id"] == doc_id
    assert rows[0]["path"] == "redis/persistence.md"
    assert rows[0]["status"] == "ok"
    assert rows[0]["chunk_count"] == 0


def test_upsert_doc_is_idempotent(store: KBStore):
    a = store.upsert_doc("a.md", 1.0, 10, "markdown", "A")
    b = store.upsert_doc("a.md", 2.0, 20, "markdown", "A2")
    assert a == b
    row = store.get_doc("a.md")
    assert row is not None
    assert row["mtime"] == 2.0
    assert row["size"] == 20
    assert row["title"] == "A2"


def test_replace_chunks_and_fts_match(store: KBStore):
    doc_id = store.upsert_doc("a.md", 1.0, 1, "markdown", "A")
    store.replace_chunks(
        doc_id,
        [
            Chunk(section_path="A > RDB", text="RDB 是快照持久化方式", ord=0),
            Chunk(section_path="A > AOF", text="AOF 是追加日志方式", ord=1),
        ],
    )
    hits = store.fts_search("RDB", limit=5)
    assert any("RDB" in h["text"] for h in hits)
    assert all("path" in h and "section_path" in h for h in hits)


def test_replace_chunks_overrides_old(store: KBStore):
    doc_id = store.upsert_doc("a.md", 1.0, 1, "markdown", "A")
    store.replace_chunks(doc_id, [Chunk("A > x", "hello world", 0)])
    store.replace_chunks(doc_id, [Chunk("A > y", "bye world", 0)])
    hits = store.fts_search("hello", limit=5)
    assert hits == []
    hits2 = store.fts_search("bye", limit=5)
    assert len(hits2) == 1


def test_delete_doc_cascades_chunks_and_fts(store: KBStore):
    doc_id = store.upsert_doc("a.md", 1.0, 1, "markdown", "A")
    store.replace_chunks(doc_id, [Chunk("A > x", "helloKB content", 0)])
    store.delete_doc("a.md")
    assert store.list_docs() == []
    assert store.fts_search("helloKB", limit=5) == []


def test_set_status_failed(store: KBStore):
    store.upsert_doc("broken.pdf", 1.0, 1, "pdf", None)
    store.set_status("broken.pdf", "failed", "pypdf parse error")
    row = store.list_docs()[0]
    assert row["status"] == "failed"
    assert row["error"] == "pypdf parse error"


def test_stats_reflects_counts(store: KBStore):
    doc_id = store.upsert_doc("a.md", 10.0, 1, "markdown", "A")
    store.replace_chunks(
        doc_id,
        [Chunk("A > 1", "alpha", 0), Chunk("A > 2", "beta", 1)],
    )
    s = store.stats()
    assert s["total_docs"] == 1
    assert s["total_chunks"] == 2
    assert s["last_mtime"] == 10.0
