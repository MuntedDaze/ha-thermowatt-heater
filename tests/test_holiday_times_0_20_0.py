"""Holiday with times: the existing holiday (Off, then the normal policy) with an exact
departure and return, and heating that starts again early enough. Simulation only."""

from datetime import date, timedelta
import importlib
import json

import pytest

from test_audit_regressions_0_9_1 import drive
from test_integration_0_9_0 import Rig, hobart
from test_overrides import HOUR, ctl, ov, ready, schedule
from test_shadow_model import m
from test_simple_policy import MIN, MON

DAY = timedelta(days=1)


def test_heating_starts_again_early_enough_and_never_later_than_midnight():
    for back, resumes in (
        (hobart(20, 18), hobart(20, 0)),
        (hobart(20, 5), hobart(20, 0)),
        (hobart(20, 4, 30), hobart(19, 23, 30)),
        (hobart(20, 0, 30), hobart(19, 19, 30)),
    ):
        assert ctl.holiday_resume(back) == resumes


def test_leaving_now_and_a_booked_departure():
    now = hobart(MON, 13)
    c = ready(now)
    assert c.plan_holiday(now, arrival=hobart(20, 18))
    assert c.holiday_active(now) and c.operating_mode(now) == "holiday"
    view = c.override_view(now)["holiday"]
    assert view["status"] == "active" and view["waiting"] is None
    assert view["return"] == hobart(20, 18).isoformat()
    assert not c.holiday_active(hobart(20, 0))  # heating again before the return
    c = ready(now)
    leave = hobart(MON + 1, 9, 30)
    assert c.plan_holiday(now, start=leave, arrival=hobart(20, 18))
    assert not c.holiday_active(leave - MIN) and c.holiday_active(leave)
    assert c.override_view(now)["holiday"]["status"] == "scheduled"


def test_each_impossible_holiday_has_its_own_answer_and_changes_nothing():
    now = hobart(MON, 13)
    for start, back, code in (
        (now - HOUR, hobart(20, 18), "holiday_departure_passed"),
        (now + HOUR, now - HOUR, "holiday_return_passed"),
        (now + 3 * DAY, now + DAY, "return_must_be_after_departure"),
        (now + DAY, now + 62 * DAY, "holiday_longer_than_60_days"),
        (None, hobart(MON, 20), "holiday_too_short"),
    ):
        c = ready(now)
        assert not c.plan_holiday(now, start=start, arrival=back)
        assert c.refusal == code and c.override_view(now)["holiday"] is None
        assert ov.message(code) == ov.MESSAGES[code]
    off = ready(now)
    off.enabled = False
    assert not off.plan_holiday(now, arrival=hobart(20, 18))
    assert off.refusal == "automatic_control_is_off"


def test_a_holiday_and_an_override_never_claim_the_same_time():
    now = hobart(MON, 13)
    c = ready(now)
    assert schedule(c, now, hobart(18, 12), hobart(18, 14), 62)
    assert not c.plan_holiday(now, arrival=hobart(20, 18))
    assert c.refusal == "holiday_overlaps_override"
    # After heating has started again, before the return, an override is fine.
    assert c.cancel_override(now, c.pending_overrides()[0]["id"])
    assert schedule(c, now, hobart(20, 12), hobart(20, 14), 62)
    assert c.plan_holiday(now, arrival=hobart(20, 18))
    running = ready(now)
    assert running.start_override(now, hours=1)
    assert not running.plan_holiday(now, arrival=hobart(20, 18))
    assert running.refusal == "holiday_overlaps_override"


def test_a_holiday_can_be_changed_shortened_and_cancelled():
    now = hobart(MON, 13, 7)
    c = ready(now)
    assert c.plan_holiday(now, arrival=hobart(20, 18))
    later = hobart(18, 10)
    kept = hobart(MON, 13, 7)
    assert c.plan_holiday(later, start=kept, arrival=hobart(22, 9))
    assert c.holiday_active(later) and c.holiday_start == now.isoformat()
    # Back today: heating should have started at midnight, so it starts now.
    assert c.plan_holiday(later, start=kept, arrival=hobart(18, 17))
    assert not c.holiday_active(later) and c.override_view(later)["holiday"] is None
    assert not c.cancel_holiday(later) and c.refusal == "holiday_mode_is_not_set"


def test_it_survives_a_restart_and_0_19_0_reads_it():
    now = hobart(MON, 13)
    c = ready(now)
    assert c.plan_holiday(now, start=hobart(17, 9, 30), arrival=hobart(20, 2))
    data = json.loads(json.dumps(c.to_dict()))
    again = ctl.Controller.from_dict(data)
    assert again.override_view(now)["holiday"] == c.override_view(now)["holiday"]
    # 0.19.0 drops the one new field and keeps the same departure and heating restart.
    old = {key: value for key, value in data.items() if key != "holiday_arrival"}
    before = ctl.Controller.from_dict(old)
    assert before.holiday_active(hobart(17, 9, 30))
    assert not before.holiday_active(hobart(19, 21))
    for damaged in ("soon", 5, None):
        broken = ctl.Controller.from_dict({**data, "holiday_arrival": damaged})
        assert broken.holiday_arrival is None and broken.holiday_return == c.holiday_return


def test_the_date_entities_keep_working_and_do_not_move_a_chosen_time():
    now = hobart(MON, 13)
    c = ready(now)
    assert c.plan_holiday(now, start=hobart(17, 9, 30), arrival=hobart(20, 2))
    assert (c.holiday_start_date(), c.holiday_return_date()) == (
        date(2026, 11, 17),
        date(2026, 11, 20),
    )
    assert c.set_holiday_date(now, "return", date(2026, 11, 22))
    assert c.holiday_start == hobart(17, 9, 30).isoformat()
    assert c.holiday_return == ctl.hobart_midnight(date(2026, 11, 22)).isoformat()
    assert c.holiday_arrival is None
    assert c.plan_holiday(now, start=hobart(17, 9, 30), arrival=hobart(20, 2))
    assert c.set_holiday_date(now, "start", date(2026, 11, 18))
    assert c.holiday_return == hobart(19, 21).isoformat()
    assert c.holiday_arrival == hobart(20, 2).isoformat()
    assert not c.set_holiday_date(now, "return", date(2026, 11, 17))  # refused, unchanged
    assert c.holiday_arrival == hobart(20, 2).isoformat()


def test_an_override_that_ends_the_holiday_clears_all_of_it():
    now = hobart(MON, 13)
    c = ready(now)
    assert c.plan_holiday(now, arrival=hobart(20, 18))
    assert c.start_override(now, hours=1, confirm=[ov.END_HOLIDAY])
    assert (c.holiday_start, c.holiday_return, c.holiday_arrival) == (None, None, None)


def test_the_card_says_when_a_holiday_cannot_switch_the_heater_off():
    now = hobart(MON, 13)
    c = ready(now)
    assert c.plan_holiday(now, arrival=hobart(20, 18))
    c.set_hold(now)
    assert c.override_view(now)["holiday"]["waiting"] == "owner_hold"


@pytest.mark.parametrize("hour,minute", [(7, 0), (17, 30), (4, 0), (12, 0)])
def test_the_tank_is_hot_on_return(tmp_path, monkeypatch, hour, minute):
    """Closed loop with the real bridge, a simulated tank and a cold start."""
    start = hobart(MON, 11)
    rig = Rig(tmp_path, monkeypatch, start, reading=48.0, mode="Manual", setpoint=45)
    rig.enable()
    back = hobart(MON + 2, hour, minute)
    rig.run(start + 40 * MIN)  # the controller has read the heater and is in charge
    assert drive(rig.executor.async_override("holiday", arrival=back, start=None))
    rig.run(start + 60 * MIN)
    assert rig.tank.mode == "Off"
    rig.tank.t = 20.0  # as after a long time away
    commands = len(rig.commands())
    rig.run(ctl.holiday_resume(back) - MIN)
    assert rig.tank.mode == "Off" and len(rig.commands()) == commands
    rig.run(back)
    assert rig.executor.controller.fault is None
    assert rig.tank.t >= 40, rig.tank.t


def test_the_actions():
    pytest.importorskip("homeassistant")
    services = importlib.import_module(f"{m.__package__}.services")
    data = services.SCHEMAS["set_holiday"]({"return": "2026-11-20 18:00"})
    assert services._request("set_holiday", data, "Australia/Hobart") == (
        "holiday",
        {"start": None, "arrival": hobart(20, 18)},
    )
    assert services._request("cancel_holiday", {}, "Australia/Hobart") == ("holiday_cancel", {})
