"""Write the data the visual dashboard harness needs: the generated views, synthetic entity states for a scenario,
and every server-side template rendered against those states.

    python tests/js/preview/make_dashboard_data.py OUT_DIR [scenario ...]      (from the repository root,
                                                                                 test dependencies installed)

Development tool, not part of the install. The states are SYNTHETIC (they mimic the shape of the real system); the
point is to look at the real card code laying out the real generated dashboard. Scenarios: night (the 00:48
screenshots), midday (export and element heating), faults (problems, unknown and stale data), unknown (nothing
reports), long (long names, many lights, no history).
"""

import json
import sys
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT), str(ROOT / "tools"), str(ROOT / "tests")]

import build_home_dashboard as build  # noqa: E402
from energy_template_shim import render  # noqa: E402

HOBART = ZoneInfo("Australia/Hobart")
NOWS = {
    "night": datetime(2026, 12, 3, 0, 50, tzinfo=HOBART),
    "midday": datetime(2026, 12, 2, 12, 40, tzinfo=HOBART),
    "faults": datetime(2026, 12, 2, 19, 15, tzinfo=HOBART),
    "unknown": datetime(2026, 12, 2, 19, 15, tzinfo=HOBART),
    "long": datetime(2026, 12, 2, 12, 40, tzinfo=HOBART),
    "deferred": datetime(2026, 12, 2, 19, 15, tzinfo=HOBART),
}


def A(state, **attrs):
    return {"state": state, "attributes": attrs}


def household_states(s, scenario, now):
    """The household automation package's helpers and timers (synthetic values), and the tariff sensors."""
    evening = scenario == "deferred"
    for key, state in (
        ("lamps_auto", "on"),
        ("outside_auto", "on"),
        ("toilet_auto", "on"),
        ("toilet_night_on", "on"),
        ("door_alert", "on"),
        ("door_alert_ring", "on"),
    ):
        s[f"input_boolean.household_{key}"] = A(state)
    for key, state, low, high, step in (
        ("lamps_on_offset", -60, -180, 180, 5),
        ("lamps_off_offset", 0, -180, 180, 5),
        ("outside_off_delay", 2, 1, 30, 1),
        ("outside_override_minutes", 30, 0, 240, 5),
        ("toilet_off_delay", 2, 1, 30, 1),
        ("toilet_override_minutes", 10, 0, 240, 5),
        ("door_alert_delay", 10, 1, 120, 1),
    ):
        s[f"input_number.household_{key}"] = A(str(float(state)), min=low, max=high, step=step)
    s["input_select.household_outside_hours_mode"] = A(
        "Sunset to sunrise", options=["Sunset to sunrise", "Set times"]
    )
    for key, state in (
        ("outside_start", "18:00:00"),
        ("outside_end", "06:00:00"),
        ("door_alert_start", "21:00:00"),
        ("door_alert_end", "08:00:00"),
    ):
        s[f"input_datetime.household_{key}"] = A(state)
    s["input_text.household_door_alert_phone"] = A("notify.persistent_notification")
    dark = scenario in ("night", "deferred", "faults", "unknown")
    s["binary_sensor.household_lamp_hours"] = A("on" if dark and scenario != "night" else "off")
    s["binary_sensor.household_outside_light_hours"] = A("on" if dark else "off")

    def timer(name, seconds):
        if not seconds:
            s[f"timer.household_{name}"] = A("idle")
        else:
            s[f"timer.household_{name}"] = A(
                "active", finishes_at=(now + timedelta(seconds=seconds)).isoformat()
            )

    timer("outside_off", 95 if evening else 0)
    timer("outside_override", 0)
    timer("toilet_off", 0)
    timer("toilet_override", 480 if evening else 0)
    peak = scenario in ("deferred", "faults", "unknown")
    change = now.replace(hour=21, minute=0) if peak else now.replace(hour=16, minute=0)
    if change <= now:
        change += timedelta(days=1)
    s["sensor.thermann_shadow_current_tariff"] = A("peak" if peak else "off_peak")
    s["sensor.thermann_shadow_current_import_price"] = A("0.361878" if peak else "0.1702")
    s["sensor.thermann_shadow_next_tariff_change"] = A(change.isoformat())


def override_state(s, tw, scenario, now):
    """The override sensor: an active free window at midday, a scheduled one at night, a missed one."""

    def record(start, end, permission="free_window", reason="Free electricity offer"):
        return {
            "id": start.isoformat(),
            "target_c": 70,
            "permission": permission,
            "start": start.isoformat(),
            "end": end.isoformat(),
            "returns_to_normal_at": (end - timedelta(minutes=2)).isoformat(),
            "reason": reason,
            "applied": True,
            "blocked": None,
        }

    start = now.replace(hour=11, minute=0)
    tomorrow = start + timedelta(days=1)
    state, attributes = "none", {"scheduled": [], "recent": [], "restore_pending": False}
    if scenario == "midday":
        state, attributes["active"] = "active", record(start, start + timedelta(hours=3))
        attributes["scheduled"] = [
            record(tomorrow, tomorrow + timedelta(hours=3), "paid_grid", "Visitors")
        ]
        s[tw("Hot water operating mode")] = A("guest")
        s[tw("Thermann target")] = s[tw("Desired thermostat temperature")] = A("70")
    elif scenario == "night":
        state = "scheduled"
        attributes["scheduled"] = [record(start, start + timedelta(hours=3))]
    elif scenario == "faults":
        attributes["recent"] = [
            {
                **record(start, start + timedelta(hours=3)),
                "status": "missed",
                "outcome": "home_assistant_was_not_running",
                "ended_at": (start + timedelta(hours=3)).isoformat(),
            }
        ]
    s[tw("Hot water override")] = A(state, **attributes)


def build_states(ids, scenario):
    """entity id -> {state, attributes}. `ids` maps a Thermowatt display name to its entity id."""
    night = scenario == "night"
    sun = scenario in ("midday", "long")
    s = {}
    tw = lambda name: ids[name]  # noqa: E731
    for entity in ids.values():
        if entity.startswith("button."):
            s[entity] = A("unknown")  # no previous press, as in Home Assistant
    # energy (shared Home Energy selector; grid is import-positive)
    solar, house, grid = (0, 659, 659) if night else (4210, 1420, -2790) if sun else (0, 980, 980)
    s["sensor.home_energy_solar_power"] = A(str(solar), unit_of_measurement="W")
    s["sensor.home_energy_household_power"] = A(str(house), unit_of_measurement="W")
    s["sensor.home_energy_grid_power"] = A(str(grid), unit_of_measurement="W")
    s["sensor.home_energy_source"] = A(
        "inverter", inverter_valid=True, hk1000_valid=True, reason="primary_valid"
    )
    s["sensor.home_energy_data_age"] = A("12", unit_of_measurement="s")
    s["sensor.goodwe_inverter_today_s_pv_generation"] = A(
        "21.4" if sun else "0.0", unit_of_measurement="kWh"
    )
    s["sensor.home_energy_status"] = A("ready")
    s["sensor.home_solar_used_directly_today"] = A(
        "9.8" if sun else "0.0", unit_of_measurement="kWh"
    )
    now = NOWS[scenario]
    s["sun.sun"] = A(
        "above_horizon" if sun else "below_horizon",
        next_setting=(now.replace(hour=20, minute=35) + timedelta(days=now.hour >= 21)).isoformat(),
        next_rising=(now.replace(hour=5, minute=30) + timedelta(days=now.hour >= 6)).isoformat(),
    )
    household_states(s, scenario, now)
    # hot water
    element_on = scenario == "midday"
    s[tw("Bottom temperature")] = A("43.0" if night else "58.4", unit_of_measurement="°C")
    s[tw("Status age")] = A("6" if scenario != "faults" else "58", unit_of_measurement="min")
    s[tw("Thermann mode")] = A("manual")
    s[tw("Thermann target")] = A("45" if night else "62")
    s[tw("Desired thermostat temperature")] = A("45" if night else "62")
    s[tw("Hot water operating mode")] = A("automatic")
    override_state(s, tw, scenario, now)
    s[tw("Current tariff")] = A("off_peak" if night or sun else "peak")
    s[tw("Solar boost status")] = A("Active" if element_on else "Waiting")
    s[tw("Solar boost reason")] = A(
        "boost_active" if element_on else "sustained_full_solar_required",
        why="Boosting to 70 °C on measured solar surplus."
        if element_on
        else "Waiting for about 3.0 kW of surplus solar (before the element) to hold for 10 minutes.",
        short="boosting" if element_on else "needs more surplus",
        blockers=[]
        if element_on
        else ["needs more surplus", "tank still warm", "waiting for probe"],
    )
    if scenario == "midday":  # an override is running, so no boost is evaluated
        s[tw("Solar boost status")] = A("Waiting")
        s[tw("Solar boost reason")] = A(
            "unknown",
            why="Automatic solar boosting is paused while your hot water override is in control. "
            "It carries on by itself when the override ends.",
            short="override running",
            superseded_by="12hr_override",
            blockers=[],
        )
    s[tw("Next intended action")] = A(
        "storage_70" if element_on else "baseline_45" if night else "normal_storage_62"
    )
    s[tw("Next cloud poll")] = A(
        "2026-12-03T01:00:00+11:00" if night else "2026-12-02T12:58:00+11:00"
    )
    s[build.integration_config.DEFAULT_SOURCES["last_poll"]] = A(
        "2026-12-03T00:42:00+11:00" if night else "2026-12-02T12:36:00+11:00"
    )
    s[tw("12hr Override ends")] = A("unknown")
    s[tw("Hot water measured element state")] = A("on" if element_on else "off")
    s[tw("Hot water meter quality")] = A("verified")
    s[tw("Measured surplus excluding element")] = A(
        "-0.6" if night else "3.4",
        current_kw=-0.6 if night else 3.6,
        lowest_kw=-0.9 if night else 2.3,
        required_kw=3.0,
        qualified_minutes=0 if night else 6,
        needed_minutes=10,
        qualified=False,
    )
    s[tw("Heater protective pause")] = A("no")
    s[tw("Heater error codes")] = A("none")
    s[tw("Heater antibacterial cycle")] = A("no")
    s[tw("Heater temperature unsettled")] = A("no")
    s[tw("Heater remote control")] = A("yes")
    s[tw("Heater ambient temperature")] = A("24")
    s[tw("Heater WiFi signal")] = A("-67")
    s[tw("Heater firmware")] = A("07.00.09.06")
    s[tw("Element starts in last 24 hours")] = A("17", observed_hours=23.8)
    s[tw("Short heating bursts in last 24 hours")] = A("11")
    s[tw("Enable optional solar boost")] = A("on")
    s[tw("Automatic heater control")] = A("on")
    s[tw("Automatic control reason")] = A(
        "baseline_45",
        why="Holding the baseline temperature." if night else "Heating to 62 °C on solar surplus.",
    )
    s[tw("Commands in last 24 hours")] = A(
        "4",
        allowance=12,
        essential_allowance=18,
        left_for_solar=8,
        next_returns_at="2026-12-03T07:58:00+11:00",
    )
    s[tw("Cloud requests in last 24 hours")] = A("81", budget=220, remaining=139)
    s[tw("Cloud poll interval")] = A("1020")
    s[tw("Current heating plan")] = A(
        "Maintain the normal night/weekend temperature." if night else "Heat to 62 °C before 16:00"
    )
    s[tw("Next heating start")] = A("unknown" if night else "2026-12-02T23:00:00+11:00")
    s[tw("Decision code")] = A("holding_baseline", why="Holding the baseline temperature.")
    s[tw("Last command result")] = A("confirmed")
    s[tw("Controller fault")] = A(
        "none",
        last_acknowledged_fault="command_not_applied",
        last_acknowledged_at="2026-11-26T23:04:00+11:00",
    )
    s[tw("Cloud health")] = A("ok")
    s[tw("Automatic control state")] = A("baseline_45" if night else "normal_storage_62")
    s["sensor.hot_water_meter_power"] = A("3068" if element_on else "0", unit_of_measurement="W")
    s["sensor.aircon_meter_power"] = A("0", unit_of_measurement="W")
    s["sensor.oven_meter_power"] = A("0", unit_of_measurement="W")
    s["sensor.home_hot_water_meter"] = A("10.8" if element_on else "0.0", unit_of_measurement="kWh")
    s["input_datetime.emhass_forecast_generated"] = A(
        "2026-12-03T00:44:00+11:00" if night else "2026-12-02T12:30:00+11:00"
    )
    s["sensor.p_pv_forecast"] = A(
        "2100",
        unit_of_measurement="W",
        forecast_generated_at="2026-12-02T12:30:00+11:00",
        forecasts=[
            {
                "date": f"2026-12-{d}T{h:02d}:00:00+11:00",
                "p_pv_forecast": str(
                    round(
                        max(0, 4300 * __import__("math").sin((h - 5.5) / 14.5 * 3.14159))
                        * (0.75 if d == "02" else 0.9)
                    )
                ),
            }
            for d in ("02", "03")
            for h in range(0, 24)
        ],
    )
    # Tapo
    tapo = "tapo_smart_controller"
    s[f"sensor.{tapo}_electricity_tariff_status"] = A("off_peak" if night or sun else "peak")
    s[f"sensor.{tapo}_active_health_warnings"] = A("0")
    s[f"binary_sensor.{tapo}_controller_health_problem"] = A("off")
    s[f"binary_sensor.{tapo}_simulation_mode_active"] = A("off")
    s[f"sensor.{tapo}_garage_door_position"] = A("Closed")
    s[f"sensor.{tapo}_garage_door_status"] = A(
        "closed", summary="Closed — closed-position contact only"
    )
    s[f"binary_sensor.{tapo}_front_door_open"] = A("off")
    s[f"sensor.{tapo}_front_door_lock_status"] = A(
        "unknown", summary="Closed — lock status unavailable"
    )
    for slug, _name, hum, temp, shower, fan_on, towel_on, left in (
        ("main_bathroom", "Main Bathroom", "50", "21.1", "off", "off", "off", 0),
        ("ensuite", "Ensuite", "57", "21.2", "off", "off", "on", 4380),
    ):
        if sun:
            hum, temp = ("74", "25.1") if slug == "main_bathroom" else (hum, temp)
            shower = "on" if slug == "main_bathroom" else "off"
            fan_on = "on" if slug == "main_bathroom" else "off"
        p = f"{tapo}_{slug}"
        s[f"sensor.{p}_humidity"] = A(hum, unit_of_measurement="%")
        s[f"sensor.{p}_temperature"] = A(temp, unit_of_measurement="°C")
        s[f"sensor.{p}_background_humidity"] = A(
            "48" if slug == "main_bathroom" else "54", unit_of_measurement="%"
        )
        s[f"binary_sensor.{p}_shower_detected"] = A(shower)
        s[f"binary_sensor.{p}_fan_running"] = A(
            fan_on,
            summary="Running — automatic: shower detected" if fan_on == "on" else "Off — normal",
        )
        s[f"binary_sensor.{p}_towel_rail_heating"] = A(
            towel_on,
            summary="Heating — 1h 13m left (automatic)"
            if towel_on == "on"
            else "Off — no drying scheduled",
            relay_mismatch=False,
            waiting_for_off_peak=False,
        )
        s[f"sensor.{p}_towel_rail_remaining_time"] = A(
            "1h 13m" if left else "0m", remaining_seconds=left, waiting_for_off_peak=False
        )
        s[f"sensor.{p}_fan_status"] = A(
            "idle", reason="Monitoring humidity for a fresh rise above background."
        )
        s[f"sensor.{p}_towel_rail_status"] = A("idle")
        s[f"switch.{p}_fan_manual_override"] = A(
            "off", configured_minutes=20, remaining_seconds=None
        )
        s[f"switch.{p}_towel_rail_manual_override"] = A("off")
        s[f"number.{p}_manual_fan_duration"] = A("20.0", unit_of_measurement="min")
        s[f"number.{p}_towel_drying_duration"] = A("4.0", unit_of_measurement="h")
    # original device entities and door contacts (history only)
    s["binary_sensor.garage_door"] = A("off")
    s["binary_sensor.front_door_door"] = A("off")
    # weather
    s["weather.home"] = A("cloudy", temperature=12.8, precipitation=1.9, supported_features=1)
    for light, name, on in (
        ("dining_room_light", "Dining room", True),
        ("living_room_light", "Living room", True),
        ("bubble_lamp", "Bubble lamp", True),
    ):
        s[f"light.{light}"] = A(
            "on" if on else "off",
            friendly_name=name,
            supported_color_modes=["brightness"],
            brightness=255,
        )
    # lights switched by relays: switches the owner has labelled as lights
    if scenario in ("midday", "faults", "deferred"):
        for key, name, on in (
            ("toilet_main_light", "Toilet", False),
            ("garage_outside_lights", "Garage outside", True),
            ("front_door_light", "Front door outside", scenario != "faults"),
        ):
            state = (
                "unavailable"
                if scenario == "faults" and key == "toilet_main_light"
                else "on"
                if on
                else "off"
            )
            s[f"switch.{key}"] = A(state, friendly_name=name, harness_labels=["show_as_light"])
    # camera lights (never on the dashboard) and the controller's verified tariff settings
    for camera in ("camera_a", "camera_b"):
        for kind in ("infrared", "illuminator"):
            s[f"light.{camera}_{kind}"] = A("on", friendly_name=f"{camera} {kind}")
    for name, value in (
        ("Tariff verification", "verified"),
        ("Tariff periods mode", "aurora_93"),
        ("Tariff clock", "standard"),
        ("Use peak periods on weekends", "off"),
        ("Peak morning start", "07:00:00"),
        ("Peak morning end", "10:00:00"),
        ("Peak evening start", "16:00:00"),
        ("Peak evening end", "21:00:00"),
        ("Off-peak import price", "0.1702"),
        ("Peak import price", "0.361878"),
        ("Configured feed in rate", "0.09276"),
        ("Export compensation", "0.09276"),
    ):
        s[tw(name)] = A(value)
    if sun:
        s["light.living_room_light"] = A(
            "off", friendly_name="Living room", supported_color_modes=["brightness"]
        )
        s[f"sensor.{tapo}_main_bathroom_fan_status"] = A("shower_active")
    # evening schedule automations
    s["automation.evening_lights_on"] = A("on")
    s["automation.evening_lights_off"] = A("on")
    if scenario == "faults":
        s[tw("Controller fault")] = A("command_not_applied", last_acknowledged_fault="none")
        s[tw("Automatic control state")] = A("fault_locked")
        s[tw("Cloud health")] = A("backoff")
        s[f"binary_sensor.{tapo}_controller_health_problem"] = A("on")
        s[f"sensor.{tapo}_active_health_warnings"] = A("2")
        s["sensor.home_energy_source"] = A(
            "hk1000",
            inverter_valid=False,
            hk1000_valid=True,
            reason="primary_recovering",
            recovery_hold_remaining_s=180,
        )
        s["sensor.hot_water_meter_power"] = A("unavailable")
        s[tw("Heater protective pause")] = A("yes")
        s[tw("Thermann mode")] = A("Off")  # how a paused heater reports itself
        s[tw("Heater error codes")] = A("E2, unknown flag")
        s[tw("Element starts in last 24 hours")] = A("unknown")
        s[tw("Short heating bursts in last 24 hours")] = A("unknown")
        s[f"sensor.{tapo}_garage_door_position"] = A("Not closed")
        s[f"binary_sensor.{tapo}_front_door_open"] = A("on")
        s["light.bubble_lamp"] = A("unavailable", friendly_name="Bubble lamp")
        s[f"sensor.{tapo}_ensuite_fan_status"] = A("fault_relay")
        s[f"binary_sensor.{tapo}_main_bathroom_towel_rail_heating"] = A("unavailable")
        s[f"sensor.{tapo}_main_bathroom_humidity"] = A("unavailable")
    if scenario == "deferred":
        prefix = "tapo_smart_controller_main_bathroom"
        s[f"switch.{prefix}_towel_rail_manual_override"] = A("on")
        s[f"binary_sensor.{prefix}_towel_rail_heating"] = A("off")
        s[f"sensor.{prefix}_towel_rail_remaining_time"] = A(
            "3h 10m", waiting_for_off_peak=True, remaining_seconds=11400
        )
        s[f"sensor.{prefix}_towel_rail_status"] = A("waiting_off_peak")
    if scenario == "unknown":
        for key in list(s):
            if key.startswith(
                (
                    "sensor.thermann",
                    "switch.thermann",
                    "number.thermann",
                    "select.thermann",
                    "time.thermann",
                    "light.",
                    "binary_sensor.tapo",
                    "sensor.tapo",
                    "sensor.home_energy_source",
                    "sensor.hot_water",
                    "sensor.aircon",
                    "sensor.oven",
                )
            ):
                s[key] = A("unavailable")
    if scenario == "long":
        s["light.l_long"] = A(
            "on",
            friendly_name="Upstairs landing ceiling pendant light (north)",
            supported_color_modes=["brightness"],
            brightness=140,
        )
        for i in range(9):
            s[f"light.l{i}"] = A(
                "on" if i % 2 else "off",
                friendly_name=[
                    "Study",
                    "Hall",
                    "Kitchen",
                    "Deck",
                    "Garden",
                    "Porch",
                    "Pantry",
                    "Laundry",
                    "Verandah",
                ][i],
                supported_color_modes=["brightness"],
                brightness=200,
            )
    return s


def walk(node):
    if isinstance(node, dict):
        yield node
        for value in node.values():
            yield from walk(value)
    elif isinstance(node, list):
        for value in node:
            yield from walk(value)


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    scenarios = sys.argv[2:] or list(NOWS)
    data, ent = build.build_dashboard(custom=True)
    ids = {name: eid for eid, name in ent.thermowatt_names.items()}
    (out / "dashboard.json").write_text(json.dumps(data), encoding="utf-8")
    for scenario in scenarios:
        now = NOWS[scenario]
        states = build_states(ids, scenario)
        rendered = {}
        for node in walk(data):
            tpl = node.get("template")
            if isinstance(tpl, str) and tpl not in rendered:
                try:
                    result = render(tpl, states, now)
                    rendered[tpl] = result if isinstance(result, dict) else json.loads(result)
                except Exception as error:  # a template that fails is reported, not hidden
                    rendered[tpl] = {"__error": f"{type(error).__name__}: {error}"}
        payload = {
            "scenario": scenario,
            "now": now.isoformat(),
            "states": states,
            "rendered": rendered,
        }
        (out / f"{scenario}.json").write_text(json.dumps(payload), encoding="utf-8")
        failed = [k[:60] for k, v in rendered.items() if isinstance(v, dict) and "__error" in v]
        print(scenario, "templates", len(rendered), "failed", len(failed), failed[:2])


if __name__ == "__main__":
    main()
