"""Streaming deadlines and cancellation without network or model access."""

import runpy
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace as S

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import services.llm.streaming as streaming


def _chunk(content=None, reasoning=None):
    return S(choices=[S(delta=S(content=content, reasoning_content=reasoning, reasoning=None))], usage=None)


class _Stream:
    def __init__(self, chunks=(), *, stall=False, interval=0.0, close_error=False):
        self.chunks = iter(chunks)
        self.stall = stall
        self.interval = interval
        self.close_error = close_error
        self.closed = threading.Event()
        self.reading = threading.Event()
        self.close_calls = 0

    def __iter__(self):
        return self

    def __next__(self):
        self.reading.set()
        if self.stall:
            self.closed.wait(1.8)
            raise StopIteration
        if self.interval and self.closed.wait(self.interval):
            raise OSError("response closed during read")
        if self.closed.is_set():
            raise StopIteration
        return next(self.chunks)

    def close(self):
        self.close_calls += 1
        self.closed.set()
        if self.close_error:
            raise OSError("close failed after unblocking read")


@pytest.fixture
def setup_stream(monkeypatch):
    model = S(name="fake", model="fake", supports_think=True, supports_vision=False,
              api_key="test", api_base_url="https://example.test/v1", enabled=True)
    cfg = S(think_mode=True, think_effort="high", max_tokens=16, temperature=0.2,
            models=[model], active_model=0, get_active_model=lambda: model)
    monkeypatch.setattr(streaming, "get_config", lambda: cfg)
    monkeypatch.setattr(streaming, "_broadcast_tokens", lambda: None)
    monkeypatch.setattr(streaming, "LLM_FIRST_CHUNK_TIMEOUT_SEC", 0.1, raising=False)
    monkeypatch.setattr(streaming, "LLM_TOTAL_TIMEOUT_SEC", 3.0, raising=False)
    return model


def _generate(model, entrypoint, **kwargs):
    messages = [{"role": "user", "content": "question"}]
    if entrypoint == "single":
        return streaming.chat_stream_single_model(model, messages, **kwargs)
    return streaming.chat_stream(messages, **kwargs)


@pytest.mark.parametrize("entrypoint", ["single", "multi"])
def test_stalled_first_chunk_raises_deadline(monkeypatch, setup_stream, entrypoint):
    response = _Stream(stall=True)
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    with pytest.raises(streaming.LLMError, match="首块响应超时"):
        list(_generate(setup_stream, entrypoint))
    assert response.close_calls == 1


@pytest.mark.parametrize("entrypoint", ["single", "multi"])
@pytest.mark.parametrize("close_error", [False, True])
def test_abort_unblocks_next_silently(monkeypatch, setup_stream, entrypoint, close_error):
    monkeypatch.setattr(streaming, "LLM_FIRST_CHUNK_TIMEOUT_SEC", 3.0)
    response = _Stream(stall=True, close_error=close_error)
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    abort = threading.Event()
    emitted = []
    errors = []

    def consume():
        try:
            emitted.extend(_generate(setup_stream, entrypoint, abort_check=abort.is_set))
        except Exception as error:
            errors.append(error)

    worker = threading.Thread(target=consume, daemon=True)
    worker.start()
    try:
        assert response.reading.wait(1.0)
        started = time.monotonic()
        abort.set()
        worker.join(1.2)
        assert not worker.is_alive(), "abort must interrupt a blocked next()"
        assert time.monotonic() - started <= 1.5
        assert errors == []
        assert emitted == []
        assert response.close_calls == 1
    finally:
        response.closed.set()
        worker.join(1.0)


@pytest.mark.parametrize("entrypoint", ["single", "multi"])
def test_total_deadline_despite_regular_chunks(monkeypatch, setup_stream, entrypoint):
    monkeypatch.setattr(streaming, "LLM_FIRST_CHUNK_TIMEOUT_SEC", 1.0)
    monkeypatch.setattr(streaming, "LLM_TOTAL_TIMEOUT_SEC", 0.3)
    response = _Stream([_chunk("part")] * 30, interval=0.04)
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    emitted = []
    with pytest.raises(streaming.LLMError, match="生成超时"):
        for chunk in _generate(setup_stream, entrypoint):
            emitted.append(chunk)
    assert 0 < len(emitted) < 30
    assert response.close_calls == 1


@pytest.mark.parametrize("entrypoint", ["single", "multi"])
def test_normal_stream_preserves_chunk_order(monkeypatch, setup_stream, entrypoint):
    response = _Stream([_chunk(), _chunk(reasoning="think"), _chunk("one"), _chunk("two")])
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    assert list(_generate(setup_stream, entrypoint)) == [("think", "think"), ("text", "one"), ("text", "two")]
    assert response.close_calls == 1


def test_response_close_compatibility(monkeypatch, setup_stream):
    response = _Stream(stall=True)

    class ResponseWrapper:
        def __init__(self):
            self.response = response

        def __iter__(self):
            return iter(response)

    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: ResponseWrapper())
    with pytest.raises(streaming.LLMError, match="首块响应超时"):
        list(_generate(setup_stream, "single"))
    assert response.close_calls == 1


@pytest.mark.parametrize("reasoning", [None, "hidden thinking"])
def test_only_nonempty_chunks_satisfy_first_deadline(monkeypatch, setup_stream, reasoning):
    monkeypatch.setattr(streaming, "LLM_TOTAL_TIMEOUT_SEC", 0.5)
    response = _Stream([_chunk(reasoning=reasoning)] * 30, interval=0.04)
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    expected = "生成超时" if reasoning else "首块响应超时"
    with pytest.raises(streaming.LLMError, match=expected):
        list(_generate(setup_stream, "single", override_think_mode=False))
    assert response.close_calls == 1


def test_consumer_close_releases_stream(monkeypatch, setup_stream):
    response = _Stream([_chunk("one"), _chunk("two")])
    monkeypatch.setattr(streaming, "_try_stream_with_model", lambda *_args: response)
    generator = _generate(setup_stream, "single")
    assert next(generator) == ("text", "one")
    generator.close()
    assert response.close_calls == 1


def test_http_fallback_closes_underlying_response(monkeypatch, setup_stream):
    response = _Stream(stall=True)

    class HTTPResponse:
        status_code = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self, decode_unicode=False):
            return iter(response)

        def close(self):
            response.close()

    def sdk_failure(**_kwargs):
        raise TypeError("unexpected by_alias")

    monkeypatch.setattr(streaming, "get_client_for_model", lambda *_args: S(chat=S(completions=S(create=sdk_failure))))
    monkeypatch.setattr(streaming, "_get_http_session", lambda: S(post=lambda *_args, **_kwargs: HTTPResponse()))
    with pytest.raises(streaming.LLMError, match="首块响应超时"):
        list(_generate(setup_stream, "single"))
    assert response.close_calls == 1


def test_http_fallback_consumer_close_releases_response(monkeypatch, setup_stream):
    lines = [
        b'data: {"choices":[{"delta":{"content":"first"}}]}',
        b'data: {"choices":[{"delta":{"content":"second"}}]}',
        b"data: [DONE]",
    ]

    class HTTPResponse:
        status_code = 200

        def __init__(self):
            self.close_calls = 0

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def iter_lines(self, decode_unicode=False):
            return iter(lines)

        def close(self):
            self.close_calls += 1

    response = HTTPResponse()

    def sdk_failure(**_kwargs):
        raise TypeError("unexpected by_alias")

    monkeypatch.setattr(streaming, "get_client_for_model", lambda *_args: S(chat=S(completions=S(create=sdk_failure))))
    monkeypatch.setattr(streaming, "_get_http_session", lambda: S(post=lambda *_args, **_kwargs: response))
    generator = _generate(setup_stream, "single")
    assert next(generator) == ("text", "first")

    generator.close()

    assert response.close_calls == 1


def test_http_stream_session_is_thread_local(monkeypatch, setup_stream):
    created = []

    class FakeSession:
        def __init__(self):
            created.append(self)

    monkeypatch.setattr(streaming, "_http_session_local", threading.local())
    monkeypatch.setattr(streaming.requests, "Session", FakeSession)

    first = streaming._get_http_session()
    assert streaming._get_http_session() is first

    results = []
    worker = threading.Thread(target=lambda: results.append(streaming._get_http_session()))
    worker.start()
    worker.join(2.0)

    assert not worker.is_alive()
    assert len(created) == 2
    assert results and results[0] is not first


def test_http_post_delegates_to_thread_local_session(monkeypatch):
    captured = {}
    sentinel = object()

    class FakeSession:
        def post(self, *args, **kwargs):
            captured["args"] = args
            captured["kwargs"] = kwargs
            return sentinel

    monkeypatch.setattr(streaming, "_get_http_session", lambda: FakeSession())

    result = streaming._http_post(
        "https://example.test/chat/completions",
        headers={"Authorization": "Bearer k"},
        json={"model": "m"},
        stream=True,
        timeout=(1, 2),
    )

    assert result is sentinel
    assert captured["args"] == ("https://example.test/chat/completions",)
    assert captured["kwargs"]["stream"] is True
    assert captured["kwargs"]["timeout"] == (1, 2)


def test_vision_http_uses_shared_post_and_closes_response(monkeypatch):
    calls = []
    events = []

    class FakeResponse:
        status_code = 200
        text = ""

        def __enter__(self):
            events.append("enter")
            return self

        def __exit__(self, *_args):
            events.append("exit")
            return False

        def json(self):
            return {"choices": [{"message": {"content": " 识别结果 "}}]}

    class FakeSession:
        def post(self, url, **kwargs):
            calls.append((url, kwargs))
            return FakeResponse()

    monkeypatch.setattr(streaming, "_get_http_session", lambda: FakeSession())
    monkeypatch.setattr(
        streaming.requests,
        "post",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("direct requests.post bypassed _http_post")),
    )
    model = S(api_base_url="https://example.test/v1", api_key="k", model="vision-model")
    messages = [{"role": "user", "content": "请识别"}]

    result = streaming._vision_via_http(model, messages)

    assert result == "识别结果"
    assert len(calls) == 1
    url, kwargs = calls[0]
    assert url == "https://example.test/v1/chat/completions"
    assert kwargs["timeout"] == (10, 120)
    assert kwargs["json"] == {
        "model": "vision-model",
        "messages": messages,
        "max_tokens": 4096,
        "temperature": 0,
    }
    assert events == ["enter", "exit"]


def test_vision_loop_reuses_thread_local_session(monkeypatch):
    sessions = []
    calls = []
    closed = []

    class FakeResponse:
        status_code = 200
        text = ""

        def __init__(self, index):
            self.index = index

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            closed.append(self.index)
            return False

        def json(self):
            return {"choices": [{"message": {"content": f" page-{self.index} "}}]}

    class FakeSession:
        def __init__(self):
            sessions.append(self)

        def post(self, url, **kwargs):
            calls.append((self, url, kwargs))
            return FakeResponse(len(calls))

    monkeypatch.setattr(streaming, "_http_session_local", threading.local())
    monkeypatch.setattr(streaming.requests, "Session", FakeSession)
    model = S(api_base_url="https://example.test/v1", api_key="k", model="vision-model")

    results = [
        streaming._vision_via_http(model, [{"role": "user", "content": f"page {i}"}])
        for i in range(3)
    ]

    assert results == ["page-1", "page-2", "page-3"]
    assert len(sessions) == 1
    assert [session for session, _, _ in calls] == [sessions[0]] * 3
    assert [url for _, url, _ in calls] == ["https://example.test/v1/chat/completions"] * 3
    assert [kwargs["json"]["messages"][0]["content"] for _, _, kwargs in calls] == [
        "page 0",
        "page 1",
        "page 2",
    ]
    assert closed == [1, 2, 3]


def test_client_has_explicit_timeouts_and_no_sdk_retries(monkeypatch, setup_stream):
    captured = {}

    def create_client(**kwargs):
        captured.update(kwargs)
        return S()

    monkeypatch.setattr(streaming, "_client_cache", {})
    monkeypatch.setattr(streaming, "OpenAI", create_client)
    monkeypatch.setattr(streaming, "LLM_CONNECT_TIMEOUT_SEC", 1.25, raising=False)
    monkeypatch.setattr(streaming, "LLM_READ_TIMEOUT_SEC", 2.5, raising=False)
    client = streaming.get_client_for_model(setup_stream)
    assert streaming.get_client_for_model(setup_stream) is client
    assert captured["max_retries"] == 0
    timeout = captured["timeout"]
    assert (timeout.connect, timeout.read, timeout.write, timeout.pool) == (1.25, 2.5, 2.5, 1.25)


@pytest.mark.parametrize("value, expected", [(None, (5.0, 90.0, 60.0, 240.0)),
                                            ("1.25", (1.25, 1.25, 1.25, 1.25)),
                                            ("invalid", (5.0, 90.0, 60.0, 240.0)),
                                            ("nan", (5.0, 90.0, 60.0, 240.0)),
                                            ("-1", (5.0, 90.0, 60.0, 240.0))])
def test_timeout_environment_overrides(monkeypatch, value, expected):
    names = ("LLM_CONNECT_TIMEOUT_SEC", "LLM_READ_TIMEOUT_SEC",
             "LLM_FIRST_CHUNK_TIMEOUT_SEC", "LLM_TOTAL_TIMEOUT_SEC")
    for name in names:
        if value is None:
            monkeypatch.delenv("IA_" + name, raising=False)
        else:
            monkeypatch.setenv("IA_" + name, value)
    namespace = runpy.run_path(streaming.__file__)
    assert tuple(namespace.get(name) for name in names) == expected
