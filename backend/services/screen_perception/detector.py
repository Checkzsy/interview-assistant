"""纯文本判定：规范屏幕文字、判断是否像题目、去重相似文本。"""

from __future__ import annotations

import re
from difflib import SequenceMatcher

_UI_NOISE_TOKENS = (
    "答题视图",
    "完整界面",
    "电脑截屏",
    "AI答案",
    "AI 答案",
    "已连接",
    "未连接",
    "正在生成",
    "重新生成",
    "滚动暂停",
    "点击继续",
    "复制",
    "朗读",
    "收起",
    "展开",
    "题目预览",
)

_QUESTION_START_RE = re.compile(
    r"^(?:请|简述|介绍|解释|说明|如何|为什么|什么是|什么|谈谈|说说|比较|实现|设计|写一个|手写|编程|"
    r"题目|给定|输入|输出|示例|what|why|how|explain|describe|implement|write|design|given|define|compare)",
    re.IGNORECASE,
)

_CHOICE_RE = re.compile(r"(?:^|\s)[A-DＡ-Ｄ][.、．)]")
_PUNCT_RE = re.compile(r"[^0-9a-z一-鿿]+", re.IGNORECASE)


def normalize_screen_text(text: str) -> str:
    lines: list[str] = []
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n").replace("　", " ")
    for line in raw.split("\n"):
        cleaned = re.sub(r"\s+", " ", line).strip()
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines)


def _compact(text: str) -> str:
    result = text
    for token in _UI_NOISE_TOKENS:
        result = result.replace(token, " ")
    return _PUNCT_RE.sub("", result)


def looks_like_question(text: str) -> bool:
    normalized = normalize_screen_text(text)
    if not normalized:
        return False
    compact = _compact(normalized)
    if len(compact) < 4:
        return False
    plain = re.sub(r"\s+", "", normalized)
    if any(phrase in plain for phrase in ("结束本次面试", "清空当前内容", "刷新页面")):
        return False
    if "?" in normalized or "？" in normalized:
        return len(compact) >= 8 or bool(_QUESTION_START_RE.match(normalized)) or len(_CHOICE_RE.findall(normalized)) >= 2
    if _QUESTION_START_RE.match(normalized):
        return True
    if normalized.rstrip().endswith(("吗", "呢")):
        return True
    if len(_CHOICE_RE.findall(normalized)) >= 2:
        return True
    return False


def is_duplicate_text(a: str, b: str) -> bool:
    ca = _PUNCT_RE.sub("", normalize_screen_text(a).lower())
    cb = _PUNCT_RE.sub("", normalize_screen_text(b).lower())
    if not ca or not cb:
        return False
    if ca == cb:
        return True
    if min(len(ca), len(cb)) < 8:
        return False
    return SequenceMatcher(None, ca, cb).ratio() >= 0.92
