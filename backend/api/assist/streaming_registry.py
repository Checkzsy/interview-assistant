"""跨工作线程保存正在流式生成的答案快照。"""

from __future__ import annotations

import threading
from typing import Callable

_lock = threading.Lock()
_entries: dict[str, tuple[dict[str, str], Callable[[], bool] | None]] = {}
_MAX_ANSWERS = 8


def register(
    answer_id: str,
    question: str,
    source: str,
    model_name: str,
    *,
    is_active: Callable[[], bool] | None = None,
) -> None:
    """按开始顺序登记进行中答案，并限制最多保留 8 条。"""
    snapshot()
    with _lock:
        _entries[answer_id] = ({
            "id": answer_id,
            "question": question,
            "answer": "",
            "think": "",
            "source": source,
            "model_name": model_name,
        }, is_active)
        while len(_entries) > _MAX_ANSWERS:
            del _entries[next(iter(_entries))]


def append_answer(answer_id: str, chunk: str) -> None:
    with _lock:
        entry = _entries.get(answer_id)
        if entry is not None:
            entry[0]["answer"] += chunk


def append_think(answer_id: str, chunk: str) -> None:
    with _lock:
        entry = _entries.get(answer_id)
        if entry is not None:
            entry[0]["think"] += chunk


def snapshot() -> list[dict[str, str]]:
    """锁外检查有效性避免锁顺序冲突，返回按开始时间升序的普通字典列表。"""
    with _lock:
        entries = list(_entries.items())
    result = []
    for answer_id, entry in entries:
        active = entry[1] is None or entry[1]()
        with _lock:
            if _entries.get(answer_id) is not entry:
                continue
            if not active:
                del _entries[answer_id]
                continue
            result.append(dict(entry[0]))
    return result


def clear(answer_id: str | None = None) -> None:
    with _lock:
        if answer_id is None:
            _entries.clear()
        else:
            _entries.pop(answer_id, None)
