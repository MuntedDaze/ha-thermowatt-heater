"""Owner hot water overrides: validation and records. Pure; no Home Assistant.

An override is a time window with a target and a heating permission
(docs/OVERRIDES.md). This module never commands anything: the controller keeps
the records and ``simple_policy`` decides what each permission means.

Records are plain dicts so they persist with the rest of the controller state.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

# Both let the heater draw from the grid for the whole window. Surplus solar is
# the automatic boost's job, so there is no override for it.
FREE_WINDOW, PAID_GRID = "free_window", "paid_grid"
PERMISSIONS = (FREE_WINDOW, PAID_GRID)
TARGETS = (62, 70)  # the guarded Manual states the bridge already supports
DURATION_PRESETS = (1, 2, 3, 4, 6, 12, 24)

PENDING, ACTIVE = "pending", "active"
COMPLETED, CANCELLED, FAILED, MISSED = "completed", "cancelled", "failed", "missed"
OPEN = (PENDING, ACTIVE)

MIN_DURATION = timedelta(minutes=30)  # longer than the 15-minute command spacing
MAX_DURATION = timedelta(hours=24)
MAX_AHEAD = timedelta(days=60)
# A free window is restored slightly early, so the restoring command (and the
# element stopping) falls inside the free period rather than after it.
FREE_WINDOW_END_LEAD = timedelta(minutes=2)
# No command raises the heater this close to the end: the command that lowers it
# again must not be held back by the 15-minute command spacing.
LAST_START = timedelta(minutes=20)
PAST_START_TOLERANCE = timedelta(minutes=5)
MAX_PENDING = 10
HISTORY_LIMIT = 10
REASON_LIMIT = 80


class OverrideError(ValueError):
    """A refused request. The message is a stable machine code."""


def parse_when(value: object, zone: str) -> datetime:
    """An aware UTC instant. A time without an offset is read in ``zone``; one
    that daylight saving skips or repeats is refused rather than guessed."""
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.strip())
        except ValueError:
            raise OverrideError("override_time_invalid") from None
    if not isinstance(value, datetime):
        raise OverrideError("override_time_invalid")
    if value.utcoffset() is not None:
        return value.astimezone(UTC)
    local = ZoneInfo(zone)
    first = value.replace(tzinfo=local, fold=0)
    second = value.replace(tzinfo=local, fold=1)
    if first.astimezone(UTC).astimezone(local).replace(tzinfo=None) != value:
        raise OverrideError("override_time_skipped_by_daylight_saving")
    if first.utcoffset() != second.utcoffset():
        raise OverrideError("override_time_repeated_by_daylight_saving")
    return first.astimezone(UTC)


def new_record(
    now: datetime,
    start: datetime,
    end: datetime,
    target_c: object,
    permission: object,
    reason: object = "",
    *,
    scheduled: bool,
) -> dict:
    if permission not in PERMISSIONS:
        raise OverrideError("override_permission_invalid")
    if type(target_c) is not int or target_c not in TARGETS:
        raise OverrideError("override_target_unsupported")
    if end <= now:
        raise OverrideError("override_already_ended")
    if scheduled and start < now - PAST_START_TOLERANCE:
        raise OverrideError("override_start_in_the_past")
    if end - start > MAX_DURATION and scheduled:
        raise OverrideError("override_longer_than_24_hours")
    start = max(start, now)
    if end - start < MIN_DURATION:
        raise OverrideError("override_shorter_than_30_minutes")
    if end - start > MAX_DURATION:
        raise OverrideError("override_longer_than_24_hours")
    if start - now > MAX_AHEAD:
        raise OverrideError("override_more_than_60_days_ahead")
    text = " ".join(str(reason or "").split())[:REASON_LIMIT]
    return {
        "id": uuid.uuid4().hex[:8],
        "source": "scheduled" if scheduled else "immediate",
        "start": start.astimezone(UTC).isoformat(),
        "end": end.astimezone(UTC).isoformat(),
        "target_c": target_c,
        "permission": permission,
        "reason": text,
        "status": PENDING,
        "blocked": None,
        "applied": False,
        "created_at": now.astimezone(UTC).isoformat(),
        "ended_at": None,
        "outcome": None,
    }


def window(record: dict) -> tuple[datetime, datetime]:
    return datetime.fromisoformat(record["start"]), datetime.fromisoformat(record["end"])


def effective_end(record: dict) -> datetime:
    """When the controller starts returning to normal operation."""
    end = window(record)[1]
    return end - FREE_WINDOW_END_LEAD if record["permission"] == FREE_WINDOW else end


def overlaps(record: dict, other: dict) -> bool:
    start, end = window(record)
    other_start, other_end = window(other)
    return start < other_end and other_start < end


def trimmed(records: list) -> list:
    """Every open record plus the most recent finished ones."""
    finished = [item for item in records if item.get("status") not in OPEN]
    finished.sort(key=lambda item: item.get("ended_at") or "")
    keep = {id(item) for item in finished[-HISTORY_LIMIT:]}
    return [item for item in records if item.get("status") in OPEN or id(item) in keep]


def valid_record(item: object) -> bool:
    """Persisted records that cannot be interpreted are dropped, never run."""
    try:
        start, end = window(item)  # type: ignore[arg-type]
        missing = {"source", "reason", "applied", "blocked", "created_at"} - set(item)  # type: ignore[arg-type]
        return (
            not missing
            and start.utcoffset() is not None
            and end.utcoffset() is not None
            and start < end
            and type(item["target_c"]) is int  # type: ignore[index]
            and item["permission"] in PERMISSIONS  # type: ignore[index]
            and item["target_c"] in TARGETS  # type: ignore[index]
            and isinstance(item["id"], str)  # type: ignore[index]
            and item["status"]  # type: ignore[index]
            in (*OPEN, COMPLETED, CANCELLED, FAILED, MISSED)
        )
    except (KeyError, TypeError, ValueError):
        return False
