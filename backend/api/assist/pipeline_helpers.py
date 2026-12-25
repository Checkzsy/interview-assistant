from __future__ import annotations

from typing import Any, Optional


def build_interviewer_runtime_snapshot(
    *,
    live: bool,
    raw_queue_drop_count: int,
    loopback_discontinuity_count: int,
    segment_emitted: int,
    segment_dropped: int,
    segment_queue_depth: int,
    segment_backlog: int,
    max_observed_segment_queue_depth: int,
    max_raw_chunk_samples: int,
    drained: Optional[bool] = None,
    remaining_after_drain: Optional[int] = None,
) -> dict[str, Any]:
    snapshot = {
        "live": bool(live),
        "raw_queue_drop_count": int(raw_queue_drop_count),
        "loopback_discontinuity_count": int(loopback_discontinuity_count),
        "segment_emitted": int(segment_emitted),
        "segment_dropped": int(segment_dropped),
        "segment_queue_depth": int(segment_queue_depth),
        "segment_backlog": int(segment_backlog),
        "max_observed_segment_queue_depth": int(max_observed_segment_queue_depth),
        "max_raw_chunk_samples": int(max_raw_chunk_samples),
    }
    if drained is not None:
        snapshot["drained"] = bool(drained)
        snapshot["drain_timed_out"] = not bool(drained)
    if remaining_after_drain is not None:
        snapshot["remaining_after_drain"] = int(remaining_after_drain)
    return snapshot
