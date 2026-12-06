import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from services.gesture.detector import RectangleGesture, TripleClickDetector


def test_three_fast_clicks_emit_a_triple():
    detector = TripleClickDetector(click_interval=0.6, position_tolerance=8)
    assert detector.feed(100, 100, 0.0) is None
    assert detector.feed(102, 101, 0.2) is None
    assert detector.feed(101, 99, 0.4) == (101, 100)


def test_slow_clicks_never_form_a_triple():
    detector = TripleClickDetector(click_interval=0.6, position_tolerance=8)
    assert detector.feed(10, 10, 0.0) is None
    assert detector.feed(10, 10, 1.0) is None
    assert detector.feed(10, 10, 2.0) is None
    assert detector.feed(10, 10, 2.1) is None


def test_clicks_far_apart_reset_the_sequence():
    detector = TripleClickDetector(click_interval=0.6, position_tolerance=8)
    detector.feed(10, 10, 0.0)
    detector.feed(10, 10, 0.1)
    assert detector.feed(200, 200, 0.2) is None
    assert detector.feed(200, 200, 0.3) is None
    assert detector.feed(200, 201, 0.4) == (200, 200)


def test_two_triples_define_a_normalized_rectangle():
    gesture = RectangleGesture(pair_timeout=8.0, min_size=24)
    assert gesture.feed_triple(400, 300, 0.0) is None
    assert gesture.feed_triple(100, 100, 2.0) == {"x": 100, "y": 100, "width": 300, "height": 200}


def test_pair_timeout_discards_the_anchor():
    gesture = RectangleGesture(pair_timeout=8.0, min_size=24)
    assert gesture.feed_triple(400, 300, 0.0) is None
    assert gesture.feed_triple(100, 100, 9.0) is None
    assert gesture.feed_triple(500, 500, 10.0) == {"x": 100, "y": 100, "width": 400, "height": 400}


def test_tiny_rectangle_resets_without_emitting():
    gesture = RectangleGesture(pair_timeout=8.0, min_size=24)
    assert gesture.feed_triple(100, 100, 0.0) is None
    assert gesture.feed_triple(110, 110, 1.0) is None
    assert gesture.feed_triple(300, 300, 2.0) is None
    assert gesture.feed_triple(500, 500, 3.0) == {"x": 300, "y": 300, "width": 200, "height": 200}
