"""Standalone backend entrypoint for packaged desktop builds."""
from __future__ import annotations

import os
import sys

CAPTURE_WORKER_FLAG = "--screen-capture-worker"
AUDIO_PROBE_FLAG = "--audio-probe"


def _audio_probe() -> int:
    # 打包门禁用：确认冻结包里 soundcard 及其 cffi 依赖能被导入。
    # 缺 cffi 时 Windows 回环（对方声）设备会静默消失，下拉框只剩麦克风输入。
    try:
        import soundcard
    except Exception as exc:
        print(f"IA_AUDIO_PROBE_FAIL {type(exc).__name__}: {exc}", flush=True)
        return 1
    try:
        detail = f"speakers={len(soundcard.all_speakers())}"
    except Exception as exc:
        detail = f"speakers=error:{type(exc).__name__}"
    print(f"IA_AUDIO_PROBE_OK {detail}", flush=True)
    return 0


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == AUDIO_PROBE_FLAG:
        raise SystemExit(_audio_probe())
    if len(sys.argv) > 1 and sys.argv[1] == CAPTURE_WORKER_FLAG:
        # 打包后的截屏子进程：同一 backend.exe 复用 worker 逻辑，不启动服务
        from services.capture._screen_capture_worker import main as capture_worker_main

        capture_worker_main(sys.argv[2:])
        return

    from core import server_runner

    port = int(os.environ.get("PORT", "18080"))
    # 桌面端打包版通过 IA_BIND_HOST 打开局域网监听（手机扫码访问），
    # 缺省仍只监听环回，避免源码/测试环境无意暴露。
    host = os.environ.get("IA_BIND_HOST", "").strip() or "127.0.0.1"
    access_log = os.environ.get("IA_ACCESS_LOG", "1").strip().lower() not in ("0", "false", "no")
    server_runner.run_managed(
        host=host,
        port=port,
        access_log=access_log,
    )


if __name__ == "__main__":
    main()
