from __future__ import annotations

from pathlib import Path
import sys
import threading

import pytest


BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from core.background import BoundedTaskWorker


def test_submit_after_stop_is_rejected_and_counted():
    entered = threading.Event()
    release = threading.Event()

    def handler():
        entered.set()
        release.wait(timeout=2)

    worker = BoundedTaskWorker("test-worker", handler, maxsize=1)
    worker.submit()
    assert entered.wait(timeout=1)

    try:
        worker.stop(timeout=0)
        assert worker.submit() is False
        assert worker.dropped_count == 1
    finally:
        release.set()
        worker.stop(timeout=1)


def test_stop_keeps_alive_thread_reference_and_does_not_restart_worker():
    entered = threading.Event()
    release = threading.Event()

    def handler():
        entered.set()
        release.wait(timeout=2)

    worker = BoundedTaskWorker("test-worker", handler, maxsize=1)
    worker.submit()
    assert entered.wait(timeout=1)
    original_thread = worker._thread
    assert original_thread is not None

    try:
        worker.stop(timeout=0)
        assert original_thread.is_alive()
        assert worker._thread is original_thread

        worker.start()
        assert worker._thread is original_thread
    finally:
        release.set()
        worker.stop(timeout=1)

    assert not original_thread.is_alive()
    assert worker._thread is None


def test_stop_counts_work_evicted_to_enqueue_sentinel():
    entered = threading.Event()
    release = threading.Event()
    handled: list[object] = []

    def handler(item):
        if item == "first":
            entered.set()
            release.wait(timeout=2)
        handled.append(item)

    worker = BoundedTaskWorker("test-worker", handler, maxsize=1)
    worker.submit("first")
    assert entered.wait(timeout=1)
    assert worker.submit("queued") is True
    assert worker.submit("rejected") is False
    assert worker.dropped_count == 1

    try:
        worker.stop(timeout=0)
        assert worker.dropped_count == 2
    finally:
        release.set()
        worker.stop(timeout=1)

    assert handled == ["first"]


@pytest.mark.parametrize("restart_via", ["start", "submit"])
def test_timed_out_stop_allows_restart_after_worker_exits(restart_via):
    entered = threading.Event()
    release = threading.Event()
    handled_again = threading.Event()

    def handler(item):
        if item == "block":
            entered.set()
            release.wait(timeout=2)
        elif item == "again":
            handled_again.set()

    worker = BoundedTaskWorker("test-worker", handler, maxsize=1)
    assert worker.submit("block") is True
    assert entered.wait(timeout=1)
    original_thread = worker._thread
    assert original_thread is not None

    try:
        worker.stop(timeout=0)
        assert original_thread.is_alive()
        assert worker.submit("rejected-while-stopping") is False
        assert worker.dropped_count == 1

        release.set()
        original_thread.join(timeout=1)
        assert not original_thread.is_alive()

        if restart_via == "start":
            worker.start()
            assert worker._thread is not None
            assert worker._thread.is_alive()
            assert worker._thread is not original_thread
            assert worker.submit("again") is True
        else:
            assert worker.submit("again") is True

        assert handled_again.wait(timeout=1)
        assert worker._thread is not None
        assert worker._thread.is_alive()
        assert worker._thread is not original_thread
    finally:
        release.set()
        worker.stop(timeout=1)
