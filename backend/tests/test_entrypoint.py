from __future__ import annotations

import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def test_packaged_backend_entrypoint_uses_managed_runner(monkeypatch):
    import entrypoint
    from core import server_runner

    captured = {}
    monkeypatch.delenv("IA_BIND_HOST", raising=False)
    monkeypatch.setenv("PORT", "12345")
    monkeypatch.setenv("IA_ACCESS_LOG", "1")
    monkeypatch.setattr(server_runner, "run_managed", lambda **kwargs: captured.update(kwargs))

    entrypoint.main()

    assert captured == {"host": "127.0.0.1", "port": 12345, "access_log": True}


def test_entrypoint_bind_host_env_opens_lan_listen_address(monkeypatch):
    import entrypoint
    from core import server_runner

    captured = {}
    monkeypatch.setenv("IA_BIND_HOST", "0.0.0.0")
    monkeypatch.setattr(server_runner, "run_managed", lambda **kwargs: captured.update(kwargs))

    entrypoint.main()

    assert captured["host"] == "0.0.0.0"


def test_entrypoint_blank_bind_host_falls_back_to_loopback(monkeypatch):
    import entrypoint
    from core import server_runner

    captured = {}
    monkeypatch.setenv("IA_BIND_HOST", "   ")
    monkeypatch.setattr(server_runner, "run_managed", lambda **kwargs: captured.update(kwargs))

    entrypoint.main()

    assert captured["host"] == "127.0.0.1"


def test_entrypoint_honours_access_log_switch(monkeypatch):
    import entrypoint
    from core import server_runner

    captured = {}
    monkeypatch.setenv("IA_ACCESS_LOG", "0")
    monkeypatch.setattr(server_runner, "run_managed", lambda **kwargs: captured.update(kwargs))

    entrypoint.main()

    assert captured["access_log"] is False


def test_audio_probe_flag_reports_soundcard_import(monkeypatch, capsys):
    import types

    import entrypoint

    monkeypatch.setitem(sys.modules, "soundcard", types.SimpleNamespace())
    monkeypatch.setattr(entrypoint, "_probe_speaker_count", lambda: 9)
    monkeypatch.setattr(sys, "argv", ["backend.exe", "--audio-probe"])

    with pytest.raises(SystemExit) as excinfo:
        entrypoint.main()

    assert excinfo.value.code == 0
    out = capsys.readouterr().out
    assert "IA_AUDIO_PROBE_OK speakers=9" in out


def test_audio_probe_flag_rejects_uninitialized_com(monkeypatch, capsys):
    import types

    import entrypoint

    monkeypatch.setitem(sys.modules, "soundcard", types.SimpleNamespace())

    def boom() -> int:
        raise RuntimeError("Error 0x800401f0")

    monkeypatch.setattr(entrypoint, "_probe_speaker_count", boom)
    monkeypatch.setattr(sys, "argv", ["backend.exe", "--audio-probe"])

    with pytest.raises(SystemExit) as excinfo:
        entrypoint.main()

    assert excinfo.value.code == 1
    out = capsys.readouterr().out
    assert "IA_AUDIO_PROBE_FAIL com-not-initialized" in out


def test_audio_probe_flag_fails_loudly_when_soundcard_is_missing(monkeypatch, capsys):
    import builtins

    import entrypoint

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "soundcard":
            raise ImportError("cffi missing in frozen bundle")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    monkeypatch.setattr(sys, "argv", ["backend.exe", "--audio-probe"])

    with pytest.raises(SystemExit) as excinfo:
        entrypoint.main()

    assert excinfo.value.code == 1
    out = capsys.readouterr().out
    assert "IA_AUDIO_PROBE_FAIL" in out
    assert "ImportError" in out
