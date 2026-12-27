"""Controller 0.20.0 and app 1.6.0: allowances, telemetry, diagnostics, notices."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
import importlib
import json
import random
from types import SimpleNamespace

import pytest

from conftest import STATUS, TOKENS, authenticate, response
from test_audit_regressions_0_9_1 import config, controller_ready, observation, published
from test_integration_0_9_0 import Rig, drive, hobart
from test_overrides import ALL
from test_shadow_model import m
from test_simple_policy import MIN, MON, SAT, TARIFFS, at, sp

PACKAGE = m.__package__
ctl = importlib.import_module(f"{PACKAGE}.controller")
cfg_module = importlib.import_module(f"{PACKAGE}.config")
telemetry = importlib.import_module(f"{PACKAGE}.telemetry")
activity_module = importlib.import_module(f"{PACKAGE}.element_activity")
notices = importlib.import_module(f"{PACKAGE}.notices")
measurement = importlib.import_module(f"{PACKAGE}.measurement")
KEY = "controller_max_commands_per_day"
T0 = datetime(2026, 12, 28, 1, 0, tzinfo=UTC)


# --- command allowances ---------------------------------------------------------------------


def test_the_default_is_12_and_the_range_is_4_to_24():
    assert cfg_module.DEFAULT_OPTIONS[KEY] == 12 == ctl.ControllerConfig().max_commands_per_day
    assert cfg_module.CONTROLLER_BOUNDS[KEY] == (4, 24)
    for value in (4, 6, 10, 12, 24):
        cfg_module.parse_options({KEY: float(value)})
    for value in (3, 25, 12.5, 0, -1, "many", None):
        with pytest.raises((ValueError, TypeError)):
            cfg_module.parse_options({KEY: value})


@pytest.mark.parametrize("saved", [4.0, 6.0, 8.0, 10.0])
def test_a_saved_allowance_is_kept(saved):
    options = {**cfg_module.DEFAULT_OPTIONS, KEY: saved}
    cfg_module.parse_options(options)
    migrated, _moved, _kept = cfg_module.migrate_0_18_0(options)
    assert migrated[KEY] == saved


@pytest.mark.parametrize("limit", [4, 6, 12, 24])
def test_real_allowances_and_what_they_never_hold_back(limit):
    now = at(MON, 12, 0)

    def attempt(sent, target, reason, mode="Manual", setpoint=45.0, restoring=False):
        c = controller_ready(now, mode, setpoint)
        c.commands = [(now - timedelta(minutes=20 + i)).isoformat() for i in range(sent)]
        if restoring:
            c.override_restore_from, c.override_restore_since = "storage", now.isoformat()
        effects = c.step(
            observation(now, mode, setpoint, bridge_transitions=ALL),
            ctl.Want(target, reason),
            config(max_commands_per_day=limit),
        )
        return published(effects), c.gate_failures

    for reason in sorted(ctl.OPTIONAL_REASONS):
        assert attempt(limit - 1, "storage", reason)[0] == ["Manual:70@45"]
        assert attempt(limit, "storage", reason) == ([], ["daily_command_limit_reached"])
    for reason in ("storage_latest_start", "12hr_override"):
        assert attempt(limit + 5, "normal_storage", reason)[0] == ["Manual:62@45"]
        assert attempt(limit + 6, "normal_storage", reason) == (
            [],
            ["daily_essential_command_limit_reached"],
        )
    for sent in (limit, limit + 6, limit + 20):
        for reason in ("peak_lockout", "peak_solar_withdrawn", "holiday"):
            assert attempt(sent, "off", reason, setpoint=70.0)[0] == ["off@70"]
        assert attempt(sent, "baseline", "baseline", setpoint=70.0, restoring=True)[0] == [
            "Manual:45@70"
        ]


def test_the_app_can_check_status_for_the_highest_allowance_and_still_switch_off(factory, clock):
    """30 commands is the most the controller sends in 24 h (24 + 6); OFF and an
    override restore come on top. Each needs one fresh status read at worst."""
    bridge = factory(commands_enabled=True)
    authenticate(bridge)
    bridge.active_devices = {"TEST123"}
    bridge.config["devices"] = {"TEST123": {"name": "Synthetic"}}
    bridge.immediate_confirmation_read = False  # production sequencing
    states = {"off": ("8", "70"), "45": ("9", "45"), "70": ("9", "70")}

    def send(payload):
        target, prior = payload.split("@")
        bridge.confirmed["TEST123"] = (clock() - 3600, {})
        bridge.last_status_attempt["TEST123"] = clock() - 3600
        cmd, setpoint = states[prior]
        after = states[target.removeprefix("Manual:")]
        status = {"result": {**STATUS["result"], "Cmd": cmd, "T_SetPoint": setpoint}}
        bridge.session.request.side_effect = lambda method, url, **kwargs: response(
            body=TOKENS if url.endswith("/refresh") else status
        )
        bridge.process_command((clock(), "TEST123", "MODE", payload))
        assert bridge.last_command["result"] == "submitted_awaiting_status", bridge.last_command
        bridge._observe_pending("TEST123", {"Cmd": float(after[0]), "T_SetPoint": float(after[1])})
        clock.advance(1000)

    for index in range(ctl.ESSENTIAL_EXTRA_COMMANDS + cfg_module.CONTROLLER_BOUNDS[KEY][1]):
        send("Manual:70@off" if index % 2 == 0 else "off@70")
    send("Manual:70@off")
    for payload in ("off@70", "Manual:45@70", "off@45"):
        send(payload)
    assert bridge._recent_command_refreshes() == 34 <= bridge.COMMAND_REFRESH_DAILY_LIMIT == 36


def test_usage_shows_what_is_left_and_when_it_returns(tmp_path, monkeypatch):
    rig = Rig(tmp_path, monkeypatch, hobart(MON, 10, 50))
    rig.enable()
    first = rig.now() - timedelta(hours=20)
    rig.executor.controller.commands = [
        (first + timedelta(hours=i)).isoformat() for i in range(3)
    ] + [(first - timedelta(hours=10)).isoformat()]
    usage = rig.executor.usage()["commands"]
    assert (usage["allowance"], usage["essential_allowance"]) == (12, 18)
    assert usage["left_for_solar"] == 9
    assert usage["next_returns_at"] == (first + timedelta(hours=24)).isoformat()


# --- optional telemetry in the app ------------------------------------------------------------

BAD = [None, "", "nan", "inf", "-1", -1, True, [], {}, "1.5", 1.5, 10**40, "9" * 400, "٢", b"1"]
FIELDS = ("VolatileErrors", "NonVolatileErrors", "TAmb", "Rssi", "T_dsrd", "Tmec_SW_Version")


def poll(factory, extra):
    bridge = factory()
    authenticate(bridge)
    bridge.config["devices"] = {"TEST123": {"name": "Synthetic"}}
    bridge.session.request.side_effect = [response(body={"result": {**STATUS["result"], **extra}})]
    bridge.poll_status("TEST123")
    assert bridge.session.request.call_count == 1  # the same single read
    assert bridge.cloud_health == "ok"
    message = [
        call.args[1]
        for call in bridge.mqtt_client.publish.call_args_list
        if call.args[0].endswith("/STATUS")
    ][-1]
    return json.loads(message)["result"]


@pytest.mark.parametrize("bad", BAD, ids=repr)
def test_a_bad_optional_field_never_fails_a_poll(factory, bad):
    result = poll(factory, dict.fromkeys(FIELDS, bad))
    assert result["T_Avg"] == "48" and result["vendor_mode"] == "Manual"
    assert "protective_pause" not in result["telemetry"]
    json.dumps(result, allow_nan=False)


def test_good_optional_fields_are_passed_on_and_unknown_ones_are_not(factory):
    result = poll(
        factory,
        {
            "Cmd": "8",
            "VolatileErrors": "0",
            "NonVolatileErrors": "2",
            "TAmb": "41",
            "Rssi": "-67",
            "Tmec_SW_Version": "07.00.09.06",
            "Wifi_SW_Version": "01.03.21",
            "seriale": "PRIVATE",
            "Something": "else",
        },
    )
    assert result["telemetry"] == {
        "volatile_errors": 0,
        "non_volatile_errors": 2,
        "ambient_c": 41.0,
        "wifi_dbm": -67.0,
        "firmware": "07.00.09.06",
        "wifi_firmware": "01.03.21",
        "protective_pause": True,
    }
    assert "PRIVATE" not in json.dumps(result)


# --- what the controller makes of it --------------------------------------------------------------


def decode(flags="33", **extra):
    return telemetry.decode({"WaterHeaterSts": flags, "telemetry": extra})


def test_nothing_reported_is_unknown_never_no():
    for attributes in (None, {}, {"WaterHeaterSts": "41"}, {"telemetry": None}, {"telemetry": []}):
        values = telemetry.decode(attributes)
        assert set(values) == set(telemetry.KEYS) and not any(
            value is not None for value in values.values()
        )
        assert telemetry.errors(values) == (None, [])
    assert telemetry.errors(decode(volatile_errors=0))[0] is None  # half a report


def test_flags_and_codes():
    values = decode("41", volatile_errors=0, non_volatile_errors=0, firmware="07.00.09.06")
    assert values["antibacterial_cycle"] is True and values["temperature_unsettled"] is False
    assert telemetry.errors(values) == ("none", [])
    assert decode("96", firmware="x")["temperature_unsettled"] is True
    assert decode("1", firmware="x")["remote_control"] is False
    # The pause is not an error; an unknown bit beside it is still shown.
    paused = decode(volatile_errors=0, non_volatile_errors=2, protective_pause=True)
    assert telemetry.errors(paused) == ("none", [])
    state, lines = telemetry.errors(
        decode(volatile_errors=0x41, non_volatile_errors=0x82, protective_pause=True)
    )
    assert state == "E2, E4, unknown flag" and len(lines) == 3
    # On a firmware where the pause was never seen, the same flag stays unexplained.
    assert telemetry.errors(decode(volatile_errors=0, non_volatile_errors=2))[0] == "unknown flag"


def test_heater_reports_do_not_change_commands_or_requests(tmp_path, monkeypatch):
    """Everything except the pause flag is display only."""
    traces = []
    for index, extra in enumerate(
        ({}, {"VolatileErrors": "127", "NonVolatileErrors": "125", "TAmb": "60", "Rssi": "-90"})
    ):
        folder = tmp_path / str(index)
        folder.mkdir()
        rig = Rig(folder, monkeypatch, hobart(MON, 10, 50))
        status = rig.tank.status
        rig.tank.status = lambda s=status, e=extra: {
            **s(),
            **e,
            "WaterHeaterSts": str(int(s()["WaterHeaterSts"]) | (0x48 if e else 0)),
        }
        rig.enable()
        rig.run(hobart(MON, 17, 10))
        traces.append((rig.posts, rig.commands(), rig.bridge.request_counts))
    assert traces[0] == traces[1]


# --- surplus and qualification ----------------------------------------------------------------


def policy(**settings):
    return sp.SimplePolicy(sp.PolicySettings(peak_policy=sp.PEAK_SOLAR, **settings), TARIFFS)


def test_qualification_agrees_with_the_policys_own_test():
    rng = random.Random(20)
    checked = 0
    for _ in range(400):
        p, now = policy(), at(MON, 12)
        for _ in range(60):
            now += timedelta(seconds=rng.choice((15, 20, 20, 60, 200)))
            if rng.random() < 0.03:
                p.note_missing()
            elif rng.random() < 0.02:
                p.surplus_reset_at = now
            else:
                p.add_meter(
                    now,
                    -(2.9 if rng.random() < 0.03 else rng.choice((3.0, 3.1, 4.5))),
                    heater_kw=0.0,
                )
            before = (list(p.samples), list(p.unmeasured), p._gap_start)
            q = p.qualification(now)
            assert before == (list(p.samples), list(p.unmeasured), p._gap_start)  # read-only
            assert q["qualified"] is p.surplus_qualified(now)
            if q["qualified"]:
                assert q["qualified_minutes"] == 10
                checked += 1
            elif q["qualified_minutes"] is not None:
                assert p._gap_start is None and q["qualified_minutes"] < 10
    assert checked > 50


def test_an_open_gap_never_shows_the_minutes_as_complete():
    # Review of 98b9596, NB-1: twelve good minutes, then the meter drops out.
    p, now = policy(), at(MON, 12)
    for _ in range(12):
        now += MIN
        p.add_meter(now, -4.4, heater_kw=0.0)
    assert p.qualification(now)["qualified_minutes"] == 10
    p.note_missing()
    q = p.qualification(now + MIN)
    assert q["qualified"] is False and q["qualified_minutes"] is None
    assert q["current_kw"] == 4.4  # the last reading is still a fact
    p.add_meter(now + 2 * MIN, -4.4, heater_kw=0.0)
    q = p.qualification(now + 2 * MIN)
    assert q["qualified_minutes"] is not None and q["qualified"] is (q["qualified_minutes"] == 10)


def test_one_dip_shows_in_the_lowest_reading_and_restarts_the_minutes():
    p, now = policy(), at(MON, 12)
    for minute in range(12):
        now += MIN
        p.add_meter(now, -2.25 if minute == 8 else -4.4, heater_kw=0.0)
    q = p.qualification(now)
    assert q["typical_kw"] == 4.4 and q["lowest_kw"] == 2.25 and q["qualified_minutes"] == 2
    stale = p.qualification(now + timedelta(minutes=10))
    assert stale["current_kw"] is stale["qualified_minutes"] is stale["typical_kw"] is None


@pytest.mark.parametrize(
    "start,until",
    [
        ((MON, 10, 50), (MON, 13, 30)),  # weekday off-peak
        ((MON, 16, 50), (MON, 17, 40)),  # weekday peak
        ((SAT, 11, 0), (SAT, 12, 0)),  # weekend
    ],
)
def test_the_surplus_is_known_in_every_period(tmp_path, monkeypatch, start, until):
    rig = Rig(tmp_path, monkeypatch, hobart(*start))
    rig.enable()
    rig.run(hobart(*until))
    value = rig.runtime.values["measured_surplus_kw"]
    details = rig.executor.solar_details()
    assert value is not None and details["required_kw"] == 3.0 and details["needed_minutes"] == 10
    # Unavailable readings give unknown, never zero.
    rig.t += 600
    rig.report(cfg_module.DEFAULT_SOURCES["grid"], "unavailable", {"unit_of_measurement": "W"})
    rig.runtime.update(rig.now())
    assert rig.runtime.values["measured_surplus_kw"] is None
    assert rig.runtime.values["solar_qualified_minutes"] is None


def test_the_first_blocker_is_the_published_reason_and_the_rest_follow(tmp_path, monkeypatch):
    rig = Rig(tmp_path, monkeypatch, hobart(MON, 11, 10), pv=lambda loc: 0.3)
    rig.entry.options["normal_storage_c"] = "62"
    rig.runtime.apply_options(rig.entry.options, rig.sources)
    rig.executor.configure(rig.entry.options)
    rig.enable()
    rig.executor.controller.commands = [
        (rig.now() - timedelta(minutes=30 + i)).isoformat() for i in range(12)
    ]
    rig.run(hobart(MON, 11, 40))
    codes = rig.executor.boost_blockers()
    assert codes[0] == rig.executor.last_decision.plan["boost_reason"]
    assert codes[0] == "optional_budget_reserved_for_essential_heat"
    assert "sustained_full_solar_required" in codes
    # Review of 98b9596, NB-2. Other conditions are listed only while a boost is waited for.
    decision, plan = rig.executor.last_decision, rig.executor.last_decision.plan

    def shown(layer=5, **changes):
        rig.executor.last_decision = replace(decision, layer=layer, plan={**plan, **changes})
        return rig.executor.boost_blockers()

    assert shown(layer=2) == []  # an override, a holiday, Hold or an app change decides
    assert shown(boost_reason=None) == [] == shown(boost_eligible=True)
    for only in ("boost_disabled", "peak_heating_locked_out", "same_as_normal_target"):
        assert shown(boost_reason=only) == [only]
    # The page shows what follows the published reason, so none may be lost.
    generic = shown(boost_reason="not_qualified")
    assert generic[0] == "not_qualified" and set(codes) <= set(generic)


# --- element activity ----------------------------------------------------------------------------


def report(activity, seconds, state, valid=True):
    activity.update(
        measurement.CircuitPower(
            3000.0 if state == "on" else 0.0,
            T0 + timedelta(seconds=seconds),
            state,
            "verified" if valid else "stale_or_invalid",
        )
    )


def test_starts_and_short_bursts():
    a = activity_module.ElementActivity()
    now = T0 + timedelta(hours=1)
    assert a.summary(now)["starts"] is None  # never observed: unknown, not zero
    for t in range(0, 3600, 60):
        on = 600 <= t < 660 or 1200 <= t < 3000
        report(a, t, "on" if on else "off")
    s = a.summary(now)
    assert (s["starts"], s["short_bursts"], s["longest_run_minutes"]) == (2, 1, 30.0)
    assert s["observed_hours"] == 1.0


def test_silence_is_never_turned_into_starts_or_lengths():
    a = activity_module.ElementActivity()
    for t in (0, 60, 120):
        report(a, t, "off")
    report(a, 180, "on")
    report(a, 240, "on")
    report(a, 300, "unknown", valid=False)
    report(a, 1240, "on")  # quiet for over 16 minutes, then ON: not a new start
    report(a, 1300, "off")
    s = a.summary(T0 + timedelta(seconds=1300))
    assert (s["starts"], s["short_bursts"], s["runs_without_a_length"]) == (1, 0, 1)
    assert a.summary(T0 + timedelta(hours=30))["starts"] is None


def test_a_restart_keeps_counts_and_records_the_gap():
    a = activity_module.ElementActivity()
    for t, state in ((0, "off"), (60, "on"), (120, "off"), (180, "off"), (240, "on")):
        report(a, t, state)
    b = activity_module.ElementActivity.from_dict(json.loads(json.dumps(a.to_dict(T0))))
    report(b, 840, "off")
    s = b.summary(T0 + timedelta(seconds=840))
    assert (s["starts"], s["short_bursts"], s["runs_without_a_length"]) == (2, 1, 1)
    # However quick the restart, what happened meanwhile is unknown: no length.
    c = activity_module.ElementActivity.from_dict(a.to_dict(T0))
    report(c, 300, "off")
    s = c.summary(T0 + timedelta(seconds=300))
    assert (s["starts"], s["short_bursts"], s["runs_without_a_length"]) == (2, 1, 1)


def test_a_short_dropout_never_makes_a_start_or_a_short_burst():
    # Review of 98b9596, NB-4: it may have started, or run for longer, unseen.
    a = activity_module.ElementActivity()
    report(a, 0, "off")
    for t in (60, 120):
        report(a, t, "unknown", valid=False)
    report(a, 150, "on")
    report(a, 210, "off")
    s = a.summary(T0 + timedelta(seconds=210))
    assert (s["starts"], s["short_bursts"], s["longest_run_minutes"]) == (0, 0, None)
    assert list(a.gaps) == [(T0, T0 + timedelta(seconds=150))]
    # A dropout inside a run removes its length, not the start that was seen.
    for t, state in ((270, "on"), (300, "unknown"), (330, "on"), (360, "off")):
        report(a, t, state, valid=state != "unknown")
    s = a.summary(T0 + timedelta(seconds=360))
    assert (s["starts"], s["short_bursts"], s["runs_without_a_length"]) == (1, 0, 1)


def test_the_moment_of_switching_is_not_a_dropout():
    a = activity_module.ElementActivity()
    report(a, 0, "off")
    a.update(measurement.CircuitPower(900.0, T0 + timedelta(seconds=30), quality="power_ambiguous"))
    report(a, 31, "on")
    report(a, 91, "off")
    s = a.summary(T0 + timedelta(seconds=91))
    assert (s["starts"], s["short_bursts"]) == (1, 1) and not a.gaps


def test_a_crash_after_steady_hours_loses_minutes_not_hours():
    a, stored = activity_module.ElementActivity(), None
    for minute in range(241):
        now = T0 + timedelta(minutes=minute)
        report(a, minute * 60, "off")
        if a.should_save(now):
            stored = a.to_dict(now)
    # Power cut at four hours; back ten minutes later.
    b = activity_module.ElementActivity.from_dict(json.loads(json.dumps(stored)))
    report(b, 250 * 60, "off")
    ((start, end),) = b.gaps
    assert end - start <= timedelta(minutes=10) + activity_module.SAVE_STEADY
    assert b.summary(T0 + timedelta(minutes=250))["observed_hours"] >= 3.7


def test_steady_periods_are_saved_only_now_and_then():
    a, saves = activity_module.ElementActivity(), 0
    assert not a.should_save(T0)
    for minute in range(600):
        now = T0 + timedelta(minutes=minute)
        report(a, minute * 60, "off")
        if a.should_save(now):
            a.to_dict(now)
            saves += 1
    assert saves == 40
    a.to_dict(now)
    assert not a.should_save(now + timedelta(hours=1))  # nothing new was observed


@pytest.mark.parametrize(
    "data",
    [None, [], {"since": 1}, {"since": "x", "last_at": "y"}, {"runs": [[1, 2], "z", None]}],
)
def test_damaged_history_starts_empty(data):
    a = activity_module.ElementActivity.from_dict(data)
    assert a.last_at is None and not a.runs


def test_a_day_of_reports_stays_bounded():
    a = activity_module.ElementActivity()
    for i in range(20000):
        report(a, i * 60, "on" if i % 2 else "off")
    assert len(a.runs) <= activity_module.MAX_RUNS
    assert a.summary(T0 + timedelta(minutes=19999))["starts"] == 720


# --- Repairs notices -------------------------------------------------------------------------------


def state(**changes):
    values = dict(enabled=True, fault=None, alerts={}, heater_meter_missing_since=None)
    return SimpleNamespace(**{**values, **changes})


def health(cloud="ok", auth="authorized"):
    return SimpleNamespace(cloud_health=cloud, auth_mode=auth)


def test_notices_only_for_what_needs_the_owner():
    def ids(controller, obs=None):
        return set(notices.wanted(controller, obs or health(), T0, ctl.RECOVERY))

    assert ids(state()) == set()
    # These end by themselves: no notice.
    assert ids(state(), health("backoff")) == ids(state(), health("quota_limited")) == set()
    assert ids(state(alerts={"parked_off_cannot_restore": "x"})) == set()
    assert ids(state(fault="command_not_confirmed")) == {"controller_fault"}
    assert ids(state(alerts={"cloud_fault": "x"}), health("auth_locked", "blocked")) == {
        "app_sign_in_locked"
    }
    assert ids(state(alerts={"status_stale": "x"})) == {"connection_lost"}
    recent, old = (T0 - timedelta(minutes=n) for n in (59, 60))
    assert ids(state(heater_meter_missing_since=recent.isoformat())) == set()
    assert ids(state(heater_meter_missing_since=old.isoformat())) == {"heater_meter_unavailable"}
    assert ids(state(enabled=False, fault="publish_failed")) == set()
    assert ids(state(enabled=False, alerts={"heater_not_restored": "x"})) == {"heater_not_restored"}


def test_every_notice_has_text_and_its_placeholders():
    strings = json.loads((m_path() / "strings.json").read_text(encoding="utf-8"))["issues"]
    assert set(strings) == set(notices.TEXT)
    found = notices.wanted(state(fault="command_not_confirmed"), health(), T0, ctl.RECOVERY)
    for key, placeholders in found.items():
        assert strings[key]["description"].format(**placeholders)


def m_path():
    from pathlib import Path

    return Path(__file__).parents[1] / "custom_components/thermann_shadow"


def test_notices_are_created_once_wanted_and_removed(tmp_path, monkeypatch):
    import sys
    from types import ModuleType

    rig = Rig(tmp_path, monkeypatch, hobart(MON, 10, 50))
    open_notices, registry = set(), ModuleType("homeassistant.helpers.issue_registry")
    registry.IssueSeverity = SimpleNamespace(WARNING="warning")
    registry.async_create_issue = lambda hass, domain, key, **kw: open_notices.add(key)
    registry.async_delete_issue = lambda hass, domain, key: open_notices.discard(key)
    monkeypatch.setitem(sys.modules, registry.__name__, registry)
    sys.modules["homeassistant.helpers"].issue_registry = registry
    rig.enable()
    rig.run(hobart(MON, 11, 0))
    assert open_notices == set()
    rig.executor.controller._lock("command_not_confirmed", "x", [])
    rig.run(hobart(MON, 11, 2))
    assert open_notices == {"controller_fault"}
    drive(rig.executor.async_owner_action("acknowledge"))
    rig.run(hobart(MON, 11, 5))
    assert open_notices == set()


def test_notices_left_by_a_crash_are_removed_at_the_first_check(tmp_path, monkeypatch):
    """Review of 98b9596, B-3: nothing ran to clear them when Home Assistant died."""
    import sys
    from types import ModuleType

    rig = Rig(tmp_path, monkeypatch, hobart(MON, 10, 50))
    left, registry = set(notices.TEXT) | {"another_integrations"}, None
    registry = ModuleType("homeassistant.helpers.issue_registry")
    registry.IssueSeverity = SimpleNamespace(WARNING="warning")
    registry.async_create_issue = lambda hass, domain, key, **kw: left.add(key)
    deleted = []
    registry.async_delete_issue = lambda hass, domain, key: (deleted.append(key), left.discard(key))
    monkeypatch.setitem(sys.modules, registry.__name__, registry)
    sys.modules["homeassistant.helpers"].issue_registry = registry
    rig.enable()
    rig.executor.controller._lock("command_not_confirmed", "x", [])
    rig.executor = rig._executor()  # a new process: the fault is remembered, the rest is over
    rig.run(hobart(MON, 10, 52))
    assert left == {"another_integrations"} | (
        {"controller_fault"} if rig.executor.controller.fault else set()
    )
    count = len(deleted)
    rig.run(hobart(MON, 11, 0))
    assert len(deleted) == count  # once, not every minute


@pytest.mark.parametrize("cmd, paused", [("8", True), ("9", False), ("16", False), (8, True)])
def test_the_pause_flag_needs_the_off_mode_as_documented(factory, cmd, paused):
    bridge = importlib.import_module(factory().__class__.__module__)
    result = {**STATUS, "Cmd": cmd, "NonVolatileErrors": "2", "Tmec_SW_Version": "07.00.09.06"}
    values = bridge.optional_telemetry(result)
    assert values["protective_pause"] is paused and values["non_volatile_errors"] == 2


def test_a_pause_flag_without_off_is_shown_not_hidden():
    values = decode(volatile_errors=0, non_volatile_errors=2, protective_pause=False)
    state, lines = telemetry.errors(values)
    assert state == "unknown flag" and "does not report Off" in lines[0]
