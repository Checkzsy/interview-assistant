"""鼠标三击与「两次三击」矩形手势的纯逻辑检测。

不含任何平台调用，便于单元测试；Windows 钩子只负责把点击坐标喂进来。
"""
from __future__ import annotations

from typing import Optional


class TripleClickDetector:
    """同一位置连续三次快速点击才算一次三击。"""

    def __init__(self, click_interval: float = 0.6, position_tolerance: int = 8) -> None:
        self._interval = max(0.05, float(click_interval))
        self._tolerance = max(1, int(position_tolerance))
        self._clicks: list[tuple[int, int, float]] = []

    def reset(self) -> None:
        self._clicks.clear()

    def feed(self, x: int, y: int, now: float) -> Optional[tuple[int, int]]:
        if self._clicks:
            first_x, first_y, first_at = self._clicks[0]
            far = abs(x - first_x) > self._tolerance or abs(y - first_y) > self._tolerance
            slow = (now - first_at) > self._interval
            if far or slow:
                self._clicks = []
        self._clicks.append((int(x), int(y), float(now)))
        if len(self._clicks) < 3:
            return None
        points = self._clicks[:3]
        self._clicks = []
        return (
            round(sum(p[0] for p in points) / 3),
            round(sum(p[1] for p in points) / 3),
        )


class RectangleGesture:
    """第一次三击定锚点，第二次三击定对角点，返回规范化矩形。"""

    def __init__(self, pair_timeout: float = 8.0, min_size: int = 24) -> None:
        self._timeout = max(0.5, float(pair_timeout))
        self._min_size = max(1, int(min_size))
        self._anchor: Optional[tuple[int, int, float]] = None

    def reset(self) -> None:
        self._anchor = None

    def feed_triple(self, x: int, y: int, now: float) -> Optional[dict]:
        if self._anchor is not None and (now - self._anchor[2]) > self._timeout:
            self._anchor = None
        if self._anchor is None:
            self._anchor = (int(x), int(y), float(now))
            return None
        ax, ay, _ = self._anchor
        self._anchor = None
        left, top = min(ax, int(x)), min(ay, int(y))
        width, height = abs(int(x) - ax), abs(int(y) - ay)
        if width < self._min_size or height < self._min_size:
            return None
        return {"x": left, "y": top, "width": width, "height": height}
