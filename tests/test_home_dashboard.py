"""The unified Home dashboard: structure, layout, entities, safe actions, plain-English text, energy."""

from datetime import datetime, timedelta
import importlib.util
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
from zoneinfo import ZoneInfo

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from energy_template_shim import render  # noqa: E402

spec = importlib.util.spec_from_file_location(
    "build_home_dashboard", ROOT / "tools/build_home_dashboard.py"
)
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)

HOBART = ZoneInfo("Australia/Hobart")
MODE = "sensor.thermann_shadow_hot_water_operating_mode"
START = "button.thermann_shadow_start_guest_mode_12_h"
CANCEL = "button.thermann_shadow_cancel_guest_mode"
NO_HOLIDAY = "button.thermann_shadow_cancel_holiday_mode"
HOLD = "button.thermann_shadow_hold_heater_owner_override"
RESUME = "button.thermann_shadow_resume_automatic_control"
ACK = "button.thermann_shadow_acknowledge_controller_fault"
CONTROL = "sensor.thermann_shadow_automatic_control_state"


def walk(node):
    """Every dict in a nested structure."""
    if isinstance(node, dict):
        yield node
        for value in node.values():
            yield from walk(value)
    elif isinstance(node, list):
        for value in node:
            yield from walk(value)


@pytest.fixture(scope="module")
def home():
    return build.build_dashboard(custom=True)


@pytest.fixture(scope="module")
def native():
    return build.build_dashboard(custom=False)


@pytest.fixture(scope="module")
def generic():
    return build.build_dashboard(custom=True, mapping=build.load_mapping(build.GENERIC_MAPPING))


def view(data, path):
    return next(v for v in data["views"] if v["path"] == path)


def stack(data, name, path="bathrooms"):
    """The NATIVE fallback's section for one bathroom (the designed pages use the shared bathroom card)."""
    return next(
        sec
        for sec in view(data, path)["sections"]
        if any(
            c.get("type") == "vertical-stack" and c["cards"][0].get("heading") == name
            for c in sec["cards"]
        )
    )


def page(data, path):
    """The designed page container of a view and its cards by id."""
    card = view(data, path)["cards"][0]
    assert card["type"] == "custom:thermowatt-page"
    return card


def page_cards(data, path):
    return list(page(data, path)["cards"].values())


def hot_status(data):
    """The hot-water status panel card of the designed Hot water page."""
    return page(data, "hot-water")["cards"]["status"]


def rule_actions(data):
    """Every action the custom controls can call, one dict per rule that has one."""
    for item in walk(data):
        if isinstance(item.get("rules"), list):
            for rule in item["rules"]:
                if rule.get("tap"):
                    yield rule["tap"]


# ------------------------------------------------------------------ reproducible + valid
def test_generated_files_are_current():
    for relative, content in build.render_all().items():
        assert (ROOT / relative).read_text(encoding="utf-8") == content, relative


VISIBLE_PATHS = [
    "home",
    "energy",
    "device-energy",
    "hot-water",
    "bathrooms",
    "lights-doors",
    "system",
]


def test_clock_times_are_quoted_in_every_generated_dashboard():
    """A plain 07:00:00 pasted into Home Assistant's raw editor becomes the number 25200."""

    def scalars(node):
        if isinstance(node, yaml.ScalarNode):
            yield node
        elif isinstance(node, yaml.SequenceNode):
            for child in node.value:
                yield from scalars(child)
        elif isinstance(node, yaml.MappingNode):
            for key, value in node.value:
                yield from scalars(key)
                yield from scalars(value)

    seen = 0
    for path in sorted((ROOT / "homeowner").rglob("*.yaml")):
        for node in scalars(yaml.compose(path.read_text(encoding="utf-8"), Loader=yaml.SafeLoader)):
            if re.fullmatch(r"\d{1,2}(:\d{2}){1,2}", node.value):
                seen += 1
                assert node.style, (
                    f"{path.name}:{node.start_mark.line + 1} {node.value} is unquoted"
                )
    assert seen


def test_outputs_are_valid_yaml_with_the_required_views(home, native):
    for relative in build.render_all():
        assert yaml.safe_load((ROOT / relative).read_text(encoding="utf-8")), relative
    for data, _ in (home, native):
        visible = [v for v in data["views"] if v.get("visible") is not False]
        # the final tab order, seven visible tabs and no duplicates
        assert [v["path"] for v in visible] == VISIBLE_PATHS
        assert [v["title"] for v in visible] == [
            "Home",
            "Energy",
            "Device energy",
            "Hot water",
            "Bathrooms",
            "Lights & Doors",
            "System",
        ]
        # the old /lights and /doors links stay valid as hidden views
        hidden = [v for v in data["views"] if v.get("visible") is False]
        assert [v["path"] for v in hidden] == ["lights", "doors"]
    for v in home[0]["views"]:
        if v.get("visible") is False:
            card = v["cards"][0]
            assert card == {
                "type": "custom:thermowatt-redirect-card",
                "to": "lights-doors",
                "label": "Lights & Doors",
            }


SUPPORTED = {
    "grid",
    "heading",
    "markdown",
    "tile",
    "entities",
    "conditional",
    "vertical-stack",
    "horizontal-stack",
    "weather-forecast",
    "history-graph",
    "statistic",
    "custom:thermowatt-power-flow-card",
    "custom:thermowatt-device-energy-card",
    "custom:thermowatt-device-energy-page",
    "custom:thermowatt-panel-card",
    "custom:thermowatt-lights-card",
    "custom:thermowatt-home-page",
    "custom:thermowatt-page",
    "custom:thermowatt-chart-card",
    "custom:thermowatt-controls-card",
    "custom:thermowatt-bathroom-card",
    "custom:thermowatt-doors-card",
    "custom:thermowatt-redirect-card",
    "custom:thermowatt-daily-meter-card",
    "custom:thermowatt-attention-strip",
    "custom:thermowatt-override-card",
    "logbook",
}


def test_every_card_is_a_supported_native_or_declared_card(home, native, generic):
    for data, _ in (home, native, generic):
        for item in walk(data):
            kind = item.get("type")
            if kind in ("line", "area", "step"):
                continue  # a chart series style, not a card type
            if kind and (
                "entity" in item or "cards" in item or "card" in item or "content" in item
            ):
                assert kind in SUPPORTED | {"sections", "panel"}, kind
            if kind == "custom:thermowatt-page":
                # every child of a page container is a declared card, and every layout names real children
                for child in item["cards"].values():
                    assert child["type"] in SUPPORTED, child["type"]
                for layout in item["layouts"].values():
                    ids = list(layout.get("top", [])) + list(layout.get("bottom", []))
                    for column in layout.get("columns", []):
                        ids += column["cards"] if isinstance(column, dict) else column
                    assert set(ids) <= set(item["cards"]), layout
                    assert len(ids) == len(set(ids))
                assert set(item["layouts"]) == {"wide", "mid", "narrow"}
            if kind == "conditional":
                assert item["conditions"] and item["card"]["type"] in SUPPORTED
            if kind == "tile":
                assert item.get("entity"), item  # a tile card without an entity is a config error


AUTOMATIC = "switch.thermann_shadow_automatic_heater_control"
BOOST_ENABLED = "switch.thermann_shadow_enable_optional_solar_boost"
PANEL = "custom:thermowatt-panel-card"
LIGHTS = "custom:thermowatt-lights-card"


def panel_json(card, states, now=None):
    """Render a panel card's template like Home Assistant and return the model the card lays out."""
    result = render(card["template"], states, now or NOW)
    return result if isinstance(result, dict) else json.loads(result)


def test_home_is_one_tablet_fitted_card_in_a_panel_view(home):
    data, _ = home
    h = view(data, "home")
    assert h["type"] == "panel" and len(h["cards"]) == 1
    card = h["cards"][0]
    assert card["type"] == "custom:thermowatt-home-page"
    # energy: animated flow plus today's figures, including solar used directly (package figure)
    assert set(card["flow"]["today"]) == {"solar", "import", "export", "used", "status"}
    assert card["flow"]["today"]["used"] == "sensor.home_solar_used_directly_today"
    assert card["flow"]["today"]["status"] == "sensor.home_energy_status"
    assert card["weather"] == {"entity": "weather.home", "name": "Local weather"}
    tiles = card["tiles"]
    assert [b["name"] for b in tiles["bathrooms"]] == ["Main Bathroom", "Ensuite"]
    assert tiles["lights"]["discover"] is False
    assert [light["entity"] for light in tiles["lights"]["lights"]] == [
        "light.dining_room_light",
        "light.living_room_light",
        "light.bubble_lamp",
    ]
    # grid money: the inverter's verified counters priced by the controller's verified tariff
    cost = card["cost"]
    assert cost["import"] == "sensor.goodwe_inverter_meter_total_energy_import"
    assert cost["export"] == "sensor.goodwe_inverter_meter_total_energy_export"
    assert cost["live_rates"] == device_card(data)["live_rates"]
    # monitoring detail belongs to the dedicated pages, not the everyday page
    assert not {"hot_water", "bathrooms", "lights"} & set(card)
    # the tank temperature appears in one place only: a line of the status strip
    assert set(card["status"]) == {
        "tariff",
        "price",
        "next_change",
        "tank",
        "age",
        "mode",
        "control",
        "fault",
        "override",
        "boost",
        "heater_mode",
        "target",
        "element",
        "tank_path",
        "tariff_path",
    }
    # every line of the strip opens its own page
    paths = {v["path"] for v in data["views"]}
    assert {
        card["status"]["tank_path"],
        card["status"]["tariff_path"],
        card["health"]["path"],
    } <= paths
    text = json.dumps({k: v for k, v in card.items() if k not in ("health", "status")})
    # the towel popup's "cancel drying" is the only controller button Home knows about
    for name in ("main_bathroom", "ensuite"):
        cancel = f"button.tapo_smart_controller_{name}_towel_rail_cancel_drying_schedule"
        assert text.count(cancel) == 1
        text = text.replace(cancel, "")
    for detail in ("humidity", "temperature", "bottom_temperature", "next_cloud_poll", "button."):
        assert detail not in text, detail
    # large display cards: no graphs, entity lists or markdown crowd the main screen
    assert not [c for c in walk(h) if c.get("type") in ("history-graph", "entities", "markdown")]


def test_home_page_tiles_use_only_the_authorised_actions(home, native):
    data, _ = home
    card = view(data, "home")["cards"][0]
    # each bathroom: its own timed manual fan and towel-drying switches only; never a relay or an original device
    for b, name in zip(card["tiles"]["bathrooms"], ("main_bathroom", "ensuite"), strict=True):
        assert b["fan_switch"] == f"switch.tapo_smart_controller_{name}_fan_manual_override"
        assert (
            b["towel_switch"] == f"switch.tapo_smart_controller_{name}_towel_rail_manual_override"
        )
        assert b["fan_running"] == f"binary_sensor.tapo_smart_controller_{name}_fan_running"
        assert (
            b["towel_heating"] == f"binary_sensor.tapo_smart_controller_{name}_towel_rail_heating"
        )
    # no hot water override and no door command on the Home page
    text = json.dumps(card)
    assert START not in text and CANCEL not in text
    assert "cover." not in text and "lock." not in text
    assert card["health"]["path"] == "system" and "attention" in card["health"]["template"]
    # the no-custom-card Home view offers no 12 hour override and its towel rails are status only
    native_home = json.dumps(view(native[0], "home"))
    assert START not in native_home and CANCEL not in native_home
    assert "towel_rail_manual_override" not in native_home
    assert "switch.tapo_smart_controller_main_bathroom_fan_manual_override" in native_home


def test_home_page_tile_entities_exist_in_the_controller_contract(home):
    data, ent = home
    tiles = view(data, "home")["cards"][0]["tiles"]
    ids = [v for b in tiles["bathrooms"] for k, v in b.items() if k not in ("name", "tariff_next")]
    ids += tiles["household"].values()
    ids += [v for k, v in tiles["doors"].items() if k != "path"]
    for eid in ids:
        assert ent.used[eid] == "tapo_smart_controller", eid
    # when the peak ends is the hot water controller's business, the only one that knows it
    for b in tiles["bathrooms"]:
        assert ent.used[b["tariff_next"]] == "thermann_shadow"


def test_tabs_show_text_labels_because_icons_hide_the_title(home, native):
    for data in (home[0], native[0]):
        assert not [v for v in data["views"] if "icon" in v]
        assert all(v["title"] for v in data["views"])


def test_layout_is_responsive_and_uses_no_fixed_pixel_sizes(home):
    data, _ = home
    for v in data["views"]:
        assert v["type"] in ("sections", "panel")
        if v["type"] == "panel":
            assert len(v["cards"]) == 1  # one full-width page card
            continue
        assert v["max_columns"] in (2, 3, 4)
        for sec in v["sections"]:
            assert sec.get("column_span", 1) <= v["max_columns"]
    text = (ROOT / "homeowner/home.yaml").read_text(encoding="utf-8")
    assert "px" not in text.replace("hours_to_show", "")
    for item in walk(data):
        if "grid_options" in item:
            assert 1 <= item["grid_options"]["columns"] <= 12


def test_no_duplicate_fan_tiles(native):
    data, _ = native
    for name in ("Main Bathroom", "Ensuite"):
        tiles = [c for c in walk(stack(data, name)) if c.get("type") == "tile"]
        labels = [t.get("name", "") for t in tiles]
        assert not [n for n in labels if n.startswith("Extraction")]
        assert "Shower" not in labels
        assert len([n for n in labels if n.startswith("Fan:")]) == 4  # one control, four states


# ------------------------------------------------------------------ entities exist
def test_thermowatt_entities_are_real_entity_names(home):
    _, ent = home
    package_dir = ROOT / "custom_components/thermann_shadow"
    source = "".join(p.read_text(encoding="utf-8") for p in package_dir.glob("*.py"))
    for eid, name in ent.thermowatt_names.items():
        # peak times are named from their setting key (settings.py builds the display name)
        assert f'"{name}"' in source or f'"{name.lower().replace(" ", "_")}"' in source, (eid, name)
    # the custom dashboard starts and cancels overrides from the override card;
    # the two buttons still exist and the fallback dashboard still shows them
    assert {HOLD, RESUME, MODE, CONTROL} <= set(ent.used)


def test_tapo_entities_exist_in_the_published_contract(home, native, generic):
    published = json.loads(build.TAPO_CONTRACT.read_text(encoding="utf-8"))
    contract = {**published["entities"], **published["household_entities"]}
    assert published["version"] == "0.6.0"
    for _, ent in (home, native, generic):
        for eid, source in ent.used.items():
            if source == "tapo_smart_controller":
                assert eid in contract, eid


def test_both_bathrooms_use_identical_cards(home):
    data, _ = home
    cards = page(data, "bathrooms")["cards"]
    main, ensuite = cards["b0"], cards["b1"]

    def shape(card):
        text = (
            json.dumps(card)
            .replace("main_bathroom", "X")
            .replace(".main_", ".X_")
            .replace("ensuite", "X")
        )
        text = text.replace("Main Bathroom", "N").replace("Ensuite", "N")
        # the history lanes read each bathroom's ORIGINAL sensors (different entity names by design)
        return text

    assert shape(main) == shape(ensuite)
    # the same card shows both on Home in compact form
    assert {k for k in main} >= {
        "name",
        "humidity",
        "temperature",
        "fan_switch",
        "towel_switch",
        "history",
    }


# ------------------------------------------------------------------ safety of actions
def actions(data):
    for item in walk(data):
        for key in ("tap_action", "icon_tap_action", "hold_action"):
            if key in item:
                yield item[key]


def test_no_garage_or_lock_controls_exist(home, native, generic):
    for data, ent in (home, native, generic):
        text = json.dumps(data).lower()
        for forbidden in (
            "open_cover",
            "close_cover",
            "stop_cover",
            "cover.",
            "lock.lock",
            "lock.unlock",
            "lock.open",
        ):
            assert forbidden not in text
        for eid in ent.used:
            assert not eid.startswith(("cover.", "lock."))
        for action in actions(data):
            target = json.dumps(action.get("target", {}))
            assert "garage" not in target and "door" not in target


def test_only_whitelisted_actions_exist(home):
    data, _ = home
    allowed_buttons = {START, CANCEL, HOLD, RESUME, ACK}
    for action in actions(data):
        kind = action["action"]
        if kind in ("more-info", "none", "navigate"):
            continue
        assert kind == "perform-action"
        service, target = action["perform_action"], action["target"]["entity_id"]
        if service == "button.press":
            assert target in allowed_buttons
            assert action["confirmation"]["text"]  # every heating-related press is confirmed
        elif service in ("switch.turn_on", "switch.turn_off"):
            if target in (AUTOMATIC, BOOST_ENABLED):
                # the integration's own switches; stopping/starting or changing them is always confirmed
                assert action["confirmation"]["text"]
            else:
                assert target.startswith("switch.tapo_smart_controller_")
                assert target.endswith("_manual_override")
        elif service == "automation.toggle":
            assert target in ("automation.evening_lights_on", "automation.evening_lights_off")
            assert action["confirmation"]["text"]
        else:
            assert service == "light.toggle"


def test_dashboard_never_commands_a_physical_relay_or_the_original_devices(home):
    data, ent = home
    originals = {
        e for e, src in ent.used.items() if src == "home_mapping" and e.startswith("switch.")
    }
    assert originals == {
        "switch.main_fan",
        "switch.main_towel_rail",
        "switch.ensuite_fan",
        "switch.ensuite_towel_rail",
    }
    for action in actions(data):
        assert action.get("target", {}).get("entity_id") not in originals


def test_hot_water_override_toggle_is_state_driven_and_confirmed(native):
    data, _ = native
    on, off, unknown, unavailable_now = [
        c
        for c in walk(view(data, "hot-water"))
        if c.get("type") == "conditional" and json.dumps(c["conditions"]).count(MODE) >= 1
    ]
    # holiday / disabled: the controller would refuse, so the tile is inert instead of misleading
    assert unavailable_now["card"]["tap_action"] == {"action": "more-info"}
    assert {c["state"] for c in unavailable_now["conditions"][0]["conditions"]} == {
        "holiday",
        "disabled",
    }
    assert on["conditions"] == [{"condition": "state", "entity": MODE, "state": "guest"}]
    assert on["card"]["color"] == "blue" and off["card"]["color"] == "grey"
    assert on["card"]["tap_action"]["target"]["entity_id"] == CANCEL
    assert off["card"]["tap_action"]["target"]["entity_id"] == START
    assert {c["state_not"] for c in off["conditions"]} == {
        "guest",
        "unavailable",
        "unknown",
        "holiday",
        "disabled",
    }
    assert on["card"]["tap_action"]["confirmation"] and off["card"]["tap_action"]["confirmation"]
    assert unknown["card"]["tap_action"] == {"action": "more-info"}
    assert unknown["card"]["color"] == "grey"


def test_hot_water_view_has_one_override_control_and_one_hold_resume_control(native):
    data, _ = native
    hot = view(data, "hot-water")
    pressed = [
        a["target"]["entity_id"] for a in actions(hot) if a.get("perform_action") == "button.press"
    ]
    # one state-aware control each (a tile has the card and icon action): no duplicate big buttons
    assert sorted(set(pressed)) == sorted([START, CANCEL, HOLD, RESUME, NO_HOLIDAY])
    assert not [c for c in walk(hot) if c.get("type") == "button"]
    held, active, inert = [
        c for c in walk(hot) if c.get("type") == "conditional" and CONTROL in json.dumps(c)
    ]
    assert held["card"]["tap_action"]["target"]["entity_id"] == RESUME
    assert active["card"]["tap_action"]["target"]["entity_id"] == HOLD
    assert (
        held["card"]["tap_action"]["confirmation"] and active["card"]["tap_action"]["confirmation"]
    )
    assert inert["card"]["tap_action"] == {"action": "more-info"}
    not_states = {c["state_not"] for c in inert["conditions"]}
    assert {"owner_override", "observing", "parked", "confirming"} <= not_states  # NOT inert
    assert "fault_locked" not in not_states and "disabled" not in not_states


def test_settings_navigation_is_compact_and_correct(home, native):
    paths = {
        "/config/integrations/integration/thermann_shadow",
        "/config/integrations/integration/tapo_smart_controller",
    }
    assert {
        a["navigation_path"] for a in actions(native[0]) if a.get("action") == "navigate"
    } == paths
    designed = {a["path"] for c in walk(home[0]) for a in c.get("actions", [])}
    assert designed == paths  # navigation only: each integration's own settings page


# ------------------------------------------------------------------ bathroom toggles
def bathroom_toggles(data, name="Main Bathroom"):
    branches = [c for c in walk(stack(data, name)) if c.get("type") == "conditional"]
    assert len(branches) == 8  # four states each for the fan and the towel rail
    return branches[:4], branches[4:]


def test_toggle_state_reflects_actual_physical_state_not_the_request(native):
    data, _ = native
    fan, towel = bathroom_toggles(data)
    for card in fan:
        assert (
            card["card"]["entity"]
            == "binary_sensor.tapo_smart_controller_main_bathroom_fan_running"
        )
        assert card["card"]["state_content"] == "summary"
    assert towel[0]["card"]["entity"].endswith("_towel_rail_heating")


def test_auto_running_is_distinct_from_an_active_manual_request_and_cancel_is_always_possible(
    native,
):
    data, _ = native
    for toggles in bathroom_toggles(data):
        manual, auto, off, _unknown = toggles
        assert manual["card"]["name"].endswith(": manual")
        assert auto["card"]["name"].endswith(": automatic")
        assert off["card"]["name"].endswith(": off")
        # a queued request (still waiting for off-peak) is cancelled whatever the physical state is
        assert [c["state"] for c in manual["conditions"]] == ["on"]
        assert manual["card"]["tap_action"]["perform_action"] == "switch.turn_off"
        assert manual["card"]["color"] == "blue" and auto["card"]["color"] == "blue"
        assert off["card"]["color"] == "grey"
        for card in (auto, off):
            assert card["card"]["tap_action"]["perform_action"] == "switch.turn_on"
            assert card["conditions"][0]["state"] == "off"


def test_toggles_are_inert_when_the_request_or_actual_state_is_unknown(native):
    data, _ = native
    for toggles in bathroom_toggles(data):
        _manual, auto, off, unknown = toggles
        assert unknown["card"]["tap_action"] == {"action": "more-info"}
        assert unknown["card"]["color"] == "grey"
        assert unknown["conditions"][0]["state_not"] == "on"
        inner = unknown["conditions"][1]["conditions"]
        assert {c["state"] for c in inner} == {"unavailable", "unknown"} and len(inner) == 4
        for card in (auto, off):
            assert card["conditions"][0]["state"] == "off"  # only a KNOWN off request switch acts


def test_starting_towel_heating_is_confirmed(native):
    data, _ = native
    _, towel = bathroom_toggles(data)
    for card in towel[1:3]:
        assert card["card"]["tap_action"]["confirmation"]["text"]


def test_bathroom_history_uses_original_entities_and_relays(home, generic):
    def lanes(data, key):
        history = page(data, "bathrooms")["cards"][key]["history"]
        return [[s["entity"] for s in lane["series"]] for lane in history["lanes"]]

    assert lanes(home[0], "b0") == [
        ["sensor.main_temp_humidity"],
        ["sensor.main_temp_temperature"],
        ["switch.main_fan", "switch.main_towel_rail"],
    ]
    assert lanes(home[0], "b1")[2] == ["switch.ensuite_fan", "switch.ensuite_towel_rail"]
    # the generic profile has no original entities, so it falls back to the controller's own sensors
    assert lanes(generic[0], "b0")[0] == ["sensor.tapo_smart_controller_main_bathroom_humidity"]


# ------------------------------------------------------------------ hot water text
SHIM_ENTITIES = {
    "sensor.thermann_shadow_bottom_temperature": "52.44",
    "sensor.thermann_shadow_status_age": "7",
    "sensor.thermann_shadow_thermann_mode": "Manual",
    "sensor.thermann_shadow_thermann_target": "62.0",
    "sensor.thermann_shadow_desired_thermostat_temperature": "62.0",
    MODE: "automatic",
    "sensor.thermann_shadow_current_tariff": "off_peak",
    "sensor.thermann_shadow_solar_boost_status": "idle",
    "sensor.thermann_shadow_next_intended_action": "wait_for_off_peak",
    "sensor.thermann_shadow_next_cloud_poll": "2026-11-22T14:30:00+11:00",
    "sensor.home_last_successful_poll": "2026-11-22T14:05:00+11:00",
    "sensor.thermann_shadow_guest_mode_ends": "unknown",
}
NOW = datetime(2026, 11, 22, 14, 10, tzinfo=HOBART)


def hot_water_text(**changes):
    states = {**SHIM_ENTITIES, **changes}
    card = view(build.build_dashboard(custom=False)[0], "home")["sections"][2]["cards"][0]
    return render(card["content"], states, NOW)


def test_hot_water_summary_is_compact_and_plain_english():
    text = hot_water_text()
    assert text.splitlines()[0] == "# 52.4 °C"
    assert "updated 7 min ago" in text and "last poll 14:05" in text
    assert "**Heater** Manual · confirmed target 62 °C" in text
    assert "requested" not in text  # identical reported/desired values are shown once
    assert "**Control** Automatic" in text and "**Tariff** Off-peak" in text
    assert "**Solar boost** Idle" in text and "**Next** Wait for off peak" in text
    assert "next poll 14:30" in text
    assert "Override ends" not in text  # never "Unknown" during normal automatic operation
    assert "unknown" not in text.lower()
    assert len(text.splitlines()) <= 8


def test_reported_and_desired_targets_both_show_when_they_differ():
    text = hot_water_text(**{"sensor.thermann_shadow_desired_thermostat_temperature": "45.0"})
    assert "confirmed target 62 °C · requested 45 °C" in text


def test_override_expiry_shows_only_while_an_override_is_active():
    active = hot_water_text(
        **{MODE: "guest", "sensor.thermann_shadow_guest_mode_ends": "2026-11-23T02:10:00+11:00"}
    )
    assert "**Control** Override" in active and "**Override ends** 02:10" in active


def test_missing_values_show_a_dash_never_a_guess():
    text = hot_water_text(
        **{
            "sensor.thermann_shadow_bottom_temperature": "unavailable",
            "sensor.thermann_shadow_status_age": "unknown",
            "sensor.home_last_successful_poll": "unavailable",
            MODE: "unavailable",
        }
    )
    assert text.splitlines()[0] == "# —"
    assert "age unknown" in text and "last poll —" in text and "**Control** —" in text


def test_hot_water_diagnostics_show_plain_english_not_internal_codes():
    card = [
        c
        for c in walk(view(build.build_dashboard(custom=False)[0], "hot-water"))
        if c.get("type") == "markdown" and "Why this decision" in c["content"]
    ][0]
    states = {
        "sensor.thermann_shadow_current_heating_plan": "Heat to 62 °C before 16:00",
        "sensor.thermann_shadow_next_intended_action": "wait_for_off_peak",
        "sensor.thermann_shadow_next_heating_start": "2026-11-22T23:00:00+11:00",
        "sensor.thermann_shadow_solar_boost_status": "no_qualified_session",
        "sensor.thermann_shadow_decision_code": {
            "state": "peak_no_grid_heating",
            "attributes": {"why": "Peak tariff period. No grid heating."},
        },
        "sensor.thermann_shadow_last_command_result": "confirmed",
        "sensor.thermann_shadow_cloud_requests_in_last_24_hours": "31",
    }
    text = render(card["content"], states, NOW)
    assert "_" not in text  # no internal identifiers
    assert "**Next action** Wait for off peak" in text and "**Next heating start** 23:00" in text
    assert "**Why this decision** Peak tariff period. No grid heating." in text
    blank = render(card["content"], {}, NOW)
    assert "—" in blank and "none planned" in blank  # missing values are dashes, not guesses


def test_system_status_uses_plain_english_without_hiding_faults():
    card = [
        c
        for c in walk(view(build.build_dashboard(custom=False)[0], "system"))
        if c.get("type") == "markdown"
    ][0]
    base = {
        "sensor.thermann_shadow_controller_fault": "none",
        "sensor.thermann_shadow_cloud_health": "ok",
        CONTROL: "observing",
        "sensor.tapo_smart_controller_electricity_tariff_status": "off_peak",
        "sensor.tapo_smart_controller_active_health_warnings": "0",
        "binary_sensor.tapo_smart_controller_controller_health_problem": "off",
        "binary_sensor.tapo_smart_controller_simulation_mode_active": "off",
    }
    ok = render(card["content"], base, NOW)
    assert "Cloud connection: Connected" in ok and "No problems detected" in ok
    assert "Observing: checking the heater before acting" in ok
    assert "Tariff read by the controller: Off-peak" in ok and "Live control" in ok
    assert "off_peak" not in ok and "lock_integration" not in ok
    bad = render(
        card["content"],
        {
            **base,
            "sensor.thermann_shadow_controller_fault": "off_restoration_unconfirmed",
            "sensor.thermann_shadow_cloud_health": "auth_locked",
            CONTROL: "fault_locked",
            "binary_sensor.tapo_smart_controller_controller_health_problem": "on",
            "binary_sensor.tapo_smart_controller_simulation_mode_active": "on",
        },
        NOW,
    )
    assert "Heating control problem: Off restoration unconfirmed" in bad  # a fault stays a fault
    assert "Sign-in locked" in bad and "Fault: needs acknowledgement" in bad
    assert "Problem reported" in bad and "Simulation: no devices are switched" in bad
    unknown = render(
        card["content"], {**base, "sensor.thermann_shadow_controller_fault": "unavailable"}, NOW
    )
    assert "Heating control problem: Unknown" in unknown  # unknown is never shown as healthy


# ------------------------------------------------------------------ doors
def test_doors_card_is_monitoring_only_and_reads_the_contacts(home):
    card = page(home[0], "lights-doors")["cards"]["doors"]
    assert card["type"] == "custom:thermowatt-doors-card"
    assert card["garage_position"] == "sensor.tapo_smart_controller_garage_door_position"
    assert card["front_open"] == "binary_sensor.tapo_smart_controller_front_door_open"
    assert card["garage_contact"] == "binary_sensor.garage_door"
    assert card["front_contact"] == "binary_sensor.front_door_door"
    assert not list(actions(view(home[0], "lights-doors")))  # read only: no tap action of any kind
    assert not [a for a in rule_actions(card)]
    js = (ROOT / "homeowner/www/thermowatt-power-flow-card.js").read_text(encoding="utf-8")
    doors = js[js.index("class ThermowattDoorsCard") : js.index("class ThermowattWeatherCard")]
    for forbidden in ("callService", "button.press", "cover.", "lock."):
        assert forbidden not in doors, forbidden
    assert "closed does not mean locked" in doors and "does not show the door fully open" in doors


# ------------------------------------------------------------------ mappings
def test_homeowner_profile_is_fully_mapped_and_verified(home):
    data, ent = home
    mapping = ent.mapping
    assert mapping["profile"] == "homeowner" and mapping["energy"]["battery_present"] is False
    assert mapping["weather"] == {"entity": "weather.home", "status": "verified"}
    # no pinned names: every tile follows the name Home Assistant has, so a rename in Tapo carries through
    assert not [light for light in mapping["lights"]["household"] if "name" in light]
    assert ent.unresolved == []
    assert "mapping needed" not in json.dumps(data)
    weather = view(data, "home")["cards"][0]["weather"]
    assert weather == {"entity": "weather.home", "name": "Local weather"}
    # only the listed household lights: nothing is added by discovery
    lights = next(c for c in walk(data) if c.get("type") == LIGHTS)
    assert lights["discover"] is False and lights["exclude_label"] == "hide_from_dashboard"
    assert [light["entity"] for light in lights["lights"]] == [
        "light.dining_room_light",
        "light.living_room_light",
        "light.bubble_lamp",
    ]
    assert "exclude" not in lights and "names" not in lights
    assert not [light for light in lights["lights"] if "name" in light]


def test_lights_exclusions_come_from_the_mapping():
    mapping = build.load_mapping()
    mapping["lights"]["exclude"] = ["light.guest_lamp"]
    mapping["lights"]["exclude_label"] = "not_on_dashboard"
    data, _ = build.build_dashboard(True, mapping)
    lights = next(c for c in walk(data) if c.get("type") == LIGHTS)
    assert (
        lights["exclude"] == ["light.guest_lamp"] and lights["exclude_label"] == "not_on_dashboard"
    )
    # without a household list the lights are discovered at run time, unless discovery is off
    del mapping["lights"]["household"]
    found, _ = build.build_dashboard(True, mapping)
    assert next(c for c in walk(found) if c.get("type") == LIGHTS)["discover"] is True
    mapping["lights"]["discover"] = False
    off, _ = build.build_dashboard(True, mapping)
    assert next(c for c in walk(off) if c.get("type") == LIGHTS)["discover"] is False
    mapping["lights"]["household"] = [{"entity": "sensor.not_a_light"}]
    with pytest.raises(ValueError):
        build.build_dashboard(True, mapping)


def test_the_no_custom_card_fallback_shows_the_named_lights_as_native_tiles(native):
    data, _ = native
    tiles = [
        c
        for c in walk(data)
        if c.get("type") == "tile" and c.get("entity", "").startswith("light.")
    ]
    assert {t["entity"] for t in tiles} == {
        "light.dining_room_light",
        "light.living_room_light",
        "light.bubble_lamp",
    }
    for item in tiles:
        assert item["features"] == [{"type": "light-brightness"}]
        assert item["tap_action"]["perform_action"] == "light.toggle"


def test_generic_profile_assumes_nothing_about_this_household(generic):
    data, ent = generic
    mapping = ent.mapping
    assert mapping["profile"] == "generic"
    assert mapping["energy"]["battery_present"] == "unknown"
    assert mapping["weather"]["entity"] == "" and mapping["lights"]["names"] == {}
    assert sorted(set(ent.unresolved)) == [
        "device_energy.rates",
        "weather",
    ]  # lights are discovered
    text = json.dumps(data)
    assert "weather.home" not in text and "light.dining_room_light" not in text
    assert "binary_sensor.garage_door" not in text
    package = build.build_package(build.load_mapping(build.GENERIC_MAPPING))
    status = next(
        i for i in package["template"][0]["sensor"] if i["unique_id"] == "home_energy_status"
    )
    assert "{% if not false %}battery_unconfirmed" in status["state"]


def test_a_custom_profile_can_be_built_without_touching_the_committed_outputs(tmp_path):
    mapping = build.load_mapping()
    mapping["profile"] = "custom"
    mapping["weather"]["entity"] = "weather.elsewhere"
    path = tmp_path / "mine.yaml"
    path.write_text(yaml.safe_dump(mapping), encoding="utf-8")
    rendered = build.render_profile(path)
    assert "weather.elsewhere" in rendered["home"] and "weather.home" not in rendered["home"]


def test_private_details_come_from_a_file_outside_the_repository(tmp_path):
    path = tmp_path / "dashboard.private.yaml"
    path.write_text("place: Somewhere\n", encoding="utf-8")
    public, private = build.render_profile(build.MAPPING), build.render_profile(None, path)
    assert public["package"] == private["package"]
    for key in ("home", "native"):
        assert private[key] == public[key].replace("name: Local weather\n", "name: Somewhere\n")
        assert private[key] != public[key]
    path.write_text("plaice: Somewhere\n", encoding="utf-8")
    with pytest.raises(SystemExit, match="plaice"):
        build.render_profile(None, path)


def test_power_flow_uses_verified_measured_entities_and_native_fallback_has_no_custom_card(
    home, native
):
    data, _ = home
    card = next(c for c in walk(data) if c.get("type") == "custom:thermowatt-power-flow-card")
    assert card["solar_entity"] == "sensor.home_energy_solar_power"
    assert card["house_entity"] == "sensor.home_energy_household_power"
    assert card["grid_entity"] == "sensor.home_energy_grid_power"
    assert card["grid_export_positive"] is False
    assert card["source_entity"] == "sensor.home_energy_source"
    assert "custom:" not in json.dumps(native[0])
    assert "em_" not in json.dumps(data)


# ------------------------------------------------------------------ energy package
GRID = "sensor.home_energy_grid_power"
PV = "sensor.home_energy_solar_power"
HOUSE = "sensor.home_energy_household_power"
SOLAR_TODAY = "sensor.goodwe_inverter_today_s_pv_generation"
IMPORT_TOTAL = "sensor.goodwe_inverter_meter_total_energy_import"
EXPORT_TOTAL = "sensor.goodwe_inverter_meter_total_energy_export"
IMPORT_METER = "sensor.home_grid_import_meter"
EXPORT_METER = "sensor.home_grid_export_meter"
CONSUMPTION_METER = "sensor.home_consumption_meter"
STATUS = "sensor.home_energy_status"
MIDNIGHT = datetime(2026, 11, 22, 0, 0, tzinfo=HOBART)
DAY_NOW = datetime(2026, 11, 22, 10, 0, tzinfo=HOBART)


def owner_package(**energy):
    mapping = build.load_mapping()
    mapping["energy"].update(energy)
    return {i["unique_id"]: i for i in build.build_package(mapping)["template"][0]["sensor"]}


def counter(state, unit="kWh", klass="total_increasing", age=60):
    attrs = {"unit_of_measurement": unit}
    if klass:
        attrs["state_class"] = klass
    return {"state": state, "attributes": attrs, "age": age}


def meter(state, reset, valid=True):
    return {
        "state": state,
        "attributes": {"last_reset": reset.isoformat(), "last_valid_state": 3.0 if valid else None},
    }


def day(solar="20.0", export="12.5", imp="3.0", cons="11.0", reset=MIDNIGHT, **over):
    states = {
        SOLAR_TODAY: counter(solar, klass=None),
        IMPORT_TOTAL: counter("1000"),
        EXPORT_TOTAL: counter("500"),
        HOUSE: {"state": "800"},
        EXPORT_METER: meter(export, reset),
        IMPORT_METER: meter(imp, reset),
        CONSUMPTION_METER: meter(cons, reset),
    }
    states.update(over)
    return states


def status_of(states, now=DAY_NOW, package=None):
    item = (package or owner_package())["home_energy_status"]
    return render(item["state"], states, now)


def value(unique, states, now=DAY_NOW, package=None):
    package = package or owner_package()
    states = {**states, STATUS: status_of(states, now, package)}
    item = package[unique]
    available = render(item["availability"], states, now) if "availability" in item else True
    return available, (render(item["state"], states, now) if available else None)


def test_kw_conversion_directions_and_three_decimals():
    # Shared Home Energy selector grid power is import-positive: -2923 W = exporting 2.923 kW.
    states = {PV: {"state": "4123"}, HOUSE: {"state": "1200"}, GRID: {"state": "-2923"}}
    assert value("home_solar_power_kw", states) == (True, 4.123)
    assert value("home_house_power_kw", states) == (True, 1.2)
    assert value("home_grid_export_kw", states) == (True, 2.923)
    assert value("home_grid_import_kw", states) == (True, 0.0)
    assert value("home_grid_state", states) == (True, "Grid Export")
    importing = {PV: {"state": "800"}, HOUSE: {"state": "3000"}, GRID: {"state": "2200"}}
    assert value("home_grid_import_kw", importing) == (True, 2.2)
    assert value("home_grid_state", importing) == (True, "Grid Import")


def test_night_zero_and_idle_flows():
    assert value("home_grid_state", {GRID: {"state": "400"}}) == (True, "Grid Import")
    assert value("home_solar_power_kw", {PV: {"state": "0"}}) == (True, 0.0)
    assert value("home_grid_state", {GRID: {"state": "3"}}) == (True, "Grid Idle")
    assert value("home_grid_state", {GRID: {"state": "0"}}) == (True, "Grid Idle")


@pytest.mark.parametrize("bad", ["unavailable", "unknown", "not_a_number"])
def test_unavailable_readings_are_never_converted_to_zero(bad):
    states = {PV: {"state": bad}, HOUSE: {"state": bad}, GRID: {"state": bad}}
    for unique in (
        "home_solar_power_kw",
        "home_house_power_kw",
        "home_grid_import_kw",
        "home_grid_export_kw",
        "home_grid_state",
    ):
        assert value(unique, states)[0] is False
    assert value("home_grid_state", {})[0] is False


def test_full_day_figures_are_measured_and_consistent():
    states = day()
    assert status_of(states) == "ready"
    assert value("home_solar_used_directly_today", states) == (True, 7.5)
    assert value("home_self_consumption_today", states) == (True, 38.0)
    assert value("home_grid_export_today", states) == (True, 12.5)
    assert value("home_grid_import_today", states) == (True, 3.0)
    # household = solar + import - export from the inverter counters (a measured balance)
    assert value("home_consumption_today", states) == (True, 10.5)
    # the integrated-power figure is a separate, labelled estimate
    assert value("home_consumption_estimate_today", states) == (True, 11.0)
    item = owner_package()["home_consumption_estimate_today"]
    assert "estimate" in item["attributes"]["basis"]


def test_first_day_collecting_withholds_figures_with_an_explanation_state():
    """Meters created mid-day (or not yet fed) hold only part of the day."""
    installed = datetime(2026, 11, 22, 8, 30, tzinfo=HOBART)
    states = day(solar="10.0", export="0.0", reset=installed)
    assert status_of(states) == "collecting_first_day"
    for unique in (
        "home_solar_used_directly_today",
        "home_self_consumption_today",
        "home_grid_export_today",
        "home_grid_import_today",
        "home_consumption_today",
    ):
        assert value(unique, states)[0] is False, unique
    # a never-initialised meter (unknown, last_valid_state None) is "collecting", not a failure
    fresh = day(**{EXPORT_METER: meter("unknown", MIDNIGHT, valid=False)})
    assert status_of(fresh) == "collecting_first_day"
    assert value("home_solar_used_directly_today", fresh)[0] is False


def test_midnight_rollover_and_stale_previous_day_resets():
    just_reset = MIDNIGHT + timedelta(seconds=5)
    assert status_of(day(reset=just_reset)) == "ready"
    assert status_of(day(reset=MIDNIGHT + timedelta(seconds=90))) == "ready"  # late scheduler
    assert status_of(day(reset=MIDNIGHT - timedelta(seconds=20))) == "ready"  # clock skew
    # a meter first installed at 00:09, or last reset at 23:55 the day before, does NOT hold a whole day
    assert status_of(day(reset=MIDNIGHT + timedelta(minutes=9))) == "collecting_first_day"
    assert status_of(day(reset=MIDNIGHT - timedelta(minutes=5))) == "collecting_first_day"
    assert status_of(day(reset=MIDNIGHT + timedelta(minutes=3))) == "collecting_first_day"
    # a missed midnight reset leaves yesterday's reset time: NOT today's coverage
    assert status_of(day(reset=MIDNIGHT - timedelta(days=1))) == "collecting_first_day"
    assert status_of(day(reset=MIDNIGHT - timedelta(hours=2))) == "collecting_first_day"
    assert status_of(day(reset=MIDNIGHT + timedelta(hours=2))) == "collecting_first_day"
    # right after rollover, before the meters have reset, today's figures are not claimed
    just_after = MIDNIGHT + timedelta(minutes=1)
    assert (
        status_of(day(reset=MIDNIGHT - timedelta(days=1)), now=just_after) == "collecting_first_day"
    )


def test_daylight_saving_changeover_day_still_resets_at_local_midnight():
    """Hobart DST starts Sunday 4 Oct 2026 at 02:00: midnight itself is unaffected."""
    dst_day = datetime(2026, 10, 4, 0, 0, tzinfo=HOBART)
    now = datetime(2026, 10, 4, 15, 0, tzinfo=HOBART)
    assert now.utcoffset() == timedelta(hours=11) and dst_day.utcoffset() == timedelta(hours=10)
    assert status_of(day(reset=dst_day), now=now) == "ready"
    assert status_of(day(reset=dst_day - timedelta(days=1)), now=now) == "collecting_first_day"
    # end of DST: Sunday 5 April 2026 at 03:00 clocks go back
    end_day = datetime(2026, 4, 5, 0, 0, tzinfo=HOBART)
    after = datetime(2026, 4, 5, 15, 0, tzinfo=HOBART)
    assert status_of(day(reset=end_day), now=after) == "ready"


def test_export_exceeding_generation_is_withheld_never_negative_or_clamped():
    for export in ("20.01", "20.05", "25.0"):  # even a hair over generation is refused
        states = day(solar="20.0", export=export)
        assert status_of(states) == "inconsistent"
        for unique in (
            "home_solar_used_directly_today",
            "home_self_consumption_today",
            "home_consumption_today",
        ):
            assert value(unique, states)[0] is False
    equal = day(solar="20.0", export="20.0")
    assert value("home_solar_used_directly_today", equal) == (True, 0.0)
    assert value("home_self_consumption_today", equal) == (True, 0.0)


def test_derived_values_are_always_physically_meaningful():
    for solar, export, imp in (("20", "0", "5"), ("1.0", "1.0", "9"), ("33.3", "30.1", "0")):
        states = day(solar=solar, export=export, imp=imp)
        used = value("home_solar_used_directly_today", states)[1]
        pct = value("home_self_consumption_today", states)[1]
        cons = value("home_consumption_today", states)[1]
        assert used >= 0 and 0 <= pct <= 100 and cons >= used


def test_too_little_generation_withholds_the_percentage_only():
    states = day(solar="0.2", export="0.0")
    assert value("home_self_consumption_today", states)[0] is False
    assert value("home_solar_used_directly_today", states) == (True, 0.2)


@pytest.mark.parametrize(
    "broken",
    [
        {SOLAR_TODAY: counter("unavailable", klass=None)},
        {IMPORT_TOTAL: counter("unavailable")},
        {EXPORT_TOTAL: counter("unknown")},
        {IMPORT_TOTAL: counter("1000", unit="Wh")},  # wrong unit: not a kWh counter
        {EXPORT_TOTAL: counter("-3")},  # a counter cannot be negative
        {IMPORT_TOTAL: counter("1000", age=7200)},  # not recently reported
        {EXPORT_TOTAL: counter("500", age=7200)},
        {SOLAR_TODAY: counter("20.0", klass=None, age=7200)},
    ],
)
def test_invalid_or_stale_sources_are_unavailable_not_zero(broken):
    states = day(**broken)
    assert status_of(states) == "sources_unavailable"
    for unique in (
        "home_solar_used_directly_today",
        "home_self_consumption_today",
        "home_consumption_today",
        "home_grid_import_today",
        "home_grid_export_today",
    ):
        assert value(unique, states)[0] is False


def test_a_counter_declared_as_a_non_cumulative_measurement_is_rejected():
    for lifetime in (IMPORT_TOTAL, EXPORT_TOTAL):
        states = day(**{lifetime: counter("500", klass="measurement")})
        assert status_of(states) == "sources_unavailable"
    for klass in ("total", "total_increasing"):
        assert status_of(day(**{EXPORT_TOTAL: counter("500", klass=klass)})) == "ready"
    # the inverter's daily generation counter keeps its legitimate characteristics (no class required)
    assert status_of(day(**{SOLAR_TODAY: counter("20.0", klass="total_increasing")})) == "ready"


def test_status_states_the_availability_limitation_it_cannot_detect():
    attrs = owner_package()["home_energy_status"]["attributes"]
    assert "offline" in attrs["limitation"] and "gap" in attrs["limitation"]


def test_a_counter_without_a_state_class_is_still_accepted():
    """utility_meter does not need a state class, so the package must not lock out such a counter."""
    assert status_of(day(**{EXPORT_TOTAL: counter("500", klass=None)})) == "ready"


def test_meter_that_reports_the_string_none_is_not_initialised():
    states = day(
        **{
            EXPORT_METER: {
                "state": "0",
                "attributes": {"last_reset": MIDNIGHT.isoformat(), "last_valid_state": "None"},
            }
        }
    )
    assert status_of(states) == "collecting_first_day"


def test_a_missing_inverter_entity_is_handled():
    for gone in (SOLAR_TODAY, IMPORT_TOTAL, EXPORT_TOTAL):
        states = day()
        del states[gone]
        assert status_of(states) == "sources_unavailable"


def test_battery_unknown_or_present_withholds_derived_figures():
    for flag in ("unknown", True):
        package = owner_package(battery_present=flag)
        states = day()
        assert status_of(states, package=package) == "battery_unconfirmed"
        for unique in ("home_solar_used_directly_today", "home_consumption_today"):
            assert value(unique, states, package=package)[0] is False
    assert build.load_mapping()["energy"]["battery_present"] is False  # owner-confirmed


def test_estimate_requires_a_full_day_and_fresh_power():
    assert value("home_consumption_estimate_today", day(cons="9"))[0] is True
    partial = datetime(2026, 11, 22, 9, 0, tzinfo=HOBART)
    part = day(**{CONSUMPTION_METER: meter("9", partial)})
    assert value("home_consumption_estimate_today", part)[0] is False
    stale = day(**{HOUSE: {"state": "800", "age": 3600}})
    assert value("home_consumption_estimate_today", stale)[0] is False


def test_daily_meters_keep_their_ids_and_use_measured_sources():
    package = build.build_package()
    meters = package["utility_meter"]
    # unique IDs unchanged: the package upgrades in place and keeps accumulated data. The hot water meter is a new,
    # additive daily meter on the dedicated circuit counter (a counter reset starts a new cycle).
    assert sorted(meters) == [
        "home_consumption_meter",
        "home_grid_export_meter",
        "home_grid_import_meter",
        "home_hot_water_meter",
    ]
    assert meters["home_hot_water_meter"]["source"] == "sensor.hot_water_meter_energy"
    assert all(m["cycle"] == "daily" for m in meters.values())
    assert meters["home_grid_import_meter"]["source"] == IMPORT_TOTAL
    assert meters["home_grid_export_meter"]["source"] == EXPORT_TOTAL
    house = package["sensor"][0]
    assert house["unique_id"] == "home_house_energy_total" and house["max_sub_interval"]
    for forbidden in ("p_pv_forecast", "forecast"):
        assert forbidden not in json.dumps(package)  # EMHASS forecasts are never measurements


def test_template_unique_ids_are_stable_for_an_in_place_upgrade():
    assert {
        "home_solar_power_kw",
        "home_house_power_kw",
        "home_grid_import_kw",
        "home_grid_export_kw",
        "home_grid_state",
        "home_grid_import_today",
        "home_grid_export_today",
        "home_consumption_today",
        "home_solar_used_directly_today",
        "home_self_consumption_today",
    } <= set(owner_package())  # every ID the installed package already created still exists


def test_energy_page_has_the_distribution_graph_charts_and_honest_parts(home):
    p = page(home[0], "energy")
    parts = {
        c.get("part")
        for c in p["cards"].values()
        if c["type"] == "custom:thermowatt-device-energy-card"
    }
    assert parts == {"periods", "energybalance", "energydaily", "energycost", "energyloads"}
    assert all(c["view"] == "energy" for c in p["cards"].values() if "part" in c)
    assert p["cards"]["flow"]["type"] == "custom:thermowatt-power-flow-card"
    power = p["cards"]["power"]
    lane = power["lanes"][0]
    assert [s["label"] for s in lane["series"]] == ["Solar", "Household", "Grid"]
    assert (
        lane["series"][2]["signed"] is True and lane["series"][2]["factor"] == 1
    )  # import positive in this profile
    forecast = p["cards"]["forecast"]
    assert (
        forecast["window"] == "today"
        and forecast["lanes"][0]["series"][1]["entity"] == "sensor.p_pv_forecast"
    )
    assert p["layouts"]["wide"]["top"] == ["periods"]


# ------------------------------------------------------------------ the custom card
def test_power_flow_card_unit_tests():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run(
        [node, "--test", str(ROOT / "tests/js/power_flow_card.test.mjs")],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_card_resource_path_and_documentation_match():
    js = ROOT / "homeowner/www/thermowatt-power-flow-card.js"
    assert js.is_file() and "thermowatt-power-flow-card" in js.read_text(encoding="utf-8")
    assert build.CARD_RESOURCE.endswith(js.name)


# ------------------------------------------------------------------ device energy view
DEVICE_ENERGY_TYPE = "custom:thermowatt-device-energy-card"


def device_card(data):
    """The shared configuration of the Device energy parts (everything but part and view)."""
    card = page(data, "device-energy")["cards"]["periods"]
    return {k: v for k, v in card.items() if k not in ("part", "view")}


def test_device_energy_is_the_third_view(home):
    data, _ = home
    assert [v["path"] for v in data["views"]][:3] == ["home", "energy", "device-energy"]
    assert len(data["views"]) == 9  # seven visible tabs plus the two hidden legacy paths


def test_the_confirmed_tariff_is_listed_once_and_the_controller_stays_the_live_source(home):
    data, _ = home
    card = device_card(data)
    # Aurora Tariff 93, confirmed from the owner's bill; first confirmed day, not an invented start date
    day = "2026-11-04"
    assert card["rates"] == [{"effective_from": day, "offpeak": 0.1702, "peak": 0.361878}]
    assert card["export_rates"] == [{"effective_from": day, "offpeak": 0.09276, "peak": 0.09276}]
    assert card["daily_supply_charge"] == [{"effective_from": day, "per_day": 1.723469}]
    assert card["tariff_store"] is True
    live = card["live_rates"]
    assert live["offpeak"] == "number.thermann_shadow_off_peak_import_price"
    assert live["peak"] == "number.thermann_shadow_peak_import_price"
    assert live["feed_in"] == "sensor.thermann_shadow_configured_feed_in_rate"
    assert live["edit"]["feed_in"] == "number.thermann_shadow_export_compensation"
    assert live["requires"]["sensor.thermann_shadow_tariff_verification"] == "verified"
    assert live["requires"]["select.thermann_shadow_tariff_clock"] == "standard"
    assert live["requires"]["time.thermann_shadow_peak_evening_end"] == "21:00:00"
    # no price lives in the code
    for path in (
        ROOT / "homeowner/www/thermowatt-power-flow-card.js",
        ROOT / "tools/build_home_dashboard.py",
    ):
        text = path.read_text(encoding="utf-8")
        for price in ("0.1702", "0.361878", "0.09276", "1.723469"):
            assert price not in text, (path, price)


def test_fan_towel_and_garage_relays_can_never_be_lights(monkeypatch):
    mapping = build.load_mapping()
    never = build.never_lights(mapping)
    assert {"switch.garage", "switch.main_fan", "switch.ensuite_towel_rail"} <= set(never)
    card = next(c for c in _find(build.build_dashboard(mapping=mapping)[0], build.LIGHTS_CARD))
    assert card["never"] == never
    mapping["lights"]["household"].append({"entity": "switch.main_fan"})
    with pytest.raises(ValueError, match="not lights"):
        build.build_dashboard(mapping=mapping)


def _find(node, kind):
    if isinstance(node, dict):
        if node.get("type") == kind:
            yield node
        for value in node.values():
            yield from _find(value, kind)
    elif isinstance(node, list):
        for value in node:
            yield from _find(value, kind)


def test_a_relay_light_in_the_native_fallback_uses_its_own_domain(monkeypatch):
    mapping = build.load_mapping()
    mapping["lights"]["household"] = [{"entity": "switch.hall_relay", "name": "Hall"}]
    monkeypatch.setattr(build, "load_mapping", lambda *args, **kwargs: mapping)
    data, _ = build.build_dashboard(custom=False)
    text = json.dumps(data)
    assert "switch.toggle" in text and "light-brightness" not in text


def test_dated_prices_and_supply_charges_are_validated(tmp_path):
    assert build._supply_charges([{"effective_from": "2026-07-01", "per_day": 1.2}]) == [
        {"effective_from": "2026-07-01", "per_day": 1.2}
    ]
    assert build._supply_charges(None) == []
    for bad in ({"effective_from": "2026-07-01"}, {"per_day": -1}, {"per_day": "x"}):
        with pytest.raises(ValueError):
            build._supply_charges([bad])


def test_tariff_windows_come_from_the_existing_energy_map_not_a_second_schedule(home):
    data, _ = home
    source = yaml.safe_load(
        (ROOT / "energy_monitoring/entity_map.yaml").read_text(encoding="utf-8")
    )["tariff"]
    tariff = device_card(data)["tariff"]
    assert (
        tariff["clock"] == source["clock"]
        and tariff["utc_offset_hours"] == source["utc_offset_hours"]
    )
    assert tariff["peak_windows"] == [
        {"days": w["days"], "start": w["start"], "end": w["end"]} for w in source["peak_windows"]
    ]
    assert device_card(data)["timezone"] == "Australia/Hobart"


def test_no_device_list_or_device_entity_is_hardcoded(home):
    data, ent = home
    card = device_card(data)
    assert set(card) == {
        "type",
        "tariff",
        "rates",
        "live_rates",
        "export_rates",
        "daily_supply_charge",
        "tariff_store",
        "platforms",
        "history_months",
        "timezone",
        "house",
    }
    assert card["type"] == "custom:thermowatt-device-energy-card"
    # capability based discovery (2 Dec 2026): every integration that meters energy is considered,
    # derived helpers, whole-house sources and controllers are skipped inside the card.
    assert card["platforms"] == "auto"
    assert "exclude" not in card and "include_only" not in card
    text = json.dumps(page_cards(data, "device-energy"))
    # the only entity IDs are the inverter's verified whole-house sources, taken from the mapping
    live = card["live_rates"]  # and the controller tariff settings that price them
    priced = [live["offpeak"], live["peak"], live["feed_in"], *live["requires"]]
    for entity in [*(card["house"][k] for k in ("solar", "import", "export")), *priced]:
        text = text.replace(entity, "")
    assert "sensor." not in text and "switch." not in text
    assert not [e for e, s in ent.used.items() if "device" in s]


def test_device_energy_view_sends_no_commands(home):
    data, _ = home
    assert not list(actions(view(data, "device-energy")))


def test_exclusions_flow_from_the_mapping_into_the_card():
    mapping = build.load_mapping()
    mapping["device_energy"]["exclude"] = ["Dryer"]
    mapping["device_energy"]["exclude_label"] = "no_energy_report"
    data, _ = build.build_dashboard(True, mapping)
    card = device_card(data)
    assert card["exclude"] == ["Dryer"] and card["exclude_label"] == "no_energy_report"


def test_generic_profile_needs_rates_before_showing_costs(generic):
    data, ent = generic
    assert "device_energy.rates" in ent.unresolved
    assert not [
        c
        for c in walk(view(data, "device-energy"))
        if c.get("type") == "custom:thermowatt-device-energy-card"
    ]
    assert "mapping needed" in json.dumps(view(data, "device-energy"))


def test_native_fallback_explains_that_the_card_is_required(native):
    data, _ = native
    text = json.dumps(view(data, "device-energy"))
    assert "needs the Thermowatt card" in text and "custom:" not in text


def test_device_energy_card_has_no_services_polling_or_cloud_calls():
    js = (ROOT / "homeowner/www/thermowatt-power-flow-card.js").read_text(encoding="utf-8")
    block = js[
        js.index("Device energy: <thermowatt-device-energy-card>") : js.index(
            "Dashboard refinement layer"
        )
    ]
    for forbidden in ("callService", "fetch(", "XMLHttpRequest", "WebSocket(", "setInterval"):
        assert forbidden not in block, forbidden
    requests = set(re.findall(r'type: "(recorder/[a-z_]+)"', block))
    assert requests == {"recorder/get_statistics_metadata", "recorder/statistics_during_period"}
    assert "callWS" in block and block.count("hass.callWS(") == 3


def test_device_energy_javascript_unit_tests():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    result = subprocess.run(
        [
            node,
            "--test",
            *sorted(str(path) for path in (ROOT / "tests/js").glob("*.test.mjs")),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize(
    "bad",
    [
        {"effective_from": None, "offpeak": -0.1, "peak": 0.2},
        {"effective_from": None, "offpeak": float("nan"), "peak": 0.2},
        {"effective_from": None, "offpeak": float("inf"), "peak": 0.2},
        {"effective_from": None, "offpeak": 0.1},
        {"effective_from": None, "offpeak": "cheap", "peak": 0.2},
        {"effective_from": "2026-02-30", "offpeak": 0.1, "peak": 0.2},
        {"effective_from": "July 2026", "offpeak": 0.1, "peak": 0.2},
    ],
)
def test_invalid_rate_entries_are_rejected_by_the_generator(bad):
    with pytest.raises(ValueError):
        build._validated_rates([bad])


def test_duplicate_rate_dates_are_rejected_and_valid_schedules_are_kept_as_given():
    with pytest.raises(ValueError):
        build._validated_rates(
            [
                {"effective_from": "2026-07-01", "offpeak": 0.1, "peak": 0.2},
                {"effective_from": "2026-07-01", "offpeak": 0.2, "peak": 0.3},
            ]
        )
    schedule = [
        {"effective_from": None, "offpeak": 0.1419, "peak": 0.1907},
        {"effective_from": "2027-07-01", "offpeak": 0.2, "peak": 0.3},
    ]
    assert build._validated_rates(schedule) == schedule


def test_device_energy_is_one_page_container_with_period_parts(home):
    v = view(home[0], "device-energy")
    assert v["type"] == "panel" and "sections" not in v
    assert [c["type"] for c in v["cards"]] == ["custom:thermowatt-page"]
    parts = {c["part"] for c in page_cards(home[0], "device-energy")}
    assert parts == {
        "periods",
        "devicekpis",
        "ranking",
        "reconcile",
        "devicelist",
        "week",
        "history",
    }
    assert all(c["view"] == "device" for c in page_cards(home[0], "device-energy"))


def test_whole_house_sources_come_from_the_mapping_not_from_code(home):
    data, _ = home
    energy = build.load_mapping()["energy"]
    house = device_card(data)["house"]
    assert house == {
        "solar": energy["solar_today_energy"]["entity"],
        "import": energy["grid_import_total"]["entity"],
        "export": energy["grid_export_total"]["entity"],
        "battery_present": False,  # the owner's confirmed battery-free installation
    }


def test_house_battery_presence_is_passed_through_exactly():
    assert (
        build._house_sources(
            {
                "energy": {
                    "battery_present": False,
                    "grid_import_total": {"entity": "sensor.i", "status": "verified"},
                }
            }
        )["battery_present"]
        is False
    )
    assert (
        build._house_sources(
            {
                "energy": {
                    "battery_present": "unknown",
                    "grid_import_total": {"entity": "sensor.i", "status": "verified"},
                }
            }
        )["battery_present"]
        == "unknown"
    )
    assert (
        build._house_sources(
            {
                "energy": {
                    "battery_present": True,
                    "grid_import_total": {"entity": "sensor.i", "status": "verified"},
                }
            }
        )["battery_present"]
        is True
    )
    assert build._house_sources({"energy": {}}) is None  # nothing mapped: nothing invented


def test_the_balance_never_creates_helpers_pollers_or_new_meters(home):
    """The balance reuses recorder statistics: the energy package is unchanged by it."""
    package = build.build_package(build.load_mapping())
    unique_ids = {i["unique_id"] for i in package["template"][0]["sensor"]}
    assert not any("balance" in unique for unique in unique_ids)
    assert "recorder/statistics_during_period" in (
        ROOT / "homeowner/www/thermowatt-power-flow-card.js"
    ).read_text(encoding="utf-8")


def test_unverified_inverter_mappings_are_never_used_for_the_balance():
    mapping = {
        "energy": {
            "battery_present": False,
            "solar_today_energy": {"entity": "sensor.solar", "status": "verified"},
            "grid_import_total": {"entity": "sensor.import", "status": "owner-confirmed"},
            "grid_export_total": {"entity": "sensor.export", "status": "unverified"},
        }
    }
    house = build._house_sources(mapping)
    assert house == {"solar": "sensor.solar", "import": "sensor.import", "battery_present": False}


# ------------------------------------------------------------------ the display panels (template -> JSON)
HW_STATES = {
    **SHIM_ENTITIES,
}


def test_hot_water_panel_is_large_type_plain_english(home):
    data, _ = home
    card = hot_status(data)
    m = panel_json(card, HW_STATES)
    assert m["title"] == "Hot water" and m["badge"] == {"text": "HA · Automatic", "tone": "info"}
    assert m["hero"] == {
        "label": "Bottom temperature",
        "value": "52.4",
        "unit": "°C",
        "caption": "Updated 7 min ago · last poll 14:05",
    }
    by_label = {s["label"]: s for s in m["stats"]}
    assert (
        by_label["Native heater mode"]["value"] == "Manual"
        and by_label["Native heater mode"]["detail"] == "Confirmed target 62\u00a0°C"
    )
    assert by_label["Tariff"]["value"] == "Off-peak" and by_label["Tariff"]["tone"] == "ok"
    assert by_label["Solar boost"]["value"] == "Idle"
    assert by_label["Next"]["value"] == "Wait for off peak"
    assert by_label["Next"]["detail"] == "Next poll 14:30"
    assert "Override ends" not in by_label  # never "Unknown" during normal automatic operation
    assert "Tank bottom" not in json.dumps(m)
    assert "_" not in json.dumps(m)  # no internal identifiers
    assert m["columns"] == 2


def _hot_water_group_rows(model):
    return {g["title"]: {r["label"]: r for r in g["rows"]} for g in model["groups"]}


def test_hot_water_panel_explains_element_boost_and_controller_from_controller_attributes(home):
    data, ent = home
    ids = {name: eid for eid, name in ent.thermowatt_names.items()}
    card = hot_status(data)
    states = {
        **HW_STATES,
        ids["Hot water measured element state"]: "off",
        ids["Hot water meter quality"]: "missing",
        ids["Measured surplus excluding element"]: "2.4",
        ids["Enable optional solar boost"]: "on",
        ids["Solar boost reason"]: {
            "state": "forecast_doubts_sun_needs_longer_surplus",
            "attributes": {
                "why": "The forecast doubts the sun, so it waits for 30 minutes of surplus."
            },
        },
        ids["Automatic control reason"]: {
            "state": "baseline_45",
            "attributes": {"why": "Holding the 45 degree baseline."},
        },
        ids["Commands in last 24 hours"]: "3",
        ids["Cloud requests in last 24 hours"]: "31",
        ids["Cloud poll interval"]: "1200",
        "sensor.hot_water_meter_power": {
            "state": "0.0",
            "attributes": {"unit_of_measurement": "W"},
        },
        "sensor.home_hot_water_meter": {
            "state": "1.254",
            "attributes": {"unit_of_measurement": "kWh"},
        },
    }
    groups = _hot_water_group_rows(panel_json(card, states))
    assert set(groups) == {"Heating element", "Solar boost", "Controller"}
    element = groups["Heating element"]
    assert element["Element"]["value"] == "Off"
    assert element["Circuit meter reading"]["value"] == "0 W"  # a genuine zero is shown, not hidden
    assert element["Energy today"]["value"] == "1.25 kWh"
    # Qualification is not claimed: the meter is read but not commissioned.
    assert element["Circuit meter"]["value"] == "No circuit meter qualified"
    assert element["Circuit meter"]["tone"] == "warn"
    boost = groups["Solar boost"]
    assert boost["Optional boost"]["value"] == "Allowed"
    assert boost["Why"]["value"].startswith("The forecast doubts the sun")
    assert boost["Surplus before the heater"]["value"] == "2.4 kW"
    ctrl = groups["Controller"]
    assert ctrl["Why the heater is in this state"]["value"] == "Holding the 45 degree baseline."
    assert set(ctrl) == {
        "Why the heater is in this state"
    }  # polling and command counts live on their own card


def test_hot_water_panel_shows_solar_progress_and_the_heaters_own_thermostat(home):
    data, ent = home
    ids = {name: eid for eid, name in ent.thermowatt_names.items()}
    progress = {
        "current_kw": 4.4,
        "lowest_kw": 2.3,
        "required_kw": 3.3,
        "qualified_minutes": 6,
        "needed_minutes": 10,
    }
    states = {
        **HW_STATES,
        ids["Measured surplus excluding element"]: {"state": "4.2", "attributes": progress},
        ids["Solar boost reason"]: {
            "state": "sustained_full_solar_required",
            "attributes": {
                "why": "Waiting for surplus.",
                "blockers": ["needs more surplus", "waiting for probe", "cooling down"],
            },
        },
    }
    groups = _hot_water_group_rows(panel_json(hot_status(data), states))
    boost, element = groups["Solar boost"], groups["Heating element"]
    assert boost["Surplus before the heater"]["value"] == "4.4 kW (needs 3.3)"
    assert boost["Held at that level"]["value"] == "6 of 10 minutes"
    assert boost["Lowest in 10 minutes"]["value"] == "2.3 kW"
    assert boost["Also waiting for"]["value"] == "waiting for probe, cooling down"
    assert (
        element["Heater thermostat"]["value"]
        == (
            "May restart near 54\u00a0°C (about 8° below target). The heater decides when to run. Heating can occur between polls."  # the unit never wraps alone
        )
    )
    assert "Protective pause" not in element
    states[ids["Heater protective pause"]] = "yes"
    paused = _hot_water_group_rows(panel_json(hot_status(data), states))["Heating element"]
    assert paused["Protective pause"]["tone"] == "warn"


def test_hot_water_panel_does_not_show_stale_or_unexpected_units_as_live(home):
    card = hot_status(home[0])
    states = {
        "sensor.hot_water_meter_power": {
            "state": "3.068",
            "attributes": {"unit_of_measurement": "kW"},
        },
        "sensor.home_hot_water_meter": {
            "state": "1.254",
            "age": 172800,
            "attributes": {"unit_of_measurement": "kWh"},
        },
    }
    element = _hot_water_group_rows(panel_json(card, states))["Heating element"]
    assert element["Circuit meter reading"]["value"] == "3068 W"
    assert element["Energy today"]["value"] is None
    states["sensor.hot_water_meter_power"]["age"] = 901
    element = _hot_water_group_rows(panel_json(card, states))["Heating element"]
    assert element["Circuit meter reading"]["value"] is None
    states["sensor.hot_water_meter_power"].update(state="invalid", age=0)
    element = _hot_water_group_rows(panel_json(card, states))["Heating element"]
    assert element["Circuit meter reading"]["value"] is None


def test_hot_water_panel_groups_show_dashes_when_the_controller_is_silent(home):
    data, _ = home
    card = hot_status(data)
    groups = _hot_water_group_rows(panel_json(card, {}))
    for rows in groups.values():
        for label, row in rows.items():
            assert row["value"] is None, label  # never a guessed number or text


def test_hot_water_panel_reported_and_desired_targets_and_override_expiry(home):
    data, _ = home
    card = hot_status(data)
    differ = panel_json(
        card, {**HW_STATES, "sensor.thermann_shadow_desired_thermostat_temperature": "45.0"}
    )
    assert {s["label"]: s for s in differ["stats"]}["Native heater mode"][
        "detail"
    ] == "Confirmed target 62\u00a0°C · requested 45\u00a0°C"
    active = panel_json(
        card,
        {
            **HW_STATES,
            MODE: "guest",
            "sensor.thermann_shadow_guest_mode_ends": "2026-11-23T02:10:00+11:00",
        },
    )
    assert active["badge"] == {"text": "HA · Override", "tone": "warn"}
    assert {s["label"]: s for s in active["stats"]}["Override ends"]["value"] == "02:10"
    later = panel_json(
        card,
        {
            **HW_STATES,
            MODE: "guest",
            "sensor.thermann_shadow_guest_mode_ends": "2026-11-23T02:10:00+11:00",
        },
        datetime(2026, 11, 22, 23, 40, tzinfo=HOBART),
    )
    assert {s["label"]: s for s in later["stats"]}["Override ends"]["detail"] == "2 h 30 min left"
    peak = panel_json(card, {**HW_STATES, "sensor.thermann_shadow_current_tariff": "peak"})
    assert {s["label"]: s for s in peak["stats"]}["Tariff"]["tone"] == "warn"


def test_hot_water_panel_missing_values_are_dashes_never_a_guess(home):
    data, _ = home
    card = hot_status(data)
    m = panel_json(
        card,
        {
            **HW_STATES,
            "sensor.thermann_shadow_bottom_temperature": "unavailable",
            "sensor.thermann_shadow_status_age": "unknown",
            "sensor.home_last_successful_poll": "unavailable",
            MODE: "unavailable",
        },
    )
    assert m["hero"]["value"] is None  # the card shows a dash, not 0
    assert m["hero"]["caption"] == "Age unknown · last poll —"
    assert m["badge"] == {"text": "Status unknown", "tone": "idle"}


def test_diagnostics_panel_shows_plain_english_not_internal_codes(home):
    data, _ = home
    card = next(
        c
        for c in walk(view(data, "hot-water"))
        if c.get("type") == PANEL and "'title': 'Heating plan'" in c["template"]
    )
    states = {
        "sensor.thermann_shadow_current_heating_plan": "Heat to 62 °C before 16:00",
        "sensor.thermann_shadow_next_intended_action": "wait_for_off_peak",
        "sensor.thermann_shadow_next_heating_start": "2026-11-22T23:00:00+11:00",
        "sensor.thermann_shadow_solar_boost_status": "no_qualified_session",
        "sensor.thermann_shadow_decision_code": {
            "state": "peak_no_grid_heating",
            "attributes": {"why": "Peak: no grid heating"},
        },
        "sensor.thermann_shadow_last_command_result": "confirmed",
        "sensor.thermann_shadow_cloud_requests_in_last_24_hours": "31",
    }
    rows = {r["label"]: r["value"] for r in panel_json(card, states)["rows"]}
    assert rows["Next action"] == "Wait for off peak" and rows["Next heating start"] == "23:00"
    assert rows["Why this decision"] == "Peak: no grid heating"
    assert "Cloud requests in 24 h" not in rows  # moved to the Polling and cloud card
    assert "_" not in json.dumps(rows)
    # No frontend decision logic: the sentence comes from the controller's own `why` attribute.
    quiet = panel_json(
        card, {**states, "sensor.thermann_shadow_decision_code": "peak_no_grid_heating"}
    )
    assert {r["label"]: r["value"] for r in quiet["rows"]}["Why this decision"] is None
    blank = {r["label"]: r["value"] for r in panel_json(card, {})["rows"]}
    assert blank["Next heating start"] == "none planned" and blank["Plan"] is None


def test_system_panel_uses_plain_english_and_tones_without_hiding_faults(home):
    data, _ = home
    card = page(data, "system")["cards"]["system"]
    base = {
        "sensor.thermann_shadow_controller_fault": "none",
        "sensor.thermann_shadow_cloud_health": "ok",
        CONTROL: "observing",
        "sensor.tapo_smart_controller_electricity_tariff_status": "off_peak",
        "sensor.tapo_smart_controller_active_health_warnings": "0",
        "binary_sensor.tapo_smart_controller_controller_health_problem": "off",
        "binary_sensor.tapo_smart_controller_simulation_mode_active": "off",
    }

    def rows(states):
        m = panel_json(card, states)
        return {r["label"]: r for g in m["groups"] for r in g["rows"]}

    ok = rows(base)
    assert ok["Cloud connection"]["value"] == "Connected" and ok["Cloud connection"]["tone"] == "ok"
    assert ok["Heating control problem"]["value"] == "No problems detected"
    assert ok["Supervision"]["value"] == "Observing: checking the heater before acting"
    assert ok["Health"]["value"] == "No problems detected (0 active warnings)"
    assert ok["Mode"]["value"] == "Live control" and ok["Mode"]["tone"] == "ok"
    assert ok["Tariff read by the controller"]["value"] == "Off-peak"
    assert "off_peak" not in json.dumps(ok)
    bad = rows(
        {
            **base,
            "sensor.thermann_shadow_controller_fault": "off_restoration_unconfirmed",
            "sensor.thermann_shadow_cloud_health": "auth_locked",
            CONTROL: "fault_locked",
            "binary_sensor.tapo_smart_controller_controller_health_problem": "on",
            "binary_sensor.tapo_smart_controller_simulation_mode_active": "on",
        }
    )
    assert bad["Heating control problem"]["value"] == "Off restoration unconfirmed"
    assert bad["Heating control problem"]["tone"] == "bad"  # a fault stays a fault
    assert (
        bad["Cloud connection"]["tone"] == "bad"
        and "Sign-in locked" in bad["Cloud connection"]["value"]
    )
    assert (
        bad["Supervision"]["value"] == "Fault: needs acknowledgement"
        and bad["Supervision"]["tone"] == "bad"
    )
    assert bad["Health"]["tone"] == "bad" and bad["Health"]["value"].startswith("Problem reported")
    assert bad["Mode"]["tone"] == "warn" and "no devices are switched" in bad["Mode"]["value"]
    unknown = rows({**base, "sensor.thermann_shadow_controller_fault": "unavailable"})
    assert (
        unknown["Heating control problem"]["value"] == "Unknown"
    )  # unknown is never shown as healthy
    assert unknown["Heating control problem"]["tone"] == "idle"
    disabled_fault = rows(
        {
            **base,
            "sensor.thermann_shadow_controller_fault": "command_not_applied",
            CONTROL: "disabled",
        }
    )
    assert disabled_fault["Heating control problem"]["tone"] == "bad"
    assert (
        disabled_fault["Supervision"]["value"]
        == "Automatic control is off (fault needs acknowledgement)"
    )
    assert disabled_fault["Supervision"]["tone"] == "bad"
    acknowledged = rows(
        {
            **base,
            "sensor.thermann_shadow_controller_fault": {
                "state": "none",
                "attributes": {
                    "last_acknowledged_fault": "command_not_applied",
                    "last_acknowledged_at": "2026-11-26T09:45:00+11:00",
                },
            },
            CONTROL: "parked",
        }
    )
    assert acknowledged["Heating control problem"]["value"] == "No problems detected"
    assert acknowledged["Heating control problem"]["tone"] == "ok"
    assert acknowledged["Supervision"]["value"] == "Heater confirmed off"
    assert acknowledged["Supervision"]["tone"] == "ok"
    # a previous acknowledged fault is secondary: its own collapsed group, never mixed into the live rows
    assert acknowledged["Command not applied"]["tone"] == "idle"
    assert "26 Nov 09:45" in acknowledged["Command not applied"]["value"]
    groups = {
        g["title"]: g
        for g in panel_json(
            card,
            {
                **base,
                "sensor.thermann_shadow_controller_fault": {
                    "state": "none",
                    "attributes": {
                        "last_acknowledged_fault": "command_not_applied",
                        "last_acknowledged_at": "2026-11-26T09:45:00+11:00",
                    },
                },
            },
        )["groups"]
    }
    assert groups["Previous acknowledged fault"]["collapsed"] is True
    # the acknowledge control exists once, only while a fault is active, and is confirmed
    ack_controls = [c for c in page(data, "system")["cards"]["ack"]["controls"]]
    assert len(ack_controls) == 1 and ack_controls[0]["optional"] is True
    rule = ack_controls[0]["rules"][0]
    assert {c["state_not"] for c in rule["when"]} == {"none", "unknown", "unavailable"}
    assert rule["tap"]["entity_id"] == ACK and rule["tap"]["confirm"]
    nothing = rows({})
    assert {nothing[k]["tone"] for k in ("Cloud connection", "Supervision", "Health", "Mode")} == {
        "idle"
    }


def test_hot_water_daily_history_uses_only_the_dedicated_energy_meter(home, generic):
    card = page(home[0], "hot-water")["cards"]["daily_energy"]
    boost = card["boost"]
    assert boost["energy"] == card["entity"]
    assert boost["power"] == "sensor.hot_water_meter_power"
    assert boost["grid"] == "sensor.home_energy_grid_power"
    assert boost["pv"] == "sensor.home_energy_solar_power"
    assert boost["batteryFree"] and not boost["exportPositive"]
    assert boost["wanted"] == "sensor.thermann_shadow_policy_wanted_state"
    assert card == {
        "boost": boost,
        "type": "custom:thermowatt-daily-meter-card",
        "entity": "sensor.hot_water_meter_energy",
        "timezone": "Australia/Hobart",
    }
    assert "daily_energy" not in page(generic[0], "hot-water")["cards"]


def test_settings_panel_only_navigates(home):
    data, _ = home
    panel = next(
        c for c in walk(view(data, "system")) if c.get("type") == PANEL and c.get("actions")
    )
    assert [a["path"] for a in panel["actions"]] == [
        "/config/integrations/integration/thermann_shadow",
        "/config/integrations/integration/tapo_smart_controller",
    ]
    assert all(a["path"].startswith("/") for a in panel["actions"])


def test_display_cards_never_call_services_or_poll():
    js = (ROOT / "homeowner/www/thermowatt-power-flow-card.js").read_text(encoding="utf-8")
    panel = js[js.index("class ThermowattPanelCard") : js.index("export function discoverLights")]
    for forbidden in ("callService", "callWS", "fetch(", "setInterval"):
        assert forbidden not in panel, forbidden
    # the lights card sends "all displayed lights off" and a brightness itself; a tap goes through runPlan, which
    # sends one direction to the light's automation (or to the light when it has none)
    lights = js[
        js.index("class ThermowattLightsCard") : js.index(
            'if (typeof customElements !== "undefined") {\n  if (!customElements.get("thermowatt-panel-card"))'
        )
    ]
    assert set(
        re.findall(r'sendDashboardService\(this, this\._hass, ([^,]+), "(\w+)"', lights)
    ) == {
        (
            'domain === "light" ? "light" : "homeassistant"',
            "turn_off",
        ),  # "all displayed lights off": displayed AND on only
        ('"light"', "turn_on"),
    }
    card = js[js.index("class ThermowattLightsCard") : js.index("const BAD_STATES")]
    assert card.count("runPlan(") == 1 and "toggle" not in re.findall(r'"(\w+)"', card)


def test_panel_templates_are_valid_for_every_view(home, generic):
    """Every template renders to a JSON object (or the object Home Assistant parses) with no stray markup."""
    for data, _ in (home, generic):
        for card in walk(data):
            if card.get("type") == PANEL and card.get("template"):
                for states in ({}, SHIM_ENTITIES):
                    model = panel_json(card, states)
                    assert isinstance(model, dict) and model["title"]
                    assert "{{" not in json.dumps(model) and "{%" not in json.dumps(model)


def test_lights_and_doors_page_has_lights_and_doors_only(home):
    """No explanatory panel, no 'not installed' note, no setup links on the everyday page."""
    data, _ = home
    p = page(data, "lights-doors")
    text = json.dumps(p)
    for removed in (
        "two hours before",
        "optional schedule file",
        "Light labels",
        "Edit automations",
    ):
        assert removed not in text
    # the old evening-lights schedule card is gone: the household package has replaced it
    assert set(p["cards"]) == {"lights", "doors"} and "evening_lights" not in text
    lights = p["cards"]["lights"]
    assert (
        lights["type"] == "custom:thermowatt-lights-card"
        and lights["diagnostics"]
        and lights["all_off"]
    )
    assert "grid_options" not in lights
    # discovery troubleshooting stays available, collapsed, inside the lights card
    js = (ROOT / "homeowner/www/thermowatt-power-flow-card.js").read_text(encoding="utf-8")
    assert '<details class="diag" open>' not in js
    assert "Troubleshooting: why some lights are not shown" in js


def test_hot_water_polling_card_shows_age_polls_and_collapses_old_faults(home):
    data, _ = home
    card = page(data, "hot-water")["cards"]["diag"]
    states = {
        **HW_STATES,
        "sensor.thermann_shadow_cloud_poll_interval": "1020",
        "sensor.thermann_shadow_cloud_requests_in_last_24_hours": "81",
        "sensor.thermann_shadow_commands_in_last_24_hours": "4",
        "sensor.thermann_shadow_last_command_result": "confirmed",
        "sensor.thermann_shadow_cloud_health": "ok",
        "sensor.thermann_shadow_controller_fault": {
            "state": "none",
            "attributes": {
                "last_acknowledged_fault": "command_not_applied",
                "last_acknowledged_at": "2026-11-26T23:04:00+11:00",
            },
        },
    }
    m = panel_json(card, states)
    rows = {r["label"]: r for r in m["rows"]}
    assert (
        rows["Heater status age"]["value"] == "7 min" and rows["Heater status age"]["tone"] == "ok"
    )
    assert rows["Poll interval"]["value"] == "17 min"
    assert (
        rows["Cloud requests in 24 h"]["value"] == "81" and rows["Commands in 24 h"]["value"] == "4"
    )
    assert rows["Last command"]["value"] == "Confirmed"
    assert rows["Heating control problem"]["tone"] == "ok"
    # a previous acknowledged fault is secondary (collapsed); an ACTIVE fault is a visible row, never collapsed
    titles = [g["title"] for g in m["groups"]]
    assert titles == [
        "Previous acknowledged fault",
        "Element activity in 24 h",
        "Reported by the heater",
    ]
    assert all(g["collapsed"] for g in m["groups"])
    # An app that reports nothing extra is shown as such, never as "no problem".
    assert {r["value"] for r in m["groups"][2]["rows"]} == {"Not reported"}
    assert m["groups"][0]["collapsed"] is True
    active = panel_json(
        card, {**states, "sensor.thermann_shadow_controller_fault": "command_not_applied"}
    )
    assert {r["label"]: r for r in active["rows"]}["Heating control problem"][
        "tone"
    ] == "bad" and "Previous acknowledged fault" not in [g["title"] for g in active["groups"]]
    stale = panel_json(card, {**states, "sensor.thermann_shadow_status_age": "58"})
    assert {r["label"]: r for r in stale["rows"]}["Heater status age"]["tone"] == "warn"
    blank = {r["label"]: r["value"] for r in panel_json(card, {})["rows"]}
    assert blank["Heater status age"] is None and blank["Last successful poll"] is None


def test_doors_page_keeps_monitoring_only_without_a_paragraph_or_lock_claims(home):
    data, _ = home
    text = json.dumps(view(data, "doors"))
    assert "Monitoring only: no garage" not in text and "physical Tapo button" not in text
    assert "Locked" not in text and "mdi:lock" not in text
    assert "lock" not in json.dumps([a for a in actions(data) if "door" in json.dumps(a).lower()])


# ------------------------------------------------------------------ System health groups (2 Dec 2026)
def system_model(home, **overrides):
    data, ent = home
    panel = next(
        c for c in walk(view(data, "system")) if c.get("type") == "custom:thermowatt-panel-card"
    )
    states = {
        ent.thermowatt("sensor", "Controller fault"): {"state": "none", "attributes": {}},
        ent.thermowatt("sensor", "Cloud health"): "ok",
        ent.thermowatt("sensor", "Automatic control state"): "normal_storage_62",
        ent.tapo("sensor", "Electricity Tariff Status"): "off_peak",
        ent.tapo("sensor", "Active Health Warnings"): "0",
        ent.tapo("binary_sensor", "Controller Health Problem"): "off",
        ent.tapo("binary_sensor", "Simulation Mode Active"): "off",
        "sensor.home_energy_source": {
            "state": "inverter",
            "attributes": {"reason": "primary_valid", "inverter_valid": True, "hk1000_valid": True},
        },
        "sensor.home_energy_data_age": "12",
        "sun.sun": "above_horizon",
        "sensor.hot_water_meter_power": {"state": "0", "age": 8},
        "sensor.aircon_meter_power": {"state": "6", "age": 8},
        "sensor.oven_meter_power": {"state": "0", "age": 8},
        "input_datetime.emhass_forecast_generated": (NOW - timedelta(minutes=12)).isoformat(),
        "sensor.p_pv_forecast": "4200",
    }
    for key, value in overrides.items():
        if value is None:
            states.pop(key, None)
        else:
            states[key] = value
    return panel_json(panel, states)


def rows(model, title):
    return {r["label"]: r for g in model["groups"] if g["title"] == title for r in g["rows"]}


def test_system_page_shows_energy_shelly_and_forecast_health_and_a_single_attention_line(home):
    model = system_model(home)
    titles = [g["title"] for g in model["groups"]]
    assert titles[0] == "Needs attention"
    assert {
        "Energy measurement",
        "Dedicated circuit meters (Shelly)",
        "Solar forecast (EMHASS)",
        "Thermowatt",
        "Tapo Smart Controller",
    } <= set(titles)
    assert rows(model, "Needs attention")["Right now"]["value"] == "Nothing needs attention"
    assert rows(model, "Energy measurement")["Whole-house measurement"]["tone"] == "ok"
    assert (
        rows(model, "Dedicated circuit meters (Shelly)")["Hot water meter"]["value"] == "Reporting"
    )
    assert rows(model, "Solar forecast (EMHASS)")["Solar forecast"]["value"] == "Available"


def test_a_healthy_fallback_is_not_a_failure_but_no_data_is(home):
    fallback = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": "hk1000",
                "attributes": {
                    "reason": "primary_invalid",
                    "inverter_valid": False,
                    "hk1000_valid": True,
                },
            }
        },
    )
    energy = rows(fallback, "Energy measurement")
    assert (
        energy["Whole-house measurement"]["tone"] == "info"
        and "healthy fallback" in energy["Whole-house measurement"]["value"]
    )
    assert rows(fallback, "Needs attention")["Right now"]["value"] == "Nothing needs attention"
    failure = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": "no_data",
                "attributes": {
                    "reason": "both_invalid",
                    "inverter_valid": False,
                    "hk1000_valid": False,
                },
            }
        },
    )
    assert rows(failure, "Energy measurement")["Whole-house measurement"]["tone"] == "bad"
    assert (
        "No whole-house energy measurement"
        in rows(failure, "Needs attention")["Right now"]["value"]
    )


def test_inverter_standby_overnight_is_expected_not_a_warning(home):
    overnight = system_model(
        home,
        **{
            "sun.sun": "below_horizon",
            "sensor.home_energy_source": {
                "state": "hk1000",
                "attributes": {
                    "reason": "primary_invalid",
                    "inverter_valid": False,
                    "hk1000_valid": True,
                },
            },
        },
    )
    inverter = rows(overnight, "Energy measurement")["GoodWe inverter"]
    assert inverter["tone"] == "idle" and "expected" in inverter["value"]
    daytime = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": "hk1000",
                "attributes": {
                    "reason": "primary_invalid",
                    "inverter_valid": False,
                    "hk1000_valid": True,
                },
            }
        },
    )
    assert rows(daytime, "Energy measurement")["GoodWe inverter"]["tone"] == "warn"


def test_an_unavailable_shelly_circuit_is_flagged_and_a_quiet_steady_one_is_only_a_warning(home):
    gone = system_model(home, **{"sensor.hot_water_meter_power": {"state": "unavailable"}})
    assert rows(gone, "Dedicated circuit meters (Shelly)")["Hot water meter"]["tone"] == "bad"
    assert "Hot water meter unavailable" in rows(gone, "Needs attention")["Right now"]["value"]
    quiet = system_model(home, **{"sensor.aircon_meter_power": {"state": "6", "age": 900}})
    row = rows(quiet, "Dedicated circuit meters (Shelly)")["Aircon meter"]
    assert row["tone"] == "warn" and "No report for 15 min" in row["value"]
    assert rows(quiet, "Needs attention")["Right now"]["value"] == "Nothing needs attention"


def test_forecast_health_never_blocks_and_says_so(home):
    stale = system_model(
        home,
        **{
            "input_datetime.emhass_forecast_generated": (NOW - timedelta(minutes=90)).isoformat(),
            "sensor.p_pv_forecast": "unavailable",
        },
    )
    forecast = rows(stale, "Solar forecast (EMHASS)")
    assert forecast["Forecast last updated"]["tone"] == "warn"
    assert (
        forecast["Solar forecast"]["tone"] == "warn"
        and "hot water still runs" in forecast["Solar forecast"]["value"]
    )
    assert rows(stale, "Needs attention")["Right now"]["value"] == "Nothing needs attention"


def test_controller_and_tapo_problems_are_listed_as_needing_attention(home):
    data, ent = home
    model = system_model(
        home,
        **{
            ent.thermowatt("sensor", "Controller fault"): {
                "state": "command_not_applied",
                "attributes": {},
            },
            ent.tapo("binary_sensor", "Controller Health Problem"): "on",
        },
    )
    text = rows(model, "Needs attention")["Right now"]["value"]
    assert "Heating control problem" in text and "Tapo controller problem" in text


def test_fault_locked_supervision_cannot_report_nothing_needs_attention(home):
    _, ent = home
    model = system_model(
        home,
        **{
            ent.thermowatt("sensor", "Controller fault"): {"state": "none", "attributes": {}},
            ent.thermowatt("sensor", "Automatic control state"): "fault_locked",
        },
    )
    text = rows(model, "Needs attention")["Right now"]["value"]
    assert "Heating supervision fault locked" in text
    assert any(
        item["text"] == "Heating supervision fault locked" and item["tone"] == "bad"
        for item in model["attention"]
    )


def test_the_generic_profile_without_health_inputs_still_renders(generic):
    data, ent = generic
    panel = next(
        c for c in walk(view(data, "system")) if c.get("type") == "custom:thermowatt-panel-card"
    )
    states = {ent.thermowatt("sensor", "Cloud health"): "ok"}
    model = panel_json(panel, states)
    assert [g["title"] for g in model["groups"]] == [
        "Needs attention",
        "Thermowatt",
        "Tapo Smart Controller",
    ]


def test_homeowner_dashboard_preserves_live_shared_selector_and_source_entity(home):
    """C-1: Home and Energy power-flow cards must preserve the live shared selector + source_entity."""
    data, _ = home
    home_card = next(
        c for c in walk(view(data, "home")) if c.get("type") == "custom:thermowatt-home-page"
    )
    energy_flow = next(
        c
        for c in walk(view(data, "energy"))
        if c.get("type") == "custom:thermowatt-power-flow-card"
    )
    for cfg in (home_card["flow"], energy_flow):
        assert cfg["solar_entity"] == "sensor.home_energy_solar_power"
        assert cfg["house_entity"] == "sensor.home_energy_household_power"
        assert cfg["grid_entity"] == "sensor.home_energy_grid_power"
        assert cfg["grid_export_positive"] is False
        assert cfg["source_entity"] == "sensor.home_energy_source"


def test_system_page_surfaces_inverter_recovery_and_damped_hold_when_inverter_valid(home):
    """H-6: primary_recovering is emitted while inverter_valid=true and must not be shadowed."""
    normal_rec = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": "hk1000",
                "attributes": {
                    "reason": "primary_recovering",
                    "inverter_valid": True,
                    "hk1000_valid": True,
                    "recovery_hold_remaining_s": 0,
                },
            }
        },
    )
    inv_row = rows(normal_rec, "Energy measurement")["GoodWe inverter"]
    assert "Recovering: waiting for three good reports" in inv_row["value"]
    assert inv_row["tone"] == "info"

    held_rec = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": "hk1000",
                "attributes": {
                    "reason": "primary_recovering",
                    "inverter_valid": True,
                    "hk1000_valid": True,
                    "recovery_hold_remaining_s": 245,
                },
            }
        },
    )
    inv_held = rows(held_rec, "Energy measurement")["GoodWe inverter"]
    assert "Recovering: holding fallback (5 min left)" in inv_held["value"]
    assert inv_held["tone"] == "info"


def test_panel_cards_never_emit_bogus_numeric_model_and_native_fallback_uses_valid_decision_entity(
    home, native
):
    """M-7 & H-8: no panel_card emits model: 12; native fallback never references removed why entity."""
    data, _ = home
    for card in walk(data):
        if card.get("type") == PANEL:
            assert not isinstance(card.get("model"), int), card
    native_text = json.dumps(native[0])
    assert "sensor.thermann_shadow_why_thermowatt_made_this_decision" not in native_text
    assert "sensor.thermann_shadow_decision_code" in native_text


def _native_taps(data):
    out = set()
    for item in walk(data):
        for key in ("tap_action", "icon_tap_action"):
            a = item.get(key)
            if a and a.get("action") == "perform-action":
                out.add(
                    (
                        a["perform_action"],
                        a["target"]["entity_id"],
                        (a.get("confirmation") or {}).get("text"),
                    )
                )
    return out


def test_custom_controls_are_rule_for_rule_the_native_tiles(home, native):
    """Everything the custom controls can call (service, target, confirmation) is exactly what the native tiles could."""
    custom = {
        (f"{t['domain']}.{t['service']}", t["entity_id"], t.get("confirm"))
        for v in ("hot-water", "system", "lights-doors")
        for t in rule_actions(view(home[0], v))
    }
    native_hw = {t for t in _native_taps(view(native[0], "hot-water")) if "settings" not in t[0]}
    native_system = _native_taps(view(native[0], "system"))
    # replaced on the custom page by the override card, which asks its own questions
    replaced = {t for t in native_hw if t[1] in {START, CANCEL, NO_HOLIDAY}}
    assert {t[1] for t in replaced} == {START, CANCEL, NO_HOLIDAY}
    assert native_hw - replaced <= custom and native_system <= custom
    assert not custom - native_hw - native_system  # and nothing more
    # a heating-related press is always confirmed, and nothing outside the whitelist is reachable
    for service, target, confirm in custom:
        if service == "button.press":
            assert target in {START, CANCEL, HOLD, RESUME, ACK} and confirm
        elif service in ("switch.turn_on", "switch.turn_off"):
            assert target in (AUTOMATIC, BOOST_ENABLED) and confirm
        else:
            assert service == "automation.toggle"
    # the Home page carries no heating action at all
    assert not list(rule_actions(view(home[0], "home")["cards"][0]))
    # every rule keeps the native tile's own conditions (an inert tile has no action)
    for rules_holder in walk(page(home[0], "hot-water")):
        for rule in rules_holder.get("rules", []):
            assert rule["when"] and rule["label"]


def test_custom_hot_water_page_uses_the_override_card_and_home_does_not(generic):
    data, _ = generic
    cards = [
        c
        for c in walk(view(data, "hot-water"))
        if c.get("type") == "custom:thermowatt-override-card"
    ]
    assert len({json.dumps(c, sort_keys=True) for c in cards}) == 1
    card = cards[0]
    assert set(card["entities"]) == {
        "override",
        "mode",
        "temperature",
        "status_age",
        "heater_mode",
        "target",
        "desired",
        "element",
    }
    assert card["entities"]["override"] == "sensor.thermann_shadow_hot_water_override"
    home = [c.get("type") for c in walk(view(data, "home"))]
    assert "custom:thermowatt-override-card" not in home


def _issue(message, severity="warning", device="Front door contact"):
    return {"message": message, "severity": severity, "device": device, "code": "x"}


def test_system_page_names_the_tapo_device_and_the_reason(home):
    problem = "binary_sensor.tapo_smart_controller_controller_health_problem"
    warnings = "sensor.tapo_smart_controller_active_health_warnings"

    def items(issues, **extra):
        state = {"state": str(len(issues or [1])), "attributes": {"issues": issues}}
        model = system_model(home, **{problem: "on", warnings: state, **extra})
        return [(i["text"], i["tone"]) for i in model["attention"]]

    assert items([_issue("Front door contact is offline.")]) == [
        ("Front door contact is offline", "warn")
    ]
    assert items(
        [
            _issue("Ensuite fan is not following commands.", "critical", "Ensuite fan"),
            _issue("The Tapo hub is offline.", device="Tapo hub"),
        ]
    ) == [("Ensuite fan is not following commands", "bad"), ("The Tapo hub is offline", "warn")]
    # a controller that does not name devices (0.4.4), or a mixture, still says something is wrong
    old = {"message": "Sensor offline", "severity": "warning", "code": "x"}
    assert items([old]) == [("Tapo controller problem", "bad")]
    assert items(None) == [("Tapo controller problem", "bad")]


def test_each_problem_leads_to_the_page_of_the_affected_device(home):
    problem = "binary_sensor.tapo_smart_controller_controller_health_problem"
    warnings = "sensor.tapo_smart_controller_active_health_warnings"
    issues = [
        {**_issue("Ensuite fan is not following commands.", "critical"), "module": "bathroom_fan"},
        {**_issue("Front door contact is offline."), "module": "front_door_lock"},
        {**_issue("Porch light does not respond."), "code": "light_not_responding"},
        {**_issue("Garage button battery is low."), "module": "system", "code": "battery_low"},
    ]
    state = {"state": "4", "attributes": {"issues": issues}}
    fault = "sensor.thermann_shadow_controller_fault"
    model = system_model(home, **{problem: "on", warnings: state, fault: "publish_failed"})
    assert [i["path"] for i in model["attention"]] == [
        "hot-water",
        "bathrooms",
        "lights-doors",
        "lights-doors",
        "system",
    ]
    paths = {v["path"] for v in home[0]["views"]}
    assert {i["path"] for i in model["attention"]} <= paths


def test_batteries_and_sensors_are_reported_once_by_the_tapo_controller(home):
    problem = "binary_sensor.tapo_smart_controller_controller_health_problem"
    warnings = "sensor.tapo_smart_controller_active_health_warnings"
    issues = [
        _issue("Toilet motion sensor battery is low.", device="Toilet motion sensor"),
        _issue("Porch light does not respond.", device="Porch light"),
    ]
    state = {"state": "2", "attributes": {"issues": issues}}
    # the sensors' own entities say the same: they must not add a second line
    raw = {
        "binary_sensor.motion_sensor_battery_2": "on",
        "binary_sensor.motion_sensor_motion_2": "unavailable",
    }
    model = system_model(home, **{problem: "on", warnings: state, **raw})
    assert [i["text"] for i in model["attention"]] == [
        "Toilet motion sensor battery is low",
        "Porch light does not respond",
    ]
    assert system_model(home, **raw)["attention"] == []


def test_household_automations_are_sensors_of_the_controller(home):
    _, ent = home
    block = build.household_block(ent)
    assert set(block) == {"lamps", "outside", "toilet", "doors"}
    for wrong in ({"lamps": ["light.a"]}, {"doors": True}, {"garden": "sensor.x"}):
        ent2 = type(ent).__new__(type(ent))
        ent2.mapping, ent2.used = {"household_automation": wrong}, {}
        with pytest.raises(ValueError):
            build.household_block(ent2)


@pytest.mark.parametrize("zone", ["Australia/Hobart", "Australia/Perth", "America/New_York"])
def test_designed_cards_use_mapped_timezone(zone):
    mapping = build.load_mapping()
    mapping["device_energy"]["timezone"] = zone
    data, _ = build.build_dashboard(mapping=mapping)
    checked = set()
    for card in walk(data):
        kind = card.get("type", "")
        if kind in {
            build.LIGHTS_CARD,
            build.CHART_CARD,
            build.DEVICE_ENERGY_CARD,
            "custom:thermowatt-bathroom-card",
            "custom:thermowatt-home-page",
            "custom:thermowatt-doors-card",
            "custom:thermowatt-override-card",
            "custom:thermowatt-daily-meter-card",
            "custom:thermowatt-power-flow-card",
        }:
            checked.add(kind)
            assert card["timezone"] == zone, kind
    assert build.LIGHTS_CARD in checked and len(checked) >= 8


@pytest.mark.parametrize("source", ["inverter", "hk1000"])
def test_system_warns_when_selected_meter_is_invalid(home, source):
    model = system_model(
        home,
        **{
            "sensor.home_energy_source": {
                "state": source,
                "attributes": {"inverter_valid": False, "hk1000_valid": False},
            }
        },
    )
    assert rows(model, "Energy measurement")["Whole-house measurement"]["tone"] == "warn"
    assert "invalid data" in rows(model, "Needs attention")["Right now"]["value"]
