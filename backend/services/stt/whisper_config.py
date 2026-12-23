"""Whisper configuration key helpers."""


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
