"""Standalone backend entrypoint for packaged desktop builds."""
from __future__ import annotations

import os
import sys

CAPTURE_WORKER_FLAG = "--screen-capture-worker"


def main() -> None:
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
