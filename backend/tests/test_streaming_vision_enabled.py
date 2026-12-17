"""Vision model selection must ignore disabled vision-capable models."""

from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services.llm import streaming  # noqa: E402


def _vision_model(name, *, enabled=True):
    fields = dict(name=name, model=name, supports_vision=True, api_key="sk-test")
    if enabled is not None:
        fields["enabled"] = enabled
    return SimpleNamespace(**fields)


def _fake_cfg(models):
    return SimpleNamespace(models=models)


def _fake_client(captured):
    class Completions:
        def create(self, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="ok"))],
            )

    return SimpleNamespace(chat=SimpleNamespace(completions=Completions()))


def test_has_vision_model_ignores_disabled_vision_model(monkeypatch):
    monkeypatch.setattr(
        streaming,
        "get_config",
        lambda: _fake_cfg([_vision_model("disabled-vision", enabled=False)]),
    )

    assert streaming.has_vision_model() is False


def test_has_vision_model_true_when_enabled_vision_model_exists(monkeypatch):
    monkeypatch.setattr(
        streaming,
        "get_config",
        lambda: _fake_cfg(
            [
                _vision_model("disabled-vision", enabled=False),
                _vision_model("enabled-vision", enabled=True),
            ]
        ),
    )

    assert streaming.has_vision_model() is True


def test_vision_extract_text_ignores_disabled_vision_model(monkeypatch):
    calls = []
    monkeypatch.setattr(
        streaming,
        "get_config",
        lambda: _fake_cfg([_vision_model("disabled-vision", enabled=False)]),
    )
    monkeypatch.setattr(
        streaming,
        "get_client_for_model",
        lambda model: calls.append(model) or _fake_client({}),
    )

    with pytest.raises(ValueError):
        streaming.vision_extract_text(["YWJj"])

    assert calls == []


def test_vision_extract_text_picks_enabled_vision_model(monkeypatch):
    captured = {}
    enabled = _vision_model("enabled-vision", enabled=True)
    monkeypatch.setattr(
        streaming,
        "get_config",
        lambda: _fake_cfg([_vision_model("disabled-vision", enabled=False), enabled]),
    )
    monkeypatch.setattr(
        streaming,
        "get_client_for_model",
        lambda model: _fake_client(captured) if model is enabled else None,
    )

    assert streaming.vision_extract_text(["YWJj"]) == "ok"
    assert captured["model"] == "enabled-vision"


def test_vision_extract_text_keeps_first_enabled_order(monkeypatch):
    captured = {}
    first = _vision_model("first-vision", enabled=True)
    monkeypatch.setattr(
        streaming,
        "get_config",
        lambda: _fake_cfg([first, _vision_model("second-vision", enabled=True)]),
    )
    monkeypatch.setattr(
        streaming,
        "get_client_for_model",
        lambda model: _fake_client(captured) if model is first else None,
    )

    assert streaming.vision_extract_text(["YWJj"]) == "ok"
    assert captured["model"] == "first-vision"


def test_vision_model_without_enabled_field_defaults_to_enabled(monkeypatch):
    captured = {}
    legacy = _vision_model("legacy-vision", enabled=None)
    assert not hasattr(legacy, "enabled")
    monkeypatch.setattr(streaming, "get_config", lambda: _fake_cfg([legacy]))
    monkeypatch.setattr(
        streaming,
        "get_client_for_model",
        lambda model: _fake_client(captured),
    )

    assert streaming.has_vision_model() is True
    assert streaming.vision_extract_text(["YWJj"]) == "ok"
    assert captured["model"] == "legacy-vision"
