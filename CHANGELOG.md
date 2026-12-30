# Changelog

## Dashboard v16 · 31 December 2026

Install the generated Home dashboard and card together. Change the resource to `?v=16`.
This dashboard-only release keeps the heater controller, app and all heating protections unchanged.

- Device energy reconciles Other, household and monitored kWh over matched complete hours, including seven-day and monthly comparisons.
- Hot water separates automatic boost sessions, command confirmation, metered heating and estimated energy sources. See the methodology in the Home dashboard guide.
- Refined tablet layout, status wording, collapsible live flow and diagnostics, fractional humidity background and mapped time zones in light settings.
- Roll back by restoring the matching v15 card, YAML and resource suffix. No recorder, entity or configuration migration.

## Dashboard v15 · 30 December 2026

Card file and dashboard: use `?v=15`, **together with Tapo Smart Controller 0.6.0**. With an earlier controller the light and
door settings say that they need it; everything else works.

- **Tiles** offer what makes sense now: a fan that runs says whether the room is still damp before you stop it, and a timed run
  can be ended or made longer; a towel rail at the peak price says that drying is queued and when it starts. An unavailable
  or faulty device explains itself. A press shows "Working…" until the device has really answered, and more presses send
  nothing.
- **Light and door settings:** any number of schedules with a form to add, change, reorder and delete them; pausing; how long a
  change by hand lasts, as a habit or for this time only; when it ends; one press to resume.
- **Electricity bill:** Home leads with today's estimated bill, the full daily supply charge included. The Energy page adds this
  year, a custom range to compare with a bill, and what directly used solar saved (never part of the bill). Where recording
  began inside a period, energy and supply are both counted from that day. Just after midnight the supply charge is shown
  alone until the first reading. **A cost is now a plain amount and a minus sign means credit.**
- **How complete the bill is:** "so far" while a period runs, "complete" when every hour is there, "Partial estimate" with the
  number of missing hours when some are not. With a quarter of the hours or more missing no total is shown, only what is
  known. Missing use is never counted as zero, and an hour that either meter missed counts as missing.
- **After switching a light** a message says when automatic control resumes, with one press to change that. Tiles tell
  scheduled, automatic, by hand, paused and not responding apart.
- **Door alerts:** switching them off or pausing them says what is lost before it happens.
- **Status line:** a green tick and "System", or the worst problem by name and how many more. "System" opens its page; the
  problems open their details, critical ones first, with a way to the page of each affected device.
- **Hot water** on Home: the tank's last temperature with its age, the controller's mode (overnight baseline, daytime heating,
  solar boost, peak standby, manual or scheduled override, holiday, protective pause, hold, automatic off, fault), the
  requested temperature and whether the element heats. It opens the Hot water page, the tariff the Energy page.
- Low batteries and offline sensors are no longer listed here: the controller reports them once. `system_health.tapo_sensors`
  and `tapo_contacts` are no longer read.

## Dashboard: Tapo improvements (not released)

Card file and dashboard only: use `?v=14`. Works with Tapo Smart Controller 0.4.4; made for 0.5.0 and household package 2.

- **Bathrooms:** Shower, then Drying. **Stop drying** whenever a towel cycle is running or waiting. The last fan run, with
  its length and why it stopped.
- **System:** names the Tapo device and what is wrong with it. Low batteries and offline motion sensors appear only when
  there are any.
- **Door popup:** a delay for each door, 24-hour monitoring with a countdown, and whether the phone received the alert.
- **Light popup:** says when a light was switched off by hand and when it works again.
- **Lights & Doors:** the old evening schedule card is gone. The optional schedule file itself still works.

## Controller 0.20.0 and Thermann Hot Water 1.6.0 (not released)

Apart from the solar start threshold below, heating policy, timing, polling, sign-in and restart behaviour are unchanged.

- **Solar boost starts at 3.0 kW** of measured surplus held for 10 minutes (was 3.3 kW), in and out of peaks. The element can
  draw slightly more, so a boost starting at the limit may import a little. Import above 0.2 kW for 10 minutes, lost readings
  and the peak rules still end it, exactly as before.

- **Command allowance:** default 12 in any 24 hours (was 6), adjustable from 4 to 24 (was 4 to 10). Required heating and
  overrides may still go 6 further. A saved value is kept on upgrade. The app's allowance for a fresh reading before a
  command rises from 24 to 36 a day so it cannot run out first. The allowance guards against a runaway fault; it is not a
  manufacturer limit. **Before going back to 0.19.0, set it to 10 or less**, or that version will not start.
- **Protective pause:** on firmware 07.00.09.06 the heater can switch itself off for a while in hot surroundings. This was
  mistaken for someone changing it in the Thermann app, which stopped automatic control until resumed. The controller now
  waits, sends no heating command, and carries on by itself afterwards. A real change by the owner still takes over. If the
  heater starts again while heat is not wanted, up to three early readings per pause look for the end of it.
- **Solar surplus** now shows in peaks and at weekends too, with how long it has lasted, the lowest recent value, what is
  needed and everything that is holding a boost back.
- **From the heater itself**, using the reply already read: error codes, antibacterial cycle, unsettled reading, remote
  control, surrounding air temperature, Wi-Fi signal and firmware. Optional, and no extra cloud requests. The meanings come
  from other owners, not the manufacturer. The antibacterial flag does not prove hygiene.
- **Element starts and short bursts** over 24 hours, from the circuit meter. Counting only.
- **Repairs notices** for conditions that need the owner: controller fault, app signed out, lost connection, heater not
  returned from an override, circuit meter silent for an hour, and a pause longer than 4 hours. They clear by themselves.
- **Scheduling an override:** the form checks times as you choose them. A start that has passed is never moved silently: it
  offers *Activate now*, which keeps the finish. Expired, too short, too late and too soon after another command are each
  explained, and the controller applies the same checks. A waiting override can be edited or started in its own place.
  Before, a 30-minute window submitted seconds after its start was refused as too short.
- **Starting an override now** asks first, and names it, if it would release Hold, end the pause after a change in the Thermann
  app, replace a running override or end a holiday. The action takes these in `confirm`. The 12-hour button is unchanged.
- **Override card:** *Scheduled*, *Due, waiting* and *Active* are separate, and an active override shows the heater target and the
  element on their own lines, with the reason when the heater has not been changed yet. The form shows the length as you choose,
  with the 30-minute minimum, and never changes a time. Requested target, confirmed target, water and element are labelled apart.
- **While an override or holiday is in control,** the solar boost section says it is paused and by what, instead of "No decision has
  been reported yet", and a confirmation names the override target instead of the solar boost target.
- **Holiday on the Hot Water page:** leave now or book a departure, with a return date and time; change or cancel it. It is the
  existing Holiday mode, which switches the heater Off. Heating starts again at 00:00 on the day of return (5 hours before a
  return earlier than 05:00), so there is hot water. New actions `set_holiday` and `cancel_holiday`; the date entities still work.
- **After a restart** the first decision is made from the new reading, not from the remembered heater setting. If the heater had been
  changed meanwhile, the first command could be wrong. Alerts about possible heating are raised again. A confirmed
  override is no longer reported as not applied while the first reading is awaited.
- **Switching optional boost off** during a solar boost in a peak carries on at 62 °C as intended, without an Off in between.
- **Forms:** Back and Escape close only the form, and a confirmation covers exactly what was shown.
- **Home page:** the public files name the weather card *Local weather*. A private file outside the repository can set the name shown.
- **Maintenance guide** for looking after the system: `docs/MAINTENANCE.md`.
- **Hot Water page:** clearer wording for heater mode, thermostat, commands and requests. The card file changes: use `?v=13`.
- Credit: error-code and status-flag meanings from [m4dm4xcy/ha-thermowatt-smart](https://github.com/m4dm4xcy/ha-thermowatt-smart)
  (MIT). No code was copied.

## Controller 0.19.0: hot water overrides (not released)

- Immediate and scheduled overrides to 62 or 70 °C for 30 minutes to 24 hours, each with an explicit heating
  permission: free electricity window or paid grid heating. Automatic solar boosting is unchanged. New actions
  `thermann_shadow.start_override`, `schedule_override` and `cancel_override`, and a *Hot water override* sensor.
- Overrides survive restarts; expired or missed windows are never started late. The command that lowers the heater
  afterwards is not blocked by the command limit or request budget, the return stays owed until the heater confirms
  it, and a delayed return raises a notification that stays until resolved.
- Hot water page: an override card replaces the 12-hour tile and shows controller mode, heater mode, requested and
  confirmed temperature and element state separately. The 12-hour buttons keep their entity IDs and behaviour.
- Limitation: the heater has no device-side timer, so it cannot end an override by itself. An outage or failed
  command at the end can leave it at the override temperature, in some cases until you act.

## Dashboard: everyday Home page and energy costs (not released)

- Home keeps the power flow, today's energy, seven-day weather and system strip, and adds grid money (today's import
  cost, export credit and net; yesterday's net), household light tiles, bathroom fan and towel-rail tiles and door
  status. Hot water details, humidity and temperature, sliders and graphs stay on their own pages.
- Energy page: cost table for today, yesterday, this week, last week, this month and last month, with historical
  dated prices, missing hours, the current hour, supply charge and estimated total.
- Tariff: confirmed Aurora Tariff 93 prices and supply charge from 4 November 2026 (earlier days marked estimated);
  Energy page shows the tariff, opens the controller's own price settings and records dated changes (administrators,
  kept in Home Assistant's shared storage). A price changed on the controller applies from today until recorded.
- Lights come from an explicit household list, plus relay switches labelled `show_as_light`; camera infrared and
  illuminator lights, fan, towel-rail and garage relays never appear.
- The power-flow diagram on Home grows to fill its card instead of staying one fixed height.
- Light names follow Home Assistant (and so the Tapo app); the three fixed bulb names are gone.
- Device settings popups (lamps, outside lights, toilet, fans, towel rails, door-left-open alert) from a settings
  button or a long press; a tap still does the quick action. They write to the existing helpers and controller
  entities and store nothing themselves. Doors stay monitoring only.
- Large screens scale the whole Home page; short tablet screens compact it so it does not scroll.
- The controller's settings and EMHASS are not changed.
- No controller, automation, integration, camera or heater-cloud change. Cost figures read recorder statistics only.

## Controller 0.18.5 (app 1.5.1 unchanged)

- **Shared energy selector & dashboard parity:** Preserve the shared
  `sensor.home_energy_*` measurement entities (`grid_export_positive: false`)
  and `source_entity` indicator (`Inverter` / `HK1000` / `No source`) on both
  Home and Energy power-flow cards. Update `home_energy_package.yaml` to take
  its power inputs from the shared `sensor.home_energy_*` selector so import,
  export, and household consumption continue accumulating through valid
  fallback periods without duplicating measurements or manufacturing energy
  when unavailable, while keeping existing `unique_id`s and lifetime counters
  unchanged. Guard `sensor.home_self_consumption_today` availability against
  non-numeric daily solar readings.
- **Dedicated circuit-meter commissioning readiness:** Debounce short
  element switching transients (`power_ambiguous` for up to 15 s when a prior
  valid reading existed) while preserving the last valid element state across
  ambiguous ramps so `OFF → ambiguous → ON` and `ON → ambiguous → OFF`
  transitions always enforce the true post-switch boundary and never pair a
  pre-switch grid reading with post-switch circuit power. While awaiting the
  first post-switch grid observation (including delayed delivery of pre-switch
  grid observations, bounded by `grid_max_age_seconds`), block new optional
  starts and never add transitional samples while allowing an already-authorised
  boost to continue without spurious withdrawal. Fail closed immediately on
  genuine faults (`unavailable`, `stale`, `unit_invalid`, `power_implausible`,
  `unverified`, persistent ambiguity `> 15 s`), pending expiry, or source
  changes with no silent CT-free downgrade; allow steady-state CT-to-grid
  pairing for slower fallback grid cadences within `grid_max_age_seconds`;
  preserve seamless 62 °C → 70 °C CT qualification while in shadow/disabled
  or confirming states. After a genuine meter fault the first recovered valid
  circuit report becomes the new pairing boundary, so a grid observation
  acquired while the element state was unknown can never pair with it (no
  false 3.57 kW surplus sample); normal start-up and restart are unaffected.
- **Controller reason explanations:** Cover every emitted decision, controller,
  boost, grid-sanity, and operational reason code with accurate plain-English
  explanations (`owner_override` vs `12hr_override`, `not_qualified`,
  `heater_meter_switching_transition`, `confirming_*`, `cloud_health_*`).
- **Dashboard & Device Energy fixes:** Show neutral `0 W (unqualified)` instead
  of false `Meter unavailable` for healthy uncommissioned circuit meters; show
  damped primary-recovery hold remaining on the System view; fix mobile
  container-query collapse and missing `≈$` prefix on Device Energy KPIs; guard
  non-numeric states and repeated `setConfig()` calls; fix fallback dashboard
  diagnostics attribute lookup and remove stray `model` panel key.
- **Analysis tools:** Uncouple solar-boost policy study withdrawal timing from
  doubtful-forecast persistence; support short-history EMHASS shadow
  evaluation (`--history 1`) with multi-entity CSV guards. App version remains
  1.5.1 with no bridge changes.

## Controller 0.18.4 (app 1.5.1)

- Alert on persistent heater-observation failures, actionable locks and
  threatened hot water. Use accepted Smart polling deadlines for passive
  alerts and retain unresolved incidents across Home Assistant reloads.
- Add optional shared energy mappings with source and physical-report
  provenance. A source change restarts solar qualification.
- Document the owner’s notification, forecast and daily statistics audit
  and staged migration in `docs/owner/SHARED_ENERGY.md`.

## Controller 0.18.3 (app 1.5.1 unchanged)

- Targeted fault-recovery release: prevents toggling Automatic control or
  Hold/Resume from bypassing `fault_locked`, heals persisted orphaned `0.18.2`
  faults into `fault_locked`, enables safe owner acknowledgement from both
  `fault_locked` and `disabled` with fresh status reinspection and preserved
  `last_acknowledged_fault` / `last_acknowledged_at` audit history, populates
  `sent_at` (from bridge-proven `posted_at`) and `confirmed_at` on confirmed
  commands, and updates the Home Control System tab to separate active faults
  from acknowledged historical failures. App code and version (1.5.1) are
  unchanged. See `shadow_controller/CHANGELOG.md`.

## [1.5.1] — explicit backoff command refusals (with controller 0.18.2)

Addresses the 25 November 2026 live boundary-race incident (`docs/audits/2026-11-25/CLOUD_OUTAGE_RECOVERY_INVESTIGATION.md`).

- **No silent command draining or 60-minute backoff queue stalls.** When a cloud
  status poll fails or the bridge is already in cloud backoff/quota cooldown,
  queued MQTT commands are drained immediately with an explicit terminal refusal
  (`refused_cloud_backoff`, `refused_cloud_quota_limited`,
  `refused_auth_not_ready`, or `dropped_bridge_offline`) instead of being
  silently discarded by `_offline()` or sitting unread until
  `dropped_command_older_than_30s` at recovery.
- Normal 20-second `COMMAND_INTERVAL` pacing while healthy is unchanged, and a
  pending uncertain POST record (`self.pending`) is never overwritten
  (`refused_while_pending` is used instead).
- Unchanged: credentials, tokens, authentication guard, proactive/reactive
  refresh rules, backoff ladder (3,600 s minimum), exact-prior command checks,
  zero-retry POST safety, MQTT topics, options, schema and entity IDs.
- Marked in `breaking_versions` so Supervisor asks before updating.

## Controller 0.18.1 (app 1.5.0 unchanged)

- Final release: solar boosting no longer depends on forecasts (priced on the
  qualified measured surplus when none is available); Forecast.Solar and flat
  household-baseline inputs retired; recovery guidance returns to the agreed
  policy instead of native Schedule; diagnostic report version fixed;
  independent-audit fixes (Override clears a pending protective exit,
  whole-minute peak boundary, report shows solar headroom). App
  documentation updated (recovery section); app code and version unchanged.
  See `shadow_controller/CHANGELOG.md`.

## [1.5.0] — one polling option; obsolete command forms removed (with controller 0.18.0)

Owner decisions D2 and D4 of 20 November 2026 (`docs/OPERATING_POLICY.md`).

- **One polling configuration.** New option `cloud_polling`: `smart` (default,
  the single normal mode) or `fixed` (recovery only). The controller follows
  it automatically (`polling_preference` in diagnostics) and has no polling
  setting of its own. Whenever no valid Smart plan is in force — startup,
  communication problems, a missing or rejected plan, scheduler failure — the
  app reads every 30 minutes. Command freshness (60 s), confirmation, request
  accounting, back-off and authentication guards are unchanged.
- **Removed options:** `polling_mode`, `poll_interval_minutes`,
  `poll_interval_unit`, `adaptive_polling_enabled`, `adaptive_polling_qualified`
  and `event_aware_polling_qualified`. Supervisor drops them from saved options
  on update; a saved custom interval no longer applies (fixed schedule is
  30 minutes). The pre-Smart version 1/2 plans and the Minimum/fixed_30 plan
  modes are no longer accepted.
- **Obsolete command forms removed (D4).** The 1.3.11 bare `Manual:70` (from
  OFF) and `off` (from Manual 70) are refused. Their only consumer was
  Controller 0.6–0.8; Controller 0.9.0 and later (installed: 0.17.1) send only
  the exact-prior `<target>@<prior>` transitions, which are unchanged. Manual
  owner control under `command_policy: legacy` (plain modes and temperature
  writes) is unchanged; only the guarded `Manual:70` form is gone there too.
- Unchanged: credentials, tokens, authentication generation and guard state,
  request ledger, command journal, MQTT topics and entity IDs, command
  validation and confirmation.
- Marked as a breaking version so Supervisor asks before updating. Changes
  polling behaviour and the command allowlist: owner approval required before
  merge; installation needs separate approval.

## Controller 0.18.0 (works with bridge 1.4.1 or 1.5.0)

- One authoritative operating policy (`docs/OPERATING_POLICY.md`); the
  cancelled morning reserve is gone from settings, validation and documents.
  Low-water notification before the evening peak only; the controller follows
  the app's Smart polling choice; 0.3 kW solar headroom constant; 45 retired
  settings migrated into an unread record. See `shadow_controller/CHANGELOG.md`.

## Controller 0.17.1 companion release (bridge 1.4.1 unchanged)

- Configuration cleanup: Back navigation, one Smart polling choice, a separate
  Legacy page and safe preference edits while Automatic is on. Behaviour
  unchanged. See `docs/history/cleanup/AUDIT.md`.

## Controller 0.17.0 companion release (bridge 1.4.1 unchanged)

- Weekend comfort window: first fresh 500 W PV report opens it until 18:00;
  62 scheduled to the 16:00 deadline with forecasts; 70 unchanged. See
  `docs/history/weekend/WEEKEND_STRATEGY.md`.

## Controller 0.16.2 companion patch (bridge 1.4.1 unchanged)

- Removes two avoidable morning solar-boost delays found by synthetic replay:
  a stale rolling command count at recurring boundary times, and GoodWe
  `unavailable` reports erasing qualification before a session (gaps now
  pause qualification and never count as export or permit a start). See
  `shadow_controller/CHANGELOG.md` and `docs/history/solar-delay/INVESTIGATION.md`.

## [1.4.1] — Smart plan acceptance fix (with controller 0.16.1)

- Fixes Smart polling never leaving `fixed_fallback` (production: 0 accepted,
  38 rejected). Home Assistant stores a timestamp sensor state to the whole
  second, so the controller echoed floor(read time); the bridge compared that
  with its sub-second read time within 0.01 s and rejected every genuine plan.
  A whole-second echo now identifies the current read only when it equals
  floor(read time) and no other read of that heater fell in the same second.
  Deadlines stay anchored to the bridge's own monotonic read and land where
  the controller intended (never later). Exact echoes still match as before.
- Clearing the schedule (MQTT reconnect, cloud failure) now also returns any
  copied Smart deadline to the fixed clock-aligned bound, never earlier than a
  cloud cooldown. Before, a discarded eight-hour quiet deadline could leave the
  heater unavailable after an MQTT reconnect until that deadline.
- With on-demand refresh enabled, an MQTT reconnect schedules one rediscovery
  and status read through the ordinary worker, after the existing 300 s spacing,
  authentication, accounting, backoff and quota gates. Flapping cannot repeat it.
- Diagnostics: plan rejection categories, last rejection/acceptance and refresh
  outcomes since bridge start. Closed category names only; the persisted
  journal format is unchanged, so 1.4.0 can still read it.
- No change to commands, authentication, token handling, budgets, the 30-minute
  fallback or saved options/entity IDs.

## [1.4.0] — Smart polling development candidate

- Explicit Smart/fixed/minimum request modes; existing upgrades retain their
  saved settings. v3 expiring leases extend the same bridge scheduler with
  bounded overnight quiet intervals and the original 30-minute crash fallback.
- Ordinary Smart status GETs reuse credentials and retain the existing bounded
  401 refresh/retry path. Command/discovery/confirmation preparation, TLS,
  authentication lockouts, backoff, quotas and exact-prior safeguards remain.
- No live installation, authentication or heater operation by development.

## Controller 0.15.1 companion patch

Completes the missing guarded Manual62 to Manual70 peak-solar top-up using
existing optional economics and command guards. Bridge runtime/version stays
1.3.17; upgrade the installed controller0.14.0 directly to0.15.1.

## Controller 0.15.0 companion upgrade

Bridge 1.3.17 is already installed and remains unchanged. The controller's
completion changes and compatible in-place upgrade are documented in
[its changelog](https://github.com/MuntedDaze/ha-thermowatt-heater/blob/main/shadow_controller/CHANGELOG.md) and
[the current guide](https://github.com/MuntedDaze/ha-thermowatt-heater/blob/main/docs/history/completion/UPGRADE.md). No bridge version bump is needed.

## [1.3.17] - Independent-audit remediation (merged; owner-installed baseline)

- Refuses a command whose due token refresh fails before the heater POST, without
  creating false pending/sent state. Refresh finishes before pending persistence;
  exact-prior freshness and queue age are rechecked. Genuine uncertain POSTs
  remain persisted, confirmed by bounded reads and never blindly repeated.
- Empty device lists use fixed rediscovery with an explicit no_devices diagnostic;
  adaptive synchronisation errors are contained within the normal tick boundary.
- Pair with controller 0.13.0: persisted parked-OFF restore warning and last-observed
  state, independent controller evaluation timestamp and no CT-free pause based on the element's own grid draw.
- Replaces unsupported Supervisor cache staging with merge-then-normal-update
  preparation. Existing identity, options, private state and all default-off
  adaptive/learning gates remain. Owner45/62/70 strategy is unchanged; start fixed 30.
- Authentication lifetimes, locks, retry/backoff and command budgets are unchanged.
  No release, merge, installation, authentication or physical operation performed.

## [1.3.16] - Event-aware polling candidate (unreleased, uninstalled)

- Adds purpose-bounded v2 scheduling plans: explicit quiet baseline/OFF owner
  checks can use 30–90 minutes, while consequential temperature planning rejoins
  half-hour observations. V1 limits and the original fixed fallback remain.
- Advertises supported plan versions. Owner-bound/purpose checks, monotonic
  anchor, expiring lease and journal failure handling cannot authorise a command.
- Command-specific 60-second exact-prior checks, confirmations, credentials,
  token/session heuristics, auth locks/retry/backoff and quotas are unchanged.
  Token refresh remains request-driven, with no idle keepalive.
- Pair with controller 0.12.0. The additional quiet-period permission defaults
  false, including existing installations; all adaptive/learning gates remain
  default off. Source-only owner staging preserves the existing add-on identity.
  No release, installation, authentication or physical heater test occurred.

## [1.3.15] - Integrated adaptive candidate (unreleased, uninstalled)

- Adds disabled-by-default bridge-owned adaptive status scheduling. Expiring,
  status-anchored MQTT plans use monotonic bounded deadlines; missing controller,
  corrupt scheduling state or lost lease falls back to fixed polling.
- Actual request categories, poll deadlines and scheduling reasons are published.
  Confirmation reads replace the anchor; stale hints cannot slide deadlines.
- Authentication, cloud/command enable flags, quotas, backoff and the closed
  OFF/45/62/70 exact-prior protocol retain their guards. No POST retry added.
- Pair with controller 0.11.0 only after review. Both scheduling flags default
  false; hardware qualification and owner-approved rollout remain outstanding.
  No release, tag, merge, deployment, live authentication or heater operation.

## [1.3.14] - Four-state guarded commands (unreleased development candidate)

- Adds only the six missing exact-prior transitions involving Manual 62 to the
  OFF/45/70 protocol; the advertised closed set now has twelve transitions.
- Existing guarded commands, old controller compatibility, authentication,
  credentials, request/backoff budgets, pending-command storage and bounded
  confirmation remain unchanged. No POST is retried.
- Listed as a breaking version so installation requires a deliberate upgrade.
  Pair with controller 0.10.0 after review and separate physical commissioning.
  PR #27/#33 and bridge 1.3.13/controller 0.9.1 checkpoints are preserved.

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.13] - Three-state commands, clock-aligned polling, fewer requests (owner review required)

- **Three-state guarded transitions** for the simplified controller:
  `Manual:45@off`, `Manual:70@off`, `Manual:45@70`, `Manual:70@45`, `off@45`
  and `off@70`. Each names the state it leaves; the fresh status (≤ 60 s, at
  most one pre-command read) must show exactly that state or the command is
  refused with no request. An owner change in the app is never overwritten.
  The 1.3.11 forms `Manual:70` (from OFF) and `off` (from Manual 70) keep
  their meaning for the installed controller 0.7.1.
- **No immediate confirmation read.** It always showed the old mode (T3b,
  T3c, Stage C). The 60 s read is now the first; 300 s and the 360 s deadline
  are unchanged, and the POST is still never repeated. A command now costs 2
  requests (3 with a pre-command read), one fewer than before.
- **Clock-aligned polling** at multiples of the interval (:00 and :30).
  Restarts, on-demand reads, command refreshes and confirmations never move
  the schedule. A due poll is skipped, keeping its slot, when the heater was
  read in the last 3 minutes. A reading is never older than about 33 minutes.
- **Proactive token refresh** *(authentication change)*: a request made with
  a token at least 20 minutes old refreshes it first, saving the 401 that
  every 30-minute poll used to spend. Polling drops from 144 to 96 requests a
  day. The guard, its persisted file format, retry limits, the 5-minute
  cooldown and the 401 lock are unchanged.
- Unchanged: options, credentials, guard state, MQTT topics and entity IDs,
  request accounting, backoff, quota handling and the command allowlist's
  refusal rules. Listed in `breaking_versions`, so it never updates
  automatically.

## [1.3.12] - Display name "Thermann Hot Water"

- The app is now shown as **Thermann Hot Water**, with a description that
  states it is unofficial community software, not a Thermann product.
- Nothing else changes: same slug (`thermowatt_boiler`), options, credentials,
  authentication guard, MQTT topics and payloads, entity IDs and command
  behaviour. The bridge code is identical to 1.3.11.
- Listed in `breaking_versions` like every release, so Home Assistant never
  updates it automatically.

## [1.3.11] - Bounded command confirmation for a delayed cloud readback (owner review required)

- **Why.** In T3b (1.3.10) a stale-status `off` was refreshed once and POSTed,
  and the official app then showed OFF, but the single status read made
  immediately after the POST still showed the old mode. 1.3.10 then published
  that read as current and ended the command as
  `not_observed_in_immediate_status`, with no further check: a delayed cloud
  update looked the same as a command that did nothing.
- **Bounded confirmation.** The old mode right after the POST is now
  `awaiting_confirmation`, neither success nor failure. At most **two**
  follow-up status reads are made, **60 s and 300 s** after the POST; any
  background poll in that window also counts. The command is:
  - `observed_in_status` only when a fresh read shows the requested mode (and,
    for `Manual:70`, a 70 °C target);
  - `unexpected_state_after_command` when a read shows neither the old nor the
    requested state (for example an app change);
  - `not_confirmed_within_limit` when nothing confirms it by **360 s** (also
    when reads fail or authentication locks), for owner action.
- **The POST is never repeated**, including after a POST timeout or HTTP error,
  whose outcome is unknown and is observed instead (`awaiting_confirmation`
  with a fixed `error`). An explicit cloud rejection stays `rejected_by_cloud`.
- **One uncertain command at a time.** While a command awaits confirmation
  every other command, including an MQTT redelivery, is refused with no
  request. It is recorded in `refused_while_pending`, so `last_command` keeps
  the pending record.
- **Restart-safe.** The pending command and the last outcome are written to a
  private `command_state.json` **before** the POST. A restart never re-sends
  it; the next reads (or the deadline) decide it. If that file cannot be
  written, the command is refused before any request.
- Diagnostics: `last_command.observed_mode`, `status_reads`,
  `followups_done`, `posted_at`, `confirm_by`; `command_confirmation_pending`,
  `command_confirmation_followups_seconds` (`[60, 300]`) and
  `refused_while_pending`.
- Worst case per command: 5 requests (pre-command read, POST, 3 reads). The
  30-minute polling, `Cmd` 8 OFF mapping, 70 °C rules, automation allowlist,
  authentication guards, lockouts, refresh budget and `commands_enabled: false`
  default are unchanged.

## [1.3.10] - Actual OFF code and bounded pre-command status refresh (owner review required)

- **OFF is `Cmd` 8.** T3 on the owner's heater showed software OFF reports
  `Cmd` 8 (`WaterHeaterSts` 32) with `T_SetPoint` still 70; Manual 70 reports
  `Cmd` 9 (`WaterHeaterSts` 33). 1.3.9 only knew `Cmd` 16, so OFF showed as
  Unknown and a successful `off` was reported `not_observed_in_immediate_status`.
  `Cmd` 8 and 16 are now both OFF for the vendor-mode sensor, the Home Assistant
  water-heater mode (`off`), status validation, `off` confirmation and the
  guarded `Manual:70` rule. `Cmd` 16 is kept for compatibility (unobserved).
  No other code is treated as OFF. `WaterHeaterSts` stays a raw, unverified
  value; it is not used as element feedback.
- **Pre-command status refresh.** A command still needs status no older than
  60 s. When the confirmed status is older, the bridge now makes **at most one**
  bounded status read for that command (counted as `command_refresh`) instead
  of dropping it as `dropped_status_older_than_60s`. Before that read it checks,
  with no request: configuration, MQTT, queue age (≤30 s), device identity,
  command policy, command text, authentication guard, cloud quota/backoff,
  60 s spacing since any status read and a limit of 24 refreshes per rolling
  24 h. Every target and owner-override rule is then evaluated against the new
  status. A failed read is never followed by the command, gets the ordinary
  status-read backoff, and is reported (`refused_status_refresh_failed` with a
  fixed error code). A command older than 75 s after the read is dropped.
- **Mode re-check (automation policy).** Because a controller's view may now be
  up to one poll old, the fresh status must still show the state the command is
  meant to leave: `Manual:70` only from OFF (target 70 or unusable), `off` only
  from Manual 70 °C. Schedule, Eco, Holiday, an unknown code, or Manual at
  another target is the owner's choice and is refused with no request
  (`refused_mode_mismatch` / `refused_target_mismatch`). This also applies to
  the Home Assistant water-heater *off* button. `legacy` keeps the 1.3.9 rules.
- **No duplicate writes.** `off` when already OFF and `Manual:70` when already
  Manual 70 send nothing (`already_in_requested_state`). A status read made for
  a command counts as the ordinary poll if one falls due in the same tick.
- Diagnostics: `last_command.status_refresh`
  (`not_needed`/`refreshed`/`failed`/`refused`), optional `last_command.error`,
  `command_status_refreshes_24h` and `command_status_refresh_limit_24h`. The
  request ledger gains a `command_refresh` category; an older ledger is upgraded
  with its counts kept.
- Unchanged: authentication, token refresh, the persistent 401/403/429 lockout,
  the 30-minute polling default, the optional demand refresh (still off), the
  automation allowlist, no retries, entity IDs, and `commands_enabled: false`
  by default. Changes heater-command handling: owner approval required to merge.

## [1.3.9] - Guarded Manual command for a local executor (owner review required)

- New `command_policy` option, default **`automation`**: only `MODE=Manual:70`
  (heating permitted) and `MODE=off` (parked) are accepted. Every other command
  (temperature writes, Eco, Auto/Schedule, plain Manual, Holiday, malformed) is
  refused before any cloud request, as `refused_by_policy`. `legacy` restores
  the 1.3.8 command set only when chosen explicitly. Monitoring is unchanged.
- Add MQTT `MODE` payload `Manual:70`. It sends `T_SetPoint` 70 explicitly and
  is accepted only when the fresh observed status (≤60 s) already shows 70 °C,
  or shows software **OFF** (`Cmd` 16) with no usable setpoint (outside
  20–75 °C). A usable setpoint other than 70, OFF included, is refused with no
  request (`refused_target_mismatch`): it is never silently changed to 70.
- While OFF, a reported setpoint outside 20–75 °C no longer fails the poll (it
  would otherwise back the bridge off while the heater stays off); it is
  published with `setpoint_valid: false`. Outside OFF the 1.3.8 validation is
  unchanged. Plain `Manual` refuses an invalid observed setpoint
  (`refused_setpoint_unavailable`) instead of sending it.
- Publish `commands_enabled` and a `last_command` record (fixed result codes:
  dropped/refused/rejected/submitted/observed/not observed, no bodies) in the
  existing diagnostics topic, so a dropped stale command is visible without an
  extra cloud read.
- No change to authentication, token refresh, lockouts, polling, request
  accounting, freshness limits, retries (still none) or defaults:
  `commands_enabled` remains false. Changes heater-command handling, so this
  PR requires explicit owner approval before merge; deployment is separate.

## [1.3.8] - Phase 1 dependent review candidate

- Add optional `on_demand_refresh_enabled`, disabled by default. Non-retained
  `P/<serial>/refresh` with payload `refresh` requests a known-device read in the
  existing worker; the MQTT callback performs no HTTP/authentication.
- Coalesce duplicate requests, enforce five minutes after any status attempt,
  and discard requests during auth lockouts, error cooldowns, disconnection or
  incomplete accounting. Never use demand reads as recovery probes or immediate
  retries. Per-device background deadlines avoid redundant reads/starvation.
- Retain authentication/command implementations and all freshness guards.
  Restore exponential ordinary-error history after restart even when its wait
  expired; healthy local cooldown state remains separate from authentication.
- Extend upgrade fixtures from released 1.3.6 with custom saved intervals and
  add mocked demand/permission/multi-device tests plus a packaged-image smoke
  test with no network, synthetic HTTP and zero heater writes.
- Document Smart polling as a slow-background/explicit-demand pattern, not an
  automatic solar-triggered mode. Phase 2 remains design only. Owner review of
  both dependent PRs is required; neither is merged or deployed by the agent.

## [1.3.7] - Phase 1 review candidate

- Add a Seconds/Minutes selector and clearly labelled single polling value,
  validated to 60–7200 seconds. Retain the historical numeric YAML key and use
  Minutes when units are absent, preserving existing 1.3.6 configurations.
- Classify the exact JSON `error` phrase `Daily request limit exceeded`, even
  with HTTP 200. Preserve unrelated diagnostic codes and the existing persistent
  operator lockout on HTTP 429; do not infer vendor limits or reset times.
- Persist private local attempt totals in six categories, including confirmation
  reads, and ordinary error cooldowns. Best-effort accounting cannot authorise or
  deny authentication/commands; incomplete history is explicitly reported.
- Retain ordinary failure history when restarting after an expired cooldown;
  another failed read continues exponential backoff until a successful cycle.
- Add read-only diagnostic sensors for last successful poll, status age, cloud
  health, last known fixed error and local lifetime request attempts. Retain all
  existing entity IDs and unverified physical-heating state.
- Review the requested forks without copying source files, and document Phase 2
  solar/comfort/control design separately. No heater controls or optimiser added.
- Add mocked upgrade/privacy/quota/diagnostic coverage, strict type checking for
  the new support module, Supervisor validation and native container checks.
  Owner review is required; no automatic merge, deployment or live API testing.

## [1.3.6] - 2026-11-09

- Add `poll_interval_minutes` (whole minutes, 5–120), defaulting to 30 both in
  Supervisor configuration and when older saved options omit the key.
- Add `min_cloud_retry_minutes` (5–1440), default 60. Ordinary errors, including
  `cloud_success_false`, wait at least both intervals and use bounded exponential
  backoff (24-hour ceiling) instead of five-minute retries.
- Log configured intervals, error backoff and fixed-category HTTP-attempt counts
  since startup. Include login/refresh, discovery, status, command writes and
  confirmation reads without secrets. Counts reset on restart; no vendor quota
  or reset window is assumed. Defer an enforced persistent daily budget.
- Keep authentication retries, tokens, cooldowns and persistent lockouts unchanged.
  Retain the existing command-loop cadence, read-after-command behavior and all
  freshness/safety guards; command permissions remain separate and disabled by default.
- Preserve installed credentials, cloud/command flags, generation, private state
  and MQTT identities. Mark 1.3.6 as requiring attention for the slower data cadence.
- Add mocked interval/boundary/failure/recovery/upgrade tests and extend Supervisor
  option and isolated container checks. Document the owner-approved polling trial
  in UPGRADING_1_3_6.md. No quota system, live API test or deployment is added.

## [1.3.5] - 2026-11-09

- Split the read-response envelope diagnostic into fixed codes for a non-object
  body, explicit `success=false`, nonempty `error`, missing `result` and a result
  of the wrong type. No response contents, field values or identifiers are logged.
- Preserve the exact 1.3.4 acceptance rules and first-failure order, including
  optional success flags and empty/false error values. No guessed API forms or
  validation relaxation are introduced.
- Retain authentication, persistent refresh cooldown/lockouts, read backoff,
  heater commands, safety checks, private state/options and MQTT IDs unchanged.
- Add mocked diagnostic/redaction/recovery tests and compare envelope acceptance
  against the released 1.3.4 predicate. Document the next controlled update in
  UPGRADING_1_3_5.md. No live test or Home Assistant deployment was performed.

## [1.3.4] - Controlled-update candidate (2026-11-09)

- Replace hidden `cloud_operation_failed` warnings with allowlisted operation
  and failure codes, distinguishing discovery, status, auth, HTTP, transport,
  response validation and private-storage failures without sensitive logging.
- Distinguish successful password login from token refresh; report recovery
  after a failed cloud cycle. Reused stored tokens do not imply another login.
- Persist a five-minute successful-refresh cooldown in the existing guard
  deadline. A repeated GET 401 during it locks before another refresh, including
  across devices and restarts. Preserve transient retry budgets, existing state
  schema, authentication generation and default-disabled commands.
- Add mocked failure/recovery/redaction and repeated-401 regression tests and
  document why historical warnings cannot establish the actual failing response.
  No live API calls, diagnostic environment or deployment.
- Package the reviewed changes as 1.3.4, retaining the add-on identity, options,
  credentials, tokens, version-1 guard records and all existing MQTT entity IDs.
  Installed cloud/command flags and authentication generation are not reset.
- Add released-1.3.3 synthetic upgrade fixtures, cooldown/session compatibility
  tests and native-container replacement checks for authorised and blocked data.
  Retain the existing 1.3.2 upgrade checks as well.
- Document the controlled Update path in UPGRADING_1_3_4.md. The 1.3.4 attention
  marker highlights the refresh policy change; it does not alter private data or
  settings. No further runtime changes are made during release preparation.

## [1.3.3] - Review candidate (2026-11-09)

### Read-only Thermann update (not deployed)

- Record owner-reported temperature agreement at 17°C current / 70°C target,
  app 3.15.17, heater 07.00.09.06 and Wi-Fi 01.03.21.
- Preserve water-heater IDs and native Unknown for Schedule/Holiday; add one
  read-only Vendor mode sensor, mapping inherited Cmd 17 to Schedule with raw
  Cmd/WaterHeaterSts attributes. New unknown codes retain valid temperatures.
- Preserve the heating binary-sensor ID, but report Unknown and JSON null for
  unverified physical heating instead of decoding bit zero. Ignore old retained
  booleans so they cannot perpetuate a false physical-state claim.
- Review existing commands, manufacturer guidance, schedule/diagnostic limits
  and a staged future test plan. No command/authentication changes, additional
  cloud requests, schedule edits or Windows diagnostic workflow.
- Add mocked mode/status/Jinja/command-contract coverage and extend isolated
  container discovery checks.

### Upgrade compatibility

- Bump the existing add-on to 1.3.3 without changing its slug, options/schema,
  option defaults, state paths, authentication code or existing MQTT entity IDs.
- Preserve installed credentials, saved tokens, consumed retry generation,
  lockouts and cloud/command settings. An interrupted authentication remains
  fail-closed; upgrading is not an authentication reset.
- Mark 1.3.3 as requiring attention because the heating sensor intentionally
  changes to Unknown/null. Existing data/options are retained; this marker does
  not enable or reset settings. New-install cloud and command defaults stay false.
- Add actual-1.3.2-format synthetic upgrade fixtures, option/state compatibility
  tests and native-container replacement checks with preserved private data.
- Document the normal Update path and limits in UPGRADING_1_3_3.md. No feature,
  command, schedule, live cloud test, merge or deployment is added.

## [1.3.2] - Previously installed baseline

### Security and authentication

- Validate login/refresh HTTP status, JSON envelopes and token fields instead of
  assuming every HTTP success contains `result`.
- Persist authentication intent, lockouts, retry budgets and deadlines in private
  `/data`; require a new operator retry generation after rejection, unknown
  responses, interruption or exhausted transient retries.
- Never fallback to password login after refresh rejection or unrelated failures.
  Keep the process alive while locked to prevent Watchdog authentication loops.
- Preserve TLS verification, add timeouts, disable redirects, and remove raw
  response/exception logging and credential command-line arguments.
- Remove unused bundled private key/certificates and their image copies. The key
  remains exposed in Git history; issuer review/revocation is still required.

### Reliability and compatibility

- Default cloud access and commands to disabled, manual boot, and mark 1.3.2 as
  a breaking version. Retain supported Supervisor options and MQTT service discovery.
- Back off cloud failures without re-login; reject retained, stale and invalid
  commands; serialize HTTP work and never replay writes.
- Replace optimistic/fake state updates with validated, allowlisted cloud status
  and MQTT availability. Preserve existing entity IDs.
- Use supported MQTT heater modes (`off`, `eco`, `performance` for Manual).
  Disable invented Holiday end dates;
  temperature changes require fresh Manual status and preserve mode.
- Retain HA base 3.24, use a Python virtual environment and pinned direct
  dependencies; remove unsupported armv7 advertisement.
- Add offline HTTP/socket-blocked tests, static checks and safety documentation.
- Add an explicit standalone one-login diagnostic for later owner approval. It
  never retries, starts MQTT, persists tokens, polls or controls a heater.
- Validate native amd64/aarch64 image builds, installed dependencies, actual
  S6/Bashio startup, isolated authenticated MQTT, clean shutdown and restart in CI.
  Disabled cloud/commands produced zero HTTP attempts despite synthetic commands.
- Validate app configuration/options with official Supervisor 2026.10.5 and
  2026.11.0 schemas without running a Supervisor daemon. Record evidence and
  remaining real-HA installation checks in DEPLOYMENT_READINESS.md.

### Owner-reported verification — 2026-11-09

- Owner reports successful 1.3.2 installation and Thermann Control authentication
  in Home Assistant OS, MQTT heater discovery, and current/target temperature and
  heating-status display with cloud enabled and commands disabled.
- Additional Windows login diagnostic cancelled; its uncommitted implementation
  was discarded. No further authentication or runtime changes were introduced.
- Temperature accuracy, operating-mode mapping and heater commands remain
  unverified. Further development is paused for owner review.

### Release limits

- Initial authentication/read-only operation now has an owner success report;
  universal account compatibility, temperature accuracy, mode mapping and actual
  control behaviour are not established. No endpoints or app identities were guessed.
- No agent live requests or physical heater-control tests. Remaining validation
  needs owner review. Anti-legionella protection, thermostat limits and fallback
  schedules must be preserved; Off's effect on those protections is unverified.

## [1.3.1] - Previously published

- Retained HTTPS certificate verification and corrected the Home Assistant Docker
  base image. Authentication retry safeguards were not present in this version.

## [1.3.0] - 2026-01-27

### Removed

- AWS MQTT bridge for real-time status updates
- Certificate-based AWS IoT authentication

### Added

- Added polling loop to avoid rate limiting issues

### Fixed

- Rate limiting issues from frequent API polling, by performing polling in the correct, acceptable way.

---

## [1.2.0] - 2026-01-25

### Added

- AWS MQTT bridge for real-time status updates (replaces polling)
- Support for multiple devices with per-device AWS MQTT clients
- Certificate-based AWS IoT authentication
- Command cooldown mechanism to prevent stale status updates after commands

### Changed

- Commands now use REST API (matching app behavior)
- Status updates come from AWS MQTT instead of polling
- Removed polling loop to avoid rate limiting issues
- Updated status format handling to match AWS MQTT format

### Fixed

- Rate limiting issues from frequent API polling
- Status update cooldown after commands to prevent stale values overwriting optimistic updates

---

## [1.1.1] - 2026-01-24

### Changed

- Polling interval set to 60 seconds
- Updated HomeAssistant mode names to match app behavior

---

## [1.1.0] - 2026-01-24

### Changed

- Upgraded to support breaking backend changes observed after the release of app version 3.14

---

## [1.0.0] - 2026-01-18

### Added

- Initial release
- Basic MQTT bridge functionality
- Home Assistant discovery integration
- Support for temperature and mode control

---

[1.2.0]: https://github.com/waterheater-dev/ha-thermowatt-heater/compare/1.1.1...1.2.0
[1.1.1]: https://github.com/waterheater-dev/ha-thermowatt-heater/compare/1.1.0...1.1.1
[1.1.0]: https://github.com/waterheater-dev/ha-thermowatt-heater/compare/1.0.0...1.1.0
[1.0.0]: https://github.com/waterheater-dev/ha-thermowatt-heater/releases/tag/1.0.0
