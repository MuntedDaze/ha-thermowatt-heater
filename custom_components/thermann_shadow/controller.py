"""Guarded four-state executor. The ONLY code that may request a
Thermann mode change, and only through the bridge's guarded four-state MQTT
payloads (Thermann Hot Water app >= 1.3.14).

Pure logic: no Home Assistant imports, no I/O. ``executor.py`` builds the
observations, persists the returned state BEFORE publishing, and performs the
returned effects. Every rule here errs towards "do nothing and tell the owner".

Heater states (docs/OPERATING_POLICY.md):
  * OFF       Thermann software OFF (the heater keeps its own protections);
  * BASELINE  Manual 45 °C (overnight, and weekends until the comfort window);
  * NORMAL    Manual 62 °C (required weekday storage, weekend window, Override);
  * STORAGE   Manual 70 °C (optional, qualified surplus solar only).
WHICH state is wanted is decided by ``simple_policy`` (one coordinated policy).
This module decides only WHETHER a change may be sent now (commissioning, the
bridge, freshness, budgets, owner control) and supervises its confirmation.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Collection
from dataclasses import asdict, dataclass, field
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo
from . import overrides as ov
from .solar import PROTECTIVE_REASONS, SPACING, WITHDRAWAL_REASONS

OFF, BASELINE, STORAGE = "off", "baseline", "storage"  # simple_policy states
NORMAL = "normal_storage"
TARGET_C = {BASELINE: 45.0, NORMAL: 62.0, STORAGE: 70.0}
HEAT_RANK = {OFF: 0, BASELINE: 1, NORMAL: 2, STORAGE: 3}
# Bridge 1.3.13 payload: "<target>@<prior>"; the bridge re-checks <prior> on a
# fresh status and refuses anything else (owner changes are never overwritten).
PAYLOAD_TARGET = {OFF: "off", BASELINE: "Manual:45", NORMAL: "Manual:62", STORAGE: "Manual:70"}
PAYLOAD_PRIOR = {OFF: "off", BASELINE: "45", NORMAL: "62", STORAGE: "70"}
PARK_MODE = "Off"
TOPIC_PREFIX, TOPIC_SUFFIX = "P/", "/CMD/MODE"
REFRESH_SUFFIX = "/refresh"
# Status at most this old is used by the bridge without a pre-command read
# (the bridge allows 60 s; up to ~20 s pass before it takes the command).
BRIDGE_FRESH_SECONDS = 30.0

DISABLED = "disabled"
OBSERVING = "observing"
PARKED = "parked"  # confirmed OFF
BASELINE_ACTIVE = "baseline_45"  # confirmed Manual 45
STORAGE_ACTIVE = "storage_70"  # confirmed Manual 70
NORMAL_ACTIVE = "normal_storage_62"
CHANGE_REQUESTED = "change_requested"  # policy wants another state; a gate blocks it
CONFIRMING = "confirming"  # one command published; waiting for observed status
OWNER_OVERRIDE = "owner_override"
FAULT_LOCKED = "fault_locked"
PROTECTIVE_PAUSE = "protective_pause"  # the heater paused itself; nothing is sent
STATES = (
    DISABLED,
    OBSERVING,
    PARKED,
    BASELINE_ACTIVE,
    STORAGE_ACTIVE,
    NORMAL_ACTIVE,
    CHANGE_REQUESTED,
    CONFIRMING,
    OWNER_OVERRIDE,
    FAULT_LOCKED,
    PROTECTIVE_PAUSE,
)
STEADY = {PARKED, BASELINE_ACTIVE, NORMAL_ACTIVE, STORAGE_ACTIVE, CHANGE_REQUESTED}
STATE_OF = {PARKED: OFF, BASELINE_ACTIVE: BASELINE, NORMAL_ACTIVE: NORMAL, STORAGE_ACTIVE: STORAGE}
ACTIVE_OF = {value: key for key, value in STATE_OF.items()}
EVENT_PREFIXES = ("fault_", "override_")

FAILURE_PREFIXES = ("dropped_", "refused_", "rejected_")
# Strict allowlist of transient (non-auth, non-quota) bridge read failures that
# prove no heater POST was attempted before entering cloud backoff.
TRANSIENT_REFRESH_ERRORS = frozenset(
    {
        "cloud_success_false",
        "cloud_timeout",
        "cloud_connection_error",
        "cloud_network_error",
        "cloud_invalid_json",
        "cloud_envelope_not_object",
        "cloud_error_nonempty",
        "cloud_result_missing",
        "cloud_result_wrong_type",
        "cloud_backoff",
        "cloud_http_500",
        "cloud_http_502",
        "cloud_http_503",
        "cloud_http_504",
    }
)
# The bridge's FRESH status showed something other than the stated prior state
# (the owner changed it since the last poll): owner control, not a fault.
OWNER_CHANGE_RESULTS = {
    "refused_target_mismatch",
    "refused_mode_mismatch",
    "already_in_requested_state",
}
BRIDGE_IN_PROGRESS_RESULTS = {
    "refreshing_status",
    "submitting",
    "submitted_awaiting_status",
    "awaiting_confirmation",
}
# 0.9.1 (audit C1). OPTIONAL commands start heating that is not needed for hot
# water: a peak-solar start and a weekend/night solar start. They stop at the
# configured daily limit. Every other non-OFF command is ESSENTIAL (the weekday
# normal storage heat, the baseline, the 12hr Override62): optional activity
# can never use up its budget. Essential commands have their own higher cap, so
# a fault that loops is still stopped. OFF is never held back.
OPTIONAL_REASONS = frozenset(
    {
        "peak_solar_qualified",
        "solar_opportunity",
        "weekday_solar_boost",
        "weekday_direct_solar_boost",
    }
)
ESSENTIAL_EXTRA_COMMANDS = 6
COMMAND_WINDOW = timedelta(hours=24)
# Reserve pre-read/POST/two confirmations/possible refresh for two essential
# transitions. This local estimate never grants additional vendor quota.
OPTIONAL_EXIT_REQUEST_RESERVE = 10
# Must match the policy: only justified protective peak OFF bypasses spacing.
SPACING_EXEMPT_REASONS = PROTECTIVE_REASONS
FORECAST_ALERT_AFTER = timedelta(minutes=60)
STATUS_ALERT_DELAY = timedelta(minutes=10)
TRANSIENT_CLOUD_ALERT_DELAY = timedelta(minutes=65)
PEAK_CONFIRMATION_ALERT_DELAY = timedelta(minutes=6)
BRIDGE_NOT_CONFIRMED = "not_confirmed_within_limit"
BRIDGE_UNEXPECTED_STATE = "unexpected_state_after_command"
# Bridge 1.6.0: a heating command from OFF was not sent because the heater reports
# its own protective pause. Nothing was written.
BRIDGE_PAUSED = "refused_protective_pause"
# Pauses of 45 minutes to 2 hours have been reported; a much longer one needs a look.
PAUSE_ALERT_AFTER = timedelta(hours=4)
# After a pause the flag can clear before the mode does. A plain Off is the owner's only
# if it is still there this much later: two ordinary half-hourly readings.
PAUSE_OFF_CONFIRM = timedelta(minutes=25)
# When a pause ends while heat is not wanted: wait before each early reading of the
# heater. No more than these in one pause; then the ordinary schedule continues.
PAUSE_LOOKS = (timedelta(minutes=5), timedelta(minutes=10), timedelta(minutes=15))


def bridge_failure(result: object) -> bool:
    return isinstance(result, str) and result.startswith(FAILURE_PREFIXES)


def payload_for(target: str, prior: str) -> str:
    return f"{PAYLOAD_TARGET[target]}@{PAYLOAD_PRIOR[prior]}"


def heater_state(mode: str | None, target_c: float | None) -> str | None:
    """The policy state the heater is observably in, or None (anything else:
    Schedule, Eco, Holiday, Unknown, or Manual at another target)."""
    if mode == PARK_MODE:
        return OFF
    if mode == "Manual" and target_c is not None:
        for state, value in TARGET_C.items():
            if target_c == value:
                return state
    return None


RECOVERY = {
    "command_not_confirmed": "The bridge sent the command once but no status within its confirmation window (about 6 minutes) showed the requested mode. It was not repeated. Check the Thermann app: if it shows the requested mode, the cloud is slow to report it; otherwise the command did not take effect. Set the mode you want in the app, then press Acknowledge fault; automatic control re-inspects the heater first.",
    "command_not_applied": "The heater did not report the requested mode after the MQTT command was published (it may not have been sent or applied). Check the Thermann Hot Water app diagnostics and the Thermann app, set the mode you want if needed, then press Acknowledge fault; automatic control re-inspects the heater before doing anything.",
    "confirmation_timeout": "No status arrived to confirm the last command. Check the Thermann Hot Water app log and cloud health, then the Thermann app. Press Acknowledge fault when the heater state is known.",
    "bridge_refused_or_dropped": "The bridge did not send the command (see last command result). Nothing was changed on the heater. Fix the cause, then Acknowledge fault.",
    "publish_failed": "Home Assistant could not publish the MQTT command. Nothing is known to have reached the heater. Check MQTT, then Acknowledge fault.",
    "intent_unresolved_after_restart": "Home Assistant restarted while a command was unconfirmed and no later status resolved it. Check the Thermann app, then Acknowledge fault.",
    "unexpected_mode_during_confirmation": "The heater reported a mode that was neither the previous nor the requested one. Check the Thermann app. Resume automatic control when you are satisfied.",
    "mode_or_target_changed_outside_controller": "The Thermann mode or target changed without a controller command (for example in the app). Automatic control stays paused until you press Resume automatic control.",
    "unexpected_mode_or_target": "The heater is not OFF or a supported Manual 45/62/70 °C target (for example it is in Schedule, Eco or another Manual target). Automatic control will not touch it. To return to the agreed operating policy, select in the Thermann app the state the policy wants now (Manual 45 °C overnight, Manual 62 °C in the weekday daytime or the weekend comfort window, OFF during a peak; if unsure, any of these is safe because the controller then applies the policy), then press Resume automatic control.",
    "owner_hold": "You placed the heater on hold. Automatic control sends nothing until you press Resume automatic control.",
    "guest_mode_not_applied": "A hot water override could not be applied (see the reason and gate failures). Check the Thermann Hot Water app and the Thermann app; you can select the intended temperature in the app yourself.",
    "heater_not_restored": "A hot water override has ended but the heater has not been returned to normal operation, so it may still be heating from the grid at the override temperature. Check the Thermann app and select the temperature normal operation wants (Manual 45 °C overnight, Manual 62 °C in the weekday daytime, OFF during a peak).",
}
HOBART = ZoneInfo("Australia/Hobart")
GUEST_HOURS = 12.0
GUEST_ALERT_AFTER = timedelta(minutes=10)
# Longer than the bridge's confirmation window.
SETTLED_AFTER_COMMAND = timedelta(minutes=10)
OVERRIDE_REASON = "12hr_override"  # the policy's reason for every override command
RESTORE_ALERT_AFTER = timedelta(minutes=10)
HOLIDAY_MAX_DAYS = 60
# Heating starts again at 00:00 on the day of return, so the normal overnight heat is
# done by the morning; for a return before 05:00, this long before it.
HOLIDAY_HEAT_LEAD = timedelta(hours=5)


@dataclass(frozen=True)
class ControllerConfig:
    command_topic: str = ""
    # Rolling 24 h allowance. OPTIONAL solar starts stop here; essential commands may go
    # ESSENTIAL_EXTRA_COMMANDS beyond it; a park (OFF) is never held back.
    max_commands_per_day: int = 12
    tariff_verified: bool = True
    # Supervised OFF/45/62/70 qualification (bridge 1.3.14+); required for every command.
    four_state_qualified: bool = False
    command_spacing_minutes: float = SPACING.total_seconds() / 60
    element_kw: float = 3.0  # exposure estimate only, never electrical evidence
    solar_cooldown_minutes: float = 10.0
    confirmation_timeout_minutes: float = 65.0
    max_requests_per_day: int = 220
    poll_interval_minutes: float = 30.0
    expected_command_topic: str | None = None

    def missing_commissioning(self) -> list[str]:
        missing = []
        if not valid_topic(self.command_topic):
            missing.append("command_topic_not_configured")
        elif self.expected_command_topic and self.command_topic != self.expected_command_topic:
            missing.append("command_topic_does_not_match_heater")
        if not self.four_state_qualified:
            missing.append("four_state_commands_not_qualified")
        if not self.tariff_verified:
            missing.append("tariff_contract_not_verified")
        return missing


HEATER_UNIQUE_ID = re.compile(r"^thermowatt_([A-Za-z0-9]{4,40})_v314$")


def expected_command_topic(unique_id: object) -> str | None:
    """The bridge's mode command topic for a heater entity unique ID
    (``thermowatt_<serial>_v314`` -> ``P/<serial>/CMD/MODE``)."""
    if not isinstance(unique_id, str):
        return None
    match = HEATER_UNIQUE_ID.match(unique_id)
    return f"P/{match.group(1)}/CMD/MODE" if match else None


def valid_topic(topic: object) -> bool:
    if not isinstance(topic, str) or not topic.startswith(TOPIC_PREFIX):
        return False
    if not topic.endswith(TOPIC_SUFFIX):
        return False
    serial = topic[len(TOPIC_PREFIX) : -len(TOPIC_SUFFIX)]
    return 1 <= len(serial) <= 64 and serial.isalnum()


def refresh_topic(command_topic: str) -> str | None:
    """The bridge's guarded on-demand status topic for the same heater."""
    if not valid_topic(command_topic):
        return None
    return command_topic[: -len(TOPIC_SUFFIX)] + REFRESH_SUFFIX


@dataclass
class Observation:
    """One snapshot of what Home Assistant currently knows. Never assumed."""

    now: datetime
    poll_at: datetime | None = None  # bridge last_successful_poll
    heater_meter_mapped: bool = False
    heater_meter_quality: str | None = None
    mode: str | None = None  # vendor mode: Manual/Schedule/Eco/Off/Holiday/Unknown
    target_c: float | None = None
    temperature_c: float | None = None
    # The heater's own high-ambient pause, from the same status as ``mode``. None:
    # not reported, or a firmware on which its meaning has not been observed.
    protective_pause: bool | None = None
    element: str = "unknown"  # on/off/unknown (local meter estimate)
    element_confidence: str = "none"
    cloud_health: str | None = None
    cloud_diagnostics_fresh: bool | None = None
    bridge_starting: bool = False
    auth_mode: str | None = None
    consecutive_failures: int | None = None
    cooldown_seconds: int | None = None
    bridge_available: bool = False
    bridge_commands_enabled: bool | None = None
    last_command: dict | None = None
    bridge_refresh_limit: int | None = None
    bridge_refreshes_24h: int | None = None
    bridge_confirmation_pending: bool | None = None
    bridge_command_policy: str | None = None
    bridge_transitions: list | None = None  # 1.3.13 diagnostics
    requests_total: int | None = None
    morning_availability: str | None = None  # legacy diagnostic key
    low_water_assessment: dict | None = None
    mqtt_ready: bool = False
    forecast_available: bool | None = None  # published forecast usable now (None: unknown)
    passive_status_deadline: datetime | None = (
        None  # validated quiet lease; never command authority
    )

    @property
    def heater_state(self) -> str | None:
        return heater_state(self.mode, self.target_c)

    @property
    def paused_by_heater(self) -> bool:
        """Off together with the pause flag: not evidence of who switched it off."""
        return self.protective_pause is True and self.heater_state == OFF

    @property
    def heating_measured(self) -> bool:
        """The commissioned circuit meter shows the element heating now."""
        return self.element == "on" and self.element_confidence == "verified"


@dataclass
class Want:
    """What the policy wants now (from ``simple_policy.Decision``)."""

    state: str  # OFF / BASELINE / STORAGE, or "hold"
    reason: str
    layer: int = 5
    plan: dict = field(default_factory=dict)


@dataclass
class Intent:
    id: str
    target: str  # OFF / BASELINE / STORAGE
    prior: str
    payload: str
    topic: str
    created_at: str
    prior_mode: str | None
    poll_at: str | None
    requests_before: int | None
    reason: str = ""
    status: str = "published"
    sent_at: str | None = None
    confirmed_at: str | None = None
    resolved_at: str | None = None
    observed: str | None = None
    bridge_result: str | None = None


@dataclass
class Effect:
    kind: str  # publish / notify / resolve
    key: str = ""
    topic: str = ""
    payload: str = ""
    title: str = ""
    message: str = ""


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _dt(value: str | None) -> datetime | None:
    return datetime.fromisoformat(value) if value else None


def _valid_iso(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.isoformat() if parsed.tzinfo is not None else None


def hobart_midnight(day: date | datetime, zone: str = "Australia/Hobart") -> datetime:
    """Holiday dates take effect at 00:00 Hobart local: a departure of 10
    November starts Holiday mode at 00:00 on 10 November (so today's date
    starts it at once), and a return of 14 November ends it at 00:00 on 14
    November. A datetime is reduced to its Hobart date."""
    if isinstance(day, datetime):
        day = day.astimezone(ZoneInfo(zone)).date()
    return datetime.combine(day, time(0), ZoneInfo(zone))


def holiday_resume(arrival: datetime, zone: str = "Australia/Hobart") -> datetime:
    """When normal heating starts again so that there is hot water on return."""
    return min(hobart_midnight(arrival, zone), arrival - HOLIDAY_HEAT_LEAD)


@dataclass
class Controller:
    time_zone: str = "Australia/Hobart"
    enabled: bool = False
    hold: bool = False
    state: str = DISABLED
    reason: str = "automatic_control_disabled"
    heater: str | None = None  # confirmed policy state while steady
    intent: dict | None = None  # Intent as dict (persisted)
    history: list = field(default_factory=list)  # last 20 resolved intents
    commands: list = field(default_factory=list)  # ISO times of published commands (24 h)
    request_samples: list = field(default_factory=list)  # [ISO poll time, total]
    request_counter_last: int | None = None
    request_counter_offset: int = 0
    last_poll_seen: str | None = None
    last_transition_at: str | None = None
    inspect_after: str | None = None  # a NEW poll after this time is required to act
    fault: str | None = None
    last_acknowledged_fault: str | None = None
    last_acknowledged_at: str | None = None
    alerts: dict = field(default_factory=dict)
    active_alerts: list = field(default_factory=list)
    last_want: dict | None = None
    gate_failures: list = field(default_factory=list)
    storage_idle_since: str | None = None
    guest_started: str | None = None
    guest_until: str | None = None
    guest_target_c: int = 62  # active pre-0.16 overrides retain their original target
    # Override records (overrides.py). The running one also drives the guest_*
    # fields above, so an older controller still expires it on time.
    override_records: list = field(default_factory=list)
    # The override state the heater may still be in after an override ended.
    # Lowering it back is never held back by the daily limits.
    override_restore_from: str | None = None
    override_restore_since: str | None = None
    weekend_heat_date: str | None = None
    weekend_end_date: str | None = None
    holiday_start: str | None = None
    holiday_return: str | None = None  # when normal heating starts again
    holiday_arrival: str | None = None  # when the owner is back; None for plain dates
    refusal: str | None = None
    forecast_missing_since: str | None = None
    heater_meter_missing_since: str | None = None
    cloud_problem_since: str | None = None
    peak_lockout_since: str | None = None
    last_observed_heater: str | None = None
    parked_off_restore_since: str | None = None
    protective_exit: dict | None = None
    # The heater's own pause: {"since", "expected": states it may return to, or
    # None for any supported one, "off_poll": first unflagged OFF after it,
    # "looks": times of the early readings already asked for}.
    heater_pause: dict | None = None
    optional_cooldown_until: str | None = None
    solar_session_active: bool = False

    # ------------------------------------------------------------------ persistence
    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict | None) -> Controller:
        """Loads 0.9.0 state; 0.8.x and older state keeps only what still means
        the same thing, and an old pending intent is reconciled, never re-sent."""
        if not isinstance(data, dict):
            return cls()
        known = {key: data[key] for key in cls.__dataclass_fields__ if key in data}
        controller = cls(**known)
        if data.get("guest_until") and "guest_target_c" not in data:
            controller.guest_target_c = 70  # preserve an active legacy instruction/expiry
        if controller.guest_target_c not in (62, 70):
            controller.guest_target_c = 62
        records = controller.override_records
        controller.override_records = (
            [item for item in records if ov.valid_record(item)] if isinstance(records, list) else []
        )
        # An owed restore is never dropped because its saved form is damaged.
        if controller.override_restore_from is None:
            controller.override_restore_since = None
        else:
            if controller.override_restore_from != STORAGE:
                controller.override_restore_from = NORMAL
            if _valid_iso(controller.override_restore_since) is None:
                controller.override_restore_since = "1970-01-01T00:00:00+00:00"
        active = [r for r in controller.override_records if r["status"] == ov.ACTIVE]
        for extra in active[1:]:
            controller.override_records.remove(extra)
        if controller.state not in STATES:
            controller.state = OBSERVING
        # 0.7-0.8 stored dates AND times; 0.9.0 keeps each Hobart date (00:00).
        for key in ("holiday_start", "holiday_return"):
            value = getattr(controller, key)
            if value and "time_zone" not in data:
                setattr(
                    controller,
                    key,
                    _iso(hobart_midnight(datetime.fromisoformat(value), controller.time_zone)),
                )
        if controller.holiday_return is None or _valid_iso(controller.holiday_arrival) is None:
            controller.holiday_arrival = None
        pause = controller.heater_pause
        if pause is not None and not (
            isinstance(pause, dict)
            and _valid_iso(pause.get("since"))
            and (pause.get("off_poll") is None or _valid_iso(pause["off_poll"]))
            and (
                pause.get("expected") is None
                or isinstance(pause["expected"], list)
                and set(pause["expected"]) <= set(HEAT_RANK)
            )
        ):
            controller.heater_pause = None  # any supported state is then accepted
        elif pause is not None:
            looks = pause.get("looks")
            controller.heater_pause = {
                **{key: pause.get(key) for key in ("since", "expected", "off_poll")},
                # Damaged: count them all as used rather than ask again.
                "looks": looks
                if isinstance(looks, list) and all(_valid_iso(item) for item in looks)
                else [pause["since"]] * len(PAUSE_LOOKS),
            }
        intent = controller.intent
        if intent is not None and (not isinstance(intent, dict) or "target" not in intent):
            # A 0.8.x permit/park intent: its outcome is decided by the next
            # status (re-inspection), never by re-sending anything.
            controller.history = (controller.history + [dict(intent or {})])[-20:]
            controller.intent = None
            if controller.state == CONFIRMING:
                controller.state = OBSERVING
        if controller.fault in ("", "none"):
            controller.fault = None
        if controller.fault is not None and controller.state != CONFIRMING:
            if controller.enabled:
                controller.state, controller.reason, controller.heater = (
                    FAULT_LOCKED,
                    controller.fault,
                    None,
                )
            else:
                controller.state, controller.reason, controller.heater = (
                    DISABLED,
                    "automatic_control_disabled",
                    None,
                )
        return controller

    def restored(self, now: datetime) -> None:
        """After an HA restart: never assume the heater is in the last REQUESTED
        state. Re-inspect from a NEW status; an unresolved intent is reconciled
        from observed status only and is never re-sent."""
        self.solar_session_active = False  # local qualification history was interrupted
        # Home Assistant forgets its notifications on restart. Raise again those that
        # may mean unwanted or missing heating, if their condition still holds.
        for key in ("heater_not_restored", "protective_exit_unresolved", "guest_mode_not_applied"):
            self.alerts.pop(key, None)
        if (seen := _dt(self.last_poll_seen)) is not None and seen > now:
            self.last_poll_seen = None
        self.inspect_after = _iso(now)
        if self.state == CONFIRMING and self.intent:
            self.reason = "reconciling_command_after_restart"
            return
        if self.fault is not None:
            if self.enabled:
                self.state, self.reason, self.heater = FAULT_LOCKED, self.fault, None
            else:
                self.state, self.reason, self.heater = DISABLED, "automatic_control_disabled", None
            return
        if self.state in STEADY or self.state == OBSERVING:
            self.state = OBSERVING if self.enabled else DISABLED
            self.reason = "restart_reinspecting_heater"

    # ------------------------------------------------------------------ owner actions
    def set_enabled(self, enabled: bool, now: datetime) -> None:
        self.enabled = enabled
        if not enabled:
            self.solar_session_active = False
            if self.state != CONFIRMING:
                self.state, self.reason, self.heater = DISABLED, "automatic_control_disabled", None
            return
        if self.state != CONFIRMING and self.fault is not None:
            self.state, self.reason, self.heater = FAULT_LOCKED, self.fault, None
            return
        if self.state in {DISABLED, *STEADY}:
            self.state, self.reason, self.heater = OBSERVING, "enabled_inspecting_heater", None
            self.inspect_after = _iso(now)

    def set_hold(self, now: datetime) -> None:
        self.hold = True
        self.solar_session_active = False
        if self.state not in {CONFIRMING, FAULT_LOCKED} and self.fault is None:
            self.state, self.reason = OWNER_OVERRIDE, "owner_hold"

    def resume(self, now: datetime) -> bool:
        if self.state not in {OWNER_OVERRIDE, OBSERVING}:
            return False
        self.hold = False
        if self.fault is not None:
            if self.enabled:
                self.state, self.reason, self.heater = FAULT_LOCKED, self.fault, None
            else:
                self.state, self.reason, self.heater = DISABLED, "automatic_control_disabled", None
            return True
        self.state = OBSERVING if self.enabled else DISABLED
        self.reason = "resumed_inspecting_heater" if self.enabled else "automatic_control_disabled"
        self.inspect_after = _iso(now)
        return True

    def acknowledge(self, now: datetime) -> bool:
        if self.state == CONFIRMING:
            return False
        if self.state != FAULT_LOCKED and self.fault is None:
            return False
        self.last_acknowledged_fault = self.fault or self.reason
        self.last_acknowledged_at = _iso(now)
        self.fault = None
        self.heater = None
        self.inspect_after = _iso(now)
        if not self.enabled:
            self.state, self.reason = DISABLED, "automatic_control_disabled"
        elif self.hold:
            self.state, self.reason = OWNER_OVERRIDE, "owner_hold"
        else:
            self.state, self.reason = OBSERVING, "fault_acknowledged_inspecting_heater"
        return True

    # ------------------------------------------------------------------ owner modes
    def guest_active(self, now: datetime) -> bool:
        until = _dt(self.guest_until)
        return until is not None and now < until

    def holiday_active(self, now: datetime) -> bool:
        start, back = _dt(self.holiday_start), _dt(self.holiday_return)
        return start is not None and back is not None and start <= now < back

    def operating_mode(self, now: datetime) -> str:
        if not self.enabled:
            return "disabled"
        if self.holiday_active(now):
            return "holiday"
        if self.guest_active(now):
            return "guest"
        return "automatic"

    def _reinspect(self, now: datetime, reason: str) -> None:
        if self.state in (CONFIRMING, PROTECTIVE_PAUSE):
            return  # the pending command or the heater's pause resolves first
        self.state = OBSERVING if self.enabled else DISABLED
        self.reason = reason
        self.inspect_after = _iso(now)

    # ------------------------------------------------------------------ overrides
    def active_override(self) -> dict | None:
        return next((r for r in self.override_records if r["status"] == ov.ACTIVE), None)

    def pending_overrides(self) -> list[dict]:
        return sorted(
            (r for r in self.override_records if r["status"] == ov.PENDING),
            key=lambda r: ov.window(r)[0],
        )

    def _refuse(self, code: str) -> bool:
        self.refusal = code
        return False

    def _override_refusal(self) -> str | None:
        if not self.enabled:
            return "automatic_control_is_off"
        if self.state == FAULT_LOCKED or self.fault is not None:
            return "acknowledge_the_controller_fault_first"
        return None

    def _overlaps_holiday(self, record: dict) -> bool:
        start, back = _dt(self.holiday_start), _dt(self.holiday_return)
        if start is None or back is None:
            return False
        first, last = ov.window(record)
        return first < back and start < last

    def start_guest(self, now: datetime, hours: float = GUEST_HOURS) -> bool:
        """Owner: Manual 62 °C for ``hours`` with grid heating permitted (the
        original 12hr Override button)."""
        return self.start_override(now, hours=hours)

    def start_override(
        self,
        now: datetime,
        *,
        hours: float | None = None,
        end: datetime | None = None,
        target_c: int = 62,
        permission: str = ov.PAID_GRID,
        reason: str = "",
        override_id: str | None = None,
        confirm: Collection[str] | None = None,
    ) -> bool:
        """An immediate override; with ``override_id`` it takes the place of that
        scheduled one. It may release Hold (the heater is re-inspected first; an
        app-selected other mode still pauses control), replace a running override
        or end a holiday, but only what ``confirm`` names. ``None`` is the
        12-hour button, whose own meaning is to release and replace. A refusal
        changes nothing."""
        if refusal := self._override_refusal():
            return self._refuse(refusal)
        ends = self.start_would_end(now)
        if confirm is None:
            if ov.END_HOLIDAY in ends:
                return self._refuse("cancel_holiday_mode_first")
        elif missing := [item for item in ends if item not in confirm]:
            return self._refuse(f"override_confirm_{missing[0]}")
        taken = None
        if override_id is not None:
            taken = next((r for r in self.pending_overrides() if r["id"] == override_id), None)
            if taken is None:
                return self._refuse("override_not_pending")
        try:
            if end is None:
                if hours is None or not 0 < hours <= 24:
                    raise ov.OverrideError("override_duration_invalid")
                end = now + timedelta(hours=hours)
                if end - now < ov.MIN_DURATION:
                    raise ov.OverrideError("override_shorter_than_30_minutes")
            record = ov.new_record(now, now, end, target_c, permission, reason, scheduled=False)
        except ov.OverrideError as err:
            return self._refuse(str(err))
        if ov.END_HOLIDAY not in ends and self._overlaps_holiday(record):
            return self._refuse("override_overlaps_holiday")
        if any(
            ov.overlaps(record, other) for other in self.pending_overrides() if other is not taken
        ):
            return self._refuse("override_overlaps_scheduled_override")
        if self._no_time_to_raise(record, now):
            return self._refuse("override_no_time_after_command_spacing")
        if ov.END_HOLIDAY in ends:
            self._clear_holiday()
        if taken is not None:
            self.override_records = [r for r in self.override_records if r is not taken]
        current = self.active_override()
        if current is not None:
            self._finish_override(current, now, ov.CANCELLED, "replaced")
        elif self.guest_until is not None:
            # An override persisted by an earlier controller has no record.
            self._end_grid_override(now, self.guest_target_c, "guest_mode_cancelled_reinspecting")
        self.refusal = None
        if self.hold or self.state == OWNER_OVERRIDE:
            self.hold = False
            self._reinspect(now, "guest_mode_started_reinspecting")
        self.override_records.append(record)
        self._activate_override(record, now)
        return True

    def schedule_override(
        self,
        now: datetime,
        *,
        start: datetime,
        end: datetime,
        target_c: int = 62,
        permission: str = ov.PAID_GRID,
        reason: str = "",
        override_id: str | None = None,
    ) -> bool:
        """Add, or with ``override_id`` replace, a future override. A refusal
        changes nothing."""
        if not self.enabled:
            return self._refuse("automatic_control_is_off")
        editing = None
        if override_id is not None:
            editing = next((r for r in self.pending_overrides() if r["id"] == override_id), None)
            if editing is None:
                return self._refuse("override_not_pending")
        # A waiting override keeps a start that has already been reached.
        waiting = False
        if editing is not None:
            reached = ov.window(editing)[0]
            if start in (reached, reached.replace(second=0, microsecond=0)):
                start, waiting = reached, reached <= now
        try:
            record = ov.new_record(
                now, start, end, target_c, permission, reason, scheduled=True, waiting=waiting
            )
        except ov.OverrideError as err:
            return self._refuse(str(err))
        # A start already reached, or one inside the command spacing, must leave time
        # to raise the heater; otherwise it would be saved only to be missed.
        if start <= now and ov.effective_end(record) - now < ov.LAST_START:
            return self._refuse("override_too_little_time_left")
        if start <= (self.next_command_at(now) or now) and self._no_time_to_raise(record, now):
            return self._refuse("override_no_time_after_command_spacing")
        others = [r for r in self.pending_overrides() if r is not editing]
        if len(others) >= ov.MAX_PENDING:
            return self._refuse("override_too_many_scheduled")
        active = self.active_override()
        if active is not None:
            others.append(active)
        elif self.guest_active(now):
            others.append(
                {
                    "start": self.guest_started or _iso(now),
                    "end": self.guest_until,
                    "permission": ov.PAID_GRID,
                }
            )
        if any(ov.overlaps(record, other) for other in others):
            return self._refuse("override_overlaps_another")
        if self._overlaps_holiday(record):
            return self._refuse("override_overlaps_holiday")
        if editing is not None:
            record["id"] = editing["id"]
            record["created_at"] = editing["created_at"]
            self.override_records = [r for r in self.override_records if r is not editing]
        self.override_records.append(record)
        self.refusal = None
        self.tick_overrides(now)
        return True

    def start_would_end(self, now: datetime) -> list[str]:
        """What an immediate start would end; the owner confirms each one."""
        ends = []
        if self.hold or (self.state == OWNER_OVERRIDE and self.reason == "owner_hold"):
            ends.append(ov.RELEASE_HOLD)
        elif self.state == OWNER_OVERRIDE:
            ends.append(ov.RELEASE_APP_CHANGE)
        if self.guest_active(now):
            ends.append(ov.REPLACE_ACTIVE)
        if self.holiday_active(now):
            ends.append(ov.END_HOLIDAY)
        return ends

    def next_command_at(self, now: datetime) -> datetime | None:
        """When command spacing next allows a change, or None if it does already."""
        last = self.last_command_at()
        return last + SPACING if last is not None and last + SPACING > now else None

    def _needs_raising(self, record: dict) -> bool:
        target = NORMAL if record["target_c"] == 62 else STORAGE
        return self.heater is not None and HEAT_RANK[target] > HEAT_RANK[self.heater]

    def _no_time_to_raise(self, record: dict, now: datetime) -> bool:
        """The spacing would leave no moment at which the heater may be raised."""
        after = self.next_command_at(now)
        return (
            after is not None
            and self._needs_raising(record)
            and ov.effective_end(record) - after < ov.LAST_START
        )

    def _active_waiting(self, record: dict, now: datetime) -> dict | None:
        """Why the heater does not yet have a running override's target."""
        if record["applied"]:
            return None
        until = None
        if self.state == CONFIRMING:
            reason = "confirming"
        elif self.fault is not None:
            reason = "acknowledge_the_controller_fault_first"
        elif self.state == OWNER_OVERRIDE:
            reason = "owner_hold" if self.reason == "owner_hold" else "changed_in_the_app"
        elif self.state == PROTECTIVE_PAUSE:
            reason = "heater_protective_pause"
        elif self._needs_raising(record) and ov.effective_end(record) - now < ov.LAST_START:
            reason = "too_little_time_left"
        elif self._no_time_to_raise(record, now):
            reason = "no_time_after_command_spacing"
        elif (until := self.next_command_at(now)) is not None:
            reason = "command_spacing"
        elif self.state == OBSERVING:
            reason = "waiting_for_new_heater_status"
        else:
            reason = self.gate_failures[0] if self.gate_failures else "about_to_send"
        return {"reason": reason, "until": _iso(until)}

    def override_moments(self) -> list[datetime]:
        """Times, besides ``guest_until``, when an override changes behaviour."""
        return [ov.window(r)[0] for r in self.pending_overrides()]

    def override_view(self, now: datetime) -> dict:
        """Owner-facing override state: active, scheduled and recent records."""

        def shape(record: dict) -> dict:
            keys = (
                "id source start end target_c permission reason status blocked applied "
                "outcome ended_at"
            ).split()
            return {key: record.get(key) for key in keys}

        record = self.active_override()
        active = shape(record) if record else None
        if record:
            active["returns_to_normal_at"] = _iso(ov.effective_end(record))
            active["waiting"] = self._active_waiting(record, now)
        elif self.guest_active(now):
            active = {
                "id": None,
                "source": "immediate",
                "start": self.guest_started,
                "end": self.guest_until,
                "returns_to_normal_at": self.guest_until,
                "target_c": self.guest_target_c,
                "permission": ov.PAID_GRID,
                "reason": "",
                "status": ov.ACTIVE,
                "blocked": None,
                "applied": None,
            }
        pending = [shape(r) for r in self.pending_overrides()]
        finished = sorted(
            (r for r in self.override_records if r["status"] not in ov.OPEN),
            key=lambda r: r.get("ended_at") or "",
            reverse=True,
        )
        return {
            "status": "active"
            if active
            else "restoring"
            if self.override_restore_from
            else "scheduled"
            if pending
            else "none",
            "active": active,
            "scheduled": pending,
            "recent": [shape(r) for r in finished[:5]],
            "restore_pending": self.override_restore_from is not None,
            "restore_from_c": {NORMAL: 62, STORAGE: 70}.get(self.override_restore_from),
            "start_would_end": self.start_would_end(now),
            "next_command_at": _iso(self.next_command_at(now)),
            "holiday": self.holiday_view(now),
        }

    def cancel_override(self, now: datetime, override_id: str | None = None) -> bool:
        """Cancel one scheduled or active override; without an id, the active one."""
        if override_id is None:
            return self.cancel_guest(now)
        record = next(
            (r for r in self.override_records if r["id"] == override_id and r["status"] in ov.OPEN),
            None,
        )
        if record is None:
            return self._refuse("override_not_found")
        if record["status"] == ov.ACTIVE:
            return self.cancel_guest(now)
        record.update(status=ov.CANCELLED, ended_at=_iso(now), outcome="cancelled_before_start")
        self.override_records = ov.trimmed(self.override_records)
        self.refusal = None
        return True

    def cancel_guest(
        self, now: datetime, reason: str = "guest_mode_cancelled_reinspecting"
    ) -> bool:
        """End the active override now."""
        record = self.active_override()
        if record is None and self.guest_until is None:
            return self._refuse("guest_mode_is_not_active")
        self.refusal = None
        if record is not None:
            self._finish_override(record, now, ov.CANCELLED, "cancelled_by_owner", reason)
        else:
            self._end_grid_override(now, self.guest_target_c, reason)
        return True

    def _activate_override(self, record: dict, now: datetime) -> None:
        record.update(status=ov.ACTIVE, blocked=None)
        self.guest_started = _iso(now)
        self.guest_until = _iso(ov.effective_end(record))
        self.guest_target_c = record["target_c"]
        # The owner's explicit Override supersedes a pending solar protective
        # exit (audit M1, 20 Nov 2026). Otherwise it stayed latched for 12 h:
        # a false "protective OFF unconfirmed" alert, phantom exposure, and an
        # OFF instead of the policy's state when the Override expired. If the
        # Override ends or is cancelled inside a peak, the policy requests the
        # peak OFF again and the exit re-latches from the observed state.
        self.protective_exit = None
        self.solar_session_active = False

    def _await_restore(self, target_c: int, since: datetime) -> None:
        """The heater may be left at this temperature or higher. Lowering it is
        not held back by limits, and only a confirmed heater state ends that."""
        state = NORMAL if target_c == 62 else STORAGE
        previous = self.override_restore_from
        if previous is None or HEAT_RANK[state] < HEAT_RANK[previous]:
            self.override_restore_from = state
        self.override_restore_since = _iso(since)

    def _end_grid_override(
        self,
        now: datetime,
        target_c: int,
        reason: str,
        since: datetime | None = None,
        *,
        restore: bool = True,
    ) -> None:
        self.guest_started = self.guest_until = None
        if restore:
            self._await_restore(target_c, since or now)
        # 0.9.1 (audit M1): a steady controller knows the heater state (every
        # status is checked against it), so the policy resumes at once. Waiting
        # for a new poll left Manual 70 °C on peak grid for up to 30 minutes.
        if self.enabled and self.state not in {FAULT_LOCKED, OWNER_OVERRIDE, *STEADY}:
            self._reinspect(now, reason)

    def _finish_override(
        self,
        record: dict,
        now: datetime,
        status: str,
        outcome: str,
        reason: str = "guest_mode_cancelled_reinspecting",
    ) -> None:
        record.update(status=status, ended_at=_iso(now), outcome=outcome, blocked=None)
        # A restore is owed only if the heater was, or may have been, told to heat.
        owed = bool(record["applied"] or record.get("sent"))
        since = min(now, ov.effective_end(record))
        self._end_grid_override(now, record["target_c"], reason, since, restore=owed)
        self.override_records = ov.trimmed(self.override_records)

    def tick_overrides(self, now: datetime, observed: Observation | None = None) -> bool:
        """Expire and start overrides. Idempotent; True if anything changed.

        ``observed`` lets a scheduled start see an app change that arrives in
        the same evaluation, before it is classified."""
        changed = False
        record = self.active_override()
        if record is not None and now >= ov.effective_end(record):
            if record["applied"]:
                status, outcome = ov.COMPLETED, "ended_as_planned"
            elif record.get("sent"):
                status, outcome = ov.FAILED, "heater_target_never_confirmed"
            else:
                status, outcome = ov.FAILED, "no_command_could_be_sent"
            self._finish_override(record, now, status, outcome, "guest_mode_ended_reinspecting")
            changed = True
        until = _dt(self.guest_until)
        if until is not None and now >= until:
            # An override persisted by an earlier controller has no record.
            self._end_grid_override(
                now, self.guest_target_c, "guest_mode_ended_reinspecting", until
            )
            changed = True
        for record in self.pending_overrides():
            start = ov.window(record)[0]
            if now >= ov.effective_end(record):
                record.update(
                    status=ov.MISSED,
                    ended_at=_iso(now),
                    outcome=record["blocked"] or "home_assistant_was_not_running",
                    blocked=None,
                )
                self.override_records = ov.trimmed(self.override_records)
                changed = True
                continue
            if now < start:
                continue
            if ov.effective_end(record) - now < ov.LAST_START:
                record.update(
                    status=ov.MISSED,
                    ended_at=_iso(now),
                    outcome=record["blocked"] or "too_little_time_left",
                    blocked=None,
                )
                self.override_records = ov.trimmed(self.override_records)
                changed = True
                continue
            blocked = self._override_refusal()
            if blocked is None and self.holiday_active(now):
                blocked = "cancel_holiday_mode_first"
            app_changed = (
                observed is not None
                and self.state in STEADY
                and self.intent is None
                and observed.mode is not None
                and observed.heater_state != self.heater
                and not observed.paused_by_heater
                and self._fresh_after_inspection(observed)
            )
            if blocked is None and (self.hold or self.state == OWNER_OVERRIDE or app_changed):
                # A scheduled start never releases Hold or overrides the app.
                blocked = "owner_hold"
            if blocked is None and self.active_override() is not None:
                blocked = "another_override_is_active"
            if blocked is None and self.state in {OBSERVING, CONFIRMING}:
                blocked = "waiting_for_new_heater_status"
            if blocked is None and self.state == PROTECTIVE_PAUSE:
                blocked = "heater_protective_pause"
            if blocked:
                if record["blocked"] != blocked:
                    record["blocked"] = blocked
                    changed = True
                continue
            self._activate_override(record, now)
            changed = True
        return changed

    def holiday_start_date(self) -> date | None:
        start = _dt(self.holiday_start)
        return start.astimezone(ZoneInfo(self.time_zone)).date() if start else None

    def holiday_return_date(self) -> date | None:
        back = _dt(self.holiday_arrival) or _dt(self.holiday_return)
        return back.astimezone(ZoneInfo(self.time_zone)).date() if back else None

    def set_holiday(
        self, now: datetime, start: date | datetime | None, back: date | datetime | None
    ) -> bool:
        """Owner: away from the departure DATE ``start`` until the return DATE
        ``back``. Both take effect at 00:00 Hobart local, so a departure of
        today starts Holiday mode at once. Validated, never silently
        adjusted; a refusal leaves the previous dates unchanged."""
        if start is not None:
            start = hobart_midnight(start, self.time_zone)
        if back is not None:
            back = hobart_midnight(back, self.time_zone)
        if back is not None and back <= now:
            self.refusal = "return_must_be_in_the_future"
            return False
        if start is not None and back is not None:
            if back <= start:
                self.refusal = "return_must_be_after_departure"
                return False
            if back - start > timedelta(days=HOLIDAY_MAX_DAYS):
                self.refusal = "holiday_longer_than_60_days"
                return False
        if start is not None and self.guest_active(now) and start <= now:
            self.refusal = "cancel_guest_mode_first"
            return False
        self.refusal = None
        self.holiday_start, self.holiday_return = _iso(start), _iso(back)
        self.holiday_arrival = None
        return True

    def set_holiday_date(self, now: datetime, which: str, value: date) -> bool:
        """One date entity. A time already chosen for the other end is kept."""
        start, back = self.holiday_start_date(), self.holiday_return_date()
        times = self.holiday_start, self.holiday_return, self.holiday_arrival
        if not self.set_holiday(
            now, value if which == "start" else start, back if which == "start" else value
        ):
            return False
        if which == "start":
            self.holiday_return, self.holiday_arrival = times[1:]
        else:
            self.holiday_start = times[0]
        return True

    def plan_holiday(
        self, now: datetime, *, arrival: datetime, start: datetime | None = None
    ) -> bool:
        """Owner: away from ``start`` (None: from now) until ``arrival``, to the
        minute. Sets a holiday or replaces the one that is set; a refusal changes
        nothing. The heater is Off until ``holiday_resume``."""
        if not self.enabled:
            return self._refuse("automatic_control_is_off")
        away = self.holiday_active(now)
        current = _dt(self.holiday_start)
        if start is None:
            start = now
        elif away and start in (current, current.replace(second=0, microsecond=0)):
            start = current  # an edit that keeps a departure already made
        elif start <= now - ov.START_GRACE:
            return self._refuse("holiday_departure_passed")
        back = holiday_resume(arrival, self.time_zone)
        if arrival <= now:
            return self._refuse("holiday_return_passed")
        if arrival <= start:
            return self._refuse("return_must_be_after_departure")
        if arrival - start > timedelta(days=HOLIDAY_MAX_DAYS):
            return self._refuse("holiday_longer_than_60_days")
        if away and start == current and back <= now:
            # Home sooner than planned: heating has to start again now.
            self._clear_holiday()
            self.refusal = None
            return True
        if back <= start:
            return self._refuse("holiday_too_short")
        windows = [ov.window(r) for r in self.override_records if r["status"] in ov.OPEN]
        if self.active_override() is None and self.guest_active(now):
            windows.append((now, _dt(self.guest_until)))
        if any(first < back and start < last for first, last in windows):
            return self._refuse("holiday_overlaps_override")
        self.refusal = None
        self.holiday_start, self.holiday_return = _iso(start), _iso(back)
        self.holiday_arrival = _iso(arrival)
        return True

    def holiday_view(self, now: datetime) -> dict | None:
        """The holiday for the owner's card, or None."""
        if self.holiday_start is None or self.holiday_return is None:
            return None
        waiting = None
        if active := self.holiday_active(now):
            if self.fault is not None:
                waiting = "acknowledge_the_controller_fault_first"
            elif not self.enabled:
                waiting = "automatic_control_is_off"
            elif self.state == OWNER_OVERRIDE:
                waiting = "owner_hold" if self.reason == "owner_hold" else "changed_in_the_app"
        return {
            "status": "active" if active else "scheduled",
            "start": self.holiday_start,
            "heating_resumes": self.holiday_return,
            "return": self.holiday_arrival or self.holiday_return,
            "waiting": waiting,
        }

    def _clear_holiday(self) -> None:
        self.holiday_start = self.holiday_return = self.holiday_arrival = None

    def cancel_holiday(self, now: datetime) -> bool:
        if self.holiday_start is None and self.holiday_return is None:
            self.refusal = "holiday_mode_is_not_set"
            return False
        self._clear_holiday()
        self.refusal = None
        return True

    def _expire_modes(self, now: datetime, observed: Observation | None = None) -> None:
        self.tick_overrides(now, observed)
        back = _dt(self.holiday_return)
        if back is not None and now >= back:
            self._clear_holiday()

    # ------------------------------------------------------------------ main step
    def _left_override_temperature(self, obs: Observation) -> bool:
        """A pending restore is already done: the heater is seen lowered or
        changed in the app. Only a reading that cannot be out of date counts:
        taken after the override ended, after any restart, and well clear of the
        last command (a read just before the bridge sends one shows the old state)."""
        if self.override_restore_from is None or self.intent is not None:
            return False
        if not self._fresh_after_inspection(obs) or self._off_unproven(obs):
            return False
        after = _dt(self.override_restore_since)
        if (sent := self.last_command_at()) is not None:
            after = max(after, sent + SETTLED_AFTER_COMMAND)
        if obs.poll_at < after:
            return False
        if obs.mode in {"Off", "Eco", "Schedule", "Holiday"}:
            return True
        if obs.mode != "Manual":
            return False  # unknown or unavailable proves nothing
        limit = 62 if self.override_restore_from == NORMAL else 70
        return obs.target_c is not None and obs.target_c < limit

    def _off_unproven(self, obs: Observation) -> bool:
        """Off, but during the heater's own pause or just after it, when the reported
        mode can still be old: no evidence that the heater stays off."""
        return obs.paused_by_heater or (self.state == PROTECTIVE_PAUSE and obs.heater_state == OFF)

    def last_command_at(self) -> datetime | None:
        return _dt(self.commands[-1]) if self.commands else None

    def planning_state(self, obs: Observation) -> str | None:
        """The heater state the policy may plan from. After a restart the remembered
        one is not evidence, as the heater may have been changed meanwhile: only a new
        reading is, and the first decision is made from it. (Until then the executor lets
        memory ask for a protective Off, never for heat.)"""
        if self.state == CONFIRMING and self.intent:
            return self.intent["target"]
        if self.state == OBSERVING and self.heater is not None:
            return obs.heater_state if self._fresh_after_inspection(obs) else None
        return self.heater

    def commands_in_window(self, now: datetime) -> int:
        """Commands in the rolling half-open window (now - 24 h, now].

        Peak boundaries recur at the same clock time daily, so yesterday's
        boundary command must expire at today's boundary decision rather than
        one tick later (0.16.2). The policy and the gate use this same count.
        """
        return sum(1 for item in self.commands if now - _dt(item) < COMMAND_WINDOW)

    def step(self, obs: Observation, want: Want, cfg: ControllerConfig) -> list[Effect]:
        now = obs.now
        effects: list[Effect] = []
        new_poll = self._ingest_poll(obs)
        # A genuine uncontrolled mode/target invalidates older OFF evidence.
        # Unavailable entities have no mode and retain the last observation.
        if self.state != PROTECTIVE_PAUSE and not (
            # Already OFF by command: the pause is only remembered.
            self.state in STEADY | {OBSERVING}
            and self.heater_pause
            and self.heater_pause["expected"] == [OFF]
            and (obs.mode is None or obs.paused_by_heater)
        ):
            self.heater_pause = None
        if new_poll and obs.mode is not None and not self._off_unproven(obs):
            self.last_observed_heater = obs.heater_state
        self.last_want = {
            "state": want.state,
            "reason": want.reason,
            "layer": want.layer,
            "best_start": _iso(want.plan.get("best_start")),
            "latest_start": _iso(want.plan.get("latest_start")),
            "soft_target": _iso(want.plan.get("soft_target")),
        }
        self.commands = [item for item in self.commands if now - _dt(item) < COMMAND_WINDOW]
        self.active_alerts = []
        self._expire_modes(now, obs)
        if self._left_override_temperature(obs):
            self.override_restore_from = self.override_restore_since = None

        # A required-storage hold outside peak is no longer an optional solar
        # session. Do not carry an old morning permission into a later peak.
        if (
            self.intent is None
            and want.plan.get("mode") != "peak"
            and want.reason
            not in (
                OPTIONAL_REASONS | {"solar_opportunity_continues", "weekday_solar_boost_continues"}
            )
        ):
            self.solar_session_active = False

        # Preserve the exit independently of the original transaction. Sun
        # returning must not erase a withdrawal while START is unconfirmed.
        if (
            self.enabled
            and not self.hold
            and not self.guest_active(now)
            and self.state != OWNER_OVERRIDE
            and want.state == OFF
            and want.reason in PROTECTIVE_REASONS
            and (self.heater in (NORMAL, STORAGE) or self.intent)
        ):
            if self.protective_exit is None:
                self.protective_exit = {"since": _iso(now), "reason": want.reason}
            price = want.plan.get("current_import_price_aud")
            if isinstance(price, (int, float)) and 0 <= price <= 10:
                self.protective_exit["price_aud_per_kwh"] = max(
                    price, self.protective_exit.get("price_aud_per_kwh", 0)
                )

        # The policy looked past a pending command; what it wanted then says
        # nothing about the heater as it is.
        commanding = self.intent is not None
        if self.state == CONFIRMING and self.intent:
            self._confirm(obs, cfg, new_poll, effects)
        if (
            self.protective_exit
            and obs.heater_state == OFF
            and not self._off_unproven(obs)  # it may return to Manual
            and obs.poll_at is not None
            and obs.poll_at <= now
            and obs.poll_at >= _dt(self.protective_exit["since"])
            and obs.bridge_confirmation_pending is False
            and obs.bridge_available
            and obs.cloud_health == "ok"
            and obs.auth_mode == "authorized"
            and self.intent is None
        ):
            self.protective_exit = None
            self.optional_cooldown_until = _iso(now + timedelta(minutes=cfg.solar_cooldown_minutes))
            self.solar_session_active = False
        if self.state == CONFIRMING:
            self._supervise_alerts(obs, want, cfg, effects)
            return effects
        if not self.enabled:
            self.state, self.reason, self.heater = DISABLED, "automatic_control_disabled", None
            self._supervise_alerts(obs, want, cfg, effects)
            return effects
        if self.fault is not None and self.state != FAULT_LOCKED:
            self.state, self.reason, self.heater = FAULT_LOCKED, self.fault, None
        if self.hold and self.state != FAULT_LOCKED:
            self.state, self.reason = OWNER_OVERRIDE, "owner_hold"
        if self.state in {FAULT_LOCKED, OWNER_OVERRIDE}:
            self._supervise_alerts(obs, want, cfg, effects)
            return effects

        fresh = self._fresh_after_inspection(obs)
        if self.state == PROTECTIVE_PAUSE:
            self._supervise_pause(obs, new_poll, effects)
            if self.state not in STEADY:
                self._supervise_alerts(obs, want, cfg, effects)
                return effects
        elif self.state == OBSERVING:
            if not fresh:
                self.reason = "waiting_for_new_heater_status"
                self._supervise_alerts(obs, want, cfg, effects)
                return effects
            self._classify(obs, effects)
            if self.state not in STEADY:
                self._supervise_alerts(obs, want, cfg, effects)
                return effects
        elif fresh and obs.mode is not None:
            self._check_external_change(obs, effects)
            if self.state not in STEADY:
                self._supervise_alerts(obs, want, cfg, effects)
                return effects

        if self.protective_exit and not self.guest_active(now):
            want = Want(OFF, self.protective_exit["reason"], 4, want.plan)
        self._track_override(None if commanding else want)
        self._decide(obs, want, cfg, effects)
        self._supervise_alerts(obs, want, cfg, effects)
        return effects

    # ------------------------------------------------------------------ helpers
    def _ingest_poll(self, obs: Observation) -> bool:
        # Diagnostics may arrive without a new temperature/status poll. Keep
        # command and refresh usage visible too, including bridge counter reset.
        if obs.requests_total is not None and obs.requests_total >= 0:
            previous = self.request_counter_last
            if previous is None and self.request_samples:
                # 0.14.0 stored raw counters only. Its final sample is also the
                # reset anchor on the first upgrade observation.
                previous = max(0, self.request_samples[-1][1] - self.request_counter_offset)
            if previous is not None and obs.requests_total < previous:
                self.request_counter_offset += previous
            self.request_counter_last = obs.requests_total
            total = self.request_counter_offset + obs.requests_total
            samples = [
                s for s in self.request_samples if obs.now - _dt(s[0]) <= timedelta(hours=25)
            ]
            if not samples or total != samples[-1][1]:
                samples.append([_iso(obs.now), total])
            self.request_samples = samples[-4096:]
        if obs.poll_at is None or obs.poll_at > obs.now:
            return False
        seen = _dt(self.last_poll_seen)
        if seen is not None and obs.poll_at <= seen:
            return False
        self.last_poll_seen = _iso(obs.poll_at)
        return True

    def requests_last_24h(self, now: datetime) -> int | None:
        cutoff = now - timedelta(hours=24)
        # Include the last boundary anchor; dropping it hides the first delta.
        before = [s for s in self.request_samples if _dt(s[0]) <= cutoff]
        window = ([before[-1]] if before else []) + [
            s for s in self.request_samples if cutoff < _dt(s[0]) <= now
        ]
        if len(window) < 2:
            return 0 if window else None
        used = window[-1][1] - window[0][1]
        return used if used >= 0 else None

    def _fresh_after_inspection(self, obs: Observation) -> bool:
        after = _dt(self.inspect_after)
        if obs.poll_at is None or obs.poll_at > obs.now:
            return False
        return after is None or obs.poll_at > after

    def _settle(self, state: str, reason: str) -> None:
        self.heater = state
        self.state, self.reason = ACTIVE_OF[state], reason

    # ------------------------------------------------------------------ the heater's own pause
    def _enter_pause(self, now: datetime, expected: list[str] | None) -> None:
        """Send nothing until the heater ends its own pause.

        While paused the heater reports Off, so neither an owner change nor a
        command's effect can be told from it. ``expected`` holds the states it may
        return to without that being an owner change."""
        self._remember_pause(now, expected)
        self.solar_session_active = False
        self.inspect_after = None
        self.state, self.reason, self.heater = (PROTECTIVE_PAUSE, "heater_protective_pause", None)

    def _remember_pause(self, now: datetime, expected: list[str] | None) -> dict:
        if self.heater_pause is None:
            self.heater_pause = {
                "since": _iso(now),
                "expected": expected,
                "off_poll": None,
                "looks": [],
            }
        return self.heater_pause

    def take_pause_look(self, now: datetime, poll_at: datetime | None) -> bool:
        """Use one of this pause's few early readings, if one is due."""
        pause = self.heater_pause
        if self.state != PROTECTIVE_PAUSE or pause is None or poll_at is None:
            return False
        used = pause["looks"]
        if len(used) >= len(PAUSE_LOOKS):
            return False
        if now - poll_at < PAUSE_LOOKS[0] or (
            used and now - _dt(used[-1]) < PAUSE_LOOKS[len(used)]
        ):
            return False
        pause["looks"] = [*used, _iso(now)]
        return True

    def _supervise_pause(self, obs: Observation, new_poll: bool, effects: list[Effect]) -> None:
        pause = self._remember_pause(obs.now, None)
        if obs.mode is None or not self._fresh_after_inspection(obs):
            return  # nothing new is known, so nothing is sent
        observed, expected = obs.heater_state, pause["expected"]
        if obs.paused_by_heater:
            pause["off_poll"] = None
            return
        if observed == OFF and expected != [OFF]:
            # Off without the flag. The flag and the mode may not clear together, so
            # this is either an old mode or an owner's Off. Nothing is sent meanwhile.
            if obs.heating_measured:
                pause["off_poll"] = None  # it is heating: the mode is certainly old
                return
            if pause["off_poll"] is None:
                pause["off_poll"] = _iso(obs.poll_at)
            if obs.poll_at - _dt(pause["off_poll"]) < PAUSE_OFF_CONFIRM:
                return
        self.heater_pause = self.inspect_after = None
        if observed is None:
            self._override("unexpected_mode_or_target", obs, effects)
        elif expected is None or observed in expected:
            self._settle(observed, "heater_protective_pause_ended")
        else:
            self._override("mode_or_target_changed_outside_controller", obs, effects)

    def _classify(self, obs: Observation, effects: list[Effect]) -> None:
        self.inspect_after = None
        observed = obs.heater_state
        if obs.paused_by_heater:
            self._enter_pause(obs.now, None)
            return
        if observed is None:
            self._override("unexpected_mode_or_target", obs, effects)
            return
        self._settle(observed, f"inspected_{observed}")

    def _check_external_change(self, obs: Observation, effects: list[Effect]) -> None:
        if obs.paused_by_heater:
            if self.heater == OFF:
                self._remember_pause(obs.now, [OFF])  # still OFF as commanded
            else:
                self._enter_pause(obs.now, [self.heater])
            return
        if (
            obs.heater_state == OFF
            and self.heater != OFF
            and obs.protective_pause is False  # firmware known to pause by itself
            and obs.heating_measured
        ):
            # Heating, so not switched off: an old mode after a pause that no reading
            # caught. A real Off is recognised as after any pause.
            self._enter_pause(obs.now, [self.heater])
            return
        if obs.heater_state != self.heater:
            self._override("mode_or_target_changed_outside_controller", obs, effects)

    def _override(self, reason: str, obs: Observation, effects: list[Effect]) -> None:
        self.solar_session_active = False
        self.state, self.reason, self.heater = OWNER_OVERRIDE, reason, None
        effects.append(
            Effect(
                "notify",
                key=f"override_{reason}",
                title="Hot water: automatic control paused",
                message=f"Observed mode {obs.mode}, target {obs.target_c} °C. {RECOVERY[reason]}",
            )
        )

    def _lock(self, reason: str, detail: str, effects: list[Effect]) -> None:
        self.solar_session_active = False
        self.state, self.reason, self.fault, self.heater = FAULT_LOCKED, reason, reason, None
        effects.append(
            Effect(
                "notify",
                key=f"fault_{reason}",
                title="Hot water: controller fault — automatic control locked",
                message=f"{detail} {RECOVERY[reason]}",
            )
        )

    @staticmethod
    def _transient_backoff_refusal(obs: Observation, last: dict) -> bool:
        """True only when the bridge explicitly proves no POST was attempted due
        to a transient (non-auth, non-quota) cloud backoff or pre-command read failure."""
        if (
            obs.bridge_confirmation_pending is not False
            or obs.auth_mode != "authorized"
            or obs.cloud_health in {"auth_locked", "quota_limited"}
        ):
            return False
        result = last.get("result")
        if result == "refused_cloud_backoff":
            return True
        if result == "refused_status_refresh_failed":
            return last.get("error") in TRANSIENT_REFRESH_ERRORS
        return False

    def _confirm(
        self, obs: Observation, cfg: ControllerConfig, new_poll: bool, effects: list[Effect]
    ) -> None:
        intent = self.intent or {}
        published = _dt(intent.get("created_at"))
        target = intent["target"]
        last = obs.last_command or {}
        result, result_at = last.get("result"), _dt(last.get("at"))
        bridge_fresh = (
            result_at is not None
            and published is not None
            and result_at >= published - timedelta(seconds=5)
            and result_at <= obs.now
            and last.get("payload") == intent.get("payload")
        )
        if bridge_fresh:
            intent["bridge_result"] = result
            posted_at = _valid_iso(last.get("posted_at"))
            if posted_at is not None:
                intent["sent_at"] = posted_at
        if (
            obs.paused_by_heater
            and intent.get("prior") is not None
            and (
                (bridge_fresh and result not in BRIDGE_IN_PROGRESS_RESULTS)
                or (new_poll and published is not None and obs.poll_at > published)
            )
            and obs.bridge_confirmation_pending is False
        ):
            # The heater paused itself around this command. Off proves neither
            # that it took effect nor that the owner changed anything.
            unsent = bridge_fresh and (result in OWNER_CHANGE_RESULTS or bridge_failure(result))
            self._resolve("heater_paused", obs)
            before = intent["prior"]
            self._enter_pause(obs.now, [before] if unsent else sorted({before, target}))
            return
        if bridge_fresh and result == BRIDGE_PAUSED:
            # Refused on a newer status than the one seen here: look again.
            self._resolve("heater_paused", obs)
            self.state, self.reason = OBSERVING, "heater_protective_pause"
            self.heater, self.inspect_after = None, _iso(obs.now)
            return
        if bridge_fresh and result in OWNER_CHANGE_RESULTS:
            # The bridge's fresh status was not the stated prior state: the
            # owner changed the heater since the last poll. Nothing was written.
            self._resolve("external_change", obs)
            self._override("mode_or_target_changed_outside_controller", obs, effects)
            return
        if bridge_fresh and result == BRIDGE_UNEXPECTED_STATE:
            self._resolve("ambiguous", obs)
            self._override("unexpected_mode_during_confirmation", obs, effects)
            return
        if bridge_fresh and result == BRIDGE_NOT_CONFIRMED:
            self._resolve("not_confirmed", obs)
            self._lock(
                "command_not_confirmed",
                f"{intent['payload']} was sent once; the heater still reported "
                f"{last.get('observed_mode') or obs.mode}.",
                effects,
            )
            return
        if bridge_fresh and bridge_failure(result):
            if self._transient_backoff_refusal(obs, last):
                restored = self.reason == "reconciling_command_after_restart"
                self._resolve("deferred_cloud_backoff", obs)
                if restored or self.heater is None:
                    self.state = OBSERVING if self.enabled else DISABLED
                    self.reason = "deferred_cloud_backoff_reinspecting"
                    self.inspect_after = _iso(obs.now)
                else:
                    self.state = CHANGE_REQUESTED
                    self.reason = "deferred_cloud_backoff"
                    self.gate_failures = ["bridge_in_backoff"]
                return
            self._resolve("not_applied", obs)
            self._lock(
                "bridge_refused_or_dropped",
                f"Last command ({intent['payload']}) result: {result}.",
                effects,
            )
            return
        after_publish = (
            obs.mode is not None
            and obs.poll_at is not None
            and published is not None
            and obs.poll_at > published
            and obs.poll_at <= obs.now
        )
        in_progress = bridge_fresh and result in BRIDGE_IN_PROGRESS_RESULTS
        conclusive = after_publish and not in_progress
        observed = obs.heater_state
        if conclusive and observed == target:
            if intent.get("reason") in WITHDRAWAL_REASONS:
                self.optional_cooldown_until = _iso(
                    obs.now + timedelta(minutes=cfg.solar_cooldown_minutes)
                )
            self.solar_session_active = (
                self.enabled
                and not self.hold
                and target != OFF
                and (
                    intent.get("reason") in OPTIONAL_REASONS
                    # The boost was switched off in a peak: 62 carries on, on solar only.
                    or (
                        self.solar_session_active
                        and intent.get("reason") == "peak_normal_solar_only"
                    )
                )
            )
            intent["confirmed_at"] = _iso(obs.poll_at)
            self._resolve("confirmed", obs)
            self._settle(target, f"{target}_confirmed")
            self._mark_applied(target)
            if intent.get("reason") != OVERRIDE_REASON:
                # Normal operation put the heater here: nothing is left to restore.
                self.override_restore_from = self.override_restore_since = None
            self.last_transition_at = _iso(obs.poll_at)
            return
        if conclusive and observed != intent.get("prior"):
            self._resolve("ambiguous", obs)
            self._override("unexpected_mode_during_confirmation", obs, effects)
            return
        late_poll = conclusive and obs.poll_at - published >= timedelta(minutes=7)
        if late_poll and observed == intent.get("prior"):
            # The bridge's window (6 min) has passed and a later poll still shows
            # the prior state.
            self._resolve("not_applied", obs)
            self._lock(
                "command_not_applied",
                f"{intent['payload']} was published to MQTT, but a later status poll still "
                f"reports {obs.mode} (the bridge did not confirm sending or applying it).",
                effects,
            )
            return
        if published and obs.now - published > timedelta(minutes=cfg.confirmation_timeout_minutes):
            restored = self.reason == "reconciling_command_after_restart"
            self._resolve("timeout", obs)
            self._lock(
                "intent_unresolved_after_restart" if restored else "confirmation_timeout",
                f"{intent['payload']} published at {intent['created_at']} was never confirmed.",
                effects,
            )
            return
        if self.reason != "reconciling_command_after_restart":
            self.reason = f"confirming_{target}"

    def _resolve(self, status: str, obs: Observation) -> None:
        intent = dict(self.intent or {})
        intent.update(status=status, resolved_at=_iso(obs.now), observed=obs.mode)
        self.history = (self.history + [intent])[-20:]
        self.intent = None

    def gates(
        self,
        obs: Observation,
        target: str,
        cfg: ControllerConfig,
        payload: str = "",
        reason: str = "",
    ) -> list[str]:
        """Every reason the controller may NOT publish now (empty = eligible)."""
        failures = list(cfg.missing_commissioning())
        now = obs.now
        if not obs.mqtt_ready:
            failures.append("mqtt_not_ready")
        if not obs.bridge_available:
            failures.append("bridge_unavailable")
        if obs.bridge_commands_enabled is not True:
            failures.append("bridge_commands_disabled_or_unknown")
        if obs.bridge_command_policy != "automation":
            failures.append("bridge_policy_not_automation")
        if obs.cloud_health != "ok":
            failures.append(f"cloud_health_{obs.cloud_health or 'unknown'}")
        if obs.auth_mode != "authorized":
            failures.append("bridge_auth_not_authorized")
        if obs.consecutive_failures not in (0, None) or (obs.cooldown_seconds or 0) > 0:
            failures.append("bridge_in_backoff")
        if not isinstance(obs.bridge_transitions, list) or payload not in obs.bridge_transitions:
            failures.append("bridge_1_3_13_required")
        if obs.bridge_confirmation_pending:
            failures.append("bridge_confirmation_pending")
        elif obs.bridge_confirmation_pending is not False:
            failures.append("bridge_confirmation_state_unknown")
        if obs.poll_at is None:
            failures.append("no_heater_status")
        else:
            age = (now - obs.poll_at).total_seconds()
            if age < 0:
                failures.append("heater_status_in_future")
            elif age > (cfg.poll_interval_minutes + 5) * 60:
                failures.append("heater_status_too_old")
            elif (
                age > BRIDGE_FRESH_SECONDS
                and obs.bridge_refresh_limit is not None
                and (obs.bridge_refreshes_24h or 0) >= obs.bridge_refresh_limit
            ):
                failures.append("bridge_refresh_budget_exhausted")
        if obs.heater_state != self.heater:
            failures.append("heater_not_in_confirmed_state")
        if (
            obs.protective_pause
            and self.heater is not None
            and HEAT_RANK[target] > HEAT_RANK[self.heater]
        ):
            # Never ask for more heat while the heater is protecting itself.
            failures.append("heater_protective_pause")
        last = self.last_command_at()
        spacing_exempt = target == OFF and reason in SPACING_EXEMPT_REASONS
        if (
            not spacing_exempt
            and last is not None
            and now - last < timedelta(minutes=cfg.command_spacing_minutes)
        ):
            # The policy applies the same rule; this is the backstop.
            failures.append("command_spacing")
        if (
            reason == "12hr_override"
            and self.guest_active(now)
            and _dt(self.guest_until) - now < ov.LAST_START
            and self.heater is not None
            and HEAT_RANK[target] > HEAT_RANK[self.heater]
        ):
            failures.append("override_about_to_end")
        # Returning the heater from an ended override to a lower state is
        # never held back by the daily limits, like a park.
        restoring = (
            self.override_restore_from is not None
            and self.heater is not None
            and HEAT_RANK[target] < HEAT_RANK[self.heater]
        )
        if target != OFF and not restoring:
            # A park (OFF) is never held back by either limit.
            sent = len(self.commands)
            if reason in OPTIONAL_REASONS:
                if sent >= cfg.max_commands_per_day:
                    failures.append("daily_command_limit_reached")
            elif sent >= cfg.max_commands_per_day + ESSENTIAL_EXTRA_COMMANDS:
                failures.append("daily_essential_command_limit_reached")
        used = self.requests_last_24h(now)
        if used is None:
            failures.append("request_accounting_unavailable")
        elif used >= cfg.max_requests_per_day and target != OFF and not restoring:
            failures.append("daily_cloud_request_budget_reached")
        elif (
            used is not None
            and reason in OPTIONAL_REASONS
            and target != OFF
            and used + OPTIONAL_EXIT_REQUEST_RESERVE > cfg.max_requests_per_day
        ):
            failures.append("optional_exit_request_reserve")
        if target != OFF and reason in OPTIONAL_REASONS:
            if self.protective_exit:
                failures.append("protective_exit_unresolved")
            until = _dt(self.optional_cooldown_until)
            if until is not None and now < until:
                failures.append("solar_withdrawal_cooldown")
        return failures

    def solar_adoption_ready(self, obs: Observation, cfg: ControllerConfig) -> bool:
        """No command: recent exact observed state and capacity to protectively exit."""
        current = self.heater
        return bool(
            self.enabled
            and self.state in STEADY
            and current in (NORMAL, STORAGE)
            and not self.hold
            and not self.fault
            and not self.intent
            and not self.protective_exit
            and obs.poll_at is not None
            and 0 <= (obs.now - obs.poll_at).total_seconds() <= BRIDGE_FRESH_SECONDS
            and obs.heater_state == current
            and not self.gates(obs, OFF, cfg, payload_for(OFF, current), "peak_lockout")
        )

    def _decide(
        self, obs: Observation, want: Want, cfg: ControllerConfig, effects: list[Effect]
    ) -> None:
        current = self.heater
        if (
            want.state == current
            and want.plan.get("adopt_solar_session") is True
            and self.solar_adoption_ready(obs, cfg)
        ):
            # Permission to continue an already observed target, not a heater
            # command or a new command confirmation. Restart clears permission.
            self.solar_session_active = True
        if want.state == "hold" or want.state == current or current is None:
            self.state = ACTIVE_OF[current] if current else OBSERVING
            self.reason = want.reason
            self.gate_failures = []
            return
        payload = payload_for(want.state, current)
        failures = self.gates(obs, want.state, cfg, payload, want.reason)
        self.gate_failures = failures
        if failures:
            self.state, self.reason = CHANGE_REQUESTED, failures[0]
            return
        intent = Intent(
            id=uuid.uuid4().hex,
            target=want.state,
            prior=current,
            payload=payload,
            topic=cfg.command_topic,
            created_at=_iso(obs.now),
            prior_mode=obs.mode,
            poll_at=_iso(obs.poll_at),
            requests_before=obs.requests_total,
            reason=want.reason,
        )
        self.intent = asdict(intent)
        self.commands.append(_iso(obs.now))
        self.state, self.reason = CONFIRMING, f"confirming_{want.state}"
        self._note_published(want.state)
        effects.append(Effect("publish", key=intent.id, topic=cfg.command_topic, payload=payload))

    def _mark_applied(self, state: str | None) -> None:
        record = self.active_override()
        if record is not None and state == (NORMAL if record["target_c"] == 62 else STORAGE):
            record["applied"] = True

    def _note_published(self, target: str) -> None:
        record = self.active_override()
        if record is not None and target == (NORMAL if record["target_c"] == 62 else STORAGE):
            record["sent"] = True

    def restore_for_policy(self) -> bool:
        """Whether the policy should plan as a return from an ended override.
        While a command normal operation decided is confirming, it plans as
        usual: that confirmation ends the restore."""
        if self.override_restore_from is None:
            return False
        return (
            self.state != CONFIRMING
            or self.intent is None
            or self.intent.get("reason") == OVERRIDE_REASON
        )

    def _track_override(self, want: Want | None) -> None:
        """Record what the confirmed heater state says about overrides."""
        current = self.heater
        if current is None:
            return
        self._mark_applied(current)
        if self.override_restore_from is None:
            return
        # Restored once the heater is lower, or normal operation itself wants
        # the state it is in (the pre-peak reservation is not such a choice).
        if HEAT_RANK[current] < HEAT_RANK[self.override_restore_from] or (
            want is not None and want.state == current and want.reason != "peak_command_reserved"
        ):
            self.override_restore_from = self.override_restore_since = None

    def publish_failed(self, now: datetime) -> list[Effect]:
        """The executor could not hand the message to MQTT. Never retried."""
        effects: list[Effect] = []
        if self.intent:
            intent = dict(self.intent)
            intent.update(status="publish_failed", resolved_at=_iso(now))
            self.history = (self.history + [intent])[-20:]
            self.intent = None
        self._lock("publish_failed", "The MQTT publish raised an error.", effects)
        key = effects[0].key
        if key in self.alerts:
            return []
        self.alerts[key] = _iso(now)
        return effects

    def _supervise_alerts(
        self, obs: Observation, want: Want, cfg: ControllerConfig, effects: list[Effect]
    ) -> None:
        now = obs.now
        if not self.enabled and not (
            self.fault or self.protective_exit or self.override_restore_from
        ):
            self.parked_off_restore_since = None
            self.cloud_problem_since = self.peak_lockout_since = None
            for key in list(self.alerts):
                del self.alerts[key]
                effects.append(Effect("resolve", key=key))
            effects[:] = [e for e in effects if e.kind != "notify"]
            return
        alerts: list[tuple[str, str, str]] = []
        water = obs.low_water_assessment or {}
        if water.get("state") == "low" and not self.holiday_active(now):
            alerts.append(
                (
                    "pre_peak_low_hot_water",
                    "Hot water may be running low",
                    f"The bottom tank sensor is reading {water['reading_c']:g}°C before the evening peak "
                    f"(observed {water['observed_at']}). There may be less hot water available than usual. "
                    "This does not measure every litre in the tank or automatically authorise peak heating. "
                    "Check the selected mode and cloud status; use the owner override if you want normal comfort storage.",
                )
            )
        if self.protective_exit:
            self.active_alerts.append("protective_exit_unresolved")
        cloud_locked = obs.cloud_health == "auth_locked" or (
            obs.cloud_health == "quota_limited" and obs.auth_mode == "blocked"
        )
        safety_blocked = self.fault or cloud_locked or obs.cloud_health == "disabled"
        paused = self.state == PROTECTIVE_PAUSE
        if paused:
            self.active_alerts.append("heater_protective_pause")
        if (
            self.protective_exit
            and not paused
            and (
                safety_blocked
                or (obs.cloud_health == "backoff" and self.intent is None)
                or now - _dt(self.protective_exit["since"]) >= PEAK_CONFIRMATION_ALERT_DELAY
            )
        ):
            alerts.append(
                (
                    "protective_exit_unresolved",
                    "Hot water: protective OFF is not confirmed",
                    "Solar permission was withdrawn at "
                    + self.protective_exit["since"]
                    + ". A previous command or command safeguard is blocking confirmed OFF. "
                    "Electrical consumption remains unknown without a verified circuit meter. "
                    "Check the controller fault/gates and the Thermann app; use the documented "
                    "manual recovery if remote control cannot complete. No command is replayed.",
                )
            )
        pause = self.heater_pause
        heat_wanted = want.state in TARGET_C or want.plan.get("wanted") in TARGET_C
        if (
            pause is not None
            and (paused or heat_wanted)
            and now - _dt(pause["since"]) >= PAUSE_ALERT_AFTER
        ):
            pause_since = _dt(pause["since"])
            alerts.append(
                (
                    "heater_pause_long",
                    "Hot water: the heater has paused itself for a long time",
                    f"The heater has reported its own protective pause since {_iso(pause_since)}. "
                    "This is usually caused by hot surroundings and ends by itself. Hot water may run "
                    "low. Check the air around the heater and the message in the Thermann app. Do not "
                    "switch it off and on repeatedly. Nothing is sent until the pause ends.",
                )
            )
        looks = pause["looks"] if paused and pause else []
        if (
            obs.heating_measured
            and len(looks) == len(PAUSE_LOOKS)
            and now - _dt(looks[-1]) >= PAUSE_LOOKS[-1]
        ):
            alerts.append(
                (
                    "heater_pause_heating",
                    "Hot water: heating when it should be off",
                    "The circuit meter shows the element heating at a time when heating is not "
                    "wanted, but the Thermann cloud still reports the heater as Off, so it cannot "
                    "be switched off from here. Check the heater in the Thermann app and select "
                    "Off there if needed. Automatic control continues when the reading is correct.",
                )
            )
        # Last OBSERVED software state is retained through unavailable entities
        # and restart. This is a reliability warning, never an element-state
        # assertion or permission to bypass peak/owner/confirmation guards.
        needs_restore = (
            self.last_observed_heater == OFF
            and self.heater_pause is None  # the pause explains it and has its own alert
            and (
                want.state in TARGET_C
                or (
                    want.state == "hold"
                    and want.reason in {"command_spacing", "cloud_or_freshness_gate"}
                    and want.plan.get("wanted") in TARGET_C
                )
                or (
                    (self.heater is None or self.state == OBSERVING)
                    and want.state == "hold"
                    and want.reason == "heater_state_not_controlled"
                    and want.plan.get("unconfirmed_restore_target_c") in TARGET_C.values()
                )
            )
            and not self.hold
            and self.state != OWNER_OVERRIDE
        )
        if needs_restore:
            since = _dt(self.parked_off_restore_since)
            if since is None or since > now:
                self.parked_off_restore_since = _iso(now)
                since = now
            if now - since >= timedelta(minutes=30):
                alerts.append(
                    (
                        "parked_off_cannot_restore",
                        "Hot water: parked OFF, cannot restore heat",
                        "The last observed heater state was software OFF and a permitted heating target "
                        "has been wanted for 30 minutes without confirmed restoration. Hot water may run out. "
                        "Check cloud/authentication/controller faults and the Thermann app. No command or lock "
                        "is automatically retried or reset. If the app is unavailable, follow the manufacturer's "
                        "local-control instructions or contact qualified support; never bypass electrical protection. "
                        "Strict peak lockout needs working control to restore heat. This warning does not authorise peak heating.",
                    )
                )
        else:
            self.parked_off_restore_since = None
        peak_unverified = (
            want.reason == "peak_lockout"
            and not self.hold
            and self.state != OWNER_OVERRIDE
            and (self.heater != OFF or self.state == CONFIRMING)
        )
        if peak_unverified:
            self.active_alerts.append("peak_lockout_unverified")
            self.peak_lockout_since = self.peak_lockout_since or _iso(now)
            if not self.protective_exit and (
                safety_blocked
                or now - _dt(self.peak_lockout_since) >= PEAK_CONFIRMATION_ALERT_DELAY
            ):
                alerts.append(
                    (
                        "peak_lockout_unverified",
                        "Hot water: peak lockout not yet confirmed",
                        "Routine peak heating is locked out, but software OFF has not been confirmed. "
                        "Check the controller and the Thermann app. Software OFF does not prove zero electrical power.",
                    )
                )
        else:
            self.peak_lockout_since = None
        if obs.heater_meter_mapped and obs.heater_meter_quality not in ("verified", "unverified"):
            since = _dt(self.heater_meter_missing_since)
            if since is None or since > now:
                self.heater_meter_missing_since = _iso(now)
                since = now
            if now - since >= timedelta(minutes=5):
                self.active_alerts.append("heater_meter_unavailable")
        else:
            self.heater_meter_missing_since = None
        if (
            self.state in {STORAGE_ACTIVE, NORMAL_ACTIVE}
            and self.heater in TARGET_C
            and obs.poll_at is not None
            and 0 <= (now - obs.poll_at).total_seconds() <= (cfg.poll_interval_minutes + 5) * 60
            and obs.element == "off"
            and obs.element_confidence in {"verified", "high"}
        ):
            self.storage_idle_since = self.storage_idle_since or _iso(now)
            since = _dt(self.storage_idle_since)
            if (
                obs.temperature_c is not None
                and obs.temperature_c <= TARGET_C[self.heater] - 8 - 2
                and now - since >= timedelta(minutes=15)
            ):
                alerts.append(
                    (
                        "storage_not_heating",
                        "Hot water: Manual target confirmed but not heating",
                        f"Manual {TARGET_C[self.heater]} °C is confirmed and the reading is {obs.temperature_c} °C, but "
                        "the element has been off for 15 minutes. No command is repeated. Check "
                        "the heater and its power supply.",
                    )
                )
        else:
            self.storage_idle_since = None
        poll = obs.poll_at
        deadline = obs.passive_status_deadline
        status_missing = True
        if poll is not None and poll <= now:
            if deadline is None or not timedelta(0) <= deadline - poll <= timedelta(
                hours=12, minutes=5
            ):
                deadline = poll + timedelta(minutes=2 * cfg.poll_interval_minutes + 5)
            status_missing = now > deadline
        if status_missing:
            self.active_alerts.append("status_stale")
        health = obs.cloud_health if obs.cloud_diagnostics_fresh is not False else None
        if status_missing or health != "ok":
            self.cloud_problem_since = self.cloud_problem_since or _iso(now)
            elapsed = now - _dt(self.cloud_problem_since)
            locked = cloud_locked and health is not None
            persistent = (
                (health in {"backoff", "quota_limited"} and (obs.consecutive_failures or 0) >= 2)
                or elapsed >= TRANSIENT_CLOUD_ALERT_DELAY
                or (
                    elapsed >= STATUS_ALERT_DELAY
                    and (
                        health == "disabled"
                        or (status_missing and health not in {"backoff", "quota_limited"})
                    )
                )
            )
            # Keep an existing HA notification under its original ID until
            # recovery. Relabeling it would dismiss the only visible notice.
            key = "cloud_fault"
            if key not in self.alerts and "status_stale" in self.alerts:
                key = "status_stale"
            related = {
                "parked_off_cannot_restore",
                "protective_exit_unresolved",
                "peak_lockout_unverified",
            }
            if key in self.alerts or (
                (locked or (persistent and not obs.bridge_starting))
                and not any(key in related for key, _, _ in alerts)
                and not self.fault
            ):
                alerts.append(
                    (
                        key,
                        "Hot water: Thermann status or cloud unavailable",
                        "The controller cannot reliably observe the heater. Check the Thermann Hot Water "
                        "app and its cloud health, authentication guard and request budget. "
                        "Authentication locks are never reset automatically.",
                    )
                )
            elif health != "ok":
                self.active_alerts.append("cloud_fault")
        else:
            self.cloud_problem_since = None
        if obs.forecast_available is False:
            self.forecast_missing_since = self.forecast_missing_since or _iso(now)
            if now - _dt(self.forecast_missing_since) >= FORECAST_ALERT_AFTER:
                self.active_alerts.append("forecast_unavailable")
        else:
            self.forecast_missing_since = None
        started = _dt(self.guest_started)
        wanted = "normal_storage" if self.guest_target_c == 62 else STORAGE
        if (
            self.guest_active(now)
            and not self.holiday_active(now)
            and started is not None
            and now - started >= GUEST_ALERT_AFTER
            and self.state not in {ACTIVE_OF[wanted], CONFIRMING}
            # Confirmed before a restart, and the next reading is not overdue: not a failure.
            and not (self.state == OBSERVING and self.heater == wanted and not status_missing)
        ):
            detail = ", ".join(self.gate_failures) or self.reason
            alerts.append(
                (
                    "guest_mode_not_applied",
                    "Hot water: override not applied",
                    f"The hot water override wants Manual at {self.guest_target_c} °C but the controller could not "
                    f"apply it ({detail}). {RECOVERY['guest_mode_not_applied']}",
                )
            )
        ended = _dt(self.override_restore_since)
        # The key must not start with an event prefix: this alert stands until resolved.
        if (
            ended is not None
            and now - ended >= RESTORE_ALERT_AFTER
            and not self.guest_active(now)  # a running override has its own alert
        ):
            detail = ", ".join(self.gate_failures) or self.reason
            alerts.append(
                (
                    "heater_not_restored",
                    "Hot water: heater not yet returned from an override",
                    f"Still waiting to leave the override temperature ({detail}). "
                    f"{RECOVERY['heater_not_restored']}",
                )
            )
        if not self.enabled:
            kept = ("protective_exit_unresolved", "heater_not_restored")
            alerts = [alert for alert in alerts if alert[0] in kept]
            self.active_alerts = [key for key in self.active_alerts if key in kept]
            self.cloud_problem_since = self.peak_lockout_since = None
        notified = {key for key, _, _ in alerts}
        for key, title, message in alerts:
            if key not in self.active_alerts:
                self.active_alerts.append(key)
            if key not in self.alerts:
                self.alerts[key] = _iso(now)
                effects.append(Effect("notify", key=key, title=title, message=message))
        for key in list(self.alerts):
            if key not in notified and not key.startswith(EVENT_PREFIXES):
                del self.alerts[key]
                effects.append(Effect("resolve", key=key))
        if (
            self.fault
            and f"fault_{self.fault}" not in self.alerts
            and not any(e.kind == "notify" and e.key == f"fault_{self.fault}" for e in effects)
        ):
            effects.append(
                Effect(
                    "notify",
                    key=f"fault_{self.fault}",
                    title="Hot water: controller fault — automatic control locked",
                    message=(
                        f"Unacknowledged fault ({self.fault}) still locks automatic control. "
                        f"{RECOVERY.get(self.fault, '')}"
                    ).strip(),
                )
            )
        for effect in effects:
            if effect.kind == "notify" and effect.key.startswith(EVENT_PREFIXES):
                self.alerts[effect.key] = _iso(now)
        events = [key for key in self.alerts if key.startswith(EVENT_PREFIXES)]
        if self.state in STEADY and self.enabled and not self.fault and events:
            for key in events:
                del self.alerts[key]
                effects.append(Effect("resolve", key=key))

    # ------------------------------------------------------------------ display
    def guidance(self) -> str:
        return RECOVERY.get(self.fault or self.reason, "")

    def summary(self, now: datetime) -> dict:
        last = self.history[-1] if self.history else None
        return {
            "override_target_c": self.guest_target_c if self.guest_active(now) else None,
            "legacy_override": self.guest_active(now) and self.guest_target_c == 70,
            "state": self.state,
            "reason": self.reason,
            "enabled": self.enabled,
            "hold": self.hold,
            "heater": self.heater,
            "fault": self.fault,
            "last_acknowledged_fault": self.last_acknowledged_fault,
            "last_acknowledged_at": self.last_acknowledged_at,
            "recovery_guidance": self.guidance(),
            "pending_intent": self.intent,
            "last_command": last,
            "commands_last_24h": len(self.commands),
            "requests_last_24h": self.requests_last_24h(now),
            "gate_failures": self.gate_failures,
            "active_alerts": self.active_alerts,
            "want": self.last_want,
            "last_confirmed_transition": self.last_transition_at,
            "operating_mode": self.operating_mode(now),
            "guest_until": self.guest_until,
            "holiday_start": self.holiday_start,
            "holiday_return": self.holiday_return,
            "last_mode_refusal": self.refusal,
            "last_observed_heater": self.last_observed_heater,
            "parked_off_restore_since": self.parked_off_restore_since,
            "protective_exit": self.protective_exit,
            "heater_pause_since": (self.heater_pause or {}).get("since"),
            "optional_cooldown_until": self.optional_cooldown_until,
            "solar_session_active": self.solar_session_active,
            "protective_exit_wait_seconds": max(
                0, (now - _dt(self.protective_exit["since"])).total_seconds()
            )
            if self.protective_exit
            else 0,
        }
