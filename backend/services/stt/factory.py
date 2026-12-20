"""STT engine factory: singleton management, provider selection, and resilience."""

import time
import threading
import uuid
from copy import deepcopy
from contextlib import contextmanager
from typing import Optional

import numpy as np

from core.logger import get_logger
from .engines import STTEngine, DoubaoSTT, GenericHTTPSTT

_log = get_logger("stt.factory")

_engine: Optional[STTEngine] = None
_whisper_engines: dict[tuple[str, str], STTEngine] = {}
_doubao_engine: Optional[DoubaoSTT] = None
_generic_engine: Optional[GenericHTTPSTT] = None
_engine_lock = threading.Lock()
_whisper_infer_lock = threading.Lock()
_whisper_lifecycle_lock = threading.Lock()
_whisper_retired_keys: set[tuple[str, str]] = set()
_whisper_preload_done = False
_whisper_preload_identity = None
_preparation_committed_cfg = None
_preparation_config_version: Optional[str] = None
REMOTE_EMPTY_RETRY_PAD_MS = 240
REMOTE_EMPTY_RETRY_MAX_AUDIO_SEC = 6.0

_preparation_condition = threading.Condition()
_preparation_runtime = None
_preparation_revision = 0
_preparation_callback = None
_preparation_active = None
_preparation_pending = []
_preparation_states = {}
_preparation_consumers = {}
_PREPARATION_PROGRESS_MIN_INTERVAL = 0.25
_LAST_PREPARATION_EMIT = object()


def normalize_whisper_key(model_size=None, language=None, cfg=None):
    if cfg is None:
        from core.config import get_config
        cfg = get_config()
    if model_size is None:
        model_size = getattr(cfg, "whisper_model", None)
    if language is None:
        language = getattr(cfg, "whisper_language", None)
    return (model_size or "base", language or "auto")


def _candidate_whisper_key(cfg, main_key=None):
    main_key = main_key or normalize_whisper_key(None, None, cfg)
    model = getattr(cfg, "candidate_whisper_model", "") or main_key[0]
    language = getattr(cfg, "candidate_whisper_language", "") or main_key[1]
    return normalize_whisper_key(model, language, cfg)


def desired_consumers_from_config(cfg):
    desired = {}
    provider = getattr(cfg, "stt_provider", "whisper") or "whisper"
    main_key = normalize_whisper_key(None, None, cfg)
    if provider == "whisper":
        desired["main"] = main_key
    if bool(getattr(cfg, "candidate_asr_enabled", False)):
        candidate_provider = getattr(cfg, "candidate_stt_provider", "") or "whisper"
        if candidate_provider in ("doubao", "generic"):
            if not bool(getattr(cfg, "candidate_remote_stt_enabled", False)):
                candidate_provider = "whisper"
        if candidate_provider == "whisper":
            desired["candidate"] = _candidate_whisper_key(cfg, main_key)
    if bool(getattr(cfg, "whisper_preload", False)) and provider in ("doubao", "generic"):
        desired["fallback"] = main_key
    return desired


def config_referenced_keys_from_config(cfg):
    main_key = normalize_whisper_key(None, None, cfg)
    referenced = {main_key}
    if bool(getattr(cfg, "candidate_asr_enabled", False)):
        referenced.add(_candidate_whisper_key(cfg, main_key))
    return frozenset(referenced)


def _preparation_key(model_size=None, language=None):
    return normalize_whisper_key(model_size, language)


class _RetiredWhisperEngine:
    model_size = ""
    language = ""
    is_loaded = False
    is_loading = False
    _closed = True

    def load_model(self, *args, **kwargs):
        return None

    def transcribe(self, *args, **kwargs):
        return ""

    def close(self):
        return None


_RETIRED_WHISPER_ENGINE = _RetiredWhisperEngine()


class _WhisperGate:
    def __init__(self, engine):
        self.engine = engine
        self.active = 0
        self.loading = 0
        self.retiring = False
        self.closed_committed = False
        self.keys = set()


_whisper_gates: dict[int, _WhisperGate] = {}


def _gate_for_engine_locked(engine):
    gate = _whisper_gates.get(id(engine))
    if gate is not None and gate.engine is engine:
        return gate
    return None


def _ensure_gate_locked(engine):
    gate = _gate_for_engine_locked(engine)
    if gate is None:
        gate = _WhisperGate(engine)
        _whisper_gates[id(engine)] = gate
        try:
            engine._whisper_gate = gate
        except Exception:
            pass
    return gate


def _maybe_close_locked(gate, to_close=None):
    if gate is None:
        return to_close if to_close is not None else []
    if gate.retiring and gate.active == 0 and gate.loading == 0 and not gate.closed_committed:
        gate.closed_committed = True
        if _whisper_gates.get(id(gate.engine)) is gate:
            _whisper_gates.pop(id(gate.engine), None)
        closed = to_close if to_close is not None else []
        closed.append(gate.engine)
        return closed
    return to_close if to_close is not None else []


def _close_whisper_engine(engine):
    if engine is None or engine is _RETIRED_WHISPER_ENGINE:
        return
    try:
        if not getattr(engine, "_closed", False):
            engine.close()
    except Exception as exc:
        _log.warning("Whisper engine close failed: %s", exc)


def _whisper_key_admissible_locked(key, cfg):
    return key not in _whisper_retired_keys or key in config_referenced_keys_from_config(cfg)


def _clear_preload_identity_for_locked(engine=None, key=None):
    global _whisper_preload_done, _whisper_preload_identity
    identity = _whisper_preload_identity
    if identity is None:
        if engine is None and key is None:
            _whisper_preload_done = False
        return
    ident_engine, ident_key = identity
    if (engine is None or ident_engine is engine) and (key is None or ident_key == key):
        _whisper_preload_identity = None
        _whisper_preload_done = False


def _retire_gate_identity_locked(gate, cfg, to_close=None):
    """Retire one engine identity. Caller must hold lifecycle lock."""
    descriptors = []
    if gate is None:
        return to_close if to_close is not None else [], descriptors
    gate.retiring = True
    engine = gate.engine
    with _engine_lock:
        for key in list(gate.keys):
            if _whisper_engines.get(key) is engine:
                _whisper_engines.pop(key, None)
    global _engine
    if _engine is engine:
        _engine = None
    _clear_preload_identity_for_locked(engine=engine)
    with _preparation_condition:
        keys = set(gate.keys)
        removed = False
        if keys:
            _preparation_pending[:] = [key for key in _preparation_pending if key not in keys]
            for key in keys:
                if _preparation_states.pop(key, None) is not None:
                    removed = True
            for consumer, selected in list(_preparation_consumers.items()):
                if selected in keys:
                    _preparation_consumers.pop(consumer, None)
            _refresh_preparation_roles_locked()
        if removed:
            descriptors.append({"synthetic": True})
        referenced = config_referenced_keys_from_config(cfg)
        _whisper_retired_keys.update(keys - set(referenced))
    _whisper_retired_keys.difference_update(config_referenced_keys_from_config(cfg))
    closed = to_close if to_close is not None else []
    _maybe_close_locked(gate, closed)
    return closed, descriptors


def _preparation_snapshot_locked():
    with _preparation_condition:
        active_record = _preparation_active
        active = None
        if isinstance(active_record, dict) and active_record.get("runtime") == _preparation_runtime:
            candidate = _preparation_states.get(active_record.get("key"))
            if (
                candidate is not None
                and candidate.get("attempt_id") == active_record.get("attempt_id")
            ):
                active = candidate
        return {
            "runtime_id": _preparation_runtime,
            "revision": _preparation_revision,
            "active": _public_preparation_state(active) if active is not None else None,
            "pending": [
                _public_preparation_state(_preparation_states[key])
                for key in _preparation_pending
                if key in _preparation_states
            ],
            "states": [
                _public_preparation_state(state) for state in _preparation_states.values()
            ],
        }


def get_preparation_runtime_id():
    with _preparation_condition:
        return _preparation_runtime


def get_preparation_snapshot():
    with _whisper_lifecycle_lock:
        return _preparation_snapshot_locked()


def _preparation_version_stamp_locked(cfg_getter=None):
    with _preparation_condition:
        runtime = _preparation_runtime
        revision = _preparation_revision
        version = _preparation_config_version
    if runtime is None:
        from core.config import get_config, stt_config_fingerprint
        getter = cfg_getter or get_config
        cfg = getter()
        version = stt_config_fingerprint(cfg)
        revision = 0
    elif version is None:
        from core.config import get_config, stt_config_fingerprint
        getter = cfg_getter or get_config
        version = stt_config_fingerprint(getter())
    return {
        "runtime_id": runtime,
        "preparation_revision": revision,
        "config_version": version,
    }


def get_preparation_version_stamp(cfg_getter=None):
    with _whisper_lifecycle_lock:
        return _preparation_version_stamp_locked(cfg_getter)


def get_preparation_snapshot_with_version(cfg_getter=None):
    with _whisper_lifecycle_lock:
        snapshot = _preparation_snapshot_locked()
        stamp = _preparation_version_stamp_locked(cfg_getter)
    return snapshot, stamp["config_version"]


def legacy_status_payload(kind: str, /, **fields) -> dict:
    reserved = {"type", "runtime_id", "preparation_revision", "config_version"}
    if reserved.intersection(fields):
        raise ValueError("Reserved status fields may not be supplied")
    stamp = get_preparation_version_stamp()
    return {"type": kind, **fields, **stamp}


def _new_preparation_state(key, phase):
    now = time.time()
    return {
        "key": list(key), "attempt_id": uuid.uuid4().hex, "phase": phase,
        "downloaded_bytes": None, "total_bytes": None, "progress": None,
        "started_at": None, "updated_at": now, "error": None, "roles": [],
        _LAST_PREPARATION_EMIT: None,
    }


def _public_preparation_state(state):
    return deepcopy({key: value for key, value in state.items() if key is not _LAST_PREPARATION_EMIT})


def legacy_broadcasts(snapshot, cfg, *, key, roles, phase, error=None):
    payloads = []
    if cfg is None:
        return payloads
    stamp = {
        "runtime_id": snapshot.get("runtime_id"),
        "preparation_revision": snapshot.get("revision"),
        "config_version": _preparation_config_version,
    }
    roles = roles or []
    key_tuple = tuple(key) if key else ()
    provider = getattr(cfg, "stt_provider", "whisper") or "whisper"
    main_key = normalize_whisper_key(
        getattr(cfg, "whisper_model", None),
        getattr(cfg, "whisper_language", None),
        cfg,
    )
    loaded = phase == "ready"
    loading = not (phase in ("ready", "error"))
    if "main" in roles and provider == "whisper" and key_tuple == main_key:
        payloads.append({
            "type": "stt_status", "loaded": loaded, "loading": loading,
            "provider": "whisper", **stamp,
        })
    if "candidate" in roles and bool(getattr(cfg, "candidate_asr_enabled", False)):
        candidate_provider = getattr(cfg, "candidate_stt_provider", "") or "whisper"
        if candidate_provider in ("doubao", "generic") and not bool(
            getattr(cfg, "candidate_remote_stt_enabled", False)
        ):
            candidate_provider = "whisper"
        candidate_key = _candidate_whisper_key(cfg, main_key)
        if candidate_provider == "whisper" and key_tuple == candidate_key:
            payloads.append({
                "type": "candidate_asr_status", "loaded": loaded,
                "loading": loading, "provider": "whisper", **stamp,
            })
    if (
        "fallback" in roles
        and phase in ("ready", "error")
        and bool(getattr(cfg, "whisper_preload", False))
        and provider != "whisper"
        and key_tuple == main_key
    ):
        payloads.append({
            "type": "stt_status", "provider": "whisper-preload",
            "loaded": phase == "ready", "loading": False, "error": error, **stamp,
        })
    return payloads


def _materialize_preparation_event_locked(state, snapshot=None):
    state["updated_at"] = time.time()
    state[_LAST_PREPARATION_EMIT] = time.monotonic()
    if snapshot is None:
        snapshot = _preparation_snapshot_locked()
    event = _public_preparation_state(state)
    event.update(
        runtime_id=_preparation_runtime,
        revision=_preparation_revision,
        config_version=_preparation_config_version,
        snapshot=snapshot,
        legacy_broadcasts=legacy_broadcasts(
            snapshot,
            _preparation_committed_cfg,
            key=state.get("key") or (),
            roles=state.get("roles") or [],
            phase=state.get("phase"),
            error=state.get("error"),
        ),
    )
    return event


def _preparation_event_locked(state):
    global _preparation_revision
    with _preparation_condition:
        _preparation_revision += 1
        return _materialize_preparation_event_locked(state)


def _materialize_synthetic_preparation_event_locked(snapshot=None):
    if snapshot is None:
        snapshot = _preparation_snapshot_locked()
    return {
        "key": [],
        "roles": [],
        "phase": None,
        "error": None,
        "runtime_id": _preparation_runtime,
        "revision": _preparation_revision,
        "config_version": _preparation_config_version,
        "snapshot": snapshot,
        "legacy_broadcasts": [],
    }


def _finalize_preparation_tx_locked(descriptors, *, cfg, prev_cv, new_cv):
    global _preparation_revision
    with _preparation_condition:
        if _preparation_runtime is None:
            return []
        unique = []
        index_by_key = {}
        synthetic = False
        for descriptor in descriptors or []:
            if descriptor.get("synthetic"):
                if not synthetic:
                    synthetic = True
                    unique.append({"synthetic": True})
                continue
            state = descriptor.get("state")
            if state is None:
                continue
            key = tuple(state.get("key") or ())
            if key in index_by_key:
                unique[index_by_key[key]] = {"state": state}
                continue
            index_by_key[key] = len(unique)
            unique.append({"state": state})
        if not unique and prev_cv != new_cv:
            unique.append({"synthetic": True})
        if not unique:
            return []
        _preparation_revision += 1
        events = []
        for descriptor in unique:
            if descriptor.get("synthetic"):
                events.append(_materialize_synthetic_preparation_event_locked())
            else:
                events.append(_materialize_preparation_event_locked(descriptor["state"]))
        return events


def _emit_preparation(event):
    with _preparation_condition:
        callback = _preparation_callback
        runtime = _preparation_runtime
    if callback is None:
        return
    if runtime is not None and event.get("runtime_id") != runtime:
        return
    try:
        callback(deepcopy(event))
    except Exception:
        _log.exception("Whisper preparation callback failed")


def _refresh_preparation_roles_locked():
    for key, state in _preparation_states.items():
        state["roles"] = sorted(
            role for role, selected in _preparation_consumers.items() if selected == key
        )
    _preparation_pending[:] = [
        key for key in _preparation_pending
        if key in _preparation_states and _preparation_states[key]["roles"]
    ]


def _create_whisper_engine(model_size, language):
    return STTEngine(model_size=model_size, language=language)


def _get_or_create_whisper_engine_locked(key, cfg=None):
    from core.config import get_config
    if cfg is None:
        cfg = get_config()
    if not _whisper_key_admissible_locked(key, cfg):
        return None, None
    global _engine
    with _engine_lock:
        default_key = normalize_whisper_key(None, None, cfg)
        engine = _whisper_engines.get(key)
        if engine is not None and (
            getattr(engine, "_closed", False) or engine is _RETIRED_WHISPER_ENGINE
        ):
            _whisper_engines.pop(key, None)
            engine = None
        if engine is None:
            if (
                _engine is not None
                and not getattr(_engine, "_closed", False)
                and _engine is not _RETIRED_WHISPER_ENGINE
                and getattr(_engine, "model_size", None) == key[0]
                and getattr(_engine, "language", None) == key[1]
            ):
                engine = _engine
            else:
                engine = _create_whisper_engine(key[0], key[1])
            _whisper_engines[key] = engine
        if _engine is None or key == default_key:
            _engine = engine
        gate = _ensure_gate_locked(engine)
        gate.keys.add(key)
        return engine, gate


def _get_or_create_whisper_engine(key, cfg=None):
    with _whisper_lifecycle_lock:
        return _get_or_create_whisper_engine_locked(key, cfg)[0]


def _active_preparation_key_locked():
    active = _preparation_active
    if isinstance(active, dict):
        return active.get("key")
    return active


def _request_prepare_locked(model_size, language, *, consumer, retry, cfg=None):
    from core.config import get_config
    events = []
    if cfg is None:
        cfg = get_config()
    key = normalize_whisper_key(model_size, language, cfg)
    with _preparation_condition:
        if _preparation_runtime is None:
            state = _new_preparation_state(key, "uninitialized")
            state["error"] = "Whisper preparation lane is not initialized"
            return _public_preparation_state(state), events
        if consumer in ("main", "candidate"):
            if desired_consumers_from_config(cfg).get(consumer) != key:
                return _public_preparation_state(_new_preparation_state(key, "retired")), events
        if not _whisper_key_admissible_locked(key, cfg):
            return _public_preparation_state(_new_preparation_state(key, "retired")), events
        _preparation_consumers[consumer] = key
        before = {item: list(value["roles"]) for item, value in _preparation_states.items()}
        created = False
        state = _preparation_states.get(key)
        if state is None or (retry and state["phase"] == "error"):
            state = _new_preparation_state(key, "queued")
            _preparation_states[key] = state
            created = True
        _refresh_preparation_roles_locked()
        active_key = _active_preparation_key_locked()
        if state["phase"] == "queued" and key not in _preparation_pending and key != active_key:
            _preparation_pending.append(key)
        for item, value in _preparation_states.items():
            if (created and item == key) or value["roles"] != before.get(item, []):
                events.append(_preparation_event_locked(value))
        _preparation_condition.notify_all()
        result = _public_preparation_state(state)
    if _preparation_runtime is not None:
        result["config_version"] = _preparation_config_version
    return result, events


def request_prepare(model_size=None, language=None, *, consumer="main", retry=False):
    if consumer not in {"main", "candidate", "fallback"}:
        raise ValueError("Unknown preparation consumer: " + str(consumer))
    with _whisper_lifecycle_lock:
        result, events = _request_prepare_locked(
            model_size, language, consumer=consumer, retry=retry
        )
    for event in events:
        _emit_preparation(event)
    return result


def request_prepare_configured(consumer):
    if consumer not in {"main", "candidate", "fallback"}:
        raise ValueError("Unknown preparation consumer: " + str(consumer))
    from core.config import _config_tx_lock, get_config
    events = []
    with _config_tx_lock:
        cfg = get_config()
        desired = desired_consumers_from_config(cfg)
        key = desired.get(consumer)
        if key is None:
            return None
        with _whisper_lifecycle_lock:
            result, events = _request_prepare_locked(
                key[0], key[1], consumer=consumer, retry=False, cfg=cfg
            )
    for event in events:
        _emit_preparation(event)
    return result


def release_prepare_consumer(consumer):
    if consumer not in {"main", "candidate", "fallback"}:
        raise ValueError("Unknown preparation consumer: " + str(consumer))
    events = []
    with _whisper_lifecycle_lock:
        with _preparation_condition:
            if _preparation_runtime is None:
                return
            if consumer not in _preparation_consumers:
                return
            _preparation_consumers.pop(consumer, None)
            before = {key: list(state["roles"]) for key, state in _preparation_states.items()}
            _refresh_preparation_roles_locked()
            for key, state in _preparation_states.items():
                if state["roles"] != before.get(key, []):
                    events.append(_preparation_event_locked(state))
            _preparation_condition.notify_all()
    for event in events:
        _emit_preparation(event)


def init_preparation_lane(callback=None):
    global _preparation_runtime, _preparation_callback, _preparation_revision
    global _preparation_committed_cfg, _preparation_config_version
    global _preparation_active, _preparation_pending, _preparation_states, _preparation_consumers
    global _whisper_preload_done, _whisper_preload_identity
    from core.config import _config_tx_lock, get_config, stt_config_fingerprint
    with _config_tx_lock:
        cfg = get_config()
        with _whisper_lifecycle_lock:
            with _preparation_condition:
                if _preparation_runtime is not None:
                    _preparation_callback = callback
                    return
            _whisper_retired_keys.clear()
            _whisper_preload_done = False
            _whisper_preload_identity = None
            with _preparation_condition:
                _preparation_runtime = uuid.uuid4().hex
                _preparation_revision = 0
                _preparation_callback = callback
                _preparation_active = None
                _preparation_pending = []
                _preparation_states = {}
                _preparation_consumers = {}
                _preparation_committed_cfg = cfg
                _preparation_config_version = stt_config_fingerprint(cfg)
                runtime = _preparation_runtime
            thread = threading.Thread(
                target=_preparation_worker,
                args=(runtime,),
                name="stt-prepare",
                daemon=True,
            )
            thread.start()


def shutdown_preparation_lane():
    global _preparation_runtime, _preparation_callback, _preparation_active
    global _preparation_revision, _preparation_pending, _preparation_states, _preparation_consumers
    global _preparation_committed_cfg, _preparation_config_version
    global _whisper_preload_done, _whisper_preload_identity, _whisper_gates, _engine
    to_close = []
    with _whisper_lifecycle_lock:
        with _preparation_condition:
            _preparation_runtime = None
            _preparation_revision = 0
            _preparation_callback = None
            _preparation_active = None
            _preparation_pending = []
            _preparation_states = {}
            _preparation_consumers = {}
            _preparation_condition.notify_all()
        _preparation_committed_cfg = None
        _preparation_config_version = None
        _whisper_retired_keys.clear()
        _whisper_preload_done = False
        _whisper_preload_identity = None
        with _engine_lock:
            for gate in list(_whisper_gates.values()):
                gate.retiring = True
                _maybe_close_locked(gate, to_close)
            _whisper_gates = {}
            _whisper_engines.clear()
            _engine = None
    seen = set()
    unique_close = []
    for engine in to_close:
        if id(engine) not in seen:
            seen.add(id(engine))
            unique_close.append(engine)
    for engine in unique_close:
        _close_whisper_engine(engine)


def get_ready(model_size=None, language=None):
    from core.config import get_config
    with _whisper_lifecycle_lock:
        cfg = get_config()
        key = normalize_whisper_key(model_size, language, cfg)
        if not _whisper_key_admissible_locked(key, cfg):
            return None
        with _engine_lock:
            engine = _whisper_engines.get(key)
            gate = _gate_for_engine_locked(engine) if engine is not None else None
            if engine is None or engine is _RETIRED_WHISPER_ENGINE:
                return None
            if getattr(engine, "_closed", False):
                return None
            if gate is not None and (gate.retiring or gate.closed_committed):
                return None
            loaded = bool(getattr(engine, "is_loaded", False))
            if not loaded:
                return None
            return engine


def _is_whisper_preloaded_locked(cfg=None):
    identity = _whisper_preload_identity
    if not _whisper_preload_done or not identity:
        return False
    try:
        engine, key = identity
    except Exception:
        return False
    if engine is None or engine is _RETIRED_WHISPER_ENGINE or getattr(engine, "_closed", False):
        return False
    gate = _gate_for_engine_locked(engine)
    if gate is None or gate.retiring or gate.closed_committed:
        return False
    if not getattr(engine, "is_loaded", False):
        return False
    if cfg is None:
        from core.config import get_config
        cfg = get_config()
    default_key = normalize_whisper_key(None, None, cfg)
    if key != default_key:
        return False
    with _engine_lock:
        return _whisper_engines.get(key) is engine


def _is_whisper_preloaded() -> bool:
    with _whisper_lifecycle_lock:
        return _is_whisper_preloaded_locked()


def _preparation_worker(runtime):
    global _preparation_active, _whisper_preload_done, _whisper_preload_identity
    from core.config import get_config
    while True:
        with _preparation_condition:
            if runtime != _preparation_runtime:
                return
            while runtime == _preparation_runtime and not _preparation_pending:
                _preparation_condition.wait()
                if runtime != _preparation_runtime:
                    return
        engine = None
        gate = None
        key = None
        attempt = None
        dequeue_event = None
        with _whisper_lifecycle_lock:
            with _preparation_condition:
                if runtime != _preparation_runtime:
                    return
                if not _preparation_pending:
                    continue
                state = None
                while _preparation_pending:
                    candidate = _preparation_pending.pop(0)
                    candidate_state = _preparation_states.get(candidate)
                    if candidate_state is None:
                        continue
                    if not candidate_state.get("roles") or candidate_state.get("phase") != "queued":
                        continue
                    key = candidate
                    state = candidate_state
                    break
                if state is None:
                    continue
                attempt = state["attempt_id"]
                _preparation_active = {
                    "runtime": runtime,
                    "key": key,
                    "attempt_id": attempt,
                }
                cfg = get_config()
                engine, gate = _get_or_create_whisper_engine_locked(key, cfg)
                if engine is None or engine is _RETIRED_WHISPER_ENGINE or getattr(
                    engine, "_closed", False
                ):
                    state["phase"] = "error"
                    state["error"] = "Whisper model is not available"
                    dequeue_event = _preparation_event_locked(state)
                else:
                    if gate is not None:
                        gate.loading += 1
                    state["phase"] = "resolving"
                    state["updated_at"] = time.time()
                    dequeue_event = _preparation_event_locked(state)
                _preparation_condition.notify_all()
        if dequeue_event is not None:
            _emit_preparation(dequeue_event)

        def progress(update, key=key, attempt=attempt, expected_state=state):
            event = None
            with _whisper_lifecycle_lock:
                with _preparation_condition:
                    if runtime != _preparation_runtime:
                        return
                    current = _preparation_states.get(key)
                    if current is not expected_state or current.get("attempt_id") != attempt:
                        return
                    if current.get("phase") in ("ready", "error", "retired"):
                        return
                    terminal = update.get("phase") in {"ready", "error"}
                    phase_changed = update.get("phase") != current["phase"]
                    bytes_changed = update.get("downloaded_bytes") != current["downloaded_bytes"]
                    last_emit = current[_LAST_PREPARATION_EMIT]
                    throttled = (
                        last_emit is not None
                        and not phase_changed
                        and time.monotonic() - last_emit < _PREPARATION_PROGRESS_MIN_INTERVAL
                    )
                    current.update(update)
                    changed = terminal or phase_changed or bytes_changed
                    event = _preparation_event_locked(current) if changed and not throttled else None
                    _preparation_condition.notify_all()
            if event is not None:
                _emit_preparation(event)

        try:
            if engine is not None and engine is not _RETIRED_WHISPER_ENGINE and not getattr(
                engine, "_closed", False
            ):
                engine.load_model(progress=progress, retry=True)
                if not getattr(engine, "is_loaded", False):
                    raise RuntimeError("Whisper model did not finish loading")
                progress({"phase": "ready", "error": None})
            elif dequeue_event is None:
                raise RuntimeError("Whisper model is not available")
        except Exception as exc:
            progress({"phase": "error", "error": str(exc)})
        finally:
            to_close = []
            with _whisper_lifecycle_lock:
                with _preparation_condition:
                    if gate is not None:
                        if gate.loading > 0:
                            gate.loading -= 1
                        _maybe_close_locked(gate, to_close)
                    if runtime == _preparation_runtime:
                        active_record = _preparation_active
                        record_matches = (
                            isinstance(active_record, dict)
                            and active_record.get("runtime") == runtime
                            and active_record.get("key") == key
                            and active_record.get("attempt_id") == attempt
                        )
                        state = _preparation_states.get(key) if key is not None else None
                        state_valid = state is not None and state.get("attempt_id") == attempt
                        if record_matches:
                            _preparation_active = None
                        if state_valid and state.get("phase") == "ready" and engine is not None:
                            if (
                                getattr(engine, "is_loaded", False)
                                and not getattr(engine, "_closed", False)
                                and gate is not None
                                and not gate.retiring
                                and not gate.closed_committed
                            ):
                                cfg_now = _preparation_committed_cfg
                                if cfg_now is None:
                                    cfg_now = get_config()
                                default_key = normalize_whisper_key(None, None, cfg_now)
                                with _engine_lock:
                                    cached = _whisper_engines.get(key) is engine
                                if key == default_key and cached:
                                    _whisper_preload_done = True
                                    _whisper_preload_identity = (engine, key)
                                else:
                                    _clear_preload_identity_for_locked(engine=engine, key=key)
                            else:
                                _clear_preload_identity_for_locked(engine=engine, key=key)
                        elif state_valid and state.get("phase") == "error":
                            _clear_preload_identity_for_locked(engine=engine, key=key)
                        active_key = _active_preparation_key_locked()
                        for pending_key, pending_state in _preparation_states.items():
                            if (
                                pending_state["phase"] == "queued"
                                and pending_state["roles"]
                                and pending_key not in _preparation_pending
                                and pending_key != active_key
                            ):
                                _preparation_pending.append(pending_key)
                        _preparation_condition.notify_all()
            for closing in to_close:
                _close_whisper_engine(closing)
        if runtime != _preparation_runtime:
            return


def _whisper_admissible_for_lease_locked(key, cfg, fallback):
    if not _whisper_key_admissible_locked(key, cfg):
        return False
    if _preparation_runtime is None or fallback:
        return True
    return key in desired_consumers_from_config(cfg).values()


class _WhisperEngineToken:
    def __init__(self, engine, gate=None):
        self.engine = engine
        self.gate = gate
        self._released = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.release()
        return False

    def release(self):
        if self.gate is None:
            return []
        gate = self.gate
        with _whisper_lifecycle_lock:
            if self._released:
                return []
            self._released = True
            gate.active -= 1
            closed = _maybe_close_locked(gate)
        for engine in closed:
            _close_whisper_engine(engine)
        return closed


def _lease_register_locked(engine, key, cfg, fallback):
    if engine is None:
        return None, None
    if engine is _RETIRED_WHISPER_ENGINE or getattr(engine, "_closed", False):
        return None, None
    if not _whisper_admissible_for_lease_locked(key, cfg, fallback):
        return None, None
    gate = _gate_for_engine_locked(engine)
    if gate is None:
        return _WhisperEngineToken(engine, None), engine
    if gate.retiring or gate.closed_committed:
        return None, None
    gate.keys.add(key)
    gate.active += 1
    return _WhisperEngineToken(engine, gate), engine


def _coerce_lease_key(model_size, language, cfg=None):
    if language is None and isinstance(model_size, (tuple, list)) and len(model_size) == 2:
        return normalize_whisper_key(model_size[0], model_size[1], cfg)
    return normalize_whisper_key(model_size, language, cfg)


def whisper_engine_lease(model_size=None, language=None, *, fallback: bool = False):
    @contextmanager
    def lease_cm():
        from core.config import get_config
        if not _get_stt_engine_is_patched():
            token = None
            with _whisper_lifecycle_lock:
                cfg = get_config()
                key = _coerce_lease_key(model_size, language, cfg)
                if _whisper_admissible_for_lease_locked(key, cfg, fallback):
                    engine, _ = _get_or_create_whisper_engine_locked(key, cfg)
                    token, _ = _lease_register_locked(engine, key, cfg, fallback)
            if token is None:
                yield None
                return
            try:
                yield token.engine
            finally:
                token.release()
            return
        with _whisper_lifecycle_lock:
            cfg = get_config()
            key = _coerce_lease_key(model_size, language, cfg)
        try:
            engine = get_stt_engine(
                provider="whisper", model_size=key[0], language=key[1]
            )
        except TypeError:
            if not fallback:
                raise
            engine = None
            fallback_inside_lock = True
        else:
            fallback_inside_lock = False
        token = None
        actions = None
        with _whisper_lifecycle_lock:
            cfg = get_config()
            if fallback_inside_lock:
                if _whisper_admissible_for_lease_locked(key, cfg, fallback):
                    engine, _ = _get_or_create_whisper_engine_locked(key, cfg)
                    token, _ = _lease_register_locked(engine, key, cfg, fallback)
            elif not _whisper_admissible_for_lease_locked(key, cfg, fallback):
                gate = _gate_for_engine_locked(engine) if engine is not None else None
                if gate is not None and (
                    gate.active == 0
                    and gate.loading == 0
                    and gate.keys.isdisjoint(desired_consumers_from_config(cfg).values())
                    and gate.keys.isdisjoint(config_referenced_keys_from_config(cfg))
                ):
                    to_close, descriptors = _retire_gate_identity_locked(gate, cfg)
                    events = _finalize_preparation_tx_locked(
                        descriptors,
                        cfg=_preparation_committed_cfg,
                        prev_cv=_preparation_config_version,
                        new_cv=_preparation_config_version,
                    )
                    actions = _PreparationActions(to_close, events)
            else:
                token, _ = _lease_register_locked(engine, key, cfg, fallback)
        if actions is not None:
            run_preparation_actions(actions)
        if token is None:
            yield None
            return
        try:
            yield token.engine
        finally:
            token.release()
    return lease_cm()


def whisper_engine_use(engine):
    if engine is None or engine is _RETIRED_WHISPER_ENGINE:
        return None
    from core.config import get_config
    with _whisper_lifecycle_lock:
        if getattr(engine, "_closed", False):
            return None
        gate = _gate_for_engine_locked(engine)
        if gate is None:
            return _WhisperEngineToken(engine, None)
        if gate.retiring or gate.closed_committed:
            return None
        cfg = get_config()
        if _preparation_runtime is not None and gate.keys and gate.keys.isdisjoint(
            desired_consumers_from_config(cfg).values()
        ):
            return None
        gate.active += 1
        return _WhisperEngineToken(engine, gate)


def whisper_lease_revalidate(token, expected_key, expected_version, *, cfg_getter=None):
    from core.config import get_config
    with _whisper_lifecycle_lock:
        cfg = (cfg_getter or get_config)()
        stamp = _preparation_version_stamp_locked(cfg_getter=lambda: cfg)
        committed = stamp["config_version"]
        gate = getattr(token, "gate", None) if token is not None else None
        active = token is not None and not getattr(token, "_released", False)
        if active and gate is not None:
            active = not gate.retiring and not gate.closed_committed
        if isinstance(expected_key, (tuple, list)):
            key = (expected_key[0], expected_key[1])
        else:
            key = normalize_whisper_key(None, None, cfg)
        fresh = bool(
            active
            and desired_consumers_from_config(cfg).get("main") == key
            and committed == expected_version
        )
        return {"fresh": fresh, "config_version": committed}


def whisper_endpoint_gate(key, state, *, cfg_getter=None):
    from core.config import get_config
    key = tuple(key) if isinstance(key, (tuple, list)) else normalize_whisper_key(key, None)
    with _whisper_lifecycle_lock:
        cfg = (cfg_getter or get_config)()
        phase = state.get("phase") if isinstance(state, dict) else None
        if (
            phase in ("retired", "ready")
            or not _whisper_key_admissible_locked(key, cfg)
            or desired_consumers_from_config(cfg).get("main") != key
        ):
            return "stale"
        if phase in ("error", "uninitialized"):
            return "error"
        return "pending"


def _apply_desired_consumers_locked(desired, descriptors):
    managed = ("main", "candidate", "fallback")
    desired_keys = set(desired.values())
    before = {key: list(state["roles"]) for key, state in _preparation_states.items()}
    for consumer in list(_preparation_consumers.keys()):
        if consumer in managed and consumer not in desired:
            _preparation_consumers.pop(consumer, None)
    for consumer, key in desired.items():
        _preparation_consumers[consumer] = key
        if key not in _preparation_states:
            _preparation_states[key] = _new_preparation_state(key, "queued")
    _refresh_preparation_roles_locked()
    active_key = _active_preparation_key_locked()
    for key in desired_keys:
        state = _preparation_states.get(key)
        if state is None:
            continue
        if (
            state["phase"] == "queued"
            and key not in _preparation_pending
            and key != active_key
        ):
            _preparation_pending.append(key)
    for key, state in _preparation_states.items():
        if key not in before or state["roles"] != before[key]:
            descriptors.append({"state": state})


def _delete_non_desired_states_locked(desired_keys, descriptors):
    removed_any = False
    for key in list(_preparation_states.keys()):
        if key not in desired_keys:
            _preparation_states.pop(key, None)
            removed_any = True
    _preparation_pending[:] = [
        key for key in _preparation_pending if key in desired_keys
    ]
    for consumer, selected in list(_preparation_consumers.items()):
        if selected not in desired_keys:
            _preparation_consumers.pop(consumer, None)
    _refresh_preparation_roles_locked()
    if removed_any:
        descriptors.append({"synthetic": True})


class _PreparationActions:
    def __init__(self, to_close=None, to_emit=None):
        self.to_close = list(to_close or [])
        self.to_emit = list(to_emit or [])
        self._lock = threading.Lock()
        self._consumed = False


def run_preparation_actions(actions):
    if actions is None:
        return
    with actions._lock:
        if actions._consumed:
            return
        actions._consumed = True
        to_close = actions.to_close
        to_emit = actions.to_emit
        actions.to_close = []
        actions.to_emit = []
    for engine in to_close:
        _close_whisper_engine(engine)
    for event in to_emit:
        _emit_preparation(event)


def reconcile_preparation(cfg_getter=None, *, defer=False):
    global _preparation_config_version, _preparation_committed_cfg
    from core.config import _config_tx_lock, get_config, stt_config_fingerprint
    getter = cfg_getter or get_config
    with _config_tx_lock:
        cfg = getter()
        to_close = []
        events = []
        with _whisper_lifecycle_lock:
            desired = desired_consumers_from_config(cfg)
            referenced = config_referenced_keys_from_config(cfg)
            desired_keys = set(desired.values())
            new_cv = stt_config_fingerprint(cfg)
            prev_cv = _preparation_config_version
            descriptors = []
            with _preparation_condition:
                if _preparation_runtime is not None:
                    _preparation_committed_cfg = cfg
                    _preparation_config_version = new_cv
                    _apply_desired_consumers_locked(desired, descriptors)
                    _delete_non_desired_states_locked(desired_keys, descriptors)
                    for consumer, selected in list(_preparation_consumers.items()):
                        if selected not in desired_keys:
                            _preparation_consumers.pop(consumer, None)
                    _refresh_preparation_roles_locked()
                    _preparation_condition.notify_all()
            for gate in list(_whisper_gates.values()):
                if gate.keys and gate.keys.isdisjoint(desired_keys):
                    _closed, retire_descriptors = _retire_gate_identity_locked(
                        gate, cfg, to_close=to_close
                    )
                    descriptors.extend(retire_descriptors)
                else:
                    _maybe_close_locked(gate, to_close)
            _whisper_retired_keys.difference_update(referenced)
            events = _finalize_preparation_tx_locked(
                descriptors, cfg=cfg, prev_cv=prev_cv, new_cv=new_cv
            )
            actions = _PreparationActions(to_close, events)
    if defer:
        return actions
    run_preparation_actions(actions)
    return None


def purge_unused_whisper_engines():
    return reconcile_preparation(cfg_getter=None)


def set_whisper_language(language: str) -> None:
    global _engine
    from core.config import get_config
    lang = (language or "auto").strip() or "auto"
    with _whisper_lifecycle_lock:
        cfg = get_config()
        with _engine_lock:
            model_size = getattr(_engine, "model_size", None) or cfg.whisper_model or "base"
        key = (model_size, lang)
        engine, gate = _get_or_create_whisper_engine_locked(key, cfg)
        if engine is not None and engine is not _RETIRED_WHISPER_ENGINE:
            with _engine_lock:
                _engine = engine


class WhisperInferenceBusy(RuntimeError):
    pass


def transcribe_whisper_for_test(engine, audio, sample_rate=16000, *, position="后端开发", language="Python", timeout=0.1):
    if not engine.is_loaded:
        raise RuntimeError("Whisper model is not ready")
    if not _whisper_infer_lock.acquire(timeout=max(0.0, timeout)):
        raise WhisperInferenceBusy("Whisper inference is busy")
    try:
        return engine.transcribe(audio, sample_rate, position=position, language=language)
    finally:
        _whisper_infer_lock.release()

# ---------------------------------------------------------------------------
# Circuit breaker for remote STT engines (doubao / generic)
# ---------------------------------------------------------------------------

_circuit_lock = threading.Lock()
_circuit_failures = 0
_circuit_open_until = 0.0
_circuit_failures_by_scope: dict[str, int] = {}
_circuit_open_until_by_scope: dict[str, float] = {}
CIRCUIT_THRESHOLD = 3
CIRCUIT_THRESHOLD_TIMEOUT = 5
CIRCUIT_COOLDOWN_SEC = 60.0
CIRCUIT_COOLDOWN_AUTH_SEC = 3600.0

_TIMEOUT_EXCEPTIONS = (TimeoutError,)
try:
    import websocket as _ws_mod
    _WS_TIMEOUT_EXC = getattr(_ws_mod, "WebSocketTimeoutException", None)
    if _WS_TIMEOUT_EXC:
        _TIMEOUT_EXCEPTIONS = (TimeoutError, _WS_TIMEOUT_EXC)
except ImportError:
    pass


def _is_timeout_error(err: Exception) -> bool:
    if isinstance(err, _TIMEOUT_EXCEPTIONS):
        return True
    msg = str(err).lower()
    return "timeout" in msg or "timed out" in msg


def _is_auth_error(err: Exception) -> bool:
    msg = str(err).lower()
    return "401" in msg or "403" in msg or "unauthorized" in msg or "forbidden" in msg or "grant not found" in msg


def _circuit_record_failure(is_timeout: bool = False, is_auth: bool = False, scope: str = "interviewer"):
    global _circuit_failures, _circuit_open_until
    circuit_scope = (scope or "interviewer").strip() or "interviewer"
    threshold = CIRCUIT_THRESHOLD_TIMEOUT if is_timeout else CIRCUIT_THRESHOLD
    with _circuit_lock:
        failures = _circuit_failures_by_scope.get(circuit_scope, 0) + 1
        _circuit_failures_by_scope[circuit_scope] = failures
        if circuit_scope == "interviewer":
            _circuit_failures = failures
        if failures >= threshold:
            cooldown = CIRCUIT_COOLDOWN_AUTH_SEC if is_auth else CIRCUIT_COOLDOWN_SEC
            open_until = time.monotonic() + cooldown
            _circuit_open_until_by_scope[circuit_scope] = open_until
            if circuit_scope == "interviewer":
                _circuit_open_until = open_until
            _log.warning(
                "STT circuit OPEN scope=%s after %d failures (timeout=%s auth=%s), fallback for %.0fs",
                circuit_scope, failures, is_timeout, is_auth, cooldown,
            )


def _circuit_reset(scope: str = "interviewer"):
    global _circuit_failures, _circuit_open_until
    circuit_scope = (scope or "interviewer").strip() or "interviewer"
    with _circuit_lock:
        if _circuit_failures_by_scope.get(circuit_scope, 0) > 0:
            _circuit_failures_by_scope[circuit_scope] = 0
            _circuit_open_until_by_scope[circuit_scope] = 0.0
        if circuit_scope == "interviewer" and _circuit_failures > 0:
            _circuit_failures = 0
            _circuit_open_until = 0.0


def _is_circuit_open(scope: str = "interviewer") -> bool:
    circuit_scope = (scope or "interviewer").strip() or "interviewer"
    with _circuit_lock:
        failures = _circuit_failures_by_scope.get(circuit_scope, _circuit_failures if circuit_scope == "interviewer" else 0)
        open_until = _circuit_open_until_by_scope.get(
            circuit_scope,
            _circuit_open_until if circuit_scope == "interviewer" else 0.0,
        )
        if failures < CIRCUIT_THRESHOLD:
            return False
        if time.monotonic() >= open_until:
            return False
        return True


def _call_circuit_open(scope: str) -> bool:
    try:
        return _is_circuit_open(scope)
    except TypeError:
        return _is_circuit_open()


def _call_circuit_reset(scope: str) -> None:
    try:
        _circuit_reset(scope)
    except TypeError:
        _circuit_reset()


def _call_circuit_record_failure(scope: str, *, is_timeout: bool, is_auth: bool) -> None:
    try:
        _circuit_record_failure(is_timeout=is_timeout, is_auth=is_auth, scope=scope)
    except TypeError:
        _circuit_record_failure(is_timeout=is_timeout, is_auth=is_auth)


def _pad_audio_tail_silence(
    audio: np.ndarray,
    sample_rate: int,
    *,
    pad_ms: int,
) -> np.ndarray:
    if sample_rate <= 0 or len(audio) <= 0 or pad_ms <= 0:
        return audio
    pad_samples = int(round(sample_rate * (pad_ms / 1000.0)))
    if pad_samples <= 0:
        return audio
    return np.concatenate([audio, np.zeros(pad_samples, dtype=audio.dtype)])


# ---------------------------------------------------------------------------
# Whisper fallback (lazy init)
# ---------------------------------------------------------------------------

def _get_whisper_fallback() -> STTEngine:
    global _engine, _whisper_preload_done
    from core.config import get_config
    cfg = get_config()
    size = cfg.whisper_model or "base"
    lang = cfg.whisper_language or "auto"
    engine = get_stt_engine(provider="whisper", model_size=size, language=lang)
    if not engine.is_loaded:
        request_prepare(size, lang, consumer="fallback")
    return engine


def _transcribe_with_whisper_lock(
    engine: STTEngine,
    audio: np.ndarray,
    sample_rate: int,
    position: str,
    language: str,
    whisper_lock_timeout_sec: Optional[float] = None,
) -> str:
    if not getattr(engine, "is_loaded", False):
        return ""
    acquired = False
    try:
        if whisper_lock_timeout_sec is None:
            _whisper_infer_lock.acquire()
            acquired = True
        else:
            acquired = _whisper_infer_lock.acquire(timeout=max(0.0, whisper_lock_timeout_sec))
        if not acquired:
            _log.debug("Whisper skip reason=infer_lock_busy model=%s", getattr(engine, "model_size", ""))
            return ""
        return engine.transcribe(audio, sample_rate, position=position, language=language)
    finally:
        if acquired:
            _whisper_infer_lock.release()


def _whisper_transcribe(
    audio: np.ndarray,
    sample_rate: int,
    position: str,
    language: str,
    *,
    model_size: Optional[str] = None,
    whisper_language: Optional[str] = None,
    whisper_lock_timeout_sec: Optional[float] = None,
) -> str:
    with whisper_engine_lease(model_size, whisper_language, fallback=True) as engine:
        if engine is None:
            return ""
        if not engine.is_loaded:
            state = request_prepare(model_size, whisper_language, consumer="fallback")
            if state.get("phase") != "uninitialized":
                return ""
            # No lifespan-managed lane (router-only mount, CLI, bench): nobody would
            # ever run the preparation, so keep the legacy synchronous load.
            _log.info("Whisper: loading model %s outside the preparation lane", getattr(engine, "model_size", ""))
            engine.load_model()
            if not getattr(engine, "is_loaded", False):
                return ""
        return _transcribe_with_whisper_lock(
            engine,
            audio,
            sample_rate,
            position,
            language,
            whisper_lock_timeout_sec,
        )


def _remove_whisper_engine_aliases_locked(
    engine: STTEngine,
    *,
    keep_key: Optional[tuple[str, str]] = None,
) -> None:
    for cached_key, cached_engine in list(_whisper_engines.items()):
        if cached_engine is engine and cached_key != keep_key:
            _whisper_engines.pop(cached_key, None)


def _is_whisper_engine_loaded(
    model_size: Optional[str] = None,
    whisper_language: Optional[str] = None,
) -> bool:
    from core.config import get_config

    with _whisper_lifecycle_lock:
        cfg = get_config()
        key = normalize_whisper_key(model_size, whisper_language, cfg)
        if not _whisper_key_admissible_locked(key, cfg):
            return False
        with _engine_lock:
            engine = _whisper_engines.get(key)
            gate = _gate_for_engine_locked(engine) if engine is not None else None
            if engine is None or engine is _RETIRED_WHISPER_ENGINE or getattr(engine, "_closed", False):
                return False
            if gate is not None and (gate.retiring or gate.closed_committed):
                return False
            return bool(getattr(engine, "is_loaded", False))


def _whisper_transcribe_fallback(
    audio: np.ndarray,
    sample_rate: int,
    position: str,
    language: str,
    *,
    model_size: Optional[str] = None,
    whisper_language: Optional[str] = None,
    status_event_type: str = "stt_status",
    whisper_lock_timeout_sec: Optional[float] = None,
) -> str:
    """Fallback through Whisper, loading it first if preload has not completed."""
    global _whisper_preload_done, _whisper_preload_identity
    from core.config import get_config
    with whisper_engine_lease(model_size, whisper_language, fallback=True) as engine:
        if engine is None:
            return ""
        with _whisper_lifecycle_lock:
            cfg = get_config()
        size = model_size or getattr(cfg, "whisper_model", None) or "base"
        lang = whisper_language or getattr(cfg, "whisper_language", None) or "auto"
        if not getattr(engine, "is_loaded", False):
            state = request_prepare(size, lang, consumer="fallback")
            if state.get("phase") != "uninitialized":
                return ""
            # Same legacy contract as _whisper_transcribe: without a lane there is no
            # worker to prepare the model, so a queue-only return would stay empty.
            _log.info("Whisper fallback: loading model %s outside the preparation lane", size)
            engine.load_model()
        if not getattr(engine, "is_loaded", False):
            return ""
        with _whisper_lifecycle_lock:
            cfg = get_config()
            key = normalize_whisper_key(size, lang, cfg)
            default_key = normalize_whisper_key(None, None, cfg)
            gate = _gate_for_engine_locked(engine)
            with _engine_lock:
                cached = _whisper_engines.get(key) is engine
            if (
                key == default_key
                and gate is not None
                and not gate.retiring
                and not gate.closed_committed
                and not getattr(engine, "_closed", False)
                and cached
            ):
                _whisper_preload_done = True
                _whisper_preload_identity = (engine, key)
            else:
                _clear_preload_identity_for_locked(engine=engine, key=key)
        return _transcribe_with_whisper_lock(
            engine,
            audio,
            sample_rate,
            position,
            language,
            whisper_lock_timeout_sec,
        )


def _call_whisper_transcribe(
    audio: np.ndarray,
    sample_rate: int,
    position: str,
    language: str,
    *,
    model_size: Optional[str] = None,
    whisper_language: Optional[str] = None,
    whisper_lock_timeout_sec: Optional[float] = None,
) -> str:
    try:
        return _whisper_transcribe(
            audio,
            sample_rate,
            position,
            language,
            model_size=model_size,
            whisper_language=whisper_language,
            whisper_lock_timeout_sec=whisper_lock_timeout_sec,
        )
    except TypeError:
        return _whisper_transcribe(audio, sample_rate, position, language)


def _call_whisper_transcribe_fallback(
    audio: np.ndarray,
    sample_rate: int,
    position: str,
    language: str,
    *,
    model_size: Optional[str] = None,
    whisper_language: Optional[str] = None,
    status_event_type: str = "stt_status",
    whisper_lock_timeout_sec: Optional[float] = None,
) -> str:
    try:
        return _whisper_transcribe_fallback(
            audio,
            sample_rate,
            position,
            language,
            model_size=model_size,
            whisper_language=whisper_language,
            status_event_type=status_event_type,
            whisper_lock_timeout_sec=whisper_lock_timeout_sec,
        )
    except TypeError:
        return _whisper_transcribe_fallback(audio, sample_rate, position, language)


def _do_whisper_load():
    request_prepare(consumer="fallback")


def preload_whisper_fallback() -> None:
    """Request the optional remote-provider fallback on the managed lane."""
    request_prepare_configured("fallback")


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_stt_engine(
    provider: Optional[str] = None,
    model_size: Optional[str] = None,
    language: Optional[str] = None,
):
    """返回当前配置对应的 STT 引擎：whisper（本地）/ doubao（豆包）/ generic（通用 HTTP）。"""
    from core.config import get_config
    global _engine
    if provider is None or provider == "whisper":
        with _whisper_lifecycle_lock:
            cfg = get_config()
            effective_provider = provider or cfg.stt_provider
            if effective_provider == "whisper":
                key = normalize_whisper_key(model_size, language, cfg)
                if not _whisper_key_admissible_locked(key, cfg):
                    return _RETIRED_WHISPER_ENGINE
                engine, _gate = _get_or_create_whisper_engine_locked(key, cfg)
                return engine
        if provider is None:
            cfg = get_config()
    else:
        cfg = get_config()
        effective_provider = provider
    if effective_provider == "doubao":
        global _doubao_engine
        if _doubao_engine is None or (
            getattr(_doubao_engine, "access_token", None) != (cfg.doubao_stt_access_token or "")
            or getattr(_doubao_engine, "api_key", None) != (cfg.doubao_stt_api_key or "")
            or getattr(_doubao_engine, "app_id", None) != (cfg.doubao_stt_app_id or "")
        ):
            with _engine_lock:
                if _doubao_engine is None or (
                    getattr(_doubao_engine, "access_token", None) != (cfg.doubao_stt_access_token or "")
                    or getattr(_doubao_engine, "api_key", None) != (cfg.doubao_stt_api_key or "")
                    or getattr(_doubao_engine, "app_id", None) != (cfg.doubao_stt_app_id or "")
                ):
                    _doubao_engine = DoubaoSTT(
                        access_token=cfg.doubao_stt_access_token or "",
                        app_id=cfg.doubao_stt_app_id or "",
                        api_key=cfg.doubao_stt_api_key or "",
                        resource_id=cfg.doubao_stt_resource_id or "volc.seedasr.sauc.duration",
                        boosting_table_id=cfg.doubao_stt_boosting_table_id or "",
                    )
            return _doubao_engine
    if effective_provider == "generic":
        global _generic_engine
        api_key = cfg.generic_stt_api_key or ""
        with _engine_lock:
            if (
                _generic_engine is None
                or _generic_engine.api_base_url != cfg.generic_stt_api_base_url
                or _generic_engine.api_key != api_key
                or _generic_engine.model != cfg.generic_stt_model
                or _generic_engine.custom_headers != getattr(cfg, "generic_stt_custom_headers", "")
            ):
                _generic_engine = GenericHTTPSTT(
                    api_base_url=cfg.generic_stt_api_base_url,
                    api_key=api_key,
                    model=cfg.generic_stt_model,
                    custom_headers=getattr(cfg, "generic_stt_custom_headers", ""),
                )
            return _generic_engine
    raise RuntimeError(f"未知 STT provider: {effective_provider}")


_ORIGINAL_GET_STT_ENGINE = get_stt_engine


def _get_stt_engine_is_patched():
    return _ORIGINAL_GET_STT_ENGINE is not None and get_stt_engine is not _ORIGINAL_GET_STT_ENGINE


def transcribe_with_fallback(
    audio: np.ndarray,
    sample_rate: int,
    position: str = "",
    language: str = "",
    *,
    provider: Optional[str] = None,
    whisper_model: Optional[str] = None,
    whisper_language: Optional[str] = None,
    allow_remote: bool = True,
    status_event_type: str = "stt_status",
    scope: str = "interviewer",
    whisper_lock_timeout_sec: Optional[float] = None,
    whisper_require_loaded: bool = False,
    fallback_on_empty_remote: bool = False,
) -> str:
    """Resilient transcription: retry once, then fallback to whisper, with circuit breaker.

    Flow:
      1. If circuit breaker is open and provider != whisper → go straight to whisper.
      2. Try primary engine (up to 2 attempts with 0.3s gap).
      3. On failure → record circuit failure → fallback to whisper.
    """
    from core.config import get_config
    from api.realtime.ws import broadcast

    cfg = get_config()
    selected_provider = provider or cfg.stt_provider
    if selected_provider in ("doubao", "generic") and not allow_remote:
        selected_provider = "whisper"
    is_remote = selected_provider in ("doubao", "generic")
    audio_sec = len(audio) / sample_rate if sample_rate and len(audio) else 0.0
    circuit_scope = (scope or "interviewer").strip() or "interviewer"
    fallback_event_type = "candidate_stt_fallback" if circuit_scope == "candidate" else "stt_fallback"

    if is_remote and _call_circuit_open(circuit_scope):
        _log.info("STT circuit open, using whisper fallback directly")
        broadcast({"type": fallback_event_type, "scope": circuit_scope, "from": selected_provider, "to": "whisper", "reason": "circuit_open"})
        whisper_loaded = _is_whisper_engine_loaded(whisper_model, whisper_language)
        try:
            if whisper_loaded:
                broadcast(legacy_status_payload(status_event_type, loaded=True, loading=False, provider="whisper"))
                return _call_whisper_transcribe(
                    audio,
                    sample_rate,
                    position,
                    language,
                    model_size=whisper_model,
                    whisper_language=whisper_language,
                    whisper_lock_timeout_sec=whisper_lock_timeout_sec,
                )
            return _call_whisper_transcribe_fallback(
                audio,
                sample_rate,
                position,
                language,
                model_size=whisper_model,
                whisper_language=whisper_language,
                status_event_type=status_event_type,
                whisper_lock_timeout_sec=whisper_lock_timeout_sec,
            )
        except Exception as e:
            _log.error("Whisper fallback also failed: %s", e, exc_info=True)
            return ""

    primary = None
    if selected_provider != "whisper":
        try:
            primary = get_stt_engine(
                provider=selected_provider,
                model_size=whisper_model,
                language=whisper_language,
            )
        except TypeError:
            # Backward compatibility for tests or plugins monkeypatching the old
            # two-argument factory signature.
            primary = get_stt_engine(
                model_size=whisper_model,
                language=whisper_language,
            )
    last_err: Optional[Exception] = None

    is_timeout_err = False
    is_auth_err = False
    max_attempts = 2 if is_remote else 1
    for attempt in range(max_attempts):
        try:
            if selected_provider == "whisper":
                with whisper_engine_lease(whisper_model, whisper_language) as primary:
                    if primary is None:
                        return ""
                    if not primary.is_loaded:
                        if whisper_require_loaded:
                            return ""
                        prep_state = request_prepare(
                            whisper_model, whisper_language,
                            consumer="candidate" if circuit_scope == "candidate" else "main",
                        )
                        if prep_state.get("phase") != "uninitialized":
                            return ""
                        # No lifespan-managed lane (router-only mount, CLI, bench):
                        # nobody would run the preparation, so keep the legacy load.
                        _log.info("Whisper: loading model %s outside the preparation lane", whisper_model)
                        primary.load_model()
                        if not primary.is_loaded:
                            return ""
                    acquired = False
                    try:
                        if whisper_lock_timeout_sec is None:
                            _whisper_infer_lock.acquire()
                            acquired = True
                        else:
                            acquired = _whisper_infer_lock.acquire(timeout=max(0.0, whisper_lock_timeout_sec))
                        if not acquired:
                            _log.debug(
                                "Whisper skip scope=%s reason=infer_lock_busy model=%s audio=%.1fs",
                                circuit_scope,
                                getattr(primary, "model_size", ""),
                                audio_sec,
                            )
                            return ""
                        text = primary.transcribe(audio, sample_rate, position=position, language=language)
                    finally:
                        if acquired:
                            _whisper_infer_lock.release()
            else:
                text = primary.transcribe(audio, sample_rate, position=position, language=language)
            if is_remote and not (text or "").strip():
                _log.warning(
                    "STT %s returned empty text scope=%s raw=%.1fs fallback_on_empty=%s",
                    selected_provider,
                    circuit_scope,
                    audio_sec,
                    fallback_on_empty_remote,
                )
                if (
                    circuit_scope == "interviewer"
                    and audio_sec > 0.0
                    and audio_sec <= REMOTE_EMPTY_RETRY_MAX_AUDIO_SEC
                ):
                    try:
                        retry_audio = _pad_audio_tail_silence(
                            audio,
                            sample_rate,
                            pad_ms=REMOTE_EMPTY_RETRY_PAD_MS,
                        )
                        retry_audio_sec = len(retry_audio) / sample_rate if sample_rate else audio_sec
                        _log.info(
                            "STT %s retrying empty interviewer segment with tail pad raw=%.1fs padded=%.1fs",
                            selected_provider,
                            audio_sec,
                            retry_audio_sec,
                        )
                        retry_text = primary.transcribe(
                            retry_audio,
                            sample_rate,
                            position=position,
                            language=language,
                        )
                        if (retry_text or "").strip():
                            _call_circuit_reset(circuit_scope)
                            broadcast(legacy_status_payload(
                                status_event_type,
                                loaded=bool(primary.is_loaded),
                                loading=False,
                                provider=selected_provider,
                            ))
                            return retry_text
                    except Exception as retry_err:
                        _log.warning(
                            "STT %s empty-text retry failed scope=%s: %s",
                            selected_provider,
                            circuit_scope,
                            retry_err,
                        )
                if not fallback_on_empty_remote and audio_sec < 5.0:
                    _log.info(
                        "STT %s returned empty text for short audio %.1fs; suppress fallback",
                        selected_provider,
                        audio_sec,
                    )
                    return ""
                last_err = RuntimeError(f"{selected_provider} 返回空文本")
                break
            if is_remote:
                _call_circuit_reset(circuit_scope)
                broadcast(legacy_status_payload(status_event_type, loaded=bool(primary.is_loaded), loading=False, provider=selected_provider))
            return text
        except Exception as e:
            last_err = e
            is_timeout_err = _is_timeout_error(e)
            is_auth_err = _is_auth_error(e)
            if attempt == 0 and is_remote:
                if is_timeout_err or is_auth_err:
                    _log.warning("STT %s attempt 1 %s, skipping retry: %s", selected_provider,
                                 "auth error" if is_auth_err else "timeout", e)
                    break
                _log.warning("STT %s attempt 1 failed, retrying: %s", selected_provider, e)
                time.sleep(0.3)
            else:
                _log.error("STT %s attempt %d failed: %s", selected_provider, attempt + 1, e)

    if is_remote and last_err is not None:
        _call_circuit_record_failure(circuit_scope, is_timeout=is_timeout_err, is_auth=is_auth_err)

    if is_remote:
        _log.warning("STT fallback to whisper (primary=%s err=%s)", selected_provider, last_err)
        broadcast({"type": fallback_event_type, "scope": circuit_scope, "from": selected_provider, "to": "whisper", "reason": str(last_err)[:80]})
        whisper_loaded = _is_whisper_engine_loaded(whisper_model, whisper_language)
        try:
            if whisper_loaded:
                broadcast(legacy_status_payload(status_event_type, loaded=True, loading=False, provider="whisper"))
                return _call_whisper_transcribe(
                    audio,
                    sample_rate,
                    position,
                    language,
                    model_size=whisper_model,
                    whisper_language=whisper_language,
                    whisper_lock_timeout_sec=whisper_lock_timeout_sec,
                )
            return _call_whisper_transcribe_fallback(
                audio,
                sample_rate,
                position,
                language,
                model_size=whisper_model,
                whisper_language=whisper_language,
                status_event_type=status_event_type,
                whisper_lock_timeout_sec=whisper_lock_timeout_sec,
            )
        except Exception as e:
            _log.error("Whisper fallback also failed: %s", e, exc_info=True)

    return ""
