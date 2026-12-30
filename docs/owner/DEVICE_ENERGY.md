# Device Energy view

The third view of the unified Home dashboard. It reports the electricity used by the individual metered
devices that expose energy monitoring through Home Assistant: **today**, **month to date**, **previous completed
months**, a monthly comparison, per-device monthly history and the last seven days. It is separate from the
whole-house Energy view and **read-only**: it never sends a command and never polls a device.

## Other in dashboard v16

The summary, ranking and matched table columns use the intersection of completed recorder hours for generation,
imports, exports and every selected device. Household = solar + import − export. Other = household − monitored.
It includes measurement differences and unmetered use. Other has no live watts or lifetime counter.
Power-only devices use estimates, marked accordingly. Device detail and cost charts still show all available records.
Daily and monthly Other charts include expandable totals and coverage. Compare partial periods with care.

The card allows ten minutes for hourly compilation. Before the first compiled hour it shows collecting data.
Only an hourly value or twelve distinct five-minute values qualify. The recorder accounts for normal meter resets.
Negative deltas, unexplained changes across gaps and duplicate intervals cannot establish matched use.
Missing hours are omitted from every term and disclosed. With no matches the table retains individual readings
and the summary withholds the split. UTC buckets bounded by local dates accommodate daylight saving.
Export beyond generation or monitored use beyond household by more than 0.30 kWh blocks that calculation.
Smaller negative differences can round to zero with a note. This fixed allowance reflects the resolution of three counters.
A battery, unsupported meters or duplicate source identifiers also prevent attribution.

Discovery selects one preferred counter per device and excludes measuring parents of circuits on the same platform.
Two independent meters measuring overlapping physical loads cannot be inferred from names. Exclude one in the mapping
when installing a submeter. Removing a device can change reconstructed comparisons. Recorder history is preserved.

## Where it lives and why

* **Thermowatt repo** (the dashboard repo): the card `<thermowatt-device-energy-card>` is inside
  `homeowner/www/thermowatt-power-flow-card.js` (one resource, no new file to register), configured by the
  generated `homeowner/home.yaml`.
* **Tapo Smart Controller is untouched.** Energy monitoring is independent of the control algorithms: if the card
  fails or the view is removed, the controller, the Home screen and every other view carry on.
* **No new entities, no new helpers, no package.** The accounting is Home Assistant's own **long-term statistics**
  (persistent, survives restarts, handles counter resets, keeps history indefinitely). Nothing is reset or
  recreated, so there is nothing to upgrade or migrate and no existing counter or statistic is touched.

## Layout

The view is one full-width **page card** (`thermowatt-device-energy-page`, in a panel view) that arranges four
stacked sections with container queries: a top row placing **summary** beside the **last seven days** (stacking
into a single full-width column on narrow screens), a full-width **whole-house balance hero** (`balance`), and a
full-width **device list** (`list`) with **Today**, **Month**, and **Monthly** tabs (sortable by power, today, or
month, with expandable per-device detail rows). The parts are instances of the same card with a `part` option
(`summary`, `week`, `balance`, `list`; legacy parts `monthly`, `daily`, `history` and default `all` remain
supported) and they **share one statistics load**, so the page makes the same number of queries as a single card
would. (A panel view is used because Home Assistant's sections grid does not always honour a wide section.)

## Discovery (nothing hardcoded)

At run time the card reads Home Assistant's device and entity registries and finds every device that has
energy-monitoring sensors. Discovery is **capability based** (`platforms: auto`, the default): any integration is
considered (TP-Link/Tapo, Shelly, and any future one) except those whose energy sensors are not a device's own
consumption: helpers derived from other sensors (`template`, `utility_meter`, `integration`, `statistics`,
`derivative`, `min_max`, `filter`, `trend`), the whole-house sources (`goodwe`, `goodwe_local_server`) and this
project's controllers (`thermann_shadow`, `tapo_smart_controller`, `emhass`). Change that list with
`exclude_platforms`, or restrict discovery to named integrations with an explicit `platforms: [tplink, tapo]`:

0. **Aggregate meters are not counted on top of their circuits.** A device that other metering devices of the same
   integration hang off (`via_device`) is an aggregate. A Shelly Pro 3EM in monophase mode is a parent device
   (the whole 3EM) with three circuit devices; only the three circuits are counted, and the parent is shown in a
   note ("1 aggregate meter not counted"). A single-circuit meter with no children is counted as itself.
   **Returned, exported or produced energy is never a source**; neither are today/yesterday counters of another
   period (see below).

1. **One source per device**, so today / month / lifetime counters of the same device are never added together:
   the best cumulative counter (`device_class: energy`, state class `total` or `total_increasing`, unit kWh/Wh/MWh;
   a lifetime "total consumption" is preferred, then the monthly, then the daily counter), otherwise its measured **power**
   (`device_class: power`, W/kW), whose energy is then an **estimate** (mean power x time) and is marked *est.*
2. **Real names:** the device's name as you configured it in Home Assistant.
3. A Tapo device without any energy or power sensor (a bulb, for example) is **not shown as zero**: it is counted
   in "N without energy monitoring".
4. Hidden entities are ignored; a device appears once however many entities it has.

**Include / exclude.** In `homeowner/home_mapping.yaml` (`device_energy`): `exclude` (device names or entity IDs),
`include_only`, or `exclude_label` (any Home Assistant label ID). Regenerate and paste the dashboard again. **Adding a
device** needs nothing: new energy-capable devices from any metering integration appear automatically.
`exclude_platforms` and the label also keep an unwanted integration or circuit out (for example an upstream
whole-house meter from a future integration).

## Whole-house energy balance

A compact section (a Sankey-style diagram, a Today / month toggle and a table of ten figures) that relates the
inverter's measurements to the individually monitored devices. It is **energy only**: device costs elsewhere in
this view are tariff-valued estimates, not grid spending, and **no solar is attributed to individual devices**.

| Figure | Definition (confirmed battery-free installation) |
| --- | --- |
| Solar generation, Grid import, Grid export | long-term statistics of the verified GoodWe counters in `homeowner/home_mapping.yaml` (`energy.solar_today_energy`, `grid_import_total`, `grid_export_total`) |
| Solar used directly | generation − export |
| Household consumption | generation + import − export |
| Monitored devices | sum of the Tapo devices' statistics (one source per device) |
| Unmeasured consumption | household − monitored |
| Solar self-consumption | solar used ÷ generation (shown from 1 kWh generated) |
| Solar independence | solar used ÷ household (shown from 0.5 kWh consumed) |
| Monitored share | monitored ÷ household |

* **Nothing new is measured or polled.** The balance reuses Home Assistant's recorder statistics for the existing
  counters and the devices; there is no new meter, helper, package or background service. Daily-counter resets
  (the inverter's daily generation counter, the Tapo daily and monthly counters) are handled by the statistics
  themselves: each reset starts a new cycle, so the `change` over any period is the energy used.
* **Same period for every figure.** All sources are summed over the same **complete hours** (to the last whole hour;
  the running hour is excluded so reporting latency cannot distort the comparison), from local midnight (Today)
  or the first of the month (Month, midnight Australia/Hobart, DST aware). Today shows "collecting" until the first
  complete hour.
* **Invalid results are withheld with the reason, never clamped.** Missing or incomplete statistics for any
  inverter source, a source without long-term statistics, or export above generation by more than the counters'
  resolution (3 × 0.1 kWh) withhold the whole balance. Within that resolution the result is rounded and a note says
  so. If monitored devices exceed household consumption by more than measurement error (the larger of 0.3 kWh
  and 5 %), only the unmeasured figure and monitored share are withheld, with an explanation (check for a device
  measured upstream of another, or a wrong source).
* **Incomplete is not unmeasured.** If a device has missing, late-starting or no statistics, monitored energy is
  shown as a lower bound (**≥**) and unmeasured consumption as an upper bound (**≤**), with a warning; it is never
  presented as confirmed. Energy estimated from power (**≈**) is flagged too.
* **Latency.** The newest hour is only used once Home Assistant has had ten minutes to compile its hourly row, so
  the balance may stop up to an hour and ten minutes behind the clock (the note says "to 6:00 pm"). Statistics are
  attributed to when Home Assistant recorded a reading, so a device that reports a minute late shifts at most that
  minute of its energy into the next hour; this can bias an hour's unmeasured figure slightly, and monthly totals
  not at all. Monitored devices in the balance therefore use complete hours only and can be slightly below the
  Today and month tables, which include the hour in progress.
* **Devices that cannot be used.** A monitored device whose statistics unit is not recognised (or that has no
  statistics) is counted as incomplete, so unmeasured consumption becomes an upper bound. A device with no energy
  or power sensor at all (a bulb) is genuinely unmeasured: its consumption is part of the unmeasured figure.
* **Solar counter.** Generation uses the inverter's daily generation counter through long-term statistics, which
  treat each reset as a new cycle. A glitch in that counter (a dip that is not a reset) would be counted as one;
  this has not been observed on the live entity and cannot be detected from statistics alone. Only mappings
  marked `verified` or `owner-confirmed` are used.
* **Battery.** The formulas only hold without a battery. The dashboard passes `battery_present` from the mapping
  (`false` for this installation); anything else withholds the balance.

## Tapo sources: daily and monthly counters

The 12 live devices (Dishwasher, Fridge, Washing Machine, JRIG, Server, Dryer, Network Cupboard, Main Towel Rail,
Main Fan, Garage, Ensuite Towel Rail, Ensuite Fan) each expose `sensor.<device>_current_consumption` (W),
`sensor.<device>_today_s_consumption` and `sensor.<device>_this_month_s_consumption` (kWh, `total_increasing`) and
**no lifetime counter**. Source selection is explicit: a lifetime counter if one exists, otherwise the **monthly**
counter (the fewest resets), otherwise the daily one, otherwise power (an estimate); a "yesterday", weekly or yearly counter is
never a source. A counter's kind is read from its translation key or the last words of its entity ID, never from the
device's name. Exactly one counter per device is used, so the daily and monthly counters are **never added together**.

**Cross-check.** The other counter is kept only as a check: the statistics-derived energy for today is compared with
the device's own daily counter, and for the month with its monthly counter. A row that differs by more than rounding,
5 %, or about a quarter of an hour at the device's present power is marked **≠ device counter**, and the balance
section shows both totals. (A device whose own day does not start at Hobart midnight will show a difference.)

## Tariff and cost rules

* **Tariff windows are not duplicated:** they are read from `energy_monitoring/entity_map.yaml`, the same source as
  the Thermowatt energy package (Aurora Tariff 93: weekdays 07:00-10:00 and 16:00-21:00 on the **fixed AEST clock**
  all year; everything else off-peak).
* **Allocated when consumed:** every statistics bucket (5 minutes for the last ~10 days, 1 hour before that) is
  assigned to the tariff in force at the start of that bucket, not the current tariff. Windows are hour-aligned,
  so allocation is exact at these resolutions.
* **One dated price list, shared by every money figure:** current prices are set on the Thermowatt controller; the
  dashboard keeps the dates. See [Tariffs](#tariffs) below.
* **Days before the first confirmed date** are valued at the earliest listed price and marked **≈**: they are **not
  verified historical costs**. kWh are never affected. If no price exists the card shows kWh and withholds cost (never
  $0).
* **Estimated tariff-valued operating costs, not Aurora charges.** No daily supply charge, no solar feed-in credit,
  and no assumption that device energy came from the grid (there is no device-level solar attribution). Household
  grid spending remains separate on the Energy view.

## Statistics, units and completeness

* **Hourly for history, 5-minute only for the last hours.** Hourly long-term statistics cover the whole period (they
  are kept indefinitely). 5-minute statistics are used only for the last three hours, and only for an hour that has
  no hourly row yet, so no hour is counted twice and no retained history is skipped, whatever your recorder's
  short-term retention is. Day and month boundaries are whole hours, so allocation to the tariff is exact.
* **Units come from the statistics metadata** (`recorder/get_statistics_metadata`), not from the live sensor: Wh,
  kWh and MWh energy and W, kW and MW power are normalised to kWh. A source whose statistics unit is not recognised
  (or that lacks a sum or mean) is **not shown or guessed**; the summary says how many were left out.
* **Coverage is explicit.** For each row the card checks every *completed* hour of the period (the running hour is
  never expected). A recorded **zero** shows `0.000 kWh`; a device with no statistics shows "no statistics (not
  zero)" and is excluded from the total (which then says "N without data"); **`from <time>`** means statistics begin
  after the period starts; **`N h missing`** means hours inside the period have no statistics (a gap); and a
  total with any of these is marked **incomplete** (previous months: **partial**). Periods are bounded by their
  real calendar day or month.
* **Staleness:** the summary shows when the statistics were loaded. If a refresh fails, the last good figures stay on
  screen with "Latest refresh failed ... showing statistics last loaded at HH:MM"; after three refresh intervals
  without a refresh a "may be out of date" note appears. Failed loads are retried at most once a minute.

## Previous months are reconstructed, not archived

There is no ledger and no background job. Completed months are **recomputed on every load** from long-term
statistics for the devices and energy sources discovered **today**. So a device removed or disabled since, or a
device whose chosen source changed, drops out of (or changes) earlier months; the card says so under the table. If
you need frozen monthly totals, export them (for example Home Assistant's Energy dashboard statistics export, or a
copy of the table each month); that is intentionally not built here.

## Day and month boundaries

Days and months roll over at **midnight Australia/Hobart** (daylight-saving aware: a 23-hour and a 25-hour day are
handled), independent of the browser's time zone. The card deletes nothing, so history survives month and year
rollovers (subject to the reconstruction note above). The active month is labelled. This assumes a zone whose
midnight falls on a whole hour (Hobart does).

## Accuracy limits (read this)

* Resolution is one hour (5 minutes for the last few hours). A device that reports slowly, or a gap in
  reporting, is attributed to when Home Assistant recorded it; a missing hour is **skipped and flagged, never zero**.
* Power-only devices are estimates (mean power over each bucket).
* Counter resets are handled by Home Assistant's statistics; a device that is unavailable simply has no data for
  that time.
* Existing history is reused: anything the recorder already holds is reported (the card fetches the last 6 months,
  `history_months`). Statistics begin when an entity first got a state class, so earlier periods show as partial.
* Costs use the rate schedule's dates; if your actual rates differed in the past, add dated entries.

## Source selection limits

Nested devices (a Tapo plug measuring a circuit that also contains another monitored plug) cannot be detected, so
their energy would be counted twice in "monitored"; the balance then reports the inconsistency only when monitored
exceeds household consumption. Exclude the outer device in `device_energy.exclude` if that is the case.

## The one thing I could not check

I have no access to your Home Assistant registry, so the exact entities your Tapo devices expose are not verified.
The discovery rules above avoid assuming names, but if a device does not appear, or a wrong counter is picked, run
this once in **Developer Tools -> Template** and send me the output:

```
{% for integ in ['tplink', 'tapo'] %}{% for e in integration_entities(integ) if state_attr(e, 'device_class') in ['energy', 'power'] %}
{{ integ }} | {{ device_attr(device_id(e), 'name_by_user') or device_attr(device_id(e), 'name') }} | {{ e }} | {{ state_attr(e, 'device_class') }} | {{ state_attr(e, 'state_class') }} | {{ state_attr(e, 'unit_of_measurement') }}
{% endfor %}{% endfor %}
```

## Install

Nothing extra: the Device Energy view is part of `homeowner/home.yaml`, and its card is in the existing
`/config/www/thermowatt/thermowatt-power-flow-card.js` (replace the file; hard-refresh). No package, no restart.

## Why the whole-house balance can say "solar generation statistics are incomplete" (the November gap)

The balance uses long-term statistics and needs **every completed hour** of solar generation, grid import and grid export
in the period. When one source has hours with no statistics row, the balance is withheld (never estimated, never zero).
The balance card now **lists the exact missing hours** for that source (by day, with the run length) and says whether
every one falls overnight.

**What a missing hour is.** Home Assistant writes an hourly statistics row only if the sensor reported a usable value
during that hour. The GoodWe inverter switches off when there is no sun and its entities become *unavailable*, so
**an inverter that sleeps every night leaves no rows for the dark hours**. Over a month that is a gap in every night,
which is why a month-long balance reports missing solar statistics even though nothing was lost in the day. A
restart, a network drop or a replaced sensor leaves a gap in the same way; the listing shows which case it is (a gap
in daylight is not an overnight shutdown).

**What is and is not lost.** For a cumulative counter Home Assistant adds the energy counted across a gap to the first
hour after it, so a long period's *total* normally stays right, but **which hours it belongs to is not recorded**.
That is why per-hour views (tariff costs, today's hourly shape) are affected and why the card withholds the balance
instead of assuming the missing hours were empty. Nothing in the card invents a reading for the gap, and the figures that
were recorded are unchanged.

**Decision for the owner (not changed here):** treating a source that is *unavailable only overnight* as having no
generation in those hours is physically reasonable for solar, but it would change how the balance is calculated, so it
is left as a separate, explicit decision. The Home page "Imported/Exported today" figures already show a lower bound (`≥`)
when a day is not fully covered.

## Tariffs

Aurora **Residential Time of Use (Tariff 93)**, confirmed by the owner from 4 November 2026
(AUD, GST included; the feed-in credit carries no GST):

| Price | Rate |
| --- | --- |
| Peak import | 0.361878 per kWh |
| Off-peak import | 0.170200 per kWh |
| Solar feed-in credit | 0.092760 per kWh |
| Daily supply charge | 1.723469 per day |

Peak is Monday to Friday 07:00–10:00 and 16:00–21:00 **standard time** (in daylight saving 08:00–11:00 and
17:00–22:00 on the clock); everything else, weekends included, is off-peak. No public-holiday exception is applied.

**Where each thing is set**

| What | Set it | Used by |
| --- | --- | --- |
| Current peak, off-peak and feed-in prices; peak times | Thermowatt controller settings (Energy page → Tariff → tap a price, or *Controller settings*) | heater decisions and the dashboard |
| Start date of a price, supply charge, earlier prices | Energy page → **Record a tariff change** (administrators) | dashboard money only |
| EMHASS import prices | its own copy, `load_cost_forecast` in `configuration.yaml`, and its options | EMHASS only |

**When Aurora changes your prices:** set the new prices on the controller, record the change with its first day
(the form starts from the controller's prices), and update EMHASS. Records are kept in Home Assistant's shared
storage, are included in Home Assistant backups and apply to every device. Earlier periods keep their prices. A record
with the same date replaces it; a mistaken record can be removed under *Tariff history*.

If you put a **new** price on the controller and have not recorded it, today uses the controller's price marked `≈`,
earlier days keep the recorded price, and the card says so. If the controller still holds an older recorded price
(you recorded a change but have not updated it), the recorded price is used and the card asks you to check. A change of **peak
times** also needs the dashboard regenerated (`energy_monitoring/entity_map.yaml`); until then the card warns that
they differ.

**The bill.** *Est. bill* = import − export credit + supply. The supply charge counts in full from the start of each local day,
once a day, also on the 23 and 25 hour days when the clocks change. Import, export credit and supply are always shown apart.
Payments, rebates, concessions and account credit are not included.

* Where recording began inside a period ("from 10 Dec"), energy **and** supply are counted from that day.
* Hours without a record are counted and left out. Nothing is filled in, and they are never taken as zero use. An hour that
  either meter missed counts as missing. The hour in progress is counted as far as it is recorded and is never "missing".
* **How complete a figure is** stands under it:

  | It says | Meaning |
  |---|---|
  | complete | Every hour of a finished period is recorded |
  | so far | Nothing is missing; the period is still running |
  | since 10 Dec | Nothing is missing, but the records began inside the period |
  | Partial estimate, 5 of 24 h missing | Recorded costs and all supply charges. The real bill is different |
  | Not enough data. Known: $1.89 | A quarter of the hours or more are missing: no total. *Known* is what was recorded plus supply |
  | No total, no energy records | Only the supply charge is known |
  | supply charge only | The first minutes after midnight |
* In the first minutes after midnight there is no energy reading yet: today is the supply charge alone, and says so. If there is
  still nothing after the first hour, the total is withheld.
* *Solar saving* is generation minus export, at the import price of that hour. It is not in the bill and not subtracted from it.

**Two different checks.** The *formula* is verified: with a bill's own quantities it gives that bill's amounts to the cent. The
*recorded energy* is not reconciled by that: it needs one complete billing period in Home Assistant's own records, compared with
the bill's kWh for import peak, import off-peak and export. Until that has been done, treat the dashboard's totals as estimates.

**Checking against a bill:** the dashboard prices what Home Assistant recorded from the inverter or meter, so it
differs from a retailer's bill wherever recording has gaps or that meter differs from the retailer's. Choose **Custom range** on
the Energy page and enter the bill's first and last day.

## Periods, coverage and the subset balance (December 2026)

Both the Energy and the Device energy pages have a shared period selector. Every boundary is a **local midnight**
(Australia/Hobart, so a day is 23 or 25 hours on a daylight-saving change), and statistics are hourly, so energy is
only ever summed over whole hours.

* **The balance is strict first.** If every source recorded every completed hour, the figures are exactly those of
  the earlier release.
* **A period with missing hours is no longer withheld outright.** The balance then covers only the completed hours
  that **solar generation, grid import and grid export all recorded**, and the hour after each gap is also left out:
  Home Assistant puts the energy a cumulative counter gained across a gap into the first hour after it, so that hour
  cannot be attributed. Totals and percentages describe exactly those hours; the card says "Covers N of M completed
  hours", lists the missing hours and which source lacked them, and never estimates, zero-fills or interpolates.
* **Measured devices** are summed over the same hours. A device that is missing from any of them makes measured
  energy a lower bound (≥) and unmeasured use an upper bound (≤).
* **Inconsistency is flagged, not clamped.** Export above generation withholds the balance; measured devices above
  household use beyond the measurement error withholds the unmeasured figure with the reason.
* **The hour in progress is provisional** and kept out of the diagram; it is shown on its own line.
* **Costs** use the peak/off-peak rates (≈ marks an assumed start date). Export credit appears **only** when a feed-in price
  exists (`device_energy.export_rates` in the mapping, same shape as `rates`, or the controller's verified feed-in setting);
  without it the total is withheld. A device's cost never includes a share of the supply charge.

Custom date ranges use the hourly history configured by `device_energy.history_months`. The device detail still
shows Recorder lifetime energy when available. A disagreement where the Recorder lifetime result falls below known
monthly consumption suppresses the lifetime figure and keeps the recorded start date. The dashboard uses the Recorder's
normalised cumulative sums and requests kWh (energy) and W (mean power) explicitly so a display-unit change cannot
rescale history incorrectly.
