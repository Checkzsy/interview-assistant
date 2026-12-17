import os
import sys
import threading
import time
from types import SimpleNamespace


def _wait_for(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services.screen_perception import service as service_module
from services.screen_perception.service import ScreenPerceptionService
from services.screen_perception.windows_ocr import OcrUnavailableError


def test_successful_empty_ocr_clears_service_error(monkeypatch):
    calls = 0

    def ocr(_region, _edge):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OcrUnavailableError("OCR unavailable")
        return ""

    svc = ScreenPerceptionService(
        ocr_fn=ocr,
        capture_fn=lambda _region, _edge: "image",
        vision_fn=lambda _image: "",
    )
    svc._enabled = True
    svc._generation = 1
    svc.poll_once(generation=1)
    assert "OCR unavailable" in svc.error

    svc.poll_once(generation=1)

    assert svc.error == ""


def test_disabling_service_clears_stale_error():
    svc = ScreenPerceptionService(ocr_fn=lambda _region, _edge: "")
    svc._error = "stale error"

    svc.set_enabled(False)

    assert svc.error == ""


def test_ocr_recovery_clears_service_error(monkeypatch):
    calls = 0
    submitted = []

    def ocr(_region, _edge):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OcrUnavailableError("OCR unavailable")
        return "How does a hash table work?"

    svc = ScreenPerceptionService(
        interval=0.01,
        stable_reads=1,
        ocr_fn=ocr,
        capture_fn=lambda _region, _edge: "image",
        vision_fn=lambda _image: "",
        submit=lambda _text: submitted.append(_text) or True,
    )

    svc._enabled = True
    svc._generation = 1
    svc.poll_once(generation=1)
    assert "OCR unavailable" in svc.error
    svc.poll_once(generation=1)

    assert submitted == ["How does a hash table work?"]
    assert svc.error == ""


def test_changing_screenshots_respect_configured_vision_cooldown(monkeypatch):
    """The configured `screen_vision_cooldown_sec` bounds vision calls."""
    from core import config as config_module

    class FakeClock:
        now = 100.0

        def monotonic(self):
            return self.now

        def advance(self, seconds):
            self.now += seconds

    clock = FakeClock()
    monkeypatch.setattr(service_module, "time", SimpleNamespace(monotonic=clock.monotonic))
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=1.0,
        ),
    )

    capture_count = 0
    vision_calls = []

    def capture(region, edge):
        nonlocal capture_count
        capture_count += 1
        return f"data:image/png;base64,{capture_count}"

    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "",
        capture_fn=capture,
        vision_fn=lambda image: vision_calls.append(image) or "",
    )

    svc._refresh_vision_settings()
    svc.poll_once()
    for _ in range(19):
        clock.advance(0.05)
        svc.poll_once()

    assert len(vision_calls) == 1
    clock.advance(0.051)
    svc.poll_once()
    assert len(vision_calls) == 2, "vision fallback did not resume after configured cooldown"


def test_failed_vision_calls_respect_configured_cooldown(monkeypatch):
    """Changing screenshots do not retry a failing vision provider every poll."""
    from core import config as config_module

    class FakeClock:
        now = 100.0

        def monotonic(self):
            return self.now

        def advance(self, seconds):
            self.now += seconds

    clock = FakeClock()
    monkeypatch.setattr(service_module, "time", SimpleNamespace(monotonic=clock.monotonic))
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=1.0,
        ),
    )

    capture_count = 0
    vision_calls = []

    def capture(region, edge):
        nonlocal capture_count
        capture_count += 1
        return f"data:image/png;base64,{capture_count}"

    def failing_vision(image):
        vision_calls.append(image)
        raise RuntimeError("provider down")

    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "",
        capture_fn=capture,
        vision_fn=failing_vision,
    )

    svc.poll_once()
    for _ in range(19):
        clock.advance(0.05)
        svc.poll_once()

    assert len(vision_calls) == 1
    clock.advance(0.051)
    svc.poll_once()
    assert len(vision_calls) == 2, "vision fallback did not resume after configured cooldown"


def test_failed_submit_retries_after_bounded_delay(monkeypatch):
    from core import config as config_module

    class FakeClock:
        now = 100.0

        def monotonic(self):
            return self.now

        def advance(self, seconds):
            self.now += seconds

    clock = FakeClock()
    monkeypatch.setattr(service_module, "time", SimpleNamespace(monotonic=clock.monotonic))
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=0.0,
        ),
    )

    submit_calls = []

    def submit(text):
        submit_calls.append(text)
        return len(submit_calls) > 1

    svc = ScreenPerceptionService(
        interval=0.1,
        stable_reads=1,
        ocr_fn=lambda region, edge: "What is the time complexity of quicksort?",
        submit=submit,
        session_texts_fn=lambda: [],
    )

    svc.poll_once()
    svc.poll_once()
    assert len(submit_calls) == 1, "failed submit retried before its delay elapsed"

    clock.advance(0.101)
    svc.poll_once()
    assert len(submit_calls) == 2, "failed submit remained permanently suppressed"

    svc.poll_once()
    assert len(submit_calls) == 2, "successfully submitted question was submitted again"


def test_disabling_during_blocked_vision_prevents_late_submit(monkeypatch):
    from core import config as config_module

    entered = threading.Event()
    release = threading.Event()
    submitted = []
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=0.0,
        ),
    )

    def blocked_vision(image):
        entered.set()
        if not release.wait(timeout=5):
            raise TimeoutError("test did not release blocked vision call")
        return "What is the time complexity of quicksort?"

    svc = ScreenPerceptionService(
        interval=0.05,
        stable_reads=1,
        ocr_fn=lambda region, edge: "",
        capture_fn=lambda region, edge: "data:image/png;base64,blocked",
        vision_fn=blocked_vision,
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
    )
    svc._shutdown_ocr = lambda: None
    old_thread = None

    try:
        assert svc.set_enabled(True)
        old_thread = svc._thread
        assert old_thread is not None
        assert entered.wait(timeout=2), "poll worker never entered the blocked vision call"

        assert svc.set_enabled(False)
        release.set()
        old_thread.join(timeout=2)
        assert not old_thread.is_alive(), "disabled poll worker did not exit"
        assert submitted == [], "a result from an in-flight vision call was submitted after disable"
    finally:
        release.set()
        if svc.enabled:
            svc.set_enabled(False)
        if old_thread is not None:
            old_thread.join(timeout=2)


def test_reenable_restarts_after_old_worker_exits(monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    poll_count = 0
    lock = threading.Lock()

    def blocked_ocr(region, edge):
        nonlocal poll_count
        with lock:
            poll_count += 1
            current_count = poll_count
        if current_count == 1:
            entered.set()
            release.wait(timeout=3)
        return ""

    svc = ScreenPerceptionService(interval=0.01, ocr_fn=blocked_ocr)
    try:
        assert svc.set_enabled(True)
        first_thread = svc._thread
        assert entered.wait(timeout=2)
        assert svc.set_enabled(False)
        assert svc.set_enabled(True)
        assert svc.enabled is True
        release.set()
        assert _wait_for(lambda: poll_count >= 2)
        assert svc._thread is not first_thread
        assert svc._thread is not None and svc._thread.is_alive()
    finally:
        release.set()
        svc.set_enabled(False)
        thread = svc._thread
        if thread is not None:
            thread.join(timeout=2)


def test_reenable_does_not_start_a_second_poll_thread_while_old_thread_is_blocked(monkeypatch):
    from core import config as config_module

    entered = threading.Event()
    release = threading.Event()
    monkeypatch.setattr(
        config_module,
        "get_config",
        lambda: SimpleNamespace(
            screen_capture_region="left_half",
            screen_capture_max_long_edge=1600,
            screen_vision_cooldown_sec=0.0,
        ),
    )

    def blocked_vision(image):
        entered.set()
        if not release.wait(timeout=5):
            raise TimeoutError("test did not release blocked vision call")
        return ""

    svc = ScreenPerceptionService(
        interval=0.05,
        ocr_fn=lambda region, edge: "",
        capture_fn=lambda region, edge: "data:image/png;base64,blocked",
        vision_fn=blocked_vision,
    )
    svc._shutdown_ocr = lambda: None
    old_thread = None
    new_thread = None

    try:
        assert svc.set_enabled(True)
        old_thread = svc._thread
        assert old_thread is not None
        assert entered.wait(timeout=2), "poll worker never entered the blocked vision call"

        assert svc.set_enabled(False)
        assert old_thread.is_alive(), "test expected the timed-out poll worker to remain blocked"
        assert svc.set_enabled(True)
        new_thread = svc._thread

        assert new_thread is old_thread, "re-enable should defer restart until the old worker exits"
        assert not (new_thread is not None and new_thread is not old_thread and new_thread.is_alive())

        release.set()
        assert _wait_for(lambda: svc._thread is not old_thread)
        replacement = svc._thread
        assert replacement is not None and replacement.is_alive()
        assert replacement is not old_thread
        new_thread = replacement
    finally:
        release.set()
        if svc.enabled:
            svc.set_enabled(False)
        for thread in (old_thread, new_thread):
            if thread is not None:
                thread.join(timeout=2)


def test_default_vision_fallback_skips_capture_when_no_vision_model_is_enabled(monkeypatch):
    import services.llm as llm

    capture_calls = []
    vision_calls = []
    submitted = []
    monkeypatch.setattr(llm, "has_vision_model", lambda: False)
    monkeypatch.setattr(
        llm,
        "vision_extract_text",
        lambda *args, **kwargs: vision_calls.append((args, kwargs)) or "",
    )

    svc = ScreenPerceptionService(
        ocr_fn=lambda region, edge: "",
        capture_fn=lambda region, edge: capture_calls.append((region, edge))
        or "data:image/png;base64,no-vision-model",
        submit=lambda text: submitted.append(text) or True,
        session_texts_fn=lambda: [],
    )

    svc.poll_once()

    assert capture_calls == [], "screen capture should be skipped when no enabled vision model exists"
    assert vision_calls == [], "vision extraction ran despite there being no enabled vision model"
    assert submitted == []
