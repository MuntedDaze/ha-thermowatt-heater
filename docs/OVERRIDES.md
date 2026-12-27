# Hot water overrides and holidays

An override is a time window with a **target** (Manual 62 or 70 °C) and a
**heating permission**. It is part of the existing controller: the same policy,
command gates, confirmation and fault lock apply. It adds no heater command, no
bridge change and no polling rate.

## Heating permission

| Permission | What it may do | What it costs |
|---|---|---|
| `free_window` | Heats from any source for the window. Asks the heater to return to normal 2 minutes before the end. | You are stating that power is free. Tariff records and cost accounting are **not** changed. |
| `paid_grid` | Heats from any source for the window, peak times included. | Grid power at the normal rate, possibly peak. |

The permission is always chosen explicitly; nothing is pre-selected. There is no
"solar only" override: using surplus solar is the job of the existing automatic
boost, which an override does not change.

The heater's thermostat only starts once the bottom sensor is about 8 °C below
the target, so a 70 °C override does nothing to a tank already above about 62 °C.

## Actions

`thermann_shadow.start_override`, `thermann_shadow.schedule_override`
(`override_id` edits a scheduled one) and `thermann_shadow.cancel_override`.
State is in `sensor.thermann_shadow_hot_water_override`. The existing 12-hour
button and cancel button still work: the button is a 12-hour `paid_grid`
override at 62 °C.

Times without an offset are local. A time that daylight saving skips or repeats
is refused. Windows are stored as instants, 30 minutes to 24 hours long, up to
60 days ahead. The form checks all of this as you choose; the controller checks it
again.

**A start that has passed is never moved for you.** If the finish is still ahead,
the form says so and offers *Activate now*, which keeps the finish. If both have
passed it is refused. A time inside the current minute counts as now. A waiting
override can be edited without changing the start it is waiting on, and
`start_override` with its `override_id` starts it now in its own place.

**Starting now never ends something else silently.** If it would release Hold, end
the pause after a change in the Thermann app, replace a running override or end a
holiday, it is refused until that item is named in `confirm`; the form explains it
and asks. A tick covers exactly what is on screen: if that changes while the form is
open, it has to be read and ticked again. The 12-hour button keeps its meaning: it releases Hold and replaces a
running override, and is refused during a holiday.

No command **raises** the heater in the last 20 minutes of a window, so the
command that lowers it again is not held back by the 15-minute command spacing.
A scheduled window reached with less than 20 minutes left is marked missed, and a
start now needs 20 minutes before the finish. If the heater was changed less than
15 minutes ago, those 20 minutes count from the next possible change. The same goes
for a schedule that starts within those 15 minutes, and for an edit of a waiting
override: one that could never start is refused, not saved and then missed.

## Holiday

A holiday uses the controller's own Holiday mode, which has existed since 0.9: the
heater is switched **Off** when you leave, and the normal policy takes over again.
Since 0.20.0 it takes a departure and a return **time**, from the Hot water page or
the actions `thermann_shadow.set_holiday` (also changes the one that is set) and
`thermann_shadow.cancel_holiday`. The two date entities still work; they mean 00:00.

* **Hot water when you are back.** Normal heating starts again at 00:00 on the day you
  return, or 5 hours before a return earlier than 05:00. The usual overnight heat to
  45 °C is then done by the morning, and the usual daytime heat follows. It is the
  ordinary policy, so it still avoids weekday peaks. A tank that went cold needs about
  3 hours of heating for 45 °C.
* **Home sooner:** change the return to today and heating starts at once.
* **At most 60 days**, one at a time, and never over an override: whichever is set first
  must be changed first. Starting an override now during a holiday ends the holiday, and
  asks first.
* **Hold, a change in the Thermann app or a controller fault** come before a holiday. The
  heater is then left as it is and the card says so.
* **Home Assistant must be running** to switch heating back on. If it is not, the heater
  stays Off and you come home to cold water; nothing is lost and it starts when Home
  Assistant does.
* **Hygiene and protection:** the Thermann guide says the antibacterial cycle and the
  heater's protections run in every mode, Off included. The controller only selects Off
  and changes none of them. While Off, the heater may therefore still use some power.

**Why not the heater's own Holiday mode?** It exists, and would end by itself without Home
Assistant. The app can read it but has never written it: the command and its date format
come only from other owners, an unexplained change to and from that mode has been
reported, and nothing has been tested on this heater. Off is confirmed on it every day.

## Precedence, highest first

1. The heater's own protections (cut-out, relief valve, antibacterial cycle).
2. Controller fault lock and command gates (they can only block a command).
3. Hold, or a change made in the Thermann app.
4. Holiday.
5. An active override.
6. Normal policy, including peak lockout, required weekday storage and the solar boost.

Only one override runs at a time and scheduled windows may not overlap. Starting
an override now (action or button) releases Hold, as the 12-hour button always
has, and replaces the running one. A **scheduled** start never releases Hold.

## Lifecycle

| Status | Meaning |
|---|---|
| restoring | Shown by the status sensor after the end, while the heater still has to be returned to normal. |
| pending | Scheduled. Once its start is reached it is *due and waiting*, and `blocked` says why. |
| active | Running, also when the heater already has the target (nothing is sent then). `applied` becomes true once the heater confirms the target; until then `waiting` says why not. |
| completed | Ended as planned. |
| cancelled | Cancelled, or replaced by a new immediate override. |
| failed | The heater never confirmed the override's target, or nothing could be sent in time. |
| missed | The window passed without starting. It is never run late. |

## Ending and recovery

* **Returning to normal** is not a continuation of a solar boost: outside a peak
  the policy decides as if from the 45 °C baseline; at a peak the OFF is the usual
  protective one. An override that ends in the last minutes before a peak is
  parked OFF at once instead of holding its temperature until the peak.
* **Cancelling early** follows the normal command spacing: a heating command sent
  less than 15 minutes earlier delays the lowering command until then.
* **Restoring is never blocked by the daily limits.** A command that lowers the
  heater after an override ignores the command and request budgets, as OFF does.
  Command spacing, freshness, bridge and fault gates still apply; the
  [full list](OPERATING_POLICY.md#28-budgets-and-confirmation) is in the operating policy.
* **The restore stays owed** until a confirmed heater state shows it: a command
  that was sent, refused or never confirmed does not end it. It is saved with the
  controller state, so it survives restarts, and it is kept while automatic
  control is switched off.
* **You are told.** If the heater has not been returned within 10 minutes of the
  end, the notification *heater not yet returned from an override* stays until it
  has been.
* **Restart:** overrides are saved before anything acts on them. Inside the
  window it resumes; after the window it is missed or completed and the heater is
  restored.
* **Cloud or bridge outage:** nothing is sent; when it returns the controller
  sends what is wanted *then*.
* **Protective pause:** if the heater pauses itself, nothing is sent until it
  resumes. The window is not extended. A restore stays owed until a reading after
  the pause shows the heater lowered.
* **Failed or unconfirmed command:** the existing fault lock applies. No retry.
  A locked controller does not restore until you press *Acknowledge*.

## Limitation: an override may not stop on time

The controller sends only a target temperature. The Thermann guide for this
model describes Manual, Eco, Schedule, Holiday (a return date) and Off, and no
timed boost. No device-side expiry has been verified for a Manual target.

**The heater stays at the override temperature if, when the window ends, Home
Assistant is not running, the network or cloud is unreachable, or the restoring
command fails or is not confirmed.** It keeps that temperature, reheating from
the grid when it falls about 8 °C, until control returns or you change it in the
Thermann app. After a free window this becomes paid heating. Nothing here
guarantees that free-window heating stops at the scheduled time.

**Some failures do not clear by themselves.** A failed or unconfirmed command
locks the controller until you acknowledge it. A cloud outage long enough to use
up the bridge's three sign-in attempts locks the bridge until you allow a new
attempt (see the app documentation, *Clearing an authentication lock*), even
after the internet returns. In both cases check the Thermann app and set the
temperature there.

## Rollback

Controller 0.18.5 and earlier ignore override records and owed restores. **Before
rolling back, cancel any override and check the heater shows the normal
temperature.** An override still running during a rollback is seen as the old
Override and ends on time; scheduled overrides do not run, and an owed restore is
forgotten.

## Tariff events (not implemented)

A future central tariff-event system can create windows with
`schedule_override` and pass the returned state to the dashboard. It must keep
its own event records; an override never changes prices.
