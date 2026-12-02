"""Homeowner labels/help and bounded diagnostic heartbeat, never control logic."""

from datetime import timedelta

STATE_LABELS = {
    "circuit_measurement_mode": {
        "ct_free": "No circuit meter",
        "measured": "Circuit meter available",
        "meter_fault": "Circuit meter unavailable",
    },
    "current_tariff": {"peak": "Peak", "off_peak": "Off-peak", "shoulder": "Shoulder"},
    "next_tariff_kind": {"peak": "Peak", "off_peak": "Off-peak", "shoulder": "Shoulder"},
    "heater_element_state": {"on": "Likely heating", "off": "Likely idle", "unknown": "Unverified"},
    "heater_meter_state": {
        "on": "Measured heating",
        "off": "Measured idle",
        "unknown": "Unverified",
    },
    "solar_session_status": {
        "WAITING": "Waiting",
        "ACTIVE": "Active",
        "STOPPING": "OFF unconfirmed",
        "COOLDOWN": "Waiting to restart",
    },
    "boost_eligibility": {"eligible": "Available", "unavailable": "Not available"},
    "morning_availability": {
        "not_due": "No check due",
        "unverified": "Reading unavailable",
        "low": "Bottom temperature low",
        "latest_probe_above_warning": "Latest probe above warning level",
    },
    "cloud_health": {
        "ok": "Connected",
        "disabled": "Cloud access disabled",
        "auth_locked": "Authentication locked",
        "quota_limited": "Request limit reached",
        "backoff": "Waiting after a failure",
        "unavailable": "Connection unavailable",
        "unrecognised": "Waiting for bridge status",
    },
    "next_action": {
        "off": "OFF",
        "baseline": "Baseline temperature",
        "normal_storage": "Normal storage",
        "storage": "Solar storage",
        "hold": "Wait / keep owner control",
    },
}


HELP = {
    "temperature": (
        "Latest bottom temperature",
        "Latest cloud-reported bottom probe, in °C. It does not measure all hot water. Check the observation age.",
    ),
    "controller": (
        "Heating plan details",
        "Read-only planning diagnostics. Automatic control and all command safeguards are separate.",
    ),
    "controller_state": (
        "Automatic heating status",
        "Controller supervision state. A requested mode is not a confirmed heater state.",
    ),
    "controller_reason": (
        "Why heating is waiting",
        "Technical blocking reason; Copy diagnostic report explains the current plan and safeguards.",
    ),
    "policy_state": (
        "Requested heater mode",
        "Policy's intended mode, subject to owner holds, faults and confirmed exact-prior commands.",
    ),
    "controller_telemetry": (
        "Why Thermowatt made this decision",
        "Significant planning events and their measured evidence; no direct heater controls.",
    ),
    "fault": (
        "Heating control problem",
        "Acknowledge only after checking the official app. Acknowledgement re-inspects; uncertain commands are never replayed.",
    ),
    "cloud_poll_interval": (
        "Time between cloud checks",
        "Seconds between scheduled observations. Command checks/confirmation can add requests.",
    ),
    "boost_eligibility": (
        "Solar heating availability",
        "Optional extra storage needs useful heat, sustained measured surplus, permission, economics and budgets.",
    ),
    "boost_reason": (
        "Why solar heating is waiting",
        "The current optional-boost qualification or rejection reason, not a physical heating measurement.",
    ),
    "morning_availability": (
        "Low hot water before evening peak",
        "Fresh bottom probe below the chosen warning threshold shortly before the evening peak; never assessed before the morning peak. A notification only. Unknown/stale is not measured cold.",
    ),
    "heater_element_state": (
        "Estimated heating element activity",
        "Inferred activity is not physical verification. Only a commissioned dedicated circuit meter can measure element power.",
    ),
    "forecast_load_quality": (
        "Forecast reliability",
        "Forecasts are planning estimates. Missing or implausibly low load uses a conservative household floor.",
    ),
    "controller_evaluated_at": (
        "Controller heartbeat",
        "Completed local evaluation, published at most 15 minutes apart or on a supervision change. Exact latest completion is in the diagnostic report. This does not trigger a cloud request.",
    ),
    "heater_meter_state": (
        "Measured hot-water circuit activity",
        "Unavailable without a commissioned dedicated circuit meter. Cloud OFF is not proof of zero electrical power.",
    ),
    "next_cloud_poll": (
        "Next useful cloud check",
        "Bridge-owned schedule; confirmation, failures and safety gates can change it.",
    ),
    "expected_completion": (
        "Estimated heating completion",
        "A conservative range/nominal planning estimate, not guaranteed hot-water quantity. See prediction confidence.",
    ),
    "current_price_aud": (
        "Current electricity usage price",
        "Australian dollars per kWh. Configure prices using cents/kWh in Electricity Tariffs.",
    ),
    "learned_heating_rate": (
        "Measured heating performance",
        "Learned from clean dedicated-meter cycles only. CT-free estimates remain nominal; learning permission stays separate.",
    ),
}


# Plain-language explanation of every reason code the policy can publish. The controller owns this
# text so no dashboard template has to re-derive (or guess) a decision. ``{start_kw}``,
# ``{qualify_min}`` and ``{doubtful_min}`` are filled from the live policy settings.
REASON_TEXT = {
    # --- optional solar boost (boost_reason) ---
    "disabled": "Optional solar boost is switched off.",
    "boost_disabled": "Optional solar boost is switched off.",
    "same_as_normal_target": "The boost target is no higher than the normal storage target.",
    "optional_budget_reserved_for_essential_heat": (
        "Cloud commands are being kept in reserve for required heating, so no optional boost now."
    ),
    "protective_exit_unresolved": (
        "A protective OFF has not been confirmed yet. No optional heating until it is."
    ),
    "solar_withdrawal_cooldown": "Solar was withdrawn recently. Waiting before trying again.",
    "verified_circuit_and_grid_required": (
        "Needs a fresh, verified hot water meter reading and a fresh grid reading."
    ),
    "fresh_temperature_required": "Waiting for a fresh bottom-probe temperature.",
    "inside_native_hysteresis_no_verified_heat": (
        "The tank is inside the heater's own thermostat band and no heating is measured, "
        "so there is no heat to extend into a boost yet."
    ),
    "sustained_full_solar_required": (
        "Waiting for about {start_kw} kW of surplus solar (before the element) to hold "
        "for {qualify_min} minutes."
    ),
    "boost_cannot_finish_before_peak": (
        "Not enough time left to finish the boost before the peak period starts."
    ),
    "boost_value_below_switching_margin": (
        "The extra stored heat is worth less than the minimum saving after export value, "
        "standby loss and the solar forecast."
    ),
    "forecast_doubts_sun_needs_longer_surplus": (
        "The forecast doubts the sun will last, so the surplus must hold for "
        "{doubtful_min} minutes before boosting."
    ),
    "useful_solar_value_exceeds_margin": "Surplus solar is worth storing as extra heat.",
    # --- policy decisions (decision, controller_reason) ---
    "baseline": "Holding the baseline temperature.",
    "owner_override": "Your 12-hour override is in control.",
    "cloud_or_freshness_gate": (
        "Waiting for a fresh, confirmed heater status before sending any command."
    ),
    "command_spacing": "A command was sent recently. Waiting before the next one.",
    "heater_state_not_controlled": (
        "The heater is in a mode this controller does not manage, so it is left alone."
    ),
    "peak_lockout": "Peak tariff period. Heating is off.",
    "peak_no_grid_heating": "Peak tariff period. No grid heating. Only qualified solar may heat.",
    "peak_ahead_no_qualified_solar": (
        "A peak period is about to start and solar has not qualified, so heating is switched off."
    ),
    "peak_heater_meter_unavailable": "Peak: solar heating needs the hot water meter, which is unavailable.",
    "peak_meter_unavailable": "Peak: solar heating needs a fresh grid reading, which is unavailable.",
    "peak_no_qualified_session": "Peak: no qualified solar heating session is active.",
    "peak_normal_solar_only": "Peak: normal storage continues on solar only.",
    "peak_solar_qualified": "Peak: surplus solar qualified, so solar heating started.",
    "peak_solar_continues": "Peak: solar heating continues while the surplus holds.",
    "peak_solar_no_useful_heat": "Peak: solar is available but there is no useful heat to store.",
    "peak_solar_uneconomic": "Peak: solar heating is not worth it at current values.",
    "peak_solar_withdrawn": "Peak: solar fell away (sustained grid import), so heating stopped.",
    "solar_opportunity": "Heating from surplus solar.",
    "solar_opportunity_continues": "Heating from surplus solar continues while it holds.",
    "solar_opportunity_ended": "The solar opportunity has ended.",
    "solar_opportunity_import": "Sustained grid import ended solar heating.",
    "weekday_solar_boost": "Solar boost to the boost temperature.",
    "weekday_direct_solar_boost": "Solar boost straight to the boost temperature.",
    "weekday_solar_boost_continues": "Solar boost continues while the surplus holds.",
    "weekday_solar_boost_withdrawn": "Sustained grid import ended the solar boost.",
    "storage_cheapest_now": "Heating now: this is the cheapest window before the deadline.",
    "storage_latest_start": "Heating now: this is the latest start that still reaches the target on time.",
    "storage_target_may_be_missed": (
        "Heating now, but the target may not be reached before the peak period."
    ),
    "storage_target_reached": "The storage target has been reached.",
    "storage_within_thermostat_band": (
        "Normal storage is selected. The tank is within the heater's thermostat band, "
        "so the element is not expected to run."
    ),
    "storage_until_peak": "Normal storage heating until the next peak.",
    "storage_waiting_for_cheaper_window": "Waiting for a cheaper window before the deadline.",
    "storage_waiting_no_forecast": (
        "No forecast is available, so waiting for the latest start rather than guessing a cheaper window."
    ),
    "storage_paused_for_cheaper_window": "Paused: a cheaper window later still meets the deadline.",
    "weekend_day_ended": "The weekend comfort window has ended. Back to the baseline.",
    "weekend_daytime_storage": "Weekend daytime storage heating.",
    "weekend_storage_no_forecast": (
        "Weekend storage: no forecast is available, so heating is not delayed for a cheaper window."
    ),
    "not_qualified": "Solar no longer meets the qualification, so the boost is ending.",
}


# One short phrase per optional-boost reason, for compact displays (the Home hot water card). Owned here so no
# dashboard has to interpret the code itself.
REASON_SHORT = {
    "disabled": "boost is off",
    "boost_disabled": "boost is off",
    "same_as_normal_target": "no extra heat needed",
    "optional_budget_reserved_for_essential_heat": "saving commands",
    "protective_exit_unresolved": "confirming OFF",
    "solar_withdrawal_cooldown": "cooling down",
    "verified_circuit_and_grid_required": "waiting for meters",
    "fresh_temperature_required": "waiting for probe",
    "inside_native_hysteresis_no_verified_heat": "tank still warm",
    "sustained_full_solar_required": "needs more surplus",
    "boost_cannot_finish_before_peak": "too late today",
    "boost_value_below_switching_margin": "not worth it yet",
    "forecast_doubts_sun_needs_longer_surplus": "forecast doubts sun",
    "useful_solar_value_exceeds_margin": "solar worth using",
}


def short_reason(code):
    """A short phrase for a boost reason code, or None when there is none (never a guess)."""
    return REASON_SHORT.get(str(code)) if code not in (None, "") else None


class _Blank(dict):
    def __missing__(self, key):
        return "the required"


def explain(code, start_kw=None, qualify_min=None, doubtful_min=None) -> str:
    """Plain-language reason for a published code. Never blank, never invents a reason."""
    if code in (None, "", "unknown", "unavailable"):
        return "No decision has been reported yet."
    text = REASON_TEXT.get(str(code))
    if text is None:
        return f"Controller reason code: {code}."
    values = _Blank(
        start_kw=f"{start_kw:g}" if isinstance(start_kw, (int, float)) else None,
        qualify_min=f"{qualify_min:g}" if isinstance(qualify_min, (int, float)) else None,
        doubtful_min=f"{doubtful_min:g}" if isinstance(doubtful_min, (int, float)) else None,
    )
    values = _Blank({k: v for k, v in values.items() if v is not None})
    return text.format_map(values)


class Heartbeat:
    """Publish genuine completed timestamps, not an every-minute activity stream.

    Internal evaluations and the exact diagnostic timestamp remain untouched.
    The existing 30-minute external watchdog still has at least 15 minutes of
    normal headroom and detects a stopped controller no later than before.
    """

    def __init__(self):
        self.at = None
        self.key = None

    def value(self, completed, key):
        if completed is not None and (
            self.at is None
            or key != self.key
            or completed < self.at
            or completed - self.at >= timedelta(minutes=15)
        ):
            self.at, self.key = completed, key
        return self.at
