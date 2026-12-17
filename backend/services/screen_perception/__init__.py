"""屏幕感知服务：本地 OCR 识别屏幕题目文字，视觉模型兜底，稳定后自动作答。"""

from .service import ScreenPerceptionService, screen_perception_service

__all__ = ["ScreenPerceptionService", "screen_perception_service"]
