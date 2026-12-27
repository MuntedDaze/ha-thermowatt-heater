"""Actions for hot water overrides and holidays (docs/OVERRIDES.md).

They record the owner's instruction; the controller's own evaluation and command
gates decide what is sent to the heater.
"""

from __future__ import annotations

from datetime import timedelta

import voluptuous as vol
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.util import dt as dt_util

from . import overrides as ov
from .config import DOMAIN

SERVICES = (
    "start_override",
    "schedule_override",
    "cancel_override",
    "set_holiday",
    "cancel_holiday",
)

_WINDOW = {
    vol.Required("target_temperature"): vol.All(vol.Coerce(int), vol.In(ov.TARGETS)),
    vol.Required("permission"): vol.In(ov.PERMISSIONS),
    vol.Exclusive("duration_hours", "until"): vol.All(vol.Coerce(float), vol.Range(0.5, 24)),
    vol.Exclusive("end", "until"): cv.string,
    vol.Optional("reason", default=""): vol.All(cv.string, vol.Length(max=ov.REASON_LIMIT)),
    vol.Optional("override_id"): cv.string,
}
SCHEMAS = {
    "start_override": vol.Schema(
        {
            **_WINDOW,
            vol.Optional("confirm", default=[]): vol.All(
                cv.ensure_list, [vol.In(ov.CONFIRMATIONS)]
            ),
        }
    ),
    "schedule_override": vol.Schema({**_WINDOW, vol.Required("start"): cv.string}),
    "cancel_override": vol.Schema({vol.Optional("override_id"): cv.string}),
    "set_holiday": vol.Schema(
        {vol.Optional("departure"): cv.string, vol.Required("return"): cv.string}
    ),
    "cancel_holiday": vol.Schema({}),
}


def _refused(code: str) -> ServiceValidationError:
    return ServiceValidationError(ov.message(code))


def _request(service: str, data: dict, zone: str) -> tuple[str, dict]:
    """The executor action and its arguments. Times without an offset are local."""
    if service == "cancel_override":
        return "cancel", {"override_id": data.get("override_id")}
    if service == "cancel_holiday":
        return "holiday_cancel", {}
    if service == "set_holiday":
        return "holiday", {
            "start": ov.parse_when(data["departure"], zone) if "departure" in data else None,
            "arrival": ov.parse_when(data["return"], zone),
        }
    if "duration_hours" not in data and "end" not in data:
        raise ov.OverrideError("override_needs_a_duration_or_an_end")
    end = ov.parse_when(data["end"], zone) if "end" in data else None
    request = {
        "target_c": data["target_temperature"],
        "permission": data["permission"],
        "reason": data["reason"],
        "override_id": data.get("override_id"),
    }
    if service == "start_override":
        request["confirm"] = data["confirm"]
        if end is None:
            request["hours"] = data["duration_hours"]
        else:
            request["end"] = end
        return "start", request
    start = ov.parse_when(data["start"], zone)
    request.update(
        start=start,
        end=end if end is not None else start + timedelta(hours=data["duration_hours"]),
    )
    return "schedule", request


def async_setup_services(hass) -> None:
    if hass.services.has_service(DOMAIN, SERVICES[0]):
        return

    async def handle(call) -> None:
        runtimes = [
            runtime
            for runtime in hass.data.get(DOMAIN, {}).values()
            if getattr(runtime, "executor", None) is not None
        ]
        if len(runtimes) != 1:
            raise _refused("hot_water_controller_is_not_loaded")
        executor = runtimes[0].executor
        zone = executor.controller.time_zone
        try:
            action, request = _request(call.service, dict(call.data), zone)
        except ov.OverrideError as err:
            raise _refused(str(err)) from None
        if not await executor.async_override(action, **request):
            raise _refused(executor.controller.refusal or "override_refused")
        # Act now rather than at the next minute tick; the gates still apply.
        await executor.async_step(dt_util.utcnow())

    for name in SERVICES:
        hass.services.async_register(DOMAIN, name, handle, schema=SCHEMAS[name])


def async_remove_services(hass) -> None:
    for name in SERVICES:
        hass.services.async_remove(DOMAIN, name)
