"""屏幕感知后台服务：定期截图 → OCR/视觉兜底 → 稳定且新的题目自动提交作答。"""

from __future__ import annotations

import hashlib
import threading
import time

from core.logger import get_logger
from .detector import is_duplicate_text, looks_like_question, normalize_screen_text

_log = get_logger("screen_perception")

_SHUTDOWN_JOIN_TIMEOUT = 1.0


def _default_ocr(region: str, max_long_edge: int) -> str:
    from .windows_ocr import recognize_region

    return recognize_region(region, max_long_edge)


def _default_capture(region: str, max_long_edge: int) -> str:
    from services.capture import capture_primary_region_data_url

    return capture_primary_region_data_url(region, max_long_edge)


def _default_vision(data_url: str) -> str:
    from services.llm import has_vision_model, vision_extract_text, SCREEN_PERCEPTION_PROMPT

    if not has_vision_model():
        return ""
    return vision_extract_text([data_url], prompt=SCREEN_PERCEPTION_PROMPT)


def _default_session_texts() -> list[str]:
    from core.session import get_session

    session = get_session()
    texts: list[str] = []
    for qa in session.qa_pairs[-30:]:
        if qa.question:
            texts.append(qa.question)
        if qa.answer:
            texts.append(qa.answer)
    texts.extend(session.transcription_history[-10:])
    return texts


class ScreenPerceptionService:
    def __init__(
        self,
        *,
        interval: float = 1.5,
        stable_reads: int = 2,
        ocr_fn=None,
        capture_fn=None,
        vision_fn=None,
        submit=None,
        session_texts_fn=None,
    ):
        self._interval = max(0.05, float(interval))
        self._stable_reads = max(1, int(stable_reads))
        self._ocr_fn = ocr_fn or _default_ocr
        self._capture_fn = capture_fn or _default_capture
        self._vision_fn = vision_fn or _default_vision
        self._submit = submit
        self._session_texts_fn = session_texts_fn or _default_session_texts

        self._lock = threading.Lock()
        self._enabled = False
        self._stop = threading.Event()
        self._generation = 0
        self._thread: threading.Thread | None = None
        self._pending_restart = False
        self._last_vision_at = float("-inf")
        self._vision_cooldown = 30.0
        self._custom_vision = vision_fn is not None
        self._vision_model_available = False
        self._raw_text: str = ""
        self._error = ""
        self._pending_text = ""
        self._pending_count = 0
        self._last_submitted = ""
        self._failed_text = ""
        self._failed_at = float("-inf")
        self._vision_hash = ""
        self._vision_text = ""

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def error(self) -> str:
        return self._error

    def configure(self, *, submit=None) -> None:
        if submit is not None:
            self._submit = submit

    def set_enabled(self, enabled: bool) -> bool:
        enabled = bool(enabled)
        with self._lock:
            if not enabled:
                if self._enabled:
                    self._enabled = False
                    self._generation += 1
                self._pending_restart = False
                self._stop.set()
                self._error = ""
                return True
            if self._enabled:
                return True
            if self._thread is not None and self._thread.is_alive():
                self._enabled = True
                self._pending_restart = True
                return True
            self._enabled = True
            self._pending_restart = False
            self._refresh_vision_settings()
            return self._start_worker_locked()

    def _start_worker_locked(self) -> bool:
        self._reset_state()
        self._generation += 1
        self._stop = threading.Event()
        thread = threading.Thread(
            target=self._run,
            args=(self._stop, self._generation),
            name="ia-screen-perception",
            daemon=True,
        )
        self._thread = thread
        try:
            thread.start()
        except Exception as exc:
            self._enabled = False
            self._thread = None
            self._error = str(exc)
            return False
        return True

    def _shutdown_ocr(self) -> None:
        try:
            from .windows_ocr import shutdown as _ocr_shutdown

            _ocr_shutdown()
        except Exception:
            pass

    def shutdown(self) -> None:
        self.set_enabled(False)
        with self._lock:
            thread = self._thread
        self._shutdown_ocr()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=_SHUTDOWN_JOIN_TIMEOUT)
        if thread is not None and thread.is_alive():
            _log.warning("screen perception worker is still running after OCR shutdown")

    def _reset_state(self) -> None:
        self._error = ""
        self._pending_text = ""
        self._pending_count = 0
        self._last_submitted = ""
        self._failed_text = ""
        self._failed_at = float("-inf")
        self._vision_hash = ""
        self._vision_text = ""
        self._last_vision_at = float("-inf")

    def _is_current(self, generation: int) -> bool:
        with self._lock:
            return self._enabled and self._generation == generation

    def _refresh_vision_settings(self, cfg=None) -> None:
        if cfg is None:
            from core.config import get_config

            cfg = get_config()
        self._vision_cooldown = max(
            0.0, float(getattr(cfg, "screen_vision_cooldown_sec", 30.0))
        )
        if self._custom_vision:
            self._vision_model_available = True
            return
        try:
            from services import llm

            self._vision_model_available = bool(llm.has_vision_model())
        except Exception:
            self._vision_model_available = False

    def _run(self, stop: threading.Event, generation: int) -> None:
        try:
            while not stop.is_set() and self._is_current(generation):
                try:
                    from core.config import get_config

                    cfg = get_config()
                    self._refresh_vision_settings(cfg)
                    self.poll_once(
                        getattr(cfg, "screen_capture_region", "left_half"),
                        getattr(cfg, "screen_capture_max_long_edge", 1600),
                        generation=generation,
                    )
                except Exception as exc:  # 屏幕采集/OCR 失败不应终止循环
                    if self._is_current(generation):
                        self._error = f"{type(exc).__name__}: {exc}"
                        _log.debug("screen perception poll failed: %s", self._error)
                stop.wait(self._interval)
        finally:
            with self._lock:
                if self._thread is threading.current_thread():
                    self._thread = None
                if self._pending_restart and self._enabled:
                    self._pending_restart = False
                    self._start_worker_locked()

    def _vision_fallback(
        self, region: str, max_long_edge: int, generation: int | None
    ) -> str:
        self._refresh_vision_settings()
        if not self._custom_vision and not self._vision_model_available:
            return ""
        if generation is not None and not self._is_current(generation):
            return ""
        try:
            data_url = self._capture_fn(region, max_long_edge)
        except Exception as exc:
            if generation is None or self._is_current(generation):
                self._error = f"{type(exc).__name__}: {exc}"
            return ""
        if generation is not None and not self._is_current(generation):
            return ""
        if not data_url:
            return ""
        digest = hashlib.sha256(str(data_url).encode("utf-8")).hexdigest()
        if digest == self._vision_hash:
            return self._vision_text
        now = time.monotonic()
        if now - self._last_vision_at < self._vision_cooldown:
            return ""
        self._last_vision_at = now
        try:
            text = str(self._vision_fn(data_url) or "")
        except Exception as exc:
            if generation is None or self._is_current(generation):
                self._error = f"{type(exc).__name__}: {exc}"
            return ""
        if generation is not None and not self._is_current(generation):
            return ""
        if generation is None and self._enabled:
            return ""
        self._vision_hash = digest
        self._vision_text = text
        return text

    def poll_once(
        self,
        region: str = "left_half",
        max_long_edge: int = 1600,
        *,
        generation: int | None = None,
    ) -> None:
        def current() -> bool:
            return generation is None or self._is_current(generation)

        if not current():
            return
        if generation is None:
            self._error = ""
        text = ""
        ocr_error = False
        try:
            text = str(self._ocr_fn(region, max_long_edge) or "")
        except Exception as exc:
            ocr_error = True
            if current():
                self._error = f"{type(exc).__name__}: {exc}"
        if not current():
            return
        if not ocr_error:
            with self._lock:
                if generation is None or self._generation == generation:
                    self._error = ""
        try:
            self._refresh_vision_settings()
        except Exception:
            pass
        normalized = normalize_screen_text(text)
        if not normalized:
            fallback = normalize_screen_text(
                self._vision_fallback(region, max_long_edge, generation)
            )
            if not current():
                return
            if fallback:
                normalized = fallback
                with self._lock:
                    if generation is None or self._generation == generation:
                        self._error = ""
        if not current():
            return
        if not normalized or not looks_like_question(normalized):
            self._pending_text = ""
            self._pending_count = 0
            return

        if normalized == self._pending_text:
            self._pending_count += 1
        else:
            self._pending_text = normalized
            self._pending_count = 1
        if self._pending_count < self._stable_reads:
            return
        if not current():
            return

        raw_text = normalized
        try:
            from core.config import get_config

            prompt_limit = max(
                1,
                int(getattr(get_config(), "screen_perception_max_text_chars", 4000)),
            )
        except Exception:
            prompt_limit = 4000
        prompt_text = raw_text[:prompt_limit]

        if is_duplicate_text(normalized, self._last_submitted):
            return
        if normalized == self._failed_text and time.monotonic() - self._failed_at < self._interval:
            return
        try:
            existing = self._session_texts_fn() or []
        except Exception:
            existing = []
        if not current():
            return
        if any(is_duplicate_text(normalized, str(item or "")) for item in existing if item):
            return
        submit = self._submit
        if submit is None or not current():
            return
        try:
            # submit is a non-blocking enqueue callback; keep it atomic with disable.
            with self._lock:
                if generation is not None and not (
                    self._enabled and self._generation == generation
                ):
                    return
                ok = submit(prompt_text)
        except Exception as exc:
            if current():
                self._error = f"{type(exc).__name__}: {exc}"
            ok = False
        if not current() or ok is None:
            return
        if ok:
            self._last_submitted = raw_text
            self._failed_text = ""
            self._failed_at = float("-inf")
        else:
            self._failed_text = raw_text
            self._failed_at = time.monotonic()


screen_perception_service = ScreenPerceptionService()
