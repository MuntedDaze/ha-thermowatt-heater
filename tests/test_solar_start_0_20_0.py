"""A solar boost starts at 3.0 kW (owner, 27 Dec 2026; 3.3 kW before). What ends one is
unchanged: sustained import, lost readings and the peak rules. Simulation only."""

import pytest

from test_dual_storage_policy import NORMAL
from test_integration_0_9_0 import Rig, hobart
from test_simple_policy import MIN, MON, OFF, S, SAT, STORE, TARIFFS, at, feed, snap, sp

PEAK, OFF_PEAK, WEEKEND = at(MON, 9), at(MON, 12), at(SAT, 12)


@pytest.mark.parametrize("start", [PEAK, OFF_PEAK, WEEKEND])
def test_ten_whole_minutes_at_3_kw_qualify_and_2_99_never_does(start):
    p = sp.SimplePolicy(S, TARIFFS)
    now = feed(p, start, 10, -3.0)  # reports at minutes 0 to 9
    assert not p.surplus_qualified(now)
    assert p.surplus_qualified(feed(p, now + MIN, 1, -3.0))
    q = sp.SimplePolicy(S, TARIFFS)
    assert not q.surplus_qualified(feed(q, start, 40, -2.99))


@pytest.mark.parametrize("dip", [-2.9, 0.0, 1.5])
def test_one_report_below_the_threshold_still_restarts_the_ten_minutes(dip):
    p = sp.SimplePolicy(S, TARIFFS)
    now = feed(p, PEAK, 15, lambda i: dip if i == 10 else -3.4)
    assert not p.surplus_qualified(now)


def test_a_boost_that_just_covers_the_element_carries_on_with_a_small_import():
    """3.0 kW of surplus against an element that really draws 3.06 kW."""
    p = sp.SimplePolicy(S, TARIFFS)
    now = feed(p, PEAK, 11, -3.0)
    assert p.decide(snap(now, OFF, reading=50)).command == "Manual:70"
    now = feed(p, now + MIN, 30, 0.06, element=True)
    assert p.decide(snap(now, STORE, reading=55)).state == STORE


@pytest.mark.parametrize("start", [PEAK, OFF_PEAK])
def test_sustained_import_ends_the_boost_exactly_as_before(start):
    """The end of a boost must not depend on the start threshold."""
    outcomes = []
    for threshold in (3.0, 3.3):
        p = sp.SimplePolicy(sp.replace(S, normal_c=62, peak_start_kw=threshold), TARIFFS)
        now = feed(p, start, 11, -3.4)
        states = []
        for _ in range(16):
            now = feed(p, now + MIN, 1, 0.25, element=True)
            active = snap(now, STORE, reading=55, optional_session_active=True)
            states.append(p.decide(active).state)
        outcomes.append(states)
    assert outcomes[0] == outcomes[1]
    assert outcomes[0][0] == STORE and outcomes[0][-1] in (OFF, NORMAL, "baseline")


def test_a_lost_meter_in_a_peak_still_switches_off():
    p = sp.SimplePolicy(S, TARIFFS)
    now = feed(p, PEAK, 11, -3.0)
    later = now + 5 * MIN  # no reports since
    assert p.decide(snap(later, STORE, reading=55)).state == OFF


def test_a_late_boost_into_the_evening_peak_is_switched_off_as_the_sun_fades(tmp_path, monkeypatch):
    """The visible effect of 3.0 kW: it may start just before a peak on fading sun. The peak
    rule still ends it after 10 minutes of import above 0.2 kW. Real bridge, simulated heater."""
    rig = Rig(tmp_path, monkeypatch, hobart(MON, 15, 30), reading=58.0, mode="Manual", setpoint=62)
    rig.entry.options["normal_storage_c"] = "62"
    rig.runtime.apply_options(rig.entry.options, rig.sources)
    rig.executor.configure(rig.entry.options)
    rig.enable()
    imports, boosted = [], []
    for minute in range(150):
        rig.run(rig.now() + MIN)
        local = hobart(MON, 15, 31) + minute * MIN
        on = rig.tank.mode == "Manual" and rig.tank.setpoint == 70
        if on:
            boosted.append(local)
        if local >= hobart(MON, 17) and rig.tank.element:
            imports.append(max(0.0, 3.0 - rig.runtime.values["measured_surplus_kw"]))
    assert boosted, "3.0 kW was reached, so a boost was expected"
    assert rig.tank.mode == "Off"
    assert boosted[-1] < hobart(MON, 17, 45)
    assert max(imports) < 0.5 and sum(imports) / 60 < 0.1  # kW, kWh from the grid in the peak
    assert rig.executor.controller.fault is None
