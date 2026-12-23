from __future__ import annotations

import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.storage import paths


def test_data_dir_can_be_overridden_for_packaged_apps(tmp_path, monkeypatch):
    target = tmp_path / "user-data"
    monkeypatch.setattr(paths, "_BACKEND_ROOT", str(tmp_path / "backend"))
    monkeypatch.setenv("IA_DATA_DIR", str(target))

    assert paths.data_dir() == str(target)
    assert paths.sqlite_path("mock_interview.db") == str(target / "mock_interview.db")


def test_data_dir_defaults_to_backend_data_without_override(tmp_path, monkeypatch):
    monkeypatch.delenv("IA_DATA_DIR", raising=False)

    assert paths.data_dir() == str(BACKEND_DIR / "data")


def test_kb_relative_paths_follow_the_data_dir_override(tmp_path, monkeypatch):
    """KB 的 data/kb 等相对路径必须跟着 IA_DATA_DIR 走。

    回归：知识库曾用 backend_root() 解析相对路径，打包后落在安装目录里；升级时
    NSIS 用 --updated 卸载旧版本会连 $INSTDIR 一起删掉，用户上传的文档和索引随之消失。
    配置里的 "data/..." 指的就是 data_dir()，与 knowledge.db 等库同级。
    """
    data_root = tmp_path / "user-data" / "data"
    monkeypatch.setattr(paths, "_BACKEND_ROOT", str(tmp_path / "backend"))
    monkeypatch.setenv("IA_DATA_DIR", str(data_root))

    from core.config import get_config
    from services.kb.indexer import resolve_path

    cfg = get_config()
    monkeypatch.setattr(cfg, "kb_dir", "data/kb", raising=False)
    monkeypatch.setattr(cfg, "kb_db_path", "data/kb.sqlite", raising=False)

    assert resolve_path(cfg.kb_dir) == data_root / "kb"
    assert resolve_path(cfg.kb_db_path) == data_root / "kb.sqlite"
    # 与其它 SQLite 库落在同一目录，升级不会跨目录丢数据
    assert resolve_path(cfg.kb_db_path).parent == Path(paths.sqlite_path("knowledge.db")).parent


def _legacy_db_paths(tmp_path, monkeypatch, filename="knowledge.db"):
    backend_root = tmp_path / "backend"
    data_root = tmp_path / "data"
    backend_root.mkdir()
    monkeypatch.setattr(paths, "_BACKEND_ROOT", str(backend_root))
    monkeypatch.setenv("IA_DATA_DIR", str(data_root))
    old_path = backend_root / filename
    new_path = data_root / filename
    return old_path, new_path


def test_sqlite_path_migrates_legacy_database_and_sidecars(tmp_path, monkeypatch):
    old_path, new_path = _legacy_db_paths(tmp_path, monkeypatch)
    files = {
        old_path: "main database",
        Path(f"{old_path}-wal"): "write-ahead log",
        Path(f"{old_path}-shm"): "shared memory",
    }
    for path, contents in files.items():
        path.write_text(contents)

    replace = paths.os.replace
    calls = []

    def crash_during_main_move(src, dst):
        calls.append((src, dst))
        if (src, dst) == (str(old_path), str(new_path)):
            raise SystemExit("simulated crash")
        replace(src, dst)

    monkeypatch.setattr(paths.os, "replace", crash_during_main_move)
    try:
        paths.sqlite_path(old_path.name)
    except SystemExit as exc:
        assert str(exc) == "simulated crash"
    else:
        raise AssertionError("expected the simulated crash to escape")

    old_wal, old_shm = Path(f"{old_path}-wal"), Path(f"{old_path}-shm")
    new_wal, new_shm = Path(f"{new_path}-wal"), Path(f"{new_path}-shm")
    assert old_path.read_text() == "main database"
    assert not new_path.exists()
    assert new_wal.read_text() == "write-ahead log"
    assert new_shm.read_text() == "shared memory"
    assert not old_wal.exists()
    assert not old_shm.exists()

    monkeypatch.setattr(paths.os, "replace", replace)
    assert paths.sqlite_path(old_path.name) == str(new_path)
    assert {path.name: path.read_text() for path in (new_path, new_wal, new_shm)} == {
        path.name.replace(old_path.name, new_path.name, 1): contents
        for path, contents in files.items()
    }
    assert not old_path.exists()
    assert not old_wal.exists()
    assert not old_shm.exists()


def test_sqlite_path_raises_when_legacy_database_move_fails(tmp_path, monkeypatch):
    old_path, new_path = _legacy_db_paths(tmp_path, monkeypatch)
    old_path.write_text("main database")
    calls = []

    def fail_main_move(src, dst):
        calls.append((src, dst))
        raise OSError("main move blocked")

    monkeypatch.setattr(paths.os, "replace", fail_main_move)

    try:
        paths.sqlite_path(old_path.name)
    except RuntimeError as exc:
        assert str(old_path) in str(exc)
        assert str(new_path) in str(exc)
        assert isinstance(exc.__cause__, OSError)
    else:
        raise AssertionError("expected the failed main database move to raise")

    assert calls == [(str(old_path), str(new_path))]
    assert old_path.read_text() == "main database"
    assert not new_path.exists()


def test_sqlite_path_rolls_back_moved_files_when_sidecar_move_fails(
    tmp_path, monkeypatch
):
    old_path, new_path = _legacy_db_paths(tmp_path, monkeypatch)
    old_wal = Path(f"{old_path}-wal")
    old_shm = Path(f"{old_path}-shm")
    new_wal = Path(f"{new_path}-wal")
    new_shm = Path(f"{new_path}-shm")
    files = {old_path: "main database", old_wal: "write-ahead log", old_shm: "shared memory"}
    for path, contents in files.items():
        path.write_text(contents)

    replace = paths.os.replace
    calls = []

    def fail_shm_move(src, dst):
        calls.append((src, dst))
        if (src, dst) == (str(old_shm), str(new_shm)):
            raise OSError("shared-memory move blocked")
        replace(src, dst)

    monkeypatch.setattr(paths.os, "replace", fail_shm_move)

    try:
        paths.sqlite_path(old_path.name)
    except RuntimeError as exc:
        assert str(old_shm) in str(exc)
        assert str(new_shm) in str(exc)
        assert isinstance(exc.__cause__, OSError)
    else:
        raise AssertionError("expected the failed sidecar move to raise")

    assert calls == [
        (str(old_wal), str(new_wal)),
        (str(old_shm), str(new_shm)),
        (str(new_wal), str(old_wal)),
    ]
    assert old_path.read_text() == "main database"
    assert not new_path.exists()
    assert old_wal.read_text() == "write-ahead log"
    assert not new_wal.exists()
    assert old_shm.read_text() == "shared memory"
    assert not new_shm.exists()


def test_sqlite_path_reports_move_and_rollback_errors(tmp_path, monkeypatch):
    old_path, new_path = _legacy_db_paths(tmp_path, monkeypatch)
    old_wal = Path(f"{old_path}-wal")
    old_shm = Path(f"{old_path}-shm")
    new_wal = Path(f"{new_path}-wal")
    new_shm = Path(f"{new_path}-shm")
    for path, contents in (
        (old_path, "main database"),
        (old_wal, "write-ahead log"),
        (old_shm, "shared memory"),
    ):
        path.write_text(contents)

    replace = paths.os.replace
    calls = []

    def fail_move_and_rollback(src, dst):
        calls.append((src, dst))
        if (src, dst) == (str(old_shm), str(new_shm)):
            raise OSError("shared-memory move blocked")
        if (src, dst) == (str(new_wal), str(old_wal)):
            raise OSError("write-ahead rollback blocked")
        replace(src, dst)

    monkeypatch.setattr(paths.os, "replace", fail_move_and_rollback)

    try:
        paths.sqlite_path(old_path.name)
    except RuntimeError as exc:
        message = str(exc)
        assert str(old_shm) in message
        assert str(new_shm) in message
        assert "shared-memory move blocked" in message
        assert str(new_wal) in message
        assert str(old_wal) in message
        assert "write-ahead rollback blocked" in message
        assert isinstance(exc.__cause__, OSError)
    else:
        raise AssertionError("expected the failed move and rollback to raise")

    assert calls == [
        (str(old_wal), str(new_wal)),
        (str(old_shm), str(new_shm)),
        (str(new_wal), str(old_wal)),
    ]
    assert old_path.read_text() == "main database"
    assert not new_path.exists()
    assert not old_wal.exists()
    assert new_wal.read_text() == "write-ahead log"
    assert old_shm.read_text() == "shared memory"
    assert not new_shm.exists()


def test_sqlite_path_skips_migration_when_new_database_exists(tmp_path, monkeypatch):
    old_path, new_path = _legacy_db_paths(tmp_path, monkeypatch)
    old_path.write_text("legacy database")
    new_path.parent.mkdir(parents=True)
    new_path.write_text("current database")
    old_wal = Path(f"{old_path}-wal")
    old_shm = Path(f"{old_path}-shm")
    old_wal.write_text("legacy wal")
    old_shm.write_text("legacy shm")
    calls = []

    def record_replace(src, dst):
        calls.append((src, dst))

    monkeypatch.setattr(paths.os, "replace", record_replace)

    assert paths.sqlite_path(old_path.name) == str(new_path)
    assert calls == []
    assert new_path.read_text() == "current database"
    assert old_path.read_text() == "legacy database"
    assert old_wal.read_text() == "legacy wal"
    assert old_shm.read_text() == "legacy shm"
