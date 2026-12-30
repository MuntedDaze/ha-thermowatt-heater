// The tablet Home page models, the lights diagnostics, solar-used-directly and the gap listing for the balance.
import test from "node:test";
import assert from "node:assert/strict";
import { HOUR, mod } from "./support/fake_ha.mjs";

const st = (state, attributes = {}) => ({ state, attributes });

// ----------------------------------------------------------------------------- bathroom card
const BATH = {
  name: "Main Bathroom", humidity: "sensor.h", temperature: "sensor.bt", shower: "binary_sensor.s", fan_running: "binary_sensor.f",
  towel_heating: "binary_sensor.w", towel_remaining: "sensor.r", fan_switch: "switch.m",
};
const bathStates = (over = {}) => ({
  "sensor.h": st("58.4"), "sensor.bt": st("22.44"), "binary_sensor.s": st("off"),
  "binary_sensor.f": st("on", { summary: "Running — automatic: shower detected" }),
  "binary_sensor.w": st("on", { summary: "On — drying after the shower" }),
  "sensor.r": st("2h 40m", { remaining_seconds: 9600, waiting_for_off_peak: false }),
  "switch.m": st("off", { configured_minutes: 20, remaining_seconds: null }), ...over,
});

test("a bathroom shows its numbers, the ACTUAL fan and towel-rail state and the drying time left", () => {
  const m = mod.bathroomModel({ states: bathStates() }, BATH);
  assert.equal(m.humidity, "58");
  assert.equal(m.temperature, "22.4");
  assert.equal(m.shower, false);
  assert.equal(m.fanText, "Running — automatic: shower detected");
  assert.equal(m.towelText, "On — drying after the shower");
  assert.equal(m.dryingLeft, "2 h 40 min left");
});

test("drying time left says when the rail is waiting for off-peak, and is absent when nothing is scheduled", () => {
  const waiting = mod.bathroomModel({ states: bathStates({ "sensor.r": st("3h", { remaining_seconds: 10800, waiting_for_off_peak: true }) }) }, BATH);
  assert.equal(waiting.dryingLeft, "3 h 0 min left · waiting for off-peak");
  const none = mod.bathroomModel({ states: bathStates({ "sensor.r": st("0m", { remaining_seconds: 0 }) }) }, BATH);
  assert.equal(none.dryingLeft, null);
});

test("unavailable bathroom readings are dashes and unknown, never zero", () => {
  const m = mod.bathroomModel({ states: bathStates({ "sensor.h": st("unavailable"), "binary_sensor.f": st("unknown"), "binary_sensor.s": st("unavailable") }) }, BATH);
  assert.equal(m.humidity, null);
  assert.equal(m.shower, null);
  assert.equal(m.fanText, "Status unknown");
});

test("the Home page needs a flow and a tile configuration", () => {
  const Page = globalThis.customElements.get("thermowatt-home-page");
  assert.ok(Page);
  assert.throws(() => new Page().setConfig({ flow: {} }), /flow and tiles/);
  assert.doesNotThrow(() => new Page().setConfig({ flow: {}, tiles: {} }));
});

// ----------------------------------------------------------------------------- solar used directly today
test("solar used directly shows only while the package says its daily meters are complete", () => {
  const today = { used: "sensor.used", status: "sensor.status" };
  const states = (status, used = st("9.8", { unit_of_measurement: "kWh" })) => ({ states: { "sensor.used": used, "sensor.status": st(status) } });
  assert.equal(mod.directUseKwh(states("ready"), today), 9.8);
  assert.equal(mod.directUseKwh(states("collecting_first_day"), today), null); // never implies a complete day
  assert.equal(mod.directUseKwh(states("inconsistent"), today), null);
  assert.equal(mod.directUseKwh(states("ready", st("unavailable")), today), null);
  assert.equal(mod.directUseKwh({ states: {} }, today), null);
  assert.equal(mod.directUseKwh(states("ready"), { solar: "x" }), null); // not configured
  assert.equal(mod.directUseKwh(states("ready"), { used: "sensor.used" }), null); // no status entity: no claim
});

// ----------------------------------------------------------------------------- lights: why a light is missing
const light = (name, state = "on", extra = {}) => st(state, { friendly_name: name, supported_color_modes: ["brightness"], ...extra });

test("every excluded light is listed with its reason, and the third light is explained", () => {
  const hass = {
    states: {
      "light.a": light("Dining room"), "light.b": light("Living room"),
      "light.hid": light("Hidden one"), "light.diag": light("Diag one"), "light.off": light("Gone", "unavailable"),
      "light.lab": light("Labelled"), "light.grp": light("All", "on", { entity_id: ["light.a", "light.b"] }),
      "switch.garden_lamp": st("off", { friendly_name: "Garden lamp" }), "switch.kettle": st("off", { friendly_name: "Kettle" }),
    },
    entities: { "light.hid": { hidden: true }, "light.diag": { entity_category: "diagnostic" }, "light.lab": { labels: ["hide_from_dashboard"] } },
  };
  const found = mod.discoverLights(hass, { discover: true, exclude_label: "hide_from_dashboard" });
  assert.deepEqual(found.lights.map((l) => l.name), ["Dining room", "Living room"]);
  const why = Object.fromEntries(found.excluded.map((r) => [r.entityId, r.reason]));
  assert.match(why["light.hid"], /Hidden/);
  assert.match(why["light.diag"], /diagnostic/);
  assert.match(why["light.off"], /Currently unavailable/);
  assert.match(why["light.lab"], /hide_from_dashboard/);
  assert.match(why["light.grp"], /group/);
  // a lamp on a smart plug is a SWITCH: listed as a hint, never shown automatically
  assert.deepEqual(found.candidates.map((c) => c.entityId), ["switch.garden_lamp"]);
});

test("a switch the owner labels show_as_light is shown (toggle only, no brightness); an unlabelled one never is", () => {
  const hass = {
    states: { "light.a": light("Dining room"), "switch.garden_lamp": st("off", { friendly_name: "Garden lamp" }), "switch.heater": st("on", { friendly_name: "Heater" }) },
    entities: { "switch.garden_lamp": { labels: ["show_as_light"] } },
  };
  const found = mod.discoverLights(hass, { discover: true });
  assert.deepEqual(found.lights.map((l) => [l.entityId, l.domain]), [["light.a", "light"], ["switch.garden_lamp", "switch"]]);
  assert.ok(!found.lights.some((l) => l.entityId === "switch.heater"));
  const none = mod.discoverLights(hass, { discover: true, show_as_light_label: "" });
  assert.deepEqual(none.lights.map((l) => l.entityId), ["light.a"]);
});

// ----------------------------------------------------------------------------- the November gap
const hoursOf = (from, count, kwh) => Array.from({ length: count }, (_, i) => ({ start: from + i * HOUR, end: from + (i + 1) * HOUR, kwh }));

test("missing hours are listed exactly, in runs, and nothing is filled in", () => {
  const from = Date.parse("2026-11-01T00:00:00Z");
  const buckets = [...hoursOf(from, 5, 1), ...hoursOf(from + 8 * HOUR, 4, 1)]; // hours 5, 6, 7 are missing
  const runs = mod.missingRuns(buckets, from, from + 12 * HOUR, from + 13 * HOUR);
  assert.deepEqual(runs, [{ start: from + 5 * HOUR, end: from + 8 * HOUR, hours: 3 }]);
  assert.equal(mod.missingRuns(hoursOf(from, 12, 1), from, from + 12 * HOUR, from + 13 * HOUR).length, 0);
});

test("a solar source that is silent every night is reported as an overnight gap, and the balance is still withheld", () => {
  // Hobart is UTC+11 in November: local 18:00-07:00 is 07:00-20:00 UTC. A source with rows only 20:00Z..07:00Z is silent overnight.
  const from = Date.parse("2026-11-01T00:00:00Z") - 11 * HOUR; // local midnight, 1 Nov
  const days = 3;
  const solar = [];
  for (let h = 0; h < days * 24; h += 1) {
    const local = h % 24;
    if (local >= 7 && local < 18) solar.push({ start: from + h * HOUR, end: from + (h + 1) * HOUR, kwh: 1 });
  }
  const full = hoursOf(from, days * 24, 0.5);
  const b = mod.energyBalance({
    sources: { solar: { buckets: solar }, import: { buckets: full }, export: { buckets: full } },
    devices: [],
    from: solar[0].start,
    to: from + days * 24 * HOUR,
    now: from + days * 24 * HOUR + 3600e3,
    battery: false,
    timeZone: "Australia/Hobart",
  });
  assert.equal(b.status, "withheld");
  assert.match(b.reason, /solar generation statistics are incomplete/);
  assert.equal(b.gaps.source, "solar generation");
  const g = mod.describeGaps(b.gaps.runs, "Australia/Hobart");
  assert.equal(g.overnight, true); // every missing hour is between 18:00 and 07:00 local
  assert.equal(g.total, b.gaps.runs.reduce((n, r) => n + r.hours, 0));
  assert.ok(g.lines.every((line) => /\(\d+ h\)$/.test(line) || /^and \d+ more$/.test(line)));
});

test("a gap in daylight is not called an overnight shutdown", () => {
  const from = Date.parse("2026-11-01T00:00:00Z") - 11 * HOUR;
  const buckets = [...hoursOf(from, 10, 1), ...hoursOf(from + 14 * HOUR, 8, 1)]; // local 10:00-13:00 missing
  const runs = mod.missingRuns(buckets, from, from + 22 * HOUR, from + 23 * HOUR);
  assert.equal(mod.describeGaps(runs, "Australia/Hobart").overnight, false);
});

test("C-1: power-flow card renders active source label from source_entity during inverter and HK1000 fallback", () => {
  const Flow = globalThis.customElements.get("thermowatt-power-flow-card");
  assert.ok(Flow);
  const el = new Flow();
  el.setConfig({
    solar_entity: "sensor.s",
    house_entity: "sensor.h",
    grid_entity: "sensor.g",
    grid_export_positive: false,
    source_entity: "sensor.src",
    name: "Energy now",
  });
  const baseStates = {
    "sensor.s": st("2000", { unit_of_measurement: "W" }),
    "sensor.h": st("1000", { unit_of_measurement: "W" }),
    "sensor.g": st("-1000", { unit_of_measurement: "W" }),
  };
  el.hass = { states: { ...baseStates, "sensor.src": st("inverter") } };
  assert.ok(el._root.innerHTML.includes("Energy now · Inverter"));
  el.hass = { states: { ...baseStates, "sensor.src": st("hk1000") } };
  assert.ok(el._root.innerHTML.includes("Energy now · HK1000"));
  el.hass = { states: { ...baseStates, "sensor.src": st("no_data") } };
  assert.ok(el._root.innerHTML.includes("Energy now · No source"));
});

test("H-7 & M-7: DeviceEnergyPage survives repeated setConfig and stretches stack on mobile", () => {
  const Page = globalThis.customElements.get("thermowatt-device-energy-page");
  assert.ok(Page);
  const el = new Page();
  const cfg = { rates: [{ effective_from: null, offpeak: 0.1419, peak: 0.1907 }], platforms: "auto" };
  el.setConfig(cfg);
  el._build();
  assert.ok(el.shadowRoot.innerHTML.includes(".stack{display:flex;align-items:stretch}"));
  el.setConfig(cfg);
  assert.doesNotThrow(() => el._build());
});

// ----------------------------------------------------------------------------- household lights: listed only, never cameras
const LISTED = { discover: false, lights: [{ entity: "light.a", name: "Dining room" }, { entity: "light.gone", name: "Bubble lamp" }, { entity: "switch.relay", name: "Porch" }] };
const houseHass = () => ({
  states: {
    "light.a": light("Dining"), "light.new": light("Something new"), "switch.relay": st("off"),
    "light.driveway_illuminator": light("Driveway illuminator"), "light.cam_a_ir": light("Camera A infrared"),
    "light.porch_cam": light("Porch cam light"), "light.garage_ir_light": light("Garage"), "light.yard": light("Yard"),
  },
  entities: {
    "light.porch_cam": { platform: "dahua" }, "light.yard": { device_id: "dev1" }, "camera.yard": { device_id: "dev1" },
  },
});

test("camera lights are recognised by integration, by device and by name", () => {
  const hass = houseHass();
  for (const id of ["light.driveway_illuminator", "light.cam_a_ir", "light.porch_cam", "light.garage_ir_light", "light.yard"]) {
    assert.equal(mod.isCameraEntity(hass, id), true, id);
  }
  for (const id of ["light.a", "light.new", "switch.relay"]) assert.equal(mod.isCameraEntity(hass, id), false, id);
  assert.equal(mod.isCameraEntity({ states: { "light.stair_light": light("Stair light") } }, "light.stair_light"), false);
});

test("only the household list is shown, in its order, and a missing listed light keeps its place", () => {
  const found = mod.discoverLights(houseHass(), LISTED);
  assert.deepEqual(found.lights.map((l) => [l.name, l.state.state]), [["Dining room", "on"], ["Bubble lamp", "unavailable"], ["Porch", "off"]]);
  assert.deepEqual(found.excluded.map((r) => r.entityId), ["light.new"]); // camera lights are not even listed
  assert.match(found.excluded[0].reason, /household light list/);
  const pinnedCamera = mod.discoverLights(houseHass(), { discover: false, lights: [{ entity: "light.porch_cam" }] });
  assert.equal(pinnedCamera.lights.length, 0); // never, even if listed by mistake
  const all = mod.discoverLights(houseHass(), { discover: true });
  assert.ok(!all.lights.some((l) => ["light.porch_cam", "light.yard", "light.cam_a_ir"].includes(l.entityId)));
});

// ----------------------------------------------------------------------------- household control tiles
const ROOM = {
  name: "Main Bathroom", fan_running: "binary_sensor.f", fan_switch: "switch.fm", fan_status: "sensor.fs",
  towel_heating: "binary_sensor.w", towel_switch: "switch.wm", towel_status: "sensor.ws", towel_remaining: "sensor.wr",
};
const TILES = { lights: LISTED, bathrooms: [ROOM], doors: { garage_position: "sensor.gp", garage_status: "sensor.gs", front_open: "binary_sensor.fd" } };
const tileStates = (over = {}) => ({
  "light.a": st("on", { brightness: 128, supported_color_modes: ["brightness"] }), "switch.relay": st("off"),
  "binary_sensor.f": st("off", { control_origin: "off" }), "switch.fm": st("off"), "sensor.fs": st("idle"),
  "binary_sensor.w": st("off"), "switch.wm": st("off"), "sensor.ws": st("idle"), "sensor.wr": st("0m", { remaining_seconds: 0 }),
  "sensor.gp": st("Closed"), "sensor.gs": st("closed"), "binary_sensor.fd": st("off"), ...over,
});
const tiles = (over) => Object.fromEntries(mod.homeTiles({ states: tileStates(over) }, TILES).flatMap((g) => g.tiles).map((x) => [x.id, x]));

test("tiles keep a fixed order whatever the states are", () => {
  const ids = (over) => mod.homeTiles({ states: tileStates(over) }, TILES).map((g) => g.tiles.map((x) => x.id));
  const expected = [["light.a", "light.gone", "switch.relay"], ["Main Bathroom:fan", "Main Bathroom:towel"], ["door:garage", "door:front"]];
  assert.deepEqual(ids({}), expected);
  assert.deepEqual(ids({ "light.a": st("unavailable"), "binary_sensor.f": st("on"), "sensor.gp": st("unknown") }), expected);
});

const DRY = { moisture: "normal", current_rh: 55, excess_rh: 2 };
const DAMP = { moisture: "elevated", current_rh: 78, excess_rh: 24 };
const commandsOf = (plan) => [plan.action, ...(plan.ask?.options || []).map((o) => o.action)].filter(Boolean);

test("light tiles show confirmed state and send one direction, never a toggle; unavailable is explained", () => {
  const x = tiles();
  assert.deepEqual([x["light.a"].look, x["light.a"].sub], ["on", "On · 50%"]);
  assert.deepEqual(x["light.a"].plan.action, { domain: "light", service: "turn_off", entity_id: "light.a", data: { entity_id: "light.a" } });
  assert.deepEqual(x["switch.relay"].plan.action, { domain: "homeassistant", service: "turn_on", entity_id: "switch.relay", data: { entity_id: "switch.relay" } });
  assert.equal(x["light.gone"].look, "na");
  assert.deepEqual(commandsOf(x["light.gone"].plan), []);
  assert.match(x["light.gone"].plan.explain.text, /cannot reach this light/);
});

test("bathroom tiles follow the observed relay, never the request", () => {
  assert.deepEqual([tiles({ "switch.fm": st("on") })["Main Bathroom:fan"].look, tiles({ "switch.fm": st("on") })["Main Bathroom:fan"].sub], ["off", "Requested"]);
  const timed = tiles({ "binary_sensor.f": st("on"), "switch.fm": st("on", { remaining_seconds: 701 }) })["Main Bathroom:fan"];
  assert.deepEqual([timed.look, timed.sub], ["on", "Manual · 12m left"]);
  assert.equal(tiles({ "binary_sensor.f": st("on", { control_origin: "automatic" }), "sensor.fs": st("shower_active") })["Main Bathroom:fan"].sub, "Auto · shower");
  assert.equal(tiles({ "sensor.fs": st("manual_off") })["Main Bathroom:fan"].sub, "Stopped by hand");
  const heating = tiles({ "binary_sensor.w": st("on"), "sensor.wr": st("1h 13m", { remaining_seconds: 4380 }), "switch.wm": st("on") })["Main Bathroom:towel"];
  assert.deepEqual([heating.look, heating.sub], ["on", "Manual · 1h 13m left"]);
  assert.equal(tiles({ "binary_sensor.w": st("on"), "sensor.wr": st("1h 13m", { remaining_seconds: 4380 }) })["Main Bathroom:towel"].sub, "Auto · 1h 13m");
  const waiting = tiles({ "sensor.ws": st("waiting_off_peak"), "switch.wm": st("on") })["Main Bathroom:towel"];
  assert.deepEqual([waiting.look, waiting.sub], ["wait", "Queued · off-peak"]);
  const queued = tiles({ "sensor.ws": st("waiting_off_peak"), "sensor.wr": st("4h 0m", { remaining_seconds: 14400, waiting_for_off_peak: true }) })["Main Bathroom:towel"];
  assert.deepEqual([queued.look, queued.sub], ["wait", "Queued · 4h 0m"]);
  assert.match(queued.hint, /Waits for off-peak/);
  // requested but not yet heating is queued, never shown as heating
  assert.deepEqual([tiles({ "switch.wm": st("on") })["Main Bathroom:towel"].look, tiles({ "switch.wm": st("on") })["Main Bathroom:towel"].sub], ["wait", "Requested"]);
});

const fan = (over) => tiles(over)["Main Bathroom:fan"].plan;
const rail = (over) => tiles(over)["Main Bathroom:towel"].plan;

test("a fan that is off starts at once; one that runs explains what stopping would leave behind", () => {
  assert.deepEqual([fan().action, fan().ask], [{ domain: "switch", service: "turn_on", entity_id: "switch.fm" }, undefined]);
  const running = (status, attrs, manual = st("off")) => fan({ "binary_sensor.f": st("on", { control_origin: "automatic" }), "sensor.fs": st(status, attrs), "switch.fm": manual });
  const damp = running("shower_active", DAMP).ask;
  assert.match(damp.text, /still damp \(78 %, usually about 54 %\).*mould.*until the next shower/);
  assert.deepEqual([damp.options[0].label, damp.options[0].tone, damp.cancelLabel], ["Stop anyway", "bad", "Leave it running"]);
  assert.deepEqual(damp.options[0].action, { domain: "tapo_smart_controller", service: "stop_fan", entity_id: "switch.fm", data: { entity_id: "switch.fm" } });
  // steam the sensor cannot see: the controller's judgement is used, and no made-up comparison is shown
  const hidden = running("stabilizing", { moisture: "elevated", current_rh: 56, excess_rh: 3 }).ask;
  assert.match(hidden.text, /The room is still damp\. /);
  assert.match(running("stabilizing", { moisture: "settling" }).ask.text, /almost dry.*stop by itself/);
  assert.match(running("idle", {}).ask.text, /no current humidity reading/); // unknown is never called dry
  assert.equal(running("idle", DRY).ask.options[0].label, "Stop the fan");
});

test("a timed run can be stopped or made longer, and automatic drying can carry on without it", () => {
  const manual = st("on", { remaining_seconds: 14 * 60 });
  const dry = fan({ "binary_sensor.f": st("on"), "sensor.fs": st("idle", DRY), "switch.fm": manual });
  assert.equal(dry.label, "Timed run · 14 min left");
  assert.deepEqual(dry.ask.options.map((o) => o.id), ["stop", "more10", "more30"]);
  assert.deepEqual(dry.ask.options.slice(1).map((o) => o.action.data.minutes), [24, 44]);
  const both = fan({ "binary_sensor.f": st("on"), "sensor.fs": st("shower_active", DAMP), "switch.fm": manual });
  assert.deepEqual(both.ask.options.map((o) => o.id), ["end", "stop", "more10", "more30"]);
  assert.equal(both.ask.options[0].action.service, "turn_off");
  const long = fan({ "binary_sensor.f": st("on"), "sensor.fs": st("idle", DRY), "switch.fm": st("on", { remaining_seconds: 115 * 60 }) });
  assert.deepEqual(long.ask.options.map((o) => o.id), ["stop"]); // the controller's limit is 120: nothing longer to offer
  assert.match(both.ask.text, /stays off until the next shower/);
});

test("only a fan that is drying by itself is said to be drying by itself: cooldown and idle are not", () => {
  const manual = st("on", { remaining_seconds: 19 * 60 });
  const now = (status, attrs, origin, request = manual) => ({ "binary_sensor.f": st("on", { control_origin: origin }), "sensor.fs": st(status, attrs), "switch.fm": request });
  for (const [status, attrs, automatic] of [["shower_active", DAMP, true], ["stabilizing", { moisture: "settling" }, true], ["cooldown", DRY, false], ["idle", DRY, false], ["manual_on", DRY, false], ["max_runtime_stopped", DRY, false], ["manual_off", DRY, false]]) {
    const ask = fan(now(status, attrs, "manual_override")).ask;
    assert.equal(/automatic drying/.test(ask.text), automatic, status);
    assert.equal(/until the next shower/.test(ask.text), automatic, status);
    // one way to stop it, unless there really are two things running
    assert.deepEqual(ask.options.map((o) => o.id), [...(automatic ? ["end"] : []), "stop", "more10", "more30"], status);
    assert.match(ask.text, automatic ? /has 19 min left/ : /^19 min left\. The room is dry\.$/, status);
    // the room may be nearly dry, but a timed run does not end "in a few minutes"
    assert.doesNotMatch(ask.text, /stop by itself in a few minutes/, status);
  }
  // switched on at the wall during the cooldown: said so on the tile and in the question
  const wall = now("cooldown", DRY, "wall_switch", st("off"));
  assert.equal(tiles(wall)["Main Bathroom:fan"].sub, "Wall switch");
  assert.match(fan(wall).ask.text, /switched on by hand/);
  assert.equal(tiles(now("stabilizing", { moisture: "settling" }, "automatic", st("off")))["Main Bathroom:fan"].sub, "Auto · drying");
  // off during the cooldown: a tap starts a run at once, as at any other time
  assert.equal(fan({ "sensor.fs": st("cooldown", DRY) }).action.service, "turn_on");
});

test("a rail asks only where there is something to lose or to know", () => {
  const room = { ...ROOM, tariff: "sensor.tariff", tariff_next: "sensor.next", towel_cancel: "button.c" };
  const NOW = Date.UTC(2026, 11, 2, 8, 15); // 19:15 in Hobart
  const plan = (over) => mod.towelPlan({ states: { ...tileStates(over), "button.c": st("unknown") } }, room, NOW);
  assert.deepEqual(plan({ "sensor.tariff": st("off_peak") }).action, { domain: "switch", service: "turn_on", entity_id: "switch.wm" });
  const peak = plan({ "sensor.tariff": st("peak"), "sensor.next": st("2026-12-02T10:00:00+00:00") });
  assert.match(peak.ask.text, /peak price now.*queued.*at 21:00/);
  assert.equal(peak.action, undefined);
  assert.match(plan({ "sensor.tariff": st("unavailable") }).ask.text, /tariff is not known/);
  const stop = { domain: "button", service: "press", entity_id: "button.c" };
  const heating = plan({ "binary_sensor.w": st("on"), "sensor.wr": st("1h", { remaining_seconds: 4380 }) });
  assert.match(heating.ask.text, /1h 13m of drying is left/);
  assert.deepEqual(heating.ask.options.map((o) => o.action), [stop]);
  const queued = plan({ "sensor.tariff": st("peak"), "sensor.next": st("2026-12-02T10:00:00+00:00"), "sensor.ws": st("waiting_off_peak"), "sensor.wr": st("4h", { remaining_seconds: 14400, waiting_for_off_peak: true }) });
  assert.match(queued.ask.text, /only heats at the off-peak price, so it cannot start now.*at 21:00/);
  assert.deepEqual(queued.ask.options.map((o) => o.action), [stop]);
  assert.match(plan({ "sensor.ws": st("waiting_device_unavailable"), "switch.wm": st("on") }).ask.text, /relay is offline/);
  assert.match(plan({ "sensor.ws": st("waiting_tariff_unknown"), "switch.wm": st("on") }).ask.text, /tariff is not known/);
  // without the cancel button the request itself is withdrawn
  assert.equal(rail({ "binary_sensor.w": st("on"), "switch.wm": st("on") }).ask.options[0].action.service, "turn_off");
});

test("tiles only ever command the household's lights and the controller's own switches", () => {
  const situations = [{}, { "binary_sensor.f": st("on"), "binary_sensor.w": st("on") }, { "switch.fm": st("on"), "switch.wm": st("on") }, { "sensor.ws": st("waiting_off_peak") }];
  const all = situations.flatMap((over) => Object.values(tiles(over)).flatMap((x) => (x.plan ? commandsOf(x.plan) : [])));
  assert.ok(all.length > 12);
  for (const action of all) assert.ok(/^(light\.|switch\.(relay|fm|wm)$)/.test(action.entity_id), action.entity_id);
});

test("faults are red, unavailable controllers are neutral, and neither is a zero or an off", () => {
  assert.equal(tiles({ "sensor.fs": st("fault_relay") })["Main Bathroom:fan"].look, "bad");
  assert.equal(tiles({ "binary_sensor.w": st("on", { relay_mismatch: true }) })["Main Bathroom:towel"].look, "bad");
  const gone = tiles({ "binary_sensor.f": st("unavailable"), "binary_sensor.w": st("unknown") });
  for (const id of ["Main Bathroom:fan", "Main Bathroom:towel"]) {
    assert.equal(gone[id].look, "na");
    assert.deepEqual(commandsOf(gone[id].plan), []);
    assert.match(gone[id].plan.explain.text, /cannot reach/);
  }
});

test("relay lights keep their place, and fan, towel, garage and controller relays are never lights", () => {
  const on = { state: "on", attributes: {} };
  const hass = {
    states: { "switch.toilet": { state: "unavailable", attributes: {} }, "switch.front": on, "switch.garage": on, "switch.main_fan": on, "switch.ctl": on, "switch.plug": on },
    entities: {
      "switch.toilet": { labels: ["show_as_light"] }, "switch.front": { labels: ["show_as_light"] }, "switch.garage": { labels: ["show_as_light"] },
      "switch.main_fan": { labels: ["show_as_light"] }, "switch.ctl": { platform: "tapo_smart_controller", labels: ["show_as_light"] },
    },
  };
  const config = { discover: false, never: ["switch.garage", "switch.main_fan"], lights: [{ entity: "switch.main_fan" }] };
  const found = mod.discoverLights(hass, config);
  assert.deepEqual(found.lights.map((l) => [l.entityId, l.state.state]), [["switch.front", "on"], ["switch.toilet", "unavailable"]]);
  assert.doesNotMatch(JSON.stringify([found.excluded, found.candidates]), /garage|main_fan|switch\.ctl/);
});

test("a fault commands nothing, even while a manual request is on, and gives the controller's reason", () => {
  for (const manual of ["off", "on"]) {
    const t = tiles({ "sensor.fs": st("fault_relay", { reason: "The relay did not switch off." }), "switch.fm": st(manual), "binary_sensor.w": st("on", { relay_mismatch: true }), "switch.wm": st(manual) });
    for (const tile of [t["Main Bathroom:fan"], t["Main Bathroom:towel"]]) {
      assert.equal(tile.look, "bad");
      // nothing but clearing this one device's own fault, after a look at it
      assert.deepEqual(commandsOf(tile.plan).map((a) => [a.service, a.entity_id]), [["clear_fault", tile.id.endsWith("fan") ? "switch.fm" : "switch.wm"]]);
      assert.equal(tile.plan.ask.options[1].path, "bathrooms");
    }
    assert.match(t["Main Bathroom:fan"].plan.ask.text, /^The relay did not switch off\. Press the device's own switch/);
  }
  assert.deepEqual(tiles({ "sensor.fs": st("fault_sensor") })["Main Bathroom:fan"].plan.explain.options.map((o) => o.id), ["page"]); // a sensor recovers by itself
});

test("a second tap sends nothing until the device has answered or 12 seconds have passed", async () => {
  mod.clearPending();
  const states = tileStates({ "light.a": st("off") });
  const sent = [];
  const card = { isConnected: true, dispatchEvent() {}, _hass: { states, callService: async (...a) => void sent.push(a) } };
  const plan = (hass) => mod.homeTiles(hass, TILES)[0].tiles[0].plan;
  const real = Date.now;
  let now = Date.UTC(2026, 11, 2, 8, 0);
  Date.now = () => now;
  try {
    assert.equal(await mod.runPlan(card, plan), true);
    assert.equal(await mod.runPlan(card, plan), false);
    assert.equal(sent.length, 1);
    now += mod.PENDING_MS + 1; // no answer: the tile shows the confirmed state again and can be pressed
    assert.equal(await mod.runPlan(card, plan), true);
    states["light.a"] = st("on");
    assert.equal(await mod.runPlan(card, plan), true); // answered: the next press is the other direction
    assert.deepEqual(sent.map((s) => s[1]), ["turn_on", "turn_on", "turn_off"]);
    // a refused command does not block the next press
    states["light.a"] = st("off");
    card._hass.callService = async () => { throw new Error("no"); };
    assert.equal(await mod.runPlan(card, plan), false);
    card._hass.callService = async (...a) => void sent.push(a);
    assert.equal(await mod.runPlan(card, plan), true);
  } finally {
    Date.now = real;
    mod.clearPending();
  }
});

test("old, failed or previous-day money is never shown as current", () => {
  const now = Date.UTC(2026, 11, 2, 3, 0);
  const dayStart = mod.startOfLocalDay(now, "Australia/Hobart");
  const result = { dayStart, today: { importCost: 2, exportCredit: 1, energy: 1, total: 2.7, supply: { total: 1.7 }, importKwh: 5, exportKwh: 2, missingHours: 10, expectedHours: 48, state: "partial", importMissing: 10, exportMissing: 0 }, yesterday: { total: null, known: 0.5, missingHours: 23, expectedHours: 24, state: "severe" } };
  const view = (extra) => mod.moneyView(result, { now, loadedAt: now - 60e3, timeZone: "Australia/Hobart", ...extra });
  const fresh = view();
  assert.equal(fresh.items[0].text, "$2.70");
  assert.deepEqual([fresh.items[0].label, fresh.items[0].sub], ["Partial estimate today", "10 of 48 h missing"]);
  assert.match(fresh.items[1].sub, /10 h missing/);
  assert.doesNotMatch(fresh.items[2].sub, /missing/);
  assert.deepEqual(fresh.yesterday, { text: "not enough data", cls: "" }); // 23 of 24 hours missing is no bill
  assert.match(view({ failed: true }).note, /refresh failed; figures from \d\d:\d\d/);
  for (const stale of [view({ loadedAt: now - 16 * 60e3 }), view({ now: dayStart + 25 * 3600e3, loadedAt: dayStart + 25 * 3600e3 })]) {
    assert.ok(stale.items.every((i) => i.text === "—"));
    assert.equal(stale.yesterday, null);
    assert.match(stale.note, /not updated since/);
  }
});

test("door tiles are monitoring only and never claim a lock", () => {
  const x = tiles();
  assert.deepEqual([x["door:garage"].look, x["door:garage"].sub, x["door:front"].sub], ["ok", "Closed", "Closed"]);
  assert.equal(tiles({ "sensor.gp": st("Not closed") })["door:garage"].look, "on");
  assert.equal(tiles({ "sensor.gs": st("fault_timeout") })["door:garage"].look, "bad");
  assert.equal(tiles({ "binary_sensor.fd": st("unavailable") })["door:front"].look, "na");
  for (const id of ["door:garage", "door:front"]) assert.deepEqual([x[id].action, x[id].plan], [undefined, undefined]);
  assert.ok(!/lock/i.test(JSON.stringify([x["door:garage"], x["door:front"]])));
});

test("Home bill: the total comes first, a credit is green, unknown is a dash, partial is labelled", () => {
  const m = mod.homeMoney({
    today: { importCost: 2.5, importKwh: 12, exportCredit: 3, exportKwh: 30, energy: -0.5, supply: { total: 1.723469, assumed: false }, total: 1.223469, missingHours: 0 },
    yesterday: { importCost: 4, importKwh: 20, exportCredit: null, exportKwh: null, energy: null, supply: { total: 1.723469 }, total: null, missingHours: 2 },
    rates: { reason: null, exportReason: null },
  });
  assert.deepEqual(m.items.map((i) => [i.id, i.text, i.cls]), [["total", "$1.22", ""], ["import", "$2.50", ""], ["export", "−$3.00", "pos"], ["supply", "$1.72", ""]]);
  assert.equal(m.items[0].label, "Estimated bill today");
  assert.deepEqual(m.yesterday, null); // an unknown total is not shown as a figure
  assert.match(mod.homeMoney({ rates: { shortNote: "Controller price differs." } }).note, /differs/);
  assert.equal(mod.homeMoney(null).items[0].text, "—");
  assert.match(mod.homeMoney({ rates: { reason: "tariff unverified" } }).note, /Costs withheld/);
});

test("problems: the critical ones first, every one named, and a way to each affected page", () => {
  const model = mod.attentionModel({ items: [
    { text: "Front door contact is offline", tone: "warn", path: "lights-doors" },
    { text: "Ensuite fan is not following commands", tone: "bad", path: "bathrooms" },
    { text: "Garage button battery is low", tone: "warn", path: "somewhere-else" },
  ] });
  const q = mod.problemQuestion(model.chips);
  assert.equal(q.title, "3 problems, 1 critical");
  assert.deepEqual(q.text.split("\n"), ["Critical: Ensuite fan is not following commands", "Front door contact is offline", "Garage button battery is low"]);
  assert.deepEqual(q.options, [{ label: "Open Bathrooms", path: "bathrooms" }, { label: "Open Lights & Doors", path: "lights-doors" }, { label: "Open System", path: "system" }]);
  assert.equal(mod.problemQuestion(model.chips.slice(0, 1)).title, "1 problem");
  assert.deepEqual(mod.attentionModel({ items: [] }), { state: "ok", chips: [] });
});
