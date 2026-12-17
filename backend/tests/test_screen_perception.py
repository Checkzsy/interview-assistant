import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services.screen_perception import detector
from services.screen_perception.service import ScreenPerceptionService
from services.screen_perception.windows_ocr import OcrUnavailableError


def test_normalize_screen_text_collapses_whitespace_and_blank_lines():
    raw = "  请简述   TCP 三次握手的过程 \r\n\r\n   并说明为什么需要三次。  \n"
    assert detector.normalize_screen_text(raw) == "请简述 TCP 三次握手的过程\n并说明为什么需要三次。"


@pytest.mark.parametrize(
    "text",
    [
        "请简述 TCP 三次握手的过程",
        "What is the time complexity of quicksort?",
        "A. O(n)  B. O(log n)  C. O(n^2)  D. O(1)",
        "为什么数据库索引能加快查询？",
        "Implement a function that reverses a linked list",
        "题目：给定一个整数数组，返回两数之和的下标",
    ],
)
def test_looks_like_question_accepts_questions(text):
    assert detector.looks_like_question(text) is True


@pytest.mark.parametrize(
    "text",
    [
        "答题视图 已连接 完整界面",
        "已连接\n完整界面",
        "今天天气不错",
        "你好",
        "AI 答案 电脑截屏",
    ],
)
def test_looks_like_question_rejects_noise_and_statements(text):
    assert detector.looks_like_question(text) is False


@pytest.mark.parametrize(
    "text",
    [
        "结束本次面试？",
        "清空当前内容？",
        "刷新页面？",
    ],
)
def test_looks_like_question_rejects_app_confirmation_prompts(text):
    assert detector.looks_like_question(text) is False


def test_is_duplicate_text_matches_normalized_and_similar_text():
    assert detector.is_duplicate_text("请简述 TCP 三次握手的过程？", "请简述TCP三次握手的过程?") is True
    assert detector.is_duplicate_text("请简述 TCP 三次握手的过程", "请解释一下 TCP 四次挥手") is False


def test_stable_question_submitted_once():
    reads = iter(["请简述 TCP 三次握手的过程？"] * 3)
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: next(reads),
        vision_fn=lambda url: "",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=2,
    )

    svc.poll_once()
    assert submitted == []
    svc.poll_once()
    assert submitted == ["请简述 TCP 三次握手的过程？"]
    svc.poll_once()
    assert submitted == ["请简述 TCP 三次握手的过程？"]


def test_changing_text_resets_stability():
    reads = iter(["请简述 TCP 三次握手的过程", "为什么数据库索引能加快查询？", "为什么数据库索引能加快查询？"])
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: next(reads),
        vision_fn=lambda url: "",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=2,
    )

    svc.poll_once()
    svc.poll_once()
    svc.poll_once()
    assert submitted == ["为什么数据库索引能加快查询？"]


def test_duplicate_of_session_question_or_answer_skipped():
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "请简述 TCP 三次握手的过程",
        vision_fn=lambda url: "",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: ["请简述 TCP 三次握手的过程", "三次握手用于同步序列号。"],
        stable_reads=2,
    )

    svc.poll_once()
    svc.poll_once()
    svc.poll_once()
    assert submitted == []


def test_noise_text_is_not_submitted_and_skips_vision():
    vision_calls = []
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "答题视图\n已连接\n完整界面",
        vision_fn=lambda url: vision_calls.append(url) or "What is a mutex?",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    svc.poll_once()
    assert submitted == []
    assert vision_calls == []


@pytest.mark.parametrize(
    "text",
    [
        "结束本次面试？",
        "清空当前内容？",
        "刷新页面？",
    ],
)
def test_app_confirmation_prompts_not_submitted_after_stable_reads(text):
    reads = iter([text] * 4)
    vision_calls = []
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: next(reads),
        vision_fn=lambda url: vision_calls.append(url) or "What is a mutex?",
        submit=lambda submitted_text: submitted.append(submitted_text) or True,
        session_texts_fn=lambda: [],
        stable_reads=2,
    )

    svc.poll_once()
    svc.poll_once()
    svc.poll_once()
    assert submitted == []
    assert vision_calls == []


def test_custom_vision_fallback_does_not_require_global_model_config(monkeypatch):
    from services import llm

    monkeypatch.setattr(llm, "has_vision_model", lambda: False)
    calls = []
    service = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "",
        capture_fn=lambda region, edge: "image",
        vision_fn=lambda image: calls.append(image) or "Explain hash tables",
        stable_reads=1,
    )

    service.poll_once()

    assert calls == ["image"]


def test_ocr_unavailable_falls_back_to_vision_once_per_image():
    def fail_ocr(region, edge):
        raise OcrUnavailableError("no ocr")

    vision_calls = []
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=fail_ocr,
        capture_fn=lambda region, edge: "data:image/png;base64,AAAA",
        vision_fn=lambda url: vision_calls.append(url) or "What is the time complexity of quicksort?",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=2,
    )

    svc.poll_once()
    svc.poll_once()
    svc.poll_once()
    assert submitted == ["What is the time complexity of quicksort?"]
    assert vision_calls == ["data:image/png;base64,AAAA"]


def test_ocr_empty_falls_back_to_vision():
    vision_calls = []
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "   ",
        capture_fn=lambda region, edge: "data:image/png;base64,BBBB",
        vision_fn=lambda url: vision_calls.append(url) or "Explain how a hash table works",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    assert vision_calls == ["data:image/png;base64,BBBB"]
    assert submitted == ["Explain how a hash table works"]


def test_ocr_question_does_not_call_vision():
    def fail_if_called(url):
        raise AssertionError("vision should not be called when OCR succeeds")

    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "请简述 TCP 三次握手的过程",
        vision_fn=fail_if_called,
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    assert submitted == ["请简述 TCP 三次握手的过程"]


def test_no_vision_available_does_not_submit():
    def fail_ocr(region, edge):
        raise OcrUnavailableError("no ocr")

    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=fail_ocr,
        capture_fn=lambda region, edge: "data:image/png;base64,CCCC",
        vision_fn=lambda url: "",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    assert submitted == []


def test_deferred_submit_retries_on_next_poll():
    results = iter([None, True])
    attempts = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "请简述 TCP 三次握手的过程",
        vision_fn=lambda url: "",
        submit=lambda text: attempts.append(text) or next(results),
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    svc.poll_once()

    assert attempts == ["请简述 TCP 三次握手的过程"] * 2
    assert svc._last_submitted == "请简述 TCP 三次握手的过程"


def test_submit_failure_not_retried_for_same_text():
    reads = iter(["请简述 TCP 三次握手的过程"] * 4)
    attempts = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: next(reads),
        vision_fn=lambda url: "",
        submit=lambda text: attempts.append(text) or False,
        session_texts_fn=lambda: [],
        stable_reads=1,
    )

    svc.poll_once()
    svc.poll_once()
    svc.poll_once()
    assert len(attempts) == 1


def test_set_enabled_starts_and_stops_polling():
    submitted = []
    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "请简述 TCP 三次握手的过程",
        vision_fn=lambda url: "",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
        interval=0.01,
        stable_reads=1,
    )
    try:
        assert svc.set_enabled(True) is True
        assert svc.enabled is True
        import time

        deadline = time.time() + 1.0
        while time.time() < deadline and not submitted:
            time.sleep(0.01)
        assert submitted == ["请简述 TCP 三次握手的过程"]
    finally:
        assert svc.set_enabled(False) is True
        assert svc.enabled is False


def test_vision_extract_text_accepts_custom_prompt(monkeypatch):
    from services.llm import streaming

    captured = {}
    model = SimpleNamespace(supports_vision=True, api_key="sk-test", model="vision-model")

    class Completions:
        def create(self, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="提取的文字"))])

    client = SimpleNamespace(chat=SimpleNamespace(completions=Completions()))
    monkeypatch.setattr(streaming, "get_config", lambda: SimpleNamespace(models=[model]))
    monkeypatch.setattr(streaming, "get_client_for_model", lambda m: client)

    text = streaming.vision_extract_text(["data:image/png;base64,AAAA"], prompt="只识别题目文字")

    assert text == "提取的文字"
    assert captured["messages"][0]["content"][0]["text"] == "只识别题目文字"
