"""独立子进程内截屏，避免在主进程/终端线程上触发图形栈；Windows 下父进程用 CREATE_NO_WINDOW 启动，无控制台窗口。
支持区域：full, left_half, right_half, top_half, bottom_half（通过 argv[1] 传入）；
rect 模式追加绝对坐标 x y w h（argv[2..5]）与最大长边（argv[6]）。"""
from __future__ import annotations

import base64
import io
import json
import sys


def _region_for_monitor(mon: dict, kind: str) -> dict:
    """根据 kind 计算主显示器上的截取区域。"""
    left, top = mon["left"], mon["top"]
    w, h = mon["width"], mon["height"]
    if kind == "full":
        return {"left": left, "top": top, "width": w, "height": h}
    if kind == "left_half":
        return {"left": left, "top": top, "width": max(1, w // 2), "height": h}
    if kind == "right_half":
        half = w // 2
        return {"left": left + half, "top": top, "width": max(1, w - half), "height": h}
    if kind == "top_half":
        return {"left": left, "top": top, "width": w, "height": max(1, h // 2)}
    if kind == "bottom_half":
        half = h // 2
        return {"left": left, "top": top + half, "width": w, "height": max(1, h - half)}
    # 默认左半屏
    return {"left": left, "top": top, "width": max(1, w // 2), "height": h}


def _encode_capture(rgb: bytes, size: tuple[int, int], max_long_edge: int) -> dict:
    width, height = size
    original_bytes = len(rgb)
    try:
        from PIL import Image
    except ImportError:
        import mss.tools

        png = mss.tools.to_png(rgb, size)
        return {
            "mime": "image/png",
            "data": base64.b64encode(png).decode("ascii"),
            "width": width,
            "height": height,
            "original_width": width,
            "original_height": height,
            "original_bytes": original_bytes,
            "encoded_bytes": len(png),
            "compressed": False,
            "fallback": "pillow_missing",
        }

    image = Image.frombytes("RGB", size, rgb)
    original_width, original_height = image.size
    limit = max(0, int(max_long_edge or 0))
    if limit > 0:
        long_edge = max(image.size)
        if long_edge > limit:
            scale = limit / float(long_edge)
            new_size = (
                max(1, int(round(image.size[0] * scale))),
                max(1, int(round(image.size[1] * scale))),
            )
            image = image.resize(new_size, Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=88, optimize=True)
    encoded = out.getvalue()
    return {
        "mime": "image/jpeg",
        "data": base64.b64encode(encoded).decode("ascii"),
        "width": image.size[0],
        "height": image.size[1],
        "original_width": original_width,
        "original_height": original_height,
        "original_bytes": original_bytes,
        "encoded_bytes": len(encoded),
        "compressed": True,
        "fallback": "",
    }


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else list(argv)
    try:
        import mss
        import mss.tools
    except ImportError:
        print("mss missing", file=sys.stderr)
        sys.exit(2)
    region_kind = (args[0] or "left_half").strip() if args else "left_half"
    rect = None
    if region_kind == "rect":
        try:
            x, y, w, h = (int(args[i]) for i in range(1, 5))
        except (IndexError, TypeError, ValueError):
            print("invalid rect", file=sys.stderr)
            sys.exit(4)
        if w <= 0 or h <= 0:
            print("invalid rect", file=sys.stderr)
            sys.exit(4)
        rect = {"left": x, "top": y, "width": w, "height": h}
        edge_index = 5
    elif region_kind not in ("full", "left_half", "right_half", "top_half", "bottom_half"):
        region_kind = "left_half"
        edge_index = 1
    else:
        edge_index = 1
    try:
        max_long_edge = int(args[edge_index]) if len(args) > edge_index else 1600
    except (TypeError, ValueError):
        max_long_edge = 1600
    try:
        with mss.mss() as sct:
            if len(sct.monitors) < 2:
                print("no monitor", file=sys.stderr)
                sys.exit(3)
            mon = sct.monitors[1]
            region = rect if rect is not None else _region_for_monitor(mon, region_kind)
            shot = sct.grab(region)
            payload = _encode_capture(shot.rgb, shot.size, max_long_edge)
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(json.dumps(payload, separators=(",", ":")))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
