# Maintenance guide

For whoever looks after this next. It assumes no knowledge of how the project was developed. What the system must do is in the
[operating policy](OPERATING_POLICY.md); this page is how to keep it doing that.

- [What runs where](#what-runs-where)
- [Leaving it running](#leaving-it-running)
- [When something changes](#when-something-changes)
- [When something is wrong](#when-something-is-wrong)
- [Recovery](#recovery)
- [Changing the software](#changing-the-software)
- [What it depends on](#what-it-depends-on)
- [Limits that cannot be removed](#limits-that-cannot-be-removed)
- [Decisions already made](#decisions-already-made)

## What runs where

| Part | Lives in | Does |
|---|---|---|
| **Thermann Hot Water** app (add-on) | Installed from this repository; code in `thermowatt-heater/` | The only connection to the Thermann cloud. Reads the heater, publishes to MQTT, sends one guarded command at a time |
| **Thermann Controller** integration | `/config/custom_components/thermann_shadow/` | Decides what the heater should do. `simple_policy.py` decides, `controller.py` guards, `executor.py` acts |
| **Hot water page** | The *Home Control* dashboard (`homeowner/home.yaml`, generated) and one card file in `/config/www/thermowatt/` | Shows and controls the controller. It decides nothing |
| The heater's own thermostat and protections | In the heater | Run the element. The software only selects Off, 45, 62 or 70 °C |

The domain is called `thermann_shadow` for historical reasons. It cannot be renamed without losing entities and history.

**State that matters.** Home Assistant's backup includes all of it, if the app is included.

| Where | Holds | If lost |
|---|---|---|
| `/config/.storage/thermann_shadow.<entry>.controller` | Command history, pending command, faults, overrides, holiday | Starts by inspecting the heater. Overrides and a holiday have to be entered again |
| `/config/.storage/thermann_shadow.<entry>.*` (others) | Learning, event history, element counts | Only history |
| `/config/.storage/core.config_entries` | All controller settings | Set up again from [SETTINGS.md](SETTINGS.md) |
| The app's private data | Sign-in tokens, lock and deadlines | **Never delete or restore an old copy to clear a lock.** See [Recovery](#recovery) |

## Leaving it running

Nothing needs doing regularly. The system tells you when it needs you:

- **Settings > Repairs** for a controller fault, a signed-out app, a lost connection, a heater not returned from an override, a silent
  circuit meter, or a heater that has paused itself for hours. Each explains what to do and disappears by itself.
- Notifications for low water before the evening peak, and for a peak Off that could not be confirmed.

Worth a minute now and then:

- **After any Home Assistant update:** open the Hot water page. *Heater status age* is normally under 90 minutes by day
  (up to 8 hours is normal overnight) and *Heating control problem* should say None.
- **Keep backups that include the Thermann Hot Water app.**
- **Leave the app's Auto update off**, so that a release is installed when you choose. *Start on boot* and *Watchdog* stay on.

## When something changes

| Change | Do |
|---|---|
| **Electricity prices** | Hot water settings: import, peak and feed-in prices. Then *Record a tariff change* on the Energy page so costs before and after stay right. Anything else holding its own copy, such as EMHASS, has to be changed separately |
| **Peak times or tariff type** | The tariff settings, with Automatic off. Check *Current tariff* and *Next tariff change* before switching it on. The clock matters: this reference tariff uses standard time all year, so its peaks move by an hour on the wall in summer |
| **Thermann account password** | Update the app's options, then clear the lock (below) |
| **Circuit meter replaced** | Map the new power and energy entities, check that the sign and units are right with the element on, then confirm the meter in the settings. Until then solar boosts pause and normal heating continues |
| **Heater replaced, or its firmware updated** | Read the firmware under *Reported by the heater*. The protective pause is recognised only on `07.00.09.06`. On another version a pause looks like someone switching the heater off; press Resume |
| **Home Assistant major version** | Run the smoke tests below against it first if you can. The tested versions are in `.github/workflows/` |
| **Tablet or phone shows an old page** | Companion app: *Settings > Companion app > Troubleshooting > Reset frontend cache*. In a browser: Ctrl+F5 |

## When something is wrong

First: is there hot water, and is it heating when it should not? The **Thermann app always wins**. A change made there is respected, and
control waits for *Resume automatic control*.

| What you see | What it means | Do |
|---|---|---|
| No hot water | | Thermann app: Manual 62 °C, or the page's *Start now*. Then find out why |
| Heating when it should be off | An outage, a failed command, or a late cloud | Thermann app: select Off or Manual 45. Then *Resume* |
| *Paused: Hold is on, or the heater was changed* | Someone pressed Hold or used the Thermann app | *Resume automatic control* when you are happy with it |
| Controller fault | The last command was not confirmed, so nothing more is sent | Check the heater in the Thermann app, then *Acknowledge controller fault* |
| App signed out | The cloud refused a sign-in. The app stops so that the account is not blocked | [Clear the lock](#recovery) |
| No recent information | The app, internet or cloud is down | Wait an hour. It backs off and returns by itself. Then check that the app is running |
| Heater has paused itself | Its own protection, usually hot surroundings | Wait. Check the air around it if it lasts more than 4 hours |
| No solar boost in good sun | The page's *Solar boost* section names every reason | Usually correct: tank warm enough, too near a peak, or not 3.0 kW for 10 minutes |
| Override *Active*, but the heater unchanged | The card says why: spacing, confirmation, Hold | Wait up to 15 minutes, unless it says it cannot be sent |
| Anything else | | *Configure > Diagnostic report*, or *Download diagnostics*. Both leave out passwords and tokens |

More symptoms: [handbook](owner/HANDBOOK.md#troubleshooting). Cloud and sign-in codes: [app documentation](../thermowatt-heater/DOCS.md#troubleshooting).

## Recovery

- **Clear a sign-in lock.** Check that the Thermann phone app can sign in. Stop the app, raise `auth_retry_generation` to a number higher than ever
  used before, and start it once. If it locks again, leave it locked and find the cause. Restarting, reinstalling or restoring an old
  backup does not help and can make it worse. [Details](../thermowatt-heater/DOCS.md#clearing-an-authentication-lock-owner-action).
- **Go back a controller version.** Read that release's `INSTALL.md` first. From 0.20.0 to 0.19.0: end any override and holiday, switch Automatic
  off, **set the command allowance to 10 or less**, restore the previous folder, card file and dashboard, restart. 0.19.0 does not start with a larger allowance.
- **Go back an app version.** Restore the partial backup taken before the update. There is no other way.
- **Restore Home Assistant from a backup.** The controller inspects the heater before it does anything, and never repeats an old command. Overrides and
  holidays in the backup whose time has passed are not run.
- **Stop all commands.** Turn *Automatic heater control* off, or set the app's `commands_enabled` to `false`. The heater keeps its last setting and
  its own thermostat. It can then be used from the Thermann app indefinitely.

## Changing the software

Branches: `dev` for work, `main` for releases the owner has approved. Rules for contributors and AI agents: [AGENTS.md](../AGENTS.md).

**Find your way**

| To change | Look in |
|---|---|
| When to heat | `simple_policy.py`. Pure and testable. Needs the owner's approval |
| What may be sent, faults, restarts, overrides, holiday | `controller.py`, `overrides.py` |
| Settings | `settings.py`, `config.py`, `configuration*.py`; then run the two settings generators |
| Wording | `presentation.py`, `notices.py`, `overrides.MESSAGES` |
| The page | `tools/build_home_dashboard.py` writes the YAML. The cards are in `homeowner/www/thermowatt-power-flow-card.js` |
| Cloud and sign-in | `thermowatt-heater/thermowatt_bridge.py`. The most delicate part. Leave it alone unless the cloud changes |

**Test.** No heater, cloud or live Home Assistant is ever needed, and none may be used.

```
python -m pip install -r requirements-dev.txt
python tools/run_all_tests.py 8                     # every test, in parallel; fails if a file or test is left out
node --test tests/js/*.test.mjs
python -m ruff check . && python -m ruff format --check .
python tools/build_configuration_strings.py --check # likewise build_owner_settings, build_home_dashboard, build_homeowner_dashboard
node tools/readiness/override_forms_local.mjs       # the forms on the real Home Assistant page; needs Docker and Chrome
```

Against a given Home Assistant version, without network (repeat with `combined_ha_smoke.py`):

```
docker run --rm --network none --entrypoint python3 --mount type=bind,src=<repository>,dst=/workspace,readonly \
  ghcr.io/home-assistant/home-assistant:<version> /workspace/tools/readiness/shadow_ha_smoke.py
```

GitHub runs all of this and more on a pull request: the app image for both processors, the Supervisor schema and update, older Home
Assistant versions, and the whole dashboard in a browser. Do not merge without it.

**Good habits, learned the hard way**

- Reproduce a fault in a test first, and keep the test.
- The saved comparisons in `docs/evidence` are pinned to the settings of their day. If one fails, pin the setting; do not rewrite the evidence.
- After changing the card file, raise the `?v=` number of its dashboard resource, or browsers keep the old one.
- A new controller has to read the state of the previous one, and the previous one should survive the new state.
- Missing data is never zero, and a requested value is never shown as confirmed.

**Privacy.** The repository is public: no names, places, addresses, serial numbers, tokens, bills or real usage in files, screenshots, commit
messages or pull requests. The household's own details, such as the place name on the weather card, are in a private file outside the
repository. Build the dashboard you install with it: `python tools/build_home_dashboard.py --private FILE --out-dir DIR`.

**Release.** Raise the version in `manifest.json` (controller) or `config.yaml` (app). Update `CHANGELOG.md` and its identical copy in `thermowatt-heater/`.
Open one pull request from `dev` to `main`, wait for the checks, squash-merge with the owner's approval, tag it, and bring `dev` level with
`main`. After a squash that takes a merge commit whose files are identical to `dev`. Merging offers a new **app** version to Home Assistant; the
**controller**, card and dashboard are always copied by hand.

## What it depends on

These can change without notice. If one does, this is how it shows.

| Assumption | If it stops being true |
|---|---|
| The Thermann cloud keeps its unpublished interface | *No recent information*, and unreadable-response codes in the app log. The heater carries on at its last setting |
| A command shows in the cloud within about a minute | Faults: *not confirmed* |
| Fewer than a few hundred requests a day are accepted. The budget here is 220; typical use is 60 to 100 | `cloud_daily_limit` or HTTP 429, then a wait |
| Off is status code 8, or 16 | The mode shows Unknown and control pauses |
| Mode, target and bottom temperature are reported truthfully | Checked against the circuit meter where there is one |
| Meanings of error codes and flags | From other owners, not the manufacturer. Shown only; nothing is decided from them except the protective pause |
| Home Assistant's MQTT, storage, repairs and dashboard interfaces | Found by the smoke tests on a new version |

## Limits that cannot be removed

1. **The heater has no timer.** An override, or a peak Off, needs Home Assistant, the internet and the cloud at that moment. Without them the
   heater keeps its last setting, and a holiday does not end until they return.
2. **The cloud is slow.** Changes take seconds to minutes to show. A change made in the app and undone between two readings is not seen.
3. **One sensor near the bottom** does not measure all the hot water or prove hygiene.
4. **A command that fails is not repeated.** It locks control until acknowledged, because the heater's real state is then unknown.
5. **Protective pause:** never yet seen on the reference heater. A pause too short to be read, reported late with a warm tank, looks like the owner
   switching the heater off, and control waits for Resume. A pause ending in a peak can heat until the cloud shows it, 3 to 28 minutes in tests.
6. **A solar boost can import a little.** It starts at 3.0 kW, the element draws slightly more, and a cloud takes up to 10 minutes to end it.
7. **After a restart** nothing is sent until a new reading arrives, usually within a minute with on-demand reading enabled, otherwise up to half an hour.

## Decisions already made

Reopen these only for a specific new reason.

| Decision | Why |
|---|---|
| 45 °C overnight and weekend baseline, 62 °C weekday storage, 70 °C solar boost | [Temperature decision](decisions/HOT_WATER_TEMPERATURE.md) |
| 12 commands in 24 hours, 15 minutes apart, 220 requests | A guard against runaway faults, not a manufacturer limit. More brings nothing |
| Solar start 3.0 kW for 10 minutes | Practical preference. Nearby values made no real difference to cost |
| A doubtful forecast can veto a boost | Measured alternatives were no better |
| A boost is not kept alive across a restart | Worth about a dollar or two a year, and would weaken the meter checks |
| Holiday uses Off, not the heater's own Holiday mode | The app has never written that mode, and it is untested here |
| No local connection to the heater | None is known to exist: [feasibility](history/next-major/LOCAL_TELEMETRY.md) |
| Sign-in tokens are refreshed when needed, not in advance | Saves only a few requests and touches the most delicate part |

Ideas looked at and left: calendar-driven free-power windows, pipe sensors for remaining hot water, starting the overnight heat later. None fixes a
fault. A free-power window works today as a scheduled override.
