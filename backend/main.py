import asyncio
import logging
import os
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse

from core.auth import (
    extract_token_from_headers,
    get_token,
    init_auth,
    is_auth_disabled,
    is_loopback_host,
    loopback_bypass_allowed,
    origin_allows_loopback_bypass,
    verify_token,
)
from core.config import get_config, stt_config_fingerprint
from core.env import env_int
from core.runtime_paths import frontend_dist
from core.logger import setup_logging, get_logger
from services.stt import get_stt_engine
from services.stt.factory import (
    get_preparation_snapshot,
    init_preparation_lane,
    preload_whisper_fallback,
    request_prepare,
    shutdown_preparation_lane,
)
from services.storage import job_tracker, knowledge, resume_history
from services.storage import review as review_storage
from api.realtime import ws
from api import common, assist, analytics, resume, jobs, review, mock_interview, prediction
from api import kb as kb_api

setup_logging()
_log = get_logger("app.main")

# H5: 扩大广播队列容量，避免 LLM 流式输出被截断
_BQ_SIZE = env_int("IA_BROADCAST_QUEUE_SIZE", 2000, minimum=1)

FRONTEND_DIR = frontend_dist()


def _is_path_within_dir(base_dir: str, candidate_path: str) -> bool:
    try:
        base_abs = os.path.abspath(base_dir)
        candidate_abs = os.path.abspath(candidate_path)
        return os.path.commonpath([base_abs, candidate_abs]) == base_abs
    except ValueError:
        return False


class _SuppressStealthScreenAccessLog(logging.Filter):
    """手机「左屏审题」请求不写 access 日志，减少终端刷新导致 macOS 把终端抢到前台。"""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
        except Exception:
            return True
        return "ask-from-server-screen" not in msg


@asynccontextmanager
async def lifespan(app: FastAPI):
    logging.getLogger("uvicorn.access").addFilter(_SuppressStealthScreenAccessLog())

    token = init_auth()
    if is_auth_disabled():
        _log.info("AUTH disabled (set IA_AUTH_ENABLE=1 or IA_AUTH_TOKEN to protect LAN access)")
    else:
        _log.info(
            "AUTH ready (loopback bypass; LAN clients must include token; len=%d)",
            len(token),
        )

    cfg = get_config()
    models_summary = ", ".join(
        f"{m.name}({'on' if m.enabled else 'off'})" for m in cfg.models
    )
    _log.info(
        "CONFIG stt=%s position=%s lang=%s models=[%s] temp=%.1f max_tokens=%d think=%s",
        cfg.stt_provider, cfg.position, cfg.language,
        models_summary, cfg.temperature, cfg.max_tokens, cfg.think_mode,
    )

    mock_interview.init_db()
    prediction.init_db()
    # 各存储模块的建表从 import 期迁移到这里：导入 router 不再产生建库/迁移副作用。
    job_tracker.init_db()
    knowledge.init_db()
    resume_history.init_db()
    review_storage.init_db()

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=_BQ_SIZE)
    ws.init_broadcast(loop, queue)
    dispatch_task = asyncio.create_task(ws.ws_dispatcher())
    heartbeat_task = asyncio.create_task(ws.ws_heartbeat())
    init_preparation_lane(_publish_stt_preparation)
    assist.init_background_workers()
    # 实时翻译 worker：ASR 转录广播后投递翻译，翻译失败不阻塞录音/答题主流程。
    assist.init_translate_worker(ws.broadcast)
    threading.Thread(target=_preload_stt, daemon=True).start()
    assist.preload_candidate_asr_if_enabled()
    try:
        if resume_history.restore_active_resume():
            _log.info("Resume auto-restored from history (id=%s)", cfg.resume_active_history_id)
    except Exception as e:
        _log.debug("Resume auto-restore skipped: %s", e)
    yield
    _log.info("SHUTDOWN cleaning up")
    try:
        from services.screen_perception import screen_perception_service

        await asyncio.to_thread(screen_perception_service.shutdown)
    except Exception as e:
        _log.debug("screen perception shutdown skipped: %s", e)
    assist.stop_interview_loop()
    assist.shutdown_background_workers()
    assist.stop_translate_worker()
    shutdown_preparation_lane()
    dispatch_task.cancel()
    heartbeat_task.cancel()
    for task in (dispatch_task, heartbeat_task):
        try:
            await task
        except asyncio.CancelledError:
            pass
    await ws.shutdown_clients()


def _publish_stt_preparation(event: dict) -> None:
    """Bridge lane events to WS: one authoritative snapshot plus legacy roles."""
    preparation = get_preparation_snapshot()
    if preparation.get("runtime_id") is None or event.get("runtime_id") != preparation["runtime_id"]:
        return
    cfg = get_config()
    ws.broadcast({
        "type": "stt_preparation",
        "config_version": stt_config_fingerprint(cfg),
        "preparation": preparation,
    })
    roles = event.get("roles") or []
    key = tuple(event.get("key") or [])
    main_key = (cfg.whisper_model or "base", cfg.whisper_language or "auto")
    # The event may have been captured before a newer phase was committed
    # (events are delivered outside the lane lock). Read the authoritative
    # state so a delayed frame cannot downgrade legacy readiness.
    current = next(
        (state for state in preparation.get("states") or [] if tuple(state.get("key") or []) == key),
        None,
    )
    phase = (current or event).get("phase")
    terminal = phase in ("ready", "error")
    loaded = phase == "ready"
    if "main" in roles and cfg.stt_provider == "whisper" and key == main_key:
        ws.broadcast({
            "type": "stt_status",
            "loaded": loaded,
            "loading": not terminal,
            "provider": "whisper",
        })
    candidate_provider = cfg.candidate_stt_provider or "whisper"
    if candidate_provider in ("doubao", "generic") and not cfg.candidate_remote_stt_enabled:
        candidate_provider = "whisper"
    candidate_key = (
        cfg.candidate_whisper_model or main_key[0],
        cfg.candidate_whisper_language or main_key[1],
    )
    if (
        "candidate" in roles and cfg.candidate_asr_enabled
        and candidate_provider == "whisper" and key == candidate_key
    ):
        # A model download failure is not a microphone failure: never forward
        # the error into the candidate/mic channel.
        ws.broadcast({
            "type": "candidate_asr_status",
            "loaded": loaded,
            "loading": not terminal,
            "provider": "whisper",
        })
    if (
        "fallback" in roles and terminal and cfg.stt_provider != "whisper"
        and cfg.whisper_preload and key == main_key
    ):
        ws.broadcast({
            "type": "stt_status",
            "provider": "whisper-preload",
            "loaded": loaded,
            "loading": False,
            "error": event.get("error"),
        })


def _preload_stt():
    try:
        from services.storage.paths import data_dir
        from services.stt.engines import _prune_superseded_whisper_cache

        # 内置 base 模型之后，旧版联网下载的那份缓存是纯冗余，启动时清一次。
        _prune_superseded_whisper_cache(data_dir())
    except Exception as e:
        _log.debug("Whisper cache prune skipped: %s", e)
    try:
        cfg = get_config()
        _log.info("STT preload start provider=%s", cfg.stt_provider)
        if cfg.stt_provider in ("doubao", "generic"):
            # 远程主识别照常工作；whisper_preload 只决定是否预取降级模型。
            engine = get_stt_engine()
            ws.broadcast({"type": "stt_status", "loaded": bool(engine.is_loaded), "loading": False, "provider": cfg.stt_provider})
        else:
            ws.broadcast({"type": "stt_status", "loaded": False, "loading": True, "provider": cfg.stt_provider})
            request_prepare(
                cfg.whisper_model or "base",
                cfg.whisper_language or "auto",
                consumer="main",
            )
    except Exception as e:
        _log.error("STT preload failed: %s", e, exc_info=True)
        ws.broadcast({"type": "stt_status", "loaded": False, "loading": False, "provider": get_config().stt_provider, "error": str(e)})
    try:
        preload_whisper_fallback()
    except Exception as e:
        _log.debug("Whisper fallback preload skipped: %s", e)


app = FastAPI(title="Peanuts DS", lifespan=lifespan)

# CORS: 默认只允许后端自身的 loopback origin。局域网扫码页面与桌面端均为同源访问,
# 不需要跨源；如确需单独前端直连后端，可通过 IA_CORS_REGEX 显式放宽。
# 「allow_credentials=True」与「allow_origins=['*']」并存会被浏览器拒绝。
_DEFAULT_CORS_PORT = env_int("PORT", 18080, minimum=1)
_DEFAULT_ORIGIN_REGEX = (
    rf"^https?://("
    rf"localhost|127\.0\.0\.1|\[::1\]"
    rf"):{_DEFAULT_CORS_PORT}$"
)
_ALLOW_ORIGIN_REGEX = (
    os.environ.get("IA_CORS_REGEX") or _DEFAULT_ORIGIN_REGEX
)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_ALLOW_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# 鉴权放行规则
_AUTH_BYPASS_PATH_PREFIXES = (
    "/assets/",
    "/static/",
)
_AUTH_BYPASS_EXACT = {
    "/",
    "/index.html",
    "/favicon.ico",
    "/robots.txt",
    "/api/auth/info",  # 仅环回返回真实 token,LAN 调用此处也不会泄露
}


_AUTH_PROTECTED_EXACT = {
    "/docs",
    "/redoc",
    "/openapi.json",
}
_AUTH_PROTECTED_PREFIXES = (
    "/api/",
    "/docs/",   # FastAPI 子路径如 /docs/oauth2-redirect
    "/redoc/",
)


def _request_needs_auth(path: str) -> bool:
    if path in _AUTH_BYPASS_EXACT:
        return False
    for prefix in _AUTH_BYPASS_PATH_PREFIXES:
        if path.startswith(prefix):
            return False
    if path in _AUTH_PROTECTED_EXACT:
        return True
    for prefix in _AUTH_PROTECTED_PREFIXES:
        if path.startswith(prefix):
            return True
    return False


def _origin_allows_loopback_bypass(request: Request) -> bool:
    return origin_allows_loopback_bypass(
        request.headers.get("origin"),
        request.url.hostname,
        request.url.scheme,
        request.url.port,
    )


@app.middleware("http")
async def lan_auth_middleware(request: Request, call_next):
    if is_auth_disabled():
        return await call_next(request)
    path = request.url.path
    if not _request_needs_auth(path):
        return await call_next(request)
    client_host = request.client.host if request.client else None
    if loopback_bypass_allowed(
        client_host,
        request.headers.get("origin"),
        request.url.hostname,
        request.url.scheme,
        request.url.port,
    ):
        return await call_next(request)
    token = extract_token_from_headers(request.headers.get("authorization"))
    if not token:
        token = request.query_params.get("token")
    if verify_token(token):
        return await call_next(request)
    return JSONResponse(
        {"detail": "未授权:LAN 访问需要在请求头 Authorization: Bearer 或 ?token= 中携带令牌。"},
        status_code=401,
    )


@app.get("/api/auth/info")
async def api_auth_info(request: Request):
    """返回当前会话的访问令牌。仅环回访问可拿到真实 token。"""
    client_host = request.client.host if request.client else None
    if is_auth_disabled():
        return {"required": False, "token": None}
    if not is_loopback_host(client_host):
        return JSONResponse(
            {"detail": "auth/info 仅允许环回访问,LAN 端请扫码获取带 token 的 URL。"},
            status_code=403,
        )
    return {"required": True, "token": get_token()}

app.include_router(ws.router)
app.include_router(common.router, prefix="/api")
app.include_router(assist.router, prefix="/api")
app.include_router(analytics.router, prefix="/api")
app.include_router(resume.router, prefix="/api")
app.include_router(jobs.router, prefix="/api")
app.include_router(review.router, prefix="/api")
app.include_router(mock_interview.router, prefix="/api")
app.include_router(prediction.router, prefix="/api")
app.include_router(kb_api.router, prefix="/api")


if os.path.isdir(FRONTEND_DIR):
    if os.path.isdir(os.path.join(FRONTEND_DIR, "assets")):
        app.mount("/assets", StaticFiles(directory=os.path.join(FRONTEND_DIR, "assets")), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        # Prevent path traversal: resolve to realpath and ensure under FRONTEND_DIR
        file_path = os.path.abspath(os.path.join(FRONTEND_DIR, full_path))
        if not _is_path_within_dir(FRONTEND_DIR, file_path):
            return FileResponse(os.path.join(FRONTEND_DIR, "index.html"))
        if os.path.isfile(file_path):
            return FileResponse(file_path)
        return FileResponse(os.path.join(FRONTEND_DIR, "index.html"))
