"""Replay the whole-house energy source selector against recorded inverter history.

Offline. Reads a Home Assistant History CSV export (entity_id, state, last_changed) that contains
``sensor.goodwe_inverter_timestamp`` and ``sensor.goodwe_inverter_meter_active_power``. Every successful inverter poll
changes the inverter timestamp, so a change of that sensor is used as the proxy for a successful acquisition (the
receipt time). The HK1000 is assumed healthy throughout (its history is not part of the export), so the replay measures
how often each INVERTER validity rule would have fallen back, not the HK1000's own availability.

Rules compared (the 5-second selector tick, three distinct increasing reports to recover, as in the live package):
  current      device clock within [-5, +60] s of Home Assistant AND receipt age within [-5, +60] s
  receipt      receipt age within the limit only; a device clock that moves backwards still restarts recovery
  receipt90    as ``receipt`` with a 90 s limit
  receipt120   as ``receipt`` with a 120 s limit

    python tools/selector_replay.py history.csv
"""

import argparse
import bisect
import collections
import csv
from datetime import datetime, timedelta, timezone
import statistics

LOCAL = timezone(timedelta(hours=11))  # AEDT; used only for the daytime split
TICK = timedelta(seconds=5)
RECOVERY_REPORTS = 3
RULES = {
    "current (clock + receipt, 60 s)": dict(clock=True, limit=60),
    "receipt only, 60 s": dict(clock=False, limit=60),
    "receipt only, 90 s": dict(clock=False, limit=90),
    "receipt only, 120 s": dict(clock=False, limit=120),
    "current + damped recovery (5 min after a repeat)": dict(clock=True, limit=60, damp=300),
    "receipt 90 s + damped recovery (5 min after a repeat)": dict(clock=False, limit=90, damp=300),
}


def parse(value):
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def load(path):
    series = collections.defaultdict(list)
    with open(path, newline="", encoding="utf-8-sig") as handle:
        for row in csv.DictReader(handle):
            try:
                series[row["entity_id"]].append((parse(row["last_changed"]), row["state"]))
            except (ValueError, KeyError):
                continue
    for rows in series.values():
        rows.sort(key=lambda r: r[0])
    return series


def reports(series):
    """[(receipt_time, device_clock)] for each successful acquisition."""
    out = []
    for at, state in series.get("sensor.goodwe_inverter_timestamp", []):
        try:
            device = datetime.fromisoformat(state)
        except ValueError:
            continue
        out.append((at, device if device.tzinfo else device.replace(tzinfo=LOCAL)))
    return out


def replay(rep, start, end, clock, limit, gate=None, damp=0):
    """Returns the selected source at every tick: 'inverter' or 'hk1000' (HK1000 assumed valid).

    ``gate(at)`` says whether the meter reading itself is usable at ``at`` (numeric and communication Normal)."""
    times = [r[0] for r in rep]
    selected, count, prev_stamp, state = [], 0, None, "inverter"
    # damped recovery: a REPEAT fallback (starting within 30 min of the previous one) needs ``damp`` s of continuous health
    valid_since, last_fallback, prior_fallback = None, None, None
    at = start
    while at <= end:
        i = bisect.bisect_right(times, at) - 1
        valid = False
        if i >= 0:
            receipt, device = rep[i]
            receipt_age = (at - receipt).total_seconds()
            valid = -5 <= receipt_age <= limit and (gate is None or gate(at))
            if clock:
                valid = valid and -5 <= (at - device).total_seconds() <= limit
            if valid:
                stamp = device
                if prev_stamp is None or stamp < prev_stamp:
                    count = (
                        1  # first report, or the device clock moved backwards: recovery restarts
                    )
                elif stamp > prev_stamp:
                    count = min(count + 1, RECOVERY_REPORTS)
                prev_stamp = stamp
            else:
                count = 0
        valid_since = (valid_since or at) if valid else None
        repeat = (
            last_fallback is not None
            and prior_fallback is not None
            and (last_fallback - prior_fallback).total_seconds() < 1800
            and (at - last_fallback).total_seconds() < 1800
        )
        hold = damp if damp and repeat else 0
        healthy = valid and valid_since is not None and (at - valid_since).total_seconds() >= hold
        if valid and (state == "inverter" or (count >= RECOVERY_REPORTS and healthy)):
            state = "inverter"
        else:
            if state == "inverter":
                prior_fallback, last_fallback = last_fallback, at
            state = "hk1000"
        selected.append(state)
        at += TICK
    return selected


def meter_gate(series):
    """True when the meter power is numeric and the meter communication status is Normal at a given time."""
    power = series.get("sensor.goodwe_inverter_meter_active_power", [])
    status = series.get("sensor.goodwe_inverter_meter_communication_status", [])
    ptimes, stimes = [r[0] for r in power], [r[0] for r in status]

    def ok(at):
        i = bisect.bisect_right(ptimes, at) - 1
        if i < 0:
            return False
        try:
            float(power[i][1])
        except ValueError:
            return False
        j = bisect.bisect_right(stimes, at) - 1
        return j < 0 or status[j][1] == "Normal"

    return ok


def summarise(selected, start):
    switches = sum(1 for a, b in zip(selected, selected[1:], strict=False) if a != b)
    stretches, begin = [], None
    for i, s in enumerate(selected):
        if s == "hk1000" and begin is None:
            begin = i
        if s != "hk1000" and begin is not None:
            stretches.append((begin, i))
            begin = None
    if begin is not None:
        stretches.append((begin, len(selected)))
    minutes = [(b - a) * TICK.total_seconds() / 60 for a, b in stretches]
    day = [(a, b) for a, b in stretches if 7 <= (start + a * TICK).astimezone(LOCAL).hour < 19]
    return {
        "switches": switches,
        "fallback_stretches": len(stretches),
        "daytime_stretches": len(day),
        "under_10_min": sum(1 for m in minutes if m < 10),
        "fallback_hours": round(sum(minutes) / 60, 2),
        "longest_min": round(max(minutes), 1) if minutes else 0,
        "median_min": round(statistics.median(minutes), 1) if minutes else 0,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("csv")
    ap.add_argument("--from", dest="start", default="2026-11-28T00:00:00+00:00")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    series = load(args.csv)
    rep = reports(series)
    start = max(parse(args.start), rep[0][0])
    end = rep[-1][0]
    rows = {}
    for name, rule in RULES.items():
        rows[name] = summarise(replay(rep, start, end, gate=meter_gate(series), **rule), start)
    recorded = series.get("sensor.home_energy_source", [])
    window = [(a, s) for a, s in recorded if start <= a <= end]
    print(
        f"window {start:%d %b %H:%M} to {end:%d %b %H:%M} UTC, {len(rep)} successful inverter reports; recorded selector transitions: {len(window)}"
    )
    cols = [
        "switches",
        "fallback_stretches",
        "daytime_stretches",
        "under_10_min",
        "fallback_hours",
        "longest_min",
        "median_min",
    ]
    print("| rule | " + " | ".join(cols) + " |")
    print("|---|" + "---|" * len(cols))
    for name, r in rows.items():
        print(f"| {name} | " + " | ".join(str(r[c]) for c in cols) + " |")


if __name__ == "__main__":
    main()
