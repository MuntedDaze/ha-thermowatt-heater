"""Measured surplus and the solar boost (owner decision D-08, 2 December 2026).

Recorded 1 December 2026, 12:35, 12:46 and 13:47: three 10-15 min measured export episodes
(3.8-4.6 kW) were rejected as ``boost_value_below_switching_margin`` because the EMHASS forecast
priced the later part of the boost as grid heat. ``forecast_doubt`` selects what a doubting
forecast does: "veto" (default, established) or "persist" (opt-in, pending owner approval): the
measured surplus must then be sustained continuously for ``qualify_doubtful`` (30 minutes default).
Safeguards are identical in both modes and re-asserted here: sustained measured
surplus, withdrawal on sustained import, a real economic margin, finishing before
peak, and ``available = heater power - signed grid power`` (heater power is never
added to a real grid import).
"""

from dataclasses import replace

import pytest

from test_dual_storage_policy import D, NORMAL
from test_simple_policy import MIN, OFF, STORE, TARIFFS, at, fc, snap, sp

PERSIST = replace(D, forecast_doubt="persist")
DEC = 12  # December 2026 (AEDT); 1 December 2026 is a Tuesday


def local(hour, minute=0, day=1):
    return at(day, hour, minute, month=DEC)


def feed(policy, now, grid_kw, heater_kw, minutes=10):
    for i in range(minutes + 1):
        policy.add_meter(now - (minutes - i) * MIN, grid_kw, heater_kw=heater_kw)


RECORDED = [(58.0, -4.252), (58.0, -3.83), (56.0, -4.609)]  # 1 Dec 2026, rejected on value


@pytest.mark.parametrize("settings", [D, PERSIST], ids=["veto", "persist"])
@pytest.mark.parametrize("forecast_kw", [None, 4.0], ids=["no forecast", "clear forecast"])
@pytest.mark.parametrize("reading,grid", RECORDED)
def test_agreeing_or_absent_forecast_keeps_the_ten_minute_test(
    settings, forecast_kw, reading, grid
):
    now = local(12, 35)
    p = sp.SimplePolicy(settings, TARIFFS)
    feed(p, now, grid, heater_kw=0.0)  # ten minutes of measured export
    forecast = () if forecast_kw is None else fc(now, 6, forecast_kw)
    d = p.decide(snap(now, NORMAL, reading=reading, forecast=forecast))
    assert d.state == STORE and d.command == "Manual:70", d.plan.get("boost_reason")
    assert not d.plan.get("boost_forecast_doubted")
    assert d.plan["boost_cost_aud_per_kwh"] == pytest.approx(D.feed_in_rate, abs=1e-4)


@pytest.mark.parametrize("forecast_kw", [0.0, 1.5], ids=["pessimistic", "weak"])
@pytest.mark.parametrize("reading,grid", RECORDED)
def test_default_policy_still_vetoes_on_a_doubting_forecast(forecast_kw, reading, grid):
    """Established behaviour is unchanged until the owner approves D-08."""
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    assert D.forecast_doubt == "veto"
    feed(p, now, grid, heater_kw=0.0, minutes=60)  # even an hour of measured export
    d = p.decide(snap(now, NORMAL, reading=reading, forecast=fc(now, 6, forecast_kw)))
    assert d.state != STORE and not d.plan["boost_eligible"]
    assert d.plan["boost_reason"] == "boost_value_below_switching_margin"


@pytest.mark.parametrize("forecast_kw", [0.0, 1.5], ids=["pessimistic", "weak"])
@pytest.mark.parametrize("reading,grid", RECORDED)
def test_persist_mode_needs_thirty_minutes_instead_of_a_veto(forecast_kw, reading, grid):
    """Opt-in D-08: wait for 30 measured minutes, then boost."""
    now = local(12, 35)
    forecast = fc(now, 6, forecast_kw)
    p = sp.SimplePolicy(PERSIST, TARIFFS)
    feed(p, now, grid, heater_kw=0.0, minutes=10)
    d = p.decide(snap(now, NORMAL, reading=reading, forecast=forecast))
    assert d.state != STORE and not d.plan["boost_eligible"]
    assert d.plan["boost_reason"] == "forecast_doubts_sun_needs_longer_surplus"
    assert d.plan["boost_forecast_saving_aud"] < D.boost_min_saving  # the old veto
    assert d.plan["boost_expected_saving_aud"] > D.boost_min_saving  # what the sun pays now
    p = sp.SimplePolicy(PERSIST, TARIFFS)
    feed(p, now, grid, heater_kw=0.0, minutes=30)
    d = p.decide(snap(now, NORMAL, reading=reading, forecast=forecast))
    assert d.state == STORE and d.command == "Manual:70", d.plan.get("boost_reason")
    assert d.plan["boost_forecast_doubted"] is True


def test_advisory_mode_is_persist_with_the_normal_bar():
    """qualify_doubtful == qualify: the forecast is purely advisory."""
    now = local(12, 35)
    advisory = replace(D, forecast_doubt="persist", qualify_doubtful=D.qualify)
    p = sp.SimplePolicy(advisory, TARIFFS)
    feed(p, now, -4.3, heater_kw=0.0, minutes=10)
    d = p.decide(snap(now, NORMAL, reading=58.0, forecast=fc(now, 6, 0.0)))
    assert d.state == STORE and d.command == "Manual:70"


def test_forecast_doubt_settings_are_validated():
    with pytest.raises(ValueError):
        replace(D, forecast_doubt="ignore")
    with pytest.raises(ValueError):
        replace(D, qualify_doubtful=D.qualify - MIN)


def test_a_patchy_burst_never_reaches_the_thirty_minute_bar():
    """Sun on and off every 12 minutes: qualifies for 10 minutes at best, never 30."""
    now = local(12, 35)
    p = sp.SimplePolicy(PERSIST, TARIFFS)
    for i in range(41):
        minute = i - 40
        sunny = (i // 12) % 2 == 0
        p.add_meter(now + minute * MIN, -4.3 if sunny else 0.8, heater_kw=0.0)
    d = p.decide(snap(now, NORMAL, reading=58.0, forecast=fc(now, 6, 0.5)))
    assert d.state != STORE and not d.plan["boost_eligible"]


def test_thirty_minutes_of_surplus_with_a_gap_does_not_count_the_gap():
    now = local(12, 35)
    p = sp.SimplePolicy(PERSIST, TARIFFS)
    feed(p, now, -4.3, heater_kw=0.0, minutes=30)
    p.note_missing()  # a valueless report opens a gap that must not vote
    d = p.decide(snap(now, NORMAL, reading=58.0, forecast=fc(now, 6, 0.0)))
    assert d.state != STORE, "an open measurement gap never authorises the longer test either"


def test_retained_samples_cover_the_longer_test():
    p = sp.SimplePolicy(D, TARIFFS)
    now = local(12, 35)
    feed(p, now, -4.3, heater_kw=0.0, minutes=45)
    assert p.samples[0][0] <= now - 40 * MIN


def test_running_element_continues_from_62_into_70_without_stopping():
    """Measured: 3,068 W element, 583 W export => 3,651 W available before heater."""
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=-0.583, heater_kw=3.068)
    d = p.decide(snap(now, NORMAL, reading=58.0, measured_element_kw=3.068, forecast=()))
    assert d.state == STORE and d.command == "Manual:70", d.plan.get("boost_reason")
    assert p.typical_available(now) == pytest.approx(3.651, abs=1e-3)


def test_heater_power_is_never_added_to_a_real_grid_import():
    """available = heater - signed grid. Importing 1 kW with the element on is not surplus."""
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=1.0, heater_kw=3.068)  # available only 2.068 kW
    d = p.decide(snap(now, NORMAL, reading=58.0, measured_element_kw=3.068, forecast=fc(now, 6, 5)))
    assert d.state != STORE and not d.plan["boost_eligible"]
    assert d.plan["boost_reason"] == "sustained_full_solar_required"
    assert p.typical_available(now) == pytest.approx(2.068, abs=1e-3)


def test_a_forecast_still_cannot_authorise_a_boost_without_measured_surplus():
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=0.4, heater_kw=0.0)
    d = p.decide(snap(now, OFF, reading=45, forecast=fc(now, 6, 5)))
    assert d.state != STORE
    assert d.plan["boost_reason"] == "sustained_full_solar_required"


def test_a_short_surplus_burst_does_not_qualify():
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=-4.3, heater_kw=0.0, minutes=5)  # only 5 of the required 10 minutes
    d = p.decide(snap(now, NORMAL, reading=58.0, forecast=()))
    assert not d.plan["boost_eligible"]
    assert d.plan["boost_reason"] == "sustained_full_solar_required"


def test_the_economic_margin_still_rejects_a_pointless_small_boost():
    """Tank already at 68 C: 2 C of extra heat is worth less than the A$0.10 minimum."""
    now = local(12, 35)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=-4.3, heater_kw=0.0)
    d = p.decide(snap(now, NORMAL, reading=68.0, forecast=fc(now, 6, 4)))
    assert not d.plan["boost_eligible"]
    assert d.plan["boost_reason"] in {
        "boost_value_below_switching_margin",
        "inside_native_hysteresis_no_verified_heat",
        "same_as_normal_target",
    }


def test_a_boost_that_cannot_finish_before_peak_is_still_rejected():
    now = local(14, 59)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=-3.696, heater_kw=0.0)
    d = p.decide(snap(now, NORMAL, reading=54.0, forecast=fc(now, 6, 4)))
    assert d.plan["boost_reason"] == "boost_cannot_finish_before_peak"
    assert d.state != STORE


def test_withdrawal_after_sustained_import_is_unchanged():
    now = local(13, 0)
    p = sp.SimplePolicy(D, TARIFFS)
    feed(p, now, grid_kw=1.5, heater_kw=3.068, minutes=11)  # importing for 11 minutes
    d = p.decide(
        snap(
            now,
            STORE,
            reading=64.0,
            measured_element_kw=3.068,
            forecast=fc(now, 6, 5),
            optional_session_active=True,
        )
    )
    assert d.state != STORE, "sustained import must still end the solar boost"


def test_boost_withdraw_is_unchanged_by_default_and_opt_in_tolerates_longer_imports():
    """Experimental study field: only a NON-PEAK boost tolerates the longer window."""
    now = local(13, 0)
    longer = replace(D, boost_withdraw=20 * MIN)
    assert D.boost_withdraw is None  # established behaviour: the 10 minute withdrawal

    def decide(settings, import_minutes):
        p = sp.SimplePolicy(settings, TARIFFS)
        for i in range(import_minutes + 1):
            p.add_meter(now - (import_minutes - i) * MIN, 1.5, heater_kw=3.068)
        return p.decide(
            snap(
                now,
                STORE,
                reading=64.0,
                measured_element_kw=3.068,
                forecast=fc(now, 6, 5),
                optional_session_active=True,
            )
        )

    assert decide(D, 12).state != STORE, "10 minute window: 12 minutes of import withdraws"
    assert decide(longer, 12).state == STORE, "20 minute window: still within tolerance"
    assert decide(longer, 21).state != STORE, "sustained import beyond the window withdraws"


def test_boost_withdraw_cannot_be_shorter_than_the_withdrawal_window():
    with pytest.raises(ValueError):
        replace(D, boost_withdraw=D.withdraw - MIN)
