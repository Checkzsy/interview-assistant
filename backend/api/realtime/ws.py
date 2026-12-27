import asyncio
import json
import time
from collections import deque
from typing import Optional

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status

from core.auth import is_auth_disabled, loopback_bypass_allowed, verify_token
from core.config import get_config
from core.logger import get_logger
from core.session import snapshot_session
from services.stt import get_stt_engine
from services.stt.factory import get_preparation_snapshot_with_version

_log = get_logger("ws")

router = APIRouter()

ws_clients: set[WebSocket] = set()


def client_count() -> int:
    return len(ws_clients)


_loop: Optional[asyncio.AbstractEventLoop] = None
_msg_queue: Optional[asyncio.Queue] = None
_broadcast_drop_count = 0

# 心跳/超时配置（秒）。25s 间隔可穿透多数代理 60s 空闲断连阈值。
HEARTBEAT_INTERVAL = 25
HEARTBEAT_TIMEOUT = 60
# 单条 send 的硬超时：只阻塞该客户端自己的 sender 任务，不再拖慢其他客户端。
SEND_TIMEOUT = 5.0
# 每客户端出站队列上限。慢客户端丢普通事件，终端 answer 事件有保留策略。
CLIENT_QUEUE_MAX = 512
# v2 断线重放窗口。超出窗口时以 resync + snapshot 代替补发。
REPLAY_MAX = 512
# 终端 answer 事件：队列满时必须挤掉普通事件而不是被丢弃。
_TERMINAL_EVENT_TYPES = frozenset({"answer_done", "answer_error", "answer_cancelled"})

# v2 全局单调序号与重放缓冲。只在 dispatcher 单任务内推进，避免并发分配。
_global_seq = 0
_replay_buffer: deque[dict] = deque(maxlen=REPLAY_MAX)


class _OutboundQueue:
    """Bounded FIFO queue that preferentially retains terminal answer events."""

    def __init__(self, maxsize: int = CLIENT_QUEUE_MAX):
        self.maxsize = maxsize
        self._items: deque[tuple[dict, bool]] = deque()
        self._ready = asyncio.Event()
        self._closed = False

    def put_nowait(self, data: dict, *, critical: bool = False) -> bool:
        if len(self._items) < self.maxsize:
            self._items.append((data, critical))
            self._ready.set()
            return True
        if not critical:
            return False
        ordinary_index = next(
            (index for index, (_, item_critical) in enumerate(self._items) if not item_critical),
            None,
        )
        if ordinary_index is None:
            self._items.popleft()
        else:
            del self._items[ordinary_index]
        self._items.append((data, critical))
        self._ready.set()
        return True

    def close(self):
        self._closed = True
        self._ready.set()

    async def get(self) -> Optional[dict]:
        while True:
            if self._items:
                data, _ = self._items.popleft()
                if not self._items:
                    self._ready.clear()
                return data
            if self._closed:
                return None
            await self._ready.wait()


class _ClientState:
    def __init__(self, ws: WebSocket, protocol_v2: bool = False):
        self.ws = ws
        self.protocol_v2 = protocol_v2
        self.acked_seq = 0
        self.dropped = 0
        self.queue = _OutboundQueue(CLIENT_QUEUE_MAX)
        self.sender_task: Optional[asyncio.Task] = None


def _is_terminal_event(data: dict) -> bool:
    return data.get("type") in _TERMINAL_EVENT_TYPES


def _parse_seq(value) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        seq = int(value)
    except (TypeError, ValueError):
        return None
    return seq if seq >= 0 else None


_client_states: dict[WebSocket, _ClientState] = {}
_broadcast_generation = 0
_shutting_down = False


def init_broadcast(loop: asyncio.AbstractEventLoop, queue: asyncio.Queue):
    global _loop, _msg_queue, _broadcast_drop_count, _global_seq, _shutting_down
    global _broadcast_generation
    _loop = loop
    _msg_queue = queue
    _broadcast_drop_count = 0
    _global_seq = 0
    _broadcast_generation += 1
    _shutting_down = False
    _replay_buffer.clear()


async def _safe_send(ws: WebSocket, data: dict) -> bool:
    try:
        await asyncio.wait_for(ws.send_json(data), timeout=SEND_TIMEOUT)
        return True
    except asyncio.TimeoutError:
        _log.warning("WS send timeout, dropping client")
        return False
    except Exception:
        return False


async def _sender_loop(state: _ClientState):
    while True:
        data = await state.queue.get()
        if data is None:
            return
        if not await _safe_send(state.ws, data):
            await _close_client(state.ws, code=status.WS_1011_INTERNAL_ERROR)
            return


def _start_sender(state: _ClientState):
    if _shutting_down or _client_states.get(state.ws) is not state:
        return
    state.sender_task = asyncio.create_task(_sender_loop(state))


async def _register_client(ws: WebSocket, *, protocol_v2: bool = False, start_sender: bool = True) -> _ClientState:
    if _shutting_down:
        try:
            await asyncio.wait_for(
                ws.close(code=status.WS_1001_GOING_AWAY), timeout=SEND_TIMEOUT
            )
        except Exception:
            pass
        raise WebSocketDisconnect()
    state = _ClientState(ws, protocol_v2=protocol_v2)
    _client_states[ws] = state
    ws_clients.add(ws)
    if start_sender:
        _start_sender(state)
    _log.info("WS connect clients=%d v2=%s", len(ws_clients), protocol_v2)
    return state


def _consume_task_exception(task: asyncio.Task):
    if not task.cancelled():
        task.exception()


async def _stop_sender(state: _ClientState):
    # 先投哨兵让 sender 自然退出；await 有界，绝不能把断连卡死在这里。
    state.queue.close()
    task = state.sender_task
    if task is None or task is asyncio.current_task():
        return
    if task.done():
        if not task.cancelled():
            task.exception()
        return
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=SEND_TIMEOUT)
        return
    except asyncio.TimeoutError:
        _log.warning("WS sender did not exit after close sentinel; cancelling")
    except asyncio.CancelledError:
        if task.cancelled():
            return
        raise
    except Exception:
        return
    task.cancel()
    done, _ = await asyncio.wait({task}, timeout=SEND_TIMEOUT)
    if not done:
        _log.warning("WS sender did not stop after cancellation")
        task.add_done_callback(_consume_task_exception)
        return
    if not task.cancelled():
        task.exception()


async def _unregister_client(ws: WebSocket):
    state = _client_states.pop(ws, None)
    ws_clients.discard(ws)
    if state is None:
        return
    await _stop_sender(state)


async def _close_client(ws: WebSocket, *, code: int, reason: Optional[str] = None):
    state = _client_states.pop(ws, None)
    if state is None:
        return
    ws_clients.discard(ws)
    await _stop_sender(state)
    try:
        if reason is None:
            await asyncio.wait_for(ws.close(code=code), timeout=SEND_TIMEOUT)
        else:
            await asyncio.wait_for(ws.close(code=code, reason=reason), timeout=SEND_TIMEOUT)
    except Exception:
        pass


async def shutdown_clients():
    """Close all active clients and cancel their sender tasks during app shutdown."""
    global _shutting_down
    _shutting_down = True
    clients = list(_client_states)
    if not clients:
        return
    await asyncio.gather(
        *(_close_client(ws, code=status.WS_1001_GOING_AWAY) for ws in clients),
        return_exceptions=True,
    )


def _next_seq_event(data: dict) -> dict:
    global _global_seq
    _global_seq += 1
    event = dict(data)
    # 传输层序号与业务字段分离：部分事件（如 transcription_translated）自带业务 seq
    # （转录行号），不能被传输序号覆盖。
    event["event_seq"] = _global_seq
    _replay_buffer.append(event)
    return event


def _replay_after(last_seq: int) -> tuple[str, list[dict]]:
    """Return ("none"|"replay"|"resync", events) for a reconnecting v2 client."""
    if last_seq > _global_seq:
        # 客户端序号领先只可能来自服务端重启（seq 归 1）；补发无法覆盖，必须快照重建。
        return "resync", []
    if last_seq == _global_seq:
        return "none", []
    if not _replay_buffer:
        return "resync", []
    earliest = _replay_buffer[0].get("event_seq", _global_seq + 1)
    if last_seq + 1 < earliest:
        return "resync", []
    return "replay", [dict(event) for event in _replay_buffer if event.get("event_seq", 0) > last_seq]


def _current_init_payload() -> dict:
    """Assemble the init/resync snapshot synchronously so it matches a seq boundary."""
    from api.assist import streaming_registry
    from api.assist.pipeline import get_partial_transcription

    snapshot = snapshot_session()
    engine = get_stt_engine()
    preparation, version = get_preparation_snapshot_with_version(cfg_getter=get_config)
    snapshot.update(
        stt_loaded=engine.is_loaded,
        stt_config_version=version,
        stt_preparation=preparation,
    )
    return build_init_payload(snapshot, streaming_registry.snapshot(), get_partial_transcription())


async def ws_dispatcher():
    if _msg_queue is None:
        return
    _crash_backoff = 1
    while True:
        try:
            data = await _msg_queue.get()
            critical = _is_terminal_event(data)
            seq_event = _next_seq_event(data)
            for ws in list(ws_clients):
                state = _client_states.get(ws)
                if state is None:
                    continue
                payload = seq_event if state.protocol_v2 else data
                if not state.queue.put_nowait(payload, critical=critical):
                    state.dropped += 1
                    if state.dropped == 1 or state.dropped % 25 == 0:
                        _log.warning(
                            "WS client queue full; dropped=%d type=%s",
                            state.dropped,
                            data.get("type"),
                        )
            _crash_backoff = 1
        except asyncio.CancelledError:
            raise
        except Exception as e:
            _log.error("ws_dispatcher crashed (retry in %ds): %s", _crash_backoff, e, exc_info=True)
            await asyncio.sleep(_crash_backoff)
            _crash_backoff = min(_crash_backoff * 2, 60)


async def ws_heartbeat():
    """服务端主动心跳：定期 ping 客户端，长时间无 pong 视为僵尸连接并关闭。"""
    _crash_backoff = 1
    _crash_sleep = 0.0
    while True:
        try:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            now = time.monotonic()
            clients = list(ws_clients)
            if not clients:
                _crash_sleep = 0.0
                continue
            ping_msg = {"type": "ping", "ts": now}
            for ws in clients:
                state = _client_states.get(ws)
                if state is not None:
                    state.queue.put_nowait(ping_msg)
            effective_timeout = HEARTBEAT_TIMEOUT + _crash_sleep
            _crash_sleep = 0.0
            for ws in clients:
                if ws not in ws_clients:
                    continue
                last = getattr(ws, "_ia_last_pong", None) or getattr(ws, "_ia_connected_at", now)
                if now - last > effective_timeout:
                    _log.info("WS heartbeat timeout, closing stale client")
                    await _close_client(ws, code=status.WS_1001_GOING_AWAY)
            _crash_backoff = 1
        except asyncio.CancelledError:
            raise
        except Exception as e:
            _log.error("ws_heartbeat crashed (retry in %ds): %s", _crash_backoff, e, exc_info=True)
            _crash_sleep = _crash_backoff
            await asyncio.sleep(_crash_backoff)
            _crash_backoff = min(_crash_backoff * 2, 60)


def broadcast(data: dict):
    """Thread-safe broadcast to all connected WebSocket clients."""
    if _shutting_down:
        return
    loop = _loop
    queue = _msg_queue
    if loop is None or queue is None:
        return
    generation = _broadcast_generation
    try:
        loop.call_soon_threadsafe(_enqueue_broadcast, data, queue, generation)
    except RuntimeError:
        return


def _enqueue_broadcast(
    data: dict,
    queue: Optional[asyncio.Queue] = None,
    generation: Optional[int] = None,
):
    global _broadcast_drop_count
    target_queue = _msg_queue if queue is None else queue
    if _shutting_down or target_queue is None or target_queue is not _msg_queue:
        return
    if generation is not None and generation != _broadcast_generation:
        return
    try:
        target_queue.put_nowait(data)
    except asyncio.QueueFull:
        if _is_terminal_event(data):
            try:
                target_queue.get_nowait()
                target_queue.put_nowait(data)
                return
            except (asyncio.QueueEmpty, asyncio.QueueFull):
                pass
        _broadcast_drop_count += 1
        if _broadcast_drop_count == 1 or _broadcast_drop_count % 25 == 0:
            _log.warning(
                "WS broadcast queue full; dropped=%d type=%s",
                _broadcast_drop_count,
                data.get("type"),
            )


def _ws_authorized(ws: WebSocket) -> bool:
    _client = getattr(ws, "client", None)
    client_host = _client.host if _client else None
    request_url = getattr(ws, "url", None)
    origin = ws.headers.get("origin")
    loopback_allowed = loopback_bypass_allowed(
        client_host,
        origin,
        getattr(request_url, "hostname", None),
        getattr(request_url, "scheme", "ws"),
        getattr(request_url, "port", None),
    )
    if is_auth_disabled():
        return not origin or loopback_allowed
    if loopback_allowed:
        return True
    token = ws.query_params.get("token")
    if not token:
        auth = ws.headers.get("authorization") or ""
        if auth.lower().startswith("bearer "):
            token = auth.split(None, 1)[1].strip()
    return verify_token(token)


def build_init_payload(
    snapshot: dict,
    streaming_answers: list[dict[str, str]],
    transcription_partial: str,
) -> dict:
    """构造 WebSocket init 帧，保持既有字段并附带进行中状态快照。"""
    return {
        "type": "init",
        "is_recording": snapshot["is_recording"],
        "is_paused": snapshot["is_paused"],
        "stt_loaded": snapshot["stt_loaded"],
        "stt_config_version": snapshot["stt_config_version"],
        "stt_preparation": snapshot["stt_preparation"],
        "transcriptions": snapshot["transcriptions"],
        "candidate_transcriptions": snapshot.get("candidate_transcriptions", []),
        "candidate_answer_segments": snapshot.get("candidate_answer_segments", []),
        "qa_pairs": snapshot["qa_pairs"],
        "streaming_answers": streaming_answers,
        "transcription_partial": transcription_partial,
    }


async def _send_v2_prelude(ws: WebSocket, *, last_seq: Optional[int], snapshot: dict) -> bool:
    """Send init (new client only), hello_ack, then replay/resync before live events."""
    boundary = _global_seq
    frames: list[dict] = []
    if last_seq is None:
        frames.append(snapshot)
    frames.append({"type": "hello_ack", "protocol": 2, "event_seq": boundary})
    if last_seq is not None:
        mode, replay = _replay_after(last_seq)
        if mode == "replay":
            frames.extend(replay)
        elif mode == "resync":
            frames.append({"type": "resync", "event_seq": boundary, "snapshot": snapshot})
    for frame in frames:
        if not await _safe_send(ws, frame):
            return False
    return True


async def _handle_hello(ws: WebSocket, state: _ClientState, msg: dict):
    """Upgrade a legacy connection that negotiates v2 via its first message."""
    if state.protocol_v2:
        return
    state.protocol_v2 = True
    last_seq = _parse_seq(msg.get("last_seq"))
    boundary = _global_seq
    snapshot = _current_init_payload()
    mode, replay = _replay_after(last_seq) if last_seq is not None else ("none", [])
    state.queue.put_nowait(
        {"type": "hello_ack", "protocol": 2, "event_seq": boundary},
        critical=True,
    )
    if mode == "replay":
        for event in replay:
            state.queue.put_nowait(event, critical=_is_terminal_event(event))
    elif mode == "resync":
        state.queue.put_nowait(
            {"type": "resync", "event_seq": boundary, "snapshot": snapshot},
            critical=True,
        )


@router.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    protocol_v2 = ws.query_params.get("protocol") == "2"
    last_seq = _parse_seq(ws.query_params.get("last_seq"))
    if not _ws_authorized(ws):
        await ws.close(code=status.WS_1008_POLICY_VIOLATION)
        return
    await ws.accept()
    now = time.monotonic()
    ws._ia_connected_at = now  # type: ignore[attr-defined]
    ws._ia_last_pong = now  # type: ignore[attr-defined]
    try:
        snapshot = _current_init_payload()
        if protocol_v2:
            # Register before the prelude so live events queue up behind replay.
            state = await _register_client(ws, protocol_v2=True, start_sender=False)
            if not await _send_v2_prelude(ws, last_seq=last_seq, snapshot=snapshot):
                await _close_client(ws, code=status.WS_1011_INTERNAL_ERROR)
                return
            _start_sender(state)
        else:
            if not await _safe_send(ws, snapshot):
                await _close_client(ws, code=status.WS_1011_INTERNAL_ERROR)
                return
            state = await _register_client(ws)

        while True:
            data = await ws.receive_text()
            try:
                msg = json.loads(data)
            except (json.JSONDecodeError, TypeError):
                continue
            if not isinstance(msg, dict):
                continue
            mtype = msg.get("type")
            if mtype == "ping":
                ws._ia_last_pong = time.monotonic()  # type: ignore[attr-defined]
                state.queue.put_nowait({"type": "pong"})
            elif mtype == "pong":
                ws._ia_last_pong = time.monotonic()  # type: ignore[attr-defined]
            elif mtype == "hello":
                if msg.get("protocol") == 2:
                    await _handle_hello(ws, state, msg)
            elif mtype == "ack":
                seq = _parse_seq(msg.get("seq"))
                if seq is not None and state.protocol_v2:
                    state.acked_seq = max(state.acked_seq, seq)
                    _log.debug("WS ack seq=%d client=%s", state.acked_seq, id(ws))
    except WebSocketDisconnect:
        pass
    finally:
        await _unregister_client(ws)
        _log.info("WS disconnect clients=%d", len(ws_clients))
