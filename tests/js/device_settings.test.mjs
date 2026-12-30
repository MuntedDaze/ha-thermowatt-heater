// The device settings popups, the compact Home facts and the large-screen scaling rule.
import test from "node:test";
import assert from "node:assert/strict";
import { mod } from "./support/fake_ha.mjs";

const NOW = Date.parse("2026-12-02T08:15:00Z"); // 19:15 in Hobart
const st = (state, attributes = {}) => ({ state: String(state), attributes });
const household = { lamps: "sensor.lamps", outside: "sensor.outside", toilet: "sensor.toilet", doors: "sensor.doors" };
const num = (value, min, max, step = 1) => st(value, { min, max, step });
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
const HOLDS = ["next_event", "next_change", "duration", "until", "manual"];
const schedule = (id, name, mode, start, end, extra = {}) => ({ id, name, mode, start, end, days: [0, 1, 2, 3, 4, 5, 6], enabled: true, delay_minutes: null, ...extra });
const time = (clock) => ({ kind: "time", at: clock });
const sun = (kind, offset = 0) => ({ kind, offset });
const lamp = (entity_id, extra = {}) => ({ entity_id, reason: "Scheduled on.", off_at: null, problem: null, pending: null, override: null, ...extra });
/** One household automation sensor, as Tapo Smart Controller publishes it. */
const automation = (key, text, extra = {}) => st(text, {
  automation: key, enabled: true, schedules: [], modes: ["on", "off", "motion", "door", "activity"], active_schedule: null, active_until: null,
  next_change: null, suspended: false, suspended_until: null, waiting_for_sun: [], blocked: null,
  base: "leave", base_modes: ["leave", "off"], delay_minutes: 2, rule_on: { hold: "duration", minutes: 30 }, rule_off: { hold: "next_event", minutes: 30 },
  holds: HOLDS, lights: [], ...extra,
});
const DOORS = {
  modes: ["alert", "phone"], schedules: [schedule("d1", "Night", "alert", time("21:00"), time("08:00"))],
  next_change: { at: "2026-12-02T10:00:00Z", schedule: "d1" }, phone: "notify.persistent_notification", phone_can_confirm: false, watch_until: null, watch_rings: true,
  doors: [
    { key: "front_door", name: "Front door", contact: "binary_sensor.fc", delay_minutes: 5, open_since: null, alert: null },
    { key: "garage_door", name: "Garage door", contact: "binary_sensor.gc", delay_minutes: 0, open_since: null, alert: null },
  ],
};

function home(extra = {}, change = {}) {
  return {
    services: { notify: { persistent_notification: {}, mobile_app_example_phone: {}, group_all: {} } },
    states: {
      "light.lamp_a": st("on", { supported_color_modes: ["brightness"], brightness: 255, friendly_name: "Lamp A" }),
      "light.lamp_b": st("off", { supported_color_modes: ["color_temp", "hs"], friendly_name: "Lamp B" }),
      "switch.porch": st("on"),
      "switch.drive": st("off"),
      "switch.toilet": st("off"),
      "sensor.lamps": automation("lamps", "Evening", {
        modes: ["on", "off"], holds: HOLDS.slice(1), rule_on: { hold: "next_change", minutes: 30 }, rule_off: { hold: "next_change", minutes: 30 },
        schedules: [schedule("s1", "Evening", "on", sun("sunset", -45), sun("sunrise"))], active_schedule: "s1", active_until: "2026-12-02T18:30:00Z",
        next_change: { at: "2026-12-02T18:30:00Z", schedule: null },
        lights: [lamp("light.lamp_a"), lamp("light.lamp_b", { override: { on: false, hold: "next_change", until: null, source: "switch", waiting_for_room: false } })], ...change.lamps,
      }),
      "sensor.outside": automation("outside", "After dark", {
        schedules: [schedule("o1", "After dark", "activity", sun("sunset"), sun("sunrise"))], active_schedule: "o1", active_until: "2026-12-02T18:30:00Z",
        next_change: { at: "2026-12-02T18:30:00Z", schedule: null },
        lights: [lamp("switch.porch", { off_at: at(95), reason: "On because of movement." }), lamp("switch.drive")], ...change.outside,
      }),
      "sensor.toilet": automation("toilet", "No schedule now", {
        base: "motion", base_modes: ["motion", "leave", "off"],
        lights: [lamp("switch.toilet", { override: { on: false, hold: "next_event", until: null, source: "switch", waiting_for_room: true } })], ...change.toilet,
      }),
      "sensor.doors": automation("doors", "No schedule now", { ...DOORS, ...change.doors }),
      ...extra,
    },
  };
}
const rowsOf = (model) => model.sections.flatMap((s) => s.rows);
const rowById = (model, id) => rowsOf(model).find((r) => r.id === id);
const light = (hass, entityId, name = "Light") => mod.sheetModel(hass, { kind: "light", entityId, name, household }, { now: NOW });
const commands = (model) => rowsOf(model).flatMap((r) => [r.set ? r.set(r.type === "switch" ? true : r.type === "time" ? "21:30" : r.value || r.options?.at(-1)?.[0] || 0) : null, r.call || null]).filter(Boolean);
const service = (name, data) => ({ domain: "tapo_smart_controller", service: `household_${name}`, data });

test("a light's mode says whether it follows its schedule, is counting down, or was changed by hand", () => {
  const hass = home();
  const mode = (id, h = hass) => mod.lightMode(h, household, id, NOW);
  assert.deepEqual(mode("light.lamp_a"), { kind: "auto", text: "Scheduled" });
  assert.deepEqual(mode("switch.drive"), { kind: "auto", text: "Auto" }); // it follows activity
  assert.deepEqual(mode("switch.drive", home({}, { outside: { suspended: true, lights: [lamp("switch.drive")] } })), { kind: "paused", text: "Paused" });
  assert.deepEqual(mode("light.lamp_b"), { kind: "manual", text: "Manual to Thu 05:30" });
  assert.deepEqual(mode("switch.porch"), { kind: "timed", text: "Off in 2m" });
  assert.deepEqual(mode("switch.toilet"), { kind: "manual", text: "By hand" });
  const held = (override) => home({}, { outside: { lights: [lamp("switch.porch", { off_at: at(95), override: { on: true, source: "dashboard", until: null, waiting_for_room: false, ...override } })] } });
  assert.equal(mode("switch.porch", held({ hold: "duration", until: at(8 * 60) })).text, "Manual 8m");
  assert.equal(mode("switch.porch", held({ hold: "until", until: "2026-12-02T10:30:00Z" })).text, "Manual to 21:30");
  assert.equal(mode("switch.porch", held({ hold: "manual" })).text, "Held by hand");
  // paused schedules, but between them the light follows movement: it still does, and still counts down
  const follows = (extra) => home({ "switch.toilet": st("on") }, { toilet: { suspended: true, lights: [lamp("switch.toilet", extra)] } });
  assert.equal(mode("switch.toilet", follows({ off_at: at(40) })).text, "Off in 40s");
  assert.equal(mode("switch.toilet", follows({})).text, "Auto");
  assert.equal(mode("switch.porch", home({}, { outside: { lights: [lamp("switch.porch", { problem: "It does not respond." })] } })).text, "Not responding");
  assert.equal(mode("switch.porch", home({}, { outside: { enabled: false, lights: [lamp("switch.porch")] } })), null);
  assert.equal(mode("switch.porch", home({}, { outside: { blocked: "The package is still installed.", lights: [lamp("switch.porch")] } })), null);
  hass.states["light.lamp_a"] = st("unavailable");
  assert.equal(mode("light.lamp_a"), null); // unavailable is never "off, by hand"
  assert.equal(mod.lightMode(hass, null, "light.lamp_b", NOW), null);
});

test("times are shown in household time, with the day when it is not today", () => {
  assert.equal(mod.whenAt("2026-12-02T10:30:00Z", NOW), "21:30");
  assert.equal(mod.whenAt("2026-12-02T18:30:00Z", NOW), "Thu 05:30");
  assert.equal(mod.whenAt("2026-12-24T01:00:00Z", NOW), "24 Dec 12:00");
  assert.equal(mod.whenAt(null, NOW), null);
  assert.equal(mod.secondsUntil(at(480), NOW), 480);
  assert.equal(mod.secondsUntil(at(-1), NOW), null);
  assert.deepEqual([mod.countdownText(9), mod.countdownText(95), mod.countdownText(3700)], ["9s", "1m 35s", "1h 01m"]);
});

test("a chosen clock time is its next occurrence, also across a daylight saving change", () => {
  assert.equal(new Date(mod.nextClock("21:30", NOW)).toISOString(), "2026-12-02T10:30:00.000Z");
  assert.equal(new Date(mod.nextClock("06:00", NOW)).toISOString(), "2026-12-02T19:00:00.000Z");
  const before = Date.parse("2026-10-03T12:00:00Z"); // 22:00, the night the clocks go forward
  assert.equal(new Date(mod.nextClock("06:00", before)).toISOString(), "2026-10-03T19:00:00.000Z");
  assert.equal(new Date(mod.nextClock("02:30", before)).toISOString(), "2026-10-04T15:30:00.000Z"); // skipped that night
});

test("schedules are described in plain words", () => {
  const line = (...args) => mod.scheduleLine(schedule("x", "X", ...args));
  assert.equal(line("on", sun("sunset", -45), sun("sunrise")), "On · 45 min before sunset to sunrise · every day");
  assert.equal(line("activity", time("21:00"), sun("sunrise", 20), { days: [4, 0, 1, 2, 3] }), "On with movement or a door · 21:00 to 20 min after sunrise · weekdays");
  assert.equal(line("off", time("09:00"), time("10:00"), { days: [6, 0] }), "Off · 09:00 to 10:00 · Mon, Sun");
});

test("a lamp's popup shows its shared schedules and what a change by hand does", () => {
  const model = light(home(), "light.lamp_a");
  const schedules = model.sections.find((s) => s.title === "Schedules");
  assert.equal(rowById(model, "active").value, "Evening, until Thu 05:30");
  assert.equal(rowById(model, "schedule-s1").mark, "Now");
  assert.ok(schedules.rows.some((r) => r.id === "add"));
  assert.match(model.sections.find((s) => s.title === "Automatic").note, /shared by Lamp A, Lamp B.*for one light only/);
  assert.equal(rowById(model, "why").value, "Scheduled on.");
  assert.ok(rowById(model, "brightness"));
  assert.equal(rowById(model, "delay"), undefined); // lamps have no sensors
  assert.ok(!rowById(model, "hold").options.some(([v]) => v === "next_event"));
  assert.deepEqual(rowById(model, "power").set(false), service("light", { entity_id: ["light.lamp_a"], on: false }));
  assert.deepEqual(rowById(model, "hold").set("duration:120"), service("light", { entity_id: ["light.lamp_a"], on: true, hold: "duration", minutes: 120 }));
  assert.deepEqual(rowById(model, "hold").set("manual"), service("light", { entity_id: ["light.lamp_a"], on: true, hold: "manual" }));
  assert.deepEqual(rowById(model, "pause").options[0], ["", "Not paused"]);
  assert.deepEqual(rowById(model, "pause").set("1440"), service("suspend", { automation: "lamps", minutes: 1440 }));
  assert.deepEqual(rowById(model, "pause").set("forever"), service("suspend", { automation: "lamps" }));
  assert.deepEqual(rowById(model, "pause").set(""), service("suspend", { automation: "lamps", resume: true }));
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

test("outside lights: countdown, delay, defaults for changes by hand, and what happens between schedules", () => {
  const model = light(home(), "switch.porch", "Porch");
  assert.equal(rowById(model, "off-in").value, "1m 35s");
  assert.equal(rowById(model, "resume"), undefined);
  const change = (data) => service("settings", { automation: "outside", ...data });
  assert.deepEqual(rowById(model, "delay").set(5), change({ delay_minutes: 5 }));
  assert.deepEqual(rowById(model, "enabled").set(false), change({ enabled: false }));
  assert.deepEqual(rowById(model, "base").set("off"), change({ base: "off" }));
  assert.equal(rowById(model, "rule_on").value, "duration:30");
  assert.deepEqual(rowById(model, "rule_on").set("next_change"), change({ rule_on: { hold: "next_change" } }));
  assert.deepEqual(rowById(model, "rule_off").set("duration:60"), change({ rule_off: { hold: "duration", minutes: 60 } }));
  // a length set elsewhere is still shown for what it is
  const odd = light(home({}, { outside: { lights: [lamp("switch.porch")], rule_on: { hold: "duration", minutes: 45 } } }), "switch.porch");
  assert.deepEqual([rowById(odd, "rule_on").value, rowById(odd, "rule_on").options.find(([v]) => v === "duration:45")[1]], ["duration:45", "For 45 minutes"]);
});

test("a change by hand says how it ends and can be ended", () => {
  const model = light(home(), "light.lamp_b");
  assert.deepEqual([rowById(model, "held").label, rowById(model, "held").value], ["Switched off by hand", "Until Thu 05:30"]);
  assert.deepEqual(rowById(model, "resume").call, service("resume", { entity_id: ["light.lamp_b"] }));
  assert.match(rowById(light(home(), "switch.toilet"), "held").value, /comes back to the empty room/);
  const left = light(home({}, { toilet: { lights: [lamp("switch.toilet", { override: { on: false, hold: "next_event", until: null, waiting_for_room: false } })] } }), "switch.toilet");
  assert.equal(rowById(left, "held").value, "Until the next visit");
  const both = light(home({}, { outside: { lights: [lamp("switch.porch", { off_at: at(95), override: { on: true, hold: "until", until: "2026-12-02T10:30:00Z" } })] } }), "switch.porch");
  assert.equal(rowById(both, "until").value, "21:30");
  assert.equal(rowById(both, "off-in"), undefined); // held: the countdown does not apply
  const off = light(home({ "switch.porch": st("off") }), "switch.porch");
  assert.equal(rowById(off, "off-in"), undefined);
  const disabled = light(home({}, { outside: { enabled: false, lights: [lamp("switch.porch")] } }), "switch.porch");
  assert.deepEqual([rowById(disabled, "why").value, rowById(disabled, "hold")], ["Switched off", undefined]);
});

test("paused schedules, a missing sunrise and a light that does not answer are said", () => {
  const model = light(home({}, { lamps: { suspended: true, suspended_until: "2026-12-03T09:00:00Z", waiting_for_sun: ["s1"], lights: [lamp("light.lamp_a", { problem: "It does not respond." })] } }), "light.lamp_a");
  assert.deepEqual([rowById(model, "active").value, rowById(model, "active").tone], ["Schedules are paused", "warn"]);
  assert.deepEqual([rowById(model, "pause").value, rowById(model, "pause").options[1][1]], ["timed", "Until Thu 20:00"]);
  assert.match(rowById(model, "sun").value, /not known/);
  assert.equal(rowById(model, "problem").value, "It does not respond.");
});

test("an old controller or a leftover package is said, not guessed", () => {
  const bare = { states: { "light.lamp_a": home().states["light.lamp_a"] } };
  const model = light(bare, "light.lamp_a");
  assert.match(model.sections.at(-1).note, /Tapo Smart Controller 0\.6\.0/);
  assert.deepEqual(rowsOf(model).map((r) => r.id), ["power", "brightness"]);
  assert.deepEqual(rowById(model, "power").set(false), { domain: "light", service: "turn_off", data: { entity_id: "light.lamp_a" } });
  const blocked = light(home({}, { lamps: { blocked: "Remove the household package first.", lights: [lamp("light.lamp_a")] } }), "light.lamp_a");
  assert.equal(blocked.sections.at(-1).note, "Remove the household package first.");
  assert.equal(rowById(blocked, "power").set(false).domain, "light"); // the light itself still works
  const gone = light(home({ "light.lamp_a": st("unavailable") }), "light.lamp_a");
  assert.equal(rowById(gone, "power").disabled, true);
  assert.equal(gone.status.text, "Unavailable");
});

const doors = { garage_position: "sensor.garage_position", garage_status: "sensor.garage_status", front_open: "binary_sensor.front_open" };
const doorPopup = (hass, door = null) => mod.sheetModel(hass, { kind: "door", door, doors, household }, { now: NOW });

test("the door popup offers alert settings only: nothing can open, close or lock a door", () => {
  const hass = home({ "sensor.garage_position": st("Closed"), "binary_sensor.front_open": st("on") });
  const model = doorPopup(hass, "front");
  assert.equal(model.status.text, "Open");
  const all = commands(model);
  assert.ok(all.length > 5);
  for (const c of all) assert.ok(c.domain === "tapo_smart_controller" && /^household_(settings|suspend|watch_doors)$/.test(c.service) && !JSON.stringify(c.data).includes("entity_id"), JSON.stringify(c));
  const to = rowById(model, "phone");
  assert.deepEqual(to.options.map((o) => o[1]), ["Home Assistant notification", "Phone: example phone"]);
  assert.deepEqual(to.set("notify.mobile_app_example_phone"), service("settings", { automation: "doors", phone: "notify.mobile_app_example_phone" }));
  const unset = doorPopup(home({}, { doors: { phone: "" } }));
  assert.deepEqual([rowById(unset, "phone").options[0], rowById(unset, "phone").value], [["", "Not set"], ""]);
  assert.match(rowById(unset, "target").value, /only inside Home Assistant/);
  // from Lights & Doors the settings belong to both doors, and each is named
  const both = doorPopup(hass);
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

test("bathroom popups show the controller's view of the room and offer what the tile offers", () => {
  const status = (moisture, extra = {}) => st("shower_active", { moisture, ...extra });
  const fan = mod.sheetModel(bath({ "sensor.fan_status": status("elevated") }), { kind: "fan", bathroom }, { now: NOW });
  assert.equal(rowById(fan, "action").label, "Stop fan");
  assert.deepEqual([rowById(fan, "moisture").value, rowById(fan, "moisture").tone], ["Above background", "warn"]);
  assert.equal(rowById(mod.sheetModel(bath(), { kind: "fan", bathroom }, { now: NOW }), "moisture").value, "No current reading");
  assert.equal(rowById(fan, "mode").value, "Automatic");
  assert.deepEqual(rowById(fan, "number.fan_minutes").set(25), { domain: "number", service: "set_value", data: { entity_id: "number.fan_minutes", value: 25 } });
  const towel = mod.sheetModel(bath(), { kind: "towel", bathroom }, { now: NOW });
  assert.equal(rowById(towel, "action").label, "Dry towels · 4 h");
  const queued = mod.sheetModel(bath({ "sensor.towel_status": st("waiting_off_peak"), "sensor.towel_left": st("3h 10m", { remaining_seconds: 11400, waiting_for_off_peak: true }) }), { kind: "towel", bathroom }, { now: NOW });
  assert.equal(rowById(queued, "action").label, "Cancel queued drying");
  assert.match(rowById(queued, "left").value, /waits for off-peak/);
  assert.equal(rowsOf(queued).filter((r) => r.type === "button").length, 1); // one cancel, not two
  const gone = mod.sheetModel(bath({ "binary_sensor.fan": st("unavailable") }), { kind: "fan", bathroom }, { now: NOW });
  assert.equal(rowById(gone, "action").label, "Fan unavailable");
  assert.equal(rowById(gone, "summary").value, "Unavailable");
});

test("tank, mode, target, element and tariff are shown as published, in household time", () => {
  const status = { tariff: "sensor.t", price: "sensor.p", next_change: "sensor.n", tank: "sensor.k", age: "sensor.a", mode: "sensor.m", control: "sensor.c", fault: "sensor.x", override: "sensor.o", boost: "sensor.b", target: "sensor.g", heater_mode: "sensor.h", element: "sensor.e", tank_path: "hot-water", tariff_path: "energy" };
  const states = { "sensor.t": st("off_peak"), "sensor.p": st("0.1702"), "sensor.n": st("2026-12-02T20:00:00+00:00"), "sensor.k": st("56.4"), "sensor.a": st("7"), "sensor.m": st("automatic"), "sensor.c": st("normal_storage_62"), "sensor.x": st("none"), "sensor.b": st("Waiting"), "sensor.g": st("62"), "sensor.h": st("Manual"), "sensor.e": st("off") };
  const facts = () => mod.statusFacts({ states }, status, NOW);
  // the target is what was asked for; whether the element heats is a separate, measured fact
  assert.deepEqual(facts().map((f) => [f.text, f.path]), [["56° · Daytime plan · target 62° · not heating", "hot-water"], ["Off-peak 17c to Thu 07:00", "energy"]]);
  states["sensor.e"] = st("on");
  states["sensor.m"] = st("guest");
  assert.equal(facts()[0].text, "56° · Manual override · target 62° · heating");
  states["sensor.e"] = st("unavailable"); // no meter reading: nothing is claimed about the element
  states["sensor.h"] = st("off");
  states["sensor.m"] = st("disabled");
  assert.equal(facts()[0].text, "56° · Automatic off");
  states["sensor.a"] = st("80");
  assert.deepEqual([facts()[0].text.slice(0, 14), facts()[0].tone], ["56° 80 min ago", "warn"]);
  states["sensor.a"] = st("300");
  assert.match(facts()[0].text, /^56° 5 h ago/);
  states["sensor.k"] = st("unknown");
  assert.match(facts()[0].text, /^No tank reading/);
  states["sensor.t"] = st("peak");
  states["sensor.p"] = st("0.361878");
  states["sensor.n"] = st("2026-12-02T10:00:00+00:00");
  assert.deepEqual([facts()[1].text, facts()[1].tone], ["Peak 36.2c to 21:00", "warn"]);
  states["sensor.n"] = st("2026-12-01T10:00:00+00:00"); // a change already past is not presented as the next one
  assert.equal(facts()[1].text, "Peak 36.2c");
  states["sensor.t"] = st("unavailable");
  assert.equal(facts()[1].text, "Tariff unknown");
  assert.deepEqual(mod.statusFacts({ states: {} }, status, NOW), []);
});

test("the headings summarise schedules, changes by hand and the door alert's hours", () => {
  const hass = home();
  assert.equal(mod.lightsHint(hass, household, [{ mode: "manual" }, { mode: "auto" }], NOW), "1 by hand · Lamps until Thu 05:30 · Outside until Thu 05:30");
  assert.equal(mod.doorsHint(hass, household, NOW), "Door alerts from 21:00");
  assert.equal(mod.doorsHint(home({}, { doors: { enabled: false } }), household, NOW), "Door alerts off");
  assert.equal(mod.doorsHint(home({}, { doors: { suspended: true } }), household, NOW), "Door alerts paused");
  assert.equal(mod.doorsHint(home({}, { doors: { watch_until: at(3600) } }), household, NOW), "Door alerts until 20:15");
  assert.equal(mod.doorsHint({ states: {} }, household, NOW), "monitoring only");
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
  assert.match(sheet, /if \(command\?\.domain\) await send\(command, row\.id\)/); // forms answer with a command, sent the same way
});

test("each door has its own delay, and 24-hour monitoring starts, counts down and is cancelled", () => {
  const model = doorPopup(home());
  const front = rowById(model, "delay-front_door");
  assert.deepEqual([front.describe(front.value), rowById(model, "delay-garage_door").describe(0)], ["5 min", "At once"]);
  assert.deepEqual(front.set(6), service("settings", { automation: "doors", delays: { front_door: 6 } }));
  assert.deepEqual([rowById(model, "watch").on, rowById(model, "watch").set(true)], [false, service("watch_doors", { on: true })]);
  assert.deepEqual([rowById(model, "rings").on, rowById(model, "rings").set(false)], [true, service("settings", { automation: "doors", watch_rings: false })]);
  const running = rowById(doorPopup(home({}, { doors: { watch_until: at(3 * 3600 + 600) } })), "watch");
  assert.deepEqual([running.on, running.hint, running.set(false).data], [true, "Ends in 3h 10m", { on: false }]);
});

test("the door popup says what became of an alert, and warns about a phone that does not exist", () => {
  const alert = (result) => ({ doors: { doors: [DOORS.doors[0], { ...DOORS.doors[1], alert: { covers: at(0), sends: 3, last_sent: at(0), result } }], phone: "notify.mobile_app_example_phone" } });
  const model = doorPopup(home({}, alert("unconfirmed")));
  assert.equal(rowById(model, "sent-front_door"), undefined); // no alert, nothing to say
  assert.deepEqual([rowById(model, "sent-garage_door").value, rowById(model, "sent-garage_door").tone], ["Sent, but the phone has not confirmed it", "warn"]);
  assert.equal(rowById(doorPopup(home({}, alert("confirmed"))), "sent-garage_door").value, "Received by the phone");
  assert.equal(mod.doorAlertText("something new"), null);
  assert.equal(rowById(model, "target"), undefined);
  const gone = doorPopup(home({}, { doors: { phone: "notify.mobile_app_gone" } }));
  assert.match(rowById(gone, "target").value, /no such phone/);
  assert.equal(rowById(gone, "phone").value, "notify.mobile_app_gone"); // still shown for what it is
});

test("these fixtures have exactly the attributes the controller publishes", async () => {
  const fs = await import("node:fs");
  const names = JSON.parse(fs.readFileSync(new URL("../../homeowner/tapo_entity_contract.json", import.meta.url), "utf8")).household_attributes;
  const states = home().states;
  for (const key of ["lamps", "outside", "toilet"]) {
    const have = Object.keys(states[`sensor.${key}`].attributes);
    for (const name of [...names.every, ...names.lights]) assert.ok(have.includes(name), `${key}: ${name}`);
    for (const l of states[`sensor.${key}`].attributes.lights) assert.deepEqual(Object.keys(l).sort(), [...names.light].sort());
  }
  const have = Object.keys(states["sensor.doors"].attributes);
  for (const name of [...names.every, ...names.doors]) assert.ok(have.includes(name), `doors: ${name}`);
  for (const d of states["sensor.doors"].attributes.doors) assert.deepEqual(Object.keys(d).sort(), [...names.door].sort());
});

test("where a higher schedule takes over, a change by hand ends there", () => {
  const overlap = { active_until: "2026-12-02T12:00:00Z", next_change: { at: "2026-12-02T09:00:00Z", schedule: "s2" } }; // until 23:00, but dinner starts at 20:00
  const hass = home({}, { lamps: { ...overlap, lights: [lamp("light.lamp_b", { override: { on: false, hold: "next_change", until: null, source: "switch", waiting_for_room: false } })] } });
  assert.equal(mod.lightMode(hass, household, "light.lamp_b", NOW).text, "Manual to 20:00");
  assert.equal(rowById(light(hass, "light.lamp_b"), "held").value, "Until 20:00");
  assert.equal(rowById(light(hass, "light.lamp_b"), "active").value, "Evening, until 20:00");
  assert.match(mod.lightsHint(hass, household, [], NOW), /Lamps until 20:00/);
});

test("any schedule name works, and watching doors counts even with the schedules off", () => {
  for (const name of ["None", "Unknown", "unavailable"]) {
    const hass = home();
    hass.states["sensor.lamps"].state = name;
    assert.equal(mod.lightMode(hass, household, "light.lamp_a", NOW).text, "Scheduled", name);
  }
  assert.equal(mod.doorsHint(home({}, { doors: { enabled: false, watch_until: at(3600) } }), household, NOW), "Door alerts until 20:15");
});

test("lists and times carry the direction they were drawn for, and the pause list can end a pause", () => {
  const on = light(home(), "switch.porch");
  assert.deepEqual([rowById(on, "hold").guard, rowById(on, "until").guard, rowById(on, "hold").placeholder], [true, true, true]);
  assert.match(mod.sheetHtml(on), /data-do="select" data-guard="true"/);
  assert.match(mod.sheetHtml(on), /data-do="settime"/);
  const paused = light(home({}, { lamps: { suspended: true, suspended_until: "2026-12-03T09:00:00Z", lights: [lamp("light.lamp_a")] } }), "light.lamp_a");
  assert.equal(rowById(paused, "pause").placeholder, undefined);
  assert.equal(rowById(paused, "pause").set("timed"), null); // already so
});

test("a tank reading without a known age is not shown as current", () => {
  const states = { "sensor.k": st("56.4"), "sensor.a": st("unavailable") };
  const [fact] = mod.statusFacts({ states }, { tank: "sensor.k", age: "sensor.a" }, NOW);
  assert.deepEqual([fact.text, fact.tone], ["56° (age unknown)", "warn"]);
});

test("the hot water mode is the controller's own state, in words", () => {
  const status = { control: "sensor.c", mode: "sensor.m", fault: "sensor.x", override: "sensor.o", boost: "sensor.b", tariff: "sensor.t" };
  const mode = (control, more = {}, now = NOW) => mod.hotWaterMode({ states: { "sensor.c": st(control), "sensor.m": st("automatic"), "sensor.x": st("none"), "sensor.b": st("Waiting"), "sensor.t": st("off_peak"), ...more } }, status, now);
  const NIGHT = Date.parse("2026-12-02T14:00:00Z"); // 01:00 in Hobart
  assert.equal(mode("baseline_45", {}, NIGHT).text, "Overnight plan");
  assert.equal(mode("baseline_45").text, "Baseline"); // a weekend afternoon can also hold the baseline
  assert.equal(mode("normal_storage_62").text, "Daytime plan");
  assert.equal(mode("normal_storage_62", { "sensor.b": st("ACTIVE") }).text, "Solar boost");
  assert.equal(mode("storage_70").text, "Storage 70°"); // solar only when the controller says so
  assert.equal(mode("normal_storage_62", {}, NIGHT).text, "Storage plan");
  assert.equal(mode("owner_override", { "sensor.m": st("holiday") }).text, "On hold"); // nothing is controlled, holiday or not
  assert.equal(mode("parked", { "sensor.t": st("peak") }).text, "Peak standby");
  assert.equal(mode("parked").text, "Standby");
  assert.equal(mode("confirming").text, "Changing");
  const override = (source) => ({ "sensor.m": st("guest"), "sensor.o": st("active", { active: { source } }) });
  assert.equal(mode("normal_storage_62", override("immediate")).text, "Manual override");
  assert.equal(mode("normal_storage_62", override("scheduled")).text, "Scheduled override");
  assert.equal(mode("parked", { "sensor.m": st("holiday") }).text, "Holiday");
  assert.deepEqual(mode("protective_pause"), { text: "Protective pause", tone: "warn" });
  assert.deepEqual(mode("disabled", { "sensor.m": st("disabled") }), { text: "Automatic off", tone: "warn" });
  assert.deepEqual(mode("owner_override"), { text: "On hold", tone: "warn" });
  for (const fault of [mode("fault_locked"), mode("parked", { "sensor.x": st("publish_failed") })]) assert.deepEqual(fault, { text: "Fault", tone: "bad" });
  assert.deepEqual(mode("unavailable"), { text: "Mode unknown", tone: "warn" }); // never guessed
  assert.equal(mod.hotWaterMode({ states: {} }, {}), null);
});

test("switching off or pausing door alerts says what is lost; switching them on asks nothing", () => {
  const model = doorPopup(home());
  const off = rowById(model, "enabled").set(false);
  assert.match(off.confirm, /Nobody will be told.*no phone message and no hub alarm/);
  assert.deepEqual([off.confirm_title, off.confirm_label, off.cancel_label], ["Turn door alerts off?", "Turn alerts off", "Keep the alerts"]);
  assert.deepEqual(off.data, { automation: "doors", enabled: false });
  assert.equal(rowById(model, "enabled").set(true).confirm, undefined);
  const pause = rowById(model, "pause").set("1440");
  assert.match(pause.confirm, /until the pause ends/);
  assert.deepEqual(pause.data, { automation: "doors", minutes: 1440 });
  assert.equal(rowById(model, "pause").set("").confirm, undefined);
  assert.match(rowById(doorPopup(home({}, { doors: { watch_until: at(3600) } })), "enabled").set(false).confirm, /24-hour monitoring goes on/);
  assert.equal(rowById(light(home(), "light.lamp_a"), "enabled").set(false).confirm, undefined); // a lamp protects nothing
});

test("a schedule's own off-delay is part of its description", () => {
  assert.match(mod.scheduleLine(schedule("x", "X", "motion", time("21:00"), time("06:00"), { delay_minutes: 5 })), /^On with movement, off after 5 min · /);
});

test("when a change by hand ends is said the same way everywhere", () => {
  const view = mod.householdView(home(), household, "outside");
  const until = (held) => mod.heldUntil(view, { waiting_for_room: false, until: null, ...held }, NOW);
  assert.equal(until({ hold: "duration", until: at(1800) }), "until 19:45");
  assert.equal(until({ hold: "next_event" }), "until the next movement or door");
  assert.equal(until({ hold: "next_event", waiting_for_room: true }), "until someone comes back to the empty room");
  assert.equal(until({ hold: "next_change" }), "until Thu 05:30");
  assert.equal(until({ hold: "manual" }), "until you resume it");
});

test("a period that begins on the other side of midnight says which day counts", () => {
  assert.match(mod.sunNote({ kind: "sunrise", offset: -360 }), /days are those of the sunrise.*evening before/);
  assert.match(mod.sunNote({ kind: "sunset", offset: 240 }), /days are those of the sunset.*after midnight/);
  for (const start of [{ kind: "sunrise", offset: -60 }, { kind: "sunset", offset: -30 }, { kind: "time" }]) assert.equal(mod.sunNote(start), "Sunrise and sunset move with the seasons.");
});
