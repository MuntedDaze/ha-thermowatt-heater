# Thermann Controller (formerly Thermann Shadow Planner)

## 0.20.0 (not released; app 1.6.0 recommended, 1.5.1 supported)

- `controller_max_commands_per_day`: default 12, range 4 to 24. Essential allowance stays linked at +6. Saved values load
  unchanged. 0.19.0 and earlier reject a saved value above 10.
- New controller state `protective_pause` and gate `heater_protective_pause`, driven only by the app's `protective_pause`
  flag. A pause never satisfies a protective OFF, never counts as the last observed owner state, and is saved across
  restarts. After a pause, a plain Off is not treated as an owner change while the circuit meter shows heating, or until it is
  still there 25 minutes later, and it settles neither a protective OFF nor an override's return. At most three early
  readings per pause, saved across restarts. New alert `heater_pause_heating`.
- `SimplePolicy.qualification()` and `boost_blockers()` are read-only. Decisions are identical to 0.19.0 in replay and
  closed-loop comparison.
- A pause while the heater is already parked OFF is explained as such and no longer raises `parked_off_cannot_restore`.
- New modules `telemetry.py`, `element_activity.py` and `notices.py`; 11 new diagnostic sensors. No entity ID, option key
  or schema version changed.
- Diagnostic report: `lifetime_request_attempts` replaces the misleading `requests_since_start`.

## 0.18.5 — shared energy parity, circuit-meter robustness, explanations & dashboard polish (app 1.5.1 unchanged)

- **Circuit-meter commissioning readiness:** Debounce brief switching
  transients (`power_ambiguous`, <= 15 s after a prior valid reading) while
  preserving the last valid element state across ambiguous ramps so `OFF →
  ambiguous → ON` and `ON → ambiguous → OFF` transitions always enforce the
  true post-switch boundary and never pair pre-switch grid power with
  post-switch circuit power. Treat a post-switch circuit reading awaiting its
  first fresh post-switch grid observation (including delayed pre-switch grid
  delivery, bounded by `grid_max_age_seconds`) as a bounded switching
  transition: no transitional sample is added and no new optional start is
  allowed, while an already-authorised boost continues cleanly until the next
  post-switch grid report arrives. Fail closed immediately on genuine meter
  faults (`unavailable`, `stale`, `unit_invalid`, `power_implausible`,
  `unverified`, persistent ambiguity > 15 s), pending expiry, or source
  changes with no silent downgrade to CT-free operation. Pair steady-state
  circuit readings against slower fallback grid sources (e.g. 60 s cadence
  within the 120 s freshness window) only when the element stayed continuously
  steady since before the grid observation. Preserve 62 °C → 70 °C
  measured-boost qualification while in shadow/disabled or `confirming` states.
  After a genuine meter fault the first recovered valid circuit report becomes the
  new pairing boundary, so a grid observation acquired while the element state was
  unknown can never pair with it (no false 3.57 kW surplus sample); normal start-up
  and restart are unaffected.
- **Complete plain-English explanations:** Add and correct reason explanations
  across all emitted decision, controller, boost, grid-sanity, and operational
  codes (`owner_override`, `12hr_override`, `not_qualified`,
  `heater_meter_switching_transition`, `confirming_*`, `cloud_health_*`).
- **Dashboard & templates:** Preserve shared `sensor.home_energy_*` selector
  mappings and `source_entity` indicator across Home and Energy power-flow
  cards; use the shared `sensor.home_energy_*` selector as the power input for
  `home_energy_package.yaml` so energy accounting continues across valid
  fallback periods without fabricating energy during unavailable periods; fix
  `sensor.home_self_consumption_today` availability when solar generation is
  unavailable; distinguish healthy uncommissioned circuit meters from
  unavailable meters on the Home card; display damped primary-recovery hold
  state on the System view; fix mobile Device Energy container layout, `≈$`
  estimate prefix, numeric parsing, repeated `setConfig()`, and fallback
  diagnostics `why` rendering.
- **Policy study & shadow evaluation tools:** Uncouple solar-boost withdrawal
  window from doubtful-forecast persistence in `tools/boost_policy_study.py`;
  fix `tools/boost_margin_replay.py` and `tools/emhass_load_shadow_eval.py`.
  Entry schema remains 1.6; operating policy defaults and production boost
  policy (`veto`) are unchanged. App remains 1.5.1.

## 0.18.4 — notification reliability and shared energy (app 1.5.1)

- Report forecast and circuit-meter gaps as diagnostics. Consolidate status
  and cloud alerts, allow startup and routine confirmation to settle, and
  resolve notices silently after recovery.
- Accept an optional external energy selector. Each power sample needs its
  original timestamp, matching source and valid data. A source change or loss
  clears surplus evidence and invokes the existing optional-heat loss checks.
- Entry schema remains 1.6. Existing direct mappings work without edits.
  Switching shared mappings requires verifying meter direction and renewing
  the grid-only commissioning record, where used.

## 0.18.3 — fault lifecycle, command audit timestamps, and System dashboard fault display (app 1.5.1 unchanged)

Addresses the post-commissioning findings observed on 26 November 2026 (09:41 AEDT). Thermann Hot Water bridge remains at 1.5.1 with no bridge code changes.

- **Fault-lifecycle bypass prevented.** Disabling **Automatic heater control**
  after `fault_locked` now preserves `fault`, and re-enabling enters
  `fault_locked` (never `observing` or `steady`) until the owner explicitly
  acknowledges the fault. Hold/Resume and 12hr Override likewise cannot
  overwrite or bypass `fault_locked`.
- **Safe healing for persisted 0.18.2 orphaned faults.** Loading or restoring
  persisted storage where a fault was retained alongside a non-`fault_locked`
  state (such as `state="parked"` with `fault="command_not_applied"`) locks into
  `fault_locked` when enabled (or stays `disabled` with `fault` preserved when
  disabled) so the controller cannot operate unacknowledged and `acknowledge()`
  is never deadlocked.
- **Safe owner acknowledgement with fresh reinspection and audit history.**
  **Acknowledge controller fault** works safely from both `fault_locked` and
  `disabled` (with a persisted fault), records `last_acknowledged_fault` and
  `last_acknowledged_at` (exposed on `sensor.thermann_shadow_controller_fault`
  attributes and in the diagnostic report), clears the active fault and assumed
  heater state, and requires a fresh post-acknowledge status poll before acting.
  Uncertain commands are never retried automatically.
- **Command audit timestamps (`sent_at` and `confirmed_at`).** Confirmed
  command records populate `sent_at` strictly from bridge-proven
  `last_command.posted_at` and `confirmed_at` strictly from the confirming
  status poll (`obs.poll_at`). Refused, dropped, deferred, or unsent commands
  keep `sent_at` and `confirmed_at` as `null`.
- **System dashboard fault distinction.** The Home Control System tab separates
  active unacknowledged faults (red `Heating control problem`, red `Supervision`
  even while disabled, plus a conditional confirmed **Acknowledge controller
  fault** tile) from acknowledged historical faults (green `No problems
  detected` and neutral `Last acknowledged fault` row).
- **Policies and guards unchanged.** Heating targets (45/62/70 °C), peak rules,
  10-minute / 3.3 kW solar qualification, command guards, and `AuthGuard` are
  unchanged.

## 0.18.2 — cloud outage recovery safeguards and tablet Home dashboard (with app 1.5.1)

Addresses the 25 November 2026 live boundary-race incident (`docs/audits/2026-11-25/CLOUD_OUTAGE_RECOVERY_INVESTIGATION.md`) and completes the Samsung Galaxy Tab S7 FE landscape Home dashboard refinement.

- **Safe deferral on proven-never-sent transient cloud backoff refusals.**
  When the bridge explicitly proves no heater POST was attempted due to
  transient cloud backoff (`refused_cloud_backoff`, or
  `refused_status_refresh_failed` with an allowlisted non-auth/non-quota
  transient error while `bridge_confirmation_pending` is `False` and auth is
  `authorized`), the controller resolves the intent as `deferred_cloud_backoff`
  and returns to `change_requested` (or `observing` after an HA restart)
  instead of locking into `fault_locked`. Automatic control then applies the
  wanted target once the cloud recovers. All auth, quota, policy, dropped,
  rejected, unclassified, late-poll, and timeout failures remain strictly
  `fault_locked`.
- **30-second Smart pre-transition poll lead.** Non-peak tariff and flat-tariff
  transition boundaries schedule their Smart read 30 s ahead of the boundary
  (e.g., `21:59:30` before `22:00:00`), preventing synchronous poll/command
  collisions while keeping healthy reads fresh (`<= 60 s`) through
  `COMMAND_INTERVAL` with zero extra pre-command GETs.
- **Honest fault wording.** `command_not_applied` and `confirmation_timeout`
  messages state that the MQTT command was **published** rather than claiming
  it "was sent" when the bridge never confirmed sending or applying it.
- **Continuous restore warning & preserved notification cooldown.**
  `parked_off_restore_since` stays continuous across `command_spacing` /
  `cloud_or_freshness_gate` holds, and `alert_cooldowns` preserves the 6-hour
  notification cooldown across brief `cloud_health = unavailable` / flap gaps.
- **Tablet-first Home dashboard refinement (with Tapo Smart Controller 0.4.0).**
  Single-screen `1280×704` Samsung Galaxy Tab S7 FE landscape fit with all 5
  weather forecast days visible without clipping, `>= 13 px` minimum text,
  Lights page with optional inactive lighting schedule, and updated Bathrooms
  controls.
- **Heating policy unchanged.** Manual 45/62/70 °C targets, peak-OFF rules,
  solar-boost qualification and settings lock, and `AuthGuard` protections are
  unchanged. No settings or migrations change (entry stays at minor version 6).

## 0.18.1 — final release: forecast independence and cleanup (app 1.5.0 unchanged)

Final owner instruction of 20 November 2026 (`docs/OPERATING_POLICY.md` §1.11).

- **Solar boosting no longer depends on forecasts.** Without a usable EMHASS
  forecast, a 70 °C boost was priced as zero solar after its first 30 minutes,
  so a seven-day replay with forecasts unavailable made no boost at all despite
  strong measured export. A boost is now priced on the qualified measured
  surplus when no forecast is available. Qualification is unchanged (10 minutes
  of at least 3.3 kW measured export); forecasts still never authorise a boost
  and measured import still withdraws it.
- **Retired forecast experiments.** Only the EMHASS `forecasts` series is read.
  The Forecast.Solar `watts` shape and the flat Statistics-helper household
  baseline are removed; an unusable household load uses the single
  conservative 1 kW floor (or the current house load). The owner's mapping
  (EMHASS `p_load_forecast` template) is unaffected.
- **Recovery guidance** returns the owner to the agreed policy (Manual 45
  overnight/weekends, Manual 62 weekday daytime, OFF in peaks, then Resume)
  instead of native Schedule.
- The diagnostic report now names the running controller version (it still
  said 0.17.1 in 0.18.0); a packaging test ties it to the manifest.
- Evidence: `tests/test_forecast_independence_week.py` (same mixed week with
  and without forecasts), `tests/test_final_release_0_18_1.py`,
  `docs/evidence/SCENARIO_COVERAGE.md`.
- Independent release audit (20 Nov 2026), all findings fixed:
  - **M1:** starting the 12hr Override now clears a pending solar protective
    exit. It previously stayed latched for 12 hours: a false "protective OFF
    unconfirmed" alert, phantom exposure, and an OFF instead of the policy's
    state when the Override expired. A peak after the Override re-latches it.
  - **L1:** the diagnostic report shows `solar_start_headroom_kw` and its basis,
    as the upgrade guide says.
  - **L2:** the next peak is computed on the whole minute, so the protective
    OFF keeps its full 2-minute lead (it could be up to 59 s late).
  - **L3/L4:** app docs no longer link to an old feature branch or say solar
    needs a CT (CT-free commissioning is supported); retired polling wording
    removed from the report note, handbook and executor docstring.
- No settings, entities, stored options or migrations change (entry stays at
  minor version 6). Changes automatic solar heating without forecasts: owner
  approval required before merge.

## 0.18.0 — one operating policy, one configuration (works with app 1.4.1 or 1.5.0)

Implements the owner's decisions of 20 November 2026 recorded in
`docs/OPERATING_POLICY.md`, which supersedes every earlier requirement.

- **Morning reserve cancelled.** The 0.7.0 45 °C-by-06:00 / 42 °C-by-07:00
  requirement no longer exists anywhere: no setting, default, validation,
  helper or document presents it as current. Manual 45 overnight with the
  heater's native hysteresis was already the behaviour and is unchanged.
- **Low-water notification before the evening peak only (D1).** The 35 °C
  bottom-probe warning is no longer assessed before the morning peak. It is a
  notification only: heating, commands and native protections are unchanged.
  The sensor keeps its entity ID and is shown as "Low hot water before evening
  peak".
- **One polling configuration (D2).** The controller has no polling setting.
  It sends Smart plans only when the Thermann Hot Water app reports Smart
  (`polling_preference`) and accepts v3 plans; otherwise the app keeps its
  automatic fixed 30-minute schedule. The pre-Smart v1/v2 plans, the advisory
  polling preview and its two sensors are removed.
- **Solar start headroom is a constant (D3).** 0.3 kW above element power
  (3.3 kW for the 3 kW element), formerly the hidden `export_headroom_kw`.
  An installation whose stored value differed keeps that value (logged and
  shown in diagnostics), so the upgrade cannot silently change solar
  qualification.
- **45 retired settings leave the configuration.** Entry migration 1.5 -> 1.6
  moves every stored retired value, unchanged, into an unread
  `retired_options` record; nothing reads or validates it. Inactive values can
  no longer reject a change to an active setting. The Legacy page and the
  entities of the 10 legacy/developer settings and the controller polling
  choice are removed from the registry. 55 settings remain, each with a
  documented effect (`docs/SETTINGS.md`).
- Dead code removed: retired `Settings` fields and validation, `native.py`,
  `polling.py`, the morning helper, the PV qualification helper unused since
  0.17.0, three- and bridge-qualification config fields. Stale docstrings and
  the forecast-unavailable alert text corrected.
- Behaviour preservation: the fixed-30/60 and Smart replay weeks (CT and
  CT-free, summer, winter, DST and failure weeks) reproduce the 0.17.1
  evidence exactly for energy, HTTP, commands, decisions and notifications.
- Rollback: Controller 0.17.1 still loads the 1.6 entry (same major version);
  retired keys fall back to their old defaults there.
- Changes notifications, polling plans and configuration: owner approval
  required before merge; installation needs separate approval.

## 0.17.1 — simpler configuration, behaviour unchanged (bridge unchanged)

- Every configuration submenu ends with **Back to main menu**.
- The polling page offers one choice, Cloud polling mode (Smart recommended),
  plus the two data-age limits. Pre-Smart adaptive switches, advisory preview
  settings, the no-effect three-state record and the no-effect weekend keys
  move to Advanced → Legacy and developer settings, with exact descriptions.
  Stored keys, defaults, entities and validation are unchanged.
- The low-water warning, pre-peak observation minutes and the no-effect
  weekend keys can be edited while Automatic is on (still validated).
- Removes two definitions unreferenced since 0.9.0.
- Audit: `docs/history/cleanup/AUDIT.md`. No heating, command or polling behaviour change.

## 0.17.0 — owner's weekend comfort window (bridge unchanged)

- The first fresh measured PV report of at least 0.5 kW opens the weekend
  window: no 15-minute qualification and no 09:00 start restriction. It stays
  latched until 18:00; clouds or low late-day PV no longer end it early.
- Inside the window, 62 normal storage is planned to the storage-ready time
  (16:00 less the completion margin) with the EMHASS PV and household-load
  forecast, off-peak grid assistance permitted, and is not paused once
  selected. No usable forecast: start at once. PV never opens the window:
  it opens at the latest start (15:30 for a warm 55-61 C tank, where 62 is a
  thermostat request that reheats an afternoon draw and adds no heat
  otherwise).
- 70 keeps the unchanged optional-boost test. 18:00 returns the thermostat
  target to 45 (stored water is not cooled by this).
- `weekend_qualify_minutes`, `weekend_sunset_kw` and `weekend_sunset_minutes`
  no longer affect control; kept for saved settings and rollback.
- Weekday tariff treatment and DST conversion are unchanged.
- Evidence: `tools/weekend_replay.py`, `docs/history/weekend/WEEKEND_STRATEGY.md`.
  Automatic heating behaviour: owner approval required before merge.

## 0.16.2 — avoidable morning solar-boost delays (bridge unchanged)

- Optional starts are measured against the rolling command count at the
  decision time, in a half-open 24-hour window. Peak boundaries recur at the
  same clock time daily, so yesterday's 11:00 command no longer reserves
  today's 11:00 optional budget (it used the count from the previous tick and
  an inclusive boundary). The six-command cap, the essential allowance, the
  request reserve and OFF exemptions are unchanged.
- A current GoodWe report with no value (`unavailable`/`unknown`) is
  unmeasured time, never a vote. Before any optional session it pauses the
  10-minute export qualification (only measured >= 3.3 kW time counts)
  instead of erasing earlier genuine votes. No optional start is made on a
  tick whose latest report has no value (`grid_measurement_missing`); the
  3-minute gap and freshness limits still apply; an active session keeps the
  latched protective loss exactly as before. Implausible, unverified or
  uncommissioned reports, and any measured report below 3.3 kW, still reset.
- Owner events record the command gate that held a wanted change and the
  rolling command count, so a future delay can be attributed from timestamps.
- Synthetic mechanism replay: `tools/morning_solar_delay_replay.py`; findings
  in `docs/history/solar-delay/INVESTIGATION.md`. This changes automatic heating
  behaviour and needs explicit owner approval before merge.

## 0.16.1 — diagnostics companion to bridge 1.4.1

- The copyable report separates the polling choice from what the bridge is
  actually doing: actual mode/reason, accepted/rejected plans, rejection
  categories and refresh outcomes (closed category lists only). It also
  recognises bridge 1.4.1.
- Read-only. No change to policy, temperatures, commands, polling plans,
  refresh requests, safety gates or saved settings.

## 0.16.0 — coordinated homeowner release candidate

- New 12hr Override 62°C with preserved legacy active expiry/intent and stable IDs.
- Measured-PV weekend comfort storage, optional economic 70°C boosting and
  configurable confirmed-withdrawal cooldown; weekday tariff planning retained.
- Explicit Smart polling and experimental CT-free setup without forged physical
  qualification. Useful pre-peak low-water warnings replace rigid morning alerts.
- Five-view native homeowner dashboard, friendly names/translated states, inline
  preferences, copyable redacted report, authenticated JSON and bounded event log.
- Published heartbeat noise reduced without slowing internal supervision; owner
  handbook/settings index, in-place upgrade guide and seasonal HTTP/cost evidence.
- This development candidate is not an instruction to install or activate it.

## 0.15.1 - peak solar top-up from existing normal storage

- A confirmed Manual62 target may now select economical Manual70 during a
  qualified peak solar opportunity. Uses the existing optional boost test,
  exact-prior protocol, spacing, cooldown, budget, exit-reserve and latch guards.
- Covers CT-free and verified-CT starts through the real mocked bridge and
  explicit refusals for insufficient surplus/value or a blocked optional command.
- Direct in-place upgrade from the owner's0.14.0 baseline; bridge1.3.17 remains.

## 0.15.0 - existing-installation completion

- Separately commissioned CT-free peak/off-peak optional solar operation using
  genuine signed grid readings, without nominal element credit or invented CT data.
- Shared10-minute qualification/continuous-import withdrawal and15-minute command
  spacing/post-confirmed-withdrawal cooldown. A good import reading resets withdrawal.
- Durable protective-OFF requirement across pending START, returning sunshine,
  restart and failure. No concurrent command, retry, auth bypass or fault auto-clear.
- Retires solar-session authority on owner intervention/restart; unknown pending
  diagnostics block commands. Legacy request accounting survives counter resets.
- Nonzero provisional household-load fallback, morning probe-risk reporting,
  local grid-event evaluation and small additions to existing hot-water diagnostics.
- Existing domain, config entry, storage names, entity IDs, targets, credentials,
  bridge protocol and enable flags retained; CT-free record defaults blank.
- Bridge 1.3.17 unchanged. In-place upgrade: docs/history/completion/UPGRADE.md.

## 0.14.0 — configuration usability (unmerged development)

- Four topical options menus with native inline descriptions for every active
  setting and mapping; everyday choices separate from advanced commissioning.
- Prices display in cents/kWh and fractions as percentages, preserving precise
  stored values and native entity units/IDs. Supported target roles are unchanged.
- Guided draft weekly/seasonal tariff editor with explicit final save, existing
  validation/active-control locks, and advanced JSON retained.
- Optional mappings use clearable suggested values; mapping qualification
  invalidation remains intact. No controller/bridge protocol, tariff engine,
  stored defaults or safety gate changes. No entry schema migration required.
- Real isolated Home Assistant flow/browser checks and beginner settings guide.

## 0.13.0 — independent-audit remediation (unreleased)

- Follow-up: retain the parked-OFF warning through fault-locked/unknown-current
  HOLD using a diagnostic-only requirement from the same policy. Genuine newer
  uncontrolled reports invalidate old OFF evidence. The actual desired state,
  commands, threshold/deduplication, guards and temperature strategy are unchanged.
- Adds a persisted warning when the last observed heater state is software OFF
  and permitted heating has been wanted for 30 minutes without restoration.
  No peak, owner, authentication, command-budget or confirmation bypass is added.
- Adds read-only completed-evaluation and restoration-wait timestamps, with an
  optional separate notification-only watchdog for controller failure while HA
  remains running. Phone/manual recovery are commissioning requirements.
- CT-free required heat is not paused using raw grid readings that may include
  its own unknown element draw. Economical required-start planning is retained.
- Preserves the owner's agreed 45/62/70°C roles, existing peak policy and all
  guarded setpoints. Documents appliance/native-protection limits without a new
  temperature gate or independently established compliance claim.
- Uses normal same-identity bridge Update after a separately approved integrated
  main merge; unsupported Supervisor cache staging is removed. Start fixed 30,
  adaptive and learning off; longer checks need independent inactivity evidence.
- Pair with bridge 1.3.17. No merge, installation or live operation performed.

## 0.12.0 — focused pre-review improvements (unreleased)

- Adds default-off Allow longer checks during quiet periods plus a bounded
  app-change check setting. Confirmed quiet thermostat/OFF holds do not extend
  temperature freshness or command gates. Passive alert age is a separate purpose.
- Aligns observations with actual decisions/pre-peak OFF, avoiding advance reads
  that expire before strict command checks; active planning uses half-hour slots.
- CT-free required off-peak economics can use verified raw grid export without
  inferred element credit. Optional solar still requires a commissioned CT.
- Adds explicitly conditional nominal heating duration and clear dashboard notes;
  no CT-free element verification or promised wall-clock completion is invented.
- Full-week HTTP-category comparisons include60/90min quiet limits, critical
  versus passive stale temperature and owner-change/detection/outage trade-offs.
- Fixes Restore/Undo’s cached preference list being finalised before later
  protected time-zone/service/poll/learning settings were added. Those choices
  now survive actual Restore/Undo; old unsafe Undo payloads are refused.
- Adds six-week plan-loss/refresh-rejection comparisons: fixed recovery and a
  persistent auth lock produce no follow-up HTTP; unavailable control is not savings.
- Provides beginner guides, an exact-commit local owner bundle and guarded same-ID
  source-cache staging for later owner approval. No install/start or private-state
  edit occurs in the helper. Existing entries, IDs/options/migrations are retained.
- Requires bridge 1.3.16 for v2; missing v2 capability/qualification uses fixed fallback.
  Physical commissioning and independent review remain outstanding.

## 0.11.0 — integrated intelligence (unreleased development candidate)

- Integrates Fable’s seven-view read-only monitoring on a separate draft branch;
  raw signed CT control stays independent from dashboard and optional circuits.
- Optional bridge-owned adaptive plans are disabled by default. Actual poll
  deadlines/reasons and the old shadow comparison are distinct telemetry.
- Adds target/model/meter-specific clean sessions, robust whole-day held-out
  tests and a conservative planning gate. Learning enable and independent
  hardware qualification default false; missing evidence uses nominal planning.
  Bounded history retains 120 sessions so three 20-session cohorts can coexist.
- Fresh installations inherit the HA IANA zone, start on an unverified flat
  placeholder plan, have no household entity IDs, and disable forecasts/boost.
  Initial baseline and normal targets are 62°C awaiting compliance qualification.
  Existing owner choices remain unchanged. Entry minor version is now 5.
- One tariff model supports local/fixed-standard clocks, editable weekday/weekend,
  shoulder, multi-window, midday and seasonal prices. Basic CT-free/no-solar
  tariff operation no longer requires EMHASS. All command/commissioning guards remain.
- Whole-week actual-worker simulations compare fixed 30/fixed60/shadow/adaptive;
  synthetic outcomes disclose missed targets, outage lockout and detection trade-offs.
- Requires bridge 1.3.15 for adaptive scheduling. Review and separate physical
  commissioning precede operation; public distribution is deferred.

## 0.10.0 — economical dual storage (unreleased development candidate)

- Default roles: overnight/weekend Manual 45, required weekday Manual 62,
  optional economically useful solar storage to 70; 12-hour Override remains 70.
  Direct sunny-day 70 and later top-ups share one policy. Native hysteresis and
  protective/owner/confirmation guards remain authoritative.
- Independent peak policy (default Never) and optional-boost switch. CT-free
  required heating remains supported; optional solar requires verified circuit
  measurements, never nominal power or aggregate inference.
- Supported temperature selections only, configurable nominal volume/power,
  useful-heat assumption and preferred completion margin. New installations
  select their own source entities and start unverified. Entry 1.4 migration
  materializes old defaults without resetting explicit options or mappings.
- New history sidecar v2 tags actual targets and model parameters; old history
  remains intact. Untagged old sessions are retained as unclassified diagnostics.
  Adaptive polling remains shadow; calibration remains diagnostic.
- Requires bridge 1.3.14 and separately completed four-state qualification.
  Upgrade/rollback: `docs/history/dual-storage/UPGRADE.md`. No installation or merge.

## 0.9.1 — corrections from the independent audit of 13 Nov 2026 (owner approval required)

Fixes to 0.9.0 found by the audit of `main` `04a8d3d`. The strategy is unchanged. Nothing here was installed; 0.9.0 was never enabled. No app change: Thermann Hot Water stays **1.3.13**.

- **Command budget (audit C1).** Optional solar starts (a peak-solar start, a weekend solar start) stop at *Maximum commands per day*. The weekday 70 °C heat, Manual 45 °C and the 12hr Override are essential: they may go 6 commands beyond that limit, so solar cycling can no longer block them, and the higher cap still stops a fault that loops. OFF is never held back. Before, a partly cloudy morning used the whole budget: no heating before the evening peak and the heater OFF all night.
- **Peak withdrawal (audit H1, owner-approved).** The OFF sent when peak solar is withdrawn (`peak_solar_withdrawn`) is exempt from the 15-minute command spacing, in the policy and in the controller's gate. It is the only exemption: the park, a pause, every start and every Manual 45 °C still wait, and a restart still needs a new 10-minute qualification and the spacing.
- **12hr Override ending (audit M1).** Cancelling the override, or its expiry, no longer re-inspects a controller that already knows the heater state, so the policy resumes on the next minute. Before, Manual 70 °C stayed on until the next poll (up to 30 minutes, in a peak).
- **Element estimate (audits M2 and N1).** The element's 3 kW is added back to the measured surplus only while the policy is in Manual 70 °C and the estimate is at least medium confidence. In OFF or Manual 45 °C an appliance's load step can no longer read as the element and create solar that is not there (it qualified a peak start from OFF, and a weekend Manual 70 °C from Manual 45 °C). A genuine Manual 45 °C reheat is not counted either, which only makes the surplus look smaller.
- **Published forecasts (audit M4).**
  - Automatic control cannot be turned on until *Use published forecasts* is on (`published_forecasts_not_enabled`), and the switch is locked while control is on.
  - *Restore recommended preferences* no longer turns it off.
  - With no forecast at all, grid-only weekday heating waits for the latest start (`storage_waiting_no_forecast`); measured solar still starts it sooner. Before, it started on grid as soon as the morning peak ended.
  - A forecast missing for over an hour raises the *EMHASS forecast unavailable* alert.
  - The commissioning requirements shown on *Automatic heater control* now follow a settings change at once (they were stale for up to a minute).
- **Sample windows (audit M5).** "10 minutes" and "5 minutes" now mean it: the sample at the start of the window and the latest sample must both pass, with at least 80 % passing between. Before, a start could follow 8 minutes of surplus and a withdrawal 4 minutes of import.
- **Shadow log (audit M7).** A repeated would-be command is recorded once a day, not once ever, so each day's park appears.
- **Documentation (audit M3).** The heating time uses the physical rate (about 8.2 °C an hour). The observed rate is not used; the thermal observer stays diagnostic.

- **Commissioning guide** rewritten for 0.9.1: the merge step, the installation order, the package names and the rollback versions; supervised tests Q2 and Q5 now record the raw `WaterHeaterSts` at the first 60 s read.

Not changed (deferred): the Low findings of the first audit, M6 (a rollback note only), and N2 of the second audit (whether the real status bit follows the element promptly: to be observed in the supervised tests before automatic control is enabled; the estimator is unchanged).

## 0.9.0 — the simplified three-state controller (owner approval required)

Replaces the 0.4–0.8 planner, economic permission and morning fail-safe with the agreed policy (`simple_policy.py`, [SIMPLIFIED_STRATEGY.md](../docs/history/controller/SIMPLIFIED_STRATEGY.md)). Requires Thermann Hot Water **1.3.13**.

- **Three heater states:** OFF, Manual 45 °C (weekday nights and weekends) and Manual 70 °C. Each command is a guarded bridge payload naming the state it leaves (`<target>@<prior>`), so an app change is never overwritten.
- **Weekday:**
  - EMHASS full-window cost optimisation to reach 70 °C by the soft target (peak − 30 min);
  - starts at once when waiting would miss it, and keeps heating until the peak;
  - pauses only for a later window saving at least $0.30.
- **Peaks:**
  - OFF 2 minutes before every peak, with the command slot before it reserved;
  - measured solar only: 3.3 kW for 10 minutes to start; withdrawal after 5 minutes of import over 0.2 kW or of too little surplus.
- **Weekends:** Manual 45 °C, plus solar Manual 70 °C when at least 1 kW of measured surplus makes it worth it.
- **Setpoint versus achieved:** "70 °C reached" only at a reading of 70 °C.
- **Shadow observation** while automatic control is off: the policy runs and records the command it would send. Nothing is published.
- **Activation and restart** ask the bridge for one guarded status read (used only if the app's on-demand refresh is enabled).
- **Holiday uses dates only.** Departure and return both take effect at 00:00 Hobart local:
  - a departure of today starts Holiday mode at once, and a future one at 00:00 on that date;
  - while active, the guarded controller switches the heater OFF and keeps it OFF;
  - at 00:00 on the return date Holiday mode ends by itself (also across a restart), and the normal policy resumes, usually with Manual 45 °C overnight.

  There is no return target or pre-heating. The two datetime entities are replaced by *Holiday departure date* and *Holiday return date* (`date.thermann_shadow_holiday_departure_date` / `…_return_date`). Saved 0.7–0.8 departure and return times keep their Hobart dates.
- **Removed:**
  - `advisor`, `strategy`, `goals`, `permission`, `control_plan`, `cycles`, `economics` and `decision`;
  - the model's planner (`evaluate`);
  - minimum heating and rest;
  - the comfort reserve and latency reserve;
  - the unexplained-heating hold.
- **New setting:** *Three-state commands qualified (1.3.13)* (System, locked while control is on). Automatic control cannot be enabled until it is on.
- **Retired** (values kept, entities removed): the morning and afternoon planning settings, storage target, margins, cycle and gap timers, base-load source, minimum heating and rest, latency reserve, and the T3 qualification switch. The planner's sensors are removed from the registry; measurement, tariff and controller entity IDs are unchanged. New policy sensors are added.
- **Fixed during integration testing:** while a command awaited confirmation, the policy planned from the old state and could ask for it back straight after the confirmation. It now plans from the requested state, and the controller enforces the 15-minute spacing itself as a backstop.
- **Tests:**
  - `test_controller_0_9_0.py`;
  - `test_integration_0_9_0.py`: HA states, EMHASS and the GoodWe meter → runtime → policy → controller → real bridge 1.3.13 → mocked cloud → confirmation. It covers shadow, live, owner change, restart, commissioning, holiday, 12hr Override and the dashboard values.

## 0.8.0 — names and a simpler settings interface (development)

- **Thermann Controller** is the integration's display name (was Thermann Shadow Planner / Hot Water Controller); the app is **Thermann Hot Water** (app 1.3.12). Both are labelled unofficial community software, not Thermann products.
- **12hr Override** replaces "guest mode" in every label and alert. Behaviour unchanged: Manual 70 °C for 12 hours regardless of price, end time shown, cancel any time, normal control afterwards, every safety rule kept.
- **Nothing to reinstall:** same domain (`thermann_shadow`), device, entry, entity IDs (renamed entities keep their old IDs; fresh installs get the same IDs), MQTT topics, saved settings and stored controller state. The config entry and device are renamed in place.
- **Settings in three groups:** Everyday, Advanced, System. 15 settings with no production effect are retired from the interface; their stored values stay. Their entities and the long-orphaned 0.3.0/0.5.0 entities are removed from the registry instead of showing as unavailable.
- **Configure is a menu:** Comfort, tariff and forecast settings / System and commissioning / Sensor mappings.
- The dashboard is titled **Hot Water**.

## 0.7.1 — settings safety and validation (development)

From the settings audit ([SETTINGS_AUDIT.md](../docs/history/controller/SETTINGS_AUDIT.md)). No change to the two commands, the bridge allowlist or stored controller state.

- **Locked while automatic control is on:** command topic, T3 qualification, dwell, command and request budgets, confirmation timeout, latency reserve, meter sign and verification, the tariff contract, freshness limits and sensor mappings. Turn control off to change them. Preferences, notifications and Restore recommended still apply at once.
- **Command topic must match the mapped heater** (`command_topic_does_not_match_heater` otherwise).
- **No command unless the bridge app's `command_policy` is `automation`.**
- **Validation:** notification service name format; whole-number budgets; minimum rest at most latency + 30 min (max 90); poll age 35–90 min; forecast age 35–360 min; prices 0–2 $/kWh. Rejections now say which rule failed.
- **Restore recommended** no longer changes dwell, budgets, timeouts or freshness limits.
- Pricing or planning setting changes also reset the economic-permission samples and timers.
- *Pause shadow planning* no longer affects an active controller (use Hold or the master switch).
- Descriptions corrected for settings that do drive production planning (solar start qualification, minimum cycle and gap).
- Config entry 1.2 → 1.3: values outside the new ranges move to the nearest allowed value, each logged. A 0.7.0 rollback still loads the entry.
- The master switch shows whether the notification service exists.

## 0.7.0 — economic permission, morning 45/42, guest and holiday modes, thermal observer (development)

- **Economic heating permission** (`permission.py`): Manual stays permitted while heating now would be economical (meter-priced, excluding the element's own load), and parks when not. It stays on after thermostat satisfaction; solar-justified permission continues across the peak start; afternoon storage never buys peak-grid heat; an economic park during a peak bypasses minimum heating (not minimum rest).
- **Morning:** preferred **45 °C by 06:00** and hard **42 °C by 07:00**, every day (new settings: preferred time, hard time, preferred reserve; the minimum stays `morning_threshold_c`). One cooling allowance protects the hard minimum. Fail-safe permit when the planner or meter is unavailable before 07:00. The legacy morning and shower settings are kept but hidden.
- **Guest mode** (12 h) and **controller-managed holiday mode** (return-ready), with new buttons, datetimes and sensors. Native Thermann Holiday is not used.
- **Read-only thermal observer:** tank state with confidence, suspected draws, cooling spans, heating performance and predicted versus actual. It never affects control.
- **Fix found in the Stage C preflight (present since 0.5.0):** with automatic control on, the shadow-era "native Schedule expected" check still ran, so a heater in Manual or OFF (the controller's own states) gated the planner as *owner review required* and the controller would only ever have held, parked for peaks or used the morning fail-safe. The check and the intervention latch now apply only while control is off. Closed-loop tests had supplied the plan directly, so they did not see it; a runtime-level regression test now covers it.
- **Unchanged:** 30-minute polling, the two commands, the bridge allowlist, command and request budgets, confirmation, owner override, disabled by default.

## 0.6.2 — bounded confirmation for a late cloud readback (bridge 1.3.11)

- **Why.** T3b: the bridge's only read right after the POST still showed the
  old mode although the heater went OFF. 0.6.1 would have waited for a
  background poll and locked if that poll was ≥5 minutes later and still old.
- **Requires bridge 1.3.11** (`bridge_1_3_11_required` otherwise). Its
  `awaiting_confirmation` and `submitting` are in progress: no status seen
  meanwhile is taken as an outcome, and the old 5-minute late-poll rule no
  longer applies while the bridge is still deciding.
- `not_confirmed_within_limit` → `fault_locked` (`command_not_confirmed`) with
  guidance (sent once, not repeated; check the app; Acknowledge).
  `unexpected_state_after_command` → owner override.
- New gate `bridge_confirmation_pending`: no command while the bridge awaits
  any command's outcome (for example one published by hand).
- Unchanged: two commands, OFF target rule, 70 °C confirmation, dwell, daily and
  request budgets, latency reserve, peak guard, protective heating, persisted
  intents, no retry, restart reconciliation, disabled by default. No option is
  added, removed or migrated.
- Real-HA CI adds the 0.6.1 → 0.6.2 upgrade (frozen copy of `1324a3c`, identical
  to the installed files). The compatibility test against the real bridge 1.3.11
  code adds delayed readback (old mode first, requested mode at either
  follow-up), no confirmation, an owner change and a bridge restart mid-window.

## 0.6.1 — commands between polls with bridge 1.3.10; owner changes found at command time

- **Requires bridge 1.3.10** (PR #15). It reads OFF correctly (`Cmd` 8, seen in
  T3) and reads status once before a command when its status is older than
  60 s. A bridge without that support is never commanded
  (`bridge_1_3_10_required`).
- **No more poll-slot wait.** 0.6.0 published only within 35 s after a poll;
  0.6.1 publishes when the planner decides. New gates: `heater_status_too_old`
  (no status for more than a poll interval + 5 min) and
  `bridge_refresh_budget_exhausted` (the bridge's 24 refreshes a day used up;
  clears at the next poll).
- **Owner changes found by the bridge.** `already_in_requested_state`,
  `refused_mode_mismatch` and `refused_target_mismatch` now mean owner override
  (nothing was written), not a fault. While the bridge reports
  `refreshing_status` or `submitted_awaiting_status`, a new status is not taken
  as the outcome, so the pre-command read is never mistaken for confirmation.
- **Every other bridge refusal** (`dropped_*`, `refused_*`, `rejected_*`,
  including new and future codes) locks with `bridge_refused_or_dropped`, never
  retried.
- Unchanged: two commands only, OFF target rule, dwell, 6 commands a day with
  2 for comfort, 220 requests a day, latency reserve (30 min), peak guard,
  protective heating never interrupted, persisted intents, no retry, restart
  reconciliation, disabled by default. No option is added, removed or migrated.
- Real-HA CI adds the **0.6.0 → 0.6.1** upgrade from the installed version.
  A compatibility test drives the real bridge 1.3.10 code with the controller
  (runs once the bridge code is in this tree; verified locally).

## 0.6.0 — control architecture corrected: Manual 70 °C permit / software OFF park

- **Why the change.** The owner's app testing showed that an empty native
  Schedule made the app's setpoint revert to 40 °C, so it cannot be the parked
  state. Software OFF keeps 70 °C, and the owner's guide confirms antibacterial
  and frost protection stay active in OFF.
- **New method:**
  - the controller now parks with `off` and resumes with the guarded
    `Manual:70`; these are its only two commands, and they match the bridge
    1.3.9 `command_policy: automation` allowlist;
  - OFF reporting 70 or no usable setpoint allows a resume; a usable other
    target means owner override (never silently reset to 70);
  - a resume is confirmed only at Manual **70 °C**;
  - Schedule, Eco and Holiday are owner control.
- **Protective heating** while OFF is never interrupted, and no command is sent
  while it runs.
- **Commissioning:** the empty-Schedule confirmation and stage are removed. No
  native Schedule configuration is required. Clock and native-fallback warnings
  apply only while the programme is in use.
- **Bridge:** requires **bridge 1.3.9** (PR #12). It handles an OFF status with
  an out-of-range setpoint, which 1.3.8 rejects, and accepts the guarded resume
  from OFF.
- **Tests:** 879, including 90 controller tests (17 new OFF tests and closed
  loops with an antibacterial cycle during OFF). The real-HA check now resumes
  from OFF.
- **Documentation:** version-neutral CONTROLLER, COMMISSIONING and
  PRODUCTION_READINESS, plus UPGRADE_0_5_0_TO_0_6_0.

## 0.5.0 — production controller candidate (not deployed; control off by default)

- **Control method.** Manual 70 °C permits heating, and the empty weekly
  Schedule parks it (owner decision; T1 passed in the official app).
- **Controller.** A new controller (`controller.py`, `control_plan.py`,
  `executor.py`) provides:
  - an explicit state machine;
  - persisted unique intents;
  - one poll-aligned guarded command (`Manual:70` via bridge 1.3.9, or
    `Auto`), never retried;
  - confirmation from observed status and the bridge's `last_command`;
  - restart reconciliation without re-sending;
  - owner precedence, with Hold, Resume and Acknowledge;
  - dwell, daily-command (with a comfort reserve) and cloud-request budgets;
  - the hysteresis gate;
  - unexplained heating never interrupted;
  - notifications with cooldown and a restoration notice.
- **Planner:** in controlled mode, comfort deadlines are planned 30 minutes
  early (the execution latency reserve), and readiness reports
  `planned_by_controller`.
- **Bottom-sensor overshoot cap:** start reading plus delivered energy, for
  90 minutes after heating.
- **Peak guard:** parks at the last slot before a peak unless the element is
  heating for comfort. This was found by replaying the 10 Nov history.
- **Empty native Schedule** (`[]`) is accepted. With it, the heater-clock DST
  warning and "native programme is the comfort fallback" are not raised. The
  protective-heating warning remains, and so does a warning that nothing heats
  ordinarily while control is off. A non-empty programme keeps its clock
  warnings.
- **Disabled controller is silent:** no notifications, and controller state is
  written only when it changes.
- **Fresh installs cannot command:** the master switch refuses to turn on until
  the command topic and both commissioning confirmations are set.
- **Tests:** 62 new controller tests, including:
  - the real 1.3.8 bridge;
  - a model of the 1.3.9 contract;
  - closed-loop days through the real advisor;
  - winter, weekend, DST and forecast-error cases.

  A real-HA wiring check captures the MQTT message without sending it, and the
  replay tool gains `--controller-dry-run`.
- **Documentation:** CONTROLLER, COMMISSIONING (Stages A–E),
  PRODUCTION_READINESS, LOCAL_CONTROL_FEASIBILITY.

## 0.4.0 — Stage 3a read-only candidate

- Fix the false-stale defect: cloud readings are fresh by the bridge poll
  timestamp. HA MQTT entities do not rewrite identical payloads, so 0.3.0 was
  blocked most of the time. A retained status after an HA restart keeps its real
  poll time.
- Read-only heater element ON/OFF/UNKNOWN estimator with confidence and basis
  (`WaterHeaterSts` bit 0 as empirical evidence, 3 kW load steps, masked
  switch-off and stale-bit handling, optional heater CT). Base household load
  excludes the real element exactly once.
- Dynamic readiness deadlines from the tariff's actual peak starts (07:00/08:00
  morning, 16:00/17:00 evening by season), weekend household times, optional
  earlier shower time. Morning threshold **42 °C**; a saved untouched 40 °C is
  migrated (entry 1.2).
- Incremental-cost strategy engine: 15-min slots, exact optimiser over ≤3 blocks
  with per-deadline energy, heat-now as a minimum-cycle start, fallback with
  allowance, waiting only for ≥5 c/kWh of heating moved, decision stabiliser,
  thermostat-satisfied handling, meter pre-commissioning detection.
- AC PV, combined 5 kW AC clipping, two-way bounded measured correction (clipped
  readings are a lower bound).
- Native Schedule outlook and a read-only Schedule advisor.
- New sensors (heater state, base load, surplus, tariff change, readiness,
  saving, confidence, native cost, Schedule advisor). Four meaningless simulation
  counters retired. Dashboard rebuilt.
- Real-history replay tool (local recorder copy, read-only), frozen 0.3.0 vs
  0.4.0 comparison, 46 new tests, real HA 0.2.0→0.4.0 and 0.3.0→0.4.0 upgrade
  checks and an unchanged-MQTT freshness check. The legacy closed-loop day
  harness (it simulated a non-existent executor) was retired.


## 0.3.0 — Phase 2B shadow-only review candidate

- Optional forecasts read from HA states only: EMHASS `forecasts` lists (custom
  entity keys, string values), buffered Forecast.Solar `watts` (overnight gaps
  are zero solar) and a flat measured household baseline. Explicit W/kW and real
  generation time are required; stale, pre-restart or malformed data falls back.
  PV −25 %, load +25 %, +0.3 kW household allowance; a 15-minute measured PV mean
  can only reduce the forecast, fading out over 3 hours.
- Partial-surplus economics: a full 3 kW element, imported energy plus foregone
  feed-in, continuous cycle now vs the best feasible later cycle across tariff
  boundaries. Solar headroom applies to measured surplus only. The independent
  off-peak fallback is reserved regardless of forecasts and starts when due.
- Stateful ideal-energy cycle simulation: 10-minute start qualification,
  20-minute loss grace, 30-minute minimum cycle and gap, AUD 0.10 switching
  benefit. Comfort, data gates and protections take precedence. The heating-time
  allowance moves starts earlier and is not simulated as extra heat.
- Plain-language decisions: heat now (solar / partial solar / riding through
  cloud), grid fallback, insufficient time, wait for solar, wait for planned
  window, forecast unavailable, no heating needed, data unavailable, owner review.
  New *Decision code* and *Forecast usable solar before deadline* sensors.
- 39 native settings controls and Configure share one options store with atomic
  validation; current/recommended/original values with explanations. The stored
  custom tariff table is validated in every tariff mode. Restore recommended keeps
  the tariff contract, mappings, verifications, meter direction, pause state and
  native references, and can be undone once.
- Redesigned native-card dashboard (sections layout) with a large colour-coded
  recommendation, tank gauge, plan, costs, power, history, Settings and
  Diagnostics views.
- Tests: offline economics/forecast/cycle/decision/restore regressions, 23
  reproducible closed-loop synthetic days, and real HA Core checks of every
  settings entity via services, dashboard references/templates, forecast paths and
  a genuine 0.2.0 → 0.3.0 upgrade over persisted storage. The Thermowatt 1.3.8
  directory is unchanged; nothing targets the heater, Schedule, MQTT or cloud.

## 0.2.0 — confirmed-owner Phase 2A candidate

- Fix Add Integration discovery by classifying the integration as a hub. Copy
  immutable source mappings before exposing diagnostic attributes. Test actual
  WebSocket state/event serialization and Recorder attribute/SQLite storage paths
  on isolated Home Assistant Core, including a mappingproxy negative control.

- Documentation/source review clarifies manufacturer app On/Off hygiene support,
  missing API resume/retention evidence, outages, bounded future cycles and shadow
  installation. Add mocked source-contract tests; no runtime/version change.

- Continue the existing planner/PR; retain the read-only boundary and all bridge
  files at v1.3.8. No deployment or automatic merge.
- Use confirmed Aurora 93 prices and fixed AEST periods, verified export-positive
  meter defaults, editable morning 40°C threshold and afternoon 70°C target.
- Prefer sustained net-export opportunities and latest suitable off-peak backup;
  reserve full backup independently of optional forecasts. One-minute LOCAL
  sampling adds no cloud requests; require a ten-minute export hold by default.
- Add current tariff/price, targets, source, latest-start and device-clock reminders;
  distinguish summer peak deadlines from nominal comfort and weekend goals.
- Update control/recovery design for accepted manual outage recovery, document the
  missing verified stop/resume contract and unestablished factory-reset procedure.
- Extend offline scenarios, HA settings/reload tests and all bridge regressions.

## 0.1.0 — Phase 2A owner-review candidate

- Separate Home Assistant sensor integration with editable entity mappings and
  settings, owner-reported defaults, local five-minute evaluation and a built-in
  card dashboard. No EMHASS/runtime dependencies beyond Home Assistant.
- Hardcoded shadow-only capability: no services, heater controls, MQTT writes,
  network clients, refresh triggers, lockout resets or native schedule changes.
- Explicit measured/estimated/unverified separation; fixed safe decision codes,
  fresh post-restart inputs, cloud-health gates and native-intervention review.
- Provisional export-positive HK1000 sign remains unvalidated by default. Actual
  tariff/DST/weekend settings require confirmation; no published price assumed.
- Uniform 315 L / 3 kW scenarios, deadline shortfalls, net-export opportunities,
  cheap tariff windows and foregone export costs; no inferred usable reserve,
  energy measurement, hygiene status or confirmed element energisation.
- Display observed local request growth; include the 3-attempt refresh/replay
  pattern in illustrative usage estimates, without inventing quota/reset times.
- Offline scenario tests and isolated real HA Core config-flow/lifecycle checks.
  Thermowatt add-on stays 1.3.8 with all bridge files and protections unchanged.
