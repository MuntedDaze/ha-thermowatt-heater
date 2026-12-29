# Home page device settings popups

How the settings popups in `homeowner/www/thermowatt-power-flow-card.js` behave. Code and tests are the
authority (`tests/js/device_settings.test.mjs`).

## Interaction

| Where | Tap | Hold (0.5 s) or settings button |
|---|---|---|
| Home light, fan and towel tiles | The quick action, as before | Popup |
| Home door tiles | Opens Lights & Doors, as before | Popup |
| Lights & Doors, Bathrooms | Existing controls | Popup from the settings button |

On Home each tile is a split button: the device on the left and its settings in a separate segment on the right,
both at least 48 px, never overlapping (`tools/readiness/home_dashboard.cjs` checks this at four sizes). Where space is
short the tile drops its small icon so the name fits, lights and bathrooms sit two to a row, and only if the page would
still scroll (a tablet with the sidebar open) does the right column take some width from the power diagram.

Moving more than 10 px cancels a hold. A hold never also taps. Escape, Back, the close button and a tap outside close
the popup without leaving the page. One popup is open at a time, and a confirmation sits above it.

## Where each setting lives

The popup stores nothing. It reads and writes the entity that owns the setting.

| Device | Source |
|---|---|
| Lamps, outside lights, toilet light | `household_*` helpers and timers of the household automation package |
| Fans, towel rails | The Tapo Smart Controller's own entities; thresholds are linked to, not copied |
| Door left open alert | `household_door_alert*` helpers |
| Brightness, colour temperature, colour | The light entity, only if it reports support |

Which lights follow which rule is listed under `household_automation` in `home_mapping.yaml`. Nothing is inferred
from names. Without the package, the popup keeps the power controls and says that automatic settings need it.

## Rules

- Opening a popup sends no service call.
- Unavailable is shown as unavailable, never as off, and its control is disabled.
- No popup can open, close or lock a door.
- A confirmed action is re-checked after the answer: if the control is no longer offered, nothing is sent.
- Countdowns come from Home Assistant timers and controller attributes. They are display only.
- "Manual" on a lamp means its state differs from what its schedule says it should be.
- "By hand" on an outside or toilet light means someone switched it off and it is waiting for the next door opening,
  movement or visitor (household package 2).
- The door popup shows one delay for each door and 24-hour monitoring when household package 2 is installed, and the
  single delay with the earlier package. It says what became of the last alert and warns about a phone that does not exist.

## With older versions

The card works with Tapo Smart Controller 0.4.4 and household package 1: anything they do not publish is left out.
Controller 0.5.0 adds the last fan run and the device names on the System page. Low batteries and offline motion
sensors come from `system_health.tapo_sensors` in `home_mapping.yaml`.
