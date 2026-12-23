from __future__ import annotations

import asyncio
import contextlib
import importlib
import json
import time
from collections import deque
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

ws_mod = importlib.import_module("api.realtime.ws")


@pytest.fixture(autouse=True)
def _isolated_ws_state(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "ws_clients", set())
    monkeypatch.setattr(ws_mod, "_client_states", {})
    monkeypatch.setattr(ws_mod, "_msg_queue", None)
    monkeypatch.setattr(ws_mod, "_loop", None)
    monkeypatch.setattr(ws_mod, "_broadcast_drop_count", 0)
    monkeypatch.setattr(ws_mod, "_global_seq", 0)
    monkeypatch.setattr(ws_mod, "_replay_buffer", deque(maxlen=ws_mod.REPLAY_MAX))
    monkeypatch.setattr(ws_mod, "_shutting_down", False)


async def _wait_for(predicate, timeout: float = 2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.005)
    raise AssertionError("condition was not met in time")


async def _cancel(task: asyncio.Task):
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


class FakeWS:
    def __init__(self):
        self.sent: list[dict] = []
        self.closed: list[tuple[int, str | None]] = []

    async def send_json(self, data: dict):
        self.sent.append(data)

    async def close(self, code: int = 1000, reason: str | None = None):
        self.closed.append((code, reason))


class GatedWS(FakeWS):
    """A client whose write path blocks until the test releases the gate."""

    def __init__(self):
        super().__init__()
        self.gate = asyncio.Event()

    async def send_json(self, data: dict):
        await self.gate.wait()
        self.sent.append(data)


class StartedGatedWS(GatedWS):
    def __init__(self):
        super().__init__()
        self.started = asyncio.Event()

    async def send_json(self, data: dict):
        self.started.set()
        await super().send_json(data)


class GatedCloseWS(FakeWS):
    def __init__(self, started: list["GatedCloseWS"], gate: asyncio.Event):
        super().__init__()
        self.started = started
        self.gate = gate

    async def close(self, code: int = 1000, reason: str | None = None):
        self.started.append(self)
        await self.gate.wait()
        await super().close(code, reason)


class CancelOnceWS(StartedGatedWS):
    def __init__(self):
        super().__init__()
        self.cancel_count = 0
        self.release_after_cancel = asyncio.Event()

    async def send_json(self, data: dict):
        self.started.set()
        try:
            await self.gate.wait()
        except asyncio.CancelledError:
            self.cancel_count += 1
            if self.cancel_count == 1:
                await self.release_after_cancel.wait()
                self.sent.append(data)
                return
            raise


class FailingWS(FakeWS):
    async def send_json(self, data: dict):
        raise RuntimeError("send failed")


class ScriptedWS(FakeWS):
    """Minimal Starlette stand-in that feeds scripted client frames to the endpoint."""

    def __init__(
        self,
        incoming=(),
        *,
        protocol: str | None = None,
        last_seq: int | None = None,
        expect_frames: int = 0,
    ):
        super().__init__()
        self.client = SimpleNamespace(host="127.0.0.1")
        self.query_params: dict[str, str] = {}
        if protocol is not None:
            self.query_params["protocol"] = protocol
        if last_seq is not None:
            self.query_params["last_seq"] = str(last_seq)
        self.headers: dict[str, str] = {}
        self.incoming: asyncio.Queue = asyncio.Queue()
        for item in incoming:
            self.incoming.put_nowait(item)
        self.expect_frames = expect_frames
        self.acked_seq: int | None = None

    async def accept(self):
        return None

    async def receive_text(self):
        item = await self.incoming.get()
        if item == "__barrier__":
            await _wait_for(lambda: len(self.sent) >= self.expect_frames)
            state = ws_mod._client_states.get(self)
            self.acked_seq = state.acked_seq if state else None
            raise ws_mod.WebSocketDisconnect()
        if item is None:
            state = ws_mod._client_states.get(self)
            self.acked_seq = state.acked_seq if state else None
            raise ws_mod.WebSocketDisconnect()
        return json.dumps(item)


def _fixed_snapshot() -> dict:
    return {"type": "init", "stt_loaded": False, "transcriptions": []}


def test_unregister_awaits_sender_cancellation(monkeypatch: pytest.MonkeyPatch):
    async def scenario():
        ws = StartedGatedWS()
        state = await ws_mod._register_client(ws)
        state.queue.put_nowait({"type": "answer_chunk"})
        await ws.started.wait()

        await ws_mod._unregister_client(ws)

        assert state.sender_task is not None
        assert state.sender_task.done()
        assert asyncio.all_tasks() == {asyncio.current_task()}

    monkeypatch.setattr(ws_mod, "SEND_TIMEOUT", 0.01)
    asyncio.run(scenario())


def test_stop_sender_bounds_a_sender_that_swallows_cancellation(monkeypatch: pytest.MonkeyPatch):
    async def scenario():
        ws = CancelOnceWS()
        state = await ws_mod._register_client(ws)
        state.queue.put_nowait({"type": "answer_chunk"})
        await ws.started.wait()

        monkeypatch.setattr(ws_mod, "SEND_TIMEOUT", 0.01)
        started = time.monotonic()
        await ws_mod._stop_sender(state)
        elapsed = time.monotonic() - started

        assert elapsed < 0.1
        assert state.sender_task is not None
        assert not state.sender_task.done()
        ws.release_after_cancel.set()
        await asyncio.wait_for(state.sender_task, timeout=0.1)

    asyncio.run(scenario())


def test_shutdown_clients_closes_clients_concurrently_and_idempotently():
    async def scenario():
        gate = asyncio.Event()
        started: list[GatedCloseWS] = []
        clients = [GatedCloseWS(started, gate) for _ in range(3)]
        for ws in clients:
            await ws_mod._register_client(ws, start_sender=False)

        first = asyncio.create_task(ws_mod.shutdown_clients())
        await _wait_for(lambda: len(started) == len(clients))
        second = asyncio.create_task(ws_mod.shutdown_clients())
        gate.set()
        await asyncio.gather(first, second)
        await ws_mod.shutdown_clients()

        assert all(ws.closed == [(1001, None)] for ws in clients)
        assert not ws_mod.ws_clients
        assert not ws_mod._client_states

    asyncio.run(scenario())


def test_registration_is_rejected_during_shutdown_and_init_resets_state():
    async def scenario():
        gate = asyncio.Event()
        started: list[GatedCloseWS] = []
        existing = GatedCloseWS(started, gate)
        await ws_mod._register_client(existing, start_sender=False)

        shutdown = asyncio.create_task(ws_mod.shutdown_clients())
        await _wait_for(lambda: started == [existing])

        late = FakeWS()
        with pytest.raises(ws_mod.WebSocketDisconnect):
            await ws_mod._register_client(late, start_sender=False)
        assert late.closed == [(1001, None)]
        assert late not in ws_mod.ws_clients
        assert late not in ws_mod._client_states

        gate.set()
        await shutdown
        assert existing.closed == [(1001, None)]

        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        assert not ws_mod._shutting_down

    asyncio.run(scenario())


def test_broadcast_after_event_loop_closed_is_ignored():
    async def initialize():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        return queue

    queue = asyncio.run(initialize())

    ws_mod.broadcast({"type": "answer_chunk", "index": 0})
    assert queue.empty()


def test_broadcast_and_enqueue_after_shutdown_with_open_loop_are_ignored():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)

        await ws_mod.shutdown_clients()
        ws_mod.broadcast({"type": "answer_chunk", "index": 0})
        ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": 1})
        await asyncio.sleep(0)

        assert queue.empty()

    asyncio.run(scenario())


def test_queued_broadcast_callback_cannot_enqueue_after_reinit():
    async def scenario():
        first_queue: asyncio.Queue = asyncio.Queue()
        second_queue: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()
        ws_mod.init_broadcast(loop, first_queue)

        ws_mod.broadcast({"type": "answer_chunk", "index": 0})
        ws_mod.init_broadcast(loop, second_queue)
        await asyncio.sleep(0)

        assert first_queue.empty()
        assert second_queue.empty()

    asyncio.run(scenario())


def test_legacy_events_unchanged_and_v2_events_get_monotonic_seq():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        legacy = FakeWS()
        v2 = FakeWS()
        await ws_mod._register_client(legacy)
        await ws_mod._register_client(v2, protocol_v2=True)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(20):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: len(v2.sent) == 20 and len(legacy.sent) == 20)
        finally:
            await _cancel(dispatcher)
            await ws_mod._unregister_client(legacy)
            await ws_mod._unregister_client(v2)

        assert [frame["index"] for frame in legacy.sent] == list(range(20))
        assert all("seq" not in frame for frame in legacy.sent)
        assert [frame["event_seq"] for frame in v2.sent] == list(range(1, 21))
        assert [frame["index"] for frame in v2.sent] == list(range(20))

    asyncio.run(scenario())


def test_dispatcher_advances_seq_and_replay_buffer_without_clients():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(3):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 3)
        finally:
            await _cancel(dispatcher)

        assert [event["event_seq"] for event in ws_mod._replay_buffer] == [1, 2, 3]
        assert list(ws_mod.ws_clients) == []

    asyncio.run(scenario())


def test_translation_row_seq_survives_v2_live_replay_and_legacy():
    async def scenario():
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        legacy, live = FakeWS(), FakeWS()
        await ws_mod._register_client(legacy)
        await ws_mod._register_client(live, protocol_v2=True)
        events = [
            {"type": "transcription_translated", "seq": 7, "text": "你好"},
            {"type": "transcription_translate_error", "seq": 7},
        ]
        legacy_bytes = [json.dumps(event, ensure_ascii=False).encode() for event in events]
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for event in events:
                ws_mod.broadcast(event)
            await _wait_for(lambda: len(live.sent) == 2 and len(legacy.sent) == 2)

            expected = [
                {"type": "transcription_translated", "seq": 7, "text": "你好", "event_seq": 1},
                {"type": "transcription_translate_error", "seq": 7, "event_seq": 2},
            ]
            assert live.sent == expected
            assert [json.dumps(event, ensure_ascii=False).encode() for event in legacy.sent] == legacy_bytes
            assert [json.dumps(event, ensure_ascii=False).encode() for event in events] == legacy_bytes

            replay = FakeWS()
            assert await ws_mod._send_v2_prelude(replay, last_seq=0, snapshot=_fixed_snapshot())
            assert replay.sent == [{"type": "hello_ack", "protocol": 2, "event_seq": 2}, *expected]
        finally:
            await _cancel(dispatcher)
            await ws_mod._unregister_client(legacy)
            await ws_mod._unregister_client(live)

    asyncio.run(scenario())


def test_slow_client_is_isolated_from_fast_client():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        slow = GatedWS()
        fast = FakeWS()
        await ws_mod._register_client(slow)
        await ws_mod._register_client(fast, protocol_v2=True)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(10):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: len(fast.sent) == 10, timeout=1.0)
            assert slow.sent == []
        finally:
            slow.gate.set()
            await _cancel(dispatcher)
            await ws_mod._unregister_client(slow)
            await ws_mod._unregister_client(fast)

        assert [frame["index"] for frame in fast.sent] == list(range(10))
        assert [frame["event_seq"] for frame in fast.sent] == list(range(1, 11))

    asyncio.run(scenario())


def test_outbound_queue_drops_ordinary_when_full_but_keeps_terminal():
    async def scenario():
        queue = ws_mod._OutboundQueue(maxsize=3)
        assert queue.put_nowait({"type": "answer_chunk", "index": 0})
        assert queue.put_nowait({"type": "answer_chunk", "index": 1})
        assert queue.put_nowait({"type": "answer_chunk", "index": 2})
        assert not queue.put_nowait({"type": "answer_chunk", "index": 3})
        assert queue.put_nowait({"type": "answer_done", "answer": "final"}, critical=True)

        frames = [await queue.get() for _ in range(3)]
        assert [frame["type"] for frame in frames] == ["answer_chunk", "answer_chunk", "answer_done"]
        assert [frame.get("index") for frame in frames[:2]] == [1, 2]

    asyncio.run(scenario())


def test_outbound_queue_all_critical_evicts_oldest_and_stays_bounded():
    async def scenario():
        queue = ws_mod._OutboundQueue(maxsize=2)
        assert queue.put_nowait({"type": "answer_done", "answer": "old"}, critical=True)
        assert queue.put_nowait({"type": "answer_error", "error": "boom"}, critical=True)
        assert queue.put_nowait({"type": "answer_cancelled"}, critical=True)

        frames = [await queue.get() for _ in range(2)]
        assert [frame["type"] for frame in frames] == ["answer_error", "answer_cancelled"]

    asyncio.run(scenario())


@pytest.mark.parametrize("event_type", ["answer_done", "answer_error", "answer_cancelled"])
def test_terminal_event_type_is_protected(event_type: str):
    assert ws_mod._is_terminal_event({"type": event_type})


@pytest.mark.parametrize("event_type", ["answer_chunk", "answer_start", "ping", "pong"])
def test_non_terminal_event_type_is_not_protected(event_type: str):
    assert not ws_mod._is_terminal_event({"type": event_type})


def test_control_frames_do_not_evict_terminal_events():
    async def scenario():
        queue = ws_mod._OutboundQueue(maxsize=2)
        assert queue.put_nowait({"type": "answer_done", "answer": "final"}, critical=True)
        assert queue.put_nowait({"type": "answer_error", "error": "boom"}, critical=True)
        assert not queue.put_nowait({"type": "ping"})

        frames = [await queue.get() for _ in range(2)]
        assert [frame["type"] for frame in frames] == ["answer_done", "answer_error"]

    asyncio.run(scenario())


def test_terminal_event_survives_full_client_queue(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "CLIENT_QUEUE_MAX", 2)

    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        slow = GatedWS()
        state = await ws_mod._register_client(slow)
        await asyncio.sleep(0)  # let the sender task block on the empty queue
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(5):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 5)
            await _wait_for(
                lambda: len(state.queue._items) == 1 and state.queue._items[0][0].get("index") == 1
            )
            ws_mod._enqueue_broadcast({"type": "answer_done", "answer": "final"})
            await _wait_for(lambda: any(item[0].get("type") == "answer_done" for item in state.queue._items))
            slow.gate.set()
            await _wait_for(lambda: len(slow.sent) == 3, timeout=1.0)
        finally:
            slow.gate.set()
            await _cancel(dispatcher)
            await ws_mod._unregister_client(slow)

        assert [frame["type"] for frame in slow.sent] == ["answer_chunk", "answer_chunk", "answer_done"]
        assert [frame.get("index") for frame in slow.sent[:2]] == [0, 1]

    asyncio.run(scenario())


def test_send_failure_closes_client_with_1011_and_unregisters():
    async def scenario():
        ws = FailingWS()
        state = await ws_mod._register_client(ws)
        state.queue.put_nowait({"type": "answer_chunk"}, critical=True)
        await _wait_for(lambda: ws not in ws_mod.ws_clients)
        assert ws not in ws_mod._client_states
        assert ws.closed == [(1011, None)]

    asyncio.run(scenario())


def test_unregister_cancels_sender_and_leaves_no_task():
    async def scenario():
        ws = FakeWS()
        state = await ws_mod._register_client(ws)
        sender = state.sender_task
        assert sender is not None and not sender.done()

        await ws_mod._unregister_client(ws)
        await asyncio.sleep(0)

        assert ws not in ws_mod.ws_clients
        assert ws not in ws_mod._client_states
        assert sender.done()
        assert asyncio.all_tasks() == {asyncio.current_task()}

    asyncio.run(scenario())


def test_shutdown_clients_closes_and_cancels_all():
    async def scenario():
        first, second = FakeWS(), FakeWS()
        first_state = await ws_mod._register_client(first)
        second_state = await ws_mod._register_client(second)

        await ws_mod.shutdown_clients()

        assert ws_mod.ws_clients == set()
        assert ws_mod._client_states == {}
        assert first.closed == [(1001, None)]
        assert second.closed == [(1001, None)]
        assert first_state.sender_task.done()
        assert second_state.sender_task.done()

    asyncio.run(scenario())


def test_heartbeat_pings_live_client_and_closes_stale_client(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "HEARTBEAT_INTERVAL", 0.02)
    monkeypatch.setattr(ws_mod, "HEARTBEAT_TIMEOUT", 0.2)

    async def scenario():
        live, stale = FakeWS(), FakeWS()
        await ws_mod._register_client(live)
        await ws_mod._register_client(stale)
        now = time.monotonic()
        live._ia_last_pong = now
        stale._ia_last_pong = now - 100
        heartbeat = asyncio.create_task(ws_mod.ws_heartbeat())
        try:
            await _wait_for(lambda: any(frame["type"] == "ping" for frame in live.sent))
            await _wait_for(lambda: stale not in ws_mod.ws_clients)
            live_still_registered = live in ws_mod.ws_clients
            await _wait_for(lambda: stale.closed == [(1001, None)])
        finally:
            await _cancel(heartbeat)
            await ws_mod._unregister_client(live)
            await ws_mod._unregister_client(stale)

        assert live_still_registered

    asyncio.run(scenario())


def test_global_queue_full_drops_ordinary_event():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue(maxsize=1)
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": 0})
        ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": 1})

        assert ws_mod._broadcast_drop_count == 1
        assert queue.qsize() == 1
        assert queue.get_nowait()["index"] == 0

    asyncio.run(scenario())


def test_global_queue_full_keeps_terminal_event():
    async def scenario():
        queue: asyncio.Queue = asyncio.Queue(maxsize=1)
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": 0})
        ws_mod._enqueue_broadcast({"type": "answer_done", "answer": "final"})

        assert ws_mod._broadcast_drop_count == 0
        assert queue.qsize() == 1
        assert queue.get_nowait()["type"] == "answer_done"

    asyncio.run(scenario())


def test_replay_after_returns_none_or_in_window_events():
    async def scenario():
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        for index in range(5):
            ws_mod._next_seq_event({"type": "answer_chunk", "index": index})

        assert ws_mod._replay_after(5) == ("none", [])
        assert ws_mod._replay_after(6) == ("resync", [])
        mode, events = ws_mod._replay_after(2)
        assert mode == "replay"
        assert [event["event_seq"] for event in events] == [3, 4, 5]
        assert [event["index"] for event in events] == [2, 3, 4]

    asyncio.run(scenario())


def test_replay_after_resyncs_when_window_is_exceeded(monkeypatch: pytest.MonkeyPatch):
    async def scenario():
        monkeypatch.setattr(ws_mod, "_replay_buffer", deque(maxlen=2))
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        for index in range(5):
            ws_mod._next_seq_event({"type": "answer_chunk", "index": index})

        assert [event["event_seq"] for event in ws_mod._replay_buffer] == [4, 5]
        assert ws_mod._replay_after(1) == ("resync", [])
        assert ws_mod._replay_after(0) == ("resync", [])

    asyncio.run(scenario())


def test_v2_prelude_for_new_client_is_init_then_hello_ack():
    async def scenario():
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        for index in range(2):
            ws_mod._next_seq_event({"type": "answer_chunk", "index": index})
        ws = FakeWS()
        snapshot = _fixed_snapshot()

        assert await ws_mod._send_v2_prelude(ws, last_seq=None, snapshot=snapshot)

        assert ws.sent[0] == snapshot
        assert ws.sent[1] == {"type": "hello_ack", "protocol": 2, "event_seq": 2}

    asyncio.run(scenario())


def test_v2_prelude_replays_after_last_seq_without_init():
    async def scenario():
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        for index in range(5):
            ws_mod._next_seq_event({"type": "answer_chunk", "index": index})
        ws = FakeWS()

        assert await ws_mod._send_v2_prelude(ws, last_seq=2, snapshot=_fixed_snapshot())

        assert ws.sent[0] == {"type": "hello_ack", "protocol": 2, "event_seq": 5}
        assert [frame["event_seq"] for frame in ws.sent[1:]] == [3, 4, 5]
        assert all(frame["type"] == "answer_chunk" for frame in ws.sent[1:])

    asyncio.run(scenario())


def test_v2_prelude_resyncs_with_snapshot_when_out_of_window():
    async def scenario():
        ws_mod._replay_buffer = deque(maxlen=2)
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        for index in range(5):
            ws_mod._next_seq_event({"type": "answer_chunk", "index": index})
        ws = FakeWS()
        snapshot = _fixed_snapshot()

        assert await ws_mod._send_v2_prelude(ws, last_seq=1, snapshot=snapshot)

        assert ws.sent[0] == {"type": "hello_ack", "protocol": 2, "event_seq": 5}
        assert ws.sent[1] == {"type": "resync", "event_seq": 5, "snapshot": snapshot}

    asyncio.run(scenario())


def test_v2_prelude_send_failure_is_reported():
    async def scenario():
        ws_mod.init_broadcast(asyncio.get_running_loop(), asyncio.Queue())
        assert not await ws_mod._send_v2_prelude(FailingWS(), last_seq=None, snapshot=_fixed_snapshot())

    asyncio.run(scenario())


def test_legacy_endpoint_sends_unchanged_init_and_cleans_up(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)
    ws = ScriptedWS([None])

    asyncio.run(ws_mod.websocket_endpoint(ws))

    assert ws.sent == [_fixed_snapshot()]
    assert ws_mod.ws_clients == set()
    assert ws_mod._client_states == {}


def test_v2_endpoint_records_cumulative_ack_and_starts_sender(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)
    ws = ScriptedWS([{"type": "ack", "seq": 7}, None], protocol="2")

    asyncio.run(ws_mod.websocket_endpoint(ws))

    assert ws.sent == [_fixed_snapshot(), {"type": "hello_ack", "protocol": 2, "event_seq": 0}]
    assert ws.acked_seq == 7
    assert ws_mod.ws_clients == set()
    assert ws_mod._client_states == {}


def test_v2_endpoint_replays_on_reconnect(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)

    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(4):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 4)
        finally:
            await _cancel(dispatcher)
        ws = ScriptedWS([None], protocol="2", last_seq=2)
        await ws_mod.websocket_endpoint(ws)
        return ws

    ws = asyncio.run(scenario())

    assert ws.sent[0] == {"type": "hello_ack", "protocol": 2, "event_seq": 4}
    assert [frame["event_seq"] for frame in ws.sent[1:]] == [3, 4]
    assert [frame["index"] for frame in ws.sent[1:]] == [2, 3]


def test_v2_endpoint_resyncs_with_snapshot_when_out_of_window(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)

    async def scenario():
        ws_mod._replay_buffer = deque(maxlen=2)
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(4):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 4)
        finally:
            await _cancel(dispatcher)
        ws = ScriptedWS([None], protocol="2", last_seq=1)
        await ws_mod.websocket_endpoint(ws)
        return ws

    ws = asyncio.run(scenario())

    assert ws.sent[0] == {"type": "hello_ack", "protocol": 2, "event_seq": 4}
    assert ws.sent[1] == {"type": "resync", "event_seq": 4, "snapshot": _fixed_snapshot()}


def test_v2_endpoint_resyncs_when_last_seq_is_ahead_of_server_seq(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)

    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(2):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 2)
        finally:
            await _cancel(dispatcher)
        # Simulates a client that reconnects after a server restart reset seq to 1.
        ws = ScriptedWS([None], protocol="2", last_seq=99)
        await ws_mod.websocket_endpoint(ws)
        return ws

    ws = asyncio.run(scenario())

    assert ws.sent[0] == {"type": "hello_ack", "protocol": 2, "event_seq": 2}
    assert ws.sent[1] == {"type": "resync", "event_seq": 2, "snapshot": _fixed_snapshot()}


def test_v2_hello_upgrade_replays_events(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(ws_mod, "_current_init_payload", _fixed_snapshot)

    async def scenario():
        queue: asyncio.Queue = asyncio.Queue()
        ws_mod.init_broadcast(asyncio.get_running_loop(), queue)
        dispatcher = asyncio.create_task(ws_mod.ws_dispatcher())
        try:
            for index in range(3):
                ws_mod._enqueue_broadcast({"type": "answer_chunk", "index": index})
            await _wait_for(lambda: ws_mod._global_seq == 3)
        finally:
            await _cancel(dispatcher)
        ws = ScriptedWS(
            [{"type": "hello", "protocol": 2, "last_seq": 1}, "__barrier__"],
            expect_frames=4,
        )
        await ws_mod.websocket_endpoint(ws)
        return ws

    ws = asyncio.run(scenario())

    assert ws.sent[0] == _fixed_snapshot()
    assert ws.sent[1] == {"type": "hello_ack", "protocol": 2, "event_seq": 3}
    assert [frame["event_seq"] for frame in ws.sent[2:]] == [2, 3]
