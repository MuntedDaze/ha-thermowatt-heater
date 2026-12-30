/** Times are shown in the configured time zone everywhere, not in the built-in default. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const FILE = new URL("../../homeowner/www/thermowatt-power-flow-card.js", import.meta.url);
const mod = await import(FILE);
const source = readFileSync(FILE, "utf8");
const st = (state, attributes = {}) => ({ state, attributes });

/** The arguments between the bracket at `open` and its partner, split at the top level. */
function argumentsAt(text, open) {
  const out = [];
  let depth = 0;
  let start = open + 1;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth += 1;
    else if (")]}".includes(c)) {
      depth -= 1;
      if (depth === 0) {
        if (text.slice(start, i).trim()) out.push(text.slice(start, i).trim());
        return out;
      }
    } else if (c === "," && depth === 1) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error("unbalanced");
}

test("every call passes the time zone on; none falls back to the default without saying so", () => {
  const takes = new Map();
  for (const m of source.matchAll(/function (\w+)\(/g)) {
    const params = argumentsAt(source, m.index + m[0].length - 1);
    const index = params.findIndex((p) => /\b(timeZone|tz) = DEFAULT_TIMEZONE/.test(p));
    if (index >= 0) takes.set(m[1], { index, named: params[index].startsWith("{") });
  }
  assert.ok(takes.size > 40, `only ${takes.size} functions found`);
  const missing = [];
  let calls = 0;
  for (const m of source.matchAll(/(?<![\w.$])(\w+)\(/g)) {
    const wants = takes.get(m[1]);
    if (!wants || source.slice(0, m.index).endsWith("function ")) continue;
    calls += 1;
    const args = argumentsAt(source, m.index + m[0].length - 1);
    const given = wants.named ? /timeZone|\.\.\.|^\w+$|^read\(\)$/.test(args[wants.index] || "") : args.length > wants.index;
    if (!given) missing.push(`line ${source.slice(0, m.index).split("\n").length}: ${m[1]}(${args.join(", ").slice(0, 80)})`);
  }
  assert.ok(calls > 150, `only ${calls} calls found`);
  assert.deepEqual(missing, []);
});

const BATH = { name: "Main Bathroom", fan_running: "binary_sensor.f", fan_switch: "switch.fm", fan_status: "sensor.fs", towel_heating: "binary_sensor.w", towel_switch: "switch.wm", towel_status: "sensor.ws", towel_remaining: "sensor.wr", tariff: "sensor.t", tariff_next: "sensor.n" };

for (const [timeZone, clock] of [["Australia/Hobart", "21:00"], ["Australia/Perth", "18:00"], ["America/New_York", "05:00"]]) {
  test(`the popup of a towel rail names the start of off-peak in ${timeZone}`, async () => {
    const next = new Date(Math.ceil(Date.now() / 864e5) * 864e5 + 10 * 3600e3).toISOString(); // 10:00 UTC, in the future
    const local = new Intl.DateTimeFormat("en-AU", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(next));
    const states = { "binary_sensor.f": st("off"), "switch.fm": st("off"), "sensor.fs": st("idle"), "binary_sensor.w": st("off"), "switch.wm": st("on"), "sensor.ws": st("waiting_off_peak"), "sensor.wr": st("4h", { remaining_seconds: 14400 }), "sensor.t": st("peak"), "sensor.n": st(next) };
    const model = mod.sheetModel({ states }, { kind: "towel", bathroom: BATH }, { timeZone });
    const button = model.sections.flatMap((s) => s.rows).find((r) => r.id === "action");
    // the question the button asks, seen the way the page shows it
    let asked = "";
    const planned = button.planOf({ states });
    asked = planned.ask.text;
    assert.match(asked, new RegExp(` at ${local}`));
    assert.equal(mod.towelPlan({ states }, BATH, Date.now(), timeZone).ask.text, asked); // the tile and its popup agree
    assert.equal(typeof clock, "string");
  });
}

test("door alert hours are named in the configured time zone", () => {
  const now = Date.parse("2026-12-20T02:00:00Z");
  const at = "2026-12-20T10:30:00Z";
  const household = { doors: "sensor.doors" };
  const states = { "sensor.doors": st("off", { automation: "doors", enabled: true, schedules: [], next_change: { at, schedule: "Overnight" } }) };
  assert.match(mod.doorsHint({ states }, household, now, "Australia/Hobart"), /21:30/);
  assert.match(mod.doorsHint({ states }, household, now, "America/New_York"), /05:30/);
});
