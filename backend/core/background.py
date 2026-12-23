from __future__ import annotations

import queue
import threading
from typing import Callable, Optional

from core.logger import get_logger


TaskArgs = tuple[object, ...]


class BoundedTaskWorker:
    """Single-worker bounded queue for best-effort background tasks."""

    def __init__(
        self,
        name: str,
        handler: Callable[..., None],
        *,
        maxsize: int = 128,
    ):
        self._name = name
        self._handler = handler
        self._queue: queue.Queue[Optional[TaskArgs]] = queue.Queue(maxsize=maxsize)
        self._thread: Optional[threading.Thread] = None
        self._stopping = False
        self._lock = threading.Lock()
        self._log = get_logger(name)
        self.dropped_count = 0

    def _record_drop_locked(self, reason: str = "queue full") -> None:
        self.dropped_count += 1
        if self.dropped_count == 1 or self.dropped_count % 25 == 0:
            self._log.warning("background %s; dropped=%d", reason, self.dropped_count)

    def _start_locked(self) -> None:
        if self._stopping:
            return
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, name=self._name, daemon=True)
        self._thread.start()

    def start(self) -> None:
        with self._lock:
            self._start_locked()

    def submit(self, *args: object) -> bool:
        with self._lock:
            if self._stopping:
                self._record_drop_locked("worker stopping")
                return False
            self._start_locked()
            try:
                self._queue.put_nowait(args)
                return True
            except queue.Full:
                self._record_drop_locked()
                return False

    def stop(self, timeout: float = 2.0) -> None:
        with self._lock:
            thread = self._thread
            if not thread:
                return
            if not self._stopping:
                self._stopping = True
                try:
                    self._queue.put_nowait(None)
                except queue.Full:
                    try:
                        self._queue.get_nowait()
                        self._queue.task_done()
                        self._record_drop_locked("queue full during stop")
                    except queue.Empty:
                        pass
                    try:
                        self._queue.put_nowait(None)
                    except queue.Full:
                        self._log.warning("failed to enqueue shutdown sentinel")

        thread.join(timeout=timeout)
        if not thread.is_alive():
            with self._lock:
                if self._thread is thread:
                    self._thread = None
                    self._stopping = False

    def _run(self) -> None:
        try:
            while True:
                item = self._queue.get()
                try:
                    if item is None:
                        return
                    self._handler(*item)
                except Exception:
                    self._log.exception("background task failed")
                finally:
                    self._queue.task_done()
        finally:
            with self._lock:
                if self._thread is threading.current_thread():
                    self._thread = None
                    self._stopping = False
