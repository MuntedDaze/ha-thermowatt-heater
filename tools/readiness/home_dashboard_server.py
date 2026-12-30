"""Disposable real Home Assistant frontend serving the generated Home dashboard (CI only).

Loopback only inside --network none. No integration is loaded: every entity is a synthetic state
that the browser test changes through a test-only view, and service calls are RECORDED (never run)
so the test can prove which command a tap would send.
"""

import asyncio
from datetime import datetime, timedelta, timezone
import json
import logging
from pathlib import Path
import shutil
import socket
import sys

from homeassistant import bootstrap, loader
from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant, ServiceRegistry

ROOT = Path("/workspace")
CONFIG = Path("/tmp/home-ui")
PRIVATE = Path("/private")
CALLS: list[dict] = []
_connect = socket.socket.connect


def loopback_connect(sock, address):
    if isinstance(address, tuple) and address[0] not in {"127.0.0.1", "::1"}:
        raise AssertionError("UI test denied a non-loopback connection")
    return _connect(sock, address)


async def record_service(self, domain, service, service_data=None, *args, **kwargs):
    CALLS.append(
        {"service": f"{domain}.{service}", "data": service_data, "target": kwargs.get("target")}
    )
    print(
        json.dumps({"recorded_call": f"{domain}.{service}", "data": str(service_data)}), flush=True
    )
    return None


def household(now):
    """The household automation sensors as Tapo Smart Controller 0.6.0 publishes them (made-up settings)."""
    every_day = list(range(7))

    def schedule(key, name, mode, start, end, **extra):
        return {
            "id": key,
            "name": name,
            "mode": mode,
            "start": start,
            "end": end,
            "days": every_day,
            "enabled": True,
            "delay_minutes": None,
            **extra,
        }

    def light(entity_id, reason="Scheduled on.", override=None):
        return {
            "entity_id": entity_id,
            "reason": reason,
            "off_at": None,
            "problem": None,
            "pending": None,
            "override": override,
        }

    later = (now + timedelta(hours=9)).isoformat()
    sunset, sunrise = {"kind": "sunset", "offset": -45}, {"kind": "sunrise", "offset": 0}
    common = {
        "enabled": True,
        "active_until": None,
        "active_schedule": None,
        "next_change": None,
        "suspended": False,
        "suspended_until": None,
        "waiting_for_sun": [],
        "blocked": None,
    }
    lights = {
        **common,
        "modes": ["on", "off", "motion", "door", "activity"],
        "base": "leave",
        "base_modes": ["leave", "motion", "door", "activity", "off"],
        "delay_minutes": 2,
        "rule_on": {"hold": "duration", "minutes": 30},
        "rule_off": {"hold": "next_event", "minutes": 30},
        "holds": ["next_event", "next_change", "duration", "until", "manual"],
    }
    by_hand = {
        "on": False,
        "hold": "next_change",
        "until": None,
        "source": "switch",
        "waiting_for_room": False,
    }
    prefix = "sensor.tapo_smart_controller"
    return {
        f"{prefix}_lamps_automation": (
            "Evening",
            {
                **lights,
                "automation": "lamps",
                "modes": ["on", "off"],
                "base_modes": ["leave", "off"],
                "holds": ["next_change", "duration", "until", "manual"],
                "rule_on": {"hold": "next_change", "minutes": 30},
                "rule_off": {"hold": "next_change", "minutes": 30},
                "schedules": [
                    schedule("s1", "Evening", "on", sunset, sunrise),
                    schedule(
                        "s2",
                        "Weekend morning",
                        "on",
                        {"kind": "time", "at": "06:30"},
                        {"kind": "time", "at": "08:00"},
                        days=[5, 6],
                    ),
                ],
                "active_schedule": "s1",
                "active_until": later,
                "next_change": {"at": later, "schedule": None},
                "lights": [
                    light("light.dining_room_light"),
                    light("light.living_room_light", override=by_hand),
                    light("light.bubble_lamp", override=by_hand),
                ],
            },
        ),
        f"{prefix}_outside_lights_automation": (
            "No schedule now",
            {
                **lights,
                "automation": "outside",
                "schedules": [
                    schedule(
                        "o1", "After dark", "activity", {"kind": "sunset", "offset": 0}, sunrise
                    )
                ],
                "next_change": {"at": later, "schedule": "o1"},
                "lights": [light("switch.porch"), light("switch.driveway")],
            },
        ),
        f"{prefix}_toilet_light_automation": (
            "No schedule now",
            {
                **lights,
                "automation": "toilet",
                "base": "motion",
                "schedules": [],
                "lights": [light("switch.toilet_light", "Waiting for movement.")],
            },
        ),
        f"{prefix}_door_alerts_automation": (
            "Night",
            {
                **common,
                "automation": "doors",
                "modes": ["alert", "phone"],
                "schedules": [
                    schedule(
                        "d1",
                        "Night",
                        "alert",
                        {"kind": "time", "at": "21:00"},
                        {"kind": "time", "at": "08:00"},
                    )
                ],
                "active_schedule": "d1",
                "active_until": later,
                "next_change": {"at": later, "schedule": None},
                "doors": [
                    {
                        "key": key,
                        "name": name,
                        "contact": f"binary_sensor.{key}",
                        "delay_minutes": delay,
                        "open_since": None,
                        "alert": None,
                    }
                    for key, name, delay in (
                        ("front_door", "Front door", 5),
                        ("garage_door", "Garage door", 10),
                    )
                ],
                "phone": "notify.persistent_notification",
                "phone_can_confirm": False,
                "watch_rings": True,
                "watch_until": None,
            },
        ),
    }


def seed(hass):
    """Realistic synthetic states for every entity the dashboard uses (nothing here is a device)."""
    sys.path.insert(0, str(ROOT / "tools"))
    import build_home_dashboard as build

    now = datetime.now(timezone.utc)
    later = (now + timedelta(minutes=25)).isoformat()
    earlier = (now - timedelta(minutes=5)).isoformat()
    power = {"unit_of_measurement": "W", "device_class": "power", "state_class": "measurement"}
    values = {
        "sensor.goodwe_inverter_pv_power": ("4123", power),
        "sensor.goodwe_inverter_house_consumption": ("1200", power),
        "sensor.goodwe_inverter_meter_active_power": ("2923", power),
        "sensor.home_energy_solar_power": ("4123", power),
        "sensor.home_energy_household_power": ("1200", power),
        "sensor.home_energy_grid_power": (
            "-2923",
            power,
        ),  # import-positive: -2923 W = 2.923 kW export
        "sensor.home_energy_source": ("inverter", {"inverter_valid": True, "hk1000_valid": True}),
        "binary_sensor.home_energy_data_valid": ("on", {}),
        "sensor.goodwe_inverter_today_s_pv_generation": (
            "12.4",
            {"unit_of_measurement": "kWh", "device_class": "energy"},
        ),
        "sensor.thermann_shadow_bottom_temperature": ("52.44", {"unit_of_measurement": "°C"}),
        "sensor.thermann_shadow_status_age": ("7", {"unit_of_measurement": "min"}),
        "sensor.thermann_shadow_thermann_mode": ("Manual", {}),
        "sensor.thermann_shadow_thermann_target": ("62", {"unit_of_measurement": "°C"}),
        "sensor.thermann_shadow_desired_thermostat_temperature": (
            "62",
            {"unit_of_measurement": "°C"},
        ),
        "sensor.thermann_shadow_hot_water_operating_mode": ("automatic", {}),
        "sensor.thermann_shadow_current_tariff": ("off_peak", {}),
        "sensor.thermann_shadow_solar_boost_status": ("Waiting", {}),
        "sensor.thermann_shadow_current_heating_plan": ("Maintain daytime storage.", {}),
        "sensor.thermann_shadow_hot_water_meter_quality": ("verified", {}),
        "sensor.hot_water_meter_power": ("0", {"unit_of_measurement": "W"}),
        "sensor.thermann_shadow_next_intended_action": ("normal_storage_62", {}),
        "sensor.thermann_shadow_next_cloud_poll": (later, {}),
        "sensor.home_last_successful_poll": (earlier, {}),
        "sensor.thermann_shadow_guest_mode_ends": ("unknown", {}),
        "sensor.thermann_shadow_automatic_control_state": ("observing", {}),
        "sensor.thermann_shadow_cloud_health": ("ok", {}),
        "sensor.thermann_shadow_controller_fault": ("none", {}),
        "sensor.tapo_smart_controller_electricity_tariff_status": ("off_peak", {}),
        "sensor.tapo_smart_controller_active_health_warnings": ("0", {}),
        "binary_sensor.tapo_smart_controller_controller_health_problem": ("off", {}),
        "binary_sensor.tapo_smart_controller_simulation_mode_active": ("off", {}),
        "sensor.home_energy_status": ("collecting_first_day", {}),
        "sensor.tapo_smart_controller_garage_door_position": ("Closed", {}),
        "sensor.tapo_smart_controller_garage_door_status": (
            "closed",
            {"summary": "Closed — closed-position contact is made"},
        ),
        "sensor.tapo_smart_controller_front_door_lock_status": (
            "lock_integration_unavailable",
            {"summary": "Closed — lock status not available through Home Assistant"},
        ),
        "binary_sensor.tapo_smart_controller_front_door_open": ("off", {"device_class": "door"}),
        "weather.home": ("sunny", {"temperature": 18.5, "temperature_unit": "°C", "humidity": 60}),
        "light.dining_room_light": (
            "on",
            {
                "brightness": 140,
                "supported_color_modes": ["brightness"],
                "color_mode": "brightness",
            },
        ),
        "light.living_room_light": (
            "off",
            {"supported_color_modes": ["brightness"], "color_mode": None},
        ),
        "light.bubble_lamp": (
            "off",
            {"supported_color_modes": ["brightness"], "color_mode": None},
        ),
        # a camera illuminator: it must never appear anywhere on this dashboard
        "light.camera_a_infrared": ("on", {"friendly_name": "Camera A infrared"}),
        # tablet Home page: realistic numbers, the integration's own switches and the bathrooms
        "sensor.home_solar_used_directly_today": ("9.8", {"unit_of_measurement": "kWh"}),
        "switch.thermann_shadow_automatic_heater_control": ("on", {}),
        "switch.thermann_shadow_enable_optional_solar_boost": ("on", {}),
        "switch.garden_lamp": (
            "off",
            {"friendly_name": "Garden lamp"},
        ),  # a lamp on a smart plug: a switch
        "sensor.tapo_smart_controller_main_bathroom_humidity": ("58", {"unit_of_measurement": "%"}),
        "sensor.tapo_smart_controller_main_bathroom_temperature": (
            "22.4",
            {"unit_of_measurement": "°C"},
        ),
        "sensor.tapo_smart_controller_main_bathroom_background_humidity": (
            "52",
            {"unit_of_measurement": "%"},
        ),
        "sensor.tapo_smart_controller_main_bathroom_fan_status": (
            "idle",
            {"reason": "Humidity is normal; the fan is not needed.", "moisture": "normal"},
        ),
        "sensor.tapo_smart_controller_main_bathroom_towel_rail_remaining_time": (
            "0m",
            {"remaining_seconds": 0, "waiting_for_off_peak": False},
        ),
        "sensor.tapo_smart_controller_ensuite_humidity": ("71", {"unit_of_measurement": "%"}),
        "sensor.tapo_smart_controller_ensuite_temperature": ("24.1", {"unit_of_measurement": "°C"}),
        "sensor.tapo_smart_controller_ensuite_background_humidity": (
            "50",
            {"unit_of_measurement": "%"},
        ),
        "sensor.tapo_smart_controller_ensuite_fan_status": (
            "shower_active",
            {
                "reason": "Drying the bathroom.",
                "bathroom_status": "drying",
                "moisture": "elevated",
                "current_rh": 71.0,
                "excess_rh": 21.0,
                "last_run": {
                    "started_at": "2026-12-27T20:00:00+00:00",
                    "ended_at": "2026-12-27T20:30:00+00:00",
                    "minutes": 30.0,
                    "origin": "automatic",
                    "reason": "Room dry",
                },
            },
        ),
        "sensor.tapo_smart_controller_ensuite_towel_rail_remaining_time": (
            "2h 40m",
            {"remaining_seconds": 9600, "waiting_for_off_peak": False},
        ),
        "binary_sensor.tapo_smart_controller_ensuite_shower_detected": (
            "on",
            {"device_class": "moisture"},
        ),
        "binary_sensor.tapo_smart_controller_ensuite_fan_running": (
            "on",
            {"summary": "Running — automatic: shower detected"},
        ),
        "binary_sensor.tapo_smart_controller_ensuite_towel_rail_heating": (
            "on",
            {"summary": "On — drying after the shower"},
        ),
        "button.tapo_smart_controller_main_bathroom_towel_rail_cancel_drying_schedule": (
            "unknown",
            {},
        ),
        "button.tapo_smart_controller_ensuite_towel_rail_cancel_drying_schedule": ("unknown", {}),
        **household(now),
        "switch.tapo_smart_controller_main_bathroom_fan_manual_override": (
            "off",
            {"configured_minutes": 20, "remaining_seconds": None},
        ),
        "switch.tapo_smart_controller_ensuite_fan_manual_override": (
            "off",
            {"configured_minutes": 20, "remaining_seconds": None},
        ),
        "number.tapo_smart_controller_main_bathroom_manual_fan_duration": (
            "20",
            {"unit_of_measurement": "min"},
        ),
        "number.tapo_smart_controller_ensuite_manual_fan_duration": (
            "20",
            {"unit_of_measurement": "min"},
        ),
        "number.tapo_smart_controller_main_bathroom_towel_drying_duration": (
            "4",
            {"unit_of_measurement": "h"},
        ),
        "number.tapo_smart_controller_ensuite_towel_drying_duration": (
            "4",
            {"unit_of_measurement": "h"},
        ),
    }
    # the controller's verified tariff settings, as the dashboard reads them
    tariff = {
        "Tariff verification": "verified",
        "Tariff periods mode": "aurora_93",
        "Tariff clock": "standard",
        "Use peak periods on weekends": "off",
        "Peak morning start": "07:00:00",
        "Peak morning end": "10:00:00",
        "Peak evening start": "16:00:00",
        "Peak evening end": "21:00:00",
        "Off-peak import price": "0.1702",
        "Peak import price": "0.361878",
        "Configured feed in rate": "0.09276",
        "Export compensation": "0.09276",
    }
    published = {
        "Current import price": "0.1702",
        "Next tariff change": (now + timedelta(hours=5)).isoformat(),
        "Hot water measured element state": "off",
        "Automatic control state": "normal_storage_62",
    }
    for custom in (True, False):
        _, ent = build.build_dashboard(custom=custom)
        for entity_id, name in ent.thermowatt_names.items():
            if name in published:
                values[entity_id] = (published[name], {})
        for entity_id, name in ent.thermowatt_names.items():
            if name in tariff:
                values[entity_id] = (tariff[name], {})
        for entity_id in ent.used:
            if entity_id in values:
                continue
            if entity_id.startswith(("switch.", "binary_sensor.")):
                values[entity_id] = ("off", {"summary": "Off — normal"})
            else:
                values[entity_id] = ("55", {})
    for entity_id, (state, attrs) in values.items():
        hass.states.async_set(entity_id, state, attrs)
    return sorted(values)


async def seed_device_energy(hass):
    """Synthetic Tapo devices (registry entries, states and long-term statistics) for Device Energy."""
    from homeassistant.components.recorder import get_instance
    from homeassistant.components.recorder.models import (
        StatisticData,
        StatisticMeanType,
        StatisticMetaData,
    )
    from homeassistant.components.recorder.statistics import async_import_statistics
    from homeassistant.helpers import device_registry as dr
    from homeassistant.helpers import entity_registry as er

    entry = hass.config_entries.async_entries("demo")[
        0
    ]  # any real config entry can own test devices
    devices = dr.async_get(hass)
    entities = er.async_get(hass)

    def device(key, name, user_name=None):
        dev = devices.async_get_or_create(
            config_entry_id=entry.entry_id, identifiers={("tplink", key)}, name=name
        )
        if user_name:
            devices.async_update_device(dev.id, name_by_user=user_name)
        return dev

    def entity(dev, uid, object_id, translation_key, device_class, klass, unit, state):
        entities.async_get_or_create(
            "sensor",
            "tplink",
            uid,
            config_entry=entry,
            device_id=dev.id,
            suggested_object_id=object_id,
            translation_key=translation_key,
            original_device_class=device_class,
        )
        hass.states.async_set(
            f"sensor.{object_id}",
            state,
            {"device_class": device_class, "state_class": klass, "unit_of_measurement": unit},
        )

    dryer = device("dryer", "Tapo P110", "Dryer")
    entity(
        dryer,
        "dryer-total",
        "dryer_total_consumption",
        "total_consumption",
        "energy",
        "total_increasing",
        "kWh",
        "420.5",
    )
    entity(
        dryer,
        "dryer-today",
        "dryer_today_s_consumption",
        "today_s_consumption",
        "energy",
        "total_increasing",
        "kWh",
        "1.2",
    )
    entity(
        dryer,
        "dryer-power",
        "dryer_current_consumption",
        "current_consumption",
        "power",
        "measurement",
        "W",
        "0",
    )
    server = device("server", "Server plug")
    entity(
        server,
        "server-power",
        "server_current_consumption",
        "current_consumption",
        "power",
        "measurement",
        "W",
        "45",
    )
    fridge = device("fridge", "Fridge plug")
    entity(
        fridge,
        "fridge-total",
        "fridge_total_energy",
        "total_consumption",
        "energy",
        "total_increasing",
        "kWh",
        "88.0",
    )
    # a light switched by a relay (labelled by the owner) and a garage relay labelled by mistake
    from homeassistant.helpers import label_registry as lr

    label = lr.async_get(hass).async_create("show_as_light")
    for object_id, name in (
        ("toilet_light", "Toilet light"),
        ("porch", "Porch outside light"),
        ("driveway", "Driveway outside light"),
        ("garage", "Garage door relay"),
    ):
        relay = entities.async_get_or_create(
            "switch", "tplink", object_id, config_entry=entry, suggested_object_id=object_id
        )
        entities.async_update_entity(relay.entity_id, labels={label.label_id})
        hass.states.async_set(relay.entity_id, "off", {"friendly_name": name})

    bulb = device("hall", "Hall light")
    entities.async_get_or_create(
        "light",
        "tplink",
        "hall",
        config_entry=entry,
        device_id=bulb.id,
        suggested_object_id="hall_light",
    )
    hass.states.async_set("light.hall_light", "on", {})

    def hour_floor(moment):
        return moment.replace(minute=0, second=0, microsecond=0)

    now = datetime.now(timezone.utc)
    last_hour = hour_floor(now) - timedelta(hours=1)

    def energy_rows(start, step, count, per_step_kwh, base):
        total = base
        rows = []
        for i in range(count):
            total += per_step_kwh * (1 + (i % 7) / 10)
            rows.append(StatisticData(start=start + step * i, state=total, sum=total))
        return rows

    def meta(entity_id, unit, mean, total):
        return StatisticMetaData(
            mean_type=StatisticMeanType.ARITHMETIC if mean else StatisticMeanType.NONE,
            has_sum=total,
            name=None,
            source="recorder",
            statistic_id=entity_id,
            unit_of_measurement=unit,
            unit_class="energy" if unit == "kWh" else "power",
        )

    for entity_id, per_hour in (
        ("sensor.dryer_total_consumption", 0.15),
        ("sensor.fridge_total_energy", 0.05),
        ("sensor.hot_water_meter_energy", 0.2),
    ):
        hourly_start = last_hour - timedelta(hours=24 * 70 - 1)
        async_import_statistics(
            hass,
            meta(entity_id, "kWh", False, True),
            energy_rows(hourly_start, timedelta(hours=1), 24 * 70 + 2, per_hour, 100.0),
        )
    # (all seeded hourly rows run two hours past last_hour so an hour boundary crossed during a run is not a gap)
    # the inverter's whole-house sources (long-term statistics only): generation 0.5, import 0.4 and export
    # 0.1 kWh per hour on average, so the balance is valid and the monitored devices are a fraction of it
    for entity_id, per_hour in (
        ("sensor.goodwe_inverter_today_s_pv_generation", 0.385),
        ("sensor.goodwe_inverter_meter_total_energy_import", 0.31),
        ("sensor.goodwe_inverter_meter_total_energy_export", 0.077),
    ):
        hourly_start = last_hour - timedelta(hours=24 * 70 - 1)
        async_import_statistics(
            hass,
            meta(entity_id, "kWh", False, True),
            energy_rows(hourly_start, timedelta(hours=1), 24 * 70 + 2, per_hour, 2000.0),
        )
    # power-only device: mean statistics (its energy is estimated from them)
    hourly = [
        StatisticData(start=last_hour - timedelta(hours=i), mean=45.0 + (i % 5), min=40.0, max=60.0)
        for i in range(-2, 24 * 70)
    ]
    async_import_statistics(
        hass, meta("sensor.server_current_consumption", "W", True, False), hourly
    )
    await get_instance(hass).async_block_till_done()


async def main():
    socket.socket.connect = loopback_connect
    ServiceRegistry.async_call = record_service
    CONFIG.mkdir()
    (CONFIG / "www" / "thermowatt").mkdir(parents=True)
    shutil.copyfile(
        ROOT / "homeowner/www/thermowatt-power-flow-card.js",
        CONFIG / "www/thermowatt/thermowatt-power-flow-card.js",
    )
    # The demo integration provides a weather entity that supports daily forecasts. Only this test
    # copy of the dashboard points at it; the committed dashboard uses weather.home (Open-Meteo).
    dashboard = (ROOT / "homeowner/home.yaml").read_text(encoding="utf-8")
    (CONFIG / "home.yaml").write_text(
        dashboard.replace("weather.home", "weather.demo_weather_south"), encoding="utf-8"
    )
    storage = CONFIG / ".storage"
    storage.mkdir()
    (storage / "onboarding").write_text(
        json.dumps(
            {
                "version": 4,
                "key": "onboarding",
                "data": {"done": ["user", "core_config", "integration", "analytics"]},
            }
        )
    )
    (storage / "lovelace_resources").write_text(
        json.dumps(
            {
                "version": 1,
                "minor_version": 1,
                "key": "lovelace_resources",
                "data": {
                    "items": [
                        {
                            "id": "thermowatt_power_flow",
                            "url": "/local/thermowatt/thermowatt-power-flow-card.js",
                            "type": "module",
                        }
                    ]
                },
            }
        )
    )
    hass = HomeAssistant(str(CONFIG))
    hass.config.skip_pip = True
    loader.async_setup(hass)
    assert await bootstrap.async_from_config_dict(
        {
            "homeassistant": {
                "name": "Isolated Home dashboard preview",
                "time_zone": "Australia/Hobart",
                "latitude": -42.88,
                "longitude": 147.33,
                "elevation": 0,
                "unit_system": "metric",
                "country": "AU",
            },
            "http": {"server_host": ["127.0.0.1"], "server_port": 8123},
            "frontend": {},
            "recorder": {"db_url": "sqlite:////tmp/home-ui/recorder.db"},
            "history": {},
            "logbook": {},
            "demo": {},
            "lovelace": {
                "dashboards": {
                    "home-test": {
                        "mode": "yaml",
                        "title": "Home",
                        "show_in_sidebar": True,
                        "filename": "home.yaml",
                    }
                }
            },
        },
        hass,
    )
    seeded = seed(hass)
    # The demo integration adds its own lights. Real lights are DISCOVERED, so this test copy of the dashboard
    # excludes the demo ones (exactly what the `exclude` option is for) and shows only the seeded lights.
    import yaml

    demo_lights = sorted(
        {*(e for e in hass.states.async_entity_ids("light") if e not in seeded), "light.hall_light"}
    )  # hall_light is a Device Energy fixture added later
    document = yaml.safe_load((CONFIG / "home.yaml").read_text(encoding="utf-8"))

    def lights_cards(node):
        if isinstance(node, dict):
            if node.get("type") == "custom:thermowatt-lights-card":
                yield node
            for value in node.values():
                yield from lights_cards(value)
        elif isinstance(node, list):
            for value in node:
                yield from lights_cards(value)

    for card in lights_cards(document):
        card["exclude"] = demo_lights

    # The demo integration also adds synthetic power/energy devices. Keep capability-based
    # discovery active while excluding the CI-only demo platform so only the seeded fixtures show.
    def device_energy_cards(node):
        if isinstance(node, dict):
            if node.get("type") in {
                "custom:thermowatt-device-energy-page",
                "custom:thermowatt-device-energy-card",
            }:
                yield node
            for value in node.values():
                yield from device_energy_cards(value)
        elif isinstance(node, list):
            for value in node:
                yield from device_energy_cards(value)

    for card in device_energy_cards(document):
        card["exclude_platforms"] = [
            "template",
            "utility_meter",
            "integration",
            "statistics",
            "derivative",
            "min_max",
            "filter",
            "trend",
            "goodwe",
            "goodwe_local_server",
            "thermann_shadow",
            "tapo_smart_controller",
            "emhass",
            "demo",
        ]
    (CONFIG / "home.yaml").write_text(
        yaml.safe_dump(document, sort_keys=False, allow_unicode=True), encoding="utf-8"
    )

    class StateView(HomeAssistantView):
        url = "/api/home_ui_state"
        name = "api:home_ui_state"

        async def post(self, request):
            body = await request.json()
            hass.states.async_set(body["entity_id"], body["state"], body.get("attributes", {}))
            return self.json({"ok": True})

    class CallsView(HomeAssistantView):
        url = "/api/home_ui_calls"
        name = "api:home_ui_calls"

        async def get(self, request):
            return self.json(list(CALLS))

        async def delete(self, request):
            CALLS.clear()
            return self.json({"ok": True})

    hass.http.register_view(StateView)
    hass.http.register_view(CallsView)
    user = await hass.auth.async_create_user("Synthetic UI reviewer", group_ids=["system-admin"])
    refresh = await hass.auth.async_create_refresh_token(user, client_id="http://127.0.0.1:8123/")
    access = hass.auth.async_create_access_token(refresh)
    auth = {
        "hassUrl": "http://127.0.0.1:8123",
        "clientId": "http://127.0.0.1:8123/",
        "access_token": access,
        "refresh_token": refresh.token,
        "token_type": "Bearer",
        "expires_in": 1800,
        "expires": int(datetime.now(timezone.utc).timestamp() * 1000) + 1800000,
    }
    await hass.async_start()
    await seed_device_energy(hass)
    (PRIVATE / "browser.json").write_text(json.dumps({"auth": auth}))
    print(json.dumps({"ready": True, "seeded": len(seeded)}), flush=True)
    await asyncio.Event().wait()


logging.basicConfig(level=logging.WARNING)
asyncio.run(main())
