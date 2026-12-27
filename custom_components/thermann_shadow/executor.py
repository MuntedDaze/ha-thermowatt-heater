"""Home Assistant side of the production executor.

Every minute (and on each new bridge status):

* builds an ``Observation`` from existing HA states only (no cloud requests);
* feeds the local GoodWe sample and the Thermann reading to ONE coordinated
  policy (``simple_policy``) together with the EMHASS forecast and the tariff;
* runs the pure ``Controller`` state machine on the policy's wanted state;
* persists controller state BEFORE publishing; a failed save sends nothing;
* publishes at most the single MQTT message the controller returns, through
  the app's guarded exact-prior OFF/45/62/70 command topic. Never retried here;
* sends the expiring Smart polling plan only when the app reports Smart.

Shadow observation: while automatic control is OFF (the default) the same
policy runs on the observed heater state and records the command it WOULD send
(respecting the same 15-minute spacing). Nothing is published.

A fresh installation cannot command anything: automatic control is OFF, no
command topic is configured and the four-state qualification is false.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import re
from dataclasses import replace
from datetime import datetime, timedelta, time

from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .config import DOMAIN, solar_start_headroom_kw
from .controller import (
    COMMAND_WINDOW,
    CONFIRMING,
    ESSENTIAL_EXTRA_COMMANDS,
    HEAT_RANK,
    OBSERVING,
    PROTECTIVE_PAUSE,
    RECOVERY,
    STEADY,
    TARGET_C,
    Controller,
    ControllerConfig,
    Observation,
    OPTIONAL_REASONS,
    OVERRIDE_REASON,
    Want,
    OPTIONAL_EXIT_REQUEST_RESERVE,
    expected_command_topic,
    heater_state,
    payload_for,
    refresh_topic,
)
from zoneinfo import ZoneInfo
from . import notices, telemetry
from .adaptive import smart_plan
from .presentation import BOOST_SUPERSEDED
from .simple_policy import HOLD, NORMAL, STORAGE, PolicySettings, SimplePolicy, Snapshot
from .solar import PROTECTIVE_REASONS, ct_free_record, grid_sanity
from .model import timestamp

LOG = logging.getLogger(__name__)
STORAGE_VERSION = 1
NOTIFY_SERVICE = re.compile(r"^[a-z0-9_]{1,64}$")
VENDOR_MODES = {"Manual", "Schedule", "Eco", "Off", "Holiday", "Unknown"}
SHADOW_LOG_LENGTH = 30
# With these, meeting the other conditions would still not start a boost.
NO_BOOST_POSSIBLE = {"boost_disabled", "peak_heating_locked_out", "same_as_normal_target"}
# Longest healthy quiet interval of a Smart v3 plan (8 hours overnight).
SMART_OWNER_CHECK_MAX_SECONDS = 28800
# Schedule pre-transition Smart reads slightly ahead of non-peak boundaries so
# a failing poll (up to 20 s timeout) reports backoff before the transition,
# while a healthy poll stays <= 60 s fresh through the 20 s command interval.
TRANSITION_POLL_LEAD = timedelta(seconds=30)


def controller_config(
    options: dict, poll_minutes: float = 30.0, expected_topic: str | None = None
) -> ControllerConfig:
    from .config import DEFAULT_OPTIONS

    values = {**DEFAULT_OPTIONS, **options}
    return ControllerConfig(
        command_topic=str(values["controller_command_topic"]).strip(),
        max_commands_per_day=int(values["controller_max_commands_per_day"]),
        confirmation_timeout_minutes=float(values["controller_confirmation_timeout_minutes"]),
        max_requests_per_day=int(values["controller_max_requests_per_day"]),
        poll_interval_minutes=poll_minutes,
        expected_command_topic=expected_topic,
        tariff_verified=values["tariff_verified"] is True,
        four_state_qualified=values["controller_four_state_qualified"] is True,
        element_kw=float(values["element_kw"]),
        solar_cooldown_minutes=float(values["solar_cooldown_minutes"]),
    )


class Executor:
    def __init__(self, hass, entry, runtime) -> None:
        self.hass, self.entry, self.runtime = hass, entry, runtime
        self.store = Store(hass, STORAGE_VERSION, f"{DOMAIN}.{entry.entry_id}.controller")
        self.controller = Controller()
        self.last_evaluated_at = None  # not restored; only a completed evaluation updates it
        self.lock = asyncio.Lock()
        self.listeners: set = set()
        self.last_observation: Observation | None = None
        self.last_decision = None
        self.last_snapshot = None
        # Any of them may be left from before a crash: the first check clears those.
        self._notices: set[str] = set(notices.TEXT)
        self.shadow: list[dict] = []  # would-be commands while control is OFF
        self.save_failed = False
        self._saved: dict | None = None
        self._refresh_wanted = False
        self._last_poll_plan_at = None
        self.reset_policy()
        self.configure(entry.options)

    # ------------------------------------------------------------------ setup
    def configure(self, options) -> None:
        from .config import DEFAULT_OPTIONS

        values = {**DEFAULT_OPTIONS, **options}
        self.controller.time_zone = self.runtime.settings.time_zone
        self.cfg = controller_config(values, self._poll_minutes(), self._expected_topic())
        economic_change = any(
            values[key] != self.runtime.native_options[key]
            for key in ("optional_heat_margin_aud_per_kwh", "pause_min_saving_aud")
        )
        economic_change = economic_change or any(
            values[key] != self.runtime.native_options[key]
            for key in (
                "baseline_c",
                "normal_storage_c",
                "solar_boost_c",
                "tank_litres",
                "element_kw",
                "completion_margin_minutes",
                "optional_solar_boost",
                "peak_heating_policy",
                "boost_useful_fraction",
                "boost_min_saving_aud",
                "weekend_solar_heating",
                "weekend_pv_start_kw",
                "weekend_end_time",
                "peak_command_lead_minutes",
            )
        )
        economic_change = economic_change or solar_start_headroom_kw(
            values
        ) != solar_start_headroom_kw(self.runtime.native_options)
        self.runtime.set_native_reference(options)
        if economic_change:
            self.reset_policy()
        self.notify_service = str(values["controller_notify_service"]).strip()

    def reset_policy(self) -> None:
        settings = self.runtime.settings
        self.policy = SimplePolicy(
            PolicySettings(
                baseline_c=int(self.runtime.native_options["baseline_c"]),
                normal_c=int(self.runtime.native_options["normal_storage_c"]),
                storage_c=int(self.runtime.native_options["solar_boost_c"]),
                boost_enabled=self.runtime.native_options["optional_solar_boost"],
                weekend_enabled=self.runtime.native_options["weekend_solar_heating"],
                weekend_pv_kw=self.runtime.native_options["weekend_pv_start_kw"],
                weekend_end=time.fromisoformat(self.runtime.native_options["weekend_end_time"]),
                peak_lead=timedelta(
                    minutes=self.runtime.native_options["peak_command_lead_minutes"]
                ),
                peak_policy=self.runtime.native_options["peak_heating_policy"],
                element_kw=float(self.runtime.native_options["element_kw"]),
                kwh_per_c=float(self.runtime.native_options["tank_litres"]) * 4.186 / 3600,
                # Decision D3: element power, 3.0 kW for a 3 kW element.
                peak_start_kw=float(self.runtime.native_options["element_kw"])
                + solar_start_headroom_kw(self.runtime.native_options),
                meter_max_age=timedelta(seconds=settings.grid_max_age_seconds),
                soft_target_margin=timedelta(
                    minutes=float(self.runtime.native_options["completion_margin_minutes"])
                ),
                boost_useful_fraction=float(self.runtime.native_options["boost_useful_fraction"]),
                boost_min_saving=float(self.runtime.native_options["boost_min_saving_aud"]),
                feed_in_rate=settings.feed_in_rate,
                tariff_clock=settings.tariff_clock,
                time_zone=settings.time_zone,
                daytime_start=time.fromisoformat(self.runtime.native_options["daytime_start"]),
                storage_ready=time.fromisoformat(self.runtime.native_options["storage_ready_time"]),
                baseline_start=time.fromisoformat(self.runtime.native_options["baseline_start"]),
                optional_heat_margin=self.runtime.native_options[
                    "optional_heat_margin_aud_per_kwh"
                ],
                pause_min_saving=self.runtime.native_options["pause_min_saving_aud"],
            ),
            self.runtime.tariffs,
        )

    async def async_load(self) -> None:
        data = await self.store.async_load()
        self.controller = Controller.from_dict(data)
        self.controller.time_zone = self.runtime.settings.time_zone
        self._saved = data if isinstance(data, dict) else None
        self.controller.restored(dt_util.utcnow())
        if data is not None:
            self._dismiss("control_restored")
        self.runtime.controller_active = self.controller.enabled
        # Restart: one guarded on-demand status read, so the first decision does
        # not wait for the next poll (the bridge ignores it unless enabled).
        self._refresh_wanted = self.controller.enabled

    def _expected_topic(self) -> str | None:
        """Command topic of the MAPPED heater, from its entity registry entry."""
        try:
            from homeassistant.helpers import entity_registry as er

            entry = er.async_get(self.hass).async_get(self.runtime.sources.get("heater", ""))
        except Exception:  # noqa: BLE001 - no registry: no extra check
            return None
        return expected_command_topic(entry.unique_id if entry else None)

    def _poll_minutes(self) -> float:
        state = self.hass.states.get(self.runtime.sources.get("cloud_health", ""))
        seconds = state.attributes.get("poll_interval_seconds") if state else None
        if isinstance(seconds, (int, float)) and 60 <= seconds <= 7200:
            return seconds / 60
        return 30.0

    def subscribe(self, listener):
        self.listeners.add(listener)
        return lambda: self.listeners.discard(listener)

    # ------------------------------------------------------------------ owner actions
    async def async_set_enabled(self, enabled: bool) -> None:
        missing = self.cfg.missing_commissioning()
        if enabled and missing:
            from homeassistant.exceptions import HomeAssistantError

            raise HomeAssistantError(
                "Automatic control cannot be enabled until commissioning is complete: "
                + ", ".join(missing)
                + ". Nothing was changed."
            )
        async with self.lock:
            self.controller.set_enabled(enabled, dt_util.utcnow())
            self.runtime.controller_active = enabled
            self._refresh_wanted = enabled  # activation: one guarded status read
            await self._save()
        self._notify_listeners()

    async def async_set_holiday(self, which: str, value) -> bool:
        """Owner: the holiday departure or return DATE (date entities)."""
        async with self.lock:
            done = self.controller.set_holiday_date(dt_util.utcnow(), which, value)
            await self._save()
        self._notify_listeners()
        return done

    async def async_owner_action(self, action: str) -> bool:
        async with self.lock:
            now = dt_util.utcnow()
            done = {
                "hold": lambda: (self.controller.set_hold(now), True)[1],
                "resume": lambda: self.controller.resume(now),
                "acknowledge": lambda: self.controller.acknowledge(now),
                "guest_start": lambda: self.controller.start_guest(now),
                "guest_cancel": lambda: self.controller.cancel_guest(now),
                "holiday_cancel": lambda: self.controller.cancel_holiday(now),
            }[action]()
            await self._save()
        self._notify_listeners()
        return done

    async def async_override(self, action: str, **request) -> bool:
        """Start, schedule or cancel an override, or set or cancel a holiday. Persisted
        before anything acts on it; commands still go through the normal gates."""
        async with self.lock:
            call = {
                "start": self.controller.start_override,
                "schedule": self.controller.schedule_override,
                "cancel": self.controller.cancel_override,
                "holiday": self.controller.plan_holiday,
                "holiday_cancel": self.controller.cancel_holiday,
            }[action]
            before = copy.deepcopy(self.controller)
            done = call(dt_util.utcnow(), **request)
            if done and not await self._save():
                # Not persisted: it would not survive a restart, so refuse it.
                before.refusal = "controller_state_could_not_be_saved"
                self.controller, done = before, False
        self._notify_listeners()
        return done

    # ------------------------------------------------------------------ evaluation
    def observe(self, now: datetime) -> Observation:
        states, sources = self.hass.states, self.runtime.sources
        obs = Observation(now=now, mqtt_ready="mqtt" in self.hass.config.components)
        obs.poll_at = self.runtime.poll_at
        obs.morning_availability = self.runtime.values.get("morning_availability")
        obs.low_water_assessment = self.runtime.details.get("morning_availability")
        obs.heater_meter_mapped = bool(self.runtime.sources.get("heater_power"))
        obs.heater_meter_quality = self.runtime.circuit.quality
        mode = states.get(sources.get("mode", ""))
        if mode is not None and mode.state in VENDOR_MODES:
            obs.mode = mode.state
            # Same entity as the mode, so the two can never disagree in time.
            obs.protective_pause = telemetry.decode(mode.attributes)["protective_pause"]
        heater = states.get(sources.get("heater", ""))
        if heater is not None and heater.state != "unavailable":
            obs.target_c = _number(heater.attributes.get("temperature"))
            obs.temperature_c = _number(heater.attributes.get("current_temperature"))
        health = states.get(sources.get("cloud_health", ""))
        if health is not None and health.state != "unavailable":
            attrs = health.attributes
            obs.cloud_health = health.state
            obs.auth_mode = attrs.get("auth_guard_mode")
            obs.consecutive_failures = _int(attrs.get("consecutive_failures"))
            obs.cooldown_seconds = _int(attrs.get("cooldown_remaining_seconds"))
            flag = attrs.get("commands_enabled")
            obs.bridge_commands_enabled = flag if isinstance(flag, bool) else None
            last = attrs.get("last_command")
            obs.last_command = dict(last) if isinstance(last, dict) else None
            obs.bridge_refresh_limit = _int(attrs.get("command_status_refresh_limit_24h"))
            obs.bridge_refreshes_24h = _int(attrs.get("command_status_refreshes_24h"))
            pending = attrs.get("command_confirmation_pending")
            obs.bridge_confirmation_pending = pending if isinstance(pending, bool) else None
            policy = attrs.get("command_policy")
            obs.bridge_command_policy = policy if isinstance(policy, str) else None
            transitions = attrs.get("command_transitions")
            obs.bridge_transitions = list(transitions) if isinstance(transitions, list) else None
        health_reading = self.runtime._reading("cloud_health")
        diagnostics_fresh = bool(
            health_reading
            and not health_reading.restored
            and self.runtime.boot <= health_reading.observed_at <= now
            and now - health_reading.observed_at <= timedelta(minutes=self._poll_minutes() + 5)
        )
        obs.cloud_diagnostics_fresh = bool(
            diagnostics_fresh and now - health_reading.observed_at <= timedelta(seconds=120)
        )
        obs.bridge_starting = now - self.runtime.boot <= timedelta(minutes=self._poll_minutes() + 5)
        obs.bridge_available = (
            mode is not None
            and mode.state != "unavailable"
            and obs.cloud_health is not None
            and diagnostics_fresh
        )
        counter = states.get(sources.get("requests", ""))
        if counter is not None:
            obs.requests_total = _int(counter.state)
        obs.element = self.runtime.circuit.state
        obs.element_confidence = "verified" if self.runtime.circuit.valid else "none"
        forecast = self.runtime.forecast
        obs.forecast_available = (
            bool(forecast is not None and forecast.slots)
            if self.runtime.settings.forecast_enabled
            else None
        )
        if health is not None:
            self._quiet_deadline(obs, health.attributes.get("adaptive_polling"))
        return obs

    def _quiet_state(self, obs, decision):
        controller = self.controller
        if (
            not controller.enabled
            or controller.state not in STEADY
            or controller.hold
            or controller.intent
            or decision is None
            or decision.command
            or decision.state != obs.heater_state
            or obs.heater_state != controller.heater
            or (obs.heater_meter_mapped and obs.heater_meter_quality != "verified")
        ):
            return None
        if (
            self.runtime.temperature_c is None
            and self.runtime.native_options["optional_solar_boost"]
            and (
                self.runtime.power_budget is not None
                or getattr(self.runtime, "ct_free_solar_start_ready", False)
            )
            and self.policy.surplus_qualified(obs.now)
        ):
            return None
        if decision.reason in {"baseline", "weekend_day_ended"}:
            # A reported cold baseline is a useful progress observation, even
            # though CT-free operation cannot prove the element energised.
            if (
                obs.temperature_c is None
                or obs.temperature_c < self.policy.s.baseline_c - self.policy.s.hysteresis_c
            ):
                return None
            return "baseline"
        if (
            decision.state == "off"
            and decision.plan.get("mode") == "peak"
            and self.runtime.native_options["peak_heating_policy"]
            == "Never schedule heating during peak"
        ):
            return "off"
        return None

    def _quiet_deadline(self, obs, schedule):
        """Use the bridge's accepted schedule for passive alerts only."""
        health = self.runtime._reading("cloud_health")
        if (
            not health
            or health.restored
            or not self.runtime.boot <= health.observed_at <= obs.now
            or obs.now - health.observed_at > timedelta(seconds=120)
        ):
            return
        if (
            not self._bridge_smart(
                self.hass.states.get(self.runtime.sources.get("cloud_health", ""))
            )
            or obs.cloud_health != "ok"
            or obs.auth_mode != "authorized"
            or not isinstance(schedule, dict)
            or schedule.get("active") is not True
            or schedule.get("plan_version") != 3
            or schedule.get("reason")
            not in ("stable_baseline", "stable_off", "quiet_before_decision")
            or obs.poll_at is None
            or obs.poll_at > obs.now
        ):
            return
        owner = schedule.get("owner_check_seconds")
        next_at = schedule.get("next_at")
        interval = schedule.get("interval_seconds")
        receipt = self.runtime._reading("cloud_health", "last_successful_poll")
        try:
            if receipt is None:
                return
            received_at = timestamp(receipt.value)
            # HA's timestamp sensor state can omit fractional seconds. Its
            # diagnostics attributes carry the original bridge receipt.
            if obs.poll_at not in (received_at, received_at.replace(microsecond=0)):
                return
        except (ValueError, OverflowError):
            return
        if (
            type(owner) is not int
            or not 1800 <= owner <= SMART_OWNER_CHECK_MAX_SECONDS
            or type(next_at) not in (int, float)
            or type(interval) not in (int, float)
            or not 0 < interval <= owner + 1
            or not obs.poll_at.timestamp()
            <= next_at
            <= max(obs.now.timestamp(), obs.poll_at.timestamp() + owner) + 1
        ):
            return
        # When overdue the bridge clamps next_at to its current wall time.
        # Bound it by the accepted interval for this actual status sample.
        delay = min(next_at - obs.poll_at.timestamp(), interval, owner)
        obs.passive_status_deadline = obs.poll_at + timedelta(seconds=delay, minutes=5)

    def _event_decision_at(self, now, decision, decision_at):
        """Observe slightly ahead of real policy transitions so a healthy read
        reuses its strict prior and a failing read reports backoff first."""
        moments = []
        boundary = self.runtime.values.get("next_tariff_change")
        if boundary is not None:
            if self.runtime.values.get("next_tariff_kind") == "peak":
                moments.append(boundary - self.policy.s.peak_lead)
            else:
                lead = boundary - TRANSITION_POLL_LEAD
                moments.append(lead if lead >= now else boundary)
        if boundary is not None and self.runtime.values.get("next_tariff_kind") == "peak":
            check = boundary - timedelta(
                minutes=self.runtime.native_options["pre_peak_observation_minutes"]
            )
            poll_at = self.last_observation.poll_at if self.last_observation else None
            if check >= now and (poll_at is None or poll_at < check):
                moments.append(check)
        for stamp in (
            self.controller.guest_until,
            self.controller.holiday_start,
            self.controller.holiday_return,
        ):
            when = _dt(stamp)
            if when is not None and when >= now:
                moments.append(when)
        # Scheduled override starts: read just before acting on them.
        for when in self.controller.override_moments():
            lead = when - TRANSITION_POLL_LEAD
            if when >= now:
                moments.append(lead if lead >= now else when)
        # Flat/no-afternoon-peak service windows also have known local transitions.
        zone = ZoneInfo(self.runtime.settings.time_zone)
        today = now.astimezone(zone).date()
        for day in (today, today + timedelta(days=1)):
            if day.weekday() < 5:
                for clock in (self.policy.s.daytime_start, self.policy.s.baseline_start):
                    when = datetime.combine(day, clock, zone)
                    if when >= now and self.policy._kind(when) != "peak":
                        lead = when - TRANSITION_POLL_LEAD
                        moments.append(lead if lead >= now else when)
        # Retain actual start/pause/override decisions, but use the adjusted
        # boundary above rather than the old ten-minute advance fetch.
        if decision_at is not None and decision_at != boundary:
            moments.append(decision_at)
        if decision.command:
            moments.append(now)
        # A verified full-solar opportunity can make a new probe consequential.
        if (
            self.runtime.temperature_c is None
            and (
                self.runtime.power_budget is not None
                or getattr(self.runtime, "ct_free_solar_start_ready", False)
            )
            and self.runtime.native_options["optional_solar_boost"]
            and self.policy.surplus_qualified(now)
        ):
            moments.append(now)
        return min((at for at in moments if at >= now), default=None)

    def decide(self, now: datetime, obs: Observation):
        """One policy decision from the measurements (never a request)."""
        runtime, controller = self.runtime, self.controller
        if controller.enabled:
            # While a command awaits confirmation the policy plans from the
            # state it requested (found by the end-to-end test: planning from
            # the old state wanted it back and bypassed the spacing).
            state = controller.planning_state(obs)
            last = controller.last_command_at()
        else:
            state = heater_state(obs.mode, obs.target_c)
            last = _dt(self.shadow[-1]["at"]) if self.shadow else None
        grid = runtime.grid_import_kw
        grid_reading = runtime._reading("grid")
        expected_record = ct_free_record(
            runtime.sources.get("grid"),
            grid_reading.unit if grid_reading else None,
            runtime.settings.import_positive,
            runtime.settings.element_kw,
        )
        # An "unavailable" report has no Reading; its retained unit attribute
        # still identifies the same commissioned meter. It never grants a vote.
        raw_grid = self.hass.states.get(runtime.sources.get("grid") or "")
        gap_record = ct_free_record(
            runtime.sources.get("grid"),
            raw_grid.attributes.get("unit_of_measurement") if raw_grid else None,
            runtime.settings.import_positive,
            runtime.settings.element_kw,
        )
        site_quality = grid_sanity(
            grid,
            runtime._kw("pv_ac", now),
            runtime._kw("house", now),
            runtime.settings.pv_ac_limit_kw,
        )
        runtime.ct_free_site_quality = site_quality
        ct_free_commissioned = bool(
            (expected_record or gap_record)
            and runtime.native_options["ct_free_solar_verification"]
            == (expected_record or gap_record)
            and not runtime.sources.get("heater_power")
            and not runtime.native_options["heater_meter_verification"]
        )
        ct_free_valid = bool(
            grid is not None
            and ct_free_commissioned
            and -grid <= runtime.settings.pv_ac_limit_kw * 1.10
        )
        # A current valueless meter report is a gap, not evidence. Before any
        # optional session it keeps earlier genuine votes (the policy's gap and
        # freshness limits still expire them); a session keeps the loss reset.
        missing_gap = bool(
            grid is None
            and getattr(runtime, "grid_value_missing", False)
            and not runtime.solar_input_loss_pending
            and not runtime._optional_active()
            and (runtime.power_budget is not None or ct_free_commissioned)
        )
        runtime.ct_free_solar_valid = ct_free_valid
        runtime.ct_free_solar_start_ready = (
            ct_free_valid and site_quality == "consistent_measured_site_power"
        )
        switching_transient = bool(
            (
                getattr(runtime, "circuit_switching_transient", False)
                or getattr(runtime, "circuit_switch_pending", False)
            )
            and not runtime.solar_input_loss_pending
        )
        if grid is not None:
            # Physical budget always uses measured watts. Optional upgrades from
            # baseline still require raw export: existing baseline heat is not a
            # new discretionary solar purchase. Never credit aggregate inference.
            watts = (
                runtime.circuit.watts
                if runtime.power_budget is not None
                and runtime._effective_heater_state() in (STORAGE, "normal_storage")
                else 0.0
            )
            at = runtime.grid_observed_at
            if runtime.power_budget is not None:
                at = min(at, runtime.circuit.observed_at)
            if (
                at is not None
                and not switching_transient
                and (
                    not runtime.shared_energy
                    or (
                        (runtime.power_budget is not None or ct_free_valid)
                        and (
                            runtime.shared_grid_voted_at is None
                            or runtime.grid_observed_at > runtime.shared_grid_voted_at
                        )
                    )
                )
            ):
                self.policy.add_meter(at, grid, heater_kw=watts / 1000)
                if runtime.shared_energy:
                    runtime.shared_grid_voted_at = runtime.grid_observed_at
            elif switching_transient and not runtime._optional_active():
                self.policy.note_missing()
        elif missing_gap:
            self.policy.note_missing()  # unmeasured: pauses qualification, never votes
        else:
            self.policy.samples.clear()  # a loss breaks qualification continuity
        if (
            runtime.power_budget is None
            and not ct_free_valid
            and not missing_gap
            and not switching_transient
        ):
            self.policy.samples.clear()
        pv = runtime._kw("pv", now)
        pv_reading = runtime._reading("pv")
        self.policy.add_pv(pv_reading.observed_at if pv_reading else None, pv)
        forecast = runtime.forecast.slots if runtime.forecast is not None else ()
        snapshot = Snapshot(
            now=now,
            heater_state=state,
            reading_c=runtime.temperature_c,
            reading_at=runtime.poll_at,
            learned_rates={
                target: info["planning_rate_c_per_hour"]
                for target in (45, 62, 70)
                if (info := runtime.learning(now, target))["affects_control"]
            },
            required_export_kw=max(0, -grid) if grid is not None else None,
            forecast=tuple(forecast),
            last_command_at=last,
            heater_meter_valid=(
                runtime.power_budget is not None
                or (switching_transient and runtime._optional_active())
            )
            and not runtime.solar_input_loss_pending,
            ct_free_solar_valid=ct_free_valid and not runtime.solar_input_loss_pending,
            optional_measurement_lost=runtime.solar_input_loss_pending,
            # No optional start is ever made on a tick whose latest meter
            # report has no value, CT or CT-free, whatever earlier votes say.
            optional_start_quality="grid_measurement_missing"
            if missing_gap
            else "heater_meter_switching_transition"
            if switching_transient
            else site_quality
            if ct_free_valid and not runtime.ct_free_solar_start_ready
            else None,
            optional_adoption_ready=controller.solar_adoption_ready(obs, self.cfg),
            protective_exit_pending=controller.protective_exit is not None,
            optional_cooldown_until=_dt(controller.optional_cooldown_until),
            optional_session_active=controller.solar_session_active
            or bool(
                controller.intent
                and controller.intent.get("reason") in OPTIONAL_REASONS
                and controller.intent.get("target") != "off"
            ),
            optional_allowed=(
                not controller.enabled
                or (
                    controller.commands_in_window(now) < self.cfg.max_commands_per_day
                    and controller.requests_last_24h(now) is not None
                    and controller.requests_last_24h(now) + OPTIONAL_EXIT_REQUEST_RESERVE
                    <= self.cfg.max_requests_per_day
                )
            ),
            measured_element_kw=runtime.circuit.watts / 1000
            if runtime.circuit.valid and runtime.circuit.state == "on"
            else None,
            owner_override=controller.enabled
            and (controller.hold or controller.state == "owner_override"),
            holiday=controller.holiday_active(now),
            override_12h=controller.guest_active(now),
            override_target_c=controller.guest_target_c,
            override_restore=controller.restore_for_policy(),
            weekend_latched=controller.weekend_heat_date
            == now.astimezone(ZoneInfo(runtime.settings.time_zone)).date().isoformat(),
            weekend_ended=controller.weekend_end_date
            == now.astimezone(ZoneInfo(runtime.settings.time_zone)).date().isoformat(),
        )
        decision = self.policy.decide(snapshot)
        if (
            state is None
            and controller.enabled
            and controller.state == OBSERVING
            and controller.heater in TARGET_C
        ):
            # Waiting for the first reading after a restart. Memory may still say that a
            # protective Off is owed (from 45 °C too, if peaks must not heat), so that it is
            # tracked and the owner is told. It may never ask for heat, and nothing is sent
            # before the reading.
            remembered = self.policy.decide(replace(snapshot, heater_state=controller.heater))
            if remembered.state == "off" and remembered.reason in PROTECTIVE_REASONS:
                decision = remembered
        self.last_snapshot = snapshot  # display only
        if (
            decision.reason == "heater_state_not_controlled"
            and controller.last_observed_heater == "off"
        ):
            # Diagnostic only: unknown state must still HOLD. Ask the same
            # policy whether restoring the last observed OFF would be wanted
            # now, preserving peak/holiday/owner and economic OFF decisions.
            restore = self.policy.decide(replace(snapshot, heater_state="off"))
            # _send records the thermostat requirement before command gates.
            # Keep it through spacing/freshness holds, but not deliberate OFF
            # or the pre-peak command-slot reservation (which never calls _send).
            target = restore.plan.get("desired_target_c")
            if target is not None:
                decision = replace(
                    decision,
                    plan={**decision.plan, "unconfirmed_restore_target_c": target},
                )
        self.last_decision = decision
        return decision, state

    def _record_shadow(self, now: datetime, decision, state) -> None:
        if self.controller.enabled:
            return
        if decision.command is None or state is None or decision.state == HOLD:
            return
        payload = payload_for(decision.state, state)
        if (
            self.shadow
            and self.shadow[-1]["would_send"] == payload
            and _dt(self.shadow[-1]["at"])
            .astimezone(ZoneInfo(self.runtime.settings.time_zone))
            .date()
            == now.astimezone(ZoneInfo(self.runtime.settings.time_zone)).date()
        ):
            # The heater is not changed in shadow mode, so the same wish recurs
            # after every spacing interval: recorded once a (Hobart) day. The
            # next day's command is recorded again (0.9.1, audit M7), so each
            # day's park is visible.
            return
        self.shadow = (
            self.shadow
            + [
                {
                    "at": now.isoformat(),
                    "would_send": payload,
                    "reason": decision.reason,
                    "layer": decision.layer,
                }
            ]
        )[-SHADOW_LOG_LENGTH:]

    async def async_step(self, now: datetime | None = None) -> None:
        async with self.lock:
            now = now or dt_util.utcnow()
            self.cfg = controller_config(
                self.entry.options, self._poll_minutes(), self._expected_topic()
            )
            obs = self.observe(now)
            self.last_observation = obs
            # Before the policy looks: an override that starts or ends now must
            # be visible to this evaluation.
            self.controller.tick_overrides(now, obs)
            decision, state = self.decide(now, obs)
            self._record_shadow(now, decision, state)
            day = now.astimezone(ZoneInfo(self.runtime.settings.time_zone)).date().isoformat()
            if self.controller.enabled and decision.plan.get("weekend_day_latched"):
                self.controller.weekend_heat_date = day
            if self.controller.enabled and decision.plan.get("weekend_day_ended"):
                self.controller.weekend_end_date = day
            want = Want(decision.state, decision.reason, decision.layer, dict(decision.plan))
            effects = self.controller.step(obs, want, self.cfg)
            self.runtime.controller_active = self.controller.enabled
            if self._look_for_pause_end(now, obs):
                self._refresh_wanted = True
            state_saved = await self._save()
            if state_saved and (
                self.controller.protective_exit
                or (
                    not self.controller.solar_session_active
                    and self.controller.intent is None
                    and not self.controller.fault
                )
            ):
                self.runtime.solar_input_loss_pending = False
            if not state_saved:
                # Never publish an intent that is not persisted (restart safety).
                effects = [e for e in effects if e.kind != "publish"]
                if self.controller.intent:
                    effects += self.controller.publish_failed(now)
            for effect in [e for e in effects if e.kind == "publish"]:
                try:
                    from homeassistant.components import mqtt

                    await mqtt.async_publish(self.hass, effect.topic, effect.payload, 1, False)
                    LOG.info("Controller published %s (intent %s).", effect.payload, effect.key)
                except Exception:  # noqa: BLE001 - any failure is a fault; never retried
                    LOG.warning("Controller MQTT publish failed; automatic control locked.")
                    effects += self.controller.publish_failed(now)
                    await self._save()
            if self._refresh_wanted and self.controller.enabled:
                await self._request_refresh()
            for effect in effects:
                if effect.kind == "notify":
                    await self._notify(effect)
                elif effect.kind == "resolve":
                    self._dismiss(effect.key)
            # An already-selected storage target needs no new start decision:
            # no real GETs for a latest-start or zero-benefit pause window.
            storing = (self.policy.setpoint(state) or 0) >= int(
                self.runtime.native_options["normal_storage_c"]
            )
            actual_actions = [
                self.runtime.values.get("next_tariff_change"),
                decision.plan.get("next_baseline"),
            ]
            if self.controller.enabled:
                actual_actions += [now] if decision.command else []
                if not storing:
                    actual_actions += [
                        decision.plan.get("best_start"),
                        decision.plan.get("latest_start"),
                    ]
            actual_actions = [when for when in actual_actions if when is not None and when >= now]
            await self._publish_poll_plan(
                now, obs, decision, min(actual_actions) if actual_actions else None
            )
            self.runtime.record_event(now, obs, decision)
            self._sync_notices(now, obs)
            self.last_evaluated_at = now
        self._notify_listeners()

    def _look_for_pause_end(self, now, obs) -> bool:
        """The meter shows heating, the last status still showed the heater's own
        pause, and less heat is wanted (a peak, a holiday, an ended override): ask
        for an early reading, so it is not left heating until the next scheduled
        one. At most a few in one pause; the app applies its own limits too."""
        controller, pause = self.controller, self.controller.heater_pause
        if (
            controller.state != PROTECTIVE_PAUSE
            or pause is None
            or not obs.heating_measured
            or self.last_snapshot is None
        ):
            return False
        # What the policy would do with the heater as it is really running.
        running = max(pause["expected"] or [NORMAL], key=HEAT_RANK.get)
        wish = self.policy.decide(replace(self.last_snapshot, heater_state=running))
        wanted = HEAT_RANK.get(wish.plan.get("wanted", wish.state))
        if wanted is None or wanted >= HEAT_RANK[running]:
            return False
        return controller.take_pause_look(now, obs.poll_at)

    def _bridge_smart(self, health) -> bool:
        """The app is set to Smart polling and accepts v3 plans (decision D2).

        One polling configuration: the Thermann Hot Water app's option decides
        and the controller follows it. Anything else (the app's Fixed recovery
        mode, an app without v3 plans, missing diagnostics) means no plan is
        sent and the app keeps its automatic fixed schedule.
        """
        attrs = health.attributes if health is not None else {}
        versions = attrs.get("adaptive_plan_versions", [])
        return (
            attrs.get("polling_preference") == "smart"
            and isinstance(versions, list)
            and any(type(v) is int and v == 3 for v in versions)
        )

    async def _publish_poll_plan(self, now, obs, decision, decision_at):
        if self.controller.state == CONFIRMING:
            return  # the bridge owns the existing confirmation read sequence
        if (
            self._last_poll_plan_at is not None
            and 0 <= (now - self._last_poll_plan_at).total_seconds() < 60
        ):
            return
        topic = refresh_topic(self.cfg.command_topic)
        if topic is None or obs.cloud_health != "ok" or obs.auth_mode != "authorized":
            return
        health = self.hass.states.get(self.runtime.sources.get("cloud_health", ""))
        if not self._bridge_smart(health):
            return  # Fixed/unknown: the app's automatic fixed schedule applies
        zone = ZoneInfo(self.runtime.settings.time_zone)
        clock = now.astimezone(zone).time().replace(tzinfo=None)
        overnight = clock < self.policy.s.daytime_start or clock >= self.policy.s.baseline_start
        plan = smart_plan(
            now,
            obs.poll_at,
            stable_state=self._quiet_state(obs, decision),
            overnight=overnight,
            temperature_valid=self.runtime.temperature_c is not None,
            decision_at=self._event_decision_at(now, decision, decision_at),
            completion_at=_dt(self.runtime.completion.get("earliest")),
        )
        if plan is None:
            return
        self._last_poll_plan_at = now
        try:
            from homeassistant.components import mqtt
            import json

            await mqtt.async_publish(
                self.hass, topic.removesuffix("refresh") + "poll_plan", json.dumps(plan), 0, False
            )
        except Exception:  # noqa: BLE001 - no fallback HTTP or retry; bridge lease expires
            LOG.debug("Adaptive plan unavailable; bridge fixed fallback remains.")

    async def _request_refresh(self) -> None:
        """At activation or restart: ask the bridge for ONE guarded status read
        (its own spacing, authentication, backoff and quota gates still apply,
        and it ignores the request unless on-demand refresh is enabled)."""
        self._refresh_wanted = False
        topic = refresh_topic(self.cfg.command_topic)
        if topic is None:
            return
        try:
            from homeassistant.components import mqtt

            await mqtt.async_publish(self.hass, topic, "refresh", 0, False)
        except Exception:  # noqa: BLE001 - a status request is never essential
            LOG.debug("On-demand status request could not be published.")

    async def _save(self) -> bool:
        """Write only when the controller state changed. An intent is always new
        state, so it is always written before its message is published."""
        data = self.controller.to_dict()
        if data == self._saved and not self.save_failed:
            return True
        try:
            await self.store.async_save(data)
            self._saved = data
            self.save_failed = False
            return True
        except Exception:  # noqa: BLE001
            LOG.warning("Controller state could not be saved; no command will be sent.")
            self.save_failed = True
            return False

    # ------------------------------------------------------------------ notifications
    async def _notify(self, effect) -> None:
        from homeassistant.components import persistent_notification

        try:
            persistent_notification.async_create(
                self.hass, effect.message, effect.title, f"{DOMAIN}_{effect.key}"
            )
        except Exception:  # noqa: BLE001 - a notification never breaks control
            LOG.warning("Home Assistant notification could not be created.")
        if self.notify_service and NOTIFY_SERVICE.match(self.notify_service):
            if self.hass.services.has_service("notify", self.notify_service):
                try:
                    await self.hass.services.async_call(
                        "notify",
                        self.notify_service,
                        {"title": effect.title, "message": effect.message},
                        blocking=False,
                    )
                except Exception:  # noqa: BLE001
                    LOG.warning("Owner notification service failed.")

    def _dismiss(self, key: str) -> None:
        from homeassistant.components import persistent_notification

        try:
            persistent_notification.async_dismiss(self.hass, f"{DOMAIN}_{key}")
        except Exception:  # noqa: BLE001
            LOG.debug("Notification dismiss failed.")

    def _sync_notices(self, now, obs) -> None:
        """Repairs notices follow the controller's state; they never change it."""
        try:
            from homeassistant.helpers import issue_registry as ir

            wanted = notices.wanted(self.controller, obs, now, RECOVERY)
            for key in self._notices - set(wanted):
                ir.async_delete_issue(self.hass, DOMAIN, key)
            for key, placeholders in wanted.items():
                ir.async_create_issue(
                    self.hass,
                    DOMAIN,
                    key,
                    is_fixable=False,
                    severity=ir.IssueSeverity.WARNING,
                    translation_key=key,
                    translation_placeholders=placeholders or None,
                )
            self._notices = set(wanted)
        except Exception:  # noqa: BLE001 - a notice never breaks control
            LOG.debug("Repairs notices could not be updated.")

    def clear_notices(self) -> None:
        """The integration is being unloaded: nothing would clear them later."""
        try:
            from homeassistant.helpers import issue_registry as ir

            for key in self._notices:
                ir.async_delete_issue(self.hass, DOMAIN, key)
            self._notices = set()
        except Exception:  # noqa: BLE001
            LOG.debug("Repairs notices could not be removed.")

    def _notify_listeners(self) -> None:
        for listener in tuple(self.listeners):
            listener()

    # ------------------------------------------------------------------ display
    def policy_values(self) -> dict:
        """Read-only policy sensors (runtime display)."""
        from .presentation import explain
        from .report import WHY

        decision = self.last_decision
        plan = decision.plan if decision else {}
        solar = self.policy.qualification(dt_util.utcnow())
        return {
            "plan_summary": explain("heater_protective_pause")
            if self.controller.reason == "heater_protective_pause"
            else WHY.get(decision.reason, decision.reason.replace("_", " ").capitalize() + ".")
            if decision
            else "Waiting for a heater observation.",
            "policy_state": decision.state if decision else None,
            "decision": decision.reason if decision else None,
            "policy_mode": plan.get("mode"),
            "planned_start": plan.get("best_start"),
            "latest_start": plan.get("latest_start"),
            "soft_target": plan.get("soft_target"),
            "peak_start": plan.get("next_peak"),
            "heating_hours_needed": plan.get("heating_hours"),
            "target_reached": None if not plan else ("yes" if plan.get("target_reached") else "no"),
            # Straight from the meter samples, in every tariff period. It was
            # published only on the weekday off-peak path until 0.20.0.
            "measured_surplus_kw": _rounded(solar["typical_kw"], 2),
            "solar_qualified_minutes": _floor(solar["qualified_minutes"]),
            "shadow_command": self.shadow[-1]["would_send"] if self.shadow else None,
            "desired_temperature": plan.get("desired_target_c"),
            "heating_requirement": plan.get("heating_role"),
            "boost_eligibility": "eligible" if plan.get("boost_eligible") else "unavailable",
            "boost_reason": plan.get("boost_reason"),
            "planned_heat_kwh": plan.get("planned_heat_kwh"),
        }

    def solar_details(self) -> dict:
        """Progress towards a solar start (attributes of the surplus sensor)."""
        solar = self.policy.qualification(dt_util.utcnow())
        return {
            "current_kw": _rounded(solar["current_kw"], 1),
            "lowest_kw": _rounded(solar["lowest_kw"], 1),
            "required_kw": _rounded(solar["required_kw"], 1),
            "qualified_minutes": _floor(solar["qualified_minutes"]),
            "needed_minutes": _floor(solar["needed_minutes"]),
            "qualified": solar["qualified"],
        }

    def boost_superseded_by(self) -> str | None:
        """What is in control instead of the automatic boost, or None."""
        decision = self.last_decision
        reason = decision.reason if decision is not None else None
        return reason if reason in BOOST_SUPERSEDED else None

    def confirming_override_target(self) -> int | None:
        """The temperature an unconfirmed override command asked for, or None."""
        intent = self.controller.intent if self.controller.state == CONFIRMING else None
        if intent is None or intent.get("reason") != OVERRIDE_REASON:
            return None
        return self.policy.setpoint(intent["target"])

    def boost_blockers(self) -> list[str]:
        """The published reason, then everything else holding back a boost now.

        Empty when no boost is being waited for: the owner's choice, a holiday or an
        override decides, or a boost is running."""
        decision, snapshot = self.last_decision, self.last_snapshot
        if decision is None or snapshot is None or decision.layer == 2:
            return []
        if (
            decision.plan.get("boost_eligible")
            or self.controller.solar_session_active
            or decision.reason.endswith("_continues")  # also while control is off
        ):
            return []
        first = decision.plan.get("boost_reason")
        if first is None:
            return []
        if first in NO_BOOST_POSSIBLE:
            return [first]
        codes = self.policy.boost_blockers(snapshot)
        return [first] + [code for code in codes if code != first]

    def usage(self) -> dict:
        """Command and cloud request use against their limits, for display."""
        now = dt_util.utcnow()
        controller, cfg = self.controller, self.cfg
        used = controller.commands_in_window(now)
        recent = [at for at in map(_dt, controller.commands) if now - at < COMMAND_WINDOW]
        requests = controller.requests_last_24h(now)
        return {
            "commands": {
                "allowance": cfg.max_commands_per_day,
                "essential_allowance": cfg.max_commands_per_day + ESSENTIAL_EXTRA_COMMANDS,
                "left_for_solar": max(0, cfg.max_commands_per_day - used),
                "next_returns_at": (min(recent) + COMMAND_WINDOW).isoformat() if recent else None,
            },
            "requests": {
                "budget": cfg.max_requests_per_day,
                "remaining": None
                if requests is None
                else max(0, cfg.max_requests_per_day - requests),
            },
        }

    def plan_details(self) -> dict:
        decision = self.last_decision
        if decision is None:
            return {}
        plan = {
            key: value.isoformat() if isinstance(value, datetime) else value
            for key, value in decision.plan.items()
        }
        return {
            "state": decision.state,
            "reason": decision.reason,
            "layer": decision.layer,
            "command_now": decision.command,
            "plan": plan,
            "shadow_log": list(self.shadow),
        }

    def values(self) -> dict:
        now = dt_util.utcnow()
        summary = self.controller.summary(now)
        obs = self.last_observation
        last = summary["last_command"] or {}
        want = summary["want"] or {}
        decision = self.last_decision
        return {
            "controller_state": summary["state"],
            "controller_reason": summary["reason"],
            "controller_evaluated_at": self.last_evaluated_at,
            "thermann_mode": obs.mode if obs else None,
            "thermann_target": obs.target_c if obs else None,
            "next_action": want.get("state") or (decision.state if decision else None),
            "next_heating_start": _parse(want.get("best_start")),
            "next_heating_stop": _parse(want.get("soft_target")),
            "last_command": last.get("payload"),
            "last_command_result": last.get("status"),
            "last_command_time": _parse(last.get("created_at")),
            "commands_last_24h": summary["commands_last_24h"],
            "requests_last_24h": summary["requests_last_24h"],
            "fault": summary["fault"] or "none",
            "parked_off_restore_since": _parse(summary["parked_off_restore_since"]),
            "solar_session_status": "STOPPING"
            if summary["protective_exit"]
            or (summary["pending_intent"] and summary["pending_intent"]["target"] == "off")
            else "COOLDOWN"
            if summary["optional_cooldown_until"] and now < _dt(summary["optional_cooldown_until"])
            else "ACTIVE"
            if summary["solar_session_active"]
            else "WAITING",
            "solar_cooldown_until": _parse(summary["optional_cooldown_until"]),
            "protective_exit_wait_seconds": summary["protective_exit_wait_seconds"],
            "protective_exit_nominal_kwh": round(
                summary["protective_exit_wait_seconds"] / 3600 * self.cfg.element_kw, 4
            ),
            "protective_exit_nominal_cost_aud": round(
                summary["protective_exit_wait_seconds"]
                / 3600
                * self.cfg.element_kw
                * (summary["protective_exit"] or {}).get("price_aud_per_kwh", 0),
                4,
            )
            if summary["protective_exit"] and "price_aud_per_kwh" in summary["protective_exit"]
            else None,
            "optional_exit_request_reserve": OPTIONAL_EXIT_REQUEST_RESERVE,
            "morning_availability": self.runtime.values.get("morning_availability"),
            "operating_mode": summary["operating_mode"],
            "guest_mode_ends": _parse(summary["guest_until"]),
            "override_status": self.controller.override_view(now)["status"],
            "desired_temperature": decision.plan.get("desired_target_c") if decision else None,
            "heating_requirement": decision.plan.get("heating_role") if decision else None,
            "boost_eligibility": "eligible"
            if decision and decision.plan.get("boost_eligible")
            else "unavailable",
            "boost_reason": decision.plan.get("boost_reason") if decision else None,
            "planned_heat_kwh": decision.plan.get("planned_heat_kwh") if decision else None,
            "request_budget_remaining": max(
                0, self.cfg.max_requests_per_day - summary["requests_last_24h"]
            )
            if summary["requests_last_24h"] is not None
            else None,
        }

    def details(self) -> dict:
        now = dt_util.utcnow()
        obs = self.last_observation
        return {
            **self.controller.summary(now),
            "commissioning_missing": self.cfg.missing_commissioning(),
            "command_topic_configured": bool(self.cfg.command_topic),
            "payloads": "<target>@<prior>: off / Manual:45 / Manual:62 / Manual:70 (bridge >= 1.3.14)",
            "command_timing": "single_message_bridge_fresh_status_no_retry",
            "policy_decision": self.plan_details(),
            "state_saved": not self.save_failed,
            "observation": {
                "poll_at": obs.poll_at.isoformat() if obs and obs.poll_at else None,
                "mode": obs.mode if obs else None,
                "target_c": obs.target_c if obs else None,
                "temperature_c": obs.temperature_c if obs else None,
                "element": obs.element if obs else None,
                "element_confidence": obs.element_confidence if obs else None,
                "cloud_health": obs.cloud_health if obs else None,
                "bridge_commands_enabled": obs.bridge_commands_enabled if obs else None,
                "bridge_last_command": obs.last_command if obs else None,
                "bridge_transitions": obs.bridge_transitions if obs else None,
            },
            "recovery_manual": "Official Thermann app: select Manual at 62 °C (comfort override), "
            "Manual 45 °C, or turn the heater OFF. Never reset authentication locks "
            "automatically; see the app documentation.",
            "confirming": self.controller.state == CONFIRMING,
            "exposure_estimate": "Nominal element power times unresolved duration; cost uses the highest observed import price. Not metered energy or a physical shutdown guarantee.",
        }


def _rounded(value, digits):
    return None if value is None else round(value, digits)


def _floor(value):
    return None if value is None else int(value)


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number else None


def _int(value):
    try:
        number = int(str(value))
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


def _parse(value):
    return dt_util.parse_datetime(value) if isinstance(value, str) else None


def _dt(value):
    return datetime.fromisoformat(value) if isinstance(value, str) else None
