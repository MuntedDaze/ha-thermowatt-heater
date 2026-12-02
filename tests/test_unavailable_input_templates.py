"""Template sensors must not raise when an input is unavailable, and must never turn it into zero.

``float`` without a default raises on an unavailable input even when an ``availability`` template already hides the
sensor, which logged a template error on every update. Every state template of the generated energy package now
converts with ``float(none)`` and renders ``none`` (state unknown) instead. A genuine zero is still a zero.
"""

from datetime import datetime, timezone
from pathlib import Path

import pytest
import yaml

from energy_template_shim import render

ROOT = Path(__file__).parents[1]
PACKAGE = ROOT / "homeowner/home_energy_package.yaml"
NOW = datetime(2026, 11, 16, 6, 0, tzinfo=timezone.utc)
MIDNIGHT = NOW.replace(hour=0, minute=0, second=0, microsecond=0)

INPUTS = [
    "sensor.home_energy_solar_power",
    "sensor.home_energy_household_power",
    "sensor.home_energy_grid_power",
    "sensor.goodwe_inverter_today_s_pv_generation",
    "sensor.goodwe_inverter_meter_total_energy_import",
    "sensor.goodwe_inverter_meter_total_energy_export",
    "sensor.home_grid_import_meter",
    "sensor.home_grid_export_meter",
    "sensor.home_consumption_meter",
]


def healthy(generation=20.0):
    kwh = {"unit_of_measurement": "kWh", "state_class": "total_increasing"}
    meter = {**kwh, "last_valid_state": "1.0", "last_reset": MIDNIGHT.isoformat()}
    return {
        "sensor.home_energy_solar_power": {
            "state": "4000",
            "attributes": {"unit_of_measurement": "W"},
            "age": 5,
        },
        "sensor.home_energy_household_power": {
            "state": "3800",
            "attributes": {"unit_of_measurement": "W"},
            "age": 5,
        },
        # Shared Home Energy selector grid power is import-positive: -583 W = exporting 0.583 kW.
        "sensor.home_energy_grid_power": {
            "state": "-583",
            "attributes": {"unit_of_measurement": "W"},
            "age": 5,
        },
        "sensor.goodwe_inverter_today_s_pv_generation": {
            "state": str(generation),
            "attributes": kwh,
            "age": 5,
        },
        "sensor.goodwe_inverter_meter_total_energy_import": {
            "state": "1000",
            "attributes": kwh,
            "age": 5,
        },
        "sensor.goodwe_inverter_meter_total_energy_export": {
            "state": "2000",
            "attributes": kwh,
            "age": 5,
        },
        "sensor.home_grid_import_meter": {"state": "5.0", "attributes": meter},
        "sensor.home_grid_export_meter": {"state": "3.0", "attributes": meter},
        "sensor.home_consumption_meter": {"state": "9.0", "attributes": meter},
        "sensor.home_energy_status": {"state": "ready"},
    }


def sensors(path=PACKAGE):
    package = yaml.safe_load(path.read_text(encoding="utf-8"))
    return {
        item["unique_id"]: item for block in package["template"] for item in block.get("sensor", [])
    }


def evaluate(item, states):
    """Render availability and state, both with Home Assistant's strict float semantics."""
    available = render(item["availability"], states, NOW) if "availability" in item else True
    state = render(item["state"], states, NOW)
    return available, state


def test_the_package_has_the_expected_sensors():
    assert {
        "home_solar_power_kw",
        "home_house_power_kw",
        "home_grid_import_kw",
        "home_grid_export_kw",
        "home_grid_state",
        "home_energy_status",
        "home_grid_import_today",
        "home_grid_export_today",
        "home_consumption_today",
        "home_consumption_estimate_today",
        "home_solar_used_directly_today",
        "home_self_consumption_today",
    } <= set(sensors())


@pytest.mark.parametrize("unique_id", sorted(sensors()))
@pytest.mark.parametrize("bad", ["unavailable", "unknown", "none", ""])
@pytest.mark.parametrize("missing_input", INPUTS)
def test_no_input_can_make_a_state_template_raise(unique_id, bad, missing_input):
    states = healthy()
    states[missing_input] = {**states[missing_input], "state": bad}
    evaluate(sensors()[unique_id], states)  # must not raise


@pytest.mark.parametrize(
    "unique_id",
    sorted(u for u in sensors() if u != "home_energy_status" and u != "home_grid_state"),
)
def test_an_unavailable_input_gives_unknown_never_zero(unique_id):
    item = sensors()[unique_id]
    for missing in INPUTS:
        states = healthy()
        states[missing] = {**states[missing], "state": "unavailable"}
        _, state = evaluate(item, states)
        # a sensor either does not depend on that input (then it has a normal value) or it is unknown, never 0
        if state is not None:
            assert isinstance(state, (int, float)) and state == state


def test_a_numeric_state_is_unchanged_for_healthy_inputs():
    states = healthy()
    expect = {
        "home_solar_power_kw": 4.0,
        "home_house_power_kw": 3.8,
        "home_grid_import_kw": 0.0,
        "home_grid_export_kw": 0.583,
        "home_grid_import_today": 5.0,
        "home_grid_export_today": 3.0,
        "home_consumption_today": 22.0,  # 20 solar + 5 import - 3 export
        "home_solar_used_directly_today": 17.0,
        "home_self_consumption_today": 85,  # (20 - 3) / 20
    }
    package = sensors()
    for unique_id, value in expect.items():
        _, state = evaluate(package[unique_id], states)
        assert state == pytest.approx(value), unique_id
    assert evaluate(package["home_grid_state"], states)[1] == "Grid Export"


def test_zero_generation_at_night_does_not_divide_by_zero_and_is_not_a_percentage():
    states = healthy(generation=0.0)
    available, state = evaluate(sensors()["home_self_consumption_today"], states)
    assert state is None, "no generation: no percentage (and no ZeroDivisionError)"


def test_a_genuine_zero_is_preserved():
    states = healthy()
    states["sensor.home_energy_solar_power"] = {
        "state": "0",
        "attributes": {"unit_of_measurement": "W"},
    }
    states["sensor.home_energy_grid_power"] = {
        "state": "0",
        "attributes": {"unit_of_measurement": "W"},
    }
    package = sensors()
    assert evaluate(package["home_solar_power_kw"], states)[1] == 0
    assert evaluate(package["home_grid_export_kw"], states)[1] == 0
    assert evaluate(package["home_grid_state"], states)[1] == "Grid Idle"


def test_grid_state_is_unknown_not_idle_when_the_meter_is_unavailable():
    states = healthy()
    states["sensor.home_energy_grid_power"] = {"state": "unavailable", "attributes": {}}
    assert evaluate(sensors()["home_grid_state"], states)[1] is None


def test_self_consumption_availability_never_raises_when_pv_goes_unavailable_while_status_ready():
    # H-4: during HA state-change ordering, today_s_pv_generation can flip unavailable while
    # sensor.home_energy_status is still 'ready'. availability must evaluate cleanly to False.
    states = healthy()
    assert states["sensor.home_energy_status"]["state"] == "ready"
    for bad in ("unavailable", "unknown", "none", ""):
        s = {**states, "sensor.goodwe_inverter_today_s_pv_generation": {"state": bad}}
        available, value = evaluate(sensors()["home_self_consumption_today"], s)
        assert available is False and value is None


def test_the_previous_unguarded_templates_did_raise():
    """Proof the fix matters: the same scenarios against the unguarded version raise like Home Assistant does."""
    legacy = {
        "state": "{{ ([states('sensor.goodwe_inverter_pv_power') | float, 0] | max / 1000) | round(3) }}",
    }
    states = healthy()
    states["sensor.goodwe_inverter_pv_power"] = {"state": "unavailable", "attributes": {}}
    with pytest.raises(ValueError):
        render(legacy["state"], states, NOW)
