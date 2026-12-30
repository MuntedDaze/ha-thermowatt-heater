/*
 * Thermowatt cards (one resource): <thermowatt-power-flow-card>, <thermowatt-panel-card>,
 * <thermowatt-lights-card> and <thermowatt-device-energy-card>.
 * Power-flow card: a lightweight, dependency-free, SEMS+-inspired three-node view.
 *   solar (top), house (bottom left), grid (bottom right)
 * Reads three MEASURED power entities (W or kW). Nothing is estimated or guessed: an unavailable,
 * unknown or stale reading is shown as "--" and its lines stay grey and stationary.
 *
 * Install: copy to /config/www/thermowatt/thermowatt-power-flow-card.js and add the Dashboard
 * resource /local/thermowatt/thermowatt-power-flow-card.js (type: JavaScript module).
 * Card config: solar_entity, house_entity, grid_entity, grid_export_positive (default true),
 *              idle_threshold_w (default 5), stale_seconds (default 900), name (optional),
 *              source_entity (optional active energy source sensor).
 */

export const GREEN = "#4caf50"; // solar and direct use
export const ORANGE = "#ffb300"; // grid import and attention
export const CYAN = "#26c6da"; // grid export
export const GREY = "#9e9e9e";
/** The one colour language. Green = solar / direct use, amber = grid import / attention, cyan = export,
 *  blue = household, purple = measured devices, grey = unmeasured. Labels and signs always accompany colour. */
export const PALETTE = {
  solar: "#4caf50",
  import: "#ffb300",
  export: "#26c6da",
  house: "#4f8ff7",
  devices: "#a37ee8",
  unmeasured: "#8b95a1",
};
const PALETTE_CSS = `--tw-solar:${PALETTE.solar};--tw-import:${PALETTE.import};--tw-export:${PALETTE.export};--tw-house:${PALETTE.house};--tw-devices:${PALETTE.devices};--tw-unmeasured:${PALETTE.unmeasured};`;
const paletteColour = (name, fallback = "var(--primary-color,#03a9f4)") => (PALETTE[name] ? PALETTE[name] : name || fallback);
const SPEED_KW_SECONDS = 3; // chevron travel time = 3 / kW seconds ...
const MIN_SECONDS = 0.5; // ... never faster than 0.5 s
const MAX_SECONDS = 8; // ... never slower than 8 s

function isFresh(state, staleSeconds = 900, now = Date.now()) {
  const stamp = state.last_reported || state.last_updated || state.last_changed;
  return !stamp || staleSeconds <= 0 || (now - Date.parse(stamp)) / 1000 <= staleSeconds;
}

/** Reading in watts, or null if missing/unavailable/unknown/non-numeric/stale. */
export function readWatts(stateObj, staleSeconds = 900, nowMs = Date.now()) {
  if (!stateObj || stateObj.state === undefined || stateObj.state === null) return null;
  const text = String(stateObj.state).trim().toLowerCase();
  if (text === "" || text === "unavailable" || text === "unknown" || text === "none") return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  if (!isFresh(stateObj, staleSeconds, nowMs)) return null;
  const unit = String((stateObj.attributes || {}).unit_of_measurement || "").trim().toLowerCase();
  if (unit !== "w" && unit !== "kw") return null; // missing or unexpected unit: never assume
  return unit === "kw" ? value * 1000 : value;
}

export function formatKw(watts) {
  return watts === null || watts === undefined ? "--" : `${(Math.abs(watts) / 1000).toFixed(3)} kW`;
}

/** Seconds for one chevron to cross a line: speed is proportional to power within the clamp. */
export function travelSeconds(kw) {
  if (!(kw > 0)) return null;
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, SPEED_KW_SECONDS / kw));
}

/**
 * Pure flow model. solar/house/grid are watts or null; grid is signed.
 * A line is drawn only when every reading it depends on was measured AND the three readings
 * agree with each other (house = solar - export + import, within a tolerance); otherwise it stays
 * grey and stationary. Nothing is derived from a missing measurement.
 */
export function computeFlows({ solarW, houseW, gridW, exportPositive = true, idleW = 5 }) {
  const solar = solarW === null ? null : Math.max(0, solarW);
  const house = houseW === null ? null : Math.max(0, houseW);
  let exportW = null;
  let importW = null;
  let gridState = "unavailable";
  if (gridW !== null) {
    const toGrid = exportPositive ? gridW : -gridW;
    exportW = toGrid > idleW ? toGrid : 0;
    importW = toGrid < -idleW ? -toGrid : 0;
    gridState = exportW > 0 ? "export" : importW > 0 ? "import" : "idle";
  }
  const known = solar !== null && house !== null && gridState !== "unavailable";
  let inconsistent = false;
  if (known) {
    const supply = solar + importW;
    const demand = house + exportW;
    inconsistent = Math.abs(supply - demand) > Math.max(300, 0.15 * Math.max(supply, demand));
  }
  const lines = { solarToHouse: 0, solarToGrid: 0, gridToHouse: 0 };
  const gridKnown = gridState !== "unavailable";
  if (!inconsistent) {
    // Each path needs only the readings it is made of.
    if (gridKnown && house !== null) lines.gridToHouse = Math.min(importW, house);
    if (gridKnown && solar !== null) lines.solarToGrid = Math.min(exportW, solar);
    if (known) {
      lines.solarToHouse = Math.max(
        0,
        Math.min(solar - lines.solarToGrid, house - lines.gridToHouse)
      );
    }
    for (const key of Object.keys(lines)) if (lines[key] <= idleW) lines[key] = 0;
  }
  const label = {
    import: "Grid Import",
    export: "Grid Export",
    idle: "Grid Idle",
    unavailable: "Grid Unavailable",
  }[gridState];
  return {
    solarW: solar,
    houseW: house,
    gridW: gridState === "unavailable" ? null : exportW || importW || 0,
    gridState,
    gridLabel: label,
    inconsistent,
    lines,
  };
}

// Line geometry in a 400 x 262 viewBox; every path is drawn in its flow direction.
const GEOMETRY = {
  solarToHouse: { p: [[178, 86], [140, 120], [100, 135], [82, 156]] },
  solarToGrid: { p: [[222, 86], [260, 120], [300, 135], [318, 156]] },
  gridToHouse: { p: [[296, 190], [104, 190]] },
};
const COLOURS = { solarToHouse: GREEN, solarToGrid: CYAN, gridToHouse: ORANGE };

function pathD(key) {
  const p = GEOMETRY[key].p;
  return p.length === 2
    ? `M${p[0][0]} ${p[0][1]} L${p[1][0]} ${p[1][1]}`
    : `M${p[0][0]} ${p[0][1]} C${p[1][0]} ${p[1][1]} ${p[2][0]} ${p[2][1]} ${p[3][0]} ${p[3][1]}`;
}

/** Point and heading (degrees) at t along a line, for static arrows. */
export function pointAt(key, t) {
  const p = GEOMETRY[key].p;
  if (p.length === 2) {
    const dx = p[1][0] - p[0][0];
    const dy = p[1][1] - p[0][1];
    return { x: p[0][0] + dx * t, y: p[0][1] + dy * t, angle: (Math.atan2(dy, dx) * 180) / Math.PI };
  }
  const u = 1 - t;
  const at = (i) =>
    u * u * u * p[0][i] + 3 * u * u * t * p[1][i] + 3 * u * t * t * p[2][i] + t * t * t * p[3][i];
  const d = (i) =>
    3 * u * u * (p[1][i] - p[0][i]) + 6 * u * t * (p[2][i] - p[1][i]) + 3 * t * t * (p[3][i] - p[2][i]);
  return { x: at(0), y: at(1), angle: (Math.atan2(d(1), d(0)) * 180) / Math.PI };
}

function chevrons(key, kw, colour, reduceMotion) {
  const shape = `<path d="M-5 -5 L3 0 L-5 5" fill="none" stroke="${colour}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  if (reduceMotion) {
    // Static arrows still show the direction of flow.
    return [0.3, 0.5, 0.7]
      .map((t) => {
        const { x, y, angle } = pointAt(key, t);
        return `<g class="static-arrow" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${angle.toFixed(1)})">${shape}</g>`;
      })
      .join("");
  }
  const dur = travelSeconds(kw);
  const items = [];
  for (let i = 0; i < 3; i += 1) {
    items.push(
      `<g>${shape}<animateMotion dur="${dur.toFixed(2)}s" begin="-${((dur * i) / 3).toFixed(2)}s" repeatCount="indefinite" rotate="auto"><mpath href="#tw-${key}"/></animateMotion></g>`
    );
  }
  return items.join("");
}

export function renderSvg(model, reduceMotion = false) {
  const lines = Object.keys(GEOMETRY)
    .map((key) => {
      const watts = model.lines[key];
      const active = watts > 0;
      const colour = active ? COLOURS[key] : GREY;
      const moving = active ? chevrons(key, watts / 1000, colour, reduceMotion) : "";
      return `<path id="tw-${key}" d="${pathD(key)}" fill="none" stroke="${colour}" stroke-width="${active ? 3 : 2}" stroke-linecap="round" opacity="${active ? 0.9 : 0.55}"/>${moving}`;
    })
    .join("");
  const gridColour = { import: ORANGE, export: CYAN }[model.gridState] || GREY;
  const solarColour = model.solarW > 5 ? GREEN : GREY;
  const node = (cx, cy, colour, icon, title, value) =>
    `<circle cx="${cx}" cy="${cy}" r="43" fill="var(--card-background-color,#fff)" stroke="${colour}" stroke-width="3"/>` +
    `<g transform="translate(${cx} ${cy - 10})" fill="none" stroke="${colour}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${icon}</g>` +
    `<text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="14" font-weight="600" fill="var(--primary-text-color,#212121)">${value}</text>` +
    `<text x="${cx}" y="${cy + 58}" text-anchor="middle" font-size="15" fill="var(--secondary-text-color,#727272)">${title}</text>`;
  const sun = '<circle r="7"/><path d="M0 -14V-11M0 11V14M-14 0H-11M11 0H14M-10 -10l2 2M8 8l2 2M-10 10l2 -2M8 -8l2 -2"/>';
  const house = '<path d="M-13 3L0 -9L13 3M-9 0V12H9V0"/>';
  const grid = '<path d="M0 -13V13M-9 -6H9M-6 1H6M-11 13L0 -13L11 13"/>';
  return (
    `<svg viewBox="0 0 400 262" xmlns="http://www.w3.org/2000/svg" width="100%" role="img" aria-label="${ariaLabel(model)}">` +
    lines +
    node(200, 46, solarColour, sun, "Solar", formatKw(model.solarW)) +
    node(66, 190, model.lines.solarToHouse || model.lines.gridToHouse ? (model.lines.gridToHouse ? ORANGE : GREEN) : GREY, house, "House", formatKw(model.houseW)) +
    node(334, 190, gridColour, grid, model.gridLabel, formatKw(model.gridW)) +
    (model.inconsistent
      ? '<text x="200" y="258" text-anchor="middle" font-size="13.5" fill="var(--secondary-text-color,#727272)">Readings not in sync</text>'
      : "") +
    "</svg>"
  );
}

function ariaLabel(model) {
  const sync = model.inconsistent ? ", readings not in sync" : "";
  return `Solar ${formatKw(model.solarW)}, house ${formatKw(model.houseW)}, ${model.gridLabel} ${formatKw(model.gridW)}${sync}`;
}

const Base = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

/* Today's energy for the strip under the flow diagram: solar from the inverter's own daily counter, import and
 * export from the recorder's long-term statistics (the same pipeline as Device Energy). Read only, cached,
 * refreshed every few minutes; an unreadable figure is a dash, never zero, and an incomplete one is a lower bound. */
const TODAY_CACHE = new WeakMap();
const TODAY_REFRESH_MS = 3 * 60e3;

function parseNum(raw) {
  if (raw === null || raw === undefined) return NaN;
  const text = String(raw).trim();
  if (!text || BAD_STATES.includes(text.toLowerCase())) return NaN;
  return Number(text);
}

function liveKwh(state, dayStart) {
  if (!state) return null;
  const stamp = state.last_reported || state.last_updated || state.last_changed;
  if (stamp && !(Date.parse(stamp) >= dayStart)) return null;
  const value = parseNum(state.state);
  const unit = String((state.attributes || {}).unit_of_measurement || "").toLowerCase();
  return Number.isFinite(value) && value >= 0 && Object.hasOwn(ENERGY_UNITS, unit) ? value * ENERGY_UNITS[unit] : null;
}

/**
 * Kilowatt-hour buckets of the house's cumulative import / export statistics from local time `from` to now: whole hours
 * from the hourly statistics, the last few hours from the 5-minute statistics. null = no usable statistic.
 */
export async function loadHouseBuckets(hass, sources, from, now = Date.now()) {
  const out = { import: null, export: null };
  const hourEnd = Math.floor(now / HOUR_MS) * HOUR_MS;
  const ids = ["import", "export"].map((k) => sources[k]).filter(Boolean);
  if (!ids.length) return out;
  const metadata = await withTimeout(hass.callWS({ type: "recorder/get_statistics_metadata", statistic_ids: ids }));
  const factors = {};
  for (const m of Array.isArray(metadata) ? metadata : []) {
    const unit = String(m.statistics_unit_of_measurement || "").toLowerCase();
    if (Object.hasOwn(ENERGY_UNITS, unit) && m.has_sum !== false) factors[m.statistic_id] = ENERGY_UNITS[unit];
  }
  const usable = ids.filter((id) => factors[id] !== undefined);
  if (!usable.length) return out;
  const ask = (start, end, period) =>
    withTimeout(
      hass.callWS({
        type: "recorder/statistics_during_period",
        start_time: new Date(start).toISOString(),
        end_time: new Date(end).toISOString(),
        statistic_ids: usable,
        period,
        types: ["change"],
        units: { energy: "kWh" },
      })
    );
  const hourly = hourEnd > from ? await ask(from - HOUR_MS, hourEnd, "hour") : {};
  const fine = await ask(Math.max(from - HOUR_MS, hourEnd - 3 * HOUR_MS), now, "5minute");
  for (const key of ["import", "export"]) {
    const id = sources[key];
    if (!id || factors[id] === undefined) continue;
    const source = { kind: "energy", factor: 1 };
    out[key] = Object.freeze(mergeBuckets(toBuckets((hourly || {})[id], source, true), toBuckets((fine || {})[id], source, true)));
  }
  return out;
}

export async function loadTodayEnergy(hass, today, timeZone = DEFAULT_TIMEZONE, now = Date.now()) {
  const dayStart = startOfLocalDay(now, timeZone);
  const result = { solar: liveKwh((hass.states || {})[today.solar], dayStart), import: null, export: null };
  const hourEnd = Math.floor(now / HOUR_MS) * HOUR_MS;
  const house = await loadHouseBuckets(hass, today, dayStart, now);
  for (const key of ["import", "export"]) {
    const buckets = house[key];
    if (!buckets) continue;
    const total = sumKwh(buckets, dayStart, now);
    const cov = coverage(buckets, dayStart, now, now);
    const fineThrough = Math.floor(now / 300e3) * 300e3;
    const running = buckets.filter((b) => !b.unallocated && b.start >= hourEnd && b.end <= fineThrough);
    const runningComplete = running.length === (fineThrough - hourEnd) / 300e3;
    result[key] = total ? { kwh: total.kwh, incomplete: cov.present !== cov.expected || !runningComplete } : null;
  }
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * Tariff changes recorded by the owner. Current prices and the peak schedule are set on the controller; it has
 * no start date or daily supply charge, so dated changes are kept in Home Assistant's shared frontend storage
 * (administrators write, every dashboard user reads). They extend the dated list in the dashboard mapping;
 * a record replaces a listed entry with the same date. Nothing here changes a controller setting.
 * ---------------------------------------------------------------------------------------------- */
export const TARIFF_STORE_KEY = "thermowatt_tariff";
let tariffRevision = 0; // cards reload their statistics when a change is saved in this browser

const TARIFF_FIELDS = [["peak", "Peak import, $ per kWh", 5], ["offpeak", "Off-peak import, $ per kWh", 5], ["feed_in", "Solar feed-in, $ per kWh", 5], ["supply", "Supply charge, $ per day", 20]];

/** A recorded tariff change, or null when any part of it is unusable. */
export function tariffRecord(raw) {
  const date = String((raw && raw.effective_from) || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return null;
  const out = { effective_from: date };
  for (const [key, , max] of TARIFF_FIELDS) {
    const text = String(raw[key] ?? "").trim();
    const value = text === "" ? NaN : Number(text);
    if (!Number.isFinite(value) || value < 0 || value > max) return null;
    out[key] = value;
  }
  return out;
}

async function storedTariffEntries(hass) {
  const reply = await hass.callWS({ type: "frontend/get_system_data", key: TARIFF_STORE_KEY });
  const value = reply ? reply.value : undefined;
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value.records)) throw new Error("the stored tariff records have an unexpected format");
  return value.records;
}

/** The price configuration with the recorded changes added. */
export function withTariffRecords(config, records) {
  if (!records.length) return config;
  const dates = new Set(records.map((r) => r.effective_from));
  const merge = (list, make) => [...(list || []).filter((e) => !dates.has(String(e.effective_from))), ...records.map(make)];
  return {
    ...config,
    rates: merge(config.rates, (r) => ({ effective_from: r.effective_from, offpeak: r.offpeak, peak: r.peak })),
    export_rates: merge(config.export_rates, (r) => ({ effective_from: r.effective_from, offpeak: r.feed_in, peak: r.feed_in })),
    daily_supply_charge: merge(config.daily_supply_charge, (r) => ({ effective_from: r.effective_from, per_day: r.supply })),
  };
}

export async function withRecordedTariff(hass, config) {
  if (!config.tariff_store) return { config, records: [], error: false };
  try {
    const records = (await storedTariffEntries(hass)).map(tariffRecord).filter(Boolean);
    return { config: withTariffRecords(config, records), records, error: false };
  } catch {
    return { config, records: [], error: true };
  }
}

let tariffWrites = Promise.resolve();

/**
 * Add, replace (same date) or remove one record. A failed or unrecognised read throws, so history is never
 * overwritten; changes from this browser are written one after another.
 */
export function saveTariffRecord(hass, date, record) {
  const write = tariffWrites.then(() => writeTariffRecord(hass, date, record));
  tariffWrites = write.catch(() => {});
  return write;
}

async function writeTariffRecord(hass, date, record) {
  const kept = (await storedTariffEntries(hass)).filter((entry) => entry && entry.effective_from !== date);
  const records = (record ? [...kept, record] : kept).sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)));
  await hass.callWS({ type: "frontend/set_system_data", key: TARIFF_STORE_KEY, value: { version: 1, records } });
  tariffRevision += 1;
}

/** The controller's current tariff settings as one string: cards reload as soon as any of them changes. */
export function liveSignature(hass, config) {
  const live = config && config.live_rates;
  if (!live) return "";
  const states = (hass && hass.states) || {};
  return [live.offpeak, live.peak, live.feed_in, ...Object.keys(live.requires || {})].map((id) => String(states[id]?.state ?? "")).join("|");
}

/** The controller's price now, or the fallback when it cannot be read. */
export function livePrice(hass, id, fallback) {
  const text = String((id && hass?.states?.[id]?.state) ?? "").trim();
  const value = text === "" ? NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Every dated price in force over time, oldest first: what the Energy page's tariff table shows. */
export function tariffHistory(config) {
  const lists = [config.rates, config.export_rates, config.daily_supply_charge].map((list) => (list || []).map((e) => ({ ...e, date: e.effective_from ? String(e.effective_from) : "" })));
  const dates = [...new Set(lists.flatMap((list) => list.map((e) => e.date)))].sort();
  const at = (list, date) => list.filter((e) => e.date <= date && e.date === list.filter((x) => x.date <= date).map((x) => x.date).sort().pop())[0];
  return dates.map((date) => {
    const [rate, feed, supply] = lists.map((list) => at(list, date));
    return { date, peak: rate ? Number(rate.peak) : null, offpeak: rate ? Number(rate.offpeak) : null, feed_in: feed ? Number(feed.peak) : null, supply: supply ? Number(supply.per_day) : null };
  });
}

/** The peak windows in words, with the clock times during daylight saving when the tariff runs on standard time. */
export function scheduleText(tariff) {
  const windows = (tariff && tariff.peak_windows) || [];
  const later = (time) => `${String((Number(time.slice(0, 2)) + 1) % 24).padStart(2, "0")}${time.slice(2)}`;
  const list = (shift) => windows.map((w) => `${shift(w.start)}–${shift(w.end)}`).join(" and ");
  const weekdays = windows.every((w) => (w.days || []).join() === "0,1,2,3,4");
  const head = `Peak ${weekdays ? "Monday to Friday " : ""}${list((t) => t)}`;
  const clock = tariff && tariff.clock === "local" ? " local time" : ` standard time (in daylight saving: ${list(later)} on the clock)`;
  return `${head}${clock}. All other times${weekdays ? " and weekends" : ""} are off-peak.`;
}

/** Going forward, a time or date field has several stops of its own, and is always followed by a button of the same form. */
const inParts = (el) => el?.type === "time" || el?.type === "date";

/** Ask for one tariff change. Resolves to a validated record, or null. */
/**
 * What every form on top of the page shares: Tab stays inside it, Escape and the Back button close only the form, and focus
 * returns to where it was. Returns the function that closes it.
 */
function guardForm(holder, root, onClose) {
  let previous = document.activeElement;
  while (previous?.shadowRoot?.activeElement) previous = previous.shadowRoot.activeElement;
  let open = true;
  const dispose = () => {
    if (!open) return;
    open = false;
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("popstate", dispose);
    window.removeEventListener("location-changed", dispose);
    holder.remove();
    previous?.focus?.({ preventScroll: true });
    onClose();
  };
  const close = () => {
    if (!open) return;
    const marked = Boolean(window.history.state?.twForm);
    dispose();
    if (marked) window.history.back(); // give back the history entry that Back would have used
  };
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      if (inParts(root.activeElement) && !event.shiftKey) return;
      // one stop per group of choices, as the browser does it
      const all = [...root.querySelectorAll("button,select,input")].filter((el) => !el.disabled && el.getClientRects().length &&
        (el.type !== "radio" || el.checked || (!root.querySelector(`input[name="${el.name}"]:checked`) && el === root.querySelector(`input[name="${el.name}"]`))));
      const at = all.indexOf(root.activeElement);
      event.preventDefault();
      all[(at + (event.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
    }
  };
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(holder);
  window.history.pushState({ ...(window.history.state || {}), twForm: true }, "");
  window.addEventListener("popstate", dispose);
  window.addEventListener("location-changed", dispose);
  return close;
}

export function askTariff(initial) {
  if (confirmationOpen || typeof document === "undefined" || !document.body || !document.body.appendChild) return Promise.resolve(null);
  return new Promise((resolve) => {
    const host = document.createElement("div");
    host.setAttribute("data-tw-tariff", "");
    const root = host.attachShadow({ mode: "open" });
    const field = (key, label, type) => `<label>${label}<input name="${key}" type="${type}" ${type === "number" ? 'step="any" min="0" inputmode="decimal"' : ""} value="${escapeHtml(String(initial[key] ?? ""))}" required></label>`;
    root.innerHTML = `<style>
      .back{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
      form{max-width:460px;width:100%;box-sizing:border-box;max-height:100%;overflow:auto;background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);border-radius:16px;padding:16px 20px;border:1px solid var(--divider-color,#444);display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px}
      h2,p,.wide,.btns{grid-column:1/-1;margin:0}
      h2{font-size:18px;font-weight:600}
      p{font-size:13.5px;line-height:1.4;color:var(--secondary-text-color,#aaa)}
      p[role=alert]{color:var(--error-color,#e53935)}
      label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--secondary-text-color,#aaa)}
      input{min-width:0;min-height:44px;box-sizing:border-box;padding:0 10px;border-radius:10px;border:1px solid var(--divider-color,#555);background:transparent;color:var(--primary-text-color,#e1e1e1);font-size:16px;color-scheme:dark light}
      .btns{display:flex;gap:10px;justify-content:flex-end}
      button{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;min-width:96px;padding:0 18px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;font-size:15.5px;font-weight:600;background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 10%,transparent)}
      button[type=submit]{background:var(--primary-color,#03a9f4);color:var(--text-primary-color,#fff)}
      button:focus-visible,input:focus-visible{outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
    </style><div class="back"><form role="dialog" aria-modal="true" aria-label="Record a tariff change" novalidate>
      <h2>Record a tariff change</h2>
      <p>The prices from this date until the next recorded change. Earlier periods keep their prices. A record with the same date is replaced.</p>
      <label class="wide">First day these prices applied<input name="effective_from" type="date" value="${escapeHtml(String(initial.effective_from || ""))}" required></label>
      ${TARIFF_FIELDS.map(([key, label]) => field(key, label, "number")).join("")}
      <p>Prices include GST (solar feed-in has none). This records costs only: set the current import and feed-in prices on the controller too, and in EMHASS.</p>
      <p role="alert" hidden></p>
      <div class="btns"><button type="button" data-answer="no">Cancel</button><button type="submit">Save</button></div>
    </form></div>`;
    let given = null;
    const finish = (answer) => {
      given = answer;
      close();
    };
    root.addEventListener("click", (event) => {
      if (event.target && event.target.closest && event.target.closest("button[data-answer]")) finish(null);
    });
    root.addEventListener("submit", (event) => {
      event.preventDefault();
      const form = root.querySelector("form");
      const record = tariffRecord(Object.fromEntries([["effective_from"], ...TARIFF_FIELDS].map(([key]) => [key, form.elements[key].value])));
      if (record) return finish(record);
      const alert = root.querySelector("[role=alert]");
      alert.textContent = `Fill in the date and all four amounts: zero or more, up to ${TARIFF_FIELDS.map(([, label, max]) => `$${max} (${label.split(",")[0].toLowerCase()})`).join(", ")}.`;
      alert.hidden = false;
    });
    const close = guardForm(host, root, () => {
      confirmationOpen = false;
      resolve(given);
    });
    confirmationOpen = true;
    const first = root.querySelector && root.querySelector("input");
    if (first && first.focus) first.focus();
    host.__tw = { finish, root }; // for tests
  });
}

/** Today's and yesterday's bill for the Home page, from the same statistics, prices and `billFor` as the Energy page. */
export async function loadHouseCost(hass, config, now = Date.now()) {
  const timeZone = config.timezone || DEFAULT_TIMEZONE;
  const dayStart = startOfLocalDay(now, timeZone);
  const yesterday = shiftDay(now, -1, timeZone);
  const tariff = await withRecordedTariff(hass, config);
  const rates = resolveRates(hass.states || {}, tariff.config, now, timeZone);
  const house = await loadHouseBuckets(hass, config, yesterday, now);
  const period = (from, to) =>
    billFor({ importBuckets: house.import, exportBuckets: house.export, from, to, now, tariff: config.tariff, rates: rates.rates, exportRates: rates.exportRates, supplySchedule: tariff.config.daily_supply_charge, wholeHistory: false, timeZone });
  const today = period(dayStart, shiftDay(now, 1, timeZone));
  return { today, yesterday: period(yesterday, dayStart), rates, supply: today.supply, tariffError: tariff.error, generatedAt: now, dayStart };
}

/** Solar used directly today: the package figure, only while the package says its daily meters are complete. */
export function directUseKwh(hass, today, timeZone = DEFAULT_TIMEZONE, now = Date.now()) {
  if (!today || !today.used) return null;
  const states = hass.states || {};
  if (!today.status || !states[today.status] || states[today.status].state !== "ready") return null; // no status, no claim
  return liveKwh(states[today.used], startOfLocalDay(now, timeZone));
}

class ThermowattPowerFlowCard extends Base {
  setConfig(config) {
    for (const key of ["solar_entity", "house_entity", "grid_entity"]) {
      if (!config || !config[key]) throw new Error(`Missing ${key}`);
    }
    this._config = {
      grid_export_positive: true,
      idle_threshold_w: 5,
      stale_seconds: 900,
      title: "Energy now",
      ...config,
    };
    this._key = null;
    this._today = null;
    this._todayEntry?.listeners.delete(this);
    this._todayEntry = null;
  }

  connectedCallback() {
    this._refreshToday();
  }

  set hass(hass) {
    this._hass = hass;
    const c = this._config;
    if (!c) return;
    this._refreshToday();
    const stale = c.stale_seconds;
    const source = c.source_entity ? hass.states[c.source_entity]?.state : null;
    const usable = !c.source_entity || source === "inverter" || source === "hk1000";
    const model = computeFlows({
      solarW: usable ? readWatts(hass.states[c.solar_entity], stale) : null,
      houseW: usable ? readWatts(hass.states[c.house_entity], stale) : null,
      gridW: usable ? readWatts(hass.states[c.grid_entity], stale) : null,
      exportPositive: c.grid_export_positive !== false,
      idleW: c.idle_threshold_w,
    });
    const reduce = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dayStart = c.today ? startOfLocalDay(Date.now(), c.timezone) : null;
    const today = c.today ? { ...this._today, solar: liveKwh(hass.states[c.today.solar], dayStart), used: directUseKwh(hass, c.today, c.timezone) } : null;
    const sourceLabel = !c.source_entity ? "" : source === "inverter" ? "Inverter" : source === "hk1000" ? "HK1000" : "No source";
    const title = sourceLabel ? `${c.title} · ${sourceLabel}` : c.title;
    const key = JSON.stringify([model, reduce, today, title]);
    if (key === this._key) return; // nothing changed: keep animations running, no DOM work
    this._key = key;
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
    }
    const gridTone = { import: "warn", export: "export", idle: "idle", unavailable: "bad" }[model.gridState];
    const kpi = (label, value, tone) => {
      if (value === null || value === undefined) return `<div class="kpi t-${tone}"><div class="lab">${label}</div><div class="val">—</div></div>`;
      const kwh = typeof value === "number" ? value : value.kwh;
      const lower = typeof value === "object" && value.incomplete ? "≥ " : "";
      return `<div class="kpi t-${tone}"><div class="lab">${label}</div><div class="val">${lower}${kwh.toFixed(2)}<span class="unit">kWh</span></div></div>`;
    };
    const withUsed = Boolean(c.today && c.today.used);
    const strip = today
      ? `<div class="kpis${withUsed ? " k4" : ""}">${kpi("Solar today", today.solar, "ok")}${withUsed ? kpi("Used directly", today.used, "ok") : ""}${kpi("Imported today", today.import, "warn")}${kpi("Exported today", today.export, "export")}</div>`
      : "";
    const compact = c.compact
      ? `ha-card{padding:calc(var(--u,11px)*1.15) calc(var(--u,11px)*1.3);gap:calc(var(--u,11px)*.6)}
        .head{min-height:0;gap:calc(var(--u,11px)*.65)}.head ha-icon{--mdc-icon-size:calc(var(--u,11px)*1.9)}
        .title{font-size:max(13.5px,calc(var(--u,11px)*1.12))}.chip{font-size:max(13.5px,calc(var(--u,11px)*1.14));padding:calc(var(--u,11px)*.2) calc(var(--u,11px)*.75)}
        .flow{flex:1 1 0;min-height:calc(var(--u,11px)*var(--tw-flow-min,17.5));max-width:none;margin:0;position:relative}
        .flow svg{position:absolute;inset:0;width:100%;height:100%}
        .flow svg text{font-size:17px}.flow svg text:nth-of-type(n+1):not([font-weight]){font-size:16px}
        .kpis{margin-top:0;gap:calc(var(--u,11px)*.45)}
        .kpi{padding:calc(var(--u,11px)*.52) calc(var(--u,11px)*.5);gap:calc(var(--u,11px)*.28);border-radius:calc(var(--u,11px)*1.05)}
        .kpi .lab{font-size:max(12.5px,calc(var(--u,11px)*1.04));text-transform:none;letter-spacing:.01em;line-height:1.15}
        .kpi .val{font-size:clamp(14px,4.1cqw,20px);margin-top:auto;line-height:1.15;white-space:nowrap}
        .kpi .unit{font-size:max(10.5px,.58em);margin-left:.14em}
        @container (max-width:360px){.kpis.k4 .kpi .val{font-size:clamp(18px,6cqw,24px)}}
        @media (max-width:759px){.flow{flex:1 0 auto;min-height:0}.flow svg{position:static;width:100%;height:auto;max-height:calc(var(--u,11px)*24)}}`
      : "";
    this._root.innerHTML =
      `<ha-card><style>${UI_CSS}
        .flow{max-width:${Math.max(280, Math.min(460, Number(c.diagram_max_width) || 460))}px;width:100%;margin:0 auto}
        .kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:auto}
        .kpis.k4{grid-template-columns:repeat(4,minmax(0,1fr))}
        @container (max-width:360px){.kpis.k4{grid-template-columns:repeat(2,minmax(0,1fr))}}
        .kpi{min-width:0;display:flex;flex-direction:column;justify-content:space-between;gap:6px;padding:10px 10px;border-radius:14px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent)}
        .kpi .lab{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;line-height:1.2;color:var(--secondary-text-color)}
        .kpi .val{margin-top:auto;font-size:clamp(14px,4.2cqw,24px);font-weight:600;line-height:1.15;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--tw-tone)}
        .kpi .unit{font-size:.58em;font-weight:400;margin-left:.16em;color:var(--secondary-text-color)}
        @container (max-width:360px){.kpis.k4 .kpi .val{font-size:clamp(18px,6cqw,24px)}}
        ${compact}
      </style>` +
      `<div class="head">${iconHtml("mdi:flash")}<div class="title">${escapeHtml(title)}</div><span class="chip t-${gridTone}">${escapeHtml(model.gridLabel)}</span></div>` +
      `<div class="flow">${renderSvg(model, reduce)}</div>${strip}</ha-card>`;
  }

  _refreshToday() {
    const c = this._config;
    if (!c || !c.today || !this._hass || typeof this._hass.callWS !== "function") return;
    const now = Date.now();
    const day = startOfLocalDay(now, c.timezone || DEFAULT_TIMEZONE);
    const session = this._hass.connection || this._hass;
    if (!TODAY_CACHE.has(session)) TODAY_CACHE.set(session, new Map());
    const cache = TODAY_CACHE.get(session);
    const cacheKey = JSON.stringify([c.today, c.timezone]);
    let entry = cache.get(cacheKey);
    if (!entry || entry.day !== day) {
      entry = { day, value: null, loadedAt: 0, loading: false, retryAt: 0, listeners: new Set() };
      cache.set(cacheKey, entry);
    }
    if (this._todayEntry !== entry) {
      this._todayEntry?.listeners.delete(this);
      this._todayEntry = entry;
    }
    entry.listeners.add(this);
    this._today = entry.loadedAt && now - entry.loadedAt <= 3 * TODAY_REFRESH_MS ? entry.value : null;
    const due = !entry.loadedAt || now - entry.loadedAt > TODAY_REFRESH_MS;
    if (!due || entry.loading || Date.now() < entry.retryAt) return;
    entry.loading = true;
    loadTodayEnergy(this._hass, c.today, c.timezone || DEFAULT_TIMEZONE, now)
      .then((value) => {
        entry.value = value;
        entry.loadedAt = Date.now();
        entry.retryAt = 0;
      })
      .catch(() => {
        entry.retryAt = Date.now() + 60e3; // keep the last good figures; try again in a minute
      })
      .finally(() => {
        entry.loading = false;
        for (const card of entry.listeners) {
          if (entry.value) card._today = entry.value;
          card._key = null;
          if (card._hass) card.hass = card._hass;
        }
      });
  }

  disconnectedCallback() {
    this._todayEntry?.listeners.delete(this);
    this._todayEntry = null;
  }

  getCardSize() {
    return 6;
  }

  static getStubConfig() {
    return {
      solar_entity: "sensor.goodwe_inverter_pv_power",
      house_entity: "sensor.goodwe_inverter_house_consumption",
      grid_entity: "sensor.goodwe_inverter_meter_active_power",
    };
  }
}

if (typeof customElements !== "undefined" && !customElements.get("thermowatt-power-flow-card")) {
  customElements.define("thermowatt-power-flow-card", ThermowattPowerFlowCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "thermowatt-power-flow-card",
    name: "Thermowatt power flow",
    description: "Solar, house and grid power flow (measured values only)",
  });
}

/* ================================================================================================
 * Shared design system for the display cards below (panel, lights, power flow, device energy).
 * Everything is themed with Home Assistant's own CSS variables, so it follows the dark and light themes.
 * Typography scale: 15 px small caps titles, 40-68 px hero numbers, 20 px stat values, 15-17 px body.
 * ============================================================================================== */
const TONES = ["ok", "warn", "bad", "info", "idle", "export"];

const UI_CSS = `
  :host{display:block;height:100%}
  *{box-sizing:border-box}
  ha-card{height:100%;display:flex;flex-direction:column;gap:12px;padding:14px 16px 16px;container-type:inline-size;overflow:hidden;${PALETTE_CSS}
    --tw-ok:var(--success-color,#43a047);--tw-warn:var(--warning-color,#fb8c00);--tw-bad:var(--error-color,#e53935);
    --tw-info:var(--primary-color,#03a9f4);--tw-idle:var(--secondary-text-color,#9e9e9e)}
  .t-ok{--tw-tone:var(--tw-ok)}.t-warn{--tw-tone:var(--tw-warn)}.t-bad{--tw-tone:var(--tw-bad)}
  .t-info{--tw-tone:var(--tw-info)}.t-idle{--tw-tone:var(--tw-idle)}.t-export{--tw-tone:var(--tw-export)}
  .head{display:flex;align-items:center;gap:10px;min-height:26px}
  .head ha-icon{--mdc-icon-size:20px;color:var(--primary-color);flex:none}
  .title{flex:1;min-width:0;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--secondary-text-color)}
  .chip{display:inline-flex;align-items:center;gap:6px;padding:3px 11px;border-radius:999px;font-size:13px;font-weight:500;white-space:nowrap;
    color:var(--tw-tone,var(--tw-idle));background:color-mix(in srgb,var(--tw-tone,var(--tw-idle)) 16%,transparent)}
  .chips{display:flex;flex-wrap:wrap;gap:8px}
  .heroes{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 20px}
  .hero .lab{font-size:14px;color:var(--secondary-text-color)}
  .hero .val{font-size:clamp(34px,10cqw,48px);font-weight:500;line-height:1.05;letter-spacing:-.02em;color:var(--primary-text-color)}
  .heroes.multi .val{font-size:clamp(30px,8cqw,42px)}
  .hero .unit{font-size:.4em;font-weight:400;color:var(--secondary-text-color);margin-left:.18em;letter-spacing:0}
  .hero .cap{font-size:15px;color:var(--secondary-text-color);margin-top:2px}
  .hero.t-ok .val,.hero.t-warn .val,.hero.t-bad .val,.hero.t-info .val{color:var(--tw-tone)}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
  .stats.cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}.stats.cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.stats.cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}
  @container (max-width:360px){.stats.cols-3,.stats.cols-4{grid-template-columns:repeat(2,minmax(0,1fr))}}
  .stat{padding:9px 12px;border-radius:12px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent)}
  .stat .lab{font-size:12.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--secondary-text-color)}
  .stat .val{font-size:18px;font-weight:600;margin-top:3px;color:var(--primary-text-color)}
  .stat.t-ok .val,.stat.t-warn .val,.stat.t-bad .val,.stat.t-info .val{color:var(--tw-tone)}
  .stat .det{font-size:14.5px;color:var(--secondary-text-color);margin-top:2px}
  .group+.group{margin-top:6px}
  .group h4{margin:0 0 4px;font-size:13px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--secondary-text-color)}
  .row{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:8px 0;border-top:1px solid var(--divider-color,#444)}
  .row:first-of-type{border-top:0}
  .row .k{font-size:14.5px;color:var(--secondary-text-color);flex:0 1 auto}
  .row .v{font-size:15.5px;font-weight:500;text-align:right;line-height:1.35;min-width:0;font-variant-numeric:tabular-nums;color:var(--primary-text-color)}
  .dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px;vertical-align:0;background:var(--tw-tone,var(--tw-idle))}
  .note{margin:0;font-size:13.5px;line-height:1.45;color:var(--secondary-text-color)}
  .note b,.note strong{color:var(--primary-text-color)}
  .actions{display:grid;gap:8px}
  .action{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:12px;padding:10px 14px;min-height:48px;border-radius:12px;
    background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);color:var(--primary-text-color)}
  .action:hover{background:color-mix(in srgb,var(--primary-color) 16%,transparent)}
  .action:focus-visible{outline:2px solid var(--primary-color)}
  .action ha-icon{--mdc-icon-size:26px;color:var(--primary-color);flex:none}
  .action .t{font-size:15.5px;font-weight:500}.action .d{font-size:13.5px;color:var(--secondary-text-color)}
`;

const ICON_PATTERN = /^[a-z0-9-]+:[a-z0-9-]+$/;
const iconHtml = (name) => (ICON_PATTERN.test(String(name || "")) ? `<ha-icon icon="${name}"></ha-icon>` : "");
const toneClass = (tone) => ` t-${TONES.includes(tone) ? tone : "idle"}`;
const chipHtml = (chip) =>
  chip && chip.text ? `<span class="chip${toneClass(chip.tone)}">${chip.icon ? iconHtml(chip.icon) : ""}${escapeHtml(chip.text)}</span>` : "";

/** Render one panel model (see thermowatt-panel-card). Every dynamic string is escaped; a missing value is a dash, never 0. */
export function renderPanel(model, actions = [], opts = {}) {
  const m = model && typeof model === "object" && !Array.isArray(model) ? model : {};
  const show = (v) => (v === null || v === undefined || v === "" ? "—" : String(v));
  const skip = new Set(opts.skip || []);
  const grid = opts.layout === "grid";
  let html = `<div class="head">${iconHtml(opts.icon || m.icon)}<div class="title">${escapeHtml(opts.title || m.title || "")}</div>${grid || skip.has("badge") ? "" : chipHtml(m.badge)}</div>`;
  if (grid) html += attentionBanner(m);
  const heroes = skip.has("heroes") ? [] : Array.isArray(m.heroes) ? m.heroes : m.hero ? [m.hero] : [];
  if (heroes.length) {
    html += `<div class="heroes${heroes.length > 1 ? " multi" : ""}">`;
    for (const h of heroes) {
      html +=
        `<div class="hero${toneClass(h.tone)}">` +
        (h.label ? `<div class="lab">${escapeHtml(h.label)}</div>` : "") +
        `<div class="val">${escapeHtml(show(h.value))}${h.unit && h.value !== null && h.value !== undefined && h.value !== "" ? `<span class="unit">${escapeHtml(h.unit)}</span>` : ""}</div>` +
        (h.caption ? `<div class="cap">${escapeHtml(h.caption)}</div>` : "") +
        "</div>";
    }
    html += "</div>";
  }
  if (Array.isArray(m.chips) && m.chips.length) html += `<div class="chips">${m.chips.map(chipHtml).join("")}</div>`;
  if (!skip.has("stats") && Array.isArray(m.stats) && m.stats.length) {
    html += `<div class="stats${[2, 3, 4].includes(m.columns) ? ` cols-${m.columns}` : ""}">`;
    for (const s of m.stats) {
      html += `<div class="stat${toneClass(s.tone)}"><div class="lab">${escapeHtml(s.label || "")}</div><div class="val">${escapeHtml(show(s.value))}</div>${s.detail ? `<div class="det">${escapeHtml(s.detail)}</div>` : ""}</div>`;
    }
    html += "</div>";
  }
  let groups = [...(Array.isArray(m.rows) && m.rows.length ? [{ rows: m.rows }] : []), ...(Array.isArray(m.groups) ? m.groups : [])];
  if (grid) groups = groups.filter((g) => g.title !== "Needs attention"); // the banner shows it
  if (Array.isArray(opts.only_groups) && opts.only_groups.length) groups = groups.filter((g) => opts.only_groups.includes(g.title));
  const rowsHtml = (g) => (g.rows || []).map((r) => `<div class="row"><span class="k">${escapeHtml(r.label || "")}</span><span class="v${toneClass(r.tone)}">${r.tone ? '<span class="dot"></span>' : ""}${escapeHtml(show(r.value))}</span></div>`).join("");
  if (grid) html += `<div class="gridgroups">`;
  const collapsedGroups = [];
  for (const g of groups) {
    if (g.collapsed) {
      collapsedGroups.push(`<details class="group collapsed"><summary>${escapeHtml(g.title || "More")}</summary>${rowsHtml(g)}</details>`);
      continue;
    }
    html += `<div class="group${grid ? " gcard" : ""}">${g.title ? `<h4>${escapeHtml(g.title)}</h4>` : ""}${rowsHtml(g)}</div>`;
  }
  if (grid) html += "</div>";
  html += collapsedGroups.join("");
  for (const line of Array.isArray(m.lines) ? m.lines : []) html += `<p class="note">${escapeHtml(line)}</p>`;
  if (actions.length) {
    html += '<div class="actions">';
    actions.forEach((a, i) => {
      html += `<button class="action" data-action="${i}">${iconHtml(a.icon || "mdi:cog-outline")}<span><span class="t">${escapeHtml(a.label || "")}</span>${a.detail ? `<br><span class="d">${escapeHtml(a.detail)}</span>` : ""}</span></button>`;
    });
    html += "</div>";
  }
  return html;
}

/** The System page's attention banner: every item with its tone, or one calm line when there is nothing. */
function attentionBanner(m) {
  const items = Array.isArray(m.attention) ? m.attention.filter((i) => i && i.text) : null;
  if (items === null) return "";
  if (!items.length) return `<div class="banner t-ok">${iconHtml("mdi:check-circle-outline")}<span>Nothing needs attention</span></div>`;
  const worst = items.some((i) => i.tone === "bad") ? "bad" : "warn";
  return `<div class="banner t-${worst}">${iconHtml("mdi:alert-outline")}<span>${items.map((i) => `<span class="chip${toneClass(i.tone)}">${escapeHtml(i.text)}</span>`).join(" ")}</span></div>`;
}

/** Parse what a rendered template returned: a JSON string, or the object Home Assistant already parsed. */
export function parsePanelResult(result) {
  if (result && typeof result === "object") return result;
  const text = String(result === undefined || result === null ? "" : result).trim();
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the template must return a JSON object");
  return parsed;
}

function navigateTo(path) {
  // a bare view path ("system") is relative to the dashboard that is open, so it works under any dashboard URL
  const target = String(path).startsWith("/") ? path : window.location.pathname.replace(/[^/]*\/?$/, path);
  window.history.pushState(null, "", target);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
}

const BaseUi = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

/**
 * <thermowatt-panel-card>: a large-type read-only information card. The plain-English text is produced by a
 * Home Assistant TEMPLATE (rendered server-side through the same render_template subscription the markdown
 * card uses) that returns a JSON object {title, icon, badge, hero|heroes, chips, stats, groups|rows, lines};
 * this card only lays it out. `model` may be given instead of `template` for static content. `actions` are
 * navigation buttons ({label, detail, icon, path}). It never calls a service.
 */
class ThermowattPanelCard extends BaseUi {
  setConfig(config) {
    if (!config || (!config.template && !config.model)) throw new Error("template or model is required");
    for (const a of config.actions || []) {
      if (typeof a.path !== "string" || !a.path.startsWith("/")) throw new Error("an action path must start with /");
    }
    this._unsubscribe();
    this._config = { ...config };
    this._model = config.model || null;
    this._error = null;
    this._key = null;
  }

  connectedCallback() {
    this._subscribe();
  }

  disconnectedCallback() {
    this._unsubscribe();
  }

  _unsubscribe() {
    this._subToken = (this._subToken || 0) + 1;
    if (this._unsub) {
      const pending = this._unsub;
      this._unsub = null;
      Promise.resolve(pending).then((unsub) => typeof unsub === "function" && unsub());
    }
  }

  set hass(hass) {
    this._hass = hass;
    this._subscribe();
    this._render();
  }

  _subscribe() {
    const c = this._config;
    if (!c || !c.template || !this._hass || this._unsub || this.isConnected === false) return;
    if (!this._hass.connection || !this._hass.connection.subscribeMessage) return;
    const token = (this._subToken = (this._subToken || 0) + 1);
    const pending = Promise.resolve(
      this._hass.connection.subscribeMessage((message) => {
        if (this._subToken === token) this._onMessage(message);
      }, {
        type: "render_template",
        template: c.template,
        report_errors: true,
      })
    );
    this._unsub = pending;
    pending.then(
      (unsub) => {
        if (this._unsub === pending && this.isConnected === false) {
          this._unsub = null;
          if (typeof unsub === "function") unsub();
        }
      },
      (error) => {
        if (this._subToken === token) {
          this._unsub = null;
          this._error = String(error && error.message ? error.message : error);
          this._render();
        }
      }
    );
  }

  _onMessage(message) {
    try {
      if (message.error) throw new Error(message.error);
      this._model = parsePanelResult(message.result);
      this._error = null;
    } catch (error) {
      this._error = String(error && error.message ? error.message : error);
    }
    this._render();
  }

  getCardSize() {
    return this._config && this._config.size ? this._config.size : 4;
  }

  _render() {
    if (!this._config) return;
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      this._root.addEventListener("click", (event) => {
        const button = event.target.closest("button[data-action]");
        if (!button) return;
        const action = (this._config.actions || [])[Number(button.dataset.action)];
        if (action) navigateTo(action.path);
      });
    }
    const body = this._error
      ? `<div class="head"><div class="title">${escapeHtml((this._model && this._model.title) || this._config.title || "Unavailable")}</div></div><p class="note">This card could not be shown (${escapeHtml(this._error)}). The rest of the dashboard is unaffected.</p>`
      : this._model
        ? renderPanel(this._model, this._config.actions || [], this._config)
        : `<div class="head"><div class="title">${escapeHtml(this._config.title || "")}</div></div><p class="note">Loading…</p>`;
    const key = body;
    if (key === this._key) return; // unchanged: no DOM work, focus and hover survive
    this._key = key;
    this._root.innerHTML = `<ha-card><style>${UI_CSS}${PANEL_EXTRA_CSS}</style>${body}</ha-card>`;
  }
}

const PANEL_EXTRA_CSS = `
  .banner{display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:12px;font-size:15px;font-weight:500;color:var(--tw-tone);background:color-mix(in srgb,var(--tw-tone) 14%,transparent)}
  .banner ha-icon{--mdc-icon-size:22px;flex:none}
  .banner .chip{margin:2px 4px 2px 0}
  .gridgroups{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px;align-items:start}
  .gcard{padding:12px 14px;border-radius:14px;background:color-mix(in srgb,var(--primary-text-color) 5%,transparent)}
  .gcard h4{margin:0 0 4px}
  details.collapsed{margin-top:2px}
  details.collapsed summary{list-style:none;cursor:pointer;font-size:14px;color:var(--secondary-text-color);min-height:34px;display:flex;align-items:center;gap:6px}
  details.collapsed summary::-webkit-details-marker{display:none}
  details.collapsed summary::before{content:"▸";display:inline-block;width:.9em;color:var(--secondary-text-color)}
  details.collapsed[open] summary::before{content:"▾"}
`;

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-lights-card>: every eligible light, discovered at run time (nothing to regenerate when a light is
 * added). Each light shows its friendly name and state, a tap to switch it, and a brightness slider only when it
 * can dim. A light is NOT shown when it is: excluded (the `exclude` list, or a Home Assistant label named by
 * `exclude_label`), hidden or a configuration/diagnostic entity in the registry, unavailable, a light GROUP
 * (its members are shown instead) or a duplicate (same device and name as one already shown).
 * `lights` (entity + optional name) may still pin an order or a display name; `names` renames by entity ID.
 * ---------------------------------------------------------------------------------------------- */
/** "light.hall_light" -> "Hall light": a readable name when Home Assistant gives the entity no friendly name. */
export function prettyEntityName(entityId) {
  const text = String(entityId).split(".").pop().replace(/_+/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : String(entityId);
}

/** Integrations whose "light" entities belong to a camera (infrared, illuminator, floodlight), not to the household. */
const CAMERA_PLATFORMS = new Set(["dahua", "onvif", "reolink", "amcrest", "hikvision", "frigate", "unifiprotect", "generic", "ffmpeg", "mjpeg", "tapo_control", "ezviz", "imou", "foscam"]);
const CAMERA_TEXT = /infra[\s_-]?red|illuminator|camera|night[\s_-]?vision|(^|[\s_.])ir[\s_-]?(light|led|lamp)\b/i;
const cameraDeviceCache = new WeakMap();

/** Whether an entity is part of the camera / security system: such lights are never shown or switched by the dashboard. */
// switches of these integrations are controls (fan and towel requests, heater settings), never a household light
const CONTROL_PLATFORMS = new Set(["tapo_smart_controller", "thermann_shadow"]);

/** A relay that must never be treated as a light: named in `never` (fans, towel rails, garage) or a controller switch. */
export function isNeverLight(hass, entityId, never = []) {
  if (never.includes(entityId)) return true;
  const entry = (hass.entities || {})[entityId] || {};
  return entityId.startsWith("switch.") && CONTROL_PLATFORMS.has(entry.platform || entry.pl);
}

export function isCameraEntity(hass, entityId) {
  const registry = hass.entities || {};
  const entry = registry[entityId] || {};
  if (CAMERA_PLATFORMS.has(entry.platform || entry.pl)) return true;
  const device = entry.device_id || entry.di;
  if (device) {
    let cameras = cameraDeviceCache.get(registry);
    if (!cameras) {
      cameras = new Set();
      for (const [id, other] of Object.entries(registry)) if (id.startsWith("camera.")) cameras.add(other.device_id || other.di);
      cameraDeviceCache.set(registry, cameras);
    }
    if (cameras.has(device)) return true;
  }
  const state = (hass.states || {})[entityId];
  return CAMERA_TEXT.test(`${entityId.split(".")[1]} ${(state && state.attributes && state.attributes.friendly_name) || ""}`);
}

/**
 * The lights to show. `discover: false` = exactly the household list in `config.lights` (a light or a relay switch),
 * plus switches the owner labelled `show_as_light`; anything else is listed as not shown.
 */
export function discoverLights(hass, config) {
  const listedOnly = config.discover === false;
  const exclude = new Set((config.exclude || []).map(String));
  const label = config.exclude_label ? String(config.exclude_label) : "";
  const names = config.names || {};
  const states = hass.states || {};
  const registry = hass.entities || {};
  const out = [];
  const seen = new Set();
  const seenDevice = new Set();
  let unavailable = 0;
  const excluded = []; // every light that is NOT shown, with the plain-English reason (the Lights page lists them)
  const showLabel = config.show_as_light_label === undefined ? "show_as_light" : String(config.show_as_light_label || "");
  const labelsOf = (entry) => entry.labels || entry.lb || [];
  const skip = (entityId, name, reason) => {
    seen.add(entityId);
    excluded.push({ entityId, name, reason });
  };
  const never = (config.never || []).map(String);
  const relayLabelled = (id) => ["switch", "input_boolean"].includes(id.split(".")[0]) && Boolean(showLabel) && labelsOf(registry[id] || {}).includes(showLabel);
  const consider = (entityId, pinnedName, pinned = false) => {
    if (seen.has(entityId)) return;
    if (isCameraEntity(hass, entityId) || isNeverLight(hass, entityId, never)) return void seen.add(entityId); // not household lighting: not even listed
    // listed in the mapping or labelled by the owner: an explicit light keeps its place when unavailable
    const listed = listedOnly && (pinned || relayLabelled(entityId));
    const state = states[entityId] || (listed ? { state: "unavailable", attributes: {} } : undefined);
    const entry = registry[entityId] || {};
    const attrs = (state && state.attributes) || {};
    const name = names[entityId] || pinnedName || attrs.friendly_name || prettyEntityName(entityId);
    if (exclude.has(entityId)) return skip(entityId, name, "Excluded in the dashboard configuration");
    if (!state) return skip(entityId, name, "Home Assistant has not loaded it (disabled, removed or still starting)");
    if (entry.hidden || entry.hb) return skip(entityId, name, "Hidden in the entity settings");
    if (entry.entity_category || entry.ec) return skip(entityId, name, "A configuration or diagnostic entity, not a light");
    if (label && labelsOf(entry).includes(label)) return skip(entityId, name, `Has the "${label}" label`);
    if (config.exclude_groups !== false && Array.isArray(attrs.entity_id) && attrs.entity_id.length) return skip(entityId, name, "A light group: its member lights are shown instead");
    const deviceId = entry.device_id || entry.di;
    const duplicate = deviceId ? `${deviceId}|${String(name).toLowerCase()}` : null;
    if (duplicate && seenDevice.has(duplicate)) return skip(entityId, name, "A duplicate of a light already shown (same device and name)");
    if (state.state === "unavailable" || state.state === "unknown") {
      if (!config.show_unavailable && !listed) { // a listed light keeps its place and says it is unavailable
        unavailable += 1;
        skip(entityId, name, `Currently ${state.state}`);
        return;
      }
    }
    seen.add(entityId);
    if (duplicate) seenDevice.add(duplicate);
    out.push({ entityId, name, state, domain: entityId.split(".")[0] });
  };
  for (const l of config.lights || []) consider(l.entity, l.name, true); // pinned first, in the configured order
  // A switch (a smart plug or relay that powers a lamp) is shown as a light only when the owner gives it the
  // `show_as_light` label: Home Assistant cannot tell a lamp plug from a heater plug, so it is never guessed.
  const labelled = Object.keys(states).filter((id) => relayLabelled(id) && !isNeverLight(hass, id, never));
  const rest = [...Object.keys(states).filter((id) => id.startsWith("light.")), ...labelled].filter((id) => !seen.has(id));
  const shownName = (id) => String(names[id] || (states[id].attributes || {}).friendly_name || prettyEntityName(id));
  rest.sort((a, b) => shownName(a).localeCompare(shownName(b), undefined, { numeric: true }));
  for (const id of rest) {
    if (listedOnly && !labelled.includes(id)) {
      if (!isCameraEntity(hass, id)) skip(id, shownName(id), "Not in the household light list (add it to the dashboard mapping to show it)");
      seen.add(id);
    } else consider(id, null);
  }
  // Switches that LOOK like lamps but carry no label: never shown automatically, listed as a hint.
  const lampLike = /light|lamp|lantern|downlight|porch|garden|deck|patio|spot/i;
  const settingLike = /auto[-_ ]?(update|off)|power[-_ ]protection|led[-_ ]|night[-_ ]mode|enabled$/i;
  const candidates = [];
  for (const id of Object.keys(states)) {
    if (!id.startsWith("switch.") || seen.has(id) || isCameraEntity(hass, id) || isNeverLight(hass, id, never)) continue;
    // A plug's own settings (TP-Link "Auto-update enabled", "Auto-off"...) are not lamps, whatever the plug is called.
    const entry = registry[id] || {};
    if (entry.entity_category || entry.ec || entry.hidden || entry.hb) continue;
    const text = `${id} ${(states[id].attributes || {}).friendly_name || ""}`;
    if (settingLike.test(text)) continue;
    if (lampLike.test(text)) candidates.push({ entityId: id, name: (states[id].attributes || {}).friendly_name || prettyEntityName(id), state: states[id].state });
  }
  return { lights: out, unavailable, excluded, candidates };
}

/** Brightness 1-100 for a dimmable light that is on, else null. */
export function brightnessPct(state) {
  if (!state || state.state !== "on") return null;
  const raw = (state.attributes || {}).brightness;
  if (raw === null || raw === undefined || raw === "") return null;
  const b = Number(raw);
  return Number.isFinite(b) ? Math.max(1, Math.round((b / 255) * 100)) : null;
}

/** A light dims when it supports any colour mode other than plain on/off. */
export function isDimmable(state) {
  const modes = (state && state.attributes && state.attributes.supported_color_modes) || [];
  return modes.length > 0 && modes.some((m) => m !== "onoff");
}

class ThermowattLightsCard extends BaseUi {
  setConfig(config) {
    this._config = { title: "Lights", discover: true, exclude_label: "hide_from_dashboard", show_as_light_label: "show_as_light", ...config };
    for (const l of this._config.lights || []) if (!l || typeof l.entity !== "string" || !/^(light|switch|input_boolean)\./.test(l.entity)) throw new Error("every listed light needs a light or switch entity");
    this._key = null;
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  disconnectedCallback() {
    this._dragging = false; // a press that ends elsewhere must not leave the card waiting for it
  }

  getCardSize() {
    return 3;
  }

  _settings(entityId) {
    const lights = discoverLights(this._hass, this._config).lights;
    const light = lights.find((l) => l.entityId === entityId);
    if (!light) return;
    const names = Object.fromEntries(lights.map((l) => [l.entityId, l.name]));
    openSheet(this, { kind: "light", entityId, name: light.name, names, household: this._config.household });
  }

  _render() {
    if (!this._config || !this._hass) return;
    const found = discoverLights(this._hass, this._config);
    const lights = found.lights;
    const how = (l) => (isPending(l.entityId, JSON.stringify([l.state.state])) ? "Working…" : lightMode(this._hass, this._config.household, l.entityId, Date.now(), this._config.timezone)?.text || "");
    if (this._dragging) return;
    const readoutOf = (l) => {
      const isOn = l.state.state === "on";
      const pct = l.domain === "light" && isDimmable(l.state) ? brightnessPct(l.state) : null;
      return [how(l) === "Auto" ? "" : how(l), isOn ? (pct === null ? "On" : `${pct}%`) : l.state.state === "off" ? "Off" : "Unavailable"].filter(Boolean).join(" · ");
    };
    // the words count down on their own: a new second must not replace a slider or button in use
    for (const l of lights) {
      const line = [...(this._root?.querySelectorAll?.("button[data-toggle]") || [])].find((b) => b.dataset.toggle === l.entityId)?.closest(".light")?.querySelector(".lt-s");
      if (line && line.textContent !== readoutOf(l)) line.textContent = readoutOf(l);
    }
    const key = JSON.stringify([this._config.all_off, found.unavailable, this._config.diagnostics ? [found.excluded, found.candidates] : 0, lights.map((l) => [l.entityId, l.name, l.state.state, l.state.attributes?.brightness, isDimmable(l.state)])]);
    if (key === this._key) return;
    this._key = key;
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      bindLongPress(this._root, ".lt-top .lt-n", (name) => this._settings(name.closest(".lt-top").querySelector("button[data-cog]").dataset.cog));
      this._root.addEventListener("click", (event) => {
        const all = event.target.closest("button[data-alloff]");
        if (all && all.dataset && all.dataset.alloff !== undefined) {
          // exactly the lights this card shows that are on now: nothing excluded, hidden or unavailable is touched
          const shown = discoverLights(this._hass, this._config).lights.filter((l) => l.state.state === "on");
          const byDomain = new Map();
          for (const l of shown) byDomain.set(l.domain, [...(byDomain.get(l.domain) || []), l.entityId]);
          for (const [domain, ids] of byDomain) sendDashboardService(this, this._hass, domain === "light" ? "light" : "homeassistant", "turn_off", { entity_id: ids });
          return;
        }
        const cog = event.target.closest("button[data-cog]");
        if (cog?.dataset.cog) return void this._settings(cog.dataset.cog);
        const tile = event.target.closest("button[data-toggle]");
        if (!tile || tile.disabled) return;
        const id = tile.dataset.toggle;
        const name = tile.closest(".light")?.querySelector(".lt-n")?.textContent || id;
        if (validState(this._hass, id)) runPlan(this, (hass) => lightPlan(hass, this._config.household, id, name));
      });
      for (const [type, on] of [["pointerdown", true], ["pointerup", false], ["pointercancel", false]]) {
        this._root.addEventListener(type, (event) => {
          this._dragging = on && Boolean(event.target.closest?.("input[data-brightness]"));
        });
      }
      this._root.addEventListener("input", (event) => {
        const slider = event.target.closest("input[data-brightness]");
        if (!slider || slider.disabled) return;
        const pct = Math.max(1, Math.min(100, Number(slider.value) || 1));
        slider.style.setProperty("--pct", `${pct}%`);
        const readout = slider.closest(".light")?.querySelector(".lt-s");
        if (readout) readout.textContent = `${pct}%`;
      });
      this._root.addEventListener("change", (event) => {
        this._dragging = false;
        const slider = event.target.closest("input[data-brightness]");
        if (slider && !slider.disabled && stateOf(this._hass, slider.dataset.brightness)?.state === "on") sendDashboardService(this, this._hass, "light", "turn_on", { entity_id: slider.dataset.brightness, brightness_pct: Number(slider.value) });
      });
    }
    const on = lights.filter((l) => l.state.state === "on").length;
    const density = lights.length > 8 ? "dense" : lights.length > 4 ? "medium" : "roomy";
    let body = `<div class="head">${iconHtml("mdi:lightbulb-group")}<div class="title">${escapeHtml(this._config.title)}</div>${lights.length ? `<span class="chip${on ? " t-warn" : " t-idle"}">${on} of ${lights.length} on</span>` : ""}</div>`;
    if (!lights.length) body += '<p class="note">No lights were found. Lights appear here automatically when Home Assistant has them.</p>';
    body += `<div class="lights ${density}">`;
    for (const l of lights) {
      const s = l.state.state;
      const isOn = s === "on";
      const usable = isOn || s === "off";
      const canDim = l.domain === "light" && isDimmable(l.state);
      const pct = canDim ? brightnessPct(l.state) : null;
      const sliderVal = isOn ? (pct === null ? 100 : pct) : 0;
      const readout = readoutOf(l);
      const ariaState = isOn ? (pct === null ? "On" : `On, ${pct}%`) : s === "off" ? "Off" : "Unavailable";
      const sliderSlot = canDim
        ? `<div class="sl"><input type="range" min="${isOn ? 1 : 0}" max="100" value="${sliderVal}" style="--pct:${sliderVal}%" data-brightness="${escapeHtml(l.entityId)}" aria-label="${escapeHtml(l.name)} brightness"${isOn ? "" : " disabled"}></div>`
        : '<div class="sl-none" aria-hidden="true">On / off only</div>';
      body +=
        `<div class="light${isOn ? " on" : ""}${usable ? "" : " off-line"}">` +
        `<div class="lt-top">${iconHtml(isOn ? "mdi:lightbulb-on" : "mdi:lightbulb-outline")}<span class="lt-n" title="${escapeHtml(l.name)}">${escapeHtml(l.name)}</span><span class="lt-s">${escapeHtml(readout)}</span>` +
        `<button class="pwr" role="switch" aria-checked="${isOn ? "true" : "false"}" data-toggle="${escapeHtml(l.entityId)}"${usable ? "" : " disabled"} aria-label="${escapeHtml(l.name)}: ${escapeHtml(ariaState)}"></button><button class="cog" data-cog="${escapeHtml(l.entityId)}" aria-label="Settings: ${escapeHtml(l.name)}">${iconHtml("mdi:tune-variant")}</button></div>` +
        sliderSlot +
        "</div>";
    }
    body += "</div>";
    if (this._config.all_off && on > 0) body += `<button class="alloff" data-alloff aria-label="Turn off the ${on} displayed light${on === 1 ? "" : "s"} that are on">${iconHtml("mdi:lightbulb-off-outline")}All displayed lights off</button>`;
    if (found.unavailable && !this._config.diagnostics) body += `<p class="note small">${found.unavailable} unavailable light${found.unavailable === 1 ? " is" : "s are"} not shown.</p>`;
    if (this._config.diagnostics) {
      const row = (r) => `<li><b>${escapeHtml(r.name)}</b> <code>${escapeHtml(r.entityId)}</code><br><span>${escapeHtml(r.reason)}</span></li>`;
      body += '<details class="diag"><summary>Light troubleshooting</summary>';
      body += `<details class="diag"><summary>Troubleshooting: why some lights are not shown (${found.excluded.length})</summary>${found.excluded.length ? `<ul>${found.excluded.map(row).join("")}</ul>` : '<p class="note small">Every light entity Home Assistant has loaded is shown above.</p>'}</details>`;
      if (found.candidates.length) {
        body += `<details class="diag"><summary>Troubleshooting: switches that look like lamps (${found.candidates.length})</summary><p class="note small">Home Assistant lists these as switches, not lights. To show one here, add the label <b>${escapeHtml(this._config.show_as_light_label)}</b> to it in Settings → Areas, labels &amp; zones → Labels.</p><ul>${found.candidates.map((r) => `<li><b>${escapeHtml(r.name)}</b> <code>${escapeHtml(r.entityId)}</code> <span>(${escapeHtml(r.state)})</span></li>`).join("")}</ul></details>`;
      }
      body += '<details class="diag"><summary>Troubleshooting: a light that never appears</summary><p class="note small">A light Home Assistant has disabled, or an entity of another type, is not in this list. Settings → Devices &amp; services → Entities shows disabled entities.</p></details></details>';
    }
    this._root.innerHTML = `<ha-card><style>${UI_CSS}
      .lights{display:flex;flex-direction:column;gap:10px}
      .lights.medium{gap:8px}
      .lights.dense{gap:6px}
      .light{display:flex;flex-direction:column;justify-content:center;gap:6px;padding:10px 14px;border-radius:14px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);min-width:0}
      .light.on{background:color-mix(in srgb,var(--state-light-active-color,#ffc107) 20%,transparent)}
      .light.off-line{opacity:.55}
      .lt-top{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto auto;column-gap:10px;align-items:center;min-height:28px}
      .pwr::after{content:"";position:absolute;inset:-11px -2px}
      .cog{all:unset;box-sizing:border-box;cursor:pointer;width:48px;height:48px;margin:-10px -8px -10px 0;display:flex;align-items:center;justify-content:center;border-radius:12px}
      .cog:focus-visible{outline:2px solid var(--primary-color)}.cog ha-icon,.light.on .cog ha-icon{--mdc-icon-size:20px;color:var(--secondary-text-color)}
      .lt-n{user-select:none;-webkit-user-select:none}
      .lt-top ha-icon{--mdc-icon-size:24px;color:var(--secondary-text-color);flex:none}
      .light.on .lt-top ha-icon{color:var(--state-light-active-color,#ffc107)}
      .lt-n{font-size:16px;font-weight:600;line-height:1.2;color:var(--primary-text-color);white-space:normal;overflow-wrap:anywhere;min-width:0}
      .lt-s{font-size:14px;font-weight:500;color:var(--secondary-text-color);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;min-width:3.4em}
      @container (max-width:430px){
        .light .lt-top{grid-template-columns:auto minmax(0,1fr) auto auto;gap:3px 8px}
        .light .lt-s{grid-row:2;grid-column:2/-1;text-align:left;white-space:normal}
      }
      .light.on .lt-s{color:var(--primary-text-color)}
      .pwr{all:unset;box-sizing:border-box;cursor:pointer;position:relative;flex:none;width:44px;height:26px;border-radius:999px;background:color-mix(in srgb,var(--primary-text-color) 22%,transparent);transition:background .15s ease}
      .pwr::before{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#f0f0f0;box-shadow:0 1px 3px rgba(0,0,0,.38);transition:transform .15s ease}
      .light.on .pwr{background:var(--state-light-active-color,#ffc107)}
      .light.on .pwr::before{transform:translateX(18px);background:#fff}
      .pwr[disabled]{cursor:default;opacity:.45}
      .pwr:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px}
      .sl{display:flex;align-items:center;height:22px}
      .sl-none{height:22px;display:flex;align-items:center;font-size:12.5px;color:var(--secondary-text-color);opacity:.72}
      input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:22px;margin:0;background:transparent;cursor:pointer;touch-action:pan-y}
      input[type=range]::-webkit-slider-runnable-track{height:6px;border-radius:999px;background:linear-gradient(to right,var(--state-light-active-color,#ffc107) var(--pct,0%),color-mix(in srgb,var(--primary-text-color) 18%,transparent) var(--pct,0%))}
      input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:18px;height:18px;border-radius:50%;margin-top:-6px;background:var(--state-light-active-color,#ffc107);box-shadow:0 1px 3px rgba(0,0,0,.45)}
      input[type=range]::-moz-range-track{height:6px;border-radius:999px;background:color-mix(in srgb,var(--primary-text-color) 18%,transparent)}
      input[type=range]::-moz-range-progress{height:6px;border-radius:999px;background:var(--state-light-active-color,#ffc107)}
      input[type=range]::-moz-range-thumb{width:18px;height:18px;border:0;border-radius:50%;background:var(--state-light-active-color,#ffc107);box-shadow:0 1px 3px rgba(0,0,0,.45)}
      input[type=range]:focus-visible{outline:2px solid var(--primary-color);outline-offset:2px;border-radius:8px}
      input[type=range]:disabled{cursor:default;pointer-events:none;opacity:.45}
      input[type=range]:disabled::-webkit-slider-runnable-track{background:color-mix(in srgb,var(--primary-text-color) 18%,transparent)}
      input[type=range]:disabled::-webkit-slider-thumb{background:var(--secondary-text-color,#9e9e9e);box-shadow:none}
      input[type=range]:disabled::-moz-range-thumb{background:var(--secondary-text-color,#9e9e9e);box-shadow:none}
      .dense .light{padding:8px 12px}.dense .lt-n{font-size:15px}.dense .lt-top ha-icon{--mdc-icon-size:21px}
      .small{font-size:13.5px}
      .alloff{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;min-height:46px;border-radius:12px;font-size:15px;font-weight:600;background:color-mix(in srgb,var(--primary-text-color) 8%,transparent);color:var(--primary-text-color)}
      .alloff:hover{background:color-mix(in srgb,var(--primary-color) 18%,transparent)}.alloff:focus-visible{outline:2px solid var(--primary-color)}.alloff ha-icon{--mdc-icon-size:20px;color:var(--secondary-text-color)}
      .diag{margin-top:6px;font-size:14.5px;color:var(--primary-text-color)}
      .diag summary{cursor:pointer;font-weight:600;min-height:44px;line-height:1.5;padding-block:8px}
      .diag ul{margin:8px 0 0;padding-left:20px}.diag li{margin:0 0 8px}.diag li span{color:var(--secondary-text-color)}
      .diag code{font-size:12.5px;color:var(--secondary-text-color)}
      ${
        this._config.compact
          ? `ha-card{padding:calc(var(--u,11px)*1.1) calc(var(--u,11px)*1.25);gap:calc(var(--u,11px)*.58);overflow:hidden}
        .head{min-height:0}.head ha-icon{--mdc-icon-size:calc(var(--u,11px)*1.9)}.title{font-size:max(13.5px,calc(var(--u,11px)*1.12))}.chip{font-size:max(13.5px,calc(var(--u,11px)*1.14));padding:calc(var(--u,11px)*.2) calc(var(--u,11px)*.75)}
        .lights,.lights.medium,.lights.dense{flex:1;min-height:0;overflow:auto;scrollbar-width:none;gap:calc(var(--u,11px)*.55)}
        .light{padding:calc(var(--u,11px)*.58) calc(var(--u,11px)*.85);border-radius:calc(var(--u,11px)*1.05);gap:calc(var(--u,11px)*.28)}
        .lt-top{column-gap:calc(var(--u,11px)*.68);min-height:24px}
        .lt-top ha-icon,.dense .lt-top ha-icon{--mdc-icon-size:calc(var(--u,11px)*1.95)}
        .lt-n,.dense .lt-n{font-size:max(14px,calc(var(--u,11px)*1.26))}
        .lt-s{font-size:max(12.5px,calc(var(--u,11px)*1.06));min-width:3.2em}
        .pwr{width:40px;height:24px}.pwr::before{width:18px;height:18px}.light.on .pwr::before{transform:translateX(16px)}
        .sl,.sl-none,input[type=range]{height:calc(var(--u,11px)*1.85)}
        .sl-none{font-size:max(11.5px,calc(var(--u,11px)*.96))}
        .small{font-size:max(12.5px,calc(var(--u,11px)*1.04))}`
          : ""
      }
      </style>${body}</ha-card>`;
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-home-page>: the everyday Home page for a tablet in landscape (the primary display), as ONE card in a
 * Home Assistant "panel" view. It measures the space the browser really gives it (window height below its own top
 * edge, never the tablet's physical resolution) and fits WITHOUT scrolling: energy flow and grid money on the left,
 * weather and household tiles on the right, system health underneath. Below 640 px (a phone) it is one column.
 * Controls: a light tile toggles that light; a bathroom tile uses the Tapo Smart Controller's own timed manual
 * override (fan run, towel drying) and never a relay or an original device. Doors are monitoring only. Everything
 * goes through `runAction`.
 * ---------------------------------------------------------------------------------------------- */
const BAD_STATES = ["unknown", "unavailable", "none", ""];
const stateOf = (hass, entityId) => hass?.states?.[entityId];
const validState = (hass, entityId) => {
  const s = stateOf(hass, entityId);
  return s && !BAD_STATES.includes(String(s.state).toLowerCase()) ? s : null;
};
const niceText = (value) => {
  const text = String(value).replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1).toLowerCase() : "";
};
/** One bathroom's card: numbers, shower, the actual fan and towel-rail state, drying time left and the fan button. */
export function bathroomModel(hass, b) {
  const num = (id, digits) => {
    const s = validState(hass, id);
    const v = s ? Number(s.state) : NaN;
    return Number.isFinite(v) ? v.toFixed(digits) : null;
  };
  const attrs = (s) => (s && s.attributes) || {};
  const good = (s) => s && !BAD_STATES.includes(String(s.state).toLowerCase());
  const shower = validState(hass, b.shower);
  const fan = stateOf(hass, b.fan_running);
  const towel = stateOf(hass, b.towel_heating);
  const drying = stateOf(hass, b.towel_remaining);
  const seconds = good(drying) ? Number(attrs(drying).remaining_seconds) : NaN;
  const dryingLeft =
    Number.isFinite(seconds) && seconds > 0
      ? `${Math.floor(seconds / 3600) ? `${Math.floor(seconds / 3600)} h ` : ""}${Math.round((seconds % 3600) / 60)} min left${attrs(drying).waiting_for_off_peak ? " · waiting for off-peak" : ""}`
      : null;
  return {
    name: b.name,
    humidity: num(b.humidity, 0),
    temperature: num(b.temperature, 1),
    shower: shower ? shower.state === "on" : null,
    fanText: good(fan) && attrs(fan).summary ? attrs(fan).summary : "Status unknown",
    towelText: good(towel) && attrs(towel).summary ? attrs(towel).summary : "Status unknown",
    dryingLeft,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Household control tiles. A tile shows the CONFIRMED state (the light itself, or the controller's observed relay),
 * never the tap that was just made. Looks: on | off | ok (closed) | wait | na (unavailable or unknown) | bad (fault).
 * ---------------------------------------------------------------------------------------------- */
/* ------------------------------------------------------------------------------------------------
 * What a tap means right now. One answer for the Home tiles, the Bathrooms page and the popups, worked out from the
 * controller's confirmed states:
 *   { label, hint, action }  - do it at once
 *   { label, hint, ask }     - explain the consequence first; the options are the possible actions
 *   { label, hint, explain } - nothing can be done here; say why
 * ---------------------------------------------------------------------------------------------- */
const CONTROLLER = "tapo_smart_controller";
const isGood = (s) => Boolean(s) && !BAD_STATES.includes(String(s.state).toLowerCase());
const attrsOf = (s) => (s && s.attributes) || {};
const positive = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
const TO_BATHROOMS = { id: "page", label: "Open the Bathrooms page", path: "bathrooms" };
const shortName = (name) => String(name).replace(/\s*bathroom$/i, "") || String(name);

/** A relay fault: the reason, and a way to try again that clears this one device's fault only. */
const relayFault = (switchId, title, reason) => ({
  title,
  text: `${reason} Press the device's own switch: if it works, the controller can try again.`,
  cancelLabel: "Close",
  options: [{ id: "clear", label: "Checked: try again", action: { domain: CONTROLLER, service: "clear_fault", entity_id: switchId } }, TO_BATHROOMS],
});

/** Everything about a bathroom fan that a decision needs. */
function fanFacts(hass, b) {
  const running = stateOf(hass, b.fan_running);
  const manual = stateOf(hass, b.fan_switch);
  const statusState = stateOf(hass, b.fan_status);
  const status = isGood(statusState) ? String(statusState.state) : "";
  const s = attrsOf(statusState);
  const seconds = positive(attrsOf(manual).remaining_seconds);
  return {
    fault: status === "fault_relay" ? "Relay fault" : status === "fault_sensor" ? "Sensor fault" : null,
    known: isGood(running) && isGood(manual),
    on: isGood(running) && running.state === "on",
    timed: isGood(manual) && manual.state === "on",
    left: seconds,
    automatic: ["shower_active", "stabilizing"].includes(status), // in "cooldown" and "idle" it wants the fan off
    status,
    origin: attrsOf(running).control_origin,
    moisture: s.moisture || "unknown",
    rh: positive(s.current_rh),
    excess: Number.isFinite(Number(s.excess_rh)) && s.excess_rh !== null ? Number(s.excess_rh) : null,
    reason: s.reason || "",
    minutes: Math.round(positive(isGood(stateOf(hass, b.fan_duration)) ? stateOf(hass, b.fan_duration).state : null) ?? positive(attrsOf(manual).configured_minutes) ?? 20),
    signature: JSON.stringify([running?.state, manual?.state, status, seconds && Math.ceil(seconds / 60)]),
  };
}

/** The controller's own view of the room, in words. */
function moistureText(f) {
  if (f.moisture === "settling" && f.timed) return "The room is almost dry."; // the timed run goes on
  if (f.moisture === "elevated") {
    const usual = f.rh !== null && f.excess !== null && f.excess >= 5 ? ` (${Math.round(f.rh)} %, usually about ${Math.round(f.rh - f.excess)} %)` : "";
    return `The room is still damp${usual}. Stopping now leaves that moisture in the room, which encourages mould.`;
  }
  if (f.moisture === "settling") return "The room is almost dry. The fan will stop by itself in a few minutes.";
  if (f.moisture === "normal") return "The room is dry.";
  return "The controller has no current humidity reading, so it cannot tell whether the room is dry.";
}

export function fanPlan(hass, b) {
  const f = fanFacts(hass, b);
  const name = `${shortName(b.name)} fan`;
  const base = { key: b.fan_switch, signature: f.signature };
  const command = (service, data = {}) => ({ domain: CONTROLLER, service, entity_id: b.fan_switch, data: { entity_id: b.fan_switch, ...data } });
  if (f.fault) {
    const title = `${name}: ${f.fault.toLowerCase()}`;
    const reason = f.reason || "The controller found a problem and keeps the fan off.";
    if (f.fault === "Relay fault") return { ...base, label: f.fault, hint: "Tap for the reason", ask: relayFault(b.fan_switch, title, reason) };
    return { ...base, label: f.fault, hint: "Tap for the reason", explain: { title, text: reason, options: [TO_BATHROOMS] } };
  }
  if (!f.known) {
    return { ...base, label: "Fan unavailable", hint: "Tap for the reason", explain: { title: `${name} is unavailable`, text: "Home Assistant cannot reach the fan's relay, so nothing can be started or stopped here. Check that it has power and Wi-Fi. Its wall switch still works.", options: [] } };
  }
  if (!f.on && !f.timed) {
    return { ...base, label: `Run fan · ${f.minutes} min`, hint: `Tap to run for ${f.minutes} minutes`, action: { domain: "switch", service: "turn_on", entity_id: b.fan_switch } };
  }
  const damp = f.moisture === "elevated";
  const stop = { id: "stop", label: damp ? "Stop anyway" : "Stop the fan", tone: damp ? "bad" : "", action: command("stop_fan") };
  const after = f.automatic ? " Once stopped, the fan stays off until the next shower." : "";
  if (f.timed) {
    const left = f.left === null ? null : Math.max(1, Math.ceil(f.left / 60));
    const longer = [10, 30].filter((more) => (left ?? 0) + more <= 120).map((more) => ({ id: `more${more}`, label: `${more} min longer`, action: command("run_fan", { minutes: Math.max(5, (left ?? 0) + more) }) }));
    const text = f.automatic
      ? `The timed run${left === null ? "" : ` has ${left} min left and`} runs beside the automatic drying. ${moistureText(f)} Ending only the timed run lets the automatic drying carry on.${after}`
      : `${left === null ? "A timed run is on" : `${left} min left`}. ${moistureText(f)}`;
    return {
      ...base,
      label: left === null ? "Timed run" : `Timed run · ${left} min left`,
      hint: "Tap to stop it or change the time",
      ask: { title: name, text, cancelLabel: "Leave it running", options: [...(f.automatic ? [{ id: "end", label: "End timed run", action: { domain: "switch", service: "turn_off", entity_id: b.fan_switch } }] : []), stop, ...longer] },
    };
  }
  const why = f.automatic
    ? "The fan is removing shower moisture by itself."
    : f.origin === "wall_switch"
      ? "The fan was switched on by hand. It stops by itself after an hour."
      : "The fan is running.";
  return {
    ...base,
    label: "Stop fan",
    hint: "Tap to stop it or add a timed run",
    ask: { title: name, text: `${why} ${moistureText(f)}${after}`, cancelLabel: "Leave it running", options: [stop, { id: "timed", label: `Run at least ${f.minutes} min`, action: { domain: "switch", service: "turn_on", entity_id: b.fan_switch } }] },
  };
}

/** Everything about a towel rail that a decision needs. */
function towelFacts(hass, b) {
  const heating = stateOf(hass, b.towel_heating);
  const manual = stateOf(hass, b.towel_switch);
  const remaining = stateOf(hass, b.towel_remaining);
  const statusState = stateOf(hass, b.towel_status);
  const status = isGood(statusState) ? String(statusState.state) : "";
  const seconds = positive(isGood(remaining) ? attrsOf(remaining).remaining_seconds : attrsOf(heating).remaining_seconds);
  const requested = isGood(manual) && manual.state === "on";
  const offPeak = status === "waiting_off_peak" || Boolean(attrsOf(heating).waiting_for_off_peak || (isGood(remaining) && attrsOf(remaining).waiting_for_off_peak));
  const blocked = status === "waiting_device_unavailable" ? "offline" : status === "waiting_tariff_unknown" ? "tariff" : null;
  const on = isGood(heating) && heating.state === "on";
  const mismatch = isGood(heating) && Boolean(attrsOf(heating).relay_mismatch);
  return {
    fault: status === "fault_relay" ? "Relay fault" : mismatch ? "Check the relay" : null,
    reason: attrsOf(statusState).reason || attrsOf(heating).summary || "",
    readable: isGood(heating),
    known: isGood(heating) && isGood(manual),
    on,
    requested,
    seconds,
    time: seconds === null ? null : fmtDurationShort(Math.max(60, seconds)),
    blocked,
    offPeak: offPeak && !blocked,
    queued: !on && (Boolean(blocked) || offPeak || requested || status.startsWith("waiting")),
    signature: JSON.stringify([heating?.state, manual?.state, status, seconds && Math.ceil(seconds / 60)]),
  };
}

export function towelPlan(hass, b, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const f = towelFacts(hass, b);
  const name = `${shortName(b.name)} towel rail`;
  const base = { key: b.towel_switch, signature: f.signature };
  if (f.fault) {
    return { ...base, label: f.fault, hint: "Tap for the reason", ask: relayFault(b.towel_switch, `${name}: ${f.fault.toLowerCase()}`, f.reason || "The rail does not follow the controller.") };
  }
  const cancelButton = b.towel_cancel ? stateOf(hass, b.towel_cancel) : null;
  // a button reads "unknown" until its first press: only "unavailable" or missing rules it out
  const cancel = cancelButton && cancelButton.state !== "unavailable"
    ? { domain: "button", service: "press", entity_id: b.towel_cancel }
    : { domain: "switch", service: "turn_off", entity_id: b.towel_switch };
  const next = Date.parse(validState(hass, b.tariff_next)?.state);
  const tariff = validState(hass, b.tariff)?.state;
  const starts = tariff === "peak" && Number.isFinite(next) && next > now ? ` at ${clockAt(next, timeZone)}` : "";
  const amount = f.time ? `${f.time} of drying` : "One drying cycle";
  if (f.known && f.on) {
    return { ...base, label: "Stop drying", hint: "Tap to stop drying", ask: { title: `Stop the ${name}?`, text: `${f.time ? `${f.time} of drying is left. ` : ""}Stopping clears it: the rail stays off until the next shower or request.`, cancelLabel: "Keep drying", options: [{ id: "stop", label: "Stop drying", action: cancel }] } };
  }
  if (f.queued && (f.known || f.blocked)) {
    const why = f.blocked === "offline"
      ? "The rail's relay is offline, so it cannot heat. Drying starts when the relay is back."
      : f.blocked === "tariff"
        ? "The electricity tariff is not known, so the controller waits."
        : `The controller only heats at the off-peak price, so it cannot start now. Drying starts by itself${starts || " when off-peak begins"}.`;
    return { ...base, label: "Cancel queued drying", hint: f.offPeak ? "Waits for off-peak. Tap to cancel" : "Tap for the reason or to cancel", ask: { title: `${name}: drying is queued`, text: `${amount} is waiting. ${why}`, cancelLabel: "Keep it queued", options: [{ id: "cancel", label: "Cancel drying", action: cancel }] } };
  }
  if (!f.known) {
    return { ...base, label: "Towel rail unavailable", hint: "Tap for the reason", explain: { title: `${name} is unavailable`, text: "Home Assistant cannot reach the rail's relay, so nothing can be started or stopped here. Check that it has power and Wi-Fi.", options: [] } };
  }
  const hours = positive(isGood(stateOf(hass, b.towel_duration)) ? stateOf(hass, b.towel_duration).state : null);
  const label = `Dry towels${hours ? ` · ${hours % 1 ? hours.toFixed(1) : hours} h` : ""}`;
  const start = { domain: "switch", service: "turn_on", entity_id: b.towel_switch };
  if (tariff === "off_peak") return { ...base, label, hint: "Tap to start drying", action: start };
  const why = !b.tariff ? "The rail only heats at the off-peak price. Outside off-peak times the drying is queued." : tariff === "peak" ? `Electricity is at the peak price now. Drying will be queued and starts by itself at off-peak${starts}.` : "The electricity tariff is not known now. Drying will be queued and starts once off-peak is confirmed.";
  return { ...base, label, hint: "Tap to queue drying", ask: { title: `Queue the ${name}?`, text: why, cancelLabel: "Not now", options: [{ id: "queue", label: "Queue drying", action: start }] } };
}

/* A command that was sent and not yet seen in the device's state. The tile says so and ignores more taps, so a second
 * tap can never send a second command or show a state that has not happened. */
export const PENDING_MS = 12e3;
const inFlight = new Map();
export function isPending(key, signature, now = Date.now()) {
  const item = inFlight.get(key);
  if (!item) return false;
  if (item.signature === signature && now < item.until) return true;
  inFlight.delete(key);
  return false;
}
export const clearPending = () => inFlight.clear();

/** Show a short message the way Home Assistant does, and inside an open popup, which may lie on top of it. */
const toast = (card, message, action) => {
  openedSheet?.say?.(message);
  card?.dispatchEvent?.(new CustomEvent("hass-notification", { detail: { message, ...(action ? { action, duration: 6000 } : {}) }, bubbles: true, composed: true }));
};

/** Carry out what a tap means now: at once, after a question, or only an explanation. */
export async function runPlan(card, planOf) {
  const plan = planOf(card._hass);
  if (!plan || isPending(plan.key, plan.signature)) return false;
  const question = plan.ask || plan.explain;
  let action = plan.action;
  if (question) {
    const answer = await askChoice(question);
    const chosen = answer === null ? null : question.options[answer];
    if (!chosen || !card.isConnected) return false;
    if (chosen.path) {
      navigateTo(chosen.path);
      return false;
    }
    // the same choice must still be offered, with what it means now; if it now says something else, ask again
    const still = planOf(card._hass)?.ask?.options.find((option) => option.id === chosen.id);
    if (still && still.label !== chosen.label) return runPlan(card, planOf);
    action = still?.action;
    if (!action) {
      toast(card, "Nothing was changed: the device's state changed while the question was open.");
      return false;
    }
  }
  if (!action) return false;
  const now = planOf(card._hass);
  const sent = await runAction(card._hass, { ...action, key: now.key, signature: now.signature }, { card });
  if (sent && plan.held) sayHeld(card, plan.held);
  return sent;
}

/** After a light was switched by hand: say when automatic control resumes, and offer to change that. Nothing to confirm. */
const holdWaits = new Map();
async function sayHeld(card, { household, entityId, name, on }) {
  const turn = (holdWaits.get(entityId) || 0) + 1;
  holdWaits.set(entityId, turn); // a newer press on the same light is the one to talk about
  for (let i = 0; i < 25; i += 1) {
    await new Promise((done) => setTimeout(done, 300));
    if (!card.isConnected || holdWaits.get(entityId) !== turn) return;
    const found = automationFor(card._hass, household, entityId);
    const held = found?.light.override;
    if (!held || held.on !== on || held.source !== "dashboard") continue;
    toast(card, `${name} stays ${on ? "on" : "off"} ${heldUntil(found.view, held, Date.now(), card._config?.timezone || DEFAULT_TIMEZONE)}.`, {
      text: "Change",
      action: () => card.isConnected && openSheet(card, { kind: "light", entityId, name, names: {}, household }),
    });
    return;
  }
}

function lightTile(hass, light, household, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const mode = lightMode(hass, household, light.entityId, now, timeZone);
  const on = light.state.state === "on";
  const off = light.state.state === "off";
  const pct = on && light.domain === "light" && isDimmable(light.state) ? brightnessPct(light.state) : null;
  const plan = lightPlan(hass, household, light.entityId, light.name);
  return {
    id: light.entityId,
    name: light.name,
    look: on ? "on" : off ? "off" : "na",
    // full brightness goes without saying once there is something more useful to say
    sub: [on ? (pct === null || (mode && pct === 100) ? "On" : `On · ${pct}%`) : off ? "Off" : "Unavailable", mode?.text].filter(Boolean).join(" · "),
    mode: mode?.kind || null,
    icon: on ? "mdi:lightbulb" : off ? "mdi:lightbulb-outline" : "mdi:lightbulb-question-outline",
    plan,
    hint: plan.hint,
  };
}

/** One light, one direction. A household light goes through its automation, which decides how long the change lasts. */
export function lightCommand(hass, household, entityId, on, extra = {}) {
  const found = automationFor(hass, household, entityId);
  if (found && !found.view.blocked) return { domain: CONTROLLER, service: "household_light", entity_id: entityId, data: { entity_id: [entityId], on, ...extra } };
  const domain = entityId.startsWith("light.") ? "light" : "homeassistant";
  return { domain, service: on ? "turn_on" : "turn_off", entity_id: entityId, data: { entity_id: entityId } };
}

export function lightPlan(hass, household, entityId, name) {
  const state = stateOf(hass, entityId)?.state;
  const base = { key: entityId, signature: JSON.stringify([state]) };
  if (state !== "on" && state !== "off") {
    return { ...base, label: "Unavailable", hint: "Tap for the reason", explain: { title: `${name} is unavailable`, text: "Home Assistant cannot reach this light. Check that it has power and Wi-Fi: a lamp switched off at the wall or at its own switch disappears too.", options: [] } };
  }
  const found = automationFor(hass, household, entityId);
  const held = found && found.view.enabled && !found.view.blocked ? { household, entityId, name, on: state !== "on" } : null;
  return { ...base, held, label: state === "on" ? "Turn off" : "Turn on", hint: state === "on" ? "Tap to turn off" : "Tap to turn on", action: lightCommand(hass, household, entityId, state !== "on") };
}

/** The bathroom fan: the observed relay, why it runs, and what a tap means now. */
function fanTile(hass, b, name) {
  const f = fanFacts(hass, b);
  const plan = fanPlan(hass, b);
  const tile = { id: `${b.name}:fan`, name: `${name} fan`, plan, hint: plan.hint };
  if (f.fault) return { ...tile, look: "bad", sub: f.fault, icon: "mdi:fan-alert" };
  if (!isGood(stateOf(hass, b.fan_running))) return { ...tile, look: "na", sub: "Unavailable", icon: "mdi:fan-remove" };
  if (f.on) {
    const why = f.status === "shower_active" ? "Auto · shower" : f.automatic ? "Auto · drying" : f.origin === "wall_switch" ? "Wall switch" : f.origin === "automatic" ? "Auto" : "On";
    return { ...tile, look: "on", sub: f.timed ? ["Manual", f.left && `${fmtDurationShort(Math.max(60, f.left))} left`].filter(Boolean).join(" · ") : why, mode: f.timed ? "manual" : null, icon: "mdi:fan" };
  }
  const sub = f.timed ? "Requested" : f.status === "max_runtime_stopped" ? "Stopped: max run" : f.status === "manual_off" ? "Stopped by hand" : "Off";
  return { ...tile, look: "off", sub, mode: f.status === "manual_off" ? "manual" : null, icon: "mdi:fan-off" };
}

/** The towel rail: observed heating, what it waits for, and what a tap means now. */
function towelTile(hass, b, name, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const f = towelFacts(hass, b);
  const plan = towelPlan(hass, b, now, timeZone);
  const tile = { id: `${b.name}:towel`, name: `${name} towel rail`, plan, hint: plan.hint };
  if (f.fault) return { ...tile, look: "bad", sub: f.fault, icon: "mdi:alert" };
  if (f.on) {
    const sub = f.requested ? (f.time ? `Manual · ${f.time} left` : "Manual · heating") : f.time ? `Auto · ${f.time}` : "Auto · heating";
    return { ...tile, look: "on", sub, mode: f.requested ? "manual" : null, icon: "mdi:radiator" };
  }
  if (f.queued && (f.readable || f.blocked)) {
    const why = f.blocked === "offline" ? "rail offline" : f.blocked === "tariff" ? "tariff unknown" : f.time || (f.offPeak ? "off-peak" : null);
    return { ...tile, look: "wait", sub: why ? `Queued · ${why}` : "Requested", icon: "mdi:clock-outline" };
  }
  if (!f.readable) return { ...tile, look: "na", sub: "Unavailable", icon: "mdi:radiator-disabled" };
  return { ...tile, look: "off", sub: "Off", icon: "mdi:radiator-off" };
}

/** Doors are monitoring only: "Closed" is never presented as "Locked", and there is no action of any kind. */
function doorTiles(hass, doors) {
  const garage = stateOf(hass, doors.garage_position);
  const garageStatus = isGood(stateOf(hass, doors.garage_status)) ? String(stateOf(hass, doors.garage_status).state) : "";
  const front = stateOf(hass, doors.front_open);
  const position = isGood(garage) ? garage.state : "";
  const garageTile = garageStatus.startsWith("fault")
    ? { look: "bad", sub: "Fault", icon: "mdi:garage-alert" }
    : position === "Closed"
      ? { look: "ok", sub: "Closed", icon: "mdi:garage" }
      : position === "Not closed"
        ? { look: "on", sub: "Not closed", icon: "mdi:garage-open" }
        : { look: "na", sub: "Unknown", icon: "mdi:garage-alert" };
  const state = isGood(front) ? front.state : "";
  const frontTile =
    state === "off" ? { look: "ok", sub: "Closed", icon: "mdi:door-closed" } : state === "on" ? { look: "on", sub: "Open", icon: "mdi:door-open" } : { look: "na", sub: "Unknown", icon: "mdi:door" };
  return [
    { id: "door:garage", name: "Garage door", hint: "Monitoring only", ...garageTile },
    { id: "door:front", name: "Front door", hint: "Monitoring only", ...frontTile },
  ];
}

/* ------------------------------------------------------------------------------------------------
 * Device settings popup: one component for every device, opened from the Home tiles and the detail pages.
 * It is a view over what Home Assistant already has: the Tapo Smart Controller's household automation sensors, switches,
 * numbers and services. It stores nothing and runs no rules; every schedule and manual change is decided there.
 * ---------------------------------------------------------------------------------------------- */
const CONTROLLER_OPTIONS_PATH = "/config/integrations/integration/tapo_smart_controller";
const LIGHT_AUTOMATIONS = ["lamps", "outside", "toilet"];

/** One household automation as the controller publishes it, or null. */
export function householdView(hass, household, key) {
  const state = household?.[key] ? stateOf(hass, household[key]) : null;
  // the state is the schedule's name, which may be any word; only a sensor that is there has these attributes
  return attrsOf(state).automation ? { ...state.attributes, key, text: String(state.state) } : null;
}

/** The household automation a light belongs to, and what it says about that light. */
export function automationFor(hass, household, entityId) {
  for (const key of LIGHT_AUTOMATIONS) {
    const view = householdView(hass, household, key);
    const light = view?.lights?.find((l) => l.entity_id === entityId);
    if (light) return { view, light };
  }
  return null;
}

export function countdownText(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}
const shortLeft = (seconds) => (seconds < 60 ? `${seconds}s` : seconds < 5400 ? `${Math.ceil(seconds / 60)}m` : `${Math.round(seconds / 3600)}h`);
/** Whole seconds until a moment, or null when there is none or it has passed. */
export function secondsUntil(iso, now = Date.now()) {
  const at = Date.parse(iso || "");
  return Number.isFinite(at) && at > now ? Math.round((at - now) / 1000) : null;
}

/** A household clock time, "19:45", in the household's time zone. */
export function clockAt(ms, timeZone = DEFAULT_TIMEZONE) {
  return new Date(ms).toLocaleTimeString("en-AU", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
/** "19:45" today, otherwise with the weekday (or the date when it is further away). */
export function whenAt(iso, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return null;
  if (localDateKey(at, timeZone) === localDateKey(now, timeZone)) return clockAt(at, timeZone);
  const far = at - now > 6 * 864e5;
  return `${new Date(at).toLocaleDateString("en-AU", { timeZone, ...(far ? { day: "numeric", month: "short" } : { weekday: "short" }) })} ${clockAt(at, timeZone)}`;
}

const MODE_TEXT = {
  on: "On", off: "Off", motion: "On with movement", door: "On when a door opens", activity: "On with movement or a door",
  leave: "Leave as it is", alert: "Phone and hub alarm", phone: "Phone only",
};
const FOLLOWS = ["motion", "door", "activity"]; // the modes that switch off again after a while
const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export function boundaryText(b) {
  if (!b) return "—";
  if (b.kind === "time") return b.at;
  return b.offset ? `${Math.abs(b.offset)} min ${b.offset < 0 ? "before" : "after"} ${b.kind}` : b.kind;
}
export function daysText(days = []) {
  const key = [...days].sort((x, y) => x - y).join();
  return { "0,1,2,3,4,5,6": "every day", "0,1,2,3,4": "weekdays", "5,6": "weekends" }[key] || key.split(",").map((d) => DAY_NAMES[Number(d)]).join(", ");
}
export const scheduleLine = (s) => `${MODE_TEXT[s.mode] || s.mode}${s.delay_minutes === null || s.delay_minutes === undefined ? "" : `, off after ${s.delay_minutes} min`} · ${boundaryText(s.start)} to ${boundaryText(s.end)} · ${daysText(s.days)}`;

/** When a change by hand ends, if that is a known moment. */
const overrideEnd = (view, item) => item.until || (item.hold === "next_change" ? view.next_change?.at || null : null);

/** When automatic control resumes after a change by hand, in words. */
export function heldUntil(view, held, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const end = overrideEnd(view, held);
  if (end) return `until ${whenAt(end, now, timeZone)}`;
  if (held.hold === "next_event") return held.waiting_for_room ? "until someone comes back to the empty room" : view.key === "toilet" ? "until the next visit" : "until the next movement or door";
  return held.hold === "manual" ? "until you resume it" : "until the next schedule change";
}

/** Whether a household light follows its automation, was changed by hand, or is counting down. */
export function lightMode(hass, household, entityId, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const state = stateOf(hass, entityId)?.state;
  const found = automationFor(hass, household, entityId);
  if (!found || (state !== "on" && state !== "off") || found.view.blocked) return null;
  const { view, light } = found;
  if (light.problem) return { kind: "problem", text: "Not responding" };
  if (!view.enabled) return null;
  if (light.override) {
    const end = overrideEnd(view, light.override);
    const left = secondsUntil(end, now);
    if (left === null) return { kind: "manual", text: light.override.hold === "manual" ? "Held by hand" : "By hand" };
    return { kind: "manual", text: light.override.hold === "duration" ? `Manual ${shortLeft(left)}` : `Manual to ${whenAt(end, now, timeZone)}` };
  }
  const off = state === "on" ? secondsUntil(light.off_at, now) : null;
  if (off !== null) return { kind: "timed", text: `Off in ${shortLeft(off)}` };
  // paused schedules leave the light alone, or to what happens between schedules
  if (view.suspended && view.base === "leave") return { kind: "paused", text: "Paused" };
  const active = view.schedules.find((s) => s.id === view.active_schedule);
  return { kind: "auto", text: active && (active.mode === "on" || active.mode === "off") ? "Scheduled" : "Auto" };
}

const unusable = (state) => !state || BAD_STATES.includes(String(state.state).toLowerCase());
const call = (domain, service, data, extra = {}) => ({ domain, service, data, ...extra });
const house = (service, data) => call(CONTROLLER, `household_${service}`, data);
const info = (id, label, value, tone) => (value ? { type: "info", id, label, value, tone } : null);
const section = (title, rows, note) => ({ title, note, rows: rows.filter(Boolean) });
const NOT_INSTALLED = "Automatic settings appear here once Tapo Smart Controller 0.6.0 or later is installed.";

/** A stepper over one of the controller's number entities; left out when Home Assistant has no such entity. */
function numberRow(hass, id, label, describe) {
  const s = id ? stateOf(hass, id) : null;
  if (!s) return null;
  const value = unusable(s) ? null : Number(s.state);
  return { type: "stepper", id, label, value, disabled: value === null, step: Number(s.attributes?.step) || 1, min: Number(s.attributes?.min ?? 0), max: Number(s.attributes?.max ?? 100), describe, set: (v) => call("number", "set_value", { entity_id: id, value: v }) };
}

const LENGTHS = [15, 30, 60, 120, 240, 480];
const lengthText = (minutes) => (minutes % 60 ? `${minutes} minutes` : minutes === 60 ? "1 hour" : `${minutes / 60} hours`);
const holdText = (view, hold) => ({
  next_event: view.key === "toilet" ? "Until the next visit" : "Until the next movement or door",
  next_change: "Until the next schedule change",
  manual: "Until I resume it",
})[hold];
/** The ways a change by hand can last, as list choices: "next_event", "duration:30"... */
function holdOptions(view, current) {
  const kinds = view.holds.filter((h) => h !== "duration" && h !== "until").map((h) => [h, holdText(view, h)]);
  const lengths = [...new Set([...LENGTHS, ...(current?.hold === "duration" && current.minutes ? [current.minutes] : [])])].sort((x, y) => x - y);
  return [...kinds.filter(([h]) => h !== "manual"), ...lengths.map((m) => [`duration:${m}`, `For ${lengthText(m)}`]), ...kinds.filter(([h]) => h === "manual")];
}
const holdValue = (rule) => (rule.hold === "duration" ? `duration:${rule.minutes}` : rule.hold);
const holdData = (value) => (value.startsWith("duration:") ? { hold: "duration", minutes: Number(value.slice(9)) } : { hold: value });

/** The next time the clock shows `time`, as an instant. */
export function nextClock(time, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  for (const day of [0, 1, 2]) {
    const { at } = zoneInstant(localDateKey(shiftDay(now, day, timeZone), timeZone), time, timeZone);
    if (at && at > now) return at;
  }
  return null;
}

/** Schedules, pausing them, and what comes next: the same for every household automation. */
function scheduleSection(household, view, now, timeZone) {
  const by = (id) => view.schedules.find((s) => s.id === id);
  const active = by(view.active_schedule);
  const next = view.next_change && by(view.next_change.schedule);
  const at = whenAt(view.next_change?.at, now, timeZone);
  const paused = view.suspended ? (view.suspended_until ? "timed" : "forever") : "";
  const edit = (schedule, index) => async (card) => {
    // the form stays open until the controller has taken the schedule, so a refusal costs no typing
    const save = async (changed) => {
      const now = householdView(card._hass, household, view.key)?.schedules.find((s) => s.id === schedule.id);
      if (schedule.id && JSON.stringify(now) !== JSON.stringify(schedule)) return "This schedule was changed or deleted elsewhere meanwhile. Close this form and open it again.";
      const command = house("save_schedule", { automation: view.key, schedule: changed });
      try {
        await card._hass.callService(command.domain, command.service, command.data);
        return null;
      } catch (err) {
        return failureText(err);
      }
    };
    const answer = await askSchedule({ schedule, modes: view.modes, first: index === 0, last: index === view.schedules.length - 1, save,
      offWarning: view.doors ? "Switched off: during these hours nobody will be told when a door is left open, unless another schedule covers them." : "" });
    if (!answer) return null;
    if (answer.move) return house("move_schedule", { automation: view.key, schedule_id: schedule.id, direction: answer.move });
    if (answer.remove) {
      const lost = view.doors ? " During its hours nobody will be told when a door is left open, unless another schedule covers them." : "";
      const sure = await askConfirm(`Delete the schedule “${schedule.name}”?${lost} This cannot be undone.`, { confirmLabel: "Delete schedule", cancelLabel: "Keep it", title: "Delete schedule" });
      return sure && card.isConnected ? house("delete_schedule", { automation: view.key, schedule_id: schedule.id }) : null;
    }
    return null; // saved by the form
  };
  const rows = [
    info("active", "Now", view.suspended ? "Schedules are paused" : active ? `${active.name}${at ? `, until ${at}` : ""}` : "No schedule applies", view.suspended ? "warn" : ""),
    at && !view.suspended ? info("next", "Next change", `${at} · ${next ? next.name : "no schedule"}`) : null,
    view.waiting_for_sun?.length ? info("sun", "Check this", "Sunrise and sunset are not known, so a schedule that uses them waits", "warn") : null,
    ...view.schedules.map((s, i) => ({ type: "item", id: `schedule-${s.id}`, label: s.name, hint: scheduleLine(s), mark: !s.enabled ? "Off" : s.id === view.active_schedule ? "Now" : "", run: edit(s, i) })),
    { type: "button", id: "add", label: "Add a schedule", run: edit({ name: "", mode: view.modes[0], start: { kind: "time", at: "18:00" }, end: { kind: "time", at: "22:00" }, days: [0, 1, 2, 3, 4, 5, 6], enabled: true }, null) },
    { type: "select", id: "pause", label: "Pause schedules", value: paused, set: (v) => v === "timed" ? null : house("suspend", { automation: view.key, ...(v === "" ? { resume: true } : v === "forever" ? {} : { minutes: Number(v) }) }),
      options: [["", "Not paused"], ...(paused === "timed" ? [["timed", `Until ${whenAt(view.suspended_until, now, timeZone)}`]] : []), ["60", "For 1 hour"], ["240", "For 4 hours"], ["1440", "For 1 day"], ["10080", "For 1 week"], ["forever", "Until I resume them"]] },
  ];
  return section("Schedules", rows, view.schedules.length > 1 ? "Where schedules overlap, the higher one in this list applies." : "");
}

function lightSheet(hass, request, now, timeZone) {
  const id = request.entityId;
  const state = stateOf(hass, id);
  const domain = id.split(".")[0];
  const on = state?.state === "on";
  const usable = on || state?.state === "off";
  const command = (next, extra) => {
    const c = lightCommand(hass, request.household, id, next, extra);
    return call(c.domain, c.service, c.data);
  };
  const rows = [{ type: "switch", id: "power", label: "Power", on, disabled: !usable, set: (next) => command(next) }];
  const attrs = state?.attributes || {};
  const modes = attrs.supported_color_modes || [];
  if (domain === "light" && usable && isDimmable(state)) {
    const pct = on ? brightnessPct(state) ?? 100 : 100;
    rows.push({ type: "slider", id: "brightness", label: "Brightness", value: pct, min: 1, max: 100, step: 1, unit: "%", set: (v) => call("light", "turn_on", { entity_id: id, brightness_pct: v }) });
  }
  if (domain === "light" && usable && modes.includes("color_temp")) {
    const min = attrs.min_color_temp_kelvin || 2500;
    const max = attrs.max_color_temp_kelvin || 6500;
    rows.push({ type: "slider", id: "warmth", label: "Warm to cool", value: attrs.color_temp_kelvin || min, min, max, step: 100, unit: " K", set: (v) => call("light", "turn_on", { entity_id: id, color_temp_kelvin: v }) });
  }
  if (domain === "light" && usable && modes.some((m) => ["hs", "rgb", "rgbw", "rgbww", "xy"].includes(m))) {
    const colours = [["Red", 0], ["Orange", 30], ["Yellow", 55], ["Green", 120], ["Cyan", 185], ["Blue", 230], ["Purple", 280], ["Pink", 325]];
    rows.push({ type: "swatches", id: "colour", label: "Colour", options: colours.map(([label, hue]) => ({ label, hue })), set: (i) => call("light", "turn_on", { entity_id: id, hs_color: [colours[i][1], 90] }) });
  }
  const sections = [section("", rows)];
  const found = automationFor(hass, request.household, id);
  const mode = lightMode(hass, request.household, id, now, timeZone);
  if (found?.view.blocked) sections.push(section("Automatic", [], found.view.blocked));
  else if (found) {
    const { view, light } = found;
    const held = light.override;
    const waits = held ? heldUntil(view, held, now, timeZone).replace(/^u/, "U") : null;
    const off = on && !held ? secondsUntil(light.off_at, now) : null;
    sections.push(section("Right now", [
      light.problem ? info("problem", "Problem", light.problem, "warn") : null,
      held ? info("held", `Switched ${held.on ? "on" : "off"} by hand`, waits, "warn") : info("why", "Automatic", view.enabled ? light.reason : "Switched off"),
      off === null ? null : info("off-in", "Switching off in", countdownText(off)),
      held ? { type: "button", id: "resume", label: "Resume automatic now", call: house("resume", { entity_id: [id] }) } : null,
      usable && view.enabled ? { type: "select", id: "hold", placeholder: true, guard: on, label: on ? "Keep it on" : "Keep it off", value: "", options: [["", held ? "Change how long" : "Choose how long"], ...holdOptions(view)], set: (v) => command(on, holdData(v)) } : null,
      usable && view.enabled ? { type: "time", id: "until", guard: on, label: on ? "Keep it on until" : "Keep it off until", value: held?.hold === "until" ? clockAt(Date.parse(held.until), timeZone) : "", set: (v) => {
        const at = nextClock(v, Date.now(), timeZone);
        return at ? command(on, { hold: "until", until: new Date(at).toISOString() }) : null;
      } } : null,
    ]));
    sections.push(scheduleSection(request.household, view, now, timeZone));
    const change = (data) => house("settings", { automation: view.key, ...data });
    const together = view.lights.map((l) => request.names?.[l.entity_id] || attrsOf(stateOf(hass, l.entity_id)).friendly_name || l.entity_id).join(", ");
    const follows = view.holds.includes("next_event");
    sections.push(section("Automatic", [
      { type: "switch", id: "enabled", label: "Automatic", on: view.enabled, set: (v) => change({ enabled: v }) },
      { type: "select", id: "base", label: "Between schedules", value: view.base, options: view.base_modes.map((m) => [m, MODE_TEXT[m] || m]), set: (v) => change({ base: v }) },
      follows ? { type: "stepper", id: "delay", label: "Turn off after all clear", value: view.delay_minutes, min: 0, max: 240, step: 1, describe: (v) => `${v} min`, set: (v) => change({ delay_minutes: v }) } : null,
      { type: "select", id: "rule_on", label: "Switched on by hand", value: holdValue(view.rule_on), options: holdOptions(view, view.rule_on), set: (v) => change({ rule_on: holdData(v) }) },
      { type: "select", id: "rule_off", label: "Switched off by hand", value: holdValue(view.rule_off), options: holdOptions(view, view.rule_off), set: (v) => change({ rule_off: holdData(v) }) },
    ], view.lights.length > 1 ? `Schedules and these settings are shared by ${together}. A change by hand is for one light only.` : ""));
  } else if (request.household && Object.keys(request.household).length && !LIGHT_AUTOMATIONS.some((key) => householdView(hass, request.household, key))) {
    sections.push(section("Automatic", [], NOT_INSTALLED));
  }
  const pct = on && domain === "light" && isDimmable(state) ? brightnessPct(state) : null;
  return {
    title: request.name,
    status: { text: [on ? "On" : state?.state === "off" ? "Off" : "Unavailable", pct === null ? "" : `${pct}%`, mode?.text || ""].filter(Boolean).join(" · "), tone: on ? "on" : usable ? "off" : "na" },
    sections,
  };
}

const MOISTURE_TEXT = { elevated: "Above background", settling: "Returning to normal", normal: "Near background", unknown: "No current reading" };

/** A bathroom device. Its button is the very one its Home tile has, question included. */
function bathroomSheet(hass, request, now, timeZone) {
  const b = request.bathroom;
  const towel = request.kind === "towel";
  const planOf = (h) => (towel ? towelPlan(h, b, Date.now(), timeZone) : fanPlan(h, b));
  const tile = towel ? towelTile(hass, b, shortName(b.name), now, timeZone) : fanTile(hass, b, shortName(b.name));
  const observed = stateOf(hass, towel ? b.towel_heating : b.fan_running);
  const manual = stateOf(hass, towel ? b.towel_switch : b.fan_switch);
  const f = towel ? towelFacts(hass, b) : fanFacts(hass, b);
  const summary = !unusable(observed) ? observed.attributes?.summary : null;
  const requested = !unusable(manual) && manual.state === "on";
  const seconds = towel ? f.seconds : f.left;
  const busy = isPending(tile.plan.key, tile.plan.signature, now);
  const rows = [
    info("summary", "Status", summary || (unusable(observed) ? "Unavailable" : f.on ? "Running" : "Off"), unusable(observed) ? "na" : ""),
    info("mode", "Control", unusable(manual) ? "Unknown" : requested ? "Manual request" : unusable(observed) ? "Unknown" : !towel && f.on && f.origin === "wall_switch" ? "Wall switch" : "Automatic"),
    towel ? null : info("moisture", "Room", MOISTURE_TEXT[f.moisture] || MOISTURE_TEXT.unknown, f.moisture === "elevated" ? "warn" : f.moisture === "unknown" ? "na" : ""),
    seconds ? info("left", towel ? "Drying time left" : "Manual time left", `${countdownText(Math.round(seconds))}${towel && f.offPeak ? " · waits for off-peak" : ""}`) : null,
    { type: "button", id: "action", label: busy ? "Working…" : tile.plan.label, disabled: busy, planOf, run: (card) => runPlan(card, planOf) },
  ];
  return {
    title: tile.name,
    status: { text: tile.sub, tone: tile.look === "on" ? "on" : tile.look === "na" ? "na" : tile.look === "bad" ? "bad" : "off" },
    sections: [
      section("", rows),
      section("Settings", [
        towel ? numberRow(hass, b.towel_duration, "Drying length", (v) => `${v} h`) : numberRow(hass, b.fan_duration, "Manual run length", (v) => `${v} min`),
      ], towel ? "Drying runs in off-peak times only. The controller keeps its own safety limits." : "The fan also runs by itself after a shower."),
      section("", [{ type: "link", id: "options", label: "All automatic settings (Tapo Smart Controller)", path: CONTROLLER_OPTIONS_PATH }]),
    ],
  };
}

/** What became of the last alert for one door, as the controller recorded it. */
export function doorAlertText(result) {
  return { waiting: "Sent, waiting for the phone", confirmed: "Received by the phone", unconfirmed: "Sent, but the phone has not confirmed it", sent: "Sent" }[result] || null;
}

function doorSheet(hass, request, now, timeZone) {
  const doors = doorTiles(hass, request.doors);
  const one = request.door ? doors.find((t) => t.id === `door:${request.door}`) : null;
  const tone = (looks) => (looks.every((look) => look === "ok") ? "ok" : looks.includes("on") ? "on" : "na");
  const view = householdView(hass, request.household, "doors");
  const sections = [section("", [], "Monitoring only: there is no open, close or lock control here.")];
  if (!view) sections.push(section("Door left open alert", [], NOT_INSTALLED));
  else if (view.blocked) sections.push(section("Door left open alert", [], view.blocked));
  else {
    const change = (data) => house("settings", { automation: "doors", ...data });
    const lose = (command, title, label) => ({ ...command, confirm_title: title, confirm: `Nobody will be told when a door is left open${title.startsWith("Pause") ? " until the pause ends" : ""}: no phone message and no hub alarm.${secondsUntil(view.watch_until, now) === null ? "" : " 24-hour monitoring goes on until it ends."}`, confirm_label: label, cancel_label: "Keep the alerts" });
    const notify = Object.keys(hass.services?.notify || {}).filter((n) => n === "persistent_notification" || n.startsWith("mobile_app_"));
    const nameOf = (service) => {
      const short = service.replace(/^notify\./, "");
      return short === "persistent_notification" ? "Home Assistant notification" : `Phone: ${short.replace(/^mobile_app_/, "").replace(/_/g, " ")}`;
    };
    const current = view.phone || "";
    const targets = [...new Set([...notify.map((n) => `notify.${n}`), ...(current ? [current] : [])])];
    // Home Assistant only logs a message to a phone that does not exist, so say it here
    const missing = current && !hass.services?.notify?.[current.slice(7)];
    const watching = secondsUntil(view.watch_until, now);
    const after = (v) => (v === 0 ? "At once" : `${v} min`);
    sections.push(section("Door left open alert", [
      ...view.doors.map((d) => info(`sent-${d.key}`, `${d.name} alert`, doorAlertText(d.alert?.result), d.alert?.result === "unconfirmed" ? "warn" : "")),
      { type: "switch", id: "enabled", label: "Alert when left open", on: view.enabled, set: (v) => (v ? change({ enabled: true }) : lose(change({ enabled: false }), "Turn door alerts off?", "Turn alerts off")) },
      ...view.doors.map((d) => ({ type: "stepper", id: `delay-${d.key}`, label: `${d.name}: alert after`, value: d.delay_minutes, min: 0, max: 120, step: 1, describe: after, set: (v) => change({ delays: { [d.key]: v } }) })),
      { type: "switch", id: "watch", label: "24-hour monitoring", on: watching !== null, hint: watching === null ? "Alert at any time of day, ends by itself" : `Ends in ${countdownText(watching)}`, set: (v) => house("watch_doors", { on: v }) },
      view.modes.includes("alert") ? { type: "switch", id: "rings", label: "Ring the hub for 24-hour monitoring", hint: "Outside the schedules. Each schedule has its own choice", on: view.watch_rings, set: (v) => change({ watch_rings: v }) } : null,
      { type: "select", id: "phone", label: "Send to", value: current, options: [...(current ? [] : [["", "Not set"]]), ...targets.map((t) => [t, nameOf(t)])], set: (v) => change({ phone: v }) },
      missing ? info("target", "Check this", "Home Assistant has no such phone. Choose another", "warn") : !current ? info("target", "Check this", "No phone is chosen, so alerts appear only inside Home Assistant", "warn") : null,
    ], "The hub rings once for each alert, in schedules that include the alarm."));
    const schedules = scheduleSection(request.household, view, now, timeZone);
    const pause = schedules.rows.find((row) => row.id === "pause");
    const plain = pause.set;
    pause.set = (v) => (v && plain(v) ? lose(plain(v), "Pause door alerts?", "Pause alerts") : plain(v));
    sections.push(schedules);
  }
  sections.push(section("", [
    ...(one ? [{ type: "link", id: "history", label: "Door history", path: request.doors.path || "lights-doors" }] : []),
    { type: "link", id: "options", label: "Controller door alerts (Tapo Smart Controller)", path: CONTROLLER_OPTIONS_PATH },
  ]));
  return {
    title: one ? one.name : "Door alerts",
    status: { text: one ? one.sub : doors.map((t) => `${t.name}: ${t.sub}`).join(" · "), tone: tone((one ? [one] : doors).map((t) => t.look)) },
    sections,
  };
}

/** What to know about a period that follows the sun. The controller counts it by the day of that sunrise or sunset. */
export function sunNote({ kind, offset = 0 }) {
  const seasons = "Sunrise and sunset move with the seasons.";
  if (kind === "sunrise" && offset <= -270) return `${seasons} The days are those of the sunrise: in summer this can begin late the evening before.`;
  if (kind === "sunset" && offset >= 180) return `${seasons} The days are those of the sunset: this can begin after midnight.`;
  return seasons;
}

/** The form for one schedule. `save` stores it and answers with a reason when it was refused. Resolves to { schedule }, { move: "up" | "down" }, { remove: true } or null. */
export function askSchedule({ schedule, modes, first = true, last = true, save = async () => null, offWarning = "" }) {
  if (confirmationOpen || typeof document === "undefined" || !document.body?.appendChild) return Promise.resolve(null);
  return new Promise((resolve) => {
    const host = document.createElement("div");
    host.setAttribute("data-tw-schedule", "");
    const root = host.attachShadow({ mode: "open" });
    const pick = (name, options, value) => `<select name="${name}">${options.map(([v, text]) => `<option value="${escapeHtml(v)}"${v === value ? " selected" : ""}>${escapeHtml(text)}</option>`).join("")}</select>`;
    const side = (key, label) => {
      const b = schedule[key];
      return `<fieldset data-side="${key}"><legend>${label}</legend>${pick(`${key}_kind`, [["time", "Set time"], ["sunset", "Sunset"], ["sunrise", "Sunrise"]], b.kind)}
        <label data-for="time">Time<input name="${key}_at" type="time" value="${b.kind === "time" ? b.at : key === "start" ? "18:00" : "22:00"}"></label>
        <label data-for="sun">Minutes before (−) or after<input name="${key}_offset" type="number" min="-360" max="360" step="5" value="${b.offset || 0}"></label></fieldset>`;
    };
    root.innerHTML = `<style>
      .back{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:12px;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
      form{max-width:460px;width:100%;box-sizing:border-box;max-height:100%;overflow:auto;background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);border-radius:16px;padding:16px 20px;border:1px solid var(--divider-color,#444);display:flex;flex-direction:column;gap:12px}
      h2,p{margin:0}h2{font-size:18px;font-weight:600}
      p{font-size:13.5px;line-height:1.4;color:var(--secondary-text-color,#aaa)}p[role=alert]{color:var(--error-color,#ff8a80)}
      label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--secondary-text-color,#aaa)}
      fieldset{border:0;margin:0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 12px;align-items:end;min-width:0}
      legend{padding:0 0 4px;font-size:13px;color:var(--secondary-text-color,#aaa)}
      input:not([type=checkbox]),select{width:100%;min-width:0;min-height:48px;box-sizing:border-box;padding:0 10px;border-radius:10px;border:1px solid var(--divider-color,#555);background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);font:inherit;font-size:16px;color-scheme:dark light}
      .days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px}
      .days label{position:relative;align-items:center;justify-content:center;min-height:48px;border-radius:10px;border:1px solid var(--divider-color,#555);font-size:14px;cursor:pointer}
      .days input,.use input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
      .days label:has(:checked){background:#ffc107;border-color:#ffc107;color:#1d1500;font-weight:600}
      .use{position:relative;flex-direction:row;align-items:center;justify-content:space-between;min-height:48px;font-size:15.5px;color:var(--primary-text-color,#e1e1e1)}
      .use b{padding:6px 14px;border-radius:999px;border:1px solid var(--divider-color,#555);font-weight:600}.use b::before{content:"Off"}.use:has(:checked) b{background:#ffc107;color:#1d1500;border-color:#ffc107}.use:has(:checked) b::before{content:"On"}
      .btns{display:flex;flex-wrap:wrap;gap:10px;justify-content:flex-end}.btns.more{justify-content:flex-start}
      button{all:unset;box-sizing:border-box;cursor:pointer;min-height:48px;padding:0 16px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;font-size:15px;font-weight:600;background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 10%,transparent)}
      button[type=submit]{background:var(--primary-color,#03a9f4);color:var(--text-primary-color,#fff)}button.bad{color:var(--error-color,#ff8a80)}
      [hidden]{display:none!important}
      :focus-visible,label:has(:focus-visible){outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
    </style><div class="back"><form role="dialog" aria-modal="true" aria-label="Schedule" novalidate>
      <h2>${schedule.id ? "Change schedule" : "Add a schedule"}</h2>
      <label>Name<input name="name" type="text" maxlength="40" autocomplete="off" value="${escapeHtml(schedule.name)}"></label>
      <label>What should happen${pick("mode", modes.map((m) => [m, MODE_TEXT[m] || m]), schedule.mode)}</label>
      <label data-delay>Turn off after all clear, minutes (empty: the usual delay)<input name="delay" type="number" min="0" max="240" step="1" inputmode="numeric" value="${schedule.delay_minutes ?? ""}"></label>
      ${side("start", "From")}${side("end", "Until")}
      <div role="group" aria-label="Starts on"><legend>Starts on</legend><div class="days">${DAY_NAMES.map((d, i) => `<label>${d}<input type="checkbox" name="day" value="${i}"${schedule.days.includes(i) ? " checked" : ""}></label>`).join("")}</div></div>
      <label class="use">Use this schedule<input type="checkbox" name="enabled"${schedule.enabled ? " checked" : ""}><b></b></label>
      <p data-note></p><p role="alert" hidden></p>
      ${schedule.id ? `<div class="btns more">${first ? "" : '<button type="button" data-answer="up">Higher priority</button>'}${last ? "" : '<button type="button" data-answer="down">Lower priority</button>'}<button type="button" class="bad" data-answer="remove">Delete</button></div>` : ""}
      <div class="btns"><button type="button" data-answer="no">Cancel</button><button type="submit">Save</button></div>
    </form></div>`;
    const form = root.querySelector("form");
    const value = (name) => root.querySelector(`[name="${name}"]`).value;
    const read = () => {
      const at = (key) => (value(`${key}_kind`) === "time" ? { kind: "time", at: value(`${key}_at`) } : { kind: value(`${key}_kind`), offset: Number(value(`${key}_offset`)) || 0 });
      return { ...schedule, name: value("name").trim(), mode: value("mode"), start: at("start"), end: at("end"), days: [...root.querySelectorAll("[name=day]")].filter((d) => d.checked).map((d) => Number(d.value)), enabled: root.querySelector("[name=enabled]").checked, delay_minutes: FOLLOWS.includes(value("mode")) && value("delay") !== "" ? Number(value("delay")) : null };
    };
    const paint = () => {
      for (const key of ["start", "end"]) {
        const box = root.querySelector(`[data-side="${key}"]`);
        const time = value(`${key}_kind`) === "time";
        box.querySelector('[data-for="time"]').hidden = !time;
        box.querySelector('[data-for="sun"]').hidden = time;
      }
      const s = read();
      root.querySelector("[data-delay]").hidden = !FOLLOWS.includes(s.mode);
      root.querySelector("[data-note]").textContent = offWarning && schedule.enabled && !s.enabled ? offWarning : s.start.kind === "time" && s.end.kind === "time" && s.start.at && s.end.at
        ? s.start.at === s.end.at ? "The whole day, from this time until the same time the next day." : s.end.at < s.start.at ? "Ends the next day." : ""
        : sunNote(s.start);
    };
    let given = null;
    const finish = (answer) => {
      given = answer;
      close();
    };
    root.addEventListener("change", paint);
    root.addEventListener("click", (event) => {
      const answer = event.target.closest?.("button[data-answer]")?.dataset.answer;
      if (answer) finish(answer === "no" ? null : answer === "remove" ? { remove: true } : { move: answer });
    });
    root.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = root.querySelector("button[type=submit]");
      if (button.disabled) return;
      const s = read();
      let wrong = !s.name ? "Give the schedule a name." : !s.days.length ? "Choose at least one day." : [s.start, s.end].some((b) => b.kind === "time" ? !b.at : Math.abs(b.offset) > 360) ? "Enter both times. An offset can be at most 360 minutes." : s.delay_minutes !== null && !(Number.isInteger(s.delay_minutes) && s.delay_minutes >= 0 && s.delay_minutes <= 240) ? "The delay can be 0 to 240 whole minutes." : "";
      if (!wrong) {
        button.disabled = true;
        wrong = await save(s);
        button.disabled = false;
      }
      const alert = root.querySelector("[role=alert]");
      alert.textContent = wrong || "";
      alert.hidden = !wrong;
      if (!wrong) finish({ schedule: s });
    });
    const close = guardForm(host, root, () => {
      confirmationOpen = false;
      if (!window.history.state?.twForm) return resolve(given);
      // closing steps back in the history; a question that follows must not mistake that for leaving the page
      const go = () => {
        clearTimeout(late);
        window.removeEventListener("popstate", go);
        resolve(given);
      };
      const late = setTimeout(go, 500);
      window.addEventListener("popstate", go);
    });
    confirmationOpen = true;
    paint();
    (schedule.id ? root.querySelector('button[data-answer="no"]') : form.querySelector("input"))?.focus();
    host.__tw = { finish, root }; // for tests
  });
}

/** What the popup shows for one request, from the live states alone. */
export function sheetModel(hass, request, { now = Date.now(), timeZone = DEFAULT_TIMEZONE } = {}) {
  if (request.kind === "door") return doorSheet(hass, request, now, timeZone);
  if (request.kind === "fan" || request.kind === "towel") return bathroomSheet(hass, request, now, timeZone);
  return lightSheet(hass, request, now, timeZone);
}

function sheetRow(row, pending) {
  const off = row.disabled ? " disabled" : "";
  const k = escapeHtml(row.id);
  const guard = row.guard === undefined ? "" : ` data-guard="${escapeHtml(String(row.guard))}"`;
  const lab = (extra = "") => `<span class="lab">${escapeHtml(row.label)}${extra}</span>`;
  if (row.type === "switch") return `<div class="row">${lab(row.hint ? `<small>${escapeHtml(row.hint)}</small>` : "")}<button class="sw" role="switch" aria-checked="${row.on}" aria-label="${escapeHtml(row.label)}" data-k="${k}" data-do="switch"${off}><i></i><em>${row.disabled ? "Unavailable" : row.on ? "On" : "Off"}</em></button></div>`;
  if (row.type === "stepper") {
    const value = pending.has(row.id) ? pending.get(row.id).value : row.value;
    const text = value === null ? "Unavailable" : row.describe(value);
    return `<div class="row">${lab(`<small>${escapeHtml(text)}</small>`)}<span class="step"><button data-k="${k}" data-do="down" aria-label="Less: ${escapeHtml(row.label)}"${row.disabled || value <= row.min ? " disabled" : ""}>−</button><button data-k="${k}" data-do="up" aria-label="More: ${escapeHtml(row.label)}"${row.disabled || value >= row.max ? " disabled" : ""}>+</button></span></div>`;
  }
  if (row.type === "slider") return `<div class="row col">${lab(`<b>${row.value}${row.unit}</b>`)}<input type="range" min="${row.min}" max="${row.max}" step="${row.step}" value="${row.value}" data-k="${k}" data-do="slider" data-unit="${row.unit}" aria-label="${escapeHtml(row.label)}"${off}></div>`;
  if (row.type === "swatches") return `<div class="row col">${lab()}<span class="sws">${row.options.map((o, i) => `<button class="dot" style="--h:${o.hue}" data-k="${k}" data-do="swatch" data-i="${i}" aria-label="${escapeHtml(o.label)}" title="${escapeHtml(o.label)}"></button>`).join("")}</span></div>`;
  if (row.type === "select") return `<label class="row">${lab()}<select data-k="${k}" data-do="select"${guard}${off}>${row.options.map(([v, t]) => `<option value="${escapeHtml(v)}"${v === row.value ? " selected" : ""}>${escapeHtml(t)}</option>`).join("")}</select></label>`;
  if (row.type === "time") return `<div class="row timerow">${lab()}<span class="set"><input type="time" aria-label="${escapeHtml(row.label)}" value="${escapeHtml(row.value)}" data-k="${k}" data-do="time"${guard}${off}><button data-k="${k}" data-do="settime"${off}>Set</button></span></div>`;
  if (row.type === "info") return `<div class="row info${row.tone ? ` i-${row.tone}` : ""}">${lab()}<b>${escapeHtml(row.value)}</b></div>`;
  if (row.type === "button") return `<button class="row wide" data-k="${k}" data-do="button"${off}>${escapeHtml(row.label)}</button>`;
  if (row.type === "item") return `<button class="row wide item" data-k="${k}" data-do="button">${lab(`<small>${escapeHtml(row.hint)}</small>`)}<b>${escapeHtml(row.mark || "")} ›</b></button>`;
  return `<button class="row wide link" data-k="${k}" data-do="link">${escapeHtml(row.label)} ›</button>`;
}

const shownSections = (model) => model.sections.filter((s) => s.rows.length || s.note);
const sectionParts = (section, pending) => [
  ...(section.title ? [{ key: "_title", html: `<h3>${escapeHtml(section.title)}</h3>` }] : []),
  ...(section.note ? [{ key: "_note", html: `<p>${escapeHtml(section.note)}</p>` }] : []),
  ...section.rows.map((row) => ({ key: row.id, html: sheetRow(row, pending) })),
];

export function sheetHtml(model, pending = new Map()) {
  return shownSections(model)
    .map((s) => `<section>${sectionParts(s, pending).map((part) => part.html).join("")}</section>`)
    .join("");
}

/** Keyed update of one level of elements. What has not changed is not touched, so an open dropdown, a time
 *  picker or a press in progress survives a countdown tick. */
function patchList(parent, items) {
  const wanted = new Set(items.map((item) => item.key));
  for (const el of [...parent.children]) if (!wanted.has(el.dataset.key)) el.remove();
  let at = parent.firstElementChild;
  for (const item of items) {
    let el = at?.dataset.key === item.key ? at : null;
    if (el) at = el.nextElementSibling;
    else {
      el = item.make();
      el.dataset.key = item.key;
      parent.insertBefore(el, at);
    }
    item.paint(el);
  }
}

function elementFrom(html) {
  const holder = document.createElement("template");
  holder.innerHTML = html;
  return holder.content.firstElementChild;
}

const SHEET_CSS = `
  *{box-sizing:border-box}
  .back{position:fixed;inset:0;z-index:2147482000;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
  .box{width:100%;max-width:460px;max-height:calc((100vh - 32px) / var(--z,1));zoom:var(--z,1);display:flex;flex-direction:column;background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);border:1px solid var(--divider-color,#444);border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.55);overflow:hidden}
  header{display:flex;align-items:center;gap:12px;padding:12px 12px 10px 18px;border-bottom:1px solid var(--divider-color,#333)}
  header div{flex:1;min-width:0}h2{margin:0;font-size:19px;font-weight:600}
  .say{margin:0;padding:10px 18px;background:color-mix(in srgb,var(--warning-color,#fb8c00) 22%,transparent);color:var(--primary-text-color,#e1e1e1);font-size:14.5px}.say[hidden]{display:none}
  .state{display:inline-block;margin-top:4px;padding:2px 10px;border-radius:999px;font-size:13.5px;font-weight:600;border:1px solid var(--divider-color,#555)}
  .s-on{background:#ffc107;border-color:#ffc107;color:#1d1500}.s-ok{border-color:#2e7d32;color:#6fcf73}.s-na{border-style:dashed;color:var(--secondary-text-color,#9e9e9e)}.s-bad{background:#b3261e;border-color:#ff8a80;color:#fff}
  .body{overflow:auto;padding:4px 18px calc(18px + env(safe-area-inset-bottom));overscroll-behavior:contain;background:linear-gradient(transparent,var(--card-background-color,#1c1c1c) 70%) bottom/100% 36px no-repeat local,radial-gradient(farthest-side at 50% 100%,color-mix(in srgb,var(--primary-text-color,#e1e1e1) 30%,transparent),transparent) bottom/100% 16px no-repeat scroll}
  section{padding:8px 0}section+section{border-top:1px solid var(--divider-color,#333)}
  h3{margin:4px 0;font-size:12.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--secondary-text-color,#9e9e9e)}
  p{margin:2px 0 6px;font-size:13.5px;line-height:1.4;color:var(--secondary-text-color,#9e9e9e)}
  .row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:52px;padding:2px 0}
  .row.col{flex-direction:column;align-items:stretch;gap:2px;padding:6px 0}.row.col .lab{display:flex;justify-content:space-between;gap:8px}
  .lab{font-size:15.5px;min-width:0}.lab small{display:block;font-size:13px;color:var(--secondary-text-color,#9e9e9e)}
  .info .lab{flex:none;max-width:50%}.info b{min-width:0;overflow-wrap:anywhere;font-weight:600;text-align:right;font-variant-numeric:tabular-nums}.i-warn b{color:var(--warning-color,#fb8c00)}.i-na b{color:var(--secondary-text-color,#9e9e9e)}
  button,select,input[type=time]{font:inherit;color:inherit}
  button{cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  button:disabled,input:disabled,select:disabled{opacity:.45;cursor:default}
  .x{width:48px;height:48px;border:0;border-radius:12px;background:transparent;font-size:22px}
  .sw{display:inline-flex;align-items:center;gap:8px;min-width:96px;min-height:48px;justify-content:flex-end;background:transparent;border:0;padding:0}
  .sw i{order:2;position:relative;width:52px;height:30px;border-radius:999px;background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 22%,transparent)}
  .sw i::after{content:"";position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#f0f0f0;transition:transform .15s}
  .sw[aria-checked=true] i{background:#ffc107}.sw[aria-checked=true] i::after{transform:translateX(22px)}
  .sw em{font-style:normal;font-size:13.5px;color:var(--secondary-text-color,#9e9e9e)}
  .step{display:inline-flex;gap:8px}.step button{width:52px;height:48px;border-radius:12px;border:1px solid var(--divider-color,#555);background:transparent;font-size:24px}
  .set{display:inline-flex;gap:8px;min-width:0}.set input[type=time]{min-width:0;max-width:none}.set button{min-height:48px;padding:0 14px;border-radius:12px;border:1px solid var(--divider-color,#555);background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 8%,transparent);font-weight:600}
  select,input[type=time]{min-height:48px;min-width:150px;max-width:60%;padding:0 10px;border-radius:12px;border:1px solid var(--divider-color,#555);background:var(--card-background-color,#1c1c1c);color-scheme:dark light}
  input[type=range]{width:100%;height:48px;accent-color:#ffc107}
  .sws{display:flex;flex-wrap:wrap;gap:4px}.dot{width:48px;height:48px;border-radius:50%;border:6px solid var(--card-background-color,#1c1c1c);background:hsl(var(--h) 85% 55%)}
  .wide{width:100%;justify-content:center;min-height:50px;margin-top:6px;border:1px solid var(--divider-color,#555);border-radius:12px;background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 8%,transparent);font-weight:600}
  .wide.item{justify-content:space-between;padding:8px 14px;text-align:left;font-weight:500}.wide.item b{flex:none;font-size:13px;color:var(--secondary-text-color,#9e9e9e)}
  .wide.link{justify-content:space-between;padding:0 14px;font-weight:500;text-align:left}
  :focus-visible{outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
  @media (max-width:600px){.back{align-items:flex-end;padding:0}.box{max-width:none;border-radius:18px 18px 0 0;max-height:88vh}}
`;

let openedSheet = null;
let sheetCount = 0;

/** Open the settings popup over the dashboard. Escape, Android back, the backdrop and the close button leave it. */
export function openSheet(card, request) {
  if (openedSheet || typeof document === "undefined" || !document.body?.appendChild || !card?._hass) return null;
  let previous = document.activeElement;
  while (previous?.shadowRoot?.activeElement) previous = previous.shadowRoot.activeElement;
  const host = document.createElement("div");
  host.setAttribute("data-tw-sheet", "");
  const mark = `${Date.now()}-${(sheetCount += 1)}`; // a reload or a link can leave an earlier mark in the history
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${SHEET_CSS}</style><div class="back"><div class="box" role="dialog" aria-modal="true" aria-labelledby="t"><header><div><h2 id="t"></h2><span class="state" role="status"></span></div><button class="x" data-do="close" aria-label="Close">✕</button></header><p class="say" role="alert" hidden></p><div class="body"></div></div></div>`;
  const box = root.querySelector(".box");
  if (card._zoom > 1) box.style.setProperty("--z", String(Math.min(2, card._zoom)));
  const body = root.querySelector(".body");
  const pending = new Map();
  let model = null;
  let dragging = false;
  let downOnBackdrop = false;
  let done = false;
  const rowOf = (id) => model.sections.flatMap((s) => s.rows).find((r) => r.id === id);
  const send = async (command, rowId) => {
    if (!command) return;
    if (command.confirm) {
      if (!(await askConfirm(command.confirm, { confirmLabel: command.confirm_label || "Confirm", cancelLabel: command.cancel_label, title: command.confirm_title }))) {
        if (!done) repaint(rowId);
        return render();
      }
      // the same control must still be offered: a change while the question was open cancels the press
      if (done || !card.isConnected) return;
      const now = sheetModel(card._hass, request, { timeZone: card._config?.timezone || DEFAULT_TIMEZONE }).sections.flatMap((s) => s.rows).find((r) => r.id === rowId);
      if (!now || now.disabled || (now.call && (now.call.service !== command.service || now.call.data.entity_id !== command.data.entity_id))) return;
    }
    if (done || !card.isConnected) return;
    const sent = await sendDashboardService(card, card._hass, command.domain, command.service, command.data);
    if (!sent && !done) {
      pending.delete(rowId);
      repaint(rowId);
    }
    render();
  };
  const repaint = (id) => {
    const stale = [...body.querySelectorAll("[data-key]")].find((el) => el.dataset.key === id);
    if (stale) stale.twHtml = ""; // even if in use; render() gives the focus back
  };
  /** A list or time says what it was drawn for ("keep it on"). If that has changed meanwhile, nothing is sent. */
  const choose = async (row, el, value) => {
    if (row.guard !== undefined && el.dataset.guard !== String(row.guard)) {
      toast(card, "Nothing was sent: the light changed while you were choosing. Please choose again.");
      repaint(row.id);
      return render();
    }
    await send(row.set(value), row.id);
    // the list then shows what the controller holds, not what was asked for
    if (el.tagName !== "SELECT") return; // a time stays as typed; the line above it shows what holds now
    setTimeout(() => {
      if (done || (!row.placeholder && root.activeElement === el) || (el.isConnected && el.value === String(rowOf(row.id)?.value ?? ""))) return;
      repaint(row.id);
      render();
    }, row.placeholder ? 0 : 2000);
  };
  /** A button with its own question or form: it answers with the command to send, if any. */
  const run = async (row) => {
    const command = await row.run(card);
    if (command?.domain) await send(command, row.id);
    render();
  };
  const render = () => {
    if (done) return;
    if (!card.isConnected) return close();
    if (dragging) return;
    model = sheetModel(card._hass, request, { timeZone: card._config?.timezone || DEFAULT_TIMEZONE });
    for (const [id, p] of pending) if (rowOf(id)?.value === p.value || Date.now() - p.at > 4000) pending.delete(id);
    const focused = root.activeElement;
    const place = focused?.dataset?.k ? [focused.dataset.k, focused.dataset.do, focused.dataset.i] : null;
    const title = root.querySelector("#t");
    if (title.textContent !== model.title) title.textContent = model.title;
    const state = root.querySelector(".state");
    if (state.textContent !== model.status.text) state.textContent = model.status.text;
    state.className = `state s-${model.status.tone}`;
    patchList(body, shownSections(model).map((section, i, all) => ({
      key: `${section.title}#${all.slice(0, i).filter((s) => s.title === section.title).length}`,
      make: () => document.createElement("section"),
      paint: (box) => patchList(box, sectionParts(section, pending).map(({ key, html }) => ({
        key,
        make: () => elementFrom(html),
        paint: (el) => {
          if (el.twHtml === undefined) return void (el.twHtml = html);
          // a list or time picker in use is left alone until it loses focus
          const held = root.activeElement;
          if (el.twHtml === html || (el.twHtml !== "" && held && el.contains(held) && (held.tagName === "SELECT" || held.closest(".timerow")))) return;
          const next = elementFrom(html);
          next.dataset.key = key;
          next.twHtml = html;
          el.replaceWith(next);
        },
      }))),
    })));
    if (place && !root.activeElement) {
      const same = [...body.querySelectorAll("[data-k]")].find((el) => el.dataset.k === place[0] && el.dataset.do === place[1] && el.dataset.i === place[2] && !el.disabled);
      (same || root.querySelector(".x"))?.focus({ preventScroll: true });
    }
  };
  const release = () => (dragging = false);
  const finish = () => {
    if (done) return;
    done = true;
    openedSheet = null;
    clearInterval(timer);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("popstate", onPop);
    window.removeEventListener("location-changed", finish);
    for (const type of ["pointerup", "pointercancel"]) window.removeEventListener(type, release);
    host.remove();
    previous?.focus?.({ preventScroll: true });
  };
  // Back from a form on top of this popup returns to the popup; the next Back closes it.
  const onPop = () => {
    if (window.history.state?.twSheet !== mark) finish();
  };
  /** Close, give back the history entry, then (if asked) go somewhere. */
  const close = (then) => {
    const marked = window.history.state?.twSheet === mark;
    finish();
    if (!marked) return void then?.();
    if (then) window.addEventListener("popstate", () => setTimeout(then, 0), { once: true });
    window.history.back();
  };
  const onKey = (event) => {
    if (confirmationOpen) return; // the confirmation on top of this popup handles its own keys
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      if (inParts(root.activeElement) && !event.shiftKey) return;
      const all = [...root.querySelectorAll("button,select,input")].filter((el) => !el.disabled);
      const at = all.indexOf(root.activeElement);
      event.preventDefault();
      all[(at + (event.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
    }
  };
  root.addEventListener("pointerdown", (event) => {
    downOnBackdrop = Boolean(event.target.classList?.contains("back"));
    if (event.target.dataset?.do === "slider") dragging = true;
  });
  for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, release);
  root.addEventListener("click", (event) => {
    if (event.target.classList?.contains("back")) return void (downOnBackdrop && close());
    const el = event.target.closest("[data-do]");
    if (!el || el.disabled) return;
    const action = el.dataset.do;
    if (action === "close") return close();
    const row = rowOf(el.dataset.k);
    if (!row) return;
    if (action === "switch") send(row.set(!row.on), row.id);
    else if (action === "up" || action === "down") {
      const from = pending.has(row.id) ? pending.get(row.id).value : row.value;
      const value = Math.min(row.max, Math.max(row.min, Math.round((from + (action === "up" ? row.step : -row.step)) * 100) / 100));
      pending.set(row.id, { value, at: Date.now() });
      render();
      send(row.set(value), row.id);
    } else if (action === "swatch") send(row.set(Number(el.dataset.i)), row.id);
    else if (action === "button") row.run ? run(row) : send(row.call, row.id);
    else if (action === "settime") {
      const input = el.parentElement.querySelector("input");
      if (input.value) choose(row, input, input.value);
      else input.focus();
    } else if (action === "link") close(() => navigateTo(row.path));
  });
  root.addEventListener("input", (event) => {
    if (event.target.dataset.do !== "slider") return;
    const out = event.target.closest(".row")?.querySelector("b");
    if (out) out.textContent = `${event.target.value}${event.target.dataset.unit}`;
  });
  root.addEventListener("change", (event) => {
    const el = event.target;
    const row = el.dataset?.k ? rowOf(el.dataset.k) : null;
    if (!row || el.disabled) return;
    dragging = false;
    if (el.dataset.do === "slider") send(row.set(Number(el.value)), row.id);
    // a time is sent with its own button: a keyboard fills it in digit by digit
    else if (el.dataset.do === "select" && (el.value !== "" || !row.placeholder)) choose(row, el, el.value);
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(host);
  window.history.pushState({ ...(window.history.state || {}), twSheet: mark }, "");
  window.addEventListener("popstate", onPop);
  window.addEventListener("location-changed", finish);
  const timer = setInterval(render, 500);
  let quiet;
  const say = (message) => {
    const line = root.querySelector(".say");
    line.textContent = message;
    line.hidden = false;
    clearTimeout(quiet);
    quiet = setTimeout(() => (line.hidden = true), 8000);
  };
  openedSheet = { close, root, render, say };
  render();
  root.querySelector(".x")?.focus({ preventScroll: true });
  return openedSheet;
}

/** Holding a control for half a second opens its settings; the click that would follow is swallowed. */
export function bindLongPress(root, selector, onLong) {
  let timer = null;
  let start = null;
  let fired = null;
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  root.addEventListener("pointerdown", (event) => {
    fired = null;
    cancel();
    const target = event.button ? null : event.target.closest(selector);
    if (!target) return;
    start = [event.clientX, event.clientY];
    timer = setTimeout(() => {
      fired = target;
      onLong(target);
    }, 500);
  });
  root.addEventListener("pointermove", (event) => {
    if (timer && Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 10) cancel();
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) root.addEventListener(type, cancel);
  root.addEventListener("keydown", () => (fired = null), true);
  root.addEventListener("click", (event) => {
    if (fired && event.target.closest(selector) === fired) {
      event.stopImmediatePropagation();
      event.preventDefault();
    }
    fired = null;
  }, true);
  root.addEventListener("contextmenu", (event) => {
    if (event.target.closest(selector)) event.preventDefault();
  });
}

/** The fixed groups of Home tiles. Positions depend only on the configuration, never on states. */
export function homeTiles(hass, config, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const lights = discoverLights(hass, { exclude_label: "hide_from_dashboard", show_as_light_label: "show_as_light", ...(config.lights || {}) }).lights;
  const bathrooms = (config.bathrooms || []).flatMap((b) => {
    const name = shortName(b.name);
    return [fanTile(hass, b, name), towelTile(hass, b, name, now, timeZone)];
  });
  return [
    { id: "lights", title: "Lights", tiles: lights.map((light) => lightTile(hass, light, config.household, now, timeZone)) },
    { id: "bathrooms", title: "Bathrooms", tiles: bathrooms },
    { id: "doors", title: "Doors", tiles: config.doors ? doorTiles(hass, config.doors) : [] },
  ];
}

/** When an automation's schedule is in force, or next will be: "until 05:31", "from 20:06". */
function planHint(view, now, timeZone) {
  if (view.blocked) return "needs attention";
  if (!view.enabled) return "off";
  if (view.suspended) return "paused";
  // a higher schedule can take over before this one ends
  if (view.active_schedule) return view.next_change ? `until ${whenAt(view.next_change.at, now, timeZone)}` : "all day";
  return view.next_change?.schedule ? `from ${whenAt(view.next_change.at, now, timeZone)}` : "";
}

/** The lighting schedules and changes by hand, in one short line for the Lights heading. */
export function lightsHint(hass, household, tiles = [], now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  if (!household) return "";
  const manual = tiles.filter((t) => t.mode === "manual").length;
  const parts = manual ? [`${manual} by hand`] : [];
  for (const [key, name] of [["lamps", "Lamps"], ["outside", "Outside"]]) {
    const view = householdView(hass, household, key);
    const text = view && planHint(view, now, timeZone);
    if (text) parts.push(`${name} ${text}`);
  }
  return parts.join(" · ");
}

/** The door-left-open alert's hours, for the Doors heading. */
export function doorsHint(hass, household, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const view = householdView(hass, household, "doors");
  if (!view) return "monitoring only";
  const watching = whenAt(secondsUntil(view.watch_until, now) === null ? null : view.watch_until, now, timeZone);
  if (!view.blocked && watching) return `Door alerts until ${watching}`;
  const text = planHint(view, now, timeZone);
  return text ? `Door alerts ${text}` : "monitoring only";
}

/** The hot water controller's operating mode in two or three words. Only its own states are read; nothing is decided here. */
export function hotWaterMode(hass, status, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  if (!status.control) return null;
  const text = (id) => String(validState(hass, id)?.state ?? "");
  const control = text(status.control);
  const fault = text(status.fault);
  const mode = text(status.mode);
  if (control === "fault_locked" || (fault && fault.toLowerCase() !== "none")) return { text: "Fault", tone: "bad" };
  if (control === "protective_pause") return { text: "Protective pause", tone: "warn" };
  if (control === "owner_override") return { text: "On hold", tone: "warn" }; // also during a holiday or an override
  if (mode === "holiday") return { text: "Holiday" };
  if (mode === "guest") return { text: attrsOf(stateOf(hass, status.override)).active?.source === "scheduled" ? "Scheduled override" : "Manual override" };
  if (mode === "disabled" || control === "disabled") return { text: "Automatic off", tone: "warn" };
  const boost = text(status.boost).toUpperCase();
  if (boost === "ACTIVE") return { text: "Solar boost" };
  const hour = zonedParts(now, timeZone).hour;
  const steady = {
    baseline_45: hour >= 21 || hour < 9 ? "Overnight plan" : "Baseline",
    normal_storage_62: hour >= 7 && hour < 21 ? "Daytime plan" : "Storage plan",
    storage_70: "Storage 70°",
    parked: text(status.tariff) === "peak" ? "Peak standby" : "Standby",
    change_requested: "Change waiting",
    confirming: "Changing",
    observing: "Checking heater",
  }[control];
  return steady ? { text: steady } : { text: "Mode unknown", tone: "warn" };
}

/** What the hot water controller publishes, for the status line: the tank, its mode, target and element, and the tariff.
 * Nothing is worked out here; an old or missing reading is said, and a target is never presented as heating. */
export function statusFacts(hass, status, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  if (!status) return [];
  const facts = [];
  const text = (id) => validState(hass, id)?.state;
  const number = (id) => {
    const value = text(id);
    return value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  };
  if (status.tank && stateOf(hass, status.tank)) {
    const tank = number(status.tank);
    const age = number(status.age);
    const unknownAge = Boolean(status.age) && age === null;
    const old = unknownAge || (age !== null && age > 45); // the Hot water page warns from the same age
    const mode = hotWaterMode(hass, status, now, timeZone);
    const target = number(status.target);
    const off = String(text(status.heater_mode) || "").toLowerCase() === "off";
    const element = { on: "heating", off: "not heating" }[String(text(status.element) || "").toLowerCase()];
    const parts = [
      tank === null ? "No tank reading" : `${Math.round(tank)}°${unknownAge ? " (age unknown)" : old ? ` ${age < 90 ? `${Math.round(age)} min` : `${Math.round(age / 60)} h`} ago` : ""}`,
      mode?.text,
      off ? "" : target === null ? "" : `target ${Math.round(target)}°`,
      element,
    ].filter(Boolean);
    facts.push({ id: "tank", tone: mode?.tone === "bad" ? "bad" : tank === null || old || mode?.tone ? "warn" : "idle", icon: element === "heating" ? "mdi:water-boiler" : "mdi:water-thermometer", text: parts.join(" · "), title: "Hot water: last reading near the bottom of the tank, control mode, requested temperature, and whether the element heats now", path: status.tank_path });
  }
  const tariff = text(status.tariff);
  if (status.tariff && stateOf(hass, status.tariff)) {
    const price = number(status.price);
    const until = Date.parse(text(status.next_change)) > now ? ` to ${whenAt(text(status.next_change), now, timeZone)}` : "";
    const name = tariff === "peak" ? "Peak" : tariff === "off_peak" ? "Off-peak" : null;
    facts.push({ id: "tariff", tone: tariff === "peak" ? "warn" : "idle", icon: "mdi:transmission-tower", text: name ? `${name}${price ? ` ${+(price * 100).toFixed(1)}c` : ""}${until}` : "Tariff unknown", title: "Electricity price now", path: status.tariff_path });
  }
  return facts;
}

/** "3 of 24 h missing", or an empty text. */
const missingText = (c) => (c?.missingHours > 0 ? `${c.missingHours}${c.expectedHours ? ` of ${c.expectedHours}` : ""} h missing` : "");

/**
 * The Home page's bill: today's estimated total first, then what it is made of. Unknown is a dash, never zero. A headline
 * figure is only shown as the estimate when it is one: with some hours missing it is called partial, with many it is left out.
 */
export function homeMoney(result) {
  const today = result?.today;
  const yesterday = result?.yesterday;
  const part = (hours) => (hours > 0 ? ` · ${hours} h missing` : "");
  const kwh = (value) => (value === null || value === undefined ? "no data" : `${value.toFixed(value < 10 ? 2 : 1)} kWh`);
  const item = (id, label, value, assumed, sub) => ({ id, label, text: fmtBill(value, assumed), cls: billClass(value), sub });
  const supply = today?.supply ?? null;
  const energyOnly = Boolean(today) && !supply; // no supply charge configured: never called a bill
  const main = !today ? null : energyOnly ? today.energy : today.total;
  const waiting = Boolean(today?.supplyOnly);
  const total = item("total", energyOnly ? "Energy cost today" : "Estimated cost today", main, today?.totalAssumed, !today ? "loading" : waiting ? "supply charge only so far" : main !== null && Math.round(main * 100) < 0 ? "in credit so far" : "so far");
  if (today?.state === "none") total.sub = "no energy records today";
  else if (today?.state === "severe") Object.assign(total, { label: "Not enough data today", sub: missingText(today) });
  else if (today?.state === "partial" && main !== null) Object.assign(total, { label: "Partial estimate today", cls: `part ${total.cls}`.trim(), sub: missingText(today) });
  const before = yesterday ? (energyOnly ? yesterday.energy : yesterday.total) : null;
  const lacking = { severe: "not enough data", none: "no data" }[yesterday?.state];
  return {
    yesterday: lacking
      ? { text: lacking, cls: "" }
      : before === null || before === undefined
        ? null
        : { text: `${fmtBill(before, yesterday.totalAssumed)}${yesterday.state === "partial" ? " (partial)" : ""}`, cls: billClass(before) },
    items: [
      total,
      item("import", "Import", today ? today.importCost : null, today?.importAssumed, today ? (waiting ? "no reading yet" : `${kwh(today.importKwh)}${today.importKwh === null ? "" : part(today.importMissing)}`) : "loading"),
      item("export", "Export credit", today && today.exportCredit !== null ? -today.exportCredit : null, today?.exportAssumed, today ? (waiting ? "no reading yet" : `${kwh(today.exportKwh)}${today.exportKwh === null ? "" : part(today.exportMissing)}`) : "loading"),
      item("supply", "Supply", supply ? supply.total : null, supply?.assumed, today ? (supply ? "full day" : "not set") : "loading"),
    ],
    note: result?.rates?.reason
      ? `Costs withheld: ${result.rates.reason}.`
      : [
          result?.rates?.exportReason ? `Export credit withheld: ${result.rates.exportReason.replace(/ \([^)]*\)$/, "")}.` : "",
          result?.rates?.shortNote || "",
          result?.tariffError ? "Recorded tariff changes could not be read." : "",
        ]
          .filter(Boolean)
          .join(" "),
  };
}

export const MONEY_STALE_MS = 15 * 60e3;

/** What the money card shows now: a failed refresh is said, and old or previous-day figures are withdrawn. */
export function moneyView(result, { failed = false, loadedAt = 0, now = Date.now(), timeZone = DEFAULT_TIMEZONE } = {}) {
  if (!result) {
    const model = homeMoney(null);
    if (failed) model.note = "The energy statistics could not be read.";
    return model;
  }
  const at = new Date(loadedAt).toLocaleTimeString("en-AU", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  if (now - loadedAt > MONEY_STALE_MS || (result.dayStart !== undefined && startOfLocalDay(now, timeZone) !== result.dayStart)) {
    const model = homeMoney(null);
    for (const item of model.items) item.sub = "not updated";
    model.note = `Figures not updated since ${at}.`;
    return model;
  }
  const model = homeMoney(result);
  if (failed) model.note = `Latest refresh failed; figures from ${at}.`;
  return model;
}

const HOME_CSS = `
  :host{display:block;--u:11px}
  *{box-sizing:border-box}
  .grid{display:grid;gap:calc(var(--u)*.7);padding:calc(var(--u)*.55) calc(var(--u)*.7);max-width:1480px;margin:0 auto;
    grid-template-columns:minmax(0,1.04fr) minmax(0,1fr);grid-template-rows:1fr auto;grid-template-areas:"left right" "strip right"}
  .grid[data-narrow]{grid-template-columns:minmax(0,.9fr) minmax(0,1fr)}
  .col{display:flex;flex-direction:column;gap:calc(var(--u)*.7);min-width:0;min-height:0}
  #left{grid-area:left}#right{grid-area:right}#c-strip{grid-area:strip}
  .cell{min-width:0;min-height:0;display:flex;flex-direction:column}
  #c-energy,#c-tiles{flex:1 1 auto}
  .cell>thermowatt-power-flow-card{flex:1;min-height:0}
  .grid[data-tight]{gap:calc(var(--u)*.5);padding-block:calc(var(--u)*.3);--tw-flow-min:14;--tw-wx-pad:5px 14px;--tw-wx-gap:3px;--tw-wx-now:32px;--tw-wx-day:20px;--tw-wx-day-pad:2px 2px}
  .grid[data-tight] .col{gap:calc(var(--u)*.5)}
  .grid[data-tight] .tg{gap:2px}
  .grid[data-narrow]{--tw-wx-pad:3px 12px;--tw-wx-gap:2px;--tw-wx-now:28px;--tw-wx-day:18px;--tw-wx-day-pad:2px 2px;--tw-wx-layout:grid;--tw-wx-leading:1.15}
  .grid[data-narrow] .tr{gap:5px}
  .grid[data-narrow] .th{min-height:18px}
  .grid[data-tight] ha-card.pg{padding-block:calc(var(--u)*.3);gap:calc(var(--u)*.25)}
  .grid[data-tight] .tg button.tile{min-height:48px;padding-block:3px;row-gap:0}
  .grid:not([data-mode=fit]){grid-template-columns:minmax(0,1fr);grid-template-rows:none;grid-template-areas:none;padding-bottom:max(24px,env(safe-area-inset-bottom))}
  .grid:not([data-mode=fit]) .col{display:contents}
  .grid:not([data-mode=fit]) #c-strip{grid-area:auto;order:0}.grid:not([data-mode=fit]) #c-energy{order:1}.grid:not([data-mode=fit]) #c-cost{order:2}.grid:not([data-mode=fit]) #c-tiles{order:3}.grid:not([data-mode=fit]) #c-wx{order:4}
  ha-card.pg{flex:1;display:flex;flex-direction:column;gap:calc(var(--u)*.55);padding:calc(var(--u)*.85) calc(var(--u)*1.1);overflow:hidden;container-type:inline-size;${PALETTE_CSS}}
  ha-card.money{flex:none;cursor:pointer}
  ha-card.money:focus-visible{outline:2px solid var(--primary-color)}
  .h{display:flex;align-items:center;gap:calc(var(--u)*.6);min-width:0}
  .h ha-icon{--mdc-icon-size:calc(var(--u)*1.7);color:var(--primary-color);flex:none}
  .t{flex:1;min-width:0;font-size:max(12.5px,calc(var(--u)*1.05));font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--secondary-text-color);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .hint{font-size:max(12px,calc(var(--u)*.98));color:var(--secondary-text-color);white-space:nowrap}
  .hint b{font-weight:600;color:var(--primary-text-color)}.hint b.pos{color:var(--success-color,#43a047)}
  .figs{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:calc(var(--u)*.6)}
  .fig{min-width:0}
  .figs{grid-template-columns:minmax(0,1.45fr) repeat(3,minmax(0,1fr))}
  .fig.main .k{color:var(--primary-text-color);font-weight:600}.fig.main .v{font-size:max(24px,calc(var(--u)*2.35));line-height:1.05}
  .fig .k{font-size:max(12px,calc(var(--u)*1));color:var(--secondary-text-color);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fig .v{font-size:max(19px,calc(var(--u)*1.85));font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums;color:var(--primary-text-color);white-space:nowrap}
  .fig .v.pos{color:var(--success-color,#43a047)}
  .fig .v.part{color:var(--secondary-text-color);font-weight:500}
  .fig .s{font-size:max(11.5px,calc(var(--u)*.95));color:var(--secondary-text-color);line-height:1.25}
  .warn{font-size:max(12px,calc(var(--u)*1));color:var(--warning-color,#fb8c00);line-height:1.3}
  .tg{display:flex;flex-direction:column;gap:calc(var(--u)*.35);min-height:0;flex:1 1 auto}
  .tg[data-group=doors]{flex:0 0 auto}
  .tr{flex:1;display:grid;grid-template-columns:repeat(var(--cols,4),minmax(0,1fr));grid-auto-rows:1fr;gap:max(8px,calc(var(--u)*.65))}
  .th{all:unset;cursor:pointer;display:flex;align-items:center;gap:calc(var(--u)*.6);min-height:max(22px,calc(var(--u)*1.7))}
  .th:focus-visible{outline:2px solid var(--primary-color);border-radius:6px}
  button.tile{all:unset;box-sizing:border-box;cursor:pointer;display:grid;grid-template-columns:auto minmax(0,1fr);align-content:space-between;align-items:center;column-gap:calc(var(--u)*.45);row-gap:calc(var(--u)*.25);
    min-height:max(64px,calc(var(--u)*5));max-height:calc(var(--u)*10);padding:calc(var(--u)*.55) calc(var(--u)*.65);border-radius:calc(var(--u)*.95);border:2px solid #666b72;background:#0e0f11;color:#ececec;min-width:0;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  .tile ha-icon{--mdc-icon-size:max(20px,calc(var(--u)*1.85));color:#8b9096}
  .tile .n{font-size:max(13px,calc(var(--u)*1.08));font-weight:600;line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
  .tile .s{grid-column:1/-1;font-size:max(12px,calc(var(--u)*1.02));font-variant-numeric:tabular-nums;line-height:1.2;overflow:hidden;color:#b4b8be}.tile .s span{white-space:nowrap}
  .tile.on{background:#ffc107;border-color:#ffc107;color:#1d1500}.tile.on ha-icon,.tile.on .s{color:#1d1500}
  .tile.ok{border-color:#2e7d32}.tile.ok ha-icon,.tile.ok .s{color:#6fcf73}
  .tile.wait{border-color:#f2c024}.tile.wait ha-icon,.tile.wait .s{color:#f2c024}
  .tile.na{background:color-mix(in srgb,var(--primary-text-color) 7%,transparent);border:2px dashed var(--secondary-text-color,#9e9e9e);color:var(--secondary-text-color)}
  .tile.na ha-icon,.tile.na .s{color:var(--secondary-text-color)}
  .tile.bad{background:#b3261e;border-color:#ff8a80;color:#fff}.tile.bad ha-icon,.tile.bad .s{color:#fff}
  .tile.busy .s{font-style:italic}.tile.busy ha-icon{animation:tw-wait 1.2s ease-in-out infinite}@keyframes tw-wait{50%{opacity:.35}}
  @media (prefers-reduced-motion:reduce){.tile.busy ha-icon{animation:none}}
  .tile.problem .s{color:var(--warning-color,#fb8c00);font-weight:600}.tile.on.problem .s{color:#7a1f00}
  /* a split button: the device on the left, its settings in their own 48 px segment; they never overlap */
  .tw{display:flex;min-width:0;min-height:0;container-type:inline-size}
  .tw>button.tile{flex:1;border-radius:calc(var(--u)*.95) 0 0 calc(var(--u)*.95);border-right-width:0;user-select:none;-webkit-user-select:none}
  .cog{all:unset;box-sizing:border-box;flex:none;width:48px;min-height:48px;max-height:calc(var(--u)*10);display:flex;align-items:center;justify-content:center;cursor:pointer;border:2px solid #666b72;border-radius:0 calc(var(--u)*.95) calc(var(--u)*.95) 0;background:#1b1d21;color:#c9cdd3;-webkit-tap-highlight-color:transparent}
  .cog ha-icon{--mdc-icon-size:max(20px,calc(var(--u)*1.6));pointer-events:none}
  .cog:focus-visible{outline:3px solid var(--primary-color);outline-offset:-4px}
  .cog:active{filter:brightness(1.25)}
  .tile.on+.cog{background:#e0a800;border-color:#ffc107;border-left:2px solid #1d1500;color:#1d1500}
  .tile.ok+.cog{border-color:#2e7d32}.tile.wait+.cog{border-color:#f2c024}
  .tile.na+.cog{background:color-mix(in srgb,var(--primary-text-color) 12%,transparent);border:2px dashed var(--secondary-text-color,#9e9e9e);color:var(--secondary-text-color)}
  .tile.bad+.cog{background:#8f1e18;border-color:#ff8a80;color:#fff}
  .tile.manual .s{font-weight:700}
  .tile.manual .s::before{content:"✋";font-size:.9em;display:inline-block;margin-right:.3em}
  .tile.on.manual .s::before{filter:brightness(0);opacity:.8}
  .tg.many .tile{min-height:max(50px,calc(var(--u)*4.1));padding-block:calc(var(--u)*.45);row-gap:0}
  .tg[data-group=doors] .tile{grid-template-columns:auto minmax(0,1fr) auto;align-content:center;min-height:max(48px,calc(var(--u)*3.6))}
  .tg[data-group=doors] .tile .s{grid-column:auto;font-weight:600}
  .tile:focus-visible{outline:3px solid var(--primary-color);outline-offset:1px}
  button.tile:active{filter:brightness(1.18)}
  .empty{font-size:max(12.5px,calc(var(--u)*1.05));color:var(--secondary-text-color)}
  .grid[data-mode=one] .tr{grid-template-columns:repeat(2,minmax(0,1fr))}
  .grid:not([data-mode=fit]) ha-card.pg{flex:none}
  @container (max-width:370px){.h .hint{flex-basis:100%}.figs{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @container (max-width:460px){.h,.th{flex-wrap:wrap;row-gap:2px}.h .t,.th .t{flex:1 0 auto}.hint{white-space:normal}}
  @container (max-width:230px){.tg[data-group=doors] .tile{grid-template-columns:auto minmax(0,1fr)}.tg[data-group=doors] .tile .s{grid-column:2}}
  /* a narrow tile gives its width to the words: the state is already in the colour and the text */
  @container (max-width:225px){.tile ha-icon{display:none}.tile .s span{white-space:normal}.tile .n{grid-column:1/-1}.tg button.tile{padding-inline:6px}.tg[data-group=doors] .tile .s{grid-column:1/-1}}
  /* four split buttons need about 140 px each for their names; below that the bathrooms sit two by two */
  @container (max-width:560px){.tr.four{grid-template-columns:repeat(2,minmax(0,1fr))}}
  /* long light names need the width of half the card */
  @container (max-width:490px){.tg[data-group=lights] .tr{grid-template-columns:repeat(2,minmax(0,1fr))}}
  /* Six lights need two rows on the short landscape tablet. Preserve separate 48px targets. */
  .grid[data-narrow] .tg.many .tr{grid-template-columns:repeat(3,minmax(0,1fr))}
  .grid[data-narrow] .tg.many button.tile{padding-inline:3px}
  .grid[data-narrow] .tg.many .tile .n{-webkit-line-clamp:3;line-height:1.1}
  .grid[data-narrow] .tg.many .tile .s{line-height:1.1}
`;

export function homeMode(width) {
  return width >= 860 ? "fit" : width >= 640 ? "two" : "one";
}

const MONEY_REFRESH_MS = 5 * 60e3;

export const ZOOM_DESIGN_WIDTH = 1200;
const ZOOM_MAX = 3;
/** How much to enlarge the two-column page on a large screen: 1 unless both the width and the height have room. */
export function homeZoom(width, available, needed) {
  if (!(width > 0 && available > 0 && needed > 0)) return 1;
  const zoom = Math.min(ZOOM_MAX, width / ZOOM_DESIGN_WIDTH, available / (needed * 1.02));
  return zoom > 1.05 ? Math.floor(zoom * 100) / 100 : 1;
}

class ThermowattHomePage extends BaseUi {
  setConfig(config) {
    if (!config || !config.flow || !config.tiles) throw new Error("flow and tiles are required");
    if (config.cost) checkPrices(config.cost);
    this._config = { timezone: "Australia/Hobart", ...config };
    this._built = false;
    this._keys = {};
    this._money = null;
    this._moneyAt = 0;
    this._moneyLoadedAt = 0;
    this._moneyError = false;
    this._moneyLoading = false;
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._onResize = () => this._fit();
    window.addEventListener("resize", this._onResize);
    // a sidebar toggle or an on-screen keyboard changes the space without a window resize
    if (typeof ResizeObserver !== "undefined") {
      this._observer = new ResizeObserver(() => this._fit());
      this._observer.observe(document.documentElement);
      this._observer.observe(this);
    }
    if (this._built) requestAnimationFrame(() => this._fit());
    // countdowns and clock-driven facts move on even when no entity changes
    this._ticker = setInterval(() => {
      if (this._built && this._hass) this._updateTiles();
    }, 1000);
  }

  disconnectedCallback() {
    clearInterval(this._ticker);
    window.removeEventListener("resize", this._onResize);
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config) return;
    if (!this._built) this._build();
    this._update();
  }

  /** Fit to the space the browser really offers: the width and the window height below this card's top edge. */
  _fit() {
    if (!this._root || typeof window === "undefined") return;
    const width = this.clientWidth || window.innerWidth;
    const mode = homeMode(width);
    const grid = this._root.querySelector(".grid");
    if (!grid) return;
    if (grid.dataset.mode !== mode) grid.dataset.mode = mode;
    grid.style.minHeight = grid.style.width = grid.style.zoom = "";
    delete grid.dataset.tight;
    delete grid.dataset.narrow;
    this._zoom = 1;
    this.style.height = "auto";
    if (mode !== "fit") {
      this.style.setProperty("--u", mode === "one" ? "13px" : "12px");
      return;
    }
    const rect = this.getBoundingClientRect();
    const available = Math.max(280, Math.floor(window.innerHeight - rect.top - 4));
    // type scales with the layout width, then shrinks (never below a readable size) until the page fits the height
    const fitType = (layoutWidth, room) => {
      let u = Math.min(15, Math.max(9.6, layoutWidth > 0 ? Math.min(layoutWidth, 1480) / 84 : 14));
      let needed = 0;
      for (let pass = 0; pass < 5; pass += 1) {
        this.style.setProperty("--u", `${u.toFixed(2)}px`);
        needed = grid.getBoundingClientRect().height;
        if (needed <= room + 1 || u <= 9.6) break;
        u = Math.max(9.6, u * (room / needed) * 0.995);
      }
      return needed;
    };
    let room = available;
    let needed = fitType(rect.width, room);
    if (needed > room + 1) {
      // a short screen: give up spacing around the weather and the diagram before anything has to scroll
      grid.dataset.tight = "";
      needed = fitType(rect.width, room);
      if (needed > room + 1) {
        // still too tall (a tablet with the sidebar open): the tiles take some width from the diagram
        grid.dataset.narrow = "";
        needed = fitType(rect.width, room);
      }
    } else if (rect.width > ZOOM_DESIGN_WIDTH) {
      // a large screen: lay out as on a laptop, then enlarge the whole page (diagram, type and tiles together)
      grid.style.width = `${ZOOM_DESIGN_WIDTH}px`;
      const zoom = homeZoom(rect.width, available, fitType(ZOOM_DESIGN_WIDTH, Infinity));
      grid.style.width = zoom > 1 ? `${Math.floor(rect.width / zoom)}px` : "";
      room = Math.floor(available / zoom);
      needed = fitType(rect.width / zoom, room);
      if (zoom > 1) grid.style.zoom = String(zoom);
      this._zoom = zoom;
    }
    // a taller screen is used for bigger diagram and tiles, not left empty
    if (needed < room) grid.style.minHeight = `${Math.min(room, Math.round(needed * 1.3))}px`;
  }

  _kid(tag, config, parent) {
    const el = document.createElement(tag);
    el.setConfig(config);
    parent.appendChild(el);
    return el;
  }

  _build() {
    this._built = true;
    const c = this._config;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" }); // setConfig can run again on a live element
    this._root = root;
    root.innerHTML = `<style>${HOME_CSS}</style><div class="grid" data-mode="fit">
      <div class="col" id="left"><div class="cell" id="c-energy"></div><div class="cell" id="c-cost"></div></div>
      <div class="col" id="right"><div class="cell" id="c-wx"></div><div class="cell" id="c-tiles"><ha-card class="pg" id="tiles"></ha-card></div></div>
      <div class="cell" id="c-strip"></div>
    </div>`;
    this._keys = {};
    this._kids = [];
    // the animated flow diagram, the weather and the system strip are the shared cards, embedded compact
    this._kids.push(this._kid("thermowatt-power-flow-card", { ...c.flow, title: c.flow.title || "Power now", compact: true }, root.getElementById("c-energy")));
    const wx = root.getElementById("c-wx");
    if (c.weather && c.weather.entity) this._kids.push(this._kid("thermowatt-weather-card", { timezone: c.timezone, days: 7, ...c.weather }, wx));
    else wx.insertAdjacentHTML("afterbegin", '<ha-card class="pg"><div class="empty">Weather is not configured.</div></ha-card>');
    if (c.cost) {
      root.getElementById("c-cost").insertAdjacentHTML("beforeend", `<ha-card class="pg money" id="money" data-nav="${escapeHtml(c.cost.path || "energy")}" tabindex="0" role="link" aria-label="Electricity costs. Open the Energy page"></ha-card>`);
    }
    if (c.health && c.health.template) this._kids.push(this._kid("thermowatt-attention-strip", { template: c.health.template, path: c.health.path }, root.getElementById("c-strip")));
    if (!this._wired) {
      this._wired = true;
      bindLongPress(root, "button[data-tile]", (tile) => this._settings(tile.dataset.tile));
      root.addEventListener("click", (event) => {
        const nav = event.target.closest("[data-nav]");
        if (nav) return navigateTo(nav.dataset.nav);
        const cog = event.target.closest("button[data-cog]");
        if (cog) return this._settings(cog.dataset.cog);
        const tile = event.target.closest("button[data-tile]");
        if (tile) this._tap(tile.dataset.tile);
      });
      root.addEventListener("keydown", (event) => {
        const nav = event.key === "Enter" && event.target.closest("ha-card[data-nav]");
        if (nav) navigateTo(nav.dataset.nav);
      });
    }
    requestAnimationFrame(() => this._fit());
  }

  /** The popup for a tile: a light, a bathroom device or a door. */
  _request(id) {
    const tiles = this._config.tiles;
    const tile = this._tiles?.get(id);
    if (!tile) return null;
    if (id.startsWith("door:")) return { kind: "door", door: id.slice(5), doors: tiles.doors, household: tiles.household };
    const [name, kind] = id.split(":");
    const bathroom = (tiles.bathrooms || []).find((b) => b.name === name);
    if (bathroom && (kind === "fan" || kind === "towel")) return { kind, bathroom };
    const names = Object.fromEntries([...this._tiles.values()].map((t) => [t.id, t.name]));
    return { kind: "light", entityId: id, name: tile.name, names, household: tiles.household };
  }

  _settings(id) {
    const request = this._request(id);
    if (request) openSheet(this, request);
  }

  _tap(id) {
    const tile = this._tiles?.get(id);
    if (!tile) return;
    if (id.startsWith("door:")) return void (this._config.tiles.doors?.path && navigateTo(this._config.tiles.doors.path));
    if (tile.plan) return void runPlan(this, (hass) => homeTiles(hass, this._config.tiles, Date.now(), this._config.timezone).flatMap((g) => g.tiles).find((x) => x.id === id)?.plan);
  }

  _updateTiles() {
    const facts = statusFacts(this._hass, this._config.status, Date.now(), this._config.timezone);
    for (const kid of this._kids || []) kid.facts = facts;
    const groups = homeTiles(this._hass, this._config.tiles, Date.now(), this._config.timezone);
    this._tiles = new Map(groups.flatMap((g) => g.tiles.map((t) => [t.id, t])));
    const card = this._root.getElementById("tiles");
    const layout = JSON.stringify(groups.map((g) => [g.id, g.tiles.map((t) => t.id)]));
    if (this._keys.layout !== layout) {
      // the buttons are created once per configuration, so a state change never moves a tile or drops a tap
      this._keys = { money: this._keys.money, layout };
      card.innerHTML = groups
        .map((g) => {
          const n = g.tiles.length;
          const cols = g.id === "doors" ? 2 : g.id !== "lights" ? 4 : n === 5 || n === 6 ? 3 : Math.min(4, Math.max(3, n));
          const body = g.tiles.length
            ? `<div class="tr${cols === 4 ? " four" : ""}" style="--cols:${cols}">${g.tiles.map((t) => `<div class="tw"><button type="button" class="tile" data-tile="${escapeHtml(t.id)}"></button><button type="button" class="cog" data-cog="${escapeHtml(t.id)}" aria-label="Settings: ${escapeHtml(t.name)}"><ha-icon icon="mdi:tune-variant"></ha-icon></button></div>`).join("")}</div>`
            : '<div class="empty">None configured.</div>';
          const path = g.id === "bathrooms" ? "bathrooms" : this._config.tiles.doors?.path || "lights-doors";
          const head = `<button type="button" class="th" data-nav="${escapeHtml(path)}"><span class="t">${escapeHtml(g.title)}</span><span class="hint" data-hint="${g.id}">›</span></button>`;
          return `<div class="tg${g.id === "lights" && n > 4 ? " many" : ""}" data-group="${g.id}">${head}${body}</div>`;
        })
        .join("");
    }
    const household = this._config.tiles.household;
    const hints = {
      lights: lightsHint(this._hass, household, groups[0].tiles, Date.now(), this._config.timezone),
      doors: doorsHint(this._hass, household, Date.now(), this._config.timezone),
    };
    for (const el of card.querySelectorAll("[data-hint]")) {
      const text = [hints[el.dataset.hint], "›"].filter(Boolean).join(" ");
      if (el.textContent !== text) el.textContent = text;
    }
    const buttons = new Map([...card.querySelectorAll("button[data-tile]")].map((b) => [b.dataset.tile, b]));
    for (const [id, t] of this._tiles) {
      const busy = Boolean(t.plan) && isPending(t.plan.key, t.plan.signature);
      const sub = busy ? "Working…" : t.sub;
      const key = JSON.stringify([t.name, t.look, sub, t.icon, t.hint, t.mode]);
      const button = buttons.get(id);
      if (!button || this._keys[id] === key) continue;
      this._keys[id] = key;
      button.className = `tile ${t.look}${busy ? " busy" : ""}${t.mode === "manual" && !busy ? " manual" : ""}${t.mode === "problem" ? " problem" : ""}`;
      button.setAttribute("aria-busy", busy ? "true" : "false");
      button.setAttribute("aria-label", `${t.name}: ${sub}${t.hint && !busy ? `. ${t.hint}` : ""}`);
      button.innerHTML = `${iconHtml(t.icon)}<span class="n">${escapeHtml(t.name)}</span><span class="s">${sub.split(" · ").map((part) => `<span>${escapeHtml(part)}</span>`).join(" · ")}</span>`;
    }
  }

  _paintMoney() {
    const card = this._root.getElementById("money");
    if (!card) return;
    const model = moneyView(this._money, { failed: this._moneyError, loadedAt: this._moneyLoadedAt, timeZone: this._config.timezone });
    const key = JSON.stringify(model);
    if (this._keys.money === key) return;
    this._keys.money = key;
    card.innerHTML =
      `<div class="h">${iconHtml("mdi:cash-multiple")}<div class="t">Electricity costs</div><span class="hint" data-money="yesterday">${model.yesterday ? `Yesterday <b class="${model.yesterday.cls}">${escapeHtml(model.yesterday.text)}</b> ` : ""}›</span></div>` +
      `<div class="figs">${model.items.map((i) => `<div class="fig${i.id === "total" ? " main" : ""}" data-money="${i.id}"><div class="k">${escapeHtml(i.label)}</div><div class="v ${i.cls}">${escapeHtml(i.text)}</div><div class="s">${escapeHtml(i.sub)}</div></div>`).join("")}</div>` +
      (model.note ? `<div class="warn">${escapeHtml(model.note)}</div>` : "");
    this._fit();
  }

  /** Recorder statistics only (never the heater's cloud): at most every five minutes, and again after midnight. */
  _loadMoney() {
    const cost = this._config.cost;
    if (!cost || this._moneyLoading || typeof this._hass.callWS !== "function") return;
    const now = Date.now();
    const newDay = this._money && startOfLocalDay(now, this._config.timezone) !== this._money.dayStart;
    const live = liveSignature(this._hass, cost);
    const changed = this._moneyRevision !== tariffRevision || this._moneyLive !== live;
    if (!newDay && !changed && this._moneyAt && now - this._moneyAt < (this._moneyError ? 60e3 : MONEY_REFRESH_MS)) return;
    this._moneyRevision = tariffRevision;
    this._moneyLive = live;
    if (newDay) this._money = null; // yesterday's figures are never shown as today's
    this._moneyLoading = true;
    loadHouseCost(this._hass, { timezone: this._config.timezone, ...cost }, now)
      .then((result) => {
        this._money = result;
        this._moneyLoadedAt = Date.now();
        this._moneyError = false;
      })
      .catch(() => {
        this._moneyError = true;
      })
      .finally(() => {
        this._moneyAt = Date.now();
        this._moneyLoading = false;
        this._paintMoney();
      });
  }

  _update() {
    for (const kid of this._kids) kid.hass = this._hass;
    this._updateTiles();
    this._loadMoney();
    this._paintMoney();
  }
}

if (typeof customElements !== "undefined") {
  if (!customElements.get("thermowatt-panel-card")) customElements.define("thermowatt-panel-card", ThermowattPanelCard);
  if (!customElements.get("thermowatt-lights-card")) customElements.define("thermowatt-lights-card", ThermowattLightsCard);
  if (!customElements.get("thermowatt-home-page")) customElements.define("thermowatt-home-page", ThermowattHomePage);
  window.customCards = window.customCards || [];
  window.customCards.push(
    { type: "thermowatt-panel-card", name: "Thermowatt panel", description: "Large-type status panel from a template (read only)" },
    { type: "thermowatt-lights-card", name: "Thermowatt lights", description: "Any number of lights with brightness" },
    { type: "thermowatt-home-page", name: "Thermowatt Home page", description: "The whole everyday Home page, fitted to a tablet in landscape" }
  );
}

/* ================================================================================================
 * Device energy: <thermowatt-device-energy-card>
 *
 * Discovers Tapo (and other configured-platform) devices that expose energy or power sensors through
 * Home Assistant's own device/entity registries (nothing is hardcoded), reads their LONG-TERM STATISTICS
 * (Home Assistant's persistent accounting: survives restarts, counter resets and keeps history), allocates
 * every statistics bucket to the tariff in force WHEN IT WAS CONSUMED, and values it with the rate that
 * applied on that date. Costs are ESTIMATED tariff-valued operating costs, never Aurora charges: no
 * supply charge, no solar credits, no solar/grid attribution.
 * Read-only: it never calls a device service and never polls a device.
 * ============================================================================================== */

export const DEFAULT_TIMEZONE = "Australia/Hobart";
const HOUR_MS = 3600e3;
const SHORT_TERM_MS = 9.5 * 24 * HOUR_MS; // 5-minute statistics are kept for 10 days

/** Calendar parts of an instant in a named time zone (DST aware). weekday: 0 = Monday. */
export function zonedParts(ms, timeZone = DEFAULT_TIMEZONE) {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday")),
  };
}

/** The instant of local midnight on calendar date y-m-d in the zone (handles 23 h and 25 h days). */
export function localMidnight(year, month, day, timeZone = DEFAULT_TIMEZONE) {
  let guess = Date.UTC(year, month - 1, day);
  for (let i = 0; i < 4; i += 1) {
    const p = zonedParts(guess, timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const wanted = Date.UTC(year, month - 1, day);
    guess -= shown - wanted;
  }
  return guess;
}

export function startOfLocalDay(ms, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  return localMidnight(p.year, p.month, p.day, timeZone);
}

export function startOfLocalMonth(ms, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  return localMidnight(p.year, p.month, 1, timeZone);
}

/** Start of the local month `delta` months away from the month containing ms. */
export function shiftMonth(ms, delta, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  const index = p.year * 12 + (p.month - 1) + delta;
  return localMidnight(Math.floor(index / 12), (index % 12) + 1, 1, timeZone);
}

export function shiftDay(ms, delta, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return localMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), timeZone);
}

function minutes(text) {
  const [h, m] = String(text).split(":").map(Number);
  return h * 60 + (m || 0);
}

/**
 * Peak / off-peak at an instant. `tariff` mirrors the Thermowatt tariff source
 * (energy_monitoring/entity_map.yaml): { clock: "standard"|"local", utc_offset_hours, peak_windows:
 * [{days:[0..6 Mon..Sun], start:"07:00", end:"10:00"}] }. Everything else is off-peak.
 */
export function tariffAt(ms, tariff, timeZone = DEFAULT_TIMEZONE) {
  let weekday;
  let clock;
  if (tariff.clock === "local") {
    const p = zonedParts(ms, timeZone);
    weekday = p.weekday;
    clock = p.hour * 60 + p.minute;
  } else {
    // fixed-offset clock (Aurora Tariff 93 runs on AEST all year, ignoring daylight saving)
    const shifted = new Date(ms + (tariff.utc_offset_hours ?? 10) * HOUR_MS);
    weekday = (shifted.getUTCDay() + 6) % 7;
    clock = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  }
  for (const w of tariff.peak_windows || []) {
    if ((w.days || []).includes(weekday) && clock >= minutes(w.start) && clock < minutes(w.end)) {
      return "peak";
    }
  }
  return "offpeak";
}

/**
 * Reject a rate schedule that could produce nonsense costs: every entry needs finite, non-negative
 * `offpeak` and `peak` prices and an `effective_from` that is a real YYYY-MM-DD date, or null when the date
 * the price started is not confirmed. At most one entry may be undated and dates must be unique.
 */
export function validateRates(rates) {
  if (!Array.isArray(rates) || !rates.length) throw new Error("rates are required");
  const seen = new Set();
  for (const r of rates) {
    for (const key of ["offpeak", "peak"]) {
      const value = r[key];
      if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) || Number(value) < 0) {
        throw new Error(`every rate needs a finite, non-negative ${key} price`);
      }
    }
    const from = r.effective_from;
    if (from !== null && from !== undefined) {
      const text = String(from);
      const valid = /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
      if (!valid) throw new Error(`rate effective_from must be a real YYYY-MM-DD date or null, got ${text}`);
    }
    const key = from === null || from === undefined ? "" : String(from);
    if (seen.has(key)) throw new Error(`duplicate rate effective_from ${key || "(undated)"}`);
    seen.add(key);
  }
}

/**
 * The rates in force at an instant, or null when no rate is configured (cost is then withheld, never
 * zero). `rates` is an append-only schedule: [{effective_from:"2026-07-01", offpeak:0.15, peak:0.20}].
 * An entry applies from its local date until the next dated entry, so adding a new price never recalculates
 * earlier history. `assumed` is true when the price is NOT verified for that date: the entry has no start
 * date (`effective_from: null`) or the date precedes the earliest dated entry. Such costs are valued at the
 * earliest listed price and labelled as assumed, never presented as verified historical costs.
 */
export function ratesAt(ms, rates, timeZone = DEFAULT_TIMEZONE) {
  if (!Array.isArray(rates) || !rates.length) return null;
  const p = zonedParts(ms, timeZone);
  const day = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const dateOf = (r) => (r.effective_from === null || r.effective_from === undefined ? "" : String(r.effective_from));
  const ordered = [...rates].sort((a, b) => dateOf(a).localeCompare(dateOf(b)));
  let chosen = null;
  for (const r of ordered) if (dateOf(r) === "" || dateOf(r) <= day) chosen = r;
  if (!chosen) return { ...ordered[0], assumed: true }; // before the earliest dated price
  return { ...chosen, assumed: dateOf(chosen) === "" || Boolean(chosen.unconfirmed) };
}

const ENERGY_UNITS = { kwh: 1, wh: 0.001, mwh: 1000 };
const POWER_UNITS = { w: 0.001, kw: 1, mw: 1000 };

/**
 * What an energy counter is: `lifetime` (never resets), `month` (resets monthly), `day` (resets daily),
 * `skip` (a finished past period such as yesterday: never a source) or `other`.
 */
export function counterKind(entityId, entry, state) {
  const key = String((entry && (entry.translation_key || entry.tk)) || "").toLowerCase();
  // the trailing words of the entity ID describe the counter; a device NAME earlier in the ID must not
  const tail = String(entityId).split(".").pop().toLowerCase().split("_").slice(-3).join("_");
  const text = `${tail} ${key}`;
  // Returned/exported/produced energy is never consumption. Only the last two words of the entity ID and
  // the translation key are examined, so a device that is merely NAMED "export fan" is unaffected.
  const last2 = String(entityId).split(".").pop().toLowerCase().split("_").slice(-2).join("_");
  if (/returned|exported|(^|_)export|feed_?in|produced|generat/.test(`${last2} ${key}`)) return "skip";
  if (/yesterday|last_(week|month|year)|previous|week|year|annual/.test(text)) return "skip";
  if (key === "total_consumption") return "lifetime";
  if (/month/.test(text)) return "month";
  if (/today|daily/.test(text)) return "day";
  if (/\b(total|lifetime|cumulative)\b|_total|total_/.test(text)) return "lifetime";
  return "other";
}

/**
 * Rank a cumulative counter as the one statistics source for its device (higher = better). A lifetime counter
 * is best; a device that only has resetting counters uses its monthly one (fewest resets), then its daily one.
 * Home Assistant's statistics turn each reset into a new cycle, so the `change` of any of them is the energy
 * used; the other counters are never added on top (one source per device) and only serve as a cross-check.
 */
export function energyScore(entityId, entry, state) {
  const key = String((entry && (entry.translation_key || entry.tk)) || "").toLowerCase();
  const kind = counterKind(entityId, entry, state);
  if (kind === "lifetime") return key === "total_consumption" ? 100 : 80;
  if (kind === "month") return 30;
  if (kind === "day") return 20;
  return 50;
}

/**
 * Find the devices to monitor from Home Assistant's registries. One source per DEVICE (so a device's
 * today / month / lifetime counters are never added together): the best cumulative energy counter, else
 * its measured power (energy then estimated by integrating mean power over time).
 */
/**
 * Integrations whose energy or power sensors are NOT a device's own consumption: helpers derived from other
 * sensors (counting them would double count), the whole-house sources (inverter and grid meter) and this
 * project's controllers. Discovery is capability based: every other integration is considered.
 */
export const DEFAULT_EXCLUDED_PLATFORMS = [
  "template", "utility_meter", "integration", "statistics", "derivative", "min_max", "filter", "trend",
  "goodwe", "goodwe_local_server", "thermann_shadow", "tapo_smart_controller", "emhass",
];

export function discoverDevices(hass, config = {}) {
  // `platforms` omitted or "auto": capability based (any integration except the excluded ones).
  // An explicit list (e.g. [tplink, tapo]) restricts discovery to those integrations only.
  const wanted = config.platforms;
  const auto = wanted === undefined || wanted === null || wanted === "auto" || (Array.isArray(wanted) && wanted.includes("auto"));
  const platforms = auto ? null : wanted.map(String);
  const skipPlatforms = new Set((config.exclude_platforms || DEFAULT_EXCLUDED_PLATFORMS).map(String));
  const exclude = new Set((config.exclude || []).map((x) => String(x).toLowerCase()));
  const only = new Set((config.include_only || []).map((x) => String(x).toLowerCase()));
  const label = config.exclude_label || "";
  const byDevice = new Map();
  const monitoredPlatform = new Set();
  const platformOf = new Map();
  for (const [entityId, entry] of Object.entries(hass.entities || {})) {
    const platform = entry.platform || entry.pl;
    if (platforms ? !platforms.includes(platform) : skipPlatforms.has(platform)) continue;
    const deviceId = entry.device_id || entry.di;
    if (!deviceId || entry.hidden || entry.hb) continue;
    platformOf.set(deviceId, platform);
    monitoredPlatform.add(deviceId);
    const state = (hass.states || {})[entityId];
    if (!state) continue;
    const attrs = state.attributes || {};
    const unit = String(attrs.unit_of_measurement || "").toLowerCase();
    const group = byDevice.get(deviceId) || { energy: [], power: [], labels: new Set(), entities: [], native: {}, electrical: {} };
    byDevice.set(deviceId, group);
    group.entities.push(entityId);
    // Other electrical measurements, shown only in a device's expanded details (never a source).
    const measuredKind = attrs.device_class;
    if (["voltage", "current", "frequency", "power_factor"].includes(measuredKind) && !/returned|export/.test(entityId) && !group.electrical[measuredKind]) {
      group.electrical[measuredKind] = { kind: measuredKind, entityId, unit: String(attrs.unit_of_measurement || "") };
    }
    for (const l of entry.labels || entry.lb || []) group.labels.add(l);
    // Note: entity_category is NOT a filter. The TP-Link/Tapo consumption sensors are registered with an
    // entity category yet are the device's real energy counters (verified against the live registry).
    if (attrs.device_class === "energy" && Object.hasOwn(ENERGY_UNITS, unit) && ["total", "total_increasing"].includes(attrs.state_class)) {
      const kind = counterKind(entityId, entry, state);
      if (kind === "skip") continue; // yesterday's figure is a finished period, never a source
      if (kind === "day" || kind === "month") group.native[kind] = { entityId, factor: ENERGY_UNITS[unit] };
      group.energy.push({ entityId, factor: ENERGY_UNITS[unit], score: energyScore(entityId, entry, state) });
    } else if (attrs.device_class === "power" && Object.hasOwn(POWER_UNITS, unit)) {
      group.power.push({ entityId, factor: POWER_UNITS[unit] });
    }
  }
  // An aggregate meter is a device that other measuring devices of the SAME integration hang off (for
  // example the three phase/circuit devices of a Shelly Pro 3EM in monophase mode all have the 3EM as
  // `via_device`). Counting the parent as well as its circuits would count the same energy twice, so the
  // parent is left out and reported separately.
  const measuring = new Set();
  const platformsWithMetering = new Set();
  for (const [deviceId, group] of byDevice) {
    if (group.energy.length || group.power.length) {
      measuring.add(deviceId);
      platformsWithMetering.add(platformOf.get(deviceId));
    }
  }
  const parentsOfMeasuring = new Set();
  for (const deviceId of measuring) {
    const via = ((hass.devices || {})[deviceId] || {}).via_device_id;
    if (via && via !== deviceId && platformOf.get(via) === platformOf.get(deviceId)) parentsOfMeasuring.add(via);
  }
  const devices = [];
  const aggregates = [];
  let withoutMonitoring = 0;
  for (const deviceId of monitoredPlatform) {
    const group = byDevice.get(deviceId) || { energy: [], power: [], labels: new Set(), entities: [], native: {}, electrical: {} };
    const device = (hass.devices || {})[deviceId] || {};
    const name = device.name_by_user || device.name || (group.entities[0] || deviceId);
    const keys = [name, ...group.entities].map((x) => String(x).toLowerCase());
    if (label && group.labels.has(label)) continue;
    if (keys.some((k) => exclude.has(k))) continue;
    if (only.size && !keys.some((k) => only.has(k))) continue;
    if (parentsOfMeasuring.has(deviceId) && (group.energy.length || group.power.length)) {
      aggregates.push(name); // measured through its own circuits: never added on top of them
      continue;
    }
    const energy = [...group.energy].sort((a, b) => b.score - a.score || a.entityId.localeCompare(b.entityId))[0];
    const power = [...group.power].sort((a, b) => a.entityId.localeCompare(b.entityId))[0];
    const liveState = power && stateOf(hass, power.entityId);
    const live = liveState && isFresh(liveState) ? parseNum(liveState.state) * power.factor : NaN;
    const powerKw = Number.isFinite(live) && live >= 0 ? live : null;
    if (energy) {
      devices.push({ deviceId, name, source: { kind: "energy", entityId: energy.entityId, factor: energy.factor }, estimated: false, native: group.native, powerKw, powerEntityId: power ? power.entityId : null, electrical: Object.values(group.electrical || {}) });
    } else if (power) {
      devices.push({ deviceId, name, source: { kind: "power", entityId: power.entityId, factor: power.factor }, estimated: true, native: group.native, powerKw, powerEntityId: power.entityId, electrical: Object.values(group.electrical || {}) });
    } else if (platforms || platformsWithMetering.has(platformOf.get(deviceId))) {
      // No energy capability: never shown as zero consumption. In capability mode only integrations that meter
      // something are counted, so hubs, phones and add-ons are not reported as "without energy monitoring".
      withoutMonitoring += 1;
    }
  }
  devices.sort((a, b) => a.name.localeCompare(b.name));
  return { devices, withoutMonitoring, aggregates };
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function toMs(v) {
  if (typeof v === "number") return v < 1e11 ? v * 1000 : v;
  return Date.parse(v);
}

/**
 * Turn statistics rows into kWh buckets. Energy sources use `change`; power sources integrate the mean
 * power over the bucket (an ESTIMATE). Rows without a number are skipped: missing data is never zero.
 */
export function toBuckets(rows, source, checkBoundaries = false) {
  const out = [];
  let previousEnd = null;
  for (const row of rows || []) {
    const start = toMs(row.start);
    const end = toMs(row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (source.kind === "energy") {
      const change = num(row.change);
      if (change === null || change < 0) continue;
      // Recorder change spans back to the preceding row, which can be earlier than this bucket.
      // Keep the row as a boundary for the next sample, even if its own change cannot be allocated.
      const unallocated = checkBoundaries && previousEnd !== start && (previousEnd !== null || change !== 0);
      out.push({ start, end, kwh: change * source.factor, ...(checkBoundaries ? { checked: true, unallocated } : {}) });
      previousEnd = end;
    } else {
      const mean = num(row.mean);
      if (mean === null || mean < 0) continue;
      out.push({ start, end, kwh: mean * source.factor * ((end - start) / HOUR_MS) });
    }
  }
  return out;
}

/**
 * Combine whole-hour statistics with 5-minute statistics without counting any hour twice: a 5-minute bucket
 * is used only for an hour that has no hourly row (the hour that has just ended or is still running).
 */
export function mergeBuckets(hourly, fine) {
  const fineHours = recordedHours(fine).present;
  const selected = hourly.filter((b) => !b.unallocated || !fineHours.has(b.start));
  const selectedStarts = new Set(selected.map((b) => b.start));
  return [...selected, ...fine.filter((b) => !selectedStarts.has(Math.floor(b.start / HOUR_MS) * HOUR_MS))];
}

/**
 * How completely the statistics cover the COMPLETED hours of [from, to) (the running hour is never expected).
 * An hour counts as recorded when it has an hourly row or all twelve 5-minute rows. `leading` = hours before
 * the first recorded one (monitoring began partway), `missing` = hours without statistics after that (a gap).
 * A recorded zero is data; an hour with no row is NOT zero.
 */
export function coverage(buckets, from, to, now) {
  const hours = recordedHours(buckets).present;
  const end = Math.min(to, Math.floor(now / HOUR_MS) * HOUR_MS);
  const result = { expected: 0, present: 0, leading: 0, missing: 0, firstPresent: null };
  for (const h of hoursBetween(from, end)) {
    result.expected += 1;
    if (hours.has(h)) {
      result.present += 1;
      if (result.firstPresent === null) result.firstPresent = h;
    } else if (result.firstPresent === null) {
      result.leading += 1;
    } else {
      result.missing += 1;
    }
  }
  return result;
}

/**
 * The completed hours of [from, to) that have NO statistics, as contiguous runs {start, end, hours} (hours before the
 * first recorded one included). Nothing is filled in: this only reports where Home Assistant wrote no row.
 */
export function missingRuns(buckets, from, to, now) {
  const { present } = recordedHours(buckets);
  const end = Math.min(to, Math.floor(now / HOUR_MS) * HOUR_MS);
  const runs = [];
  for (const h of hoursBetween(from, end)) {
    if (present.has(h)) continue;
    const last = runs[runs.length - 1];
    if (last && last.end === h) {
      last.end = h + HOUR_MS;
      last.hours += 1;
    } else {
      runs.push({ start: h, end: h + HOUR_MS, hours: 1 });
    }
  }
  return runs;
}

/** Plain-English listing of gap runs. `overnight` = every missing hour starts between 18:00 and 07:00 local time. */
export function describeGaps(runs, timeZone = DEFAULT_TIMEZONE, limit = 10) {
  const when = (ms) => new Date(ms).toLocaleString("en-AU", { timeZone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  let total = 0;
  let overnight = runs.length > 0;
  for (const run of runs) {
    total += run.hours;
    for (let h = run.start; h < run.end; h += HOUR_MS) {
      const local = zonedParts(h, timeZone).hour;
      if (local >= 7 && local < 18) overnight = false;
    }
  }
  const shown = runs.slice(0, limit).map((r) => `${when(r.start)} to ${when(r.end)} (${r.hours} h)`);
  if (runs.length > limit) shown.push(`and ${runs.length - limit} more`);
  return { total, overnight, lines: shown };
}

/** Sum buckets in [from, to) into energy and tariff-valued cost, each allocated at its own start time. */
export function accumulate(buckets, { from, to, tariff, rates, timeZone = DEFAULT_TIMEZONE }) {
  const result = { kwh: 0, offKwh: 0, peakKwh: 0, offCost: 0, peakCost: 0, cost: 0, count: 0, firstStart: null, assumedKwh: 0, unpricedKwh: 0 };
  for (const b of buckets) {
    if (b.unallocated || b.start < from || b.end > to) continue;
    const period = tariffAt(b.start, tariff, timeZone);
    const rate = ratesAt(b.start, rates, timeZone);
    result.count += 1;
    result.firstStart = result.firstStart === null ? b.start : Math.min(result.firstStart, b.start);
    result.kwh += b.kwh;
    if (period === "peak") result.peakKwh += b.kwh;
    else result.offKwh += b.kwh;
    if (!rate) {
      result.unpricedKwh += b.kwh;
      continue;
    }
    if (rate.assumed) result.assumedKwh += b.kwh;
    if (period === "peak") result.peakCost += b.kwh * rate.peak;
    else result.offCost += b.kwh * rate.offpeak;
  }
  if (result.unpricedKwh > 0) {
    result.offCost = null; // no rate configured: cost withheld, never zero
    result.peakCost = null;
    result.cost = null;
  } else {
    result.cost = result.offCost + result.peakCost;
  }
  result.assumed = result.assumedKwh > 0;
  return result.count ? result : null; // null = no data (never zero)
}

/** Combined totals over device rows; devices without data are counted, not treated as zero. */
export function combine(rows) {
  const total = { kwh: 0, offCost: 0, peakCost: 0, cost: 0, devices: 0, missing: 0, estimated: false, assumed: false, incomplete: false };
  for (const row of rows) {
    if (!row.data) {
      total.missing += 1;
      continue;
    }
    total.devices += 1;
    total.kwh += row.data.kwh;
    if (row.data.cost === null || total.cost === null) {
      total.offCost = total.peakCost = total.cost = null;
    } else {
      total.offCost += row.data.offCost;
      total.peakCost += row.data.peakCost;
      total.cost += row.data.cost;
    }
    if (row.estimated) total.estimated = true;
    if (row.data.assumed) total.assumed = true;
    if (row.partialFrom || row.missingHours) total.incomplete = true;
  }
  if (total.missing && total.devices) total.incomplete = true;
  return total.devices ? total : null;
}

/** Sum bucket energy whose start is in [from, to); null when there is no bucket (never zero). */
export function sumKwh(buckets, from, to) {
  let kwh = 0;
  let count = 0;
  for (const b of buckets || []) {
    if (!b.unallocated && b.start >= from && b.end <= to) {
      kwh += b.kwh;
      count += 1;
    }
  }
  return count ? { kwh, count } : null;
}

export const COUNTER_RESOLUTION_KWH = 0.1; // GoodWe lifetime and daily counters step in 0.1 kWh
const BALANCE_TOLERANCE_KWH = 3 * COUNTER_RESOLUTION_KWH; // three counters are combined
const COMPILE_LAG_MS = 10 * 60e3; // hourly statistics are compiled a few minutes after the hour

/**
 * Whole-house energy balance for a battery-free installation over [from, to), from the SAME complete hours of
 * every source: solar generation G, grid import I, grid export E (long-term statistics) and the individually
 * monitored devices M. Solar used S = G - E; household H = G + I - E; unmeasured U = H - M; self-consumption
 * S / G; independence S / H; monitored share M / H.
 * - Only completed hours are used (the running hour is excluded), so latency differences between sources cannot
 *   distort the comparison; a source with a missing hour withholds the balance.
 * - Differences within the counters' resolution are shown as rounded with a note; larger inconsistencies
 *   (export above generation, monitored above household) are WITHHELD with the reason, never clamped.
 * - Incomplete device statistics make M a lower bound and U an upper bound (never a confirmed figure).
 * - With `subset: true`, a period whose sources have missing hours is NOT withheld outright: the balance covers only
 *   the completed hours that EVERY source recorded (and the hour after a gap is left out too, because Home
 *   Assistant puts the energy a counter gained across a gap into the first hour after it). Totals and percentages
 *   then describe exactly those hours, `subset` is true and the missing hours are reported, never filled in.
 */
export function energyBalance(args) {
  const strict = energyBalanceStrict(args);
  if (!args.subset || strict.status !== "withheld" || !strict.rescuable) return strict;
  return subsetBalance(args, strict);
}

/** Hour -> energy for the hours a statistic really recorded (a whole-hour row or all twelve 5-minute rows). */
const recordedHourCache = new WeakMap();

function recordedHours(buckets) {
  const cacheable = Array.isArray(buckets) && Object.isFrozen(buckets);
  if (cacheable && recordedHourCache.has(buckets)) return recordedHourCache.get(buckets);
  const map = new Map();
  for (const b of buckets || []) {
    const h = Math.floor(b.start / HOUR_MS) * HOUR_MS;
    const step = 5 * 60e3;
    const entry = map.get(h) || { whole: null, fine: new Map() };
    if ((entry.whole && b.start === h && b.end === h + HOUR_MS) || entry.fine.has(b.start)) entry.duplicate = true;
    if (b.start === h && b.end === h + HOUR_MS) entry.whole = b;
    else if (b.start % step === 0 && b.end === b.start + step) entry.fine.set(b.start, b);
    map.set(h, entry);
  }
  const present = new Map();
  const observed = new Set();
  const checked = new Set();
  let first = Infinity;
  for (const [h, e] of map) {
    const parts = e.whole ? [e.whole] : e.fine.size === 12 ? [...e.fine.values()] : [];
    if (!parts.length || e.duplicate) continue;
    observed.add(h);
    if (parts.every((b) => b.checked)) checked.add(h);
    first = Math.min(first, h);
    if (parts.every((b) => !b.unallocated)) present.set(h, parts.reduce((sum, b) => sum + b.kwh, 0));
  }
  const result = { present, observed, checked, first };
  if (cacheable) recordedHourCache.set(buckets, result);
  return result;
}

/** An hour is trustworthy when it was recorded AND so was the hour before it (or it is the very first hour ever). */
const usableHour = (rec, h, estimated = false) => rec.present.has(h) && (estimated || rec.checked.has(h) || h === rec.first || rec.observed.has(h - HOUR_MS));

function subsetBalance({ sources, devices, from, to, now, unusableDevices = 0, timeZone = DEFAULT_TIMEZONE }, strict) {
  const end = Math.min(to, Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS);
  const base = { from, end, notes: [], subset: true };
  const keys = ["solar", "import", "export"];
  const labels = { solar: "solar generation", import: "grid import", export: "grid export" };
  const rec = {};
  for (const key of keys) rec[key] = recordedHours(sources[key].buckets);
  const expected = hoursBetween(from, end);
  const shared = expected.filter((h) => keys.every((k) => usableHour(rec[k], h)));
  const sharedSet = new Set(shared);
  // where the missing hours are and which source lacked them (nothing is filled in)
  const excluded = [];
  for (const h of expected) {
    if (sharedSet.has(h)) continue;
    const lacking = keys.filter((k) => !usableHour(rec[k], h)).map((k) => labels[k]);
    const last = excluded[excluded.length - 1];
    if (last && last.end === h) {
      last.end = h + HOUR_MS;
      last.hours += 1;
      for (const l of lacking) if (!last.sources.includes(l)) last.sources.push(l);
    } else excluded.push({ start: h, end: h + HOUR_MS, hours: 1, sources: lacking });
  }
  const coverageInfo = { expectedHours: expected.length, validHours: shared.length, excluded };
  if (!shared.length) {
    return { ...base, status: "withheld", reason: strict.reason, ...coverageInfo, gaps: strict.gaps };
  }
  const sum = (key) => shared.reduce((total, h) => total + rec[key].present.get(h), 0);
  const dev = { M: null, incomplete: false, estimated: false, withData: 0, total: (devices || []).length };
  for (const d of devices || []) {
    const drec = recordedHours(d.buckets);
    let total = 0;
    let have = 0;
    for (const h of shared) {
      if (usableHour(drec, h, d.estimated)) {
        total += drec.present.get(h);
        have += 1;
      }
    }
    if (!have) {
      dev.incomplete = true;
      continue;
    }
    if (have < shared.length) dev.incomplete = true;
    if (d.estimated) dev.estimated = true;
    dev.withData += 1;
    dev.M = (dev.M === null ? 0 : dev.M) + total;
  }
  const result = deriveBalance({ ...base, ...coverageInfo, usedHours: shared }, { G: sum("solar"), I: sum("import"), E: sum("export") }, dev, unusableDevices);
  if (result.status !== "ok") return result;
  const lost = expected.length - shared.length;
  if (lost > 0) {
    result.notes.unshift(`Covers ${shared.length} of ${expected.length} completed hours. Exclusions reflect missing statistics or counter changes across gaps.`);
  } else result.subset = false;
  return result;
}

/** G, I, E and the monitored-device sums -> every derived figure. Shared by the strict and the subset path. */
function deriveBalance(base, { G, I, E }, dev, unusableDevices) {
  const tol = BALANCE_TOLERANCE_KWH;
  const withheld = (reason) => ({ ...base, status: "withheld", reason });
  if (E > G + tol) {
    return withheld(`grid export (${E.toFixed(2)} kWh) exceeds solar generation (${G.toFixed(2)} kWh) by more than the counter resolution`);
  }
  let S = G - E;
  if (S < 0) {
    base.notes.push(`Export exceeded generation by ${(-S).toFixed(2)} kWh, within counter resolution: solar used is shown as 0.`);
    S = 0;
  }
  const H = S + I;
  const incomplete = dev.incomplete || unusableDevices > 0;
  const M = dev.M;
  const result = {
    ...base,
    status: "ok",
    G,
    I,
    E,
    S,
    H,
    M,
    U: null,
    uStatus: "none",
    deviceIncomplete: incomplete,
    estimated: dev.estimated,
    devicesWithData: dev.withData,
    devicesTotal: dev.total + unusableDevices,
    selfPct: G >= 1 ? (S / G) * 100 : null,
    indepPct: H >= 0.5 ? (S / H) * 100 : null,
    monPct: null,
  };
  if (M !== null) {
    const U = H - M;
    const allowance = Math.max(tol, 0.05 * H);
    if (U < -allowance) {
      result.uStatus = "withheld";
      result.uReason = `monitored device energy (${M.toFixed(2)} kWh) exceeds household consumption (${H.toFixed(2)} kWh) by more than measurement error: unmeasured consumption is withheld (check for devices on the same circuit or a wrong source)`;
    } else {
      if (U < 0) result.notes.push(`Monitored devices exceed household consumption by ${(-U).toFixed(2)} kWh, within measurement error: unmeasured is shown as 0.`);
      result.U = Math.max(U, 0);
      result.uStatus = incomplete && !dev.estimated ? "upper_bound" : "confirmed";
      if (H >= 0.5 && M <= H) result.monPct = (M / H) * 100;
    }
  }
  return result;
}

function energyBalanceStrict({ sources, devices, from, to, now, battery, unusableDevices = 0, timeZone = DEFAULT_TIMEZONE }) {
  // the newest hour is only trusted once Home Assistant has had time to compile its hourly row
  const end = Math.min(to, Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS);
  const base = { from, end, notes: [] };
  const withheld = (reason, extra = {}) => ({ ...base, status: "withheld", reason, ...extra });
  if (battery !== false) {
    return withheld("a battery is not confirmed absent, so household energy cannot be derived from generation, import and export");
  }
  if (!hoursBetween(from, end).length) return { ...base, status: "pending", reason: "no complete hour in this period yet" };
  const labels = { solar: "solar generation", import: "grid import", export: "grid export" };
  const values = {};
  let start = from;
  const lateSources = [];
  for (const key of ["solar", "import", "export"]) {
    const src = (sources || {})[key];
    if (!src || !src.buckets) return withheld(`${labels[key]}: ${(src && src.reason) || "not configured"}`);
    if (!sumKwh(src.buckets, from, end)) return withheld(`${labels[key]} has no statistics in this period`, { rescuable: true });
    const cov = coverage(src.buckets, from, end, end);
    if (cov.firstPresent === null) return withheld(`${labels[key]} has no complete hour of statistics in this period`, { rescuable: true });
    if (cov.leading > 0 && src.buckets.some((b) => b.start < from)) {
      // the hours before the first row are a GAP (the statistic existed earlier), not a late start: the first row after
      // a gap also holds the energy the counter gained during it, so the strict balance cannot use it
      return {
        ...withheld(`${labels[key]} statistics are incomplete (${cov.leading} h without data)`, { rescuable: true }),
        gaps: { source: labels[key], runs: missingRuns(src.buckets, from, end, end) },
      };
    }
    if (cov.leading > 0) {
      lateSources.push(labels[key]);
      start = Math.max(start, cov.firstPresent); // statistics begin part-way through: use the window every source covers
    }
  }
  for (const key of ["solar", "import", "export"]) {
    const src = sources[key];
    const rec = recordedHours(src.buckets);
    const hours = hoursBetween(start, end);
    const missing = hours.filter((h) => !usableHour(rec, h));
    if (!hours.length || missing.length) {
      return {
        ...withheld(`${labels[key]} statistics are incomplete (${missing.length} h without attributable data)`, { rescuable: true }),
        gaps: { source: labels[key], runs: missingRuns(src.buckets, start, end, end) },
      };
    }
    values[key] = hours.reduce((total, h) => total + rec.present.get(h), 0);
  }
  base.requestedFrom = from;
  base.from = start;
  base.partial = start > from;
  if (base.partial) {
    const when = new Date(start).toLocaleString("en-AU", { timeZone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    base.notes.push(`The ${lateSources.join(" and ")} statistics start part-way through the period, so this balance covers ${when} onwards.`);
  }
  const dev = { M: null, incomplete: false, estimated: false, withData: 0, total: (devices || []).length };
  for (const d of devices || []) {
    const rec = recordedHours(d.buckets);
    const hours = hoursBetween(start, end);
    const usable = hours.filter((h) => usableHour(rec, h, d.estimated));
    if (!usable.length) {
      dev.incomplete = true;
      continue;
    }
    if (usable.length < hours.length) dev.incomplete = true;
    if (d.estimated) dev.estimated = true;
    dev.withData += 1;
    dev.M = usable.reduce((total, h) => total + rec.present.get(h), dev.M ?? 0);
  }
  return deriveBalance(base, { G: values.solar, I: values.import, E: values.export }, dev, unusableDevices);
}

/** The devices' own live daily and monthly counters and live power, summed (a cross-check, never a source). */
export function nativeTotals(devices, hass) {
  const live = (n) => {
    const state = n && (hass.states || {})[n.entityId];
    const value = state && isFresh(state) ? parseNum(state.state) : NaN;
    return Number.isFinite(value) && value >= 0 ? value * n.factor : null;
  };
  const sum = (kind) => {
    let total = 0;
    let count = 0;
    for (const d of devices) {
      const v = live((d.native || {})[kind]);
      if (v !== null) {
        total += v;
        count += 1;
      }
    }
    return count ? { kwh: total, count } : null;
  };
  let power = 0;
  let powerCount = 0;
  for (const d of devices) {
    if (d.powerKw !== null && d.powerKw !== undefined) {
      power += d.powerKw;
      powerCount += 1;
    }
  }
  const day = sum("day");
  const month = sum("month");
  return { dailyKwh: day && day.kwh, dailyCount: day ? day.count : 0, monthlyKwh: month && month.kwh, monthlyCount: month ? month.count : 0, powerKw: powerCount ? power : null };
}

/** Totals of the cross-check pairs only (the same devices and the same window on both sides). */
export function crossTotals(rows) {
  let counter = 0;
  let stats = 0;
  let count = 0;
  let differing = 0;
  for (const row of rows) {
    if (!row.check) continue;
    counter += row.check.counter;
    stats += row.check.stats;
    count += 1;
    if (row.check.differs) differing += 1;
  }
  return count ? { counter, stats, count, differing } : null;
}

/** Compare a device's statistics-derived energy with the device's own counter for the same period. */
export function crossCheck(statsKwh, native, hass, powerKw) {
  const state = native && (hass.states || {})[native.entityId];
  const value = state ? parseNum(state.state) : NaN;
  if (!Number.isFinite(value) || value < 0 || statsKwh === null || statsKwh === undefined) return null;
  const counter = value * native.factor;
  // allowance: rounding, 5 %, or about a quarter of an hour at the device's present power (reporting latency)
  const allowance = Math.max(0.05, 0.05 * counter, (powerKw || 0) * 0.25);
  return { counter, stats: statsKwh, differs: Math.abs(counter - statsKwh) > allowance };
}

export const fmtKwh = (v) => (v === null || v === undefined ? "—" : `${v.toFixed(v < 1 ? 3 : 2)} kWh`);
export const fmtMoney = (v, assumed = false) => (v === null || v === undefined ? "—" : `${assumed ? "≈" : ""}$${v.toFixed(2)}`);

export function sortRows(rows, key, direction) {
  const value = (r) => (key === "name" ? r.name.toLowerCase() : r.data ? r.data[key] : null);
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null && y === null) return 0;
    if (x === null) return 1; // no data always last
    if (y === null) return -1;
    const order = x < y ? -1 : x > y ? 1 : 0;
    return direction === "asc" ? order : -order;
  });
}

/**
 * The compact device list: one model row per discovered device. Missing is never zero: a value that could not be
 * measured is `null` and shown as an em dash. `lifetimeKwh` is the energy RECORDED since the device joined Home
 * Assistant (long-term statistics from `lifetimeFrom`), not the device's own lifetime counter.
 */
export function buildListRows({ devices, daily, monthly, weekRows, past, buckets, lifetime, lifetimeLoaded = false, now, states }) {
  const endHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const find = (rows, id) => (rows || []).find((r) => r.deviceId === id) || null;
  return devices.map((d) => {
    const own = buckets.get(d.deviceId) || [];
    const today = find(daily, d.deviceId);
    const month = find(monthly, d.deviceId);
    let life = lifetime.get(d.deviceId) || null;
    if (!life && !d.estimated && lifetimeLoaded) {
      const first = own.find((b) => !b.unallocated);
      const total = first && sumKwh(own, first.start, now);
      if (total) life = { kwh: total.kwh, from: first.start };
    }
    // A contradictory aggregate is withheld while preserving its recorded start date.
    if (life && month?.data && life.kwh + 0.01 < month.data.kwh) life = { ...life, kwh: null };
    const hourData = recordedHours(own).present;
    const hours = [];
    for (let k = 24; k >= 1; k -= 1) {
      const from = endHour - k * HOUR_MS;
      hours.push({ from, kwh: hourData.get(from) ?? null });
    }
    const electrical = (d.electrical || [])
      .map((e) => {
        const state = states[e.entityId];
        const value = state ? parseNum(state.state) : NaN;
        return Number.isFinite(value) ? { kind: e.kind, value, unit: e.unit } : null;
      })
      .filter(Boolean);
    return {
      deviceId: d.deviceId,
      name: d.name,
      estimated: d.estimated,
      powerKw: d.powerKw === undefined ? null : d.powerKw,
      today: today && today.data ? today.data : null,
      todayFrom: today ? today.partialFrom : null,
      month: month && month.data ? month.data : null,
      monthFrom: month ? month.partialFrom : null,
      lifetimeKwh: life ? life.kwh : null,
      lifetimeFrom: life ? life.from : null,
      hours,
      days: (weekRows || []).map((w) => {
        const r = find(w.rows, d.deviceId);
        return { label: w.label, kwh: r && r.data ? r.data.kwh : null, partial: Boolean(r && (r.partialFrom || r.missingHours)) };
      }),
      months: (past || []).map((m) => {
        const r = find(m.rows, d.deviceId);
        return { label: m.label, kwh: r && r.data ? r.data.kwh : null, cost: r && r.data ? r.data.cost : null, partial: Boolean(r && (r.partialFrom || r.missingHours)) };
      }),
      electrical,
    };
  });
}

/** Sort list rows by name, current power, today, month or since-monitoring-began energy. No data is always last. */
export function sortList(rows, key, direction) {
  const pick = {
    name: (r) => r.name.toLowerCase(),
    power: (r) => r.powerKw,
    today: (r) => (r.today ? r.today.kwh : null),
    month: (r) => (r.month ? r.month.kwh : null),
    selected: (r) => (r.selected ? r.selected.kwh : null),
    lifetime: (r) => r.lifetimeKwh,
  }[key] || ((r) => r.name.toLowerCase());
  return [...rows].sort((a, b) => {
    const x = pick(a);
    const y = pick(b);
    if (x === null && y === null) return a.name.localeCompare(b.name);
    if (x === null) return 1;
    if (y === null) return -1;
    const order = x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name);
    return direction === "asc" ? order : -order;
  });
}

/** A compact 24-hour bar chart: hour labels every 6 hours, a faint tick (never a zero bar) for an hour with no data. */
export function hoursSvg(hours, timeZone) {
  const W = 640;
  const H = 104;
  const padB = 20;
  const top = 16;
  const known = hours.filter((h) => h.kwh !== null).map((h) => h.kwh);
  const max = Math.max(0.001, ...known);
  const slot = W / hours.length;
  const hourOf = (ms) => Number(new Date(ms).toLocaleTimeString("en-AU", { timeZone, hour: "numeric", hour12: false })) % 24;
  let svg = `<svg class="bars" viewBox="0 0 ${W} ${H}" role="img" aria-label="Energy used in each of the last 24 hours">`;
  hours.forEach((h, i) => {
    const x = i * slot + slot * 0.15;
    const w = slot * 0.7;
    const label = `${String(hourOf(h.from)).padStart(2, "0")}:00`;
    if (h.kwh === null) {
      svg += `<rect x="${x.toFixed(1)}" y="${H - padB - 2}" width="${w.toFixed(1)}" height="2" rx="1" fill="var(--divider-color,#666)"><title>${label}: no data</title></rect>`;
    } else {
      const bar = Math.max(1, (h.kwh / max) * (H - padB - top));
      svg += `<rect x="${x.toFixed(1)}" y="${(H - padB - bar).toFixed(1)}" width="${w.toFixed(1)}" height="${bar.toFixed(1)}" rx="2" fill="var(--primary-color,#03a9f4)"${h.kwh === 0 ? ' opacity=".4"' : ""}><title>${label}: ${fmtKwh(h.kwh)}</title></rect>`;
    }
    if (hourOf(h.from) % 6 === 0) svg += `<text x="${(i * slot + slot / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="12">${String(hourOf(h.from)).padStart(2, "0")}</text>`;
  });
  svg += `<text x="4" y="11" font-size="12">${known.length ? `peak ${fmtKwh(max)}/h` : "no data in the last 24 hours"}</text></svg>`;
  return svg;
}

export function fmtPowerKw(kw) {
  if (kw === null || kw === undefined || !Number.isFinite(kw)) return "—";
  return kw < 1 ? `${Math.round(kw * 1000)} W` : `${kw.toFixed(2)} kW`;
}

const ELECTRICAL_LABELS = { voltage: "Voltage", current: "Current", frequency: "Frequency", power_factor: "Power factor" };

function listHtml(rows, sort, tz, narrow, openIds, selected = null) {
  const arrow = (key) => (sort.key === key ? (sort.direction === "asc" ? " ▲" : " ▼") : "");
  const sinceLabel = (ms) => new Date(ms).toLocaleDateString("en-AU", { timeZone: tz, day: "numeric", month: "short", year: "numeric" });
  const button = (key, text) => `<button data-table="list" data-sort="${key}" aria-label="Sort by ${text}">${text}${arrow(key)}</button>`;
  const extra = selected && !selected.same;
  const head = `<div class="dl-head${extra ? " sel" : ""}" role="row"><span>${button("name", "Device")}</span><span>${button("power", "Now")}</span>${extra ? `<span class="c-sel">${button("selected", selected.label)}</span>` : ""}<span>${button("today", "Today")}</span><span>${button("month", selected && selected.key === "month" ? selected.label : "This month")}</span><span class="c-life">${button("lifetime", narrow ? "Total" : "Since monitoring began")}</span></div>`;
  const kwh = (v) => (v === null || v === undefined ? "—" : fmtKwh(v));
  const body = sortList(rows, sort.key, sort.direction)
    .map((r) => {
      const open = openIds.has(r.deviceId) ? " open" : "";
      const flags = (r.estimated ? ' <span class="est" title="No energy counter: estimated from measured power">est.</span>' : "") + (r.todayFrom ? ' <span class="part" title="Today starts later than midnight for this device">partial</span>' : "");
      const detail = [];
      if (r.raw) detail.push(`<p class="note">All recorded intervals including partial hours · Today ${kwh(r.raw.today?.kwh)} · Month ${kwh(r.raw.month?.kwh)}. Costs and individual charts use these intervals.</p>`);
      detail.push(
        `<div class="dl-facts"><div><span>Cost today</span><b>${r.today ? fmtMoney(r.today.cost, r.today.assumed) : "—"}</b></div><div><span>Cost this month</span><b>${r.month ? fmtMoney(r.month.cost, r.month.assumed) : "—"}</b></div><div><span>Monitoring began</span><b>${r.lifetimeFrom ? escapeHtml(sinceLabel(r.lifetimeFrom)) : "unknown"}</b></div>${r.electrical.map((e) => `<div><span>${ELECTRICAL_LABELS[e.kind] || e.kind}</span><b>${escapeHtml(String(Math.round(e.value * 100) / 100))} ${escapeHtml(e.unit)}</b></div>`).join("")}</div>`
      );
      detail.push('<div class="dl-charts"><figure><h3>Last 24 hours (kWh per hour)</h3>' + hoursSvg(r.hours, tz) + '</figure>');
      detail.push("<figure><h3>Last 7 days (kWh)</h3>" + barsSvg(r.days, "kwh", "kWh", narrow) + "</figure>");
      if (r.months.some((m) => m.kwh !== null)) {
        detail.push("<figure><h3>Previous months</h3>" + barsSvg(r.months, "kwh", "kWh", narrow) + "</figure>");
      }
      detail.push("</div>");
      const notes = [];
      if (r.estimated) notes.push("Energy is estimated from measured power (this device has no energy counter).");
      if (r.todayFrom) notes.push(`Statistics for today start at ${escapeHtml(r.todayFrom)}; earlier hours are not recorded, not zero.`);
      if (r.monthFrom) notes.push(`Statistics for this month start at ${escapeHtml(r.monthFrom)}; the month total covers the recorded part only.`);
      if (r.lifetimeKwh !== null) notes.push("Since monitoring began is the energy recorded by Home Assistant, not the device's own lifetime counter. Costs are tariff-valued estimates, not grid spending.");
      if (notes.length) detail.push(`<p class="note">${notes.join(" ")}</p>`);
      return `<details class="dl-row" data-id="${escapeHtml(r.deviceId)}"${open}><summary${extra ? " class=\"sel\"" : ""}><span class="n">${escapeHtml(r.name)}${flags}</span><span>${fmtPowerKw(r.powerKw)}</span>${extra ? `<span class="c-sel"><b>${kwh(r.selected && r.selected.kwh)}</b></span>` : ""}<span>${kwh(r.today && r.today.kwh)}</span><span>${kwh(r.month && r.month.kwh)}</span><span class="c-life">${kwh(r.lifetimeKwh)}</span></summary><div class="dl-body">${detail.join("")}</div></details>`;
    })
    .join("");
  return `<div class="dl" role="table">${head}${body}${otherRow(selected, extra)}</div>`;
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function monthLabel(ms, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  return `${MONTH_NAMES[p.month - 1]} ${p.year}`;
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const DE_CSS = `
  table.cost{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
  table.cost th,table.cost td{padding:7px 4px;text-align:right;border-top:1px solid var(--divider-color,#3a3a3a);white-space:nowrap}
  table.cost thead th{border-top:0;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--secondary-text-color);white-space:normal}
  table.cost th[scope=row]{text-align:left;font-weight:500;font-size:14px;color:var(--primary-text-color)}
  table.cost small{display:block;font-size:12px;font-weight:400;color:var(--secondary-text-color)}
  table.cost small.part{display:inline-block}
  .tariff{border-top:1px solid var(--divider-color,#3a3a3a);margin-top:12px;padding-top:4px}
  .tprices{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px}
  .tprice{all:unset;box-sizing:border-box;display:flex;flex-direction:column;min-height:48px;padding:6px 10px;border-radius:10px;background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 7%,transparent);font-size:12px;color:var(--secondary-text-color)}
  .tprice b{font-size:16px;color:var(--primary-text-color);font-variant-numeric:tabular-nums}
  button.tprice,.tbtn,.tremove{cursor:pointer}
  .tbtns{display:flex;flex-wrap:wrap;gap:8px}
  .tbtn{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;padding:0 16px;border-radius:12px;display:inline-flex;align-items:center;font-size:14px;font-weight:600;background:color-mix(in srgb,var(--primary-color,#03a9f4) 22%,transparent);color:var(--primary-text-color)}
  .tremove{all:unset;cursor:pointer;min-height:44px;padding:0 8px;color:var(--error-color,#e53935);font-size:13px}
  button.tprice:focus-visible,.tbtn:focus-visible,.tremove:focus-visible{outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
  table.cost.thist td,table.cost.thist th{font-size:13px}
  .scroll:has(> table.cost){container-type:inline-size}
  @container (max-width:520px){
    table.cost,table.cost tbody{display:block}
    table.cost thead{display:none}
    table.cost tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));column-gap:6px;padding:8px 0;border-top:1px solid var(--divider-color,#3a3a3a)}
    table.cost th,table.cost td{border-top:0;padding:3px 0;text-align:left;white-space:normal}
    table.cost th[scope=row],table.cost td.none{grid-column:1/-1}
    table.cost td[data-label]::before{content:attr(data-label);display:block;font-size:11.5px;color:var(--secondary-text-color)}
  }
  table.cost tr.sel th[scope=row]{color:var(--primary-color)}
  table.cost td.none{text-align:left;color:var(--secondary-text-color);font-size:13px;white-space:normal}
  table.cost .money{font-size:15.5px;font-weight:600;color:var(--primary-text-color)}
  .money.neg{color:var(--error-color,#e53935)}.money.pos{color:var(--success-color,#43a047)}
  table.cost td[data-state=partial] .money{font-weight:500;color:var(--secondary-text-color)}table.cost td[data-state=partial] small,table.cost td[data-state=severe] small,table.cost td[data-state=none] small{color:var(--warning-color,#fb8c00)}
  table.cost td.saved .money{font-weight:500;color:var(--secondary-text-color)}
  table.cost .money.neg{color:var(--error-color,#e53935)}table.cost .money.pos{color:var(--success-color,#43a047)}
  .toggle{display:flex;gap:6px}
  .toggle button{all:unset;cursor:pointer;font-size:14px;padding:5px 14px;border:1px solid var(--divider-color,#555);border-radius:999px;color:var(--primary-text-color)}
  .toggle button.on{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:var(--primary-color)}
  .toggle button:focus-visible,th button:focus-visible{outline:2px solid var(--primary-color)}
  .scroll{overflow-x:auto}
  table{border-collapse:collapse;width:100%;font-size:15.5px}
  th{padding:10px 12px;text-align:right;font-size:12.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--secondary-text-color);white-space:nowrap}
  td{padding:11px 12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--primary-text-color)}
  th:first-child,td:first-child{text-align:left;white-space:normal;padding-left:2px}
  th button{all:unset;cursor:pointer;font:inherit;letter-spacing:inherit;text-transform:inherit;color:inherit}
  tbody tr{border-top:1px solid var(--divider-color,#444)}
  tr.total td{font-weight:700;border-top:2px solid var(--divider-color,#555);background:color-mix(in srgb,var(--primary-text-color) 5%,transparent)}
  .none{color:var(--secondary-text-color);font-size:14px}
  .est,.part{display:inline-block;font-size:12px;font-weight:500;color:var(--secondary-text-color);border:1px solid var(--divider-color,#666);border-radius:999px;padding:1px 8px;margin-left:6px;white-space:nowrap}
  .kpis3{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:10px}
  .kbox{display:flex;flex-direction:column;padding:14px 16px;border-radius:16px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent)}
  .kbox .lab{font-size:12.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;line-height:1.25;color:var(--secondary-text-color)}
  .kbox .val{font-size:clamp(26px,7.2cqw,42px);font-weight:500;line-height:1.1;margin-top:4px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--primary-text-color)}
  .kbox .unit{font-size:.4em;color:var(--secondary-text-color);margin-left:.2em}
  .kbox .sub{font-size:14.5px;color:var(--secondary-text-color);margin-top:2px}
  .sankey{display:block;width:100%;max-width:900px;margin:0 auto}
  .sankey text{fill:var(--primary-text-color)}
  .sankey .halo{paint-order:stroke;stroke:var(--card-background-color,#1c1c1c);stroke-width:3px;stroke-linejoin:round}
  .heroes.mini{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
  .heroes.mini .val{font-size:clamp(24px,6.6cqw,36px)}
  .heroes.mini .lab,.heroes.mini .cap{font-size:13px;line-height:1.25}
  .legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:14px;color:var(--secondary-text-color)}
  .legend i{display:inline-block;width:11px;height:11px;border-radius:3px;margin-right:6px;vertical-align:-1px}
  .bars{display:block;width:100%;max-width:640px;margin:0 auto}
  .bars.wide{max-width:none}
  .bars text{fill:var(--secondary-text-color)}.bars .v{fill:var(--primary-text-color)}
  details summary{cursor:pointer;font-size:14px;color:var(--secondary-text-color)}
  details p{margin:8px 0 0}
  h3{margin:6px 0 -4px;font-size:15px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--secondary-text-color)}
  .dl{display:flex;flex-direction:column}
  .dl-head,.dl-row>summary{display:grid;grid-template-columns:minmax(0,1.7fr) repeat(4,minmax(0,1fr));gap:8px;align-items:center;text-align:right}
  .dl-head{align-items:end;padding:6px 12px;font-size:12.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--secondary-text-color)}
  .dl-head span:first-child,.dl-row>summary .n{text-align:left}
  .dl-head button{all:unset;cursor:pointer;font:inherit;letter-spacing:inherit;text-transform:inherit;color:inherit;padding:8px 0;min-height:24px}
  .dl-head button:focus-visible,.dl-row>summary:focus-visible{outline:2px solid var(--primary-color)}
  .dl-row{border-top:1px solid var(--divider-color,#444)}
  .dl-row>summary{list-style:none;cursor:pointer;min-height:52px;padding:6px 12px;font-size:16px;font-variant-numeric:tabular-nums;color:var(--primary-text-color)}
  .dl-row>summary::-webkit-details-marker{display:none}
  .dl-row>summary .n{font-weight:500;white-space:normal;overflow-wrap:anywhere}
  .dl-row>summary .n::before{content:"▸";display:inline-block;width:1.1em;color:var(--secondary-text-color)}
  .dl-row[open]>summary .n::before{content:"▾"}
  .dl-row[open]{background:color-mix(in srgb,var(--primary-text-color) 4%,transparent)}
  .dl-body{padding:4px 14px 14px}
  .dl-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:12px}
  .dl-charts figure{margin:0;min-width:0}
  .dl-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px 14px;margin:6px 0 4px}
  .dl-facts span{display:block;font-size:12.5px;color:var(--secondary-text-color)}
  .dl-facts b{font-size:16px;font-weight:500}
  .dl-head.sel,.dl-row>summary.sel{grid-template-columns:minmax(0,1.6fr) repeat(5,minmax(0,1fr))}
  .dl-row>summary .c-sel b{font-weight:600;color:var(--tw-devices,#a37ee8)}
  .dl-head .c-sel button{color:var(--tw-devices,#a37ee8)}
  @container (max-width:520px){
    .dl-head,.dl-row>summary{grid-template-columns:minmax(0,1.5fr) repeat(3,minmax(0,1fr))}
    .dl-head span:nth-child(5),.dl-row>summary span:nth-child(5),.dl-head .c-life,.dl-row>summary .c-life{display:none}
    .dl-head.sel,.dl-row>summary.sel{grid-template-columns:minmax(0,1.5fr) repeat(3,minmax(0,1fr))}
    .dl-head.sel span:nth-child(4),.dl-row>summary.sel span:nth-child(4){display:none}
    .dl-head.sel span:nth-child(5),.dl-row>summary.sel span:nth-child(5){display:block}
  }
  .periods{display:flex;flex-wrap:wrap;gap:6px}
  .periods button{all:unset;cursor:pointer;box-sizing:border-box;min-height:38px;padding:0 15px;border-radius:999px;font-size:14px;display:inline-flex;align-items:center;border:1px solid var(--divider-color,#555);color:var(--primary-text-color)}
  .periods button.on{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:var(--primary-color)}
  .periods button:focus-visible{outline:2px solid var(--primary-color);outline-offset:1px}
  .range{display:flex;flex-wrap:wrap;gap:10px;font-size:14px;color:var(--secondary-text-color)}
  .range input{font:inherit;min-height:36px;padding:0 8px;border-radius:8px;border:1px solid var(--divider-color,#555);background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color);color-scheme:dark light}
  .kts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
  @container (max-width:560px){.kts{grid-template-columns:repeat(2,minmax(0,1fr))}}
  .kt{min-width:0;display:flex;flex-direction:column;padding:9px 11px;border-radius:12px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);border-left:3px solid var(--kc)}
  .kl{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;line-height:1.25;min-height:2.5em;color:var(--secondary-text-color)}
  .kv2{font-size:clamp(16px,4.2cqw,26px);font-weight:500;line-height:1.15;margin-top:4px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--primary-text-color)}
  .kv2 .unit{font-size:.52em;color:var(--secondary-text-color);margin-left:.18em}
  .kc{font-size:12.5px;color:var(--secondary-text-color);line-height:1.3;margin-top:3px}.kc:empty{display:none}
  .rks{display:flex;flex-direction:column;gap:7px}
  .rk{display:grid;grid-template-columns:minmax(84px,1.2fr) minmax(50px,2.4fr) auto;gap:10px;align-items:center;font-size:14px}
  .rn{overflow-wrap:anywhere}
  .residual .rb i{background:#e6a941}
  .residual .n,.residual .rn{color:var(--warning-color,#efad41)}
  .residual small{display:block;color:var(--secondary-text-color)}
  .dl-row>summary span,.dl-head button{overflow-wrap:anywhere;min-width:0}
  .rb{height:10px;border-radius:5px;background:color-mix(in srgb,var(--primary-text-color) 8%,transparent);overflow:hidden}
  .rb i{display:block;height:100%;border-radius:5px;background:var(--tw-devices,#a37ee8)}
  .rv{text-align:right;font-variant-numeric:tabular-nums;color:var(--primary-text-color);white-space:nowrap}
  .split{display:flex;height:12px;border-radius:6px;overflow:hidden;background:color-mix(in srgb,var(--primary-text-color) 8%,transparent)}
  .split .m{background:var(--tw-devices,#a37ee8)}.split .u{background:var(--tw-unmeasured,#8b95a1)}
  .kv{display:flex;justify-content:space-between;align-items:baseline;gap:14px;padding:7px 0;border-top:1px solid var(--divider-color,#3a3a3a);font-size:14.5px}
  .kv:first-of-type{border-top:0}.kv .k{color:var(--secondary-text-color)}.kv .k small{font-size:12.5px}.kv .v{font-weight:500;text-align:right;font-variant-numeric:tabular-nums;color:var(--primary-text-color)}
  .kv .v.t-warn{color:var(--tw-warn)}.kv .v.t-idle{color:var(--secondary-text-color)}
  .pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
  @container (max-width:560px){.pair{grid-template-columns:minmax(0,1fr)}}
  .gl{margin:6px 0 4px;padding-left:18px;font-size:13.5px;color:var(--secondary-text-color)}
  .bars text.now{fill:var(--primary-text-color);font-weight:600}
  @container (max-width:520px){
    .c-off,.c-peak{display:none}
    table{font-size:14.5px}
    td,th{padding-left:8px;padding-right:8px}
  }
`;

const STYLE = UI_CSS + DE_CSS;

function tableHtml(id, rows, total, sort, partialNote) {
  const arrow = (key) => (sort.key === key ? (sort.direction === "asc" ? " ▲" : " ▼") : "");
  const head = [
    ["name", "Device", ""],
    ["kwh", "kWh", ""],
    ["offCost", "Off-peak $", "c-off"],
    ["peakCost", "Peak $", "c-peak"],
    ["cost", "Total $", ""],
  ]
    .map(([key, text, klass]) => `<th class="${klass}"><button data-table="${id}" data-sort="${key}">${text}${arrow(key)}</button></th>`)
    .join("");
  const body = sortRows(rows, sort.key, sort.direction)
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.name)}${r.estimated ? ' <span class="est" title="Estimated from measured power">est.</span>' : ""}${r.partialFrom ? ` <span class="part" title="Statistics for this period start later than the period">from ${escapeHtml(r.partialFrom)}</span>` : ""}${r.missingHours ? ` <span class="part" title="Hours inside this period with no recorded statistics (not counted as zero)">${r.missingHours} h missing</span>` : ""}${r.check && r.check.differs ? ` <span class="part" title="Statistics say ${r.check.stats.toFixed(3)} kWh but the device's own counter says ${r.check.counter.toFixed(3)} kWh">≠ device counter</span>` : ""}</td>` +
        (r.data
          ? `<td>${fmtKwh(r.data.kwh)}</td><td class="c-off">${fmtMoney(r.data.offCost, r.data.assumed)}</td><td class="c-peak">${fmtMoney(r.data.peakCost, r.data.assumed)}</td><td>${fmtMoney(r.data.cost, r.data.assumed)}</td>`
          : '<td colspan="4" class="none">no statistics (not zero)</td>') +
        "</tr>"
    )
    .join("");
  const foot = total
    ? `<tr class="total"><td>Total (${total.devices} device${total.devices === 1 ? "" : "s"}${total.missing ? `, ${total.missing} without data` : ""})${total.incomplete ? ' <span class="part" title="At least one device has missing or late-starting statistics in this period">incomplete</span>' : ""}</td><td>${fmtKwh(total.kwh)}</td><td class="c-off">${fmtMoney(total.offCost, total.assumed)}</td><td class="c-peak">${fmtMoney(total.peakCost, total.assumed)}</td><td>${fmtMoney(total.cost, total.assumed)}</td></tr>`
    : '<tr class="total"><td colspan="5" class="none">No data yet</td></tr>';
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>${partialNote ? `<p class="note">${partialNote}</p>` : ""}`;
}

/** Bar chart (dependency-free). `narrow` uses a taller, smaller canvas so the text stays readable on a phone. */
function barsSvg(items, key, unit, narrow = false, short = false) {
  if (!items.length) return "";
  const W = narrow ? 340 : 560;
  const H = short ? 150 : narrow ? 210 : 220;
  const base = H - 30;
  const room = base - 34;
  const max = Math.max(...items.map((i) => i[key] || 0), 1e-9);
  const slot = W / items.length;
  const bw = Math.min(64, slot * 0.64);
  const bars = items
    .map((item, index) => {
      const value = item[key];
      const h = value ? Math.max(3, (value / max) * room) : 0;
      const x = index * slot + (slot - bw) / 2;
      const label = value === null || value === undefined ? "—" : unit === "$" ? fmtMoney(value, item.assumed) : value.toFixed(value < 10 ? 1 : 0);
      return (
        `<g><rect x="${x.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="var(--primary-color,#03a9f4)" opacity="${item.partial ? 0.5 : 0.95}"/>` +
        `<text class="v" x="${(x + bw / 2).toFixed(1)}" y="${(base - h - 8).toFixed(1)}" text-anchor="middle" font-size="${narrow ? 13 : 14}" font-weight="600">${escapeHtml(label)}</text>` +
        `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="${narrow ? 13 : 14}">${escapeHtml(item.label)}</text></g>`
      );
    })
    .join("");
  return `<svg class="bars" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart">${bars}</svg>`;
}

/**
 * A dependency-free Sankey-style diagram of one balance: Solar -> Household / Export, Grid import -> Household,
 * Household -> Monitored devices / Unmeasured. Widths are proportional to kWh. Only drawn for a valid balance.
 * `compact` (phones) drops the in-diagram labels, which would be unreadable, and adds a legend instead.
 */
export function sankeySvg(b, { compact = false, width = null } = {}) {
  if (!b || b.status !== "ok") return "";
  const W = compact ? (width ? Math.min(width, 520) : 360) : width ? Math.max(480, Math.min(width, 900)) : 760;
  const Ht = compact ? 195 : 245;
  const nodeW = compact ? 12 : 14;
  const gap = 14;
  const pad = 10;
  const roomy = W >= 700;
  const left = compact ? 12 : roomy ? 150 : 118;
  const right = compact ? 12 : roomy ? 214 : 176;
  const x0 = left;
  const x2 = W - right - nodeW;
  const x1 = (x0 + x2) / 2;
  const total = b.G + b.I;
  if (!(total > 0)) return "";
  const k = (Ht - 2 * pad - 2 * gap) / total;
  const itemised = b.M <= b.H && (b.uStatus === "confirmed" || b.uStatus === "upper_bound");
  const plottedExport = Math.min(b.E, b.G);
  const kwh = (v) => `${v.toFixed(v < 10 ? 2 : 1)} kWh`;
  const colors = { solar: PALETTE.solar, grid: PALETTE.import, export: PALETTE.export, house: PALETTE.house, devices: PALETTE.devices, other: PALETTE.unmeasured };
  const nodes = {};
  const place = (id, x, y, value, color, label, anchor) => {
    nodes[id] = { id, x, y, h: Math.max(value * k, 2), value, color, label, anchor, out: 0, inn: 0 };
  };
  const y0 = pad;
  place("solar", x0, y0, b.G, colors.solar, `Solar ${kwh(b.G)}`, "end");
  place("import", x0, y0 + b.G * k + gap, b.I, colors.grid, `Import ${kwh(b.I)}`, "end");
  place("house", x1, y0 + plottedExport * k, b.H, colors.house, `Household ${kwh(b.H)}`, "mid");
  place("export", x2, y0, plottedExport, colors.export, `Export ${kwh(b.E)}`, "start");
  if (itemised) {
    const top = y0 + plottedExport * k + gap;
    const mark = b.estimated ? "≈ " : b.deviceIncomplete ? "≥ " : "";
    place("devices", x2, top, b.M, colors.devices, `Devices ${mark}${kwh(b.M)}`, "start");
    place("other", x2, top + b.M * k + gap, b.U, colors.other, `Unmeasured ${b.uStatus === "upper_bound" ? "≤ " : ""}${kwh(b.U)}`, "start");
  }
  const links = [["solar", "export", plottedExport, colors.solar], ["solar", "house", b.S, colors.solar], ["import", "house", b.I, colors.grid]];
  if (itemised) links.push(["house", "devices", b.M, colors.house], ["house", "other", b.U, colors.house]);
  let paths = "";
  for (const [from, to, value, color] of links) {
    if (!(value > 0)) continue;
    const a = nodes[from];
    const z = nodes[to];
    const thick = Math.max(Math.min(value * k, a.h - a.out, z.h - z.inn), 0.5);
    const ya = a.y + a.out;
    const yz = z.y + z.inn;
    a.out += thick;
    z.inn += thick;
    const xa = a.x + nodeW;
    const xm = (xa + z.x) / 2;
    paths += `<path d="M${xa} ${ya} C${xm} ${ya} ${xm} ${yz} ${z.x} ${yz} L${z.x} ${yz + thick} C${xm} ${yz + thick} ${xm} ${ya + thick} ${xa} ${ya + thick} Z" fill="${color}" opacity="0.38"/>`;
  }
  const fs = compact ? 12 : roomy ? 16 : 14.5;
  let drawn = "";
  for (const node of Object.values(nodes)) {
    if (!(node.value > 0)) continue;
    const fill = node.id === "other" && b.uStatus === "upper_bound" ? 0.55 : 1;
    drawn += `<rect x="${node.x}" y="${node.y}" width="${nodeW}" height="${node.h}" rx="3" fill="${node.color}" opacity="${fill}"/>`;
    if (compact) continue;
    if (node.id === "house") {
      const ty = node.y + node.h / 2;
      drawn += `<text x="${node.x + nodeW + 7}" y="${ty - 3}" font-size="${fs}" font-weight="600" class="halo">Household</text><text x="${node.x + nodeW + 7}" y="${ty + 15}" font-size="${fs}" class="halo">${escapeHtml(kwh(node.value))}</text>`;
      continue;
    }
    const tx = node.anchor === "end" ? node.x - 8 : node.x + nodeW + 8;
    const ty = node.y + Math.min(node.h / 2, 16) + 5;
    drawn += `<text x="${tx}" y="${ty}" text-anchor="${node.anchor === "end" ? "end" : "start"}" font-size="${fs}" class="halo">${escapeHtml(node.label)}</text>`;
  }
  const summary = `Energy balance: solar ${kwh(b.G)}, grid import ${kwh(b.I)}, grid export ${kwh(b.E)}, household ${kwh(b.H)}`;
  const legend = compact
    ? `<div class="legend">${[["Solar", colors.solar], ["Import", colors.grid], ["Export", colors.export], ["Household", colors.house], ...(itemised ? [["Devices", colors.devices], ["Unmeasured", colors.other]] : [])]
        .map(([name, color]) => `<span><i style="background:${color}"></i>${name}</span>`)
        .join("")}</div>`
    : "";
  return `<svg class="sankey" viewBox="0 0 ${W} ${Ht}" role="img" aria-label="${escapeHtml(summary)}">${paths}${drawn}</svg>${legend}`;
}

const pctText = (v, prefix = "") => (v === null || v === undefined ? "—" : `${prefix}${v.toFixed(0)}%`);

function balanceCell(b, row) {
  if (b.status !== "ok") return `<td class="none" title="${escapeHtml(b.reason || "")}">${b.status === "pending" ? "collecting" : "withheld"}</td>`;
  const lower = b.estimated ? "≈ " : b.deviceIncomplete ? "≥ " : "";
  switch (row) {
    case "G":
      return `<td>${fmtKwh(b.G)}</td>`;
    case "I":
      return `<td>${fmtKwh(b.I)}</td>`;
    case "E":
      return `<td>${fmtKwh(b.E)}</td>`;
    case "S":
      return `<td>${fmtKwh(b.S)}</td>`;
    case "H":
      return `<td>${fmtKwh(b.H)}</td>`;
    case "M":
      return b.M === null ? '<td class="none">no device data</td>' : `<td>${lower}${fmtKwh(b.M)}</td>`;
    case "U":
      if (b.uStatus === "withheld") return `<td class="none" title="${escapeHtml(b.uReason)}">withheld</td>`;
      if (b.U === null) return '<td class="none">—</td>';
      return `<td>${b.uStatus === "upper_bound" ? "≤ " : b.estimated ? "≈ " : ""}${fmtKwh(b.U)}</td>`;
    case "self":
      return `<td${b.selfPct === null ? ' class="none" title="needs at least 1 kWh generated"' : ""}>${pctText(b.selfPct)}</td>`;
    case "indep":
      return `<td${b.indepPct === null ? ' class="none" title="needs at least 0.5 kWh of household consumption"' : ""}>${pctText(b.indepPct)}</td>`;
    default:
      return b.uStatus === "withheld" ? `<td class="none" title="${escapeHtml(b.uReason)}">withheld</td>` : `<td>${pctText(b.monPct, lower)}</td>`;
  }
}

/** The three large numbers above the diagram, for the period being shown. */
function balanceHeroes(b, mini = false) {
  if (!b || b.status !== "ok") return "";
  const num = (v, digits = 1) => (v === null || v === undefined ? "—" : v.toFixed(digits));
  const lower = b.estimated ? "≈ " : b.deviceIncomplete ? "≥ " : "";
  const unmeasured =
    b.uStatus === "withheld" || b.U === null
      ? { value: null, caption: b.uStatus === "withheld" ? "withheld, see below" : "no device data" }
      : { value: `${b.uStatus === "upper_bound" ? "≤ " : b.estimated ? "≈ " : ""}${num(b.U)}`, caption: b.monPct === null ? "" : `${lower}${b.monPct.toFixed(0)}% of the household is monitored` };
  return (
    `<div class="heroes multi${mini ? " mini" : ""}">` +
    `<div class="hero t-info"><div class="lab">Household used</div><div class="val">${num(b.H)}<span class="unit">kWh</span></div><div class="cap">${b.indepPct === null ? "" : `${b.indepPct.toFixed(0)}% of it from solar`}</div></div>` +
    `<div class="hero t-ok"><div class="lab">Solar used directly</div><div class="val">${num(b.S)}<span class="unit">kWh</span></div><div class="cap">${b.selfPct === null ? "" : `${b.selfPct.toFixed(0)}% of generation`}</div></div>` +
    `<div class="hero t-idle"><div class="lab">Unmeasured</div><div class="val">${unmeasured.value === null ? "—" : unmeasured.value}<span class="unit">${unmeasured.value === null ? "" : "kWh"}</span></div><div class="cap">${escapeHtml(unmeasured.caption)}</div></div>` +
    "</div>"
  );
}

/** The balance without the table: three large numbers and the diagram (for the Energy page). */
function balanceMiniHtml(s, view) {
  const head = (toggle = "") => `<div class="head">${iconHtml("mdi:scale-balance")}<div class="title">Whole-house balance</div>${toggle}</div>`;
  if (s.balanceReason) return head() + `<p class="note">Not available: ${escapeHtml(s.balanceReason)}.</p>`;
  const shown = view === "month" ? s.balance.month : s.balance.day;
  const toggle = `<div class="toggle" role="group" aria-label="Balance period"><button data-balance="day" class="${view === "month" ? "" : "on"}">Today</button><button data-balance="month" class="${view === "month" ? "on" : ""}">${escapeHtml(monthLabel(s.generatedAt || Date.now(), s.tz).split(" ")[0])}</button></div>`;
  let html = head(toggle) + balanceHeroes(shown, true);
  const drawing = sankeySvg(shown, { compact: true });
  if (drawing) html += drawing;
  else if (shown.status === "ok") html += '<p class="note">No energy flowed in this period.</p>';
  else html += `<p class="note"><b>${escapeHtml(shown.status === "pending" ? "Collecting: " : "Balance withheld: ")}</b>${escapeHtml(shown.reason)}.</p>`;
  const ended = shown.end > shown.from ? new Date(shown.end).toLocaleTimeString("en-AU", { timeZone: s.tz, hour: "numeric", minute: "2-digit" }) : null;
  html += `<p class="note">Over the same complete hours${ended ? ` (to ${escapeHtml(ended)})` : ""}. Every figure, the table and the cross-check are on the Device energy page.</p>`;
  return html;
}

function balanceHtml(s, view, compact) {
  if (s.balanceReason) return `<div class="head">${iconHtml("mdi:scale-balance")}<div class="title">Whole-house energy balance</div></div><p class="note">Not available: ${escapeHtml(s.balanceReason)}.</p>`;
  const day = s.balance.day;
  const month = s.balance.month;
  const shown = view === "month" ? month : day;
  const endText = (b) => new Date(b.end).toLocaleTimeString("en-AU", { timeZone: s.tz, hour: "numeric", minute: "2-digit" });
  const fromText = (b) => new Date(b.from).toLocaleString("en-AU", { timeZone: s.tz, day: "numeric", month: "short" });
  let html = `<div class="head">${iconHtml("mdi:scale-balance")}<div class="title">Whole-house energy balance</div>`;
  html += `<div class="toggle" role="group" aria-label="Balance period"><button data-balance="day" class="${view === "month" ? "" : "on"}">Today</button><button data-balance="month" class="${view === "month" ? "on" : ""}">${escapeHtml(monthLabel(s.generatedAt || Date.now(), s.tz))}</button></div></div>`;
  html += balanceHeroes(shown);
  const drawing = sankeySvg(shown, { compact });
  if (drawing) html += drawing;
  else if (shown.status === "ok") html += '<p class="note">No energy flowed in this period, so there is nothing to draw.</p>';
  else html += `<p class="note"><b>${escapeHtml(shown.status === "pending" ? "Collecting: " : "Balance withheld: ")}</b>${escapeHtml(shown.reason)}.</p>`;
  const rows = [
    ["G", "Solar generation"],
    ["I", "Grid import"],
    ["E", "Grid export"],
    ["S", "Solar used directly"],
    ["H", "Household consumption"],
    ["M", "Monitored devices"],
    ["U", "Unmeasured consumption"],
    ["self", "Solar self-consumption"],
    ["indep", "Solar independence"],
    ["mon", "Monitored share of household"],
  ];
  html += '<div class="scroll"><table><thead><tr><th>Energy balance</th><th>Today</th><th>Month</th></tr></thead><tbody>';
  for (const [key, text] of rows) html += `<tr><td>${text}</td>${balanceCell(day, key)}${balanceCell(month, key)}</tr>`;
  html += "</tbody></table></div>";
  const ended = day.end > day.from ? endText(day) : null;
  html += `<p class="note">Battery-free balance from the inverter's generation, import and export statistics and the monitored devices, over the same complete hours${ended ? ` (to ${escapeHtml(ended)})` : ""}. Energy only: device costs elsewhere are tariff-valued estimates, not grid spending, and no solar is attributed to individual devices.</p>`;
  for (const [name, b] of [["Today", day], ["Month", month]]) {
    if (b.status === "withheld") html += `<p class="note"><b>${name}:</b> withheld, ${escapeHtml(b.reason)}.</p>`;
    if (b.status === "withheld" && b.gaps && b.gaps.runs.length) {
      const g = describeGaps(b.gaps.runs, s.tz);
      html += `<details class="gaps"><summary>${name}: the ${g.total} hour${g.total === 1 ? "" : "s"} with no ${escapeHtml(b.gaps.source)} statistics</summary><ul>${g.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` +
        `<p class="note">${g.overnight ? "Every missing hour is overnight, which is typical of an inverter that switches off when there is no sun: while the source is unavailable the recorder writes no row for that hour. " : "Some missing hours fall in daylight, so this is more than an overnight shutdown (a Home Assistant restart, a network drop or a replaced sensor). "}` +
        "Nothing is estimated and no zero is invented. Home Assistant adds the energy a cumulative counter gained across a gap to the first hour after it, so a long period's total normally stays right, but which hours it belongs to is not known; the card therefore withholds the balance instead of assuming the gap was empty.</p></details>";
    }
    else if (b.status === "pending") html += `<p class="note"><b>${name}:</b> collecting, ${escapeHtml(b.reason)}.</p>`;
    else {
      if (b.partial) html += `<p class="note"><b>${name}:</b> covers ${escapeHtml(fromText(b))} onwards: some statistics start later than the period.</p>`;
      for (const note of b.notes) html += `<p class="note"><b>${name}:</b> ${escapeHtml(note)}</p>`;
      if (b.uStatus === "withheld") html += `<p class="note"><b>${name}:</b> ${escapeHtml(b.uReason)}.</p>`;
      if (b.deviceIncomplete) html += `<p class="note"><b>${name}:</b> ${b.devicesWithData} of ${b.devicesTotal} devices have complete statistics, so monitored energy is a lower bound (≥) and unmeasured consumption an upper bound (≤), not a confirmed figure.</p>`;
      if (b.estimated) html += `<p class="note"><b>${name}:</b> includes energy estimated from power (≈).</p>`;
    }
  }
  const cross = s.crossCheck || {};
  const parts = [];
  if (cross.day) parts.push(`today the daily counters of ${cross.day.count} device${cross.day.count === 1 ? "" : "s"} total ${fmtKwh(cross.day.counter)} (statistics: ${fmtKwh(cross.day.stats)})`);
  if (cross.month) parts.push(`this month the monthly counters of ${cross.month.count} device${cross.month.count === 1 ? "" : "s"} total ${fmtKwh(cross.month.counter)} (statistics: ${fmtKwh(cross.month.stats)})`);
  if (parts.length) html += `<p class="note">Cross-check: ${parts.join("; ")}. The counters are a check only and are never added to the statistics.</p>`;
  html += '<p class="note">Monitored devices here use complete hours only, so they can be slightly below the Devices list below, which includes the hour in progress.</p>';
  return html;
}

/* ------------------------------------------------------------------------------------------------
 * Periods. Every period boundary is a LOCAL midnight (Australia/Hobart, daylight saving included: a day can be 23 or
 * 25 hours). The statistics are hourly, so energy is only ever summed over whole hours.
 * ---------------------------------------------------------------------------------------------- */
export const ENERGY_PERIODS = ["last24", "today", "yesterday", "week", "month", "lastmonth", "custom"];
export const DEVICE_PERIODS = ["today", "yesterday", "week", "month", "lastmonth", "custom"];

const isoDay = /^\d{4}-\d{2}-\d{2}$/;

/** {from, to, label, live} for a period key, or null for an invalid custom range. `live` = the period reaches into now. */
export function periodBounds(key, now, tz = DEFAULT_TIMEZONE, custom = null) {
  const dayStart = startOfLocalDay(now, tz);
  const dayEnd = shiftDay(now, 1, tz);
  const monthStart = startOfLocalMonth(now, tz);
  switch (key) {
    case "last24": {
      const end = Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS;
      return { from: end - 24 * HOUR_MS, to: end, label: "Last 24 h", live: false };
    }
    case "today":
      return { from: dayStart, to: dayEnd, label: "Today", live: true };
    case "yesterday":
      return { from: shiftDay(now, -1, tz), to: dayStart, label: "Yesterday", live: false };
    case "week":
      return { from: shiftDay(now, -6, tz), to: dayEnd, label: "7 days", live: true };
    case "thisweek": // calendar weeks start on Monday
      return { from: shiftDay(now, -zonedParts(now, tz).weekday, tz), to: dayEnd, label: "This week", live: true };
    case "lastweek": {
      const monday = -zonedParts(now, tz).weekday;
      return { from: shiftDay(now, monday - 7, tz), to: shiftDay(now, monday, tz), label: "Last week", live: false };
    }
    case "month":
      return { from: monthStart, to: shiftMonth(now, 1, tz), label: monthLabel(now, tz).split(" ")[0], live: true };
    case "lastmonth":
      return { from: shiftMonth(now, -1, tz), to: monthStart, label: "Last month", live: false };
    case "year": {
      const { year } = zonedParts(now, tz);
      return { from: localMidnight(year, 1, 1, tz), to: localMidnight(year + 1, 1, 1, tz), label: "This year", live: true };
    }
    case "custom": {
      if (!custom || !isoDay.test(String(custom.from)) || !isoDay.test(String(custom.to))) return null;
      const [fy, fm, fd] = custom.from.split("-").map(Number);
      const [ty, tm, td] = custom.to.split("-").map(Number);
      const from = localMidnight(fy, fm, fd, tz);
      const lastDay = localMidnight(ty, tm, td, tz);
      if (localDateKey(from, tz) !== custom.from || localDateKey(lastDay, tz) !== custom.to || !(lastDay >= from)) return null;
      const to = Math.min(shiftDay(lastDay, 1, tz), dayEnd);
      if (to <= from || to - from > 367 * 24 * HOUR_MS) return null;
      const short = (ms) => new Date(ms).toLocaleDateString("en-AU", { timeZone: tz, day: "numeric", month: "short" });
      return { from, to, label: `${short(from)} – ${short(to - 1)}`, live: to > now };
    }
    default:
      return null;
  }
}

const hoursBetween = (from, to) => {
  const list = [];
  for (let h = Math.ceil(from / HOUR_MS) * HOUR_MS; h + HOUR_MS <= to; h += HOUR_MS) list.push(h);
  return list;
};

/**
 * The prices to value energy with. `rates` / `export_rates` are the dated price lists from the dashboard mapping.
 * `live_rates` names the controller's own tariff settings: they are used only while every `requires` state matches
 * (tariff verified, expected mode, clock and peak times), and they count as confirmed from TODAY only, so earlier days
 * are marked as assumed (≈) unless the mapping lists dated prices. A missing price is never replaced or zeroed.
 */
export function resolveRates(states, config, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const list = (value) => (Array.isArray(value) && value.length ? value : null);
  const dated = list(config.rates);
  const datedExport = list(config.export_rates);
  const live = config.live_rates;
  if (!live) {
    return {
      rates: dated,
      exportRates: datedExport,
      reason: dated ? null : "no import price is configured",
      exportReason: datedExport ? null : "no feed-in price is configured",
      notes: [],
    };
  }
  const price = (id) => {
    const state = id ? states[id] : null;
    const value = state && String(state.state).trim() !== "" ? Number(state.state) : NaN;
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  let problem = null;
  for (const [id, wanted] of Object.entries(live.requires || {})) {
    const state = states[id];
    if (!state || String(state.state) !== String(wanted)) {
      problem = `the controller's tariff does not match what this dashboard expects (${id} is ${state ? state.state : "missing"}, expected ${wanted})`;
      break;
    }
  }
  const offpeak = price(live.offpeak);
  const peak = price(live.peak);
  const feedIn = price(live.feed_in);
  const importProblem = problem || (offpeak === null || peak === null ? "the controller's import prices are unavailable" : null);
  const exportProblem = problem || (feedIn === null ? "the controller's feed-in price is unavailable" : null);
  const today = localDateKey(now, timeZone);
  const fromToday = (off, on) => [{ effective_from: today, offpeak: off, peak: on }];
  // A new price on the controller applies from today (marked ≈) until the change is recorded with its real start
  // date; earlier days keep the recorded prices. A controller that does not yet match the record never undoes it.
  const against = (list, off, on, unusable) => {
    if (!list || unusable) return { rates: list, change: null };
    const entry = ratesAt(now, list, timeZone);
    const matches = (price) => Math.abs(price.offpeak - off) <= 1e-9 && Math.abs(price.peak - on) <= 1e-9;
    if (matches(entry)) return { rates: list, change: null };
    // recorded today or later, or the controller still holds another recorded price (not yet updated): keep it
    if (String(entry.effective_from || "") >= today || list.some(matches)) return { rates: list, change: "kept" };
    return { rates: [...list, { effective_from: today, offpeak: off, peak: on, unconfirmed: true }], change: "applied" };
  };
  const imp = against(dated, offpeak, peak, importProblem);
  const exp = against(datedExport, feedIn, feedIn, exportProblem);
  const rates = imp.rates || (importProblem ? null : fromToday(offpeak, peak));
  const exportRates = exp.rates || (exportProblem ? null : fromToday(feedIn, feedIn));
  const notes = [];
  let shortNote = "";
  if (imp.change === "applied" || exp.change === "applied") {
    notes.push("The controller's price has changed. Today uses the controller's price (≈); earlier days keep the recorded tariff until you record the change with its start date.");
    shortNote = "Controller price changed: record it on the Energy page.";
  } else if (imp.change || exp.change) {
    notes.push("The controller's price differs from the recorded tariff; the recorded tariff is used. Check the controller's prices.");
    shortNote = "Controller price differs from the recorded tariff.";
  }
  if (problem && (dated || datedExport)) {
    notes.push(`${problem[0].toUpperCase()}${problem.slice(1)}. Costs use the recorded tariff and this dashboard's schedule.`);
    shortNote = shortNote || "Controller tariff settings differ from this dashboard.";
  }
  return { rates, exportRates, reason: rates ? null : importProblem, exportReason: exportRates ? null : exportProblem, notes, shortNote };
}

/**
 * Variable energy money for [from, to) from the grid import and export statistics, including the hour in progress.
 * `net` = export credit − import cost (negative = money spent). A side without statistics or without a price is null.
 * `missingHours` counts the completed hours that one of the meters did not record, of `expectedHours`; the figures then
 * cover the recorded hours only. The hour in progress is counted as far as it is recorded and is never missing.
 */
export function periodCost({ importBuckets, exportBuckets, from, to, now = Date.now(), tariff, rates, exportRates, timeZone = DEFAULT_TIMEZONE }) {
  const due = hoursBetween(from, Math.min(to, Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS));
  const gaps = new Set();
  const side = (buckets, prices) => {
    if (!buckets) return { kwh: null, value: null, assumed: false, missing: 0 };
    const total = accumulate(buckets, { from, to: Math.min(to, now), tariff, rates: prices || [], timeZone });
    const { present } = recordedHours(buckets);
    const missing = due.filter((h) => !present.has(h));
    for (const h of missing) gaps.add(h);
    return {
      kwh: total ? total.kwh : null,
      value: total && prices && prices.length ? total.cost : null,
      assumed: Boolean(total && prices && total.assumed),
      missing: missing.length,
    };
  };
  const imp = side(importBuckets, rates);
  const exp = side(exportBuckets, exportRates);
  return {
    importKwh: imp.kwh,
    importCost: imp.value,
    importAssumed: imp.assumed,
    exportKwh: exp.kwh,
    exportCredit: exp.value,
    exportAssumed: exp.assumed,
    net: imp.value !== null && exp.value !== null ? exp.value - imp.value : null,
    assumed: imp.assumed || exp.assumed,
    importMissing: imp.missing,
    exportMissing: exp.missing,
    missingHours: gaps.size,
    expectedHours: due.length,
  };
}

/**
 * Daily supply charges for every local day of [from, to) that has started (a window starting mid-day, such as the
 * last 24 hours, is charged pro rata). `schedule` = [{effective_from, per_day}].
 * null when none is configured (no bill estimate is shown; nothing is assumed).
 */
export function supplyCharge(schedule, from, to, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  if (!Array.isArray(schedule) || !schedule.length) return null;
  const prices = schedule.map((entry) => ({ effective_from: entry.effective_from, offpeak: entry.per_day, peak: entry.per_day }));
  const out = { total: 0, days: 0, assumed: false };
  const rolling = from !== startOfLocalDay(from, timeZone);
  for (let day = startOfLocalDay(from, timeZone); day < Math.min(to, now); day = shiftDay(day, 1, timeZone)) {
    const price = ratesAt(day, prices, timeZone);
    const next = shiftDay(day, 1, timeZone);
    const share = rolling ? Math.max(0, Math.min(to, now, next) - Math.max(from, day)) / (next - day) : 1;
    out.total += Number(price.peak) * share;
    out.days += share;
    if (price.assumed) out.assumed = true;
  }
  return out;
}

/**
 * One period as an electricity bill: import charges − export credit + daily supply charges. Costs are positive and a
 * negative total is a credit. Every bill figure on every page comes from here.
 *  - A supply charge is counted in full from the start of each day, once per calendar day.
 *  - Where recording began inside the period, supply is counted from that day too (`recordedFrom`), so a fixed charge is
 *    never set against days without energy figures. A gap after that is `missingHours`: its energy is left out and said.
 *    A caller that loaded only a few days cannot tell the two apart and passes `wholeHistory: false`: then it is a gap.
 *  - In the first minutes of a day there is no energy record yet: the bill is the supply charge alone (`supplyOnly`).
 *  - `state` says how far the figures can be trusted, see `billState`. With too little data there is no total: what is known
 *    stays in the parts and in `known`.
 *  - `avoided` is what solar used directly would have cost from the grid. It is a saving, never part of the bill.
 */
/** From this share of missing hours on, no total is shown. */
export const SEVERE_SHARE = 0.25;

/**
 * How complete a bill is:
 *  "starting"  just after midnight: no energy record yet, the supply charge alone
 *  "running"   every completed hour is there, the period goes on
 *  "complete"  every hour of a finished period is there
 *  "late"      nothing is missing since the records began, which was inside the period
 *  "partial"   some hours are missing
 *  "severe"    a quarter of the hours or more are missing
 *  "none"      no energy record at all
 */
function billState({ cost, waiting, recordedFrom, ended }) {
  if (waiting) return "starting";
  if (cost.importKwh === null && cost.exportKwh === null) return "none";
  if (cost.missingHours > 0) return cost.missingHours / cost.expectedHours >= SEVERE_SHARE ? "severe" : "partial";
  if (recordedFrom !== null) return "late";
  return ended ? "complete" : "running";
}

export function billFor({ importBuckets, exportBuckets, solarBuckets = null, from, to, now = Date.now(), tariff, rates, exportRates, supplySchedule, wholeHistory = true, timeZone = DEFAULT_TIMEZONE }) {
  const began = (buckets) => (buckets && buckets.length ? buckets.reduce((first, b) => (b.unallocated ? first : Math.min(first, b.start)), Infinity) : Infinity);
  const first = Math.max(began(importBuckets), began(exportBuckets));
  const late = Number.isFinite(first) && first > from && first < Math.min(to, now);
  const recordedFrom = wholeHistory && late && coverage(importBuckets, from, first, now).expected > 0 ? first : null;
  // both meters and the supply charge cover the same days
  const cost = periodCost({ importBuckets, exportBuckets, from: recordedFrom ?? from, to, now, tariff, rates, exportRates, timeZone });
  const supply = supplyCharge(supplySchedule, recordedFrom === null ? from : Math.max(from, startOfLocalDay(recordedFrom, timeZone)), to, now, timeZone);
  const waiting = Boolean(importBuckets && exportBuckets && rates && exportRates) && cost.importKwh === null && cost.exportKwh === null &&
    now >= from && coverage(importBuckets, from, to, now - COMPILE_LAG_MS).expected === 0;
  const energy = cost.net === null ? null : -cost.net;
  const state = billState({ cost, waiting, recordedFrom, ended: to <= now });
  const sum = supply === null ? null : energy !== null ? energy + supply.total : waiting ? supply.total : null;
  const total = state === "severe" ? null : sum;
  const parts = [cost.importCost, cost.exportCredit === null ? null : -cost.exportCredit, supply && supply.total].filter((part) => part !== null);
  return {
    ...cost,
    state,
    energy: state === "severe" ? null : energy,
    known: parts.length ? parts.reduce((all, part) => all + part, 0) : null,
    supply,
    total,
    totalAssumed: cost.assumed || Boolean(supply && supply.assumed),
    supplyOnly: waiting && total !== null,
    recordedFrom,
    avoided: solarBuckets && exportBuckets ? avoidedCost({ solarBuckets, exportBuckets, from: recordedFrom ?? from, to, now, tariff, rates, timeZone }) : null,
  };
}

/**
 * Solar used directly (generation − export), hour by hour, valued at the import price of that hour. An hour counts when both were
 * recorded in full, whether as one row or as twelve; the hour in progress counts as far as both have it. `missing` is the
 * number of completed hours left out.
 */
export function avoidedCost({ solarBuckets, exportBuckets, from, to, now = to, tariff, rates, timeZone = DEFAULT_TIMEZONE }) {
  if (!rates || !rates.length) return null;
  const [solar, exported] = [solarBuckets, exportBuckets].map((buckets) => recordedHours(buckets).present);
  const end = Math.min(to, now);
  // the counters step in 0.1 kWh, so a single hour may be slightly negative and is not cut off
  const direct = [];
  for (const [start, kwh] of solar) {
    if (start >= from && start + HOUR_MS <= end && exported.has(start)) direct.push({ start, end: start + HOUR_MS, kwh: kwh - exported.get(start) });
  }
  const whole = new Set(direct.map((b) => b.start));
  const running = Math.floor(end / HOUR_MS) * HOUR_MS;
  const out = new Map(exportBuckets.filter((b) => !b.unallocated).map((b) => [`${b.start}|${b.end}`, b.kwh]));
  for (const b of solarBuckets) {
    if (!b.unallocated && b.start >= Math.max(from, running) && b.end <= end && !whole.has(running) && out.has(`${b.start}|${b.end}`)) direct.push({ start: b.start, end: b.end, kwh: b.kwh - out.get(`${b.start}|${b.end}`) });
  }
  const total = accumulate(direct, { from, to: end, tariff, rates, timeZone });
  if (!total || total.cost === null) return null;
  const done = hoursBetween(from, Math.min(to, Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS));
  return { kwh: Math.max(0, total.kwh), value: Math.max(0, total.cost), assumed: total.assumed, missing: done.filter((h) => !whole.has(h)).length };
}

/** A bill amount: "$3.42" to pay, "−$0.45" in credit, "—" unknown. */
export function fmtBill(value, assumed = false) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const cents = Math.round(value * 100);
  return `${assumed ? "≈" : ""}${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/** Colour class of a bill amount: a credit is green; an ordinary charge is not an alarm. */
export const billClass = (value) => (Number.isFinite(value) && value !== null && Math.round(value * 100) < 0 ? "pos" : "");

/** Money with an explicit sign: "−$1.20" spent, "+$0.45" earned, "—" unknown. */
export function fmtSigned(value, assumed = false) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const cents = Math.round(value * 100);
  return `${assumed ? "≈" : ""}${cents < 0 ? "−" : cents > 0 ? "+" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/** Colour class for a signed amount: red spent, green earned, neutral for zero or unknown. */
export const moneyClass = (value) => (!Number.isFinite(value) || value === null || Math.round(value * 100) === 0 ? "" : value < 0 ? "neg" : "pos");

export const COST_PERIODS = [["today", "Today"], ["yesterday", "Yesterday"], ["thisweek", "This week"], ["lastweek", "Last week"], ["month", "This month"], ["lastmonth", "Last month"], ["year", "This year"]];

/** Match recorder buckets by UTC hour. Local dates decide the bounds (including 23/25-hour days).
 * Keep the independent running meter readings separate, even when a day has no matched hours. */
export function matchedUsage({ from, to, now, sources, devices, house, unsupported = 0 }) {
  const end = Math.min(to, Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS);
  const due = hoursBetween(from, end);
  const empty = (reason) => ({ H: null, M: null, U: null, pct: null, reason, values: new Map(), hours: 0, expected: due.length, end });
  if (!due.length) return empty("Collecting data");
  if (house?.battery_present !== false || unsupported || !devices.length) return empty("Incomplete data");
  const keys = ["solar", "import", "export"];
  const ids = [...keys.map((k) => house[k]), ...devices.map((d) => d.entityId)];
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length ||
      new Set(devices.map((d) => d.deviceId)).size !== devices.length) return empty("Check meter mappings");
  const records = [...keys.map((k) => recordedHours(sources[k]?.buckets)), ...devices.map((d) => recordedHours(d.buckets))];
  const shared = due.filter((h) => records.every((rec, i) =>
    usableHour(rec, h, devices[i - 3]?.estimated) && Number.isFinite(rec.present.get(h)) && rec.present.get(h) >= 0));
  if (!shared.length) return empty("Incomplete data");
  const [solar, imported, exported, ...measured] = records.map((rec) => shared.reduce((sum, h) => sum + rec.present.get(h), 0));
  if (exported - solar > BALANCE_TOLERANCE_KWH) return empty("Check export readings");
  const H = Math.max(0, solar - exported) + imported;
  const M = measured.reduce((a, b) => a + b, 0);
  const diff = H - M;
  // A fixed resolution allowance cannot grow into several kWh on long ranges.
  const invalid = diff < -BALANCE_TOLERANCE_KWH;
  return {
    H, M, U: invalid ? null : Math.max(0, diff), pct: H > 0 && M <= H ? 100 * M / H : null,
    reason: invalid ? `Meters exceed household by ${fmtKwh(-diff)}` : "",
    rounded: !invalid && (diff < 0 || exported > solar),
    values: new Map(devices.map((d, i) => [d.deviceId, measured[i]])),
    hours: shared.length, expected: due.length, end, partial: shared.length < due.length,
    estimated: devices.some((d) => d.estimated),
  };
}

function makePeriodFactory({ usage, now, tz, historyStart, rowsFor, sources, deviceBuckets, unsupported, house }) {
  const memo = new Map();
  return (key, custom) => {
    const id = key === "custom" ? `custom|${custom && custom.from}|${custom && custom.to}` : key;
    if (memo.has(id)) return memo.get(id);
    const bounds = periodBounds(key, now, tz, custom);
    let out = null;
    if (bounds && bounds.from >= historyStart) {
      const rows = rowsFor(bounds.from, bounds.to);
      const total = combine(rows);
      const balance = energyBalance({ sources, devices: deviceBuckets, from: bounds.from, to: bounds.to, now, battery: house ? house.battery_present : undefined, unusableDevices: unsupported, timeZone: tz, subset: true });
      out = { key, ...bounds, usage: usage(bounds.from, bounds.to), rows, total, balance, partial: Boolean((total && total.incomplete) || rows.some((r) => r.partialFrom || r.missingHours)) };
    }
    memo.set(id, out);
    return out;
  };
}

/** The hour in progress, kept OUT of the completed-hour balance: solar, import and export so far (null = no data). */
function runningHour({ buckets, houseDefs, now }) {
  const from = Math.floor(now / HOUR_MS) * HOUR_MS;
  const out = { from, now };
  for (const [k, key] of [["G", "solar"], ["I", "import"], ["E", "export"]]) {
    if (!houseDefs.includes(key)) {
      out[k] = null;
      continue;
    }
    const list = (buckets.get(`house:${key}`) || []).filter((b) => b.start >= from && b.end <= now && b.end - b.start < HOUR_MS);
    out[k] = list.length && list.every((b, i) => !b.unallocated && b.start === (i ? list[i - 1].end : from))
      ? list.reduce((sum, b) => sum + b.kwh, 0)
      : null;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Parts of the Energy and Device energy pages (all drawn by <thermowatt-device-energy-card part="...">, sharing one
 * statistics load). `periodHtml` is the chip row; the others read the selected period.
 * ---------------------------------------------------------------------------------------------- */
export const PERIOD_PARTS = ["periods", "energybalance", "energydaily", "energycost", "energyloads", "devicekpis", "ranking", "reconcile", "devicelist"];

const kwhShort = (v, digits) => (v === null || v === undefined ? "—" : `${v.toFixed(digits ?? (v < 10 ? 2 : 1))}`);
const pct = (v, mark = "") => (v === null || v === undefined ? "—" : `${mark}${v.toFixed(0)}%`);

function periodChips(s, keys, selected, custom, label) {
  const chips = keys
    .map((key) => {
      const b = key === "custom" ? { label: "Custom range" } : periodBounds(key, s.generatedAt, s.tz);
      return `<button data-period="${key}" class="${key === selected ? "on" : ""}" aria-pressed="${key === selected}">${escapeHtml(b ? b.label : key)}</button>`;
    })
    .join("");
  const range =
    selected === "custom"
      ? `<div class="range">${["from", "to"].map((side) => `<label>${side === "from" ? "From" : "To"} <input type="date" data-range="${side}" min="${localDateKey(s.historyStart, s.tz)}" max="${localDateKey(s.generatedAt, s.tz)}" value="${escapeHtml(custom?.[side] || "")}" /></label>`).join("")}<button type="button" class="tbtn" data-range-show>Show</button></div>`
      : "";
  return `<div class="periods" role="group" aria-label="${escapeHtml(label)}">${chips}</div>${range}`;
}

function coverageLine(s, p) {
  const b = p.balance;
  const fmt = (ms) => new Date(ms).toLocaleString("en-AU", { timeZone: s.tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  if (b.status === "pending") return `Collecting: ${escapeHtml(b.reason)}.`;
  if (b.status !== "ok") return `<b>Not available:</b> ${escapeHtml(b.reason)}.`;
  const from = b.from;
  const hours = b.subset || b.expectedHours ? `${b.validHours ?? "?"} of ${b.expectedHours ?? "?"} completed hours` : `${hoursBetween(from, b.end).length} completed hours`;
  return `<b>Same period for every figure:</b> ${escapeHtml(fmt(from))} to ${escapeHtml(fmt(b.end))} (${hours}). The hour in progress is not included.`;
}

/** Sankey + KPI tiles + coverage for the selected period, drawn at the card's real width. */
function energyBalancePart(s, p, width) {
  const b = p.balance;
  const compact = width < 520;
  let html = `<div class="head">${iconHtml("mdi:chart-sankey")}<div class="title">Household energy distribution</div><span class="chip t-idle">${escapeHtml(p.label)}</span></div>`;
  if (s.balanceReason) return `${html}<p class="note">Not available: ${escapeHtml(s.balanceReason)}.</p>`;
  if (b.status !== "ok") {
    html += `<p class="note">${coverageLine(s, p)}</p>`;
    if (b.status === "withheld" && b.gaps && b.gaps.runs && b.gaps.runs.length) {
      const g = describeGaps(b.gaps.runs, s.tz);
      html += `<details class="more"><summary>The ${g.total} hour${g.total === 1 ? "" : "s"} with no ${escapeHtml(b.gaps.source)} statistics</summary><ul class="gl">${g.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul><p class="note">Nothing is estimated and no zero is invented.</p></details>`;
    }
    return html;
  }
  const drawing = sankeySvg(b, { compact, width: Math.max(280, width - 32) });
  const lower = b.estimated ? "≈ " : b.deviceIncomplete ? "≥ " : "";
  const kwhValues = [b.G, b.H, b.I, b.E, b.S, b.M, b.U].filter((v) => v !== null && v !== undefined && Number.isFinite(v));
  const tileDigits = kwhValues.some((v) => v >= 100) ? 1 : 2;
  const kwhTile = (v) => kwhShort(v, tileDigits);
  const tile = (label, value, unit, cap, colour) => `<div class="kt" style="--kc:${colour}"><div class="kl">${label}</div><div class="kv2">${value}${unit ? `<span class="unit">${unit}</span>` : ""}</div><div class="kc">${cap || ""}</div></div>`;
  const unmeasuredNote = b.uStatus === "withheld" ? "withheld" : b.U === null ? "no device data" : `${b.uStatus === "upper_bound" ? "≤ " : b.estimated ? "≈ " : ""}${kwhTile(b.U)} kWh unmeasured`;
  html += drawing || '<p class="note">No energy flowed in this period.</p>';
  html += `<div class="kts">${tile("Solar generated", kwhTile(b.G), "kWh", "", PALETTE.solar)}${tile("Household used", kwhTile(b.H), "kWh", pct(b.indepPct) === "—" ? "" : `${pct(b.indepPct)} from solar`, PALETTE.house)}${tile("Grid import", kwhTile(b.I), "kWh", "", PALETTE.import)}${tile("Grid export", kwhTile(b.E), "kWh", "", PALETTE.export)}${tile("Solar used directly", kwhTile(b.S), "kWh", `${pct(b.selfPct)} of generation`, PALETTE.solar)}${tile("Solar independence", pct(b.indepPct), "", "of household use", PALETTE.solar)}${tile("Devices measured", b.M === null ? "—" : `${lower}${kwhTile(b.M)}`, b.M === null ? "" : "kWh", b.monPct === null ? escapeHtml(unmeasuredNote) : `${pct(b.monPct, lower)} of household`, PALETTE.devices)}${tile("Unmeasured", b.U === null || b.uStatus === "withheld" ? "—" : `${b.uStatus === "upper_bound" ? "≤ " : b.estimated ? "≈ " : ""}${kwhTile(b.U)}`, b.U === null || b.uStatus === "withheld" ? "" : "kWh", b.uStatus === "withheld" ? "withheld, see notes" : "not individually metered", PALETTE.unmeasured)}</div>`;
  html += `<p class="note">${coverageLine(s, p)}</p>`;
  for (const note of b.notes || []) if (!note.startsWith("Covers ")) html += `<p class="note">${escapeHtml(note)}</p>`;
  if (b.uStatus === "withheld") html += `<p class="note"><b>Unmeasured:</b> ${escapeHtml(b.uReason)}.</p>`;
  if (b.deviceIncomplete) html += `<p class="note">${b.devicesWithData} of ${b.devicesTotal} devices have usable statistics for at least one covered hour. Device coverage is partial. ${b.estimated ? "The device total and residual include power-based estimates." : "The measured total is a lower bound (≥) and the residual is an upper bound (≤)."}</p>`;
  if (b.excluded && b.excluded.length) {
    const g = describeGaps(b.excluded.map((r) => ({ start: r.start, end: r.end, hours: r.hours })), s.tz);
    html += `<details class="more"><summary>Excluded hours (${g.total})</summary><ul class="gl">${b.excluded.slice(0, 10).map((r) => `<li>${escapeHtml(new Date(r.start).toLocaleString("en-AU", { timeZone: s.tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))} to ${escapeHtml(new Date(r.end).toLocaleString("en-AU", { timeZone: s.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))} (${r.hours} h): ${escapeHtml(r.sources.join(", "))}</li>`).join("")}${b.excluded.length > 10 ? `<li>and ${b.excluded.length - 10} more</li>` : ""}</ul><p class="note">Each excluded hour has missing statistics or a counter change that could span a gap. Totals and percentages use the covered hours.</p></details>`;
  }
  const r = s.running;
  if (r && (r.G !== null || r.I !== null || r.E !== null) && p.live) {
    html += `<p class="note"><b>Hour in progress</b> (provisional, kept out of the diagram): solar ${r.G === null ? "—" : kwhShort(r.G, 2)} · import ${r.I === null ? "—" : kwhShort(r.I, 2)} · export ${r.E === null ? "—" : kwhShort(r.E, 2)} kWh so far.</p>`;
  }
  return html;
}

function dailyBarsSvg(days, width) {
  const W = Math.max(280, width);
  const H = 200;
  const base = H - 26;
  const room = base - 24;
  const slot = W / days.length;
  const groupW = Math.min(88, slot * 0.82);
  const defs = [["G", PALETTE.solar, "Solar"], ["H", PALETTE.house, "Household"], ["I", PALETTE.import, "Import"], ["E", PALETTE.export, "Export"]];
  const max = Math.max(1e-9, ...days.flatMap((d) => (d.balance.status === "ok" ? defs.map(([k]) => d.balance[k]) : [])));
  const bw = groupW / defs.length;
  let svg = `<svg class="bars wide" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Daily solar, household, import and export energy for the last seven days">`;
  days.forEach((d, i) => {
    const x0 = i * slot + (slot - groupW) / 2;
    const ok = d.balance.status === "ok";
    if (!ok) {
      svg += `<rect x="${(i * slot + slot * 0.18).toFixed(1)}" y="${base - 2}" width="${(slot * 0.64).toFixed(1)}" height="2" fill="var(--divider-color,#666)"><title>${escapeHtml(d.label)}: ${escapeHtml(d.balance.status === "pending" ? "collecting" : d.balance.reason)}</title></rect>`;
    } else {
      defs.forEach(([key, color, name], j) => {
        const v = d.balance[key];
        const h = Math.max(v > 0 ? 2 : 0, (v / max) * room);
        svg += `<rect x="${(x0 + j * bw).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${Math.max(2, bw - 1.5).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${color}" opacity="${d.balance.subset || d.today ? 0.55 : 0.95}"><title>${escapeHtml(d.label)} ${name}: ${v.toFixed(2)} kWh${d.balance.subset ? " (covered hours only)" : d.today ? " (completed hours so far)" : ""}</title></rect>`;
      });
    }
    svg += `<text x="${(i * slot + slot / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="12.5" class="${d.today ? "now" : ""}">${escapeHtml(d.label)}</text>`;
  });
  svg += `<text x="4" y="12" font-size="12">kWh · tallest bar ${max < 1e-6 ? "—" : max.toFixed(max < 10 ? 1 : 0)}</text></svg>`;
  return svg;
}

function energyDailyPart(s, width) {
  const legend = [["Solar", PALETTE.solar], ["Household", PALETTE.house], ["Import", PALETTE.import], ["Export", PALETTE.export]].map(([n, c]) => `<span><i style="background:${c}"></i>${n}</span>`).join("");
  const partial = s.daily7.some((d) => d.balance.status === "ok" && (d.balance.subset || d.today));
  const missing = s.daily7.filter((d) => d.balance.status === "withheld").length;
  return `<div class="head">${iconHtml("mdi:chart-bar")}<div class="title">Daily energy · last 7 days</div></div>${s.balanceReason ? `<p class="note">Not available: ${escapeHtml(s.balanceReason)}.</p>` : dailyBarsSvg(s.daily7, width - 32)}<div class="legend">${legend}</div>${partial ? '<p class="note">Faded bars cover only the completed hours that every source recorded (today, or a day with a gap).</p>' : ""}${missing ? `<p class="note">${missing} day${missing === 1 ? "" : "s"} could not be balanced and ${missing === 1 ? "is" : "are"} shown as a flat line, not zero.</p>` : ""}`;
}

function tariffPart(s, admin) {
  const t = s.prices.tariff;
  const price = (value) => (value === null || value === undefined ? "not set" : `$${Number(value).toFixed(6).replace(/0{1,3}$/, "")}`);
  const dateText = (date) => (date ? new Date(`${date}T12:00:00Z`).toLocaleDateString("en-AU", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }) : "not confirmed");
  const chip = (label, value, unit, entity) => {
    const body = `<span>${label}</span><b>${price(value)}</b><small>${unit}</small>`;
    return entity && admin ? `<button type="button" class="tprice" data-tariff="more" data-entity="${escapeHtml(entity)}" title="Set on the controller">${body}</button>` : `<span class="tprice">${body}</span>`;
  };
  const stored = new Set(t.records.map((r) => r.effective_from));
  const rows = t.history
    .map((h) => `<tr><th scope="row">${dateText(h.date)}</th><td data-label="Peak">${price(h.peak)}</td><td data-label="Off-peak">${price(h.offpeak)}</td><td data-label="Feed-in">${price(h.feed_in)}</td><td data-label="Supply">${price(h.supply)}</td><td>${admin && stored.has(h.date) ? `<button type="button" class="tremove" data-tariff="remove" data-date="${h.date}">Remove</button>` : ""}</td></tr>`)
    .join("");
  return (
    `<div class="tariff"><div class="head">${iconHtml("mdi:tag-text-outline")}<div class="title">Tariff</div></div>` +
    `<div class="tprices">${chip("Peak", t.peak, "/kWh", t.edit.peak)}${chip("Off-peak", t.offpeak, "/kWh", t.edit.offpeak)}${chip("Feed-in", t.feedIn, "/kWh", t.edit.feed_in)}${chip("Supply", t.supply, "/day")}</div>` +
    `<p class="note">${escapeHtml(t.schedule)}</p>` +
    (admin
      ? `<div class="tbtns">${t.canRecord ? '<button type="button" class="tbtn" data-tariff="record">Record a tariff change</button>' : ""}${t.edit.peak ? '<button type="button" class="tbtn" data-tariff="controller">Controller settings</button>' : ""}</div>`
      : '<p class="note">An administrator can change prices and record tariff changes.</p>') +
    (rows ? `<details><summary>Tariff history</summary><div class="scroll"><table class="cost thist"><thead><tr><th>From</th><th>Peak</th><th>Off-peak</th><th>Feed-in</th><th>Supply</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></details>` : "") +
    "</div>"
  );
}

export function energyCostPart(s, selected, admin = false, custom = null) {
  const bill = s.prices.supplyConfigured;
  const head = `<div class="head">${iconHtml("mdi:cash-multiple")}<div class="title">${bill ? "Estimated electricity bill" : "Energy cost"}</div><span class="chip t-idle">${bill ? "Energy and supply" : "Variable energy only"}</span></div>`;
  const periods = [...COST_PERIODS];
  if (selected === "last24") periods.push(["last24", "Last 24 h"]);
  if (selected === "week") periods.push(["week", "Last 7 days"]);
  if (selected === "custom") periods.push(["custom", periodBounds("custom", s.generatedAt, s.tz, custom)?.label || "Custom range"]);
  const usage = (kwh) => (kwh === null ? "no data" : `${kwhShort(kwh)} kWh`);
  const money = (label, value, assumed, sub, state = "") => `<td data-label="${label}"${state ? ` data-state="${state}"` : ""}><span class="money ${billClass(value)}">${fmtBill(value, assumed)}</span>${sub === undefined ? "" : `<small>${sub}</small>`}</td>`;
  const day = (ms) => new Date(ms).toLocaleDateString("en-AU", { timeZone: s.tz, day: "numeric", month: "short" });
  let anyAssumed = false;
  let anyPartial = false;
  let anyLate = false;
  const rows = periods
    .map(([key, label]) => {
      const c = s.costFor(key, custom);
      if (!c) return `<tr><th scope="row">${escapeHtml(label)}</th><td colspan="${bill ? 5 : 4}" class="none">${key === "custom" ? "Choose a start and an end date above" : "Outside the loaded history"}</td></tr>`;
      const bare = c.state === "none";
      anyAssumed = anyAssumed || c.totalAssumed;
      anyPartial = anyPartial || c.missingHours > 0;
      anyLate = anyLate || c.recordedFrom !== null;
      const marks = [
        c.recordedFrom === null ? "" : `<small class="part">from ${day(c.recordedFrom)}</small>`,
        bare ? '<small class="part">no energy records</small>' : c.missingHours > 0 ? `<small class="part">${missingText(c)}</small>` : "",
      ].join(" ");
      const known = c.known === null ? "" : ` Known: ${fmtBill(c.known, c.totalAssumed)}`;
      const main = bill ? c.total : c.energy;
      const says = bare
        ? `No total.${known}`
        : c.state === "severe"
          ? `Not enough data.${known}`
          : main === null
            ? undefined
            : { starting: "supply charge only", running: "so far", complete: "complete", late: `since ${c.recordedFrom === null ? "" : day(c.recordedFrom)}`, partial: "Partial estimate" }[c.state];
      return (
        `<tr data-cost="${key}" class="${key === selected ? "sel" : ""}"><th scope="row">${escapeHtml(label)}${marks}</th>` +
        money(bill ? "Est. bill" : "Net energy", main, bill ? c.totalAssumed : c.assumed, says, c.state) +
        money("Import", c.importCost, c.importAssumed, usage(c.importKwh)) +
        money("Export credit", c.exportCredit === null ? null : -c.exportCredit, c.exportAssumed, usage(c.exportKwh)) +
        (bill ? money("Supply", c.supply ? c.supply.total : null, Boolean(c.supply && c.supply.assumed), c.supply ? `${+c.supply.days.toFixed(1)} day${c.supply.days === 1 ? "" : "s"}` : undefined) : "") +
        `<td data-label="Solar saving" class="saved"><span class="money">${c.avoided ? fmtBill(c.avoided.value, c.avoided.assumed) : "—"}</span>${c.avoided ? `<small>${usage(c.avoided.kwh)}${c.avoided.missing ? ` · ${c.avoided.missing} h missing` : ""}</small>` : ""}</td>` +
        "</tr>"
      );
    })
    .join("");
  const notes = [];
  if (s.prices.reason) notes.push(`<b>Costs withheld:</b> ${escapeHtml(s.prices.reason)}.`);
  else if (s.prices.exportReason) notes.push(`<b>Export credit and total withheld:</b> ${escapeHtml(s.prices.exportReason)}.`);
  for (const note of s.prices.notes) notes.push(escapeHtml(note));
  notes.push(`${bill ? "Est. bill = import − export credit + one supply charge for each day, counted in full from the start of the day." : "No daily supply charge is configured, so no bill is estimated. Net energy = import − export credit."} A minus sign is a credit. Today includes the hour in progress.`);
  notes.push("Solar saving is what solar used directly in the house would have cost from the grid. It is already left out of the bill and is not subtracted from it.");
  if (anyLate) notes.push("<b>from</b> a date: Home Assistant has no energy record before it, so energy and supply are both counted from that day only.");
  if (anyPartial) notes.push("<b>h missing</b>: completed hours without a record. Their energy is not included and not counted as zero use, so the real bill is different: with some hours missing the figure is a <b>partial estimate</b>, with a quarter or more missing there is no total. <b>Known</b> is what the recorded hours and the supply charges come to.");
  const from = s.prices.tariff && s.prices.tariff.confirmedFrom;
  if (anyAssumed) notes.push(`≈ uses a price that is not confirmed for that date.${from ? ` Confirmed prices start ${new Date(`${from}T12:00:00Z`).toLocaleDateString("en-AU", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })}; earlier days are estimates at those prices.` : ""}`);
  if (bill) notes.push("An estimate, not your retailer's bill: payments, rebates, concessions and account credit are not included. To compare with a bill, choose Custom range above and enter the bill's first and last day.");
  return `${head}<div class="scroll"><table class="cost"><thead><tr><th></th>${bill ? "<th>Est. bill</th>" : "<th>Net energy</th>"}<th>Import</th><th>Export credit</th>${bill ? "<th>Supply</th>" : ""}<th>Solar saving</th></tr></thead><tbody>${rows}</tbody></table></div>${notes.map((n) => `<p class="note">${n}</p>`).join("")}${s.prices.tariff ? tariffPart(s, admin) : ""}`;
}

function usageNote(u) {
  if (!u.hours) return escapeHtml(u.reason);
  return `${u.partial ? "<b>Partial · </b>" : ""}${u.hours} of ${u.expected} completed ${u.expected === 1 ? "hour" : "hours"} matched${u.estimated ? " · includes power estimates" : ""}${u.rounded ? " · rounded within meter resolution" : ""}${u.reason ? ` · ${escapeHtml(u.reason)}` : ""}`;
}

function deviceKpisPart(s, p, asOf) {
  const u = p.usage;
  const box = (label, value, sub) => `<div class="kbox"><div class="lab">${label}</div><div class="val">${value === null ? "—" : kwhShort(value, value >= 100 ? 1 : 2) + '<span class="unit">kWh</span>'}</div><div class="sub">${sub}</div></div>`;
  const count = s.devices.length;
  const share = u.pct === null ? "Share unavailable" : `${pct(u.pct, u.estimated ? "≈ " : "")} of household`;
  return `<div class="head">${iconHtml("mdi:meter-electric")}<div class="title">Device energy · ${escapeHtml(p.label)}</div><span class="chip t-idle">${count} monitored</span></div>
    <div class="kpis3">${box("Household", u.H, "Matched hours") }${box("Monitored", u.M, share)}${box("Other", u.U, u.U === null ? escapeHtml(u.reason) : "Calculated difference")}</div>
    <p class="note">${usageNote(u)} · refreshed ${escapeHtml(asOf)}. ${p.live ? "Excludes the current hour and hours still compiling." : ""}</p>`;
}

function rankingPart(s, p) {
  const u = p.usage;
  const rows = p.rows.map((r) => ({ ...r, value: u.hours ? u.values.get(r.deviceId) : r.data?.kwh })).filter((r) => r.value > 0);
  if (u.U !== null) rows.push({ name: "Other", value: u.U, other: true });
  rows.sort((a, b) => b.value - a.value);
  const max = Math.max(1e-9, rows[0]?.value || 0);
  return `<div class="head">${iconHtml("mdi:chart-bar-stacked")}<div class="title">Energy by device · ${escapeHtml(p.label)}</div></div>
    <div class="rks" role="list">${rows.map((r) => `<div class="rk${r.other ? " residual" : ""}" role="listitem"><span class="rn">${escapeHtml(r.name)}${r.estimated ? " · est." : ""}</span><span class="rb"><i style="width:${(r.value / max * 100).toFixed(2)}%"></i></span><span class="rv">${fmtKwh(r.value)}</span></div>`).join("")}</div>
    <p class="note">${u.hours ? usageNote(u) : "Individual readings only · Other unavailable. " + escapeHtml(u.reason)}</p>`;
}

function currentLoadsPart(s, asOf) {
  const rows = s.list.filter((r) => r.powerKw > 0).sort((a, b) => b.powerKw - a.powerKw).slice(0, 3);
  const head = `<div class="head">${iconHtml("mdi:flash")}<div class="title">Largest loads now</div><span class="chip t-idle">${escapeHtml(asOf)}</span></div>`;
  return head + (rows.length ? rows.map((r) => `<div class="kv"><span class="k">${escapeHtml(r.name)}</span><span class="v">${fmtPowerKw(r.powerKw)}</span></div>`).join("") :
    '<p class="note">No positive power readings from the monitored devices.</p>');
}

function reconcilePart(s, p) {
  const u = p.usage;
  const t = p.total;
  return `<details class="more"><summary>How Other is calculated</summary>
    <p class="note">Solar generation + imports − exports, less the devices above. Other includes unmetered use and measurement differences. It has no power or lifetime meter. Differences within ${BALANCE_TOLERANCE_KWH.toFixed(1)} kWh can round to zero. Check overlapping circuits if meters exceed the household.</p>
    <p class="note">Only hours with all meters reporting are compared. Partial periods omit unmatched hours. When none match, individual readings remain visible. Historical comparisons use today's devices. ${escapeHtml(s.balanceReason || "")}</p>
    <p class="note">${s.aggregates?.length ? `Excluded parent meters: ${escapeHtml(s.aggregates.join(", "))}. ` : ""}${s.unsupported || 0} unsupported · ${s.withoutMonitoring || 0} without monitoring.</p>
    <p class="note">All available device readings${p.partial ? " (partial)" : ""}${p.live ? ", including the current hour" : ""} · ${t ? fmtKwh(t.kwh) + " · " + fmtMoney(t.cost, t.assumed) : "—"}. Estimated at tariff rates, regardless of energy source. ${usageNote(u)}.</p></details>`;
}

function otherRow(selected, extra) {
  if (!selected?.usage) return "";
  const cell = (u) => u.U === null ? "—" : `${u.estimated ? "≈ " : ""}${fmtKwh(u.U)}${u.partial ? "*" : ""}`;
  return `<details class="dl-row residual"><summary${extra ? ' class="sel"' : ""}><span class="n">Other <small>calculated</small></span><span>—</span>${extra ? `<span class="c-sel">${cell(selected.usage)}</span>` : ""}<span>${cell(selected.today)}</span><span>${cell(selected.month)}</span><span class="c-life">—</span></summary>
   <div class="dl-body">${extra ? `${escapeHtml(selected.label)} · ${usageNote(selected.usage)}<br>` : ""}Today · ${usageNote(selected.today)}<br>This month · ${usageNote(selected.month)}</div></details>`;
}

function compared(items, narrow) {
  if (!items.some((m) => m.usage)) return "";
  const series = items.map(({ label, usage: u }) => ({ label: label + (u.partial ? "*" : ""), kwh: u.U, partial: u.partial }));
  return '<h3>Other · kWh</h3>' + barsSvg(series, "kwh", "kWh", narrow, true) +
    '<details class="more"><summary>Matched hours and totals</summary>' + items.map(({ full, label, usage: u }) =>
      `<p class="note"><b>${escapeHtml(full || label)}</b> · ${usageNote(u)}${u.hours ? `<br>Household ${fmtKwh(u.H)} · Monitored ${fmtKwh(u.M)} · Other ${u.U === null ? "—" : fmtKwh(u.U)}` : ""}</p>`).join("") +
    '</details><p class="note">* Partial. A dash means no reliable calculation. Device charts include all available readings.</p>';
}

const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

// One load per configuration, shared by every card part on the page (summary, daily, monthly, history).
const SHARED = new Map();

const withTimeout = (promise) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("statistics request timed out")), 60e3);
    }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * Load and value the statistics. Units come from the RECORDER'S statistics metadata (the unit the statistics
 * are stored in), not from the live sensor. Hourly statistics cover the whole history; 5-minute statistics are
 * used only for the last few hours that have no hourly row yet, so no hour is ever counted twice and no
 * retained history is skipped, whatever the recorder's short-term retention is. The whole-house sources
 * (`config.house`) go through the same pipeline, so every balance figure covers the same complete hours.
 */
export async function computeState(hass, c) {
  const found = discoverDevices(hass, c);
  const now = Date.now();
  const tz = c.timezone;
  const dayStart = startOfLocalDay(now, tz);
  const dayEnd = shiftDay(now, 1, tz);
  const monthStart = startOfLocalMonth(now, tz);
  const monthEnd = shiftMonth(now, 1, tz);
  const months = c.history_months ?? 6;
  const historyStart = shiftMonth(now, -months, tz);
  const hourEnd = Math.floor(now / HOUR_MS) * HOUR_MS;
  const fineFrom = hourEnd - 3 * HOUR_MS;

  const house = c.house || null;
  const houseDefs = house ? ["solar", "import", "export"].filter((key) => house[key]) : [];
  const meta = new Map();
  const ids = [...found.devices.map((d) => d.source.entityId), ...houseDefs.map((key) => house[key])];
  if (ids.length) {
    const list = await withTimeout(hass.callWS({ type: "recorder/get_statistics_metadata", statistic_ids: ids }));
    for (const m of Array.isArray(list) ? list : []) meta.set(m.statistic_id, m);
  }
  const devices = [];
  let unsupported = 0;
  for (const d of found.devices) {
    const m = meta.get(d.source.entityId);
    if (!m) {
      devices.push({ ...d, noStatistics: true }); // no statistics recorded yet: shown as "no statistics", not zero
      continue;
    }
    const unit = String(m.statistics_unit_of_measurement || "").toLowerCase();
    const table = d.source.kind === "energy" ? ENERGY_UNITS : POWER_UNITS;
    const capable = d.source.kind === "energy" ? m.has_sum !== false : m.has_mean !== false;
    if (!Object.hasOwn(table, unit) || !capable) {
      unsupported += 1;
      continue;
    }
    devices.push({ ...d, source: { ...d.source, factor: d.source.kind === "energy" ? 1 : POWER_UNITS.w } });
  }
  const houseItems = {};
  for (const key of houseDefs) {
    const entityId = house[key];
    const m = meta.get(entityId);
    const unit = m ? String(m.statistics_unit_of_measurement || "").toLowerCase() : "";
    if (!m) houseItems[key] = { reason: `${entityId} has no long-term statistics (it needs a total or total_increasing state class)` };
    else if (!Object.hasOwn(ENERGY_UNITS, unit) || m.has_sum === false) houseItems[key] = { reason: `${entityId} has an unsupported statistics unit or no cumulative statistics` };
    else houseItems[key] = { source: { kind: "energy", entityId, factor: 1 } };
  }

  const fetchItems = [
    ...devices.filter((d) => !d.noStatistics).map((d) => ({ id: d.deviceId, source: d.source })),
    ...houseDefs.filter((key) => houseItems[key].source).map((key) => ({ id: `house:${key}`, source: houseItems[key].source })),
  ];
  const buckets = new Map([...devices.map((d) => [d.deviceId, []]), ...houseDefs.map((key) => [`house:${key}`, []])]);
  const query = (queryIds, kind, from, to, period) =>
    queryIds.length
      ? withTimeout(
          hass.callWS({
            type: "recorder/statistics_during_period",
            start_time: new Date(from).toISOString(),
            end_time: new Date(to).toISOString(),
            statistic_ids: queryIds,
            period,
            types: kind === "energy" ? ["change"] : ["mean"],
            units: kind === "energy" ? { energy: "kWh" } : { power: "W" },
          })
        )
      : Promise.resolve({});
  for (const kind of ["energy", "power"]) {
    const group = fetchItems.filter((item) => item.source.kind === kind);
    const queryIds = group.map((item) => item.source.entityId);
    const hourly = await query(queryIds, kind, historyStart - HOUR_MS, hourEnd, "hour");
    const fine = await query(queryIds, kind, fineFrom, now + HOUR_MS, "5minute");
    for (const item of group) {
      const id = item.source.entityId;
      buckets.set(item.id, Object.freeze(mergeBuckets(toBuckets((hourly || {})[id], item.source, true), toBuckets((fine || {})[id], item.source, true))));
    }
  }

  // Total measured since monitoring began: every daily statistic ever recorded for a device's energy counter.
  // This is energy recorded since the device joined Home Assistant, NOT the device's own lifetime counter.
  const lifetime = new Map();
  let lifetimeLoaded = false;
  try {
    const energyItems = fetchItems.filter((item) => item.source.kind === "energy" && !String(item.id).startsWith("house:"));
    const lifetimeRows = await query(energyItems.map((item) => item.source.entityId), "energy", Date.UTC(2000, 0, 1), hourEnd, "day");
    for (const item of energyItems) {
      const days = toBuckets((lifetimeRows || {})[item.source.entityId], item.source);
      if (days.length) lifetime.set(item.id, { kwh: days.reduce((sum, b) => sum + b.kwh, 0), from: Math.min(...days.map((b) => b.start)) });
    }
    lifetimeLoaded = true;
  } catch {
    // a failing lifetime query leaves "since monitoring began" blank; it never breaks the rest of the page
  }

  const recorded = await withRecordedTariff(hass, c);
  const priced = recorded.config;
  const prices = resolveRates(hass.states || {}, priced, now, tz);
  if (recorded.error) prices.notes.push("Recorded tariff changes could not be read; costs use the dashboard's list.");
  const ctx = { tariff: c.tariff, rates: prices.rates || [], timeZone: tz };
  const dateLabel = (ms) => new Date(ms).toLocaleString("en-AU", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const rowsFor = (from, to) =>
    devices.map((d) => {
      const own = buckets.get(d.deviceId);
      const data = accumulate(own, { from, to: Math.min(to, now), ...ctx });
      const cov = coverage(own, from, to, now);
      return {
        deviceId: d.deviceId,
        name: d.name,
        estimated: d.estimated,
        data,
        partialFrom: data && cov.leading > 0 && cov.firstPresent !== null ? dateLabel(cov.firstPresent) : null,
        missingHours: data ? cov.missing + (cov.firstPresent === null ? cov.leading : 0) : 0,
        check: null,
      };
    });
  const isPartial = (rows, total) => !!total && (total.incomplete || rows.some((r) => r.partialFrom || r.missingHours));
  const daily = rowsFor(dayStart, dayEnd);
  const monthly = rowsFor(monthStart, monthEnd);
  // cross-check each device's statistics against the device's OWN daily / monthly counter (never added together)
  for (const [rows, kind] of [[daily, "day"], [monthly, "month"]]) {
    for (const row of rows) {
      const device = devices.find((d) => d.deviceId === row.deviceId);
      row.check = row.data && device ? crossCheck(row.data.kwh, (device.native || {})[kind], hass, device.powerKw) : null;
    }
  }
  const past = [];
  for (let delta = -1; delta >= -months; delta -= 1) {
    const from = shiftMonth(now, delta, tz);
    const rows = rowsFor(from, shiftMonth(now, delta + 1, tz));
    const total = combine(rows);
    if (total) past.push({ from, to: shiftMonth(now, delta + 1, tz), label: monthLabel(from, tz).slice(0, 3), full: monthLabel(from, tz), rows, total, partial: isPartial(rows, total) });
  }
  past.reverse();
  const week = [];
  const weekRows = [];
  for (let delta = -6; delta <= 0; delta += 1) {
    const from = shiftDay(now, delta, tz);
    const rows = rowsFor(from, shiftDay(now, delta + 1, tz));
    const total = combine(rows);
    weekRows.push({ label: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][zonedParts(from, tz).weekday], rows });
    week.push({ from, to: shiftDay(now, delta + 1, tz),
      label: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][zonedParts(from, tz).weekday],
      kwh: total ? total.kwh : null,
      cost: total ? total.cost : null,
      partial: isPartial(rows, total),
    });
  }
  const assumed = [daily, monthly, ...past.map((m) => m.rows)].some((rows) => rows.some((r) => r.data && r.data.assumed));

  // whole-house balance over the same complete hours of every source
  const sources = {};
  for (const key of houseDefs) sources[key] = houseItems[key].source ? { buckets: buckets.get(`house:${key}`) } : { reason: houseItems[key].reason };
  const deviceBuckets = devices.map((d) => ({ deviceId: d.deviceId, entityId: d.source.entityId, name: d.name, estimated: d.estimated, buckets: buckets.get(d.deviceId) }));
  const balance = {};
  for (const [name, from, to] of [["day", dayStart, dayEnd], ["month", monthStart, monthEnd]]) {
    balance[name] = energyBalance({ sources, devices: deviceBuckets, from, to, now, battery: house ? house.battery_present : undefined, unusableDevices: unsupported, timeZone: tz });
  }
  // Any period (Today, Yesterday, 7 days, month, custom range...), computed on demand from the buckets already loaded.
  const usage = (from, to) => matchedUsage({ from, to, now, sources, devices: deviceBuckets, house, unsupported });
  for (const m of past) m.usage = usage(m.from, m.to);
  for (const day of week) day.usage = usage(day.from, day.to);
  const periods = makePeriodFactory({ usage, now, tz, historyStart, rowsFor, sources, deviceBuckets, unsupported, house });
  // Import cost / export credit / net of any period, from the same buckets and prices as everything else on the page.
  const yearStart = periodBounds("year", now, tz).from;
  const billBuckets = Object.fromEntries(houseDefs.map((key) => [key, houseItems[key].source ? buckets.get(`house:${key}`) : null]));
  let billFrom = historyStart;
  if (yearStart < historyStart && billBuckets.import) {
    try {
      const older = await olderHouseBuckets(hass, houseDefs.filter((key) => houseItems[key].source).map((key) => houseItems[key].source), yearStart, historyStart, now);
      for (const key of houseDefs) {
        if (billBuckets[key]) billBuckets[key] = Object.freeze([...(older.get(house[key]) || []), ...billBuckets[key].filter((b) => b.start >= historyStart)]);
      }
      billFrom = yearStart;
    } catch {
      // the year's row then says it is outside the loaded history; every other period is unaffected
    }
  }
  const costFor = (key, custom) => {
    const bounds = periodBounds(key, now, tz, custom);
    if (!bounds || bounds.from < billFrom) return null;
    return { ...bounds, ...billFor({ importBuckets: billBuckets.import, exportBuckets: billBuckets.export, solarBuckets: billBuckets.solar, from: bounds.from, to: bounds.to, now, tariff: c.tariff, rates: prices.rates, exportRates: prices.exportRates, supplySchedule: priced.daily_supply_charge, timeZone: tz }) };
  };
  const running = runningHour({ buckets, houseDefs, now });
  const daily7 = [];
  for (let delta = -6; delta <= 0; delta += 1) {
    const from = shiftDay(now, delta, tz);
    const to = shiftDay(now, delta + 1, tz);
    const b = energyBalance({ sources, devices: [], from, to, now, battery: house ? house.battery_present : undefined, timeZone: tz, subset: true });
    daily7.push({ label: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][zonedParts(from, tz).weekday], from, to, balance: b, today: delta === 0 });
  }
  return {
    period: periods,
    costFor,
    prices: { reason: prices.reason, exportReason: prices.exportReason, notes: prices.notes, supplyConfigured: Boolean(priced.daily_supply_charge && priced.daily_supply_charge.length), tariff: tariffSummary(hass, priced, prices, recorded.records, now, tz) },
    running,
    daily7,
    devices,
    withoutMonitoring: found.withoutMonitoring,
    aggregates: found.aggregates || [],
    list: buildListRows({
      devices,
      daily,
      monthly,
      weekRows,
      past,
      buckets,
      lifetime,
      lifetimeLoaded,
      now,
      states: hass.states || {},
    }),
    unsupported,
    daily,
    monthly,
    months: past,
    week,
    tz,
    assumed,
    balance,
    balanceReason: house ? null : c.house_problem ? `the whole-house configuration is invalid (${c.house_problem})` : "the whole-house energy mappings are not configured for this dashboard",
    native: nativeTotals(devices, hass),
    crossCheck: {
      day: crossTotals(daily),
      month: crossTotals(monthly),
    },
    error: null,
    generatedAt: now,
    historyStart,
  };
}

/** The hours of this year before the loaded history, for the year's bill. They no longer change, so they are read rarely. */
const olderCache = new WeakMap();
const OLDER_REFRESH_MS = 6 * HOUR_MS;
async function olderHouseBuckets(hass, sources, from, to, now) {
  const session = hass.connection || hass;
  const id = JSON.stringify([sources.map((s) => s.entityId), from, to]);
  const hit = olderCache.get(session);
  if (hit && hit.id === id && now - hit.at < OLDER_REFRESH_MS) return hit.map;
  const rows = await withTimeout(hass.callWS({
    type: "recorder/statistics_during_period",
    start_time: new Date(from - HOUR_MS).toISOString(),
    end_time: new Date(to).toISOString(),
    statistic_ids: sources.map((s) => s.entityId),
    period: "hour",
    types: ["change"],
    units: { energy: "kWh" },
  }));
  const map = new Map(sources.map((s) => [s.entityId, toBuckets((rows || {})[s.entityId], s, true).filter((b) => b.start < to)]));
  olderCache.set(session, { id, at: now, map });
  return map;
}

/** What the Energy page shows about the tariff itself: prices in force now, schedule, history. */
function tariffSummary(hass, config, prices, records, now, tz) {
  if (!config.tariff) return null;
  const now1 = (list) => (list && list.length ? ratesAt(now, list, tz) : null);
  const supplyList = (config.daily_supply_charge || []).map((e) => ({ effective_from: e.effective_from, offpeak: e.per_day, peak: e.per_day }));
  const rate = now1(prices.rates);
  const feed = now1(prices.exportRates);
  const supply = now1(supplyList);
  const dated = (config.rates || []).map((r) => String(r.effective_from || "")).filter(Boolean).sort();
  return {
    peak: rate ? rate.peak : null,
    offpeak: rate ? rate.offpeak : null,
    feedIn: feed ? feed.peak : null,
    supply: supply ? supply.peak : null,
    edit: (config.live_rates && config.live_rates.edit) || {},
    canRecord: Boolean(config.tariff_store),
    records,
    history: tariffHistory(config),
    confirmedFrom: dated[0] || null,
    schedule: scheduleText(config.tariff),
  };
}

function sharedFor(config) {
  const { part, view, ...rest } = config;
  const key = JSON.stringify(rest);
  if (!SHARED.has(key)) SHARED.set(key, { state: null, loadedAt: 0, loading: false, listeners: new Set() });
  return SHARED.get(key);
}

/**
 * Validate the whole-house block. A bad block disables only the balance (with the reason); it never breaks
 * the device tables. Entity IDs must be sensor entity IDs and `battery_present` a boolean or "unknown".
 */
export function normalizeHouse(house) {
  if (house === undefined || house === null) return { house: null, problem: null };
  if (typeof house !== "object" || Array.isArray(house)) return { house: null, problem: "house must be a mapping" };
  const clean = { battery_present: house.battery_present === false ? false : house.battery_present === true ? true : "unknown" };
  for (const key of ["solar", "import", "export"]) {
    if (house[key] === undefined || house[key] === null || house[key] === "") continue;
    if (typeof house[key] !== "string" || !/^sensor\.[a-z0-9_]+$/.test(house[key])) return { house: null, problem: `house.${key} is not a sensor entity ID` };
    clean[key] = house[key];
  }
  return { house: clean, problem: null };
}

/** Prices must come from somewhere: a dated list, the controller's verified settings, or both. */
export function checkPrices(config) {
  const live = config && config.live_rates;
  if (live && !(live.offpeak && live.peak)) throw new Error("live_rates needs offpeak and peak entities");
  const dated = config && Array.isArray(config.rates) && config.rates.length;
  if (!dated && !live) throw new Error("rates are required");
  if (dated) validateRates(config.rates);
  if (config.export_rates && config.export_rates.length) validateRates(config.export_rates);
  if (config.daily_supply_charge && config.daily_supply_charge.length) {
    validateRates(config.daily_supply_charge.map((e) => ({ effective_from: e.effective_from, offpeak: e.per_day, peak: e.per_day })));
  }
}

export class ThermowattDeviceEnergyCard extends BaseElement {
  setConfig(config) {
    checkPrices(config);
    if (!config.tariff) throw new Error("tariff is required");
    if (this._config) sharedFor(this._config).listeners.delete(this);
    const { house, problem } = normalizeHouse(config.house);
    this._config = { timezone: DEFAULT_TIMEZONE, refresh_minutes: 5, part: "all", ...config, house, house_problem: problem };
    this._renderKey = null;
    this._sort = { daily: { key: "kwh", direction: "desc" }, monthly: { key: "kwh", direction: "desc" }, list: { key: "today", direction: "desc" } };
    this._open = new Set(); // device rows the owner has expanded; kept across refreshes
    this._balanceView = "day";
  }

  connectedCallback() {
    if (this._config) sharedFor(this._config).listeners.add(this);
    this._observeWidth();
  }

  _observeWidth() {
    if (this._resize || typeof ResizeObserver === "undefined") return;
    this._resize = new ResizeObserver(() => this._render());
    this._resize.observe(this);
  }

  disconnectedCallback() {
    if (this._config) sharedFor(this._config).listeners.delete(this);
    if (this._resize) {
      this._resize.disconnect();
      this._resize = null;
    }
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config) return;
    if (!this._root) {
      this._root = this.attachShadow({ mode: "open" });
      // remember which device rows are expanded (the toggle event does not bubble, so capture it)
      this._root.addEventListener(
        "toggle",
        (event) => {
          const row = event.target;
          if (!row || !row.matches || !row.matches("details.dl-row")) return;
          if (row.open) this._open.add(row.dataset.id);
          else this._open.delete(row.dataset.id);
        },
        true
      );
      // a keyboard fills a date in digit by digit, so it is taken with the button; what was typed survives a refresh
      this._root.addEventListener("input", (event) => {
        const input = event.target?.closest?.("input[data-range]");
        if (input) this._draft = { ...(this._draft || sharedFor(this._config).custom || {}), [input.dataset.range]: input.value };
      });
      this._root.addEventListener("click", (event) => {
        const tariff = event.target.closest("[data-tariff]");
        if (tariff) {
          this._tariffAction(tariff.dataset);
          return;
        }
        if (event.target.closest("button[data-range-show]")) {
          const shared = sharedFor(this._config);
          shared.custom = { ...(shared.custom || {}), ...(this._draft || {}) };
          this._draft = null;
          this._select(shared, "custom");
          return;
        }
        const chip = event.target.closest("button[data-period]");
        if (chip) {
          this._select(sharedFor(this._config), chip.dataset.period);
          return;
        }
        const toggle = event.target.closest("button[data-balance]");
        if (toggle) {
          this._balanceView = toggle.dataset.balance === "month" ? "month" : "day";
          this._render();
          return;
        }
        const button = event.target.closest("button[data-sort]");
        if (!button) return;
        const table = button.dataset.table;
        const key = button.dataset.sort;
        const current = this._sort[table];
        const first = key === "name" ? "asc" : "desc"; // names A-Z first, numbers largest first
        this._sort[table] = { key, direction: current.key === key ? (current.direction === "desc" ? "asc" : "desc") : first };
        this._render();
      });
    }
    const shared = sharedFor(this._config);
    if (this.isConnected !== false) {
      shared.listeners.add(this);
      this._observeWidth();
    }
    const now = Date.now();
    const stale = !shared.loadedAt || now - shared.loadedAt > this._config.refresh_minutes * 60e3 ||
      startOfLocalDay(now, this._config.timezone) !== startOfLocalDay(shared.state?.generatedAt ?? now, this._config.timezone);
    // a changed price or record reloads at once, even while a failed load is waiting to retry
    const changed = shared.tariffRevision !== undefined && (shared.tariffRevision !== tariffRevision || shared.liveKey !== liveSignature(hass, this._config));
    if ((changed || (stale && Date.now() >= (shared.retryAt || 0))) && !shared.loading) this._load(shared);
    this._render();
  }

  getCardSize() {
    return { summary: 4, balance: 12, balancemini: 7, week: 4, list: 14, daily: 7, monthly: 9, history: 9, periods: 1, energybalance: 10, energydaily: 4, energycost: 4, devicekpis: 3, ranking: 6, reconcile: 4, devicelist: 14 }[this._config && this._config.part] || 14;
  }

  /** The tariff buttons: the controller's own settings, or one dated record. Only records are written here. */
  async _tariffAction({ tariff: action, entity, date }) {
    const hass = this._hass;
    if (!hass?.user?.is_admin) return;
    if (action === "more") {
      this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId: entity }, bubbles: true, composed: true }));
      return;
    }
    if (action === "controller") {
      history.pushState(null, "", "/config/integrations/integration/thermann_shadow");
      window.dispatchEvent(new CustomEvent("location-changed", { bubbles: true, composed: true }));
      return;
    }
    try {
      if (action === "record") {
        const now = sharedFor(this._config).state?.prices?.tariff || {};
        const edit = now.edit || {};
        const record = await askTariff({ effective_from: localDateKey(Date.now(), this._config.timezone), peak: livePrice(this._hass, edit.peak, now.peak), offpeak: livePrice(this._hass, edit.offpeak, now.offpeak), feed_in: livePrice(this._hass, edit.feed_in, now.feedIn), supply: now.supply });
        if (!record) return;
        await saveTariffRecord(this._hass, record.effective_from, record);
      } else if (action === "remove") {
        if (!(await askConfirm(`Remove the tariff recorded from ${date}? Costs for those days will use the earlier prices.`, { confirmLabel: "Remove" }))) return;
        await saveTariffRecord(this._hass, date, null);
      } else return;
      this.hass = this._hass; // reload with the change
    } catch {
      this.dispatchEvent(new CustomEvent("hass-notification", { detail: { message: "The tariff change could not be saved." }, bubbles: true, composed: true }));
    }
  }

  /** The selected period of one view (the Energy and Device energy pages remember their own choice). */
  _selected(shared, view, keys) {
    const chosen = (shared.sel || {})[view];
    return keys.includes(chosen) ? chosen : keys.includes(this._config.default_period) ? this._config.default_period : keys[0];
  }

  _select(shared, key) {
    const view = this._config.view || "device";
    shared.sel = { ...(shared.sel || {}), [view]: key };
    shared.version = (shared.version || 0) + 1;
    for (const card of shared.listeners) card._render();
  }

  async _load(shared) {
    shared.loading = true;
    shared.tariffRevision = tariffRevision;
    shared.liveKey = liveSignature(this._hass, this._config);
    try {
      shared.state = await computeState(this._hass, this._config);
      shared.loadedAt = Date.now();
      shared.retryAt = 0;
    } catch (error) {
      shared.state = { ...(shared.state || {}), error: String(error && error.message ? error.message : error) };
      shared.retryAt = Date.now() + 60e3;
    } finally {
      shared.version = (shared.version || 0) + 1;
      shared.loading = false;
      for (const card of shared.listeners) card._render();
    }
  }

  _render() {
    if (!this._root) return;
    const shared = sharedFor(this._config);
    const s = shared.state;
    const part = this._config.part;
    const width = this.clientWidth || 0;
    const narrow = width > 0 && width < 480;
    const compact = width > 0 && width < 640;
    const wrongDay = s?.generatedAt && startOfLocalDay(Date.now(), s.tz) !== startOfLocalDay(s.generatedAt, s.tz);
    const stale = !!(s && s.generatedAt && !s.error && Date.now() - s.generatedAt > 3 * this._config.refresh_minutes * 60e3);
    const widthBucket = part === "energybalance" || part === "energydaily" ? Math.round(width / 20) : 0;
    const key = `${Number(Boolean(wrongDay))}|${shared.version || 0}|${JSON.stringify(this._sort)}|${this._balanceView}|${s ? 1 : 0}|${stale ? 1 : 0}|${narrow ? 1 : 0}|${compact ? 1 : 0}|${widthBucket}`;
    if (key === this._renderKey) return; // nothing changed: keep focus, scroll position and in-flight clicks
    this._renderKey = key;
    const open = `<ha-card><style>${STYLE}</style>`;
    const head = (icon, title, extra = "") => `<div class="head">${iconHtml(icon)}<div class="title">${escapeHtml(title)}</div>${extra}</div>`;
    if (!s || wrongDay) {
      const message = wrongDay && s.error ? "Recorder refresh failed for the new day." : "Loading device energy…";
      this._root.innerHTML = open + `<p class="note">${message}</p></ha-card>`;
      return;
    }
    if (s.error && !s.devices) {
      this._root.innerHTML = open + `<p class="note">Device energy statistics are unavailable (${escapeHtml(s.error)}). The rest of the dashboard is unaffected.</p></ha-card>`;
      return;
    }
    const dailyTotal = combine(s.daily);
    const monthTotal = combine(s.monthly);
    const partialMonth = s.monthly.some((r) => r.partialFrom);
    const estimated = s.devices.some((d) => d.estimated);
    const label = monthLabel(s.generatedAt || Date.now(), s.tz);
    const want = (name) => part === "all" || part === name;
    const asOf = s.generatedAt ? new Date(s.generatedAt).toLocaleTimeString("en-AU", { timeZone: s.tz, hour: "numeric", minute: "2-digit" }) : "";
    let html = open;
    if (s.error) html += `<p class="note">Latest refresh failed (${escapeHtml(s.error)}). Showing statistics last loaded at ${escapeHtml(asOf)}.</p>`;
    else if (stale) html += `<p class="note">Statistics were last refreshed at ${escapeHtml(asOf)} and may be out of date.</p>`;
    const sections = [];
    if (PERIOD_PARTS.includes(part)) {
      const shared = sharedFor(this._config);
      const view = this._config.view || "device";
      const keys = view === "energy" ? ENERGY_PERIODS : DEVICE_PERIODS;
      const sel = this._selected(shared, view, keys);
      const p = s.period ? s.period(sel, shared.custom) : null;
      const wide = Math.max(0, (this.clientWidth || 360));
      if (part === "periods") sections.push(periodChips(s, keys, sel, { ...(shared.custom || {}), ...(this._draft || {}) }, view === "energy" ? "Energy period" : "Device energy period") + (p ? "" : `<p class="note">${sel === "custom" ? "Pick a start and an end date (at most one year, not in the future)." : "This period is not available."}</p>`));
      else if (part === "energycost") sections.push(energyCostPart(s, sel, Boolean(this._hass?.user?.is_admin), shared.custom));
      else if (!p) sections.push(`<p class="note">${sel === "custom" ? "Choose a valid custom range above." : "No data for this period."}</p>`);
      else if (part === "energybalance") sections.push(energyBalancePart(s, p, wide));
      else if (part === "energydaily") sections.push(energyDailyPart(s, wide));
      else if (part === "energyloads") sections.push(currentLoadsPart(s, asOf));
      else if (part === "devicekpis") sections.push(deviceKpisPart(s, p, asOf));
      else if (part === "ranking") sections.push(rankingPart(s, p));
      else if (part === "reconcile") sections.push(reconcilePart(s, p));
      else if (part === "devicelist") {
        const byId = new Map(p.rows.map((r) => [r.deviceId, r.data]));
        const today = s.period("today").usage;
        const month = s.period("month").usage;
        const rows = (s.list || []).map((r) => {
          const value = (u, raw) => u.hours ? { ...raw, kwh: u.values.get(r.deviceId) } : raw;
          return { ...r, raw: r, today: value(today, r.today), month: value(month, r.month), selected: value(p.usage, byId.get(r.deviceId) || null) };
        });
        const selectedInfo = sel === "today" || sel === "month" ? { key: sel, label: p.label, same: true } : { key: sel, label: p.label, same: false };
        Object.assign(selectedInfo, { usage: p.usage, today, month });
        sections.push(head("mdi:format-list-bulleted", "Devices", '<span class="chip t-idle">Now · live power</span>') +
          `<p class="note">${[["Today", today], ["Month", month]].map(([name, u]) => `${name} · ${u.hours ? `${u.hours}/${u.expected} h` : escapeHtml(u.reason)}`).join(" · ")}${today.partial || month.partial || p.usage.partial ? " · * Partial" : ""}${!today.hours || !month.hours || !p.usage.hours ? ". Unmatched columns show individual readings." : ""}</p>` + (rows.length ? listHtml(rows, this._sort.list, s.tz, narrow, this._open, selectedInfo) : "<p class=\"note\">No energy-monitoring devices found yet.</p>"));
      }
    }
    if (want("summary")) {
      const kbox = (lab, value, unit, sub) => `<div class="kbox"><div class="lab">${lab}</div><div class="val">${value}${unit ? `<span class="unit">${unit}</span>` : ""}</div><div class="sub">${sub}</div></div>`;
      const kwhParts = (v) => (v === null || v === undefined ? ["—", ""] : [v.toFixed(v < 10 ? 2 : 1), "kWh"]);
      const [dv, du] = kwhParts(dailyTotal && dailyTotal.kwh);
      const [mv, mu] = kwhParts(monthTotal && monthTotal.kwh);
      const aggregateNote = s.aggregates && s.aggregates.length ? `${s.aggregates.length} aggregate meter${s.aggregates.length === 1 ? "" : "s"} not counted (${s.aggregates.join(", ")}): measured through its circuits` : "";
      const devicesSub = [aggregateNote, s.withoutMonitoring ? `${s.withoutMonitoring} without energy monitoring (not shown)` : "", s.unsupported ? `${s.unsupported} with unsupported statistics units (not shown)` : ""].filter(Boolean).join("; ") || "all with energy monitoring";
      sections.push(
        head("mdi:meter-electric", "Device energy", `<span class="chip t-idle">As of ${escapeHtml(asOf)}</span>`) +
          '<div class="kpis3">' +
          kbox("Today", dv, du, `${fmtMoney(dailyTotal && dailyTotal.cost, Boolean(dailyTotal && dailyTotal.assumed))} est. operating cost`) +
          kbox(`${escapeHtml(label)} so far${partialMonth ? " (partial)" : ""}`, mv, mu, `${fmtMoney(monthTotal && monthTotal.cost, Boolean(monthTotal && monthTotal.assumed))} est. operating cost`) +
          kbox("Devices monitored", String(s.devices.length), "", escapeHtml(devicesSub)) +
          "</div>" +
          '<details><summary>How these costs are estimated</summary><p class="note">Costs are <b>estimated tariff-valued operating costs</b> (consumption × the peak/off-peak rate in force when it was used). They are not Aurora charges: no supply charge, no solar feed-in credit, and no assumption that the energy came from the grid.' +
          (estimated ? " Devices marked <i>est.</i> only report power, so their energy is estimated." : "") +
          (s.assumed ? " <b>≈</b> marks costs valued at an <b>assumed</b> rate: the price start date is unconfirmed or earlier than the first dated rate, so they are not verified historical costs." : "") +
          ` Statistics as of ${escapeHtml(asOf)}.</p></details>`
      );
    }
    if (want("balance")) sections.push(balanceHtml(s, this._balanceView, compact));
    if (part === "balancemini") sections.push(balanceMiniHtml(s, this._balanceView));
    if (want("week")) sections.push(head("mdi:chart-bar", "Last seven days (kWh)") + "<h3>Devices · recorded</h3>" + barsSvg(s.week, "kwh", "kWh", narrow) + compared(s.week, narrow));
    if (want("list")) {
      const note = s.list && s.list.length ? "" : '<p class="note">No energy-monitoring devices found yet.</p>';
      sections.push(
        head("mdi:format-list-bulleted", "Devices", `<span class="chip t-idle">${s.list ? s.list.length : 0} monitored</span>`) +
          note +
          (s.list && s.list.length ? listHtml(s.list, this._sort.list, s.tz, narrow, this._open) : "")
      );
    }
    if (want("daily")) {
      sections.push(head("mdi:calendar-today", `Today (midnight ${s.tz.split("/")[1] || s.tz} time)`) + tableHtml("daily", s.daily, dailyTotal, this._sort.daily, ""));
    }
    if (want("monthly")) {
      let block =
        head("mdi:calendar-month", `${label} month to date`) +
        tableHtml("monthly", s.monthly, monthTotal, this._sort.monthly, partialMonth ? `Monitoring began partway through ${escapeHtml(label)}: totals cover the recorded part of the month only.` : "");
      if (s.months.length) {
        block += "<h3>Previous completed months</h3>";
        block += '<p class="note">Reconstructed from long-term statistics for the devices and energy sources found today; these are not archived monthly totals, so a device removed or disabled since drops out of earlier months.</p>';
        block += '<div class="scroll"><table><thead><tr><th>Month</th><th>kWh</th><th class="c-off">Off-peak $</th><th class="c-peak">Peak $</th><th>Total $</th></tr></thead><tbody>';
        for (const m of [...s.months].reverse()) {
          block += `<tr><td>${escapeHtml(m.full)}${m.partial ? ' <span class="part">partial</span>' : ""}</td><td>${fmtKwh(m.total.kwh)}</td><td class="c-off">${fmtMoney(m.total.offCost, m.total.assumed)}</td><td class="c-peak">${fmtMoney(m.total.peakCost, m.total.assumed)}</td><td>${fmtMoney(m.total.cost, m.total.assumed)}</td></tr>`;
        }
        block += "</tbody></table></div>";
      } else {
        block += '<p class="note">No completed month of statistics yet: history appears after the first month rollover (or as soon as earlier statistics exist).</p>';
      }
      sections.push(block);
    }
    if (want("history")) {
      let block = head("mdi:chart-timeline-variant", "Monthly history");
      if (s.months.length) {
        block += '<div class="pair"><div><h3>Devices · recorded (kWh)</h3>' + barsSvg(s.months.map((m) => ({ label: m.label, kwh: m.total.kwh, partial: m.partial })), "kwh", "kWh", narrow, true) + '</div><div><h3>Devices · estimated cost</h3>' + barsSvg(s.months.map((m) => ({ label: m.label, cost: m.total.cost, partial: m.partial, assumed: m.total.assumed })), "cost", "$", narrow, true) + "</div></div>";
        block += compared(s.months, narrow);
        block += '<details class="more"><summary>By device (kWh per month)</summary>';
        block += '<div class="scroll"><table><thead><tr><th>Device</th>' + s.months.map((m) => `<th>${escapeHtml(m.label)}</th>`).join("") + "</tr></thead><tbody>";
        for (const d of s.devices) {
          block += `<tr><td>${escapeHtml(d.name)}</td>` + s.months.map((m) => { const row = m.rows.find((r) => r.deviceId === d.deviceId); return `<td>${row && row.data ? row.data.kwh.toFixed(row.data.kwh < 1 ? 3 : 2) : "—"}</td>`; }).join("") + "</tr>";
        }
        block += "</tbody></table></div></details>";
      } else {
        block += '<p class="note">No completed month of statistics yet.</p>';
      }
      sections.push(block);
    }
    this._root.innerHTML = html + sections.join('<div style="height:6px"></div>') + "</ha-card>";
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-device-energy-page>: the whole Device energy view as ONE card for a Home Assistant "panel" view.
 * It lays the parts out itself (balance hero beside a summary column, the Today table and the monthly history
 * underneath) with container queries, so the page does not depend on how many columns Home Assistant's sections
 * grid gives it. The parts are ordinary <thermowatt-device-energy-card> elements sharing one statistics load.
 * ---------------------------------------------------------------------------------------------- */
class ThermowattDeviceEnergyPage extends BaseUi {
  setConfig(config) {
    checkPrices(config);
    const { part, ...rest } = config;
    this._config = rest;
    this._children = null;
    this._built = false;
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config) return;
    if (!this._built) this._build();
    for (const child of this._children || []) child.hass = hass;
  }

  getCardSize() {
    return 24;
  }

  _build() {
    this._built = true;
    const root = this.shadowRoot || this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host{display:block}
      .wrap{container-type:inline-size;width:100%}
      .page{display:grid;gap:16px;max-width:1680px;margin:0 auto;padding:0 0 16px;align-items:start;
        grid-template-columns:repeat(3,minmax(0,1fr));
        grid-template-areas:"balance balance stack" "daily daily history"}
      .balance{grid-area:balance}.stack{grid-area:stack;display:flex;flex-direction:column;gap:16px}
      .daily{grid-area:daily}.history{grid-area:history}
      .page>*{min-width:0}
      @container (max-width:1180px){
        .page{grid-template-columns:repeat(2,minmax(0,1fr));grid-template-areas:"balance balance" "stack stack" "daily daily" "history history"}
        .stack{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}
      }
      @container (max-width:760px){
        .page{grid-template-columns:minmax(0,1fr);grid-template-areas:"balance" "stack" "daily" "history"}
        .stack{display:flex;align-items:stretch}
      }
    </style><div class="wrap"><div class="page">
      <div class="balance"></div><div class="stack"></div><div class="daily"></div><div class="history"></div>
    </div></div>`;
    const slots = { balance: root.querySelector(".balance"), stack: root.querySelector(".stack"), daily: root.querySelector(".daily"), history: root.querySelector(".history") };
    const layout = [["balance", "balance"], ["summary", "stack"], ["week", "stack"], ["list", "daily"], ["history", "history"]];
    this._children = [];
    for (const [part, slot] of layout) {
      const child = document.createElement("thermowatt-device-energy-card");
      try {
        child.setConfig({ ...this._config, part });
      } catch (error) {
        slots[slot].textContent = `Device energy could not be shown: ${error.message}`;
        continue;
      }
      slots[slot].appendChild(child);
      this._children.push(child);
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("thermowatt-device-energy-card")) {
  customElements.define("thermowatt-device-energy-card", ThermowattDeviceEnergyCard);
  if (!customElements.get("thermowatt-device-energy-page")) customElements.define("thermowatt-device-energy-page", ThermowattDeviceEnergyPage);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "thermowatt-device-energy-card",
    name: "Thermowatt device energy",
    description: "Per-device energy and estimated tariff-valued operating cost from long-term statistics",
  });
}

/* ================================================================================================
 * Dashboard refinement layer (December 2026)
 *
 * Shared pieces for the redesigned pages: one palette, a confirmation dialog, recorder history access and a
 * dependency-free chart renderer; then the extra cards built on them (page container, chart, controls, bathroom,
 * doors, weather, attention strip). Everything here is READ ONLY except the controls, which only call the
 * existing authorised actions named in the dashboard configuration, always through a confirmation where the
 * original native tile asked for one.
 * ============================================================================================== */


/* ------------------------------------------------------------------------------------------------
 * Confirmation dialog. A native tile asked "Are you sure?" through Home Assistant's own dialog; the custom
 * cards use this one for the same questions. Cancel is focused first, Escape and the backdrop cancel.
 * ---------------------------------------------------------------------------------------------- */
let confirmationOpen = false;

export async function askConfirm(text, { confirmLabel = "Confirm", cancelLabel = "Cancel", title = "Please confirm" } = {}) {
  return (await askChoice({ title, text, cancelLabel, options: [{ label: confirmLabel }] })) === 0;
}

/** Explain something and offer the possible actions. Resolves to the chosen option's number, or null: nothing is done. */
export function askChoice({ title, text, options = [], cancelLabel = options.length ? "Cancel" : "Close" }) {
  if (confirmationOpen || typeof document === "undefined" || !document.body || !document.body.appendChild) return Promise.resolve(null); // no UI: never act
  return new Promise((resolve) => {
    let previousFocus = document.activeElement;
    while (previousFocus?.shadowRoot?.activeElement) previousFocus = previousFocus.shadowRoot.activeElement;
    const host = document.createElement("div");
    host.setAttribute("data-tw-confirm", "");
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      .back{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
      .box{max-width:420px;width:100%;box-sizing:border-box;max-height:100%;overflow:auto;background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);border-radius:16px;padding:20px 22px;box-shadow:0 12px 40px rgba(0,0,0,.5);border:1px solid var(--divider-color,#444)}
      h2{margin:0 0 8px;font-size:18px;font-weight:600}
      p{margin:0 0 18px;font-size:16px;line-height:1.45;white-space:pre-line;color:var(--primary-text-color,#e1e1e1)}
      .btns{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
      button{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;min-width:96px;padding:0 18px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;font-size:15.5px;font-weight:600}
      button.cancel{background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 10%,transparent);color:var(--primary-text-color,#e1e1e1)}
      button.ok{background:var(--primary-color,#03a9f4);color:var(--text-primary-color,#fff)}
      button.more{border:1px solid var(--divider-color,#555);color:var(--primary-text-color,#e1e1e1)}
      button.bad{background:var(--error-color,#c62828);color:#fff;border:0}
      button:focus-visible{outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
    </style><div class="back" part="backdrop"><div class="box" role="alertdialog" aria-modal="true" aria-labelledby="t" aria-describedby="d"><h2 id="t">${escapeHtml(title)}</h2><p id="d">${escapeHtml(text)}</p><div class="btns"><button class="cancel" data-answer="no">${escapeHtml(cancelLabel)}</button>${options.map((o, i) => `<button class="${i ? "more" : "ok"}${o.tone === "bad" ? " bad" : ""}" data-answer="${i || "yes"}">${escapeHtml(o.label)}</button>`).join("")}</div></div></div>`;
    let done = false;
    const finish = (answer) => {
      if (done) return;
      done = true;
      confirmationOpen = false;
      document.removeEventListener("keydown", onKey, true);
      globalThis.window?.removeEventListener?.("location-changed", onNavigation);
      globalThis.window?.removeEventListener?.("popstate", onNavigation);
      host.remove();
      previousFocus?.focus({ preventScroll: true });
      resolve(answer === true ? 0 : answer === false ? null : answer);
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      } else if (event.key === "Tab") {
        event.preventDefault();
        const all = [...root.querySelectorAll("button")];
        const at = all.indexOf(root.activeElement);
        all[(at + (event.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
      }
    };
    root.addEventListener("click", (event) => {
      const button = event.target && event.target.closest ? event.target.closest("button[data-answer]") : null;
      if (button) finish(button.dataset.answer === "yes" ? true : button.dataset.answer === "no" ? false : Number(button.dataset.answer));
      else if (event.target && event.target.classList && event.target.classList.contains("back")) finish(false);
    });
    const onNavigation = () => finish(false);
    document.addEventListener("keydown", onKey, true);
    globalThis.window?.addEventListener?.("location-changed", onNavigation);
    globalThis.window?.addEventListener?.("popstate", onNavigation);
    document.body.appendChild(host);
    confirmationOpen = true;
    const cancel = root.querySelector && root.querySelector("button.cancel");
    if (cancel && cancel.focus) cancel.focus();
    host.__tw = { finish, root }; // for tests
  });
}

/** Run one authorised action from a card: confirm first when the original tile asked, then call the service once. */
const failureText = (err) => (["service_validation_error", "home_assistant_error"].includes(err?.code) && refusalText(err, "")) || "Home Assistant could not complete this action.";

async function sendDashboardService(card, hass, domain, service, data) {
  try {
    await hass.callService(domain, service, data);
    return true;
  } catch (err) {
    // a refusal with a reason (a wrong time, a relay fault) is said as the controller words it
    toast(card, failureText(err));
    return false;
  }
}

function actionTargetAvailable(hass, action) {
  const state = stateOf(hass, action.entity_id);
  // HA ButtonEntity has an unknown last-pressed time before its first press.
  if (action.domain === "button" && action.service === "press" && action.entity_id.startsWith("button.") && state?.state === "unknown") return true;
  return Boolean(validState(hass, action.entity_id));
}

export async function runAction(hass, action, { card, stillAllowed = () => true } = {}) {
  if (!action || !action.domain || !action.service || !action.entity_id) return false;
  const current = () => card ? card._hass : hass;
  const allowed = () => (!card || card.isConnected) && actionTargetAvailable(current(), action) && stillAllowed();
  if (!allowed()) return false;
  if (action.confirm && !(await askConfirm(action.confirm, { confirmLabel: action.confirm_label || "Confirm" }))) return false;
  if (!allowed()) return false;
  if (action.key) {
    if (isPending(action.key, action.signature)) return false;
    inFlight.set(action.key, { signature: action.signature, until: Date.now() + PENDING_MS });
    if (card) card.hass = card._hass; // show at once that something was sent
  }
  const sent = await sendDashboardService(card, current(), action.domain, action.service, action.data || { entity_id: action.entity_id });
  if (!sent && action.key) {
    inFlight.delete(action.key);
    if (card) card.hass = card._hass;
  }
  return sent;
}

/** The generator turns each native conditional tile into one rule; the first rule whose conditions hold wins. */
export function conditionHolds(hass, cond) {
  if (!cond) return true;
  if (Array.isArray(cond.or)) return cond.or.some((c) => conditionHolds(hass, c));
  const state = (hass.states || {})[cond.entity];
  const value = state?.state ? String(state.state) : "unavailable";
  if (cond.state !== undefined && value !== String(cond.state)) return false;
  if (cond.state_not !== undefined && value === String(cond.state_not)) return false;
  return true;
}

export function pickRule(hass, rules) {
  for (const rule of rules || []) if ((rule.when || []).every((c) => conditionHolds(hass, c))) return rule;
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Recorder history (state changes) with one shared cache: a card never queries per live update.
 * ---------------------------------------------------------------------------------------------- */
let historyCaches = new WeakMap();
const HISTORY_REFRESH_MS = 5 * 60e3;

function secondsOrMs(value) {
  if (typeof value === "number") return value < 1e11 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** Compressed or full history rows -> [{t (ms), s (state text)}], oldest first. */
export function normaliseHistoryRows(rows) {
  const out = [];
  for (const row of rows || []) {
    const t = secondsOrMs(row.lu ?? row.lc ?? row.last_updated ?? row.last_changed);
    const s = row.s ?? row.state;
    if (!Number.isFinite(t) || s === undefined || s === null) continue;
    out.push({ t, s: String(s) });
  }
  return out.sort((a, b) => a.t - b.t);
}

export async function fetchHistory(hass, entityIds, from, to, { refreshMs = HISTORY_REFRESH_MS, now = Date.now() } = {}) {
  const ids = [...new Set(entityIds.filter(Boolean))].sort();
  if (!ids.length) return new Map();
  const session = hass.connection || hass;
  if (!historyCaches.has(session)) historyCaches.set(session, new Map());
  const cache = historyCaches.get(session);
  const key = JSON.stringify([ids, from, to]);
  const hit = cache.get(key);
  if (hit && now - hit.at < refreshMs) return hit.promise;
  for (const [id, entry] of cache) if (now - entry.at >= HISTORY_REFRESH_MS) cache.delete(id);
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  const promise = withTimeout(
    hass.callWS({
      type: "history/history_during_period",
      start_time: new Date(from).toISOString(),
      end_time: new Date(to).toISOString(),
      entity_ids: ids,
      minimal_response: true,
      no_attributes: true,
      significant_changes_only: false,
    })
  ).then((raw) => {
    const map = new Map();
    for (const id of ids) map.set(id, normaliseHistoryRows((raw || {})[id]));
    return map;
  });
  cache.set(key, { at: now, promise });
  promise.catch(() => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
  });
  return promise;
}

export function clearHistoryCache() {
  historyCaches = new WeakMap();
}

const MISSING_TEXT = new Set(["unavailable", "unknown", "none", ""]);

/** State rows -> numeric samples. An unavailable / unknown / non-numeric state is a GAP marker (v = null), never zero. */
export function numericSamples(rows, factor = 1) {
  return rows.map((r) => {
    const text = r.s.trim().toLowerCase();
    const n = MISSING_TEXT.has(text) ? NaN : Number(text);
    return { t: r.t, v: Number.isFinite(n) ? n * factor : null, why: Number.isFinite(n) ? null : text || "unknown" };
  });
}

/**
 * Resample held samples into fixed steps. Each sample holds until the next one, but never longer than `maxHoldMs`
 * (a sensor that stopped reporting is a gap, not a flat line). A bucket's value is the time-weighted mean of the
 * held values it overlaps; a bucket with no valid coverage is null (not zero, not interpolated).
 */
export function resample(samples, from, to, stepMs, { maxHoldMs = 2 * 3600e3 } = {}) {
  const out = [];
  const n = samples.length;
  let i = 0;
  for (let start = from; start < to; start += stepMs) {
    const end = Math.min(start + stepMs, to);
    while (i + 1 < n && samples[i + 1].t <= start) i += 1;
    let sum = 0;
    let covered = 0;
    for (let k = Math.max(0, i - 1); k < n && samples[k].t < end; k += 1) {
      const cur = samples[k];
      if (cur.v === null) continue;
      const holdUntil = Math.min(k + 1 < n ? samples[k + 1].t : Infinity, cur.t + maxHoldMs);
      const a = Math.max(cur.t, start);
      const b = Math.min(holdUntil, end);
      if (b > a) {
        sum += cur.v * (b - a);
        covered += b - a;
      }
    }
    out.push({ t: start + (end - start) / 2, from: start, to: end, v: covered >= (end - start) * 0.25 ? sum / covered : null });
  }
  return out;
}

/** State rows -> intervals [{from, to, state}] clipped to the window; the window before the first row is unknown. */
export function stateIntervals(rows, from, to) {
  const out = [];
  for (let k = 0; k < rows.length; k += 1) {
    const a = Math.max(rows[k].t, from);
    const b = Math.min(k + 1 < rows.length ? rows[k + 1].t : to, to);
    if (b > a) out.push({ from: a, to: b, state: rows[k].s });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Charts. Drawn at the container's real pixel width so text stays 12-13 px on every screen.
 * ---------------------------------------------------------------------------------------------- */
export function niceTicks(min, max, count = 4) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (max - min < 1e-9) return [min - 1, max + 1].map((v) => Math.round(v * 100) / 100);
  const span = max - min;
  const rough = span / Math.max(1, count);
  const pow = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / pow;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * pow;
  const ticks = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) ticks.push(Math.round(v / step) * step + 0); // + 0 turns -0 into 0
  return ticks;
}

/** Axis labels for a window: every 4 h for a day, 6 h for two days, each local midnight for a week or more. */
export function timeTicks(from, to, timeZone = DEFAULT_TIMEZONE) {
  const span = to - from;
  const out = [];
  const stepHours = span <= 26 * HOUR_MS ? 4 : span <= 50 * HOUR_MS ? 6 : 0;
  if (stepHours) {
    for (let t = Math.ceil(from / HOUR_MS) * HOUR_MS; t <= to; t += HOUR_MS) {
      const p = zonedParts(t, timeZone);
      if (p.hour % stepHours === 0 && p.minute === 0) out.push({ t, label: p.hour === 0 && span > 26 * HOUR_MS ? weekdayName(p.weekday) : `${String(p.hour).padStart(2, "0")}:00`, major: p.hour === 0 });
    }
  } else {
    let day = startOfLocalDay(from, timeZone);
    if (day < from) day = shiftDay(day, 1, timeZone);
    const stride = Math.max(1, Math.ceil(span / (86400e3 * 8)));
    for (let k = 0; day <= to; day = shiftDay(day, 1, timeZone), k += 1) if (k % stride === 0) out.push({ t: day, label: weekdayName(zonedParts(day, timeZone).weekday), major: true });
  }
  return out;
}

const weekdayName = (index) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][index] || "";
export const clockLabel = (ms, timeZone = DEFAULT_TIMEZONE) => new Date(ms).toLocaleTimeString("en-AU", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const dayClockLabel = (ms, timeZone = DEFAULT_TIMEZONE) => new Date(ms).toLocaleString("en-AU", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const fmtAxis = (v) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(Math.abs(v) % 1000 ? 1 : 0)}k` : String(Math.round(v * 100) / 100));

/**
 * One lane of a stacked chart. `lane` = {kind:"lines", unit, series:[{key,label,color,type:"line"|"area"|"step",
 * points:[{t,from,to,v}], signed}], min?, max?, height} or {kind:"timeline", series:[{key,label,color,intervals,on}], height}.
 * Returns {svg, plot:{x0,x1}} where the plot area is identical for every lane so the time axes line up exactly.
 */
export function laneSvg(lane, { width, from, to, timeZone = DEFAULT_TIMEZONE, showAxis = false, laneId = "l" }) {
  const padL = 44;
  const padR = 20;
  const x0 = padL;
  const x1 = Math.max(x0 + 40, width - padR);
  const X = (t) => x0 + ((t - from) / (to - from)) * (x1 - x0);
  const axisH = showAxis ? 18 : 0;
  if (lane.kind === "timeline") {
    const rowH = 16;
    const gap = 6;
    const H = lane.series.length * (rowH + gap) + axisH;
    let svg = `<svg class="lane" width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" role="img" aria-label="${escapeHtml(lane.label || "State timeline")}">`;
    lane.series.forEach((s, i) => {
      const y = i * (rowH + gap) + 2;
      svg += `<text x="${x0 - 6}" y="${y + rowH - 4}" text-anchor="end" class="lbl">${escapeHtml(s.label)}</text>`;
      svg += `<rect x="${x0}" y="${y}" width="${x1 - x0}" height="${rowH}" rx="4" class="track"/>`;
      for (const seg of s.intervals) {
        const known = seg.state !== "unavailable" && seg.state !== "unknown";
        const on = String(seg.state) === String(s.on ?? "on");
        const a = X(seg.from);
        const w = Math.max(1.5, X(seg.to) - a);
        if (!known) svg += `<rect x="${a.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${rowH}" class="gap"><title>${escapeHtml(s.label)}: no data</title></rect>`;
        else if (on) svg += `<rect x="${a.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${rowH}" rx="3" fill="${paletteColour(s.color)}"><title>${escapeHtml(s.label)}: ${escapeHtml(s.onLabel || "on")} ${clockLabel(seg.from, timeZone)}–${clockLabel(seg.to, timeZone)}</title></rect>`;
      }
    });
    if (showAxis) svg += axisSvg(x0, x1, X, from, to, timeZone, H - 4, 0);
    return { svg: `${svg}</svg>`, plot: { x0, x1 }, height: H };
  }
  const plotH = lane.height || 96;
  const top = 8;
  const H = plotH + top + 6 + axisH;
  const all = lane.series.flatMap((s) => s.points.filter((p) => p.v !== null).map((p) => p.v));
  let min = lane.min !== undefined ? lane.min : all.length ? Math.min(...all) : 0;
  let max = lane.max !== undefined ? lane.max : all.length ? Math.max(...all) : 1;
  if (lane.zero !== false && lane.min === undefined) min = Math.min(min, 0);
  if (lane.zero !== false && lane.max === undefined) max = Math.max(max, 0);
  if (max - min < 1e-9) max = min + 1;
  const pad = lane.min === undefined || lane.max === undefined ? (max - min) * 0.06 : 0;
  if (lane.min === undefined) min -= lane.zero !== false && min === 0 ? 0 : pad;
  if (lane.max === undefined) max += pad;
  const ticks = niceTicks(min, max, plotH >= 110 ? 4 : 3);
  const lo = Math.min(min, ticks[0]);
  const hi = Math.max(max, ticks[ticks.length - 1]);
  const Y = (v) => top + (1 - (v - lo) / (hi - lo)) * plotH;
  const zeroY = lo < 0 && hi > 0 ? Y(0) : null;
  let svg = `<svg class="lane" width="${width}" height="${H}" viewBox="0 0 ${width} ${H}" role="img" aria-label="${escapeHtml(lane.label || "Chart")}"><defs><clipPath id="${laneId}-up"><rect x="${x0}" y="${top}" width="${x1 - x0}" height="${(zeroY === null ? Y(lo) : zeroY) - top}"/></clipPath><clipPath id="${laneId}-dn"><rect x="${x0}" y="${zeroY === null ? Y(lo) : zeroY}" width="${x1 - x0}" height="${top + plotH - (zeroY === null ? Y(lo) : zeroY)}"/></clipPath></defs>`;
  for (const v of ticks) {
    const y = Y(v);
    if (y < top - 1 || y > top + plotH + 1) continue;
    svg += `<line x1="${x0}" x2="${x1}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="grid${v === 0 ? " zero" : ""}"/><text x="${x0 - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="lbl">${fmtAxis(v)}</text>`;
  }
  svg += `<text x="4" y="${top + 2}" class="unit">${escapeHtml(lane.unit || "")}</text>`;
  // gap bands: where any series has no data the plot says so instead of drawing a line through it
  const first = lane.series[0];
  if (first) {
    for (const p of first.points) {
      if (p.v === null) svg += `<rect x="${X(p.from).toFixed(1)}" y="${top}" width="${Math.max(0.8, X(p.to) - X(p.from)).toFixed(1)}" height="${plotH}" class="gap"/>`;
    }
  }
  for (const s of lane.series) {
    const color = paletteColour(s.color);
    const runs = [];
    let run = [];
    for (const p of s.points) {
      if (p.v === null) {
        if (run.length) runs.push(run);
        run = [];
      } else run.push(p);
    }
    if (run.length) runs.push(run);
    const pathFor = (pts, close) => {
      if (!pts.length) return "";
      const step = s.type === "step";
      let d = `M${X(pts[0].from).toFixed(1)} ${Y(pts[0].v).toFixed(1)}`;
      for (const p of pts) d += step ? ` L${X(p.from).toFixed(1)} ${Y(p.v).toFixed(1)} L${X(p.to).toFixed(1)} ${Y(p.v).toFixed(1)}` : ` L${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`;
      if (!close) return d;
      const base = Y(Math.max(lo, Math.min(hi, 0)));
      return `${d} L${X(pts[pts.length - 1].to).toFixed(1)} ${base.toFixed(1)} L${X(pts[0].from).toFixed(1)} ${base.toFixed(1)} Z`;
    };
    for (const pts of runs) {
      if (s.type === "area" && s.signed) {
        const area = pathFor(pts, true);
        svg += `<path d="${area}" fill="${paletteColour(s.positiveColor || "import")}" opacity=".5" clip-path="url(#${laneId}-up)"/><path d="${area}" fill="${paletteColour(s.negativeColor || "export")}" opacity=".5" clip-path="url(#${laneId}-dn)"/>`;
        svg += `<path d="${pathFor(pts, false)}" fill="none" stroke="${paletteColour(s.positiveColor || "import")}" stroke-width="1.6" clip-path="url(#${laneId}-up)"/><path d="${pathFor(pts, false)}" fill="none" stroke="${paletteColour(s.negativeColor || "export")}" stroke-width="1.6" clip-path="url(#${laneId}-dn)"/>`;
      } else {
        if (s.type === "area") svg += `<path d="${pathFor(pts, true)}" fill="${color}" opacity=".28"/>`;
        svg += `<path d="${pathFor(pts, false)}" fill="none" stroke="${color}" stroke-width="${s.type === "area" ? 1.6 : 2}" stroke-linejoin="round" stroke-linecap="round"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
        if (pts.length === 1) svg += `<circle cx="${X(pts[0].t).toFixed(1)}" cy="${Y(pts[0].v).toFixed(1)}" r="2.5" fill="${color}"/>`;
      }
    }
  }
  if (showAxis) svg += axisSvg(x0, x1, X, from, to, timeZone, H - 4, top + plotH);
  return { svg: `${svg}</svg>`, plot: { x0, x1 }, height: H, lo, hi };
}

function axisSvg(x0, x1, X, from, to, timeZone, labelY, lineY) {
  let svg = "";
  for (const tick of timeTicks(from, to, timeZone)) {
    const x = X(tick.t);
    if (x < x0 - 1 || x > x1 + 1) continue;
    svg += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${lineY}" y2="${lineY + 4}" class="tick"/><text x="${x.toFixed(1)}" y="${labelY}" text-anchor="middle" class="lbl${tick.major ? " major" : ""}">${escapeHtml(tick.label)}</text>`;
  }
  return svg;
}

export const CHART_CSS = `
  .lanes{position:relative}
  .lane{display:block;max-width:100%}
  .lane .lbl{font-size:11.5px;fill:var(--secondary-text-color,#9b9b9b)}
  .lane .lbl.major{fill:var(--primary-text-color,#e1e1e1);font-weight:600}
  .lane .unit{font-size:12px;font-weight:600;fill:var(--secondary-text-color,#9b9b9b)}
  .lane .grid{stroke:var(--divider-color,#3a3a3a);stroke-width:1}
  .lane .grid.zero{stroke:var(--secondary-text-color,#9b9b9b);stroke-width:1.2}
  .lane .tick{stroke:var(--secondary-text-color,#9b9b9b);stroke-width:1}
  .lane .track{fill:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 8%,transparent)}
  .lane .gap{fill:color-mix(in srgb,var(--secondary-text-color,#9b9b9b) 20%,transparent)}
  .cross{position:absolute;top:0;bottom:0;width:0;border-left:1px dashed var(--secondary-text-color,#9b9b9b);pointer-events:none;display:none}
  .tip{position:absolute;z-index:3;pointer-events:none;display:none;min-width:130px;max-width:220px;padding:8px 10px;border-radius:10px;font-size:12.5px;line-height:1.4;background:color-mix(in srgb,var(--card-background-color,#1c1c1c) 94%,#fff);border:1px solid var(--divider-color,#444);box-shadow:0 4px 16px rgba(0,0,0,.4);color:var(--primary-text-color,#e1e1e1)}
  .tip b{display:block;margin-bottom:2px;font-weight:600}
  .tip i{display:inline-block;width:9px;height:9px;border-radius:3px;margin-right:6px;vertical-align:-1px}
  .legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12.5px;color:var(--secondary-text-color)}
  .legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}
`;

/**
 * Lay the lanes of one chart out with a shared time axis and a crosshair tooltip. `lanes` already hold resampled
 * points; the returned html is one block, `readout(t)` gives the tooltip rows for a time.
 */
export function stackedChart(lanes, { width, from, to, timeZone = DEFAULT_TIMEZONE, idPrefix = "c" }) {
  let html = '<div class="lanes">';
  const info = [];
  lanes.forEach((lane, i) => {
    const drawn = laneSvg(lane, { width, from, to, timeZone, showAxis: i === lanes.length - 1, laneId: `${idPrefix}${i}` });
    html += drawn.svg;
    info.push(drawn);
  });
  html += '<div class="cross"></div><div class="tip" role="status"></div></div>';
  const plot = info[0] ? info[0].plot : { x0: 44, x1: width - 20 };
  const readout = (t) => {
    const rows = [];
    for (const lane of lanes) {
      if (lane.kind === "timeline") {
        for (const s of lane.series) {
          const seg = s.intervals.find((x) => t >= x.from && t < x.to);
          const text = !seg || seg.state === "unavailable" || seg.state === "unknown" ? "no data" : String(seg.state) === String(s.on ?? "on") ? s.onLabel || "on" : s.offLabel || "off";
          rows.push({ color: paletteColour(s.color), label: s.label, value: text });
        }
        continue;
      }
      for (const s of lane.series) {
        const p = s.points.find((x) => t >= x.from && t < x.to);
        rows.push({ color: paletteColour(s.signed ? (p && p.v < 0 ? s.negativeColor || "export" : s.positiveColor || "import") : s.color), label: s.label, value: !p || p.v === null ? "no data" : `${s.format ? s.format(p.v) : Math.round(p.v * 10) / 10} ${lane.unit || ""}`.trim() });
      }
    }
    return rows;
  };
  return { html, plot, readout };
}

/** Wire the crosshair / tooltip of a stackedChart block inside `container` (idempotent per render). */
export function attachChartHover(container, chart, { from, to, timeZone = DEFAULT_TIMEZONE }) {
  const wrap = container.querySelector(".lanes");
  if (!wrap || !chart) return;
  const cross = wrap.querySelector(".cross");
  const tip = wrap.querySelector(".tip");
  const hide = () => {
    cross.style.display = "none";
    tip.style.display = "none";
  };
  const move = (event) => {
    const rect = wrap.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (x < chart.plot.x0 || x > chart.plot.x1) return hide();
    const t = from + ((x - chart.plot.x0) / (chart.plot.x1 - chart.plot.x0)) * (to - from);
    cross.style.display = "block";
    cross.style.left = `${x}px`;
    tip.innerHTML = `<b>${escapeHtml(dayClockLabel(t, timeZone))}</b>${chart.readout(t).map((r) => `<div><i style="background:${r.color}"></i>${escapeHtml(r.label)}: ${escapeHtml(r.value)}</div>`).join("")}`;
    tip.style.display = "block";
    const tipW = tip.offsetWidth || 160;
    tip.style.left = `${Math.min(Math.max(4, x + 12), Math.max(4, rect.width - tipW - 4))}px`;
    tip.style.top = "4px";
  };
  wrap.onpointermove = move;
  wrap.onpointerdown = move;
  wrap.onpointerleave = hide;
}

/* ------------------------------------------------------------------------------------------------
 * Base class for the cards below: one shadow root, a width watcher, and a render key so an unchanged model
 * touches no DOM (focus, scroll and hover survive Home Assistant's frequent state pushes).
 * ---------------------------------------------------------------------------------------------- */
class TwBase extends BaseUi {
  _shadow() {
    if (!this._r) this._r = this.shadowRoot || this.attachShadow({ mode: "open" });
    return this._r;
  }

  _watchWidth(callback) {
    if (typeof ResizeObserver === "undefined" || this._ro) return;
    this._ro = new ResizeObserver((entries) => {
      const width = Math.round(entries[0].contentRect.width);
      if (width !== this._w) {
        this._w = width;
        callback(width);
      }
    });
    this._ro.observe(this);
  }

  disconnectedCallback() {
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
  }

  _paint(key, html) {
    if (key === this._key) return false;
    this._key = key;
    this._shadow().innerHTML = html;
    return true;
  }
}

const moreInfo = (host, entityId) => host.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));

/** Compact density used by every redesigned card. Titles 13 px, body 14.5-16 px, numbers 28-44 px. */
const COMPACT_CSS = `
  :host{display:block;min-width:0}
  *{box-sizing:border-box}
  ha-card{display:flex;flex-direction:column;gap:12px;padding:14px 16px 16px;container-type:inline-size;overflow:hidden;${PALETTE_CSS}
    --tw-ok:var(--success-color,#43a047);--tw-warn:var(--warning-color,#fb8c00);--tw-bad:var(--error-color,#e53935);--tw-info:var(--primary-color,#03a9f4);--tw-idle:var(--secondary-text-color,#9e9e9e)}
  ha-card.fill{height:100%}
  .t-ok{--tw-tone:var(--tw-ok)}.t-warn{--tw-tone:var(--tw-warn)}.t-bad{--tw-tone:var(--tw-bad)}.t-info{--tw-tone:var(--tw-info)}.t-idle{--tw-tone:var(--tw-idle)}
  .head{display:flex;align-items:center;gap:10px;min-height:26px}
  .head ha-icon{--mdc-icon-size:20px;color:var(--primary-color);flex:none}
  .title{flex:1;min-width:0;font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--secondary-text-color);overflow-wrap:anywhere}
  .chip{display:inline-flex;align-items:center;gap:6px;padding:3px 11px;border-radius:999px;font-size:13px;font-weight:500;white-space:nowrap;color:var(--tw-tone,var(--tw-idle));background:color-mix(in srgb,var(--tw-tone,var(--tw-idle)) 16%,transparent)}
  .chips{display:flex;flex-wrap:wrap;gap:6px}
  .note{margin:0;font-size:13.5px;line-height:1.45;color:var(--secondary-text-color)}
  .note b{color:var(--primary-text-color)}
  .big{font-size:clamp(30px,9cqw,44px);font-weight:500;line-height:1;letter-spacing:-.02em;font-variant-numeric:tabular-nums;color:var(--primary-text-color);white-space:nowrap}
  .big .unit{font-size:.42em;font-weight:400;color:var(--secondary-text-color);margin-left:.15em;letter-spacing:0}
  .lab{font-size:13px;color:var(--secondary-text-color)}
  .kv{display:flex;justify-content:space-between;align-items:baseline;gap:14px;padding:7px 0;border-top:1px solid var(--divider-color,#3a3a3a);font-size:14.5px}
  .kv:first-of-type{border-top:0}
  .kv .k{color:var(--secondary-text-color);flex:none}
  .kv .v{font-weight:500;text-align:right;min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums;color:var(--primary-text-color)}
  .kv .v.t-ok,.kv .v.t-warn,.kv .v.t-bad,.kv .v.t-info{color:var(--tw-tone)}
  button.act{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:10px;min-height:46px;padding:7px 12px;border-radius:12px;min-width:0;width:100%;
    background:color-mix(in srgb,var(--tw-tone,var(--primary-text-color)) 11%,transparent);border:1px solid color-mix(in srgb,var(--tw-tone,var(--primary-text-color)) 22%,transparent);color:var(--primary-text-color)}
  button.act:hover{background:color-mix(in srgb,var(--tw-tone,var(--primary-color)) 20%,transparent)}
  button.act:focus-visible{outline:2px solid var(--primary-color);outline-offset:1px}
  button.act[disabled]{cursor:default;opacity:.62;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);border-color:transparent}
  button.act ha-icon{--mdc-icon-size:22px;flex:none;color:var(--tw-tone,var(--secondary-text-color))}
  button.act .tx{min-width:0;display:flex;flex-direction:column}
  button.act .n{font-size:15px;font-weight:600;line-height:1.2;overflow:hidden;text-overflow:ellipsis}
  button.act .s{font-size:13px;color:var(--secondary-text-color);line-height:1.25}
  details.more summary{list-style:none;cursor:pointer;font-size:13.5px;color:var(--secondary-text-color);min-height:32px;display:flex;align-items:center;gap:6px}
  details.more summary::-webkit-details-marker{display:none}
  details.more summary::before{content:"▸";display:inline-block;width:.9em;color:var(--secondary-text-color)}
  details.more[open] summary::before{content:"▾"}
  details.more[open] summary{margin-bottom:6px}
`;

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-chart-card>: compact history. Lanes (numeric, each with its own unit and axis, or an on/off timeline)
 * share one time axis, so humidity, temperature and relay state line up exactly. Gaps are drawn as gaps.
 *   hours | window:"today" | lanes:[{kind:"lines",label,unit,height,min,max,zero,series:[{entity,label,color,type,
 *   factor,signed,maxHoldMs}]},{kind:"timeline",series:[{entity,label,color,on,onLabel,offLabel}]}] | forecast:{...}
 * ---------------------------------------------------------------------------------------------- */
export function chartWindow(config, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  if (config.window === "today") {
    const from = startOfLocalDay(now, timeZone);
    return { from, to: shiftDay(from, 1, timeZone), until: Math.min(now, shiftDay(from, 1, timeZone)) };
  }
  const step = 5 * 60e3;
  const to = Math.ceil(now / step) * step;
  return { from: to - (config.hours || 24) * HOUR_MS, to, until: now };
}

export function forecastPoints(state, spec = {}) {
  const attrs = (state && state.attributes) || {};
  const rows = attrs[spec.attribute || "forecasts"];
  if (!Array.isArray(rows)) return null;
  const unit = String(attrs.unit_of_measurement || "").toLowerCase();
  const factor = unit === "kw" ? 1000 : unit === "w" ? 1 : null;
  if (factor === null) return null;
  const out = [];
  for (const row of rows) {
    const t = Date.parse(row && row.date);
    const key = spec.key && row && spec.key in row ? spec.key : Object.keys(row || {}).find((k) => k !== "date");
    const v = Number(row && key ? row[key] : NaN);
    if (!Number.isFinite(t) || !Number.isFinite(v) || v < 0) continue;
    out.push({ t, v: v * factor });
  }
  return out.length >= 2 ? out : null;
}

class ThermowattChartCard extends TwBase {
  setConfig(config) {
    if (!config || !Array.isArray(config.lanes) || !config.lanes.length) throw new Error("lanes are required");
    this._config = { timezone: DEFAULT_TIMEZONE, hours: 24, refresh_minutes: 5, ...config };
    this._key = null;
    this._data = null;
    this._loadedAt = 0;
    this._error = null;
  }

  connectedCallback() {
    this._watchWidth(() => this._render());
    this._ensure();
  }

  set hass(hass) {
    this._hass = hass;
    this._ensure();
    if (this._config && this._forecastEntities().length) this._render();
  }

  getCardSize() {
    return 3;
  }

  _entities() {
    const ids = [];
    for (const lane of this._config.lanes) for (const s of lane.series || []) if (s.entity && !s.forecast) ids.push(s.entity);
    return ids;
  }

  _forecastEntities() {
    const ids = [];
    for (const lane of this._config.lanes) for (const s of lane.series || []) if (s.entity && s.forecast) ids.push(s.entity);
    return ids;
  }

  async _ensure() {
    const c = this._config;
    if (!c || !this._hass || this._loading || typeof this._hass.callWS !== "function") return;
    if (this._loadedAt && Date.now() - this._loadedAt < c.refresh_minutes * 60e3) return;
    if (this._retryAt && Date.now() < this._retryAt) return;
    this._loading = true;
    const win = chartWindow(c, Math.floor(Date.now() / 60e3) * 60e3, c.timezone);
    try {
      const map = await fetchHistory(this._hass, this._entities(), win.from, win.until);
      if (this._config !== c) return;
      this._data = { win, map };
      this._loadedAt = Date.now();
      this._error = null;
      this._retryAt = 0;
    } catch (error) {
      this._error = String(error && error.message ? error.message : error);
      this._retryAt = Date.now() + 60e3;
    } finally {
      this._loading = false;
      this._key = null;
      this._render();
    }
  }

  _lanes(win) {
    const c = this._config;
    const span = win.to - win.from;
    const step = span <= 26 * HOUR_MS ? 5 * 60e3 : span <= 50 * HOUR_MS ? 10 * 60e3 : HOUR_MS;
    const lanes = [];
    for (const lane of c.lanes) {
      if (lane.kind === "timeline") {
        lanes.push({
          ...lane,
          series: lane.series.map((s) => ({ ...s, intervals: stateIntervals((this._data.map.get(s.entity) || []).map((r) => ({ ...r })), win.from, win.until) })),
        });
        continue;
      }
      const series = lane.series.map((s) => {
        if (s.forecast) {
          const pts = forecastPoints(this._hass && this._hass.states ? this._hass.states[s.entity] : null, s.forecast);
          const points = pts ? pts.filter((p) => p.t >= win.from && p.t <= win.to).map((p, i, all) => ({ t: p.t, from: p.t, to: all[i + 1] ? all[i + 1].t : p.t + 30 * 60e3, v: p.v * (s.factor ?? 1) })) : [];
          return { ...s, type: "step", points };
        }
        const rows = this._data.map.get(s.entity) || [];
        const hold = s.maxHoldMs === undefined ? lane.maxHoldMs ?? Infinity : s.maxHoldMs;
        const points = resample(numericSamples(rows, s.factor ?? 1), win.from, win.until, step, { maxHoldMs: hold });
        return { ...s, points };
      });
      lanes.push({ ...lane, series });
    }
    return lanes;
  }

  _render() {
    const c = this._config;
    if (!c) return;
    const width = Math.max(240, Math.round((this.clientWidth || this._w || 360) - 32));
    const head = `<div class="head">${c.icon ? iconHtml(c.icon) : ""}<div class="title">${escapeHtml(c.title || "")}</div>${c.badge ? `<span class="chip t-idle">${escapeHtml(c.badge)}</span>` : ""}</div>`;
    let body;
    let chart = null;
    let win = null;
    if (this._error && !this._data) body = `<p class="note">History is unavailable (${escapeHtml(this._error)}). The rest of the dashboard is unaffected.</p>`;
    else if (!this._data) body = '<p class="note">Loading history…</p>';
    else {
      win = this._data.win;
      const lanes = this._lanes(win);
      chart = stackedChart(lanes, { width, from: win.from, to: win.to, timeZone: c.timezone, idPrefix: `ch${Math.abs(hashText(JSON.stringify(c.lanes))) % 9999}` });
      const legend = lanes
        .filter((l) => l.kind !== "timeline")
        .flatMap((l) => l.series.map((s) => `<span><i style="background:${s.signed ? `linear-gradient(90deg,${paletteColour(s.positiveColor || "import")} 50%,${paletteColour(s.negativeColor || "export")} 50%)` : paletteColour(s.color)}"></i>${escapeHtml(s.label)}${s.signed ? " (import +, export −)" : ""}</span>`));
      body = chart.html + (legend.length ? `<div class="legend">${legend.join("")}</div>` : "");
      if (this._error) body += `<p class="note">Latest refresh failed (${escapeHtml(this._error)}); showing history loaded earlier.</p>`;
      if (c.note) body += `<p class="note">${escapeHtml(c.note)}</p>`;
    }
    const forecastStamp = this._forecastEntities().map((id) => {
      const st = this._hass?.states?.[id];
      return st ? `${st.last_updated || st.last_changed || ""}:${st.state}` : "";
    }).join(",");
    const painted = this._paint(`${width}|${this._loadedAt}|${this._error}|${forecastStamp}`, `<ha-card class="fill"><style>${COMPACT_CSS}${CHART_CSS}</style>${head}${body}</ha-card>`);
    if (painted && chart) attachChartHover(this._shadow(), chart, { from: win.from, to: win.to, timeZone: c.timezone });
  }
}

const hashText = (text) => {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
};

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-page>: the generic page container. Child cards are created once and moved between a wide, a medium
 * and a narrow column layout as the available WIDTH changes (not the screen's resolution), so each card keeps
 * its own height and the reading order stays sensible. Children may be any Thermowatt card or a native card.
 *   cards:{id:{type,...}}  layouts:{wide:{top:[ids],columns:[[ids]]},mid:{...},narrow:{...}}  breakpoints:{wide,mid}
 * ---------------------------------------------------------------------------------------------- */
export function dailyMeterEnergy(buckets, now, timeZone = DEFAULT_TIMEZONE) {
  const rec = recordedHours(buckets);
  const compiled = Math.floor((now - COMPILE_LAG_MS) / HOUR_MS) * HOUR_MS;
  return Array.from({ length: 7 }, (_, index) => {
    const from = shiftDay(now, index - 6, timeZone);
    const to = shiftDay(now, index - 5, timeZone);
    const expected = hoursBetween(from, Math.min(to, compiled));
    const valid = expected.filter((hour) => usableHour(rec, hour));
    return {
      label: new Date(from).toLocaleDateString("en-AU", { timeZone, weekday: "short" }),
      kwh: valid.length ? valid.reduce((sum, hour) => sum + rec.present.get(hour), 0) : null,
      partial: compiled < to || valid.length < expected.length,
    };
  });
}

// Recorder history only. Keep the permission, command and meter time lines independent.
function previousReading(rows, time) {
  let lo = 0;
  let hi = rows?.length || 0;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].t <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo ? rows[lo - 1] : null;
}

function reading(rows, t, age = Infinity) {
  const r = previousReading(rows, t);
  if (!r || t - r.t > age || !String(r.s).trim()) return null;
  return num(Number(r.s));
}

/** A recorder boundary may repeat an already active session. Count transitions only.
 * ACTIVE can also be an adoption after restart, or permission for ordinary 62° heating. */
export function boostWindows(series, from, to) {
  const all = [];
  const at = (k, t) => previousReading(series[k], t)?.s;
  const state = (t) => at("status", t)?.toUpperCase();
  const valid = (t) => state(t) === "ACTIVE" && at("operating", t) === "automatic" &&
    at("wanted", t) === "storage" && at("mode", t) === "Manual" && reading(series.target, t) === 70;
  const points = new Set([from, to]);
  for (const key of ["status", "operating", "wanted", "mode", "target"]) {
    for (const { t } of series[key] || []) if (t > from && t < to) points.add(t);
  }
  // A short target/mode dropout splits metering coverage but cannot create
  // another activation. One submission can confirm at most one transition.
  const starts = new Set();
  const submissions = new Set();
  let open = null;
  for (const t of [...points].sort((a, b) => a - b)) {
    if (t < to && valid(t)) {
      if (open) continue;
      const status = previousReading(series.status, t);
      const before = state(status.t - 0.001);
      const started = status.t >= from && t - status.t < 5000 && !starts.has(status.t) &&
        ["WAITING", "STOPPING", "COOLDOWN"].includes(before);
      if (started) starts.add(status.t);
      const command = previousReading(series.command, t + 3000);
      const sent = Date.parse(at("sent", t + 3000));
      const confirmed = started && command?.s.startsWith("Manual:70@") && Math.abs(command.t - t) <= 3000 &&
        sent <= t && t - sent < 10 * 60e3 && !submissions.has(sent) && at("result", t + 3000) === "confirmed";
      if (confirmed) submissions.add(sent);
      open = { from: t, started, confirmed: Boolean(confirmed) };
    } else if (open) {
      all.push({ ...open, to: t });
      open = null;
    }
  }
  return all;
}

/** Allocate the dedicated counter's minute deltas in proportion to measured element
 * watt-seconds within each interval. Never assign standby energy or whole-home PV.
 * Net import meets the marginal heater load first. Solar cannot exceed concurrent PV. */
export function boostMeter(series, from, to, cfg) {
  const energy = series.energy || [];
  const totals = { seconds: 0, kwh: 0, solar: 0, grid: 0, benefit: 0 };
  let covered = 0;
  let priced = Boolean(cfg.tariff);
  let split = cfg.batteryFree === true;
  const price = ratesAt(from, cfg.rates, cfg.timezone);
  const feed = ratesAt(from, cfg.exportRates, cfg.timezone);
  if (!price || !feed || price.assumed || feed.assumed) priced = false;
  for (let i = 1; i < energy.length; i += 1) {
    const a = energy[i - 1].t;
    const b = energy[i].t;
    if (b <= from || a >= to || b <= a) continue;
    const start = reading(energy, a);
    const end = reading(energy, b);
    if (start === null || end === null || start < 0 || end < start) return null;
    const delta = (end - start) * cfg.energyFactor;
    // An unchanged standby counter may be silent for minutes. Never bridge missing heating.
    if (b - a > 180e3 && (b - a > 600e3 || delta > 0.0001)) return null;
    const edges = new Set([a, b, Math.max(a, from), Math.min(b, to)]);
    for (const key of ["power", "grid", "pv"]) {
      for (const row of series[key] || []) if (row.t > a && row.t < b) edges.add(row.t);
    }
    let wattMs = 0;
    const slices = [];
    let last = a;
    for (const t of [...edges].sort((x, y) => x - y).slice(1)) {
      const raw = reading(series.power, last);
      if (raw === null || raw < 0) return null;
      const watts = raw * cfg.powerFactor;
      const duration = t - last;
      if (last >= from && t <= to) covered += duration;
      // Intermediate readings during relay transitions are ambiguous. The counter
      // cross-check below rejects sustained disagreement and silent power outages.
      if (watts >= 2000) {
        if (b - a > 180e3 || delta <= 0) return null;
        wattMs += watts * duration;
        if (last >= from && t <= to) slices.push({ t: last, watts, duration });
      }
      last = t;
    }
    if (!Number.isFinite(delta) || !Number.isFinite(wattMs) || Math.abs(wattMs / 3.6e9 - delta) > 0.012 + delta * 0.15 ||
        (!wattMs && delta > 0.005)) return null;
    for (const slice of slices) {
      const { t, watts, duration } = slice;
      const kwh = delta * watts * duration / wattMs;
      totals.seconds += duration / 1000;
      totals.kwh += kwh;
      const grid = reading(series.grid, t + duration - 1, 90e3);
      const pv = reading(series.pv, t + duration - 1, 90e3);
      if (grid === null || pv === null || pv < 0 || !cfg.gridFactor || !cfg.pvFactor) {
        split = false;
        continue;
      }
      const imported = Math.min(watts, Math.max(0, grid * cfg.gridFactor * (cfg.exportPositive ? -1 : 1)));
      // Unsynchronised samples can leave a residual. Keep that portion unattributed.
      const solarKwh = kwh * Math.min(watts - imported, pv * cfg.pvFactor) / watts;
      const gridKwh = kwh * imported / watts;
      totals.solar += solarKwh;
      totals.grid += gridKwh;
      if (priced) {
        const period = tariffAt(t, cfg.tariff, cfg.timezone);
        // Value only the attributed portion. The alternative is the same energy off peak.
        totals.benefit += solarKwh * (price.offpeak - feed[period]) + gridKwh * (price.offpeak - price[period]);
      }
    }
  }
  if (!covered || Math.abs(covered - (to - from)) > 1 || !(cfg.energyFactor > 0 && cfg.powerFactor > 0)) return null;
  totals.unassigned = Math.max(0, totals.kwh - totals.solar - totals.grid);
  if (totals.unassigned > 0.001) priced = false;
  if (!split || totals.unassigned > 0.05 * totals.kwh) {
    totals.unassigned = null;
    totals.solar = totals.grid = null;
    priced = false;
  }
  if (!priced || !Number.isFinite(totals.benefit)) totals.benefit = null;
  return totals;
}

export function boostDays(series, windows, now, cfg) {
  const tz = cfg.timezone;
  return Array.from({ length: 8 }, (_, i) => {
    const from = shiftDay(now, -i, tz);
    const to = Math.min(shiftDay(now, 1 - i, tz), now);
    const label = i === 0 ? "Today" : i === 1 ? "Yesterday" : new Date(from).toLocaleDateString("en-AU", { timeZone: tz, day: "numeric", month: "short" });
    const during = (r) => r.t >= from && r.t < to;
    const day = windows.filter((r) => r.to > from && r.from < to);
    const starts = day.filter((r) => r.from >= from && r.started);
    const wanted = (series.wanted || []).filter(during).some((r) => r.s === "storage") || previousReading(series.wanted, from)?.s === "storage";
    const controls = ["status", "wanted", "operating", "mode", "target"];
    const missingConfirmation = (t) => previousReading(series.status, t)?.s.toUpperCase() === "ACTIVE" &&
      previousReading(series.wanted, t)?.s === "storage" &&
      previousReading(series.operating, t)?.s === "automatic" &&
      (reading(series.target, t) === null || MISSING_TEXT.has((previousReading(series.mode, t)?.s || "").toLowerCase()));
    const gap = missingConfirmation(from) || controls.some((key) =>
      series[key]?.some((r) => during(r) && missingConfirmation(r.t)));
    const history = !gap && ["status", "wanted", "operating"].every((key) => {
      const ok = (r) => r && !MISSING_TEXT.has(r.s.toLowerCase());
      return ok(previousReading(series[key], from)) && !series[key].some((r) => during(r) && !ok(r));
    });
    const temps = (series.temp || []).filter(during).map((r) => reading(series.temp, r.t)).filter((x) => x !== null && x >= 0 && x <= 100);
    const active = day.length > 0;
    const parts = day.map((win) => boostMeter(win.meter || {}, Math.max(win.from, from), Math.min(win.to, to), cfg));
    const total = (key) => active && !gap && parts.every((p) => Number.isFinite(p?.[key])) ? parts.reduce((n, p) => n + p[key], 0) : null;
    const observed = Boolean(previousReading(series.status, to - 1));
    return { label, history, observed, active, wanted, starts: starts.length, confirmed: starts.filter((r) => r.confirmed).length,
      high: temps.length ? Math.max(...temps) : null, seconds: total("seconds"), kwh: total("kwh"), solar: total("solar"), grid: total("grid"), unassigned: total("unassigned"), benefit: total("benefit") };
  });
}

async function loadBoost(hass, cfg, now) {
  const from = shiftDay(now, -7, cfg.timezone) - HOUR_MS;
  const readSeries = async (names, a, b) => {
    const rows = await fetchHistory(hass, names.map((k) => cfg[k]), a, b);
    return Object.fromEntries(names.map((k) => [k, rows.get(cfg[k]) || []]));
  };
  const series = await readSeries(["status", "wanted", "operating", "target", "mode", "command", "result", "sent", "temp"], from, now);
  const windows = boostWindows(series, from, now);
  // Fetch fast-changing readings only around actual sessions. Bound requests even if a
  // faulty source chatters. A failed detail load does not erase the activation record.
  for (const win of windows.slice(-16)) {
    try {
      win.meter = await readSeries(["power", "energy", "grid", "pv"], win.from - 180e3, Math.min(now, win.to + 180e3));
    } catch { win.meter = null; }
  }
  const unit = (key) => String(hass.states[cfg[key]]?.attributes?.unit_of_measurement || "").toLowerCase();
  const watts = (key) => POWER_UNITS[unit(key)] * 1000;
  const recorded = await withRecordedTariff(hass, cfg);
  const prices = recorded.error ? {} : resolveRates(hass.states, recorded.config, now, cfg.timezone);
  return boostDays(series, windows, now, { ...cfg, ...prices, powerFactor: watts("power"), gridFactor: watts("grid"), pvFactor: watts("pv"), energyFactor: ENERGY_UNITS[unit("energy")] });
}

export function boostHtml(days) {
  const kwh = (v) => v === null ? "—" : fmtKwh(v);
  const money = (v) => v === null ? "—" : fmtMoney(v, false);
  const row = (d) => {
    const count = d.starts ? `${d.starts} start${d.starts === 1 ? "" : "s"}` : d.active ? "Active" : d.wanted ? "Requested" : !d.observed ? "No history" : !d.history ? "No start seen*" : "None recorded";
    const heat = d.seconds === null ? "—" : d.seconds > 0 && d.seconds < 60 ? "<1 min" : `${Math.round(d.seconds / 60)} min`;
    return `<details><summary><b>${escapeHtml(d.label)}</b><span>${count}</span><span>${kwh(d.kwh)}</span></summary>
      <div class="kv">Policy requested boost<b>${d.wanted ? "Yes" : d.history ? "None recorded" : "—"}</b></div>
      <div class="kv">Confirmed boost commands<b>${d.confirmed || (d.starts || !d.history ? "—" : "0 recorded")}</b></div>
      <div class="kv">Element heating (est.)<b>${escapeHtml(heat)}</b></div>
      <div class="kv">Solar / grid (est.)<b>${kwh(d.solar)} / ${kwh(d.grid)}</b></div>
      ${d.unassigned > 0.001 ? `<div class="kv">Unattributed<b>${kwh(d.unassigned)}</b></div>` : ""}
      <div class="kv">Benefit vs off-peak (est.)<b>${money(d.benefit)}</b></div>
      <div class="kv">Day high · bottom<b>${d.high === null ? "—" : `${d.high.toFixed(1)} °C`}</b></div>
      ${!d.history ? '<p class="note">* Partial controller history. Some starts may be missing.</p>' : ""}</details>`;
  };
  return `<h3>Solar boost history · 8 days</h3>${days.slice(0, 2).map(row).join("")}
    <details><summary>Earlier days and method</summary>${days.slice(2).map(row).join("")}
    <p class="note">Recorded automatic 70° sessions only. A session can resume without a new command. Heating time and energy use the dedicated circuit during confirmed sessions. The daily high uses recorded bottom readings all day.</p>
    <p class="note">Estimated split assigns household imports to the heater first, then available solar. Benefit assumes equal off-peak heating instead, less actual tariff costs and lost export credit. It is a scenario, not a measured saving. Gaps, missing prices or unsettled intervals show —. Recorder outages can hide events.</p></details>`;
}


class ThermowattDailyMeterCard extends TwBase {
  setConfig(config) {
    this._config = { timezone: DEFAULT_TIMEZONE, ...config };
    this._retryAt = 0;
    this._boost = null;
    this._error = false;
    this._data = null;
  }

  connectedCallback() {
    this._watchWidth(() => this._render());
  }

  getCardSize() { return 3; }

  set hass(hass) {
    this._hass = hass;
    if (this._config && !this._loading && Date.now() >= this._retryAt) void this._load();
    this._render();
  }

  async _load() {
    const config = this._config;
    const now = Date.now();
    const start = shiftDay(now, -6, config.timezone) - HOUR_MS;
    this._loading = true;
    this._retryAt = now + 300e3;
    if (config.boost && !this._boostLoading) {
      this._boostLoading = true;
      loadBoost(this._hass, { ...config.boost, timezone: config.timezone }, now)
        .then((days) => { if (this._config === config) this._boost = days; })
        .catch(() => { if (this._config === config) this._boost = []; })
        .finally(() => { this._boostLoading = false; this._render(); });
    }
    try {
      const result = await withTimeout(this._hass.callWS({
        type: "recorder/statistics_during_period",
        statistic_ids: [config.entity],
        start_time: new Date(start).toISOString(),
        end_time: new Date(now).toISOString(),
        period: "hour",
        types: ["change"],
        units: { energy: "kWh" },
      }));
      if (this._config !== config) return;
      const buckets = toBuckets(result?.[config.entity], { kind: "energy", factor: 1 }, true);
      this._data = dailyMeterEnergy(buckets, now, config.timezone);
      this._error = false;
    } catch {
      if (this._config === config) this._error = true;
    } finally {
      this._loading = false;
      this._render();
    }
  }

  _render() {
    const rows = this._data;
    const narrow = (this._w || this.clientWidth) < 480;
    const message = this._error ? "The meter’s latest recorder query failed." :
      !rows ? "Loading recorder history…" : rows.some((r) => r.kwh !== null) ?
        "kWh from recorded hours. Pale bars cover part of a day. A dash marks a day with no usable data." :
        "No usable hourly Shelly statistics for these seven days.";
    const history = !this._config.boost ? "" : this._boost?.length ? boostHtml(this._boost) :
      `<p class="note">${this._boost ? "Solar boost history unavailable" : "Loading solar boost history…"}</p>`;
    this._paint(JSON.stringify([rows, message, narrow, history]), `<ha-card><style>${STYLE}
      .boost summary{cursor:pointer;padding:13px 0;font-size:14px;border-top:1px solid var(--divider-color,#444)}
      .boost summary span{float:right;margin-left:8px}
      .boost summary span:first-of-type{float:none;margin-left:12px}
      .boost .kv{font-size:14px;flex-wrap:wrap;gap:4px}
      .boost summary::after{content:"";display:block;clear:both}
    </style><div class="boost">${history}</div>
      <div class="head">${iconHtml("mdi:chart-bar")}<div class="title">Hot water energy · 7 days</div></div>
      ${!this._error && rows?.some((r) => r.kwh !== null) ? barsSvg(rows, "kwh", "kWh", narrow, true) : ""}
      <p class="note">${message}</p></ha-card>`);
  }
}

export function pickLayout(width, breakpoints = {}) {
  const wide = breakpoints.wide ?? 1000;
  const mid = breakpoints.mid ?? 640;
  return width >= wide ? "wide" : width >= mid ? "mid" : "narrow";
}

class ThermowattPage extends TwBase {
  setConfig(config) {
    if (!config || !config.cards || !config.layouts || !config.layouts.narrow) throw new Error("cards and layouts (with a narrow layout) are required");
    this._config = config;
    this._kids = null;
    this._layoutKey = null;
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._watchWidth(() => this._layout());
    if (this._built) this._layout();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config) return;
    if (!this._built) this._build();
    for (const kid of Object.values(this._kids || {})) kid.hass = hass;
  }

  _build() {
    this._built = true;
    const root = this._shadow();
    root.innerHTML = `<style>
      :host{display:block}
      .page{max-width:${Number(this._config.max_width) || 2220}px;margin:0 auto;padding:8px 8px 16px;display:flex;flex-direction:column;gap:12px}
      .top,.bottom{display:flex;flex-direction:column;gap:12px}
      .top:empty,.bottom:empty,.cols:empty{display:none}
      .cols{display:flex;gap:12px;align-items:flex-start}
      .col{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:12px}
      .slot{min-width:0}
      .slot>*,.slot details>*{display:block;min-width:0}
      .slot details{border-radius:12px;background:var(--ha-card-background,var(--card-background-color))}
      .slot details summary{display:list-item;cursor:pointer;line-height:22px;padding:13px 16px;font-weight:500}
      @media (max-width:640px){.page{padding:6px 6px max(24px,env(safe-area-inset-bottom))}}
    </style><div class="page"><div class="top"></div><div class="cols"></div><div class="bottom"></div></div>`;
    this._kids = {};
    this._slots = {};
    for (const [id, cfg] of Object.entries(this._config.cards)) this._mount(id, cfg);
    this._layout();
  }

  async _mount(id, cfg) {
    const slot = document.createElement("div");
    slot.className = "slot";
    this._slots[id] = slot;
    const tag = String(cfg.type || "").startsWith("custom:") ? cfg.type.slice(7) : null;
    try {
      let el;
      if (tag && customElements.get(tag)) {
        el = document.createElement(tag);
        el.setConfig(cfg);
      } else {
        const helpers = await window.loadCardHelpers();
        el = await helpers.createCardElement(cfg);
      }
      if (cfg.fold) {
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = cfg.fold;
        details.append(summary, el);
        slot.appendChild(details);
      } else slot.appendChild(el);
      this._kids[id] = el;
      if (this._hass) el.hass = this._hass;
    } catch (error) {
      slot.textContent = `This card could not be shown (${error && error.message ? error.message : error}).`;
    }
  }

  _layout() {
    if (!this._built) return;
    const root = this._shadow();
    const width = this.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 1200);
    const name = pickLayout(width, this._config.breakpoints);
    const layout = this._config.layouts[name] || this._config.layouts.narrow;
    const key = `${name}`;
    if (key === this._layoutKey) return;
    this._layoutKey = key;
    const top = root.querySelector(".top");
    const cols = root.querySelector(".cols");
    top.replaceChildren(...(layout.top || []).map((id) => this._slots[id]).filter(Boolean));
    cols.replaceChildren(
      ...(layout.columns || []).map((spec) => {
        const ids = Array.isArray(spec) ? spec : spec.cards || [];
        const col = document.createElement("div");
        col.className = "col";
        if (!Array.isArray(spec) && Number(spec.flex) > 0) col.style.flex = `${Number(spec.flex)} 1 0`;
        col.append(...ids.map((id) => this._slots[id]).filter(Boolean));
        return col;
      })
    );
    root.querySelector(".bottom").replaceChildren(...(layout.bottom || []).map((id) => this._slots[id]).filter(Boolean));
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-controls-card>: buttons for the existing authorised controller actions. The generator converts each
 * native conditional tile (its states, label, icon, colour, service, target and confirmation text) into one rule
 * with the same meaning, so nothing about WHAT can be operated changes. Nothing runs on load; a tap calls the
 * rule's one service (after its confirmation) and a rule without an action is an inert, greyed button.
 * ---------------------------------------------------------------------------------------------- */
export function controlView(hass, control) {
  const rule = pickRule(hass, control.rules);
  if (!rule) return { name: control.name || "", value: "Status unknown", icon: control.icon || "mdi:help-circle-outline", tone: "idle", action: null, hidden: Boolean(control.optional) };
  const text = String(rule.label || "");
  const split = text.indexOf(": ");
  const shown = rule.state_entity ? stateOf(hass, rule.state_entity) : null;
  const action = rule.tap && actionTargetAvailable(hass, rule.tap) ? rule.tap : null;
  return {
    name: split > 0 ? text.slice(0, split) : text,
    value: rule.tap && !action ? "Action unavailable" : split > 0 ? text.slice(split + 2) : shown ? niceText(shown.state) : "",
    icon: rule.icon || "mdi:cog-outline",
    tone: TONES.includes(rule.tone) ? rule.tone : "idle",
    action,
  };
}

class ThermowattControlsCard extends TwBase {
  setConfig(config) {
    if (!config || !Array.isArray(config.controls) || !config.controls.length) throw new Error("controls are required");
    this._config = { columns: 1, ...config };
    this._key = null;
  }

  getCardSize() {
    return 2 + this._config.controls.length;
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  _render() {
    const c = this._config;
    if (!c || !this._hass) return;
    const views = c.controls.map((control) => ({ control, view: controlView(this._hass, control) })).filter((v) => !v.view.hidden);
    if (!views.length) {
      this._paint("empty", "<style>:host{display:none}</style>");
      return;
    }
    const key = JSON.stringify(views.map((v) => [v.view.name, v.view.value, v.view.icon, v.view.tone, Boolean(v.view.action)]));
    if (!this._r) {
      this._shadow().addEventListener("click", (event) => {
        const button = event.target.closest("button[data-control]");
        if (!button || button.disabled) return;
        const item = this._current[Number(button.dataset.control)];
        if (item?.view.action) runAction(this._hass, item.view.action, {
          card: this, stillAllowed: () => controlView(this._hass, item.control).action === item.view.action,
        });
      });
    }
    this._current = views;
    const buttons = views
      .map(({ view }, i) => `<button class="act${toneClass(view.tone)}" data-control="${i}"${view.action ? "" : " disabled"} aria-label="${escapeHtml(`${view.name}${view.value ? `: ${view.value}` : ""}`)}">${iconHtml(view.icon)}<span class="tx"><span class="n">${escapeHtml(view.name)}</span>${view.value ? `<span class="s">${escapeHtml(view.value)}</span>` : ""}</span></button>`)
      .join("");
    const head = c.title ? `<div class="head">${c.icon ? iconHtml(c.icon) : ""}<div class="title">${escapeHtml(c.title)}</div></div>` : "";
    const cols = [2, 3].includes(Number(c.columns)) ? Number(c.columns) : 1;
    this._paint(key + c.title + "v", `<style>:host{display:block}</style><ha-card class="${c.fill ? "fill" : ""}"><style>${COMPACT_CSS}
      .ctl{display:grid;gap:8px;grid-template-columns:repeat(${cols},minmax(0,1fr))}
      @container (max-width:420px){.ctl{grid-template-columns:minmax(0,1fr)}}
    </style>${head}<div class="ctl">${buttons}</div>${c.note ? `<p class="note">${escapeHtml(c.note)}</p>` : ""}</ha-card>`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-override-card>: hot water overrides and holidays (docs/OVERRIDES.md). It shows what the controller
 * reports and calls only its own five actions; the controller's gates still decide what reaches the heater.
 * ---------------------------------------------------------------------------------------------- */
export const OVERRIDE_PERMISSIONS = {
  free_window: { label: "Free electricity window", detail: "You confirm power is free for this period. Heats from any source and starts returning 2 minutes early, though that is not guaranteed. Tariff records are not changed." },
  paid_grid: { label: "Paid grid heating allowed", detail: "You will pay for any grid power used, including at peak rates." },
};
export const OVERRIDE_HOURS = [1, 2, 3, 4, 6, 12, 24];
const OVERRIDE_BLOCKED = {
  owner_hold: "Hold is on",
  cancel_holiday_mode_first: "Holiday mode is on",
  automatic_control_is_off: "Automatic control is off",
  acknowledge_the_controller_fault_first: "A controller fault needs acknowledgement",
  another_override_is_active: "Another override is running",
  waiting_for_new_heater_status: "Waiting for the heater's status",
  changed_in_the_app: "The heater was changed in the Thermann app",
  heater_protective_pause: "The heater has paused itself",
};
const OVERRIDE_OUTCOMES = {
  heater_target_never_confirmed: "the heater never confirmed the temperature",
  no_command_could_be_sent: "nothing could be sent to the heater in time",
  home_assistant_was_not_running: "Home Assistant was not running",
  too_little_time_left: "too little time was left to heat",
  waiting_for_new_heater_status: "the heater had not reported its status",
  ended_as_planned: "ended as planned",
  cancelled_by_owner: "cancelled",
  cancelled_before_start: "cancelled",
  replaced: "replaced",
};

/** The controller's own limits (overrides.py), repeated so the form can explain them before anything is sent. */
const OVERRIDE_MIN_MS = 30 * 60e3;
const OVERRIDE_LAST_START_MS = 20 * 60e3;
const OVERRIDE_FREE_LEAD_MS = 2 * 60e3;
/** What starting now would end. The controller names these; it refuses any that was not confirmed. */
export const OVERRIDE_ENDS = {
  release_hold: "Hold is on. Starting now releases Hold, and automatic control carries on afterwards.",
  release_app_change: "Automatic control is paused because the heater was changed in the Thermann app. Starting now ends that pause.",
  replace_active: "Another override is running. Starting now replaces it.",
  end_holiday: "Holiday is on. Starting now ends the holiday, and normal heating carries on afterwards.",
};

function zoneParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

function overrideWhen(iso, now, timeZone) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const then = zoneParts(ms, timeZone);
  if (then.date === zoneParts(now, timeZone).date) return then.time;
  const day = new Intl.DateTimeFormat("en-AU", { timeZone, weekday: "short", day: "numeric", month: "short" }).format(new Date(ms));
  return `${day} ${then.time}`;
}

/** The instant of a local date and time, or why there is none (daylight saving skips and repeats an hour). */
export function zoneInstant(date, time, timeZone) {
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(wall)) return { error: "Enter a date, a start time and an end time." };
  const found = new Set();
  for (const probe of [wall - 864e5, wall + 864e5]) {
    const p = zoneParts(probe, timeZone);
    const at = wall - (Date.parse(`${p.date}T${p.time}:00Z`) - probe);
    const back = zoneParts(at, timeZone);
    if (back.date === date && back.time === time) found.add(at);
  }
  if (!found.size) return { error: `${time} does not exist on that day: the clock skips it when daylight saving starts.` };
  if (found.size > 1) return { error: `${time} happens twice on that day, when daylight saving ends. Choose another time.` };
  return { at: [...found][0] };
}

/** A time the owner left alone keeps its exact instant, also in the hour that daylight saving repeats. Others are read as local. */
function chosenInstant(date, time, timeZone, before) {
  const ms = Date.parse(before || "");
  if (Number.isFinite(ms)) {
    const was = zoneParts(ms, timeZone);
    if (was.date === date && was.time === time) return { at: Math.floor(ms / 60e3) * 60e3, sent: before };
  }
  const read = zoneInstant(date, time, timeZone);
  return read.error ? read : { ...read, sent: `${date} ${time}` };
}

/** Why an override cannot usefully start now and still finish at `end`, or null. The controller applies the same rules. */
export function overrideStartNowProblem({ end, permission, target }, { now, timeZone, nextCommandAt = null, heaterTarget = null }) {
  if (end - now > 864e5) return "An override can last at most 24 hours. Choose an earlier finish.";
  const finish = end - (permission === "free_window" ? OVERRIDE_FREE_LEAD_MS : 0);
  if (finish - now < OVERRIDE_LAST_START_MS)
    return "Less than 20 minutes are left before the finish, and the heater is not raised that late. Choose a later finish.";
  const raises = heaterTarget === null || Number(target) > heaterTarget;
  if (nextCommandAt && nextCommandAt > now && raises && finish - nextCommandAt < OVERRIDE_LAST_START_MS)
    return `The heater was changed a few minutes ago. The next change is possible at ${overrideWhen(new Date(nextCommandAt).toISOString(), now, timeZone)}, too close to the finish. Choose a later finish.`;
  return null;
}

/** Everything the card shows, from the controller's own entities. Unknown stays unknown. */
export function overrideView(hass, config, now = Date.now()) {
  const entities = config.entities || {};
  const stateOf = (key) => {
    const s = hass?.states?.[entities[key]];
    return s && !BAD_STATES.includes(String(s.state).toLowerCase()) ? s : null;
  };
  // "none" is this sensor's own idle state, so it is read directly: only these two mean it is missing.
  const raw = hass?.states?.[entities.override];
  const source = raw && !["unavailable", "unknown"].includes(raw.state) ? raw : null;
  const attrs = source?.attributes || {};
  const zone = attrs.time_zone || config.timezone || DEFAULT_TIMEZONE;
  const number = (key) => {
    const s = stateOf(key);
    return s && Number.isFinite(Number(s.state)) ? Number(s.state) : null;
  };
  const words = (value) => String(value).replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  const control = stateOf("mode")?.state;
  const temperature = number("temperature");
  const age = number("status_age");
  const requested = number("desired");
  const confirmed = number("target");
  const degrees = (v) => (v === null ? "—" : `${Math.round(v)} °C`);
  const element = stateOf("element")?.state;
  const rows = [
    ["Controller", control ? { automatic: "Automatic", guest: "Override", holiday: "Holiday", disabled: "Off" }[control] || words(control) : "—"],
    ["Heater mode", stateOf("heater_mode") ? words(stateOf("heater_mode").state) : "—"],
    ["Requested target", degrees(requested)],
    ["Confirmed heater target", degrees(confirmed)],
    ["Element now", element ? { on: "Heating", off: "Not heating" }[element] || words(element) : "—"],
    ["Water now (bottom sensor)", temperature === null ? "—" : `${temperature.toFixed(1)} °C${age === null ? "" : ` · ${Math.round(age)} min ago`}`],
  ];
  const nextCommandAt = Date.parse(attrs.next_command_at || "") || null;
  const heaterState = stateOf("heater_mode")?.state?.toLowerCase();
  const view = {
    available: Boolean(source), status: source ? source.state : null, rows, active: null, scheduled: [], last: null, warnings: [], timeZone: zone,
    ends: (attrs.start_would_end || []).filter((code) => OVERRIDE_ENDS[code]),
    nextCommandAt,
    heaterTarget: heaterState === "off" ? 0 : heaterState === "manual" ? confirmed : null,
  };
  if (!source) return view;
  const shape = (item) => ({
    id: item.id,
    target: item.target_c,
    permission: item.permission,
    title: `${item.target_c} °C · ${OVERRIDE_PERMISSIONS[item.permission]?.label || words(item.permission)}`,
    window: `${overrideWhen(item.start, now, zone)} – ${overrideWhen(item.end, now, zone)}`,
    reason: item.reason || "",
    start: item.start,
    end: item.end,
    blocked: item.blocked ? OVERRIDE_BLOCKED[item.blocked] || words(item.blocked) : null,
    due: Date.parse(item.start) <= now,
  });
  const waitingText = (waiting, target) => {
    const at = waiting?.until ? overrideWhen(waiting.until, now, zone) : "";
    const known = {
      confirming: `Sent. Waiting for the heater to confirm ${target} °C.`,
      command_spacing: `Not sent yet: the heater was changed a few minutes ago. The next change is possible at ${at}.`,
      no_time_after_command_spacing: "It cannot be sent: the heater was changed just before the start, and the next change would be too close to the finish.",
      too_little_time_left: "It will not be sent: less than 20 minutes are left.",
      about_to_send: "About to be sent.",
    };
    if (!waiting?.reason) return "Not yet confirmed by the heater.";
    return known[waiting.reason] || `Not sent yet: ${(OVERRIDE_BLOCKED[waiting.reason] || words(waiting.reason)).replace(/^./, (c) => c.toLowerCase())}.`;
  };
  const active = attrs.active;
  if (active) {
    const ends = Date.parse(active.returns_to_normal_at || active.end);
    const heaterMode = stateOf("heater_mode")?.state;
    const elsewhere =
      heaterMode && heaterMode.toLowerCase() !== "manual"
        ? `The heater is currently in ${words(heaterMode)} mode.`
        : confirmed !== null && confirmed !== active.target_c
          ? `The heater is currently set to ${degrees(confirmed)}.`
          : "";
    view.active = {
      ...shape(active),
      remaining: Number.isFinite(ends) ? fmtDuration(Math.max(0, (ends - now) / 1000)) : "—",
      returns: overrideWhen(active.returns_to_normal_at || active.end, now, zone),
      confirmed: active.applied === true,
      note:
        active.applied === true
          ? elsewhere || `Confirmed: the heater is set to ${active.target_c} °C.`
          : active.applied === false
            ? waitingText(active.waiting, active.target_c)
            : "Heater confirmation unknown.",
      element: element === "on" ? "Heating now." : element === "off" ? "Not heating now." : "Unknown.",
    };
    if (active.permission === "paid_grid") view.warnings.push("Grid power may be used, including at peak rates.");
    if (temperature !== null && temperature > active.target_c - 8)
      view.warnings.push(`The element will not start until the water is below about ${active.target_c - 8} °C.`);
    view.warnings.push(`The heater has no timer. If Home Assistant, the cloud or the command fails at the end, it stays at ${active.target_c} °C until control returns, which may need your action.`);
  }
  view.scheduled = (attrs.scheduled || []).map(shape);
  view.windows = [active, ...(attrs.scheduled || [])].filter(Boolean).map(({ start, end }) => ({ start, end }));
  view.holiday = holidayView(attrs.holiday, { now, timeZone: zone, heaterMode: heaterState || null });
  // Naming the very override or holiday lets a confirmation be tied to it, not just to its kind.
  view.endsText = view.ends.map((code) =>
    code === "replace_active" && view.active
      ? `Another override (${view.active.target} °C until ${overrideWhen(view.active.end, now, zone)}) is running. Starting now replaces it.`
      : code === "end_holiday" && view.holiday
        ? `Holiday is on until ${view.holiday.home}. Starting now ends the holiday, and normal heating carries on afterwards.`
        : OVERRIDE_ENDS[code]);
  if (attrs.restore_pending)
    view.warnings.push(`An override has ended and the heater has not yet been returned to normal${attrs.restore_from_c ? ` (it may still be at ${attrs.restore_from_c} °C${attrs.restore_from_c < 70 ? " or higher" : ""})` : ""}.`);
  const last = (attrs.recent || [])[0];
  if (last && ["missed", "failed"].includes(last.status) && now - Date.parse(last.ended_at) < 864e5)
    view.last = `${words(last.status)}: ${shape(last).window}, ${OVERRIDE_OUTCOMES[last.outcome] || OVERRIDE_BLOCKED[last.outcome] || words(last.outcome || "no reason recorded").toLowerCase()}.`;
  return view;
}

/**
 * What a schedule form's times mean now: { error }, { passed, end, problem } when only the start has gone, or { start, end }.
 * An edit that leaves an already reached start alone is still waiting, so it is not "passed".
 */
export function overrideTimes(form, { now = Date.now(), timeZone = DEFAULT_TIMEZONE, existing = null, ...context } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date || "") || !/^\d{2}:\d{2}$/.test(form.start || "") || !/^\d{2}:\d{2}$/.test(form.end || ""))
    return { error: "Enter a date, a start time and an end time." };
  let endDate = form.endDate;
  if (!endDate) {
    if (form.start === form.end) return { error: "The end time must differ from the start time." };
    endDate = form.date;
    if (form.end < form.start) {
      const next = new Date(`${form.date}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      endDate = next.toISOString().slice(0, 10);
    }
  }
  const from = chosenInstant(form.date, form.start, timeZone, existing?.start);
  const to = chosenInstant(endDate, form.end, timeZone, existing?.end);
  if (from.error || to.error) return { error: from.error || to.error };
  const [start, end] = [from.at, to.at];
  const clock = overrideWhen(new Date(now).toISOString(), now, timeZone);
  if (end <= start) return { error: "The end must be after the start." };
  if (end <= now) return { error: `Both times have passed: it is now ${clock}. Choose a finish in the future.` };
  const kept = existing && from.sent === existing.start && start <= now;
  if (start <= now - 60e3 && !kept)
    return {
      passed: `The start time has passed: it is now ${clock}.`, end,
      problem: overrideStartNowProblem({ end, permission: form.permission, target: form.target }, { now, timeZone, ...context }),
    };
  if (end - start < OVERRIDE_MIN_MS) return { error: "An override must last at least 30 minutes." };
  if (end - start > 864e5) return { error: "An override can last at most 24 hours." };
  if (start - now > 60 * 864e5) return { error: "An override can be scheduled at most 60 days ahead." };
  // Reached already (or within the command spacing) but with no time left to raise the heater: it would only be missed.
  const problem = overrideStartNowProblem({ end, permission: form.permission, target: form.target }, { now: Math.max(now, start), timeZone, ...context });
  if (problem) return { error: problem };
  return { start, end, data: { start: from.sent, end: to.sent } };
}

/**
 * The action for a completed form, or an explanation of what is missing. Times are local to the controller.
 * With `form.activate`, a start that has passed becomes a start now that keeps the chosen finish.
 */
export function overrideRequest(form, context = {}) {
  if (![62, 70].includes(Number(form.target))) return { error: "Choose 62 or 70 °C." };
  if (!OVERRIDE_PERMISSIONS[form.permission]) return { error: "Choose what the heater may use." };
  if (form.permission === "paid_grid" && !form.accept) return { error: "Tick the box to accept paying for grid power." };
  const data = { target_temperature: String(form.target), permission: form.permission };
  if (form.reason && form.reason.trim()) data.reason = form.reason.trim().slice(0, 80);
  if (form.id) data.override_id = form.id;
  const startNow = (extra) => {
    const ends = context.ends || [];
    if (ends.length && !form.confirmed) return { error: "Tick the box to confirm what starting now ends." };
    return { service: "start_override", data: { ...data, ...extra, ...(ends.length ? { confirm: ends } : {}) } };
  };
  if (!form.schedule) {
    if (!(Number(form.hours) > 0)) return { error: "Choose how long." };
    return startNow({ duration_hours: Number(form.hours) });
  }
  const times = overrideTimes(form, context);
  if (times.error) return { error: times.error };
  if (times.passed) {
    if (times.problem) return { error: `${times.passed} ${times.problem}` };
    if (!form.activate) return { error: `${times.passed} Choose a later start, or press Activate now.` };
    return startNow({ end: new Date(times.end).toISOString() });
  }
  return { service: "schedule_override", data: { ...data, ...times.data } };
}

/** Start a waiting override now: the question that names everything it changes, and the action. */
export function overrideActivation(item, { now = Date.now(), timeZone = DEFAULT_TIMEZONE, ends = [], endsText = null, ...context } = {}) {
  const end = Date.parse(item.end);
  const problem = overrideStartNowProblem({ end, permission: item.permission, target: item.target }, { now, timeZone, ...context });
  if (problem) return { problem };
  const finish = overrideWhen(item.end, now, timeZone);
  return {
    question: [`Start ${item.target} °C now and finish at ${finish}, as planned?`, ...(endsText || ends.map((code) => OVERRIDE_ENDS[code]))].join(" "),
    service: "start_override",
    data: {
      target_temperature: String(item.target), permission: item.permission, end: new Date(end).toISOString(), override_id: item.id,
      ...(item.reason ? { reason: item.reason } : {}), ...(ends.length ? { confirm: ends } : {}),
    },
  };
}

const HOLIDAY_HEAT_LEAD_MS = 5 * HOUR_MS;

/**
 * What a holiday form means now: { error } or { departure, back, resumes, service, data }. Heating starts again at 00:00 on the
 * day of return, or 5 hours before a return earlier than 05:00: the controller's own rule, shown before anything is saved.
 */
export function holidayRequest(form, { now = Date.now(), timeZone = DEFAULT_TIMEZONE, existing = null, windows = [] } = {}) {
  const whole = (date, time) => /^\d{4}-\d{2}-\d{2}$/.test(date || "") && /^\d{2}:\d{2}$/.test(time || "");
  if (!whole(form.returnDate, form.returnTime)) return { error: "Enter the date and time you return." };
  if (!form.leaveNow && !whole(form.leaveDate, form.leaveTime)) return { error: "Enter the date and time you leave." };
  const to = chosenInstant(form.returnDate, form.returnTime, timeZone, existing?.back);
  const from = form.leaveNow ? { at: now } : chosenInstant(form.leaveDate, form.leaveTime, timeZone, existing?.start);
  if (to.error || from.error) return { error: from.error || to.error };
  const [departure, back] = [from.at, to.at];
  const clock = overrideWhen(new Date(now).toISOString(), now, timeZone);
  const away = existing?.status === "active" && from.sent === existing.start;
  if (back <= now) return { error: `The return time has passed: it is now ${clock}. Choose one in the future.` };
  if (!form.leaveNow && departure <= now - 60e3 && !away) return { error: `The departure time has passed: it is now ${clock}. Choose a later one, or Leaving now.` };
  if (back <= departure) return { error: "The return must be after the departure." };
  if (back - departure > 60 * 864e5) return { error: "A holiday can last at most 60 days." };
  const midnight = zoneInstant(form.returnDate, "00:00", timeZone).at ?? Infinity;
  const resumes = Math.min(midnight, back - HOLIDAY_HEAT_LEAD_MS);
  const data = { return: to.sent };
  if (!form.leaveNow) data.departure = from.sent;
  const done = { departure, back, resumes, service: "set_holiday", data };
  if (away && resumes <= now) return { ...done, endsNow: true };
  if (resumes <= departure) return { error: "That is too short for Holiday: heating would have to start again before you leave." };
  if (windows.some((w) => Date.parse(w.start) < resumes && departure < Date.parse(w.end))) return { error: "A hot water override is set for part of that time. Change or cancel it first." };
  return done;
}

/** The holiday as the controller reports it, in the owner's words, or null. */
export function holidayView(holiday, { now = Date.now(), timeZone = DEFAULT_TIMEZONE, heaterMode = null } = {}) {
  if (!holiday?.start) return null;
  const when = (iso) => overrideWhen(iso, now, timeZone);
  const active = holiday.status === "active";
  const why = holiday.waiting ? OVERRIDE_BLOCKED[holiday.waiting] || String(holiday.waiting).replace(/_/g, " ") : null;
  const resume = holiday.waiting === "owner_hold" || holiday.waiting === "changed_in_the_app" ? " Press Resume automatic control to carry on." : "";
  return {
    status: holiday.status, start: holiday.start, back: holiday.return, leave: when(holiday.start), home: when(holiday.return), resumes: when(holiday.heating_resumes),
    note: !active
      ? "Booked. Normal heating carries on until you leave."
      : why
        ? `The heater is left as it is: ${why.replace(/^./, (c) => c.toLowerCase())}.${resume}`
        : heaterMode === "off"
          ? "Away. The heater is Off."
          : heaterMode
            ? "Away. The heater is being switched off."
            : "Away. The heater's mode is unknown.",
    warn: active && Boolean(why),
  };
}

/** The only actions this card may call, all the integration's own. */
const HOT_WATER_ACTIONS = ["start_override", "schedule_override", "cancel_override", "set_holiday", "cancel_holiday"];
async function hotWaterAction(hass, service, data = {}) {
  if (!HOT_WATER_ACTIONS.includes(service)) throw new Error("Unknown hot water action.");
  await hass.callService("thermann_shadow", service, data);
}

/** Home Assistant puts its own words in front of the controller's explanation. */
const refusalText = (err, fallback) => String(err?.message || fallback).replace(/^Validation error:\s*/i, "");

/** A default time for the form: moved on past an hour that the clock shows twice. */
export function overrideDefault(ms, timeZone) {
  const same = (a, b) => a.date === b.date && a.time === b.time;
  let at = ms;
  while ([at - HOUR_MS, at + HOUR_MS].some((other) => same(zoneParts(other, timeZone), zoneParts(at, timeZone)))) at += HOUR_MS;
  return zoneParts(at, timeZone);
}

const DIALOG_CSS = `
    .back{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif)}
    form{width:100%;max-width:480px;max-height:100%;overflow:auto;box-sizing:border-box;background:var(--card-background-color,#1c1c1c);color:var(--primary-text-color,#e1e1e1);border:1px solid var(--divider-color,#444);border-radius:16px;padding:18px 20px;display:flex;flex-direction:column;gap:12px}
    h2{margin:0;font-size:18px}
    fieldset{border:0;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
    fieldset.row{flex-direction:row;flex-wrap:wrap}
    legend{font-size:13px;color:var(--secondary-text-color,#9e9e9e);padding:0 0 6px}
    label.opt{display:flex;gap:10px;align-items:flex-start;min-height:44px;padding:8px 12px;box-sizing:border-box;border-radius:12px;border:1px solid var(--divider-color,#444);cursor:pointer}
    label.opt input{margin-top:3px}
    label.opt:has(input:checked){border-color:var(--primary-color,#03a9f4);background:color-mix(in srgb,var(--primary-color,#03a9f4) 14%,transparent)}
    small{display:block;font-size:13px;color:var(--secondary-text-color,#9e9e9e)}
    .times{display:grid;grid-template-columns:1.4fr 1fr;gap:8px}
    .times label,.reason{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--secondary-text-color,#9e9e9e)}
    input[type=date],input[type=time],input[type=text]{font:inherit;font-size:16px;min-height:44px;box-sizing:border-box;width:100%;padding:0 8px;border-radius:10px;border:1px solid var(--divider-color,#444);background:transparent;color:inherit;color-scheme:light dark}
    .error{margin:0;color:var(--error-color,#e53935);font-size:14px}
    .passed,.ends{display:flex;flex-direction:column;gap:6px;margin:0;padding:10px 12px;border-radius:12px;border:1px solid var(--warning-color,#ffa600);font-size:14.5px;line-height:1.4}
    [hidden]{display:none!important}
    .btns{display:flex;gap:10px;justify-content:flex-end}
    button{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;min-width:96px;padding:0 18px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;font-weight:600}
    button.cancel{background:color-mix(in srgb,var(--primary-text-color,#e1e1e1) 10%,transparent)}
    button.ok{background:var(--primary-color,#03a9f4);color:var(--text-primary-color,#fff)}
    button:focus-visible,label.opt:focus-within{outline:3px solid var(--primary-color,#03a9f4);outline-offset:2px}
    .plain{margin:0;font-size:14.5px;line-height:1.45}
    .plain:empty{display:none}
    .plain.length{color:var(--secondary-text-color,#9e9e9e)}
    .plain.length.bad{color:var(--error-color,#e53935)}
    .plain.small{font-size:13px;color:var(--secondary-text-color,#9e9e9e)}
`;

function overrideDialog(host, { schedule, existing, timeZone }) {
  if (document.querySelector("[data-tw-override]")) return;
  const now = Date.now();
  const context = () => ({
    now: Date.now(), timeZone, existing, ends: host._view?.ends || [], endsText: host._view?.endsText || [], nextCommandAt: host._view?.nextCommandAt ?? null, heaterTarget: host._view?.heaterTarget ?? null,
  });
  const nextHour = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const from = existing ? zoneParts(Date.parse(existing.start), timeZone) : overrideDefault(nextHour, timeZone);
  const to = existing ? zoneParts(Date.parse(existing.end), timeZone) : overrideDefault(nextHour + 3 * HOUR_MS, timeZone);
  const holder = document.createElement("div");
  holder.setAttribute("data-tw-override", "");
  const root = holder.attachShadow({ mode: "open" });
  const radio = (name, value, label, checked, detail) =>
    `<label class="opt"><input type="radio" name="${name}" value="${value}"${checked ? " checked" : ""}><span><b>${escapeHtml(label)}</b>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span></label>`;
  const target = existing?.target || 62;
  // Nothing is pre-selected: what the heater may use is always the owner's explicit choice.
  const permission = existing?.permission || "";
  const title = existing ? "Edit scheduled override" : schedule ? "Schedule an override" : "Start an override now";
  root.innerHTML = `<style>${DIALOG_CSS}</style><div class="back"><form role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}" novalidate>
    <h2>${escapeHtml(title)}</h2>
    <fieldset class="row"><legend>Temperature</legend>${radio("target", "62", "62 °C", target === 62, "Normal storage")}${radio("target", "70", "70 °C", target === 70, "Maximum boost")}</fieldset>
    ${schedule
      ? `<div class="times"><label>Start date<input type="date" name="date" value="${from.date}" min="${zoneParts(now, timeZone).date}"></label><label>Start time<input type="time" name="start" value="${from.time}"></label><label>End date<input type="date" name="endDate" value="${to.date}" min="${zoneParts(now, timeZone).date}"></label><label>End time<input type="time" name="end" value="${to.time}"></label></div><p class="plain length" role="status"></p>`
      : `<fieldset class="row"><legend>Duration</legend>${OVERRIDE_HOURS.map((h) => radio("hours", h, `${h} h`, h === 2)).join("")}</fieldset>`}
    <fieldset><legend>The heater may use</legend>${Object.entries(OVERRIDE_PERMISSIONS).map(([key, p]) => radio("permission", key, p.label, key === permission, p.detail)).join("")}</fieldset>
    <label class="opt accept"><input type="checkbox" name="accept"><span><b>I accept grid charges, including peak</b></span></label>
    <label class="reason">Reason (optional)<input type="text" name="reason" maxlength="80" value="${escapeHtml(existing?.reason || "")}"></label>
    <div class="passed" role="status" hidden></div>
    <div class="ends" hidden><div class="what"></div><label class="opt"><input type="checkbox" name="confirmed"><span><b>Yes, end this and start now</b></span></label></div>
    <p class="error" role="alert" hidden></p>
    <div class="btns"><button type="button" class="cancel">Cancel</button><button type="submit" class="ok">${existing ? "Save" : schedule ? "Schedule" : "Start"}</button></div>
  </form></div>`;
  const form = root.querySelector("form");
  const error = root.querySelector(".error");
  const accept = root.querySelector(".accept");
  const passed = root.querySelector(".passed");
  const ends = root.querySelector(".ends");
  const ok = root.querySelector("button.ok");
  const okLabel = ok.textContent;
  const value = (name) => form.elements[name]?.value;
  const read = () => ({
    schedule, id: existing?.id, target: value("target"), hours: value("hours"), date: value("date"), start: value("start"), endDate: value("endDate"), end: value("end"),
    permission: value("permission"), accept: form.elements.accept.checked, confirmed: form.elements.confirmed.checked, reason: value("reason"),
  });
  let activating = !schedule;
  let shownEnds = ""; // what the confirmation box was shown for
  const sync = (event) => {
    accept.style.display = form.elements.permission.value === "paid_grid" ? "" : "none";
    const { date, endDate } = form.elements;
    if (event?.target === date && endDate && endDate.value < date.value) endDate.value = date.value;
    if (event && event.target?.name !== "confirmed") error.hidden = true;
    const now_ = context();
    // A start that has gone is the owner's decision: it is never moved, only offered as a start now.
    const times = schedule ? overrideTimes(read(), now_) : {};
    activating = !schedule || Boolean(times.passed && !times.problem);
    if (schedule) {
      // Exactly what will be saved. A time is never changed for the owner, only explained.
      const when = (ms) => overrideWhen(new Date(ms).toISOString(), now_.now, timeZone);
      const length = root.querySelector(".length");
      length.textContent = times.error
        ? `${times.error} Your times are not changed.`
        : times.passed ? "" : `Runs ${when(times.start)} to ${when(times.end)}: ${fmtDuration((times.end - times.start) / 1000)}. Allowed: 30 minutes to 24 hours.`;
      length.classList.toggle("bad", Boolean(times.error));
    }
    passed.hidden = !times.passed;
    passed.textContent = times.passed
      ? `${times.passed} ${times.problem || `Activate now starts at once and still finishes at ${overrideWhen(new Date(times.end).toISOString(), now_.now, timeZone)}. Or choose a later start.`}`
      : "";
    ok.textContent = schedule && activating ? "Activate now" : okLabel;
    ok.disabled = Boolean(times.problem);
    ok.style.opacity = times.problem ? ".5" : "";
    // A tick covers exactly what was on screen. If that changes, it has to be read and ticked again.
    const what = activating ? now_.endsText.join(" ") : "";
    if (what !== shownEnds) {
      form.elements.confirmed.checked = false;
      shownEnds = what;
    }
    ends.hidden = !what;
    root.querySelector(".what").textContent = what;
  };
  const close = () => shut?.();
  let shut = null;
  const fail = (text) => {
    error.textContent = text;
    error.hidden = false;
  };
  let busy = false;
  form.addEventListener("change", sync);
  root.querySelector("button.cancel").addEventListener("click", close);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    error.hidden = true;
    const [shown, agreed] = [activating, shownEnds];
    sync(); // the clock and the controller may have moved on since the last change
    if (activating !== shown) return undefined; // the button now means something else: show it, send nothing
    if (shownEnds && shownEnds !== agreed) return fail("What starting now would end has just changed. Read it again and confirm it.");
    const request = overrideRequest({ ...read(), activate: activating }, context());
    if (request.error) return fail(request.error);
    busy = true;
    try {
      await hotWaterAction(host._hass, request.service, request.data);
      close();
    } catch (err) {
      busy = false;
      sync();
      fail(refusalText(err, "The controller refused the request."));
    }
    return undefined;
  });
  shut = guardForm(holder, root, () => (host._formSync = null));
  host._formSync = () => sync(); // the controller's state may change while the form is open
  sync();
  root.querySelector("input:checked")?.focus();
}

/** Leave and return, reusing the override form's look. It says when heating stops and starts before anything is saved. */
function holidayDialog(host, { existing, timeZone }) {
  if (document.querySelector("[data-tw-override]")) return;
  const now = Date.now();
  const nextHour = Math.ceil(now / HOUR_MS) * HOUR_MS;
  const leave = existing ? zoneParts(Date.parse(existing.start), timeZone) : overrideDefault(nextHour, timeZone);
  const home = existing ? zoneParts(Date.parse(existing.back), timeZone) : { date: zoneParts(now + 7 * 864e5, timeZone).date, time: "17:00" };
  const today = zoneParts(now, timeZone).date;
  const away = existing?.status === "active";
  const title = existing ? "Change the holiday" : "Holiday";
  const holder = document.createElement("div");
  holder.setAttribute("data-tw-override", "");
  const root = holder.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${DIALOG_CSS}</style><div class="back"><form role="dialog" aria-modal="true" aria-label="${title}" novalidate>
    <h2>${title}</h2>
    ${away ? `<p class="plain">Away since ${escapeHtml(existing.leave)}.</p>` : `<fieldset class="row"><legend>Leave</legend><label class="opt"><input type="radio" name="leave" value="now"${existing ? "" : " checked"}><span><b>Leaving now</b></span></label><label class="opt"><input type="radio" name="leave" value="later"${existing ? " checked" : ""}><span><b>Later</b></span></label></fieldset>`}
    <div class="times leave"${away ? " hidden" : ""}><label>Leave on<input type="date" name="leaveDate" value="${leave.date}" min="${today}"></label><label>Leave at<input type="time" name="leaveTime" value="${leave.time}"></label></div>
    <div class="times"><label>Return on<input type="date" name="returnDate" value="${home.date}" min="${today}"></label><label>Return at<input type="time" name="returnTime" value="${home.time}"></label></div>
    <p class="plain summary" role="status"></p>
    <p class="plain small">The heater is Off while you are away. Its maker's guide says its own protections and antibacterial cycle still run while it is Off. Home Assistant must be running to switch heating back on.</p>
    <p class="error" role="alert" hidden></p>
    <div class="btns"><button type="button" class="cancel">Cancel</button><button type="submit" class="ok">${existing ? "Save" : "Start holiday"}</button></div>
  </form></div>`;
  const form = root.querySelector("form");
  const [error, summary, ok] = [".error", ".summary", "button.ok"].map((selector) => root.querySelector(selector));
  const value = (name) => form.elements[name]?.value;
  let refused = ""; // the controller's own answer stays until something is changed
  const plan = () => holidayRequest(
    { leaveNow: !away && value("leave") === "now", leaveDate: value("leaveDate"), leaveTime: value("leaveTime"), returnDate: value("returnDate"), returnTime: value("returnTime") },
    { now: Date.now(), timeZone, existing, windows: host._view?.windows || [] },
  );
  const sync = () => {
    const request = plan();
    const leavingNow = !away && value("leave") === "now";
    if (!away) root.querySelector(".leave").hidden = leavingNow;
    const at = (ms) => overrideWhen(new Date(ms).toISOString(), Date.now(), timeZone);
    error.hidden = !request.error && !refused;
    error.textContent = request.error || refused;
    summary.textContent = request.error
      ? ""
      : request.endsNow
        ? "Heating starts again now, and the holiday ends."
        : `${away ? "" : `Heating stops ${leavingNow ? "now" : at(request.departure)}. `}It starts again ${at(request.resumes)}, so there is hot water when you return.`;
    if (!existing) ok.textContent = leavingNow ? "Start holiday" : "Book holiday";
    return request;
  };
  const close = () => shut?.();
  let shut = null;
  let busy = false;
  form.addEventListener("change", () => {
    refused = "";
    sync();
  });
  root.querySelector("button.cancel").addEventListener("click", close);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    refused = "";
    const request = sync();
    if (request.error) return;
    busy = true;
    try {
      await hotWaterAction(host._hass, request.service, request.data);
      close();
    } catch (err) {
      busy = false;
      refused = refusalText(err, "The holiday was not saved.");
      sync();
    }
  });
  shut = guardForm(holder, root, () => (host._formSync = null));
  host._formSync = () => sync(); // the controller's state may change while the form is open
  sync();
  root.querySelector("input:checked, input[name=returnDate]")?.focus();
}

class ThermowattOverrideCard extends TwBase {
  setConfig(config) {
    if (!config?.entities?.override) throw new Error("entities.override is required");
    this._config = { timezone: DEFAULT_TIMEZONE, ...config };
    this._key = null;
  }

  getCardSize() {
    return 6;
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  async _click(event) {
    const button = event.target.closest("button[data-do]");
    if (!button || button.disabled) return;
    const { do: action, id } = button.dataset;
    const timeZone = this._view.timeZone;
    if (action === "now") overrideDialog(this, { schedule: false, timeZone });
    else if (action === "later") overrideDialog(this, { schedule: true, timeZone });
    else if (action === "edit") {
      const existing = this._view.scheduled.find((item) => item.id === id);
      if (existing) overrideDialog(this, { schedule: true, existing, timeZone });
    } else if (action === "activate") {
      const item = this._view.scheduled.find((entry) => entry.id === id);
      if (!item) return;
      const planNow = (it) => overrideActivation(it, { timeZone, ...this._view });
      const asked = planNow(item);
      if (asked.problem) return void this._say(asked.problem);
      if (!(await askConfirm(asked.question, { confirmLabel: "Activate now", cancelLabel: "Cancel" }))) return;
      // The answer covers what was asked. If the override or what it ends has changed meanwhile, ask again.
      const current = this._view.scheduled.find((entry) => entry.id === id);
      const plan = current ? planNow(current) : { problem: "That override has already started, ended or been cancelled." };
      if (plan.problem) return void this._say(plan.problem);
      if (plan.question !== asked.question || JSON.stringify(plan.data) !== JSON.stringify(asked.data))
        return void this._say("Something changed while the question was open, so nothing was started. Please try again.");
      try {
        await hotWaterAction(this._hass, plan.service, plan.data);
      } catch (err) {
        this._say(refusalText(err, "The override was not started."));
      }
    } else if (action === "cancel") {
      const question = button.dataset.active ? "Cancel the active override? Normal automatic control resumes." : "Cancel this scheduled override?";
      if (!(await askConfirm(question, { confirmLabel: "Cancel override", cancelLabel: "Keep it" }))) return;
      try {
        await hotWaterAction(this._hass, "cancel_override", id ? { override_id: id } : {});
      } catch (err) {
        this._say(refusalText(err, "The override was not cancelled."));
      }
    } else if (action === "holiday") holidayDialog(this, { existing: this._view.holiday, timeZone });
    else if (action === "holiday-cancel") {
      const away = this._view.holiday?.status === "active";
      const question = away ? "End the holiday? Normal heating starts again now." : "Cancel this holiday? Normal heating carries on.";
      if (!(await askConfirm(question, { confirmLabel: away ? "End holiday" : "Cancel holiday", cancelLabel: "Keep it" }))) return;
      try {
        await hotWaterAction(this._hass, "cancel_holiday");
      } catch (err) {
        this._say(refusalText(err, "The holiday was not cancelled."));
      }
    }
  }

  _say(message) {
    this.dispatchEvent(new CustomEvent("hass-notification", { detail: { message }, bubbles: true, composed: true }));
  }

  _render() {
    if (!this._config || !this._hass) return;
    const view = overrideView(this._hass, this._config);
    const key = JSON.stringify(view);
    if (!this._r) this._shadow().addEventListener("click", (event) => this._click(event));
    this._view = view;
    this._formSync?.();
    const e = escapeHtml;
    const chip = !view.available ? ["Unavailable", "idle"] : view.status === "active" ? ["Active", "warn"] : view.status === "restoring" ? ["Returning to normal", "warn"] : view.holiday?.status === "active" ? ["Holiday", view.holiday.warn ? "warn" : "info"] : view.status === "scheduled" ? (view.scheduled[0]?.due ? ["Due, waiting", "warn"] : ["Scheduled", "info"]) : view.holiday ? ["Holiday booked", "info"] : ["None", "idle"];
    const kv = (k, v) => `<div class="kv"><span class="k">${e(k)}</span><span class="v">${e(v)}</span></div>`;
    const a = view.active;
    const active = a
      ? `<div class="box"><b>${e(a.title)}</b>${a.reason ? `<span class="lab">${e(a.reason)}</span>` : ""}${kv("Window", a.window)}${kv("Remaining", a.remaining)}${kv("Returns to normal", a.returns)}<span class="lab"><b>Heater target:</b> ${e(a.note)}</span><span class="lab"><b>Element:</b> ${e(a.element)}</span><button class="mini" data-do="cancel" data-active="1" data-id="${e(a.id || "")}">Cancel override</button></div>`
      : "";
    const scheduled = view.scheduled
      .map((s) => `<div class="box"><b>${e(s.title)}</b><span class="lab">${e(s.window)}${s.reason ? ` · ${e(s.reason)}` : ""}</span><span class="lab${s.due ? " warn" : ""}">${s.due ? `Due, waiting: ${e(s.blocked || "starts within a minute")}` : "Scheduled: nothing is sent before the start"}</span>${s.due ? `<button class="mini main" data-do="activate" data-id="${e(s.id)}">Activate now</button>` : ""}<div class="row"><button class="mini" data-do="edit" data-id="${e(s.id)}">Edit</button><button class="mini" data-do="cancel" data-id="${e(s.id)}">Cancel</button></div></div>`)
      .join("");
    const h = view.holiday;
    const holiday = h
      ? `<div class="box"><b>Holiday</b>${kv(h.status === "active" ? "Left" : "Leave", h.leave)}${kv("Return", h.home)}${kv("Heating starts again", h.resumes)}<span class="lab${h.warn ? " warn" : ""}">${e(h.note)}</span><div class="row"><button class="mini" data-do="holiday">Change</button><button class="mini" data-do="holiday-cancel">${h.status === "active" ? "End now" : "Cancel"}</button></div></div>`
      : "";
    const off = view.available ? "" : " disabled";
    this._paint(key, `<style>:host{display:block}</style><ha-card><style>${COMPACT_CSS}
      .box{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:12px;border:1px solid var(--divider-color,#3a3a3a)}
      .row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
      .now{display:grid;grid-template-columns:1fr 1fr;gap:8px 16px}
      .now div{display:flex;flex-direction:column;min-width:0}
      .now span{font-size:12.5px;color:var(--secondary-text-color,#9e9e9e)}
      .now b{font-size:14.5px}
      button.mini{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;padding:0 14px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:14.5px;font-weight:600;background:color-mix(in srgb,var(--primary-text-color) 9%,transparent)}
      button.mini.main{background:color-mix(in srgb,var(--primary-color) 22%,transparent)}
      button.mini:focus-visible{outline:2px solid var(--primary-color);outline-offset:1px}
      button.mini[disabled]{cursor:default;opacity:.5}
      .warn{color:var(--tw-warn)}
    </style><div class="head">${iconHtml("mdi:water-boiler")}<div class="title">Overrides &amp; holiday</div><span class="chip${toneClass(chip[1])}">${e(chip[0])}</span></div>
    ${view.available ? "" : `<p class="note">Override details are unavailable. They need Thermann Controller 0.19.0 or later.</p>`}
    <details class="more"${a || h || view.warnings.length ? " open" : ""}><summary>Current settings and readings</summary>
    <div class="now">${view.rows.map(([k, v]) => `<div><span>${e(k)}</span><b>${e(v)}</b></div>`).join("")}</div></details>${active}${scheduled}${holiday}
    ${view.warnings.map((w) => `<p class="note warn">${e(w)}</p>`).join("")}${view.last ? `<p class="note">${e(view.last)}</p>` : ""}
    <div class="row"><button class="mini main" data-do="now"${off}>Start now</button><button class="mini" data-do="later"${off}>Schedule</button></div>${h ? "" : `<button class="mini" data-do="holiday"${off}>Holiday</button>`}</ha-card>`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-bathroom-card>: one bathroom, used compact on Home and in full (with aligned history) on Bathrooms.
 * ---------------------------------------------------------------------------------------------- */
const fmtDurationShort = (seconds) => {
  const total = Math.max(0, Math.round(seconds / 60));
  const h = Math.floor(total / 60);
  return h ? `${h}h ${total % 60}m` : `${total}m`;
};

const fmtDuration = (seconds) => {
  const total = Math.max(0, Math.round(seconds / 60));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
};

/** The fan and towel-rail lines. The countdown appears ONCE, built from the structured remaining time, never also
 *  from the summary text that already contains it. */
export function towelLine(towelState, remainingState, switchState) {
  const line = towelLineFull(towelState, remainingState, switchState);
  const seconds = Number(((remainingState || {}).attributes || {}).remaining_seconds);
  const short = line.on === true ? `Heating${Number.isFinite(seconds) && seconds > 0 ? ` · ${fmtDurationShort(seconds)} left` : ""}` : line.on === false ? (/Waiting/.test(line.text) ? "Waiting for off-peak" : "Rail off") : "Status unknown";
  return { ...line, short };
}

function towelLineFull(towelState, remainingState, switchState) {
  const bad = (s) => !s || BAD_STATES.includes(String(s.state).toLowerCase());
  if (bad(towelState)) return { text: "Status unknown", tone: "idle", on: null };
  const attrs = towelState.attributes || {};
  const seconds = !bad(remainingState) ? Number(((remainingState || {}).attributes || {}).remaining_seconds) : NaN;
  const left = Number.isFinite(seconds) && seconds > 0 ? fmtDuration(seconds) : null;
  const waiting = Boolean(attrs.waiting_for_off_peak || (((remainingState || {}).attributes || {}).waiting_for_off_peak));
  const manual = switchState && String(switchState.state).toLowerCase() === "on";
  const mismatch = Boolean(attrs.relay_mismatch);
  if (String(towelState.state).toLowerCase() === "on") {
    return { text: `Drying${left ? ` · ${fmtDurationShort(seconds)} remaining` : ""}${manual ? " (requested)" : " (automatic)"}${mismatch ? " · relay differs from plan" : ""}`, tone: mismatch ? "warn" : "info", on: true };
  }
  if (waiting && left) return { text: `Waiting for off-peak · ${left} to dry`, tone: "idle", on: false };
  return { text: mismatch ? "Off · relay differs from plan" : "Off", tone: mismatch ? "warn" : "idle", on: false };
}

export function fanLine(fanState, fanStatusState) {
  const bad = (s) => !s || BAD_STATES.includes(String(s.state).toLowerCase());
  if (bad(fanState)) return { text: "Status unknown", tone: "idle", on: null };
  const attrs = fanState.attributes || {};
  const summary = typeof attrs.summary === "string" ? attrs.summary : "";
  const on = String(fanState.state).toLowerCase() === "on";
  const tail = summary.includes(" — ") ? summary.split(" — ").slice(1).join(" — ") : "";
  return { text: on ? `Running${tail ? ` · ${tail}` : ""}` : "Off", tone: on ? "info" : "idle", on };
}

/** The last completed fan run, as Tapo Smart Controller 0.5.0 publishes it; null when it does not. */
export function lastFanRun(fanStatusState, now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const run = fanStatusState?.attributes?.last_run;
  const start = Date.parse(run?.started_at);
  const minutes = Number(run?.minutes);
  if (!Number.isFinite(start) || !Number.isFinite(minutes)) return null;
  const today = localDateKey(start, timeZone) === localDateKey(now, timeZone);
  const day = today ? "" : `${new Date(start).toLocaleDateString("en-AU", { timeZone, weekday: "short" })} `;
  return `${day}${clockAt(start, timeZone)} · ${minutes < 1 ? "under 1 min" : fmtDuration(minutes * 60)}${run.reason ? ` · ${run.reason}` : ""}`;
}

/** "Shower" while moisture is still rising, then "Drying" until the fan stops. */
export function showerStage(shower, fanStatusState) {
  if (shower === null) return { text: "Shower unknown", tone: "idle" };
  if (!shower) return { text: "No shower detected", tone: "idle" };
  const drying = fanStatusState?.attributes?.bathroom_status === "drying";
  return { text: drying ? "Drying" : "Shower", tone: "info" };
}

class ThermowattBathroomCard extends TwBase {
  setConfig(config) {
    if (!config || !config.name || !config.humidity) throw new Error("name and humidity are required");
    this._config = { timezone: DEFAULT_TIMEZONE, ...config };
    this._key = null;
  }

  getCardSize() {
    return this._config && this._config.compact ? 4 : 8;
  }

  connectedCallback() {
    if (this._chart) this._mountChart();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
    if (this._chart) this._chart.hass = hass;
  }

  _model() {
    const h = this._hass;
    const c = this._config;
    const base = bathroomModel(h, c);
    const numberOf = (id) => {
      const s = validState(h, id);
      const v = s ? Number(s.state) : NaN;
      return Number.isFinite(v) ? v : null;
    };
    const fanMinutes = numberOf(c.fan_duration);
    const towelHours = numberOf(c.towel_duration);
    const button = (plan) => {
      const busy = isPending(plan.key, plan.signature);
      return { label: busy ? "Working…" : plan.label, busy, kind: plan.explain || plan.ask?.options.some((o) => o.path) ? "explain" : plan.action || plan.ask?.options[0].id === "queue" ? "run" : "cancel" };
    };
    const towelSwitch = stateOf(h, c.towel_switch);
    return {
      ...base,
      fan: fanLine(stateOf(h, c.fan_running)),
      towel: towelLine(stateOf(h, c.towel_heating), stateOf(h, c.towel_remaining), towelSwitch),
      background: numberOf(c.background),
      fanButton: button(fanPlan(h, c)),
      towelButton: button(towelPlan(h, c, Date.now(), c.timezone)),
      moisture: c.compact ? null : fanFacts(h, c).moisture,
      stage: showerStage(base.shower, stateOf(h, c.fan_status)),
      lastRun: c.compact ? null : lastFanRun(stateOf(h, c.fan_status), Date.now(), c.timezone),
      fanMinutes,
      towelHours,
    };
  }

  _mountChart() {
    const c = this._config;
    if (!c.history || this._chart) return;
    const el = document.createElement("thermowatt-chart-card");
    try {
      el.setConfig({ ...c.history, title: `${c.name}: humidity, temperature and relays`, icon: "mdi:chart-line" });
    } catch (error) {
      return;
    }
    this._chart = el;
    el.hass = this._hass;
  }

  _render() {
    const c = this._config;
    if (!c || !this._hass) return;
    const m = this._model();
    const shower = m.stage;
    const key = JSON.stringify([m, c.compact]);
    if (!this._r) {
      this._shadow().addEventListener("click", (event) => {
        const fan = event.target.closest("button[data-fan]");
        const towel = event.target.closest("button[data-towel]");
        const info = event.target.closest("button[data-info]");
        const sheet = event.target.closest("button[data-sheet]");
        if (sheet) return void openSheet(this, { kind: sheet.dataset.sheet, bathroom: this._config });
        if (fan) runPlan(this, (hass) => fanPlan(hass, c));
        else if (towel) runPlan(this, (hass) => towelPlan(hass, c, Date.now(), c.timezone));
        else if (info) moreInfo(this, info.dataset.info);
      });
    }
    const button = (kind, attr, label, icon, status) => `<button class="act${kind === "cancel" ? " t-warn" : kind === "run" ? " t-info" : ""}" ${attr}>${iconHtml(icon)}<span class="tx"><span class="n">${escapeHtml(label)}</span>${status ? `<span class="s${status.on ? " on" : ""}">${escapeHtml(status.text)}</span>` : ""}</span></button>`;
    const settings = c.compact
      ? ""
      : `<div class="set">${c.fan_duration ? `<button class="chipbtn" data-sheet="fan" aria-label="Fan settings">${iconHtml("mdi:tune-variant")}Fan settings · ${m.fanMinutes === null ? "—" : `${Math.round(m.fanMinutes)} min`}</button>` : ""}${c.towel_duration ? `<button class="chipbtn" data-sheet="towel" aria-label="Towel rail settings">${iconHtml("mdi:tune-variant")}Towel rail settings · ${m.towelHours === null ? "—" : `${m.towelHours % 1 ? m.towelHours.toFixed(1) : m.towelHours} h`}</button>` : ""}</div>`;
    const html = `<ha-card class="fill"><style>${COMPACT_CSS}
      .nums{display:grid;grid-template-columns:1fr 1fr;gap:10px}
      .bg{font-size:13px;color:var(--secondary-text-color);margin-top:4px}
      .btns{display:grid;grid-template-columns:1fr 1fr;gap:8px}
      @container (max-width:300px){.btns{grid-template-columns:1fr}}
      ${c.compact ? `.btns{gap:6px;margin-top:auto}button.act{padding:7px 9px;gap:7px}button.act ha-icon{--mdc-icon-size:19px}button.act .n{font-size:max(13px,calc(var(--u,11px)*1.2))}button.act .s{font-size:12.5px}` : ""}
      button.act .s.on{color:var(--primary-color)}
      .set{display:flex;flex-wrap:wrap;gap:8px}
      .chipbtn{all:unset;cursor:pointer;box-sizing:border-box;min-height:48px;padding:0 14px;border-radius:999px;display:inline-flex;align-items:center;gap:8px;font-size:14px;color:var(--primary-text-color);border:1px solid var(--divider-color,#444)}
      .chipbtn ha-icon{--mdc-icon-size:16px;color:var(--secondary-text-color)}
      .chipbtn:focus-visible{outline:2px solid var(--primary-color)}
      .chart{margin-top:2px}
    </style><div class="head">${iconHtml("mdi:shower-head")}<div class="title">${escapeHtml(m.name)}</div><span class="chip${toneClass(shower.tone)}">${escapeHtml(shower.text)}</span></div>
      <div class="nums"><div><div class="big">${escapeHtml(m.humidity ?? "—")}${m.humidity === null ? "" : '<span class="unit">%</span>'}</div><div class="lab">Humidity${m.background === null ? "" : ` · usual ${Number(m.background.toFixed(1))}\u00a0%`}</div></div>
      <div><div class="big">${escapeHtml(m.temperature ?? "—")}${m.temperature === null ? "" : '<span class="unit">°C</span>'}</div><div class="lab">Temperature</div></div></div>
      ${c.compact ? "" : `<div><div class="kv"><span class="k">Fan</span><span class="v${toneClass(m.fan.tone)}">${escapeHtml(m.fan.text)}</span></div><div class="kv"><span class="k">Towel rail</span><span class="v${toneClass(m.towel.tone)}">${escapeHtml(m.towel.text)}</span></div>${m.moisture && m.moisture !== "unknown" ? `<div class="kv"><span class="k">Room</span><span class="v${toneClass(m.moisture === "elevated" ? "warn" : "ok")}">${MOISTURE_TEXT[m.moisture]}</span></div>` : ""}${m.lastRun ? `<div class="kv"><span class="k">Last fan run</span><span class="v">${escapeHtml(m.lastRun)}</span></div>` : ""}</div>`}
      <div class="btns">${button(m.fanButton.kind, "data-fan", m.fanButton.label, "mdi:fan", c.compact ? { text: m.fan.on === null ? "Status unknown" : m.fan.on ? "Fan running" : "Fan is off", on: m.fan.on } : null)}${c.towel_switch ? button(m.towelButton.kind, "data-towel", m.towelButton.label, "mdi:radiator", c.compact ? { text: m.towel.short, on: m.towel.on } : null) : ""}</div>
      ${settings}${c.compact ? "" : '<div class="chart"></div>'}</ha-card>`;
    if (this._paint(key, html) && !c.compact && c.history) {
      const slot = this._shadow().querySelector(".chart");
      if (slot) {
        if (!this._chart) this._mountChart();
        if (this._chart) slot.appendChild(this._chart);
      }
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-doors-card>: monitoring only. Shows what the contacts report, how long, a seven-day timeline and a
 * short named event log. A closed garage contact does not say the door is fully open or moving; a closed front
 * door is never "locked". No control of any kind.
 * ---------------------------------------------------------------------------------------------- */
export function doorEvents(rows, names, limit = 12) {
  const events = [];
  for (const [id, rowsOf] of rows) {
    const label = names[id];
    if (!label) continue;
    let previous = null;
    for (const r of rowsOf) {
      const s = r.s.toLowerCase();
      if (s !== "on" && s !== "off") {
        previous = null; // a gap: the next change is not a trustworthy transition
        continue;
      }
      if (previous !== null && previous !== s) events.push({ t: r.t, text: s === "on" ? label.open : label.close, open: s === "on" });
      previous = s;
    }
  }
  return events.sort((a, b) => b.t - a.t).slice(0, limit);
}

export function elapsedText(since, now = Date.now()) {
  const t = Date.parse(since);
  if (!Number.isFinite(t) || now < t) return null;
  const mins = Math.floor((now - t) / 60e3);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} h ${mins % 60} min`;
  return `${Math.floor(hours / 24)} days`;
}

class ThermowattDoorsCard extends TwBase {
  setConfig(config) {
    if (!config || !config.garage_position || !config.front_open) throw new Error("garage_position and front_open are required");
    this._config = { timezone: DEFAULT_TIMEZONE, days: 7, refresh_minutes: 5, ...config };
    this._key = null;
    this._data = null;
    this._loadedAt = 0;
  }

  getCardSize() {
    return 6;
  }

  connectedCallback() {
    this._watchWidth(() => this._render());
    this._ensure();
  }

  set hass(hass) {
    this._hass = hass;
    this._ensure();
    this._render();
    this._wireAlerts();
  }

  _wireAlerts() {
    if (this._alertsWired || !this.shadowRoot) return;
    this._alertsWired = true;
    this.shadowRoot.addEventListener("click", (event) => {
      if (!event.target.closest("button[data-alerts]")) return;
      const c = this._config;
      // one alert setting covers both doors, so either door's popup carries it
      openSheet(this, { kind: "door", door: null, doors: { garage_position: c.garage_position, garage_status: c.garage_status, front_open: c.front_open, path: "lights-doors" }, household: c.household });
    });
  }

  async _ensure() {
    const c = this._config;
    if (!c || !this._hass || this._loading || typeof this._hass.callWS !== "function") return;
    const ids = [c.garage_contact, c.front_contact].filter(Boolean);
    if (!ids.length || (this._loadedAt && Date.now() - this._loadedAt < c.refresh_minutes * 60e3) || (this._retryAt && Date.now() < this._retryAt)) return;
    this._loading = true;
    const to = Math.floor(Date.now() / 60e3) * 60e3;
    const from = to - c.days * 24 * HOUR_MS;
    try {
      const map = await fetchHistory(this._hass, ids, from, to);
      if (this._config !== c) return;
      this._data = { from, to, map };
      this._loadedAt = Date.now();
      this._error = null;
    } catch (error) {
      this._error = String(error && error.message ? error.message : error);
      this._retryAt = Date.now() + 60e3;
    } finally {
      this._loading = false;
      this._key = null;
      this._render();
    }
  }

  _render() {
    const c = this._config;
    const h = this._hass;
    if (!c || !h) return;
    const garage = validState(h, c.garage_position);
    const front = stateOf(h, c.front_open);
    const garageTone = garage && garage.state === "Closed" ? { v: "Closed", t: "ok" } : garage && garage.state === "Not closed" ? { v: "Not closed", t: "warn" } : { v: "Unknown", t: "idle" };
    const frontTone = front && front.state === "off" ? { v: "Closed", t: "ok" } : front && front.state === "on" ? { v: "Open", t: "warn" } : { v: "Unknown", t: "idle" };
    const since = (state, known) => (state && known ? elapsedText(state.last_changed || state.last_updated) : null);
    const names = {};
    if (c.garage_contact) names[c.garage_contact] = { open: "Garage not closed", close: "Garage closed" };
    if (c.front_contact) names[c.front_contact] = { open: "Front door opened", close: "Front door closed" };
    const width = Math.max(240, Math.round((this.clientWidth || this._w || 360) - 32));
    let timeline = "";
    let events = "";
    let chart = null;
    if (this._data) {
      const { from, to, map } = this._data;
      const lanes = [{ kind: "timeline", label: "Door contacts, last 7 days", series: [
        ...(c.garage_contact ? [{ entity: c.garage_contact, label: "Garage", color: "import", onLabel: "not closed", offLabel: "closed", intervals: stateIntervals(map.get(c.garage_contact) || [], from, to) }] : []),
        ...(c.front_contact ? [{ entity: c.front_contact, label: "Front", color: "import", onLabel: "open", offLabel: "closed", intervals: stateIntervals(map.get(c.front_contact) || [], from, to) }] : []),
      ] }];
      chart = stackedChart(lanes, { width, from, to, timeZone: c.timezone, idPrefix: "dr" });
      timeline = chart.html;
      const list = doorEvents(map, names, 12);
      events = list.length
        ? `<div>${list.slice(0, 6).map((e) => `<div class="kv"><span class="k">${escapeHtml(e.text)}</span><span class="v t-${e.open ? "warn" : "idle"}">${escapeHtml(dayClockLabel(e.t, c.timezone))}</span></div>`).join("")}</div>${list.length > 6 ? `<details class="more"><summary>${list.length - 6} earlier</summary>${list.slice(6).map((e) => `<div class="kv"><span class="k">${escapeHtml(e.text)}</span><span class="v">${escapeHtml(dayClockLabel(e.t, c.timezone))}</span></div>`).join("")}</details>` : ""}`
        : '<p class="note">No door changes recorded in the last 7 days.</p>';
    } else if (this._error) events = `<p class="note">Door history is unavailable (${escapeHtml(this._error)}).</p>`;
    else events = '<p class="note">Loading door history…</p>';
    const tile = (name, icon, tone, note, elapsed) => `<div class="door${toneClass(tone.t)}"><div class="dn">${iconHtml(icon)}<span>${name}</span></div><div class="ds">${escapeHtml(tone.v)}${elapsed ? `<span class="el"> · ${escapeHtml(elapsed)}</span>` : ""}</div><div class="dd">${escapeHtml(note)}</div></div>`;
    const key = JSON.stringify([c.household?.doors ? doorsHint(h, c.household, Date.now(), c.timezone) : "", garageTone, frontTone, width, this._loadedAt, this._error, since(garage, garageTone.t !== "idle"), since(front, frontTone.t !== "idle")]);
    const painted = this._paint(
      key,
      `<ha-card class="fill"><style>${COMPACT_CSS}${CHART_CSS}
        .doors{display:grid;grid-template-columns:1fr 1fr;gap:10px}
        .door{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);min-width:0}
        .dn{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--secondary-text-color)}
        .dn ha-icon{--mdc-icon-size:18px;color:var(--tw-tone,var(--secondary-text-color))}
        .ds{font-size:22px;font-weight:600;margin-top:4px;color:var(--tw-tone,var(--primary-text-color))}.ds .el{font-size:14px;font-weight:400;color:var(--secondary-text-color)}
        .dd{font-size:13px;color:var(--secondary-text-color);margin-top:2px;line-height:1.35}
        @container (max-width:360px){.doors{grid-template-columns:1fr}}
        h4{margin:4px 0 0;font-size:12.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--secondary-text-color)}
        .alerts{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:10px;min-height:48px;padding:0 14px;border-radius:12px;border:1px solid var(--divider-color,#444);font-size:14.5px;color:var(--primary-text-color)}
        .alerts ha-icon{--mdc-icon-size:18px;color:var(--secondary-text-color)}.alerts .when{margin-left:auto;color:var(--secondary-text-color);white-space:nowrap}
        .alerts:focus-visible{outline:2px solid var(--primary-color)}
      </style><div class="head">${iconHtml("mdi:shield-home")}<div class="title">Doors</div><span class="chip t-idle">Monitoring only · no controls</span></div>
      ${c.household?.doors ? `<button class="alerts" data-alerts>${iconHtml("mdi:tune-variant")}<span>Door alert settings</span><span class="when">${escapeHtml(doorsHint(h, c.household, Date.now(), c.timezone).replace("monitoring only", ""))} ›</span></button>` : ""}
      <div class="doors">${tile("Garage door", garageTone.t === "warn" ? "mdi:garage-open-variant" : "mdi:garage-variant", garageTone, "Closed-position contact only: it does not show the door fully open or moving.", since(garage, garageTone.t !== "idle"))}${tile("Front door", "mdi:door", frontTone, "Contact only: closed does not mean locked.", since(front, frontTone.t !== "idle"))}</div>
      ${timeline ? `<h4>Last 7 days</h4>${timeline}` : ""}<h4>Recent activity</h4>${events}</ha-card>`
    );
    if (painted && chart) attachChartHover(this._shadow(), chart, { from: this._data.from, to: this._data.to, timeZone: c.timezone });
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-weather-card>: current conditions and a short daily forecast. Forecast days are filtered by the LOCAL
 * calendar date (Australia/Hobart), so a forecast stamped in UTC never shows yesterday after midnight.
 * ---------------------------------------------------------------------------------------------- */
const WEATHER_ICONS = {
  "clear-night": "mdi:weather-night", cloudy: "mdi:weather-cloudy", exceptional: "mdi:alert-circle-outline", fog: "mdi:weather-fog", hail: "mdi:weather-hail",
  lightning: "mdi:weather-lightning", "lightning-rainy": "mdi:weather-lightning-rainy", partlycloudy: "mdi:weather-partly-cloudy", pouring: "mdi:weather-pouring",
  rainy: "mdi:weather-rainy", snowy: "mdi:weather-snowy", "snowy-rainy": "mdi:weather-snowy-rainy", sunny: "mdi:weather-sunny", windy: "mdi:weather-windy", "windy-variant": "mdi:weather-windy-variant",
};
const WEATHER_TEXT = { "clear-night": "Clear", cloudy: "Cloudy", fog: "Fog", hail: "Hail", lightning: "Thunderstorm", "lightning-rainy": "Thunderstorms", partlycloudy: "Partly cloudy", pouring: "Heavy rain", rainy: "Rain", snowy: "Snow", "snowy-rainy": "Sleet", sunny: "Sunny", windy: "Windy", "windy-variant": "Windy", exceptional: "Exceptional" };

export function localDateKey(ms, timeZone = DEFAULT_TIMEZONE) {
  const p = zonedParts(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Daily forecast rows for the next `days` LOCAL dates starting today; earlier local dates are dropped. */
export function dailyForecast(rows, now = Date.now(), timeZone = DEFAULT_TIMEZONE, days = 5) {
  const today = localDateKey(now, timeZone);
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const t = Date.parse(row && row.datetime);
    if (!Number.isFinite(t)) continue;
    const key = localDateKey(t, timeZone);
    if (key < today || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, t, weekday: key === today ? "Today" : weekdayName(zonedParts(t, timeZone).weekday), condition: row.condition, high: Number.isFinite(Number(row.temperature)) ? Number(row.temperature) : null, low: Number.isFinite(Number(row.templow)) ? Number(row.templow) : null, rain: Number.isFinite(Number(row.precipitation)) ? Number(row.precipitation) : null });
  }
  return out.sort((a, b) => a.t - b.t).slice(0, days);
}

class ThermowattWeatherCard extends TwBase {
  setConfig(config) {
    if (!config || !config.entity) throw new Error("entity is required");
    this._config = { timezone: DEFAULT_TIMEZONE, days: 5, ...config };
    this._key = null;
    this._forecast = null;
    this._unsub = null;
  }

  getCardSize() {
    return 3;
  }

  connectedCallback() {
    this._subscribe();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._unsub) {
      Promise.resolve(this._unsub).then((fn) => typeof fn === "function" && fn());
      this._unsub = null;
    }
  }

  set hass(hass) {
    this._hass = hass;
    this._subscribe();
    this._render();
  }

  _subscribe() {
    const c = this._config;
    const h = this._hass;
    if (!c || !h || this._unsub || !h.connection || !h.connection.subscribeMessage || !this.isConnected) return;
    this._unsub = h.connection
      .subscribeMessage(
        (event) => {
          this._forecast = (event && event.forecast) || [];
          this._forecastAt = Date.now();
          this._render();
        },
        { type: "weather/subscribe_forecast", forecast_type: "daily", entity_id: c.entity }
      )
      .catch((error) => {
        this._unsub = null;
        this._fail = String(error && error.message ? error.message : error);
        this._render();
      });
  }

  _render() {
    const c = this._config;
    const h = this._hass;
    if (!c || !h) return;
    const state = stateOf(h, c.entity);
    const attrs = (state && state.attributes) || {};
    const ok = state && !BAD_STATES.includes(String(state.state).toLowerCase());
    const temp = ok && Number.isFinite(Number(attrs.temperature)) ? Number(attrs.temperature) : null;
    const now = Date.now();
    const days = this._forecast ? dailyForecast(this._forecast, now, c.timezone, c.days) : [];
    const key = JSON.stringify([ok && state.state, temp, days, localDateKey(now, c.timezone)]);
    const rain = ok && Number.isFinite(Number(attrs.precipitation)) ? Number(attrs.precipitation) : null;
    const forecastHtml = days.length
      ? `<div class="days">${days.map((d) => `<div class="day"><div class="dw">${escapeHtml(d.weekday)}</div>${iconHtml(WEATHER_ICONS[d.condition] || "mdi:weather-cloudy")}<div class="hi">${d.high === null ? "—" : `${Math.round(d.high)}°`}</div><div class="lo">${d.low === null ? "" : `${Math.round(d.low)}°`}</div></div>`).join("")}</div>`
      : `<p class="note">${this._fail ? "Forecast unavailable." : this._forecast ? "No forecast days." : "Loading forecast…"}</p>`;
    this._paint(
      key,
      `<ha-card class="fill"><style>${COMPACT_CSS}
        ha-card.fill{padding:var(--tw-wx-pad,14px 16px 16px);gap:var(--tw-wx-gap,12px)}
        .cur{display:flex;align-items:center;gap:12px}
        .cur ha-icon{--mdc-icon-size:var(--tw-wx-now,44px);color:var(--primary-color);flex:none}
        .cur .tx{flex:1;min-width:0}.cond{font-size:17px;font-weight:600}.place{font-size:13px;color:var(--secondary-text-color)}
        .cur .big{font-size:34px}
        .days{display:grid;grid-template-columns:repeat(${Math.max(1, Math.min(days.length || 1, c.days))},minmax(0,1fr));gap:4px;text-align:center}
        .day{display:var(--tw-wx-layout,flex);grid-template-columns:1fr 1fr;justify-items:center;line-height:var(--tw-wx-leading,inherit);flex-direction:column;align-items:center;gap:2px;padding:var(--tw-wx-day-pad,6px 2px);border-radius:10px;background:color-mix(in srgb,var(--primary-text-color) 5%,transparent)}
        .day ha-icon,.day .dw{grid-column:1/-1}
        .day ha-icon{--mdc-icon-size:var(--tw-wx-day,26px);color:var(--secondary-text-color)}
        .dw{font-size:13px;color:var(--secondary-text-color)}.hi{font-size:16px;font-weight:600}.lo{font-size:13px;color:var(--secondary-text-color);min-height:1em}
      </style><div class="cur">${iconHtml(ok ? WEATHER_ICONS[state.state] || "mdi:weather-cloudy" : "mdi:weather-cloudy-alert")}<div class="tx"><div class="cond">${escapeHtml(ok ? WEATHER_TEXT[state.state] || niceText(state.state) : "Weather unavailable")}</div><div class="place">${escapeHtml(c.name || "")}${rain === null ? "" : `${c.name ? " · " : ""}${rain} mm`}</div></div><div class="big">${temp === null ? "—" : `${temp.toFixed(1)}<span class="unit">°C</span>`}</div></div>${forecastHtml}</ha-card>`
    );
  }
}

/* ------------------------------------------------------------------------------------------------
 * <thermowatt-attention-strip>: what needs attention, from ONE server-side template shared with the System page, so
 * the two can never disagree. Until the template has answered it says so; it never claims "all normal" without data.
 * ---------------------------------------------------------------------------------------------- */
const PAGE_NAMES = { bathrooms: "Bathrooms", "lights-doors": "Lights & Doors", "hot-water": "Hot water", energy: "Energy", system: "System" };

/** Every current problem in one window, the critical ones first, with a way to the page of each affected device. */
export function problemQuestion(chips) {
  const ordered = [...chips].sort((a, b) => Number(b.tone === "bad") - Number(a.tone === "bad"));
  const critical = ordered.filter((c) => c.tone === "bad").length;
  const pages = [...new Set(ordered.map((c) => c.path))];
  return {
    title: `${chips.length} ${chips.length === 1 ? "problem" : "problems"}${critical && critical < chips.length ? `, ${critical} critical` : ""}`,
    text: ordered.map((c) => `${c.tone === "bad" ? "Critical: " : ""}${c.text}`).join("\n"),
    options: pages.map((path) => ({ label: `Open ${PAGE_NAMES[path]}`, path })),
    cancelLabel: "Close",
  };
}

export function attentionModel(result) {
  const items = Array.isArray(result && result.items) ? result.items.filter((i) => i && i.text) : null;
  if (items === null) return { state: "unknown", chips: [{ text: "Checking system status…", tone: "idle" }] };
  if (!items.length) return { state: "ok", chips: [] };
  return { state: "attention", chips: items.map((i) => ({ text: i.text, tone: TONES.includes(i.tone) ? i.tone : "warn", path: PAGE_NAMES[i.path] ? i.path : "system" })) };
}

class ThermowattAttentionStrip extends TwBase {
  set facts(value) {
    const next = JSON.stringify(value || []);
    if (next === this._factsKey) return;
    this._factsKey = next;
    this._facts = value || [];
    if (this._model) this._render();
  }

  setConfig(config) {
    if (!config || !config.template) throw new Error("template is required");
    this._config = config;
    this._model = attentionModel(null);
    this._key = null;
  }

  getCardSize() {
    return 1;
  }

  connectedCallback() {
    this._subscribe();
    this._render();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._unsub) {
      Promise.resolve(this._unsub).then((fn) => typeof fn === "function" && fn());
      this._unsub = null;
    }
  }

  set hass(hass) {
    this._hass = hass;
    this._subscribe();
    this._render();
  }

  _subscribe() {
    const h = this._hass;
    if (!this._config || !h || this._unsub || !h.connection || !h.connection.subscribeMessage || !this.isConnected) return;
    this._unsub = h.connection
      .subscribeMessage(
        (message) => {
          try {
            if (message.error) throw new Error(message.error);
            this._model = attentionModel(parsePanelResult(message.result));
          } catch (error) {
            this._model = { state: "unknown", chips: [{ text: "System status could not be read", tone: "warn" }] };
          }
          this._render();
        },
        { type: "render_template", template: this._config.template, report_errors: true }
      )
      .catch(() => {
        this._unsub = null;
        this._model = { state: "unknown", chips: [{ text: "System status could not be read", tone: "warn" }] };
        this._render();
      });
  }

  _render() {
    const c = this._config;
    if (!c) return;
    const m = this._model;
    const root = this._shadow();
    if (!this._wired) {
      this._wired = true;
      const go = async (event) => {
        if (event.target.closest("[data-problems]")) {
          const question = problemQuestion(this._model.chips);
          const answer = await askChoice(question);
          if (answer !== null) navigateTo(question.options[answer].path);
          return;
        }
        const path = event.target.closest("[data-path]")?.dataset.path;
        if (path) navigateTo(path);
      };
      root.addEventListener("click", go);
    }
    const tone = m.state === "ok" ? "ok" : m.state !== "attention" ? "idle" : m.chips.some((x) => x.tone === "bad") ? "bad" : "warn";
    const count = m.state === "attention" ? m.chips.length : 0;
    const label = `System: ${count ? `${count} problem${count === 1 ? "" : "s"}: ${m.chips.map((x) => x.text).join(", ")}` : m.state === "ok" ? "everything works" : m.chips.map((x) => x.text).join(", ")}`;
    const shown = count > 1 ? [m.chips.find((x) => x.tone === "bad") || m.chips[0], { text: `+${count - 1} more`, tone: "idle" }] : m.chips;
    const zone = (path, extra) => `<${path ? "button" : "span"} class="zone${extra}"${path ? ` data-path="${escapeHtml(path)}"` : ""}`;
    this._paint(
      JSON.stringify([m, this._facts]),
      `<ha-card class="strip${toneClass(tone)}"><style>${COMPACT_CSS}
        ha-card.strip{flex-direction:row;flex-wrap:wrap;align-items:stretch;gap:2px 4px;padding:3px 6px;background:color-mix(in srgb,var(--tw-tone) 9%,var(--card-background-color,#1c1c1c))}
        .zone{all:unset;box-sizing:border-box;min-width:0;max-width:100%;display:flex;align-items:center;gap:7px;min-height:max(36px,calc(var(--u,11px)*2.9));padding:0 8px;border-radius:9px;font-size:max(13px,calc(var(--u,11px)*1.1));color:var(--secondary-text-color);font-variant-numeric:tabular-nums}
        button.zone{cursor:pointer;-webkit-tap-highlight-color:transparent}button.zone:hover{background:color-mix(in srgb,var(--primary-text-color) 7%,transparent)}
        button.zone:focus-visible{outline:2px solid var(--primary-color);outline-offset:-2px}
        .zone ha-icon{--mdc-icon-size:max(18px,calc(var(--u,11px)*1.6));flex:none}
        .zone.sys{color:var(--primary-text-color);font-weight:600}.zone.sys ha-icon{color:var(--tw-tone)}
        .zone.t-warn:not(.sys){color:var(--tw-warn)}.zone.t-bad:not(.sys){color:var(--tw-bad,#e53935);font-weight:600}
        .zone.faults{padding-left:0;flex:0 1 auto}.zone.faults:empty{display:none}
        .zone .chip{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
        .sp{flex:1}
        /* the wall tablet with its sidebar open: one row while all is well, so the diagram keeps its size. "element off" stays in the label */
        @container (max-width:560px){ha-card.strip{column-gap:0;padding-inline:2px}.zone{padding-inline:7px;gap:5px}}
        @container (min-width:441px) and (max-width:560px){.quiet{display:none}}
        @container (max-width:440px){.zone.wide{order:3;flex-basis:100%}}
      </style>${zone(c.path, " sys")} aria-label="${escapeHtml(label)}">${iconHtml(m.state === "ok" ? "mdi:check-circle" : m.state === "attention" ? "mdi:alert" : "mdi:help-circle-outline")}<span>System</span></${c.path ? "button" : "span"}>${count ? `<button class="zone faults" data-problems aria-label="${escapeHtml(`Show ${count === 1 ? "the problem" : `all ${count} problems`}`)}">` : '<span class="zone faults">'}${shown.map((x) => `<span class="chip${toneClass(x.tone)}">${escapeHtml(x.text)}</span>`).join("")}</${count ? "button" : "span"}><span class="sp"></span>${(this._facts || []).map((f) => `${zone(f.path, `${toneClass(f.tone)}${f.id === "tank" ? " wide" : ""}`)} data-fact="${escapeHtml(f.id)}" aria-label="${escapeHtml(f.text)}" title="${escapeHtml(f.title || "")}">${iconHtml(f.icon)}<span>${escapeHtml(f.text).replace(/( · set \d+°)?( · element off)$/, (all) => `<span class="quiet">${all}</span>`)}</span></${f.path ? "button" : "span"}>`).join("")}</ha-card>`
    );
  }
}

/* A hidden legacy view (/lights, /doors) that sends bookmarks to the combined page. */
class ThermowattRedirectCard extends TwBase {
  setConfig(config) {
    if (!config || typeof config.to !== "string" || !/^[a-z0-9-]+$/.test(config.to)) throw new Error("to must be a view path");
    this._config = config;
  }

  getCardSize() {
    return 1;
  }

  connectedCallback() {
    const to = this._config.to;
    const target = window.location.pathname.replace(/[^/]*\/?$/, to);
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: true } }));
    this._shadow().innerHTML = `<style>.n{padding:16px;color:var(--secondary-text-color,#9b9b9b);font:14px sans-serif}</style><p class="n">This page moved to <a href="${escapeHtml(target)}">${escapeHtml(this._config.label || to)}</a>.</p>`;
  }
}

if (typeof customElements !== "undefined") {
  for (const [tag, klass, name, description] of [
    ["thermowatt-daily-meter-card", ThermowattDailyMeterCard, "Thermowatt meter history", "Daily energy for a dedicated cumulative meter"],
    ["thermowatt-chart-card", ThermowattChartCard, "Thermowatt chart", "Compact aligned history lanes (read only)"],
    ["thermowatt-page", ThermowattPage, "Thermowatt page", "Responsive page container for the Thermowatt cards"],
    ["thermowatt-controls-card", ThermowattControlsCard, "Thermowatt controls", "Buttons for existing authorised controller actions, with confirmation"],
    ["thermowatt-override-card", ThermowattOverrideCard, "Thermowatt hot water override", "Active and scheduled hot water overrides, with the controller's own actions"],
    ["thermowatt-bathroom-card", ThermowattBathroomCard, "Thermowatt bathroom", "One bathroom: readings, status, fan and towel controls, history"],
    ["thermowatt-doors-card", ThermowattDoorsCard, "Thermowatt doors", "Door contacts, seven-day timeline and event log (read only)"],
    ["thermowatt-weather-card", ThermowattWeatherCard, "Thermowatt weather", "Compact current weather and daily forecast"],
    ["thermowatt-attention-strip", ThermowattAttentionStrip, "Thermowatt system strip", "One-line system health from a shared template"],
    ["thermowatt-redirect-card", ThermowattRedirectCard, "Thermowatt redirect", "Sends an old view path to its replacement"],
  ]) {
    if (!customElements.get(tag)) {
      customElements.define(tag, klass);
      window.customCards = window.customCards || [];
      window.customCards.push({ type: tag, name, description });
    }
  }
}
