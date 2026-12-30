import test from "node:test";
import assert from "node:assert/strict";
import {
  matchedUsage, toBuckets, mergeBuckets, boostWindows, boostMeter, boostDays, boostHtml,
} from "../../homeowner/www/thermowatt-power-flow-card.js";

const hour = 3600000;
const bucket = (h, kwh) => ({ start: h * hour, end: (h + 1) * hour, kwh });
const series = (...values) => values.map((kwh, i) => bucket(i, kwh));
function sample() {
  return {
    from: 0, to: 3 * hour, now: 2.5 * hour,
    house: { solar: "pv", import: "in", export: "out", battery_present: false },
    sources: { solar: { buckets: series(2, 2, 5) }, import: { buckets: series(1, 1, 10) }, export: { buckets: series(1, 1, 0) } },
    devices: [{ entityId: "plug", deviceId: "a", buckets: series(1, 1, 10) }],
  };
}

test("Other matches household and devices on identical completed hours, including compile delay", () => {
  const a = sample();
  const u = matchedUsage(a);
  assert.deepEqual([u.H, u.M, u.U, u.pct, u.hours, u.values.get("a")], [4, 2, 2, 50, 2, 1 + 1]);
  assert.equal(matchedUsage({ ...a, now: 1.05 * hour }).reason, "Collecting data");
  assert.equal(matchedUsage({ ...a, now: 1.2 * hour }).U, 1);
  a.devices[0].buckets = [bucket(1, 0.4)];
  const partial = matchedUsage(a);
  assert.deepEqual([partial.H, partial.M, partial.U, partial.partial, partial.expected], [2, 0.4, 1.6, true, 2]);
  a.sources.import.buckets = [bucket(0, 0.4)];
  assert.equal(matchedUsage(a).reason, "Incomplete data");
});

test("a negative reset, missing history, unsupported meters or repeated identities cannot manufacture Other", () => {
  const a = sample();
  for (const key of ["deviceId", "entityId"]) {
    const repeat = { entityId: "second", deviceId: "b", buckets: series(0, 0), [key]: a.devices[0][key] };
    assert.equal(matchedUsage({ ...a, devices: [...a.devices, repeat] }).U, null);
  }
  assert.equal(matchedUsage({ ...a, unsupported: 1 }).U, null);
  assert.equal(matchedUsage({ ...a, devices: [] }).U, null);
  assert.equal(matchedUsage({ ...a, house: { ...a.house, import: "plug" } }).U, null);
  assert.equal(matchedUsage({ ...a, house: { ...a.house, battery_present: true } }).U, null);
  a.devices[0].buckets = toBuckets([0, -3, 5].map((change, h) => ({ ...bucket(h, 0), change })), { kind: "energy", factor: 1 }, true);
  assert.equal(matchedUsage({ ...a, from: hour, now: 4 * hour }).U, null);
  a.devices[0].buckets = series(2.01, 2);
  assert.equal(matchedUsage(a).rounded, true);
  assert.equal(matchedUsage(a).U, 0);
  a.devices[0].buckets = series(3, 2);
  assert.match(matchedUsage(a).reason, /exceed/);
  assert.equal(matchedUsage(a).U, null);
});

test("complete five minute rows count once and missing subintervals are not zeros", () => {
  const a = sample();
  const fine = Array.from({ length: 12 }, (_, i) => ({ start: i * 300000, end: (i + 1) * 300000, kwh: 0.125 }));
  a.devices[0].buckets = mergeBuckets([bucket(1, 1)], fine);
  assert.equal(matchedUsage(a).U, 1.5);
  a.devices[0].buckets = mergeBuckets(series(1, 1), fine);
  assert.equal(matchedUsage(a).U, 2);
  a.devices[0].buckets = fine.slice(1);
  assert.equal(matchedUsage(a).U, null);
});

test("short and long Hobart days reconcile 23 and 25 hours separately", () => {
  for (const [date, next, count] of [["2026-10-04T00:00+10:00","2026-10-05T00:00+11:00",23], ["2026-04-05T00:00+11:00","2026-04-06T00:00+10:00",25]]) {
    const from = Date.parse(date), to = Date.parse(next);
    const a = sample();
    for (const d of [...Object.values(a.sources), ...a.devices]) d.buckets = Array.from({ length: count }, (_, i) => bucket(from / hour + i, d === a.devices[0] ? 0.25 : 1));
    assert.equal(matchedUsage({ ...a, from, to, now: to + hour }).U, count * 0.75);
  }
});

const begin = Date.parse("2026-12-29T08:00:00+11:00");
const at = (s, seconds = -60) => ({ s: String(s), t: begin + seconds * 1000 });
const cfg = {
  energyFactor: 1, powerFactor: 1, pvFactor: 1, gridFactor: 1, batteryFree: true,
  timezone: "Australia/Hobart", tariff: { clock: "standard", peak_windows: [{ days: [1], start: "07:00", end: "10:00" }] },
  rates: [{ effective_from: "2026-01-01", peak: 0.4, offpeak: 0.2 }],
  exportRates: [{ effective_from: "2026-01-01", peak: 0.1, offpeak: 0.1 }],
};
const control = () => ({
  status: [at("WAITING"), at("ACTIVE", 0), at("WAITING", 60)], operating: [at("automatic")],
  wanted: [at("storage")], mode: [at("Manual")], target: [at(70)], temp: [at(54), at(58, 30)],
  command: [at("Manual:70@62", 0)], sent: [at(new Date(begin - 15000).toISOString(), 0)], result: [at("confirmed")],
});
const meter = () => ({ power: [at(3000, 0)], energy: [at(50, 0), at(50.05, 60)], grid: [at(600, 0)], pv: [at(5700, 0)] });
const minute = (m, config = cfg) => boostMeter(m, begin, begin + 60000, config);
const close = (x, y) => assert.ok(Number.isFinite(x) && Math.abs(x - y) < 1e-9, `${x} != ${y}`);

test("a request, a confirmed session, an adopted session and heating are distinct", () => {
  const s = control();
  const windows = (changes) => boostWindows({ ...s, ...changes }, begin - 5000, begin + 120000);
  assert.deepEqual(windows({ status: [at("WAITING")] }), []);
  assert.deepEqual(windows({ operating: [at("guest")] }), []);
  assert.deepEqual(windows({ target: [at(62)] }), []);
  assert.deepEqual(windows({ wanted: [at("normal_storage")] }), []);
  assert.equal(windows({ command: [at("Manual:70@62", -900)] })[0].confirmed, false);
  assert.equal(windows({ status: [at("ACTIVE")] })[0].started, false);
  const w = windows({});
  assert.equal(w[0].confirmed, true);
  const days = boostDays(s, w, begin + hour, cfg);
  assert.equal(days.length, 8);
  assert.deepEqual([days[0].starts, days[0].high, days[0].seconds], [1, 58, null]);
  assert.match(boostHtml(days), /1 start/);
  w[0].meter = { ...meter(), power: [at(0, 0)], energy: [at(50, 0), at(50, 60)] };
  assert.equal(boostDays(s, w, begin + hour, cfg)[0].seconds, 0);
});

test("the dedicated circuit is the cap, imports are marginal, prices include lost exports and peak cost", () => {
  const r = minute(meter());
  assert.equal(r.seconds, 60);
  close(r.kwh, 0.05);
  close(r.solar, 0.04);
  close(r.grid, 0.01);
  close(r.benefit, 0.04 * 0.1 - 0.01 * 0.2);
  close(minute({ ...meter(), grid: [at(-3000, 0)] }).solar, 0.05);
  close(minute({ ...meter(), grid: [at(7000, 0)] }).benefit, -0.01);
  close(minute({ ...meter(), grid: [at(-600, 0)] }, { ...cfg, exportPositive: true }).grid, 0.01);
  assert.equal(minute(meter(), { ...cfg, rates: [] }).benefit, null);
  assert.equal(minute(meter(), { ...cfg, batteryFree: false }).solar, null);
});

test("clip partial minutes, reject resets and stale or contradictory measurements", () => {
  close(boostMeter(meter(), begin + 30000, begin + 60000, cfg).kwh, 0.025);
  assert.equal(minute({ ...meter(), energy: [at(50, 0), at(1, 60)] }), null);
  assert.equal(minute({ ...meter(), power: [at("unavailable", 0)] }), null);
  assert.equal(minute({ ...meter(), power: [at(0)] }), null);
  assert.equal(minute({ ...meter(), grid: [at(0, -150)] }).solar, null);
  assert.equal(minute({ ...meter(), pv: [at(25, 0)] }).benefit, null);
  assert.equal(minute({ ...meter(), grid: [] }).grid, null);
  assert.equal(minute({ ...meter(), energy: [] }), null);
});

test("a target dropout cannot turn one activation or one command into two", () => {
  const s = { ...control(), target: [at(70), at("unknown", 0.5), at(70, 1.4)] };
  const w = boostWindows(s, begin - 5000, begin + 120000);
  assert.equal(w.length, 2);
  assert.deepEqual(w.map(({ started, confirmed }) => [started, confirmed]), [[true, true], [false, false]]);
  for (const win of w) win.meter = meter();
  const today = boostDays(s, w, begin + hour, cfg)[0];
  assert.deepEqual([today.history, today.starts, today.confirmed, today.seconds, today.kwh], [false, 1, 1, null, null]);
  const bounce = { ...control(), status: [at("WAITING"), at("ACTIVE", 0), at("STOPPING", 1), at("ACTIVE", 2)] };
  const resumed = boostWindows(bounce, begin - 5000, begin + 120000);
  assert.equal(resumed.filter((win) => win.started).length, 2);
  assert.equal(resumed.filter((win) => win.confirmed).length, 1);
});
