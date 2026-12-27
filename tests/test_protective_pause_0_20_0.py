"""The heater's own high-ambient pause (firmware 07.00.09.06 reports it as Off).

End to end with the real app bridge, executor, controller and policy; the heater
and cloud are simulated. Pause semantics are other owners' observations, so the
tests also cover the flag being absent, unknown or wrong."""

from datetime import timedelta

import pytest

import test_integration_0_9_0 as rig_module
from test_integration_0_9_0 import Rig, Tank, hobart, local
from test_simple_policy import MON

FIRMWARE = "07.00.09.06"


class PausingTank(Tank):
    """Reports Off with the flag while paused; its own setting is kept."""

    paused = False
    flag = True  # whether the pause flag accompanies the pause
    lag = 0  # seconds the flag clears before the mode does
    firmware = FIRMWARE
    cleared_at = None

    def pause(self, on, now):
        self.paused, self.cleared_at = on, None if on else now

    def minute(self, now):
        if self.paused:
            self.element = False
            mode, self.mode = self.mode, "Off"
            super().minute(now)
            self.mode = mode
        else:
            super().minute(now)

    def status(self):
        result = super().status()
        late = self.cleared_at is not None and self.now < self.cleared_at + self.lag
        if self.paused or late:
            result["Cmd"] = "8"
        result.update(
            NonVolatileErrors="2" if self.paused and self.flag else "0",
            VolatileErrors="0",
            Tmec_SW_Version=self.firmware,
        )
        return result


def build(tmp_path, monkeypatch, start, mode="Manual", setpoint=62, reading=50.0):
    monkeypatch.setattr(rig_module, "Tank", PausingTank)
    rig = Rig(tmp_path, monkeypatch, start, reading=reading, mode=mode, setpoint=setpoint)
    rig.entry.options["normal_storage_c"] = "62"
    settings, tariffs = rig_module.c.parse_options(rig.entry.options)
    rig.runtime = rig.runtime_module.ShadowRuntime(rig.hass, rig.sources, settings, tariffs)
    rig.runtime.boot = rig.now() - timedelta(minutes=5)
    rig.executor = rig._executor()
    rig.pv = lambda loc: 0.2  # no solar: only required heating
    rig.enable()
    cloud = rig.cloud

    def timed(*args, **kwargs):
        rig.tank.now = rig.t
        return cloud(*args, **kwargs)

    rig.bridge.session.request.side_effect = timed
    return rig


def script(events):
    """Run each action once, at its local HH:MM."""
    todo = dict(events)

    def each(rig):
        action = todo.pop(local(rig.now()), None)
        if action:
            action(rig)

    return each


def pause(on):
    return lambda rig: rig.tank.pause(on, rig.t)


def controller(rig):
    return rig.executor.controller


def test_a_pause_is_not_an_owner_change_and_control_resumes(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(hobart(MON, 13, 40), script({"12:50": pause(True)}))
    assert controller(rig).state == "protective_pause" and rig.commands() == []
    assert rig.executor.values()["controller_reason"] == "heater_protective_pause"
    rig.run(hobart(MON, 16, 0), script({"14:20": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []
    assert controller(rig).heater_pause is None and controller(rig).fault is None
    rig.run(hobart(MON, 17, 5))
    assert rig.commands() == ["off@62"] and rig.tank.mode == "Off"
    assert not [key for key in rig.notifications if "override_" in key or "fault_" in key]


def test_the_same_off_without_the_flag_is_still_the_owner(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(
        hobart(MON, 13, 40),
        script({"12:50": lambda r: r.tank.apply("Off", r.tank.setpoint, r.t)}),
    )
    assert controller(rig).state == "owner_override" and rig.posts == []


@pytest.mark.parametrize("firmware", ["07.00.10.00", None, "", 7])
def test_an_unknown_firmware_keeps_the_established_behaviour(tmp_path, monkeypatch, firmware):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.tank.firmware = firmware
    rig.run(hobart(MON, 13, 40), script({"12:50": pause(True)}))
    assert controller(rig).state == "owner_override" and rig.posts == []


def test_an_owner_off_during_a_pause_is_recognised_once_it_ends(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(
        hobart(MON, 16, 0),
        script(
            {
                "12:50": pause(True),
                "13:30": lambda r: r.tank.apply("Off", r.tank.setpoint, r.t),
                "14:10": pause(False),
            }
        ),
    )
    assert controller(rig).state == "owner_override"
    assert controller(rig).reason == "mode_or_target_changed_outside_controller"
    assert rig.commands() == [] and rig.tank.mode == "Off"


def test_an_owner_target_change_during_a_pause_is_recognised(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(
        hobart(MON, 15, 30),
        script(
            {
                "12:50": pause(True),
                "13:30": lambda r: r.tank.apply("Manual", 55, r.t),
                "14:10": pause(False),
            }
        ),
    )
    assert controller(rig).state == "owner_override" and rig.commands() == []
    assert rig.tank.setpoint == 55


def test_a_mode_that_returns_later_than_the_flag_is_not_an_owner_change(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.tank.lag = 25 * 60
    rig.run(hobart(MON, 16, 0), script({"12:50": pause(True), "14:20": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []


def test_a_pause_running_into_the_peak_is_switched_off_when_it_ends(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 14, 20), reading=25.0)
    ended = {}

    def watch(r):
        if local(r.now()) == "16:20":
            r.tank.pause(True, r.t)
        if local(r.now()) == "17:41":
            r.tank.pause(False, r.t)
        if r.tank.mode == "Off" and "off" not in ended:
            ended["off"] = r.now()

    rig.run(hobart(MON, 17, 40), watch)
    # Off is only the pause: it never counts as the confirmed peak OFF.
    assert controller(rig).state == "protective_pause" and rig.commands() == []
    rig.run(hobart(MON, 18, 20), watch)
    assert rig.commands() == ["off@62"] and rig.tank.mode == "Off"
    # The circuit meter showed heating, so the app looked again at once.
    assert ended["off"] - hobart(MON, 17, 41) <= timedelta(minutes=7)
    rig.run(hobart(MON, 18, 40))
    assert controller(rig).state == "parked" and controller(rig).fault is None


def test_no_heating_command_is_sent_to_a_paused_heater_that_was_off(tmp_path, monkeypatch):
    # The controller already sees the flag before it wants 62 °C.
    rig = build(tmp_path, monkeypatch, hobart(MON, 9, 10), mode="Off", reading=20.0)
    rig.run(hobart(MON, 12, 40), script({"10:05": pause(True)}))
    assert rig.posts == [] and controller(rig).fault is None
    assert controller(rig).state in ("change_requested", "protective_pause")
    rig.run(hobart(MON, 14, 0), script({"12:45": pause(False)}))
    assert rig.commands()[-1] == "Manual:62@off" and rig.tank.setpoint == 62
    assert controller(rig).state == "normal_storage_62" and controller(rig).fault is None


def test_a_pause_first_seen_by_the_pre_command_read_is_refused_not_locked(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 9, 10), mode="Off", reading=20.0)
    seen = []

    def each(r):
        # Pause just before the first command, after the last scheduled status.
        if r.executor.controller.state == "parked" and local(r.now()) == "10:32":
            r.tank.pause(True, r.t)
        seen.append(r.bridge.last_command and r.bridge.last_command["result"])

    # Ask for heat at a moment with an old status: an override.
    rig.run(hobart(MON, 10, 45), each)
    assert controller(rig).start_guest(rig.now())
    rig.run(hobart(MON, 11, 20), each)
    assert "refused_protective_pause" in seen
    assert rig.posts == [] and controller(rig).fault is None
    assert controller(rig).state == "protective_pause"
    rig.run(hobart(MON, 12, 40), script({"11:25": pause(False)}))
    assert rig.tank.mode == "Manual" and rig.tank.setpoint == 62


def test_a_pause_right_after_a_heating_command_does_not_lock(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 9, 10), mode="Off", reading=20.0)

    def each(r):
        if r.posts and not r.tank.paused and r.now() < hobart(MON, 11, 10):
            r.tank.pause(True, r.t)

    rig.run(hobart(MON, 11, 30), each)
    assert len(rig.posts) == 1 and controller(rig).fault is None
    assert controller(rig).state == "protective_pause"
    assert controller(rig).heater_pause["expected"] == ["normal_storage", "off"]
    rig.run(hobart(MON, 13, 0), script({"12:00": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and len(rig.posts) == 1


def test_a_restart_during_a_pause_keeps_waiting_and_remembers(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(hobart(MON, 13, 20), script({"12:50": pause(True)}))
    expected = controller(rig).heater_pause["expected"]
    rig.executor = rig._executor()  # Home Assistant restarts
    assert controller(rig).state == "protective_pause"
    assert controller(rig).heater_pause["expected"] == expected == ["normal_storage"]
    rig.run(hobart(MON, 14, 0))
    assert controller(rig).state == "protective_pause" and rig.commands() == []
    rig.run(hobart(MON, 15, 10), script({"14:05": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []


def test_an_owed_override_restore_survives_a_pause(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 21, 50), mode="Off", reading=30.0)
    rig.run(hobart(MON, 22, 20))
    assert rig.tank.setpoint == 45
    assert controller(rig).start_override(rig.now(), hours=1, target_c=70)
    rig.run(hobart(MON, 23, 10), script({"22:50": pause(True)}))
    assert controller(rig).state == "protective_pause"
    rig.run(hobart(MON, 23, 45))  # the override has ended; the heater is still paused
    assert controller(rig).override_restore_from == "storage"
    rig.run(hobart(MON + 1, 0, 40), script({"23:50": pause(False)}))
    assert rig.tank.mode == "Manual" and rig.tank.setpoint == 45
    assert controller(rig).override_restore_from is None


def test_a_flag_that_never_clears_sends_nothing_and_asks_for_help(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20))
    rig.run(hobart(MON, 17, 30), script({"12:20": pause(True)}))
    assert rig.commands() == [] and controller(rig).fault is None
    assert any("heater_pause_long" in key for key in rig.notifications)


def test_a_pause_adds_no_scheduled_requests(tmp_path, monkeypatch):
    totals = []
    for number, events in enumerate(({}, {"12:50": pause(True), "14:20": pause(False)})):
        folder = tmp_path / str(number)
        folder.mkdir()
        rig = build(folder, monkeypatch, hobart(MON, 11, 20))
        rig.run(hobart(MON, 16, 0), script(events))
        totals.append(rig.bridge.request_counts["status"])
    assert totals[1] - totals[0] <= 1  # one look when the meter shows heating again


def test_a_damaged_saved_pause_is_dropped_and_state_loads_in_0_19():
    module = rig_module.importlib.import_module(f"{rig_module.package.__name__}.controller")
    for bad in ("x", {}, {"since": "never"}, {"since": "2026-12-28T01:00:00+00:00", "expected": 3}):
        assert module.Controller.from_dict({"heater_pause": bad}).heater_pause is None
    assert module.Controller.from_dict({"state": "no_such_state"}).state == "observing"
