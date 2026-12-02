"""Does removing hot water from the household load make the load more predictable?

Walk-forward, no leakage: for every 30-minute slot after a warm-up, the forecast is the mean of the same
time-of-day slot over the previous ``--history`` days (at least three of them), and it is scored against what
actually happened. This is a model-agnostic proxy for EMHASS's own load forecast, used to decide whether to
migrate EMHASS to the load-without-hot-water input. Offline: reads Home Assistant History CSV downloads.

    python tools/emhass_load_shadow_eval.py --household household.csv --hot-water hot_water.csv
    python tools/emhass_load_shadow_eval.py --household household.csv --shadow ex_hot_water.csv

CSV columns (as downloaded from Home Assistant's History panel): entity_id, state, last_changed.
Unavailable and unknown states are gaps, never zero. A slot needs 80 % coverage to count.
"""

import argparse
import csv
from datetime import datetime, timedelta, timezone
import statistics

SLOT = timedelta(minutes=30)
COVERAGE = 0.8
MIN_PRIOR_DAYS = 3


def read_series(path, entity_id=None):
    """[(time, watts)] step series; non-numeric states become None (a gap).

    When a multi-entity Home Assistant History CSV is passed, ``entity_id`` filters rows; if omitted
    and multiple entities are present, raises ValueError rather than interleaving unrelated sensors.
    """
    rows = []
    seen_entities = set()
    with open(path, newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        names = {name.lower(): name for name in reader.fieldnames or []}
        time_key = next(
            (names[k] for k in ("last_changed", "last_updated", "time") if k in names), None
        )
        if time_key is None or "state" not in names:
            raise ValueError(f"{path}: expected columns state and last_changed")
        entity_key = names.get("entity_id")
        for row in reader:
            if entity_key is not None:
                eid = row[entity_key].strip()
                if entity_id is not None and eid != entity_id:
                    continue
                if eid:
                    seen_entities.add(eid)
            try:
                at = datetime.fromisoformat(row[time_key].replace("Z", "+00:00"))
            except ValueError:
                continue
            if at.tzinfo is None:
                at = at.replace(tzinfo=timezone.utc)
            try:
                value = float(row[names["state"]])
            except ValueError:
                value = None
            rows.append((at, value))
    if entity_id is None and len(seen_entities) > 1:
        raise ValueError(
            f"{path}: contains multiple entities ({', '.join(sorted(seen_entities))}); pass --entity to select one"
        )
    rows.sort(key=lambda r: r[0])
    return rows


def slot_means(series, tz_offset_hours=0.0):
    """{slot_start: mean} using time-weighted step values; a slot below 80 % coverage is omitted."""
    if not series:
        return {}
    shift = timedelta(hours=tz_offset_hours)
    end = series[-1][0]
    totals = {}
    for (start, value), (stop, _next) in zip(series, series[1:] + [(end, None)], strict=True):
        if value is None or stop <= start:
            continue
        cursor = start
        while cursor < stop:
            local = cursor + shift
            slot = local - timedelta(
                minutes=local.minute % 30, seconds=local.second, microseconds=local.microsecond
            )
            slot_end = slot + SLOT - shift
            part_end = min(stop, slot_end)
            seconds = (part_end - cursor).total_seconds()
            acc = totals.setdefault(slot, [0.0, 0.0])
            acc[0] += value * seconds
            acc[1] += seconds
            cursor = part_end
    return {s: w / sec for s, (w, sec) in totals.items() if sec >= COVERAGE * SLOT.total_seconds()}


def subtract(household, hot_water):
    """Slotwise household minus hot water, clamped at zero; a slot missing in either is missing."""
    return {s: max(0.0, v - hot_water[s]) for s, v in household.items() if s in hot_water}


def walk_forward(slots, history_days=7):
    """Return [(actual, forecast)] for every slot with enough prior same-time slots.

    Requires at least ``min(MIN_PRIOR_DAYS, history_days)`` prior days so ``--history 1``
    (matching EMHASS ``load_forecast_method: naive``) evaluates day-over-day predictions cleanly
    while multi-day windows still demand at least 3 prior days.
    """
    required = min(MIN_PRIOR_DAYS, max(1, int(history_days)))
    pairs = []
    for slot, actual in sorted(slots.items()):
        prior = [
            slots[slot - timedelta(days=d)]
            for d in range(1, history_days + 1)
            if (slot - timedelta(days=d)) in slots
        ]
        if len(prior) >= required:
            pairs.append((actual, sum(prior) / len(prior)))
    return pairs


def score(pairs):
    if not pairs:
        return None
    errors = [f - a for a, f in pairs]
    actuals = [a for a, _ in pairs]
    mean = statistics.fmean(actuals)
    return {
        "slots": len(pairs),
        "mean_w": round(mean, 1),
        "mae_w": round(statistics.fmean(abs(e) for e in errors), 1),
        "rmse_w": round(statistics.fmean(e * e for e in errors) ** 0.5, 1),
        "bias_w": round(statistics.fmean(errors), 1),
    }


def compare(household, other, history_days=7):
    """Score both series on the SAME slots so the comparison is fair."""
    common = {s for s in household if s in other}
    a = walk_forward({s: household[s] for s in common}, history_days)
    b = walk_forward({s: other[s] for s in common}, history_days)
    return score(a), score(b)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--household", required=True)
    ap.add_argument("--household-entity", default=None)
    ap.add_argument("--hot-water")
    ap.add_argument("--hot-water-entity", default=None)
    ap.add_argument("--shadow")
    ap.add_argument("--shadow-entity", default=None)
    ap.add_argument("--history", type=int, default=7)
    ap.add_argument(
        "--utc-offset",
        type=float,
        default=11.0,
        help="hours; slots are local time of day (AEDT = 11)",
    )
    args = ap.parse_args()
    if bool(args.hot_water) == bool(args.shadow):
        ap.error("give exactly one of --hot-water or --shadow")
    household = slot_means(
        read_series(args.household, entity_id=args.household_entity), args.utc_offset
    )
    if args.shadow:
        other = slot_means(read_series(args.shadow, entity_id=args.shadow_entity), args.utc_offset)
    else:
        other = subtract(
            household,
            slot_means(
                read_series(args.hot_water, entity_id=args.hot_water_entity), args.utc_offset
            ),
        )
    base, ex = compare(household, other, args.history)
    if not base or not ex:
        need = min(MIN_PRIOR_DAYS, max(1, args.history)) + 1
        print(
            f"Not enough overlapping history yet (need at least {need} days with the same 30-minute slots for --history {args.history})."
        )
        raise SystemExit(2)
    evaluated_days = round(base["slots"] / 48, 1)
    gain = 100 * (base["mae_w"] - ex["mae_w"]) / base["mae_w"] if base["mae_w"] else 0.0
    print("| series | slots | mean W | MAE W | RMSE W | bias W |")
    print("|---|---|---|---|---|---|")
    for name, r in (("household (today)", base), ("household excluding hot water", ex)):
        print(
            f"| {name} | {r['slots']} | {r['mean_w']} | {r['mae_w']} | {r['rmse_w']} | {r['bias_w']} |"
        )
    print(f"\nMAE change: {gain:+.1f} % (positive = more predictable without hot water)")
    if evaluated_days < 14:
        print(
            f"Note: only ~{evaluated_days} days of overlapping slots evaluated; collect at least 14 days (including a weekend) before deciding."
        )
    print(
        "Evidence guidance: migrate only if the gain holds over at least 14 days that include normal weekdays and a weekend."
    )


if __name__ == "__main__":
    main()
