// The December 2026 dashboard refinement: charts and history, controls and confirmations, periods and the
// subset balance, the bathroom/door/weather/attention models, and the page layout rules.
import test from "node:test";
import assert from "node:assert/strict";
import { HOUR, mod } from "./support/fake_ha.mjs";

const st = (state, attributes = {}) => ({ state, attributes });
const T0 = Date.UTC(2026, 11, 1, 0, 0);

// ------------------------------------------------------------------ history: gaps are gaps, never zero
test("numericSamples marks unavailable, unknown and non-numeric states as gaps", () => {
  const rows = mod.normaliseHistoryRows([
    { s: "21.5", lu: T0 / 1000 },
    { s: "unavailable", lu: (T0 + HOUR) / 1000 },
    { s: "unknown", lu: (T0 + 2 * HOUR) / 1000 },
    { s: "22", lu: (T0 + 3 * HOUR) / 1000 },
    { s: "banana", lu: (T0 + 4 * HOUR) / 1000 },
  ]);
  const v = mod.numericSamples(rows).map((x) => x.v);
  assert.deepEqual(v, [21.5, null, null, 22, null]);
  assert.equal(mod.numericSamples(rows, -1)[0].v, -21.5); // sign factor
});

test("resample holds a value until the next report, leaves a gap for unavailable and honours a hold limit", () => {
  const samples = [
    { t: T0, v: 10 },
    { t: T0 + HOUR, v: null },
    { t: T0 + 2 * HOUR, v: 20 },
  ];
  const out = mod.resample(samples, T0, T0 + 4 * HOUR, HOUR, { maxHoldMs: Infinity });
  assert.deepEqual(out.map((p) => p.v), [10, null, 20, 20]); // held to the end, but the unavailable hour is a gap
  const limited = mod.resample(samples, T0, T0 + 4 * HOUR, HOUR, { maxHoldMs: HOUR });
  assert.deepEqual(limited.map((p) => p.v), [10, null, 20, null]); // a sensor that stopped reporting is not a flat line
  const mean = mod.resample([{ t: T0, v: 0 }, { t: T0 + 30 * 60e3, v: 100 }], T0, T0 + HOUR, HOUR)[0].v;
  assert.equal(mean, 50); // time-weighted mean, not the last sample
});

test("stateIntervals clips to the window and never invents the time before the first row", () => {
  const rows = [
    { t: T0 + HOUR, s: "off" },
    { t: T0 + 2 * HOUR, s: "on" },
  ];
  const out = mod.stateIntervals(rows, T0, T0 + 3 * HOUR);
  assert.deepEqual(out, [
    { from: T0 + HOUR, to: T0 + 2 * HOUR, state: "off" },
    { from: T0 + 2 * HOUR, to: T0 + 3 * HOUR, state: "on" },
  ]);
});

test("timeTicks and niceTicks give readable local-time axes", () => {
  const ticks = mod.timeTicks(Date.UTC(2026, 11, 2, 13, 0), Date.UTC(2026, 11, 3, 13, 0), "Australia/Hobart"); // 00:00 to 00:00 local
  assert.deepEqual(ticks.map((t) => t.label), ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00", "00:00"]);
  assert.deepEqual(mod.niceTicks(0, 3000, 3).slice(0, 2), [0, 1000]);
  const w = mod.timeTicks(Date.UTC(2026, 11, 1, 0, 0), Date.UTC(2026, 11, 8, 0, 0), "Australia/Hobart");
  assert.ok(w.every((t) => /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/.test(t.label)));
});

test("a lane draws gaps as gaps and a signed series with both import and export colours, no NaN", () => {
  const pts = [100, -200, null, 300].map((v, i) => ({ t: T0 + i * HOUR + HOUR / 2, from: T0 + i * HOUR, to: T0 + (i + 1) * HOUR, v }));
  const { svg } = mod.laneSvg({ kind: "lines", unit: "W", series: [{ label: "Grid", points: pts, type: "area", signed: true }] }, { width: 400, from: T0, to: T0 + 4 * HOUR });
  assert.ok(!svg.includes("NaN") && !svg.includes("undefined"));
  assert.ok(svg.includes(mod.PALETTE.import) && svg.includes(mod.PALETTE.export));
  assert.ok(svg.includes('class="gap"')); // the unavailable hour is a visible gap band
  const tl = mod.laneSvg({ kind: "timeline", series: [{ label: "Fan", color: "fan", on: "on", intervals: [{ from: T0, to: T0 + HOUR, state: "on" }, { from: T0 + HOUR, to: T0 + 2 * HOUR, state: "unavailable" }] }] }, { width: 400, from: T0, to: T0 + 4 * HOUR });
  assert.ok(tl.svg.includes("no data") && !tl.svg.includes("NaN"));
});

test("chartWindow: rolling hours or the local day, and forecastPoints validates its unit and series", () => {
  const now = Date.UTC(2026, 11, 2, 13, 50); // 00:50 local on 3 Dec
  const day = mod.chartWindow({ window: "today" }, now, "Australia/Hobart");
  assert.equal(day.from, Date.UTC(2026, 11, 2, 13, 0));
  assert.equal(day.to - day.from, 24 * HOUR);
  assert.equal(day.until, now);
  const rolling = mod.chartWindow({ hours: 48 }, now);
  assert.equal(rolling.to - rolling.from, 48 * HOUR);
  const fc = mod.forecastPoints(st("2100", { unit_of_measurement: "kW", forecasts: [{ date: "2026-12-03T10:00:00+11:00", p_pv_forecast: "1.5" }, { date: "2026-12-03T10:30:00+11:00", p_pv_forecast: "2" }] }), { key: "p_pv_forecast" });
  assert.deepEqual(fc.map((p) => p.v), [1500, 2000]); // kW converted to W
  assert.equal(mod.forecastPoints(st("1", { unit_of_measurement: "mph", forecasts: [{ date: "x" }, { date: "y" }] })), null);
  assert.equal(mod.forecastPoints(st("1", { unit_of_measurement: "W" })), null);
});

// ------------------------------------------------------------------ controls: rules, confirmation, no action on load
const OVERRIDE = {
  rules: [
    { when: [{ entity: "sensor.mode", state: "guest" }], label: "12-hour 62 °C override: ON", icon: "mdi:a", tone: "info", tap: { domain: "button", service: "press", entity_id: "button.cancel", confirm: "Cancel?" } },
    { when: [{ entity: "sensor.mode", state_not: "guest" }, { entity: "sensor.mode", state_not: "unavailable" }], label: "12-hour 62 °C override: OFF", icon: "mdi:b", tone: "idle", tap: { domain: "button", service: "press", entity_id: "button.start", confirm: "Start? It may heat during peak." } },
    { when: [{ or: [{ entity: "sensor.mode", state: "unavailable" }] }], label: "12-hour 62 °C override: status unknown", icon: "mdi:c", tone: "idle", tap: null },
  ],
};

test("a control picks the first matching rule; an inert rule has no action; unknown state is inert", () => {
  const view = (s) => mod.controlView({ states: { "sensor.mode": st(s), "button.start": st("unknown"), "button.cancel": st("2026-11-01") } }, OVERRIDE);
  assert.equal(view("guest").value, "ON");
  assert.equal(view("guest").action.entity_id, "button.cancel");
  assert.equal(view("automatic").action.entity_id, "button.start");
  assert.equal(view("automatic").action.confirm, "Start? It may heat during peak.");
  assert.equal(view("unavailable").action, null);
  assert.equal(mod.controlView({ states: {} }, OVERRIDE).action, null); // a missing entity reads unavailable
  const none = mod.controlView({ states: {} }, { optional: true, rules: [{ when: [{ entity: "x", state: "on" }], label: "a", tap: null }] });
  assert.equal(none.hidden, true); // an optional control with no matching rule disappears
  const shown = mod.controlView({ states: { "sensor.m": st("on") } }, { rules: [{ when: [], label: "Evening lights", state_entity: "sensor.m", tap: null }] });
  assert.equal(shown.value, "On"); // a rule may show another entity's state
});

function fakeDialogDocument() {
  const hosts = [];
  globalThis.document = {
    createElement: () => ({
      attachShadow() {
        return { innerHTML: "", listeners: {}, addEventListener(t, f) { this.listeners[t] = f; }, querySelector: () => ({ focus() {} }) };
      },
      setAttribute() {},
      remove() {},
    }),
    body: { appendChild: (h) => hosts.push(h) },
    addEventListener() {},
    removeEventListener() {},
  };
  return hosts;
}

test("runAction asks first when the native tile asked, calls the one service only on yes, and never without a document", async () => {
  const calls = [];
  const hass = { states: { "button.start": st("2026-11-01"), "switch.x": st("on") }, callService: (d, s, p) => { calls.push([d, s, p]); return Promise.resolve(); } };
  const action = { domain: "button", service: "press", entity_id: "button.start", confirm: "Start?" };
  const saved = globalThis.document;
  // no UI available: never act
  globalThis.document = undefined;
  assert.equal(await mod.runAction(hass, action), false);
  assert.deepEqual(calls, []);
  // cancel
  let hosts = fakeDialogDocument();
  let p = mod.runAction(hass, action);
  hosts[0].__tw.finish(false);
  assert.equal(await p, false);
  assert.deepEqual(calls, []);
  // confirm
  hosts = fakeDialogDocument();
  p = mod.runAction(hass, action);
  assert.ok(hosts[0].__tw.root.innerHTML.includes("Start?"));
  hosts[0].__tw.finish(true);
  assert.equal(await p, true);
  assert.deepEqual(calls, [["button", "press", { entity_id: "button.start" }]]);
  // no confirmation text: a direct call, once
  assert.equal(await mod.runAction(hass, { domain: "switch", service: "turn_off", entity_id: "switch.x" }), true);
  assert.equal(calls.length, 2);
  // an action with no target is refused
  assert.equal(await mod.runAction(hass, { domain: "switch", service: "turn_off" }), false);
  globalThis.document = saved;
});

test("the dialog escapes its text", () => {
  const hosts = fakeDialogDocument();
  void mod.askConfirm('<img src=x onerror=alert(1)> "quoted"');
  const html = hosts[0].__tw.root.innerHTML;
  assert.ok(!html.includes("<img") && html.includes("&lt;img"));
  hosts[0].__tw.finish(false);
});

// ------------------------------------------------------------------ bathroom lines: the countdown appears once
test("the towel line shows the remaining time once, from the structured value, never from the summary", () => {
  const towel = st("on", { summary: "Heating — 1h 13m left (automatic)" });
  const left = st("1h 13m", { remaining_seconds: 4380 });
  const line = mod.towelLine(towel, left, st("off"));
  assert.equal(line.text, "Heating · 1 h 13 min left (automatic)");
  assert.equal((line.text.match(/left/g) || []).length, 1);
  assert.equal(line.short, "Heating · 1h 13m left");
  assert.equal(mod.towelLine(towel, left, st("on")).text, "Heating · 1 h 13 min left (requested)"); // manual request
  assert.equal(mod.towelLine(st("off"), st("3h", { remaining_seconds: 10800, waiting_for_off_peak: true }), st("on")).text, "Waiting for off-peak · 3 h to dry");
  assert.equal(mod.towelLine(st("off"), st("0m", { remaining_seconds: 0 }), st("off")).text, "Off");
  assert.equal(mod.towelLine(st("unavailable"), left, st("off")).text, "Status unknown");
  assert.equal(mod.towelLine(st("on", { relay_mismatch: true }), left, st("off")).tone, "warn");
  assert.equal(mod.fanLine(st("on", { summary: "Running — automatic: shower detected" })).text, "Running · automatic: shower detected");
  assert.equal(mod.fanLine(st("unknown")).on, null);
});

test("the towel button shows the configured hours, cancels a request, and is inert on unknown state; the question is the native one", () => {
  assert.deepEqual(mod.towelButton(st("off"), st("off"), 4), { kind: "run", label: "Dry towels · 4 h" });
  assert.equal(mod.towelButton(st("off"), st("off"), 2.5).label, "Dry towels · 2.5 h");
  assert.equal(mod.towelButton(st("off"), st("off"), null).label, "Dry towels");
  assert.equal(mod.towelButton(st("off"), st("on"), 4).kind, "cancel");
  assert.equal(mod.towelButton(st("unknown"), st("off"), 4).kind, "inert");
  assert.equal(mod.towelButton(st("off"), st("unavailable"), 4).kind, "inert");
  assert.equal(mod.TOWEL_CONFIRM, "Request one towel-rail drying cycle? It only heats during off-peak.");
});

// ------------------------------------------------------------------ doors: named events, trustworthy transitions only
test("door events are named, newest first, and a gap in the data is not a transition", () => {
  const rows = new Map([
    ["binary_sensor.garage", [{ t: 1000, s: "off" }, { t: 2000, s: "on" }, { t: 3000, s: "off" }, { t: 4000, s: "unavailable" }, { t: 5000, s: "on" }]],
    ["binary_sensor.front", [{ t: 2500, s: "off" }, { t: 3500, s: "on" }]],
  ]);
  const names = { "binary_sensor.garage": { open: "Garage not closed", close: "Garage closed" }, "binary_sensor.front": { open: "Front door opened", close: "Front door closed" } };
  const events = mod.doorEvents(rows, names);
  assert.deepEqual(events.map((e) => e.text), ["Front door opened", "Garage closed", "Garage not closed"]); // 5000 follows a gap: not a trustworthy change
  assert.equal(mod.doorEvents(rows, names, 1).length, 1);
  assert.equal(mod.elapsedText("2026-12-02T10:00:00Z", Date.parse("2026-12-02T13:12:00Z")), "3 h 12 min");
  assert.equal(mod.elapsedText("nonsense"), null);
});

// ------------------------------------------------------------------ weather: local date, never yesterday
test("the forecast starts at the local date: a UTC-stamped first entry for the previous local day is dropped", () => {
  const now = Date.UTC(2026, 11, 2, 13, 50); // Thu 3 Dec 00:50 in Hobart
  const rows = [
    { datetime: "2026-12-01T13:00:00+00:00", condition: "cloudy", temperature: 22.1, templow: 11.6 }, // Wed 2 Dec local midnight
    { datetime: "2026-12-02T13:00:00+00:00", condition: "rainy", temperature: 23.4, templow: 12.1 }, // Thu 3 Dec
    { datetime: "2026-12-03T13:00:00+00:00", condition: "cloudy", temperature: 17.9, templow: 11.1 },
    { datetime: "2026-12-03T13:00:00+00:00", condition: "cloudy", temperature: 99 }, // a duplicate local date
  ];
  const out = mod.dailyForecast(rows, now, "Australia/Hobart", 5);
  assert.deepEqual(out.map((d) => d.weekday), ["Today", "Fri"]);
  assert.equal(out[0].high, 23.4);
  assert.equal(mod.localDateKey(Date.UTC(2026, 11, 2, 13, 0), "Australia/Hobart"), "2026-12-03");
  assert.equal(mod.dailyForecast([{ datetime: "bad" }, null], now).length, 0);
});

// ------------------------------------------------------------------ attention strip never says "normal" without data
test("the attention model: unknown until the template answers, calm only for an empty list, faults keep their tone", () => {
  assert.equal(mod.attentionModel(null).state, "unknown");
  assert.equal(mod.attentionModel(undefined).chips[0].tone, "idle");
  assert.equal(mod.attentionModel({ items: [] }).state, "ok");
  const m = mod.attentionModel({ items: [{ text: "Tapo controller problem", tone: "bad" }, { text: "Energy measurement status unknown", tone: "warn" }, { text: "x", tone: "weird" }] });
  assert.equal(m.state, "attention");
  assert.deepEqual(m.chips.map((c) => c.tone), ["bad", "warn", "warn"]);
});

// ------------------------------------------------------------------ layout rules
test("pickLayout and homeMode choose by available WIDTH, so sidebar, zoom and orientation all work", () => {
  assert.equal(mod.pickLayout(1664), "wide");
  assert.equal(mod.pickLayout(1188), "wide");
  assert.equal(mod.pickLayout(753), "mid");
  assert.equal(mod.pickLayout(390), "narrow");
  assert.equal(mod.pickLayout(900, { wide: 800 }), "wide");
  assert.equal(mod.homeMode(1204), "fit");
  assert.equal(mod.homeMode(753), "two");
  assert.equal(mod.homeMode(430), "one");
});

test("the page container needs a narrow layout and creates every child once", () => {
  const Page = globalThis.customElements.get("thermowatt-page");
  assert.throws(() => new Page().setConfig({ cards: {}, layouts: {} }), /narrow/);
  assert.doesNotThrow(() => new Page().setConfig({ cards: { a: { type: "custom:x" } }, layouts: { narrow: { columns: [["a"]] } } }));
});

// ------------------------------------------------------------------ periods: local midnights, DST, custom ranges
test("period boundaries are local midnights, including 23 and 25 hour days", () => {
  const tz = "Australia/Hobart";
  const spring = mod.periodBounds("today", Date.UTC(2026, 9, 4, 5, 0), tz); // 4 Oct 2026: daylight saving starts
  assert.equal((spring.to - spring.from) / HOUR, 23);
  const autumn = mod.periodBounds("today", Date.UTC(2026, 3, 5, 3, 0), tz); // 5 Apr 2026: it ends
  assert.equal((autumn.to - autumn.from) / HOUR, 25);
  const now = Date.UTC(2026, 11, 2, 13, 50); // 00:50 on 3 Dec local
  const today = mod.periodBounds("today", now, tz);
  assert.equal(today.from, Date.UTC(2026, 11, 2, 13, 0));
  assert.equal(mod.periodBounds("yesterday", now, tz).to, today.from);
  assert.equal(mod.periodBounds("week", now, tz).from, Date.UTC(2026, 10, 26, 13, 0)); // 7 local days including today
  assert.equal(mod.periodBounds("month", now, tz).label, "December");
  assert.equal(mod.periodBounds("lastmonth", now, tz).to, mod.periodBounds("month", now, tz).from);
  assert.equal(mod.periodBounds("last24", now, tz).to % HOUR, 0);
  const custom = mod.periodBounds("custom", now, tz, { from: "2026-11-30", to: "2026-12-02" });
  assert.equal(custom.to - custom.from, 3 * 24 * HOUR);
  assert.equal(mod.periodBounds("custom", now, tz, { from: "2026-12-05", to: "2026-12-02" }), null); // reversed
  assert.equal(mod.periodBounds("custom", now, tz, { from: "2025-01-01", to: "2026-12-02" }), null); // over a year
  assert.equal(mod.periodBounds("custom", now, tz, { from: "nonsense", to: "2026-12-02" }), null);
  assert.ok(mod.periodBounds("custom", now, tz, { from: "2026-12-01", to: "2026-12-30" }).to <= today.to); // never the future
  assert.equal(mod.periodBounds("nope", now, tz), null);
});

// ------------------------------------------------------------------ balance: strict, and the subset over shared hours
const mk = (from, n, f, skip = () => false) =>
  Array.from({ length: n }, (_, i) => i).filter((i) => !skip(i)).map((i) => ({ start: from + i * HOUR, end: from + (i + 1) * HOUR, kwh: f(i) }));

function gapScenario({ importValue = () => 1 } = {}) {
  const from = T0 + 24 * HOUR;
  const sources = {
    solar: { buckets: mk(T0, 72, () => 0.5) },
    import: { buckets: mk(T0, 72, importValue, (i) => i >= 30 && i < 34) }, // four missing hours inside the period
    export: { buckets: mk(T0, 72, () => 0) },
  };
  const devices = [{ name: "d", buckets: mk(T0, 72, () => 0.1) }];
  return { sources, devices, from, to: from + 24 * HOUR, now: T0 + 72 * HOUR, battery: false };
}

test("a gap makes the strict balance withhold (as rescuable); the subset covers only the hours every source recorded", () => {
  const args = gapScenario();
  const strict = mod.energyBalance(args);
  assert.equal(strict.status, "withheld");
  assert.equal(strict.rescuable, true);
  assert.match(strict.reason, /incomplete/);
  const b = mod.energyBalance({ ...args, subset: true });
  assert.equal(b.status, "ok");
  assert.equal(b.subset, true);
  // 24 hours - 4 missing - 1 (the first hour after a gap also holds the energy the counter gained during it)
  assert.equal(b.validHours, 19);
  assert.equal(b.expectedHours, 24);
  assert.ok(Math.abs(b.I - 19) < 1e-9 && Math.abs(b.G - 9.5) < 1e-9 && b.E === 0);
  assert.ok(Math.abs(b.H - 28.5) < 1e-9 && Math.abs(b.S - 9.5) < 1e-9);
  assert.ok(Math.abs(b.M - 1.9) < 1e-9, "devices are summed over exactly the same hours");
  assert.equal(b.deviceIncomplete, false);
  assert.ok(b.notes[0].includes("19 of 24"));
  assert.deepEqual(b.excluded.map((r) => [r.hours, r.sources]), [[5, ["grid import"]]]); // the 4 missing hours plus the hour after them, as one run
  assert.equal(b.usedHours.length, 19);
});

test("the hour after a gap is excluded: its energy includes what the counter gained during the gap", () => {
  const args = gapScenario({ importValue: (i) => (i === 34 ? 99 : 1) });
  const b = mod.energyBalance({ ...args, subset: true });
  assert.ok(Math.abs(b.I - 19) < 1e-9, `import was ${b.I}`); // the 99 kWh catch-up hour is not in the total
});

test("a source with no data at all in the period, or inconsistent figures, are still withheld by the subset path", () => {
  const empty = { ...gapScenario(), sources: { ...gapScenario().sources, import: { buckets: mk(T0, 20, () => 1) } } };
  const none = mod.energyBalance({ ...empty, subset: true });
  assert.equal(none.status, "withheld");
  const wrong = mod.energyBalance({ ...gapScenario(), sources: { ...gapScenario().sources, export: { buckets: mk(T0, 72, () => 5) } }, subset: true });
  assert.equal(wrong.status, "withheld"); // export above generation is an inconsistency, never clamped
  assert.match(wrong.reason, /exceeds solar generation/);
  const battery = mod.energyBalance({ ...gapScenario(), battery: "unknown", subset: true });
  assert.equal(battery.status, "withheld");
  const reason = mod.energyBalance({ ...gapScenario(), sources: { ...gapScenario().sources, solar: { reason: "no statistics" } }, subset: true });
  assert.match(reason.reason, /solar generation: no statistics/);
});

test("without gaps the subset flag is false and the figures equal the strict balance", () => {
  const args = { ...gapScenario(), sources: { solar: { buckets: mk(T0, 72, () => 0.5) }, import: { buckets: mk(T0, 72, () => 1) }, export: { buckets: mk(T0, 72, () => 0) } } };
  const strict = mod.energyBalance(args);
  const sub = mod.energyBalance({ ...args, subset: true });
  assert.equal(strict.status, "ok");
  assert.equal(sub.subset, undefined); // the strict result is returned as it is
  assert.equal(sub.H, strict.H);
});

test("a statistic that began part-way through the period is a late start, not a gap", () => {
  const from = T0 + 24 * HOUR;
  const sources = { solar: { buckets: mk(from + 5 * HOUR, 19, () => 0.5) }, import: { buckets: mk(from + 5 * HOUR, 19, () => 1) }, export: { buckets: mk(from + 5 * HOUR, 19, () => 0) } };
  const b = mod.energyBalance({ sources, devices: [], from, to: from + 24 * HOUR, now: T0 + 72 * HOUR, battery: false });
  assert.equal(b.status, "ok");
  assert.equal(b.partial, true);
  assert.ok(b.notes[0].includes("start part-way"));
});

test("negative household residual beyond measurement error is flagged, not clamped", () => {
  const args = { ...gapScenario(), devices: [{ name: "big", buckets: mk(T0, 72, () => 5) }], sources: { solar: { buckets: mk(T0, 72, () => 0.5) }, import: { buckets: mk(T0, 72, () => 1) }, export: { buckets: mk(T0, 72, () => 0) } } };
  const b = mod.energyBalance({ ...args, subset: true });
  assert.equal(b.status, "ok");
  assert.equal(b.uStatus, "withheld");
  assert.equal(b.U, null);
  assert.match(b.uReason, /exceeds household consumption/);
});

test("houseCost values only the hours the balance covers, never invents a feed-in rate, and flags assumed rates", () => {
  const args = gapScenario();
  const b = mod.energyBalance({ ...args, subset: true });
  const buckets = new Map([["house:import", args.sources.import.buckets], ["house:export", args.sources.export.buckets]]);
  const tariff = { clock: "standard", utc_offset_hours: 10, peak_windows: [] };
  const ctx = { tariff, rates: [{ effective_from: null, offpeak: 0.1419, peak: 0.1907 }], timeZone: "Australia/Hobart" };
  const cost = mod.houseCost({ balance: b, buckets, ctx, exportRates: null, tz: "Australia/Hobart" });
  assert.ok(Math.abs(cost.importKwh - 19) < 1e-9);
  assert.ok(Math.abs(cost.importCost - 19 * 0.1419) < 1e-9);
  assert.equal(cost.assumed, true);
  assert.equal(cost.exportCredit, null); // no feed-in rate: unavailable, never zero
  assert.equal(cost.exportRateConfigured, false);
  assert.equal(cost.net, null);
  const withRate = mod.houseCost({ balance: b, buckets, ctx, exportRates: [{ effective_from: "2000-01-01", offpeak: 0.05, peak: 0.05 }], tz: "Australia/Hobart" });
  assert.equal(withRate.exportCredit, 0);
  assert.ok(Math.abs(withRate.net - cost.importCost) < 1e-9);
  assert.equal(mod.houseCost({ balance: { status: "withheld" }, buckets, ctx, tz: "x" }), null);
});

// ------------------------------------------------------------------ source contracts of the new cards
test("the refinement layer uses targeted recorder and history requests and never polls on a timer", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  const layer = js.slice(js.indexOf("Dashboard refinement layer"));
  assert.ok(!layer.includes("setInterval") && !layer.includes("fetch("));
  assert.deepEqual([...new Set([...layer.matchAll(/type: "((?:history|weather|recorder)\/[a-z_]+)"/g)].map((m) => m[1]))].sort(), ["history/history_during_period", "recorder/statistics_during_period", "weather/subscribe_forecast"]);
  assert.ok(layer.includes('type: "render_template"')); // read only: the same template subscription the markdown card uses
  const services = [...layer.matchAll(/callService\(([^,]+), ([^,]+),/g)].map((m) => `${m[1]}|${m[2]}`);
  assert.deepEqual(services, ["domain|service"]);
  // the doors card has no control of any kind
  const doors = layer.slice(layer.indexOf("class ThermowattDoorsCard"), layer.indexOf("class ThermowattWeatherCard"));
  assert.ok(!doors.includes("callService") && !doors.includes("runAction"));
});

test("the Home page changes nothing by itself: its only direct action is the confirmed override through runAction", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  const page = js.slice(js.indexOf("class ThermowattHomePage"), js.indexOf('if (typeof customElements !== "undefined") {\n  if (!customElements.get("thermowatt-panel-card"))'));
  assert.ok(!page.includes("callService("), "the Home page card makes no direct service call");
  assert.equal(page.split("runAction(").length - 1, 1);
  for (const forbidden of ["callWS", "fetch(", "setInterval", "towel_rail_manual_override"]) assert.ok(!page.includes(forbidden), forbidden);
});

test("a confirmation cannot submit twice or after the control changes or disconnects", async () => {
  const saved = globalThis.document;
  const hosts = fakeDialogDocument();
  const calls = [];
  const hass = { states: { "switch.example": st("off") }, callService: (...args) => calls.push(args) };
  const action = { domain: "switch", service: "turn_on", entity_id: "switch.example", confirm: "Start?" };
  const card = { isConnected: true, _hass: hass };
  let eligible = true;
  const open = () => mod.runAction(hass, action, { card, stillAllowed: () => eligible });
  try {
    const first = open();
    assert.equal(await open(), false);
    assert.equal(hosts.length, 1);
    eligible = false;
    hosts[0].__tw.finish(true);
    assert.equal(await first, false);
    eligible = true;
    const second = open();
    card.isConnected = false;
    hosts[1].__tw.finish(true);
    assert.equal(await second, false);
    card.isConnected = true;
    const third = open();
    hass.states["switch.example"] = st("unavailable");
    hosts[2].__tw.finish(true);
    assert.equal(await third, false);
    assert.deepEqual(calls, []);
  } finally {
    globalThis.document = saved;
  }
});

test("exact-window history is shared within a connection and isolated between connections", async () => {
  mod.clearHistoryCache();
  let calls = 0;
  const connection = {};
  const first = { connection, callWS: async () => { calls += 1; return {}; } };
  const second = { ...first, connection: {} };
  const from = T0;
  const to = from + HOUR;
  await Promise.all([mod.fetchHistory(first, ["a", "b"], from, to), mod.fetchHistory({ ...first }, ["b", "a"], from, to)]);
  assert.equal(calls, 1);
  await mod.fetchHistory(first, ["a", "b"], from, to + 60e3);
  await mod.fetchHistory(second, ["a", "b"], from, to);
  assert.equal(calls, 3);
});

test("cumulative meter changes spanning missing hours or query baselines are unallocated", () => {
  const buckets = mod.toBuckets([
    { start: T0, end: T0 + HOUR, change: 90 },
    { start: T0 + HOUR, end: T0 + 2 * HOUR, change: 0 },
    { start: T0 + 3 * HOUR, end: T0 + 4 * HOUR, change: 12 },
    { start: T0 + 4 * HOUR, end: T0 + 5 * HOUR, change: 2 },
  ], { kind: "energy", factor: 1 }, true);
  assert.deepEqual(buckets.map((bucket) => bucket.unallocated), [true, false, true, false]);
  assert.deepEqual(mod.sumKwh(buckets, T0, T0 + 5 * HOUR), { kwh: 2, count: 2 });
  const daily = mod.dailyMeterEnergy(buckets, T0 + 6 * HOUR);
  assert.equal(daily.at(-1).kwh, 2);
  assert.equal(daily.at(-1).partial, true);
  assert.equal(daily.at(-2).kwh, null);
});

test("duplicate fine buckets cannot fill a missing interval", () => {
  const fine = Array.from({ length: 11 }, (_, i) => ({ start: T0 + i * 300e3, end: T0 + (i + 1) * 300e3, kwh: 0.1 }));
  assert.equal(mod.coverage([...fine, fine[0]], T0, T0 + HOUR, T0 + HOUR).present, 0);
});

test("resolved wall clock dates cannot silently roll over", () => {
  assert.equal(mod.periodBounds("custom", T0, "Australia/Hobart", { from: "2026-11-31", to: "2026-12-01" }), null);
});

test("panel card unsubscribes an in-flight template subscription if disconnected early and resubscribes on reconnect", async () => {
  const PanelCard = globalThis.customElements.get("thermowatt-panel-card");
  const card = new PanelCard();
  card.setConfig({ template: "{{ {} | tojson }}" });
  const resolvers = [];
  let unsubCalls = 0;
  const hass = {
    states: {},
    connection: {
      subscribeMessage: (cb) => new Promise((r) => { resolvers.push({ r, cb }); }),
    },
  };
  card.isConnected = true;
  card.hass = hass;
  // disconnect then immediately reconnect before the first subscribe resolves (e.g. ThermowattPage layout move)
  card.isConnected = false;
  card.disconnectedCallback();
  card.isConnected = true;
  card.connectedCallback();
  assert.equal(resolvers.length, 2);
  resolvers[0].r(() => { unsubCalls += 1; });
  resolvers[1].r(() => { unsubCalls += 1; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(unsubCalls, 1);
  resolvers[1].cb({ result: { title: "System status" } });
  assert.equal(card._model.title, "System status");
  card.isConnected = false;
  card.disconnectedCallback();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(unsubCalls, 2);
});

test("chart card excludes forecast-only entities from history queries and repaints on forecast updates", async () => {
  mod.clearHistoryCache();
  const ChartCard = globalThis.customElements.get("thermowatt-chart-card");
  const card = new ChartCard();
  card._shadow().querySelector = () => null;
  card.setConfig({
    title: "Solar today",
    window: "today",
    lanes: [{
      kind: "lines",
      unit: "W",
      series: [
        { entity: "sensor.solar_power", label: "Actual", color: "solar", type: "area" },
        { entity: "sensor.p_pv_forecast", label: "Forecast", color: "#e0e0e0", type: "step", forecast: { attribute: "forecasts", key: "p_pv_forecast" } },
      ],
    }],
  });
  const queried = [];
  const baseTime = new Date(Date.now() + 3600e3).toISOString();
  const baseTime2 = new Date(Date.now() + 5400e3).toISOString();
  const hass1 = {
    connection: {},
    states: {
      "sensor.p_pv_forecast": {
        state: "1500",
        last_updated: "2026-12-03T01:00:00Z",
        attributes: { unit_of_measurement: "W", forecasts: [{ date: baseTime, p_pv_forecast: 1500 }, { date: baseTime2, p_pv_forecast: 2000 }] },
      },
    },
    callWS: async (msg) => {
      if (msg.type === "history/history_during_period") queried.push(msg.entity_ids);
      return {};
    },
  };
  card.hass = hass1;
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(queried, [["sensor.solar_power"]]);
  const key1 = card._key;
  card.hass = {
    ...hass1,
    states: {
      "sensor.p_pv_forecast": {
        state: "2500",
        last_updated: "2026-12-03T01:15:00Z",
        attributes: { unit_of_measurement: "W", forecasts: [{ date: baseTime, p_pv_forecast: 2500 }, { date: baseTime2, p_pv_forecast: 3000 }] },
      },
    },
  };
  assert.notEqual(card._key, key1);
});

test("power-flow 4-KPI strip switches to 2 columns on narrow mobile containers and charts reserve right axis margin", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  assert.ok(js.includes("@container (max-width:360px){.kpis.k4{grid-template-columns:repeat(2,minmax(0,1fr))}}"));
  const lane = mod.laneSvg({ kind: "lines", unit: "W", series: [{ label: "A", color: "solar", type: "line", points: [] }] }, { width: 320, from: T0, to: T0 + 24 * HOUR, showAxis: true });
  assert.equal(lane.plot.x1, 300);
});

test("tablet polish keeps Home Hot water columns aligned, formats daily KPIs to 2 decimals with baseline alignment, and aligns energy KPIs", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  // Home Hot water .top shares the same 2-column track grid and column-gap as .facts
  assert.ok(js.includes(".top{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:calc(var(--u)*.8);align-items:start}"));
  // Power-flow KPI tiles align values along one bottom baseline with tabular numerals and nowrap
  assert.ok(js.includes(".kpi{min-width:0;display:flex;flex-direction:column;justify-content:space-between;"));
  assert.ok(js.includes("font-variant-numeric:tabular-nums;white-space:nowrap"));
  // Power-flow daily KPI strip renders 2 decimal places while preserving lower-bound and unavailable markers
  const prevDoc = globalThis.document;
  const prevCe = globalThis.customElements;
  const prevWin = globalThis.window;
  const { ThermowattPowerFlowCard } = await (async () => {
    const reg = new Map();
    globalThis.customElements = { get: (n) => reg.get(n), define: (n, c) => reg.set(n, c) };
    globalThis.window = { customCards: [] };
    await import(`../../homeowner/www/thermowatt-power-flow-card.js?kpi_polish=${Date.now()}`);
    return { ThermowattPowerFlowCard: reg.get("thermowatt-power-flow-card") };
  })();
  try {
    const card = new ThermowattPowerFlowCard();
    const sr = { innerHTML: "" };
    card.attachShadow = () => sr;
    card.setConfig({
      solar_entity: "sensor.pv",
      house_entity: "sensor.house",
      grid_entity: "sensor.grid",
      today: { solar: "sensor.solar_today", used: "sensor.used_today", status: "sensor.daily_status", import: "sensor.imp", export: "sensor.exp" },
    });
    const nowIso = new Date().toISOString();
    card._today = { solar: 13.6, import: { kwh: 8.79, incomplete: true }, export: { kwh: 7.45, incomplete: false } };
    card.hass = {
      states: {
        "sensor.pv": { state: "2500", last_updated: nowIso, attributes: { unit_of_measurement: "W" } },
        "sensor.house": { state: "1500", last_updated: nowIso, attributes: { unit_of_measurement: "W" } },
        "sensor.grid": { state: "1000", last_updated: nowIso, attributes: { unit_of_measurement: "W" } },
        "sensor.solar_today": { state: "13.6", last_updated: nowIso, attributes: { unit_of_measurement: "kWh" } },
        "sensor.used_today": { state: "6.01", last_updated: nowIso, attributes: { unit_of_measurement: "kWh" } },
        "sensor.daily_status": { state: "ready", last_updated: nowIso, attributes: {} },
      },
    };
    assert.match(sr.innerHTML, />13\.60<span class="unit">kWh<\/span>/);
    assert.match(sr.innerHTML, />6\.01<span class="unit">kWh<\/span>/);
    assert.match(sr.innerHTML, />≥ 8\.79<span class="unit">kWh<\/span>/);
    assert.match(sr.innerHTML, />7\.45<span class="unit">kWh<\/span>/);
    // Missing values stay an em dash, never 0.00
    card._today = { solar: null, import: null, export: null };
    card.hass = {
      states: {
        ...card._hass.states,
        "sensor.solar_today": { state: "unavailable", last_updated: nowIso, attributes: { unit_of_measurement: "kWh" } },
        "sensor.daily_status": { state: "collecting_first_day", last_updated: nowIso, attributes: {} },
      },
    };
    assert.equal((sr.innerHTML.match(/<div class="val">—<\/div>/g) || []).length, 4);
  } finally {
    globalThis.document = prevDoc;
    globalThis.customElements = prevCe;
    globalThis.window = prevWin;
  }
});
