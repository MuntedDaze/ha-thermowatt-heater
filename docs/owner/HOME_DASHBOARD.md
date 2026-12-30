# Unified Home dashboard

A separate, optional dashboard for everyday household use (power flow, today's energy and money, weather, lights,
bathroom fans and towel rails, doors) with detailed pages for everything else. It does **not** touch the existing
Thermowatt or Tapo dashboards, or any camera dashboard.

The pictures in [`screenshots/`](screenshots/) show an earlier layout of the Home page.

## Files and profiles

| File | Purpose |
| --- | --- |
| `homeowner/home_mapping.yaml` | **This household's verified profile** (entity IDs, `battery_present: false`, weather, lights, original bathroom devices, door contacts) |
| `homeowner/generic/home_mapping.yaml` | **Assumption-free defaults** for anyone else: no battery assumed, no weather, no lights, no device names |
| `tools/build_home_dashboard.py` | Generator. `--check` (CI), `--report`, or `--mapping FILE --out-dir DIR` for your own profile |
| `homeowner/home.yaml` | Dashboard (uses `homeowner/www/thermowatt-power-flow-card.js`) |
| `homeowner/home_no_custom_card.yaml` | Same dashboard with a native power-flow fallback |
| `homeowner/home_energy_package.yaml` | Optional package: kW sensors, daily energy, status |
| `homeowner/generic/home.yaml`, `home_energy_package.yaml` | Generic-profile outputs (kept current by CI) |

**Private details** do not belong in this public repository. The public files call the weather card *Local weather*. Keep your own place name in
a file outside it (for example `place: My town`) and build your copy with
`python tools/build_home_dashboard.py --private FILE --out-dir DIR`. Its entries replace those of `home_mapping.yaml`. This changes only the text
shown: the weather itself comes from the location set in Home Assistant.

The committed outputs are generated from the mapping files and checked in CI, so **nothing has to be searched
and replaced by hand and the generator never needs to be run on your Home Assistant**. Verified owner mappings:
GoodWe power and energy entities, `weather.home`, the original bathroom entities (`sensor.main_temp_humidity`, `sensor.main_temp_temperature`,
`switch.main_fan`, `switch.main_towel_rail`, and the Ensuite equivalents) and the door contacts
`binary_sensor.garage_door` / `binary_sensor.front_door_door`. `status` marks each as `verified` (checked against
this installation's recorder history/registry) or `owner-confirmed` (supplied by the owner).

## Views (December 2026 refinement)

Seven visible tabs, in this order: **Home, Energy, Device energy, Hot water, Bathrooms, Lights & Doors, System.**
The old `/lights` and `/doors` addresses still work: they are hidden views that forward to `/lights-doors`.

| View | Contents |
| --- | --- |
| Home | One screen on a tablet in landscape: live energy flow with today's figures, **grid money** (today's import cost, export credit and net, yesterday's net), a seven-day forecast, household light tiles, bathroom fan and towel-rail tiles, door status and a one-line **system strip** (it never says "all normal" before the status has been read) |
| Energy | Period chips (Last 24 h, Today, Yesterday, 7 days, month, Last month). The **household energy distribution** (Sankey: solar to household and export, grid to household, household to measured devices and unmeasured), solar used directly, independence, self-consumption and device coverage over **the same completed hours**, the expandable Live power now diagram, a 24 h power chart (import above zero amber, export below zero cyan), daily history of generation, household, import and export, **energy cost** (import cost, export credit only when a feed-in rate is configured, net) the three largest reporting loads, and solar **actual against the EMHASS forecast** |
| Device energy | Period chips (Today, Yesterday, 7 days, this month, last month, **custom range** within the loaded history), totals with coverage, a ranking of devices, whole-house reconciliation, a sortable compact list (Now, selected period, Today, This month, Since monitoring began) whose rows expand to voltage, current, 24 h, 7 day and monthly history, and the monthly comparison. See [DEVICE_ENERGY.md](DEVICE_ENERGY.md) |
| Hot water | Status (temperature, heater, tariff, element and meter, meter commissioning), **Everyday controls** (Automatic heater control, optional solar boost lock), **Overrides & holiday** (start, schedule, edit or cancel an override; leave now or book a holiday; what the heater has confirmed), heating plan, eight days of boost history, solar boost and controller reasons, a 48 h temperature and measured element-power chart on one aligned time axis, polling and cloud diagnostics (status age, last/next poll, interval, requests, commands, last command), **Advanced** (hold/resume, fault acknowledgement) and the settings link. Previous acknowledged faults are collapsed; a current fault is always visible |
| Bathrooms | Two matching columns (one on a phone): humidity, temperature, background humidity, shower detection, actual fan and towel status, compact fan and towel controls, the configured fan length and drying hours (tap to change), and humidity, temperature and relay history on **one aligned time axis** with gaps shown as gaps. One shared **Tapo Controller settings** link |
| Lights & Doors | The household lights with brightness and an **All displayed lights off** button (only those lights), troubleshooting collapsed; doors **monitoring only**: current state and how long, a seven-day contact timeline and a named event log. A closed garage contact is not a fully-open or moving door; a closed front door is not locked |
| System | One attention banner (actionable faults in red, unknown or stale required data in amber, nothing otherwise), then Thermowatt, Tapo, whole-house measurement (GoodWe preferred, HK1000 fallback, freshness, recovery hold), the three Shelly circuits, EMHASS forecast, and links to both integrations' settings and diagnostic reports. A previous acknowledged fault is collapsed |

**Home tiles:** solid yellow = on or running; near-black = off; yellow outline = a towel rail **queued** (requested or
waiting for off-peak, not heating); green outline = door closed; solid yellow = door open; dashed = unavailable or
unknown; red = fault. A tile shows the **observed** state, never the request alone, and tiles do not move when a
state changes. On the detailed pages, grey = off or inactive and blue = on or active.

## Design

* **One colour language.** Green = solar and direct use (and healthy status), amber = grid import and attention,
  cyan = grid export, blue = household use, purple = measured devices, grey = unmeasured. Every colour has a label
  or sign next to it. Lights keep their yellow on-state.
* **Compact and consistent.** Display cards use a 13 px small-caps title, 28-44 px numbers, 14.5-16 px body text and
  48 px high buttons. Unknown, unavailable, zero and partial values stay distinct: a dash is never zero.
* **Pages lay themselves out from the width they are given** (`thermowatt-page`): wide (1000 px and over), medium
  (640 to 999 px) and narrow columns, chosen from the available CSS width, so the sidebar, browser zoom and
  portrait/landscape all work. Each card keeps its own height. Home fits a tablet in landscape without scrolling.
* **Controls.** The control buttons are generated from the **native tiles' own definitions** (the same states, the
  same single action, the same confirmation text), so nothing can be operated that could not be before.
  Tapping a control that needs confirmation opens a dialog with **Cancel focused**. Nothing is called on load.
* **Charts.** One small dependency-free renderer draws every chart at the card's real pixel width. A reading that
  is unavailable or unknown is a grey gap, never zero and never interpolated; `maxHoldMs` stops a sensor that
  stopped reporting from drawing a flat line.
* **No custom-card fallback.** `homeowner/home_no_custom_card.yaml` keeps the previous native composition (with the
  same seven tabs and a combined Lights & Doors view).

## The tablet (Galaxy Tab S7 FE) and the other screens

The Companion app in landscape gives a 1204x633 window; with the 56 px header and 56 px icon rail about **1148x576**
is left for the page, which is the layout target (immersive mode gives more height, an open sidebar less width).
The Home card measures the space it has and sizes itself to it: two columns from 860 px wide, one column below that
(portrait and phones, which scroll). Tiles are at least 48 px high. Width is capped at 1480 px on large desktops.

## Home page contents

* **Energy now:** the animated flow (solar, house, grid in kW) and four figures for **today since local midnight**:
  Solar today, **Used directly** (a dash until the Home energy package has a complete day, never a guess), Imported
  today and Exported today (a figure that does not cover the whole day is shown as a lower bound, `≥`).
* **Electricity bill:** today's estimated total first, then import, export credit and the daily supply charge, and
  yesterday's total. A minus sign is a credit. `≈` marks a price not confirmed for that date.
  With hours missing the headline says **Partial estimate today** and how many; with a quarter or more missing it shows no
  total, only the parts that are known. The Energy page has the details.
  An estimate, not the retailer's bill. See [Costs](DEVICE_ENERGY.md#tariffs).
* **Status line:** **System** with a green tick, or the worst problem by name and how many more there are. "System" opens the
  System page; the problems open a window with all of them, critical ones first, and a way to each affected page. Then the tank's
  last temperature near the bottom, the controller's own operating mode, the requested temperature and whether the element
  heats now; and the tariff until its next change. On a narrow screen the requested temperature and "element off" are left out;
  "heating" never is.
* **Weather:** current conditions and seven days.
* **Lights:** one tile per light in `lights.household`. A tap switches it the other way. A hand marks a change made by a person
  and shows when it ends.
* **Bathrooms:** a tap starts a fan or, at off-peak, a towel rail at once. Where there is something to lose or to know it asks
  first: a room that is still damp, drying time that would be cleared, a peak price that only queues the drying. A rail
  never heats at the peak price. See [the popups and questions](../HOME_DEVICE_SETTINGS.md).
* **Doors:** monitoring only. A tap opens Lights & Doors; there is no lock or garage command.

Hot water, humidity and temperature readings, graphs, heating plans and polling details are on their own pages.

## Hot water page controls

All controls use entities that already exist, with a confirmation for each significant action:

| Control | What it is | Confirmation |
| --- | --- | --- |
| **Automatic heater control** ON / OFF | `switch.thermann_shadow_automatic_heater_control`, exactly as before: OFF stops all automatic commands (the heater keeps its mode); ON is refused by the integration until commissioning is complete | stopping and starting |
| **Optional solar boost** enabled / disabled | `switch.thermann_shadow_enable_optional_solar_boost`: only allows extra solar storage, never forces the heater on or off. **The integration locks this setting while Automatic heater control is on**, so the tile is greyed with that reason ("locked: automatic control is on"); turn automatic control off first to change it | changing it |
| **Overrides & holiday** | the controller's own actions (`start_override`, `schedule_override`, `cancel_override`, `set_holiday`, `cancel_holiday`); see [OVERRIDES.md](../OVERRIDES.md) | every start now, and every cancel |

Hold / Resume and the **Thermowatt Settings** button (to the integration's own settings, diagnostic report and
commissioning) are under *Advanced*. No policy, solar-surplus protection, cloud-request limit, safety limit, recovery
or commissioning rule was changed, and the dashboard does not bypass the lock on the solar-boost setting.

## Bathroom settings

The Bathrooms page shows two settings per bathroom as the Tapo Smart Controller's own **number entities**:
`Manual Fan Duration` (5-120 min, the length of *Run fan*) and `Towel Drying Duration` (1-12 h in steps of 0.5, the
cumulative off-peak drying hours after a shower; the default stays 4). They **are** the integration's saved options
(the same values *Configure* edits), so there is one source of truth and no second timer or automation. Setting one
reloads the Tapo integration exactly as *Configure* does, after saving timers and schedules. Installing never changes
either value. The **Tapo Controller Settings** button opens the integration's own settings for everything else
(humidity tuning, tariff windows, relays).

## Lights (an explicit household list)

The dashboard shows **only explicit household lights**, on Home, on Lights & Doors, in the counts and in *All
displayed lights off*. A light is explicit when it is listed in `lights.household` in `homeowner/home_mapping.yaml`
or is a switch you have given the label `show_as_light`.

**Lights switched by a Tapo relay** appear in Home Assistant as `switch` entities. Add the label and they show at
once, with the same tiles, with nothing to regenerate: **Settings → Areas, labels & zones → Labels** (create
`show_as_light` once), then **Settings → Devices & services → Entities**, open the relay's switch and add the label.
(Or list its entity ID under `lights.household` to fix its order.) Do not use *Show as light* on the switch: that
creates a second entity for the same lamp. A tile shows the relay's reported state, so a wall switch is reflected
once the TP-Link integration reports it. Nothing about the relay, its physical switch or its Tapo Smart Actions changes.

The bathroom fan and towel-rail relays, the garage door relay (`lights.never`) and the controllers' own switches are
never lights, even if labelled.

**Camera lights** (infrared, illuminator, night vision, or any light belonging to a camera or camera integration) are
never shown, counted or switched here, including in troubleshooting lists. This only filters the dashboard: no
camera entity, camera dashboard or recording setting is changed.

(The generic profile has no household list and still discovers lights automatically.)

### Room for a lighting controller (not built)

Automation (motion delays, garage-aware outdoor lights, sunset and sunrise, manual overrides, diagnostics) is planned
for the Tapo Smart Controller and is **not** part of this dashboard. The dashboard is ready for it in this way:

* The household list and label stay the one definition of "a household light". Tiles keep switching the light entity
  itself, so manual control does not depend on the controller.
* Controller settings and diagnostics belong on **Lights & Doors**, as the controller's own entities, the way the
  Bathrooms page shows the fan and towel settings. Home stays on/off only.
* The controller should refer to the existing light and switch entities, not create duplicates of them.

**A light that is missing.** The **Lights** page lists every light Home Assistant has loaded that is not shown,
with the reason (hidden, diagnostic entity, label, group, duplicate, unavailable, excluded). A **lamp on a smart
plug or relay is a *switch* in Home Assistant, not a light**, so it is never shown automatically (Home Assistant cannot
tell a lamp from a heater); the page lists switches that look like lamps and says how to show one: give the switch the
label `show_as_light` (it then appears as an on/off tile, without brightness). Disabled entities have no state in the
frontend, so they cannot be listed there: Settings -> Devices & services -> Entities (show disabled) lists them.

To hide a light you do not want:

1. **Easiest, no YAML:** give it the Home Assistant **label** `hide_from_dashboard` (Settings -> Areas, labels &
   zones -> Labels: create a label with that name, then add it to the light's entity settings). It disappears
   at once.
2. Or list its entity ID under `lights.exclude` in `homeowner/home_mapping.yaml`, regenerate, and paste the
   dashboard again.

**Light names** follow Home Assistant, which takes them from the Tapo app: rename a light in Tapo, then reload the
TP-Link entry for it or restart Home Assistant. A name set in Home Assistant wins over the Tapo one. To pin a
different name on the dashboard only, use `lights.names` (for example `light.dining_room_light: Dining room`) or a
`name:` on its `lights.household` entry, then regenerate. The card never changes a light
automation or device configuration: it only calls `light.toggle` when you tap and `light.turn_on` with a
brightness when you move a slider.

## Lighting schedule (optional, NOT active until you install it)

`homeowner/optional/evening_lights_schedule.yaml` is two automations: lights **on two hours before local sunset**
(a sun trigger with a -2 h offset, so it follows the seasons and Home Assistant's own time zone, daylight saving
included) and **off at 01:00** local time. It targets the Home Assistant **label `Evening lights`** (id
`evening_lights`), so there is no entity ID in the file and a new light joins by getting the label. There is no
condition and no "state changed" trigger: it acts at exactly those two moments and never turns a light back on or off
afterwards, so manual on/off and brightness always work, the schedule is never disabled by a manual change, and the next
event still runs normally. If Home Assistant is restarting at one of those moments the event is skipped (no
catch-up). Nothing else controls these lights: the Tapo controller and Thermowatt have no light automation. The
Lights page has a tile for each of the two automations (on/off, each confirmed) and shortcuts to Automations and
Labels. Install steps are at the top of the YAML file (create the label, copy to `/config/packages/`, check
configuration, restart). Tests: `tests/test_lighting_schedule.py` (configuration, no manual interference, no entity
IDs, 01:00 exists exactly once every local day through both daylight-saving changes, sunset-minus-two-hours moves with
the seasons).

### Summary of Home Assistant labels (distinct purposes)

| Label ID | What it controls | Does it affect automation or other cards? |
| --- | --- | --- |
| `show_as_light` | Shows a `switch` (e.g., a lamp on a smart plug) on the dashboard **Lights** card (on/off only, no brightness) | No — display/toggle inclusion only; does not add the switch to the evening schedule |
| `hide_from_dashboard` | Hides an unwanted `light` entity from the dashboard **Lights** card | No — display exclusion only |
| `evening_lights` | Selects which lights or lamp switches the **optional evening schedule** turns ON 2 h before sunset and OFF at 01:00 | No — only used if you install and enable `evening_lights_schedule.yaml`; does not show a switch on the Lights card unless it also has `show_as_light` |

To inspect why a newly added third light is missing on your live Home Assistant:

1. Open the dashboard **Lights** page and check **Why some lights are not shown** and **Switches that look like lamps**.
2. If it appears under *Switches that look like lamps*, add the label `show_as_light` to it.
3. If it is not listed there at all, open **Settings -> Devices & services -> Entities**, enable *Show disabled entities*, and search for the device name (or check **Developer Tools -> States** for its domain and state).

## Install / upgrade (nothing is overwritten, no integration is reset)

Existing configuration entries, entity IDs, learned baselines, towel schedules and saved options are untouched.

1. **Tapo Smart Controller v0.4.0** (from `MuntedDaze/tapo-smart-controller`): replace the whole
   `/config/custom_components/tapo_smart_controller/` directory, then **restart Home Assistant** (required).
   Saved options are kept (nothing is rewritten), and the four new number entities appear. v0.4.0 also confirms a
   rapid humidity rise at a second reading before starting the fan (see that repository's
   `docs/HUMIDITY_DETECTION_REVIEW.md`).
2. **Cards (one file):** replace `/config/www/thermowatt/thermowatt-power-flow-card.js` with
   `homeowner/www/thermowatt-power-flow-card.js`. It now contains the power-flow, panel, lights and Device energy
   cards. To bypass browser caches, edit the dashboard resource URL (Settings -> Dashboards -> ⋮ -> Resources)
   to `/local/thermowatt/thermowatt-power-flow-card.js?v=16` (increment the `?v=N` suffix on every card update),
   then hard-refresh desktop browsers. No Home Assistant restart is required.
   - **Android Companion app cache requirement (important):** The Home Assistant Android Companion app WebView
     can retain a stale custom-card bundle even after bumping `?v=N`, which may appear as an old layout or visual
     alignment regression on tablets/phones. After every card update, clear the Companion app frontend cache:
     open **Settings -> Companion app -> Troubleshooting -> Reset frontend cache** (or in Android App Info, tap
     **Force stop** and **Storage -> Clear cache** — leave **Clear storage** alone), then reopen the app.
3. **Energy package:** replace `/config/packages/thermowatt_home_energy.yaml` with
   `homeowner/home_energy_package.yaml`. Run **Developer Tools -> YAML -> Check configuration**, then
   **Reload template entities**. The daily utility meters and the integration sensor are defined exactly as
   before, so **no restart is needed** and their accumulated data is kept (unique IDs are unchanged).
4. **Dashboard (required for the redesign):** open `/home-control/` -> ⋮ -> Edit -> ⋮ -> **Raw configuration
   editor**, replace the content with `homeowner/home.yaml`, save. Only that dashboard changes. The card file and the
   dashboard go together: an old dashboard still works with the new card file, but a new dashboard needs the new
   card file.

Dependencies: Home Assistant 2024.8 or newer, Tapo Smart Controller 0.4.0 (the Bathrooms page needs its number
entities). No HACS cards.

## Power-flow card

SEMS+-style three nodes: solar top, house bottom left, grid bottom right; green = solar supply and export,
orange = import, grey and stationary = inactive; chevron speed proportional to power (3 / kW seconds, 0.5-8 s);
label **Grid Import / Export / Idle / Unavailable**; kW to three decimals. Unavailable, unknown or stale
(> 15 min) readings show `--`, never zero. A line is drawn only when every measurement it needs is present and the
three readings agree (house = solar - export + import within a tolerance); otherwise it stays grey with a
"Readings not in sync" note. Units must be W or kW. Reduced-motion mode shows static arrows that still point in the
flow direction. Dependency-free SVG, redraws only when a value changes, theme-aware (light and dark).

## Energy: how the figures are obtained, and what was investigated

| Figure | Source and rule |
| --- | --- |
| Live solar / house / grid | measured GoodWe entities (W) -> kW |
| Solar today | the inverter's own daily generation |
| Grid import / export today (Home tiles) | Home Assistant **long-term statistics** (`statistic` card, change over the local day) on the verified lifetime counters: retroactive, available from day one, no new metering |
| Household today | energy balance **solar + import - export** from the inverter counters (a measured figure; battery-free only) |
| Solar used directly / self-consumption % | solar - export, and that divided by solar (>= 1 kWh generated) |
| Integrated household estimate | `sensor.home_consumption_estimate_today`: integration of sampled house power; **labelled an estimate** because outages leave gaps |

**Status sensor** `sensor.home_energy_status` (`ready`, `collecting_first_day`, `sources_unavailable`,
`inconsistent`, `battery_unconfirmed`) drives the dashboard. While it is not `ready` the Home screen shows
"Collecting daily data" (or the specific reason) instead of unavailable tiles; nothing is ever turned into zero.

Rules for `ready`: battery confirmed absent; solar, import and export counters are numeric kWh, non-negative and
reported within 30 min; the lifetime import/export counters are **not declared as a non-cumulative
`measurement`** (`total` and `total_increasing` are accepted, and a missing state class is accepted because
`utility_meter` does not need one; the inverter's daily generation counter is not required to have any particular
class); the daily meters have a valid first reading and their `last_reset` falls from **30 seconds before to 2
minutes after this local midnight** (a scheduled reset fires at 00:00:00), so a meter created at 00:09, one last
reset at 23:55 the day before, a missed midnight reset or a stale previous-day reset is rejected; and export does
not exceed generation (strict, no tolerance, never clamped). Midnight uses `now()` in local time, so Hobart's
daylight-saving changes (2 am) do not matter.

**What `ready` cannot prove:** Home Assistant cannot show whether an inverter counter was available through
midnight. If it was offline, the gap is added to the first reading after it returns, so that day can be
overstated. The status sensor's `limitation` attribute says so; check the morning figures after any outage.

Findings on the readings you reported:

* The two raw import/export utility meters showing `unknown` with `last_valid_state: None` immediately after
  installation is **expected Home Assistant behaviour, not a mapping error**: a utility meter takes its first
  reading from the next change of its source counter after start-up. The GoodWe lifetime counters only change in
  0.1 kWh steps, so import/export meters can wait minutes or (for export at night) hours. The package now reports
  this as `collecting_first_day`, and a wrong unit, missing `state_class` or stale counter as `sources_unavailable`.
  If a meter is still `unknown` hours after a counter has visibly changed, check Developer Tools -> States on the
  source counter for `unit_of_measurement: kWh` and `state_class: total_increasing`.
* Counter resets (a counter decreasing) are handled by the utility meter as a new cycle; restart persistence is
  provided by HA's own state restore for utility meters and the integration sensor.
* The historical long-term statistics are used directly on the Home screen. The daily meters are only needed for the
  derived figures, which Home Assistant cannot compute from statistics inside a template.
* I could not read your live entity registry from here; the unit/state-class checks above are therefore enforced
  by the package at run time rather than assumed.

## Limitations (need supervised testing on your system)

* The dashboard was rendered by a real Home Assistant frontend (Home Assistant 2026.11) with synthetic entities;
  it has not been viewed on your own instance.
* No physical device was operated; towel, fan and humidity behaviour is simulated or replayed.
* The Home page is fitted by measurement; a browser zoom other than 100 %, or a very short window (under about 420 px
  tall), makes it scroll rather than shrink further. On a phone it is a normal scrolling column. First-day energy
  figures appear after the first midnight following installation.
* The tablet fit was measured at the tablet's accurate CSS viewport in a real Home Assistant frontend, not on the
  tablet itself.

### Dashboard recorder coverage

Household generation, import and export retain the existing GoodWe statistics mapping. The live power display
reads the validated selector and can report HK1000 while that source is active. Historical balances use the shared
eligible hours of the mapped statistics. An hourly counter change following a gap is held out when the change may
span multiple hours. Complete five-minute coverage can recover an hour. Device statistics for the reconciliation
use those same hours and display partial coverage when an individual meter is missing data.

The Hot water page shows the dedicated circuit meter's last seven local days where that meter is mapped. Pale
bars indicate incomplete days and a dash indicates no usable statistics. The chart uses the existing Recorder data.


## Reading the v16 Hot water page

Home Assistant chooses a policy. The heater can be in native Manual mode while automatic control is enabled.
A confirmed target and the latest bottom reading can be much older than the circuit power reading.
With the overnight target at 45 °C, an approximate eight-degree differential means a restart near 37 °C.
That is a guide. Only the appliance decides when its element runs. Expand diagnostics to investigate polling and commands.

### Reading solar boost history

Expand today, yesterday or an earlier day. The card asks the local recorder for today and the previous seven local dates.
It never contacts the heater. The history is limited by recorder retention, sensor availability and outages. A missing value
is shown as a dash. A day with no starts seen during incomplete recording cannot establish that there was no boost.

1. Policy wanted state `storage` is a request. Only the overlap of an ACTIVE solar session, automatic control, storage policy
   and a reported Manual 70 °C target qualifies. This excludes manual overrides, ordinary 62 °C heating and the period before confirmation.
   A transition into ACTIVE counts as a start. A session carried across midnight contributes usage on both days and starts on one.
2. A confirmed command needs a matching Manual 70 command record within three seconds of activation, a submission in the prior ten minutes
   and a confirmed result. A controller may adopt an existing setting without issuing a new command. Day high is the highest bottom
   reading recorded that day, including outside boost. It is neither the whole-tank temperature nor proof of a boost.
3. Heating time integrates reported circuit power above the element threshold (2 kW on this approximately 3 kW circuit).
   Energy uses changes in the dedicated cumulative kWh meter, allocated across the interval by measured watt-seconds.
   This excludes standby, clips the edges to the session and avoids charging the same energy twice. These are estimates from
   discrete reports. Sites with a different element or shared meter must revalidate that threshold and mapping.
   The calculation rejects resets, unavailable samples, counter and power disagreement and gaps over three minutes
   except quiet standby of at most ten minutes with negligible change. A session still awaiting a closing reading can show a dash.
4. In the battery-free profile the signed grid and PV readings use the same GoodWe and HK1000 source selection as Home.
   The heater is the marginal load. Assign positive net import up to heater power to the heater and cap the residual by
   simultaneous solar generation. Small unmatched quantities remain unattributed. Withhold the split for stale readings
   (over 90 seconds), missing units or more than 5% unattributed energy. A split describes an allocation, not physical tracing.
5. The scenario values the same heating energy at the dated off-peak rate, less grid energy at the period's rate
   and solar energy at the forgone feed-in rate. It can be negative. It assumes equal useful heat and ignores extra storage
   losses. Missing or assumed prices, incomplete attribution and missing records can prevent a benefit estimate.
   Standing charges cancel. This is not a measured reduction in a bill.

No extra entities are installed. Detailed readings are requested only for qualifying sessions (at most the latest 16 windows per refresh).
A recorder outage can hide short runs. History does not substitute for commissioning.

## Reading bathroom humidity

Above background compares current relative humidity with the room's learned baseline at full precision.
A rounded difference of three percentage points can exceed the idle threshold. The label alone does not detect a shower,
request a fan start or indicate a failed relay. Active drying also accounts for humidity changes with temperature and hidden steam.
