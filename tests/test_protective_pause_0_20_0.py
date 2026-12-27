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


# --- independent review of 98b9596: B-2 and NB-3 ----------------------------------------------


def status_reads(rig):
    return rig.bridge.request_counts["status"]


def early_reads(rig):
    return rig.bridge.refresh_activity["outcomes"].get("accepted_for_read", 0)


def peak_run(tmp_path, monkeypatch, lag, until=(18, 40), reading=25.0, extra=None):
    """A pause from 16:20 to 17:41, across the 17:00 peak, with a cold tank."""
    rig = build(tmp_path, monkeypatch, hobart(MON, 14, 20), reading=reading)
    rig.tank.lag = lag * 60
    rig.heated = 0
    events = script({"16:20": pause(True), "17:41": pause(False), **(extra or {})})

    def each(r):
        events(r)
        r.heated += r.tank.element and r.now() >= hobart(MON, 17, 0)

    rig.run(hobart(MON, *until), each)
    return rig


@pytest.mark.parametrize("lag, most", [(0, 4), (6, 13), (10, 13), (14, 28), (20, 28)])
def test_a_late_mode_in_a_peak_ends_off_not_in_owner_override(tmp_path, monkeypatch, lag, most):
    rig = peak_run(tmp_path, monkeypatch, lag)
    assert rig.commands() == ["off@62"] and rig.tank.mode == "Off"
    assert controller(rig).state == "parked" and controller(rig).fault is None
    assert rig.heated <= most
    assert early_reads(rig) <= 3
    assert not [key for key in rig.notifications if "override_" in key]


def test_a_flag_that_stays_while_heating_asks_only_three_times_then_tells_the_owner(
    tmp_path, monkeypatch
):
    rig = build(tmp_path, monkeypatch, hobart(MON, 15, 20), reading=25.0)
    rig.run(hobart(MON, 16, 30))
    honest = rig.tank.status
    rig.tank.status = lambda: {**honest(), "Cmd": "8", "NonVolatileErrors": "2"}
    rig.run(hobart(MON, 18, 0))
    assert rig.tank.element and controller(rig).state == "protective_pause"
    assert early_reads(rig) == 3
    assert any("heater_pause_heating" in key for key in rig.notifications)
    before = status_reads(rig)
    rig.run(hobart(MON, 20, 0))
    assert early_reads(rig) == 3  # not renewed by time
    assert status_reads(rig) - before <= 5  # the ordinary half-hourly schedule only
    rig.executor = rig._executor()  # nor by a restart
    rig.run(hobart(MON, 20, 50))
    assert early_reads(rig) <= 4  # the ordinary read after a restart, no new allowance
    assert len(controller(rig).heater_pause["looks"]) == 3
    assert rig.posts == [] and controller(rig).fault is None
    # When the reading is right again, the peak is honoured without any help.
    rig.tank.status = honest
    rig.run(hobart(MON, 21, 40))
    assert len(rig.posts) == 1 and rig.tank.mode == "Off"
    assert controller(rig).state == "parked"


def test_no_early_reading_when_heat_is_wanted_anyway(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20), reading=25.0)
    rig.run(hobart(MON, 12, 0))
    honest = rig.tank.status
    rig.tank.status = lambda: {**honest(), "Cmd": "8", "NonVolatileErrors": "2"}
    rig.run(hobart(MON, 14, 0))
    assert rig.tank.element and controller(rig).state == "protective_pause"
    assert early_reads(rig) == 0
    rig.tank.status = honest
    rig.run(hobart(MON, 14, 40))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []


def test_a_restart_between_early_readings_does_not_renew_them(tmp_path, monkeypatch):
    rig = peak_run(tmp_path, monkeypatch, lag=20, until=(17, 45))
    used = controller(rig).heater_pause["looks"]
    assert used
    rig.executor = rig._executor()
    assert controller(rig).heater_pause["looks"] == used
    rig.run(hobart(MON, 18, 50))
    assert rig.commands() == ["off@62"] and controller(rig).state == "parked"


def test_the_owner_switching_off_as_a_pause_ends_in_a_peak_is_respected(tmp_path, monkeypatch):
    off = {"17:44": lambda r: r.tank.apply("Off", r.tank.setpoint, r.t)}
    rig = peak_run(tmp_path, monkeypatch, lag=0, until=(17, 43))
    rig.run(hobart(MON, 19, 30), script(off))
    # Off is what the peak wants too; nothing is ever switched back on by force.
    assert rig.tank.mode == "Off" and "Manual" not in " ".join(rig.commands())


def test_a_short_pause_no_reading_caught_is_recognised_by_the_heating(tmp_path, monkeypatch):
    # Between two half-hourly readings: the flag is never seen, only an Off that comes
    # with the element running.
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20), reading=25.0)
    rig.tank.lag = 8 * 60
    rig.run(hobart(MON, 15, 0), script({"12:07": pause(True), "12:27": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []
    assert controller(rig).heater_pause is None and controller(rig).fault is None


def test_the_owner_switching_off_while_heating_is_still_recognised(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20), reading=25.0)
    rig.run(
        hobart(MON, 14, 40),
        script({"12:50": lambda r: r.tank.apply("Off", r.tank.setpoint, r.t)}),
    )
    assert controller(rig).state == "owner_override" and rig.posts == []


def test_a_warm_tank_with_a_late_mode_is_not_an_owner_change(tmp_path, monkeypatch):
    # No heating to prove anything: only two readings 25 minutes apart decide.
    rig = build(tmp_path, monkeypatch, hobart(MON, 11, 20), reading=61.0)
    rig.tank.lag = 20 * 60
    rig.run(hobart(MON, 16, 0), script({"12:50": pause(True), "14:26": pause(False)}))
    assert controller(rig).state == "normal_storage_62" and rig.commands() == []


def test_owner_off_after_a_pause_needs_two_readings_well_apart(tmp_path, monkeypatch):
    module = rig_module.importlib.import_module(f"{rig_module.package.__name__}.controller")
    start = hobart(MON, 14, 0)

    def status(minute, **changes):
        now = start + timedelta(minutes=minute)
        values = dict(now=now, mode="Off", target_c=62, poll_at=now, protective_pause=False)
        return module.Observation(**{**values, **changes})

    c = module.Controller()
    c.enabled = True
    c._enter_pause(start, ["normal_storage"])
    for minute in (5, 10, 15, 29):  # quick readings prove nothing
        c._supervise_pause(status(minute), True, [])
        assert c.state == "protective_pause"
    heating = dict(element="on", element_confidence="verified")
    c._supervise_pause(status(31, **heating), True, [])  # heating: the Off is old
    assert c.state == "protective_pause" and c.heater_pause["off_poll"] is None
    c._supervise_pause(status(40), True, [])
    c._supervise_pause(status(64), True, [])
    assert c.state == "protective_pause"
    effects = []
    c._supervise_pause(status(65), True, effects)
    assert c.state == "owner_override"
    assert c.reason == "mode_or_target_changed_outside_controller" and effects


def test_an_old_off_after_a_pause_does_not_settle_what_is_owed(tmp_path, monkeypatch):
    # An override at 70 °C ends during a pause; the flag clears before the mode does.
    rig = build(tmp_path, monkeypatch, hobart(MON, 21, 50), mode="Off", reading=30.0)
    rig.tank.lag = 20 * 60
    rig.run(hobart(MON, 22, 20))
    assert controller(rig).start_override(rig.now(), hours=1, target_c=70)
    seen, events = [], script({"22:50": pause(True), "23:45": pause(False)})

    def each(r):
        events(r)
        if r.tank.setpoint == 70 and r.now() > hobart(MON, 23, 22):
            seen.append(controller(r).override_restore_from)

    rig.run(hobart(MON + 1, 1, 0), each)
    assert set(seen) == {"storage"}  # owed for as long as the heater is at 70
    assert rig.tank.mode == "Manual" and rig.tank.setpoint == 45
    assert controller(rig).override_restore_from is None
    assert early_reads(rig) <= 3


def test_an_old_off_after_a_pause_is_not_the_confirmed_peak_off(tmp_path, monkeypatch):
    rig = peak_run(tmp_path, monkeypatch, lag=14, until=(17, 45))
    c = controller(rig)
    assert c.state == "protective_pause" and rig.commands() == []
    assert c.last_observed_heater != "off"


def test_a_pause_while_already_off_is_explained_not_blamed_on_the_cloud(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 9, 10), mode="Off", reading=20.0)
    rig.run(hobart(MON, 12, 40), script({"10:05": pause(True)}))
    c = controller(rig)
    assert c.reason == "heater_protective_pause" and rig.posts == [] and c.fault is None
    assert c.heater_pause["expected"] == ["off"]
    assert not [key for key in rig.notifications if "parked_off_cannot_restore" in key]
    rig.executor = rig._executor()  # a restart keeps when it began
    rig.run(hobart(MON, 14, 40))
    assert controller(rig).heater_pause["since"] == c.heater_pause["since"]
    assert any("heater_pause_long" in key for key in rig.notifications)
    assert not [key for key in rig.notifications if "parked_off_cannot_restore" in key]
    rig.run(hobart(MON, 15, 40), script({"14:45": pause(False)}))
    assert rig.commands()[-1] == "Manual:62@off" and controller(rig).heater_pause is None
    assert "heater_pause_long" not in controller(rig).alerts


def test_a_pause_while_off_in_a_peak_changes_nothing(tmp_path, monkeypatch):
    rig = build(tmp_path, monkeypatch, hobart(MON, 16, 40), mode="Off", reading=40.0)
    rig.run(hobart(MON, 21, 50), script({"17:10": pause(True), "18:40": pause(False)}))
    assert rig.posts == [] and controller(rig).state == "parked"
    assert not controller(rig).alerts and early_reads(rig) == 0


def test_damaged_early_reading_times_count_as_used():
    module = rig_module.importlib.import_module(f"{rig_module.package.__name__}.controller")
    since = "2026-12-28T01:00:00+00:00"
    for looks in (None, "x", [1], ["never"]):
        saved = {"since": since, "expected": ["normal_storage"], "off_poll": None, "looks": looks}
        assert len(module.Controller.from_dict({"heater_pause": saved}).heater_pause["looks"]) == 3
