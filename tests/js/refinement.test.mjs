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
  assert.equal(line.text, "Drying · 1h 13m remaining (automatic)");
  assert.equal((line.text.match(/remaining/g) || []).length, 1);
  assert.equal(line.short, "Heating · 1h 13m left");
  assert.equal(mod.towelLine(towel, left, st("on")).text, "Drying · 1h 13m remaining (requested)"); // manual request
  assert.equal(mod.towelLine(st("off"), st("3h", { remaining_seconds: 10800, waiting_for_off_peak: true }), st("on")).text, "Waiting for off-peak · 3 h to dry");
  assert.equal(mod.towelLine(st("off"), st("0m", { remaining_seconds: 0 }), st("off")).text, "Off");
  assert.equal(mod.towelLine(st("unavailable"), left, st("off")).text, "Status unknown");
  assert.equal(mod.towelLine(st("on", { relay_mismatch: true }), left, st("off")).tone, "warn");
  assert.equal(mod.fanLine(st("on", { summary: "Running — automatic: shower detected" })).text, "Running · automatic: shower detected");
  assert.equal(mod.fanLine(st("unknown")).on, null);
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
  assert.equal(mod.homeMode(753), "two"); assert.equal(mod.homeMode(948), "fit"); // tablet with the sidebar open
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

// ------------------------------------------------------------------ energy money
const TZ = "Australia/Hobart";
const TARIFF = { clock: "standard", utc_offset_hours: 10, peak_windows: [{ days: [0, 1, 2, 3, 4], start: "07:00", end: "10:00" }, { days: [0, 1, 2, 3, 4], start: "16:00", end: "21:00" }] };
const RATES = [{ effective_from: "2026-01-01", offpeak: 0.2, peak: 0.4 }];
const FEED = [{ effective_from: "2026-01-01", offpeak: 0.1, peak: 0.1 }];
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " != " + b);
// hourly buckets of a constant size covering [from, to)
const hourly = (from, to, kwh) => {
  const out = [];
  for (let t = from; t < to; t += HOUR) out.push({ start: t, end: t + HOUR, kwh });
  return out;
};

test("periodCost: net is export credit minus import cost, priced hour by hour at the tariff clock", () => {
  const now = Date.UTC(2026, 11, 2, 3, 30); // Wednesday 14:30 Hobart daylight time (13:30 standard)
  const today = mod.periodBounds("today", now, TZ);
  const hourEnd = Math.floor(now / HOUR) * HOUR;
  const running = [{ start: hourEnd, end: hourEnd + 300e3, kwh: 0.5 }];
  const importBuckets = [...hourly(today.from, hourEnd, 1), ...running];
  const exportBuckets = [...hourly(today.from, hourEnd, 2), { start: hourEnd, end: hourEnd + 300e3, kwh: 0 }];
  const c = mod.periodCost({ importBuckets, exportBuckets, from: today.from, to: today.to, now, tariff: TARIFF, rates: RATES, exportRates: FEED, timeZone: TZ });
  // local midnight is 23:00 standard time on Tuesday: completed hours 23, 0..12 standard = 14, of which 07-10 are peak
  near(c.importKwh, 14.5); // the hour in progress is included
  near(c.importCost, 11 * 0.2 + 3 * 0.4 + 0.5 * 0.2);
  near(c.exportCredit, 28 * 0.1);
  near(c.net, c.exportCredit - c.importCost);
  assert.equal(c.missingHours, 0);
  assert.equal(c.assumed, false);
});

test("periodCost: days add up to the week, across the daylight saving change", () => {
  const now = Date.UTC(2026, 9, 7, 2, 0); // Wed 7 Oct 2026; daylight saving began on Sunday 4 Oct
  const week = mod.periodBounds("lastweek", now, TZ);
  assert.equal(week.to - week.from, 7 * 24 * HOUR - HOUR); // 167 h
  assert.equal(mod.periodBounds("thisweek", now, TZ).from, week.to);
  const buckets = hourly(week.from, week.to, 1);
  const cost = (from, to) => mod.periodCost({ importBuckets: buckets, exportBuckets: buckets, from, to, now, tariff: TARIFF, rates: RATES, exportRates: FEED, timeZone: TZ });
  let day = week.from;
  let sum = 0;
  let hours = 0;
  for (let i = 0; i < 7; i += 1) {
    const next = mod.shiftDay(day, 1, TZ);
    const c = cost(day, next);
    sum += c.net;
    hours += c.importKwh;
    day = next;
  }
  assert.equal(hours, 167);
  near(sum, cost(week.from, week.to).net);
});

test("periodCost: gaps are flagged, missing sides stay unknown and nothing becomes zero", () => {
  const now = Date.UTC(2026, 11, 2, 3, 0);
  const y = mod.periodBounds("yesterday", now, TZ);
  const gappy = hourly(y.from, y.to, 1).filter((_, i) => i !== 5 && i !== 6);
  const base = { from: y.from, to: y.to, now, tariff: TARIFF, rates: RATES, exportRates: FEED, timeZone: TZ };
  const c = mod.periodCost({ ...base, importBuckets: gappy, exportBuckets: hourly(y.from, y.to, 0) });
  assert.equal(c.missingHours, 2);
  assert.equal(c.exportCredit, 0); // a recorded zero is a real zero
  const none = mod.periodCost({ ...base, importBuckets: [], exportBuckets: null });
  assert.deepEqual([none.importKwh, none.importCost, none.exportCredit, none.net], [null, null, null, null]);
  const unpriced = mod.periodCost({ ...base, importBuckets: gappy, exportBuckets: gappy, exportRates: null });
  assert.equal(unpriced.exportCredit, null);
  assert.equal(unpriced.net, null);
  assert.ok(unpriced.importCost > 0);
});

test("resolveRates uses the controller's prices only while its tariff checks hold, confirmed from today only", () => {
  const live = { offpeak: "number.off", peak: "number.peak", feed_in: "sensor.feed", requires: { "sensor.verified": "verified" } };
  const states = { "number.off": { state: "0.17" }, "number.peak": { state: "0.36" }, "sensor.feed": { state: "0.09" }, "sensor.verified": { state: "verified" } };
  const now = Date.UTC(2026, 11, 2, 3, 0);
  const ok = mod.resolveRates(states, { rates: [], live_rates: live }, now, TZ);
  assert.deepEqual(ok.rates, [{ effective_from: "2026-12-02", offpeak: 0.17, peak: 0.36 }]);
  assert.equal(ok.exportRates[0].offpeak, 0.09);
  assert.equal(mod.ratesAt(now, ok.rates, TZ).assumed, false);
  assert.equal(mod.ratesAt(now - 24 * HOUR, ok.rates, TZ).assumed, true);
  const unverified = mod.resolveRates({ ...states, "sensor.verified": { state: "unverified" } }, { live_rates: live }, now, TZ);
  assert.equal(unverified.rates, null);
  assert.equal(unverified.exportRates, null);
  assert.match(unverified.reason, /sensor\.verified is unverified/);
  const offline = mod.resolveRates({ ...states, "number.peak": { state: "unavailable" } }, { live_rates: live }, now, TZ);
  assert.equal(offline.rates, null);
  // with a dated import list, an unreadable controller import price withholds nothing and hides no disagreement
  const listed = mod.resolveRates({ ...states, "number.peak": { state: "unavailable" } }, { rates: RATES, live_rates: live }, now, TZ);
  assert.deepEqual([listed.rates, listed.exportRates[0].offpeak, listed.exportReason], [RATES, 0.09, null]);
  const otherClock = mod.resolveRates({ ...states, "sensor.verified": { state: "unverified" } }, { rates: RATES, live_rates: live }, now, TZ);
  assert.equal(otherClock.notes.length, 1);
  const dated = mod.resolveRates(states, { rates: RATES, live_rates: live }, now, TZ);
  // a price changed on the controller applies from today, marked unconfirmed; earlier days keep the record
  assert.equal(mod.ratesAt(now, dated.rates, TZ).peak, 0.36);
  assert.equal(mod.ratesAt(now, dated.rates, TZ).assumed, true);
  assert.deepEqual(mod.ratesAt(now - 24 * HOUR, dated.rates, TZ), mod.ratesAt(now - 24 * HOUR, RATES, TZ));
  assert.match(dated.notes.join(" "), /controller's price has changed/);
  assert.match(dated.shortNote, /record it/);
  // a record dated today is the owner's statement and is kept
  const today = [{ effective_from: "2026-12-02", offpeak: 0.2, peak: 0.4 }];
  const kept = mod.resolveRates(states, { rates: today, live_rates: live }, now, TZ);
  assert.equal(mod.ratesAt(now, kept.rates, TZ).peak, 0.4);
  assert.match(kept.shortNote, /differs/);
});

test("supply charges count every started local day, and are absent unless configured", () => {
  const now = Date.UTC(2026, 11, 2, 3, 0);
  const week = mod.periodBounds("thisweek", now, TZ);
  assert.equal(mod.supplyCharge(undefined, week.from, week.to, now, TZ), null);
  const s = mod.supplyCharge([{ effective_from: "2026-01-01", per_day: 1.25 }], week.from, week.to, now, TZ);
  assert.equal(s.days, 3); // Monday, Tuesday and today
  near(s.total, 3.75);
  assert.equal(s.assumed, false);
  const day = mod.supplyCharge([{ effective_from: "2026-01-01", per_day: 1.2 }], now - 24 * HOUR, now, now, TZ);
  near(day.total, 1.2); // the last 24 hours are one day's charge, not one for each date they touch
});

test("signed money: spent is negative, earned positive, unknown is a dash", () => {
  assert.equal(mod.fmtSigned(-1.2), "−$1.20");
  assert.equal(mod.fmtSigned(0.454), "+$0.45");
  assert.equal(mod.fmtSigned(-0.001), "$0.00");
  assert.equal(mod.fmtSigned(2, true), "≈+$2.00");
  assert.equal(mod.fmtSigned(null), "—");
  assert.equal(mod.moneyClass(-1), "neg");
  assert.equal(mod.moneyClass(1), "pos");
  assert.equal(mod.moneyClass(null), "");
});

test("loadHouseCost reads only the recorder and agrees with periodCost for today and yesterday", async () => {
  const now = Date.UTC(2026, 11, 2, 3, 0);
  const y = mod.periodBounds("yesterday", now, TZ);
  const rows = (from, to, step, change) => {
    const out = [];
    for (let t = from; t < to; t += step) out.push({ start: t, end: t + step, change });
    return out;
  };
  const calls = [];
  const hass = {
    states: {},
    callWS: async (msg) => {
      calls.push(msg.type);
      if (msg.type === "recorder/get_statistics_metadata") return msg.statistic_ids.map((id) => ({ statistic_id: id, statistics_unit_of_measurement: "kWh", has_sum: true }));
      const from = Date.parse(msg.start_time);
      const to = Math.min(Date.parse(msg.end_time), now);
      const step = msg.period === "hour" ? HOUR : 300e3;
      return Object.fromEntries(msg.statistic_ids.map((id) => [id, rows(from, to, step, (id === "sensor.i" ? 1 : 2) * (step / HOUR))]));
    },
  };
  const out = await mod.loadHouseCost(hass, { import: "sensor.i", export: "sensor.e", tariff: TARIFF, rates: RATES, export_rates: FEED, timezone: TZ }, now);
  near(out.yesterday.importKwh, 24);
  near(out.yesterday.exportCredit, 48 * 0.1);
  near(out.today.importKwh, (now - y.to) / HOUR);
  near(out.today.net, out.today.exportCredit - out.today.importCost);
  assert.deepEqual([...new Set(calls)].sort(), ["recorder/get_statistics_metadata", "recorder/statistics_during_period"]);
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
  // Besides the configured actions, only the hot water override and holiday card calls services, all through one
  // function that refuses anything but the integration's own five actions.
  assert.deepEqual([...services].sort(), ['"thermann_shadow"|service', "domain|service"]);
  assert.ok(layer.includes('const HOT_WATER_ACTIONS = ["start_override", "schedule_override", "cancel_override", "set_holiday", "cancel_holiday"];'));
  assert.ok(layer.includes("if (!HOT_WATER_ACTIONS.includes(service)) throw"));
  // the doors card has no control of any kind
  const doors = layer.slice(layer.indexOf("class ThermowattDoorsCard"), layer.indexOf("class ThermowattWeatherCard"));
  assert.ok(!doors.includes("callService") && !doors.includes("runAction"));
});

test("the Home page changes nothing by itself: every action goes through runPlan", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
  const page = js.slice(js.indexOf("class ThermowattHomePage"), js.indexOf('if (typeof customElements !== "undefined") {\n  if (!customElements.get("thermowatt-panel-card"))'.replace("\n", js.includes("\r\n") ? "\r\n" : "\n")));
  assert.ok(page.length > 1000);
  assert.ok(!page.includes("callService(") && !page.includes("sendDashboardService("), "no direct service call");
  assert.deepEqual([page.split("runPlan(").length - 1, page.split("runAction(").length - 1], [1, 0]);
  for (const forbidden of ["callWS(", "fetch(", "towel_rail_manual_override"]) assert.ok(!page.includes(forbidden), forbidden);
  // the one timer only redraws the tiles (countdowns); it can never act
  assert.deepEqual(page.match(/setInterval\(\(\) => \{[^}]*\}/g)?.map((t) => t.replace(/\s+/g, " ")), ["setInterval(() => { if (this._built && this._hass) this._updateTiles(); }"]);
  assert.equal(page.split("setInterval").length - 1, 1);
});

test("a question offers its actions, and only the one chosen is sent, with what it means by then", async () => {
  const saved = globalThis.document;
  const hosts = fakeDialogDocument();
  mod.clearPending();
  const calls = [];
  const said = [];
  const states = { "switch.fan": st("on") };
  const card = { isConnected: true, dispatchEvent: (e) => said.push(e.detail.message), _hass: { states, callService: async (...args) => void calls.push(args) } };
  let minutes = 24;
  const option = (id) => ({ id, label: id, action: { domain: "tapo_smart_controller", service: id === "stop" ? "stop_fan" : "run_fan", entity_id: "switch.fan", data: { entity_id: "switch.fan", ...(id === "stop" ? {} : { minutes }) } } });
  const plan = (hass) => (hass.states["switch.fan"].state === "on"
    ? { key: "fan", signature: "on", ask: { title: "Fan", text: "Damp.", options: [option("stop"), option("more")] } }
    : { key: "fan", signature: "off", action: { domain: "switch", service: "turn_on", entity_id: "switch.fan" } });
  try {
    const cancelled = mod.runPlan(card, plan);
    hosts.at(-1).__tw.finish(false);
    assert.equal(await cancelled, false);
    const adjusted = mod.runPlan(card, plan);
    minutes = 23; // a minute passed while the question was open
    hosts.at(-1).__tw.finish(1);
    assert.equal(await adjusted, true);
    assert.deepEqual(calls, [["tapo_smart_controller", "run_fan", { entity_id: "switch.fan", minutes: 23 }]]);
    mod.clearPending();
    const late = mod.runPlan(card, plan);
    states["switch.fan"] = st("off"); // it stopped by itself: the answer no longer fits
    hosts.at(-1).__tw.finish(true);
    assert.equal(await late, false);
    assert.equal(calls.length, 1);
    assert.match(said.at(-1), /state changed while the question was open/);
    // the room became damp while the question was open: the same button now says "Stop anyway", so it is asked again
    states["switch.fan"] = st("on");
    let label = "Stop the fan";
    const damp = (hass) => { const p = plan(hass); p.ask.options[0].label = label; return p; };
    const asked = mod.runPlan(card, damp);
    label = "Stop anyway";
    hosts.at(-1).__tw.finish(true);
    await new Promise((done) => setTimeout(done, 5));
    assert.equal(calls.length, 1);
    assert.match(hosts.at(-1).__tw.root.innerHTML, /Stop anyway/);
    hosts.at(-1).__tw.finish(false);
    assert.equal(await asked, false);
    const why = mod.runPlan(card, () => ({ key: "fan", signature: "x", explain: { title: "Fan", text: "Offline.", options: [] } }));
    assert.doesNotMatch(hosts.at(-1).__tw.root.innerHTML, /class="ok"/); // nothing to press but Close
    hosts.at(-1).__tw.finish(false);
    assert.equal(await why, false);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.document = saved;
    mod.clearPending();
  }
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

test("tablet polish formats daily KPIs to 2 decimals with baseline alignment, and aligns energy KPIs", async () => {
  const fs = await import("node:fs");
  const js = fs.readFileSync(new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url), "utf8");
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

// ----------------------------------------------------------------------------- confirmed tariff and records
const TARIFF_93 = { offpeak: 0.1702, peak: 0.361878 };

test("a 30-day billing period is priced to the cent with the confirmed Aurora rates (made-up usage)", () => {
  const cents = (value) => Math.round(value * 100) / 100;
  const peak = cents(100 * TARIFF_93.peak);
  const offpeak = cents(600 * TARIFF_93.offpeak);
  const credit = cents(500 * 0.09276);
  const supply = mod.supplyCharge([{ effective_from: "2026-11-04", per_day: 1.723469 }], mod.startOfLocalDay(Date.UTC(2026, 10, 4, 0), TZ), mod.startOfLocalDay(Date.UTC(2026, 11, 4, 0), TZ), Date.UTC(2026, 11, 20), TZ);
  assert.deepEqual([peak, offpeak, credit], [36.19, 102.12, 46.38]);
  assert.deepEqual([supply.days, cents(supply.total), supply.assumed], [30, 51.7, false]);
  assert.deepEqual([cents(peak + offpeak - credit), cents(peak + offpeak - credit + cents(supply.total))], [91.93, 143.63]);
});

test("days before the first confirmed date are estimates, never confirmed history", () => {
  const rates = [{ effective_from: "2026-11-04", ...TARIFF_93 }];
  assert.equal(mod.ratesAt(Date.UTC(2026, 10, 2, 3), rates, TZ).assumed, true);
  assert.equal(mod.ratesAt(Date.UTC(2026, 10, 4, 3), rates, TZ).assumed, false);
  const supply = mod.supplyCharge([{ effective_from: "2026-11-04", per_day: 1.723469 }], mod.startOfLocalDay(Date.UTC(2026, 10, 1, 3), TZ), mod.startOfLocalDay(Date.UTC(2026, 11, 1, 3), TZ), Date.UTC(2026, 11, 20), TZ);
  assert.deepEqual([supply.days, supply.assumed], [30, true]);
});

const store = (initial) => {
  const calls = [];
  let value = initial;
  return {
    calls,
    get value() { return value; },
    hass: {
      callWS: async (message) => {
        calls.push(message.type);
        if (message.type === "frontend/set_system_data") value = message.value;
        return { value };
      },
    },
  };
};
const record = { effective_from: "2027-07-01", peak: 0.4, offpeak: 0.2, feed_in: 0.08, supply: 1.8 };
const seeded = {
  tariff_store: true,
  rates: [{ effective_from: "2026-11-04", ...TARIFF_93 }],
  export_rates: [{ effective_from: "2026-11-04", offpeak: 0.09276, peak: 0.09276 }],
  daily_supply_charge: [{ effective_from: "2026-11-04", per_day: 1.723469 }],
};

test("a recorded tariff change applies from its date and leaves earlier prices alone", async () => {
  const s = store(null);
  await mod.saveTariffRecord(s.hass, record.effective_from, record);
  await mod.saveTariffRecord(s.hass, "2028-07-01", { ...record, effective_from: "2028-07-01", peak: 0.5 });
  await mod.saveTariffRecord(s.hass, record.effective_from, { ...record, peak: 0.41 }); // same date: replaced
  assert.deepEqual(s.value.records.map((r) => [r.effective_from, r.peak]), [["2027-07-01", 0.41], ["2028-07-01", 0.5]]);
  const out = await mod.withRecordedTariff(s.hass, seeded);
  assert.equal(mod.ratesAt(Date.UTC(2027, 5, 1), out.config.rates, TZ).peak, TARIFF_93.peak);
  assert.equal(mod.ratesAt(Date.UTC(2027, 7, 1), out.config.rates, TZ).peak, 0.41);
  assert.deepEqual(mod.tariffHistory(out.config).map((h) => [h.date, h.peak, h.feed_in, h.supply]), [
    ["2026-11-04", TARIFF_93.peak, 0.09276, 1.723469], ["2027-07-01", 0.41, 0.08, 1.8], ["2028-07-01", 0.5, 0.08, 1.8],
  ]);
  await mod.saveTariffRecord(s.hass, "2028-07-01", null);
  assert.deepEqual(s.value.records.map((r) => r.effective_from), ["2027-07-01"]);
});

test("an unreadable record store never overwrites history, and unusable records are ignored", async () => {
  const hass = { callWS: async (m) => { if (m.type === "frontend/get_system_data") throw new Error("offline"); throw new Error("must not write"); } };
  await assert.rejects(mod.saveTariffRecord(hass, record.effective_from, record), /offline/);
  const out = await mod.withRecordedTariff(hass, seeded);
  assert.deepEqual([out.config, out.error], [seeded, true]);
  assert.equal(mod.tariffRecord({ ...record, peak: "" }), null);
  assert.equal(mod.tariffRecord({ ...record, effective_from: "2027-02-30" }), null);
  assert.equal(mod.tariffRecord({ ...record, supply: -1 }), null);
  const bad = store({ version: 1, records: [{ effective_from: "2027-07-01", peak: "x" }] });
  assert.deepEqual((await mod.withRecordedTariff(bad.hass, seeded)).records, []);
  assert.deepEqual((await mod.withRecordedTariff(bad.hass, { rates: seeded.rates })).records, []);
  assert.equal(bad.calls.length, 1); // a configuration without a record store never asks for it
});

test("the schedule is written in standard time with the daylight saving clock times", () => {
  const text = mod.scheduleText({ clock: "standard", peak_windows: [{ days: [0, 1, 2, 3, 4], start: "07:00", end: "10:00" }, { days: [0, 1, 2, 3, 4], start: "16:00", end: "21:00" }] });
  assert.match(text, /Monday to Friday 07:00–10:00 and 16:00–21:00 standard time/);
  assert.match(text, /08:00–11:00 and 17:00–22:00 on the clock/);
  assert.match(text, /weekends are off-peak/);
});

test("a controller still holding an older recorded price never undoes a newer record", () => {
  const live = { offpeak: "number.off", peak: "number.peak", feed_in: "sensor.feed", requires: {} };
  const states = { "number.off": { state: "0.1702" }, "number.peak": { state: "0.361878" }, "sensor.feed": { state: "0.09276" } };
  const rates = [{ effective_from: "2026-11-04", ...TARIFF_93 }, { effective_from: "2027-07-01", offpeak: 0.2, peak: 0.4 }];
  const day = Date.UTC(2027, 6, 2, 3);
  const out = mod.resolveRates(states, { rates, live_rates: live }, day, TZ);
  assert.equal(mod.ratesAt(day, out.rates, TZ).peak, 0.4);
  assert.match(out.shortNote, /differs/);
  const fresh = mod.resolveRates({ ...states, "number.peak": { state: "0.45" } }, { rates, live_rates: live }, day, TZ);
  assert.equal(mod.ratesAt(day, fresh.rates, TZ).peak, 0.45); // a genuinely new controller price
});

test("overlapping record changes are written one after another, and an unknown store is left alone", async () => {
  let value = { version: 1, records: [{ ...record, effective_from: "2027-01-01" }, { ...record, effective_from: "2027-02-01" }] };
  const hass = {
    callWS: async (message) => {
      await new Promise((r) => setTimeout(r, 5));
      if (message.type === "frontend/set_system_data") value = message.value;
      return { value };
    },
  };
  await Promise.all([mod.saveTariffRecord(hass, "2027-01-01", null), mod.saveTariffRecord(hass, "2027-02-01", null)]);
  assert.deepEqual(value.records, []);
  const odd = store({ version: 2, entries: [] });
  await assert.rejects(mod.saveTariffRecord(odd.hass, record.effective_from, record), /unexpected format/);
  assert.deepEqual(odd.value, { version: 2, entries: [] });
});

test("the controller's settings are fingerprinted, and the form reads the price held now", () => {
  const config = { live_rates: { offpeak: "number.off", peak: "number.peak", feed_in: "sensor.feed", requires: { "sensor.ok": "verified" } } };
  const states = { "number.off": { state: "0.17" }, "number.peak": { state: "0.36" }, "sensor.feed": { state: "0.09" }, "sensor.ok": { state: "verified" } };
  const before = mod.liveSignature({ states }, config);
  assert.notEqual(mod.liveSignature({ states: { ...states, "number.peak": { state: "0.4" } } }, config), before);
  assert.equal(mod.liveSignature({ states }, {}), "");
  assert.equal(mod.livePrice({ states }, "number.peak", 1), 0.36);
  assert.equal(mod.livePrice({ states: { "number.peak": { state: "unavailable" } } }, "number.peak", 1), 1);
  assert.equal(mod.livePrice({ states }, undefined, 1), 1);
});

test("a bathroom shows the shower, then the drying, and the last fan run when the controller publishes it", () => {
  const status = (attributes) => ({ state: "x", attributes });
  assert.equal(mod.showerStage(true, status({ bathroom_status: "shower" })).text, "Shower");
  assert.equal(mod.showerStage(true, status({ bathroom_status: "drying" })).text, "Drying");
  assert.equal(mod.showerStage(false, status({ bathroom_status: "drying" })).text, "No shower detected");
  assert.equal(mod.showerStage(null, undefined).text, "Shower unknown");
  const now = Date.parse("2026-12-28T02:00:00Z"); // 13:00 in Hobart
  const run = { started_at: "2026-12-27T20:00:00+00:00", minutes: 30.2, reason: "Room dry" };
  assert.equal(mod.lastFanRun(status({ last_run: run }), now), "07:00 · 30 min · Room dry");
  assert.equal(mod.lastFanRun(status({ last_run: { ...run, started_at: "2026-12-26T20:00:00+00:00", minutes: 0.4 } }), now), "Sun 07:00 · under 1 min · Room dry");
  assert.equal(mod.lastFanRun(status({}), now), null); // Controller 0.4.4
  assert.equal(mod.lastFanRun(undefined, now), null);
});

test("after a light was switched by hand: how long it stays so, with one press to change it", async () => {
  mod.clearPending();
  const said = [];
  const view = { automation: "lamps", enabled: true, blocked: null, schedules: [], next_change: { at: "2099-01-01T00:00:00Z" }, lights: [{ entity_id: "light.a", override: null }] };
  const states = { "light.a": st("on"), "sensor.lamps": { state: "Evening", attributes: view } };
  const card = {
    isConnected: true, dispatchEvent: (e) => said.push(e.detail),
    _hass: { states, callService: async () => void (view.lights[0].override = { on: false, hold: "next_change", until: null, source: "dashboard", waiting_for_room: false }) },
  };
  await mod.runPlan(card, (hass) => mod.lightPlan(hass, { lamps: "sensor.lamps" }, "light.a", "Dining light"));
  assert.equal(said.length, 0); // never before the controller has confirmed it
  await new Promise((done) => setTimeout(done, 700));
  assert.match(said[0].message, /^Dining light stays off until 1 Jan \d\d:\d\d\.$/);
  assert.equal(said[0].action.text, "Change");
  assert.equal(said.length, 1);
  mod.clearPending();
});
