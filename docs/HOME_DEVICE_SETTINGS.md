# Tiles, questions and settings popups

How the device controls in `homeowner/www/thermowatt-power-flow-card.js` behave. Code and tests are the authority
(`tests/js/home_page.test.mjs`, `tests/js/device_settings.test.mjs`, `tools/readiness/home_dashboard.cjs`).

## One decision for every page

`fanPlan`, `towelPlan` and `lightPlan` work out what a tap means from the confirmed states. The Home tiles, the Bathrooms and
Lights pages and the popups all use them, so they cannot disagree. A plan is one of three:

| Plan | Example |
|---|---|
| `action`: do it at once | A light; starting a fan; starting a towel rail at off-peak |
| `ask`: explain, then offer the possible actions | Stopping a fan (is the room still damp?), stopping or cancelling drying, queueing drying at the peak price |
| `explain`: nothing can be done here | An unavailable or faulty device |

- After a question the plan is worked out again. If the chosen action is no longer offered, nothing is sent and a message says so.
- A press that was sent shows **Working…** until the device's state changes, for at most 12 seconds. Further presses send nothing.
  The state shown is always the confirmed one.
- After a light was switched, a message says when automatic control resumes, once the controller has confirmed it. **Change** opens
  the light's settings. Lights never ask anything beforehand.
- Switching off or pausing door alerts first says that nobody will be told.
- A relay fault offers to try again after a look at the device. That clears this one device's fault and nothing else.
- Lights are sent on or off, never "toggle", so a late state can not turn a press around.
- Whether a room is damp is the controller's own judgement (`moisture`), also when its sensor cannot see the steam.

## Popups

A settings button beside each tile (at least 48 px, never overlapping it) or a hold of 0.5 s opens the popup. Moving more than
10 px cancels a hold. Escape, Back, the close button and a tap outside close it. A form or question sits above it, and
Back closes that first.

The popup stores nothing and runs no rules. It reads and changes what the controller owns:

| Device | Source |
|---|---|
| Lamps, outside lights, toilet light, door alerts | The `sensor.tapo_smart_controller_*_automation` sensors named under `household_automation` in `home_mapping.yaml`, and the controller's `household_*` actions |
| Fans, towel rails | The controller's own switches, numbers, button and `run_fan` / `stop_fan` |
| Brightness, colour temperature, colour | The light entity, only if it reports support |

- Opening a popup sends nothing. No popup can open, close or lock a door.
- Unavailable is shown as unavailable, never as off.
- The controller checks every change and refuses a wrong one in plain words, which are shown.

## Versions

It needs Tapo Smart Controller 0.6.0. With an earlier one, or while the earlier household package is still installed, the popups
keep power and brightness and say what is missing. The attributes both sides rely on are listed in
`homeowner/tapo_entity_contract.json` and checked in both repositories.
