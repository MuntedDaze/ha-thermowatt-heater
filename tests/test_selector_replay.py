"""The selector replay tool: clock steps, short gaps, recovery hysteresis and damped recovery."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
import selector_replay as sr  # noqa: E402

START = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)


def reports(minutes, step=20, skip=(), clock_step=None):
    """Successful inverter reports every ``step`` s. ``skip`` are (start_min, end_min) gaps with no reports.

    ``clock_step`` = (at_min, seconds): the device clock jumps by that many seconds from that minute on."""
    out = []
    for i in range(0, minutes * 60, step):
        t = START + timedelta(seconds=i)
        if any(a * 60 <= i < b * 60 for a, b in skip):
            continue
        offset = clock_step[1] if clock_step and i >= clock_step[0] * 60 else 0
        out.append((t, t + timedelta(seconds=offset)))
    return out


def run(rep, minutes, **rule):
    return sr.replay(rep, START + timedelta(seconds=60), START + timedelta(minutes=minutes), **rule)


def stretches(selected):
    return sr.summarise(selected, START)["fallback_stretches"]


def test_healthy_inverter_never_falls_back():
    rep = reports(60)
    for rule in sr.RULES.values():
        assert "hk1000" not in run(rep, 59, **rule)


def test_a_device_clock_step_back_triggers_fallback_only_under_the_clock_rule():
    rep = reports(
        90, clock_step=(30, -400)
    )  # 400 s behind from minute 30, data still arriving every 20 s
    assert "hk1000" in run(rep, 89, clock=True, limit=60)
    assert "hk1000" not in run(rep, 89, clock=False, limit=60), (
        "fresh receipts are still fresh data"
    )


def test_recovery_needs_three_distinct_increasing_reports():
    rep = reports(40, skip=[(10, 11)])  # a one minute outage
    selected = run(rep, 39, clock=False, limit=60)
    begin = selected.index("hk1000")
    end = begin + selected[begin:].index("inverter")
    assert (end - begin) * 5 >= 55, "the inverter returns only after three further distinct reports"


def test_a_clock_moving_backwards_restarts_recovery():
    rep = reports(40, skip=[(10, 11)], clock_step=(11, -300))
    selected = run(rep, 39, clock=False, limit=60)
    assert "hk1000" in selected and selected[-1] == "inverter"


def test_repeated_short_outages_flap_without_damping_and_consolidate_with_it():
    gaps = [(10 + 4 * k, 10 + 4 * k + 1) for k in range(6)]  # a one minute gap every four minutes
    rep = reports(60, skip=gaps)
    plain = run(rep, 59, clock=False, limit=60)
    damped = run(rep, 59, clock=False, limit=60, damp=300)
    assert stretches(plain) == 6
    assert stretches(damped) < stretches(plain)
    assert (
        sr.summarise(damped, START)["fallback_hours"] > sr.summarise(plain, START)["fallback_hours"]
    )


def test_damping_does_not_slow_the_first_recovery():
    rep = reports(40, skip=[(10, 11)])
    plain = run(rep, 39, clock=False, limit=60)
    damped = run(rep, 39, clock=False, limit=60, damp=300)
    assert plain == damped, "a single isolated outage recovers exactly as before"


def test_meter_gate_blocks_the_inverter_even_while_the_timestamp_still_updates():
    rep = reports(30)
    selected = run(
        rep,
        29,
        clock=False,
        limit=60,
        gate=lambda at: not START + timedelta(minutes=10) <= at < START + timedelta(minutes=20),
    )
    assert "hk1000" in selected[: 12 * 12]


def test_csv_loader_and_summary(tmp_path):
    path = tmp_path / "h.csv"
    lines = ["entity_id,state,last_changed"]
    for r, device in reports(5):
        lines.append(f"sensor.goodwe_inverter_timestamp,{device.isoformat()},{r.isoformat()}")
    path.write_text("\n".join(lines))
    series = sr.load(path)
    rep = sr.reports(series)
    assert len(rep) == 15
    summary = sr.summarise(run(rep, 4, clock=True, limit=60), START)
    assert summary["fallback_stretches"] == 0
    with pytest.raises(StopIteration):
        next(iter([]))
