"""Override times that have passed, waiting overrides and what a start now may end.
Simulation only."""

from datetime import timedelta
import importlib
import json

import pytest

from test_audit_regressions_0_9_1 import published
from test_dual_storage_policy import NORMAL
from test_overrides import HOUR, ctl, ov, ready, schedule, step
from test_shadow_model import m
from test_simple_policy import MIN, MON, at

SEC = timedelta(seconds=1)


def test_a_start_inside_the_current_minute_starts_and_keeps_its_window():
    """17:30 to 18:00 chosen at 17:30:20 was refused as shorter than 30 minutes."""
    now = at(MON, 13) + 20 * SEC
    c = ready(now, 62.0)
    assert schedule(c, now, at(MON, 13), at(MON, 13, 30), 62)
    record = c.active_override()
    assert ov.window(record) == (at(MON, 13), at(MON, 13, 30))


@pytest.mark.parametrize("minutes", [1, 2, 4, 6, 60])
def test_a_passed_start_is_refused_not_moved(minutes):
    now = at(MON, 13)
    c = ready(now)
    assert not schedule(c, now, now - minutes * MIN, now + 2 * HOUR, 62)
    assert c.refusal == "override_start_passed" and not c.override_records
    assert "keep the finish time" in ov.message(c.refusal)


def test_expired_reversed_and_short_windows_each_have_their_own_answer():
    now = at(MON, 13)
    for start, end, code in (
        (now - 2 * HOUR, now - HOUR, "override_already_ended"),
        (now + 2 * HOUR, now + HOUR, "override_end_not_after_start"),
        (now + HOUR, now + HOUR + 29 * MIN, "override_shorter_than_30_minutes"),
    ):
        c = ready(now)
        assert not schedule(c, now, start, end, 62) and c.refusal == code
        assert ov.message(code) == ov.MESSAGES[code]


def test_starting_now_keeps_the_chosen_finish_down_to_20_minutes():
    now = at(MON, 13)
    for left, permission, done in (
        (120, ov.PAID_GRID, True),
        (20, ov.PAID_GRID, True),
        (19, ov.PAID_GRID, False),
        (22, ov.FREE_WINDOW, True),  # it starts returning 2 minutes early
        (21, ov.FREE_WINDOW, False),
    ):
        c = ready(now)
        assert (
            c.start_override(now, end=now + left * MIN, target_c=62, permission=permission) is done
        )
        if done:
            assert ov.window(c.active_override())[1] == now + left * MIN
        else:
            assert c.refusal == "override_too_little_time_left" and not c.override_records


def test_command_spacing_that_leaves_no_time_is_explained_before_starting():
    now = at(MON, 13)
    c = ready(now, 45.0)
    c.commands = [(now - 2 * MIN).isoformat()]  # the next change is possible in 13 minutes
    assert not c.start_override(now, end=now + 30 * MIN)
    assert c.refusal == "override_no_time_after_command_spacing" and not c.override_records
    assert c.start_override(now, end=now + 33 * MIN)
    # Already at the target: nothing has to be sent, so spacing is no obstacle.
    warm = ready(now, 62.0)
    warm.commands = [(now - 2 * MIN).isoformat()]
    assert warm.start_override(now, end=now + 30 * MIN)


def test_an_override_due_at_its_target_becomes_active_without_a_command():
    now = at(MON, 13)
    c = ready(now, 62.0)
    assert schedule(c, now, now + 10 * MIN, now + 40 * MIN, 62)
    sent = []
    for minute in range(50):
        when = now + minute * MIN
        reason = "12hr_override" if c.active_override() else "normal_storage"
        sent += published(step(c, when, NORMAL, 62.0, reason))
        view = c.override_view(when)
        if 11 <= minute < 40:
            assert view["status"] == "active" and view["active"]["applied"]
            assert view["active"]["waiting"] is None
    assert sent == []
    assert c.override_records[0]["outcome"] == "ended_as_planned"


def test_a_waiting_override_can_be_edited_and_started_in_its_own_place():
    now = at(MON, 13)
    c = ready(now)
    start, end = at(MON, 13, 30), at(MON, 15)
    assert schedule(c, now, start, end, 62)
    c.set_hold(now + MIN)
    due = at(MON, 13, 40)
    c.tick_overrides(due)
    record = c.pending_overrides()[0]
    assert record["blocked"] == "owner_hold"
    # Editing keeps the start it is waiting on; any other passed start is refused.
    assert schedule(c, due, start, at(MON, 16), 62, override_id=record["id"], reason="longer")
    assert c.pending_overrides()[0]["reason"] == "longer"
    assert not schedule(c, due, start + MIN, at(MON, 16), 62, override_id=record["id"])
    assert c.refusal == "override_start_passed"
    # Starting now used to be refused as overlapping itself.
    before = json.dumps(c.to_dict(), sort_keys=True, default=str)
    assert not c.start_override(due, end=at(MON, 16), override_id=record["id"], confirm=[])
    assert c.refusal == "override_confirm_release_hold" and c.hold
    c.refusal = json.loads(before).get("refusal")
    assert json.dumps(c.to_dict(), sort_keys=True, default=str) == before
    assert c.start_override(
        due, end=at(MON, 16), override_id=record["id"], confirm=["release_hold"]
    )
    assert not c.hold and not c.pending_overrides()
    assert ov.window(c.active_override()) == (due, at(MON, 16))
    assert not c.start_override(due, end=at(MON, 16), override_id="gone", confirm=ov.CONFIRMATIONS)
    assert c.refusal == "override_not_pending"


def test_each_thing_a_start_now_ends_needs_its_own_yes():
    now = at(MON, 13)

    def held(c):
        c.set_hold(now)

    def changed(c):
        c.state, c.reason = ctl.OWNER_OVERRIDE, "mode_or_target_changed_outside_controller"

    def running(c):
        assert c.start_override(now, hours=2)

    def away(c):
        assert c.set_holiday(now, now, now + timedelta(days=3))

    for prepare, code in (
        (held, ov.RELEASE_HOLD),
        (changed, ov.RELEASE_APP_CHANGE),
        (running, ov.REPLACE_ACTIVE),
        (away, ov.END_HOLIDAY),
    ):
        c = ready(now)
        prepare(c)
        assert c.override_view(now)["start_would_end"] == [code]
        others = [item for item in ov.CONFIRMATIONS if item != code]
        active = c.active_override()
        assert not c.start_override(now, hours=1, confirm=others)
        assert c.refusal == f"override_confirm_{code}"
        assert c.active_override() is active  # nothing changed
        assert c.start_override(now, hours=1, confirm=[code])
        assert c.active_override() is not active and not c.hold
        assert not c.holiday_active(now) and c.holiday_return is None


def test_the_12_hour_button_still_releases_hold_but_never_a_holiday():
    now = at(MON, 13)
    c = ready(now)
    c.set_hold(now)
    assert c.start_guest(now) and not c.hold
    c = ready(now)
    assert c.set_holiday(now, now, now + timedelta(days=3))
    assert not c.start_guest(now) and c.refusal == "cancel_holiday_mode_first"
    assert c.holiday_active(now)


def test_the_card_is_told_why_the_heater_does_not_have_the_target_yet():
    now = at(MON, 13)

    def waiting(c, when):
        return c.override_view(when)["active"]["waiting"]

    c = ready(now)
    c.commands = [(now - 5 * MIN).isoformat()]
    assert c.start_override(now, hours=1)
    assert waiting(c, now) == {
        "reason": "command_spacing",
        "until": (now + 10 * MIN).isoformat(),
    }
    assert c.override_view(now)["next_command_at"] == (now + 10 * MIN).isoformat()
    assert published(step(c, now + 10 * MIN, NORMAL, 45.0))
    assert waiting(c, now + 11 * MIN)["reason"] == "confirming"
    # Due one minute after another command, a 30-minute window can never be sent.
    c = ready(now)
    assert schedule(c, now, now + 5 * MIN, now + 35 * MIN, 62)
    c.commands = [(now + 4 * MIN).isoformat()]
    c.tick_overrides(now + 5 * MIN)
    assert waiting(c, now + 5 * MIN)["reason"] == "no_time_after_command_spacing"
    assert waiting(c, now + 16 * MIN)["reason"] == "too_little_time_left"
    c.tick_overrides(now + 35 * MIN)
    assert c.override_records[0]["outcome"] == "no_command_could_be_sent"
    assert c.override_restore_from is None
    # Hold pressed while it runs.
    c = ready(now)
    assert c.start_override(now, hours=1)
    c.set_hold(now)
    assert waiting(c, now)["reason"] == "owner_hold"


def test_what_the_card_is_told_is_worked_out_and_never_stored():
    now = at(MON, 13)
    c = ready(now)
    assert schedule(c, now, now + HOUR, now + 3 * HOUR, 62)
    data = json.loads(json.dumps(c.to_dict()))
    assert not {"start_would_end", "next_command_at", "waiting"} & set(data)
    again = ctl.Controller.from_dict(data)
    again.tick_overrides(now + 2 * HOUR)
    assert ov.window(again.active_override()) == (now + HOUR, now + 3 * HOUR)


def test_the_actions_pass_the_confirmation_and_the_replaced_id():
    pytest.importorskip("homeassistant")
    services = importlib.import_module(f"{m.__package__}.services")
    data = services.SCHEMAS["start_override"](
        {
            "target_temperature": "62",
            "permission": "paid_grid",
            "end": "2027-01-15 14:00",
            "override_id": "a1",
            "confirm": ["end_holiday"],
        }
    )
    action, request = services._request("start_override", data, "Australia/Hobart")
    assert action == "start" and request["confirm"] == ["end_holiday"]
    assert request["override_id"] == "a1"
