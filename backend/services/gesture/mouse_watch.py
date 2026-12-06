"""Windows 全局低级鼠标钩子：只观察左键点击，不拦截、不抢焦点。

非 Windows 平台直接拒绝启动，调用方据此关闭该功能。
"""
from __future__ import annotations

import ctypes
import logging
import sys
import threading
from typing import Callable, Optional

LOGGER = logging.getLogger(__name__)

WH_MOUSE_LL = 14
WM_LBUTTONDOWN = 0x0201
WM_QUIT = 0x0012

_MOUSEHOOKSTRUCT_CLASS = None
_MSG_CLASS = None


def _msg_struct():
    global _MSG_CLASS
    if _MSG_CLASS is not None:
        return _MSG_CLASS

    class MSG(ctypes.Structure):
        _fields_ = [
            ("hwnd", ctypes.c_void_p),
            ("message", ctypes.c_uint),
            ("wParam", ctypes.c_size_t),
            ("lParam", ctypes.c_ssize_t),
            ("time", ctypes.c_ulong),
            ("pt_x", ctypes.c_long),
            ("pt_y", ctypes.c_long),
        ]

    _MSG_CLASS = MSG
    return MSG


def _mouse_hook_struct():
    global _MOUSEHOOKSTRUCT_CLASS
    if _MOUSEHOOKSTRUCT_CLASS is not None:
        return _MOUSEHOOKSTRUCT_CLASS

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    class MSLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("pt", POINT),
            ("mouseData", ctypes.c_ulong),
            ("flags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.c_void_p),
        ]

    _MOUSEHOOKSTRUCT_CLASS = MSLLHOOKSTRUCT
    return MSLLHOOKSTRUCT


class MouseWatch:
    """在独立线程里安装 WH_MOUSE_LL，把每次左键按下交给回调。"""

    def __init__(self, on_click: Callable[[int, int], None]) -> None:
        self._on_click = on_click
        self._ready = threading.Event()
        self._stopping = False
        self._started = False
        self._error = ""
        self._thread_id: Optional[int] = None
        self._thread: Optional[threading.Thread] = None
        self._hook = None

    def start(self, timeout: float = 2.0) -> bool:
        if sys.platform != "win32":
            self._error = "only supported on Windows"
            return False
        if self._started:
            return True
        self._stopping = False
        thread = threading.Thread(target=self._run, name="ia-mouse-gesture", daemon=True)
        self._thread = thread
        thread.start()
        self._ready.wait(max(0.2, timeout))
        self._started = not self._error and self._hook is not None
        return self._started

    def stop(self) -> None:
        self._stopping = True
        if self._thread_id is not None:
            try:
                ctypes.windll.user32.PostThreadMessageW(self._thread_id, WM_QUIT, 0, 0)
            except Exception:
                pass
        if self._thread is not None:
            self._thread.join(1.0)
            if self._thread.is_alive():
                LOGGER.warning("mouse hook thread did not exit within 1s")
        self._started = False

    @property
    def error(self) -> str:
        return self._error

    def _run(self) -> None:
        try:
            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
        except Exception as e:  # pragma: no cover - Windows only
            self._error = str(e)
            self._ready.set()
            return

        # 低层钩子按物理像素返回坐标；显式声明线程 DPI 感知，避免 125%/150% 缩放下
        # 与 mss 的物理像素截图区域错位。
        try:
            user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
            user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        except Exception:
            pass

        struct_type = _mouse_hook_struct()
        hook_proc_type = ctypes.WINFUNCTYPE(
            ctypes.c_ssize_t, ctypes.c_int, ctypes.c_size_t, ctypes.c_ssize_t
        )

        def hook_proc(n_code, w_param, l_param):
            if n_code >= 0 and w_param == WM_LBUTTONDOWN:
                try:
                    info = ctypes.cast(l_param, ctypes.POINTER(struct_type)).contents
                    self._on_click(int(info.pt.x), int(info.pt.y))
                except Exception:
                    LOGGER.exception("mouse hook callback failed")
            return user32.CallNextHookEx(None, n_code, w_param, l_param)

        self._proc = hook_proc_type(hook_proc)  # 保持引用，回调不能被回收
        self._thread_id = int(kernel32.GetCurrentThreadId())
        try:
            # 64 位下必须声明 restype/argtypes，否则 HMODULE 被截断成 int，
            # SetWindowsHookExW 会以 126 (ERROR_MOD_NOT_FOUND) 失败。
            kernel32.GetModuleHandleW.restype = ctypes.c_void_p
            kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
            user32.SetWindowsHookExW.restype = ctypes.c_void_p
            user32.UnhookWindowsHookEx.argtypes = [ctypes.c_void_p]
            user32.UnhookWindowsHookEx.restype = ctypes.c_int
            user32.SetWindowsHookExW.argtypes = [
                ctypes.c_int,
                hook_proc_type,
                ctypes.c_void_p,
                ctypes.c_uint,
            ]
            user32.CallNextHookEx.restype = ctypes.c_ssize_t
            # lParam 是 64 位指针；不声明 argtypes 会被默认 c_int 截断，真实点击时
            # 可能抛 OverflowError，导致钩子回调中断。
            user32.CallNextHookEx.argtypes = [
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.c_size_t,
                ctypes.c_ssize_t,
            ]
            user32.GetMessageW.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_uint,
                ctypes.c_uint,
            ]
            user32.GetMessageW.restype = ctypes.c_int
            user32.TranslateMessage.argtypes = [ctypes.c_void_p]
            user32.TranslateMessage.restype = ctypes.c_int
            user32.DispatchMessageW.argtypes = [ctypes.c_void_p]
            user32.DispatchMessageW.restype = ctypes.c_ssize_t
            user32.PeekMessageW.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_uint,
                ctypes.c_uint,
                ctypes.c_uint,
            ]
            user32.PeekMessageW.restype = ctypes.c_int
            module = kernel32.GetModuleHandleW(None)
            hook = user32.SetWindowsHookExW(WH_MOUSE_LL, self._proc, module, 0)
        except Exception as e:  # pragma: no cover - Windows only
            self._error = str(e)
            self._thread_id = None
            self._ready.set()
            return
        if not hook:
            self._error = f"SetWindowsHookEx failed: {int(kernel32.GetLastError())}"
            self._thread_id = None
            self._ready.set()
            return

        msg = _msg_struct()()
        # PM_NOREMOVE 先强制创建线程消息队列，保证 stop() 的 WM_QUIT 不会丢失。
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
        if self._stopping:
            try:
                user32.UnhookWindowsHookEx(hook)
            finally:
                self._hook = None
                self._thread_id = None
                self._ready.set()
            return
        self._hook = hook
        self._ready.set()

        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:  # pragma: no cover - Windows only
            try:
                user32.UnhookWindowsHookEx(hook)
            finally:
                self._hook = None
                self._thread_id = None
