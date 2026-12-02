"""Evaluate every generated panel card with synthetic states and write panels.json for harness_pages.html.

    python tests/js/preview/make_panels.py            (from the repository root, test dependencies on PYTHONPATH)

Development tool, not part of the install. The states are synthetic; the point is to look at the real card code
laying out the real generated templates. Native cards (tiles, history graphs, the logbook) are Home Assistant's own
and are not drawn by the harness.
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT), str(ROOT / "tools"), str(ROOT / "tests")]

import build_home_dashboard as build  # noqa: E402
import test_home_dashboard as T  # noqa: E402

data, ent = build.build_dashboard(custom=True)
ids = {name: eid for eid, name in ent.thermowatt_names.items()}


def views(title):
    return next(v for v in data["views"] if v["title"] == title)


def panels(view):
    return [c for c in T.walk(view) if c.get("type") == T.PANEL]


def model(card, states):
    out = {k: v for k, v in card.items() if k not in ("template", "type")}
    if card.get("template"):
        out["model"] = T.panel_json(card, states)
    return {"type": card["type"], **out}


A = lambda state, **attrs: {"state": state, "attributes": attrs}  # noqa: E731
hw_base = {
    **T.SHIM_ENTITIES,
    ids["Hot water measured element state"]: "off",
    ids["Hot water meter quality"]: "missing",
    ids["Measured surplus excluding element"]: "2.4",
    ids["Enable optional solar boost"]: "on",
    ids["Solar boost reason"]: A(
        "forecast_doubts_sun_needs_longer_surplus",
        why="The forecast doubts the sun, so it waits for 30 minutes of measured surplus.",
    ),
    ids["Automatic control reason"]: A("baseline_45", why="Holding the 45 degree baseline."),
    ids["Commands in last 24 hours"]: "3",
    ids["Cloud requests in last 24 hours"]: "31",
    ids["Cloud poll interval"]: "1200",
    "sensor.hot_water_meter_power": "0.0",
    "sensor.home_hot_water_meter": "1.254",
}
hw_on = {
    **hw_base,
    ids["Hot water measured element state"]: "on",
    ids["Solar boost status"]: "boosting",
    ids["Solar boost reason"]: A(
        "boost_active", why="Boosting to 70 degrees on measured solar surplus."
    ),
    "sensor.hot_water_meter_power": "3070.2",
}
decision = A("peak_no_grid_heating", why="Peak: no grid heating.")
diag = {
    **hw_base,
    ids["Decision code"]: decision,
    ids["Current heating plan"]: "Heat to 62 °C before 16:00",
    ids["Next heating start"]: "2026-11-22T23:00:00+11:00",
    ids["Last command result"]: "confirmed",
}


def bath(name, shower, hum, temp, fan_on, towel_on, left, reason, fan_summary, towel_summary):
    p = f"tapo_smart_controller_{name}"
    return {
        f"sensor.{p}_humidity": hum,
        f"sensor.{p}_temperature": temp,
        f"binary_sensor.{p}_shower_detected": shower,
        f"sensor.{p}_background_humidity": "52",
        f"sensor.{p}_fan_status": A("extracting", reason=reason),
        f"binary_sensor.{p}_fan_running": A(fan_on, summary=fan_summary),
        f"binary_sensor.{p}_towel_rail_heating": A(towel_on, summary=towel_summary),
        f"sensor.{p}_towel_rail_remaining_time": A(left, waiting_for_off_peak=False),
    }


bath_states = {
    **bath(
        "main_bathroom",
        "on",
        "74",
        "25.1",
        "on",
        "off",
        "—",
        "Extracting shower moisture (74.0% vs 52.0% background, 18% cleared).",
        "On for 6 min",
        "Off",
    ),
    **bath(
        "ensuite",
        "off",
        "55",
        "22.4",
        "off",
        "on",
        "2h 53m",
        "Idle: humidity is near the learned background.",
        "Off",
        "On, 2 h 53 min left",
    ),
}
energy_states = {
    T.STATUS: "ready",
    "sensor.home_consumption_today": "14.834",
    "sensor.home_solar_used_directly_today": "7.39",
    "sensor.home_self_consumption_today": "80.2",
}
system_ok = {
    "sensor.thermann_shadow_controller_fault": "none",
    "sensor.thermann_shadow_cloud_health": "ok",
    T.CONTROL: "observing",
    "sensor.tapo_smart_controller_electricity_tariff_status": "off_peak",
    "sensor.tapo_smart_controller_active_health_warnings": "0",
    "binary_sensor.tapo_smart_controller_controller_health_problem": "off",
    "binary_sensor.tapo_smart_controller_simulation_mode_active": "off",
}
doors = {
    "sensor.tapo_smart_controller_garage_door_position": "Closed",
    "sensor.tapo_smart_controller_garage_door_status": A(
        "confirmed_closed", summary="Closed — closed-position contact is made"
    ),
    "binary_sensor.tapo_smart_controller_front_door_open": "off",
    "sensor.tapo_smart_controller_front_door_lock_status": A(
        "lock_integration_unavailable",
        summary="Closed — lock status not available through Home Assistant",
    ),
}

out = []
hw_cards = panels(views("Hot water"))
out.append(
    {
        "page": "Hot water (idle, boost waiting)",
        "cards": [model(hw_cards[0], hw_base), model(hw_cards[1], diag)],
    }
)
out.append({"page": "Hot water (element heating)", "cards": [model(hw_cards[0], hw_on)]})
b_cards = panels(views("Bathrooms"))
out.append({"page": "Bathrooms", "cards": [model(c, bath_states) for c in b_cards]})
out.append({"page": "Energy", "cards": [model(panels(views("Energy"))[0], energy_states)]})
out.append({"page": "Doors", "cards": [model(panels(views("Doors"))[0], doors)]})
sys_cards = panels(views("System"))
out.append({"page": "System", "cards": [model(c, system_ok) for c in sys_cards]})
target = Path(__file__).with_name("panels.json")
target.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding="utf-8")
print("wrote", target, [(p["page"], len(p["cards"])) for p in out])
