/* Real Lovelace in the disposable loopback fixture. Every service call is recorded and intercepted. */
const { chromium, expect } = require("@playwright/test");
const fs = require("node:fs");

const { auth } = JSON.parse(fs.readFileSync("/private/browser.json", "utf8"));
const base = "http://127.0.0.1:8123/home-test";
const output = "/results";
const pages = [
  ["home", "Home", "thermowatt-home-page", "4.123 kW"],
  ["energy", "Energy", "[data-period=last24]", "Household energy distribution"],
  ["device-energy", "Device energy", "[data-period=custom]", "Devices"],
  ["hot-water", "Hot water", "thermowatt-daily-meter-card", "Everyday controls"],
  ["bathrooms", "Bathrooms", "thermowatt-bathroom-card", "Drying"],
  ["lights-doors", "Lights & Doors", "thermowatt-doors-card", "Monitoring only"],
  ["system", "System", "thermowatt-panel-card", "GoodWe inverter"],
];
const sizes = [
  { name: "desktop", width: 1920, height: 1080 },
  { name: "tablet-landscape", width: 1204, height: 633 },
  { name: "tablet-portrait", width: 753, height: 1100, hasTouch: true },
  { name: "phone", width: 390, height: 844, hasTouch: true },
];

const HW = "thermann_shadow";
const BATH = "tapo_smart_controller_main_bathroom";
const mode = `sensor.${HW}_hot_water_operating_mode`;
const supervision = `sensor.${HW}_automatic_control_state`;
const automatic = `switch.${HW}_automatic_heater_control`;
const boost = `switch.${HW}_enable_optional_solar_boost`;
const override = `sensor.${HW}_hot_water_override`;
const hold = `button.${HW}_hold_heater_owner_override`;
const resume = `button.${HW}_resume_automatic_control`;
const fault = `sensor.${HW}_controller_fault`;
const acknowledge = `button.${HW}_acknowledge_controller_fault`;
const fan = `switch.${BATH}_fan_manual_override`;
const fanRunning = `binary_sensor.${BATH}_fan_running`;
const towel = `switch.${BATH}_towel_rail_manual_override`;
const towelHeating = `binary_sensor.${BATH}_towel_rail_heating`;

async function main() {
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const reports = [];
  let page;
  let httpDialogHandled = false;
  const go = async (route, canonical = route) => {
    await page.goto(`${base}/${route}`);
    const http = page.locator("dialog-http-pending-config").getByRole("button", { name: "Confirm", exact: true });
    if (!httpDialogHandled) await http.waitFor({ state: "visible", timeout: 12000 }).catch(() => {});
    httpDialogHandled = true;
    if (await http.isVisible()) await http.click();
    await expect(page).toHaveURL(`${base}/${canonical}`);
    await page.locator("thermowatt-home-page, thermowatt-page").waitFor();
    await expect(page.locator("hui-error-card")).toHaveCount(0);
    await expect(page.getByText("This card could not be shown", { exact: false })).toHaveCount(0);
  };

  const callApi = (method, path, body) =>
    page.evaluate(([m, p, b]) => document.querySelector("home-assistant").hass.callApi(m, p, b), [method, path, body]);
  const calls = () => callApi("GET", "home_ui_calls");
  const clear = () => callApi("DELETE", "home_ui_calls");
  const setState = (entity_id, state, attributes = {}) => callApi("POST", "home_ui_state", { entity_id, state, attributes });
  const action = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
  const confirm = () => page.getByRole("alertdialog");
  const targets = (call) => {
    const ids = call.target?.entity_id ?? call.data?.entity_id ?? [];
    return (Array.isArray(ids) ? ids : [ids]).sort();
  };
  const assertCall = async (service, ...ids) => {
    await expect.poll(calls).toHaveLength(1);
    const [result] = await calls();
    expect(result.service).toBe(service);
    expect(targets(result)).toEqual(ids.sort());
  };
  const accept = async (target, service, entity, label = service === "button.press" ? "Confirm" : "Yes, do it") => {
    await clear();
    await target.click();
    await expect(confirm()).toBeVisible();
    expect(await calls()).toEqual([]);
    await confirm().getByRole("button", { name: label, exact: true }).click();
    await expect(confirm()).toHaveCount(0);
    await assertCall(service, entity);
  };
  const layout = () => page.locator("thermowatt-home-page, thermowatt-page").evaluate((card) => {
    const box = card.getBoundingClientRect();
    const overflow = [];
    const slots = card.shadowRoot.querySelectorAll(".slot, .cell");
    const right = Math.min(innerWidth, box.right);
    for (const slot of slots) {
      const bounds = slot.getBoundingClientRect();
      if (bounds.right > right + 2 || slot.scrollWidth > slot.clientWidth + 2) overflow.push(slot.id || slot.className);
    }
    return { width: Math.round(box.width), height: Math.round(box.height), bottom: Math.round(box.bottom), overflow };
  });

  try {
    for (const { name, width, height, hasTouch } of sizes) {
      const context = await browser.newContext({ viewport: { width, height }, locale: "en-AU", hasTouch });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.hostname === "127.0.0.1" ? route.continue() : route.abort();
      });
      await context.addInitScript((fakeAuth) => {
        localStorage.setItem("hassTokens", JSON.stringify(fakeAuth));
        localStorage.setItem("selectedLanguage", JSON.stringify("en"));
      }, auth);
      page = await context.newPage();
      const errors = [];
      const consoleErrors = [];
      const failedRequests = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("response", (res) => { if (res.status() >= 400) failedRequests.push(`${res.status()} ${res.url()}`); });
      for (const [route, title, selector, label] of pages) {
        await go(route);
        await expect(page.locator(selector).first()).toBeVisible();
        await expect(page.getByText(label, { exact: route === "home" }).first()).toBeVisible();
        if (route === "hot-water") await expect(page.locator("thermowatt-daily-meter-card svg.bars")).toBeVisible();
        const tabs = page.getByRole("tab", { name: title, exact: true });
        if (await tabs.count()) await expect(tabs.first()).toBeVisible();
        const facts = await layout();
        expect(facts.width).toBeGreaterThan(width * 0.65);
        expect(facts.overflow, `${route} overflow at ${name}`).toEqual([]);
        await page.screenshot({ path: `${output}/${route}-${name}.png`, fullPage: true });
        reports.push({ name, route, ...facts });
      }
      // the tile and its settings button are separate 48 px targets that never overlap, at every size
      await go("home");
      const split = await page.locator("thermowatt-home-page").evaluate((card) => {
        const pairs = [...card.shadowRoot.querySelectorAll(".tg .tw")].filter((w) => w.querySelector("[data-cog]"));
        const bad = [];
        for (const pair of pairs) {
          const tile = pair.querySelector("button[data-tile]").getBoundingClientRect();
          const cog = pair.querySelector("[data-cog]").getBoundingClientRect();
          const overlap = Math.min(tile.right, cog.right) - Math.max(tile.left, cog.left) > 0.5;
          if (overlap || Math.min(tile.width, tile.height, cog.width, cog.height) < 47.5) {
            bad.push([pair.textContent.trim(), Math.round(tile.width), Math.round(tile.height), Math.round(cog.width), Math.round(cog.height), overlap]);
          }
        }
        return { count: pairs.length, bad };
      });
      expect(split.count).toBeGreaterThan(0);
      expect(split.bad, `tile and settings targets at ${name}`).toEqual([]);
      await clear();
      await page.locator('thermowatt-home-page [data-cog="light.living_room_light"]').click();
      await expect(page.locator("[data-tw-sheet] [role=dialog]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-tw-sheet]")).toHaveCount(0);
      expect(await calls(), `opening settings commands nothing at ${name}`).toEqual([]);

      await clear();
      await go("lights", "lights-doors");
      await go("doors", "lights-doors");
      // monitoring only: the one button there opens the alert settings, and opening them commands nothing
      await expect(page.locator("thermowatt-doors-card button:not([data-alerts])")).toHaveCount(0);
      await page.locator("thermowatt-doors-card [data-alerts]").click();
      await expect(page.locator("[data-tw-sheet] [role=dialog]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-tw-sheet]")).toHaveCount(0);
      expect(await calls()).toEqual([]);

      if (name === "desktop" || name === "phone") {
        await go("home");
        const tile = (id) => page.locator(`thermowatt-home-page button[data-tile="${id}"]`);
        await expect(page.locator("thermowatt-home-page button[data-tile]")).toHaveCount(10);
        // a labelled relay is a light like any other; a garage relay never is, even if labelled
        await expect(tile("switch.garage")).toHaveCount(0);
        await clear();
        await tile("switch.toilet_light").click();
        await assertCall("homeassistant.toggle", "switch.toilet_light");
        await expect(page.locator('[data-money="import"] .v')).toContainText("$");
        await expect(page.locator('[data-money="yesterday"] .v')).toContainText("$");
        await expect(page.getByText(/infrared|illuminator/i)).toHaveCount(0);
        // a light tile toggles that light only
        await clear();
        await tile("light.living_room_light").click();
        await assertCall("light.toggle", "light.living_room_light");
        // doors are monitoring only: a tap opens their page and commands nothing
        await clear();
        await tile("door:garage").click();
        await expect(page).toHaveURL(`${base}/lights-doors`);
        expect(await calls()).toEqual([]);
        await go("home");
        // the fan tile uses the controller's timed override
        await setState(fanRunning, "off");
        await setState(fan, "off");
        await clear();
        await tile("Main Bathroom:fan").click();
        await assertCall("switch.turn_on", fan);
        // the towel tile asks first, and a queued rail is never shown as heating
        await setState(towel, "off");
        await setState(towelHeating, "off");
        await accept(tile("Main Bathroom:towel"), "switch.turn_on", towel, "Request drying");
        await setState(towel, "on");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "3h 10m", { waiting_for_off_peak: true, remaining_seconds: 11400 });
        await expect(tile("Main Bathroom:towel")).toHaveClass(/\bwait\b/);
        await expect(tile("Main Bathroom:towel")).toContainText("Queued");
        await setState(towel, "off");
        // an unavailable control cannot be tapped into a command
        await setState(fanRunning, "unavailable");
        await expect(tile("Main Bathroom:fan")).toHaveClass(/\bna\b/);
        await setState(fanRunning, "off");
        // adding a run to a fan that is already running asks first
        await accept(tile("Ensuite:fan"), "switch.turn_on", "switch.tapo_smart_controller_ensuite_fan_manual_override", "Start timed run");
        // a fault is shown, never commanded
        await setState(`sensor.${BATH}_fan_status`, "fault_relay");
        await clear();
        await tile("Main Bathroom:fan").click();
        await expect(page).toHaveURL(`${base}/bathrooms`);
        expect(await calls()).toEqual([]);
        await setState(`sensor.${BATH}_fan_status`, "idle");

        await go("hot-water");
        await setState(automatic, "on");
        await setState(boost, "on");
        await expect(action(/Optional solar boost.*locked/)).toBeDisabled();
        await accept(action("Automatic heater control: ON"), "switch.turn_off", automatic);
        await setState(automatic, "off");
        await accept(action("Optional solar boost: enabled"), "switch.turn_off", boost);
        await setState(boost, "off");
        await accept(action("Optional solar boost: disabled"), "switch.turn_on", boost);
        await accept(action("Automatic heater control: OFF"), "switch.turn_on", automatic);
        await setState(automatic, "unavailable");
        await expect(action("Automatic heater control: status unknown")).toBeDisabled();
        await setState(automatic, "on");
        // an override is cancelled from its own card, and only after asking
        const ends = new Date(Date.now() + 3600e3).toISOString();
        await setState(mode, "guest");
        await setState(override, "active", {
          time_zone: "Australia/Hobart",
          active: { id: null, start: new Date().toISOString(), end: ends, returns_to_normal_at: ends, target_c: 62, permission: "paid_grid", applied: true },
          scheduled: [],
          recent: [],
        });
        await clear();
        await page.locator('thermowatt-override-card [data-do="cancel"]').click();
        await expect(confirm()).toBeVisible();
        expect(await calls()).toEqual([]);
        await confirm().getByRole("button", { name: "Cancel override", exact: true }).click();
        await expect(confirm()).toHaveCount(0);
        await assertCall("thermann_shadow.cancel_override");
        await setState(override, "none");
        await setState(mode, "automatic");
        await setState(supervision, "observing");
        await accept(action("Automatic heating: active"), "button.press", hold);
        await setState(supervision, "owner_override");
        await accept(action("Automatic heating: on hold"), "button.press", resume);
        await setState(supervision, "fault_locked");
        await setState(fault, "test_fault");
        await expect(action("Automatic heating: not available")).toBeDisabled();
        await accept(action("Acknowledge controller fault"), "button.press", acknowledge);
        await setState(fault, "none");

        await go("bathrooms");
        const mainBath = page.locator("thermowatt-bathroom-card").first();
        await setState(fanRunning, "unavailable");
        await expect(mainBath.locator("[data-fan]")).toBeDisabled();
        await setState(fanRunning, "off");
        await setState(fan, "off");
        await clear();
        await mainBath.locator("[data-fan]").click();
        await assertCall("switch.turn_on", fan);
        await setState(towel, "off");
        await setState(towelHeating, "off");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "0m", { waiting_for_off_peak: false, remaining_seconds: 0 });
        await accept(mainBath.locator("[data-towel]"), "switch.turn_on", towel, "Request drying");
        await setState(towel, "on");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "3h 10m", { waiting_for_off_peak: true, remaining_seconds: 11400 });
        await expect(mainBath.getByText(/waiting for off-peak/i).first()).toBeVisible();
        // running or waiting, however it was started: one button stops the cycle, after asking
        await expect(mainBath.locator("[data-towel]")).toContainText("Stop drying");
        await accept(mainBath.locator("[data-towel]"), "button.press", `button.${BATH}_towel_rail_cancel_drying_schedule`, "Stop drying");
        await setState(towel, "off");
        const ensuite = page.locator("thermowatt-bathroom-card").nth(1);
        await expect(ensuite.locator("[data-towel]")).toContainText("Stop drying"); // an automatic cycle
        await expect(ensuite.getByText(/30 min · Room dry/)).toBeVisible();

        await go("lights-doors");
        await expect(page.getByText("Lighting schedules")).toHaveCount(0);
        await page.locator("thermowatt-doors-card [data-alerts]").click();
        await expect(page.getByText("Front door: alert after")).toBeVisible();
        await expect(page.getByText("Garage door: alert after")).toBeVisible();
        await clear();
        await page.getByRole("button", { name: "More: Garage door: alert after" }).click();
        await assertCall("input_number.set_value", "input_number.household_garage_door_alert_delay");
        await clear();
        await page.getByRole("switch", { name: "24-hour monitoring" }).click();
        await assertCall("timer.start", "timer.household_door_alert_all_day");
        await page.screenshot({ path: `${output}/door-popup-${name}.png` });
        await page.keyboard.press("Escape");
        await clear();
        const lights = page.locator("thermowatt-lights-card");
        const on = await lights.locator(".light.on [data-toggle]").evaluateAll((els) => els.map((el) => el.dataset.toggle));
        expect(on.length).toBeGreaterThan(0);
        await lights.locator("[data-alloff]").click();
        await assertCall("light.turn_off", ...on);

        await go("energy");
        await action("Yesterday").click();
        await expect(page.locator("svg.sankey")).toBeVisible();
        await expect(page.getByText("Same period for every figure:", { exact: true })).toBeVisible();
        await go("device-energy");
        await action("Yesterday").click();
        const list = page.locator("thermowatt-device-energy-card").filter({ has: page.locator("details.dl-row") });
        await expect(list.locator("details.dl-row")).toHaveCount(3);
        await list.locator('[data-table="list"][data-sort="name"]').click();
        const sorted = await list.locator("details.dl-row > summary .n").allTextContents();
        expect(sorted).toEqual(sorted.slice().sort((a, b) => a.localeCompare(b)));
        await list.locator("details.dl-row > summary").first().click();
        await expect(list.locator("details.dl-row[open]").getByText("Last 24 hours (kWh per hour)")).toBeVisible();
      }
      expect(errors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      await context.close();
    }
    console.log(JSON.stringify({ ok: true, reports }));
  } catch (error) {
    await page?.screenshot({ path: `${output}/failure.png`, fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
