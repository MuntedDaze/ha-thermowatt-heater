"""What the page says while an override or a holiday is in control (live finding, 27 Dec
2026): the override target is not called a solar boost, and a paused boost says why."""

from datetime import timedelta
import importlib
import json

import pytest

from test_audit_regressions_0_9_1 import drive
from test_home_dashboard import HW_STATES, MODE, home, hot_status, panel_json  # noqa: F401
from test_integration_0_9_0 import Rig, hobart
from test_overrides import ov
from test_shadow_model import m
from test_simple_policy import MIN, SAT

presentation = importlib.import_module(f"{m.__package__}.presentation")


def running(tmp_path, monkeypatch, target):
    rig = Rig(tmp_path, monkeypatch, hobart(SAT, 12), reading=54.0, mode="Manual", setpoint=62)
    rig.entry.options["normal_storage_c"] = "62"
    rig.runtime.apply_options(rig.entry.options, rig.sources)
    rig.executor.configure(rig.entry.options)
    rig.enable()
    rig.run(hobart(SAT, 12, 45))
    assert drive(
        rig.executor.async_override(
            "start", hours=1, target_c=target, permission=ov.PAID_GRID, confirm=[]
        )
    )
    return rig


def test_confirming_an_override_names_the_override_target(tmp_path, monkeypatch):
    rig = running(tmp_path, monkeypatch, 70)
    executor = rig.executor
    assert executor.confirming_override_target() is None  # nothing sent yet
    rig.run(rig.now() + MIN)
    assert executor.controller.reason == "confirming_storage"
    assert executor.confirming_override_target() == 70
    text = presentation.confirming_override(70)
    assert "override target of 70 °C" in text and "solar" not in text
    rig.run(rig.now() + 5 * MIN)
    assert executor.controller.active_override()["applied"]
    assert executor.confirming_override_target() is None


def test_a_real_solar_boost_keeps_its_own_wording(tmp_path, monkeypatch):
    rig = running(tmp_path, monkeypatch, 70)
    controller = rig.executor.controller
    rig.run(rig.now() + MIN)
    controller.intent = {**controller.intent, "reason": "weekday_solar_boost"}
    assert rig.executor.confirming_override_target() is None
    assert presentation.explain("confirming_storage").endswith("solar boost target.")


@pytest.mark.parametrize("mode", ["override", "holiday"])
def test_the_boost_section_says_what_is_in_control_instead(tmp_path, monkeypatch, mode):
    rig = running(tmp_path, monkeypatch, 70)
    if mode == "holiday":
        assert rig.executor.controller.cancel_override(rig.now())
        back = rig.now() + timedelta(days=3)
        assert drive(rig.executor.async_override("holiday", arrival=back, start=None))
    rig.run(rig.now() + 5 * MIN)
    code = rig.executor.boost_superseded_by()
    assert code == {"override": "12hr_override", "holiday": "holiday"}[mode]
    assert rig.executor.values()["boost_reason"] is None  # no boost was evaluated
    assert "by itself" in presentation.BOOST_SUPERSEDED[code]
    assert presentation.short_reason(code)
    # Afterwards the ordinary reason is back.
    if mode == "override":
        assert rig.executor.controller.cancel_override(rig.now())
    else:
        assert rig.executor.controller.cancel_holiday(rig.now())
    rig.run(rig.now() + 40 * MIN)
    assert rig.executor.boost_superseded_by() is None


@pytest.mark.parametrize(
    "mode,boost,text",
    [
        ("guest", "WAITING", "Paused for the override"),
        ("holiday", "WAITING", "Paused for the holiday"),
        ("guest", "STOPPING", "Stopping"),  # an unconfirmed Off is never hidden
        ("automatic", "WAITING", "Waiting"),
    ],
)
def test_the_page_shows_a_paused_boost(home, mode, boost, text):  # noqa: F811
    status = "sensor.thermann_shadow_solar_boost_status"
    card = hot_status(home[0])
    model = panel_json(card, {**HW_STATES, MODE: mode, status: boost})
    assert {s["label"]: s for s in model["stats"]}["Solar boost"]["value"] == text
    assert "No decision" not in json.dumps(model)
