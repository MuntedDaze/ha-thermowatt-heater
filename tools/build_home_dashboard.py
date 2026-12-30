"""Unified Home dashboard generator.

Canonical sources: a mapping file (``homeowner/home_mapping.yaml`` = this household's verified profile,
``homeowner/generic/home_mapping.yaml`` = assumption-free defaults) plus this file. Writes, reproducibly:

  homeowner/home.yaml                      dashboard using the dependency-free power-flow card
  homeowner/home_no_custom_card.yaml       same dashboard with a native power-flow fallback
  homeowner/home_energy_package.yaml       optional HA package (kW sensors, daily energy, status)
  homeowner/generic/home.yaml, home_energy_package.yaml   the same for the generic profile

It never modifies the existing Thermowatt or Tapo dashboards. ``--check`` fails if any output is stale,
``--report`` lists every entity used and the mappings still to complete, ``--mapping FILE --out-dir DIR``
builds your own profile.
"""

import argparse
import datetime
import importlib
import json
import math
from pathlib import Path
import re
import sys
from types import ModuleType

import yaml

ROOT = Path(__file__).resolve().parents[1]
package = ModuleType("_homeowner_home")
package.__path__ = [str(ROOT / "custom_components/thermann_shadow")]
sys.modules[package.__name__] = package
naming = importlib.import_module(f"{package.__name__}.naming")
integration_config = importlib.import_module(f"{package.__name__}.config")

ENERGY_MAP = ROOT / "energy_monitoring/entity_map.yaml"
MAPPING = ROOT / "homeowner/home_mapping.yaml"
GENERIC_MAPPING = ROOT / "homeowner/generic/home_mapping.yaml"
TAPO_CONTRACT = ROOT / "homeowner/tapo_entity_contract.json"
OUTPUT_FILES = {
    "home": "home.yaml",
    "native": "home_no_custom_card.yaml",
    "package": "home_energy_package.yaml",
}
CARD_RESOURCE = "/local/thermowatt/thermowatt-power-flow-card.js"
IDLE_KW = 0.005  # 5 W: below this a flow is idle, not import/export
TAPO_SETTINGS_PATH = "/config/integrations/integration/tapo_smart_controller"
THERMOWATT_SETTINGS_PATH = "/config/integrations/integration/thermann_shadow"
POWER_FRESH_SECONDS = 900
COUNTER_FRESH_SECONDS = 1800
RESET_EARLY_SECONDS = 30  # a scheduled utility-meter reset fires at 00:00:00; allow clock skew only
RESET_LATE_SECONDS = 120
DAILY_CAP_KWH = 500
BAD = "['unknown', 'unavailable', 'none', '']"


# ------------------------------------------------------------------ mapping + contracts
def load_mapping(path=None, private=None):
    """``private`` is a file kept outside this public repository. Its top-level entries
    replace the mapping's, for example the place name shown on the weather card."""
    mapping = yaml.safe_load(Path(path or MAPPING).read_text(encoding="utf-8"))
    if private:
        own = yaml.safe_load(Path(private).read_text(encoding="utf-8")) or {}
        if unknown := set(own) - set(mapping):
            raise SystemExit(f"unknown entries in the private file: {', '.join(sorted(unknown))}")
        mapping.update(own)
    return mapping


def load_tapo_contract():
    return json.loads(TAPO_CONTRACT.read_text(encoding="utf-8"))["entities"]


def slug(value):
    return re.sub(r"[^a-z0-9]+", "_", value.lower()).strip("_")


class Entities:
    """Resolves every entity once and records where it came from (for --report and tests)."""

    def __init__(self, mapping):
        self.mapping = mapping
        self.contract = load_tapo_contract()
        self.used = {}  # entity_id -> source
        self.thermowatt_names = {}  # entity_id -> display name it was derived from
        self.unresolved = []

    def thermowatt(self, domain, name):
        eid = naming.entity_id(domain, name)
        self.used[eid] = "thermann_shadow"
        self.thermowatt_names[eid] = name
        return eid

    def tapo(self, domain, bathroom_or_name, suffix=None):
        label = bathroom_or_name if suffix is None else f"{bathroom_or_name} {suffix}"
        eid = f"{domain}.tapo_smart_controller_{slug(label)}"
        if eid not in self.contract:
            raise KeyError(f"{eid} is not in the Tapo entity contract")
        self.used[eid] = "tapo_smart_controller"
        return eid

    def mapped(self, group, key=None):
        node = self.mapping[group] if key is None else self.mapping[group][key]
        entity = node["entity"] if isinstance(node, dict) else node
        if not entity:
            self.unresolved.append(f"{group}{'.' + key if key else ''}")
            return None
        self.used[entity] = "home_mapping"
        return entity

    def energy(self, key):
        eid = self.mapping["energy"][key]["entity"]
        self.used[eid] = "home_mapping"
        return eid

    def original(self, index, key):
        """Original device entity of bathroom ``index`` or None (history then uses the Tapo sensor)."""
        node = (self.mapping["bathrooms"][index].get("original") or {}).get(key)
        entity = node["entity"] if isinstance(node, dict) else node
        if entity:
            self.used[entity] = "home_mapping"
        return entity or None


# ------------------------------------------------------------------ small card helpers
def span(columns, **extra):
    """Sections-view sizing for a card (12-column section grid)."""
    return {"grid_options": {"columns": columns, **extra}}


def heading(text, icon=None, style="title"):
    card = {"type": "heading", "heading": text, "heading_style": style}
    if icon:
        card["icon"] = icon
    return card


def note(text, columns=None):
    card = {"type": "markdown", "content": text}
    if columns:
        card.update(span(columns))
    return card


def tile(
    entity,
    name=None,
    icon=None,
    color=None,
    content=None,
    tap=None,
    hide_state=False,
    columns=None,
    features=None,
):
    card = {"type": "tile", "entity": entity}
    if name:
        card["name"] = name
    if icon:
        card["icon"] = icon
    if color:
        card["color"] = color
    if content:
        card["state_content"] = content
    if hide_state:
        card["hide_state"] = True
    action = tap or {"action": "more-info"}
    card["tap_action"] = action
    card["icon_tap_action"] = action
    card["hold_action"] = {"action": "none"}
    card["vertical"] = False
    if features:
        card["features"] = features
        card["features_position"] = "inline"
    if columns:
        card.update(span(columns))
    return card


def press(button_id, question):
    return {
        "action": "perform-action",
        "perform_action": "button.press",
        "target": {"entity_id": button_id},
        "confirmation": {"text": question},
    }


def call(service, entity, question=None):
    action = {
        "action": "perform-action",
        "perform_action": service,
        "target": {"entity_id": entity},
    }
    if question:
        action["confirmation"] = {"text": question}
    return action


def when(entity, state=None, not_states=()):
    conditions = []
    if state is not None:
        conditions.append({"condition": "state", "entity": entity, "state": state})
    for other in not_states:
        conditions.append({"condition": "state", "entity": entity, "state_not": other})
    return conditions


def any_state(entity, states):
    return {
        "condition": "or",
        "conditions": [{"condition": "state", "entity": entity, "state": s} for s in states],
    }


def conditional(conditions, card, columns=None):
    out = {"type": "conditional", "conditions": conditions, "card": card}
    if columns:
        out.update(span(columns))
    return out


def section(*cards, span_columns=None):
    out = {"type": "grid", "cards": list(cards)}
    if span_columns:
        out["column_span"] = span_columns
    return out


def mapping_needed(what, key, columns=None):
    return note(
        f"**{what}: mapping needed.** Set `{key}` in the mapping file to the real entity ID "
        "(Developer Tools -> States), then run `python tools/build_home_dashboard.py`.",
        columns,
    )


def sensor_row(ent, name):
    return {"entity": ent, "name": name}


def settings_tile(entity, label, path, columns=6):
    """A compact navigation tile. A tile card requires an entity, so each integration's own
    always-present status entity anchors it (its state is hidden; the tile only navigates)."""
    return {
        "type": "tile",
        "entity": entity,
        "hide_state": True,
        "name": label,
        "icon": "mdi:cog-outline",
        "vertical": False,
        "tap_action": {"action": "navigate", "navigation_path": path},
        "icon_tap_action": {"action": "navigate", "navigation_path": path},
        **span(columns),
    }


def history(title, entities, hours=24, columns=None):
    card = {"type": "history-graph", "title": title, "hours_to_show": hours, "entities": entities}
    if columns:
        card.update(span(columns))
    return card


# ------------------------------------------------------------------ energy
def package_ids():
    """Entity IDs created by home_energy_package.yaml (object ids fixed by their names)."""
    return {
        "solar_kw": "sensor.home_solar_power_kw",
        "house_kw": "sensor.home_house_power_kw",
        "import_kw": "sensor.home_grid_import_kw",
        "export_kw": "sensor.home_grid_export_kw",
        "grid_state": "sensor.home_grid_state",
        "import_meter": "sensor.home_grid_import_meter",
        "export_meter": "sensor.home_grid_export_meter",
        "consumption_meter": "sensor.home_consumption_meter",
        "import_today": "sensor.home_grid_import_today",
        "export_today": "sensor.home_grid_export_today",
        "consumption_today": "sensor.home_consumption_today",
        "estimate_today": "sensor.home_consumption_estimate_today",
        "used_today": "sensor.home_solar_used_directly_today",
        "selfcons_today": "sensor.home_self_consumption_today",
        "status": "sensor.home_energy_status",
    }


def power_flow_card(ent, custom):
    if custom:
        ids = package_ids()
        ent.used[ids["used_today"]] = ent.used[ids["status"]] = "home_energy_package"
        source = (
            ent.energy("source_entity")
            if "source_entity" in (ent.mapping.get("energy") or {})
            else ""
        )
        return {
            "type": "custom:thermowatt-power-flow-card",
            "solar_entity": ent.energy("solar_power"),
            "house_entity": ent.energy("house_power"),
            "grid_entity": ent.energy("grid_power"),
            "grid_export_positive": bool(ent.mapping["energy"]["grid_export_positive"]),
            **({"source_entity": source} if source else {}),
            "today": {
                "solar": ent.energy("solar_today_energy"),
                "import": ent.energy("grid_import_total"),
                "export": ent.energy("grid_export_total"),
                # solar used directly: the package figure, shown only while its daily meters are complete
                "used": ids["used_today"],
                "status": ids["status"],
            },
            **(
                {"timezone": str(ent.mapping["device_energy"]["timezone"])}
                if (ent.mapping.get("device_energy") or {}).get("timezone")
                else {}
            ),
            **span(12),
        }
    ids = package_ids()
    for key in ("solar_kw", "house_kw", "grid_state", "import_kw", "export_kw"):
        ent.used[ids[key]] = "home_energy_package"
    return {
        "type": "vertical-stack",
        **span(12),
        "cards": [
            {
                "type": "horizontal-stack",
                "cards": [
                    tile(ids["solar_kw"], "Solar", "mdi:solar-power", "green"),
                    tile(ids["house_kw"], "House", "mdi:home-lightning-bolt", "blue"),
                ],
            },
            {
                "type": "horizontal-stack",
                "cards": [
                    tile(ids["grid_state"], "Grid", "mdi:transmission-tower", "orange"),
                    tile(ids["import_kw"], "Import", "mdi:transmission-tower-import", "orange"),
                    tile(ids["export_kw"], "Export", "mdi:transmission-tower-export", "green"),
                ],
            },
        ],
    }


ENERGY_STATUS_TEXT = (
    "{% set s = states('sensor.home_energy_status') %}"
    "{% if s == 'collecting_first_day' %}**Collecting daily data.** Household, direct-use and "
    "self-consumption appear once the daily meters cover a full day (after the next midnight). "
    "Solar, import and export are shown from existing statistics.{% elif s == 'sources_unavailable' %}"
    "**Energy readings unavailable.** Check the inverter integration; figures are withheld, not zero."
    "{% elif s == 'inconsistent' %}**Daily counters disagree** (export exceeds generation); figures "
    "are withheld until they agree.{% elif s == 'battery_unconfirmed' %}**Battery not confirmed.** "
    "Set `battery_present: false` in the mapping if there is no battery.{% elif s == 'ready' %}"
    "{% else %}**Energy status unknown.**{% endif %}"
)


def statistic_tile(ent, key, name, columns):
    return {
        "type": "statistic",
        "entity": ent.energy(key),
        "name": name,
        "stat_type": "change",
        "period": {"calendar": {"period": "day"}},
        **span(columns),
    }


def energy_panel(ent, columns=6):
    """Compact 'today' figures: existing statistics where reliable, package figures when valid."""
    ids = package_ids()
    for value in ids.values():
        ent.used[value] = "home_energy_package"
    ready = [{"condition": "state", "entity": ids["status"], "state": "ready"}]
    not_ready = [{"condition": "state", "entity": ids["status"], "state_not": "ready"}]
    solar_today = ent.energy("solar_today_energy")
    return [
        tile(solar_today, "Solar today", "mdi:solar-power-variant", "green", columns=columns),
        statistic_tile(ent, "grid_import_total", "Grid import today", columns),
        statistic_tile(ent, "grid_export_total", "Grid export today", columns),
        conditional(
            ready,
            tile(ids["consumption_today"], "Household today", "mdi:home-lightning-bolt", "blue"),
            columns,
        ),
        conditional(
            ready,
            tile(ids["used_today"], "Solar used directly", "mdi:home-battery", "green"),
            columns,
        ),
        conditional(
            ready,
            tile(ids["selfcons_today"], "Self-consumption", "mdi:percent-circle", "green"),
            columns,
        ),
        conditional(not_ready, note(ENERGY_STATUS_TEXT), 12),
    ]


def partial_meters(ent, columns=12):
    ids = package_ids()
    rows = []
    for key, label in (
        ("import_meter", "Grid import since the meter started"),
        ("export_meter", "Grid export since the meter started"),
        ("consumption_meter", "Household, integrated from power (estimate)"),
    ):
        ent.used[ids[key]] = "home_energy_package"
        rows.append(sensor_row(ids[key], label))
    return {
        "type": "entities",
        "title": "Daily meters (partial on the day installed)",
        "show_header_toggle": False,
        "entities": rows,
        **span(columns),
    }


# ------------------------------------------------------------------ hot water
HOT_WATER_TEMPLATE = """\
{% macro nice(v) -%}{{ v | replace('_', ' ') | capitalize }}{%- endmacro %}
{% macro hhmm(v) -%}{% set d = as_datetime(v, none) %}{{ as_local(d).strftime('%H:%M') if d is not none else '—' }}{%- endmacro %}
{% set bad = @@BAD@@ %}
{% set t = states('@@TEMP@@') %}
{% set age = states('@@AGE@@') %}
{% set mode_r = states('@@MODE_R@@') %}
{% set tgt_r = states('@@TGT_R@@') %}
{% set tgt_d = states('@@TGT_D@@') %}
{% set ctrl = states('@@CTRL@@') %}
{% set tariff = states('@@TARIFF@@') %}
{% set boost = states('@@BOOST@@') %}
{% set nxt = states('@@NEXT@@') %}
{% set poll = states('@@POLL@@') %}
{% set last = states('@@LAST@@') %}
{% set ends = states('@@ENDS@@') %}
{% set ctrl_names = {'automatic': 'Automatic', 'guest': 'Override', 'holiday': 'Holiday', 'disabled': 'Off'} %}
{% set tariff_names = {'off_peak': 'Off-peak', 'peak': 'Peak', 'shoulder': 'Shoulder'} %}
# {{ (t | float(0) | round(1) ~ ' °C') if t not in bad else '—' }}
Water temperature · {{ ('updated ' ~ (age | int(0)) ~ ' min ago') if is_number(age) else 'age unknown' }} · last poll {{ hhmm(last) if last not in bad else '—' }}

**Heater** {{ nice(mode_r) if mode_r not in bad else '—' }} · confirmed target {{ (tgt_r | float(0) | round(0) | int ~ ' °C') if tgt_r not in bad else '—' }}{% if tgt_d not in bad and tgt_r not in bad and (tgt_d | float(0) | round(0)) != (tgt_r | float(0) | round(0)) %} · requested {{ tgt_d | float(0) | round(0) | int }} °C{% endif %}
**Control** {{ ctrl_names.get(ctrl, nice(ctrl)) if ctrl not in bad else '—' }} · **Tariff** {{ tariff_names.get(tariff, nice(tariff)) if tariff not in bad else '—' }} · **Solar boost** {{ ({'guest': 'Paused for the override', 'holiday': 'Paused for the holiday'}[ctrl] if ctrl in ['guest', 'holiday'] and boost != 'STOPPING' else nice(boost)) if boost not in bad else '—' }}
**Next** {{ nice(nxt) if nxt not in bad else '—' }} · next poll {{ hhmm(poll) if poll not in bad else '—' }}{% if ctrl == 'guest' and ends not in bad %}
**Override ends** {{ hhmm(ends) }}{% endif %}
"""


def hot_water_summary(ent, columns=12):
    last_poll = integration_config.DEFAULT_SOURCES["last_poll"]
    ent.used[last_poll] = "thermann_bridge"
    text = (
        HOT_WATER_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@TEMP@@", ent.thermowatt("sensor", "Bottom temperature"))
        .replace("@@AGE@@", ent.thermowatt("sensor", "Status age"))
        .replace("@@MODE_R@@", ent.thermowatt("sensor", "Thermann mode"))
        .replace("@@TGT_R@@", ent.thermowatt("sensor", "Thermann target"))
        .replace("@@TGT_D@@", ent.thermowatt("sensor", "Desired thermostat temperature"))
        .replace("@@CTRL@@", ent.thermowatt("sensor", "Hot water operating mode"))
        .replace("@@TARIFF@@", ent.thermowatt("sensor", "Current tariff"))
        .replace("@@BOOST@@", ent.thermowatt("sensor", "Solar boost status"))
        .replace("@@NEXT@@", ent.thermowatt("sensor", "Next intended action"))
        .replace("@@POLL@@", ent.thermowatt("sensor", "Next cloud poll"))
        .replace("@@LAST@@", last_poll)
        .replace("@@ENDS@@", ent.thermowatt("sensor", "12hr Override ends"))
    )
    return note(text, columns)


def override_toggle(ent, columns=12):
    mode = ent.thermowatt("sensor", "Hot water operating mode")
    start = ent.thermowatt("button", "12hr Override 62°C")
    cancel = ent.thermowatt("button", "Cancel 12hr Override")
    on_card = tile(
        mode,
        "Hot water override: ON",
        "mdi:water-boiler",
        "blue",
        tap=press(cancel, "Cancel the active override? Normal automatic control resumes."),
        hide_state=True,
    )
    off_card = tile(
        mode,
        "12-hour 62 °C override: OFF",
        "mdi:water-boiler-off",
        "grey",
        tap=press(
            start,
            "Start the 12-hour 62 °C override? It may heat during peak hours, releases Hold and replaces a running override; controller safeguards still apply.",
        ),
        hide_state=True,
    )
    unknown = tile(
        mode,
        "12-hour 62 °C override: status unknown",
        "mdi:water-boiler-alert",
        "grey",
        hide_state=True,
    )
    return [
        conditional(when(mode, "guest"), on_card, columns),
        conditional(
            when(mode, not_states=("guest", "unavailable", "unknown", "holiday", "disabled")),
            off_card,
            columns,
        ),
        conditional([any_state(mode, ("unavailable", "unknown"))], unknown, columns),
        conditional(
            [any_state(mode, ("holiday", "disabled"))],
            tile(
                mode,
                "12-hour 62 °C override: not available now",
                "mdi:water-boiler-off",
                "grey",
                hide_state=True,
            ),
            columns,
        ),
    ]


def automatic_toggle(ent, columns=12):
    """Automatic heater control: the integration's own master switch (it refuses ON until commissioned)."""
    auto = ent.thermowatt("switch", "Automatic heater control")
    return [
        conditional(
            when(auto, "on"),
            tile(
                auto,
                "Automatic heater control: ON",
                "mdi:robot",
                "blue",
                tap=call(
                    "switch.turn_off",
                    auto,
                    "Turn automatic heater control OFF? Thermowatt stops sending commands to the "
                    "heater (the heater keeps its current mode) until you turn it on again.",
                ),
                hide_state=True,
            ),
            columns,
        ),
        conditional(
            when(auto, "off"),
            tile(
                auto,
                "Automatic heater control: OFF",
                "mdi:robot-off",
                "grey",
                tap=call(
                    "switch.turn_on",
                    auto,
                    "Turn automatic heater control ON? Thermowatt will start managing the heater. "
                    "It refuses to start until commissioning is complete.",
                ),
                hide_state=True,
            ),
            columns,
        ),
        conditional(
            [any_state(auto, ("unavailable", "unknown"))],
            tile(
                auto,
                "Automatic heater control: status unknown",
                "mdi:robot-confused",
                "grey",
                hide_state=True,
            ),
            columns,
        ),
    ]


def solar_boost_toggle(ent, columns=12):
    """Optional solar boost on/off. The integration locks this setting while automatic control is on,
    so then the tile is inert and says why; it is never a way to force the heater on or off."""
    auto = ent.thermowatt("switch", "Automatic heater control")
    boost = ent.thermowatt("switch", "Enable optional solar boost")
    locked = "locked: automatic control is on"
    cards = []
    for boost_state, label in (("on", "enabled"), ("off", "disabled")):
        cards.append(
            conditional(
                [*when(auto, "on"), *when(boost, boost_state)],
                tile(
                    boost,
                    f"Optional solar boost: {label} ({locked})",
                    "mdi:solar-power-variant"
                    if boost_state == "on"
                    else "mdi:solar-power-variant-outline",
                    "grey",
                    tap={"action": "none"},
                    hide_state=True,
                ),
                columns,
            )
        )
    cards.append(
        conditional(
            [*when(auto, "off"), *when(boost, "on")],
            tile(
                boost,
                "Optional solar boost: enabled",
                "mdi:solar-power-variant",
                "orange",
                tap=call(
                    "switch.turn_off",
                    boost,
                    "Disable optional solar boost? This only stops extra solar storage; it does not "
                    "turn the heater on or off.",
                ),
                hide_state=True,
            ),
            columns,
        )
    )
    cards.append(
        conditional(
            [*when(auto, "off"), *when(boost, "off")],
            tile(
                boost,
                "Optional solar boost: disabled",
                "mdi:solar-power-variant-outline",
                "grey",
                tap=call(
                    "switch.turn_on",
                    boost,
                    "Enable optional solar boost? It does not start boosting by itself: automatic "
                    "control and every safety check still apply.",
                ),
                hide_state=True,
            ),
            columns,
        )
    )
    cards.append(
        conditional(
            [
                {
                    "condition": "or",
                    "conditions": [
                        {"condition": "state", "entity": e, "state": st}
                        for e in (auto, boost)
                        for st in ("unavailable", "unknown")
                    ],
                }
            ],
            tile(
                boost,
                "Optional solar boost: status unknown",
                "mdi:solar-power-variant-outline",
                "grey",
                hide_state=True,
            ),
            columns,
        )
    )
    return cards


def holiday_tiles(ent, columns=12):
    """Holiday on the page without the custom card: the controller's own two dates and cancel button."""
    start = ent.thermowatt("date", "Holiday departure date")
    back = ent.thermowatt("date", "Holiday return date")
    cancel = ent.thermowatt("button", "Cancel holiday mode")
    return [
        {**tile(start, "Holiday: leave on", "mdi:airplane-takeoff"), **span(columns)},
        {**tile(back, "Holiday: return on", "mdi:airplane-landing"), **span(columns)},
        conditional(
            when(back, not_states=("unknown", "unavailable")),
            tile(
                back,
                "Cancel the holiday",
                "mdi:airplane-off",
                "amber",
                tap=press(cancel, "Cancel the holiday? Normal heating carries on or starts again."),
                hide_state=True,
            ),
            columns,
        ),
    ]


def hot_water_controls(ent, columns=12):
    """Everyday hot-water controls, all through existing Thermowatt entities (no new control path)."""
    return [
        heading("Everyday controls", "mdi:tune-variant", "subtitle"),
        *automatic_toggle(ent, columns),
        *solar_boost_toggle(ent, columns),
        *override_toggle(ent, columns),
        *holiday_tiles(ent, columns),
    ]


CONTROLLABLE = (
    "observing",
    "parked",
    "baseline_45",
    "normal_storage_62",
    "storage_70",
    "change_requested",
    "confirming",
)


def hold_toggle(ent, columns=12):
    """One state-aware control for holding / resuming automatic heating."""
    state = ent.thermowatt("sensor", "Automatic control state")
    hold = ent.thermowatt("button", "Hold heater (owner override)")
    resume = ent.thermowatt("button", "Resume automatic control")
    held = tile(
        state,
        "Automatic heating: on hold",
        "mdi:pause-circle",
        "orange",
        tap=press(resume, "Resume automatic heating? The controller re-inspects the heater first."),
        hide_state=True,
    )
    active = tile(
        state,
        "Automatic heating: active",
        "mdi:play-circle",
        "blue",
        tap=press(hold, "Hold automatic heating? Nothing is sent to the heater until you resume."),
        hide_state=True,
    )
    inert = tile(state, "Automatic heating: not available", "mdi:cancel", "grey", hide_state=True)
    return [
        conditional(when(state, "owner_override"), held, columns),
        conditional([any_state(state, CONTROLLABLE)], active, columns),
        conditional(when(state, not_states=(*CONTROLLABLE, "owner_override")), inert, columns),
    ]


# ------------------------------------------------------------------ bathrooms
def bathroom_card(ent, name, columns=6, controls_only=False, towel_controls=True):
    hum = ent.tapo("sensor", name, "Humidity")
    temp = ent.tapo("sensor", name, "Temperature")
    fan = ent.tapo("binary_sensor", name, "Fan Running")
    fan_switch = ent.tapo("switch", name, "Fan Manual Override")
    towel = ent.tapo("binary_sensor", name, "Towel Rail Heating")
    towel_switch = ent.tapo("switch", name, "Towel Rail Manual Override")
    ent.used[ent.tapo("sensor", name, "Towel Rail Status")] = "tapo_smart_controller"

    cols = 12 if controls_only else None

    def toggle(entity, switch, label, icons, question=None):
        """Four mutually exclusive states; colour follows the OBSERVED state (entity).

        manual request  -> tap cancels (also a queued request still waiting for off-peak)
        automatic       -> running without a request; tap requests a manual run
        off             -> grey, tap requests a manual run
        status unknown  -> grey and inert (never a command on an unknown state)
        """
        unknown_any = {
            "condition": "or",
            "conditions": [
                {"condition": "state", "entity": e, "state": st}
                for e in (switch, entity)
                for st in ("unavailable", "unknown")
            ],
        }
        manual, auto, off, unknown = icons
        return [
            conditional(
                when(switch, "on"),
                tile(
                    entity,
                    f"{label}: manual",
                    manual,
                    "blue",
                    content="summary",
                    tap=call("switch.turn_off", switch),
                    columns=cols,
                ),
            ),
            conditional(
                [*when(switch, "off"), {"condition": "state", "entity": entity, "state": "on"}],
                tile(
                    entity,
                    f"{label}: automatic",
                    auto,
                    "blue",
                    content="summary",
                    tap=call("switch.turn_on", switch, question),
                    columns=cols,
                ),
            ),
            conditional(
                [*when(switch, "off"), {"condition": "state", "entity": entity, "state": "off"}],
                tile(
                    entity,
                    f"{label}: off",
                    off,
                    "grey",
                    content="summary",
                    tap=call("switch.turn_on", switch, question),
                    columns=cols,
                ),
            ),
            conditional(
                [*when(switch, not_states=("on",)), unknown_any],
                tile(
                    entity,
                    f"{label}: status unknown",
                    unknown,
                    "grey",
                    content="summary",
                    columns=cols,
                ),
            ),
        ]

    if controls_only:
        return [
            *toggle(
                fan,
                fan_switch,
                "Fan",
                ("mdi:fan-clock", "mdi:fan", "mdi:fan-off", "mdi:fan-alert"),
            ),
            *toggle(
                towel,
                towel_switch,
                "Towel rail",
                ("mdi:radiator", "mdi:radiator", "mdi:radiator-off", "mdi:radiator-disabled"),
                "Request one towel-rail drying cycle? It only heats during off-peak.",
            ),
        ]

    return {
        "type": "vertical-stack",
        **span(columns),
        "cards": [
            heading(name, "mdi:shower-head", "subtitle"),
            {
                "type": "horizontal-stack",
                "cards": [
                    tile(hum, "Humidity", "mdi:water-percent", "blue"),
                    tile(temp, "Temperature", "mdi:thermometer", "orange"),
                ],
            },
            *toggle(
                fan,
                fan_switch,
                "Fan",
                ("mdi:fan-clock", "mdi:fan", "mdi:fan-off", "mdi:fan-alert"),
            ),
            *(
                toggle(
                    towel,
                    towel_switch,
                    "Towel rail",
                    ("mdi:radiator", "mdi:radiator", "mdi:radiator-off", "mdi:radiator-disabled"),
                    "Request one towel-rail drying cycle? It only heats during off-peak.",
                )
                if towel_controls
                else [  # Home: the towel rail is status only (no manual request from the main screen)
                    tile(
                        towel,
                        "Towel rail",
                        "mdi:radiator",
                        "orange",
                        content="summary",
                        tap={"action": "none"},
                    )
                ]
            ),
        ],
    }


def bathroom_history(ent, index, name, columns=12):
    """Humidity/temperature from the ORIGINAL sensors (older history) and the physical relays."""
    hum = ent.original(index, "humidity") or ent.tapo("sensor", name, "Humidity")
    temp = ent.original(index, "temperature") or ent.tapo("sensor", name, "Temperature")
    fan = ent.original(index, "fan") or ent.tapo("binary_sensor", name, "Fan Running")
    towel = ent.original(index, "towel") or ent.tapo("binary_sensor", name, "Towel Rail Heating")
    return [
        history(f"{name}: humidity and temperature", [hum, temp], 24, columns),
        history(f"{name}: fan and towel rail relays", [fan, towel], 24, columns),
    ]


# ------------------------------------------------------------------ doors
def door_tiles(ent, columns=6):
    garage = ent.tapo("sensor", "Garage Door Position")
    front = ent.tapo("binary_sensor", "Front Door Open")
    ent.used[ent.tapo("sensor", "Garage Door Status")] = "tapo_smart_controller"
    ent.used[ent.tapo("sensor", "Front Door Lock Status")] = "tapo_smart_controller"
    return [
        conditional(
            when(garage, "Closed"),
            tile(garage, "Garage door", "mdi:garage-variant", "grey"),
            columns,
        ),
        conditional(
            when(garage, "Not closed"),
            tile(garage, "Garage door", "mdi:garage-open-variant", "orange"),
            columns,
        ),
        conditional(
            when(garage, not_states=("Closed", "Not closed")),
            tile(garage, "Garage door", "mdi:garage-alert-variant", "grey"),
            columns,
        ),
        tile(front, "Front door", "mdi:door", "orange", content="state", columns=columns),
    ]


def door_detail(ent):
    garage = ent.tapo("sensor", "Garage Door Status")
    front = ent.tapo("sensor", "Front Door Lock Status")
    return [
        tile(garage, "Garage", "mdi:garage", None, content="summary", columns=12),
        tile(front, "Front door", "mdi:door", None, content="summary", columns=12),
    ]


# ------------------------------------------------------------------ system (plain-English status)
SYSTEM_TEMPLATE = """\
{% set bad = @@BAD@@ %}
{% macro nice(v) -%}{{ v | replace('_', ' ') | capitalize }}{%- endmacro %}
{% macro dayhm(v) -%}{% set d = as_datetime(v, none) %}{{ as_local(d).strftime('%d %b %H:%M') if d is not none else '' }}{%- endmacro %}
{% set cloud = {'ok': 'Connected', 'disabled': 'Disabled', 'auth_locked': 'Sign-in locked: check the Thermann app', 'quota_limited': 'Request limit reached', 'backoff': 'Backing off after an error', 'unavailable': 'Unavailable'} %}
{% set sup = {'observing': 'Observing: checking the heater before acting', 'parked': 'Heater confirmed off', 'baseline_45': 'Holding the 45 °C baseline', 'normal_storage_62': 'Holding 62 °C storage', 'storage_70': 'Holding the 70 °C boost', 'change_requested': 'A change is needed but is waiting for conditions', 'confirming': 'Command sent: waiting for confirmation', 'owner_override': 'Paused: Hold is on, or the heater was changed outside the controller', 'protective_pause': 'The heater has paused itself: waiting for it to resume', 'disabled': 'Automatic control is off', 'fault_locked': 'Fault: needs acknowledgement'} %}
{% set tariff = {'off_peak': 'Off-peak', 'peak': 'Peak', 'shoulder': 'Shoulder', 'unknown': 'Unknown'} %}
{% set fault = states('@@FAULT@@') %}
{% set ack_fault = state_attr('@@FAULT@@', 'last_acknowledged_fault') %}
{% set ack_at = state_attr('@@FAULT@@', 'last_acknowledged_at') %}
{% set has_fault = fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
{% set c = states('@@CLOUD@@') %}
{% set s = states('@@SUP@@') %}
{% set t = states('@@TARIFF_T@@') %}
{% set w = states('@@WARN@@') %}
**Thermowatt**
- Cloud connection: {{ cloud.get(c, nice(c)) if c not in bad else 'Unknown' }}
- Heating control problem: {% if fault in ['none', 'None', ''] %}No problems detected{% elif fault in ['unknown', 'unavailable'] %}Unknown{% else %}{{ nice(fault) }}{% endif %}
- Supervision: {% if s == 'disabled' and has_fault %}Automatic control is off (fault needs acknowledgement){% else %}{{ sup.get(s, nice(s)) if s not in bad else 'Unknown' }}{% endif %}
{% if not has_fault and ack_fault and ack_fault not in ['none', 'None', '', 'unknown', 'unavailable'] -%}
- Last acknowledged fault: {{ nice(ack_fault) }}{% if dayhm(ack_at) %} ({{ dayhm(ack_at) }}){% endif %}
{% endif %}
**Tapo Smart Controller**
- Health: {% if is_state('@@HEALTH@@', 'on') %}Problem reported{% elif is_state('@@HEALTH@@', 'off') %}No problems detected{% else %}Unknown{% endif %}{% if w not in bad %} ({{ w }} active warnings){% endif %}
- Mode: {% if is_state('@@SIM@@', 'on') %}Simulation: no devices are switched{% elif is_state('@@SIM@@', 'off') %}Live control{% else %}Unknown{% endif %}
- Tariff read by the controller: {{ tariff.get(t, nice(t)) if t not in bad else 'Unknown' }}
"""


def fault_acknowledge_tile(ent, columns=12):
    """Visible only when an active unacknowledged controller fault exists."""
    fault = ent.thermowatt("sensor", "Controller fault")
    ack = ent.thermowatt("button", "Acknowledge controller fault")
    return conditional(
        when(fault, not_states=("none", "unknown", "unavailable")),
        tile(
            fault,
            "Acknowledge controller fault",
            "mdi:alert-circle-check-outline",
            "red",
            tap=press(
                ack,
                "Acknowledge controller fault? Check the official Thermann app first. "
                "The controller will wait for a fresh heater status read before acting "
                "and never retries an uncertain command.",
            ),
            hide_state=True,
        ),
        columns,
    )


def system_summary(ent, columns=12):
    text = (
        SYSTEM_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@FAULT@@", ent.thermowatt("sensor", "Controller fault"))
        .replace("@@CLOUD@@", ent.thermowatt("sensor", "Cloud health"))
        .replace("@@SUP@@", ent.thermowatt("sensor", "Automatic control state"))
        .replace("@@TARIFF_T@@", ent.tapo("sensor", "Electricity Tariff Status"))
        .replace("@@WARN@@", ent.tapo("sensor", "Active Health Warnings"))
        .replace("@@HEALTH@@", ent.tapo("binary_sensor", "Controller Health Problem"))
        .replace("@@SIM@@", ent.tapo("binary_sensor", "Simulation Mode Active"))
    )
    return note(text, columns)


DIAGNOSTICS_TEMPLATE = """{% set bad = @@BAD@@ %}
{% macro nice(v) -%}{{ v | replace('_', ' ') | capitalize }}{%- endmacro %}
{% macro hhmm(v) -%}{% set d = as_datetime(v, none) %}{{ as_local(d).strftime('%H:%M') if d is not none else '—' }}{%- endmacro %}
{% set plan = states('@@PLAN@@') %}
{% set nxt = states('@@NEXT@@') %}
{% set start = states('@@START@@') %}
{% set boost = states('@@BOOST@@') %}
{% set ctrl = states('@@CTRL@@') %}
{% set why = state_attr('@@WHY@@', 'why') %}
{% set last = states('@@LAST@@') %}
{% set reqs = states('@@REQS@@') %}
- **Plan** {{ plan if plan not in bad else '—' }}
- **Next action** {{ nice(nxt) if nxt not in bad else '—' }}
- **Next heating start** {{ hhmm(start) if start not in bad else 'none planned' }}
- **Solar boost** {{ ({'guest': 'Paused for the override', 'holiday': 'Paused for the holiday'}[ctrl] if ctrl in ['guest', 'holiday'] and boost != 'STOPPING' else nice(boost)) if boost not in bad else '—' }}
- **Why this decision** {{ why if (why is not none and why not in bad) else '—' }}
- **Last command** {{ nice(last) if last not in bad else '—' }}
- **Cloud requests in 24 h** {{ reqs if reqs not in bad else '—' }}
"""


def diagnostics_summary(ent, columns=12):
    text = (
        DIAGNOSTICS_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@PLAN@@", ent.thermowatt("sensor", "Current heating plan"))
        .replace("@@NEXT@@", ent.thermowatt("sensor", "Next intended action"))
        .replace("@@START@@", ent.thermowatt("sensor", "Next heating start"))
        .replace("@@BOOST@@", ent.thermowatt("sensor", "Solar boost status"))
        .replace("@@CTRL@@", ent.thermowatt("sensor", "Hot water operating mode"))
        .replace("@@WHY@@", ent.thermowatt("sensor", "Decision code"))
        .replace("@@LAST@@", ent.thermowatt("sensor", "Last command result"))
        .replace("@@REQS@@", ent.thermowatt("sensor", "Cloud requests in last 24 hours"))
    )
    return note(text, columns)


# ------------------------------------------------------------------ designed (custom-card) panels
PANEL_CARD = "custom:thermowatt-panel-card"
LIGHTS_CARD = "custom:thermowatt-lights-card"


def _js(value):
    """A Jinja string literal (JSON quoting is valid Jinja)."""
    return json.dumps(value, ensure_ascii=False)


def panel_card(template=None, model=None, columns=12, **extra):
    card = {"type": PANEL_CARD, **span(columns)}
    if template:
        card["template"] = template
    if model:
        card["model"] = model
    card.update(extra)
    return card


_PANEL_MACROS = """\
{% set bad = @@BAD@@ %}
{% macro nice(v) -%}{{ v | replace('_', ' ') | capitalize }}{%- endmacro %}
{% macro hhmm(v) -%}{% set d = as_datetime(v, none) %}{{ as_local(d).strftime('%H:%M') if d is not none else '—' }}{%- endmacro %}
"""

HOT_WATER_PANEL_TEMPLATE = (
    _PANEL_MACROS
    + """\
{% set t = states('@@TEMP@@') %}
{% set age = states('@@AGE@@') %}
{% set mode_r = states('@@MODE_R@@') %}
{% set tgt_r = states('@@TGT_R@@') %}
{% set tgt_d = states('@@TGT_D@@') %}
{% set ctrl = states('@@CTRL@@') %}
{% set tariff = states('@@TARIFF@@') %}
{% set boost = states('@@BOOST@@') %}
{% set nxt = states('@@NEXT@@') %}
{% set poll = states('@@POLL@@') %}
{% set last = states('@@LAST@@') %}
{% set ends = states('@@ENDS@@') %}
{% set el_state = states('@@ELSTATE@@') %}
{% set qual = states('@@QUAL@@') %}
{% set surplus = states('@@SURPLUS@@') %}
{% set s_now = state_attr('@@SURPLUS@@', 'current_kw') %}
{% set s_low = state_attr('@@SURPLUS@@', 'lowest_kw') %}
{% set s_need = state_attr('@@SURPLUS@@', 'required_kw') %}
{% set s_held = state_attr('@@SURPLUS@@', 'qualified_minutes') %}
{% set s_for = state_attr('@@SURPLUS@@', 'needed_minutes') %}
{% set others = (state_attr('@@BREASON@@', 'blockers') or [])[1:4] %}
{% set set_c = (tgt_r | float(0) | round(0) | int) if is_number(tgt_r) else none %}
{% set b_on = states('@@BENABLED@@') %}
{% set b_why = state_attr('@@BREASON@@', 'why') %}
{% set c_why = state_attr('@@CREASON@@', 'why') %}
{% set cmds = states('@@CMDS@@') %}
{% set interval = states('@@INTERVAL@@') %}
{% set fault = states('@@FAULT@@') %}
{% set has_fault = fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
@@METER_SETS@@
{% set ctrl_names = {'automatic': 'Automatic', 'guest': 'Override', 'holiday': 'Holiday', 'disabled': 'Off'} %}
{% set tariff_names = {'off_peak': 'Off-peak', 'peak': 'Peak', 'shoulder': 'Shoulder'} %}
{% set qual_names = {'verified': 'Commissioned', 'unverified': 'Not yet commissioned', 'missing': 'No circuit meter qualified'} %}
{% set groups = [
  {'title': 'Heating element', 'rows': [
    {'label': 'Element', 'value': nice(el_state) if el_state not in bad else none, 'tone': 'info' if el_state == 'on' else 'idle'},
@@METER_ROWS@@    {'label': 'Circuit meter', 'value': qual_names.get(qual, nice(qual)) if qual not in bad else none, 'tone': 'ok' if qual == 'verified' else 'warn'},
    {'label': 'Heater thermostat', 'value': ('May restart near ' ~ (set_c - 8) ~ '\u00a0°C (about 8° below target). The heater decides when to run. Heating can occur between polls.') if (set_c is not none and mode_r | lower == 'manual') else ('Off' if mode_r | lower == 'off' else none)}
  ] + ([{'label': 'Protective pause', 'value': 'The heater has paused itself, usually because of hot surroundings. It resumes by itself', 'tone': 'warn'}] if is_state('@@PAUSE@@', 'yes') else [])},
  {'title': 'Solar boost', 'rows': [
    {'label': 'Optional boost', 'value': 'Allowed' if b_on == 'on' else ('Switched off' if b_on == 'off' else none)},
    {'label': 'Why', 'value': b_why if b_why else none}
  ] + ([{'label': 'Also waiting for', 'value': others | join(', ')}] if others else []) + [
    {'label': 'Surplus before the heater', 'value': (('%.1f' | format(s_now | float(0))) ~ ' kW (needs ' ~ ('%.1f' | format(s_need | float(0))) ~ ')') if s_now is not none and s_need is not none else ((('%.1f' | format(surplus | float(0))) ~ ' kW') if surplus not in bad else none)},
    {'label': 'Held at that level', 'value': (s_held ~ ' of ' ~ s_for ~ ' minutes') if s_held is not none and s_for is not none else none, 'tone': 'ok' if state_attr('@@SURPLUS@@', 'qualified') else 'idle'},
    {'label': 'Lowest in 10 minutes', 'value': (('%.1f' | format(s_low | float(0))) ~ ' kW') if s_low is not none else none}
  ]},
  {'title': 'Controller', 'rows': [
    {'label': 'Why the heater is in this state', 'value': c_why if c_why else none},
  ]}
] %}
{% set target = ('Confirmed target ' ~ ('%d' | format(tgt_r | float(0) | round(0)) ) ~ '\u00a0°C') if is_number(tgt_r) else none %}
{% set desired = (' · requested ' ~ ('%d' | format(tgt_d | float(0) | round(0))) ~ '\u00a0°C') if (is_number(tgt_d) and (not is_number(tgt_r) or (tgt_d | float(0) | round(0)) != (tgt_r | float(0) | round(0)))) else '' %}
{% set stats = [
  {'label': 'Native heater mode', 'value': nice(mode_r) if mode_r not in bad else none, 'detail': (target ~ desired) if target else ('Unconfirmed' ~ desired if desired else none)},
  {'label': 'Tariff', 'value': tariff_names.get(tariff, nice(tariff)) if tariff not in bad else none, 'tone': 'warn' if tariff == 'peak' else ('ok' if tariff == 'off_peak' else 'idle')},
  {'label': 'Solar boost', 'value': ({'guest': 'Paused for the override', 'holiday': 'Paused for the holiday'}[ctrl] if ctrl in ['guest', 'holiday'] and boost != 'STOPPING' else ('Selected, element off' if boost == 'ACTIVE' and el_state == 'off' else nice(boost))) if boost not in bad else none},
  {'label': 'Next', 'value': nice(nxt) if nxt not in bad else none, 'detail': ('Next poll ' ~ hhmm(poll)) if poll not in bad else none}
] %}
{% if ctrl == 'guest' and ends not in bad %}{% set left = ((as_datetime(ends, none) - now()).total_seconds() // 60) | int(0) if as_datetime(ends, none) is not none else none %}{% set stats = stats + [{'label': 'Override ends', 'value': hhmm(ends), 'tone': 'warn', 'detail': ((((left // 60) | string) ~ ' h ' ~ ((left % 60) | string) ~ ' min left') if left is not none and left > 0 else none)}] %}{% endif %}
{{ {
  'title': 'Hot water',
  'icon': 'mdi:water-boiler',
  'badge': {'text': 'Fault: needs acknowledgement', 'tone': 'bad'} if has_fault else {'text': 'HA · ' ~ ctrl_names.get(ctrl, nice(ctrl)) if ctrl not in bad else 'Status unknown', 'tone': 'warn' if ctrl == 'guest' else ('idle' if ctrl in bad else 'info')},
  'hero': {'label': 'Bottom temperature', 'value': ('%.1f' | format(t | float(0))) if is_number(t) else none, 'unit': '°C',
           'caption': (('Updated ' ~ (age | int(0)) ~ ' min ago') if is_number(age) else 'Age unknown') ~ ' · last poll ' ~ (hhmm(last) if last not in bad else '—')},
  'stats': stats,
  'groups': groups,
  'columns': 2
} | tojson }}
"""
)


def hot_water_panel(ent, columns=12, **options):
    last_poll = integration_config.DEFAULT_SOURCES["last_poll"]
    ent.used[last_poll] = "thermann_bridge"
    template = (
        HOT_WATER_PANEL_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@TEMP@@", ent.thermowatt("sensor", "Bottom temperature"))
        .replace("@@AGE@@", ent.thermowatt("sensor", "Status age"))
        .replace("@@MODE_R@@", ent.thermowatt("sensor", "Thermann mode"))
        .replace("@@TGT_R@@", ent.thermowatt("sensor", "Thermann target"))
        .replace("@@TGT_D@@", ent.thermowatt("sensor", "Desired thermostat temperature"))
        .replace("@@CTRL@@", ent.thermowatt("sensor", "Hot water operating mode"))
        .replace("@@TARIFF@@", ent.thermowatt("sensor", "Current tariff"))
        .replace("@@BOOST@@", ent.thermowatt("sensor", "Solar boost status"))
        .replace("@@NEXT@@", ent.thermowatt("sensor", "Next intended action"))
        .replace("@@POLL@@", ent.thermowatt("sensor", "Next cloud poll"))
        .replace("@@LAST@@", last_poll)
        .replace("@@ENDS@@", ent.thermowatt("sensor", "12hr Override ends"))
        .replace("@@ELSTATE@@", ent.thermowatt("sensor", "Hot water measured element state"))
        .replace("@@QUAL@@", ent.thermowatt("sensor", "Hot water meter quality"))
        .replace("@@SURPLUS@@", ent.thermowatt("sensor", "Measured surplus excluding element"))
        .replace("@@PAUSE@@", ent.thermowatt("sensor", "Heater protective pause"))
        .replace("@@BENABLED@@", ent.thermowatt("switch", "Enable optional solar boost"))
        .replace("@@BREASON@@", ent.thermowatt("sensor", "Solar boost reason"))
        .replace("@@CREASON@@", ent.thermowatt("sensor", "Automatic control reason"))
        .replace("@@CMDS@@", ent.thermowatt("sensor", "Commands in last 24 hours"))
        .replace("@@INTERVAL@@", ent.thermowatt("sensor", "Cloud poll interval"))
        .replace("@@FAULT@@", ent.thermowatt("sensor", "Controller fault"))
    )
    meter = hot_water_meter_entities(ent)
    sets, rows = "", ""
    if meter.get("element_power"):
        sets += (
            "{% set el = states['" + meter["element_power"] + "'] %}\n"
            "{% set el_age = (as_timestamp(now()) - as_timestamp(el.last_reported | default(el.last_updated), default=0)) if el else none %}\n"
            "{% set el_unit = el.attributes.get('unit_of_measurement', '') | lower if el else '' %}\n"
            "{% set el_w = (el.state | float) * (1000 if el_unit == 'kw' else 1) "
            "if el and el_age <= 900 and el_unit in ['w', 'kw'] and is_number(el.state) else none %}\n"
        )
        rows += (
            "    {'label': 'Circuit meter reading', 'value': (('%d' | format(el_w | round(0))) ~ ' W')"
            " if el_w is not none else none},\n"
        )
    if meter.get("energy_today"):
        sets += (
            "{% set daily_meter = states['" + meter["energy_today"] + "'] %}\n"
            "{% set day_report = daily_meter.last_reported | default(daily_meter.last_updated) if daily_meter else none %}\n"
            "{% set el_kwh = daily_meter.state | float if daily_meter and is_number(daily_meter.state) "
            "and daily_meter.state | float >= 0 and day_report and as_local(day_report).date() == now().date() "
            "and daily_meter.attributes.get('unit_of_measurement', '') | lower == 'kwh' else none %}\n"
        )
        rows += (
            "    {'label': 'Energy today', 'value': (('%.2f' | format(el_kwh)) ~ ' kWh')"
            " if el_kwh is not none else none},\n"
        )
    template = template.replace("@@METER_SETS@@\n", sets).replace("@@METER_ROWS@@", rows)
    return panel_card(template, columns=columns, **options)


DIAGNOSTICS_PANEL_TEMPLATE = (
    _PANEL_MACROS
    + """\
{% set plan = states('@@PLAN@@') %}
{% set nxt = states('@@NEXT@@') %}
{% set start = states('@@START@@') %}
{% set boost = states('@@BOOST@@') %}
{% set ctrl = states('@@CTRL@@') %}
{% set why = state_attr('@@WHY@@', 'why') %}
{% set last = states('@@LAST@@') %}
{% set reqs = states('@@REQS@@') %}
{{ {
  'title': 'Heating plan',
  'icon': 'mdi:text-box-search-outline',
  'rows': [
    {'label': 'Plan', 'value': plan if plan not in bad else none},
    {'label': 'Next action', 'value': nice(nxt) if nxt not in bad else none},
    {'label': 'Next heating start', 'value': hhmm(start) if start not in bad else 'none planned'},
    {'label': 'Solar boost', 'value': ({'guest': 'Paused for the override', 'holiday': 'Paused for the holiday'}[ctrl] if ctrl in ['guest', 'holiday'] and boost != 'STOPPING' else nice(boost)) if boost not in bad else none},
    {'label': 'Why this decision', 'value': why if why else none}
  ]
} | tojson }}
"""
)


def diagnostics_panel(ent, columns=12):
    template = (
        DIAGNOSTICS_PANEL_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@PLAN@@", ent.thermowatt("sensor", "Current heating plan"))
        .replace("@@NEXT@@", ent.thermowatt("sensor", "Next intended action"))
        .replace("@@START@@", ent.thermowatt("sensor", "Next heating start"))
        .replace("@@BOOST@@", ent.thermowatt("sensor", "Solar boost status"))
        .replace("@@CTRL@@", ent.thermowatt("sensor", "Hot water operating mode"))
        .replace("@@WHY@@", ent.thermowatt("sensor", "Decision code"))
        .replace("@@LAST@@", ent.thermowatt("sensor", "Last command result"))
        .replace("@@REQS@@", ent.thermowatt("sensor", "Cloud requests in last 24 hours"))
    )
    return panel_card(template, columns=columns)


HOT_WATER_POLL_TEMPLATE = (
    _PANEL_MACROS
    + """\
{% macro dur(v) -%}{% set n = v | int(0) %}{% if n >= 120 and n % 60 == 0 %}{{ n // 60 }} min{% elif n >= 60 %}{{ n // 60 }} min {{ n % 60 }} s{% else %}{{ n }} s{% endif %}{%- endmacro %}
{% set age = states('@@AGE@@') %}
{% set last = states('@@LAST@@') %}
{% set poll = states('@@POLL@@') %}
{% set interval = states('@@INTERVAL@@') %}
{% set reqs = states('@@REQS@@') %}
{% set cmds = states('@@CMDS@@') %}
{% set r_max = state_attr('@@REQS@@', 'budget') %}
{% set c_max = state_attr('@@CMDS@@', 'allowance') %}
{% set c_left = state_attr('@@CMDS@@', 'left_for_solar') %}
{% set c_next = state_attr('@@CMDS@@', 'next_returns_at') %}
{% set starts = states('@@STARTS@@') %}
{% set bursts = states('@@BURSTS@@') %}
{% set seen_h = state_attr('@@STARTS@@', 'observed_hours') %}
{% set codes = states('@@CODES@@') %}
{% set cycle = states('@@CYCLE@@') %}
{% set settled = states('@@SETTLED@@') %}
{% set remote = states('@@REMOTE@@') %}
{% set amb = states('@@AMBIENT@@') %}
{% set wifi = states('@@WIFI@@') %}
{% set fw = states('@@FIRMWARE@@') %}
{% set unknown = 'Not reported' %}
{% set reports = [
  {'title': 'Element activity in 24 h', 'collapsed': true, 'rows': [
    {'label': 'Starts', 'value': starts if starts not in bad else none},
    {'label': 'Shorter than 2 minutes', 'value': bursts if bursts not in bad else none},
    {'label': 'Hours measured', 'value': seen_h if seen_h is not none else none}
  ]},
  {'title': 'Reported by the heater', 'collapsed': true, 'rows': [
    {'label': 'Error codes', 'value': ('None' if codes == 'none' else codes ~ ' (check the Thermann app)') if codes not in ['unknown', 'unavailable', ''] else unknown, 'tone': 'idle' if codes in ['none', 'unknown', 'unavailable', ''] else 'warn'},
    {'label': 'Antibacterial cycle', 'value': {'yes': 'Running (inferred)', 'no': 'Not running'}.get(cycle, unknown)},
    {'label': 'Temperature reading', 'value': {'yes': 'Unsettled (experimental)', 'no': 'Settled'}.get(settled, unknown)},
    {'label': 'Remote control', 'value': {'yes': 'Allowed', 'no': 'Not allowed: check the knob on the heater'}.get(remote, unknown)},
    {'label': 'Air around the heater', 'value': (('%d' | format(amb | float(0) | round(0))) ~ ' °C') if amb not in bad else unknown},
    {'label': 'Wi-Fi signal', 'value': (('%d' | format(wifi | float(0) | round(0))) ~ ' dBm') if wifi not in bad else unknown},
    {'label': 'Firmware', 'value': fw if fw not in bad else unknown}
  ]}
] %}
{% set result = states('@@RESULT@@') %}
{% set cloud = states('@@CLOUD@@') %}
{% set fault = states('@@FAULT@@') %}
{% set ack_fault = state_attr('@@FAULT@@', 'last_acknowledged_fault') %}
{% set ack_at = state_attr('@@FAULT@@', 'last_acknowledged_at') %}
{% set has_fault = fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
{% set cloud_names = {'ok': 'Connected', 'disabled': 'Disabled', 'auth_locked': 'Sign-in locked', 'quota_limited': 'Request limit reached', 'backoff': 'Backing off after an error', 'unavailable': 'Unavailable'} %}
{% set age_min = (age | int(0)) if is_number(age) else none %}
{% set old = ack_fault and ack_fault not in ['none', 'None', '', 'unknown', 'unavailable'] and not has_fault %}
{{ {
  'title': 'Polling and cloud',
  'icon': 'mdi:cloud-sync-outline',
  'rows': [
    {'label': 'Heater status age', 'value': (age_min ~ ' min') if age_min is not none else none, 'tone': ('warn' if age_min > 45 else 'ok') if age_min is not none else 'idle'},
    {'label': 'Last successful poll', 'value': hhmm(last) if last not in bad else none},
    {'label': 'Next poll', 'value': hhmm(poll) if poll not in bad else none},
    {'label': 'Poll interval', 'value': dur(interval) if interval not in bad else none},
    {'label': 'Cloud requests in 24 h', 'value': (reqs ~ ((' of ' ~ r_max) if r_max is not none else '')) if reqs not in bad else none},
    {'label': 'Commands in 24 h', 'value': (cmds ~ ((' of ' ~ c_max) if c_max is not none else '')) if cmds not in bad else none},
    {'label': 'Commands left for solar', 'value': (c_left ~ ((' · next returns ' ~ hhmm(c_next)) if c_next else '')) if c_left is not none else none, 'tone': 'warn' if c_left == 0 else 'idle'},
    {'label': 'Last command', 'value': nice(result) if result not in bad else none},
    {'label': 'Cloud connection', 'value': cloud_names.get(cloud, nice(cloud)) if cloud not in bad else none, 'tone': 'ok' if cloud == 'ok' else ('idle' if cloud in bad else 'warn')},
    {'label': 'Heating control problem', 'value': 'None' if fault in ['none', 'None', ''] else ('Unknown' if fault in ['unknown', 'unavailable'] else nice(fault)), 'tone': 'ok' if fault in ['none', 'None', ''] else ('idle' if fault in ['unknown', 'unavailable'] else 'bad')}
  ],
  'groups': ([{'title': 'Previous acknowledged fault', 'collapsed': true, 'rows': [{'label': nice(ack_fault), 'value': as_local(as_datetime(ack_at, none)).strftime('%d %b %H:%M') if as_datetime(ack_at, none) is not none else none, 'tone': 'idle'}]}] if old else []) + reports
} | tojson }}
"""
)


def hot_water_diagnostics_panel(ent, columns=12):
    last_poll = integration_config.DEFAULT_SOURCES["last_poll"]
    ent.used[last_poll] = "thermann_bridge"
    template = (
        HOT_WATER_POLL_TEMPLATE.replace("@@BAD@@", BAD)
        .replace("@@AGE@@", ent.thermowatt("sensor", "Status age"))
        .replace("@@LAST@@", last_poll)
        .replace("@@POLL@@", ent.thermowatt("sensor", "Next cloud poll"))
        .replace("@@INTERVAL@@", ent.thermowatt("sensor", "Cloud poll interval"))
        .replace("@@REQS@@", ent.thermowatt("sensor", "Cloud requests in last 24 hours"))
        .replace("@@CMDS@@", ent.thermowatt("sensor", "Commands in last 24 hours"))
        .replace("@@STARTS@@", ent.thermowatt("sensor", "Element starts in last 24 hours"))
        .replace("@@BURSTS@@", ent.thermowatt("sensor", "Short heating bursts in last 24 hours"))
        .replace("@@CODES@@", ent.thermowatt("sensor", "Heater error codes"))
        .replace("@@CYCLE@@", ent.thermowatt("sensor", "Heater antibacterial cycle"))
        .replace("@@SETTLED@@", ent.thermowatt("sensor", "Heater temperature unsettled"))
        .replace("@@REMOTE@@", ent.thermowatt("sensor", "Heater remote control"))
        .replace("@@AMBIENT@@", ent.thermowatt("sensor", "Heater ambient temperature"))
        .replace("@@WIFI@@", ent.thermowatt("sensor", "Heater WiFi signal"))
        .replace("@@FIRMWARE@@", ent.thermowatt("sensor", "Heater firmware"))
        .replace("@@RESULT@@", ent.thermowatt("sensor", "Last command result"))
        .replace("@@CLOUD@@", ent.thermowatt("sensor", "Cloud health"))
        .replace("@@FAULT@@", ent.thermowatt("sensor", "Controller fault"))
    )
    return panel_card(template, columns=columns)


def hot_water_plan_panel(ent, columns=12):
    return diagnostics_panel(ent, columns)


SYSTEM_PANEL_TEMPLATE = (
    _PANEL_MACROS
    + """\
{% macro dayhm(v) -%}{% set d = as_datetime(v, none) %}{{ as_local(d).strftime('%d %b %H:%M') if d is not none else '' }}{%- endmacro %}
{% set cloud = {'ok': 'Connected', 'disabled': 'Disabled', 'auth_locked': 'Sign-in locked: check the Thermann app', 'quota_limited': 'Request limit reached', 'backoff': 'Backing off after an error', 'unavailable': 'Unavailable'} %}
{% set sup = {'observing': 'Observing: checking the heater before acting', 'parked': 'Heater confirmed off', 'baseline_45': 'Holding the 45 °C baseline', 'normal_storage_62': 'Holding 62 °C storage', 'storage_70': 'Holding the 70 °C boost', 'change_requested': 'A change is needed but is waiting for conditions', 'confirming': 'Command sent: waiting for confirmation', 'owner_override': 'Paused: Hold is on, or the heater was changed outside the controller', 'protective_pause': 'The heater has paused itself: waiting for it to resume', 'disabled': 'Automatic control is off', 'fault_locked': 'Fault: needs acknowledgement'} %}
{% set tariff = {'off_peak': 'Off-peak', 'peak': 'Peak', 'shoulder': 'Shoulder', 'unknown': 'Unknown'} %}
{% set fault = states('@@FAULT@@') %}
{% set ack_fault = state_attr('@@FAULT@@', 'last_acknowledged_fault') %}
{% set ack_at = state_attr('@@FAULT@@', 'last_acknowledged_at') %}
{% set has_fault = fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
{% set c = states('@@CLOUD@@') %}
{% set s = states('@@SUP@@') %}
{% set t = states('@@TARIFF_T@@') %}
{% set w = states('@@WARN@@') %}
{% set good_sup = ['observing', 'parked', 'baseline_45', 'normal_storage_62', 'storage_70'] %}
{% set wait_sup = ['change_requested', 'confirming', 'owner_override', 'protective_pause', 'disabled'] %}
{% set tw_rows = [
  {'label': 'Cloud connection', 'value': cloud.get(c, nice(c)) if c not in bad else 'Unknown',
   'tone': 'ok' if c == 'ok' else ('warn' if c in ['disabled', 'quota_limited', 'backoff'] else ('bad' if c in ['auth_locked', 'unavailable'] else 'idle'))},
  {'label': 'Heating control problem', 'value': 'No problems detected' if fault in ['none', 'None', ''] else ('Unknown' if fault in ['unknown', 'unavailable'] else nice(fault)),
   'tone': 'ok' if fault in ['none', 'None', ''] else ('idle' if fault in ['unknown', 'unavailable'] else 'bad')},
  {'label': 'Supervision',
   'value': 'Automatic control is off (fault needs acknowledgement)' if (s == 'disabled' and has_fault) else (sup.get(s, nice(s)) if s not in bad else 'Unknown'),
   'tone': 'bad' if (s == 'fault_locked' or (s == 'disabled' and has_fault)) else ('ok' if s in good_sup else ('warn' if s in wait_sup else 'idle'))}
] %}
{% set tw_groups = [{'title': 'Thermowatt', 'rows': tw_rows}] %}
{% if not has_fault and ack_fault and ack_fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
  {% set ack_time = dayhm(ack_at) %}
  {% set tw_groups = tw_groups + [{'title': 'Previous acknowledged fault', 'collapsed': true, 'rows': [{'label': nice(ack_fault), 'value': ack_time or none, 'tone': 'idle'}]}] %}
{% endif %}
@@EXTRA@@
{{ {
  'title': 'System status',
  'icon': 'mdi:stethoscope',
  'attention': attention.list,
  'groups': attention_groups + tw_groups + [
    {'title': 'Tapo Smart Controller', 'rows': [
      {'label': 'Health', 'value': ('Problem reported' if is_state('@@HEALTH@@', 'on') else ('No problems detected' if is_state('@@HEALTH@@', 'off') else 'Unknown')) ~ ((' (' ~ w ~ ' active warnings)') if w not in bad else ''),
       'tone': 'bad' if is_state('@@HEALTH@@', 'on') else ('ok' if is_state('@@HEALTH@@', 'off') else 'idle')},
      {'label': 'Mode', 'value': 'Simulation: no devices are switched' if is_state('@@SIM@@', 'on') else ('Live control' if is_state('@@SIM@@', 'off') else 'Unknown'),
       'tone': 'warn' if is_state('@@SIM@@', 'on') else ('ok' if is_state('@@SIM@@', 'off') else 'idle')},
      {'label': 'Tariff read by the controller', 'value': tariff.get(t, nice(t)) if t not in bad else 'Unknown'}
    ]}
  ] + health_groups
} | tojson }}
"""
)


SYSTEM_HEALTH_ENERGY = """\
{% set src = states('@@SRC@@') %}
{% set src_reason = state_attr('@@SRC@@', 'reason') %}
{% set inv_ok = state_attr('@@SRC@@', 'inverter_valid') %}
{% set hk_ok = state_attr('@@SRC@@', 'hk1000_valid') %}
{% set conflict = (src == 'inverter' and inv_ok == false) or (src == 'hk1000' and hk_ok == false) %}
{% set hold_s = state_attr('@@SRC@@', 'recovery_hold_remaining_s') | float(0) %}
{% set night = is_state('sun.sun', 'below_horizon') %}
{% set age = states('@@AGE@@') | float(none) %}
{% set health_groups = health_groups + [{'title': 'Energy measurement', 'rows': [
  {'label': 'Whole-house measurement',
   'value': 'Check selected meter' if conflict else 'GoodWe inverter (preferred source)' if src == 'inverter' else ('HK1000 in use: a healthy fallback, measurements are valid' if src == 'hk1000' else ('No valid measurement: both sources are unavailable' if src == 'no_data' else 'Unknown')),
   'tone': 'warn' if conflict else 'ok' if src == 'inverter' else ('info' if src == 'hk1000' else ('bad' if src == 'no_data' else 'idle'))},
  {'label': 'GoodWe inverter',
   'value': ('Recovering: holding fallback (' ~ ((hold_s / 60) | round(0, 'ceil') | int) ~ ' min left)' if hold_s > 0 else 'Recovering: waiting for three good reports') if src_reason == 'primary_recovering' else ('Reporting' if inv_ok == true else ('Standby overnight (expected)' if night else 'Not reporting valid data')),
   'tone': 'info' if src_reason == 'primary_recovering' else ('ok' if inv_ok == true else ('idle' if night else 'warn'))},
  {'label': 'HK1000 meter',
   'value': 'Reporting' if hk_ok == true else 'Not reporting valid data',
   'tone': 'ok' if hk_ok == true else 'warn'},
  {'label': 'Measurement age',
   'value': ((age | round(0) | int) ~ ' s') if age is not none else 'Unknown',
   'tone': 'ok' if (age is not none and age <= 120) else ('warn' if age is not none else 'idle')}
]}] %}
{% if src in ['inverter', 'hk1000'] and conflict %}{% set attention.list = attention.list + [{'path': 'energy', 'text': 'Selected energy source reports invalid data', 'tone': 'warn'}] %}{% endif %}
{% if src == 'no_data' %}{% set attention.list = attention.list + [{'path': 'energy', 'text': 'No whole-house energy measurement', 'tone': 'bad'}] %}{% elif src in bad %}{% set attention.list = attention.list + [{'path': 'energy', 'text': 'Energy measurement status unknown', 'tone': 'warn'}] %}{% elif age is not none and age > 900 %}{% set attention.list = attention.list + [{'path': 'energy', 'text': 'Energy measurement is stale', 'tone': 'warn'}] %}{% endif %}
"""

SYSTEM_HEALTH_SHELLY_ROW = """\
{% set sx = states['@@E@@'] %}
{% set sage = ((as_timestamp(now()) - as_timestamp(sx.last_reported)) if sx is not none else none) %}
{% set sgone = sx is none or sx.state in bad %}
{% set shelly_rows = shelly_rows + [{'label': '@@NAME@@',
   'value': 'Unavailable' if sgone else ('Reporting' if sage <= 180 else 'No report for ' ~ ((sage / 60) | round(0) | int) ~ ' min'),
   'tone': 'bad' if sgone else ('ok' if sage <= 180 else 'warn')}] %}
{% if sgone %}{% set attention.list = attention.list + [{'text': '@@NAME@@ unavailable', 'tone': 'warn'}] %}{% endif %}
"""

SYSTEM_HEALTH_EMHASS = """\
{% set fgen = as_timestamp(states('@@GEN@@'), none) %}
{% set fmin = ((as_timestamp(now()) - fgen) / 60) if fgen is not none else none %}
{% set emhass_rows = [
  {'label': 'Forecast last updated',
   'value': ((fmin | round(0) | int) ~ ' min ago') if fmin is not none else 'Unknown',
   'tone': 'ok' if (fmin is not none and fmin <= 45) else ('warn' if fmin is not none else 'idle')}
] %}
@@PV@@
{% set health_groups = health_groups + [{'title': 'Solar forecast (EMHASS)', 'rows': emhass_rows}] %}
"""


def system_health_extra(ent):
    """Jinja for the System page's health groups. A group appears only when the mapping names its inputs."""
    cfg = ent.mapping.get("system_health") or {}

    def use(entity):
        ent.used[entity] = "home_mapping"
        return entity

    parts = [
        "{% set attention = namespace(list=[]) %}",
        "{% set health_groups = [] %}",
        "{% if has_fault %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Heating control problem', 'tone': 'bad'}] %}{% endif %}",
        "{% if fault in ['unknown', 'unavailable'] %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Heating controller status unknown', 'tone': 'warn'}] %}{% endif %}",
        "{% if s == 'fault_locked' and not has_fault %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Heating supervision fault locked', 'tone': 'bad'}] %}{% endif %}",
        # The controller names the device, its battery or the light; an older one only says that something is wrong.
        "{% set issues = state_attr('@@WARN@@', 'issues') or [] %}",
        "{% set named = issues | selectattr('device', 'defined') | selectattr('device') | list %}",
        "{% if is_state('@@HEALTH@@', 'on') %}{% for i in named %}{% set attention.list = attention.list + [{'path': 'bathrooms' if i.module | default('') in ['bathroom_fan', 'towel_rail'] else ('lights-doors' if i.module | default('') in ['front_door_lock', 'garage_door', 'garage_unattended_close'] or i.code | default('') == 'light_not_responding' else 'system'), 'text': i.message | trim('.'), 'tone': 'bad' if i.severity == 'critical' else 'warn'}] %}{% endfor %}",
        "{% if named | count < issues | count or not issues %}{% set attention.list = attention.list + [{'text': 'Tapo controller problem', 'tone': 'bad'}] %}{% endif %}{% endif %}",
        "{% if states('@@HEALTH@@') in bad %}{% set attention.list = attention.list + [{'text': 'Tapo controller status unknown', 'tone': 'warn'}] %}{% endif %}",
        "{% if c in ['auth_locked', 'unavailable'] %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Hot water cloud connection', 'tone': 'bad'}] %}{% endif %}",
        "{% if c in ['unknown', 'none', ''] %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Hot water cloud status unknown', 'tone': 'warn'}] %}{% endif %}",
        "{% if s in bad %}{% set attention.list = attention.list + [{'path': 'hot-water', 'text': 'Heating supervision status unknown', 'tone': 'warn'}] %}{% endif %}",
    ]
    source = cfg.get("energy_source")
    if source:
        ent.used["sun.sun"] = "home_mapping"
        age = cfg.get("energy_data_age")
        text = SYSTEM_HEALTH_ENERGY.replace("@@SRC@@", use(source))
        text = text.replace("@@AGE@@", use(age) if age else "sensor.unavailable_placeholder")
        parts.append(text)
    circuits = [
        c for c in (cfg.get("shelly_circuits") or []) if isinstance(c, dict) and c.get("entity")
    ]
    if circuits:
        parts.append("{% set shelly_rows = [] %}")
        for circuit in circuits:
            parts.append(
                SYSTEM_HEALTH_SHELLY_ROW.replace("@@E@@", use(circuit["entity"])).replace(
                    "@@NAME@@", str(circuit.get("name") or circuit["entity"]).replace("'", "")
                )
            )
        parts.append(
            "{% set health_groups = health_groups + [{'title': 'Dedicated circuit meters (Shelly)', 'rows': shelly_rows}] %}"
        )
    generated = cfg.get("emhass_generated")
    if generated:
        pv = cfg.get("pv_forecast")
        pv_row = (
            "{% set emhass_rows = emhass_rows + [{'label': 'Solar forecast', 'value': 'Available' if is_number(states('"
            + use(pv)
            + "')) else 'Unavailable (hot water still runs without it)', 'tone': 'ok' if is_number(states('"
            + pv
            + "')) else 'warn'}] %}"
            if pv
            else ""
        )
        parts.append(
            SYSTEM_HEALTH_EMHASS.replace("@@GEN@@", use(generated)).replace("@@PV@@", pv_row)
        )
    parts.append(
        "{% set attention_groups = [{'title': 'Needs attention', 'rows': [{'label': 'Right now', "
        "'value': 'Nothing needs attention' if not attention.list else (attention.list | map(attribute='text') | join('; ')), "
        "'tone': 'ok' if not attention.list else ('bad' if (attention.list | selectattr('tone', 'equalto', 'bad') | list) else 'warn')}]}] %}"
    )
    return "\n".join(parts)


def hot_water_meter_entities(ent):
    """Element power and energy today for the Home hot water summary, when the owner mapped the circuit meter."""
    node = ent.mapping.get("hot_water_meter") or {}
    found = {}
    if node.get("power"):
        ent.used[node["power"]] = "home_mapping"
        found["element_power"] = node["power"]
    if node.get("energy"):
        ent.used["sensor.home_hot_water_meter"] = "home_energy_package"
        found["energy_today"] = "sensor.home_hot_water_meter"
    return found


def _system_replacements(template, ent):
    return (
        template.replace("@@BAD@@", BAD)
        .replace("@@FAULT@@", ent.thermowatt("sensor", "Controller fault"))
        .replace("@@CLOUD@@", ent.thermowatt("sensor", "Cloud health"))
        .replace("@@SUP@@", ent.thermowatt("sensor", "Automatic control state"))
        .replace("@@TARIFF_T@@", ent.tapo("sensor", "Electricity Tariff Status"))
        .replace("@@WARN@@", ent.tapo("sensor", "Active Health Warnings"))
        .replace("@@HEALTH@@", ent.tapo("binary_sensor", "Controller Health Problem"))
        .replace("@@SIM@@", ent.tapo("binary_sensor", "Simulation Mode Active"))
    )


def system_panel(ent, columns=12):
    template = SYSTEM_PANEL_TEMPLATE
    template = template.replace("@@EXTRA@@", system_health_extra(ent))
    template = _system_replacements(template, ent).replace(
        "@@HEALTH@@", ent.tapo("binary_sensor", "Controller Health Problem")
    )
    return panel_card(template, columns=columns, layout="grid")


ATTENTION_HEAD = (
    _PANEL_MACROS
    + """\
{% set fault = states('@@FAULT@@') %}
{% set has_fault = fault not in ['none', 'None', '', 'unknown', 'unavailable'] %}
{% set c = states('@@CLOUD@@') %}
{% set s = states('@@SUP@@') %}
"""
)


def attention_template(ent):
    """What needs attention, as JSON {'items': [{'text', 'tone'}]}: the System page's own attention logic."""
    template = (
        ATTENTION_HEAD + system_health_extra(ent) + "{{ {'items': attention.list} | tojson }}\n"
    )
    template = _system_replacements(template, ent).replace(
        "@@HEALTH@@", ent.tapo("binary_sensor", "Controller Health Problem")
    )
    return template


def settings_panel(ent, columns=12):
    """Navigation to both integrations' own settings pages (static content, no template)."""
    ent.used[ent.thermowatt("sensor", "Automatic control state")] = "thermann_shadow"
    return panel_card(
        model={
            "title": "Settings",
            "icon": "mdi:cog-outline",
            "lines": [
                "Tuning, schedules and diagnostic reports live in the two integrations' own settings pages."
            ],
        },
        columns=columns,
        actions=[
            {
                "label": "Thermowatt settings and diagnostic report",
                "detail": "Hot-water heating, tariff and cloud settings",
                "icon": "mdi:water-boiler",
                "path": THERMOWATT_SETTINGS_PATH,
            },
            {
                "label": "Tapo Smart Controller settings",
                "detail": "Bathroom tuning, towel-rail schedules and relays",
                "icon": "mdi:shower-head",
                "path": TAPO_SETTINGS_PATH,
            },
        ],
    )


def guarded(names, body):
    """A state template that renders ``body`` only when every named entity is numeric.

    ``names`` is ``[(variable, entity_id), ...]``. With any input unavailable or unknown the result is ``none``
    (state unknown), which is never a template error and never a substituted zero. ``float`` without a default
    raises on an unavailable input even when an ``availability`` template already hides the sensor, so every
    conversion here uses ``float(none)`` and is tested for none before it is used.
    """
    sets = "".join(f"{{% set {n} = states('{eid}') | float(none) %}}" for n, eid in names)
    condition = " and ".join(f"{n} is not none" for n, _ in names)
    return f"{sets}{{{{ ({body}) if {condition} else none }}}}"


def household_lights(mapping):
    """The explicitly listed household lights as [(entity_id, name)]; empty = discover lights at run time."""
    out = []
    for entry in (mapping.get("lights") or {}).get("household") or []:
        entity = str(entry.get("entity") or "") if isinstance(entry, dict) else ""
        if not entity.startswith(("light.", "switch.", "input_boolean.")):
            raise ValueError(f"lights.household needs light or switch entities, got {entry!r}")
        out.append((entity, str(entry.get("name") or "")))
    wrong = [entity for entity, _ in out if entity in never_lights(mapping)]
    if wrong:
        raise ValueError(f"lights.household lists relays that are not lights: {wrong}")
    return out


def never_lights(mapping):
    """Relays that are never lights: `lights.never` plus the bathrooms' own fan and towel-rail relays."""
    out = [str(x) for x in (mapping.get("lights") or {}).get("never") or []]
    for bathroom in mapping.get("bathrooms") or []:
        original = bathroom.get("original") or {}
        for key in ("fan", "towel"):
            entity = (original.get(key) or {}).get("entity")
            if entity:
                out.append(str(entity))
    return list(dict.fromkeys(out))


HOUSEHOLD_AUTOMATIONS = ("lamps", "outside", "toilet", "doors")


def household_block(ent):
    """The household automation sensors of Tapo Smart Controller (schedules, changes by hand, door alerts).

    They name their own lights and doors, so nothing is listed twice. Empty when the mapping does not say.
    """
    cfg = ent.mapping.get("household_automation") or {}
    unknown = set(cfg) - set(HOUSEHOLD_AUTOMATIONS)
    if unknown:
        raise ValueError(f"household_automation has unknown entries: {sorted(unknown)}")
    out = {}
    for key in HOUSEHOLD_AUTOMATIONS:
        entity = str(cfg.get(key) or "")
        if not entity:
            continue
        if not re.fullmatch(r"sensor\.[a-z0-9_]+", entity):
            raise ValueError(f"household_automation.{key} must be a sensor of the controller")
        ent.used[entity] = "tapo_smart_controller"
        out[key] = entity
    return out


def lights_card(ent, columns=12):
    """The household list when the mapping gives one (nothing else is shown), else discovery at run time.

    Camera and security lights are excluded by the card itself in both modes.
    """
    cfg = ent.mapping.get("lights") or {}
    listed = household_lights(ent.mapping)
    never = never_lights(ent.mapping)
    card = {
        "type": LIGHTS_CARD,
        **_timezone(ent),
        "discover": not listed and cfg.get("discover", True) is not False,
        "exclude_label": str(cfg.get("exclude_label", "hide_from_dashboard") or ""),
        **span(columns),
    }
    if listed:
        card["lights"] = [
            {"entity": entity, **({"name": name} if name else {})} for entity, name in listed
        ]
        for entity, _ in listed:
            ent.used[entity] = "home_mapping"
    exclude = [str(x) for x in cfg.get("exclude") or []]
    if exclude:
        card["exclude"] = exclude
    if never:
        card["never"] = never
    if household_block(ent):
        card["household"] = household_block(ent)
    names = {str(k): str(v) for k, v in (cfg.get("names") or {}).items()}
    if names:
        card["names"] = names
        for entity in names:
            ent.used[entity] = "home_mapping"
    return card


TILE_BATHROOM_KEYS = (
    "name",
    "fan_running",
    "fan_switch",
    "towel_heating",
    "towel_remaining",
    "towel_switch",
    "fan_status",
    "towel_status",
    "fan_duration",
    "towel_duration",
    "towel_cancel",
    "tariff",
    "tariff_next",
)


def tile_bathroom(ent, name, index):
    """What one bathroom's two Home tiles and their settings popups read and may call."""
    full = bathroom_card_config(ent, name, index, compact=True)
    return {key: full[key] for key in TILE_BATHROOM_KEYS}


def home_page_card(ent):
    """ONE card: the whole Home page, fitted to the space the browser gives it (see thermowatt-home-page).

    Only everyday information and controls; detail lives on the dedicated pages.
    """
    mapping = ent.mapping
    flow = {
        k: v for k, v in power_flow_card(ent, True).items() if k not in ("type", "grid_options")
    }
    lights = {k: v for k, v in lights_card(ent).items() if k not in ("type", "grid_options")}
    weather_entity = ent.mapped("weather")
    place = mapping.get("place") or ""
    card = {
        "type": HOME_PAGE_CARD,
        "flow": flow,
        "tiles": {
            "lights": lights,
            "bathrooms": [
                tile_bathroom(ent, b["name"], i) for i, b in enumerate(mapping["bathrooms"])
            ],
            "doors": {
                "garage_position": ent.tapo("sensor", "Garage Door Position"),
                "garage_status": ent.tapo("sensor", "Garage Door Status"),
                "front_open": ent.tapo("binary_sensor", "Front Door Open"),
                "path": "lights-doors",
            },
        },
        # view paths are relative to this dashboard, so the same configuration works under any dashboard URL
        "health": {"template": attention_template(ent), "path": "system"},
        # read only, exactly as the hot water controller publishes them
        "status": {
            "tariff": ent.thermowatt("sensor", "Current tariff"),
            "price": ent.thermowatt("sensor", "Current import price"),
            "next_change": ent.thermowatt("sensor", "Next tariff change"),
            "tank": ent.thermowatt("sensor", "Bottom temperature"),
            "age": ent.thermowatt("sensor", "Status age"),
            "mode": ent.thermowatt("sensor", "Hot water operating mode"),
            "control": ent.thermowatt("sensor", "Automatic control state"),
            "fault": ent.thermowatt("sensor", "Controller fault"),
            "override": ent.thermowatt("sensor", "Hot water override"),
            "boost": ent.thermowatt("sensor", "Solar boost status"),
            "heater_mode": ent.thermowatt("sensor", "Thermann mode"),
            "target": ent.thermowatt("sensor", "Thermann target"),
            "element": ent.thermowatt("sensor", "Hot water measured element state"),
            "tank_path": "hot-water",
            "tariff_path": "energy",
        },
    }
    if household_block(ent):
        card["tiles"]["household"] = household_block(ent)
    house = _house_sources(mapping) or {}
    prices = price_config(ent)
    if house.get("import") and house.get("export") and (prices["rates"] or "live_rates" in prices):
        card["cost"] = {
            "import": house["import"],
            "export": house["export"],
            **prices,
            "path": "energy",
        }
    if weather_entity:
        card["weather"] = {"entity": weather_entity, **({"name": place} if place else {})}
    if (mapping.get("device_energy") or {}).get("timezone"):
        card["timezone"] = str(mapping["device_energy"]["timezone"])
    return card


LIGHTING_PACKAGE = "homeowner/optional/evening_lights_schedule.yaml"
LIGHTING_AUTOMATIONS = ("automation.evening_lights_on", "automation.evening_lights_off")
LIGHT_LABEL = "Evening lights"


def bathroom_toggles(ent, name):
    """The fan and towel-rail controls of one bathroom (state-aware, inert when status is unknown)."""
    return bathroom_card(ent, name, 12, controls_only=True)


# ------------------------------------------------------------------ device energy
HOME_PAGE_CARD = "custom:thermowatt-home-page"
DEVICE_ENERGY_CARD = "custom:thermowatt-device-energy-card"
DEVICE_ENERGY_PAGE = "custom:thermowatt-device-energy-page"


def platforms_setting(value):
    """Capability based discovery ("auto") or an explicit list of integrations."""
    if value is None or value == [] or value == "":
        return "auto"
    if isinstance(value, str):
        return value
    return [str(x) for x in value]


def tariff_from_energy_map():
    """The authoritative peak/off-peak windows: the same file the Thermowatt energy package uses."""
    tariff = yaml.safe_load(ENERGY_MAP.read_text(encoding="utf-8"))["tariff"]
    windows = [
        {"days": list(w["days"]), "start": str(w["start"]), "end": str(w["end"])}
        for w in tariff["peak_windows"]
    ]
    return {
        "clock": tariff.get("clock", "standard"),
        "utc_offset_hours": tariff.get("utc_offset_hours", 10),
        "peak_windows": windows,
    }


def device_energy_fallback():
    return note(
        "**Device Energy needs the Thermowatt card.** Use `home.yaml` with the "
        f"`{CARD_RESOURCE}` resource installed; this native fallback has no per-device tables.",
        12,
    )


def _rate_entry(rate):
    """One validated price entry: finite non-negative prices and a real ISO date (or null = start unconfirmed)."""
    prices = {}
    for key in ("offpeak", "peak"):
        value = rate.get(key) if isinstance(rate, dict) else None
        if isinstance(value, bool) or value is None:
            raise ValueError(f"device_energy.rates entry {rate} needs a numeric '{key}'")
        number = float(value)
        if not math.isfinite(number) or number < 0:
            raise ValueError(
                f"device_energy.rates entry {rate}: '{key}' must be finite and not negative"
            )
        prices[key] = number
    start = rate.get("effective_from")
    if start is not None:
        try:
            parsed = datetime.date.fromisoformat(str(start))
        except ValueError as error:
            raise ValueError(
                f"device_energy.rates effective_from must be YYYY-MM-DD or null, got {start!r}"
            ) from error
        start = parsed.isoformat()
    return {"effective_from": start, **prices}


def _validated_rates(raw):
    rates = [_rate_entry(r) for r in raw or []]
    starts = [r["effective_from"] for r in rates]
    if len(set(starts)) != len(starts):
        raise ValueError("device_energy.rates has two entries with the same effective_from")
    return rates


def device_energy_sections(ent, custom=False):
    """The no-custom-card fallback: only an explanation (the designed view is :func:`device_energy_view`)."""
    return [section(device_energy_fallback())]


def device_energy_view(ent):
    """Device energy as ONE full-width card in a panel view.

    The page card arranges its own parts (balance hero beside a summary column, then the Today table and the
    monthly history) with container queries, so the layout does not depend on how many columns Home
    Assistant's sections grid offers (a wide section is not always honoured there).
    """
    base = device_energy_card(ent)
    if base.get("type") != DEVICE_ENERGY_CARD:  # rates missing: just the mapping note
        return view("Device energy", "device-energy", None, [section(base)], max_columns=2)
    page = {k: v for k, v in base.items() if k != "grid_options"}
    page["type"] = DEVICE_ENERGY_PAGE
    return {"title": "Device energy", "path": "device-energy", "type": "panel", "cards": [page]}


def _house_sources(mapping):
    """The inverter's verified energy sources for the whole-house balance (read from the mapping, never invented).

    `battery_present` is passed through as written (true / false / unknown): the card only derives household
    energy when it is exactly false, because with a battery generation, import and export do not balance.
    """
    energy = mapping.get("energy") or {}

    def entity(key):
        value = energy.get(key)
        if not isinstance(value, dict) or value.get("status") not in (
            "verified",
            "owner-confirmed",
        ):
            return ""  # an unverified mapping is never used for the balance
        return str(value.get("entity") or "")

    sources = {
        "solar": entity("solar_today_energy"),
        "import": entity("grid_import_total"),
        "export": entity("grid_export_total"),
    }
    if not any(sources.values()):
        return None
    house = {key: value for key, value in sources.items() if value}
    battery = energy.get("battery_present")
    house["battery_present"] = battery if isinstance(battery, bool) else "unknown"
    return house


def controller_tariff(ent):
    """The Thermowatt controller's own tariff settings as the price source.

    The card uses them only while the controller says its tariff is verified and its periods, clock and weekday
    peak times are the ones this dashboard values energy with; otherwise costs are withheld with the reason.
    """
    tariff = tariff_from_energy_map()
    windows = tariff["peak_windows"]
    if len(windows) != 2 or any(sorted(w["days"]) != [0, 1, 2, 3, 4] for w in windows):
        raise ValueError(
            "device_energy.controller_tariff needs two weekday peak windows in the tariff map"
        )
    requires = {
        ent.thermowatt("sensor", "Tariff verification"): "verified",
        ent.thermowatt("select", "Tariff periods mode"): "aurora_93",
        ent.thermowatt("select", "Tariff clock"): tariff["clock"],
        ent.thermowatt("switch", "Use peak periods on weekends"): "off",
    }
    for name, window in zip(("morning", "evening"), windows, strict=True):
        for edge in ("start", "end"):
            requires[ent.thermowatt("time", f"Peak {name} {edge}")] = f"{window[edge]}:00"
    return {
        "offpeak": ent.thermowatt("number", "Off-peak import price"),
        "peak": ent.thermowatt("number", "Peak import price"),
        "feed_in": ent.thermowatt("sensor", "Configured feed in rate"),
        "requires": requires,
        "edit": {  # the controller's own editable prices, opened from the Energy page
            "offpeak": ent.thermowatt("number", "Off-peak import price"),
            "peak": ent.thermowatt("number", "Peak import price"),
            "feed_in": ent.thermowatt("number", "Export compensation"),
        },
    }


def _supply_charges(raw):
    """Dated daily supply charges; empty when none is configured (then no bill total is estimated)."""
    out = []
    for entry in raw or []:
        price = entry.get("per_day") if isinstance(entry, dict) else None
        checked = _rate_entry(
            {
                "effective_from": entry.get("effective_from") if isinstance(entry, dict) else None,
                "offpeak": price,
                "peak": price,
            }
        )
        out.append({"effective_from": checked["effective_from"], "per_day": checked["peak"]})
    return out


def price_config(ent):
    """Everything that values energy, shared by the Home cost strip and the Energy and Device energy pages."""
    cfg = ent.mapping.get("device_energy") or {}
    out = {"tariff": tariff_from_energy_map(), "rates": _validated_rates(cfg.get("rates"))}
    if cfg.get("controller_tariff"):
        out["live_rates"] = controller_tariff(ent)
    export = _validated_rates(cfg.get("export_rates"))
    if export:
        out["export_rates"] = export
    supply = _supply_charges(cfg.get("daily_supply_charge"))
    if supply:
        out["daily_supply_charge"] = supply
    if cfg.get("tariff_records"):
        out["tariff_store"] = True
    return out


def device_energy_card(ent):
    cfg = ent.mapping.get("device_energy") or {}
    prices = price_config(ent)
    if not prices["rates"] and "live_rates" not in prices:
        ent.unresolved.append("device_energy.rates")
        return mapping_needed("Device energy rates", "device_energy.rates", 12)
    card = {
        "type": DEVICE_ENERGY_CARD,
        **prices,
        "platforms": platforms_setting(cfg.get("platforms")),
        "history_months": int(cfg.get("history_months", 6)),
        **span(12),
    }
    house = _house_sources(ent.mapping)
    if house:
        card["house"] = house
    if cfg.get("timezone"):
        card["timezone"] = str(cfg["timezone"])
    if cfg.get("exclude_platforms"):
        card["exclude_platforms"] = [str(x) for x in cfg["exclude_platforms"]]
    for key in ("exclude", "include_only"):
        if cfg.get(key):
            card[key] = [str(x) for x in cfg[key]]
    if cfg.get("exclude_label"):
        card["exclude_label"] = str(cfg["exclude_label"])
    return card


# ------------------------------------------------------------------ views
def view(title, path, icon, sections, max_columns=4):
    """A sections view. The tab shows its TITLE: Home Assistant shows only the icon when one is set, and
    seven unlabelled icons are hard to tell apart, so ``icon`` is accepted but deliberately not emitted."""
    return {
        "title": title,
        "path": path,
        "type": "sections",
        "max_columns": max_columns,
        "dense_section_placement": True,
        "sections": sections,
    }


def build_views_native(ent):
    custom = False
    mapping = ent.mapping
    names = [b["name"] for b in mapping["bathrooms"]]
    place = mapping.get("place") or ""
    flow = power_flow_card(ent, custom)

    weather_entity = ent.mapped("weather")
    weather = (
        {
            "type": "weather-forecast",
            "entity": weather_entity,
            **({"name": place} if place else {}),
            "show_current": True,
            "show_forecast": True,
            "forecast_type": "daily",
            **span(12),
        }
        if weather_entity
        else mapping_needed("Weather", "weather.entity", 12)
    )
    lights = []
    light_names = (
        dict(household_lights(mapping)) or (mapping.get("lights") or {}).get("names") or {}
    )
    for light, label in light_names.items():
        ent.used[str(light)] = "home_mapping"
        domain = str(light).split(".")[0]
        lights.append(
            tile(
                str(light),
                str(label),
                "mdi:lightbulb",
                "blue",
                tap=call(f"{domain}.toggle", str(light)),
                columns=6,
                features=[{"type": "light-brightness"}] if domain == "light" else None,
            )
        )
    if not lights:
        ent.unresolved.append("lights.names")
        lights.append(mapping_needed("Lights", "lights.names", 12))
    bathrooms = [
        bathroom_card(ent, name, 12, towel_controls=False) for name in names
    ]  # one column wide each

    home = view(
        "Home",
        "home",
        "mdi:home",
        [
            section(flow),
            section(*energy_panel(ent, 6)),
            section(hot_water_summary(ent)),
            section(weather),
            # Row 2 on a 4-column screen: one bathroom per column, then lights and doors across two.
            *[section(bathroom) for bathroom in bathrooms],
            section(
                heading("Lights and doors", "mdi:home-switch", "subtitle"),
                *lights,
                *door_tiles(ent, 6),
                span_columns=2,
            ),
        ],
    )
    energy = view(
        "Energy",
        "energy",
        "mdi:solar-power",
        [
            section(heading("Live power flow", "mdi:flash", "subtitle"), flow),
            section(heading("Today", "mdi:chart-bar", "subtitle"), *energy_panel(ent, 6)),
            section(
                heading("Statistics and meters", "mdi:chart-line", "subtitle"),
                statistic_tile(ent, "solar_today_energy", "Solar generated (statistics)", 12),
                partial_meters(ent),
            ),
            section(
                history(
                    "Power, last 24 hours",
                    [
                        ent.energy("solar_power"),
                        ent.energy("house_power"),
                        ent.energy("grid_power"),
                    ],
                    24,
                    12,
                ),
                span_columns=3,
            ),
        ],
        max_columns=3,
    )
    hot_water = view(
        "Hot water",
        "hot-water",
        "mdi:water-boiler",
        [
            section(hot_water_summary(ent), *hot_water_controls(ent)),
            section(
                heading("Plan and diagnostics", "mdi:text-box-search-outline", "subtitle"),
                diagnostics_summary(ent),
                heading("Advanced", "mdi:cog-outline", "subtitle"),
                *hold_toggle(ent),
                settings_tile(
                    ent.thermowatt("sensor", "Automatic control state"),
                    "Thermowatt Settings",
                    THERMOWATT_SETTINGS_PATH,
                    12,
                ),
            ),
            section(
                history(
                    "Water temperature, last 48 hours",
                    [ent.thermowatt("sensor", "Bottom temperature")],
                    48,
                    12,
                ),
                span_columns=2,
            ),
        ],
    )
    bath_sections = [
        section(bathroom_card(ent, name, 12), *bathroom_history(ent, index, name), span_columns=2)
        for index, name in enumerate(names)
    ]
    bath_view = view(
        "Bathrooms",
        "bathrooms",
        "mdi:shower-head",
        [
            *bath_sections,
            section(
                settings_tile(
                    ent.tapo("binary_sensor", "Controller Health Problem"),
                    "Bathroom tuning (Tapo settings)",
                    TAPO_SETTINGS_PATH,
                    12,
                ),
                note(
                    "Towel drying hours, the manual fan request length and the humidity tuning are "
                    "integration settings, not dashboard controls.",
                    12,
                ),
                span_columns=2,
            ),
        ],
    )
    contacts = []
    for key in ("garage_contact", "front_contact"):
        node = mapping["doors"].get(key) or {}
        if node.get("entity"):
            ent.used[node["entity"]] = "home_mapping"
            contacts.append(node["entity"])
    doors_view = view(
        "Doors",
        "doors",
        "mdi:door",
        [
            section(heading("Lights", "mdi:lightbulb-group", "subtitle"), *lights),
            section(
                heading("Doors (monitoring only)", "mdi:shield-home", "subtitle"),
                *door_tiles(ent, 6),
                *door_detail(ent),
            ),
            *(
                [section(history("Door contacts, last 7 days", contacts, 168, 12), span_columns=2)]
                if contacts
                else []
            ),
        ],
        max_columns=3,
    )
    system = view(
        "System",
        "system",
        "mdi:stethoscope",
        [
            section(
                heading("Status", "mdi:stethoscope", "subtitle"),
                system_summary(ent),
                fault_acknowledge_tile(ent),
                span_columns=2,
            ),
            section(
                settings_tile(
                    ent.thermowatt("sensor", "Automatic control state"),
                    "Thermowatt settings and diagnostic report",
                    THERMOWATT_SETTINGS_PATH,
                    12,
                ),
                settings_tile(
                    ent.tapo("binary_sensor", "Controller Health Problem"),
                    "Tapo Smart Controller settings",
                    TAPO_SETTINGS_PATH,
                    12,
                ),
            ),
        ],
        max_columns=3,
    )
    device_energy = view(
        "Device energy",
        "device-energy",
        "mdi:meter-electric",
        device_energy_sections(ent, custom),
        max_columns=3,
    )
    doors_view["title"] = "Lights & Doors"
    doors_view["path"] = "lights-doors"
    legacy = [
        {
            "title": title,
            "path": path,
            "visible": False,
            "type": "sections",
            "sections": [
                section(
                    note(
                        f"**{title} moved.** It is now the **Lights & Doors** tab.",
                        12,
                    )
                )
            ],
        }
        for path, title in (("lights", "Lights"), ("doors", "Doors"))
    ]
    return [home, energy, device_energy, hot_water, bath_view, doors_view, system, *legacy]


def _weather_card(ent, place):
    weather_entity = ent.mapped("weather")
    if not weather_entity:
        return mapping_needed("Weather", "weather.entity", 12)
    return {
        "type": "weather-forecast",
        "entity": weather_entity,
        **({"name": place} if place else {}),
        "show_current": True,
        "show_forecast": True,
        "forecast_type": "daily",
        **span(12),
    }


# ------------------------------------------------------------------ custom pages (December 2026 refinement)
PAGE_CARD = "custom:thermowatt-page"
CHART_CARD = "custom:thermowatt-chart-card"
CONTROLS_CARD = "custom:thermowatt-controls-card"
BATHROOM_CARD = "custom:thermowatt-bathroom-card"
DOORS_CARD = "custom:thermowatt-doors-card"
REDIRECT_CARD = "custom:thermowatt-redirect-card"
ATTENTION_CARD = "custom:thermowatt-attention-strip"
COLOR_TONES = {"blue": "info", "orange": "warn", "grey": "idle", "red": "bad", "green": "ok"}
CONFIRM_LABELS = {"button.press": "Confirm"}

# Chart colours: the energy palette (see thermowatt-power-flow-card.js) plus two bathroom colours.
SERIES_COLOURS = {
    "humidity": "#4f8ff7",
    "temperature": "#ff8a65",
    "fan": "#26c6da",
    "towel": "#ffa726",
}


def bare(card):
    """A card without its sections-view sizing (the page container does the layout)."""
    return {k: v for k, v in card.items() if k != "grid_options"}


def _timezone(ent):
    zone = (ent.mapping.get("device_energy") or {}).get("timezone")
    return {"timezone": str(zone)} if zone else {}


def _condition_rules(conditions):
    """Native conditional-card conditions -> the controls card's {entity, state | state_not} / {or: [...]} rules."""
    out = []
    for cond in conditions:
        if cond.get("condition") == "or":
            out.append({"or": [r for c in cond["conditions"] for r in _condition_rules([c])]})
            continue
        rule = {"entity": cond["entity"]}
        if "state" in cond:
            rule["state"] = cond["state"]
        if "state_not" in cond:
            rule["state_not"] = cond["state_not"]
        out.append(rule)
    return out


def _tile_rule(conditions, tile_card):
    """One native tile (its conditions, label, icon, colour and its ONE action with its confirmation) -> one rule."""
    tap = tile_card.get("tap_action") or {}
    action = None
    if tap.get("action") == "perform-action":
        domain, service = tap["perform_action"].split(".", 1)
        action = {
            "domain": domain,
            "service": service,
            "entity_id": tap["target"]["entity_id"],
        }
        if tap.get("confirmation"):
            action["confirm"] = tap["confirmation"]["text"]
            action["confirm_label"] = CONFIRM_LABELS.get(tap["perform_action"], "Yes, do it")
    rule = {
        "when": _condition_rules(conditions),
        "label": tile_card["name"],
        "icon": tile_card.get("icon"),
        "tone": COLOR_TONES.get(tile_card.get("color"), "idle"),
        "tap": action,
    }
    if tile_card.get("state_content") == "state" and not tile_card.get("hide_state"):
        rule["state_entity"] = tile_card[
            "entity"
        ]  # the tile showed this entity's state next to its name
    return rule


def native_control(cards, optional=False):
    """The existing native conditional tiles of ONE control, converted rule for rule (same states, same action,
    same confirmation text). The custom controls card therefore cannot operate anything the native tiles could not."""
    rules = []
    for card in cards:
        if card.get("type") == "conditional":
            rules.append(_tile_rule(card["conditions"], card["card"]))
        else:
            rules.append(_tile_rule([], card))
    control = {"rules": rules}
    if optional:
        control["optional"] = True
    return control


def chart_card(title, icon, lanes, ent, hours=24, window=None, note=None):
    card = {"type": CHART_CARD, "title": title, "icon": icon, "lanes": lanes, **_timezone(ent)}
    if window:
        card["window"] = window
    else:
        card["hours"] = hours
    if note:
        card["note"] = note
    return card


def override_card(ent):
    """The override card: controller readings and the integration's own override actions."""
    names = {
        "override": "Hot water override",
        "mode": "Hot water operating mode",
        "temperature": "Bottom temperature",
        "status_age": "Status age",
        "heater_mode": "Thermann mode",
        "target": "Thermann target",
        "desired": "Desired thermostat temperature",
        "element": "Hot water measured element state",
    }
    return {
        "type": "custom:thermowatt-override-card",
        "entities": {key: ent.thermowatt("sensor", name) for key, name in names.items()},
        **_timezone(ent),
    }


def controls_card(controls, title=None, icon=None, columns=1, note=None):
    card = {"type": CONTROLS_CARD, "controls": controls, "columns": columns}
    if title:
        card["title"] = title
    if icon:
        card["icon"] = icon
    if note:
        card["note"] = note
    return card


def bathroom_card_config(ent, name, index, compact=False):
    """One bathroom for the shared card: readings, status, the two existing authorised manual overrides and (full
    size) the aligned history. Nothing here commands a relay or an original device."""
    hum = ent.original(index, "humidity") or ent.tapo("sensor", name, "Humidity")
    temp = ent.original(index, "temperature") or ent.tapo("sensor", name, "Temperature")
    fan = ent.original(index, "fan") or ent.tapo("binary_sensor", name, "Fan Running")
    towel = ent.original(index, "towel") or ent.tapo("binary_sensor", name, "Towel Rail Heating")
    ent.used[ent.tapo("sensor", name, "Towel Rail Status")] = "tapo_smart_controller"
    ent.used[ent.tapo("sensor", name, "Fan Status")] = "tapo_smart_controller"
    card = {
        "type": BATHROOM_CARD,
        "name": name,
        "humidity": ent.tapo("sensor", name, "Humidity"),
        "temperature": ent.tapo("sensor", name, "Temperature"),
        "shower": ent.tapo("binary_sensor", name, "Shower Detected"),
        "fan_running": ent.tapo("binary_sensor", name, "Fan Running"),
        "towel_heating": ent.tapo("binary_sensor", name, "Towel Rail Heating"),
        "towel_remaining": ent.tapo("sensor", name, "Towel Rail Remaining Time"),
        "fan_switch": ent.tapo("switch", name, "Fan Manual Override"),
        "towel_switch": ent.tapo("switch", name, "Towel Rail Manual Override"),
        "background": ent.tapo("sensor", name, "Background Humidity"),
        "fan_duration": ent.tapo("number", name, "Manual Fan Duration"),
        "towel_duration": ent.tapo("number", name, "Towel Drying Duration"),
        "fan_status": ent.tapo("sensor", name, "Fan Status"),
        "towel_status": ent.tapo("sensor", name, "Towel Rail Status"),
        "towel_cancel": ent.tapo("button", name, "Towel Rail Cancel Drying Schedule"),
        # what decides whether a rail may heat now, and when that changes
        "tariff": ent.tapo("sensor", "Electricity Tariff Status"),
        "tariff_next": ent.thermowatt("sensor", "Next tariff change"),
        **_timezone(ent),
    }
    if compact:
        card["compact"] = True
        return card
    card["history"] = {
        "hours": 24,
        "lanes": [
            {
                "kind": "lines",
                "label": "Humidity",
                "unit": "%",
                "height": 84,
                "zero": False,
                "series": [
                    {
                        "entity": hum,
                        "label": "Humidity",
                        "color": SERIES_COLOURS["humidity"],
                        "type": "line",
                    }
                ],
            },
            {
                "kind": "lines",
                "label": "Temperature",
                "unit": "°C",
                "height": 64,
                "zero": False,
                "series": [
                    {
                        "entity": temp,
                        "label": "Temperature",
                        "color": SERIES_COLOURS["temperature"],
                        "type": "line",
                    }
                ],
            },
            {
                "kind": "timeline",
                "label": "Relay state",
                "series": [
                    {
                        "entity": fan,
                        "label": "Fan",
                        "color": SERIES_COLOURS["fan"],
                        "on": "on",
                        "onLabel": "running",
                        "offLabel": "off",
                    },
                    {
                        "entity": towel,
                        "label": "Towel",
                        "color": SERIES_COLOURS["towel"],
                        "on": "on",
                        "onLabel": "heating",
                        "offLabel": "off",
                    },
                ],
            },
        ],
    }
    return card


def doors_card_config(ent):
    mapping = ent.mapping
    card = {
        "type": DOORS_CARD,
        "garage_position": ent.tapo("sensor", "Garage Door Position"),
        "front_open": ent.tapo("binary_sensor", "Front Door Open"),
        **_timezone(ent),
    }
    ent.used[ent.tapo("sensor", "Garage Door Status")] = "tapo_smart_controller"
    ent.used[ent.tapo("sensor", "Front Door Lock Status")] = "tapo_smart_controller"
    card["garage_status"] = ent.tapo("sensor", "Garage Door Status")
    if household_block(ent):
        card["household"] = household_block(ent)
    for key, field in (("garage_contact", "garage_contact"), ("front_contact", "front_contact")):
        node = (mapping.get("doors") or {}).get(key) or {}
        if node.get("entity"):
            ent.used[node["entity"]] = "home_mapping"
            card[field] = node["entity"]
    return card


def energy_power_chart(ent):
    """Solar, household and signed grid power for the last 24 hours (import above zero, export below)."""
    export_positive = bool(ent.mapping["energy"]["grid_export_positive"])
    return chart_card(
        "Power · last 24 hours",
        "mdi:chart-areaspline",
        [
            {
                "kind": "lines",
                "label": "Power",
                "unit": "W",
                "height": 150,
                "series": [
                    {
                        "entity": ent.energy("solar_power"),
                        "label": "Solar",
                        "color": "solar",
                        "type": "area",
                    },
                    {
                        "entity": ent.energy("house_power"),
                        "label": "Household",
                        "color": "house",
                        "type": "line",
                    },
                    {
                        "entity": ent.energy("grid_power"),
                        "label": "Grid",
                        "color": "import",
                        "type": "area",
                        "signed": True,
                        "factor": -1 if export_positive else 1,
                        "maxHoldMs": 900000,
                    },
                ],
            }
        ],
        ent,
        hours=24,
        note="Grid above zero is import (amber), below zero is export (cyan). A grey band means no reading was recorded.",
    )


def solar_forecast_chart(ent):
    """Solar power today against the EMHASS forecast that already exists (no new polling or forecasting)."""
    cfg = ent.mapping.get("system_health") or {}
    forecast = cfg.get("pv_forecast")
    if not forecast:
        return None
    ent.used[forecast] = "home_mapping"
    return chart_card(
        "Solar today · actual and forecast",
        "mdi:weather-sunny",
        [
            {
                "kind": "lines",
                "label": "Solar power",
                "unit": "W",
                "height": 130,
                "series": [
                    {
                        "entity": ent.energy("solar_power"),
                        "label": "Actual",
                        "color": "solar",
                        "type": "area",
                    },
                    {
                        "entity": forecast,
                        "label": "Forecast (EMHASS)",
                        "color": "#e0e0e0",
                        "type": "step",
                        "dash": "5 4",
                        "forecast": {"attribute": "forecasts", "key": "p_pv_forecast"},
                    },
                ],
            }
        ],
        ent,
        window="today",
        note="The forecast is a prediction, not a measurement. Past hours show measured solar only.",
    )


def attention_card(ent):
    """The one-line health strip: the SAME template as the System page's attention list."""
    return {
        "type": ATTENTION_CARD,
        "template": attention_template(ent),
        "path": "system",
    }


def page_view(title, path, cards, layouts, **extra):
    """A panel view holding one responsive page container (see thermowatt-page)."""
    return {
        "title": title,
        "path": path,
        "type": "panel",
        "cards": [{"type": PAGE_CARD, "cards": cards, "layouts": layouts, **extra}],
    }


def legacy_redirect(path, label):
    """Old /lights and /doors links keep working: hidden tabs that forward to the combined page."""
    return {
        "title": label,
        "path": path,
        "type": "panel",
        "visible": False,
        "cards": [{"type": REDIRECT_CARD, "to": "lights-doors", "label": "Lights & Doors"}],
    }


def lights_page_card(ent):
    lights = lights_card(ent)
    lights["diagnostics"] = True
    lights["title"] = "Lights"
    lights["all_off"] = True
    return bare(lights)


def build_views_designed(ent):
    """The designed dashboard: one responsive page container per view, built from the shared Thermowatt cards.

    Controls are converted from the native tiles (same states, actions and confirmations), so nothing about what
    can be operated changes; every display is read only.
    """
    mapping = ent.mapping
    names = [b["name"] for b in mapping["bathrooms"]]
    flow = {**bare(power_flow_card(ent, True)), "diagram_max_width": 285, "fold": "Live power now"}

    # Home: ONE card in a panel view; it fits the tablet in landscape without scrolling.
    home = {"title": "Home", "path": "home", "type": "panel", "cards": [home_page_card(ent)]}

    # Energy -------------------------------------------------------------------------------------------------
    de_base = device_energy_card(ent)
    de_ok = de_base.get("type") == DEVICE_ENERGY_CARD

    def part(name, view):
        return {
            **{k: v for k, v in de_base.items() if k != "grid_options"},
            "part": name,
            "view": view,
        }

    forecast = solar_forecast_chart(ent)
    if de_ok:
        cards = {
            "periods": part("periods", "energy"),
            "flow": flow,
            "power": energy_power_chart(ent),
            "balance": part("energybalance", "energy"),
            "daily": part("energydaily", "energy"),
            "cost": part("energycost", "energy"),
            "loads": part("energyloads", "energy"),
            **({"forecast": forecast} if forecast else {}),
        }
        fc = ["forecast"] if forecast else []
        energy = page_view(
            "Energy",
            "energy",
            cards,
            {
                "wide": {
                    "top": ["periods"],
                    "columns": [
                        {"cards": ["power", *fc, "loads", "flow"], "flex": 1},
                        {"cards": ["balance", "daily", "cost"], "flex": 1.3},
                    ],
                },
                "mid": {
                    "top": ["periods"],
                    "columns": [["power", *fc, "loads", "flow"], ["balance", "daily", "cost"]],
                },
                "narrow": {
                    "top": ["periods"],
                    "columns": [["balance", "cost", "daily", "power", *fc, "loads", "flow"]],
                },
            },
        )
    else:  # no rates configured: the live flow and the power chart still work
        energy = page_view(
            "Energy",
            "energy",
            {"flow": flow, "power": energy_power_chart(ent), "note": de_base},
            {
                "wide": {"columns": [["flow", "note"], ["power"]]},
                "mid": {"columns": [["flow", "note"], ["power"]]},
                "narrow": {"columns": [["flow", "power", "note"]]},
            },
        )

    # Device energy -------------------------------------------------------------------------------------------
    if de_ok:
        cards = {
            "periods": part("periods", "device"),
            "kpis": part("devicekpis", "device"),
            "ranking": part("ranking", "device"),
            "reconcile": part("reconcile", "device"),
            "list": part("devicelist", "device"),
            "week": part("week", "device"),
            "history": part("history", "device"),
        }
        device_energy = page_view(
            "Device energy",
            "device-energy",
            cards,
            {
                "wide": {
                    "top": ["periods", "kpis"],
                    "columns": [
                        {"cards": ["list"], "flex": 1.55},
                        {"cards": ["ranking", "reconcile", "week", "history"], "flex": 1},
                    ],
                },
                "mid": {
                    "top": ["periods", "kpis"],
                    "columns": [["list"], ["ranking", "reconcile", "week", "history"]],
                },
                "narrow": {
                    "top": ["periods", "kpis"],
                    "columns": [["ranking", "list", "reconcile", "week", "history"]],
                },
            },
        )
    else:
        device_energy = device_energy_view(ent)

    # Hot water -------------------------------------------------------------------------------------------------
    hw_chart_lanes = [
        {
            "kind": "lines",
            "label": "Bottom temperature",
            "unit": "°C",
            "height": 120,
            "zero": False,
            "series": [
                {
                    "entity": ent.thermowatt("sensor", "Bottom temperature"),
                    "label": "Bottom temperature",
                    "color": "#ff8a65",
                    "type": "line",
                    "maxHoldMs": 10800000,
                }
            ],
        }
    ]
    meter = hot_water_meter_entities(ent)
    if meter.get("element_power"):
        hw_chart_lanes.append(
            {
                "kind": "lines",
                "label": "Element power",
                "unit": "W",
                "height": 90,
                "min": 0,
                "series": [
                    {
                        "entity": meter["element_power"],
                        "label": "Element",
                        "color": "#ffb300",
                        "type": "step",
                    }
                ],
            }
        )
    hot_cards = {
        "status": bare(hot_water_panel(ent, only_groups=["Heating element"])),
        "controls": controls_card(
            [
                native_control(automatic_toggle(ent)),
                native_control(solar_boost_toggle(ent)),
            ],
            title="Everyday controls",
            icon="mdi:tune-variant",
        ),
        "override": override_card(ent),
        "plan": bare(hot_water_plan_panel(ent)),
        "boost": bare(
            hot_water_panel(
                ent,
                only_groups=["Solar boost", "Controller"],
                skip=["heroes", "stats"],
                title="Solar boost and controller",
                fold="Solar thresholds and controller details",
                icon="mdi:solar-power-variant",
            )
        ),
        "chart": chart_card(
            "Temperature and element power · 48 hours",
            "mdi:chart-line",
            hw_chart_lanes,
            ent,
            hours=48,
            note="Gaps are periods with no reading, not zero.",
        ),
        "diag": {**bare(hot_water_diagnostics_panel(ent)), "fold": "Cloud and command diagnostics"},
        "advanced": controls_card(
            [
                native_control(hold_toggle(ent)),
                native_control([fault_acknowledge_tile(ent)], optional=True),
            ],
            title="Advanced",
            icon="mdi:cog-outline",
            note="Hold pauses automatic heating until you resume it. It is separate from turning automatic control off.",
        ),
        "settings": bare(
            panel_card(
                model={
                    "title": "Settings",
                    "icon": "mdi:cog-outline",
                    "lines": [],
                },
                actions=[
                    {
                        "label": "Thermowatt settings and diagnostic report",
                        "detail": "Hot-water heating, tariff and cloud settings",
                        "icon": "mdi:water-boiler",
                        "path": THERMOWATT_SETTINGS_PATH,
                    }
                ],
            )
        ),
    }
    meter_history = []
    if energy_id := (mapping.get("hot_water_meter") or {}).get("energy"):
        ent.used[energy_id] = "home_mapping"
        hot_cards["daily_energy"] = {
            "type": "custom:thermowatt-daily-meter-card",
            "entity": energy_id,
            **_timezone(ent),
        }
        if meter.get("element_power"):
            hot_cards["daily_energy"]["boost"] = {
                **{
                    key: ent.thermowatt("sensor", name)
                    for key, name in {
                        "status": "Solar boost status",
                        "operating": "Hot water operating mode",
                        "wanted": "Policy wanted state",
                        "mode": "Thermann mode",
                        "target": "Thermann target",
                        "command": "Last command",
                        "result": "Last command result",
                        "sent": "Last command time",
                        "temp": "Bottom temperature",
                    }.items()
                },
                "power": meter["element_power"],
                "energy": energy_id,
                "grid": flow["grid_entity"],
                "pv": flow["solar_entity"],
                "exportPositive": flow["grid_export_positive"],
                "batteryFree": (de_base.get("house") or {}).get("battery_present") is False,
                **price_config(ent),
            }
        meter_history = ["daily_energy"]
    ent.used[ent.thermowatt("sensor", "Automatic control state")] = "thermann_shadow"
    hot_water = page_view(
        "Hot water",
        "hot-water",
        hot_cards,
        {
            "wide": {
                "columns": [
                    ["status", "override"],
                    ["plan", "boost", "controls", "advanced", "settings"],
                    [*meter_history, "chart", "diag"],
                ]
            },
            "mid": {
                "columns": [
                    ["status", "override", "controls", "boost", "advanced"],
                    ["plan", *meter_history, "chart", "diag", "settings"],
                ]
            },
            "narrow": {
                "columns": [
                    [
                        "status",
                        *meter_history,
                        "override",
                        "controls",
                        "plan",
                        "boost",
                        "chart",
                        "diag",
                        "advanced",
                        "settings",
                    ]
                ]
            },
        },
    )

    # Bathrooms ---------------------------------------------------------------------------------------------------
    bath_cards = {
        f"b{index}": bathroom_card_config(ent, name, index) for index, name in enumerate(names)
    }
    bath_cards["tapo"] = bare(
        panel_card(
            model={"title": "Bathroom tuning", "icon": "mdi:cog-outline", "lines": []},
            actions=[
                {
                    "label": "Tapo Controller settings",
                    "detail": "Towel-rail schedules, humidity tuning, relays and diagnostics",
                    "icon": "mdi:shower-head",
                    "path": TAPO_SETTINGS_PATH,
                }
            ],
        )
    )
    ent.used[ent.tapo("binary_sensor", "Controller Health Problem")] = "tapo_smart_controller"
    ids = list(bath_cards)[:-1]
    bath_view = page_view(
        "Bathrooms",
        "bathrooms",
        bath_cards,
        {
            "wide": {"columns": [[i] for i in ids], "bottom": ["tapo"]},
            "mid": {"columns": [[i] for i in ids], "bottom": ["tapo"]},
            "narrow": {"columns": [[*ids, "tapo"]]},
        },
    )

    # Lights & Doors ----------------------------------------------------------------------------------------------
    ld_cards = {
        "lights": lights_page_card(ent),
        "doors": doors_card_config(ent),
    }
    lights_doors = page_view(
        "Lights & Doors",
        "lights-doors",
        ld_cards,
        {
            "wide": {"columns": [["lights"], ["doors"]]},
            "mid": {"columns": [["lights"], ["doors"]]},
            "narrow": {"columns": [["lights", "doors"]]},
        },
    )

    # System ----------------------------------------------------------------------------------------------------
    sys_cards = {
        "system": bare(system_panel(ent)),
        "ack": controls_card(
            [native_control([fault_acknowledge_tile(ent)], optional=True)],
            title="Controller fault",
            icon="mdi:alert-circle-outline",
        ),
        "settings": bare(settings_panel(ent)),
    }
    system = page_view(
        "System",
        "system",
        sys_cards,
        {
            "wide": {"top": ["system", "ack", "settings"], "columns": []},
            "mid": {"top": ["system", "ack", "settings"], "columns": []},
            "narrow": {"top": ["system", "ack", "settings"], "columns": []},
        },
    )

    return [
        home,
        energy,
        device_energy,
        hot_water,
        bath_view,
        lights_doors,
        system,
        legacy_redirect("lights", "Lights"),
        legacy_redirect("doors", "Doors"),
    ]


def build_views(ent, custom):
    return build_views_designed(ent) if custom else build_views_native(ent)


def build_dashboard(custom=True, mapping=None):
    ent = Entities(mapping or load_mapping())
    views = build_views(ent, custom)
    return {"title": "Home", "views": views}, ent


# ------------------------------------------------------------------ energy package
def _numeric(*entities):
    return " and ".join(f"is_number(states('{e}'))" for e in entities)


def build_package(mapping=None):
    mapping = mapping or load_mapping()
    e = {
        key: mapping["energy"][key]["entity"]
        for key in mapping["energy"]
        if isinstance(mapping["energy"][key], dict)
    }
    export_positive = bool(mapping["energy"]["grid_export_positive"])
    toward_grid = "raw" if export_positive else "(0 - raw)"  # `raw` is bound by guarded()
    idle_w = IDLE_KW * 1000

    def tmpl(
        name,
        unique,
        state,
        availability=None,
        unit=None,
        device_class=None,
        state_class=None,
        icon=None,
        attributes=None,
    ):
        item = {"name": name, "unique_id": unique, "state": state}
        if availability is not None:
            item["availability"] = availability
        if unit:
            item["unit_of_measurement"] = unit
        if device_class:
            item["device_class"] = device_class
        if state_class:
            item["state_class"] = state_class
        if icon:
            item["icon"] = icon
        if attributes:
            item["attributes"] = attributes
        return item

    grid_ok = "{{ " + _numeric(e["grid_power"]) + " }}"
    sensors = [
        tmpl(
            "Home solar power kW",
            "home_solar_power_kw",
            guarded([("v", e["solar_power"])], "([v, 0] | max / 1000) | round(3)"),
            "{{ " + _numeric(e["solar_power"]) + " }}",
            "kW",
            "power",
            "measurement",
        ),
        tmpl(
            "Home house power kW",
            "home_house_power_kw",
            guarded([("v", e["house_power"])], "([v, 0] | max / 1000) | round(3)"),
            "{{ " + _numeric(e["house_power"]) + " }}",
            "kW",
            "power",
            "measurement",
        ),
        tmpl(
            "Home grid import kW",
            "home_grid_import_kw",
            guarded(
                [("raw", e["grid_power"])], f"(([0 - {toward_grid}, 0] | max) / 1000) | round(3)"
            ),
            grid_ok,
            "kW",
            "power",
            "measurement",
        ),
        tmpl(
            "Home grid export kW",
            "home_grid_export_kw",
            guarded([("raw", e["grid_power"])], f"(([{toward_grid}, 0] | max) / 1000) | round(3)"),
            grid_ok,
            "kW",
            "power",
            "measurement",
        ),
        tmpl(
            "Home grid state",
            "home_grid_state",
            f"{{% set raw = states('{e['grid_power']}') | float(none) %}}"
            f"{{% if raw is none %}}{{{{ none }}}}{{% else %}}{{% set g = {toward_grid} %}}"
            f"{{% if g > {idle_w} %}}Grid Export{{% elif g < -{idle_w} %}}Grid Import{{% else %}}Grid Idle{{% endif %}}"
            "{% endif %}",
            grid_ok,
            icon="mdi:transmission-tower",
        ),
    ]

    solar_today = e["solar_today_energy"]
    imp_total, exp_total = e["grid_import_total"], e["grid_export_total"]
    meters = {
        "import": ("home_grid_import_meter", "Home grid import meter", imp_total),
        "export": ("home_grid_export_meter", "Home grid export meter", exp_total),
        "consumption": (
            "home_consumption_meter",
            "Home consumption meter",
            "sensor.home_house_energy_total",
        ),
    }
    hot_water_energy = (mapping.get("hot_water_meter") or {}).get("energy")
    if hot_water_energy:
        meters["hot_water"] = ("home_hot_water_meter", "Home hot water meter", hot_water_energy)
    meter_id = {k: f"sensor.{v[0]}" for k, v in meters.items()}
    midnight = "now().replace(hour=0, minute=0, second=0, microsecond=0)"

    def covers_today(meter):
        """The meter was reset at THIS local midnight, so it holds the whole local day.

        The reset must fall between RESET_EARLY_SECONDS before and RESET_LATE_SECONDS after local midnight
        (a scheduled reset fires at 00:00:00). A meter created at 00:09, one last reset at 23:55 the
        previous day, a missed midnight reset or a clock jump all fail this test. ``now()`` is local time,
        so DST changes do not matter at midnight. It cannot tell whether the SOURCE was available through
        the rollover; that limitation is stated in the status attributes and the docs.
        """
        last = f"(state_attr('{meter}', 'last_reset') | as_datetime(none))"
        return (
            f"({last} is not none and {last} >= {midnight} - timedelta(seconds={RESET_EARLY_SECONDS}) "
            f"and {last} <= {midnight} + timedelta(seconds={RESET_LATE_SECONDS}))"
        )

    def fresh(entity, seconds):
        return (
            f"(states['{entity}'] is not none "
            f"and (now() - states['{entity}'].last_reported).total_seconds() < {seconds})"
        )

    def counter_ok(entity):
        """A genuine, current kWh lifetime counter: numeric, kWh, non-negative, fresh and not declared as a
        non-cumulative (``measurement``) quantity. A missing state class is accepted because utility_meter
        does not need one."""
        return (
            f"(is_number(states('{entity}')) "
            f"and state_attr('{entity}', 'unit_of_measurement') == 'kWh' "
            f"and state_attr('{entity}', 'state_class') not in ['measurement'] "
            f"and states('{entity}') | float >= 0 and {fresh(entity, COUNTER_FRESH_SECONDS)})"
        )

    def daily_ok(meter):
        return (
            f"(is_number(states('{meter}')) and states('{meter}') | float >= 0 "
            f"and states('{meter}') | float < {DAILY_CAP_KWH} "
            f"and state_attr('{meter}', 'last_valid_state') not in [none, 'None'])"
        )

    solar_ok = (
        f"(is_number(states('{solar_today}')) "
        f"and state_attr('{solar_today}', 'unit_of_measurement') == 'kWh' "
        f"and states('{solar_today}') | float >= 0 and states('{solar_today}') | float < {DAILY_CAP_KWH} "
        f"and {fresh(solar_today, COUNTER_FRESH_SECONDS)})"
    )
    sources_ok = " and ".join([solar_ok, counter_ok(imp_total), counter_ok(exp_total)])
    meters_full_day = " and ".join(
        [
            daily_ok(meter_id["import"]),
            daily_ok(meter_id["export"]),
            covers_today(meter_id["import"]),
            covers_today(meter_id["export"]),
        ]
    )
    battery_ok = "true" if mapping["energy"]["battery_present"] is False else "false"
    consistent = f"states('{meter_id['export']}') | float <= states('{solar_today}') | float"
    status_state = (
        f"{{% if not {battery_ok} %}}battery_unconfirmed"
        f"{{% elif not ({sources_ok}) %}}sources_unavailable"
        f"{{% elif not ({meters_full_day}) %}}collecting_first_day"
        f"{{% elif not ({consistent}) %}}inconsistent"
        "{% else %}ready{% endif %}"
    )
    ready = "is_state('sensor.home_energy_status', 'ready')"
    sensors += [
        tmpl(
            "Home energy status",
            "home_energy_status",
            status_state,
            icon="mdi:chart-timeline-variant",
            attributes={
                "meaning": (
                    "ready = full-day figures valid; collecting_first_day = the daily meters do not "
                    "yet cover a whole local day; sources_unavailable = an inverter counter is "
                    "missing, stale or not kWh; inconsistent = export exceeds generation; "
                    "battery_unconfirmed = battery_present is not confirmed false in the mapping"
                ),
                "limitation": (
                    "ready means the daily meters were reset at this local midnight and the counters are "
                    "current. Home Assistant cannot show whether an inverter counter was available through "
                    "midnight: if it was offline, its gap lands in the first reading after it returns."
                ),
            },
        ),
        tmpl(
            "Home grid import today",
            "home_grid_import_today",
            guarded([("v", meter_id["import"])], "v | round(3)"),
            "{{ " + ready + " }}",
            "kWh",
            "energy",
            icon="mdi:transmission-tower-import",
            attributes={
                "basis": "daily utility meter on the inverter import counter (measured). If the inverter is offline overnight, the gap is added to the day its counter returns."
            },
        ),
        tmpl(
            "Home grid export today",
            "home_grid_export_today",
            guarded([("v", meter_id["export"])], "v | round(3)"),
            "{{ " + ready + " }}",
            "kWh",
            "energy",
            icon="mdi:transmission-tower-export",
            attributes={
                "basis": "daily utility meter on the inverter export counter (measured). If the inverter is offline overnight, the gap is added to the day its counter returns."
            },
        ),
        tmpl(
            "Home consumption today",
            "home_consumption_today",
            guarded(
                [("s", solar_today), ("i", meter_id["import"]), ("x", meter_id["export"])],
                "(s + i - x) | round(3)",
            ),
            "{{ " + ready + " }}",
            "kWh",
            "energy",
            icon="mdi:home-lightning-bolt",
            attributes={
                "basis": "energy balance: solar + import - export (battery-free), all inverter counters"
            },
        ),
        tmpl(
            "Home consumption estimate today",
            "home_consumption_estimate_today",
            guarded([("v", meter_id["consumption"])], "v | round(3)"),
            "{{ "
            + " and ".join(
                [
                    daily_ok(meter_id["consumption"]),
                    covers_today(meter_id["consumption"]),
                    fresh(e["house_power"], POWER_FRESH_SECONDS),
                ]
            )
            + " }}",
            "kWh",
            "energy",
            icon="mdi:home-lightning-bolt-outline",
            attributes={
                "basis": "integrated estimate from sampled house power; outages leave gaps (not a measured total)"
            },
        ),
        tmpl(
            "Home solar used directly today",
            "home_solar_used_directly_today",
            guarded([("s", solar_today), ("x", meter_id["export"])], "(s - x) | round(3)"),
            "{{ " + ready + " }}",
            "kWh",
            "energy",
            icon="mdi:home-battery",
            attributes={"basis": "solar generated minus exported (battery-free)"},
        ),
        tmpl(
            "Home self-consumption today",
            "home_self_consumption_today",
            guarded(
                [("s", solar_today), ("x", meter_id["export"])],
                "(((s - x) / s * 100) | round(0)) if s > 0 else none",
            ),
            "{{ "
            + ready
            + f" and is_number(states('{solar_today}')) and states('{solar_today}') | float >= 1.0 }}}}",
            "%",
            None,
            "measurement",
            "mdi:percent-circle",
            attributes={"basis": "direct use / solar generated; needs at least 1 kWh generated"},
        ),
    ]
    utility_meter = {
        meters[k][0]: {
            "name": meters[k][1],
            "unique_id": meters[k][0],
            "source": meters[k][2],
            "cycle": "daily",
        }
        for k in meters
    }
    return {
        "utility_meter": utility_meter,
        "sensor": [
            {
                "platform": "integration",
                "name": "Home house energy total",
                "unique_id": "home_house_energy_total",
                "source": e["house_power"],
                "unit_prefix": "k",
                "unit_time": "h",
                "round": 3,
                "method": "left",
                "max_sub_interval": "00:05:00",
            }
        ],
        "template": [{"sensor": sensors}],
    }


# ------------------------------------------------------------------ output
HEADERS = {
    "home": (
        "# Home dashboard (generated by tools/build_home_dashboard.py; edit the mapping file instead)\n"
        f"# Requires the dependency-free custom card {CARD_RESOURCE}\n"
        "# (homeowner/www/thermowatt-power-flow-card.js). Use home_no_custom_card.yaml without it.\n"
    ),
    "native": "# Home dashboard, native power-flow fallback (generated by tools/build_home_dashboard.py)\n",
    "package": (
        "# Optional Home Assistant package (generated by tools/build_home_dashboard.py).\n"
        "# Save as /config/packages/thermowatt_home_energy.yaml. Existing unique IDs are unchanged, so it\n"
        "# upgrades in place; the daily meters and the integration sensor keep their accumulated data.\n"
        "# Daily figures stay 'collecting' until the meters cover a whole local day.\n"
    ),
}


class _PlainDumper(yaml.SafeDumper):
    """No YAML anchors/aliases: shared card dicts are written out in full (clearer to paste/edit)."""

    def ignore_aliases(self, data):
        return True


def _quote_clock_times(dumper, data):
    """Always quote HH:MM[:SS] so no YAML parser can read a time as a number (sexagesimal).

    Home Assistant's dashboard editor reads a plain 07:00:00 as 25200; PyYAML does not (leading zero).
    """
    style = "'" if re.fullmatch(r"\d{1,2}(:\d{2}){1,2}", data) else None
    return dumper.represent_scalar("tag:yaml.org,2002:str", data, style=style)


_PlainDumper.add_representer(str, _quote_clock_times)


def dump(data, key):
    body = yaml.dump(data, Dumper=_PlainDumper, allow_unicode=True, sort_keys=False, width=95)
    return HEADERS[key] + body


def render_profile(mapping_path, private=None):
    mapping = load_mapping(mapping_path, private)
    home, _ = build_dashboard(True, mapping)
    native, _ = build_dashboard(False, mapping)
    return {
        "home": dump(home, "home"),
        "native": dump(native, "native"),
        "package": dump(build_package(mapping), "package"),
    }


def render_all():
    """{relative output path: content} for the homeowner and generic profiles."""
    out = {}
    for profile, mapping_path, prefix in (
        ("homeowner", MAPPING, "homeowner/"),
        ("generic", GENERIC_MAPPING, "homeowner/generic/"),
    ):
        rendered = render_profile(mapping_path)
        for key, content in rendered.items():
            if profile == "generic" and key == "native":
                continue
            out[f"{prefix}{OUTPUT_FILES[key]}"] = content
    return out


def report(mapping_path=None):
    mapping = load_mapping(mapping_path)
    _, ent = build_dashboard(True, mapping)
    _, native_ent = build_dashboard(False, mapping)
    used = {**ent.used, **native_ent.used}
    print("Entities used by the Home dashboard:")
    for eid, source in sorted(used.items()):
        print(f"  {eid}  [{source}]")
    print("\nMappings (status):")
    for group in ("energy", "weather", "doors"):
        node = mapping[group]
        nodes = (
            {group: node}
            if "entity" in node
            else {f"{group}.{k}": v for k, v in node.items() if isinstance(v, dict)}
        )
        for name, value in nodes.items():
            print(f"  {name}: {value['entity'] or '(unmapped)'}  [{value.get('status', '')}]")
    print("  energy.battery_present:", mapping["energy"]["battery_present"])
    print("\nUnresolved mappings:", ", ".join(sorted(set(ent.unresolved))) or "none")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--report", action="store_true")
    parser.add_argument("--mapping", help="build only this mapping file")
    parser.add_argument("--out-dir", help="with --mapping or --private: where to write the outputs")
    parser.add_argument("--private", help="with --out-dir: a private file laid over the mapping")
    args = parser.parse_args()
    if args.private and not args.out_dir:
        parser.error("--private needs --out-dir: never write private details into the repository")
    if args.report:
        report(args.mapping)
        return
    if args.mapping or args.private:
        out_dir = Path(args.out_dir or ".")
        out_dir.mkdir(parents=True, exist_ok=True)
        for key, content in render_profile(args.mapping, args.private).items():
            (out_dir / OUTPUT_FILES[key]).write_text(content, encoding="utf-8", newline="\n")
        return
    for relative, content in render_all().items():
        target = ROOT / relative
        if args.check:
            assert target.read_text(encoding="utf-8") == content, f"{relative} is stale"
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
