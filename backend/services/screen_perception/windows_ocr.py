"""Windows 本地 OCR：复用常驻 PowerShell 进程调用 WinRT Windows.Media.Ocr。

界面线程之外运行；不需要安装任何第三方依赖。Windows OCR 不可用时抛 OcrUnavailableError，
由上层回退到视觉模型。
"""

from __future__ import annotations

import atexit
import logging
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time


_log = logging.getLogger(__name__)


class OcrUnavailableError(Exception):
    """本机 Windows OCR 不可用。"""


_BEGIN = "__IA_OCR_BEGIN__"
_END = "__IA_OCR_END__"
_ERROR = "__IA_OCR_ERROR__"

_PS_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($op, $type) {
    $asTask = $asTaskGeneric.MakeGenericMethod($type)
    $task = $asTask.Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    return $task.Result
}

function New-OcrEngine {
    try {
        $e = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
        if ($e -ne $null) { return $e }
    } catch {}
    foreach ($lang in @('zh-Hans-CN', 'zh-CN', 'en-US')) {
        try {
            $l = New-Object Windows.Globalization.Language($lang)
            $e = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]::TryCreateFromLanguage($l)
            if ($e -ne $null) { return $e }
        } catch {}
    }
    return $null
}

$engine = New-OcrEngine
if ($engine -eq $null) {
    [Console]::Out.WriteLine('__IA_OCR_BEGIN__')
    [Console]::Out.WriteLine('__IA_OCR_ERROR__')
    [Console]::Out.WriteLine('Windows OCR engine unavailable')
    [Console]::Out.WriteLine('__IA_OCR_END__')
    [Console]::Out.Flush()
    exit 1
}
[Console]::Out.WriteLine('__IA_OCR_READY__')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($line -eq $null) { break }
    $parts = $line.Split("`t")
    $region = if ($parts.Length -gt 0) { $parts[0] } else { 'left_half' }
    $maxEdge = 1600
    if ($parts.Length -gt 1) { [int]::TryParse($parts[1], [ref]$maxEdge) | Out-Null }
    $bmp = $null; $scaled = $null; $g = $null; $g2 = $null; $stream = $null; $decoder = $null; $bitmap = $null; $tmp = $null
    $ocrLines = @(); $ocrError = $null
    try {
        if ($region -eq 'rect' -and $parts.Length -gt 5) {
            $x = [int]$parts[1]; $y = [int]$parts[2]; $w = [int]$parts[3]; $h = [int]$parts[4]
            $maxEdge = [int]$parts[5]
            if ($parts.Length -gt 6) { $tmp = $parts[6] }
        } else {
            if ($parts.Length -gt 2) { $tmp = $parts[2] }
            $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
            $x = $bounds.X; $y = $bounds.Y; $w = $bounds.Width; $h = $bounds.Height
            switch ($region) {
                'full' { }
                'right_half' { $w = [int]($w / 2); $x = $x + $w }
                'top_half' { $h = [int]($h / 2) }
                'bottom_half' { $h = [int]($h / 2); $y = $y + $h }
                default { $w = [int]($w / 2) }
            }
        }
        if ($w -lt 1) { $w = 1 }
        if ($h -lt 1) { $h = 1 }
        $bmp = [System.Drawing.Bitmap]::new($w, $h)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($x, $y, 0, 0, [System.Drawing.Size]::new($w, $h))
        $g.Dispose(); $g = $null
        $target = $bmp
        if ($maxEdge -gt 0) {
            $long = [Math]::Max($w, $h)
            if ($long -gt $maxEdge) {
                $scale = $maxEdge / [double]$long
                $nw = [Math]::Max(1, [int]($w * $scale)); $nh = [Math]::Max(1, [int]($h * $scale))
                $scaled = [System.Drawing.Bitmap]::new($nw, $nh)
                $g2 = [System.Drawing.Graphics]::FromImage($scaled)
                $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g2.DrawImage($bmp, 0, 0, $nw, $nh)
                $g2.Dispose()
                $target = $scaled
            }
        }
        if ([string]::IsNullOrEmpty($tmp)) { throw 'Missing screenshot temp path' }
        $target.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
        $file = Await ([Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
        $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime])
        $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime])
        $ocrLines = @($result.Lines | ForEach-Object { $_.Text })
    } catch {
        $ocrError = $_.Exception.Message
    } finally {
        if ($bitmap -ne $null) { try { $bitmap.Dispose() } catch {} }
        if ($decoder -ne $null) { try { $decoder.Dispose() } catch {} }
        if ($stream -ne $null) { try { $stream.Dispose() } catch {} }
        if ($g2 -ne $null) { try { $g2.Dispose() } catch {} }
        if ($scaled -ne $null) { try { $scaled.Dispose() } catch {} }
        if ($bmp -ne $null) { try { $bmp.Dispose() } catch {} }
        if ($g -ne $null) { try { $g.Dispose() } catch {} }
    }
    [Console]::Out.WriteLine('__IA_OCR_BEGIN__')
    if ($ocrError -ne $null) {
        [Console]::Out.WriteLine('__IA_OCR_ERROR__')
        [Console]::Out.WriteLine($ocrError)
    } else {
        foreach ($line in $ocrLines) { [Console]::Out.WriteLine($line) }
    }
    [Console]::Out.WriteLine('__IA_OCR_END__')
    [Console]::Out.Flush()
}
"""


def _script_path() -> str:
    path = os.path.join(tempfile.gettempdir(), "ia_windows_ocr.ps1")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            if fh.read() == _PS_SCRIPT:
                return path
    except OSError:
        pass
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(_PS_SCRIPT)
    return path


class WindowsOcrWorker:
    def __init__(self, timeout: float = 12.0):
        self._timeout = timeout
        self._lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue[str] = queue.Queue()
        self._stderr: list[str] = []
        self._closed = False

    def _start(self) -> subprocess.Popen:
        with self._close_lock:
            if self._closed:
                raise OcrUnavailableError("Windows OCR worker is shut down")
            proc = self._proc
        if proc is not None and proc.poll() is None:
            return proc
        self._close()
        self._lines = queue.Queue()
        self._stderr = []
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        proc = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", _script_path()],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
        )
        with self._close_lock:
            if self._closed:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
                raise OcrUnavailableError("Windows OCR worker is shut down")
            self._proc = proc
        lines = self._lines

        def read_stdout() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.put(line.rstrip("\r\n"))
            lines.put("")

        def read_stderr() -> None:
            assert proc.stderr is not None
            for line in proc.stderr:
                if len(self._stderr) < 20:
                    self._stderr.append(line.rstrip("\r\n"))

        threading.Thread(target=read_stdout, name="ia-ocr-stdout", daemon=True).start()
        threading.Thread(target=read_stderr, name="ia-ocr-stderr", daemon=True).start()

    def shutdown(self) -> None:
        with self._close_lock:
            self._closed = True
        self._close()

    def _close(self) -> None:
        with self._close_lock:
            proc = self._proc
            self._proc = None
            if proc is not None:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=1.0)
                except Exception:
                    pass

    def recognize(self, region: str, max_long_edge: int, rect: tuple[int, int, int, int] | None = None) -> str:
        if os.name != "nt":
            raise OcrUnavailableError("Windows OCR 仅在 Windows 上可用")
        with self._lock:
            try:
                proc = self._start()
            except Exception as exc:
                raise OcrUnavailableError(f"无法启动 Windows OCR: {exc}") from exc
            assert proc.stdin is not None
            fd, image_path = tempfile.mkstemp(prefix="ia_ocr_", suffix=".png")
            os.close(fd)
            try:
                if rect is not None:
                    x, y, w, h = rect
                    command = (
                        f"rect\t{int(x)}\t{int(y)}\t{int(w)}\t{int(h)}\t"
                        f"{int(max_long_edge)}\t{image_path}\n"
                    )
                else:
                    command = f"{region}\t{int(max_long_edge)}\t{image_path}\n"
                try:
                    proc.stdin.write(command)
                    proc.stdin.flush()
                except Exception as exc:
                    self._close()
                    raise OcrUnavailableError(f"无法与 Windows OCR 通信: {exc}") from exc

                deadline = time.monotonic() + self._timeout
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self._close()
                        raise OcrUnavailableError("Windows OCR 响应超时")
                    try:
                        line = self._lines.get(timeout=remaining)
                    except queue.Empty:
                        continue
                    if line == "":
                        detail = "; ".join(self._stderr[-3:])
                        self._close()
                        raise OcrUnavailableError(f"Windows OCR 进程意外退出{': ' + detail if detail else ''}")
                    if line == "__IA_OCR_READY__":
                        tail = time.monotonic() + min(self._timeout, 5.0)
                        got = False
                        while time.monotonic() < tail:
                            try:
                                nxt = self._lines.get(timeout=max(0.0, tail - time.monotonic()))
                            except queue.Empty:
                                break
                            if nxt == _BEGIN:
                                got = True
                                break
                            if nxt == _ERROR:
                                raise OcrUnavailableError("Windows OCR engine unavailable")
                        if not got:
                            self._close()
                            raise OcrUnavailableError("Windows OCR 未就绪")
                        return self._read_block()
                    if line == _BEGIN:
                        return self._read_block()
            finally:
                _cleanup_image(image_path)

    def _read_block(self) -> str:
        collected: list[str] = []
        deadline = time.monotonic() + self._timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                self._close()
                raise OcrUnavailableError("Windows OCR 响应超时")
            try:
                line = self._lines.get(timeout=remaining)
            except queue.Empty:
                continue
            if line == _END:
                break
            if line == "":
                self._close()
                raise OcrUnavailableError("Windows OCR 进程意外退出")
            collected.append(line)
        if collected and collected[0] == _ERROR:
            detail = collected[1] if len(collected) > 1 else "Windows OCR failed"
            raise OcrUnavailableError(detail)
        return "\n".join(collected)


def _cleanup_image(path: str) -> None:
    last_error: OSError | None = None
    for attempt in range(5):
        try:
            os.remove(path)
            return
        except FileNotFoundError:
            return
        except OSError as exc:
            last_error = exc
            if attempt < 4:
                time.sleep(0.05)
    _log.warning("failed to delete Windows OCR temp image %s: %s", path, last_error)


_worker = WindowsOcrWorker()


def recognize_region(region: str, max_long_edge: int = 1600) -> str:
    if sys.platform != "win32":
        raise OcrUnavailableError("Windows OCR 仅支持 Windows")
    return _worker.recognize(region, max_long_edge)


def recognize_rect(rect: tuple[int, int, int, int], max_long_edge: int = 1600) -> str:
    return _worker.recognize("rect", max_long_edge, rect=rect)


def shutdown() -> None:
    try:
        _worker.shutdown()
    except Exception:
        pass


atexit.register(shutdown)
