"""The controller explains its own decisions: no blank "why", no frontend guessing.

Every reason code the policy can publish has a plain-language sentence owned by
``presentation.REASON_TEXT``. The reason sensors expose it as the ``why`` attribute.
"""

import ast
from datetime import timedelta
import importlib
from pathlib import Path
import re
import sys
from types import ModuleType

import pytest

from test_integration_0_9_0 import MON, Rig, hobart
from test_shadow_model import m

presentation = importlib.import_module(f"{m.__package__}.presentation")
PKG = Path(__file__).parents[1] / "custom_components/thermann_shadow"
SOURCE = (PKG / "simple_policy.py").read_text(encoding="utf-8")


def emitted_codes():
    tree = ast.parse(SOURCE)
    boost = set(re.findall(r'reject\("([a-z0-9_]+)"\)', SOURCE)) | {
        "useful_solar_value_exceeds_margin",
        "disabled",
        "not_qualified",
        "grid_measurement_missing",
        "heater_meter_switching_transition",
        "fresh_grid_inverter_and_house_readings_required",
        "inverter_or_house_reading_implausible",
        "export_exceeds_measured_inverter_output",
        "grid_sign_or_whole_house_balance_inconsistent",
    }
    decisions = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            fn = (
                node.func.id
                if isinstance(node.func, ast.Name)
                else (node.func.attr if isinstance(node.func, ast.Attribute) else "")
            )
            if fn in ("Decision", "_send"):
                idx = 1 if fn == "Decision" else 2
                if len(node.args) > idx and isinstance(node.args[idx], ast.Constant):
                    if isinstance(node.args[idx].value, str):
                        decisions.add(node.args[idx].value)
                for kw in node.keywords:
                    if (
                        kw.arg == "reason"
                        and isinstance(kw.value, ast.Constant)
                        and isinstance(kw.value.value, str)
                    ):
                        decisions.add(kw.value.value)
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if (
                    isinstance(t, ast.Subscript)
                    and isinstance(t.slice, ast.Constant)
                    and t.slice.value == "boost_reason"
                    and isinstance(node.value, ast.Constant)
                    and isinstance(node.value.value, str)
                ):
                    boost.add(node.value.value)
    decisions |= set(re.findall(r'return [^\n,]+,\s*"([a-z0-9_]+)",\s*\d', SOURCE))
    decisions |= set(re.findall(r'\(\s*[a-z_]+,\s*"([a-z0-9_]+)",\s*\d+,', SOURCE))
    decisions |= set(
        re.findall(r'"(storage_target_reached|storage_within_thermostat_band)"', SOURCE)
    )
    decisions |= set(re.findall(r'"(storage_target_may_be_missed|storage_latest_start)"', SOURCE))
    decisions |= set(re.findall(r'"(weekday_direct_solar_boost|weekday_solar_boost)"', SOURCE))
    return boost, decisions


def controller_reason_codes():
    tree = ast.parse((PKG / "controller.py").read_text(encoding="utf-8"))
    codes = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Attribute) and t.attr == "reason":
                    vals = (
                        (node.value.body, node.value.orelse)
                        if isinstance(node.value, ast.IfExp)
                        else (node.value,)
                    )
                    for val in vals:
                        if isinstance(val, ast.Constant) and isinstance(val.value, str):
                            codes.add(val.value)
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "append"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
            and "_" in node.args[0].value
        ):
            codes.add(node.args[0].value)
    return codes


def test_every_code_the_policy_can_publish_has_an_explanation():
    boost, decisions = emitted_codes()
    assert len(boost) >= 12 and len(decisions) >= 30, "extraction found too few codes"
    missing = sorted(c for c in boost | decisions if c not in presentation.REASON_TEXT)
    assert not missing, f"codes without an explanation: {missing}"


def test_explain_is_never_blank_and_never_invents_a_reason():
    for code in presentation.REASON_TEXT:
        assert presentation.explain(code).strip()
    assert presentation.explain(None) == "No decision has been reported yet."
    assert presentation.explain("unavailable") == "No decision has been reported yet."
    fallback = presentation.explain("some_future_code")
    assert fallback == "Controller reason code: some_future_code."


def test_boost_waiting_text_uses_the_live_thresholds():
    text = presentation.explain("sustained_full_solar_required", 3.3, 10, 30)
    assert "3.3 kW" in text and "10 minutes" in text
    longer = presentation.explain("forecast_doubts_sun_needs_longer_surplus", 3.3, 10, 30)
    assert "30 minutes" in longer
    # No numbers supplied: the text stays grammatical and makes no numeric claim.
    plain = presentation.explain("sustained_full_solar_required")
    assert "{" not in plain and "None" not in plain


def test_reason_text_does_not_reopen_settled_policy_or_certify_the_tank():
    joined = " ".join(presentation.REASON_TEXT.values()).lower()
    for phrase in ("legionella", "antibacterial", "hygiene", "safe to drink", "whole tank"):
        assert phrase not in joined


def test_reason_sensors_publish_a_why_attribute(tmp_path, monkeypatch):
    rig = Rig(tmp_path, monkeypatch, hobart(MON, 12, 0), reading=55, mode="Manual", setpoint=62)
    rig.enable()
    rig.run(hobart(MON, 12, 0) + timedelta(minutes=2))

    sensor_stub = ModuleType("homeassistant.components.sensor")
    sensor_stub.SensorDeviceClass = type(
        "SensorDeviceClass", (), {"ENUM": "enum", "TIMESTAMP": "ts", "DURATION": "dur"}
    )
    sensor_stub.SensorEntity = type("SensorEntity", (), {})
    sensor_stub.SensorEntityDescription = lambda **kw: kw
    sensor_stub.SensorStateClass = type("SensorStateClass", (), {"MEASUREMENT": "measurement"})
    dev_stub = ModuleType("homeassistant.helpers.device_registry")
    dev_stub.DeviceInfo = lambda **kw: kw
    monkeypatch.setitem(sys.modules, "homeassistant.components.sensor", sensor_stub)
    monkeypatch.setitem(sys.modules, "homeassistant.helpers", ModuleType("homeassistant.helpers"))
    monkeypatch.setitem(sys.modules, "homeassistant.helpers.device_registry", dev_stub)
    monkeypatch.delitem(sys.modules, f"{m.__package__}.sensor", raising=False)
    sensor_mod = importlib.import_module(f"{m.__package__}.sensor")

    for key in ("boost_reason", "controller_reason"):
        sensor = sensor_mod.ControllerSensor(rig.runtime, rig.entry, key, key, None)
        attrs = sensor.extra_state_attributes
        assert attrs["why"].strip(), f"{key}: blank why"
        assert attrs["explanation"], "the static help text is kept"
        code = sensor.native_value
        if code in presentation.REASON_TEXT:
            assert attrs["why"] != f"Controller reason code: {code}."
    # A sensor that is not a reason sensor carries no `why`.
    other = sensor_mod.ControllerSensor(rig.runtime, rig.entry, "fault", "Controller fault", None)
    assert "why" not in (other.extra_state_attributes or {})


@pytest.mark.parametrize(
    "code", ["sustained_full_solar_required", "boost_value_below_switching_margin"]
)
def test_boost_texts_describe_a_wait_not_a_fault(code):
    text = presentation.explain(code, 3.3, 10, 30).lower()
    assert "fault" not in text and "error" not in text


def test_every_boost_reason_has_a_short_phrase_for_compact_displays():
    boost, _ = emitted_codes()
    missing = sorted(c for c in boost if presentation.short_reason(c) is None)
    assert not missing, missing
    assert (
        presentation.short_reason(None) is None and presentation.short_reason("future_code") is None
    )
    assert all(len(p) <= 24 for p in presentation.REASON_SHORT.values()), "short means short"


def test_every_controller_reason_has_plain_language_explanation():
    codes = controller_reason_codes()
    assert len(codes) >= 25
    missing = sorted(c for c in codes if presentation.explain(c) == f"Controller reason code: {c}.")
    assert not missing, f"controller codes falling back to raw code: {missing}"


def test_explanations_match_actual_meaning_and_context():
    # owner_override is Hold or external app change, NEVER the 12-hour override.
    owner_text = presentation.explain("owner_override").lower()
    assert "12-hour" not in owner_text and "hold" in owner_text
    # 12hr_override (the code is kept for compatibility) is now any duration.
    assert "hot water override" in presentation.explain("12hr_override").lower()
    # holiday and peak_command_reserved are real decisions, not raw fallbacks.
    assert "holiday" in presentation.explain("holiday").lower()
    assert "peak" in presentation.explain("peak_command_reserved").lower()
    # not_qualified is the default boost_reason during active solar sessions; never claim boost is ending.
    nq = presentation.explain("not_qualified").lower()
    assert "ending" not in nq and "no longer" not in nq
    # Prefix-handled dynamic codes produce readable sentences, not raw code fallbacks.
    for dyn in ("confirming_off", "confirming_storage", "cloud_health_degraded"):
        text = presentation.explain(dyn)
        assert not text.startswith("Controller reason code:")
        assert "_" not in text
