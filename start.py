#!/usr/bin/env python3
"""Unified launcher for the interview assistant."""

import argparse
import contextlib
import importlib
import os
import platform
import shutil
import socket
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.join(ROOT, "backend")
FRONTEND_DIR = os.path.join(ROOT, "frontend")
FRONTEND_DIST = os.path.join(FRONTEND_DIR, "dist")
DESKTOP_DIR = os.path.join(ROOT, "desktop")

REQUIREMENTS = os.path.join(BACKEND_DIR, "requirements.txt")
HIDE_CONSOLE_ENV = "IA_HIDE_CONSOLE"

try:
    import uvicorn
except ImportError:  # pragma: no cover - minimal launcher env without backend deps
    uvicorn = None


# ---------------------------------------------------------------------------
# Console helpers
# ---------------------------------------------------------------------------

def _set_utf8_console():
    """Windows: switch active code page to UTF-8 so Unicode chars render."""
    if platform.system() != "Windows":
        return
    with contextlib.suppress(OSError, AttributeError, ValueError):
        subprocess.run(["chcp", "65001"], capture_output=True, shell=True, check=False)
        import io
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")


def _hidden_process_kwargs() -> dict:
    if platform.system() != "Windows":
        return {}
    if os.environ.get(HIDE_CONSOLE_ENV, "").strip().lower() not in ("1", "true", "yes"):
        return {}
    return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)}


def get_local_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "127.0.0.1"


def _print_access_info(port: int):
    """Print access URLs for both local and LAN."""
    ip = get_local_ip()
    print(f"  本机访问:   http://localhost:{port}")
    print(f"  局域网访问: http://{ip}:{port}")
    print()
    print("  手机扫码:   打开上方页面 → 右上角设置 → 底部二维码")
    print("  (手机和电脑需在同一 WiFi 下，音频在电脑端采集)")
    print()


# ---------------------------------------------------------------------------
# Dependency checks
# ---------------------------------------------------------------------------

def _pip_install(packages: list[str]):
    """Install packages using the *current* Python interpreter."""
    print(f"[...] 正在安装: {' '.join(packages)}")
    r = subprocess.run(
        [sys.executable, "-m", "pip", "install", "--quiet", *packages],
        check=False,
    )
    return r.returncode == 0


def ensure_python_deps():
    """Make sure all backend Python dependencies are importable.

    Strategy:
    1. Try importing key packages. If they all work, do nothing.
    2. If any is missing, run: pip install -r backend/requirements.txt
       using *sys.executable* (same Python that is running this script).
    3. After installing, re-check; exit with helpful message if still missing.
    """
    probe_packages = ["fastapi", "uvicorn", "openai", "numpy", "sounddevice"]
    missing = []
    for pkg in probe_packages:
        try:
            __import__(pkg)
        except ImportError:
            missing.append(pkg)

    if not missing:
        return  # all good

    print(f"[WARN] 缺少 Python 依赖: {', '.join(missing)}")
    print("[...] 尝试自动安装 backend/requirements.txt ...")
    r = subprocess.run(
        [sys.executable, "-m", "pip", "install", "-r", REQUIREMENTS, "--quiet"],
        check=False,
    )
    if r.returncode != 0:
        _print_dep_help()
        sys.exit(1)

    # Re-check
    still_missing = []
    for pkg in probe_packages:
        try:
            __import__(pkg.replace("-", "_"))
        except ImportError:
            still_missing.append(pkg)
    if still_missing:
        print(f"\n[ERROR] 安装后仍缺少: {', '.join(still_missing)}")
        _print_dep_help()
        sys.exit(1)

    print("[OK] 依赖安装完成")


def _print_dep_help():
    print()
    print("  请手动安装后端依赖：")
    print(f"    {sys.executable} -m pip install -r backend/requirements.txt")
    print()
    print("  如果你在使用虚拟环境，请先激活它：")
    if platform.system() == "Windows":
        print("    venv\\Scripts\\activate       # CMD")
        print("    venv\\Scripts\\Activate.ps1   # PowerShell")
    else:
        print("    source venv/bin/activate")
    print()
    print("  也可以用 conda：")
    print("    conda activate <your-env>")


def _find_npx() -> str | None:
    """Return path to npx, or None if not found.

    On Windows, prefer the .cmd variant: package managers like fnm put an
    extensionless shell script (npm/npx) ahead of npm.cmd/npx.cmd on PATH.
    subprocess.CreateProcess cannot execute that extensionless shim and
    raises OSError [WinError 193], so the .cmd wrapper must come first.
    """
    if platform.system() == "Windows":
        return shutil.which("npx.cmd") or shutil.which("npx")
    return shutil.which("npx")


def _find_npm() -> str | None:
    if platform.system() == "Windows":
        return shutil.which("npm.cmd") or shutil.which("npm")
    return shutil.which("npm")


def _find_node() -> str | None:
    if platform.system() == "Windows":
        return shutil.which("node.cmd") or shutil.which("node")
    return shutil.which("node")


def _check_node_version() -> bool:
    node = _find_node()
    if node is None:
        _print_node_help()
        return False

    try:
        result = subprocess.run(
            [node, "--version"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        print(f"[ERROR] 无法执行 Node.js ({node}): {exc}")
        return False

    output = (result.stdout or "").strip()
    if result.returncode != 0:
        print(f"[ERROR] 无法获取 Node.js 版本: {output or result.returncode}")
        return False

    try:
        major = int(output.lstrip("vV").split(".", 1)[0])
    except ValueError:
        print(f"[ERROR] 无法识别 Node.js 版本: {output or '空输出'}")
        return False

    if major < 26:
        print(f"[ERROR] Node.js 版本过低：当前 {output}，需要 Node.js 26+；请使用 .nvmrc 切换版本。")
        return False
    return True


def _print_node_help():
    system = platform.system()
    print()
    print("[ERROR] 未找到 Node.js / npm，桌面模式和前端构建需要 Node.js 26+。")
    print("  项目根目录的 .nvmrc 指定 Node.js 26，建议使用版本管理器（nvm / fnm）安装并切换版本。")
    print()
    if system == "Windows":
        print("  安装方法（选一种）：")
        print("  1. 官网下载安装包: https://nodejs.org （选择 Node.js 26+）")
        print("  2. nvm-windows: https://github.com/coreybutler/nvm-windows")
        print("     nvm install 26 && nvm use 26")
    elif system == "Darwin":
        print("  安装方法（选一种）：")
        print("  1. nvm: curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/HEAD/install.sh | bash")
        print("         nvm install && nvm use")
        print("  2. Homebrew: brew install node@26")
        print("  3. 官网下载: https://nodejs.org")
    else:
        print("  安装方法（选一种）：")
        print("  1. nvm: curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/HEAD/install.sh | bash")
        print("          nvm install && nvm use")
        print("  2. fnm: https://github.com/Schniz/fnm （fnm use 会读取 .nvmrc）")
        print("  3. 官网下载: https://nodejs.org")
        print("  注意：系统包管理器提供的 nodejs 可能低于 26，请确认版本后再继续。")
    print()
    print("  安装后重新打开终端再运行本脚本。")
    print()
    print("  如果只想用网络模式（浏览器访问），可以先跳过桌面模式：")
    print("    python start.py --mode network")


# ---------------------------------------------------------------------------
# Frontend build
# ---------------------------------------------------------------------------

def build_frontend(force: bool = False):
    if not force and os.path.isdir(FRONTEND_DIST):
        print("[OK] 前端已构建，跳过 (用 --rebuild 强制重新构建)")
        return True

    if not _check_node_version():
        return False

    npm = _find_npm()
    if npm is None:
        _print_node_help()
        return False

    if force and os.path.isdir(FRONTEND_DIST):
        print("[...] 清除旧构建产物...")
        shutil.rmtree(FRONTEND_DIST, ignore_errors=True)

    print("[...] 构建前端...")
    if not os.path.isdir(os.path.join(FRONTEND_DIR, "node_modules")):
        print("  安装前端 npm 依赖...")
        r = subprocess.run([npm, "install"], cwd=FRONTEND_DIR, check=False, **_hidden_process_kwargs())
        if r.returncode != 0:
            print("[ERROR] npm install 失败")
            return False
    r = subprocess.run([npm, "run", "build"], cwd=FRONTEND_DIR, check=False, **_hidden_process_kwargs())
    if r.returncode != 0:
        print("[ERROR] 前端构建失败")
        return False
    print("[OK] 前端构建完成")
    return True


def ensure_electron():
    """Make sure desktop/node_modules/electron exists."""
    if os.path.isdir(os.path.join(DESKTOP_DIR, "node_modules", "electron")):
        return True

    if not _check_node_version():
        return False

    npm = _find_npm()
    if npm is None:
        _print_node_help()
        return False

    print("[...] 安装 Electron 依赖...")
    r = subprocess.run([npm, "install"], cwd=DESKTOP_DIR, check=False, **_hidden_process_kwargs())
    return r.returncode == 0


# ---------------------------------------------------------------------------
# Port management
# ---------------------------------------------------------------------------
# 绝不按端口/名字去 kill 别的进程：占用端口可能正是用户自己的服务。
# 这里只做一次独占 bind 探测，失败就带端口号报错，由用户决定怎么处理。

class PortInUseError(RuntimeError):
    def __init__(self, host: str, port: int):
        self.host = host
        self.port = port
        super().__init__(f"端口 {port} 已被占用（{host}），请关闭占用该端口的程序或改用其他端口")


def ensure_port_free(host: str, port: int):
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if platform.system() == "Windows":
            # Windows 上 SO_REUSEADDR 允许重复绑定；这里要求独占，才能发现真实占用。
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        probe.bind((host, port))
    except OSError as exc:
        raise PortInUseError(host, port) from exc
    finally:
        probe.close()


# ---------------------------------------------------------------------------
# Server
# ---------------------------------------------------------------------------

def start_server(host: str, port: int):
    ensure_port_free(host, port)

    global uvicorn
    if uvicorn is None:
        # 延迟导入：只有真正要起服务时才要求后端依赖。
        if BACKEND_DIR not in sys.path:
            sys.path.insert(0, BACKEND_DIR)
        try:
            uvicorn = importlib.import_module("uvicorn")
        except ImportError as exc:
            # 托管模式缺依赖必须直接失败：静默改用 subprocess 会让生命线只连到
            # 中间 launcher，Electron 的 stdin EOF 就管不到真正的后端进程。
            print("[ERROR] 缺少 uvicorn 依赖，无法启动后端。")
            print("  请安装依赖: pip install -r backend/requirements.txt")
            raise SystemExit(1) from exc

    # Add backend to sys.path so all relative imports work correctly
    if BACKEND_DIR not in sys.path:
        sys.path.insert(0, BACKEND_DIR)
    os.chdir(BACKEND_DIR)

    access_log = os.environ.get("IA_ACCESS_LOG", "1").strip().lower() not in ("0", "false", "no")

    from core import server_runner

    if server_runner.should_watch_stdin():
        server_runner.run_managed(host=host, port=port, access_log=access_log)
        return

    from core.logger import uvicorn_log_config
    uvicorn.run(
        "main:app",
        host=host,
        port=port,
        log_level="info",
        reload=False,
        access_log=access_log,
        log_config=uvicorn_log_config(),
    )


# ---------------------------------------------------------------------------
# Run modes
# ---------------------------------------------------------------------------

def run_desktop_mode(port: int):
    """Desktop mode: Electron window with content protection and global hotkeys."""
    if not _check_node_version():
        sys.exit(1)

    npx = _find_npx()
    if npx is None:
        _print_node_help()
        sys.exit(1)

    if not ensure_electron():
        print("[ERROR] Electron 安装失败，请检查网络后重试。")
        print("  手动安装: cd desktop && npm install")
        print()
        print("  或者直接用无 Electron 模式启动:")
        print("    python start.py --mode network")
        sys.exit(1)

    # Electron 自行探测有限候选端口；这里不检查默认端口，避免挡住第二实例揭示旧窗口。


    # Windows: 如果当前进程还有控制台窗口，先以无窗口模式重启自己
    # 这样用户双击启动时，初始的命令行窗口会消失，只留 Electron 窗口
    if platform.system() == "Windows" and os.environ.get(HIDE_CONSOLE_ENV) != "1":
        print("  Electron 桌面模式")
        print("  - 屏幕共享隐身: 已开启")
        print("  - 全局快捷键: Ctrl+B 显示/隐藏")
        print("  - 系统托盘: 右键切换置顶、隐身等")
        print()
        _print_access_info(port)
        print()
        print("  正在启动桌面应用...")
        import time
        time.sleep(1)  # 给用户 1 秒看到消息

        # 重启自己，但这次带上隐藏标志
        env = {**os.environ, HIDE_CONSOLE_ENV: "1"}
        subprocess.Popen(
            [sys.executable] + sys.argv,
            env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            cwd=os.getcwd(),
        )
        sys.exit(0)

    # 到这里说明已经是无窗口模式了（或者不是 Windows）
    env = {**os.environ, "PORT": str(port), HIDE_CONSOLE_ENV: "1"}
    proc = subprocess.run([npx, "electron", "."], cwd=DESKTOP_DIR, env=env, check=False, **_hidden_process_kwargs())
    sys.exit(proc.returncode)


def run_network_mode(port: int):
    """Network mode: LAN accessible via browser (no Electron needed)."""
    os.environ.setdefault("IA_AUTH_ENABLE", "1")
    print("  纯浏览器模式（无 Electron）")
    print()
    _print_access_info(port)

    try:
        start_server("0.0.0.0", port)
    except PortInUseError as exc:
        print(f'[ERROR] {exc}')
        raise SystemExit(1) from exc


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main():
    # Switch console to UTF-8 immediately on Windows (before any print)
    _set_utf8_console()

    parser = argparse.ArgumentParser(description="面试助手启动器")
    parser.add_argument("--mode", choices=["desktop", "network"], default="desktop",
                        help="运行模式: desktop (Electron 桌面窗口) 或 network (局域网浏览器访问)")
    parser.add_argument("--port", type=int, default=18080, help="服务端口 (默认 18080)")
    parser.add_argument("--no-build", action="store_true", help="跳过前端构建")
    parser.add_argument("--rebuild", action="store_true", help="强制重新构建前端（即使 dist 已存在）")
    parser.add_argument("--skip-dep-check", action="store_true",
                        help="跳过 Python 依赖检查（已确认环境正确时可加速启动）")
    args = parser.parse_args()

    managed = os.environ.get('IA_MANAGED_BACKEND', '').strip().lower() in ('1', 'true', 'yes')
    if managed:
        # 托管 child 只运行服务，不安装依赖、不构建前端，也不再派生中间 launcher。
        start_server('127.0.0.1', args.port)
        return

    print("=" * 50)
    print("  Peanuts DS")
    print("=" * 50)
    print()

    # Python 版本检查
    if sys.version_info < (3, 10):  # noqa: UP036 - 仍需在旧版本 Python 上给出升级提示
        print(f"[ERROR] 需要 Python 3.10+，当前版本: {sys.version}")
        print("  请升级 Python: https://www.python.org/downloads/")
        sys.exit(1)

    print(f"  Python: {sys.version.split()[0]}  ({sys.executable})")
    print(f"  平台: {platform.system()} {platform.machine()}")
    print()

    # Ensure Python deps (auto-install if missing)
    if not args.skip_dep_check:
        ensure_python_deps()

    if not args.no_build and not build_frontend(force=args.rebuild):
        print()
        print("  前端构建失败，可以用 --no-build 跳过（需先手动构建）：")
        print("    cd frontend && npm install && npm run build && cd ..")
        print("    python start.py --no-build")
        sys.exit(1)

    mode_label = "Electron 桌面窗口" if args.mode == "desktop" else "局域网浏览器"
    print(f"  模式: {mode_label}  端口: {args.port}")
    print("=" * 50)
    print()

    if args.mode == "desktop":
        run_desktop_mode(args.port)
    else:
        run_network_mode(args.port)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n  已停止。")
        sys.exit(0)
