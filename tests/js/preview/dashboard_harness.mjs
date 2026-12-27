// Visual harness: a fake Home Assistant (states, registries, recorder history and statistics, template
// subscriptions, forecast) for the real Thermowatt cards. Development tool, not part of the install. All numbers are
// SYNTHETIC; they only have the right shape, so layouts and edge cases can be looked at in a real browser.

export const HOUR = 3600e3;
const TZ = "Australia/Hobart";

// ---------------------------------------------------------------------------------------------- clock
export function fixClock(isoNow) {
  const realNow = Date.now.bind(Date);
  const offset = Date.parse(isoNow) - realNow();
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(realNow() + offset);
      else super(...args);
    }
    static now() {
      return realNow() + offset;
    }
  };
}

// deterministic pseudo-random in [0, 1)
const rnd = (seed) => {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};

const localHour = (ms) => Number(new Intl.DateTimeFormat("en-AU", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(new Date(ms)));
const localDayIndex = (ms) => Math.floor((ms + 11 * HOUR) / (24 * HOUR));

// ---------------------------------------------------------------------------------------------- the house
// [key, name, platform, baseWatts, onlyHours (null = all day), monitoringStartedDaysAgo]
export const DEVICES = [
  ["jrig", "JRIG", "tplink", 196, null, 24],
  ["server", "Server", "tplink", 120, null, 24],
  ["network", "Network cupboard", "tplink", 104, null, 24],
  ["ensuite_towel", "Ensuite towel rail", "tplink", 760, [1, 2, 3, 4], 24],
  ["fridge", "Fridge", "tplink", 39, null, 24],
  ["dryer", "Dryer", "tplink", 450, [13, 14], 24],
  ["washing", "Washing machine", "tplink", 280, [9, 10], 24],
  ["main_towel", "Main towel rail", "tplink", 700, [2, 3], 24],
  ["dishwasher", "Dishwasher", "tplink", 900, [20], 24],
  ["garage", "Garage plug", "tplink", 6, null, 24],
  ["tv", "Living room TV", "tplink", 55, [18, 19, 20, 21], 24],
  ["hot_water", "Hot water", "shelly", 0, "boost", 1],
  ["oven", "Oven", "shelly", 0, [17, 18], 1],
  ["aircon", "Aircon", "shelly", 0, [7, 8, 19], 1],
  ["dehumid", "Spare room dehumidifier with a very long descriptive device name", "tplink", 40, [22, 23, 0], 10],
];

export function householdHour(h, scenario = "night") {
  // returns {G, devices:{key:kWh}, base}
  const day = localDayIndex(h);
  const hr = localHour(h);
  const cloud = 0.45 + 0.55 * rnd(day);
  const sunUp = hr >= 6 && hr <= 19;
  const G = sunUp ? Math.max(0, 4.4 * Math.sin(((hr + 0.5 - 5.5) / 14.5) * Math.PI)) * cloud * (0.85 + 0.3 * rnd(h / HOUR)) : 0;
  const devices = {};
  let sum = 0;
  for (const [key, , , watts, hours] of DEVICES) {
    let kwh = 0;
    if (hours === "boost") kwh = G > 3 && (day % 2 === 0) ? 2.6 : hr === 3 ? 0.9 : 0;
    else if (hours === null) kwh = (watts / 1000) * (0.85 + 0.3 * rnd(h / HOUR + watts));
    else if (hours.includes(hr)) kwh = (watts / 1000) * (0.7 + 0.5 * rnd(h / HOUR + watts));
    devices[key] = kwh;
    sum += kwh;
  }
  const base = 0.14 + (hr >= 17 && hr <= 22 ? 0.35 : 0.05) * rnd(h / HOUR + 5);
  return { G, devices, base, H: sum + base };
}

function houseFlows(h, scenario) {
  const m = householdHour(h, scenario);
  const S = Math.min(m.G, m.H);
  return { G: m.G, E: m.G - S, I: m.H - S, H: m.H };
}

// ---------------------------------------------------------------------------------------------- fake hass
/** Enough of the services the dashboard calls for a settings popup to show its effect in the harness. */
function applyCall(states, domain, service, payload = {}) {
  for (const id of [payload.entity_id].flat().filter(Boolean)) {
    const s = states[id];
    if (!s) continue;
    const next = (state, attributes = {}) => (states[id] = { ...s, state, attributes: { ...s.attributes, ...attributes } });
    if (domain === "timer" && service === "cancel") next("idle", { finishes_at: undefined });
    else if (service === "turn_on") next("on", payload.brightness_pct ? { brightness: Math.round(payload.brightness_pct * 2.55) } : {});
    else if (service === "turn_off") next("off");
    else if (service === "toggle") next(s.state === "on" ? "off" : "on");
    else if (service === "set_value") next(String(payload.value));
    else if (service === "select_option") next(payload.option);
    else if (service === "set_datetime") next(payload.time);
  }
}

export function buildHass(data, { onCall, missingImport = true } = {}) {
  const now = Date.parse(data.now);
  const states = {};
  for (const [id, s] of Object.entries(data.states)) {
    states[id] = { entity_id: id, state: s.state, attributes: s.attributes || {}, last_changed: new Date(now - 3 * HOUR).toISOString(), last_updated: new Date(now - 20e3).toISOString(), last_reported: new Date(now - 20e3).toISOString() };
  }
  const entities = {};
  const devices = {};
  const meters = new Map(); // statistic id -> {kind, hour(h)}
  const addDevice = (key, name, platform, extra = {}) => {
    devices[key] = { name, ...extra };
    return key;
  };
  addDevice("shelly_3em", "Shelly Pro 3EM", undefined, {});
  entities["sensor.shelly_3em_total_energy"] = { platform: "shelly", device_id: "shelly_3em" };
  states["sensor.shelly_3em_total_energy"] = { entity_id: "sensor.shelly_3em_total_energy", state: "123.4", attributes: { device_class: "energy", unit_of_measurement: "kWh", state_class: "total_increasing" }, last_changed: new Date(now).toISOString(), last_updated: new Date(now).toISOString(), last_reported: new Date(now).toISOString() };
  for (const [key, name, platform, watts, hours, startedDays] of DEVICES) {
    addDevice(key, name, platform, platform === "shelly" ? { via_device_id: "shelly_3em" } : {});
    const energyId = platform === "shelly" ? `sensor.${key}_meter_energy` : `sensor.${key}_total_energy`;
    const powerId = `sensor.${key}_power`;
    entities[energyId] = { platform, device_id: key, entity_category: platform === "tplink" ? "diagnostic" : undefined };
    entities[powerId] = { platform, device_id: key };
    const started = now - startedDays * 24 * HOUR;
    const live = platform === "shelly" ? (key === "hot_water" ? Number(data.states["sensor.hot_water_meter_power"]?.state) || 0 : 0) : (hours === null ? watts : 0);
    states[energyId] = { entity_id: energyId, state: String(10 + startedDays * 2), attributes: { device_class: "energy", unit_of_measurement: "kWh", state_class: "total_increasing" }, last_changed: new Date(now).toISOString(), last_updated: new Date(now).toISOString(), last_reported: new Date(now).toISOString() };
    states[powerId] = { entity_id: powerId, state: String(live), attributes: { device_class: "power", unit_of_measurement: "W", state_class: "measurement" }, last_changed: new Date(now).toISOString(), last_updated: new Date(now).toISOString(), last_reported: new Date(now).toISOString() };
    if (key === "jrig") {
      for (const [kind, unit, value] of [["voltage", "V", "242.6"], ["current", "A", "0.92"]]) {
        const id = `sensor.${key}_${kind}`;
        entities[id] = { platform, device_id: key };
        states[id] = { entity_id: id, state: value, attributes: { device_class: kind, unit_of_measurement: unit }, last_changed: "", last_updated: "", last_reported: "" };
      }
    }
    meters.set(energyId, { kind: "energy", hour: (h) => (h < started ? undefined : householdHour(h).devices[key]) });
  }
  const gen = "sensor.goodwe_inverter_today_s_pv_generation";
  const imp = "sensor.goodwe_inverter_meter_total_energy_import";
  const exp = "sensor.goodwe_inverter_meter_total_energy_export";
  for (const id of [imp, exp]) {
    states[id] = { entity_id: id, state: "1234", attributes: { device_class: "energy", unit_of_measurement: "kWh", state_class: "total_increasing" }, last_changed: "", last_updated: new Date(now - 30e3).toISOString(), last_reported: new Date(now - 30e3).toISOString() };
    entities[id] = { platform: "goodwe" };
  }
  entities[gen] = { platform: "goodwe" };
  const gapFrom = Date.parse("2026-12-01T10:00:00Z"); // 21:00 AEDT on 1 Dec: the real December gap, ten overnight hours
  const gapTo = gapFrom + 10 * HOUR;
  meters.set(gen, { kind: "energy", hour: (h) => houseFlows(h).G });
  meters.set(imp, { kind: "energy", hour: (h) => (missingImport && h >= gapFrom && h < gapTo ? undefined : houseFlows(h).I) });
  meters.set(exp, { kind: "energy", hour: (h) => houseFlows(h).E });
  // lights: discovered
  const lights = {};
  // camera lights carry the camera integration's platform: the dashboard must never show them
  for (const id of Object.keys(states)) if (id.startsWith("light.")) lights[id] = /_(infrared|illuminator)$/.test(id) ? { platform: "dahua" } : {};
  Object.assign(entities, lights);
  for (const [id, s] of Object.entries(states)) if (s.attributes.harness_labels) entities[id] = { platform: "tplink", labels: s.attributes.harness_labels };

  // ---- recorder history: state changes for charts
  const series = (entityId, from, to) => {
    const rows = [];
    const push = (t, s) => rows.push({ s: String(s), lu: t / 1000 });
    const step = 5 * 60e3;
    const first = Math.ceil(from / step) * step;
    const mean = (id, t) => {
      const hr = localHour(t);
      const f = houseFlows(Math.floor(t / HOUR) * HOUR);
      return { G: f.G * 1000 * (0.9 + 0.2 * rnd(t / step)), H: f.H * 1000, I: f.I * 1000, E: f.E * 1000, hr };
    };
    const unavailable = (t) => t > now - 10 * HOUR && t < now - 7.5 * HOUR; // a reporting gap
    if (entityId === "sensor.home_energy_solar_power") for (let t = first; t < to; t += step) push(t, Math.round(mean(0, t).G));
    else if (entityId === "sensor.home_energy_household_power") for (let t = first; t < to; t += step) push(t, Math.round(mean(0, t).H + 150 * rnd(t / step + 3)));
    else if (entityId === "sensor.home_energy_grid_power") for (let t = first; t < to; t += step) { const m = mean(0, t); push(t, Math.round(m.I - m.E)); }
    else if (entityId.endsWith("bottom_temperature")) {
      for (let t = first; t < to; t += 17 * 60e3) {
        if (unavailable(t)) { push(t, "unavailable"); continue; }
        const hr = localHour(t) + (t % HOUR) / HOUR;
        push(t, (48 + 12 * Math.sin((hr / 24) * Math.PI * 2 - 1.2) - (t > now - 6 * HOUR ? 3 : 0)).toFixed(1));
      }
    } else if (entityId === "sensor.hot_water_meter_power") for (let t = first; t < to; t += 600e3) push(t, householdHour(Math.floor(t / HOUR) * HOUR).devices.hot_water > 1 ? 3068 : 0);
    else if (/humidity$|_h$/.test(entityId) || entityId.includes("_humidity")) for (let t = first; t < to; t += 8 * 60e3) { const hr = localHour(t) + (t % HOUR) / HOUR; push(t, Math.round(50 + (hr > 6.5 && hr < 7.5 ? 30 * Math.sin(((hr - 6.5) / 1) * Math.PI) : 0) + 3 * rnd(t / 60e3))); }
    else if (entityId.includes("temp") && !entityId.includes("bottom")) for (let t = first; t < to; t += 12 * 60e3) push(t, (21 + 1.2 * Math.sin((localHour(t) / 24) * Math.PI * 2)).toFixed(1));
    else if (/_fan|_towel/.test(entityId) && (entityId.startsWith("switch.") || entityId.includes("running") || entityId.includes("heating"))) {
      const on = entityId.includes("towel") ? [[2, 4.5]] : [[6.6, 7.1], [19.5, 19.8]];
      push(from, "off");
      for (let d = Math.floor(from / (24 * HOUR)) - 1; d * 24 * HOUR < to; d += 1) for (const [a, b] of on) { const ta = d * 24 * HOUR - 11 * HOUR + a * HOUR; if (ta > from && ta < to) { push(ta, "on"); push(ta + (b - a) * HOUR, "off"); } }
    } else if (entityId === "binary_sensor.garage_door" || entityId === "binary_sensor.front_door_door") {
      push(from, "off");
      const evs = entityId.includes("garage") ? [[-5.2, 0.2], [-3.1, 0.15], [-1.4, 0.4], [-0.35, 0.05]] : [[-6.1, 0.01], [-4.0, 0.02], [-2.5, 0.02], [-1.1, 0.03], [-0.17, 0.02]];
      for (const [daysAgo, hours] of evs) { const t = now + daysAgo * 24 * HOUR; if (t > from && t < to) { push(t, "on"); push(t + hours * HOUR, "off"); } }
    }
    return rows.filter((r) => r.lu * 1000 >= from && r.lu * 1000 <= to).sort((a, b) => a.lu - b.lu);
  };

  const statsFor = (message) => {
    const from = Date.parse(message.start_time);
    const to = Date.parse(message.end_time);
    const fine = message.period === "5minute";
    const daily = message.period === "day";
    const step = fine ? 300e3 : daily ? 24 * HOUR : HOUR;
    const out = {};
    for (const id of message.statistic_ids) {
      const meter = meters.get(id);
      const rows = [];
      if (meter) {
        for (let t = Math.ceil(from / step) * step; t < to; t += step) {
          if (fine ? t + step > now || t < now - 10 * 24 * HOUR : t + step + 300e3 > now) continue;
          const h = Math.floor(t / HOUR) * HOUR;
          let value;
          if (daily) {
            for (let k = 0; k < 24; k += 1) { const p = meter.hour(h + k * HOUR); if (p !== undefined) value = (value || 0) + p; }
          } else value = meter.hour(h);
          if (value === undefined) continue;
          rows.push({ start: t, end: t + step, change: fine ? value / 12 : value });
        }
      }
      out[id] = rows;
    }
    return out;
  };

  const calls = [];
  let pending = 0;
  let lastActivity = Date.now();
  const touch = () => { lastActivity = Date.now(); };
  const hass = {
    states,
    entities,
    devices,
    calls,
    services: { notify: { persistent_notification: {}, mobile_app_example_phone: {} } },
    callService(domain, service, payload) {
      calls.push({ domain, service, payload });
      if (onCall) onCall({ domain, service, payload });
      applyCall(states, domain, service, payload);
      touch();
      return Promise.resolve();
    },
    async callWS(message) {
      pending += 1;
      touch();
      await new Promise((r) => setTimeout(r, 25));
      try {
        if (message.type === "recorder/get_statistics_metadata") {
          return message.statistic_ids.filter((id) => meters.has(id)).map((id) => ({ statistic_id: id, statistics_unit_of_measurement: "kWh", has_sum: true, has_mean: false }));
        }
        if (message.type === "recorder/statistics_during_period") return statsFor(message);
        if (message.type === "frontend/get_system_data") return { value: null }; // no tariff changes recorded
        if (message.type === "history/history_during_period") {
          const from = Date.parse(message.start_time);
          const to = Date.parse(message.end_time);
          const out = {};
          for (const id of message.entity_ids) out[id] = series(id, from, to);
          return out;
        }
        throw new Error(`unsupported message ${message.type}`);
      } finally {
        pending -= 1;
        touch();
      }
    },
    connection: {
      subscribeMessage(callback, message) {
        pending += 1;
        touch();
        setTimeout(() => {
          if (message.type === "render_template") {
            const model = data.rendered[message.template];
            callback(model && !model.__error ? { result: JSON.stringify(model) } : { error: (model && model.__error) || "template not rendered by the harness" });
          } else if (message.type === "weather/subscribe_forecast") {
            const day0 = new Date(now);
            const key = (d) => new Date(Date.UTC(day0.getUTCFullYear(), day0.getUTCMonth(), day0.getUTCDate() + d)).toISOString();
            // a UTC-stamped list whose first entry is the previous LOCAL date, as the live provider returned
            const conds = ["cloudy", "rainy", "cloudy", "partlycloudy", "sunny", "rainy", "cloudy", "sunny"];
            callback({ forecast: conds.map((c, i) => ({ datetime: key(i - 1), condition: c, temperature: 22 + i, templow: 11 + i, precipitation: i % 2 ? 1.2 : 0 })) });
          }
          pending -= 1;
          touch();
        }, 40);
        return Promise.resolve(() => {});
      },
    },
  };
  hass.__idle = () => pending === 0 && Date.now() - lastActivity > 450;
  return hass;
}
