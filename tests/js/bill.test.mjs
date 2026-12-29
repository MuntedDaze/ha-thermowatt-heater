/** The estimated electricity bill: one calculation for the Home and Energy pages. All usage here is made up. */
import test from "node:test";
import assert from "node:assert/strict";

const mod = await import("../../homeowner/www/thermowatt-power-flow-card.js");
const TZ = "Australia/Hobart";
const HOUR = 3600e3;
const FIVE = 300e3;
const TARIFF = { clock: "standard", utc_offset_hours: 10, peak_windows: [{ days: [0, 1, 2, 3, 4], start: "07:00", end: "10:00" }, { days: [0, 1, 2, 3, 4], start: "16:00", end: "21:00" }] };
const RATES = [{ effective_from: "2023-01-01", offpeak: 0.1702, peak: 0.361878 }];
const FEED = [{ effective_from: "2023-01-01", offpeak: 0.09276, peak: 0.09276 }];
const SUPPLY = [{ effective_from: "2023-01-01", per_day: 1.723469 }];
const near = (a, b, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not ${b}`);
const at = (text) => mod.zoneInstant(text.slice(0, 10), text.slice(11), TZ).at;
const hours = (from, to, kwh, step = HOUR) => {
  const out = [];
  for (let t = from; t < to; t += step) out.push({ start: t, end: t + step, kwh: typeof kwh === "function" ? kwh(t) : kwh, checked: true, unallocated: false });
  return out;
};
const bill = (extra) => mod.billFor({ tariff: TARIFF, rates: RATES, exportRates: FEED, supplySchedule: SUPPLY, timeZone: TZ, ...extra });
/** The bill of a period, with hourly records from `began` to `now`. */
const period = (key, now, { began, imp = 1, exp = 0.5, custom, ...extra } = {}) => {
  const b = mod.periodBounds(key, now, TZ, custom);
  const from = began ?? b.from - 48 * HOUR;
  return bill({ from: b.from, to: b.to, now, importBuckets: hours(from, Math.floor(now / HOUR) * HOUR, imp), exportBuckets: hours(from, Math.floor(now / HOUR) * HOUR, exp), ...extra });
};

test("a bill is import charges minus export credit plus one full supply charge a day", () => {
  // Saturday 5 December 2026: all off-peak
  const b = period("yesterday", at("2026-12-06 09:00"));
  near(b.importCost, 24 * 0.1702);
  near(b.exportCredit, 12 * 0.09276);
  near(b.supply.total, 1.723469);
  near(b.total, 24 * 0.1702 - 12 * 0.09276 + 1.723469);
  assert.deepEqual([b.missingHours, b.recordedFrom, b.supplyOnly, b.totalAssumed], [0, null, false, false]);
});

test("more export than import is a credit, and is shown as one", () => {
  const b = period("yesterday", at("2026-12-06 09:00"), { imp: 0.1, exp: 3 });
  assert.ok(b.total < 0);
  const home = mod.homeMoney({ today: b, yesterday: b });
  assert.match(home.items[0].text, /^−\$\d+\.\d\d$/);
  assert.equal(home.items[0].cls, "pos");
  assert.match(home.items[0].sub, /in credit/);
  assert.equal(mod.fmtBill(-0.001), "$0.00");
  assert.equal(mod.fmtBill(1.005, true), "≈$1.00");
});

test("just after midnight the bill is the supply charge, then grows with the five-minute records", () => {
  const midnight = at("2026-12-07 00:00");
  const make = (now) => {
    const fine = (kwh) => hours(midnight - 2 * HOUR, Math.floor(now / FIVE) * FIVE, kwh, FIVE);
    const b = mod.periodBounds("today", now, TZ);
    return bill({ from: b.from, to: b.to, now, importBuckets: fine(0.1), exportBuckets: fine(0) });
  };
  const first = make(midnight + 60e3);
  assert.equal(first.supplyOnly, true);
  near(first.total, 1.723469);
  assert.equal(first.importCost, null); // the energy itself stays unknown: it is not called zero
  const shown = mod.homeMoney({ today: first });
  assert.deepEqual([shown.items[0].text, shown.items[0].sub, shown.items[1].text, shown.items[1].sub], ["$1.72", "supply charge only so far", "—", "no reading yet"]);
  const later = make(midnight + 23 * 60e3); // four whole five-minute records, no completed hour
  assert.equal(later.supplyOnly, false);
  near(later.importKwh, 0.4);
  near(later.total, 1.723469 + 0.4 * 0.1702);
  assert.equal(later.missingHours, 0);
});

test("with no energy record long after midnight the bill is withheld, not shown as supply only", () => {
  const now = at("2026-12-07 05:30");
  const b = mod.periodBounds("today", now, TZ);
  const old = hours(b.from - 5 * HOUR, b.from, 1);
  const out = bill({ from: b.from, to: b.to, now, importBuckets: old, exportBuckets: old });
  assert.deepEqual([out.total, out.supplyOnly, out.missingHours], [null, false, 5]);
  assert.equal(bill({ from: b.from, to: b.to, now: b.from + 60e3, importBuckets: null, exportBuckets: null }).total, null);
});

test("where recording began inside a period, energy and supply are both counted from that day", () => {
  const now = at("2026-12-20 12:00");
  const b = period("month", now, { began: at("2026-12-10 14:00") });
  assert.equal(b.recordedFrom, at("2026-12-10 14:00"));
  assert.equal(b.supply.days, 11); // 10 to 20 December
  assert.equal(b.missingHours, 0);
  assert.equal(period("month", now).supply.days, 20);
});

test("a gap keeps every supply charge and reports the hours without energy", () => {
  const now = at("2026-12-20 12:00");
  const b = mod.periodBounds("yesterday", now, TZ);
  const all = hours(b.from - 24 * HOUR, now, 1);
  const gap = all.filter((x) => x.start < b.from || x.start >= b.from + 5 * HOUR); // off from midnight to 05:00
  const out = bill({ from: b.from, to: b.to, now, importBuckets: gap, exportBuckets: gap });
  assert.deepEqual([out.missingHours, out.recordedFrom, out.supply.days], [5, null, 1]);
  near(out.importKwh, 19);
});

test("daylight saving: a 23 and a 25 hour day each have one supply charge and the right hours", () => {
  for (const [day, length] of [["2026-10-04", 23], ["2026-04-05", 25]]) {
    const next = mod.shiftDay(at(`${day} 12:00`), 1, TZ);
    const b = period("yesterday", next + 9 * HOUR);
    assert.equal(b.importKwh, length, day);
    assert.equal(b.supply.days, 1, day);
    assert.equal(b.missingHours, 0, day);
  }
});

test("a leap day is one more day; a year is 365 or 366 supply charges", () => {
  assert.equal(period("lastmonth", at("2028-03-10 12:00")).supply.days, 29);
  assert.equal(period("lastmonth", at("2027-03-10 12:00")).supply.days, 28);
  for (const [year, days] of [[2027, 365], [2028, 366]]) {
    const b = mod.periodBounds("year", at(`${year}-12-31 23:30`), TZ);
    assert.equal(mod.supplyCharge(SUPPLY, b.from, b.to, b.to - 60e3, TZ).days, days);
  }
});

test("a price change inside a period leaves the days before it at the old prices", () => {
  const change = "2026-12-05";
  const extra = {
    rates: [...RATES, { effective_from: change, offpeak: 0.3402, peak: 0.361878 }],
    exportRates: [...FEED, { effective_from: change, offpeak: 0.05, peak: 0.05 }],
    supplySchedule: [...SUPPLY, { effective_from: change, per_day: 2 }],
  };
  const custom = { from: "2026-12-04", to: "2026-12-05" };
  const whole = period("custom", at("2026-12-20 12:00"), { custom, ...extra });
  const [before, after] = ["2026-12-04", "2026-12-05"].map((d) => period("custom", at("2026-12-20 12:00"), { custom: { from: d, to: d }, ...extra }));
  near(before.supply.total, 1.723469);
  near(after.supply.total, 2);
  near(after.importCost, 24 * 0.3402); // a Saturday
  near(before.exportCredit, 12 * 0.09276);
  near(whole.total, before.total + after.total);
});

test("periods add up: days to weeks, days to months, and no day is counted twice", () => {
  const now = at("2026-12-20 12:00"); // a Sunday
  const sum = (from, to) => {
    let total = 0;
    for (let d = from; d < to && d < now; d = mod.shiftDay(d, 1, TZ)) {
      const key = mod.localDateKey(d, TZ);
      total += period("custom", now, { custom: { from: key, to: key }, imp: 1.3, exp: 0.7 }).total;
    }
    return total;
  };
  for (const key of ["thisweek", "lastweek", "month", "lastmonth"]) {
    const b = mod.periodBounds(key, now, TZ);
    near(period(key, now, { imp: 1.3, exp: 0.7 }).total, sum(b.from, b.to), 1e-6);
  }
  const week = mod.periodBounds("lastweek", now, TZ);
  assert.equal(week.to, mod.periodBounds("thisweek", now, TZ).from);
  assert.equal(mod.periodBounds("lastmonth", now, TZ).to, mod.periodBounds("month", now, TZ).from);
});

test("solar saving values only directly used solar, at the price of the time, and is not in the bill", () => {
  const now = at("2026-12-08 12:00");
  const b = mod.periodBounds("yesterday", now, TZ); // Monday
  const solarHour = at("2026-12-07 08:30") - HOUR / 2; // 08:00 in daylight saving = 07:00 standard: peak
  const only = (value) => (t) => (t === solarHour ? value : 0);
  const args = { from: b.from, to: b.to, now, importBuckets: hours(b.from - HOUR, now, 0.2), exportBuckets: hours(b.from - HOUR, now, only(1)) };
  const without = bill(args);
  const withSolar = bill({ ...args, solarBuckets: hours(b.from - HOUR, now, only(3)) });
  near(withSolar.avoided.kwh, 2);
  near(withSolar.avoided.value, 2 * 0.361878);
  assert.equal(withSolar.total, without.total);
  assert.equal(without.avoided, null);
});

test("a missing price or supply charge withholds the total, never fills in zero", () => {
  const now = at("2026-12-06 09:00");
  assert.equal(period("yesterday", now, { rates: null }).total, null);
  assert.equal(period("yesterday", now, { exportRates: null }).total, null);
  const none = period("yesterday", now, { supplySchedule: undefined });
  assert.equal(none.total, null);
  assert.ok(none.energy > 0);
  const home = mod.homeMoney({ today: none, yesterday: none });
  assert.deepEqual([home.items[0].label, home.items[3].sub], ["Energy cost today", "not set"]);
});

test("the Energy page's year reaches back past the loaded history, and agrees with its own months", async () => {
  const { hassFor, config, atTime } = await import("./support/fake_ha.mjs");
  const now = at("2026-12-20 12:30");
  const log = [];
  const began = at("2026-03-15 10:00");
  const meter = (kwh) => ({ platform: "goodwe", kind: "energy", hour: (t) => (t >= began ? kwh : undefined) });
  const spec = { imp: { ...meter(1), entityId: "sensor.imp" }, exp: { ...meter(0.5), entityId: "sensor.exp" }, sun: { ...meter(0.8), entityId: "sensor.sun" } };
  const c = config({ tariff: TARIFF, rates: RATES, export_rates: FEED, daily_supply_charge: SUPPLY, house: { solar: "sensor.sun", import: "sensor.imp", export: "sensor.exp", battery_present: false } });
  const state = await atTime(now, () => mod.computeState(hassFor(spec, { now, log }), c));
  const year = state.costFor("year");
  assert.equal(year.missingHours, 0);
  assert.equal(mod.localDateKey(year.recordedFrom, TZ), "2026-03-15");
  assert.equal(year.supply.days, 281); // 15 March to 20 December
  near(year.importKwh, (now - began) / HOUR, 1.01);
  near(year.avoided.kwh, 0.3 * year.importKwh, 0.5);
  // the same period asked for by date, inside the loaded months, gives the same bill as the month itself
  const month = state.costFor("lastmonth");
  near(state.costFor("custom", { from: "2026-11-01", to: "2026-11-30" }).total, month.total);
  assert.ok(year.total > month.total);
  // the older hours are read once, not on every five-minute refresh
  const older = () => log.filter((m) => m.type === "recorder/statistics_during_period" && m.statistic_ids.length === 3 && Date.parse(m.start_time) < at("2026-02-01 00:00")).length;
  assert.equal(older(), 1);
});

test("Home loads only two days: an outage across midnight is a gap, never a complete bill", () => {
  const now = at("2026-12-20 12:00");
  const b = mod.periodBounds("yesterday", now, TZ);
  const loaded = hours(b.from + 9 * HOUR, now, 1); // nothing from before midnight until 09:00
  const args = { from: b.from, to: b.to, now, importBuckets: loaded, exportBuckets: loaded };
  const home = bill({ ...args, wholeHistory: false });
  assert.deepEqual([home.missingHours, home.recordedFrom], [9, null]);
  assert.equal(mod.homeMoney({ today: home, yesterday: home }).yesterday.missing, 9);
  assert.equal(bill(args).missingHours, 0); // with the whole history loaded, recording really began there
});

test("when the two meters began on different days, import, export and supply all count from the later one", () => {
  const now = at("2026-12-20 12:00");
  const b = mod.periodBounds("lastmonth", now, TZ);
  const out = bill({ from: b.from, to: b.to, now, importBuckets: hours(b.from - 48 * HOUR, now, 1), exportBuckets: hours(at("2026-11-16 00:00"), now, 0.5) });
  assert.deepEqual([out.importKwh, out.exportKwh, out.supply.days], [360, 180, 15]);
});

test("a rolling day is never charged more than one day's supply", () => {
  const now = at("2026-12-20 13:00");
  const out = bill({ from: now - 24 * HOUR, to: now, now, importBuckets: hours(at("2026-12-19 20:00"), now, 1), exportBuckets: hours(at("2026-12-19 20:00"), now, 0) });
  assert.ok(out.supply.days <= 1 + 1e-9, String(out.supply.days));
});

test("solar saving compares whole hours however they were recorded, and says which are missing", () => {
  const now = at("2026-12-06 09:00");
  const b = mod.periodBounds("yesterday", now, TZ);
  const exported = hours(b.from - HOUR, now, 0.5);
  const args = { from: b.from, to: b.to, now, importBuckets: exported, exportBuckets: exported };
  const solar = hours(b.from - HOUR, now, 2);
  near(bill({ ...args, solarBuckets: solar }).avoided.kwh, 36);
  const fine = [...solar.filter((x) => x.start !== b.from + 5 * HOUR), ...hours(b.from + 5 * HOUR, b.from + 6 * HOUR, 2 / 12, FIVE)].sort((x, y) => x.start - y.start);
  const mixed = bill({ ...args, solarBuckets: fine }).avoided;
  near(mixed.kwh, 36, 1e-6);
  assert.equal(mixed.missing, 0);
  const gap = bill({ ...args, solarBuckets: solar.filter((x) => x.start < b.from + 8 * HOUR || x.start >= b.from + 14 * HOUR) }).avoided;
  assert.equal(gap.missing, 6);
  near(gap.kwh, 27);
});
