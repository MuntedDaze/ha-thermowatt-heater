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
    "heater_protective_pause": {"yes": "Paused by the heater", "no": "Not paused"},
    "heater_antibacterial_cycle": {"yes": "Cycle reported", "no": "Not running"},
    "heater_temperature_unsettled": {"yes": "Unsettled", "no": "Settled"},
    "heater_remote_control": {"yes": "Allowed", "no": "Not allowed (check the heater's knob)"},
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
        "Why automatic control is doing what it is doing now, in plain words in the why attribute.",
    ),
    "override_status": (
        "Hot water override",
        "Owner override: active, scheduled, none, or restoring. Restoring means it has ended and the heater "
        "has not yet been seen back at its normal setting. The heater has no timer of its own.",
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
    "measured_surplus_kw": (
        "Solar surplus before the element",
        "Typical surplus over the last 10 minutes, with the element's own use added back. A boost needs every "
        "reading, not the typical one, to reach the required level: see the lowest reading and minutes held. "
        "Unknown means there is no fresh reading, not zero.",
    ),
    "solar_qualified_minutes": (
        "Solar surplus held for",
        "Minutes every surplus reading has stayed at the required level, up to the minutes needed for a boost.",
    ),
    "thermann_mode": (
        "Heater mode",
        "The mode the heater last reported. Manual is normal: the controller sets a temperature in Manual mode.",
    ),
    "thermann_target": (
        "Heater target temperature",
        "The temperature the heater last reported as its setting. Its own thermostat starts heating about 8 °C "
        "below it and stops at it, so an idle element at this setting is normal.",
    ),
    "operating_mode": (
        "Controller mode",
        "What this controller is doing: automatic, an override, holiday or switched off. Not the heater's mode.",
    ),
    "commands_last_24h": (
        "Heater commands in the last 24 hours",
        "Every command counts for 24 hours. Solar starts stop at the allowance; required heating and overrides "
        "may go 6 further. Switching off, and lowering after an override, are never stopped by it.",
    ),
    "requests_last_24h": (
        "Cloud requests in the last 24 hours",
        "Requests this system sent to the Thermann cloud, counted locally. The phone app's requests are not included.",
    ),
    "heater_error_codes": (
        "Heater error codes",
        "Codes the heater reports. The meanings come from other owners and are not confirmed for this heater. "
        "Check the Thermann app before acting on one.",
    ),
    "heater_protective_pause": (
        "Heater protective pause",
        "The heater can pause itself when its surroundings are hot, and then reports Off. Seen on this firmware "
        "by other owners. The controller sends nothing until it ends.",
    ),
    "heater_antibacterial_cycle": (
        "Heater antibacterial cycle",
        "The heater reports its own hot cycle is running. Inferred from other owners' heaters. It does not prove "
        "that a cycle finished or that the water was made safe.",
    ),
    "heater_temperature_unsettled": (
        "Heater temperature reading",
        "Experimental. The heater may mark a reading as unsettled while hot water is being used. Not used in decisions.",
    ),
    "heater_remote_control": (
        "Heater remote control",
        "Whether the heater reports that its knob allows remote control. Inferred; not used in decisions.",
    ),
    "heater_ambient_temperature": (
        "Heater surroundings",
        "Air temperature the heater reports at its electronics.",
    ),
    "heater_wifi_signal": (
        "Heater Wi-Fi signal",
        "Signal strength the heater reports. Closer to zero is stronger; below about -80 dBm is weak.",
    ),
    "heater_firmware": ("Heater firmware", "Thermostat firmware version the heater reports."),
    "element_starts_24h": (
        "Element starts in the last 24 hours",
        "Counted from the hot water circuit meter. The heater's own thermostat runs the element, so many starts "
        "are not caused by this controller. See observed hours for how much of the day was measured.",
    ),
    "element_short_bursts_24h": (
        "Short heating bursts in the last 24 hours",
        "Element runs shorter than 2 minutes. A count only: whether they matter for this heater is not known.",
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
        "The command allowance for solar starts is used up for now. Required heating continues. "
        "Capacity returns as commands pass 24 hours old."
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
    "peak_heating_locked_out": "Peak tariff period. Optional solar boost is locked out.",
    "fresh_cloud_state_for_adoption_required": (
        "Waiting for a fresh cloud status before adopting solar heating."
    ),
    "grid_measurement_missing": "Waiting for a valid grid power reading.",
    "fresh_grid_inverter_and_house_readings_required": (
        "Waiting for fresh grid, inverter and household power readings."
    ),
    "inverter_or_house_reading_implausible": (
        "Inverter or household power reading is out of plausible range."
    ),
    "export_exceeds_measured_inverter_output": (
        "Measured grid export exceeds measured inverter output, so optional solar is blocked."
    ),
    "grid_sign_or_whole_house_balance_inconsistent": (
        "Grid sign or whole-house power balance is inconsistent, so optional solar is blocked."
    ),
    "heater_meter_switching_transition": (
        "The hot water element is switching; waiting for a steady circuit reading and matching post-switch grid reading."
    ),
    # --- policy decisions (decision, controller_reason) ---
    "baseline": "Holding the baseline temperature.",
    "owner_override": (
        "Automatic control is paused because you put the heater on Hold or changed it outside the controller."
    ),
    "owner_hold": "Automatic control is paused because Hold is switched on.",
    "12hr_override": "Your hot water override is in control.",
    "holiday": "Holiday mode is active. Heating is switched off.",
    "peak_command_reserved": "Keeping a cloud command available for the upcoming peak period.",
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
    "not_qualified": "No separate optional solar boost is currently queued.",
    # --- controller operational, gate, and fault reasons (controller_reason) ---
    "automatic_control_disabled": "Automatic heater control is switched off (observing only).",
    "waiting_for_new_heater_status": "Waiting for the next fresh heater status report.",
    "restart_reinspecting_heater": "Home Assistant restarted; re-checking the heater before acting.",
    "reconciling_command_after_restart": (
        "Checking whether a command sent before restart took effect."
    ),
    "resumed_inspecting_heater": "Automatic control resumed; checking the heater before acting.",
    "fault_acknowledged_inspecting_heater": (
        "Fault acknowledged; re-checking the heater before acting."
    ),
    "deferred_cloud_backoff": "Waiting for the Thermann cloud connection backoff to clear.",
    "deferred_cloud_backoff_reinspecting": (
        "Cloud backoff cleared; re-checking the heater before acting."
    ),
    "mode_or_target_changed_outside_controller": (
        "Automatic control paused because the heater mode or target changed outside the controller."
    ),
    "command_not_confirmed": "The last command was not confirmed by the heater.",
    "confirmation_timeout": "Timed out waiting for the heater to confirm the last command.",
    "publish_failed": "Failed to send the command to the Thermann Hot Water add-on.",
    "bridge_unavailable": "The Thermann Hot Water add-on is unavailable.",
    "bridge_1_3_13_required": "A newer Thermann Hot Water add-on version is required.",
    "bridge_auth_not_authorized": "The Thermann cloud login is not authorised.",
    "bridge_commands_disabled_or_unknown": (
        "Commands are disabled or unconfirmed in the Thermann Hot Water add-on."
    ),
    "bridge_confirmation_pending": "Waiting for the Thermann Hot Water add-on to finish confirming a command.",
    "bridge_confirmation_state_unknown": (
        "Command confirmation state from the Thermann Hot Water add-on is unknown."
    ),
    "bridge_in_backoff": "The Thermann Hot Water add-on is in cloud backoff.",
    "bridge_policy_not_automation": (
        "The Thermann Hot Water add-on is not in automation command policy."
    ),
    "bridge_refresh_budget_exhausted": (
        "The Thermann Hot Water add-on has reached its refresh limit."
    ),
    "cloud_fault": "Thermann cloud communication fault.",
    "command_topic_does_not_match_heater": (
        "Configured MQTT command topic does not match the discovered heater."
    ),
    "command_topic_not_configured": "No MQTT command topic is configured.",
    "daily_cloud_request_budget_reached": "Daily Thermann cloud request budget has been reached.",
    "daily_command_limit_reached": "The 24-hour command allowance for solar starts has been used.",
    "daily_essential_command_limit_reached": (
        "The 24-hour command allowance for required heating has been used. Switching off is still allowed."
    ),
    "override_about_to_end": "The override ends too soon to be worth starting to heat.",
    "forecast_unavailable": "Solar and load forecast is unavailable.",
    "four_state_commands_not_qualified": "Heater command states have not been commissioned yet.",
    "heater_meter_unavailable": "The commissioned hot water circuit meter is unavailable.",
    "heater_protective_pause": (
        "The heater has paused itself, usually because its surroundings are hot. It should resume by "
        "itself. Nothing is sent until it does."
    ),
    "heater_protective_pause_ended": "The heater's own pause has ended. Automatic control continues.",
    "heater_not_in_confirmed_state": "The heater is not in the expected confirmed state.",
    "heater_status_in_future": "Heater status timestamp is in the future.",
    "heater_status_too_old": "Heater status is too old to send a command safely.",
    "mqtt_not_ready": "MQTT connection to the Thermann Hot Water add-on is not ready.",
    "no_heater_status": "No heater status has been received yet.",
    "optional_exit_request_reserve": (
        "Keeping remaining cloud requests in reserve so active heating can still be stopped safely."
    ),
    "peak_lockout_unverified": "Peak lockout settings have not been verified yet.",
    "request_accounting_unavailable": "Cloud request count is unavailable, so commands are held.",
    "status_stale": "Heater status has gone stale.",
    "tariff_contract_not_verified": "Tariff settings have not been verified yet.",
}


# One short phrase per optional-boost reason, for compact displays (the Home hot water card). Owned here so no
# dashboard has to interpret the code itself.
REASON_SHORT = {
    "owner_override": "automatic control paused",
    "holiday": "holiday mode",
    "12hr_override": "override running",
    "heater_state_not_controlled": "heater not under control",
    "disabled": "boost is off",
    "boost_disabled": "boost is off",
    "same_as_normal_target": "no extra heat needed",
    "optional_budget_reserved_for_essential_heat": "command allowance used",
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
    "peak_heating_locked_out": "peak lockout",
    "fresh_cloud_state_for_adoption_required": "waiting for status",
    "grid_measurement_missing": "waiting for grid meter",
    "fresh_grid_inverter_and_house_readings_required": "waiting for meters",
    "inverter_or_house_reading_implausible": "meter out of range",
    "export_exceeds_measured_inverter_output": "meter mismatch",
    "grid_sign_or_whole_house_balance_inconsistent": "meter balance fault",
    "heater_meter_switching_transition": "meter switching",
    "not_qualified": "not queued",
}


_CONFIRM_LABELS = {
    "off": "Waiting to confirm the heater switched off.",
    "baseline": "Waiting to confirm the baseline temperature target.",
    "normal_storage": "Waiting to confirm the normal storage target.",
    "storage": "Waiting to confirm the solar boost target.",
}


# While one of these decides, no boost is evaluated at all, so there is no boost reason.
BOOST_SUPERSEDED = {
    "12hr_override": (
        "Automatic solar boosting is paused while your hot water override is in control. "
        "It carries on by itself when the override ends."
    ),
    "holiday": (
        "Automatic solar boosting is paused for the holiday. It carries on by itself when normal heating starts again."
    ),
    "owner_override": (
        "Automatic solar boosting is paused because automatic control is paused: Hold is on, "
        "or the heater was changed outside the controller."
    ),
}


# Before the first reading after a start, restart or Resume there is nothing to plan from.
WAITING_FOR_READING = "Waiting for a new reading from the heater before deciding anything."


def confirming_override(target_c) -> str:
    """A command sent for the owner's override, whatever temperature it asks for."""
    return f"Waiting for the heater to confirm the override target of {target_c} °C."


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
    key = str(code)
    text = REASON_TEXT.get(key)
    if text is None:
        if key.startswith("confirming_"):
            target = key.removeprefix("confirming_")
            return _CONFIRM_LABELS.get(
                target, f"Waiting to confirm the requested heater state ({target})."
            )
        if key.startswith("cloud_health_"):
            detail = key.removeprefix("cloud_health_").replace("_", " ")
            return f"Waiting because the Thermann cloud connection is {detail}."
        return f"Controller reason code: {key}."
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
