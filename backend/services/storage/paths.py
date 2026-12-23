"""运行时数据目录：统一放在 backend/data/，并从旧版 backend/*.db 自动迁移一次。"""

from __future__ import annotations

import os

_STORAGE_PKG = os.path.dirname(os.path.abspath(__file__))
_BACKEND_ROOT = os.path.abspath(os.path.join(_STORAGE_PKG, "..", ".."))


def backend_root() -> str:
    return _BACKEND_ROOT


def data_dir() -> str:
    override = os.environ.get("IA_DATA_DIR", "").strip()
    d = override or os.path.join(_BACKEND_ROOT, "data")
    os.makedirs(d, exist_ok=True)
    return d


def sqlite_path(filename: str) -> str:
    """
    SQLite 文件路径（仅文件名，如 knowledge.db）。
    若 data/ 下不存在而 backend 根目录存在同名旧库，则整体迁移 .db 及 -wal/-shm。
    """
    d = data_dir()
    new_p = os.path.join(d, filename)
    old_p = os.path.join(_BACKEND_ROOT, filename)
    if not os.path.isfile(new_p) and os.path.isfile(old_p):
        moved: list[tuple[str, str]] = []
        move_src, move_dst = old_p, new_p
        try:
            for ext in ("-wal", "-shm"):
                move_src, move_dst = old_p + ext, new_p + ext
                if os.path.isfile(move_src):
                    os.replace(move_src, move_dst)
                    moved.append((move_src, move_dst))
            move_src, move_dst = old_p, new_p
            os.replace(move_src, move_dst)
            moved.append((move_src, move_dst))
        except OSError as exc:
            rollback_errors = []
            for src, dst in reversed(moved):
                try:
                    os.replace(dst, src)
                except OSError as rollback_exc:
                    rollback_errors.append(
                        f"{dst} to {src}: {rollback_exc}"
                    )
            message = (
                f"Failed to migrate SQLite file from {move_src} to {move_dst}: {exc}"
            )
            if rollback_errors:
                message += "; rollback failed for " + "; ".join(rollback_errors)
            raise RuntimeError(message) from exc
    return new_p
