"""Optional heater telemetry: what the heater itself reports, in plain words.

The Thermann Hot Water app (1.6.0 or later) passes on extra fields from the status
reply it already reads. Everything here is optional and display-only, with one
exception: ``protective_pause`` tells the controller that an "Off" is the
heater's own doing. Missing, malformed or unknown values become ``None``.

None of these meanings is documented by the manufacturer. They come from other
owners' observations of the same Thermowatt electronics, chiefly
https://github.com/m4dm4xcy/ha-thermowatt-smart (MIT). Each value therefore says
how far it can be trusted, and the raw numbers are always kept beside the words.
"""

from __future__ import annotations

import math

# WaterHeaterSts bits.
ANTIBACTERIAL = 0x08
REMOTE_CONTROL = 0x20
UNSETTLED = 0x40

# Code -> what the heater's guide or app calls it. Not confirmed on this heater.
VOLATILE_CODES = {
    0x01: ("E2", "upper temperature sensor short-circuited"),
    0x02: ("E2", "upper temperature sensor disconnected"),
    0x04: ("E2", "lower temperature sensor short-circuited"),
    0x08: ("E2", "lower temperature sensor disconnected"),
    0x10: ("E3", "the two temperature sensors differ by more than 50 °C"),
    0x20: ("E9", "the thermostat lost contact with its Wi-Fi module"),
    0x40: ("E4", "slow heating (warning; a running hot tap can cause it)"),
}
PAUSE_BIT = 0x02
LASTING_CODES = {
    0x01: ("A3", "water temperature rising with the element off"),
    0x08: ("A2", "element on without water"),
    0x10: ("A1", "upper temperature sensor above 105 °C"),
    0x20: ("A1", "lower temperature sensor above 105 °C"),
    0x40: ("A4", "thermostat memory fault"),
}
KEYS = (
    "volatile_errors",
    "non_volatile_errors",
    "status_flags",
    "protective_pause",
    "antibacterial_cycle",
    "temperature_unsettled",
    "remote_control",
    "ambient_c",
    "wifi_dbm",
    "heater_target_c",
    "firmware",
    "wifi_firmware",
)


def _mask(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (ValueError, OverflowError):
        return None
    if not math.isfinite(number) or number != int(number) or not 0 <= number < 2**31:
        return None
    return int(number)


def _number(value, low, high):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) and low <= value <= high else None


def _text(value):
    return value if isinstance(value, str) and 0 < len(value) <= 24 else None


def decode(attributes) -> dict:
    """Every key in ``KEYS``; None where nothing trustworthy was reported."""
    values = dict.fromkeys(KEYS)
    attributes = attributes if hasattr(attributes, "get") else {}
    extra = attributes.get("telemetry")
    if not isinstance(extra, dict) or not extra:
        return values  # an app before 1.6.0, or nothing usable in this reply
    flags = _mask(attributes.get("WaterHeaterSts"))
    pause = extra.get("protective_pause")
    values.update(
        volatile_errors=_mask(extra.get("volatile_errors")),
        non_volatile_errors=_mask(extra.get("non_volatile_errors")),
        status_flags=flags,
        protective_pause=pause if isinstance(pause, bool) else None,
        ambient_c=_number(extra.get("ambient_c"), -40, 100),
        wifi_dbm=_number(extra.get("wifi_dbm"), -127, 0),
        heater_target_c=_number(extra.get("heater_target_c"), 0, 100),
        firmware=_text(extra.get("firmware")),
        wifi_firmware=_text(extra.get("wifi_firmware")),
    )
    if flags is not None:
        values.update(
            antibacterial_cycle=bool(flags & ANTIBACTERIAL),
            temperature_unsettled=bool(flags & UNSETTLED),
            remote_control=bool(flags & REMOTE_CONTROL),
        )
    return values


def errors(values: dict) -> tuple[str | None, list[str]]:
    """A short state and one line per reported flag. The pause is not an error."""
    volatile, lasting = values["volatile_errors"], values["non_volatile_errors"]
    if volatile is None or lasting is None:
        return None, []  # half a report cannot say "none"
    codes, lines = [], []
    for name, mask, known in (
        ("volatile", volatile, VOLATILE_CODES),
        ("non-volatile", lasting, LASTING_CODES),
    ):
        for bit in (1 << shift for shift in range(31)):
            if not mask & bit:
                continue
            if name == "non-volatile" and bit == PAUSE_BIT:
                if values["protective_pause"] is not True:
                    meaning = (
                        "meaning not known on this firmware"
                        if values["protective_pause"] is None
                        else "the pause flag, although the heater does not report Off"
                    )
                    lines.append(f"Flag 0x02 (non-volatile): {meaning}")
                    codes.append("unknown")
                continue
            code, text = known.get(bit, ("unknown", "meaning not known"))
            codes.append(code)
            lines.append(
                f"{code}: {text}" if code != "unknown" else f"Flag {bit:#04x} ({name}): {text}"
            )
    unique = sorted(set(codes) - {"unknown"}) + (["unknown flag"] if "unknown" in codes else [])
    return (", ".join(unique) or "none"), lines
