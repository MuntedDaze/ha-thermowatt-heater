# Thermann Hot Water & Controller for Home Assistant

**Solar-aware, tariff-aware hot water with a focus on reliability, comfort and economical heating.**

An unofficial Home Assistant project for Thermann Smart Electric water heaters using the Thermowatt cloud. It combines a deliberately conservative MQTT bridge with a separate intelligent heating controller, optional local power meters and forecasts, and a Home Assistant dashboard.

The goal is simple: **use less expensive grid electricity, make better use of spare solar, and have enough hot water when it is needed — without constantly contacting the manufacturer's API or bypassing the heater's own thermostat and protections.**

This fork was developed around a real Australian household with a 315 L, 3 kW Thermann Smart Electric heater, rooftop solar and time-of-use electricity pricing. The same architecture can be configured for other supported installations, including homes without solar.

[How it works](#how-it-works) · [Heating strategy](#heating-strategy) · [Solar and metering](#solar-and-metering) · [Cloud and command safeguards](#cloud-and-command-safeguards) · [Getting started](#getting-started) · [Settings](#settings) · [Documentation](#documentation)

## Why this fork exists

The original [Thermowatt Smart Boiler Bridge](https://github.com/waterheater-dev/ha-thermowatt-heater), by [waterheater-dev](https://github.com/waterheater-dev), made it possible to monitor and control Thermowatt-based heaters through Home Assistant and MQTT. That work is the foundation of this project.

We wanted to go beyond remote control. A fixed hot-water schedule cannot respond to changing solar generation, other appliances, electricity prices or water use. Nor does a cloud-reported thermostat target tell us whether the element is actually drawing electricity. Frequent polling and repeated writes also create unnecessary dependence on an unofficial cloud interface.

Rather than replacing the heater's firmware or building an unrestricted thermostat automation, we developed a separate controller that makes a small number of well-defined, supervised decisions. The bridge remains the single cloud connection, and the appliance remains responsible for physical heating.

| Capability | Original upstream bridge (documented features) | This fork |
| --- | --- | --- |
| Connection | Thermowatt cloud → MQTT | Same foundation, with read-only default and additional cloud safeguards |
| Heater monitoring | Temperature, mode, target and diagnostics | Adds poll age, request accounting, command confirmation, fault and recovery diagnostics |
| Control | Manual target and mode changes | Guarded automation using OFF / Manual 45 / 62 / 70 °C, with a separate deliberate legacy-control option |
| Heating strategy | User control through Home Assistant | Tariff-aware required heating, optional solar storage, weekend strategy and owner overrides |
| Solar and energy | Not described in the upstream README | Measured grid surplus, optional dedicated heater CT, optional forecasts and energy dashboards |
| Cloud polling | Documented 20-second polling example | Smart, event-aware polling, 30-minute fixed fallback, persistent authentication guards and request budgets |
| Failure handling | Basic boot/status diagnostics | Freshness checks, restart reconciliation, bounded recovery, latched faults and actionable notifications |

This comparison describes the upstream README and the design of this fork, not an audit of every other fork or a claim that upstream software is unsafe. The original bridge remains a useful simpler choice for people who only need MQTT monitoring and manual control.

## How it works

```mermaid
flowchart TD
    Heater["Thermann heater — native thermostat and protections"] <-->|Vendor cloud| Cloud["Thermowatt cloud"]
    Cloud <-->|Guarded requests| Bridge["Thermann Hot Water app / add-on"]
    Bridge <-->|Local MQTT| Controller["Thermann Controller"]
    Tariff["Tariff, clock and owner preferences"] --> Controller
    Meter["Local grid / PV / household power"] --> Controller
    CT["Optional dedicated heater CT"] --> Controller
    Forecast["Optional EMHASS forecasts"] --> Controller
    Controller --> UI["Home Assistant dashboard and diagnostics"]
    Bridge --> UI
```

- **Thermann Hot Water** (`thermowatt-heater/`): Home Assistant app/add-on for cloud authentication, status polling, MQTT discovery and guarded command execution.
- **Thermann Controller** (`custom_components/thermann_shadow/`): Home Assistant custom integration for heating policy, tariff calculations, solar qualification, owner controls, commissioning and fault supervision. With automatic control disabled, the same policy evaluates in read-only/shadow mode.
- **Optional dashboard and energy monitoring**: explain the current plan, reported heater state, actual circuit measurements, forecasts and energy use. The dashboard is not a second heating controller.

The controller runs locally in Home Assistant; **the heater connection is still cloud-dependent**. This is not a local Thermowatt protocol or an offline replacement for the official app. Local meters and forecasts do not require additional heater-cloud polling.

## Heating strategy

The following is the reference household's agreed strategy, not a universal temperature prescription.

| Target / mode | Purpose | Reason |
| --- | --- | --- |
| **Manual 45 °C** | Overnight and before the weekend comfort window | A temporary lower thermostat target avoids unnecessary overnight reheating and leaves room to use cheaper daytime energy. |
| **Manual 62 °C** | Normal daytime storage | Plan required heating in the least expensive available window, with a latest-start deadline so a cloudy forecast cannot postpone it indefinitely. |
| **Manual 70 °C** | Optional extra solar storage | Use the tank as thermal storage for genuine economical surplus, rather than automatically heating to the highest target every day. |
| **OFF** | Peak lockout, holiday or protective withdrawal | Avoid scheduled expensive heating, unless the separately commissioned solar-only peak policy permits it. |

### Example weekday: two peak periods

| Time (reference tariff clock, fixed AEST) | Plan |
| --- | --- |
| 21:00–07:00 | Manual 45 °C overnight |
| 07:00–10:00 | Morning peak: OFF, or qualified solar-only operation if selected |
| 10:00–16:00 | Schedule required 62 °C storage, targeting completion 30 minutes before peak; optional qualified 70 °C boost |
| 16:00–21:00 | Evening peak: OFF, or qualified solar-only operation if selected |

These are the reference household's Aurora 93 example periods, not a current tariff quote. The household clock is one hour ahead of fixed AEST during Hobart daylight saving. Flat and custom tariff schedules, shoulder periods, prices and clock handling are supported; verify your own contract.

There is **no forced morning top-up or morning temperature deadline**. The native thermostat manages the overnight target and its approximately 8 °C hysteresis on the tested model. Selecting a lower target does not actively cool the tank.

### Weekends and cloudy days

In the reference off-peak weekend schedule, the first fresh PV reading of at least 0.5 kW opens the normal-storage comfort window. If that never occurs, the latest-start fallback opens it in time for the 15:30 ready-by target. Required 62 °C heating may use off-peak grid power and is not interrupted merely because a cloud passes. At 18:00 the reference policy returns to the baseline target.

Forecasts help choose the cheapest time to heat, but do not decide whether required heating is allowed. Without solar or usable forecasts, the controller still plans required storage using the configured tank capacity and element rating. Deadlines are planning targets, not a guarantee of physical temperature or unlimited hot water.

### Owner control

Use Hold / Resume, a 12-hour 62 °C Override (including peak when deliberately requested), or Holiday dates. Changes detected from the official Thermann app pause automation until resumed. A change made and reversed between polls may not be seen, so use Hold for deliberate manual intervention. Disabling automatic control stops new routine commands; it does not cancel a command already sent or isolate electricity.

> [!IMPORTANT]
> The appliance's native thermostat, antibacterial and other protective functions remain in charge. The temporary 45 °C strategy was chosen for the reference household, not certified for every installation. A single bottom-probe reading or a selected 62/70 °C target does not prove whole-tank temperature or hygiene compliance. Follow the appliance instructions, local requirements and qualified plumbing advice for your installation. **Software OFF is not electrical isolation or proof of zero consumption.** See the [temperature decision record](docs/decisions/HOT_WATER_TEMPERATURE.md) and [owner handbook](docs/owner/HANDBOOK.md).

## Solar and metering

### Measured surplus comes first

Solar production is not the same as spare solar. A 5 kW inverter producing 4 kW while the rest of the house uses 2 kW leaves only 2 kW for a heater.

For the reference 3 kW element, optional solar boosting normally requires **3.0 kW of qualified surplus for 10 minutes** (the element rating; 3.3 kW before controller 0.20.0), valid measurements, sufficient useful storage, favourable economics and available command capacity. Once heating, measured circuit power helps account for the heater's own consumption when assessing remaining available solar.

Sustained grid import above 0.2 kW for 10 minutes, loss of valid measurements or other protective conditions can end optional heating. A cooldown prevents rapid cycling. Peak solar-only operation has its own protective exit requirements; losing measurement is not permission to keep heating on assumed solar. Exported electricity has a feed-in value, so solar boosting is not automatically free or worthwhile.

### Optional integrations and equipment

| Integration / equipment | Role |
| --- | --- |
| [Mosquitto MQTT](https://www.home-assistant.io/integrations/mqtt/) | Required local messaging between Home Assistant and the bridge. |
| [GoodWe](https://www.home-assistant.io/integrations/goodwe/) | Example local inverter, PV and household power source. |
| [GoodWe Local Server](https://github.com/MuntedDaze/goodwe_local_server) | Companion project used with the HK1000 meter for local grid and household measurements, including fallback when inverter readings are unavailable. The shared-energy selector is configured separately. |
| [Shelly](https://www.home-assistant.io/integrations/shelly/) / Shelly Pro 3EM | Example dedicated CT meter: measure the exclusive hot-water circuit's actual active power and cumulative energy. Other validated meters are supported through entity mappings. |
| [EMHASS](https://github.com/davidusb-geek/emhass) | Optional published PV and household-load forecasts to improve heating timing and boost economics. Forecasts alone never authorise a solar boost. |
| [Tapo Smart Controller](https://github.com/MuntedDaze/tapo-smart-controller) | Separate optional bathroom fan/towel-rail controller, presented alongside hot water in the unified dashboard. Not a heating dependency. |

The dedicated CT is **measurement only**: it does not switch mains power. It distinguishes actual heating from an idle thermostat, improves surplus estimates, provides measured heater energy and can support qualified performance learning. Commission the circuit identity, sign, units, power and reporting cadence; use the raw exclusive circuit entity rather than a dashboard-derived value. Installation of mains metering requires qualified electrical work.

- **No solar or CT:** basic tariff-aware required heating works without either.
- **Grid meter, no heater CT:** optional solar-only heating requires a separate, explicitly commissioned experimental CT-free setup.
- **Grid meter and dedicated heater CT:** the preferred measured setup for optional solar operation; both must pass validation. A failed CT never silently becomes a CT-free installation.
- **Shared inverter/HK1000 readings:** preserve physical measurement timestamps and source provenance; source changes clear surplus qualification. Missing data is never invented or treated as zero.

See [sensor mappings](docs/SETTINGS.md#sensor-mappings), [shared energy inputs](docs/owner/SHARED_ENERGY.md) and [EMHASS setup](shadow_controller/FORECAST_SETUP.md).

## Cloud and command safeguards

Reducing unnecessary API traffic is a design requirement, not just a performance improvement.

- **Smart polling** requests status when useful to the current heating policy, with longer quiet intervals (up to eight hours in qualifying overnight conditions). If a valid controller plan is absent, rejected or expires, the bridge returns to clock-aligned 30-minute polling. Fixed mode is available for recovery.
- **Persistent authentication protection** limits login attempts, reuses sessions where appropriate, backs off on cloud errors and locks on authentication rejection or unsafe conditions. Restarts and upgrades do not automatically clear a lock.
- **Exact-prior-state commands** verify that the heater is in the expected mode and target before changing it. A command requires status no older than 60 seconds.
- **One command in flight**, sent once, then confirmed by subsequent status reads. Uncertain writes are never blindly replayed, including after a restart.
- **Command spacing and budgets:** at least 15 minutes between ordinary commands, 12 commands in any 24 hours by default (adjustable 4 to 24, with 6 more for required heating and overrides) and 220 cloud requests a day. These are this project's own protections, not manufacturer limits. Neither budget can block a protective OFF or the return from an override, but [other conditions still can](docs/OPERATING_POLICY.md#28-budgets-and-confirmation).
- **Protective pause:** when a supported heater reports that it has paused itself, the controller waits instead of treating it as a change made by the owner.
- **Commissioning gates and fault supervision** keep read-only operation separate from automatic heating. An unresolved protective exit or uncertain state is reported honestly; ordinary missing forecasts remain diagnostic information rather than repeated nuisance alerts.

The intent is to preserve the manufacturer's protections and all established bridge safeguards while making the controller useful. We do not assume that a cloud response proves element operation, or that the cloud will always be available.

Read the [app options and authentication recovery guide](thermowatt-heater/DOCS.md) before enabling cloud access.

## Settings

Configure the controller through Home Assistant's Devices & services interface. Example/default values below are starting points from the reference design; saved installations may differ.

| Group | Main settings |
| --- | --- |
| Hot water | Baseline 45 °C (45/62 supported); normal storage 62 °C (62/70); optional boost 70 °C (62/70). Role ordering must be valid. |
| Heating times | Completion margin 30 min; daytime start, storage-ready and baseline times; weekend daylight threshold 0.5 kW and return-to-baseline time 18:00. |
| Tariffs | Flat, two-peak or custom schedule; off-peak, peak, shoulder and feed-in rates; time zone and contract clock; tariff verification. |
| Solar | Optional boost, peak heating policy (default: never schedule peak heating), forecast enablement, uncertainty and household-load margins. |
| Equipment | Tank capacity (default 315 L), element rating (3 kW), usable inverter output and expected useful share of extra heat. |
| Economics | Minimum boost saving, per-kWh benefit margin and minimum benefit before waiting for a cheaper window. |
| Sensors | Heater status/mode, cloud health/request counter, grid sign, PV/household power, optional CT power/energy, optional forecasts and shared-energy source/validity. |
| Safeguards | Meter freshness, commissioning records, four-state command qualification, request/command budgets and optional phone notification service. |

The controller deliberately restricts supported automation targets; it is not an arbitrary setpoint scheduler. Control-critical settings must be edited with automatic control disabled. See the [complete generated settings reference](docs/SETTINGS.md) for exact defaults, allowed ranges, units and mapping requirements.

## Dashboard and energy monitoring

The optional dashboard offers a dedicated hot-water view with reported and desired target, measured element status and energy (when mapped), boost eligibility and plain-English decision reasons, override controls, cloud health and diagnostic reports. A broader Home dashboard includes power flow, energy totals, device-level energy and optional lights, weather, bathrooms and door monitoring.

![Hot water dashboard example](docs/owner/screenshots/hot-water-desktop-1920.png)

*Repository preview rendered in Home Assistant using synthetic data, not a live household screenshot.*

Use the [generic dashboard profile](homeowner/generic/) and map your own entities instead of copying the reference household's mappings blindly. A native-card fallback is available for the unified dashboard. See the [Home dashboard guide](docs/owner/HOME_DASHBOARD.md), [device energy guide](docs/owner/DEVICE_ENERGY.md) and [dashboard/report guide](docs/owner/INTERFACE.md).

## Getting started

This is a household-developed, unofficial project. The repository is public, but wider distribution and compatibility qualification are not established. Use the reviewed stable `main` revision, not experimental development code. One heater/controller and one bridge per cloud account are supported; other models and firmware need independent qualification.

**Requirements:** a compatible Thermann Smart Electric heater and working vendor account, Home Assistant OS (or a supported Supervisor environment), MQTT/Mosquitto, internet access and an amd64 or aarch64 host. Solar, CTs, GoodWe, EMHASS and dashboards are optional.

[![Add this fork as a Home Assistant app repository](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2FMuntedDaze%2Fha-thermowatt-heater)

The repository button only adds the source; it does not install or authorise control.

1. Back up Home Assistant and any existing bridge data. Install/configure Mosquitto and the MQTT integration if needed.
2. Add this fork's repository in the Home Assistant app/add-on store and install **Thermann Hot Water**. Do not run another bridge against the same account.
3. Configure credentials privately. Cloud and command access are off by default; enable read-only cloud access and authorise the initial authentication attempt deliberately according to the [app guide](thermowatt-heater/DOCS.md). Keep commands disabled.
4. From the reviewed revision, copy `custom_components/thermann_shadow/` into `/config/custom_components/`, restart Home Assistant and add **Thermann Controller** via Devices & services. The custom integration is installed separately from the app.
5. Map your actual heater entity, vendor mode, last successful poll, cloud health and request-attempt counter. Configure your tariff, equipment and any optional power/forecast sources. Observe the controller in shadow mode with automatic control off.
6. Verify the appliance's supported modes/targets and the applicable tariff, meter and command commissioning requirements before separately enabling automatic control. Do not mark commissioning complete solely to remove a warning.
7. Optionally install the dashboard and forecast inputs.

Existing users should follow the [upgrade guide](docs/owner/UPGRADE.md) and current [changelogs](CHANGELOG.md). Preserve the existing integration entry, MQTT entity IDs, bridge credentials, authentication guards and command journal. Do not uninstall/reinstall merely to clear a fault.

## Reliability and limitations

The repository includes deterministic offline tests and simulations covering cloudy days, weekend fallback, no-forecast operation, solar qualification, meter faults, tariff transitions, failed commands, authentication, cloud outages and restarts. See [scenario coverage](docs/evidence/SCENARIO_COVERAGE.md) and the [controller changelog](shadow_controller/CHANGELOG.md).

Those tests support the design but cannot certify physical heater operation, plumbing compliance, savings or compatibility with every Thermowatt device. Actual savings depend on hot-water demand, element rating, tariff, feed-in credit, weather, native behaviour and measured data quality. If the vendor cloud is unavailable, the controller cannot guarantee a new target will be applied; use the official controls and investigate actionable faults.

## Documentation

[**Operating policy**](docs/OPERATING_POLICY.md) is the authoritative requirements document. Older records are historical and must not override it.

| Document | Use it for |
| --- | --- |
| [Every setting](docs/SETTINGS.md) | Exact options, defaults, units, ranges and sensor mappings |
| [**Maintenance guide**](docs/MAINTENANCE.md) | Leaving it running, what to do when something changes or fails, recovery, testing and releasing |
| [Owner handbook](docs/owner/HANDBOOK.md) | Everyday operation, examples, tariffs and troubleshooting |
| [Overrides and holidays](docs/OVERRIDES.md) | Rules, actions and limits |
| [App options](thermowatt-heater/DOCS.md) | Cloud access, polling, command protocol and authentication recovery |
| [Controller](shadow_controller/README.md) | Architecture and controller documentation |
| [Upgrade guide](docs/owner/UPGRADE.md) | Updating an existing installation without losing state |
| [Forecast setup](shadow_controller/FORECAST_SETUP.md) | Connecting optional EMHASS forecasts |
| [Shared energy](docs/owner/SHARED_ENERGY.md) | Meter selection, freshness, provenance and migration |
| [Dashboard and diagnostic report](docs/owner/INTERFACE.md) | Controls, explanations and collecting a report |
| [Home dashboard](docs/owner/HOME_DASHBOARD.md) · [Device energy](docs/owner/DEVICE_ENERGY.md) | Optional whole-home monitoring |
| [Temperature decision](docs/decisions/HOT_WATER_TEMPERATURE.md) | Why the reference household chose 45/62/70 °C |
| [Changelog](CHANGELOG.md) · [History](docs/history/README.md) | Releases and earlier design/review evidence |

## Credits and disclaimer

Thanks to [waterheater-dev](https://github.com/waterheater-dev) for the original [ha-thermowatt-heater](https://github.com/waterheater-dev/ha-thermowatt-heater) MQTT bridge, to [m4dm4xcy/ha-thermowatt-smart](https://github.com/m4dm4xcy/ha-thermowatt-smart) (MIT) for the meanings of the heater's error codes and status flags, and the Home Assistant and companion integration communities whose work makes this setup possible.

This independent fork is maintained by [MuntedDaze](https://github.com/MuntedDaze). It is not affiliated with or endorsed by Thermann, Thermowatt, Reece or Ariston. The vendor cloud interface may change without notice. Installation, live authentication, command commissioning and automatic operation each require a separate deliberate decision by the person responsible for the installation.

For issues, include the app/controller versions, relevant redacted diagnostics and the expected versus observed behaviour. Never publish credentials, tokens, private device identifiers or unredacted account data.
