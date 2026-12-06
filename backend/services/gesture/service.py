"""两次三击矩形手势的编排：钩子线程只做检测，截图与提交在后台线程完成。"""
from __future__ import annotations

import threading
import time
from typing import Callable, Optional

from .detector import RectangleGesture, TripleClickDetector
from .mouse_watch import MouseWatch


class GestureService:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._watch: Optional[MouseWatch] = None
        self._enabled = False
        self._error = ""
        self._detector = TripleClickDetector()
        self._rectangle = RectangleGesture()
        self._submit: Optional[Callable[[dict], dict]] = None
        self._broadcast: Optional[Callable[[dict], None]] = None
        self._busy = threading.Lock()

    def configure(self, submit=None, broadcast=None) -> None:
        with self._lock:
            if submit is not None:
                self._submit = submit
            if broadcast is not None:
                self._broadcast = broadcast

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def error(self) -> str:
        return self._error

    def set_enabled(self, enabled: bool) -> bool:
        with self._lock:
            enabled = bool(enabled)
            if enabled == self._enabled:
                return True
            self._detector.reset()
            self._rectangle.reset()
            if not enabled:
                if self._watch is not None:
                    self._watch.stop()
                    self._watch = None
                self._enabled = False
                self._error = ""
                return True
            watch = MouseWatch(self._on_click)
            self._watch = watch
            if not watch.start():
                # start() 超时也可能有晚初始化的线程，必须显式停止，避免钩子残留。
                watch.stop()
                self._watch = None
                self._error = watch.error or "mouse hook unavailable"
                return False
            self._enabled = True
            self._error = ""
            return True

    def _on_click(self, x: int, y: int) -> None:
        now = time.monotonic()
        triple = self._detector.feed(x, y, now)
        if triple is None:
            return
        rect = self._rectangle.feed_triple(triple[0], triple[1], now)
        if rect is None or self._submit is None:
            return
        if not self._busy.acquire(blocking=False):
            if self._broadcast is not None:
                self._broadcast({"type": "gesture_rect", "rect": rect, "ok": False, "message": "上一次手势截图还在处理中"})
            return
        threading.Thread(target=self._run_submit, args=(rect,), name="ia-gesture-submit", daemon=True).start()

    def _run_submit(self, rect: dict) -> None:
        try:
            result = self._submit(rect)
        except Exception as e:  # 不让一次截图异常打死后台线程
            result = {"ok": False, "message": str(e) or "手势截图失败"}
        finally:
            self._busy.release()
        message = str(result.get("message") or "")
        if self._broadcast is not None:
            self._broadcast({"type": "gesture_rect", "rect": rect, "ok": bool(result.get("ok")), "message": message})


gesture_service = GestureService()
