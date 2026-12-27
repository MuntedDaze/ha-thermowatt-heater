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
  assert.equal(rows(view)["Requested target"], "62 °C");
  assert.equal(rows(view)["Confirmed heater target"], "45 °C");
  assert.equal(rows(view)["Element now"], "Not heating");
  assert.equal(rows(view)["Water now (bottom sensor)"], "50.0 °C · 12 min ago");
  assert.equal(view.active, null);
  assert.equal(view.available, true); // "none" is the idle state, not a missing sensor
  assert.equal(view.status, "none");
});

test("unknown readings stay unknown, never zero", () => {
  const view = mod.overrideView(
    hass(st("none"), { "sensor.temp": st("unavailable"), "sensor.target": st("unknown"), "sensor.element": st("unavailable") }),
    config, NOW);
  assert.equal(rows(view)["Water now (bottom sensor)"], "—");
  assert.equal(rows(view)["Confirmed heater target"], "—");
  assert.equal(rows(view)["Element now"], "—");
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
    mod.overrideRequest({ schedule: true, target: "70", permission: "free_window", date: "2027-01-31", start: "23:00", end: "02:00", reason: "  offer ", id: "a1" }, { now: NOW }),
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
  assert.equal(note({ applied: true }), "Confirmed: the heater is set to 70 °C.");
  assert.equal(note({ applied: false }), "Not yet confirmed by the heater.");
  assert.equal(note({ applied: null }), "Heater confirmation unknown.");
});

test("the controller's time zone wins over the card option", () => {
  const view = mod.overrideView(hass(st("active", { active: record(), time_zone: "Australia/Brisbane" })), config, NOW);
  assert.equal(view.active.window, "10:00 – 13:00");
});

test("an end date allows a full day and never silently shortens a window", () => {
  const base = { schedule: true, target: "70", permission: "free_window", date: "2027-10-03", start: "01:00" };
  const ctx = { now: Date.parse("2027-10-01T00:00:00Z") };
  // 3 October has 23 hours, so this clock time is exactly 23.5 h later and allowed; a 24.5 h window is not.
  assert.equal(mod.overrideRequest({ ...base, endDate: "2027-10-04", end: "01:30" }, ctx).data.end, "2027-10-04 01:30");
  assert.equal(mod.overrideRequest({ ...base, endDate: "2027-10-04", end: "01:00" }, ctx).data.end, "2027-10-04 01:00");
  assert.match(mod.overrideRequest({ ...base, endDate: "2027-10-04", end: "02:30" }, ctx).error, /at most 24 hours/);
  assert.match(mod.overrideRequest({ ...base, endDate: "2027-10-03", end: "01:00" }, ctx).error, /after the start/);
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

// --- times that have passed (0.20.0) -------------------------------------------------------------------------------
const HOBART = "Australia/Hobart";
const at = (hhmm) => Date.parse(`2027-01-15T${hhmm}:20+11:00`); // 20 seconds past the minute
const form = (patch = {}) => ({ schedule: true, target: "62", permission: "paid_grid", accept: true, date: "2027-01-15", endDate: "2027-01-15", start: "17:30", end: "18:00", ...patch });
const ctx = (now, extra = {}) => ({ now, timeZone: HOBART, ...extra });

test("a start inside the current minute is now, and its 30 minutes count from the chosen start", () => {
  assert.equal(mod.overrideRequest(form(), ctx(at("17:30"))).service, "schedule_override");
});

test("a passed start is never moved: it offers a start now that keeps the finish", () => {
  const now = at("17:35");
  const times = mod.overrideTimes(form(), ctx(now));
  assert.match(times.passed, /The start time has passed: it is now 17:35/);
  assert.equal(times.problem, null);
  assert.match(mod.overrideRequest(form(), ctx(now)).error, /Choose a later start, or press Activate now/);
  assert.deepEqual(mod.overrideRequest(form({ activate: true }), ctx(now)), {
    service: "start_override", data: { target_temperature: "62", permission: "paid_grid", end: "2027-01-15T07:00:00.000Z" },
  });
});

test("both times passed, too little time left and command spacing are each explained", () => {
  assert.match(mod.overrideTimes(form(), ctx(at("18:05"))).error, /Both times have passed: it is now 18:05/);
  assert.match(mod.overrideTimes(form(), ctx(at("17:45"))).problem, /Less than 20 minutes/);
  assert.match(mod.overrideRequest(form({ activate: true }), ctx(at("17:45"))).error, /Less than 20 minutes/);
  const spacing = ctx(at("17:33"), { nextCommandAt: at("17:45"), heaterTarget: 45 });
  assert.match(mod.overrideTimes(form(), spacing).problem, /next change is possible at 17:45/);
  // already at the target: nothing has to be sent, so the spacing does not matter
  assert.equal(mod.overrideTimes(form(), { ...spacing, heaterTarget: 62 }).problem, null);
  // a free window starts returning 2 minutes early
  assert.match(mod.overrideTimes(form({ permission: "free_window" }), ctx(at("17:39"))).problem, /Less than 20 minutes/);
  assert.equal(mod.overrideTimes(form(), ctx(at("17:39"))).problem, null);
});

test("length limits and impossible clock times are refused before anything is sent", () => {
  const now = at("12:00");
  assert.match(mod.overrideTimes(form({ end: "17:55" }), ctx(now)).error, /at least 30 minutes/);
  assert.match(mod.overrideTimes(form({ endDate: "2027-01-16" }), ctx(now)).error, /at most 24 hours/);
  assert.match(mod.overrideTimes(form({ date: "2027-04-15", endDate: "2027-04-15" }), ctx(now)).error, /60 days/);
  const march = ctx(Date.parse("2027-03-20T00:00:00Z"));
  assert.match(mod.overrideTimes(form({ date: "2027-04-04", endDate: "2027-04-04", start: "02:30", end: "05:00" }), march).error, /happens twice/);
  const september = ctx(Date.parse("2027-09-20T00:00:00Z"));
  assert.match(mod.overrideTimes(form({ date: "2027-10-03", endDate: "2027-10-03", start: "02:30", end: "05:00" }), september).error, /does not exist/);
  assert.equal(mod.zoneInstant("2027-07-15", "11:00", HOBART).at, Date.parse("2027-07-15T01:00:00Z"));
  assert.equal(mod.zoneInstant("2027-01-15", "11:00", HOBART).at, Date.parse("2027-01-15T00:00:00Z"));
});

test("a waiting override can be edited without moving its start", () => {
  const existing = { id: "a1", start: "2027-01-15T06:30:00+00:00" }; // 17:30
  const request = mod.overrideRequest(form({ id: "a1", end: "19:00" }), ctx(at("17:50"), { existing }));
  assert.deepEqual([request.service, request.data.start, request.data.end, request.data.override_id], ["schedule_override", existing.start, "2027-01-15 19:00", "a1"]);
  // moving it to another time that has passed is still refused
  assert.match(mod.overrideRequest(form({ id: "a1", start: "17:31", end: "19:00" }), ctx(at("17:50"), { existing })).error, /has passed/);
});

test("starting now names what it would end and needs a yes for exactly that", () => {
  const now = at("17:35");
  const ends = ["release_hold", "end_holiday"];
  const start = { target: "62", hours: "2", permission: "paid_grid", accept: true };
  assert.match(mod.overrideRequest(start, ctx(now, { ends })).error, /Tick the box to confirm/);
  assert.deepEqual(mod.overrideRequest({ ...start, confirmed: true }, ctx(now, { ends })).data.confirm, ends);
  assert.equal(mod.overrideRequest(start, ctx(now)).data.confirm, undefined);
  assert.match(mod.overrideRequest(form({ activate: true }), ctx(now, { ends })).error, /Tick the box to confirm/);
  // a schedule for later ends nothing, so it asks nothing
  assert.equal(mod.overrideRequest(form(), ctx(at("12:00"), { ends })).service, "schedule_override");
});

test("a waiting override is activated in its own place, with its own finish", () => {
  const item = { id: "a1", target: 70, permission: "free_window", end: "2027-01-15T08:00:00+00:00", reason: "offer" };
  const plan = mod.overrideActivation(item, ctx(at("17:35"), { ends: ["release_hold"], heaterTarget: 45 }));
  assert.match(plan.question, /Start 70 °C now and finish at 19:00, as planned\? Hold is on\. Starting now releases Hold/);
  assert.deepEqual(plan.data, { target_temperature: "70", permission: "free_window", end: "2027-01-15T08:00:00.000Z", override_id: "a1", reason: "offer", confirm: ["release_hold"] });
  assert.match(mod.overrideActivation(item, ctx(at("18:50"))).problem, /Less than 20 minutes/);
});

test("scheduled, due and waiting, active, heater target and element are separate facts", () => {
  const now = Date.parse("2027-01-15T01:00:00Z"); // 12:00
  const later = mod.overrideView(hass(st("scheduled", { scheduled: [record({ start: "2027-01-15T02:00:00+00:00" })] })), config, now).scheduled[0];
  assert.equal(later.due, false);
  const due = mod.overrideView(hass(st("scheduled", { scheduled: [record({ blocked: "owner_hold" })] })), config, now).scheduled[0];
  assert.deepEqual([due.due, due.blocked], [true, "Hold is on"]);
  const active = (patch, extra) => mod.overrideView(hass(st("active", { active: record(patch) }), extra), config, now).active;
  const done = active({}, { "sensor.target": st("70"), "sensor.element": st("on") });
  assert.deepEqual([done.note, done.element], ["Confirmed: the heater is set to 70 °C.", "Heating now."]);
  assert.equal(active({}, { "sensor.target": st("70") }).element, "Not heating now.");
  assert.equal(active({}, { "sensor.element": st("unavailable") }).element, "Unknown.");
  const waiting = (reason, until = null) => active({ applied: false, waiting: { reason, until } }).note;
  assert.match(waiting("command_spacing", "2027-01-15T01:09:00+00:00"), /next change is possible at 12:09/);
  assert.match(waiting("no_time_after_command_spacing"), /cannot be sent/);
  assert.match(waiting("too_little_time_left"), /will not be sent/);
  assert.match(waiting("confirming"), /Waiting for the heater to confirm 70/);
  assert.match(waiting("owner_hold"), /Not sent yet: hold is on/);
});

test("the card knows what a start now would change", () => {
  const view = mod.overrideView(hass(st("none", { start_would_end: ["release_hold", "something_new"], next_command_at: "2027-01-15T01:09:00+00:00" })), config, NOW);
  assert.deepEqual([view.ends, view.nextCommandAt, view.heaterTarget], [["release_hold"], Date.parse("2027-01-15T01:09:00Z"), 45]);
  assert.equal(mod.overrideView(hass(st("none"), { "sensor.heater_mode": st("Off") }), config, NOW).heaterTarget, 0);
  assert.equal(mod.overrideView(hass(st("none"), { "sensor.heater_mode": st("Eco") }), config, NOW).heaterTarget, null);
});

// --- holiday (0.20.0) ----------------------------------------------------------------------------------------------
const trip = (patch = {}) => ({ leaveNow: true, returnDate: "2027-01-20", returnTime: "18:00", ...patch });
const local = (text) => Date.parse(`${text}:00+11:00`);

test("a holiday says when heating stops and starts again before it is saved", () => {
  const now = at("12:00");
  const leaving = mod.holidayRequest(trip(), ctx(now));
  assert.deepEqual([leaving.service, leaving.data], ["set_holiday", { return: "2027-01-20 18:00" }]);
  assert.equal(leaving.resumes, local("2027-01-20T00:00"));
  const booked = mod.holidayRequest(trip({ leaveNow: false, leaveDate: "2027-01-16", leaveTime: "09:30", returnTime: "04:30" }), ctx(now));
  assert.deepEqual(booked.data, { return: "2027-01-20 04:30", departure: "2027-01-16 09:30" });
  assert.equal(booked.resumes, local("2027-01-19T23:30"));
});

test("impossible holidays are explained before anything is sent", () => {
  const now = at("12:00");
  const error = (patch, extra) => mod.holidayRequest(trip(patch), ctx(now, extra)).error;
  assert.match(error({ returnDate: "" }), /date and time you return/);
  assert.match(error({ leaveNow: false }), /date and time you leave/);
  assert.match(error({ returnDate: "2027-01-15", returnTime: "11:00" }), /return time has passed: it is now 12:00/);
  assert.match(error({ leaveNow: false, leaveDate: "2027-01-15", leaveTime: "11:00" }), /departure time has passed/);
  assert.match(error({ leaveNow: false, leaveDate: "2027-01-21", leaveTime: "11:00" }), /after the departure/);
  assert.match(error({ returnDate: "2027-04-20" }), /at most 60 days/);
  assert.match(error({ returnDate: "2027-01-15" }), /too short/);
  assert.match(error({}, { windows: [{ start: "2027-01-18T00:00:00Z", end: "2027-01-18T02:00:00Z" }] }), /override is set for part of that time/);
  assert.equal(error({}, { windows: [{ start: "2027-01-20T01:00:00Z", end: "2027-01-20T03:00:00Z" }] }), undefined);
});

test("a holiday that is on can be changed, and coming home today starts heating now", () => {
  const existing = { status: "active", start: "2027-01-10T00:07:41+00:00" }; // left 10 January 11:07
  const form = trip({ leaveNow: false, leaveDate: "2027-01-10", leaveTime: "11:07" });
  assert.equal(mod.holidayRequest(form, ctx(at("12:00"), { existing })).data.departure, existing.start);
  assert.equal(mod.holidayRequest({ ...form, returnDate: "2027-01-15" }, ctx(at("12:00"), { existing })).endsNow, true);
  assert.match(mod.holidayRequest(form, ctx(at("12:00"))).error, /departure time has passed/);
});

test("the card shows the holiday, whether the heater is really Off, and what keeps it on", () => {
  const holiday = (patch) => ({ status: "active", start: "2027-01-14T22:00:00+00:00", heating_resumes: "2027-01-19T13:00:00+00:00", return: "2027-01-20T07:00:00+00:00", waiting: null, ...patch });
  const view = (patch, mode) => mod.overrideView(hass(st("none", { holiday: holiday(patch) }), { "sensor.heater_mode": st(mode) }), config, NOW).holiday;
  const away = view({}, "Off");
  assert.deepEqual([away.leave, away.home, away.resumes, away.note], ["09:00", "Wed, 20 Jan 18:00", "Wed, 20 Jan 00:00", "Away. The heater is Off."]);
  assert.match(view({}, "Manual").note, /being switched off/);
  assert.match(view({}, "unavailable").note, /unknown/);
  const held = view({ waiting: "owner_hold" }, "Manual");
  assert.match(held.note, /left as it is: hold is on\. Press Resume/);
  assert.equal(held.warn, true);
  assert.match(view({ status: "scheduled" }, "Manual").note, /Normal heating carries on until you leave/);
  assert.equal(mod.overrideView(hass(st("none")), config, NOW).holiday, null);
});

// --- third review (0.20.0): M-1 to M-4 -----------------------------------------------------------------------------
test("M-2: a passed start with a finish more than 24 hours away is refused in the form", () => {
  const now = Date.parse("2027-01-15T18:00:20+11:00");
  const far = form({ start: "17:50", endDate: "2027-01-16", end: "19:00" }); // 24 h 59 min 40 s from now
  assert.match(mod.overrideTimes(far, ctx(now)).problem, /at most 24 hours/);
  assert.match(mod.overrideRequest({ ...far, activate: true }, ctx(now)).error, /at most 24 hours/);
  assert.equal(mod.overrideTimes({ ...far, end: "18:00" }, ctx(now)).problem, null);
  const item = { id: "a1", target: 62, permission: "paid_grid", end: "2027-01-16T08:00:00+00:00" };
  assert.match(mod.overrideActivation(item, ctx(now)).problem, /at most 24 hours/);
});

test("M-3: shortening a waiting override until it could never start is refused before saving", () => {
  const existing = { id: "a1", start: "2027-01-15T06:30:00+00:00", end: "2027-01-15T08:00:00+00:00" }; // 17:30 to 19:00
  const edit = (end, extra = {}) => mod.overrideRequest(form({ id: "a1", end }), ctx(Date.parse("2027-01-15T17:45:00+11:00"), { existing, ...extra }));
  assert.match(edit("18:01").error, /Less than 20 minutes are left/); // the review's sequence: 16 minutes
  assert.equal(edit("18:05").service, "schedule_override");
  assert.match(edit("18:15", { nextCommandAt: Date.parse("2027-01-15T17:58:00+11:00"), heaterTarget: 45 }).error, /next change is possible at 17:58/);
});

test("a new schedule that command spacing would defeat is explained, a later one is not", () => {
  const spacing = { nextCommandAt: Date.parse("2027-01-15T17:44:00+11:00"), heaterTarget: 45 };
  assert.match(mod.overrideTimes(form({ start: "17:31", end: "18:01" }), ctx(at("17:30"), spacing)).error, /too close to the finish/);
  assert.equal(mod.overrideTimes(form({ start: "17:45", end: "18:15" }), ctx(at("17:30"), spacing)).error, undefined);
});

test("M-4: times inside the hour that daylight saving repeats keep their exact instant when left alone", () => {
  const now = Date.parse("2027-04-05T00:00:00Z");
  for (const start of ["2027-04-03T15:30:00+00:00", "2027-04-03T16:30:00+00:00"]) { // 02:30 AEDT, then 02:30 AEST
    const existing = { status: "active", start, back: "2027-04-10T07:00:00+00:00" };
    const stay = { leaveNow: false, leaveDate: "2027-04-04", leaveTime: "02:30", returnDate: "2027-04-12", returnTime: "17:00" };
    const request = mod.holidayRequest(stay, ctx(now, { existing }));
    assert.equal(request.error, undefined);
    assert.equal(request.departure, Date.parse(start));
    assert.deepEqual(request.data, { return: "2027-04-12 17:00", departure: start });
    // typed anew, the same clock time is ambiguous and still refused
    assert.match(mod.holidayRequest(stay, ctx(Date.parse("2027-04-01T00:00:00Z"))).error, /happens twice/);
  }
  const booked = { id: "a1", start: "2027-04-03T16:30:00+00:00", end: "2027-04-03T19:00:00+00:00" };
  const edited = mod.overrideRequest(form({ id: "a1", date: "2027-04-04", endDate: "2027-04-04", start: "02:30", end: "06:00" }), ctx(Date.parse("2027-04-01T00:00:00Z"), { existing: booked }));
  assert.deepEqual([edited.data.start, edited.data.end], [booked.start, "2027-04-04 06:00"]);
});

test("M-1: what starting now would end is named exactly, so a confirmation belongs to it", () => {
  const view = (patch) => mod.overrideView(hass(st("active", { start_would_end: ["replace_active", "end_holiday"], active: record(patch), holiday: { status: "active", start: "2027-01-14T00:00:00Z", heating_resumes: "2027-01-19T13:00:00Z", return: "2027-01-20T07:00:00Z", waiting: null } })), config, NOW).endsText;
  assert.match(view({})[0], /Another override \(70 °C until 14:00\) is running/);
  assert.match(view({})[1], /Holiday is on until Wed, 20 Jan 18:00/);
  assert.notEqual(view({})[0], view({ target_c: 62 })[0]);
  assert.notEqual(view({})[0], view({ end: "2027-01-15T04:00:00+00:00" })[0]);
});
