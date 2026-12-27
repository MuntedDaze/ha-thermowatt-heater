"""Only sensors: estimates deliberately have no energy-measurement state class."""

from homeassistant.components.sensor import (
    SensorEntity,
    SensorEntityDescription,
    SensorDeviceClass,
    SensorStateClass,
)
from homeassistant.helpers.device_registry import DeviceInfo

from .naming import RETIRED_SENSORS as RETIRED  # noqa: F401 (re-exported)
from .naming import device_info_fields, entity_id
from .config import DOMAIN
from . import telemetry
from .presentation import (
    BOOST_SUPERSEDED,
    HELP,
    STATE_LABELS,
    WAITING_FOR_READING,
    Heartbeat,
    confirming_override,
    explain,
    short_reason,
)

# Sensors that publish a raw reason code. Each also carries a plain-language ``why`` attribute.
REASON_KEYS = frozenset({"decision", "controller_reason", "boost_reason"})
# 0.20.0: what the heater reports about itself, and what its circuit meter counts.
DIAGNOSTIC_KEYS = frozenset(
    {
        "solar_qualified_minutes",
        "heater_error_codes",
        "heater_protective_pause",
        "heater_antibacterial_cycle",
        "heater_temperature_unsettled",
        "heater_remote_control",
        "heater_ambient_temperature",
        "heater_wifi_signal",
        "heater_firmware",
        "element_starts_24h",
        "element_short_bursts_24h",
    }
)

SENSORS = {
    "plan_summary": ("Current heating plan", None),
    "controller": ("Controller", None),
    "temperature": ("Bottom temperature", "°C"),
    "target": ("Reported target", "°C"),
    "pv": ("Measured PV", "kW"),
    "house": ("Measured house load", "kW"),
    "grid": ("Measured signed grid", "kW"),
    "measured_net_export_kw": ("Derived net export", "kW"),
    "cloud_health": ("Cloud health", None),
    "status_age_minutes": ("Status age", "min"),
    "peak_start": ("Configured afternoon peak", None),
    "planned_start": ("Hypothetical heating start", None),
    "requests_since_start": ("Observed request attempts", None),
    "observed_requests_per_hour": ("Observed requests per hour", None),
    "storage_target_c": ("Afternoon storage target", "°C"),
    "latest_start": ("Latest continuous heating start", None),
    "current_tariff": ("Current tariff", None),
    "current_price_aud": ("Current import price", "AUD/kWh"),
    "measured_import_kw": ("Measured grid import", "kW"),
    "measured_export_kw": ("Measured grid export", "kW"),
    "forecast_net_surplus_kw": ("Forecast net surplus", "kW"),
    "forecast_age_minutes": ("Forecast age", "min"),
    "forecast_load_quality": ("Household forecast quality", None),
    # Entity-ID basis only (kept for history/dashboards); shown as "Low hot water
    # before evening peak" (presentation.HELP). No morning check exists.
    "morning_availability": ("Morning hot water availability", None),
    "decision": ("Decision code", None),
    "heater_element_state": ("Heater element state", None),
    "heater_state_confidence": ("Heater state confidence", None),
    "base_load_kw": ("Base household load excluding hot water", "kW"),
    "measured_pv_ac_kw": ("Measured PV AC output", "kW"),
    "next_tariff_change": ("Next tariff change", None),
    "next_tariff_kind": ("Next tariff period", None),
    "current_tariff_rate_aud": ("Current tariff rate", "AUD/kWh"),
    # 0.9.0: the simplified policy (read-only; the controller alone commands).
    "policy_state": ("Policy wanted state", None),
    "policy_mode": ("Policy mode", None),
    "soft_target": ("Soft target time", None),
    "target_reached": ("Storage target reached", None),
    "heating_hours_needed": ("Heating time needed", "h"),
    "measured_surplus_kw": ("Measured surplus excluding element", "kW"),
    "shadow_command": ("Shadow command", None),
    "heater_measured_w": ("Hot water measured power", "W"),
    "heater_meter_state": ("Hot water measured element state", None),
    "heater_meter_quality": ("Hot water meter quality", None),
    "heater_energy_kwh": ("Hot water circuit energy", "kWh"),
    "heater_raw_w": ("Hot water signed raw power", "W"),
    "expected_completion": ("Expected heating completion", None),
    "nominal_heating_minutes": ("Continuous heating time estimate", "min"),
    "next_cloud_poll": ("Next cloud poll", None),
    "cloud_poll_interval": ("Cloud poll interval", "s"),
    "learned_heating_rate": ("Learned heating rate", "°C/h"),
    "prediction_confidence": ("Heating prediction confidence", None),
    "normal_storage_target_c": ("Normal storage target", "°C"),
    "adaptive_polling_status": ("Actual adaptive polling status", None),
    "learning_status": ("Heating learning status", None),
    "tariff_verification": ("Tariff verification", None),
    "feed_in_rate_aud": ("Configured feed in rate", "AUD/kWh"),
    "learning_sessions": ("Clean heating learning sessions", None),
    "prediction_error": ("Held out heating prediction error", "min"),
    "planning_heating_rate": ("Planning heating rate", "°C/h"),
    "baseline_target_c": ("Overnight baseline target", "°C"),
    "solar_boost_target_c": ("Solar boost target", "°C"),
    "peak_heating_policy": ("Peak heating policy", None),
    "optional_boost_enabled": ("Optional solar boost enabled", None),
    "circuit_measurement_mode": ("Circuit measurement mode", None),
    "solar_qualified_minutes": ("Solar qualifying time", "min"),
    "heater_error_codes": ("Heater error codes", None),
    "heater_protective_pause": ("Heater protective pause", None),
    "heater_antibacterial_cycle": ("Heater antibacterial cycle", None),
    "heater_temperature_unsettled": ("Heater temperature unsettled", None),
    "heater_remote_control": ("Heater remote control", None),
    "heater_ambient_temperature": ("Heater ambient temperature", "°C"),
    "heater_wifi_signal": ("Heater WiFi signal", "dBm"),
    "heater_firmware": ("Heater firmware", None),
    "element_starts_24h": ("Element starts in last 24 hours", None),
    "element_short_bursts_24h": ("Short heating bursts in last 24 hours", None),
}
TIMESTAMPS = {
    "peak_start",
    "planned_start",
    "latest_start",
    "next_tariff_change",
    "soft_target",
    "expected_completion",
    "next_cloud_poll",
}
CONTROLLER_SENSORS = {
    "controller_state": ("Automatic control state", None),
    "controller_reason": ("Automatic control reason", None),
    "controller_evaluated_at": ("Controller last evaluated", None),
    "thermann_mode": ("Thermann mode", None),
    "thermann_target": ("Thermann target", "°C"),
    "next_action": ("Next intended action", None),
    "next_heating_start": ("Next heating start", None),
    "next_heating_stop": ("Next heating stop", None),
    "last_command": ("Last command", None),
    "last_command_result": ("Last command result", None),
    "last_command_time": ("Last command time", None),
    "commands_last_24h": ("Commands in last 24 hours", None),
    "requests_last_24h": ("Cloud requests in last 24 hours", None),
    "fault": ("Controller fault", None),
    "operating_mode": ("Hot water operating mode", None),
    "guest_mode_ends": ("12hr Override ends", None),
    "override_status": ("Hot water override", None),
    "request_budget_remaining": ("Cloud request budget remaining", "requests"),
    "desired_temperature": ("Desired thermostat temperature", "°C"),
    "heating_requirement": ("Heating requirement", None),
    "boost_eligibility": ("Solar boost eligibility", None),
    "boost_reason": ("Solar boost reason", None),
    "planned_heat_kwh": ("Planned heating energy estimate", "kWh"),
    "parked_off_restore_since": ("Waiting to restore heat since", None),
    "solar_session_status": ("Solar boost status", None),
    "solar_cooldown_until": ("Solar boost cooldown ends", None),
    "protective_exit_wait_seconds": ("Protective OFF waiting time", "s"),
    "protective_exit_nominal_kwh": ("Unconfirmed OFF nominal energy exposure", "kWh"),
    "protective_exit_nominal_cost_aud": ("Unconfirmed OFF nominal cost exposure", "AUD"),
    "optional_exit_request_reserve": ("Solar exit request reserve", "requests"),
}
CONTROLLER_TIMESTAMPS = {
    "controller_evaluated_at",
    "next_heating_start",
    "next_heating_stop",
    "last_command_time",
    "guest_mode_ends",
    "parked_off_restore_since",
    "solar_cooldown_until",
}


async def async_setup_entry(hass, entry, async_add_entities):
    runtime = hass.data[DOMAIN][entry.entry_id]
    entities = [
        ShadowSensor(runtime, entry, key, name, unit) for key, (name, unit) in SENSORS.items()
    ]
    entities += [
        ControllerSensor(runtime, entry, key, name, unit)
        for key, (name, unit) in CONTROLLER_SENSORS.items()
    ]
    entities.append(ThermalStateSensor(runtime, entry))
    entities.append(ControllerTelemetrySensor(runtime, entry))
    async_add_entities(entities)


class ShadowSensor(SensorEntity):
    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_icon = "mdi:water-boiler"

    def __init__(self, runtime, entry, key, name, unit):
        self.runtime = runtime
        self.key = key
        self._attr_name = HELP.get(key, (name, ""))[0]
        self.entity_description = SensorEntityDescription(key=key, translation_key=key)
        self._attr_unique_id = f"{entry.entry_id}_{key}"
        self.entity_id = entity_id("sensor", name)
        self._attr_native_unit_of_measurement = unit
        self._attr_device_info = DeviceInfo(**device_info_fields(DOMAIN, entry.entry_id))
        if key in STATE_LABELS:
            self._attr_device_class = SensorDeviceClass.ENUM
            self._attr_options = list(STATE_LABELS[key])
        if key in TIMESTAMPS:
            self._attr_device_class = SensorDeviceClass.TIMESTAMP
        if key == "cloud_poll_interval":
            self._attr_device_class = SensorDeviceClass.DURATION
            self._attr_state_class = SensorStateClass.MEASUREMENT
        if key in DIAGNOSTIC_KEYS:
            from homeassistant.const import EntityCategory

            self._attr_entity_category = EntityCategory.DIAGNOSTIC

    async def async_added_to_hass(self):
        self.async_on_remove(self.runtime.subscribe(self.async_write_ha_state))
        if self.key == "plan_summary":
            self.async_on_remove(self.runtime.executor.subscribe(self.async_write_ha_state))

    @property
    def native_value(self):
        if self.key == "plan_summary":
            return self.runtime.executor.policy_values().get(self.key)
        return self.runtime.values.get(self.key)

    @property
    def extra_state_attributes(self):
        if self.key == "controller":
            return self.runtime.details
        attributes = {"explanation": HELP[self.key][1]} if self.key in HELP else None
        if self.key in REASON_KEYS:
            attributes = {**(attributes or {}), "why": self._why()}
            if self.key == "boost_reason" and short_reason(self.native_value):
                attributes["short"] = short_reason(self.native_value)
        extra = self._details()
        return {**(attributes or {}), **extra} if extra else attributes

    def _details(self) -> dict:
        """Extra read-only facts for a few sensors. Never raises: display only."""
        runtime, key = self.runtime, self.key
        try:
            if key == "measured_surplus_kw":
                return runtime.executor.solar_details()
            if key == "boost_reason":
                codes = runtime.executor.boost_blockers()
                instead = runtime.executor.boost_superseded_by()
                return {
                    "blockers": [short_reason(code) or explain(code) for code in codes],
                    **(
                        {"superseded_by": instead, "short": short_reason(instead)}
                        if instead
                        else {}
                    ),
                }
            if key == "commands_last_24h":
                return runtime.executor.usage()["commands"]
            if key == "requests_last_24h":
                return runtime.executor.usage()["requests"]
            if key == "element_starts_24h":
                from homeassistant.util import dt as dt_util

                return runtime.activity.summary(dt_util.utcnow())
            report = runtime.heater_reports
            if key == "heater_error_codes":
                return {
                    "reported": telemetry.errors(report)[1],
                    "volatile_errors": report["volatile_errors"],
                    "non_volatile_errors": report["non_volatile_errors"],
                    "status_flags": report["status_flags"],
                }
            if key == "heater_firmware":
                return {"wifi_firmware": report["wifi_firmware"]}
        except Exception:  # noqa: BLE001 - an attribute must never remove the sensor
            return {}
        return {}

    def _why(self) -> str:
        """The controller's own plain-language reason for the code this sensor shows."""
        try:
            executor = self.runtime.executor
            if self.key == "boost_reason" and (instead := executor.boost_superseded_by()):
                return BOOST_SUPERSEDED[instead]
            if self.key == "controller_reason" and (
                target := executor.confirming_override_target()
            ):
                return confirming_override(target)
            if (
                self.key == "decision"
                and self.native_value == "heater_state_not_controlled"
                and executor.controller.enabled
                and executor.controller.state == "observing"
            ):
                return WAITING_FOR_READING
            s = executor.policy.s
            qualify, doubtful = (
                s.qualify.total_seconds() / 60,
                s.qualify_doubtful.total_seconds() / 60,
            )
            return explain(self.native_value, s.peak_start_kw, qualify, doubtful)
        except AttributeError:
            return explain(self.native_value)


class ControllerSensor(ShadowSensor):
    """Production controller status (read-only; no entity here commands anything)."""

    _attr_icon = "mdi:robot-outline"

    def __init__(self, runtime, entry, key, name, unit):
        super().__init__(runtime, entry, key, name, unit)
        self._heartbeat = Heartbeat()
        if key in CONTROLLER_TIMESTAMPS:
            self._attr_device_class = SensorDeviceClass.TIMESTAMP

    async def async_added_to_hass(self):
        await super().async_added_to_hass()
        self.async_on_remove(self.runtime.executor.subscribe(self.async_write_ha_state))

    @property
    def native_value(self):
        if self.key == "controller_evaluated_at":
            executor = self.runtime.executor
            ctl = executor.controller
            return self._heartbeat.value(
                executor.last_evaluated_at, (ctl.enabled, ctl.state, ctl.fault, ctl.reason)
            )
        return self.runtime.executor.values().get(self.key)

    @property
    def extra_state_attributes(self):
        if self.key == "controller_state":
            return self.runtime.executor.details()
        if self.key == "override_status":
            from homeassistant.util import dt as dt_util

            controller = self.runtime.executor.controller
            return {
                **controller.override_view(dt_util.utcnow()),
                "refusal": controller.refusal,
                "time_zone": controller.time_zone,
            }
        if self.key == "fault":
            base = super().extra_state_attributes or {}
            ctl = self.runtime.executor.controller
            return {
                **base,
                "last_acknowledged_fault": ctl.last_acknowledged_fault,
                "last_acknowledged_at": ctl.last_acknowledged_at,
            }
        return super().extra_state_attributes


class ThermalStateSensor(ShadowSensor):
    """0.7.0 read-only tank-state ESTIMATE from the bottom-of-tank reading,
    the meter-detected element and the clock. Diagnostics only: it never
    affects heater commands. Attributes separate measured, estimated and
    inferred values, each with its basis and confidence."""

    _attr_icon = "mdi:thermometer-water"

    def __init__(self, runtime, entry):
        super().__init__(
            runtime, entry, "tank_thermal_state", "Tank thermal state (estimate)", None
        )
        from homeassistant.const import EntityCategory

        self._attr_entity_category = EntityCategory.DIAGNOSTIC

    @property
    def native_value(self):
        return self.runtime.thermal.state

    @property
    def extra_state_attributes(self):
        from homeassistant.util import dt as dt_util

        return self.runtime.thermal.summary(dt_util.utcnow())


class ControllerTelemetrySensor(ShadowSensor):
    """Stable backend event contract for Recorder and independently built views."""

    def __init__(self, runtime, entry):
        super().__init__(runtime, entry, "controller_telemetry", "Controller telemetry", None)

    async def async_added_to_hass(self):
        await super().async_added_to_hass()
        self.async_on_remove(self.runtime.executor.subscribe(self.async_write_ha_state))

    @property
    def native_value(self):
        event = self.runtime.telemetry
        return event["controller"]["reason"] if event else "awaiting_observations"

    @property
    def extra_state_attributes(self):
        return self.runtime.telemetry
