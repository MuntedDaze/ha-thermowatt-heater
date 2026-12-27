"""Returning the heater to normal after an override, under failure. Closed loop:
the real executor, controller and policy against the real bridge code and a
simulated heater and cloud. Simulation only.

Throughout every run: while the heater is still at an override's temperature
after that override ended, either normal operation itself wants that temperature
or the controller still records that a restore is owed, and says so.
"""

from datetime import UTC, timedelta
import sys

import pytest
import requests

from conftest import response
from test_audit_regressions_0_9_1 import drive
import test_integration_0_9_0 as rig_module
from test_integration_0_9_0 import Rig, hobart
from test_overrides import ctl, ov
from test_dual_storage_policy import NORMAL
from test_simple_policy import MIN, MON, STORE

STATE_OF = {62: NORMAL, 70: STORE}
ENDED = (ov.COMPLETED, ov.CANCELLED, ov.FAILED)


def no_sun(loc):
    return 0.0


def bright(loc):
    return 6.0 if 8 <= loc.hour < 17 else 0.0


class House:
    """A rig with the agreed 62 °C storage, checked after every minute."""

    def __init__(self, tmp_path, monkeypatch, start, pv=no_sun, reading=46.0):
        tmp_path.mkdir(exist_ok=True)
        rig = Rig(tmp_path, monkeypatch, start, reading=reading, pv=pv, mode="Manual", setpoint=45)
        rig.entry.options["normal_storage_c"] = "62"
        settings, tariffs = rig_module.c.parse_options(rig.entry.options)
        rig.runtime = rig.runtime_module.ShadowRuntime(rig.hass, rig.sources, settings, tariffs)
        rig.runtime.boot = rig.now() - timedelta(minutes=5)
        rig.executor = rig._executor()
        rig.enable()
        self.rig = rig
        # what the owner can actually see: raised and not dismissed again
        self.visible = set()
        notices = sys.modules["homeassistant.components.persistent_notification"]
        notices.async_create = lambda hass, message, title, key: self.visible.add(key)
        notices.async_dismiss = lambda hass, key: self.visible.discard(key)
        self.healthy_cloud = rig.bridge.session.request.side_effect

    @property
    def controller(self):
        return self.rig.executor.controller

    @property
    def heater(self):
        return self.rig.tank.mode, self.rig.tank.setpoint

    @property
    def owed(self):
        return self.controller.override_restore_from

    @property
    def warned(self):
        return any(key.endswith("heater_not_restored") for key in self.visible)

    def unlock(self):
        """The owner clears a bridge authentication lock (a new attempt generation)."""
        guard = self.rig.bridge.guard
        guard.state.update(mode="in_flight", action="password_login")
        guard.success("SYNTHETIC_ACCESS", "SYNTHETIC_REFRESH")

    def override(self, hours, target, permission=ov.PAID_GRID):
        assert drive(
            self.rig.executor.async_override(
                "start", hours=hours, target_c=target, permission=permission, reason=""
            )
        ), self.controller.refusal

    def cancel(self):
        assert drive(self.rig.executor.async_override("cancel", override_id=None))

    def acknowledge(self):
        assert drive(self.rig.executor.async_owner_action("acknowledge"))

    def restart(self):
        self.visible.clear()  # Home Assistant forgets its notifications
        self.rig.executor = self.rig._executor()

    def down_until(self, when):
        """Home Assistant is off: the bridge and heater carry on."""
        rig = self.rig
        while rig.now() < when:
            rig.t += 60
            rig.tank.minute(rig.t)

    def cloud(self, fault=None):
        """None: healthy. "unreachable": nothing gets through. "rejects": commands
        answer 500. "ignores": commands answer OK and change nothing. "silent":
        commands take effect but the answer is lost."""
        healthy = self.healthy_cloud

        def answer(method, url, **kwargs):
            command = url.rsplit("/", 1)[-1] in ("manual", "off")
            if fault == "unreachable":
                raise requests.exceptions.ConnectionError("synthetic outage")
            if command and fault == "rejects":
                return response(500)
            if command and fault == "ignores":
                return response(204)
            if command and fault == "silent":
                healthy(method, url, **kwargs)
                raise requests.exceptions.ReadTimeout("synthetic lost answer")
            return healthy(method, url, **kwargs)

        self.rig.bridge.session.request.side_effect = answer

    def run(self, until):
        while self.rig.now() < until:
            self.rig.run(self.rig.now() + MIN)
            self.check()

    def later(self, minutes):
        self.run(self.rig.now() + minutes * MIN)

    def check(self):
        c, now = self.controller, self.rig.now()
        mode, setpoint = self.heater
        ended = [
            r
            for r in c.override_records
            if r["status"] in ENDED and (r["applied"] or r.get("sent"))
        ]
        if not ended or c.guest_active(now) or c.intent is not None:
            return
        last = max(ended, key=lambda r: r["ended_at"])
        state = STATE_OF[last["target_c"]]
        if (mode, setpoint) != ("Manual", last["target_c"]):
            return
        wanted = (c.last_want or {}).get("state") == state
        assert wanted or c.override_restore_from is not None, (
            "the heater was left raised with nothing owed",
            now,
            c.state,
            c.reason,
            c.gate_failures,
        )

    def settled(self):
        """Back to normal: nothing owed, no alert, no override, no fault."""
        c = self.controller
        assert c.override_restore_from is None, (c.state, c.reason, c.gate_failures)
        assert c.active_override() is None and c.guest_until is None
        assert not self.warned
        assert c.fault is None, c.fault


@pytest.fixture
def night(tmp_path, monkeypatch):
    """Monday 22:00, off-peak, no sun: normal control wants Manual 45 °C."""
    house = House(tmp_path, monkeypatch, hobart(MON, 21, 40))
    house.run(hobart(MON, 22))
    assert house.heater == ("Manual", 45)
    return house


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
@pytest.mark.parametrize("target", ov.TARGETS)
def test_an_override_returns_to_normal_after_expiry(night, permission, target):
    night.override(1, target, permission)
    night.later(20)
    assert night.heater == ("Manual", target)
    night.later(75)
    assert night.heater == ("Manual", 45)
    night.settled()


def test_cancelling_before_anything_is_sent_leaves_the_heater_alone(night):
    before = len(night.rig.commands())
    night.override(2, 70)
    night.cancel()
    night.later(30)
    assert night.rig.commands()[before:] == [] and night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("after", [1, 3, 10, 40])
def test_cancelling_while_confirming_or_heating_returns_to_normal(night, after):
    night.override(3, 70)
    night.later(after)
    night.cancel()
    night.later(40)  # the command spacing may delay the lowering command
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("fault", ["rejects", "ignores"])
def test_a_failed_activation_is_not_retried_and_owes_nothing_once_seen(night, fault):
    night.cloud(fault)
    before = len(night.rig.commands())
    night.override(1, 70)
    night.later(90)
    assert len(night.rig.commands()) - before == 1  # one attempt, never repeated
    assert night.heater == ("Manual", 45)
    assert night.controller.fault is not None  # the existing fault lock
    assert night.owed is None, "the heater was read back lower after the window"
    night.cloud()
    night.acknowledge()
    night.later(20)
    night.settled()


def test_an_activation_that_worked_but_was_never_confirmed_is_still_restored(night):
    night.cloud("silent")
    night.override(1, 70)
    night.later(20)
    night.cloud()
    assert night.heater == ("Manual", 70)
    night.later(90)
    if night.controller.fault:
        # locked: it cannot lower the heater by itself, and says so
        assert night.heater == ("Manual", 70) and night.owed == STORE
        assert night.warned
        night.restart()
        night.later(20)
        assert night.owed == STORE
        night.acknowledge()
        night.later(30)
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("fault", ["rejects", "ignores", "silent"])
def test_a_failed_restoration_stays_owed_until_the_heater_is_seen_lower(night, fault):
    night.override(1, 70)
    night.later(30)
    assert night.heater == ("Manual", 70)
    night.cloud(fault)
    night.later(60)
    night.cloud()
    night.later(30)
    if fault == "silent":  # the heater did take the command
        assert night.heater == ("Manual", 45) and night.owed is None
    else:
        assert night.heater == ("Manual", 70) and night.owed == STORE
        assert night.warned
        night.restart()
        night.later(20)
        assert night.owed == STORE and night.warned
    if night.controller.fault:
        night.acknowledge()
        night.later(30)
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
def test_a_long_cloud_outage_at_expiry_leaves_the_heater_raised_and_says_so(night, permission):
    night.override(1, 70, permission)
    night.later(30)
    night.cloud("unreachable")
    night.later(150)
    assert night.heater == ("Manual", 70)  # no device-side timer: it stays
    assert night.owed == STORE and night.warned
    night.restart()
    night.later(10)
    assert night.owed == STORE and night.warned
    night.cloud()
    night.later(90)
    # The unchanged bridge locks its sign-in after three failed attempts, so
    # the return of the internet is not enough by itself.
    assert night.rig.bridge.guard.state["mode"] == "blocked"
    assert night.heater == ("Manual", 70) and night.owed == STORE and night.warned
    night.unlock()
    night.later(90)
    if night.controller.fault:
        night.acknowledge()
        night.later(30)
    assert night.heater == ("Manual", 45)
    night.settled()


def test_a_brief_outage_at_expiry_recovers_by_itself(night):
    night.override(1, 70)
    night.later(57)
    night.cloud("unreachable")
    night.later(4)
    night.cloud()
    night.later(60)
    assert night.heater == ("Manual", 45), (night.controller.reason, night.controller.fault)
    night.settled()


def test_a_cloud_outage_across_the_whole_window_never_starts_it_late(night):
    before = len(night.rig.commands())
    night.cloud("unreachable")
    night.override(1, 70, ov.FREE_WINDOW)
    night.later(120)
    night.cloud()
    night.unlock()
    night.later(90)
    # at most the one attempt made inside the window, which never got through
    assert len(night.rig.commands()) - before <= 1 and night.heater == ("Manual", 45)
    assert night.controller.override_records[-1]["status"] == ov.FAILED


def test_a_restart_during_a_window_resumes_it(night):
    night.override(2, 70)
    night.later(20)
    night.restart()
    night.later(40)
    assert night.heater == ("Manual", 70) and night.controller.active_override()
    night.later(90)
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
def test_home_assistant_off_over_the_end_restores_on_return(night, permission):
    night.override(1, 70, permission)
    night.later(20)
    night.down_until(night.rig.now() + 180 * MIN)
    assert night.heater == ("Manual", 70)  # nothing could lower it
    night.restart()
    night.later(40)
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("minute", [50, 59])
@pytest.mark.parametrize("target", ov.TARGETS)
def test_expiry_inside_the_evening_peak_parks_off(tmp_path, monkeypatch, target, minute):
    house = House(tmp_path, monkeypatch, hobart(MON, 15, 40))
    house.run(hobart(MON, 15, 45))
    house.override(1.5 + (minute - 50) / 60, target)
    house.run(hobart(MON, 18, 15))
    assert house.heater[0] == "Off", (house.heater, house.controller.reason)
    house.settled()


@pytest.mark.parametrize("permission", ov.PERMISSIONS)
def test_exhausted_budgets_do_not_hold_the_override_temperature(night, permission):
    night.override(1, 70, permission)
    night.later(30)
    controller = night.controller
    used = [(night.rig.now() - (20 + i) * MIN).isoformat() for i in range(40)]
    controller.commands = used
    controller.requests_last_24h = lambda now: 10_000
    night.later(45)
    assert night.heater == ("Manual", 45), controller.gate_failures
    assert night.owed is None


def test_back_to_back_overrides_end_in_normal_control(night):
    before = len(night.rig.commands())
    night.override(1, 70, ov.FREE_WINDOW)
    night.later(75)
    night.override(1, 62)
    night.later(30)
    assert night.heater == ("Manual", 62)
    night.override(1, 70)  # replaces the running one
    night.later(30)
    assert night.heater == ("Manual", 70)
    night.later(75)
    assert night.heater == ("Manual", 45)
    night.settled()
    assert len(night.rig.commands()) - before <= 6, night.rig.commands()[before:]


def test_an_override_replaced_during_a_cloud_outage_keeps_the_restore_owed(night):
    night.override(1, 70)
    night.later(30)
    night.cloud("unreachable")
    night.override(1, 62)
    night.later(120)
    # owed from the lower of the two, so it is lowered whichever one reached it
    assert night.heater == ("Manual", 70) and night.owed is not None and night.warned
    night.cloud()
    night.unlock()
    night.later(90)
    if night.controller.fault:
        night.acknowledge()
        night.later(30)
    assert night.heater == ("Manual", 45)
    night.settled()


def test_a_switched_off_controller_keeps_and_reports_the_restore(night):
    night.override(1, 70)
    night.later(30)
    drive(night.rig.executor.async_set_enabled(False))
    night.later(90)
    assert night.heater == ("Manual", 70) and night.owed == STORE and night.warned
    drive(night.rig.executor.async_set_enabled(True))
    night.later(60)  # it first waits for a new status poll
    assert night.heater == ("Manual", 45)
    night.settled()


@pytest.mark.parametrize("target", ov.TARGETS)
def test_automatic_solar_boosting_carries_on_after_an_override(tmp_path, monkeypatch, target):
    """Against a twin house that had no override: the afternoon ends the same."""
    plain = House(tmp_path / "plain", monkeypatch, hobart(MON, 10, 30), pv=bright)
    plain.run(hobart(MON, 14, 30))
    expected = plain.heater
    assert expected == ("Manual", 70), "the sunny day is expected to boost"

    house = House(tmp_path / "override", monkeypatch, hobart(MON, 10, 30), pv=bright)
    house.run(hobart(MON, 11))
    house.override(1, target)
    house.run(hobart(MON, 14, 30))
    assert house.heater == expected, (house.controller.reason, house.controller.gate_failures)
    house.settled()


def test_the_restore_record_round_trips_through_storage(night):
    night.override(1, 70)
    night.later(30)
    night.cloud("unreachable")
    night.later(60)
    stored = next(v for k, v in night.rig.store.items() if "controller" in k)
    assert stored["override_restore_from"] == STORE
    again = ctl.Controller.from_dict(stored)
    assert again.override_restore_from == STORE
    assert again.override_restore_since == night.controller.override_restore_since
    assert again.override_records[-1]["end"] <= night.rig.now().astimezone(UTC).isoformat()


@pytest.mark.parametrize("after", [1, 3, 5])
def test_cancelling_a_command_whose_answer_was_lost_keeps_the_restore_owed(night, after):
    night.cloud("silent")
    night.override(1, 70)
    night.later(after)
    night.cancel()
    night.later(30)
    night.cloud()
    if night.heater == ("Manual", 70):  # it took effect and nobody was told
        assert night.owed == STORE and night.warned
        if night.controller.fault:
            night.acknowledge()
    night.later(60)
    assert night.heater == ("Manual", 45)
    night.settled()
