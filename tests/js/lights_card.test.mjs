// The Lights card: automatic discovery, filtering, brightness only where it dims, and layout at any count.
import test from "node:test";
import assert from "node:assert/strict";
import { Lights, mod, text } from "./support/fake_ha.mjs";

const light = (name, state = "on", { dimmable = true, brightness = 255, extra = {} } = {}) => ({
  state,
  attributes: { friendly_name: name, supported_color_modes: dimmable ? ["brightness"] : ["onoff"], ...(dimmable && state === "on" ? { brightness } : {}), ...extra },
});
const homeWith = (lights, registry = {}) => {
  const calls = [];
  const states = {};
  const entities = {};
  for (const [id, l] of Object.entries(lights)) {
    states[id] = l;
    entities[id] = registry[id] || {};
  }
  return { states, entities, calls, callService: (domain, service, data) => calls.push([domain, service, data]) };
};
const names = (hass, config = {}) => mod.discoverLights(hass, { discover: true, ...config }).lights.map((l) => l.name);
const make = (hass, config = {}) => {
  const card = new Lights();
  card.setConfig(config);
  card.hass = hass;
  return card;
};
const tiles = (card) => (card.sr.innerHTML.match(/class="light[ "]/g) || []).length;

test("every light is discovered automatically, sorted by name, with no list to maintain", () => {
  const hass = homeWith({ "light.living_room": light("Living room"), "light.dining_room": light("Dining room"), "light.hall": light("Hall", "off") });
  assert.deepEqual(names(hass), ["Dining room", "Hall", "Living room"]);
  hass.states["light.study"] = light("Study"); // a light added later appears on the next update, nothing regenerated
  assert.deepEqual(names(hass), ["Dining room", "Hall", "Living room", "Study"]);
  const numbered = homeWith({ "light.l10": light("Lamp 10"), "light.l2": light("Lamp 2"), "light.l1": light("Lamp 1") });
  assert.deepEqual(names(numbered), ["Lamp 1", "Lamp 2", "Lamp 10"]); // natural ordering for numbered lights
});

test("a third light appears in the rendered card without reconfiguring it", () => {
  const hass = homeWith({ "light.dining_room": light("Dining room"), "light.living_room": light("Living room") });
  const card = make(hass);
  assert.equal(tiles(card), 2);
  assert.match(text(card), /2 of 2 on/);
  hass.states["light.third"] = light("Third light", "off");
  hass.entities["light.third"] = {};
  card.hass = { ...hass }; // Home Assistant pushes a new hass object when states change
  assert.equal(tiles(card), 3);
  assert.match(text(card), /Third light/);
  assert.match(text(card), /2 of 3 on/);
});

test("hidden, disabled, diagnostic, unavailable, grouped, duplicate and excluded lights are not shown", () => {
  const hass = homeWith(
    {
      "light.ok": light("Kitchen"),
      "light.hidden": light("Hidden one"),
      "light.diag": light("Diagnostic one"),
      "light.gone": light("Unavailable one", "unavailable"),
      "light.unknown": light("Unknown one", "unknown"),
      "light.group": light("All downstairs", "on", { extra: { entity_id: ["light.ok", "light.other"] } }),
      "light.dup_a": light("Bulb", "on"),
      "light.dup_b": light("Bulb", "on"),
      "light.excluded": light("Not wanted"),
      "light.labelled": light("Labelled out"),
      "light.other": light("Other"),
    },
    {
      "light.hidden": { hidden: true },
      "light.diag": { entity_category: "diagnostic" },
      "light.dup_a": { device_id: "d1" },
      "light.dup_b": { device_id: "d1" },
      "light.labelled": { labels: ["hide_from_dashboard"] },
    }
  );
  // disabled entities have no state object at all, so they never appear
  const found = mod.discoverLights(hass, { discover: true, exclude: ["light.excluded"], exclude_label: "hide_from_dashboard" });
  assert.deepEqual(found.lights.map((l) => l.name).sort(), ["Bulb", "Kitchen", "Other"]);
  assert.equal(found.unavailable, 2); // reported, so the omission is visible
  const shown = mod.discoverLights(hass, { discover: true, exclude: ["light.excluded"], exclude_label: "hide_from_dashboard", show_unavailable: true });
  assert.ok(shown.lights.some((l) => l.name === "Unavailable one"));
  assert.ok(mod.discoverLights(hass, { discover: true, exclude_groups: false }).lights.some((l) => l.name === "All downstairs")); // groups can be kept
  const card = make(hass, { exclude: ["light.excluded"] });
  assert.match(text(card), /2 unavailable lights are not shown/);
});

test("the label that hides a light is configurable and defaults to hide_from_dashboard", () => {
  const hass = homeWith({ "light.a": light("A"), "light.b": light("B") }, { "light.b": { labels: ["hide_from_dashboard"] } });
  assert.equal(tiles(make(hass)), 1);
  assert.equal(tiles(make(hass, { exclude_label: "something_else" })), 2);
  assert.equal(tiles(make(hass, { exclude_label: "" })), 2);
});

test("brightness sliders appear only for dimmable lights, stay in place disabled when off, and never activate an off light", () => {
  const hass = homeWith({
    "light.dim": light("Dimmable", "on", { brightness: 128 }),
    "light.plain": light("Plain", "on", { dimmable: false }),
    "light.off": light("Switched off", "off"),
    "light.ct": { state: "on", attributes: { friendly_name: "Colour temp", supported_color_modes: ["color_temp"], brightness: 255 } },
  });
  const card = make(hass);
  const html = card.sr.innerHTML;
  assert.equal((html.match(/type="range"/g) || []).length, 3); // dimmable on, dimmable off (disabled), colour-temp on
  assert.match(html, /data-brightness="light.dim" aria-label="Dimmable brightness">/);
  assert.match(html, /value="50"/); // 128 / 255
  assert.match(html, /data-brightness="light.off" aria-label="Switched off brightness" disabled>/);
  assert.equal(html.includes('data-brightness="light.plain"'), false);
  // Changing a disabled or off-light slider must never call light.turn_on
  card.sr.listeners.change({ target: { closest: () => ({ dataset: { brightness: "light.off" }, value: "60", disabled: false }) } });
  card.sr.listeners.change({ target: { closest: () => ({ dataset: { brightness: "light.dim" }, value: "60", disabled: true }) } });
  assert.deepEqual(hass.calls, []);
  assert.equal(mod.brightnessPct({ state: "on", attributes: { brightness: null } }), null);
  assert.equal(mod.brightnessPct({ state: "on", attributes: { brightness: "" } }), null);
  assert.equal(mod.brightnessPct({ state: "on", attributes: { brightness: 128 } }), 50);
  assert.equal(mod.isDimmable({ attributes: { supported_color_modes: ["onoff"] } }), false);
  assert.equal(mod.isDimmable({ attributes: { supported_color_modes: ["rgb"] } }), true);
  assert.equal(mod.isDimmable({ attributes: {} }), false);
});

test("horizontal rows keep power toggle separate from sliders, preserve role=switch and aria-checked, and wrap long names without clipping", () => {
  const hass = homeWith({
    "light.a": light("Bubble Lamp", "on", { brightness: 179 }),
    "light.b": light("Dining room", "off"),
    "light.c": { state: "on", attributes: { friendly_name: "Very long hallway chandelier light fixture name", supported_color_modes: ["onoff"], brightness: null } },
  });
  const card = make(hass, { compact: true });
  const html = card.sr.innerHTML;
  assert.match(html, /role="switch" aria-checked="true" data-toggle="light.a"/);
  assert.match(html, /role="switch" aria-checked="false" data-toggle="light.b"/);
  assert.match(html, /class="lt-s">70%<\/span>/);
  assert.match(html, /class="lt-s">Off<\/span>/);
  assert.match(html, /class="lt-s">On<\/span>/);
  assert.match(html, /class="sl-none"/);
  assert.match(html, /\.lights\{display:flex;flex-direction:column/);
  assert.match(html, /\.lt-n\{[^}]*white-space:normal;overflow-wrap:anywhere;min-width:0/);
  assert.doesNotMatch(html, /\.lt-n\{[^}]*text-overflow:ellipsis/);
  assert.match(html, /Very long hallway chandelier light fixture name<\/span>/);
  assert.match(html, /input\[type=range\]:disabled\{[^}]*pointer-events:none/);
});

test("tapping switches the light the other way; moving the slider sets its brightness; an unavailable light is inert", async () => {
  const hass = homeWith({ "light.dim": light("Dimmable", "on", { brightness: 255 }), "light.gone": light("Gone", "unavailable") });
  const card = make(hass, { show_unavailable: true });
  assert.match(card.sr.innerHTML, /data-toggle="light.gone" disabled/);
  mod.clearPending();
  card.isConnected = true;
  const press = (id, disabled) => ({ dataset: { toggle: id }, disabled, closest: () => null });
  card.sr.listeners.click({ target: { closest: () => press("light.dim", false) } });
  card.sr.listeners.click({ target: { closest: () => press("light.gone", true) } });
  card.sr.listeners.change({ target: { closest: () => ({ dataset: { brightness: "light.dim" }, value: "40" }) } });
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(hass.calls, [["light", "turn_off", { entity_id: "light.dim" }], ["light", "turn_on", { entity_id: "light.dim", brightness_pct: 40 }]]);
});

test("pinned lights keep their order and names; names can be overridden", () => {
  const hass = homeWith({ "light.a": light("Alpha"), "light.b": light("Bravo"), "light.c": light("Charlie") });
  assert.deepEqual(names(hass, { lights: [{ entity: "light.c", name: "Pinned first" }] }), ["Pinned first", "Alpha", "Bravo"]);
  assert.deepEqual(names(hass, { names: { "light.b": "Renamed" } }), ["Alpha", "Charlie", "Renamed"]);
  assert.throws(() => new Lights().setConfig({ lights: [{ entity: "sensor.x" }] }), /light or switch entity/);
  assert.doesNotThrow(() => new Lights().setConfig({ lights: [{ entity: "switch.x" }] })); // a relay-wired light
});

test("the layout scales from two to ten lights: density steps down and every light is shown", () => {
  for (const count of [2, 3, 5, 10]) {
    const spec = {};
    for (let i = 1; i <= count; i += 1) spec[`light.l${i}`] = light(`Light ${i}`, i % 2 ? "on" : "off");
    const card = make(homeWith(spec));
    assert.equal(tiles(card), count, `${count} lights`);
    const density = count > 8 ? "dense" : count > 4 ? "medium" : "roomy";
    assert.match(card.sr.innerHTML, new RegExp(`class="lights ${density}"`), `${count} lights use ${density}`);
    assert.match(text(card), new RegExp(`${Math.ceil(count / 2)} of ${count} on`));
  }
});

test("no lights at all says so instead of rendering an empty card", () => {
  assert.match(text(make(homeWith({}))), /No lights were found/);
});

test("a light without a friendly name gets a readable name, not its entity ID", () => {
  const hass = homeWith({ "light.hall_light": { state: "on", attributes: { supported_color_modes: ["onoff"] } } });
  assert.deepEqual(names(hass), ["Hall light"]);
  assert.equal(mod.prettyEntityName("light.kitchen_island_lamp"), "Kitchen island lamp");
});

test("troubleshooting is collapsed by default and an unlabelled lamp-like switch is never shown as a light", () => {
  const hass = homeWith({ "light.hall": light("Hall"), "switch.garden_lamp": { state: "on", attributes: { friendly_name: "Garden lamp" } }, "switch.garage_relay": { state: "off", attributes: { friendly_name: "Garage relay" } } });
  const card = make(hass, { diagnostics: true });
  const html = card.sr.innerHTML;
  assert.match(html, /<details class="diag"><summary>Troubleshooting: why some lights are not shown/);
  assert.doesNotMatch(html, /<details class="diag" open>/, "never expanded by default");
  assert.match(html, /Troubleshooting: switches that look like lamps/);
  assert.equal(tiles(card), 1, "only the real light is a tile; the lamp-like switch is only a hint");
  assert.deepEqual(names(hass), ["Hall"]);
});

test("a switch the owner labels show_as_light appears; firmware, garage and fan switches never do", () => {
  const hass = homeWith(
    {
      "switch.porch": { state: "on", attributes: { friendly_name: "Porch relay" } },
      "switch.garage_door_relay": { state: "off", attributes: { friendly_name: "Garage door relay" } },
      "switch.main_fan": { state: "off", attributes: { friendly_name: "Main fan" } },
      "switch.plug_auto_update": { state: "on", attributes: { friendly_name: "Plug auto update" } },
    },
    { "switch.porch": { labels: ["show_as_light"] }, "switch.plug_auto_update": { entity_category: "config" } }
  );
  assert.deepEqual(names(hass), ["Porch relay"]);
});

test("a plug's own settings are never offered as lamps, but a real lamp plug still is", () => {
  const sw = (name, state = "on") => ({ state, attributes: { friendly_name: name } });
  const hass = homeWith(
    {
      "switch.bubble_lamp_auto_update_enabled": sw("Bubble Lamp Auto-update enabled"),
      "switch.dining_room_light_auto_off_enabled": sw("Dining Room Light Auto-off enabled"),
      "switch.garden_lamp_plug": sw("Garden lamp plug", "off"),
      "switch.porch_light_settings": sw("Porch light settings"),
    },
    { "switch.porch_light_settings": { entity_category: "config" } },
  );
  const found = mod.discoverLights(hass, { discover: true });
  assert.deepEqual(found.candidates.map((c) => c.entityId), ["switch.garden_lamp_plug"]);
});

test("a card removed during a drag shows the light's state again when it returns", () => {
  const hass = homeWith({ "light.dim": light("Dimmable", "on", { brightness: 255 }) });
  const card = make(hass, {});
  card._dragging = true;
  card.disconnectedCallback();
  card.hass = homeWith({ "light.dim": light("Dimmable", "on", { brightness: 51 }) });
  assert.match(card.sr.innerHTML, /value="20"/);
});
