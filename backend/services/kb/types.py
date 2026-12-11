"""KB 数据契约：loader/chunker/retriever 之间传递的 dataclass。"""
from __future__ import annotations

import unicodedata
from dataclasses import dataclass, field
from typing import Literal, Optional

Origin = Literal["text", "ocr", "vision", "mixed"]


@dataclass
class Attachment:
    kind: Literal["pdf_page_image", "embedded_image"]
    mime: str
    path: str


@dataclass
class RawSection:
    """loader 产出的中间表示 —— 一段原始文本 + 结构信息，未切片。"""

    section_path: str
    text: str
    page: Optional[int] = None
    origin: Origin = "text"
    attachments: list[Attachment] = field(default_factory=list)


@dataclass
class RawDoc:
    """loader 产出的文件级对象。"""

    path: str
    title: Optional[str]
    loader: str
    sections: list[RawSection] = field(default_factory=list)


@dataclass
class Chunk:
    """chunker 产出的最终索引单元。"""

    section_path: str
    text: str
    ord: int
    page: Optional[int] = None
    origin: Origin = "text"
    attachments: list[Attachment] = field(default_factory=list)


@dataclass
class KBHit:
    """retriever 返回给调用方的命中记录。"""

    path: str
    section_path: str
    text: str
    score: float
    page: Optional[int] = None
    origin: Origin = "text"
    focus: str = ""

    def excerpt(self, max_chars: int) -> str:
        if len(self.text) <= max_chars:
            return self.text
        if self.focus:
            positions = [self.text.find(term) for term in self.focus.split() if term]
            position = min((pos for pos in positions if pos >= 0), default=-1)
            if position < 0:
                # focus 已 NFKC 归一化，原文可能含全角或兼容展开字符（如 `…` -> `...`），需映射回原文下标。
                norm_parts: list[str] = []
                norm_to_raw: list[int] = []
                i = 0
                n = len(self.text)
                while i < n:
                    j = i + 1
                    while j < n and unicodedata.combining(self.text[j]):
                        j += 1
                    piece = unicodedata.normalize("NFKC", self.text[i:j])
                    if piece:
                        norm_parts.append(piece)
                        norm_to_raw.extend([i] * len(piece))
                    i = j
                normalized_text = "".join(norm_parts)
                norm_positions = [
                    norm_to_raw[pos]
                    for term in self.focus.split()
                    if term
                    and (pos := normalized_text.find(unicodedata.normalize("NFKC", term))) >= 0
                ]
                position = min(norm_positions, default=-1)
            if position >= 0:
                start = max(0, position - max_chars // 4)
                end = min(len(self.text), start + max_chars)
                # 不在组合字符簇中间截断：否则摘录会以孤立的声调符等开头/结尾。
                while start > 0 and unicodedata.combining(self.text[start]):
                    start -= 1
                while end < len(self.text) and unicodedata.combining(self.text[end]):
                    end += 1
                excerpt = self.text[start:end]
                if start > 0:
                    excerpt = "…" + excerpt
                if end < len(self.text):
                    excerpt = excerpt + "…"
                return excerpt
        end = max_chars
        while end < len(self.text) and unicodedata.combining(self.text[end]):
            end += 1
        return self.text[:end].rstrip() + "…"
