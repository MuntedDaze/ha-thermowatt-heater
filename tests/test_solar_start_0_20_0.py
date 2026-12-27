"""A solar boost starts at 3.0 kW (owner, 27 Dec 2026; 3.3 kW before). What ends one is
unchanged: sustained import, lost readings and the peak rules. Simulation only."""

import pytest

from test_dual_storage_policy import NORMAL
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
