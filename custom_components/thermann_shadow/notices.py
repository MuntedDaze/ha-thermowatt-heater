"""Home Assistant Repairs notices: only conditions that need the owner.

Pure selection and wording; ``executor.py`` creates and removes the notices. Each
one clears by itself when its condition ends. Conditions that end by themselves
(a request limit, a short outage) and unverified heater codes get no notice.
"""

from __future__ import annotations

from datetime import datetime, timedelta

METER_AFTER = timedelta(minutes=60)

# id -> (title, description). Also written into strings.json.
TEXT = {
    "controller_fault": (
        "Hot water: automatic control is locked",
        "The last heater command had a problem, so nothing more is sent.\n\n{detail}\n\n"
        "When the heater is as you want it, open the Hot water page and press **Acknowledge controller fault**.",
    ),
    "app_sign_in_locked": (
        "Hot water: the Thermann Hot Water app is signed out",
        "The app stopped signing in to protect your account, so the heater cannot be seen or controlled. "
        "It keeps its current setting.\n\nCheck that you can sign in to the Thermann phone app. Then follow "
        "*Clearing an authentication lock* in the Thermann Hot Water app's documentation.",
    ),
    "connection_lost": (
        "Hot water: no recent information from the heater",
        "The controller cannot see the heater reliably, so it sends nothing. The heater keeps its current "
        "setting.\n\nCheck the Thermann Hot Water app is running and that the Thermann phone app can see "
        "the heater. This clears when readings return.",
    ),
    "heater_not_restored": (
        "Hot water: the heater has not returned from an override",
        "An override ended, but the heater may still be at its temperature and using grid power.\n\n"
        "Check the Thermann phone app and set the temperature you want there if needed.",
    ),
    "heater_meter_unavailable": (
        "Hot water: the circuit meter is not reporting",
        "The hot water circuit meter has given no usable reading for over an hour. Solar boosts are paused. "
        "Normal heating continues.\n\nCheck the meter is online in Home Assistant.",
    ),
    "heater_pause_long": (
        "Hot water: the heater has paused itself for over 4 hours",
        "The heater reports its own protective pause, usually caused by hot surroundings. It normally ends by "
        "itself. Hot water may run low.\n\nCheck the air around the heater and the message in the Thermann "
        "phone app. Do not switch the heater off and on repeatedly.",
    ),
}


def wanted(controller, obs, now: datetime, recovery: dict) -> dict[str, dict]:
    """Notice id -> placeholders for what needs the owner now."""
    notices: dict[str, dict] = {}
    if "heater_not_restored" in controller.alerts:
        notices["heater_not_restored"] = {}
    if not controller.enabled:
        return notices
    if controller.fault:
        notices["controller_fault"] = {
            "detail": recovery.get(controller.fault, "Check the heater in the Thermann app.")
        }
    locked = obs is not None and (
        obs.cloud_health == "auth_locked"
        or (obs.cloud_health == "quota_limited" and obs.auth_mode == "blocked")
    )
    if locked:
        notices["app_sign_in_locked"] = {}
    elif {"cloud_fault", "status_stale"} & set(controller.alerts):
        # The established alert already waits out restarts and short outages.
        notices["connection_lost"] = {}
    since = controller.heater_meter_missing_since
    if since and now - datetime.fromisoformat(since) >= METER_AFTER:
        notices["heater_meter_unavailable"] = {}
    if "heater_pause_long" in controller.alerts:
        notices["heater_pause_long"] = {}
    return notices
