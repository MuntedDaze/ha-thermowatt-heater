// The device settings popups, the compact Home facts and the large-screen scaling rule.
import test from "node:test";
import assert from "node:assert/strict";
import { mod } from "./support/fake_ha.mjs";

const NOW = Date.parse("2026-12-02T08:15:00Z"); // 19:15 in Hobart
const st = (state, attributes = {}) => ({ state: String(state), attributes });
const household = {
  lamps: ["light.lamp_a", "light.lamp_b"],
  outside: ["switch.porch", "switch.drive"],
  toilet: "switch.toilet",
  doors: true,
};
const num = (value, min, max, step = 1) => st(value, { min, max, step });
const timer = (seconds) => (seconds ? st("active", { finishes_at: new Date(NOW + seconds * 1000).toISOString() }) : st("idle"));

function home(extra = {}) {
  return {
    services: { notify: { persistent_notification: {}, mobile_app_example_phone: {}, group_all: {} } },
    states: {
      "light.lamp_a": st("on", { supported_color_modes: ["brightness"], brightness: 255, friendly_name: "Lamp A" }),
      "light.lamp_b": st("off", { supported_color_modes: ["color_temp", "hs"], friendly_name: "Lamp B" }),
      "switch.porch": st("on"),
      "switch.drive": st("off"),
      "switch.toilet": st("off"),
      "sun.sun": st("below_horizon", { next_setting: "2026-12-02T09:35:00Z", next_rising: "2026-12-02T18:30:00Z" }),
      "input_boolean.household_lamps_auto": st("on"),
      "input_number.household_lamps_on_offset": num(-60, -180, 180, 5),
      "input_number.household_lamps_off_offset": num(0, -180, 180, 5),
      "binary_sensor.household_lamp_hours": st("on"),
      "input_boolean.household_outside_auto": st("on"),
      "input_select.household_outside_hours_mode": st("Sunset to sunrise", { options: ["Sunset to sunrise", "Set times"] }),
      "input_datetime.household_outside_start": st("18:00:00"),
      "input_datetime.household_outside_end": st("06:00:00"),
      "binary_sensor.household_outside_light_hours": st("on"),
      "input_number.household_outside_off_delay": num(2, 1, 30),
      "input_number.household_outside_override_minutes": num(30, 0, 240, 5),
      "timer.household_outside_off": timer(95),
      "timer.household_outside_override": timer(0),
      "input_boolean.household_toilet_auto": st("on"),
      "input_boolean.household_toilet_night_on": st("on"),
      "input_number.household_toilet_off_delay": num(2, 1, 30),
      "input_number.household_toilet_override_minutes": num(10, 0, 240, 5),
      "timer.household_toilet_off": timer(0),
      "timer.household_toilet_override": timer(480),
      "input_boolean.household_door_alert": st("on"),
      "input_boolean.household_door_alert_ring": st("off"),
      "input_number.household_door_alert_delay": num(10, 1, 120),
      "input_datetime.household_door_alert_start": st("21:00:00"),
      "input_datetime.household_door_alert_end": st("08:00:00"),
      "input_text.household_door_alert_phone": st("notify.persistent_notification"),
      ...extra,
    },
  };
}
const rowsOf = (model) => model.sections.flatMap((s) => s.rows);
const rowById = (model, id) => rowsOf(model).find((r) => r.id === id);
const light = (hass, entityId, name = "Light") => mod.sheetModel(hass, { kind: "light", entityId, name, household }, { now: NOW });
const commands = (model) => rowsOf(model).flatMap((r) => [r.set ? r.set(r.type === "switch" ? true : r.value ?? 0) : null, r.call || null]).filter(Boolean);

test("a light's mode says whether it follows its rule, is counting down, or was taken over by hand", () => {
  const hass = home();
  assert.deepEqual(mod.lightMode(hass, household, "light.lamp_a", NOW), { kind: "auto", text: "Auto" });
  assert.deepEqual(mod.lightMode(hass, household, "light.lamp_b", NOW), { kind: "manual", text: "Manual" }); // off in lamp hours
  assert.deepEqual(mod.lightMode(hass, household, "switch.porch", NOW), { kind: "timed", text: "Off in 2m" });
  assert.deepEqual(mod.lightMode(hass, household, "switch.toilet", NOW), { kind: "manual", text: "Manual 8m" });
  hass.states["input_boolean.household_outside_auto"] = st("off");
  assert.equal(mod.lightMode(hass, household, "switch.porch", NOW), null);
  hass.states["light.lamp_a"] = st("unavailable");
  assert.equal(mod.lightMode(hass, household, "light.lamp_a", NOW), null); // unavailable is never "off, by hand"
  assert.equal(mod.lightMode(hass, null, "light.lamp_b", NOW), null);
});

test("countdowns follow the timer's own finishing time", () => {
  assert.equal(mod.timerLeft(timer(480), NOW), 480);
  assert.equal(mod.timerLeft(timer(480), NOW + 600e3), 0);
  assert.equal(mod.timerLeft(timer(0), NOW), null);
  assert.equal(mod.timerLeft(undefined, NOW), null);
  assert.deepEqual([mod.countdownText(9), mod.countdownText(95), mod.countdownText(3700)], ["9s", "1m 35s", "1h 01m"]);
});

test("a lamp's popup edits the shared schedule helpers and says they are shared", () => {
  const model = light(home(), "light.lamp_a");
  const schedule = model.sections.find((s) => s.title === "Schedule");
  assert.match(schedule.note, /Shared by all lamps: Lamp A, Lamp B/);
  const on = rowById(model, "input_number.household_lamps_on_offset");
  assert.equal(on.text, "60 min before sunset");
  assert.deepEqual(on.set(-55), { domain: "input_number", service: "set_value", data: { entity_id: "input_number.household_lamps_on_offset", value: -55 } });
  assert.equal(rowById(model, "next-on").value, "19:35"); // 09:35 UTC + 1 day... the next one after 19:15 local
  assert.equal(rowById(model, "next-off").value, "05:30");
  assert.ok(rowById(model, "brightness"));
  assert.equal(rowById(model, "warmth"), undefined);
});

test("colour and warmth are offered only where the lamp reports them", () => {
  const hass = home();
  hass.states["light.lamp_b"] = st("on", { supported_color_modes: ["color_temp", "hs"], brightness: 100 });
  const model = light(hass, "light.lamp_b");
  assert.ok(rowById(model, "warmth") && rowById(model, "colour"));
  assert.deepEqual(rowById(model, "colour").set(0).data, { entity_id: "light.lamp_b", hs_color: [0, 90] });
  const relay = light(home(), "switch.porch");
  assert.equal(rowById(relay, "brightness"), undefined);
});

test("outside lights: countdown, shared settings, and set times only when that mode is chosen", () => {
  const hass = home();
  let model = light(hass, "switch.porch", "Porch");
  assert.equal(rowById(model, "off-in").value, "1m 35s");
  assert.equal(rowById(model, "resume"), undefined);
  assert.equal(rowById(model, "input_datetime.household_outside_start"), undefined);
  assert.match(model.sections.find((s) => s.title === "Automatic").note, /Shared by/);
  hass.states["input_select.household_outside_hours_mode"] = st("Set times", { options: ["Sunset to sunrise", "Set times"] });
  hass.states["timer.household_outside_override"] = timer(600);
  model = light(hass, "switch.porch", "Porch");
  assert.equal(rowById(model, "input_datetime.household_outside_start").value, "18:00");
  assert.deepEqual(rowById(model, "resume").call, { domain: "timer", service: "cancel", data: { entity_id: "timer.household_outside_override" } });
  assert.match(rowById(model, "paused").value, /resumes in 10m 00s/);
});

test("a helper that is unavailable is disabled, and a missing package is said, not guessed", () => {
  const hass = home({ "input_boolean.household_toilet_auto": st("unavailable") });
  assert.equal(rowById(light(hass, "switch.toilet"), "input_boolean.household_toilet_auto").disabled, true);
  const bare = { states: { "light.lamp_a": hass.states["light.lamp_a"] } };
  const model = light(bare, "light.lamp_a");
  assert.match(model.sections.find((s) => s.title === "Schedule").note, /once the household automation package is installed/);
  assert.deepEqual(rowsOf(model).map((r) => r.id), ["power", "brightness"]);
  const gone = light(home({ "light.lamp_a": st("unavailable") }), "light.lamp_a");
  assert.equal(rowById(gone, "power").disabled, true);
  assert.equal(gone.status.text, "Unavailable");
});

test("the door popup offers alert settings only: nothing can open, close or lock a door", () => {
  const doors = { garage_position: "sensor.garage_position", garage_status: "sensor.garage_status", front_open: "binary_sensor.front_open" };
  const hass = home({ "sensor.garage_position": st("Closed"), "binary_sensor.front_open": st("on") });
  const model = mod.sheetModel(hass, { kind: "door", door: "front", doors, household }, { now: NOW });
  assert.equal(model.status.text, "Open");
  assert.deepEqual([...new Set(commands(model).map((c) => c.domain))].sort(), ["input_boolean", "input_datetime", "input_number", "input_text"]);
  const to = rowById(model, "input_text.household_door_alert_phone");
  assert.deepEqual(to.options.map((o) => o[1]), ["Home Assistant notification", "Phone: example phone"]);
  assert.deepEqual(to.set("notify.mobile_app_example_phone").data, { entity_id: "input_text.household_door_alert_phone", value: "notify.mobile_app_example_phone" });
  const unset = mod.sheetModel(home({ "input_text.household_door_alert_phone": st("") }), { kind: "door", door: "front", doors, household }, { now: NOW });
  const empty = rowById(unset, "input_text.household_door_alert_phone");
  assert.deepEqual([empty.options[0], empty.disabled], [["", "Not set"], false]); // and it can still be chosen
  // what a real Home Assistant text helper reads before anything is saved in it
  const never = mod.sheetModel(home({ "input_text.household_door_alert_phone": st("unknown") }), { kind: "door", door: "front", doors, household }, { now: NOW });
  const fresh = rowById(never, "input_text.household_door_alert_phone");
  assert.deepEqual([fresh.options[0], fresh.disabled, fresh.value], [["", "Not set"], false, ""]);
  const gone = mod.sheetModel(home({ "input_text.household_door_alert_phone": st("unavailable") }), { kind: "door", door: "front", doors, household }, { now: NOW });
  const off = rowById(gone, "input_text.household_door_alert_phone");
  assert.deepEqual([off.options, off.disabled], [[["", "Unavailable"]], true]);

  // from Lights & Doors the settings belong to both doors, and each is named
  const both = mod.sheetModel(hass, { kind: "door", door: null, doors, household }, { now: NOW });
  assert.equal(both.title, "Door alerts");
  assert.match(both.status.text, /Garage door: .* · Front door: Open/);
  assert.equal(rowById(both, "history"), undefined);
});

const bathroom = {
  name: "Ensuite",
  fan_running: "binary_sensor.fan", fan_switch: "switch.fan_manual", fan_status: "sensor.fan_status", fan_duration: "number.fan_minutes",
  towel_heating: "binary_sensor.towel", towel_switch: "switch.towel_manual", towel_status: "sensor.towel_status",
  towel_remaining: "sensor.towel_left", towel_duration: "number.towel_hours", towel_cancel: "button.towel_cancel",
};
const bath = (extra = {}) => ({
  states: {
    "binary_sensor.fan": st("on", { control_origin: "automatic", summary: "Running after a shower" }),
    "switch.fan_manual": st("off", { configured_minutes: 20 }),
    "number.fan_minutes": num(20, 5, 120),
    "binary_sensor.towel": st("off", { summary: "Off" }),
    "switch.towel_manual": st("off"),
    "sensor.towel_left": st("0m", { remaining_seconds: 0 }),
    "number.towel_hours": num(4, 1, 12, 0.5),
    "button.towel_cancel": st("unknown"),
    ...extra,
  },
});

test("bathroom popups use the controller's own switches, numbers and button, with its confirmations", () => {
  const fan = mod.sheetModel(bath(), { kind: "fan", bathroom }, { now: NOW });
  assert.match(rowById(fan, "action").call.confirm, /already running by itself/);
  assert.deepEqual(rowById(fan, "action").call.data, { entity_id: "switch.fan_manual" });
  assert.equal(rowById(fan, "mode").value, "Automatic");
  assert.deepEqual(rowById(fan, "number.fan_minutes").set(25), { domain: "number", service: "set_value", data: { entity_id: "number.fan_minutes", value: 25 } });
  const towel = mod.sheetModel(bath(), { kind: "towel", bathroom }, { now: NOW });
  assert.ok(rowById(towel, "action").call.confirm);
  assert.equal(rowById(towel, "cancel-schedule"), undefined); // nothing is waiting or drying
  // the button reads "unknown" until its first press, and is still offered when there is drying to cancel
  const queued = mod.sheetModel(bath({ "sensor.towel_left": st("3h 10m", { remaining_seconds: 11400, waiting_for_off_peak: true }) }), { kind: "towel", bathroom }, { now: NOW });
  assert.deepEqual(rowById(queued, "cancel-schedule").call.data, { entity_id: "button.towel_cancel" });
  assert.ok(rowById(queued, "cancel-schedule").call.confirm);
  assert.match(rowById(queued, "left").value, /waits for off-peak/);
  const gone = mod.sheetModel(bath({ "binary_sensor.fan": st("unavailable") }), { kind: "fan", bathroom }, { now: NOW });
  assert.equal(rowById(gone, "action"), undefined);
  assert.equal(rowById(gone, "summary").value, "Unavailable");
});

test("tariff, next change and tank temperature are shown as published, in household time", () => {
  const status = { tariff: "sensor.t", price: "sensor.p", next_change: "sensor.n", tank: "sensor.k" };
  const states = { "sensor.t": st("off_peak"), "sensor.p": st("0.1702"), "sensor.n": st("2026-12-02T20:00:00+00:00"), "sensor.k": st("56.4") };
  assert.deepEqual(mod.statusFacts({ states }, status, NOW).map((f) => f.text), ["Off-peak 17c until Thu 07:00", "Tank 56°"]);
  states["sensor.t"] = st("peak");
  states["sensor.p"] = st("0.361878");
  states["sensor.n"] = st("2026-12-02T10:00:00+00:00");
  states["sensor.k"] = st("unknown");
  assert.deepEqual(mod.statusFacts({ states }, status, NOW).map((f) => [f.text, f.tone]), [["Peak 36.2c until 21:00", "warn"], ["Tank: no current reading", "idle"]]);
  states["sensor.n"] = st("2026-12-01T10:00:00+00:00"); // a change already past is not presented as the next one
  assert.equal(mod.statusFacts({ states }, status, NOW)[0].text, "Peak 36.2c");
  states["sensor.t"] = st("unavailable");
  assert.equal(mod.statusFacts({ states }, status, NOW)[0].text, "Tariff unknown");
  assert.deepEqual(mod.statusFacts({ states: {} }, status, NOW), []);
});

test("the headings summarise the schedule, manual overrides and the door alert window", () => {
  const hass = home();
  assert.equal(mod.lightsHint(hass, household, [{ mode: "manual" }, { mode: "auto" }], NOW), "1 manual · Lamps 19:35–05:30 · Outside after dark");
  assert.equal(mod.doorsHint(hass, household), "Alert 21:00–08:00");
  hass.states["input_boolean.household_door_alert"] = st("off");
  assert.equal(mod.doorsHint(hass, household), "Door alert off");
  assert.equal(mod.doorsHint({ states: {} }, household), "monitoring only");
  assert.equal(mod.lightsHint(hass, null, [], NOW), "");
});

test("a page is enlarged only when both its width and height have room", () => {
  assert.equal(mod.homeZoom(1148, 519, 500), 1); // the tablet
  assert.equal(mod.homeZoom(1864, 1019, 640), 1.55); // 1080p, limited by width
  assert.equal(mod.homeZoom(3000, 700, 640), 1.07); // short and very wide, limited by height
  assert.equal(mod.homeZoom(3584, 2099, 640), 2.98);
  assert.equal(mod.homeZoom(9000, 5000, 640), 3);
  assert.equal(mod.homeZoom(0, 500, 500), 1);
});

test("the popup sends nothing by being built, and only on a press inside it", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  const sheet = js.slice(js.indexOf("export function openSheet"), js.indexOf("export function bindLongPress"));
  assert.equal(sheet.split("sendDashboardService(").length - 1, 1);
  assert.equal(sheet.split("callService(").length - 1, 0);
  // the single send() is reached only from the click and change listeners
  assert.match(sheet, /const send = async \(command, rowId\) => \{/);
  assert.match(sheet, /askConfirm\(command\.confirm/);
});

test("outside light popup: a countdown is shown only for a light that is on, under automatic control", () => {
  const running = { "timer.household_outside_off": st("active", { finishes_at: new Date(NOW + 95e3).toISOString() }) };
  const off = light(home({ ...running, "switch.porch": st("off") }), "switch.porch");
  assert.equal(rowById(off, "off-in"), undefined);
  const manual = light(home({ ...running, "switch.porch": st("on"), "input_boolean.household_outside_auto": st("off") }), "switch.porch");
  assert.equal(rowById(manual, "off-in"), undefined);
});

test("towel popup: one cancel at a time", () => {
  const requested = bath({ "switch.towel_manual": st("on"), "sensor.towel_left": st("1h", { remaining_seconds: 3600 }) });
  const model = mod.sheetModel(requested, { kind: "towel", bathroom }, { now: NOW });
  assert.equal(rowById(model, "action").call.service, "turn_off");
  assert.equal(rowById(model, "cancel-schedule"), undefined);
});

test("outside light popup: a manual override hides the off countdown, as the tile does", () => {
  const later = new Date(NOW + 95e3).toISOString();
  const both = light(home({ "switch.porch": st("on"), "timer.household_outside_off": st("active", { finishes_at: later }), "timer.household_outside_override": st("active", { finishes_at: later }) }), "switch.porch");
  assert.ok(rowById(both, "paused"));
  assert.equal(rowById(both, "off-in"), undefined);
});

const version2 = (extra = {}) => home({
  "input_number.household_front_door_alert_delay": num(5, 0, 120),
  "input_number.household_garage_door_alert_delay": num(0, 0, 120),
  "timer.household_door_alert_all_day": timer(0),
  "input_text.household_front_door_alert_state": st(""),
  "input_text.household_garage_door_alert_state": st("1764709200|3|1764662400|unconfirmed"),
  "input_text.household_door_alert_phone": st("notify.mobile_app_example_phone"),
  "input_boolean.household_toilet_hand_off": st("off"),
  "input_boolean.household_toilet_night_ended": st("off"),
  ...extra,
});
const doorPopup = (hass) => mod.sheetModel(hass, { kind: "door", door: null, doors: { garage_position: "sensor.g", front_open: "binary_sensor.f" }, household }, { now: NOW });

test("each door has its own delay, and 24-hour monitoring starts, counts down and is cancelled", () => {
  const model = doorPopup(version2());
  assert.equal(rowById(model, "input_number.household_door_alert_delay"), undefined); // replaced by the two below
  assert.equal(rowById(model, "input_number.household_front_door_alert_delay").text, "5 min");
  assert.equal(rowById(model, "input_number.household_garage_door_alert_delay").text, "At once");
  const id = "timer.household_door_alert_all_day";
  assert.deepEqual([rowById(model, id).on, rowById(model, id).set(true)], [false, { domain: "timer", service: "start", data: { entity_id: id } }]);
  const running = rowById(doorPopup(version2({ [id]: timer(3 * 3600 + 600) })), id);
  assert.deepEqual([running.on, running.hint, running.set(false).service], [true, "Ends in 3h 10m", "cancel"]);
  assert.equal(rowById(doorPopup(version2({ [id]: st("unavailable") })), id).disabled, true);
  // the package installed today has one delay and no monitoring: nothing new is shown
  assert.equal(rowById(doorPopup(home()), id), undefined);
  assert.equal(rowById(doorPopup(home()), "input_number.household_door_alert_delay").text, "10 min");
});

test("the door popup says what became of an alert, and warns about a phone that does not exist", () => {
  const model = doorPopup(version2());
  assert.equal(rowById(model, "sent-front"), undefined); // no alert, nothing to say
  assert.deepEqual([rowById(model, "sent-garage").value, rowById(model, "sent-garage").tone], ["Sent, but the phone has not confirmed it", "warn"]);
  assert.equal(mod.doorAlertText("1764709200|1|1764662400|confirmed"), "Received by the phone");
  assert.equal(mod.doorAlertText("unknown"), null);
  assert.equal(rowById(model, "target"), undefined);
  assert.match(rowById(doorPopup(version2({ "input_text.household_door_alert_phone": st("notify.mobile_app_gone") })), "target").value, /no such phone/);
});

test("a light switched off by hand says so, and when it works again", () => {
  const hass = version2({ "input_boolean.household_toilet_hand_off": st("on"), "input_boolean.household_toilet_night_ended": st("on"), "timer.household_toilet_override": timer(0) });
  assert.deepEqual(mod.lightMode(hass, household, "switch.toilet", NOW), { kind: "manual", text: "By hand" });
  const model = light(hass, "switch.toilet");
  assert.match(rowById(model, "hand-off").value, /clear for 30 seconds/);
  assert.match(rowById(model, "night-ended").value, /next sunset/);
  assert.equal(rowById(model, "input_number.household_toilet_override_minutes").label, "Switched on by hand, stays on for");
  hass.states["switch.toilet"] = st("on"); // back on: no longer off by hand, whatever the helper still says
  assert.equal(rowById(light(hass, "switch.toilet"), "hand-off"), undefined);
  const own = { outside: ["switch.front_door_light", "switch.garage_outside_lights"] };
  const outside = home({ "switch.front_door_light": st("off"), "switch.garage_outside_lights": st("off"), "input_boolean.household_front_light_hand_off": st("on"), "input_boolean.household_garage_light_hand_off": st("off"), "timer.household_outside_off": timer(0) });
  assert.equal(mod.lightMode(outside, own, "switch.front_door_light", NOW).text, "By hand");
  assert.equal(mod.lightMode(outside, own, "switch.garage_outside_lights", NOW).text, "Auto");
});

test("the phone setting is read as the package reads it: spaces and tabs ignored, anything else said", () => {
  const id = "input_text.household_door_alert_phone";
  const popup = (text) => {
    const model = doorPopup(version2({ [id]: st(text) }));
    return { row: rowById(model, id), warning: rowById(model, "target")?.value };
  };
  for (const text of ["notify.mobile_app_example_phone", " notify.mobile_app_example_phone", "\tnotify.mobile_app_example_phone \n"]) {
    const { row, warning } = popup(text);
    assert.deepEqual([row.value, warning], ["notify.mobile_app_example_phone", undefined], JSON.stringify(text));
    assert.deepEqual(row.options.map((o) => o[1]), ["Home Assistant notification", "Phone: example phone"]); // listed once
  }
  for (const text of ["notify.mobile_app_gone", " notify.mobile_app_gone", "notify.mobile_app_gone\t"]) {
    const { row, warning } = popup(text);
    assert.equal(row.value, "notify.mobile_app_gone");
    assert.match(warning, /no such phone/, JSON.stringify(text));
  }
  // the package cannot use these and falls back to a note inside Home Assistant
  for (const text of ["my phone", "mobile_app_example_phone", "notify.", "notify.Mobile App", "notify.a, notify.b"]) {
    const { row, warning } = popup(text);
    assert.deepEqual([row.value, row.options[0], row.disabled], ["", ["", "Not set"], false], text);
    assert.match(warning, /cannot be used.*only inside Home Assistant/, text);
  }
  for (const text of ["", " ", "unknown", "unavailable"]) assert.equal(popup(text).warning, undefined); // nothing chosen, or nothing known
  assert.equal(popup("notify.persistent_notification").warning, undefined);
  assert.equal(popup("notify.group_all").warning, undefined); // any other notify action that exists
});
