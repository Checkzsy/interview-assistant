from __future__ import annotations

import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


@pytest.mark.parametrize("text", ["Ｒｅｄｉｓ１２３ 快照", "Redis123 快照"])
def test_bigram_normalizes_fullwidth_text(text):
    from services.kb._tokenize import cjk_bigram_query_tokens, cjk_bigram_text

    assert cjk_bigram_text(text) == "Redis123 快照"
    assert cjk_bigram_query_tokens(text) == ["Redis123", "快照"]


@pytest.mark.parametrize("text", [None, ""])
def test_bigram_preserves_empty_input(text):
    from services.kb._tokenize import cjk_bigram_query_tokens, cjk_bigram_text

    assert cjk_bigram_text(text) == ""
    assert cjk_bigram_query_tokens(text) == []


@pytest.mark.parametrize(
    ("raw", "normalized"),
    [
        ("ＲＤＢ　快照", "RDB 快照"),
        ("ｕｍ　memory 快照", "um memory 快照"),
    ],
)
def test_shared_nfkc_keeps_bigram_write_query_symmetric(raw, normalized):
    from services.kb._tokenize import cjk_bigram_query_tokens, cjk_bigram_text

    assert cjk_bigram_text(raw) == cjk_bigram_text(normalized)
    assert cjk_bigram_query_tokens(raw) == cjk_bigram_query_tokens(normalized)
