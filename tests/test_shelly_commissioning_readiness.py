"""Shelly dedicated-meter commissioning readiness (H-10, M-4, and N-1 transition pairing):

1. A single brief transitional Shelly RMS switching sample in (100, 2000) W pauses rather than
   immediately latching solar_input_loss_pending, while persistent ambiguity (>15 s) or genuine
   meter faults fail closed immediately without ever downgrading to CT-free operation.
2. Element state switches (direct OFF -> ON, OFF -> ambiguous -> ON, and ON -> ambiguous -> OFF)
   preserve the true switching boundary so a pre-switch grid observation NEVER pairs with
   post-switch circuit power (no false 3.57 kW surplus from pre-switch -500 W + 3070 W).
3. While awaiting the first post-switch grid observation (bounded by grid_max_age_seconds),
   no transitional sample is added and no new boost may start, yet an already-authorised boost
   continues cleanly across normal inverter (~20 s) and HK1000 (~60 s) cadences and delayed
   pre-switch grid deliveries without spurious weekday_solar_boost_withdrawn.
4. Steady Shelly readings align with HK1000's ~60 s cadence (within grid_max_age_seconds) when
   Shelly has been continuously steady since at or before grid_observed_at, without extending any
   freshness limit.
5. Source changes, genuine meter failures, sustained grid import, transitional expiry (>120 s),
   and restart recovery all remain strictly protective and fail-closed.
6. Shadow mode and CONFIRMING preserve seamless 62 C -> 70 C CT surplus qualification.
"""

from types import SimpleNamespace

import pytest

from test_integration_0_9_0 import MON, hobart
from test_shared_energy_reliability import CT, GRID, SOURCE, powers, shared_rig, step


def _report_ct(rig, watts, *, unit="W", restored=False):
    attrs = {"unit_of_measurement": unit}
    if restored:
        attrs["restored"] = True
    rig.report(CT, watts, attrs)
    event = SimpleNamespace(data={"entity_id": CT, "new_state": rig.states[CT]})
    rig.runtime.capture_input_report(event, rig.now())


def _capture_grid(rig):
    event = SimpleNamespace(data={"entity_id": GRID, "new_state": rig.states[GRID]})
    rig.runtime.capture_input_report(event, rig.now())


def _active_boost_rig(tmp_path, monkeypatch, *, source="primary", enabled=True, grid_w=-4500):
    """Build a weekday midday rig already running an authorised 70 C solar boost."""
    rig = shared_rig(
        tmp_path,
        monkeypatch,
        start=hobart(MON, 12, 0),
        mode="Manual",
        reading=55,
        ct=True,
    )
    rig.states[rig.runtime.sources["heater"]].attributes["temperature"] = 70
    if enabled:
        rig.enable()
    for _ in range(3):
        rig.t += 60
        _report_ct(rig, 0.0)
        powers(rig, source, rig.now(), grid=grid_w)
        _capture_grid(rig)
        step(rig)
    if enabled:
        rig.executor.controller.state = "steady"
        rig.executor.controller.heater = "storage"
        rig.executor.controller.solar_session_active = True
        step(rig)
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"
    assert not rig.runtime.solar_input_loss_pending
    return rig


def test_single_shelly_switching_sample_does_not_abort_active_boost_but_persistent_fails_closed(
    tmp_path, monkeypatch
):
    rig = shared_rig(tmp_path, monkeypatch, ct=True)
    rig.enable()
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, "primary", rig.now(), grid=-4500)
    step(rig)
    for _ in range(5):
        rig.t += 60
        _report_ct(rig, 3070.0)
        powers(rig, "primary", rig.now(), grid=-1200)
        step(rig)
    rig.executor.controller.solar_session_active = True
    before_samples = len(rig.executor.policy.samples)
    assert before_samples >= 5
    assert not rig.runtime.solar_input_loss_pending

    # Single transitional RMS sample (1200 W) mid-switching, followed 2 s later by 3070 W.
    rig.t += 2
    _report_ct(rig, 1200.0)
    assert rig.runtime.circuit_switching_transient is True
    assert not rig.runtime.solar_input_loss_pending
    assert len(rig.executor.policy.samples) == before_samples
    step(rig)
    assert not rig.runtime.solar_input_loss_pending

    # 2 s later steady ON resumes cleanly.
    rig.t += 2
    _report_ct(rig, 3070.0)
    assert rig.runtime.circuit_switching_transient is False
    assert not rig.runtime.solar_input_loss_pending

    # Genuine stuck ambiguous fault persisting > 15 s -> MUST fail closed.
    rig.executor.controller.solar_session_active = True
    rig.t += 5
    _report_ct(rig, 1200.0)
    assert not rig.runtime.solar_input_loss_pending
    rig.t += 16
    _report_ct(rig, 1200.0)
    assert rig.runtime.circuit_switching_transient is False
    assert rig.runtime.solar_input_loss_pending is True
    assert not rig.executor.policy.samples


def test_genuine_shelly_fault_fails_closed_immediately_with_no_ct_free_downgrade(
    tmp_path, monkeypatch
):
    rig = shared_rig(tmp_path, monkeypatch, ct=True)
    rig.runtime.native_options["ct_free_solar_verification"] = "leftover-record"
    rig.enable()
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, "primary", rig.now(), grid=-4500)
    step(rig)
    rig.executor.controller.solar_session_active = True

    rig.t += 2
    _report_ct(rig, "unavailable")
    assert rig.runtime.solar_input_loss_pending is True
    assert not rig.executor.policy.samples
    step(rig)
    assert rig.runtime.power_budget is None
    assert rig.runtime.ct_free_solar_valid is False


def test_steady_shelly_aligns_with_hk1000_65s_cadence_without_extending_freshness(
    tmp_path, monkeypatch
):
    rig = shared_rig(tmp_path, monkeypatch, ct=True)
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, "fallback", rig.now(), grid=-4200)
    step(rig)
    assert rig.runtime.power_budget is not None

    # 12 minutes of HK1000 fallback: HK1000 reports every 65 s while Shelly pushes every 15 s.
    for _ in range(11):
        grid_at = rig.now()
        for dt_s, is_grid_tick in ((15, False), (15, False), (15, False), (20, True)):
            rig.t += dt_s
            _report_ct(rig, 0.0)
            if is_grid_tick:
                grid_at = rig.now()
            powers(rig, "fallback", grid_at, grid=-4200)
            step(rig)
            assert rig.runtime.power_budget is not None
            assert not rig.runtime.solar_input_loss_pending
    assert rig.executor.policy.surplus_qualified(rig.now()) is True

    # Stale HK1000 (> 120 s grid_max_age_seconds) MUST still fail closed even when Shelly is fresh.
    stale_at = rig.now()
    rig.t += 125
    _report_ct(rig, 0.0)
    powers(rig, "fallback", stale_at, grid=-4200)
    step(rig)
    assert rig.runtime.grid_import_kw is None
    assert rig.runtime.power_budget is None


def test_post_switch_on_ct_never_credits_pre_switch_grid_reading(tmp_path, monkeypatch):
    rig = shared_rig(tmp_path, monkeypatch, ct=True)
    rig.t += 60
    _report_ct(rig, 0.0)
    grid_before_switch = rig.now()
    powers(rig, "fallback", grid_before_switch, grid=-500)
    step(rig)
    assert rig.runtime.power_budget is not None

    # 30 s later element switches ON (3070 W), but grid reading is still from before switch-on.
    rig.t += 30
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.power_budget is None  # must not double-count 3070 W onto pre-switch -500 W
    assert rig.runtime.circuit_switch_pending is True

    # Once a post-switch grid reading arrives, pairing resumes cleanly.
    rig.t += 35
    powers(rig, "fallback", rig.now(), grid=2570)
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)


@pytest.mark.parametrize("source,cadence_s", [("primary", 20), ("fallback", 60)])
def test_off_ambiguous_on_never_fabricates_3_57kw_surplus(tmp_path, monkeypatch, source, cadence_s):
    """N-1: OFF (0 W, grid -500 W) -> ambiguous (1200 W) -> ON (3070 W) must NOT yield 3.57 kW."""
    rig = shared_rig(tmp_path, monkeypatch, start=hobart(MON, 12, 0), ct=True)
    rig.t += 60
    _report_ct(rig, 0.0)
    grid_before_switch = rig.now()
    powers(rig, source, grid_before_switch, grid=-500)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)
    samples_before = len(rig.executor.policy.samples)

    # Ambiguous switching sample 2 s later.
    rig.t += 2
    _report_ct(rig, 1200.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is True
    assert rig.runtime.power_budget is None

    # Steady ON 2 s later while grid observation is still the pre-switch -500 W reading.
    rig.t += 2
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is False
    assert rig.runtime.circuit_switch_pending is True
    assert rig.runtime.power_budget is None  # must NOT fabricate 3.57 kW
    assert len(rig.executor.policy.samples) == samples_before
    # Must never authorise a new optional start during switch-pending.
    assert rig.executor.last_decision.plan["boost_reason"] == "heater_meter_switching_transition"

    # First fresh post-switch grid reading arrives on the source's normal cadence (+2570 W import -> 0.5 kW solar).
    rig.t += cadence_s
    powers(rig, source, rig.now(), grid=2570)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)


@pytest.mark.parametrize("source,cadence_s", [("primary", 20), ("fallback", 60)])
def test_on_ambiguous_off_preserves_boundary_and_resumes_cleanly(
    tmp_path, monkeypatch, source, cadence_s
):
    """ON (3070 W, grid -500 W -> 3.57 kW) -> ambiguous (1200 W) -> OFF (0 W) must wait for post-switch grid."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source=source, enabled=True, grid_w=-4500)
    rig.t += cadence_s
    _report_ct(rig, 3070.0)
    powers(rig, source, rig.now(), grid=-500)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(3.57, abs=0.01)

    # Element turns OFF through an ambiguous sample before the next grid report arrives.
    rig.t += 2
    _report_ct(rig, 1200.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is True
    assert rig.runtime.power_budget is None
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    rig.t += 2
    _report_ct(rig, 0.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is False
    assert rig.runtime.circuit_switch_pending is True
    assert rig.runtime.power_budget is None  # must NOT miscompute 0.5 kW from pre-switch -500 W
    assert not rig.runtime.solar_input_loss_pending
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # Post-switch grid observation reflects the element being OFF (-3570 W export).
    rig.t += cadence_s
    powers(rig, source, rig.now(), grid=-3570)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(3.57, abs=0.01)
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"


@pytest.mark.parametrize("source,cadence_s", [("primary", 20), ("fallback", 60)])
@pytest.mark.parametrize("with_ambiguous", [False, True])
@pytest.mark.parametrize("enabled", [True, False])
def test_active_boost_continues_across_switch_on_and_resumes_accurate_budget(
    tmp_path, monkeypatch, source, cadence_s, with_ambiguous, enabled
):
    """Authorised boost (enabled or shadow 70 C) must NOT withdraw while awaiting first post-switch grid."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source=source, enabled=enabled, grid_w=-4500)
    published_before = list(rig.ha_publishes)

    if with_ambiguous:
        rig.t += 2
        _report_ct(rig, 1200.0)
        step(rig)
        assert rig.runtime.circuit_switching_transient is True
        assert rig.runtime.power_budget is None
        assert not rig.runtime.solar_input_loss_pending
        assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # Element turns ON before next grid report arrives.
    rig.t += 2
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert rig.runtime.power_budget is None
    assert not rig.runtime.solar_input_loss_pending
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"
    assert rig.ha_publishes == published_before  # no withdrawal command sent

    # Fresh post-switch grid report arrives (4.5 kW real solar -> -1430 W export with 3070 W element).
    rig.t += cadence_s
    powers(rig, source, rig.now(), grid=-1430)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(4.5, abs=0.01)
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"
    assert rig.ha_publishes == published_before


def test_delayed_pre_switch_grid_delivery_does_not_latch_loss_or_abort_boost(tmp_path, monkeypatch):
    """A grid reading observed before the switch, delivered after it, stays pending (not input loss)."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source="primary", enabled=True, grid_w=-4500)
    pre_switch_obs = rig.now()

    # Element switches ON at t+5 s.
    rig.t += 5
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert not rig.runtime.solar_input_loss_pending
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # At t+8 s, a delayed grid event arrives whose genuine measurement_observed_at is pre_switch_obs + 2 s (< switch).
    from datetime import timedelta

    rig.t += 3
    powers(rig, "primary", pre_switch_obs + timedelta(seconds=2), grid=-4400)
    _capture_grid(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert not rig.runtime.solar_input_loss_pending
    step(rig)
    assert rig.runtime.power_budget is None
    assert not rig.runtime.solar_input_loss_pending
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # Genuine post-switch grid reading resumes pairing cleanly.
    rig.t += 15
    powers(rig, "primary", rig.now(), grid=-1430)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(4.5, abs=0.01)
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"


def test_switch_pending_expires_and_fails_closed_after_freshness_window(tmp_path, monkeypatch):
    """No post-switch grid for > grid_max_age_seconds (even if template republishes old observed_at) fails closed."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source="fallback", enabled=True, grid_w=-4500)
    stale_grid_obs = rig.now()

    # Element switches ON at t+5 s.
    rig.t += 5
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # Advance past 120 s grid_max_age_seconds; template republishes the frozen pre-switch observation timestamp.
    rig.t += 121
    _report_ct(rig, 3070.0)
    powers(rig, "fallback", stale_grid_obs, grid=-4500)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is None
    assert rig.executor.last_decision.reason == "weekday_solar_boost_withdrawn"


def test_genuine_meter_loss_during_switch_pending_fails_closed_immediately(tmp_path, monkeypatch):
    """A genuine Shelly fault during switch-pending must fail closed immediately with no CT-free downgrade."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source="primary", enabled=True, grid_w=-4500)
    rig.runtime.native_options["ct_free_solar_verification"] = "leftover-record"

    rig.t += 5
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    rig.t += 3
    _report_ct(rig, "unavailable")
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.solar_input_loss_pending is True
    step(rig)
    assert rig.runtime.power_budget is None
    assert rig.runtime.ct_free_solar_valid is False
    assert rig.executor.last_decision.reason == "weekday_solar_boost_withdrawn"


def test_sustained_grid_import_after_switch_still_triggers_protective_withdrawal(
    tmp_path, monkeypatch
):
    """After switching ON cleanly, actual sustained grid import (>0.3 kW for 10 min) still withdraws boost."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source="primary", enabled=True, grid_w=-4500)

    # Switch ON through ambiguous sample while grid lags.
    rig.t += 2
    _report_ct(rig, 1200.0)
    step(rig)
    rig.t += 2
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert rig.executor.last_decision.reason == "weekday_solar_boost_continues"

    # Real post-switch grid shows heavy import (+2570 W -> only 0.5 kW solar) for 12 minutes.
    reasons = []
    for _ in range(12):
        rig.t += 60
        _report_ct(rig, 3070.0)
        powers(rig, "primary", rig.now(), grid=2570)
        _capture_grid(rig)
        step(rig)
        reasons.append(rig.executor.last_decision.reason)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)
    assert reasons[0] == "weekday_solar_boost_continues"
    assert "weekday_solar_boost_withdrawn" in reasons
    assert rig.executor.controller.intent is not None
    assert rig.executor.controller.intent["target"] == "normal_storage"
    assert rig.executor.controller.intent["reason"] == "weekday_solar_boost_withdrawn"
    assert any("62" in str(payload) for _, payload in rig.ha_publishes)


def test_source_change_during_element_transition_resets_qualification_and_latches_loss(
    tmp_path, monkeypatch
):
    """Switching primary -> fallback while circuit_switch_pending must clear pending and latch loss."""
    rig = _active_boost_rig(tmp_path, monkeypatch, source="primary", enabled=True, grid_w=-4500)

    rig.t += 5
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert not rig.runtime.solar_input_loss_pending

    # Energy selector switches source mid-transition.
    rig.t += 5
    rig.report(SOURCE, "fallback")
    powers(rig, "fallback", rig.now(), grid=-1430)
    rig.runtime.sync_shared_energy(rig.now())
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.solar_input_loss_pending is True
    assert not rig.executor.policy.samples


def test_restart_recovery_fails_closed_on_restored_or_initial_ambiguous_then_recovers(
    tmp_path, monkeypatch
):
    """After restart, restored or initial ambiguous readings fail closed; valid post-boot reports recover."""
    rig = shared_rig(tmp_path, monkeypatch, start=hobart(MON, 12, 0), ct=True)
    rig.t += 10
    # Restored pre-boot Shelly reading fails closed.
    _report_ct(rig, 3070.0, restored=True)
    powers(rig, "primary", rig.now(), grid=-1430)
    step(rig)
    assert rig.runtime.power_budget is None
    assert rig.runtime.circuit_switching_transient is False
    assert rig.runtime.circuit_switch_pending is False

    # Ambiguous reading before any valid post-boot reading must NOT debounce.
    rig.t += 5
    _report_ct(rig, 1200.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is False
    assert rig.runtime.power_budget is None

    # Fresh valid post-boot Shelly + grid readings recover cleanly.
    rig.t += 5
    _report_ct(rig, 0.0)
    powers(rig, "primary", rig.now(), grid=-4500)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(4.5, abs=0.01)

    # Subsequent OFF -> ambiguous -> ON transition is properly guarded.
    rig.t += 2
    _report_ct(rig, 1200.0)
    step(rig)
    assert rig.runtime.circuit_switching_transient is True
    rig.t += 2
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.circuit_switch_pending is True
    assert rig.runtime.power_budget is None


def test_source_change_still_resets_qualification_with_shelly(tmp_path, monkeypatch):
    rig = shared_rig(tmp_path, monkeypatch, ct=True)
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, "primary", rig.now(), grid=-4500)
    step(rig)
    assert len(rig.executor.policy.samples) == 1

    rig.t += 30
    rig.report(SOURCE, "fallback")
    powers(rig, "fallback", rig.now(), grid=-4500)
    rig.runtime.sync_shared_energy(rig.now())
    assert not rig.executor.policy.samples


def test_shadow_mode_62c_to_70c_preserves_ct_surplus_qualification(tmp_path, monkeypatch):
    # M-4: shadow mode (controller disabled) on Manual 62 C while element is heating at 3.07 kW
    # with 0.6 kW export -> available surplus is 3.67 kW >= 3.3 kW; capture_input_report must not reset!
    rig = shared_rig(
        tmp_path,
        monkeypatch,
        start=hobart(MON, 12, 0),
        mode="Manual",
        reading=55,
        ct=True,
    )
    rig.states[rig.runtime.sources["heater"]].attributes["temperature"] = 62
    assert rig.executor.controller.enabled is False
    for _ in range(12):
        rig.t += 60
        powers(rig, "primary", rig.now(), grid=-600)
        _report_ct(rig, 3070.0)
        _capture_grid(rig)
        step(rig)
    assert rig.executor.policy.surplus_qualified(rig.now()) is True


# --- Recovery after a genuine meter fault: the first recovered valid report is the boundary ----------


@pytest.mark.parametrize(("source", "cadence_s"), [("primary", 20), ("fallback", 60)])
@pytest.mark.parametrize("fault", ["persistent_ambiguous", "unavailable"])
@pytest.mark.parametrize("recovered_w", [3070.0, 0.0])
def test_recovery_after_fault_never_pairs_grid_acquired_during_the_fault(
    tmp_path, monkeypatch, source, cadence_s, fault, recovered_w
):
    """Reported 3.57 kW vs 0.5 kW false-credit sample.

    Element OFF, export 500 W. The meter then faults and a grid observation arrives while the element
    state is unknown. When the meter recovers ON (3070 W) that grid observation must not pair with it
    (it would read 0.5 kW export + 3.07 kW heater = 3.57 kW). The first grid observation taken after
    recovery supplies the true 0.5 kW, at inverter (~20 s) and HK1000 (~60 s) cadences.
    """
    rig = shared_rig(
        tmp_path, monkeypatch, start=hobart(MON, 12, 0), mode="Manual", reading=58, ct=True
    )
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, source, rig.now(), grid=-500)
    step(rig)
    assert rig.runtime.power_budget is not None

    # Genuine fault. A persistent ambiguous reading is held for longer than the 15 s allowance.
    fault_value = 1200.0 if fault == "persistent_ambiguous" else "unavailable"
    elapsed = 0
    while elapsed < max(cadence_s, 25):
        rig.t += 5
        elapsed += 5
        _report_ct(rig, fault_value)
        step(rig)
    # A grid observation lands during the fault (element state unknown); nothing may vote on it.
    during_fault = rig.now()
    powers(rig, source, during_fault, grid=-500)
    _capture_grid(rig)
    rig.t += 3
    _report_ct(rig, fault_value)
    step(rig)
    samples_before = list(rig.executor.policy.samples)

    # Recovery.
    rig.t += 2
    _report_ct(rig, recovered_w)
    step(rig)
    assert rig.runtime.power_budget is None
    assert rig.runtime.circuit_switch_pending is True
    assert list(rig.executor.policy.samples) == samples_before
    assert all(sample[2] < 3.0 for sample in rig.executor.policy.samples)  # no 3.57 kW credit

    # First grid observation acquired after recovery pairs, with the true figures.
    rig.t += cadence_s // 2
    powers(rig, source, rig.now(), grid=2570 if recovered_w else -500)
    _report_ct(rig, recovered_w)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)
    assert all(sample[2] < 3.0 for sample in rig.executor.policy.samples)
    assert not rig.runtime.solar_input_loss_pending


def test_recovery_boundary_does_not_delay_normal_startup(tmp_path, monkeypatch):
    """A start-up that never saw a valid report (restored/unavailable first) has no recovery boundary."""
    rig = shared_rig(
        tmp_path, monkeypatch, start=hobart(MON, 12, 0), mode="Manual", reading=58, ct=True
    )
    rig.t += 30
    _report_ct(rig, "unavailable")
    step(rig)
    rig.t += 5
    _report_ct(rig, 3070.0, restored=True)
    step(rig)
    assert rig.runtime._circuit_boundary_on_recovery is False
    rig.t += 5
    powers(rig, "primary", rig.now(), grid=2570)
    _report_ct(rig, 3070.0)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime._circuit_switched_at is None
    assert rig.runtime.circuit_switch_pending is False
    assert rig.runtime.power_budget is not None
    assert rig.runtime.power_budget["available_before_heater_kw"] == pytest.approx(0.5, abs=0.01)


def test_fresh_runtime_after_restart_pairs_immediately_with_a_current_grid_report(
    tmp_path, monkeypatch
):
    """Restart behaviour is unchanged: a new runtime holds no fault boundary."""
    rig = shared_rig(
        tmp_path, monkeypatch, start=hobart(MON, 12, 0), mode="Manual", reading=58, ct=True
    )
    runtime = rig.runtime
    runtime._reset_circuit_tracking()  # what a configuration change does
    assert runtime._circuit_boundary_on_recovery is False
    rig.t += 60
    powers(rig, "primary", rig.now(), grid=-4500)
    _report_ct(rig, 0.0)
    step(rig)
    assert runtime.power_budget is not None
    assert runtime._circuit_switched_at is None


def test_fault_boundary_is_consumed_once_and_later_switches_still_work(tmp_path, monkeypatch):
    rig = shared_rig(
        tmp_path, monkeypatch, start=hobart(MON, 12, 0), mode="Manual", reading=58, ct=True
    )
    rig.t += 60
    _report_ct(rig, 0.0)
    powers(rig, "primary", rig.now(), grid=-4500)
    step(rig)
    rig.t += 5
    _report_ct(rig, "unavailable")
    step(rig)
    assert rig.runtime._circuit_boundary_on_recovery is True
    rig.t += 5
    _report_ct(rig, 0.0)
    assert rig.runtime._circuit_boundary_on_recovery is False
    boundary = rig.runtime._circuit_switched_at
    assert boundary == rig.states[CT].last_reported
    rig.t += 10
    powers(rig, "primary", rig.now(), grid=-4500)
    _report_ct(rig, 0.0)
    _capture_grid(rig)
    step(rig)
    assert rig.runtime.power_budget is not None and rig.runtime.circuit_switch_pending is False
    assert rig.runtime._circuit_switched_at == boundary  # steady OFF: no new boundary
    # An ordinary later switch still sets its own boundary.
    rig.t += 10
    _report_ct(rig, 3070.0)
    assert rig.runtime._circuit_switched_at > boundary
