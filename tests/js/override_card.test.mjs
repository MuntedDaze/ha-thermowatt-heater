// The hot water override card: what it shows from the controller's entities and what it asks the actions for.
import test from "node:test";
import assert from "node:assert/strict";
import { mod } from "./support/fake_ha.mjs";

const st = (state, attributes = {}) => ({ state: String(state), attributes });
const NOW = Date.parse("2027-01-15T01:00:00Z"); // 12:00 Friday in Hobart (AEDT)
const entities = {
  override: "sensor.override", mode: "sensor.mode", temperature: "sensor.temp", status_age: "sensor.age",
  heater_mode: "sensor.heater_mode", target: "sensor.target", desired: "sensor.desired", element: "sensor.element",
};
const config = { entities };
const hass = (override, extra = {}) => ({
  states: {
    "sensor.override": override,
    "sensor.mode": st("automatic"),
    "sensor.temp": st("50.0"),
    "sensor.age": st("12"),
    "sensor.heater_mode": st("Manual"),
    "sensor.target": st("45"),
    "sensor.desired": st("45"),
    "sensor.element": st("off"),
    ...extra,
  },
});
const record = (patch = {}) => ({
  id: "a1", target_c: 70, permission: "free_window", start: "2027-01-15T00:00:00+00:00",
  end: "2027-01-15T03:00:00+00:00", returns_to_normal_at: "2027-01-15T02:58:00+00:00", reason: "free offer",
  applied: true, blocked: null, ...patch,
});
const rows = (view) => Object.fromEntries(view.rows);

test("controller mode, heater mode, requested and confirmed temperature are shown separately", () => {
  const view = mod.overrideView(hass(st("none"), { "sensor.desired": st("62") }), config, NOW);
  assert.equal(rows(view)["Controller"], "Automatic");
  assert.equal(rows(view)["Heater mode"], "Manual");
  assert.equal(rows(view)["Requested temperature"], "62 °C");
  assert.equal(rows(view)["Confirmed on heater"], "45 °C");
  assert.equal(rows(view)["Element"], "Off");
  assert.equal(rows(view)["Water (bottom sensor)"], "50.0 °C · 12 min ago");
  assert.equal(view.active, null);
  assert.equal(view.available, true); // "none" is the idle state, not a missing sensor
  assert.equal(view.status, "none");
});

test("unknown readings stay unknown, never zero", () => {
  const view = mod.overrideView(
    hass(st("none"), { "sensor.temp": st("unavailable"), "sensor.target": st("unknown"), "sensor.element": st("unavailable") }),
    config, NOW);
  assert.equal(rows(view)["Water (bottom sensor)"], "—");
  assert.equal(rows(view)["Confirmed on heater"], "—");
  assert.equal(rows(view)["Element"], "—");
});

test("an active free window shows Hobart times, time left and the missing device timer", () => {
  const view = mod.overrideView(hass(st("active", { active: record() })), config, NOW);
  assert.equal(view.active.title, "70 °C · Free electricity window");
  assert.equal(view.active.window, "11:00 – 14:00");
  assert.equal(view.active.returns, "13:58");
  assert.equal(view.active.remaining, "1 h 58 min");
  assert.ok(view.warnings.some((w) => w.includes("no timer") && w.includes("70 °C")));
  assert.ok(!view.warnings.some((w) => w.includes("peak rates")));
});

test("paid grid heating is stated, and a hot tank is explained rather than shown as heating", () => {
  const view = mod.overrideView(
    hass(st("active", { active: record({ permission: "paid_grid", target_c: 62, applied: false }) }), { "sensor.temp": st("58") }),
    config, NOW);
  assert.ok(view.warnings.some((w) => w.includes("peak rates")));
  assert.ok(view.warnings.some((w) => w.includes("below about 54 °C")));
  assert.equal(view.active.confirmed, false);
});

test("every active override says it may not end on time", () => {
  for (const permission of ["free_window", "paid_grid"]) {
    const view = mod.overrideView(hass(st("active", { active: record({ permission }) })), config, NOW);
    assert.ok(view.warnings.some((w) => w.includes("no timer") && w.includes("command fails")));
  }
});

test("scheduled, blocked, missed and pending restore are all visible", () => {
  const view = mod.overrideView(
    hass(st("scheduled", {
      scheduled: [record({ start: "2027-01-16T00:00:00+00:00", end: "2027-01-16T03:00:00+00:00", blocked: "owner_hold" })],
      recent: [{ ...record(), status: "missed", outcome: "home_assistant_was_not_running", ended_at: "2027-01-15T00:30:00+00:00" }],
      restore_pending: true,
    })),
    config, NOW);
  assert.match(view.scheduled[0].window, /Sat.*16 Jan.*11:00 – .*14:00/);
  assert.equal(view.scheduled[0].blocked, "Hold is on");
  assert.match(view.last, /^Missed: .*Home Assistant was not running\.$/);
  assert.ok(view.warnings.some((w) => w.includes("not yet been returned")));
});

test("an integration without the override sensor is reported as unavailable", () => {
  for (const sensor of [undefined, st("unavailable"), st("unknown")])
    assert.equal(mod.overrideView(hass(sensor), config, NOW).available, false);
});

test("requests: permission is explicit, paid grid needs acceptance, times are local", () => {
  assert.match(mod.overrideRequest({ target: "62", hours: "2" }).error, /may use/);
  assert.match(mod.overrideRequest({ target: "75", hours: "2", permission: "paid_grid" }).error, /62 or 70/);
  assert.match(mod.overrideRequest({ target: "62", hours: "2", permission: "solar_only" }).error, /may use/);
  assert.match(mod.overrideRequest({ target: "62", hours: "2", permission: "" }).error, /may use/);
  assert.match(mod.overrideRequest({ target: "62", hours: "2", permission: "paid_grid" }).error, /Tick the box/);
  assert.deepEqual(mod.overrideRequest({ target: "62", hours: "2", permission: "paid_grid", accept: true }), {
    service: "start_override", data: { target_temperature: "62", permission: "paid_grid", duration_hours: 2 },
  });
  assert.deepEqual(
    mod.overrideRequest({ schedule: true, target: "70", permission: "free_window", date: "2027-01-31", start: "23:00", end: "02:00", reason: "  offer ", id: "a1" }),
    { service: "schedule_override", data: { target_temperature: "70", permission: "free_window", reason: "offer", start: "2027-01-31 23:00", end: "2027-02-01 02:00", override_id: "a1" } });
  assert.match(mod.overrideRequest({ schedule: true, target: "62", permission: "free_window", date: "2027-01-31", start: "11:00", end: "11:00" }).error, /differ/);
  assert.match(mod.overrideRequest({ schedule: true, target: "62", permission: "free_window" }).error, /date/);
});

test("duration presets match the controller's", () => {
  assert.deepEqual(mod.OVERRIDE_HOURS, [1, 2, 3, 4, 6, 12, 24]);
  assert.deepEqual(Object.keys(mod.OVERRIDE_PERMISSIONS), ["free_window", "paid_grid"]);
});

test("a pending restore is never hidden by a new override, and names the temperature", () => {
  const view = mod.overrideView(
    hass(st("active", { active: record({ permission: "paid_grid", target_c: 62, applied: false }), restore_pending: true, restore_from_c: 70 })),
    config, NOW);
  assert.ok(view.warnings.some((w) => w.includes("may still be at 70 °C")));
  assert.equal(view.active.note, "Not yet confirmed by the heater.");
});

test("confirmation is only claimed when the controller saw it", () => {
  const note = (patch) => mod.overrideView(hass(st("active", { active: record(patch) }), { "sensor.target": st("70") }), config, NOW).active.note;
  assert.equal(note({ applied: true }), "");
  assert.equal(note({ applied: false }), "Not yet confirmed by the heater.");
  assert.equal(note({ applied: null }), "Heater confirmation unknown.");
});

test("the controller's time zone wins over the card option", () => {
  const view = mod.overrideView(hass(st("active", { active: record(), time_zone: "Australia/Brisbane" })), config, NOW);
  assert.equal(view.active.window, "10:00 – 13:00");
});

test("an end date allows a full day and never silently shortens a window", () => {
  const base = { schedule: true, target: "70", permission: "free_window", date: "2027-10-03", start: "01:00" };
  assert.equal(mod.overrideRequest({ ...base, endDate: "2027-10-04", end: "01:30" }).data.end, "2027-10-04 01:30");
  assert.equal(mod.overrideRequest({ ...base, endDate: "2027-10-04", end: "01:00" }).data.end, "2027-10-04 01:00");
  assert.match(mod.overrideRequest({ ...base, endDate: "2027-10-03", end: "01:00" }).error, /after the start/);
});

test("an active override says when the heater is in another mode", () => {
  const view = mod.overrideView(hass(st("active", { active: record() }), { "sensor.heater_mode": st("Off"), "sensor.target": st("70") }), config, NOW);
  assert.equal(view.active.note, "The heater is currently in Off mode.");
});

test("the form never pre-fills a time that daylight saving repeats", () => {
  // 01:30 AEDT on 4 April 2027: the next whole hour, 02:00, happens twice in Hobart
  const next = Date.parse("2027-04-03T15:00:00Z");
  assert.equal(mod.overrideDefault(next, "Australia/Hobart").time, "03:00");
});
