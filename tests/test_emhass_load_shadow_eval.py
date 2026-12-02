"""The shadow-load evaluator: step series, gaps are never zero, walk-forward without leakage."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
import emhass_load_shadow_eval as ev  # noqa: E402

START = datetime(2026, 12, 2, 0, 0, tzinfo=timezone.utc)


def series(fn, days, step_minutes=5):
    return [
        (
            START + timedelta(minutes=i * step_minutes),
            fn(START + timedelta(minutes=i * step_minutes)),
        )
        for i in range(days * 288)
    ]


def test_slot_means_are_time_weighted_and_gaps_are_not_zero():
    data = [
        (START, 100.0),
        (START + timedelta(minutes=10), None),
        (START + timedelta(minutes=20), 300.0),
        (START + timedelta(minutes=30), 300.0),
    ]
    slots = ev.slot_means(data)
    # first slot: 10 min at 100 W, 10 min gap, 10 min at 300 W -> 20 of 30 minutes covered (67 %) -> omitted
    assert START not in slots


def test_a_fully_covered_slot_is_its_time_weighted_mean():
    data = [
        (START, 100.0),
        (START + timedelta(minutes=10), 400.0),
        (START + timedelta(minutes=30), 400.0),
    ]
    slots = ev.slot_means(data)
    assert slots[START] == pytest.approx((100 * 10 + 400 * 20) / 30)


def test_hot_water_removal_improves_predictability_when_it_is_irregular():
    def hot_water(t):  # element runs at an irregular time each day
        day = (t - START).days
        start_hour = 9 + (day * 5) % 8
        return 3000.0 if start_hour <= t.hour < start_hour + 2 else 0.0

    house = lambda t: 600.0 + hot_water(t)  # noqa: E731 - background is perfectly regular
    h = ev.slot_means(series(house, 12))
    hw = ev.slot_means(series(hot_water, 12))
    ex = ev.subtract(h, hw)
    base, without = ev.compare(h, ex)
    assert without["mae_w"] < base["mae_w"]
    assert without["mae_w"] == pytest.approx(0.0, abs=1e-6)


def test_it_reports_no_gain_when_hot_water_is_perfectly_regular():
    def hot_water(t):
        return 3000.0 if 11 <= t.hour < 13 else 0.0

    h = ev.slot_means(series(lambda t: 600.0 + hot_water(t), 10))
    base, without = ev.compare(h, ev.subtract(h, ev.slot_means(series(hot_water, 10))))
    assert base["mae_w"] == pytest.approx(0.0, abs=1e-6) and without["mae_w"] == pytest.approx(
        0.0, abs=1e-6
    )


def test_walk_forward_never_uses_the_future():
    # a step change on day 8 must not be visible to any earlier slot's forecast
    slots = {START + timedelta(days=d): (100.0 if d < 8 else 900.0) for d in range(12)}
    pairs = ev.walk_forward(slots)
    early = [(a, f) for a, f in pairs if a == 100.0]
    assert early and all(f == pytest.approx(100.0) for _, f in early)


def test_too_little_history_gives_no_score():
    assert ev.walk_forward({START: 1.0, START + timedelta(days=1): 2.0}) == []
    assert ev.score([]) is None


def test_csv_reader_treats_unavailable_as_a_gap(tmp_path):
    f = tmp_path / "h.csv"
    f.write_text(
        "entity_id,state,last_changed\nsensor.x,100,2026-12-02T00:00:00+00:00\nsensor.x,unavailable,2026-12-02T00:10:00+00:00\n"
    )
    rows = ev.read_series(f)
    assert rows[0][1] == 100.0 and rows[1][1] is None


def test_history_1_naive_walk_forward_works_without_exiting(tmp_path):
    # H-13: --history 1 mirrors EMHASS load_forecast_method: naive and must score day-over-day.
    def hot_water(t):
        day = (t - START).days
        return 3000.0 if (9 + (day * 3) % 6) <= t.hour < (11 + (day * 3) % 6) else 0.0

    h = ev.slot_means(series(lambda t: 500.0 + hot_water(t), 5))
    ex = ev.subtract(h, ev.slot_means(series(hot_water, 5)))
    base, without = ev.compare(h, ex, history_days=1)
    assert base is not None and without is not None
    assert base["slots"] > 0 and without["mae_w"] < base["mae_w"]


def test_multi_entity_csv_requires_or_uses_entity_filter(tmp_path):
    f = tmp_path / "multi.csv"
    f.write_text(
        "entity_id,state,last_changed\n"
        "sensor.a,100,2026-12-02T00:00:00+00:00\n"
        "sensor.b,900,2026-12-02T00:05:00+00:00\n"
    )
    with pytest.raises(ValueError, match="multiple entities"):
        ev.read_series(f)
    rows = ev.read_series(f, entity_id="sensor.a")
    assert len(rows) == 1 and rows[0][1] == 100.0
