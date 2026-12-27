"""Element starts and short heating bursts, from the commissioned circuit meter.

Diagnostics only: nothing here is read by the policy or the controller. The
heater's own thermostat runs the element; this counts what it does.

Only valid meter reports count. A start is an OFF report followed by an ON report
with nothing missing between them. When the meter goes quiet, reports anything
unusable, or Home Assistant restarts, the time is recorded as unobserved however
short it is: a run that was open then keeps its start but gets no length, and an
element found ON afterwards is not counted as a start. The one exception is the
moment of switching, when the power passes between OFF and ON.
"""

from __future__ import annotations

from collections import deque
from datetime import datetime, timedelta
import math

WINDOW = timedelta(hours=24)
KEEP = timedelta(days=8)
MAX_SILENCE = timedelta(minutes=3)
SHORT = timedelta(minutes=2)
SAVE_EVERY = timedelta(minutes=5)
# Also while nothing changes, so a crash loses at most this much observed time.
SAVE_STEADY = timedelta(minutes=15)
MAX_RUNS, MAX_GAPS = 1500, 500


def _at(value) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


class ElementActivity:
    def __init__(self) -> None:
        self.since: datetime | None = None
        self.last_at: datetime | None = None
        self.on: bool | None = None
        self.started: datetime | None = None  # start of the open run, if it was seen
        self.runs: deque[tuple[datetime, float | None]] = deque(maxlen=MAX_RUNS)
        self.gaps: deque[tuple[datetime, datetime]] = deque(maxlen=MAX_GAPS)
        self.interrupted = False  # something is missing since ``last_at``
        self.dirty = False
        self.saved_at: datetime | None = None
        self.saved_last: datetime | None = None

    def update(self, circuit) -> None:
        at = circuit.observed_at
        if not circuit.valid or at is None or circuit.state not in ("on", "off"):
            if circuit.quality != "power_ambiguous":
                self.interrupted = True
            return
        if self.last_at is not None and at <= self.last_at:
            return
        on = circuit.state == "on"
        if self.last_at is None:
            self.since = at
        elif self.interrupted or at - self.last_at > MAX_SILENCE:
            self.gaps.append((self.last_at, at))
            if self.started is not None:
                self.runs.append((self.started, None))
                self.started = None
            self.dirty = True
        elif on and self.on is False:
            self.started = at
            self.dirty = True
        elif not on and self.on:
            if self.started is not None:
                self.runs.append((self.started, (at - self.started).total_seconds()))
            self.started = None
            self.dirty = True
        self.on, self.last_at, self.interrupted = on, at, False
        while self.runs and at - self.runs[0][0] > KEEP:
            self.runs.popleft()
        while self.gaps and at - self.gaps[0][1] > KEEP:
            self.gaps.popleft()

    def summary(self, now: datetime) -> dict:
        """Counts for the last 24 hours; None when nothing was observed in them."""
        begin = now - WINDOW
        if self.last_at is None or self.since is None or self.last_at <= begin:
            return {"starts": None, "short_bursts": None}
        runs = [run for run in self.runs if begin < run[0] <= now]
        timed = [seconds for _, seconds in runs if seconds is not None]
        starts = len(runs) + (self.started is not None and self.started > begin)
        unseen = max(timedelta(0), self.since - begin)
        for start, end in self.gaps:
            unseen += max(timedelta(0), min(end, now) - max(start, begin))
        if now - self.last_at > MAX_SILENCE:
            unseen += now - self.last_at
        last = self.started or (self.runs[-1][0] if self.runs else None)
        return {
            "starts": starts,
            "short_bursts": sum(seconds < SHORT.total_seconds() for seconds in timed),
            "runs_without_a_length": len(runs) - len(timed),
            "longest_run_minutes": round(max(timed) / 60, 1) if timed else None,
            "last_start": last.isoformat() if last else None,
            "observed_hours": round(max(timedelta(0), WINDOW - unseen).total_seconds() / 3600, 1),
            "short_burst_means": "shorter than 2 minutes",
        }

    # ------------------------------------------------------------------ persistence
    def should_save(self, now: datetime) -> bool:
        if self.last_at is None or not (self.dirty or self.last_at != self.saved_last):
            return False
        wait = SAVE_EVERY if self.dirty else SAVE_STEADY
        return self.saved_at is None or not timedelta(0) <= now - self.saved_at < wait

    def to_dict(self, now: datetime | None = None) -> dict:
        self.dirty, self.saved_at, self.saved_last = False, now or self.saved_at, self.last_at
        return {
            "since": self.since.isoformat() if self.since else None,
            "last_at": self.last_at.isoformat() if self.last_at else None,
            "on": self.on,
            "started": self.started.isoformat() if self.started else None,
            "runs": [[start.isoformat(), seconds] for start, seconds in self.runs],
            "gaps": [[start.isoformat(), end.isoformat()] for start, end in self.gaps],
        }

    @classmethod
    def from_dict(cls, data) -> ElementActivity:
        """Damaged entries are dropped; nothing is ever invented for them."""
        activity = cls()
        if not isinstance(data, dict):
            return activity
        activity.since, activity.last_at = _at(data.get("since")), _at(data.get("last_at"))
        if activity.since is None or activity.last_at is None:
            return cls()
        activity.interrupted = True  # nothing was observed while this was stored
        activity.on = data.get("on") if isinstance(data.get("on"), bool) else None
        activity.started = _at(data.get("started")) if activity.on else None
        for item in data.get("runs") or []:
            if not isinstance(item, list) or len(item) != 2 or (start := _at(item[0])) is None:
                continue
            seconds = item[1]
            if seconds is None or (
                type(seconds) in (int, float) and math.isfinite(seconds) and seconds >= 0
            ):
                activity.runs.append((start, seconds))
        for item in data.get("gaps") or []:
            if isinstance(item, list) and len(item) == 2:
                start, end = _at(item[0]), _at(item[1])
                if start and end and start < end:
                    activity.gaps.append((start, end))
        return activity
