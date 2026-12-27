"""Defects closed before the final 0.20.0 release: the third review's M-3 and M-4
(controller side) and older open items. Simulation only."""

from datetime import timedelta
import importlib

import pytest
import requests

from test_audit_regressions_0_9_1 import drive, published
from test_dual_storage_policy import NORMAL
from test_integration_0_9_0 import MON, Rig, hobart
from test_overrides import HOUR, ctl, ov, ready, schedule, step
from test_shadow_model import m
from test_simple_policy import MIN, STORE

presentation = importlib.import_module(f"{m.__package__}.presentation")


def household(tmp_path, monkeypatch, start, **kw):
    rig = Rig(tmp_path, monkeypatch, start, **kw)
    use(rig, normal_storage_c="62")
    rig.enable()
    return rig


def use(rig, **options):
    rig.entry.options = {**rig.entry.options, **options}
    rig.runtime.apply_options(rig.entry.options, rig.sources)
    rig.executor.configure(rig.entry.options)


# --- M-3: a waiting override saved with too little time left ------------------------------


def waiting(now=None):
    """17:30 to 19:00, held up by Hold, looked at from 17:45 (the review's sequence)."""
    c = ready(hobart(MON, 13))
    assert schedule(c, hobart(MON, 13), hobart(MON, 13, 30), hobart(MON, 15), 62)
    c.set_hold(hobart(MON, 13, 1))
    c.tick_overrides(hobart(MON, 13, 45))
    return c, c.pending_overrides()[0]


@pytest.mark.parametrize("left,permission,saved", [
    (16, ov.PAID_GRID, False),
    (19, ov.PAID_GRID, False),
    (20, ov.PAID_GRID, True),
    (21, ov.FREE_WINDOW, False),  # it starts returning 2 minutes early
    (22, ov.FREE_WINDOW, True),
])  # fmt: skip
def test_m3_an_edit_that_could_never_start_is_refused_and_changes_nothing(left, permission, saved):
    c, record = waiting()
    now, before = hobart(MON, 13, 45), dict(record)
    done = schedule(
        c, now, hobart(MON, 13, 30), now + left * MIN, 62, permission, override_id=record["id"]
    )
    assert done is saved
    (kept,) = c.pending_overrides()  # still waiting either way, never marked missed
    if saved:
        assert ov.window(kept)[1] == now + left * MIN
    else:
        assert c.refusal == "override_too_little_time_left" and kept == before
        assert "Less than 20 minutes are left" in ov.message(c.refusal)


def test_a_schedule_the_command_spacing_would_defeat_is_refused_when_it_is_made():
    """A 30-minute window starting a minute after another command could never be sent."""
    now = hobart(MON, 13)
    c = ready(now, 45.0)
    c.commands = [(now - MIN).isoformat()]  # the next change is possible at 13:14
    assert not schedule(c, now, now + MIN, now + 31 * MIN, 62)
    assert c.refusal == "override_no_time_after_command_spacing" and not c.override_records
    assert schedule(c, now, now + MIN, now + 34 * MIN, 62)
    later = ready(now, 45.0)
    later.commands = [(now - MIN).isoformat()]
    assert schedule(later, now, now + 15 * MIN, now + 45 * MIN, 62)  # after the spacing: fine
    warm = ready(now, 62.0)
    warm.commands = [(now - MIN).isoformat()]
    assert schedule(warm, now, now + MIN, now + 31 * MIN, 62)  # nothing has to be sent


# --- M-4: a departure inside the hour that daylight saving repeats --------------------------


@pytest.mark.parametrize("utc_hour", [15, 16])  # 02:30 AEDT, then 02:30 AEST an hour later
def test_m4_a_holiday_begun_in_the_repeated_hour_keeps_its_exact_departure(utc_hour):
    left = ctl.datetime(2027, 4, 3, utc_hour, 30, 41, tzinfo=ctl.ZoneInfo("UTC"))
    c = ready(left)
    assert c.plan_holiday(left, arrival=left + timedelta(days=5))
    now = left + timedelta(days=1)
    for start in (left, left.replace(second=0)):
        assert c.plan_holiday(now, start=start, arrival=left + timedelta(days=9))
        assert c.holiday_start == left.isoformat()
    other = left + HOUR if utc_hour == 15 else left - HOUR
    assert not c.plan_holiday(now, start=other, arrival=left + timedelta(days=9))
    assert c.refusal == "holiday_departure_passed" and c.holiday_start == left.isoformat()


# --- after a restart ------------------------------------------------------------------------


@pytest.mark.parametrize(
    "remembered,now_at,wrong",
    [
        (70, 45, "Manual:70@45"),  # "continued" a solar boost that was over
        (70, "off", "Manual:70@off"),
        (62, 70, "Manual:62@70"),
    ],
)
def test_the_first_decision_after_a_restart_is_made_from_the_new_reading(
    tmp_path, monkeypatch, remembered, now_at, wrong
):
    def sun(local):
        return 5.5 if 9 <= local.hour < 17 else 0

    rig = household(
        tmp_path, monkeypatch, hobart(MON, 14, 15), reading=50.0, mode="Manual",
        setpoint=remembered, pv=sun,
    )  # fmt: skip
    rig.run(hobart(MON, 15))
    sent = len(rig.commands())
    rig.t += 180  # Home Assistant is down, and the heater is changed meanwhile
    rig.tank.apply("Off" if now_at == "off" else "Manual", 62 if now_at == "off" else now_at, 0)
    rig.tank.minute(rig.t)
    rig.executor = rig._executor()
    controller = rig.executor.controller
    assert controller.state == "observing" and controller.heater is not None
    rig.run(rig.now() + 60 * MIN)
    assert wrong not in rig.commands()[sent:], rig.commands()[sent:]
    assert controller.fault is None


def test_before_the_first_reading_nothing_is_planned_from_memory():
    now = hobart(MON, 13)
    c = ready(now, 70.0)
    c.restored(now)
    old = ctl.Observation(now=now, mode="Manual", target_c=70.0, poll_at=now - MIN)
    new = ctl.Observation(now=now + MIN, mode="Manual", target_c=45.0, poll_at=now + MIN)
    assert c.planning_state(old) is None and c.heater == STORE
    assert c.planning_state(new) == "baseline"


def test_an_off_owed_in_a_peak_is_still_tracked_while_waiting_for_the_reading(
    tmp_path, monkeypatch
):
    """Heating at 70 in a peak, then a restart: the owner is told until the Off is confirmed."""
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 8, 5), reading=40.0, mode="Off", setpoint=62,
        pv=lambda local: 4.6,
    )  # fmt: skip
    rig.run(hobart(MON, 9))
    assert rig.commands() == ["Manual:70@off"]
    rig.t += 120
    rig.executor = rig._executor()
    controller = rig.executor.controller
    rig.run(rig.now() + 3 * MIN)
    assert controller.state == "observing" and rig.commands() == ["Manual:70@off"]
    assert controller.protective_exit is not None
    assert "protective_exit_unresolved" in controller.active_alerts
    rig.run(rig.now() + 40 * MIN)
    assert (
        "off@70" in rig.commands() and "protective_exit_unresolved" not in controller.active_alerts
    )


def restart(rig, cloud=True):
    if not cloud:
        rig.bridge.session.request.side_effect = requests.ConnectionError("down")
    rig.t += 60
    rig.executor = rig.runtime.executor = rig._executor()
    return rig.executor.controller


def test_an_off_owed_from_45_is_tracked_too_when_a_peak_starts_without_the_cloud(
    tmp_path, monkeypatch
):
    """Review round 4, N-2. The accepted commit no longer told the owner."""
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 5, 45), reading=50.0, mode="Manual", setpoint=45
    )
    use(rig, peak_heating_policy="Never schedule heating during peak")
    rig.run(hobart(MON, 6, 58))
    assert rig.executor.controller.heater == "baseline" and not rig.commands()
    controller = restart(rig, cloud=False)
    rig.run(hobart(MON, 8, 15))  # by now the tank may have cooled enough to heat
    assert controller.state == "observing" and not rig.commands()  # nothing sent from memory
    assert "peak_lockout_unverified" in controller.alerts


def test_memory_of_45_never_asks_for_heat(tmp_path, monkeypatch):
    """It may only ask for a protective Off: here solar and an override both want heat."""
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 10, 30), reading=40.0, setpoint=45, pv=lambda local: 0
    )
    rig.run(hobart(MON, 11, 30))
    drive(rig.executor.async_override("start", hours=2, target_c=70, permission=ov.PAID_GRID))
    before = rig.commands()
    restart(rig, cloud=False)
    for _ in range(20):
        rig.run(rig.now() + MIN)
        assert rig.executor.last_decision.state not in ("baseline", NORMAL, STORE)
    assert rig.commands() == before


@pytest.mark.parametrize("cloud", [True, False])
def test_a_restart_in_a_confirmed_override_does_not_say_it_was_not_applied(
    tmp_path, monkeypatch, cloud
):
    """Review round 4, N-1. Without the cloud it is still said, once a reading is overdue."""
    rig = household(tmp_path, monkeypatch, hobart(MON, 12), reading=50.0, setpoint=45)
    rig.run(hobart(MON, 12, 30))
    drive(rig.executor.async_override("start", hours=3, target_c=70, permission=ov.PAID_GRID))
    rig.run(hobart(MON, 13))
    assert (rig.tank.mode, rig.tank.setpoint) == ("Manual", 70)
    controller = restart(rig, cloud)
    told = []
    for _ in range(100):
        rig.run(rig.now() + MIN)
        told.append("guest_mode_not_applied" in controller.alerts)
    assert not any(told[:15])
    assert any(told) is not cloud
    assert (controller.state == "storage_70") is cloud


def test_the_page_says_it_waits_for_a_reading_not_that_the_mode_is_foreign():
    text = presentation.WAITING_FOR_READING
    assert "new reading" in text and "does not manage" not in text


def test_alerts_about_possible_heating_are_raised_again_after_a_restart():
    now = hobart(MON, 13)
    c = ready(now)
    c.alerts = {
        "protective_exit_unresolved": "x",
        "guest_mode_not_applied": "x",
        "heater_not_restored": "x",
        "override_mode_or_target_changed_outside_controller": "x",
        "pre_peak_low_hot_water": "x",
    }
    c.restored(now)
    # Home Assistant has forgotten its notifications; ones that inform only are not repeated.
    assert set(c.alerts) == {
        "override_mode_or_target_changed_outside_controller",
        "pre_peak_low_hot_water",
    }


# --- optional boost switched off during a solar boost in a peak -------------------------------


def test_switching_boost_off_in_a_peak_carries_on_at_62_without_an_off(tmp_path, monkeypatch):
    """It dropped 70 to 62, then sent Off and, 15 minutes later, 62 again."""
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 8, 5), reading=40.0, mode="Off", setpoint=62,
        pv=lambda local: 4.6,
    )  # fmt: skip
    rig.run(hobart(MON, 9))
    assert rig.commands() == ["Manual:70@off"]
    use(rig, optional_solar_boost=False)
    rig.run(hobart(MON, 9, 40))
    assert rig.commands() == ["Manual:70@off", "Manual:62@70"]
    assert rig.executor.controller.solar_session_active


def test_that_carried_session_still_ends_when_the_sun_goes(tmp_path, monkeypatch):
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 8, 5), reading=40.0, mode="Off", setpoint=62,
        pv=lambda local: 4.6 if local.hour * 60 + local.minute < 560 else 0.3,
    )  # fmt: skip
    rig.run(hobart(MON, 9))
    use(rig, optional_solar_boost=False)
    rig.run(hobart(MON, 9, 40))  # clouds from 09:20
    assert rig.commands()[-1] == "off@62" and rig.tank.mode == "Off"


def test_a_peak_command_to_62_outside_a_solar_session_opens_none():
    now = hobart(MON, 13)
    c = ready(now, 70.0)
    assert published(step(c, now, NORMAL, 70.0, "peak_normal_solar_only"))
    step(c, now + 2 * MIN, NORMAL, 62.0, "peak_solar_continues", poll_age=5)
    assert c.heater == NORMAL and not c.solar_session_active


# --- display while automatic control is off ----------------------------------------------------


def test_a_continuing_boost_lists_no_blockers_while_control_is_off(tmp_path, monkeypatch):
    rig = household(
        tmp_path, monkeypatch, hobart(MON, 12), reading=50.0, mode="Manual", setpoint=70
    )
    executor = rig.executor
    rig.run(hobart(MON, 14))
    decision = type(executor.last_decision)
    executor.last_decision = decision(
        STORE, "weekday_solar_boost_continues", 5, None, {"boost_reason": "cooling"}
    )
    executor.controller.solar_session_active = False
    assert executor.boost_blockers() == []


def test_every_refusal_of_the_five_actions_has_a_plain_sentence():
    for code in (
        "override_not_found",
        "guest_mode_is_not_active",
        "override_too_many_scheduled",
        "override_time_invalid",
        "override_needs_a_duration_or_an_end",
        "hot_water_controller_is_not_loaded",
        "controller_state_could_not_be_saved",
    ):
        assert not ov.message(code).startswith("Not done:"), code
