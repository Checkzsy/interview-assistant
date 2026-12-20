"""Regression tests for Whisper engine cache reclamation (ralplan v53).

Stage 0 (RED): ``TestPreFixRed`` uses only HEAD-existing public APIs and must
fail on HEAD with exactly 7 AssertionErrors and 0 errors.  New-protocol
classes (TestNewProtocolStage1Config .. TestNewProtocolStage4Endpoints) import
new APIs lazily inside test bodies so this module stays importable at every
implementation stage.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import threading
import time
import types
from pathlib import Path

import numpy as np
import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.stt import factory  # noqa: E402

core_config = importlib.import_module("core.config")
common_router = importlib.import_module("api.common.router")
pipeline = importlib.import_module("api.assist.pipeline")


def _wait(predicate, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    assert predicate()


def _make_cfg(**overrides):
    base = dict(
        stt_provider="whisper",
        whisper_model="small",
        whisper_language="zh",
        whisper_preload=False,
        candidate_asr_enabled=False,
        candidate_stt_provider="whisper",
        candidate_whisper_model="",
        candidate_whisper_language="",
        candidate_remote_stt_enabled=False,
        doubao_stt_app_id="",
        doubao_stt_access_token="",
        doubao_stt_api_key="",
        doubao_stt_resource_id="",
        doubao_stt_boosting_table_id="",
        generic_stt_api_base_url="",
        generic_stt_api_key="",
        generic_stt_model="",
        generic_stt_custom_headers="",
    )
    base.update(overrides)
    return types.SimpleNamespace(**base)


def _install_cfg(monkeypatch, cfg):
    monkeypatch.setattr(core_config, "get_config", lambda: cfg)
    monkeypatch.setattr(common_router, "get_config", lambda: cfg)


def _compat_reconcile(cfg):
    reconcile = getattr(factory, "reconcile_preparation", None)
    if reconcile is not None:
        reconcile(cfg_getter=lambda: cfg)
        return
    common_router._reconcile_stt_preparation(cfg)


class _FakeWhisperEngine:
    """Minimal STTEngine stand-in with observable load/close/transcribe hooks."""

    def __init__(self, model_size="base", language="auto", *, load_hook=None, transcribe_hook=None):
        self.model_size = model_size
        self.language = language
        self._loaded = False
        self._loading = False
        self._closed = False
        self.close_calls = 0
        self.load_calls = 0
        self.load_hook = load_hook
        self.transcribe_hook = transcribe_hook

    @property
    def is_loaded(self):
        return self._loaded

    @property
    def is_loading(self):
        return self._loading

    def load_model(self, progress=None, retry=False):
        self.load_calls += 1
        self._loading = True
        try:
            if self.load_hook is not None:
                self.load_hook(self)
        finally:
            self._loading = False
        if not self._closed:
            self._loaded = True

    def transcribe(self, audio, sample_rate, position="", language=""):
        if self._closed:
            return ""
        if self.transcribe_hook is not None:
            return self.transcribe_hook(self, audio, sample_rate, position, language)
        return "hello"

    def close(self):
        self.close_calls += 1
        self._closed = True
        self._loaded = False


def _install_fake_engines(monkeypatch, *, load_hook=None, transcribe_hook=None):
    created = []

    def make(model_size="base", language="auto", **_kwargs):
        engine = _FakeWhisperEngine(
            model_size, language, load_hook=load_hook, transcribe_hook=transcribe_hook,
        )
        created.append(engine)
        return engine

    monkeypatch.setattr(factory, "STTEngine", make)
    return created


class _ObservedLock:
    """Lock proxy that records when a second acquirer blocks."""

    def __init__(self):
        self._lock = threading.Lock()
        self.waiter_seen = threading.Event()

    def acquire(self, blocking=True, timeout=-1):
        if blocking and self._lock.locked():
            self.waiter_seen.set()
        if not blocking:
            return self._lock.acquire(blocking=False)
        if timeout is None or timeout < 0:
            return self._lock.acquire()
        return self._lock.acquire(timeout=timeout)

    def release(self):
        self._lock.release()

    def locked(self):
        return self._lock.locked()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *exc):
        self.release()
        return False


@pytest.fixture
def factory_state(monkeypatch):
    factory.shutdown_preparation_lane()
    monkeypatch.setattr(factory, "_whisper_engines", {})
    monkeypatch.setattr(factory, "_engine", None)
    yield
    factory.shutdown_preparation_lane()


class TestPreFixRed:
    def test_pre_fix_reclaims_after_active_inference(self, monkeypatch, factory_state):
        cfg = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        transcribe_started = threading.Event()
        transcribe_release = threading.Event()

        def transcribe_hook(engine, audio, sample_rate, position, language):
            transcribe_started.set()
            assert transcribe_release.wait(5)
            return "hello"

        _install_fake_engines(monkeypatch, transcribe_hook=transcribe_hook)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            old_engine = factory.get_ready("small", "zh")

            results = []

            def run():
                results.append(factory.transcribe_with_fallback(
                    np.zeros(16000, dtype=np.float32), 16000,
                    provider="whisper", whisper_model="small", whisper_language="zh",
                ))

            worker = threading.Thread(target=run)
            worker.start()
            assert transcribe_started.wait(5)

            cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)

            # An engine backing an active transcription lease must not close.
            assert old_engine.close_calls == 0

            transcribe_release.set()
            worker.join(5)
            assert not worker.is_alive()
            assert results == ["hello"]

            _wait(lambda: old_engine.close_calls == 1)
            assert ("small", "zh") not in factory._whisper_engines
        finally:
            transcribe_release.set()
            factory.shutdown_preparation_lane()

    def test_pre_fix_waiter_survives_and_engine_closes_once(self, monkeypatch, factory_state):
        cfg = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        first_started = threading.Event()
        first_release = threading.Event()
        calls = []

        def transcribe_hook(engine, audio, sample_rate, position, language):
            calls.append(1)
            if len(calls) == 1:
                first_started.set()
                assert first_release.wait(5)
            return "hello"

        observed_lock = _ObservedLock()
        monkeypatch.setattr(factory, "_whisper_infer_lock", observed_lock)
        _install_fake_engines(monkeypatch, transcribe_hook=transcribe_hook)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            old_engine = factory.get_ready("small", "zh")
            audio = np.zeros(16000, dtype=np.float32)
            results = []

            def run():
                results.append(factory.transcribe_with_fallback(
                    audio, 16000, provider="whisper", whisper_model="small", whisper_language="zh",
                ))

            first = threading.Thread(target=run)
            first.start()
            assert first_started.wait(5)
            second = threading.Thread(target=run)
            second.start()
            assert observed_lock.waiter_seen.wait(5)

            cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)
            assert old_engine.close_calls == 0

            first_release.set()
            first.join(5)
            second.join(5)
            assert not first.is_alive() and not second.is_alive()
            assert results == ["hello", "hello"]

            _wait(lambda: old_engine.close_calls == 1)
            assert old_engine.close_calls == 1
            assert ("small", "zh") not in factory._whisper_engines
        finally:
            first_release.set()
            factory.shutdown_preparation_lane()

    def test_pre_fix_stale_loading_engine_closed_and_not_cached(self, monkeypatch, factory_state):
        cfg = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        load_started = threading.Event()
        load_release = threading.Event()

        def load_hook(engine):
            load_started.set()
            assert load_release.wait(5)

        created = _install_fake_engines(monkeypatch, load_hook=load_hook)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            assert load_started.wait(5)
            old_engine = created[0]
            assert old_engine.model_size == "small"
            assert old_engine.language == "zh"

            cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)
            assert old_engine.close_calls == 0

            load_release.set()
            _wait(lambda: old_engine.close_calls == 1)
            assert old_engine.is_loaded is False
            assert ("small", "zh") not in factory._whisper_engines
            _wait(lambda: factory.get_ready("medium", "zh") is not None)
        finally:
            load_release.set()
            factory.shutdown_preparation_lane()

    def test_pre_fix_switch_back_creates_fresh_engine(self, monkeypatch, factory_state):
        cfg_a = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg_a)
        _install_fake_engines(monkeypatch)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            old_engine = factory.get_ready("small", "zh")

            cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)
            _wait(lambda: factory.get_ready("medium", "zh") is not None)
            _wait(lambda: old_engine.close_calls == 1)

            cfg_c = _make_cfg(whisper_model="small", whisper_language="zh")
            _install_cfg(monkeypatch, cfg_c)
            _compat_reconcile(cfg_c)
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            new_engine = factory.get_ready("small", "zh")

            assert new_engine is not old_engine
            assert old_engine.close_calls == 1
        finally:
            factory.shutdown_preparation_lane()

    def test_pre_fix_rapid_switches_close_each_old_engine_once(self, monkeypatch, factory_state):
        cfg = _make_cfg(whisper_model="tiny", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        _install_fake_engines(monkeypatch)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("tiny", "zh", consumer="main")
            _wait(lambda: factory.get_ready("tiny", "zh") is not None)
            engines = [factory.get_ready("tiny", "zh")]

            for model_name in ("base", "small", "medium"):
                cfg = _make_cfg(whisper_model=model_name, whisper_language="zh")
                _install_cfg(monkeypatch, cfg)
                _compat_reconcile(cfg)
                _wait(lambda m=model_name: factory.get_ready(m, "zh") is not None)
                engines.append(factory.get_ready(model_name, "zh"))

            _wait(
                lambda: all(e.close_calls == 1 for e in engines[:-1])
                and len(factory._whisper_engines) <= 1
            )
            for old in engines[:-1]:
                assert old.close_calls == 1
            assert engines[-1].close_calls == 0
            assert ("medium", "zh") in factory._whisper_engines
        finally:
            factory.shutdown_preparation_lane()

    def test_pre_fix_failed_save_never_publishes_cfg(self, monkeypatch, tmp_path):
        path = tmp_path / "config.json"
        path.write_text('{"whisper_model": "tiny"}', encoding="utf-8")
        before_bytes = path.read_bytes()
        old_cfg = core_config.AppConfig(whisper_model="tiny", whisper_language="zh")
        monkeypatch.setattr(core_config, "_config", old_cfg)
        monkeypatch.setattr(core_config, "CONFIG_FILE", str(path))
        save_calls = []

        def failing_save(cfg):
            save_calls.append(cfg)
            return False

        monkeypatch.setattr(core_config, "_save_config", failing_save)

        ConfigSaveError = getattr(core_config, "ConfigSaveError", None)
        assert ConfigSaveError is not None

        with pytest.raises(ConfigSaveError):
            core_config.update_config({"whisper_model": "small"})

        assert core_config.get_config() is old_cfg
        assert core_config.get_config().whisper_model == "tiny"
        assert len(save_calls) == 1
        assert path.read_bytes() == before_bytes

    def test_pre_fix_shutdown_defers_close_while_loading(self, monkeypatch, factory_state):
        load_started = threading.Event()
        load_release = threading.Event()

        def load_hook(engine):
            load_started.set()
            assert load_release.wait(5)

        created = _install_fake_engines(monkeypatch, load_hook=load_hook)
        cfg = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        factory.init_preparation_lane(lambda *a, **k: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            assert load_started.wait(5)
            engine = created[0]

            factory.shutdown_preparation_lane()
            assert engine.close_calls == 0
            assert getattr(factory, "_whisper_gates", {}) == {}

            load_release.set()
            _wait(lambda: engine.close_calls == 1)
            assert engine.is_loaded is False
        finally:
            load_release.set()
            factory.shutdown_preparation_lane()


class TestNewProtocolStage1Config:
    @pytest.fixture
    def config_env(self, monkeypatch, tmp_path):
        path = tmp_path / "config.json"
        path.write_text('{"whisper_model": "tiny"}', encoding="utf-8")
        old_cfg = core_config.AppConfig(whisper_model="tiny", whisper_language="zh")
        monkeypatch.setattr(core_config, "_config", old_cfg)
        monkeypatch.setattr(core_config, "CONFIG_FILE", str(path))
        return path, old_cfg

    def test_update_config_write_then_publish(self, monkeypatch, config_env):
        path, old_cfg = config_env
        observed = []
        real_replace = core_config.os.replace

        def recording_replace(src, dst):
            observed.append(core_config._config)
            return real_replace(src, dst)

        monkeypatch.setattr(core_config.os, "replace", recording_replace)

        new_cfg = core_config.update_config({"whisper_model": "small"})

        assert new_cfg is not old_cfg
        assert new_cfg.whisper_model == "small"
        assert core_config.get_config() is new_cfg
        assert observed == [old_cfg], "publish must happen strictly after os.replace"
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["whisper_model"] == "small"
        assert "resume_text" not in data

    def test_update_config_save_failure_no_side_effects(self, monkeypatch, config_env):
        path, old_cfg = config_env
        before_bytes = path.read_bytes()
        calls = []

        def failing_save(cfg):
            calls.append(cfg)
            return False

        monkeypatch.setattr(core_config, "_save_config", failing_save)
        with pytest.raises(core_config.ConfigSaveError):
            core_config.update_config({"whisper_model": "small"})

        assert core_config.get_config() is old_cfg
        assert core_config.get_config().whisper_model == "tiny"
        assert len(calls) == 1
        assert path.read_bytes() == before_bytes
        monkeypatch.setattr(core_config, "_save_config", lambda cfg: True)
        newer = core_config.update_config({"whisper_model": "small"})
        assert newer.whisper_model == "small"

    def test_save_config_cleans_tmp_on_json_dump_failure(self, monkeypatch, config_env):
        path, old_cfg = config_env
        before_bytes = path.read_bytes()

        def failing_dump(obj, fp, **kwargs):
            fp.write('{"partial": ')
            fp.flush()
            raise OSError("disk full")

        monkeypatch.setattr(core_config.json, "dump", failing_dump)
        assert core_config._save_config(old_cfg) is False
        assert path.read_bytes() == before_bytes
        assert [p.name for p in path.parent.iterdir()] == ["config.json"]

    def test_save_config_cleans_tmp_on_replace_failure(self, monkeypatch, config_env):
        path, old_cfg = config_env
        before_bytes = path.read_bytes()

        def failing_replace(src, dst):
            raise OSError("replace failed")

        monkeypatch.setattr(core_config.os, "replace", failing_replace)
        assert core_config._save_config(old_cfg) is False
        assert path.read_bytes() == before_bytes
        assert [p.name for p in path.parent.iterdir()] == ["config.json"]

    def test_save_config_success_uses_tmp_file(self, monkeypatch, config_env):
        path, old_cfg = config_env
        real_replace = core_config.os.replace
        seen = []

        def recording_replace(src, dst):
            seen.append((src, dst))
            return real_replace(src, dst)

        monkeypatch.setattr(core_config.os, "replace", recording_replace)

        assert core_config._save_config(old_cfg) is True
        assert len(seen) == 1
        src, dst = seen[0]
        assert dst == str(path)
        assert src != dst
        assert Path(src).parent == path.parent
        assert src.endswith(".tmp")
        data = json.loads(path.read_text(encoding="utf-8"))
        expected = old_cfg.model_dump()
        expected.pop("resume_text", None)
        assert data == json.loads(json.dumps(expected))
        assert [p.name for p in path.parent.iterdir()] == ["config.json"]

    def test_get_config_not_blocked_while_save_blocks(self, monkeypatch, config_env):
        path, old_cfg = config_env
        save_started = threading.Event()
        save_release = threading.Event()

        def blocking_save(cfg):
            save_started.set()
            assert save_release.wait(5)
            return True

        monkeypatch.setattr(core_config, "_save_config", blocking_save)
        results = []
        writer = threading.Thread(target=lambda: core_config.update_config({"whisper_model": "small"}))
        writer.start()
        assert save_started.wait(5)

        probe = threading.Thread(target=lambda: results.append(core_config.get_config()))
        probe.start()
        probe.join(2)
        assert not probe.is_alive()
        assert results == [old_cfg]

        save_release.set()
        writer.join(5)
        assert core_config.get_config().whisper_model == "small"

    def test_config_transaction_serializes_writers(self, monkeypatch, config_env):
        path, old_cfg = config_env
        t1_locked = threading.Event()
        t1_release = threading.Event()
        t2_started = threading.Event()
        t2_done = threading.Event()

        def run_t1():
            with core_config.config_update_transaction():
                core_config.update_config({"whisper_model": "small"})
                t1_locked.set()
                assert t1_release.wait(5)

        t1 = threading.Thread(target=run_t1)
        t1.start()
        assert t1_locked.wait(5)

        def run_t2():
            t2_started.set()
            core_config.update_config({"whisper_language": "en"})
            t2_done.set()

        t2 = threading.Thread(target=run_t2)
        t2.start()
        assert t2_started.wait(5)
        assert not t2_done.wait(0.2), "second writer must block on the config transaction lock"
        t1_release.set()
        t1.join(5)
        assert t2_done.wait(5)
        t2.join(5)

        final = core_config.get_config()
        assert final.whisper_model == "small"
        assert final.whisper_language == "en"
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["whisper_model"] == "small"
        assert data["whisper_language"] == "en"

    def test_config_transaction_is_reentrant(self, config_env):
        with core_config.config_update_transaction():
            with core_config.config_update_transaction():
                cfg = core_config.update_config({"whisper_model": "small"})
        assert cfg.whisper_model == "small"


class TestNewProtocolStage2Factory:
    @pytest.fixture
    def config_env(self, monkeypatch, tmp_path):
        path = tmp_path / "config.json"
        path.write_text('{"whisper_model": "small", "whisper_language": "zh"}', encoding="utf-8")
        old_cfg = core_config.AppConfig(whisper_model="small", whisper_language="zh")
        monkeypatch.setattr(core_config, "_config", old_cfg)
        monkeypatch.setattr(core_config, "CONFIG_FILE", str(path))
        return path, old_cfg

    @staticmethod
    def _cfg(**overrides):
        return _make_cfg(**overrides)

    def test_desired_consumers_config_matrix(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        _install_cfg(monkeypatch, self._cfg())
        assert factory.normalize_whisper_key(None, None) == ("small", "zh")
        assert factory.normalize_whisper_key("", "en") == ("base", "en")
        assert factory.normalize_whisper_key("small", "zh") == ("small", "zh")

        cfg = self._cfg()
        assert factory.desired_consumers_from_config(cfg) == {"main": ("small", "zh")}
        assert factory.config_referenced_keys_from_config(cfg) == {("small", "zh")}

        cfg = self._cfg(
            whisper_model="small",
            whisper_language="zh",
            candidate_asr_enabled=True,
            candidate_whisper_model="tiny",
            candidate_whisper_language="en",
        )
        assert factory.desired_consumers_from_config(cfg) == {
            "main": ("small", "zh"),
            "candidate": ("tiny", "en"),
        }

        cfg = self._cfg(stt_provider="doubao", whisper_preload=False)
        assert factory.desired_consumers_from_config(cfg) == {}
        assert factory.config_referenced_keys_from_config(cfg) == {("small", "zh")}

        cfg = self._cfg(stt_provider="generic", whisper_preload=True)
        assert factory.desired_consumers_from_config(cfg) == {"fallback": ("small", "zh")}

    def test_reconcile_replaces_consumers_in_one_transaction(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        events = []
        factory.init_preparation_lane(callback=events.append)
        cfg = self._cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        _compat_reconcile(cfg)
        assert factory._preparation_consumers == {"main": ("small", "zh")}
        assert factory._preparation_states[("small", "zh")]["roles"] == ["main"]

        cfg = self._cfg(
            whisper_model="tiny",
            whisper_language="en",
            candidate_asr_enabled=True,
            candidate_whisper_model="tiny",
            candidate_whisper_language="en",
        )
        _install_cfg(monkeypatch, cfg)
        _compat_reconcile(cfg)
        assert factory._preparation_consumers == {
            "main": ("tiny", "en"),
            "candidate": ("tiny", "en"),
        }
        assert set(factory._preparation_states[("tiny", "en")]["roles"]) == {"main", "candidate"}
        assert ("small", "zh") not in factory._preparation_states
        pending = factory.get_preparation_snapshot()["pending"]
        assert all(tuple(item["key"]) == ("tiny", "en") for item in pending)

    def test_reconcile_retains_referenced_and_closes_unreferenced_engines(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        cfg1 = self._cfg(
            whisper_model="small",
            whisper_language="zh",
            candidate_asr_enabled=True,
            candidate_whisper_model="tiny",
            candidate_whisper_language="en",
        )
        _install_cfg(monkeypatch, cfg1)
        factory.init_preparation_lane(callback=lambda event: None)
        _compat_reconcile(cfg1)
        main_engine = factory.get_stt_engine(provider="whisper", model_size="small", language="zh")
        cand_engine = factory.get_stt_engine(provider="whisper", model_size="tiny", language="en")
        assert factory.get_stt_engine(provider="whisper", model_size="small", language="zh") is main_engine

        cfg2 = self._cfg(whisper_model="tiny", whisper_language="en")
        _install_cfg(monkeypatch, cfg2)
        _compat_reconcile(cfg2)
        assert ("small", "zh") not in factory._whisper_engines
        assert factory.get_stt_engine(provider="whisper", model_size="tiny", language="en") is cand_engine

        cfg3 = self._cfg(stt_provider="doubao", whisper_preload=False)
        _install_cfg(monkeypatch, cfg3)
        _compat_reconcile(cfg3)
        assert factory._whisper_engines == {}

    def test_close_runs_outside_lifecycle_lock(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        observed = []

        original_close = factory._close_whisper_engine

        def close_hook(engine):
            observed.append(factory._whisper_lifecycle_lock.acquire(blocking=False))
            if observed[-1]:
                factory._whisper_lifecycle_lock.release()
            original_close(engine)

        engines = _install_fake_engines(monkeypatch)
        monkeypatch.setattr(factory, "_close_whisper_engine", close_hook)
        cfg = self._cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        factory.init_preparation_lane(callback=lambda event: None)
        _compat_reconcile(cfg)
        factory.get_stt_engine(provider="whisper", model_size="small", language="zh")
        _install_cfg(monkeypatch, self._cfg(stt_provider="doubao", whisper_preload=False))
        _compat_reconcile(core_config.get_config())
        assert observed == [True]
        assert engines[0]._closed

    def test_lease_delays_close_until_last_holder_exits(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        engines = _install_fake_engines(monkeypatch)
        cfg = self._cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        factory.init_preparation_lane(callback=lambda event: None)
        _compat_reconcile(cfg)
        with factory.whisper_engine_lease(("small", "zh")) as engine:
            assert engine is not None
            _install_cfg(monkeypatch, self._cfg(stt_provider="doubao", whisper_preload=False))
            _compat_reconcile(core_config.get_config())
            assert engine.close_calls == 0
        assert engines[0].close_calls == 1

    def test_deferred_reconcile_emits_and_closes_after_locks(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        events = []
        cfg = self._cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        factory.init_preparation_lane(callback=events.append)
        _compat_reconcile(cfg)
        cfg2 = self._cfg(stt_provider="doubao", whisper_preload=False)
        _install_cfg(monkeypatch, cfg2)
        events.clear()
        actions = factory.reconcile_preparation(cfg_getter=core_config.get_config, defer=True)
        assert actions is not None
        assert not events
        factory.run_preparation_actions(actions)
        assert events
        assert not factory._preparation_consumers

    def test_request_prepare_configured_and_version_stamps(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        cfg = self._cfg(
            whisper_model="small",
            whisper_language="zh",
            candidate_asr_enabled=True,
            candidate_whisper_model="tiny",
            candidate_whisper_language="en",
        )
        _install_cfg(monkeypatch, cfg)
        factory.init_preparation_lane(callback=lambda event: None)
        _compat_reconcile(cfg)
        expected_version = core_config.stt_config_fingerprint(cfg)
        stamp = factory.get_preparation_version_stamp(cfg_getter=core_config.get_config)
        assert stamp["config_version"] == expected_version
        snapshot, version = factory.get_preparation_snapshot_with_version(core_config.get_config)
        assert version == expected_version
        assert snapshot["runtime_id"] is not None

        state = factory.request_prepare_configured("candidate")
        assert state["key"] == ["tiny", "en"]
        assert state["config_version"] == expected_version
        disabled = self._cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, disabled)
        assert factory.request_prepare_configured("candidate") is None

    def test_preload_readiness_is_identity_bound(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        _install_fake_engines(monkeypatch)
        cfg = self._cfg(stt_provider="whisper", whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg)
        events = []
        factory.init_preparation_lane(callback=events.append)
        _compat_reconcile(cfg)
        factory.request_prepare("small", "zh")
        _wait(lambda: factory.get_ready("small", "zh") is not None)
        assert factory._is_whisper_preloaded()
        factory.shutdown_preparation_lane()
        assert not factory._is_whisper_preloaded()

    def test_patched_get_stt_engine_seam(self, monkeypatch, factory_state):
        factory = importlib.import_module("services.stt.factory")
        orig = factory.get_stt_engine
        engine = _FakeWhisperEngine()
        monkeypatch.setattr(factory, "get_stt_engine", lambda *a, **k: engine)
        assert factory._get_stt_engine_is_patched()
        with factory.whisper_engine_lease(("small", "zh")) as leased:
            assert leased is engine
        assert factory._whisper_gates == {}

        engines = _install_fake_engines(monkeypatch)
        monkeypatch.setattr(factory, "get_stt_engine", lambda *a, **k: orig(*a, **k))
        with factory.whisper_engine_lease(("small", "zh")) as leased:
            assert leased is engines[0]
            assert len(factory._whisper_gates) == 1

        def old_signature(model_size=None, language=None):
            return engine

        monkeypatch.setattr(factory, "get_stt_engine", old_signature)
        with factory.whisper_engine_lease(("small", "zh"), fallback=True) as leased:
            assert leased is not None

    def test_config_lock_leaf_rule_and_atomic_save(self, monkeypatch, config_env):
        path, old_cfg = config_env
        entered = threading.Event()
        release = threading.Event()
        factory = importlib.import_module("services.stt.factory")

        def blocked_save(cfg):
            entered.set()
            assert release.wait(5)
            return True

        original_save = core_config._save_config
        monkeypatch.setattr(core_config, "_save_config", blocked_save)
        monkeypatch.setattr(core_config, "_config", old_cfg)
        writer = threading.Thread(target=lambda: core_config.update_config({"whisper_model": "tiny"}))
        writer.start()
        assert entered.wait(5)
        try:
            assert core_config.get_config().whisper_model == "small"
            with factory.whisper_engine_lease(("base", "auto")):
                pass
            done = threading.Event()

            def reconcile():
                factory.reconcile_preparation(cfg_getter=core_config.get_config)
                done.set()

            t2 = threading.Thread(target=reconcile)
            t2.start()
            assert not done.wait(0.1)
            release.set()
            t2.join(5)
            writer.join(5)
            assert done.is_set()
        finally:
            release.set()
        assert core_config.get_config().whisper_model == "tiny"
        monkeypatch.setattr(core_config, "_save_config", original_save)

        for fail_point in ("json.dump", "fsync", "replace"):
            if fail_point == "json.dump":
                monkeypatch.setattr(core_config.json, "dump", lambda *a, **k: (_ for _ in ()).throw(OSError("dump")))
            elif fail_point == "fsync":
                monkeypatch.setattr(core_config.os, "fsync", lambda fd: (_ for _ in ()).throw(OSError("fsync")))
            else:
                monkeypatch.setattr(core_config.os, "replace", lambda *a, **k: (_ for _ in ()).throw(OSError("replace")))
            with pytest.raises(core_config.ConfigSaveError):
                core_config.update_config({"whisper_model": "medium"})
            assert core_config.get_config().whisper_model == "tiny"


class TestNewProtocolStage3Events:
    """Stage 3: config-save transaction affinity, self-contained events, committed stamps."""

    @pytest.fixture
    def stage3_config(self, monkeypatch, tmp_path, factory_state):
        cfg_a = core_config.AppConfig(
            stt_provider="whisper",
            whisper_model="small",
            whisper_language="zh",
            whisper_preload=False,
        )
        path = tmp_path / "config.json"
        path.write_text(json.dumps(cfg_a.model_dump(mode="json"), ensure_ascii=False), encoding="utf-8")
        monkeypatch.setattr(core_config, "_config", cfg_a)
        monkeypatch.setattr(core_config, "CONFIG_FILE", str(path))
        return path, cfg_a

    def _start_lane(self, monkeypatch, callback):
        monkeypatch.setattr(factory, "_preparation_worker", lambda runtime: None)
        factory.init_preparation_lane(callback=callback)

    def test_legacy_status_payload_stamp_and_uninitialized_fallback(self, monkeypatch, factory_state):
        cfg_a = _make_cfg()
        _install_cfg(monkeypatch, cfg_a)
        expected_version = core_config.stt_config_fingerprint(cfg_a)
        payload = factory.legacy_status_payload("stt_status", loaded=True, loading=False, provider="whisper")
        assert payload == {
            "type": "stt_status",
            "loaded": True,
            "loading": False,
            "provider": "whisper",
            "runtime_id": None,
            "preparation_revision": 0,
            "config_version": expected_version,
        }
        for key, value in (
            ("type", "x"),
            ("runtime_id", "x"),
            ("preparation_revision", 1),
            ("config_version", "x"),
        ):
            with pytest.raises(ValueError):
                factory.legacy_status_payload("stt_status", **{key: value})

        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_a)
        live = factory.legacy_status_payload("stt_status", loaded=True, loading=False, provider="whisper")
        stamp = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_a)
        assert live["runtime_id"] == stamp["runtime_id"] == factory.get_preparation_runtime_id()
        assert live["preparation_revision"] == stamp["preparation_revision"]
        assert live["config_version"] == stamp["config_version"] == expected_version

    def test_legacy_status_payload_stamp_read_is_atomic_with_reconcile(self, monkeypatch, factory_state):
        cfg_a = _make_cfg()
        cfg_b = _make_cfg(whisper_model="tiny")
        _install_cfg(monkeypatch, cfg_a)
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_a)
        before = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_a)
        entered = threading.Event()
        release = threading.Event()
        started = [False]

        def paused_cfg_b():
            if not started[0]:
                started[0] = True
                entered.set()
                assert release.wait(5)
            return cfg_b

        reconcile_thread = threading.Thread(
            target=lambda: factory.reconcile_preparation(cfg_getter=paused_cfg_b), daemon=True
        )
        reconcile_thread.start()
        assert entered.wait(5)
        try:
            old_payload = factory.legacy_status_payload("stt_status", loaded=False, loading=True, provider="whisper")
            old_stamp = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)
            assert old_payload["config_version"] == old_stamp["config_version"] == before["config_version"]
            assert old_payload["preparation_revision"] == old_stamp["preparation_revision"] == before["preparation_revision"]
            assert old_payload["runtime_id"] == old_stamp["runtime_id"] == before["runtime_id"]
            assert old_stamp["config_version"] != core_config.stt_config_fingerprint(cfg_b)
        finally:
            release.set()
            reconcile_thread.join(5)
        assert not reconcile_thread.is_alive()
        after = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)
        assert after["config_version"] == core_config.stt_config_fingerprint(cfg_b)
        assert after["config_version"] != before["config_version"]
        emitted = next(event for event in events if event["config_version"] == after["config_version"])
        assert emitted["snapshot"]["revision"] == after["preparation_revision"]
        assert emitted["snapshot"]["runtime_id"] == after["runtime_id"]

    def test_legacy_status_payload_captures_stamp_at_emit_time(self, monkeypatch, factory_state):
        ws_mod = importlib.import_module("api.realtime.ws")
        cfg_a = _make_cfg()
        cfg_b = _make_cfg(whisper_model="tiny")
        _install_cfg(monkeypatch, cfg_a)
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_a)
        captured = []
        monkeypatch.setattr(ws_mod, "broadcast", captured.append)
        payload = factory.legacy_status_payload("stt_status", loaded=True, loading=False, provider="whisper")
        factory.reconcile_preparation(cfg_getter=lambda: cfg_b)
        ws_mod.broadcast(payload)
        assert captured == [payload]
        assert captured[0]["config_version"] == core_config.stt_config_fingerprint(cfg_a)
        assert captured[0]["config_version"] != core_config.stt_config_fingerprint(cfg_b)

    def test_preparation_event_is_self_contained_under_delayed_delivery(self, monkeypatch, factory_state):
        main_mod = importlib.import_module("main")
        ws_mod = importlib.import_module("api.realtime.ws")
        frames = []
        monkeypatch.setattr(ws_mod, "broadcast", frames.append)
        cfg_a = _make_cfg()
        cfg_b = _make_cfg(whisper_model="tiny")
        fp_a = core_config.stt_config_fingerprint(cfg_a)
        fp_b = core_config.stt_config_fingerprint(cfg_b)
        entered = threading.Event()
        release = threading.Event()
        first = [True]
        delivered = []
        callback_events = []

        def callback(event):
            delivered.append(event)
            if first[0]:
                first[0] = False
                entered.set()
                assert release.wait(5)
            main_mod._publish_stt_preparation(event)

        def boom(*args, **kwargs):
            raise AssertionError("legacy live-state rebuild must not run")

        monkeypatch.setattr(factory, "get_preparation_snapshot", boom)
        monkeypatch.setattr(main_mod, "get_preparation_snapshot", boom, raising=False)
        monkeypatch.setattr(main_mod, "get_config", boom, raising=False)
        self._start_lane(monkeypatch, callback)

        def emit_a():
            actions = factory.reconcile_preparation(cfg_getter=lambda: cfg_a, defer=True)
            factory.run_preparation_actions(actions)

        thread_a = threading.Thread(target=emit_a, daemon=True)
        thread_a.start()
        assert entered.wait(5)
        try:
            factory.reconcile_preparation(cfg_getter=lambda: cfg_b)
            assert any(
                frame.get("type") == "stt_preparation" and frame.get("config_version") == fp_b
                for frame in frames
            )
        finally:
            release.set()
            thread_a.join(5)
        assert not thread_a.is_alive()

        a_frame = next(
            frame for frame in frames
            if frame.get("type") == "stt_preparation" and frame.get("config_version") == fp_a
        )
        event_a = next(event for event in delivered if event["config_version"] == fp_a)
        assert a_frame["preparation"] == event_a["snapshot"]
        assert a_frame["preparation"]["runtime_id"] == event_a["snapshot"]["runtime_id"]
        a_legacy = [
            frame for frame in frames
            if frame.get("type") != "stt_preparation" and frame.get("config_version") == fp_a
        ]
        assert a_legacy == event_a["legacy_broadcasts"]
        assert any(frame.get("type") == "stt_status" and frame.get("loading") is True for frame in a_legacy)

        factory.shutdown_preparation_lane()
        frames.clear()
        callback_events.clear()
        self._start_lane(monkeypatch, callback_events.append)
        main_mod._publish_stt_preparation(event_a)
        assert frames == []

    def test_config_save_window_keeps_committed_version_and_snapshot(self, monkeypatch, stage3_config):
        import asyncio
        ws_mod = importlib.import_module("api.realtime.ws")
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        snapshot_a, version_a = factory.get_preparation_snapshot_with_version(cfg_getter=core_config.get_config)
        fp_a = core_config.stt_config_fingerprint(cfg_a)
        assert version_a == fp_a

        entered = threading.Event()
        release = threading.Event()
        original_bytes = path.read_bytes()
        real_save = core_config._save_config
        save_calls = []

        def gated_save(new_cfg):
            save_calls.append(new_cfg.whisper_model)
            if len(save_calls) == 1:
                entered.set()
                assert release.wait(5)
            return real_save(new_cfg)

        monkeypatch.setattr(core_config, "_save_config", gated_save)
        result = {}

        def saver():
            try:
                result["value"] = common_router._apply_config_update({"whisper_model": "tiny"})
            except BaseException as exc:  # pragma: no cover - asserted below
                result["error"] = exc

        save_thread = threading.Thread(target=saver, daemon=True)
        save_thread.start()
        assert entered.wait(5)
        try:
            assert core_config.get_config() is cfg_a
            assert path.read_bytes() == original_bytes
            config_payload = asyncio.run(common_router.api_get_config())
            assert config_payload["stt_config_version"] == fp_a
            status = common_router._stt_status_payload()
            assert status["config_version"] == fp_a
            assert status["preparation"] == snapshot_a
            init_payload = ws_mod._current_init_payload()
            assert init_payload["stt_config_version"] == fp_a
            assert init_payload["stt_preparation"] == snapshot_a
        finally:
            release.set()
            save_thread.join(5)
        assert not save_thread.is_alive()
        assert "error" not in result
        assert save_calls == ["tiny"]
        cfg_b = core_config.get_config()
        assert cfg_b.whisper_model == "tiny"
        fp_b = core_config.stt_config_fingerprint(cfg_b)
        assert fp_b != fp_a
        assert factory.get_preparation_version_stamp()["config_version"] == fp_b
        assert common_router._stt_status_payload()["config_version"] == fp_b
        assert ws_mod._current_init_payload()["stt_config_version"] == fp_b

    def test_fingerprint_only_reconcile_emits_single_synthetic_refresh(self, monkeypatch, factory_state):
        cfg_a = core_config.AppConfig(
            stt_provider="whisper",
            whisper_model="small",
            whisper_language="zh",
            whisper_preload=False,
        )
        cfg_b = cfg_a.model_copy(update={"whisper_preload": True})
        cfg_same = cfg_b.model_copy(update={"resume_text": "unchanged-fingerprint"})
        _install_cfg(monkeypatch, cfg_a)
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_a)
        before = factory.get_preparation_snapshot()
        events.clear()
        fp_b = core_config.stt_config_fingerprint(cfg_b)
        assert fp_b != core_config.stt_config_fingerprint(cfg_a)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_b)
        assert len(events) == 1
        event = events[0]
        after = factory.get_preparation_snapshot()
        assert event["config_version"] == fp_b
        assert after["revision"] == before["revision"] + 1
        assert event["snapshot"]["revision"] == after["revision"]
        assert factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)["config_version"] == fp_b
        for legacy in event["legacy_broadcasts"]:
            assert legacy["config_version"] == fp_b
            assert legacy["preparation_revision"] == after["revision"]
        assert dict(factory._preparation_consumers) == {
            "main": ("small", "zh"),
        }
        assert [(state["key"], state["roles"], state["phase"]) for state in after["states"]] == [
            (state["key"], state["roles"], state["phase"]) for state in before["states"]
        ]

        events.clear()
        factory.reconcile_preparation(cfg_getter=lambda: cfg_same)
        assert events == []
        assert factory.get_preparation_snapshot()["revision"] == after["revision"]

    def test_worker_ready_event_in_save_window_uses_committed_cfg_stamp(self, monkeypatch, stage3_config):
        _install_fake_engines(monkeypatch)
        path, cfg_a = stage3_config
        fp_a = core_config.stt_config_fingerprint(cfg_a)
        events = []
        factory.init_preparation_lane(callback=events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        entered = threading.Event()
        release = threading.Event()
        real_save = core_config._save_config

        def gated_save(new_cfg):
            entered.set()
            assert release.wait(5)
            return real_save(new_cfg)

        monkeypatch.setattr(core_config, "_save_config", gated_save)
        errors = []

        def saver():
            try:
                common_router._apply_config_update({"whisper_model": "tiny"})
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        save_thread = threading.Thread(target=saver, daemon=True)
        save_thread.start()
        assert entered.wait(5)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            _wait(
                lambda: any(
                    event.get("config_version") == fp_a
                    and (event["snapshot"].get("active") or {}).get("phase") == "ready"
                    for event in events
                )
            )
            ready = next(
                event for event in reversed(events)
                if event.get("config_version") == fp_a
                and (event["snapshot"].get("active") or {}).get("phase") == "ready"
            )
            assert ready["config_version"] == fp_a
            assert ready["snapshot"]["active"]["key"] == ["small", "zh"]
            for legacy in ready["legacy_broadcasts"]:
                assert legacy["config_version"] == fp_a
                assert legacy["runtime_id"] == ready["snapshot"]["runtime_id"]
                assert legacy["preparation_revision"] == ready["snapshot"]["revision"]
            assert any(
                legacy["type"] == "stt_status" and legacy["loaded"] is True
                and legacy["provider"] == "whisper"
                for legacy in ready["legacy_broadcasts"]
            )
        finally:
            release.set()
            save_thread.join(5)
        assert not save_thread.is_alive()
        assert errors == []
        assert core_config.get_config().whisper_model == "tiny"

    def test_runtime_desired_admission_blocks_retired_main_key(self, monkeypatch, factory_state):
        created = _install_fake_engines(monkeypatch)
        cfg_a = core_config.AppConfig(
            stt_provider="whisper",
            whisper_model="small",
            whisper_language="zh",
            whisper_preload=False,
        )
        cfg_b = cfg_a.model_copy(update={
            "stt_provider": "doubao",
            "doubao_stt_app_id": "app",
            "doubao_stt_access_token": "token",
        })
        _install_cfg(monkeypatch, cfg_a)
        events = []
        factory.init_preparation_lane(callback=events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_a)
        factory.request_prepare("small", "zh", consumer="main")
        _wait(
            lambda: any(
                state["phase"] == "ready" for state in factory.get_preparation_snapshot()["states"]
            )
        )
        assert created
        _install_cfg(monkeypatch, cfg_b)
        factory.reconcile_preparation(cfg_getter=lambda: cfg_b)
        snapshot = factory.get_preparation_snapshot()
        assert all(state["key"] != ["small", "zh"] for state in snapshot["states"])
        events.clear()
        result = factory.request_prepare("small", "zh", consumer="main")
        assert result["phase"] == "retired"
        assert "main" not in factory._preparation_consumers
        assert factory.get_preparation_snapshot()["pending"] == []
        assert events == []
        with factory.whisper_engine_lease("small", "zh") as engine:
            assert engine is None
        with factory.whisper_engine_lease("small", "zh", fallback=True) as engine:
            assert engine is not None

    def test_legacy_broadcasts_per_event_scope_matrix(self, monkeypatch, factory_state):
        cfg = core_config.AppConfig(
            stt_provider="whisper",
            whisper_model="small",
            whisper_language="zh",
            whisper_preload=False,
            candidate_asr_enabled=True,
            candidate_stt_provider="whisper",
            candidate_whisper_model="tiny",
            candidate_whisper_language="en",
        )
        snapshot = {"runtime_id": "runtime-x", "revision": 9}
        _install_cfg(monkeypatch, cfg)
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=lambda: cfg)
        fp = core_config.stt_config_fingerprint(cfg)

        main = factory.legacy_broadcasts(
            snapshot, cfg, key=["small", "zh"], roles=["main"], phase="ready"
        )
        assert [(p["type"], p["loaded"], p["loading"], p["provider"]) for p in main] == [
            ("stt_status", True, False, "whisper")
        ]
        assert main[0]["config_version"] == fp
        assert main[0]["runtime_id"] == "runtime-x"
        assert main[0]["preparation_revision"] == 9

        candidate = factory.legacy_broadcasts(
            snapshot, cfg, key=["tiny", "en"], roles=["candidate"], phase="loading"
        )
        assert [
            (p["type"], p["loaded"], p["loading"], p["provider"]) for p in candidate
        ] == [("candidate_asr_status", False, True, "whisper")]
        assert factory.legacy_broadcasts(
            snapshot, cfg, key=["other", "auto"], roles=["main"], phase="ready"
        ) == []
        assert factory.legacy_broadcasts(
            snapshot, cfg, key=[], roles=[], phase=None
        ) == []

        shared = factory.legacy_broadcasts(
            snapshot, cfg.model_copy(update={"candidate_whisper_model": "", "candidate_whisper_language": ""}),
            key=["small", "zh"],
            roles=["main", "candidate"],
            phase="loading",
        )
        assert [p["type"] for p in shared] == ["stt_status", "candidate_asr_status"]

        remote = core_config.AppConfig(
            stt_provider="doubao",
            whisper_model="small",
            whisper_language="zh",
            whisper_preload=True,
            doubao_stt_app_id="app",
            doubao_stt_access_token="token",
        )
        ready = factory.legacy_broadcasts(
            snapshot, remote, key=["small", "zh"], roles=["fallback"], phase="ready"
        )
        assert ready == [{
            "type": "stt_status", "provider": "whisper-preload",
            "loaded": True, "loading": False, "error": None,
            "runtime_id": "runtime-x", "preparation_revision": 9, "config_version": fp,
        }]
        failed = factory.legacy_broadcasts(
            snapshot, remote, key=["small", "zh"], roles=["fallback"], phase="error", error="offline"
        )
        assert failed == [{
            "type": "stt_status", "provider": "whisper-preload",
            "loaded": False, "loading": False, "error": "offline",
            "runtime_id": "runtime-x", "preparation_revision": 9, "config_version": fp,
        }]
        for non_terminal in ("downloading", "queued", "retired"):
            assert factory.legacy_broadcasts(
                snapshot, remote, key=["small", "zh"], roles=["fallback"], phase=non_terminal
            ) == []
    def test_apply_config_update_failed_save_compensates_once_without_side_effects(self, monkeypatch, stage3_config):
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        original_bytes = path.read_bytes()
        save_calls = []
        monkeypatch.setattr(core_config, "_save_config", lambda cfg: save_calls.append(cfg.whisper_model) or False)
        original = common_router._reconcile_stt_preparation
        reconcile_calls = []

        def spy(*, defer=False):
            reconcile_calls.append(defer)
            return original(defer=defer)

        monkeypatch.setattr(common_router, "_reconcile_stt_preparation", spy)
        with pytest.raises(core_config.ConfigSaveError):
            common_router._apply_config_update({"whisper_model": "tiny"})
        assert save_calls == ["tiny"]
        assert reconcile_calls == [False]
        assert core_config.get_config() is cfg_a
        assert path.read_bytes() == original_bytes
        assert factory.get_preparation_version_stamp()["config_version"] == core_config.stt_config_fingerprint(cfg_a)

        monkeypatch.setattr(core_config, "_save_config", lambda cfg: True)
        common_router._apply_config_update({"whisper_model": "tiny"})
        assert core_config.get_config().whisper_model == "tiny"

    def test_apply_config_update_reconcile_failure_compensates_committed_config(self, monkeypatch, stage3_config):
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        real_save = core_config._save_config
        save_calls = []

        def counted_save(new_cfg):
            save_calls.append(new_cfg.whisper_model)
            return real_save(new_cfg)

        monkeypatch.setattr(core_config, "_save_config", counted_save)
        original = common_router._reconcile_stt_preparation
        reconcile_calls = []

        def spy(*, defer=False):
            reconcile_calls.append(defer)
            if defer:
                raise RuntimeError("reconcile exploded")
            return original(defer=defer)

        monkeypatch.setattr(common_router, "_reconcile_stt_preparation", spy)
        with pytest.raises(RuntimeError, match="reconcile exploded"):
            common_router._apply_config_update({"whisper_model": "tiny"})
        assert reconcile_calls == [True, False]
        assert save_calls == ["tiny"]
        cfg_b = core_config.get_config()
        assert cfg_b.whisper_model == "tiny"
        assert json.loads(path.read_text(encoding="utf-8"))["whisper_model"] == "tiny"
        fp_b = core_config.stt_config_fingerprint(cfg_b)
        assert factory.get_preparation_version_stamp()["config_version"] == fp_b
        snapshot = factory.get_preparation_snapshot()
        assert ("tiny", "zh") in {tuple(state["key"]) for state in snapshot["states"]}

    def test_apply_config_update_compensation_failure_does_not_mask_original(self, monkeypatch, stage3_config):
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        calls = []

        def both_fail(*, defer=False):
            calls.append(defer)
            raise RuntimeError("primary" if defer else "compensation")

        monkeypatch.setattr(common_router, "_reconcile_stt_preparation", both_fail)
        with pytest.raises(RuntimeError, match="primary"):
            common_router._apply_config_update({"whisper_model": "tiny"})
        assert calls == [True, False]
        assert core_config.get_config().whisper_model == "tiny"
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        assert factory.get_preparation_version_stamp()["config_version"] == core_config.stt_config_fingerprint(
            core_config.get_config()
        )

    def test_config_save_window_serves_only_committed_config_to_lease_and_prepare(self, monkeypatch, stage3_config):
        _install_fake_engines(monkeypatch)
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)
        entered = threading.Event()
        release = threading.Event()
        real_save = core_config._save_config

        def gated_save(new_cfg):
            entered.set()
            assert release.wait(5)
            return real_save(new_cfg)

        monkeypatch.setattr(core_config, "_save_config", gated_save)
        errors = []

        def saver():
            try:
                common_router._apply_config_update({"whisper_model": "tiny"})
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        save_thread = threading.Thread(target=saver, daemon=True)
        save_thread.start()
        assert entered.wait(5)
        try:
            assert core_config.get_config().whisper_model == "small"
            with factory.whisper_engine_lease("small", "zh") as engine:
                assert engine is not None
            with factory.whisper_engine_lease("tiny", "zh") as engine:
                assert engine is None
            assert factory.request_prepare("small", "zh", consumer="main")["phase"] in ("queued", "loading", "ready")
            assert factory.request_prepare("tiny", "zh", consumer="main")["phase"] == "retired"
        finally:
            release.set()
            save_thread.join(5)
        assert not save_thread.is_alive()
        assert errors == []
        assert core_config.get_config().whisper_model == "tiny"

    def test_config_transaction_runs_wholly_in_worker_thread(self, monkeypatch, stage3_config):
        import asyncio
        path, cfg_a = stage3_config
        events = []
        self._start_lane(monkeypatch, events.append)
        factory.reconcile_preparation(cfg_getter=core_config.get_config)

        real_lock = core_config._config_tx_lock

        class RecordingLock:
            def __init__(self, inner):
                self._inner = inner
                self.events = []

            def acquire(self, *args, **kwargs):
                self.events.append(("acquire", threading.get_ident()))
                return self._inner.acquire(*args, **kwargs)

            def release(self):
                self.events.append(("release", threading.get_ident()))
                return self._inner.release()

            def __enter__(self):
                self.acquire()
                return self

            def __exit__(self, exc_type, exc, tb):
                self.release()

        lock = RecordingLock(real_lock)
        monkeypatch.setattr(core_config, "_config_tx_lock", lock)
        entered = threading.Event()
        release = threading.Event()
        real_save = core_config._save_config
        save_calls = []

        def gated_save(new_cfg):
            save_calls.append(new_cfg.whisper_model)
            if len(save_calls) == 1:
                entered.set()
                assert release.wait(5)
            return real_save(new_cfg)

        monkeypatch.setattr(core_config, "_save_config", gated_save)
        loop_threads = []

        async def scenario():
            loop_threads.append(threading.get_ident())
            task_a = asyncio.create_task(
                common_router.run_in_threadpool(common_router._apply_config_update, {"whisper_model": "tiny"})
            )
            deadline = time.monotonic() + 5
            while not entered.is_set() and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert entered.is_set()
            try:
                seen = await asyncio.wait_for(
                    common_router.run_in_threadpool(core_config.get_config), timeout=2
                )
                assert seen.whisper_model == "small"
                task_b = asyncio.create_task(
                    common_router.run_in_threadpool(common_router._apply_config_update, {"whisper_model": "base"})
                )
                await asyncio.sleep(0.15)
                assert save_calls == ["tiny"]
            finally:
                release.set()
            await asyncio.wait_for(asyncio.gather(task_a, task_b), timeout=5)

        asyncio.run(scenario())
        assert save_calls == ["tiny", "base"]
        assert core_config.get_config().whisper_model == "base"
        assert json.loads(path.read_text(encoding="utf-8"))["whisper_model"] == "base"
        assert lock.events
        assert all(tid != loop_threads[0] for _, tid in lock.events)
        assert sum(1 for kind, _ in lock.events if kind == "acquire") == sum(
            1 for kind, _ in lock.events if kind == "release"
        )

class TestNewProtocolStage4Endpoints:
    """Stage 4: retired-key fencing, endpoint stale gates, leases, and AST audit."""

    @staticmethod
    def _register_engine(engine, key):
        gate = factory._WhisperGate(engine)
        gate.keys.add(key)
        factory._whisper_gates[id(engine)] = gate
        engine._whisper_gate = gate
        factory._whisper_engines[key] = engine
        return gate

    @staticmethod
    def _stub_audio(monkeypatch):
        monkeypatch.setattr(common_router.Path, "exists", lambda self: True)
        audio_mod = importlib.import_module("services.audio")
        monkeypatch.setattr(
            audio_mod,
            "load_wav_file",
            lambda *a, **k: (np.zeros(160, dtype=np.float32), 16000),
        )

    def test_stage4_13_pre_resolve_retired_key_fences_identity(self, monkeypatch, factory_state):
        cfg_a = _make_cfg(whisper_model="small", whisper_language="zh")
        cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
        created = _install_fake_engines(monkeypatch)
        _install_cfg(monkeypatch, cfg_a)
        factory.init_preparation_lane(callback=lambda _event: None)
        try:
            factory.request_prepare("small", "zh", consumer="main")
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            old = factory.get_ready("small", "zh")
            assert old is created[0]
            assert old.is_loaded

            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)
            assert ("small", "zh") in factory._whisper_retired_keys
            _wait(lambda: old.close_calls == 1)

            with factory.whisper_engine_lease("small", "zh", fallback=False) as leased:
                assert leased is None
            assert factory.whisper_engine_use(old) is None
            sentinel = factory.get_stt_engine(provider="whisper", model_size="small", language="zh")
            assert sentinel is factory._RETIRED_WHISPER_ENGINE
            assert sentinel._closed is True
            assert ("small", "zh") not in factory._whisper_engines
            assert factory._gate_for_engine_locked(sentinel) is None

            state = factory.request_prepare("small", "zh", consumer="main")
            assert state["phase"] == "retired"
            assert ("small", "zh") not in factory._preparation_states
            assert ("small", "zh") not in factory._preparation_pending

            loads_before = sum(engine.load_calls for engine in created)
            result = factory._whisper_transcribe(
                np.zeros(160, dtype=np.float32),
                16000,
                "p",
                "zh",
                model_size="small",
                whisper_language="zh",
            )
            assert result == ""
            assert sum(engine.load_calls for engine in created) == loads_before

            _install_cfg(monkeypatch, cfg_a)
            _compat_reconcile(cfg_a)
            assert ("small", "zh") not in factory._whisper_retired_keys
            factory.request_prepare("small", "zh", consumer="main")
            _wait(lambda: factory.get_ready("small", "zh") is not None)
            restored = factory.get_ready("small", "zh")
            assert restored is not old and restored._closed is False
            assert factory._whisper_transcribe(
                np.zeros(160, dtype=np.float32),
                16000,
                "p",
                "zh",
                model_size="small",
                whisper_language="zh",
            ) == "hello"
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_33_preload_fallback_and_blocked_commit_race(self, monkeypatch, factory_state):
        requests = []
        monkeypatch.setattr(factory, "_preparation_worker", lambda runtime: None)

        def recorded_request(model_size, language, *, consumer, retry, cfg=None):
            requests.append(((model_size, language), consumer))
            return {"phase": "queued"}, []

        monkeypatch.setattr(factory, "_request_prepare_locked", recorded_request)
        factory.init_preparation_lane(callback=lambda _event: None)
        try:
            cfg_no_fallback = _make_cfg(
                stt_provider="generic", whisper_model="small", whisper_preload=False
            )
            _install_cfg(monkeypatch, cfg_no_fallback)
            _compat_reconcile(cfg_no_fallback)
            factory.preload_whisper_fallback()
            assert requests == []

            cfg_fallback = _make_cfg(
                stt_provider="generic", whisper_model="small", whisper_language="zh", whisper_preload=True
            )
            _install_cfg(monkeypatch, cfg_fallback)
            _compat_reconcile(cfg_fallback)
            factory.preload_whisper_fallback()
            assert requests == [(("small", "zh"), "fallback")]
            assert factory.desired_consumers_from_config(cfg_fallback) == {
                "fallback": ("small", "zh")
            }

            cfg_new = _make_cfg(
                stt_provider="generic", whisper_model="medium", whisper_language="zh", whisper_preload=True
            )
            tx_lock = core_config._config_tx_lock
            tx_lock.acquire()
            try:
                _install_cfg(monkeypatch, cfg_new)
                thread = threading.Thread(target=factory.preload_whisper_fallback)
                thread.start()
                assert thread.is_alive()
            finally:
                tx_lock.release()
            thread.join(5)
            assert not thread.is_alive()
            assert requests[-1] == (("medium", "zh"), "fallback")
            assert all(key != ("small", "zh") for key, _consumer in requests[-1:])
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_43d_ast_audit_no_raw_stt_status_literals(self):
        import ast

        backend_dir = Path(__file__).resolve().parents[1]
        forbidden_calls = {"broadcast", "publish", "_group_broadcast"}
        forbidden_types = {"stt_status", "candidate_asr_status"}
        violations = []
        legacy_call_sites = 0
        for path in backend_dir.rglob("*.py"):
            rel = path.relative_to(backend_dir)
            if "tests" in rel.parts or rel.parts[0] == "tests":
                continue
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(rel))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                func = node.func
                name = (
                    func.id if isinstance(func, ast.Name)
                    else func.attr if isinstance(func, ast.Attribute)
                    else None
                )
                if name == "legacy_status_payload":
                    legacy_call_sites += 1
                    continue
                if name not in forbidden_calls:
                    continue
                for arg in list(node.args) + [kw.value for kw in node.keywords]:
                    if isinstance(arg, ast.Dict):
                        for key_node, value_node in zip(arg.keys, arg.values):
                            if not isinstance(key_node, ast.Constant) or key_node.value != "type":
                                continue
                            if isinstance(value_node, ast.Constant) and value_node.value in forbidden_types:
                                violations.append((str(rel), node.lineno, value_node.value))
                            elif isinstance(value_node, ast.Name) and value_node.id == "status_event_type":
                                violations.append((str(rel), node.lineno, "status_event_type"))
                    elif isinstance(arg, ast.Name) and arg.id == "status_event_type":
                        violations.append((str(rel), node.lineno, "status_event_type"))
        assert violations == []
        assert legacy_call_sites >= 20

    def test_stage4_50_candidate_enabled_phase_broadcasts(self, monkeypatch, factory_state):
        cfg = _make_cfg(candidate_asr_enabled=True, candidate_stt_provider="whisper")
        _install_cfg(monkeypatch, cfg)
        monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
        frames = []
        monkeypatch.setattr(pipeline, "broadcast", frames.append)
        monkeypatch.setattr(
            pipeline,
            "_preload_candidate_whisper_async",
            lambda *a, **k: pytest.fail("candidate preload must go through preparation lane"),
        )

        for phase in (None, "queued", "downloading", "retired"):
            calls = []
            monkeypatch.setattr(
                pipeline,
                "request_prepare_configured",
                lambda consumer, phase=phase, calls=calls: calls.append(consumer)
                or (None if phase is None else {"phase": phase, "key": ["small", "zh"]}),
            )
            frames.clear()
            pipeline.preload_candidate_asr_if_enabled()
            assert calls == ["candidate"]
            assert frames == []

        calls = []
        monkeypatch.setattr(
            pipeline,
            "request_prepare_configured",
            lambda consumer: calls.append(consumer) or {"phase": "ready", "key": ["small", "zh"]},
        )
        frames.clear()
        pipeline.preload_candidate_asr_if_enabled()
        assert len(frames) == 1
        assert frames[0]["type"] == "candidate_asr_status"
        assert frames[0]["loaded"] is True and frames[0]["loading"] is False
        assert "config_version" in frames[0] and "runtime_id" in frames[0]

        monkeypatch.setattr(
            pipeline,
            "request_prepare_configured",
            lambda consumer: {"phase": "error", "key": ["small", "zh"], "error": "boom"},
        )
        frames.clear()
        pipeline.preload_candidate_asr_if_enabled()
        assert len(frames) == 1
        assert frames[0]["type"] == "candidate_asr_status"
        assert frames[0]["loaded"] is False and frames[0]["loading"] is False
        assert "error" not in frames[0]

    def test_stage4_50_whisper_async_direct_phase_frames(self, monkeypatch, factory_state):
        cfg = _make_cfg()
        _install_cfg(monkeypatch, cfg)
        frames = []
        monkeypatch.setattr(pipeline, "broadcast", frames.append)
        for phase, expected_count in (
            ("retired", 0),
            ("queued", 1),
            ("downloading", 1),
            ("ready", 1),
            ("error", 1),
        ):
            payload = {"phase": phase, "key": ["base", "auto"]}
            if phase == "error":
                payload["error"] = "boom"
            monkeypatch.setattr(pipeline, "request_prepare", lambda *a, _p=payload, **k: _p)
            frames.clear()
            pipeline._preload_candidate_whisper_async("whisper", "base", "auto")
            assert len(frames) == expected_count, phase
            if expected_count and phase in ("ready", "error"):
                assert frames[0]["type"] == "candidate_asr_status"
                assert "config_version" in frames[0]
                if phase == "ready":
                    assert frames[0]["loaded"] is True and frames[0]["loading"] is False
                else:
                    assert frames[0]["loaded"] is False and frames[0]["loading"] is False
                    assert "error" not in frames[0]
            elif expected_count:
                assert frames[0]["type"] == "candidate_asr_status"
                assert frames[0]["loaded"] is False and frames[0]["loading"] is True
                assert "config_version" in frames[0]

    def _endpoint_env(self, monkeypatch, factory_state):
        cfg_a = _make_cfg(whisper_model="small", whisper_language="zh")
        _install_cfg(monkeypatch, cfg_a)
        _install_fake_engines(monkeypatch)
        monkeypatch.setattr(factory, "_preparation_worker", lambda runtime: None)
        factory.init_preparation_lane(callback=lambda _event: None)
        _compat_reconcile(cfg_a)
        self._stub_audio(monkeypatch)
        engine = _FakeWhisperEngine("small", "zh")
        engine.load_model()
        engine.transcribe_calls = 0
        original_transcribe = engine.transcribe

        def observed_transcribe(audio, sample_rate, position="", language=""):
            engine.transcribe_calls += 1
            return original_transcribe(audio, sample_rate, position, language)

        engine.transcribe = observed_transcribe
        key = ("small", "zh")
        gate = self._register_engine(engine, key)
        version_a = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_a)["config_version"]
        return cfg_a, key, engine, gate, version_a

    def test_stage4_14_protocol_gate_and_call_contract(self, monkeypatch, factory_state):
        cfg, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        try:
            prepare_calls = []
            monkeypatch.setattr(
                common_router,
                "request_prepare",
                lambda *a, **k: prepare_calls.append((a, k))
                or {"phase": "retired", "key": list(key)},
            )
            monkeypatch.setattr(common_router, "get_ready", lambda *a, **k: None)
            body = common_router.SttTestRequest(
                provider="whisper", model="small", language="zh",
                config_version=version_a, retry=True,
            )
            result = asyncio.run(common_router.api_stt_test(body))
            assert result == {
                "ok": False,
                "stale": True,
                "config_version": version_a,
                "detail": "STT 配置已变更，请重新保存后测试",
            }
            assert prepare_calls == [(("small", "zh"), {"consumer": "main", "retry": True})]
            assert gate.active == 0

            monkeypatch.setattr(
                common_router, "request_prepare", lambda *a, **k: {"phase": "error", "error": "bad"}
            )
            error_result = asyncio.run(common_router.api_stt_test(body))
            assert error_result["ok"] is False
            assert error_result["pending"] is False
            assert error_result["config_version"] == version_a
            assert error_result["detail"] == "bad"

            monkeypatch.setattr(
                common_router, "request_prepare", lambda *a, **k: {"phase": "downloading", "attempt_id": "a1"}
            )
            pending_result = asyncio.run(common_router.api_stt_test(body))
            assert pending_result["ok"] is False
            assert pending_result["pending"] is True
            assert pending_result["config_version"] == version_a
            assert pending_result["attempt_id"] == "a1"

            monkeypatch.setattr(core_config, "get_config", lambda: pytest.fail("router must use patched get_config"))
            stale_body = common_router.SttTestRequest(
                provider="whisper", model="small", language="zh", config_version="old-version"
            )
            stale = asyncio.run(common_router.api_stt_test(stale_body))
            assert stale == {
                "ok": False,
                "stale": True,
                "config_version": version_a,
                "detail": "STT 配置已变更，请重新保存后测试",
            }
            assert engine.transcribe_calls == 0
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_51_protocol_commit_between_acquire_and_run_releases_once(self, monkeypatch, factory_state):
        cfg_a, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
        try:
            monkeypatch.setattr(common_router, "request_prepare", lambda *a, **k: {"phase": "ready"})
            monkeypatch.setattr(common_router, "get_ready", lambda *a, **k: engine)

            async def commit_then_run(fn, *args, **kwargs):
                _install_cfg(monkeypatch, cfg_b)
                _compat_reconcile(cfg_b)
                return fn()

            monkeypatch.setattr(common_router, "run_in_threadpool", commit_then_run)
            body = common_router.SttTestRequest(
                provider="whisper", model="small", language="zh", config_version=version_a
            )
            result = asyncio.run(common_router.api_stt_test(body))
            new_version = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)["config_version"]
            assert result == {
                "ok": False,
                "stale": True,
                "config_version": new_version,
                "detail": "STT 配置已变更，请重新保存后测试",
            }
            assert engine.transcribe_calls == 0
            assert gate.active == 0 and gate.closed_committed
            assert common_router._stt_test_lock.acquire(blocking=False)
            common_router._stt_test_lock.release()
            _wait(lambda: engine.close_calls == 1)
            assert engine.close_calls == 1
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_51_protocol_commit_during_transcription_discards_result(self, monkeypatch, factory_state):
        cfg_a, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
        committed = {"done": False}

        def commit_mid_transcribe(_engine, _audio, _sr, _pos, _lang):
            if not committed["done"]:
                committed["done"] = True
                _install_cfg(monkeypatch, cfg_b)
                _compat_reconcile(cfg_b)
            return "result-must-discard"

        engine.transcribe_hook = commit_mid_transcribe
        try:
            monkeypatch.setattr(common_router, "request_prepare", lambda *a, **k: {"phase": "ready"})
            monkeypatch.setattr(common_router, "get_ready", lambda *a, **k: engine)
            body = common_router.SttTestRequest(
                provider="whisper", model="small", language="zh", config_version=version_a
            )
            result = asyncio.run(common_router.api_stt_test(body))
            new_version = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)["config_version"]
            assert result == {
                "ok": False,
                "stale": True,
                "config_version": new_version,
                "detail": "STT 配置已变更，请重新保存后测试",
            }
            assert engine.transcribe_calls == 1
            assert gate.active == 0 and gate.closed_committed
            assert common_router._stt_test_lock.acquire(blocking=False)
            common_router._stt_test_lock.release()
            _wait(lambda: engine.close_calls == 1)
            assert engine.close_calls == 1
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_51_protocol_cancelled_before_start_releases_gate(self, monkeypatch, factory_state):
        cfg_a, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        try:
            monkeypatch.setattr(common_router, "request_prepare", lambda *a, **k: {"phase": "ready"})
            monkeypatch.setattr(common_router, "get_ready", lambda *a, **k: engine)

            async def cancelled(fn, *args, **kwargs):
                raise asyncio.CancelledError()

            monkeypatch.setattr(common_router, "run_in_threadpool", cancelled)
            body = common_router.SttTestRequest(
                provider="whisper", model="small", language="zh", config_version=version_a
            )
            with pytest.raises(asyncio.CancelledError):
                asyncio.run(common_router.api_stt_test(body))
            assert engine.transcribe_calls == 0
            assert gate.active == 0
            assert common_router._stt_test_lock.acquire(blocking=False)
            common_router._stt_test_lock.release()
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_51_protocol_busy_preserves_admission(self, monkeypatch, factory_state):
        cfg_a, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        try:
            monkeypatch.setattr(common_router, "request_prepare", lambda *a, **k: {"phase": "ready"})
            monkeypatch.setattr(common_router, "get_ready", lambda *a, **k: engine)
            assert common_router._stt_test_lock.acquire(blocking=False)
            try:
                body = common_router.SttTestRequest(
                    provider="whisper", model="small", language="zh", config_version=version_a
                )
                result = asyncio.run(common_router.api_stt_test(body))
            finally:
                common_router._stt_test_lock.release()
            assert result["ok"] is False
            assert result["busy"] is True and result["reason"] == "admission_busy"
            assert result["config_version"] == version_a
            assert gate.active == 0 and engine.transcribe_calls == 0
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_60_legacy_exact_responses_and_commit_stale(self, monkeypatch, factory_state):
        cfg_a, key, engine, gate, version_a = self._endpoint_env(monkeypatch, factory_state)
        try:
            monkeypatch.setattr(common_router, "get_stt_engine", lambda: engine)
            monkeypatch.setattr(common_router, "request_prepare", lambda *a, **k: pytest.fail("legacy must not request_prepare"))
            control = asyncio.run(common_router.api_stt_test())
            assert control == {"ok": True, "text": "hello"}

            cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")

            async def commit_then_run(fn, *args, **kwargs):
                _install_cfg(monkeypatch, cfg_b)
                _compat_reconcile(cfg_b)
                return fn()

            monkeypatch.setattr(common_router, "run_in_threadpool", commit_then_run)
            result = asyncio.run(common_router.api_stt_test())
            new_version = factory.get_preparation_version_stamp(cfg_getter=lambda: cfg_b)["config_version"]
            assert result == {
                "ok": False,
                "stale": True,
                "config_version": new_version,
                "detail": "STT 配置已变更，请重新保存后测试",
            }
            assert engine.transcribe_calls == 1
            assert gate.active == 0 and gate.closed_committed
            assert common_router._stt_test_lock.acquire(blocking=False)
            common_router._stt_test_lock.release()
            _wait(lambda: engine.close_calls == 1)
            assert engine.close_calls == 1
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_53_get_ready_probe_and_retire_after_ready_frame(
        self, monkeypatch, factory_state
    ):
        cfg_a = _make_cfg(whisper_model="small", whisper_language="zh")
        cfg_b = _make_cfg(whisper_model="medium", whisper_language="zh")
        _install_cfg(monkeypatch, cfg_a)
        _install_fake_engines(monkeypatch)
        monkeypatch.setattr(factory, "_preparation_worker", lambda runtime: None)
        factory.init_preparation_lane(callback=lambda _event: None)
        _compat_reconcile(cfg_a)
        try:
            engine = _FakeWhisperEngine("small", "zh")
            engine.load_model()
            engine.transcribe_calls = 0

            def counted_transcribe(*_args):
                engine.transcribe_calls += 1
                return "hello"

            engine.transcribe_hook = counted_transcribe
            key_a = ("small", "zh")
            gate = self._register_engine(engine, key_a)

            # (a) get_ready is a pure probe: no lease, no gate counters move.
            assert gate.active == 0 and gate.loading == 0
            assert factory.get_ready(*key_a) is engine
            assert gate.active == 0 and gate.loading == 0

            # (b) the ready frame is published while the lease is still held.
            frame_seen = threading.Event()
            release = threading.Event()
            frames = []

            def publish(data):
                frames.append(data)
                frame_seen.set()
                assert release.wait(5)

            results = []
            thread = threading.Thread(
                target=lambda: results.append(
                    pipeline._prepare_main_engine(cfg_a, None, publish)
                )
            )
            thread.start()
            try:
                assert frame_seen.wait(5)
                assert len(frames) == 1
                assert frames[0]["type"] == "stt_status"
                assert frames[0]["loaded"] is True
                assert frames[0]["loading"] is False
                assert gate.active == 1
                _install_cfg(monkeypatch, cfg_b)
                _compat_reconcile(cfg_b)
                assert gate.retiring is True
                assert engine.close_calls == 0
            finally:
                release.set()
                thread.join(5)
            assert not thread.is_alive()
            assert results == [None]
            _wait(lambda: engine.close_calls == 1)
            assert engine.close_calls == 1
            assert gate.active == 0

            with factory.whisper_engine_lease(*key_a) as leased:
                assert leased is None
            assert factory.get_ready(*key_a) is None

            assert (
                factory.transcribe_with_fallback(
                    np.zeros(1600, dtype=np.float32),
                    16000,
                    provider="whisper",
                    whisper_model="medium",
                    whisper_language="zh",
                )
                == ""
            )
            assert engine.transcribe_calls == 0
            assert factory._whisper_engines.get(("medium", "zh")) is not None
            assert factory._whisper_engines.get(("medium", "zh")) is not engine
        finally:
            factory.shutdown_preparation_lane()

    def _worker_group(self, monkeypatch):
        monkeypatch.setattr(pipeline, "_set_interviewer_runtime", lambda runtime: None)
        monkeypatch.setattr(pipeline, "_set_partial_transcription", lambda text: None)
        group = pipeline._RecordingGroup()
        monkeypatch.setattr(pipeline, "_recording_group", group)
        return group

    def test_stage4_55a_whisper_worker_holds_no_pre_resolved_engine(
        self, monkeypatch, factory_state
    ):
        cfg = _make_cfg(
            whisper_model="small",
            whisper_language="zh",
            position="后端开发",
            language="Python",
        )
        _install_cfg(monkeypatch, cfg)
        monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
        engine_calls = []
        monkeypatch.setattr(
            pipeline,
            "get_stt_engine",
            lambda *args, **kwargs: engine_calls.append((args, kwargs)) or object(),
        )
        prepare_calls = []
        monkeypatch.setattr(
            pipeline,
            "_prepare_main_engine",
            lambda cfg_arg, engine, publish: prepare_calls.append((cfg_arg, engine)),
        )
        group = self._worker_group(monkeypatch)

        def stopping_vad(*args, **kwargs):
            group.stop_event.set()
            return types.SimpleNamespace(flush=lambda: None)

        monkeypatch.setattr(pipeline, "VADBuffer", stopping_vad)
        pipeline._run_interview_worker(group)
        assert engine_calls == []
        assert prepare_calls == [(cfg, None)]

        # The ASR flush path goes through transcribe_with_fallback (lease),
        # not through any engine resolved by the worker.
        runtime = pipeline._InterviewerRuntime()
        now = time.monotonic()
        runtime.segment_queue.put(
            pipeline.InterviewerSegment(
                audio=np.zeros(1600, dtype=np.float32),
                sample_rate=16000,
                started_mono=now,
                ended_mono=now,
                audio_sec=0.1,
                flush_reason="stop_flush",
                capture_is_loopback=False,
            )
        )
        runtime.drain_event.set()
        flush_calls = []
        monkeypatch.setattr(
            pipeline,
            "transcribe_with_fallback",
            lambda *args, **kwargs: flush_calls.append((args, kwargs)) or "",
        )
        monkeypatch.setattr(pipeline, "_interviewer_local_ready", lambda cfg_arg: True)
        monkeypatch.setattr(pipeline, "broadcast", lambda data: None)
        pipeline._interviewer_asr_worker(runtime, None, cfg, None)
        assert len(flush_calls) == 1
        assert flush_calls[0][0][0].shape == (1600,)

    def test_stage4_55b_remote_worker_keeps_pre_resolved_engine(
        self, monkeypatch, factory_state
    ):
        cfg = _make_cfg(stt_provider="doubao")
        _install_cfg(monkeypatch, cfg)
        monkeypatch.setattr(pipeline, "get_config", lambda: cfg)
        engine_calls = []
        probes = []

        class _RemoteEngine:
            is_loaded = True

            @property
            def create_streaming_session(self):
                probes.append("probe")
                return None

        remote = _RemoteEngine()
        monkeypatch.setattr(
            pipeline,
            "get_stt_engine",
            lambda *args, **kwargs: engine_calls.append((args, kwargs)) or remote,
        )
        prepare_calls = []
        monkeypatch.setattr(
            pipeline,
            "_prepare_main_engine",
            lambda cfg_arg, engine, publish: prepare_calls.append((cfg_arg, engine)),
        )
        frames = []
        monkeypatch.setattr(
            pipeline,
            "_group_broadcast",
            lambda group_arg, data: frames.append(data),
        )
        group = self._worker_group(monkeypatch)

        def stopping_vad(*args, **kwargs):
            group.stop_event.set()
            return types.SimpleNamespace(flush=lambda: None)

        monkeypatch.setattr(pipeline, "VADBuffer", stopping_vad)
        pipeline._run_interview_worker(group)
        assert len(engine_calls) == 1
        assert prepare_calls == [(cfg, remote)]
        assert probes == ["probe"]
        assert any(
            frame.get("type") == "stt_status" and frame.get("loaded") is True
            for frame in frames
        )

    def test_stage4_55c_direct_transcribe_for_test_without_gate(self, factory_state):
        engine = _FakeWhisperEngine("small", "zh")
        engine.load_model()
        audio = np.zeros(1600, dtype=np.float32)
        assert factory.transcribe_whisper_for_test(engine, audio, timeout=0) == "hello"
        assert factory._whisper_infer_lock.acquire(blocking=False)
        try:
            with pytest.raises(factory.WhisperInferenceBusy):
                factory.transcribe_whisper_for_test(engine, audio, timeout=0)
        finally:
            factory._whisper_infer_lock.release()

    def test_stage4_55c_endpoint_token_covers_transcribe(
        self, monkeypatch, factory_state
    ):
        _cfg_a, _key, engine, gate, _version_a = self._endpoint_env(monkeypatch, factory_state)
        try:
            monkeypatch.setattr(common_router, "get_stt_engine", lambda: engine)
            seen = []
            wrapped = engine.transcribe

            def probe_transcribe(audio, sample_rate, position="", language=""):
                seen.append(gate.active)
                return wrapped(audio, sample_rate, position, language)

            engine.transcribe = probe_transcribe
            result = asyncio.run(common_router.api_stt_test())
            assert result == {"ok": True, "text": "hello"}
            assert seen == [1]
            assert gate.active == 0
        finally:
            factory.shutdown_preparation_lane()

    def test_stage4_55d_fallback_helper_fences_retired_key(
        self, monkeypatch, factory_state
    ):
        cfg_a = _make_cfg(whisper_model="small", whisper_language="zh")
        cfg_b = _make_cfg(stt_provider="doubao", whisper_model="medium", whisper_language="zh")
        _install_cfg(monkeypatch, cfg_a)
        _install_fake_engines(monkeypatch)
        monkeypatch.setattr(factory, "_preparation_worker", lambda runtime: None)
        factory.init_preparation_lane(callback=lambda _event: None)
        _compat_reconcile(cfg_a)
        try:
            engine = factory._get_whisper_fallback()
            assert isinstance(engine, _FakeWhisperEngine)
            assert factory._whisper_engines[("small", "zh")] is engine

            _install_cfg(monkeypatch, cfg_b)
            _compat_reconcile(cfg_b)
            assert ("small", "zh") in factory._whisper_retired_keys
            assert factory._whisper_key_admissible_locked(("small", "zh"), cfg_b) is False
            assert factory._whisper_engines.get(("small", "zh")) is None

            sentinel = factory.get_stt_engine(
                provider="whisper", model_size="small", language="zh"
            )
            assert sentinel is factory._RETIRED_WHISPER_ENGINE
            state = factory.request_prepare("small", "zh", consumer="fallback")
            assert state["phase"] == "retired"
            assert factory._whisper_engines.get(("small", "zh")) is None
        finally:
            factory.shutdown_preparation_lane()
