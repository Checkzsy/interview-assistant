import os
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import services.gesture.service as service_mod
from services.gesture.service import GestureService


class FakeWatch:
    start_result = True
    instances: list["FakeWatch"] = []

    def __init__(self, on_click):
        self.on_click = on_click
        self.started = False
        self.stopped = False
        FakeWatch.instances.append(self)

    def start(self, timeout=2.0):
        self.started = True
        return FakeWatch.start_result

    def stop(self):
        self.stopped = True

    @property
    def error(self):
        return "" if FakeWatch.start_result else "hook failed"


def _feed_triple(watch, x, y):
    for _ in range(3):
        watch.on_click(x, y)


def _enable(monkeypatch):
    FakeWatch.instances = []
    FakeWatch.start_result = True
    monkeypatch.setattr(service_mod, "MouseWatch", FakeWatch)
    service = GestureService()
    assert service.set_enabled(True) is True
    assert len(FakeWatch.instances) == 1
    return service, FakeWatch.instances[0]


def test_two_triple_clicks_submit_rect_and_broadcast(monkeypatch):
    service, watch = _enable(monkeypatch)
    submitted = []
    broadcast = []
    done = threading.Event()

    def submit(rect):
        submitted.append(rect)
        done.set()
        return {"ok": True, "message": "已按手势区域提问"}

    service.configure(submit=submit, broadcast=broadcast.append)
    _feed_triple(watch, 100, 120)
    assert submitted == []
    _feed_triple(watch, 260, 300)
    assert done.wait(2.0)
    assert submitted == [{"x": 100, "y": 120, "width": 160, "height": 180}]
    assert broadcast[-1]["type"] == "gesture_rect"
    assert broadcast[-1]["ok"] is True
    assert broadcast[-1]["message"] == "已按手势区域提问"


def test_single_triple_does_not_submit(monkeypatch):
    service, watch = _enable(monkeypatch)
    submitted = []
    service.configure(submit=submitted.append, broadcast=lambda _m: None)
    _feed_triple(watch, 10, 10)
    # 三击后超过间隔再点一下，不应凑成第二次三击
    import time as _time

    _time.sleep(0.8)
    watch.on_click(200, 200)
    assert submitted == []


def test_submit_failure_is_reported(monkeypatch):
    service, watch = _enable(monkeypatch)
    broadcast = []
    done = threading.Event()

    def submit(_rect):
        done.set()
        return {"ok": False, "message": "没有可用的识图模型"}

    service.configure(submit=submit, broadcast=broadcast.append)
    _feed_triple(watch, 0, 0)
    _feed_triple(watch, 50, 50)
    assert done.wait(2.0)
    for _ in range(100):
        if broadcast:
            break
        threading.Event().wait(0.02)
    assert broadcast[-1]["ok"] is False
    assert broadcast[-1]["message"] == "没有可用的识图模型"


def test_busy_gesture_is_dropped_with_message(monkeypatch):
    service, watch = _enable(monkeypatch)
    release = threading.Event()
    started = threading.Event()
    broadcast = []

    def submit(_rect):
        started.set()
        release.wait(2.0)
        return {"ok": True, "message": "ok"}

    service.configure(submit=submit, broadcast=broadcast.append)
    _feed_triple(watch, 0, 0)
    _feed_triple(watch, 30, 30)
    assert started.wait(2.0)
    _feed_triple(watch, 0, 0)
    _feed_triple(watch, 40, 40)
    assert any("还在处理中" in str(m.get("message")) for m in broadcast)
    release.set()


def test_disable_stops_hook_and_resets_detector(monkeypatch):
    service, watch = _enable(monkeypatch)
    submitted = []
    service.configure(submit=submitted.append, broadcast=lambda _m: None)
    _feed_triple(watch, 0, 0)
    assert service.set_enabled(False) is True
    assert watch.stopped is True
    assert service.enabled is False
    _feed_triple(watch, 100, 100)
    assert submitted == []


def test_enable_failure_reports_error(monkeypatch):
    FakeWatch.instances = []
    FakeWatch.start_result = False
    monkeypatch.setattr(service_mod, "MouseWatch", FakeWatch)
    service = GestureService()
    assert service.set_enabled(True) is False
    assert service.enabled is False
    assert service.error == "hook failed"
    assert len(FakeWatch.instances) == 1
    # start() 失败也必须停止 watch，否则晚初始化的线程会残留全局鼠标钩子。
    assert FakeWatch.instances[0].stopped is True
