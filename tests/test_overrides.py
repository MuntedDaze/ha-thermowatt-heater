"""Owner hot water overrides (docs/OVERRIDES.md): records, lifecycle, limits,
recovery and what each heating permission may do. Simulation only."""

from datetime import UTC, datetime, timedelta
import importlib
import json
from pathlib import Path
import random

import pytest
import yaml

from test_audit_regressions_0_9_1 import (
    config,
    controller_ready,
    drive,
    observation,
    published,
)
import test_integration_0_9_0 as rig_module
from test_integration_0_9_0 import Rig, hobart
from test_dual_storage_policy import D, NORMAL
from test_shadow_model import m
from test_simple_policy import BASE, MIN, MON, OFF, SAT, STORE, TARIFFS, at, snap, sp

ctl = importlib.import_module(f"{m.__package__}.controller")
ov = importlib.import_module(f"{m.__package__}.overrides")

HOUR = timedelta(hours=1)
ZONE = "Australia/Hobart"
ALL = sorted(
    f"{'off' if target == 'off' else 'Manual:' + target}@{prior}"
    for target in ("off", "45", "62", "70")
    for prior in ("off", "45", "62", "70")
    if target != prior
)


def see(now, mode="Manual", target=45.0, **changes):
    changes.setdefault("bridge_transitions", ALL)
    if "poll_age" in changes:
        changes["poll_at"] = now - timedelta(seconds=changes.pop("poll_age"))
    return observation(now, mode, target, **changes)


def ready(now, target=45.0):
    return controller_ready(now, "Manual", target)


def schedule(c, now, start, end, target=70, permission=ov.PAID_GRID, **kw):
    return c.schedule_override(
        now, start=start, end=end, target_c=target, permission=permission, **kw
    )


def step(c, now, want, target, reason="12hr_override", conf=None, **changes):
    return c.step(see(now, target=target, **changes), ctl.Want(want, reason, 2), conf or config())


# --- times ------------------------------------------------------------------------


def test_local_times_are_read_in_hobart_across_daylight_saving():
    assert ov.parse_when("2027-01-15 11:00", ZONE) == datetime(2027, 1, 15, 0, tzinfo=UTC)
    assert ov.parse_when("2027-07-15 11:00", ZONE) == datetime(2027, 7, 15, 1, tzinfo=UTC)
    assert ov.parse_when("2027-07-15T11:00:00+10:00", ZONE).hour == 1


@pytest.mark.parametrize(
    "value,code",
    [
        ("2027-10-03 02:30", "override_time_skipped_by_daylight_saving"),
        ("2027-04-04 02:30", "override_time_repeated_by_daylight_saving"),
        ("tomorrow", "override_time_invalid"),
        (None, "override_time_invalid"),
    ],
)
def test_ambiguous_or_impossible_times_are_refused(value, code):
    with pytest.raises(ov.OverrideError, match=code):
        ov.parse_when(value, ZONE)


def test_a_window_across_the_clock_change_keeps_its_real_length():
    start = ov.parse_when("2027-04-03 23:00", ZONE)
    end = ov.parse_when("2027-04-04 04:00", ZONE)
    assert end - start == 6 * HOUR  # the 02:00 hour happens twice


@pytest.mark.parametrize(
    "start,end,target,permission,code",
    [
        (1, 2, 75, ov.PAID_GRID, "override_target_unsupported"),
        (1, 2, 45, ov.PAID_GRID, "override_target_unsupported"),
        (1, 2, 62, "grid", "override_permission_invalid"),
        (-3, -1, 62, ov.PAID_GRID, "override_already_ended"),
        (1, 1.25, 62, ov.PAID_GRID, "override_shorter_than_30_minutes"),
        (1, 26, 62, ov.PAID_GRID, "override_longer_than_24_hours"),
        (1500, 1502, 62, ov.PAID_GRID, "override_more_than_60_days_ahead"),
    ],
)
def test_unsupported_requests_are_refused(start, end, target, permission, code):
    now = at(MON, 9)
    c = ready(now)
    assert not schedule(c, now, now + start * HOUR, now + end * HOUR, target, permission)
    assert c.refusal == code and not c.override_records


# --- compatibility ----------------------------------------------------------------


def test_the_existing_button_is_a_12_hour_paid_override_at_62():
    now = at(MON, 9)
    c = ready(now)
    assert c.start_guest(now)
    assert c.guest_until == (now + 12 * HOUR).isoformat() and c.guest_target_c == 62
    assert c.operating_mode(now) == "guest"
    assert c.active_override()["permission"] == ov.PAID_GRID
    assert c.start_guest(now + HOUR)  # pressing again restarts it, as before
    assert c.guest_until == (now + 13 * HOUR).isoformat()
    assert [r["status"] for r in c.override_records] == [ov.CANCELLED, ov.ACTIVE]
    assert c.cancel_guest(now + 2 * HOUR)
    assert c.guest_until is None and c.active_override() is None
    assert not c.cancel_guest(now + 2 * HOUR) and c.refusal == "guest_mode_is_not_active"


@pytest.mark.parametrize("hours", ov.DURATION_PRESETS)
def test_every_duration_preset(hours):
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=hours, target_c=70, permission=ov.PAID_GRID)
    assert c.guest_until == (now + hours * HOUR).isoformat()


# --- lifecycle --------------------------------------------------------------------


def test_scheduled_override_starts_once_heats_and_restores():
    now = at(MON, 9)
    c = ready(now)
    start, end = at(MON, 11), at(MON, 14)
    assert schedule(c, now, start, end, reason="free power")
    assert not published(step(c, now, BASE, 45.0, "baseline"))
    assert c.pending_overrides() and c.guest_until is None

    assert published(step(c, start, STORE, 45.0)) == ["Manual:70@45"]
    record = c.active_override()
    assert record["status"] == ov.ACTIVE and c.guest_until == end.isoformat()
    # Confirm; identical commands are not repeated.
    assert not published(step(c, start + 2 * MIN, STORE, 70.0, poll_age=5))
    assert not published(step(c, start + HOUR, STORE, 70.0))
    assert record["applied"]

    effects = step(c, end, BASE, 70.0, "baseline")
    assert published(effects) == ["Manual:45@70"]
    assert record["status"] == ov.COMPLETED and record["outcome"] == "ended_as_planned"
    step(c, end + 2 * MIN, BASE, 45.0, "baseline", poll_age=5)
    step(c, end + 20 * MIN, BASE, 45.0, "baseline")
    assert c.override_restore_from is None and c.guest_until is None


def test_a_free_window_returns_two_minutes_early():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14), permission=ov.FREE_WINDOW)
    c.tick_overrides(at(MON, 11))
    assert c.guest_until == at(MON, 13, 58).isoformat()


def test_an_expired_window_never_starts_after_an_outage():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14), permission=ov.FREE_WINDOW)
    restarted = ctl.Controller.from_dict(json.loads(json.dumps(c.to_dict())))
    assert not published(step(restarted, at(MON, 15), BASE, 45.0, "baseline"))
    record = restarted.override_records[0]
    assert record["status"] == ov.MISSED
    assert record["outcome"] == "home_assistant_was_not_running"
    assert restarted.guest_until is None and restarted.override_restore_from is None


def test_a_missed_start_inside_the_window_starts_for_the_remainder():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    restarted = ctl.Controller.from_dict(c.to_dict())
    restarted.tick_overrides(at(MON, 12))
    assert restarted.active_override()["end"] == at(MON, 14).isoformat()


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
def test_restart_during_and_after_an_override(permission):
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=2, target_c=70, permission=permission)
    during = ctl.Controller.from_dict(json.loads(json.dumps(c.to_dict())))
    during.tick_overrides(now + HOUR)
    assert during.active_override()["permission"] == permission
    after = ctl.Controller.from_dict(during.to_dict())
    after.tick_overrides(now + 3 * HOUR)
    assert after.active_override() is None and after.guest_until is None


def test_an_older_controller_still_ends_a_running_override():
    """Rollback: 0.18.5 knows guest_* but not override records."""
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=2, target_c=70, permission=ov.FREE_WINDOW)
    assert c.to_dict()["guest_until"] == (now + 2 * HOUR - 2 * MIN).isoformat()


def test_an_override_persisted_by_the_previous_version_still_expires():
    now = at(MON, 9)
    old = ready(now).to_dict()
    old.update(guest_started=now.isoformat(), guest_until=(now + HOUR).isoformat())
    del old["override_records"]
    c = ctl.Controller.from_dict(old)
    assert c.override_view(now)["active"]["permission"] == ov.PAID_GRID
    c.tick_overrides(now + HOUR)
    assert c.guest_until is None and c.override_restore_from == NORMAL


def test_unreadable_records_are_dropped_not_run():
    good = ov.new_record(at(MON, 9), at(MON, 11), at(MON, 12), 62, ov.PAID_GRID, scheduled=True)
    bad = [None, {}, {**good, "target_c": 90}, {**good, "start": "2027-01-01 10:00"}]
    c = ctl.Controller.from_dict({"override_records": [*bad, good]})
    assert c.override_records == [good]
    assert ctl.Controller.from_dict({"override_records": "x"}).override_records == []


# --- overlap, edit, cancel --------------------------------------------------------


def test_overlapping_overrides_are_refused_and_change_nothing():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    assert not schedule(c, now, at(MON, 13), at(MON, 15))
    assert c.refusal == "override_overlaps_another"
    assert not c.start_override(now, hours=3)
    assert c.refusal == "override_overlaps_scheduled_override"
    assert not c.start_guest(now)  # the 12 h button would run into it too
    assert len(c.override_records) == 1
    assert schedule(c, now, at(MON, 14), at(MON, 15))  # back to back is allowed
    assert c.start_override(now, hours=1)
    assert not schedule(c, now, now + 30 * MIN, now + 90 * MIN)


def test_editing_and_cancelling_a_scheduled_override():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    identity = c.pending_overrides()[0]["id"]
    assert schedule(c, now, at(MON, 12), at(MON, 13), 62, override_id=identity)
    assert [(r["id"], r["target_c"]) for r in c.pending_overrides()] == [(identity, 62)]
    assert not schedule(c, now, at(MON, 12), at(MON, 13), override_id="nope")
    assert c.cancel_override(now, identity) and not c.pending_overrides()
    assert not c.cancel_override(now, identity) and c.refusal == "override_not_found"
    assert not published(step(c, at(MON, 12), BASE, 45.0, "baseline"))


def test_cancelling_an_active_override_restores_normal_control():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=4, target_c=70)
    step(c, now, STORE, 45.0)
    step(c, now + 2 * MIN, STORE, 70.0, poll_age=5)
    assert c.cancel_override(now + HOUR)
    assert published(step(c, now + HOUR, BASE, 70.0, "baseline")) == ["Manual:45@70"]


def test_history_is_bounded():
    now = at(MON, 9)
    c = ready(now)
    for i in range(25):
        c.start_override(now + i * MIN, hours=1)
    assert len(c.override_records) == ov.HISTORY_LIMIT + 1


# --- precedence -------------------------------------------------------------------


def test_a_scheduled_start_never_releases_hold():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    c.set_hold(now)
    assert not published(step(c, at(MON, 11), STORE, 45.0))
    assert c.pending_overrides()[0]["blocked"] == "owner_hold" and c.hold
    c.resume(at(MON, 12))
    c.tick_overrides(at(MON, 12))
    assert c.active_override() is None  # first the heater is inspected again
    step(c, at(MON, 12, 10), BASE, 45.0, "baseline")
    c.tick_overrides(at(MON, 12, 11))
    assert c.active_override() is not None


def test_a_blocked_override_is_reported_missed_with_its_reason():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    c.set_enabled(False, now)
    c.tick_overrides(at(MON, 11))
    c.tick_overrides(at(MON, 14))
    record = c.override_records[0]
    assert record["status"] == ov.MISSED and record["outcome"] == "automatic_control_is_off"


def test_holiday_and_disabled_control_refuse_new_overrides():
    now = at(MON, 9)
    c = ready(now)
    assert c.set_holiday(now, at(SAT + 7, 0), at(SAT + 9, 0))
    assert not schedule(c, now, at(SAT + 7, 11), at(SAT + 7, 12))
    assert c.refusal == "override_overlaps_holiday"
    c.set_enabled(False, now)
    assert not schedule(c, now, at(MON, 11), at(MON, 12))
    assert not c.start_guest(now) and c.refusal == "automatic_control_is_off"


@pytest.mark.parametrize("holiday,hold,expected", [(True, False, OFF), (False, True, sp.HOLD)])
def test_holiday_and_hold_outrank_an_override(holiday, hold, expected):
    decision = sp.SimplePolicy(D, TARIFFS).decide(
        snap(at(MON, 12), BASE, override_12h=True, holiday=holiday, owner_override=hold)
    )
    assert decision.state == expected


# --- limits and failures ----------------------------------------------------------


def full_budget(c, now, count=20):
    c.commands = [(now - timedelta(hours=2, minutes=i)).isoformat() for i in range(count)]


def test_restoring_is_never_held_back_by_the_daily_limits():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=1, target_c=70)
    step(c, now, STORE, 45.0)
    step(c, now + 2 * MIN, STORE, 70.0, poll_age=5)
    end = now + HOUR
    full_budget(c, end)
    exhausted = config(max_requests_per_day=10)
    assert published(step(c, end, BASE, 70.0, "baseline", exhausted)) == ["Manual:45@70"]


def test_the_exemption_does_not_allow_new_heating():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=1, target_c=62)
    full_budget(c, now)
    assert not published(step(c, now, NORMAL, 45.0))
    assert "daily_essential_command_limit_reached" in c.gate_failures
    c.tick_overrides(now + HOUR)
    assert not published(step(c, now + HOUR, STORE, 45.0, "weekday_solar_boost"))


def test_a_cloud_outage_at_activation_sends_once_when_it_returns():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=4)
    assert not published(step(c, now, NORMAL, 45.0, cloud_health="backoff"))
    assert published(step(c, now + 30 * MIN, NORMAL, 45.0)) == ["Manual:62@45"]


def test_a_cloud_outage_at_expiry_alerts_and_restores_later():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=1, target_c=70)
    step(c, now, STORE, 45.0)
    step(c, now + 2 * MIN, STORE, 70.0, poll_age=5)
    end = now + HOUR
    assert not published(step(c, end, BASE, 70.0, "baseline", cloud_health="backoff"))
    late = step(c, end + 11 * MIN, BASE, 70.0, "baseline", cloud_health="backoff")
    assert any(e.key == "heater_not_restored" for e in late if e.kind == "notify")
    back = end + HOUR
    assert published(step(c, back, BASE, 70.0, "baseline")) == ["Manual:45@70"]
    done = step(c, back + 2 * MIN, BASE, 45.0, "baseline", poll_age=5)
    done += step(c, back + 3 * MIN, BASE, 45.0, "baseline")
    assert any(e.key == "heater_not_restored" for e in done if e.kind == "resolve")


def test_an_override_whose_target_is_never_confirmed_is_failed():
    now = at(MON, 9)
    c = ready(now)
    c.start_override(now, hours=1)
    step(c, now, NORMAL, 45.0, cloud_health="backoff")
    c.tick_overrides(now + HOUR)
    record = c.override_records[0]
    assert record["status"] == ov.FAILED
    assert record["outcome"] == "no_command_could_be_sent"  # not "never confirmed": none was sent


def test_the_pre_peak_reservation_does_not_end_a_restore():
    now = at(MON, 9)
    c = ready(now, 70.0)
    c.override_restore_from = STORE
    c.override_restore_since = now.isoformat()
    step(c, now, STORE, 70.0, "peak_command_reserved")
    assert c.override_restore_from == STORE
    step(c, now + MIN, STORE, 70.0, "solar_opportunity_continues")
    assert c.override_restore_from is None  # normal operation wants this state


# --- what each permission may heat ------------------------------------------------


@pytest.mark.parametrize("hour", [3, 8, 13, 18])
def test_a_grid_override_heats_at_any_time(hour):
    decision = sp.SimplePolicy(D, TARIFFS).decide(
        snap(at(MON, hour), BASE, override_12h=True, override_target_c=70)
    )
    assert decision.command == "Manual:70" and decision.reason == "12hr_override"


def test_a_finished_override_is_not_carried_on_as_a_solar_boost():
    now = at(MON, 12)
    p = sp.SimplePolicy(D, TARIFFS)
    for i in range(11):
        p.add_meter(now - (10 - i) * MIN, -0.2, heater_kw=3)  # little surplus
    carried = p.decide(snap(now, STORE, reading=64))
    assert carried.state == STORE  # an ordinary running boost continues
    restored = p.decide(snap(now, STORE, reading=64, override_restore=True))
    assert restored.state != STORE


@pytest.mark.parametrize("hour", [3, 18, 22])
def test_restore_returns_to_the_normal_state_for_the_time(hour):
    p = sp.SimplePolicy(D, TARIFFS)
    now = at(MON, hour)
    plain = p.decide(snap(now, BASE))
    restored = sp.SimplePolicy(D, TARIFFS).decide(snap(now, STORE, override_restore=True))
    assert restored.state == plain.state


# --- end to end: executor, controller, real bridge code, simulated heater ---------


@pytest.fixture
def rig(tmp_path, monkeypatch):
    return Rig(tmp_path, monkeypatch, hobart(MON, 10, 50))


@pytest.mark.parametrize("permission", [ov.FREE_WINDOW, ov.PAID_GRID])
def test_scheduled_window_is_sent_and_restored_through_the_real_bridge(rig, permission):
    rig.enable()
    drive(
        rig.executor.async_override(
            "schedule",
            start=hobart(MON, 22).astimezone(UTC),
            end=hobart(MON, 23).astimezone(UTC),
            target_c=70,
            permission=permission,
            reason="",
        )
    )
    rig.run(hobart(MON, 23, 40))
    record = rig.executor.controller.override_records[-1]
    assert record["status"] == ov.COMPLETED, record
    assert rig.tank.setpoint == 45
    assert rig.executor.controller.guest_until is None


@pytest.mark.parametrize("state", [NORMAL, STORE])
def test_the_off_after_an_override_in_a_peak_is_not_delayed_by_spacing(state):
    now = at(MON, 18)
    p = sp.SimplePolicy(D, TARIFFS)
    sent = now - 5 * MIN  # well inside the 15-minute command spacing
    decision = p.decide(snap(now, state, override_restore=True, last_command_at=sent))
    assert decision.command == "off" and decision.reason in sp.SPACING_EXEMPT_REASONS


# --- independent review findings --------------------------------------------------


def test_a_scheduled_window_is_not_started_with_too_little_time_left():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    c.tick_overrides(at(MON, 13, 45))  # Home Assistant was down until now
    record = c.override_records[-1]
    assert record["status"] == ov.MISSED and record["outcome"] == "too_little_time_left"
    assert c.guest_until is None and c.override_restore_from is None


def test_no_heating_command_is_sent_close_to_the_end_of_an_override():
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    late = now + HOUR - 15 * MIN
    assert not published(step(c, late, STORE, 45.0))
    assert "override_about_to_end" in c.gate_failures


@pytest.mark.parametrize("state", [NORMAL, STORE])
def test_an_ended_override_is_parked_at_once_before_a_peak(state):
    policy = sp.SimplePolicy(sp.PolicySettings(), TARIFFS)
    now = policy.next_peak(at(MON, 5)) - 10 * MIN
    decision = policy.decide(snap(now, state, 58.0, override_restore=True))
    assert (decision.state, decision.reason) == (OFF, "peak_lockout") and decision.command
    held = policy.decide(snap(now, state, 58.0))
    assert held.reason != "peak_lockout"  # without an ended override nothing changes


def test_replacing_a_legacy_override_keeps_its_restore_owed():
    now = at(MON, 9)
    c = ready(now)
    c.guest_started, c.guest_until = now.isoformat(), (now + 8 * HOUR).isoformat()
    c.guest_target_c = 62
    assert not schedule(c, now, now + HOUR, now + 2 * HOUR)
    assert c.refusal == "override_overlaps_another"
    assert c.start_override(now, hours=2, target_c=70, permission=ov.FREE_WINDOW)
    assert c.override_restore_from == NORMAL and c.guest_target_c == 70


def test_a_scheduled_start_in_the_past_is_refused():
    now = at(MON, 11, 30)
    c = ready(now)
    assert not schedule(c, now, at(MON, 11), at(MON, 14))
    assert c.refusal == "override_start_passed" and not c.override_records
    assert not schedule(c, now, now - 24 * HOUR, now + HOUR)
    assert c.refusal == "override_start_passed"


def test_a_record_that_cannot_be_acted_on_is_dropped_on_load():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    broken = dict(c.override_records[0])
    del broken["applied"]
    data = c.to_dict()
    data["override_records"] = [broken]
    assert ctl.Controller.from_dict(data).override_records == []


def test_an_app_change_arriving_at_the_start_time_blocks_the_scheduled_start():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    step(c, at(MON, 11), BASE, 62.0, "baseline")
    assert c.state == ctl.OWNER_OVERRIDE
    record = c.pending_overrides()[0]
    assert record["blocked"] == "owner_hold" and c.guest_until is None


def test_a_restore_is_not_reported_pending_once_the_heater_is_seen_lower():
    now = at(MON, 9)
    c = ready(now, 70.0)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    step(c, now + 30 * MIN, BASE, 45.0)  # lowered in the app
    assert c.state == ctl.OWNER_OVERRIDE
    step(c, now + 70 * MIN, BASE, 45.0)
    assert (
        c.override_restore_from is None and not c.override_view(now + 70 * MIN)["restore_pending"]
    )


def test_holiday_outranks_a_running_override_without_an_alert():
    now = at(MON, 15)
    c = ready(now)
    assert c.start_override(now, hours=24, target_c=62, permission=ov.PAID_GRID)
    c.holiday_start = (now + HOUR).isoformat()
    c.holiday_return = (now + 48 * HOUR).isoformat()
    later = now + 2 * HOUR
    assert c.operating_mode(later) == "holiday"
    step(c, later, OFF, 45.0, "holiday")
    assert "guest_mode_not_applied" not in c.active_alerts


def test_an_override_that_cannot_be_saved_is_refused(rig):
    rig.enable()

    async def fail(data):
        raise OSError("read-only")

    rig.executor.store.async_save = fail
    done = drive(
        rig.executor.async_override("start", hours=2, target_c=70, permission=ov.PAID_GRID)
    )
    controller = rig.executor.controller
    assert not done and controller.refusal == "controller_state_could_not_be_saved"
    assert controller.override_records == [] and controller.guest_until is None


@pytest.mark.parametrize("permission", [ov.FREE_WINDOW, ov.PAID_GRID])
@pytest.mark.parametrize(
    "hour,minute,length",
    [
        (0, 0, 30),
        (5, 45, 60),  # ends shortly before the morning peak
        (5, 0, 110),
        (11, 0, 180),
        (14, 30, 75),  # ends shortly before the evening peak
        (15, 0, 90),  # ends inside the evening peak
        (21, 10, 45),
    ],
)
def test_the_heater_is_never_left_at_the_boost_target_after_a_window(
    tmp_path, monkeypatch, permission, hour, minute, length
):
    """Closed loop: real executor, controller and policy against the simulated bridge."""
    start = hobart(MON, hour, minute)
    rig = Rig(tmp_path, monkeypatch, start - 10 * MIN)
    # the agreed 62 °C weekday storage (the shared rig is a 70 °C regression fixture)
    rig.entry.options["normal_storage_c"] = "62"
    settings, tariffs = rig_module.c.parse_options(rig.entry.options)
    rig.runtime = rig.runtime_module.ShadowRuntime(rig.hass, rig.sources, settings, tariffs)
    rig.runtime.boot = rig.now() - timedelta(minutes=5)
    rig.executor = rig._executor()
    rig.enable()
    drive(
        rig.executor.async_override(
            "schedule",
            start=start.astimezone(UTC),
            end=(start + length * MIN).astimezone(UTC),
            target_c=70,
            permission=permission,
            reason="",
        )
    )
    end = start + length * MIN
    rig.run(end + 5 * MIN)
    assert rig.tank.setpoint != 70 or rig.tank.mode == "Off", (
        rig.executor.controller.reason,
        rig.executor.controller.gate_failures,
    )
    rig.run(end + 90 * MIN)
    # Only a solar boost of its own, qualified after the override, may be at 70 again.
    assert (
        rig.tank.setpoint != 70
        or rig.tank.mode == "Off"
        or rig.executor.controller.solar_session_active
    )
    assert len(rig.executor.controller.commands) <= 5  # no command loop
    assert rig.executor.controller.override_restore_from is None


def test_a_confirmation_during_hold_still_counts_for_the_override():
    now = at(MON, 12)
    c = ready(now, 70.0)
    assert c.start_override(now, hours=2, target_c=70, permission=ov.PAID_GRID)
    c._note_published(STORE)  # its command went out
    c._mark_applied(STORE)  # confirmed while on Hold
    assert c.active_override()["applied"]
    c.hold = True
    c.tick_overrides(now + 2 * HOUR)
    assert c.override_restore_from == STORE


def test_an_override_that_sent_nothing_leaves_nothing_to_restore():
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.tick_overrides(now + HOUR)  # cloud down throughout: no command
    assert c.override_records[-1]["status"] == ov.FAILED
    assert c.override_restore_from is None


@pytest.mark.parametrize("mode,target", [("Eco", 45.0), ("Manual", 50.0), ("Off", 70.0)])
def test_a_mode_change_in_the_app_ends_a_pending_restore(mode, target):
    now = at(MON, 9)
    c = ready(now, 70.0)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.active_override()["applied"] = True
    c.hold = True
    later = now + 70 * MIN
    c.step(see(later, mode, target), ctl.Want(BASE, "baseline", 5), config())
    assert c.override_restore_from is None


def test_a_scheduled_start_waits_until_the_heater_is_classified():
    now = at(MON, 9)
    c = ready(now)
    assert schedule(c, now, at(MON, 11), at(MON, 14))
    c.state = ctl.OBSERVING
    c.tick_overrides(at(MON, 11))
    assert c.pending_overrides()[0]["blocked"] == "waiting_for_new_heater_status"
    c.state = ctl.BASELINE_ACTIVE
    c.tick_overrides(at(MON, 11, 5))
    assert c.active_override() is not None


def test_duplicate_records_are_cleared_and_a_damaged_restore_is_kept_on_load():
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    data = c.to_dict()
    data["override_records"] = [data["override_records"][0], dict(data["override_records"][0])]
    data["override_restore_from"], data["override_restore_since"] = STORE, None
    loaded = ctl.Controller.from_dict(data)
    assert len(loaded.override_records) == 1 and loaded.override_restore_from == STORE
    assert loaded.override_restore_since == "1970-01-01T00:00:00+00:00"


@pytest.mark.parametrize("mode", ["Unknown", None])
def test_an_unreadable_mode_does_not_end_a_pending_restore(mode):
    now = at(MON, 9)
    c = ready(now, 70.0)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.active_override()["applied"] = True
    c.tick_overrides(now + HOUR)
    assert not c._left_override_temperature(see(now + 70 * MIN, mode, 70.0))
    assert c.override_restore_from == STORE


@pytest.mark.parametrize("first,second", [(62, 70), (70, 70), (70, 62)])
def test_a_second_override_that_sends_nothing_keeps_the_restore_owed(first, second):
    now = at(MON, 9)
    c = ready(now, float(first))
    assert c.start_override(now, hours=1, target_c=first, permission=ov.PAID_GRID)
    c.active_override()["applied"] = True
    later = now + 30 * MIN
    assert c.start_override(later, hours=1, target_c=second, permission=ov.PAID_GRID)
    assert c.override_view(later)["restore_pending"]  # until the new one is confirmed
    c.tick_overrides(later + HOUR)  # cloud down throughout
    assert c.override_restore_from == (NORMAL if first == 62 else STORE)


def test_a_status_read_just_after_a_command_does_not_end_a_restore():
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.commands = [now.isoformat()]
    c.active_override()["sent"] = True
    c.state = ctl.OWNER_OVERRIDE
    c.tick_overrides(now + HOUR)
    early = see(now + 70 * MIN, "Manual", 45.0, poll_at=now + timedelta(seconds=20))
    assert not c._left_override_temperature(early)
    later = see(now + 70 * MIN, "Manual", 45.0, poll_at=now + 65 * MIN)
    assert c._left_override_temperature(later)


def test_a_normal_boost_past_an_ended_override_replaces_the_restore():
    now = at(MON, 9)
    c = ready(now, 62.0)
    c.override_restore_from, c.override_restore_since = NORMAL, now.isoformat()
    assert published(step(c, now + MIN, STORE, 62.0, "weekday_direct_solar_boost"))
    assert c.override_restore_from == NORMAL  # sent is not yet done
    step(c, now + 4 * MIN, STORE, 70.0, "weekday_direct_solar_boost")
    assert c.override_restore_from is None


def test_the_restore_itself_stays_owed_until_the_heater_is_lower():
    now = at(MON, 9)
    c = ready(now, 70.0)
    c.override_restore_from, c.override_restore_since = STORE, now.isoformat()
    assert published(step(c, now + MIN, NORMAL, 70.0, "weekday_storage"))
    assert c.override_restore_from == STORE


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
def test_a_command_that_was_never_confirmed_is_still_restored(permission):
    now = at(MON, 10)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=permission)
    assert published(step(c, now + MIN, STORE, 45.0))
    c.intent, c.state, c.heater = None, ctl.FAULT_LOCKED, None  # confirmation failed
    c.commands = []  # and the command has since aged out of the daily window
    c.tick_overrides(now + HOUR)
    assert c.override_restore_from == STORE


@pytest.mark.parametrize("second_applied", [False, True])
def test_when_a_later_override_ends_the_restore_is_owed_from(second_applied):
    now = at(MON, 9)
    c = ready(now, 62.0)
    assert c.start_override(now, hours=1, target_c=62, permission=ov.PAID_GRID)
    c.active_override()["applied"] = True
    later = now + 30 * MIN
    assert c.start_override(later, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.active_override()["applied"] = second_applied
    c.tick_overrides(later + HOUR)
    # one that never touched the heater leaves the earlier debt as it was
    owed_from = later + HOUR if second_applied else later
    assert c.override_restore_since == owed_from.astimezone(UTC).isoformat()


def _random_override_run(seed):
    """One random ordering of overrides, command outcomes and normal boosts.
    Returns a failure description, or None."""
    temps = {BASE: 45.0, NORMAL: 62.0, STORE: 70.0}
    states = {62: NORMAL, 70: STORE}
    rng = random.Random(seed)
    now = at(MON, 9)
    c = ready(now)
    heater, by_override, log = BASE, False, []

    def evaluate(want, reason, outcome):
        nonlocal heater, by_override
        effects = c.step(see(now, target=temps[heater]), ctl.Want(want, reason, 2), config())
        if not published(effects):
            # normal operation choosing to keep the heater where it is takes it over
            if reason == "boost" and want == heater and c.state != ctl.FAULT_LOCKED:
                by_override = False
            return
        target, ours = c.intent["target"], c.intent["reason"] == "12hr_override"
        log.append((now.strftime("%d %H:%M"), target, c.intent["reason"], outcome))
        took = outcome == "confirm" or (outcome == "lost" and rng.random() < 0.5)
        if took:
            heater = target
            by_override = ours and heater != BASE
        if outcome == "deferred":
            c.intent, c.state = None, ctl.CHANGE_REQUESTED
        elif outcome == "lost":
            c.intent, c.state, c.heater, c.fault = None, ctl.FAULT_LOCKED, None, "lost"

    for _ in range(rng.randint(3, 14)):
        now += rng.choice((1, 16, 20, 45, 90)) * MIN
        c.tick_overrides(now)
        action = rng.random()
        if action < 0.25:
            c.start_override(
                now,
                hours=1,
                target_c=rng.choice((62, 70)),
                permission=rng.choice(ov.PERMISSIONS),
            )
            log.append((now.strftime("%d %H:%M"), "start", dict(c.active_override() or {})))
        elif action < 0.35 and c.active_override():
            assert c.cancel_override(now, c.active_override()["id"])
            log.append((now.strftime("%d %H:%M"), "cancel"))
        if c.state == ctl.FAULT_LOCKED:
            if rng.random() < 0.6:
                c.fault = None
                c.state, c.inspect_after = ctl.OBSERVING, now.isoformat()
                now += 3 * MIN
            else:
                continue
        c.tick_overrides(now)  # as the real loop does, before deciding what it wants
        record = c.active_override()
        if record:
            want, reason = states[record["target_c"]], "12hr_override"
        elif rng.random() < 0.2:
            want, reason = rng.choice((NORMAL, STORE)), "boost"
        else:
            want, reason = BASE, "baseline"
        c.commands = []
        evaluate(want, reason, rng.choice(("confirm", "confirm", "deferred", "lost")))
        if c.intent:
            now += 3 * MIN
            c.step(see(now, target=temps[heater]), ctl.Want(want, reason, 2), config())
        if record and heater == states[record["target_c"]] == c.heater:
            by_override = True  # it is holding the heater there

    now += MIN
    if c.active_override():
        assert c.cancel_override(now, c.active_override()["id"])
    c.tick_overrides(now)
    owed = by_override and heater != BASE
    for _ in range(4):
        now += 20 * MIN
        if c.state == ctl.FAULT_LOCKED:
            c.fault = None
            c.state, c.inspect_after = ctl.OBSERVING, now.isoformat()
            now += 3 * MIN
        c.commands = [(now - 16 * MIN).isoformat()] * 30  # daily limits used up
        evaluate(BASE, "baseline", "confirm")
        if c.intent:
            now += 3 * MIN
            c.step(see(now, target=temps[heater]), ctl.Want(BASE, "baseline", 2), config())
    if heater == BASE and c.state != ctl.FAULT_LOCKED:
        assert c.override_restore_from is None, (seed, "a finished restore stayed owed", log)
    stale = not by_override and heater != BASE and c.override_restore_from is not None
    if stale and c.state != ctl.FAULT_LOCKED:
        return seed, heater, "stale", c.reason, c.gate_failures, log
    if owed and heater != BASE:
        return seed, heater, c.state, c.reason, c.gate_failures, log
    return None


def test_the_heater_can_always_be_brought_down_after_overrides():
    """Overrides started, replaced, cancelled and expired, with commands
    confirmed, deferred or lost. Whenever an override is what left the heater
    raised, the daily limits must not stop it being lowered."""
    failures = [f for f in map(_random_override_run, range(4000)) if f]
    assert not failures, (len(failures), min(failures, key=lambda f: len(f[-1])))


def test_the_policy_does_not_plan_a_confirming_normal_raise_as_a_restore():
    now = at(MON, 9)
    c = ready(now, 62.0)
    c.override_restore_from, c.override_restore_since = NORMAL, now.isoformat()
    assert c.restore_for_policy()
    assert published(step(c, now + MIN, STORE, 62.0, "weekday_direct_solar_boost"))
    assert c.state == ctl.CONFIRMING and not c.restore_for_policy()
    assert c.override_restore_from == NORMAL  # still owed until confirmed


def test_an_override_that_sends_nothing_does_not_disturb_a_confirming_raise():
    """Review ES2: cancelling it must not move the time an earlier restore is
    owed from past a normal raise that is still being confirmed."""
    now = at(MON, 9)
    c = ready(now, 62.0)
    c.override_restore_from, c.override_restore_since = NORMAL, now.isoformat()
    assert published(step(c, now + MIN, STORE, 62.0, "weekday_direct_solar_boost"))
    assert c.start_override(now + 2 * MIN, hours=1, target_c=62, permission=ov.PAID_GRID)
    assert c.cancel_override(now + 3 * MIN)
    assert c.override_restore_since == now.isoformat()
    assert not c.restore_for_policy()


def test_an_overrides_own_command_never_replaces_an_owed_restore():
    """Cancelled in the same instant its command went out, then confirmed."""
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=2, target_c=70, permission=ov.PAID_GRID)
    assert published(step(c, now + MIN, STORE, 45.0))
    assert c.cancel_override(now + MIN)
    step(c, now + 4 * MIN, BASE, 70.0, "baseline")
    assert c.heater == STORE and c.override_restore_from == STORE


def test_the_removed_solar_only_permission_cannot_be_used():
    now = at(MON, 9)
    c = ready(now)
    assert not c.start_override(now, hours=1, target_c=70, permission="solar_only")
    assert c.refusal == "override_permission_invalid"
    assert not schedule(c, now, at(MON, 11), at(MON, 14), permission="solar_only")
    assert c.refusal == "override_permission_invalid" and not c.override_records
    stored = ready(now).to_dict()
    good = ov.new_record(now, now, now + HOUR, 70, ov.PAID_GRID, scheduled=False)
    stored["override_records"] = [{**good, "permission": "solar_only", "status": ov.ACTIVE}]
    assert ctl.Controller.from_dict(stored).override_records == []


def test_the_actions_refuse_the_removed_permission():
    pytest.importorskip("homeassistant")  # the real Home Assistant smoke test covers this too
    services = importlib.import_module(f"{m.__package__}.services")
    for name in ("start_override", "schedule_override"):
        with pytest.raises(Exception, match="permission"):
            services.SCHEMAS[name](
                {
                    "target_temperature": "70",
                    "permission": "solar_only",
                    "duration_hours": 1,
                    "start": "2027-01-15 11:00",
                }
            )


def test_a_switched_off_controller_still_reports_an_owed_restore():
    now = at(MON, 9)
    c = ready(now, 70.0)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    c.active_override()["applied"] = True
    c.set_enabled(False, now + 5 * MIN)
    for minutes in (65, 80):
        step(c, now + minutes * MIN, BASE, 70.0, "baseline")
    assert c.override_restore_from == STORE
    assert "heater_not_restored" in c.active_alerts
    step(c, now + 90 * MIN, BASE, 45.0, "baseline")  # lowered in the app
    assert c.override_restore_from is None and not c.active_alerts


def test_a_read_taken_before_the_command_arrived_does_not_end_a_restore():
    """Review B1: cancel while confirming; the bridge's own pre-command read,
    newer than the cancel, still shows the old temperature."""
    now = at(MON, 9)
    c = ready(now)
    assert c.start_override(now, hours=1, target_c=70, permission=ov.PAID_GRID)
    assert published(step(c, now, STORE, 45.0))
    assert c.cancel_override(now + timedelta(seconds=10))
    c.intent, c.state, c.heater = None, ctl.FAULT_LOCKED, None  # answer lost
    stale = see(now + 7 * MIN, "Manual", 45.0, poll_at=now + timedelta(seconds=20))
    c.step(stale, ctl.Want(BASE, "baseline", 5), config())
    assert c.override_restore_from == STORE
    later = see(now + 20 * MIN, "Manual", 45.0, poll_at=now + 15 * MIN)
    c.step(later, ctl.Want(BASE, "baseline", 5), config())
    assert c.override_restore_from is None


def test_a_command_the_bridge_deferred_does_not_end_a_restore():
    """Review S1: the want of that evaluation assumed the deferred command."""
    now = at(MON, 9)
    c = ready(now, 62.0)
    c.override_restore_from, c.override_restore_since = NORMAL, now.isoformat()
    assert published(step(c, now + MIN, STORE, 62.0, "weekday_direct_solar_boost"))
    refused = {
        "result": "refused_cloud_backoff",
        "payload": "Manual:70@62",
        "at": (now + 2 * MIN).isoformat(),
    }
    step(c, now + 2 * MIN, NORMAL, 62.0, "weekday_solar_boost_withdrawn", last_command=refused)
    assert c.intent is None and c.override_restore_from == NORMAL


def test_after_a_restart_only_a_new_reading_can_end_a_restore():
    """Review S2."""
    now = at(MON, 9)
    c = ready(now, 70.0)
    c.override_restore_from, c.override_restore_since = STORE, now.isoformat()
    data = c.to_dict()
    data["override_restore_since"] = "damaged"
    loaded = ctl.Controller.from_dict(data)
    loaded.restored(now + 60 * MIN)
    old = see(now + 61 * MIN, "Manual", 45.0, poll_at=now - 60 * MIN)
    loaded.step(old, ctl.Want(BASE, "baseline", 5), config())
    assert loaded.override_restore_from == STORE


def test_the_action_forms_offer_exactly_what_is_accepted():
    """Review B2."""
    path = Path(ctl.__file__).with_name("services.yaml")
    forms = yaml.safe_load(path.read_text(encoding="utf-8"))
    for name in ("start_override", "schedule_override"):
        fields = forms[name]["fields"]
        assert fields["permission"]["selector"]["select"]["options"] == list(ov.PERMISSIONS)
        targets = fields["target_temperature"]["selector"]["select"]["options"]
        assert targets == [str(target) for target in ov.TARGETS]
