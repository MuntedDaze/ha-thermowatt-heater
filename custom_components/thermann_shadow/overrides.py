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
# Times are chosen to the minute, so one inside the current minute means "now".
# Anything older has passed: the owner decides, it is never moved silently.
START_GRACE = timedelta(minutes=1)
MAX_PENDING = 10
HISTORY_LIMIT = 10
REASON_LIMIT = 80


# What starting an override now would end. Each needs the owner's own confirmation.
RELEASE_HOLD, RELEASE_APP_CHANGE = "release_hold", "release_app_change"
REPLACE_ACTIVE, END_HOLIDAY = "replace_active", "end_holiday"
CONFIRMATIONS = (RELEASE_HOLD, RELEASE_APP_CHANGE, REPLACE_ACTIVE, END_HOLIDAY)

# Plain answers for refusals the owner can meet in the form.
MESSAGES = {
    "override_already_ended": "Both the start and the finish have passed. Choose a finish in the future.",
    "override_end_not_after_start": "The finish must be after the start.",
    "override_start_passed": "The start time has passed. Choose a later start, or start now and keep the finish time.",
    "override_shorter_than_30_minutes": "An override must last at least 30 minutes.",
    "override_longer_than_24_hours": "An override can last at most 24 hours.",
    "override_more_than_60_days_ahead": "An override can be scheduled at most 60 days ahead.",
    "override_too_little_time_left": "Less than 20 minutes are left before the finish, and the heater is not raised "
    "that late. Choose a later finish.",
    "override_no_time_after_command_spacing": "The heater was changed less than 15 minutes ago. The next change is "
    "possible too close to the finish. Choose a later finish.",
    "override_overlaps_another": "Another override is set for part of that time. Change or cancel it first.",
    "override_overlaps_scheduled_override": "A scheduled override is set for part of that time. Change or cancel it first.",
    "override_overlaps_holiday": "A holiday is set for part of that time. Change or cancel the holiday first.",
    "override_not_pending": "That override has already started, ended or been cancelled.",
    "override_time_skipped_by_daylight_saving": "That time does not exist: the clock skips it when daylight saving starts.",
    "override_time_repeated_by_daylight_saving": "That time happens twice when daylight saving ends. Choose another.",
    "override_confirm_release_hold": "Hold is on. Starting now would release it, which needs your confirmation.",
    "override_confirm_release_app_change": "Automatic control is paused after a change in the Thermann app. Starting now "
    "would end that pause, which needs your confirmation.",
    "override_confirm_replace_active": "Another override is running. Starting now would replace it, which needs your confirmation.",
    "override_confirm_end_holiday": "Holiday is on. Starting now would end the holiday, which needs your confirmation.",
    "holiday_departure_passed": "The departure time has passed. Choose a later one, or leave now.",
    "holiday_return_passed": "The return time has passed. Choose one in the future.",
    "holiday_too_short": "That is too short for Holiday: heating would have to start again before you leave.",
    "holiday_overlaps_override": "A hot water override is set for part of that time. Change or cancel it first.",
    "holiday_longer_than_60_days": "A holiday can last at most 60 days.",
    "return_must_be_after_departure": "The return must be after the departure.",
    "holiday_mode_is_not_set": "No holiday is set.",
    "override_not_found": "That override has already ended or been cancelled.",
    "guest_mode_is_not_active": "No override is running.",
    "override_too_many_scheduled": "Ten overrides are already scheduled. Cancel one first.",
    "override_time_invalid": "That is not a date and time, for example 2027-01-15 14:00.",
    "override_needs_a_duration_or_an_end": "Give either a duration or a finish time.",
    "hot_water_controller_is_not_loaded": "The Thermann Controller is not running. Try again shortly.",
    "controller_state_could_not_be_saved": "It could not be saved, so nothing was changed. Check Home Assistant's free disk space.",
    "automatic_control_is_off": "Automatic heater control is off. Turn it on first.",
    "acknowledge_the_controller_fault_first": "A controller fault needs your acknowledgement first.",
}


def message(code: str) -> str:
    return MESSAGES.get(code) or f"Not done: {code.replace('_', ' ')}."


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
    waiting: bool = False,
) -> dict:
    """A validated record. ``waiting``: an edit that keeps a start already reached."""
    if permission not in PERMISSIONS:
        raise OverrideError("override_permission_invalid")
    if type(target_c) is not int or target_c not in TARGETS:
        raise OverrideError("override_target_unsupported")
    if end <= now:
        raise OverrideError("override_already_ended")
    if not scheduled:
        start = now
        lead = FREE_WINDOW_END_LEAD if permission == FREE_WINDOW else timedelta(0)
        if end - lead - now < LAST_START:
            raise OverrideError("override_too_little_time_left")
    elif end <= start:
        raise OverrideError("override_end_not_after_start")
    elif start <= now - START_GRACE and not waiting:
        raise OverrideError("override_start_passed")
    elif end - start < MIN_DURATION:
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
