"""Shelly dedicated-meter commissioning readiness (H-10 & M-4):

1. A single brief transitional Shelly RMS switching sample in (100, 2000) W pauses rather than
   immediately latching solar_input_loss_pending, while persistent ambiguity (>15 s) or genuine
   meter faults fail closed immediately without ever downgrading to CT-free operation.
2. Steady Shelly readings align with HK1000's ~60 s cadence (within grid_max_age_seconds) when
   Shelly has been continuously steady since at or before grid_observed_at, without extending any
   freshness limit or crediting post-switch power to a pre-switch grid reading.
3. Shadow mode and CONFIRMING preserve seamless 62 C -> 70 C CT surplus qualification.
"""

from types import SimpleNamespace

from test_integration_0_9_0 import MON, hobart
from test_shared_energy_reliability import CT, GRID, SOURCE, powers, shared_rig, step


def _report_ct(rig, watts, *, unit="W"):
    rig.report(CT, watts, {"unit_of_measurement": unit})
    event = SimpleNamespace(data={"entity_id": CT, "new_state": rig.states[CT]})
    rig.runtime.capture_input_report(event, rig.now())


def _capture_grid(rig):
    event = SimpleNamespace(data={"entity_id": GRID, "new_state": rig.states[GRID]})
    rig.runtime.capture_input_report(event, rig.now())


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

    # Once a post-switch grid reading arrives, pairing resumes cleanly.
    rig.t += 35
    powers(rig, "fallback", rig.now(), grid=-500)
    _report_ct(rig, 3070.0)
    step(rig)
    assert rig.runtime.power_budget is not None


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
