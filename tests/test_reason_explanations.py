"""The controller explains its own decisions: no blank "why", no frontend guessing.

Every reason code the policy can publish has a plain-language sentence owned by
``presentation.REASON_TEXT``. The reason sensors expose it as the ``why`` attribute.
"""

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
SOURCE = (
    Path(__file__).parents[1] / "custom_components/thermann_shadow/simple_policy.py"
).read_text(encoding="utf-8")


def emitted_codes():
    boost = set(re.findall(r'reject\("([a-z0-9_]+)"\)', SOURCE))
    decisions = set(re.findall(r'Decision\([^,\n]+,\s*"([a-z0-9_]+)"', SOURCE))
    decisions |= set(re.findall(r'return [^\n,]+,\s*"([a-z0-9_]+)",\s*\d', SOURCE))
    decisions |= set(re.findall(r'\(\s*[a-z_]+,\s*"([a-z0-9_]+)",\s*\d+,', SOURCE))
    # codes the policy chooses between with a conditional expression
    decisions |= set(
        re.findall(r'"(storage_target_reached|storage_within_thermostat_band)"', SOURCE)
    )
    decisions |= set(re.findall(r'"(storage_target_may_be_missed|storage_latest_start)"', SOURCE))
    decisions |= set(re.findall(r'"(weekday_direct_solar_boost|weekday_solar_boost)"', SOURCE))
    return boost | {"useful_solar_value_exceeds_margin", "disabled"}, decisions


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
    boost = {c for c in re.findall(r'reject\("([a-z0-9_]+)"\)', SOURCE)} | {
        "useful_solar_value_exceeds_margin",
        "disabled",
    }
    missing = sorted(c for c in boost if presentation.short_reason(c) is None)
    assert not missing, missing
    assert (
        presentation.short_reason(None) is None and presentation.short_reason("future_code") is None
    )
    assert all(len(p) <= 24 for p in presentation.REASON_SHORT.values()), "short means short"
