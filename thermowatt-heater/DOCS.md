# Thermann Hot Water

*Unofficial community software, not a Thermann product. Formerly "Thermowatt Smart Boiler": only the display name changed; the app slug, options, MQTT topics and entity IDs are the same.*

Reads a Thermann / Thermowatt water heater from the MyThermowatt cloud (the API used by the Thermann Control app) and publishes it to Home Assistant over MQTT. Optionally, it accepts a closed set of guarded OFF / Manual 45 / 62 / 70°C transitions from the Thermann Controller. Version 1.6.0 passes on more of what the heater already reports, recognises its protective pause, and allows 36 pre-command readings a day; cloud requests, polling, sign-in and options are unchanged from 1.5.1. Requirements: [operating policy](../docs/OPERATING_POLICY.md); updating: [upgrade guide](../docs/owner/UPGRADE.md). Existing credentials, guards, IDs and command settings are preserved. No live installation or physical behaviour is verified by development; public distribution is deferred.

**Defaults are safe:** cloud access off, commands off; Smart polling with a fixed 30-minute fallback.

## Configuration

```yaml
email: ""
password: ""
cloud_enabled: false
commands_enabled: false
command_policy: automation
cloud_polling: smart
min_cloud_retry_minutes: 60
on_demand_refresh_enabled: false
auth_retry_generation: 0
```

| Option | Meaning |
| --- | --- |
| `cloud_enabled` | Allows this add-on to use the cloud at all. |
| `commands_enabled` | Allows MQTT heater commands. Leave `false` for read-only use. |
| `command_policy` | `automation` (default) accepts only the exact-prior transition allowlist below and refuses everything else before a cloud request. `legacy` is the owner's manual-control protocol (plain modes and temperature writes, for example from the Home Assistant water-heater card); only choose it deliberately. |
| `cloud_polling` | `smart` (default, the single normal mode): reads when the Thermann Controller's expiring plans say a reading is useful (up to 8 hours apart for a confirmed quiet 45 or OFF overnight); the controller follows this choice automatically. Whenever no valid plan is in force — startup, communication problems, a missing or rejected plan, scheduler failure — reads are clock-aligned every 30 minutes. `fixed`: recovery only, always every 30 minutes. Neither changes command freshness, confirmation, request protections or authentication locks. |
| `min_cloud_retry_minutes` | First wait after an ordinary cloud error, 5–1440 minutes (default 60). Repeated errors double it, up to 24 hours. A success resets it. |
| `on_demand_refresh_enabled` | Optional read-only refresh on `P/<serial>/refresh`, at most one read per 5 minutes. Off by default. The controller works without it. With it, a protective pause that ends in a peak is noticed sooner (at most three extra reads per pause). |
| `auth_retry_generation` | Increase by one to allow **one** new authentication attempt after a lock (see below). 0 starts locked. |

Options are read from `/data/options.json` (`!secret` works). Credentials are never logged or passed on the command line.

## What appears in Home Assistant

- **Water heater:** current reading, target, and mode (`off`, `eco`, `performance` = Manual; Schedule and Holiday show as unknown).
- **Vendor mode sensor:** Manual, Schedule, Eco, Holiday, Off, or Unknown, with the raw `Cmd` and `WaterHeaterSts` as attributes. On the tested heater OFF is `Cmd` 8; `Cmd` 16 is also treated as OFF.
- **Diagnostics:** last successful poll, status age, cloud health, last error, request counts, and command state (`commands_enabled`, `command_policy`, `last_command`).
- **Extra heater readings (1.6.0):** a `telemetry` attribute on the vendor mode sensor, taken from the status reply that is already read: volatile and non-volatile error codes, surrounding air temperature, Wi-Fi signal, the heater's own target, firmware versions, and `protective_pause`. Every one is optional. A missing or malformed value is left out and never causes a poll error, a backoff or a lock.
- **`protective_pause`:** only on firmware `07.00.09.06`, `true` when the heater shows Off (`Cmd` 8) together with non-volatile flag `0x02`, otherwise `false`. Based on another owner's measurements of two heaters, not on manufacturer documentation. On other firmware it is absent, meaning not known.
- **"Heating" binary sensor:** always unknown. The status bit has no published definition. Use the controller's meter-based element state instead.

The reading comes from a sensor near the **bottom** of the tank. It can drop sharply during a shower while the top is still hot, so it is not the temperature of all the water.

## Commands (when enabled)

Under the `automation` policy:
- **Exact-prior transitions**, written `<target>@<prior>` (table below). The fresh status must show exactly the stated prior state (OFF, or Manual at 45, 62 or 70 °C). Anything else, such as a change made in the app, is refused with no request (`refused_mode_mismatch` or `refused_target_mismatch`), so an owner change is never overwritten.
- 1.5.0 removed the 1.3.11 bare forms `Manual:70` and `off`; they are refused (`refused_by_policy`). Only Controller 0.6–0.8 sent them; 0.9.0 and later use the transitions.
- Anything else, including a change made in the app since the last poll, is refused with no request.
- A command already in place (OFF while OFF) sends nothing.

| Fresh expected prior | Allowed target payloads |
|---|---|
| OFF | `Manual:45@off`, `Manual:62@off`, `Manual:70@off` |
| Manual 45°C | `off@45`, `Manual:62@45`, `Manual:70@45` |
| Manual 62°C | `off@62`, `Manual:45@62`, `Manual:70@62` |
| Manual 70°C | `off@70`, `Manual:45@70`, `Manual:62@70` |

Manual 62°C is a thermostat setting, not proof the sensor has reached 62°C or
that the element energises. Unsupported values and malformed payloads are refused.
Native protection cycles remain independent. Confirmed cloud OFF is a software
state, not proof of zero electrical consumption. A failed/unconfirmed protective
OFF must be reported as an unverified lockout. Baseline and required off-peak
heating work without a heater circuit meter (CT). Optional solar heat needs
either a commissioned dedicated circuit meter or the separately commissioned
CT-free grid-meter record, plus fresh measured grid export. Before returning to
an older app version from a Manual 62°C state, read the
[upgrade and rollback guide](../docs/owner/UPGRADE.md).

How a command is carried out:
1. **Fresh status first.** A command needs status no older than 60 s. If it is older, the bridge reads once first, after checking the policy, the command's age (≤ 30 s), the device, authentication, quota and backoff. It allows at most 36 such reads a day.
2. **Sent once.** The command is recorded privately, then sent **once**, never repeated.
3. **Confirmed from the heater's reported state.** The cloud reports changes late (about 2–63 s on the tested heater), so from 1.3.13 there is no read straight after the POST: the command is *awaiting confirmation* until one of two reads, at 60 s and 300 s (or any poll in between), decides it:
   - `observed_in_status`: confirmed;
   - `unexpected_state_after_command`: neither the old nor the requested state;
   - `not_confirmed_within_limit`: after 6 minutes.
4. **One uncertain command at a time.** While one awaits confirmation, every other command is refused.
5. **Restart-safe.** A restart never re-sends a command.

Retained MQTT messages and commands older than 30 seconds are ignored.

## Authentication safety

- **Transient failures** (timeouts, connection errors, HTTP 5xx) get at most three attempts, 60 s and then 300 s apart. The count survives restarts.
- **Rejections lock immediately.** That covers 401, 403, 429, an unrecognised response, or a TLS error. The bridge then idles; it does not exit or loop.
- **Locks are persistent.** Restarting, updating, changing the password or toggling Watchdog does **not** clear a lock.
- **Refresh heuristic:** vendor token lifetime is not established. With Smart polling, ordinary status reads reuse the session and follow the bounded 401 refresh/retry below; discovery, command preparation, POSTs and confirmation keep the proactive rule. Otherwise, from 1.3.13 a request made when the token is at least 20 minutes old (or of unknown age after a restart) refreshes it **first**. A successful 30-minute poll then normally costs a refresh plus a status request; actual errors can add requests. A refresh is never attempted inside the guard's 5-minute cooldown. A read that still gets 401 refreshes once and repeats once, and a 401 within 5 minutes of any refresh locks (`cloud_refresh_cooldown`), exactly as before.
- **Commands are never replayed** after an authentication failure.

### Clearing an authentication lock (owner action)

1. Stop the add-on.
2. Find and fix the cause: account, password, or the vendor's own lock (check with Thermann). Keep `commands_enabled: false`.
3. Set `auth_retry_generation` to a number **larger than any used before** (for example 1 → 2). Start the add-on once.
4. If it locks again, leave it locked and investigate. Do not keep incrementing.

Never delete `/data/auth_state.json`, and do not restore an old backup to "reset" it: it holds the lock, the deadlines and the private tokens. Run only one bridge per account.

## Troubleshooting

| Log code | Meaning | What to do |
| --- | --- | --- |
| `auth_http_401` / `auth_http_403` | Login rejected | Check the account in the Thermann app or with Thermann support, then clear the lock |
| `auth_http_429` | Rate limited | Wait; the local lock stays until you clear it |
| `auth_response_unrecognised` | Unexpected login response | Compatibility problem; don't retry repeatedly |
| `auth_tls_error` | Certificate check failed | Check the system clock and certificates; never disable verification |
| `auth_retry_exhausted` | Three transient failures | Check the network, then clear the lock |
| `interrupted_auth`, `storage_invalid` | Outcome unknown or storage damaged | Repair storage, then clear the lock |
| `cloud_daily_limit`, `cloud_http_429` | Cloud quota reached | Wait for the backoff; don't restart repeatedly |
| `cloud_backoff`, `cloud_timeout`, `cloud_http_5xx` | Ordinary cloud error | Waits automatically (60 min, then doubling) |
| `cloud_success_false`, `cloud_error_nonempty`, `cloud_result_missing`, `cloud_envelope_not_object`, `cloud_invalid_json` | The cloud returned an unusable response | Usually temporary; it retries after the backoff |
| `refused_by_policy` | A command outside the allowlist | Expected; nothing was sent |
| `refused_mode_mismatch`, `refused_target_mismatch` | The heater is not in the state the command expects (often an app change) | Check the app |
| `refused_protective_pause` | The heater has paused itself, so a heating command was not sent | Wait; it normally resumes by itself. Check the air around the heater if it lasts for hours |
| `not_confirmed_within_limit` | Sent once, not confirmed in 6 minutes | Check the app; nothing is repeated |

Logs never contain credentials, tokens or response bodies.

## Recovery

- **Hot water now:** press the Thermann Controller's **12hr Override 62°C**, or select **Manual 62 °C** in the Thermann app.
- **Back to normal operation:** select in the Thermann app the state the [operating policy](../docs/OPERATING_POLICY.md) wants now (Manual 45 °C overnight, Manual 62 °C in the weekday daytime or the weekend comfort window, OFF during a peak; if unsure, any of these is safe because the controller then applies the policy), then press **Resume automatic control** in Home Assistant. Do not switch the heater to the native **Schedule** programme: the controller treats Schedule as an owner change and stays paused.
- **Stop commands:** set `commands_enabled: false` and restart the add-on.
- **Roll back an update:** restore the partial backup of this add-on taken before updating. That is the only way back to an older version.

Older detailed notes (per-version upgrade guides, diagnostic reviews, deployment evidence) are in [docs/history](https://github.com/MuntedDaze/ha-thermowatt-heater/tree/main/docs/history).
