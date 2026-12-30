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
  { name: "desktop-no-sidebar", width: 1920, height: 1080, bar: "auto" },
  { name: "tablet-landscape", width: 1204, height: 633, bar: "docked", hasTouch: true },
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
const tariffState = "sensor.tapo_smart_controller_electricity_tariff_status";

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
    if (await http.isVisible()) {
      await http.click();
      await http.waitFor({ state: "hidden" });
    }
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
  /** A question with several possible actions: open it, read it, choose one. */
  const choose = async (target, label, words) => {
    await clear();
    await target.click();
    await expect(confirm()).toBeVisible();
    if (words) await expect(confirm()).toContainText(words);
    expect(await calls()).toEqual([]);
    await confirm().getByRole("button", { name: label, exact: true }).click();
    await expect(confirm()).toHaveCount(0);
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
    for (const { name, width, height, hasTouch, bar } of sizes) {
      const context = await browser.newContext({ viewport: { width, height }, locale: "en-AU", colorScheme: "dark", hasTouch });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.hostname === "127.0.0.1" ? route.continue() : route.abort();
      });
      await context.addInitScript(([fakeAuth, sidebar]) => {
        if (sidebar) localStorage.setItem("dockedSidebar", JSON.stringify(sidebar));
        localStorage.setItem("hassTokens", JSON.stringify(fakeAuth));
        localStorage.setItem("selectedLanguage", JSON.stringify("en"));
      }, [auth, bar]);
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
        if (route === "lights-doors") {
          const labels = await page.locator("thermowatt-lights-card .lt-n").evaluateAll((nodes) => ({
            count: nodes.length,
            clipped: nodes.filter((n) => n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1).map((n) => n.textContent),
          }));
          expect(labels.count).toBe(6);
          expect(labels.clipped, `light labels at ${name}`).toEqual([]);
        }
        const facts = await layout();
        expect(facts.width).toBeGreaterThan(width * 0.65);
        if (route === "home" && width >= 1148 && height >= 576) expect(facts.bottom, `Home fits ${name}`).toBeLessThanOrEqual(height + 1);
        if (route === "hot-water") await expect(page.getByText("Solar boost history · 8 days")).toBeVisible();
        if (route === "device-energy") await expect(page.locator(".dl-row.residual summary")).toBeVisible();
        expect(facts.overflow, `${route} overflow at ${name}`).toEqual([]);
        await page.screenshot({ path: `${output}/${route}-${name}.png`, fullPage: true });
        reports.push({ name, route, ...facts });
      }
      // the tile and its settings button are separate 48 px targets that never overlap, at every size
      await go("home");
      const split = await page.locator("thermowatt-home-page").evaluate((card) => {
        const pairs = [...card.shadowRoot.querySelectorAll(".tg .tw")].filter((w) => w.querySelector("[data-cog]"));
        const bad = [];
        for (const line of card.shadowRoot.querySelectorAll("button[data-tile] .s span")) {
          const text = line.getBoundingClientRect();
          const box = line.closest("button").getBoundingClientRect();
          if (text.right > box.right + 1 || text.bottom > box.bottom + 1) bad.push(["cut off", line.textContent]);
        }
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
      await expect(page.locator('thermowatt-home-page [data-group="lights"] button[data-tile]')).toHaveCount(6);
      expect(split.bad, `tile and settings targets at ${name}`).toEqual([]);
      await clear();
      await page.locator('thermowatt-home-page [data-cog="light.living_room_light"]').click();
      await expect(page.locator("[data-tw-sheet] [role=dialog]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-tw-sheet]")).toHaveCount(0);
      expect(await calls(), `opening settings commands nothing at ${name}`).toEqual([]);

      // an incomplete bill is named in its headline, at the same size as a complete one and with nothing cut off
      const money = page.locator("thermowatt-home-page ha-card.money");
      await expect(money.locator('[data-money="total"] .v')).toContainText("$");
      const usual = (await money.boundingBox()).height;
      for (const [state, change, before, label, value, sub, yesterday] of [
        ["partial", { missingHours: 2, expectedHours: 14 }, { state: "partial", missingHours: 5, expectedHours: 24 }, "Partial estimate today", /^\$\d+\.\d\d$/, "2 of 14 h missing", /Yesterday \$\d+\.\d\d \(partial\)/],
        ["severe", { missingHours: 13, expectedHours: 14, total: null, energy: null }, { state: "severe", total: null }, "Not enough data today", /^—$/, "13 of 14 h missing", /Yesterday not enough data/],
        ["none", { missingHours: 14, expectedHours: 14, total: null, energy: null, importKwh: null, importCost: null, exportKwh: null, exportCredit: null }, { state: "none", total: null }, "Estimated cost today", /^—$/, "no energy records today", /Yesterday no data/],
      ]) {
        await page.locator("thermowatt-home-page").evaluate((card, [today, yesterday]) => {
          card._money = { ...card._money, today: { ...card._money.today, ...today }, yesterday: { ...card._money.yesterday, ...yesterday } };
          card._paintMoney();
        }, [{ state, ...change }, before]);
        await expect(money.locator('[data-money="total"] .k')).toHaveText(label);
        await expect(money.locator('[data-money="total"] .v')).toHaveText(value);
        await expect(money.locator('[data-money="total"] .s')).toHaveText(sub);
        await expect(money.locator('[data-money="supply"] .v')).toHaveText("$1.72"); // what is known stays
        await expect(money.locator('[data-money="yesterday"]')).toHaveText(yesterday);
        const cut = await money.evaluate((card) => [...card.querySelectorAll(".k,.v,.s,.t,.hint")].filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 || el.getBoundingClientRect().right > card.getBoundingClientRect().right + 1).map((el) => el.textContent));
        expect(cut, `${state} bill at ${name}`).toEqual([]);
        expect((await money.boundingBox()).height, `${state} bill height at ${name}`).toBeLessThan(usual + 18);
        await money.screenshot({ path: `${output}/bill-${state}-${name}.png` });
      }
      // the Energy page with rows that the recorder really does not return: three hours of yesterday, three days of last week
      await page.evaluate(() => {
        const zone = "Australia/Hobart";
        const parts = (ms) => new Date(ms).toLocaleString("sv-SE", { timeZone: zone }).split(" ");
        const [today] = parts(Date.now());
        const shift = (days) => new Date(Date.parse(`${today}T12:00:00Z`) + days * 864e5);
        const monday = -((shift(0).getUTCDay() + 6) % 7) - 7;
        const gone = [0, 1, 2].map((n) => shift(monday + n).toISOString().slice(0, 10));
        const yesterday = shift(-1).toISOString().slice(0, 10);
        const lost = (row) => {
          const [date, clock] = parts(typeof row.start === "number" ? row.start : Date.parse(row.start));
          return gone.includes(date) || (date === yesterday && ["01", "02", "03"].includes(clock.slice(0, 2)));
        };
        const { connection } = document.querySelector("home-assistant").hass;
        const send = connection.sendMessagePromise.bind(connection);
        connection.sendMessagePromise = async (message) => {
          const reply = await send(message);
          if (message.type !== "recorder/statistics_during_period") return reply;
          return Object.fromEntries(Object.entries(reply).map(([id, rows]) => [id, id.endsWith("total_energy_import") ? rows.filter((row) => !lost(row)) : rows]));
        };
        history.pushState(null, "", "/home-test/energy");
        window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
      });
      const billRow = (key) => page.locator(`tr[data-cost="${key}"]`);
      await expect(billRow("yesterday")).toContainText(/4 of 2[345] h missing/); // and the hour after the gap, which holds its energy
      await expect(billRow("yesterday").locator("[data-state=partial]")).toContainText("Partial estimate");
      await expect(billRow("lastweek").locator("[data-state=severe]")).toContainText(/^—Not enough data\. Known: \$\d+\.\d\d$/);
      await expect(billRow("lastmonth").locator("[data-state=complete],[data-state=partial]")).toContainText(/complete|Partial estimate/); // last week can lie in it
      const energy = await layout();
      expect(energy.overflow, `incomplete bills overflow at ${name}`).toEqual([]);
      await billRow("today").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${output}/energy-incomplete-${name}.png` });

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
        await expect(page.locator("thermowatt-home-page button[data-tile]")).toHaveCount(12);
        // a labelled relay is a light like any other; a garage relay never is, even if labelled
        await expect(tile("switch.garage")).toHaveCount(0);
        await clear();
        await tile("switch.toilet_light").click();
        await assertCall("tapo_smart_controller.household_light", "switch.toilet_light");
        // sent, not seen yet: the tile says so, and more taps send nothing
        await expect(tile("switch.toilet_light")).toHaveAttribute("aria-busy", "true");
        await expect(tile("switch.toilet_light")).toContainText("Working");
        await tile("switch.toilet_light").click();
        await tile("switch.toilet_light").click();
        expect(await calls()).toHaveLength(1);
        await setState("switch.toilet_light", "on", { friendly_name: "Toilet light" });
        await expect(tile("switch.toilet_light")).toHaveClass(/\bon\b/);
        await expect(tile("switch.toilet_light")).toHaveAttribute("aria-busy", "false");
        await setState("switch.toilet_light", "off", { friendly_name: "Toilet light" });
        await expect(page.locator('[data-money="total"] .v')).toContainText("$");
        await expect(page.locator('[data-money="supply"] .v')).toHaveText("$1.72");
        await expect(page.locator('[data-money="yesterday"]')).toContainText("$");
        // the status line: a tick and "System", nothing else, and every part opens its own page
        const strip = page.locator("thermowatt-attention-strip");
        await expect(strip.locator(".zone.sys")).toHaveText("System");
        await expect(strip).not.toContainText(/normal|Details/);
        for (const [zone, to] of [[".zone.sys", "system"], ['[data-fact="tank"]', "hot-water"], ['[data-fact="tariff"]', "energy"], [null, "energy"]]) {
          await (zone ? strip.locator(zone) : page.locator("ha-card.money")).click();
          await expect(page).toHaveURL(`${base}/${to}`);
          await go("home");
        }
        await expect(page.getByText(/infrared|illuminator/i)).toHaveCount(0);
        // a light tile switches that light only, the other way
        await clear();
        await tile("light.living_room_light").click();
        await assertCall("tapo_smart_controller.household_light", "light.living_room_light");
        expect((await calls())[0].data.on).toBe(true);
        // once the controller confirms it, a message says when automatic control resumes and offers to change that
        const lampSensor = "sensor.tapo_smart_controller_lamps_automation";
        const before = await page.evaluate((id) => document.querySelector("home-assistant").hass.states[id], lampSensor);
        const byHand = { on: true, hold: "next_change", until: null, source: "dashboard", waiting_for_room: false };
        await setState(lampSensor, before.state, { ...before.attributes, lights: before.attributes.lights.map((l) => (l.entity_id === "light.living_room_light" ? { ...l, override: byHand } : l)) });
        await expect(page.getByText(/Living room light stays on until/).first()).toBeVisible();
        await page.screenshot({ path: `${output}/light-message-${name}.png` });
        await page.getByRole("button", { name: "Change", exact: true }).click();
        await expect(page.locator("[data-tw-sheet] [role=dialog]")).toContainText("Living room light");
        await page.keyboard.press("Escape");
        await setState(lampSensor, before.state, before.attributes);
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
        await setState(fan, "on", { remaining_seconds: 1100, configured_minutes: 20 });
        await setState(fanRunning, "on");
        await choose(tile("Main Bathroom:fan"), "10 min longer", "19 min left");
        await assertCall("tapo_smart_controller.run_fan", fan);
        expect((await calls())[0].data.minutes).toBe(29);
        await setState(fan, "off", { configured_minutes: 20 });
        await setState(fanRunning, "off");
        // at off-peak the towel tile starts at once; at the peak price it says that drying is only queued
        await setState(towel, "off");
        await setState(towelHeating, "off");
        await setState(tariffState, "off_peak");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "0m", { waiting_for_off_peak: false, remaining_seconds: 0 });
        await clear();
        await tile("Main Bathroom:towel").click();
        await assertCall("switch.turn_on", towel);
        await setState(tariffState, "peak");
        await setState(towel, "off", { again: 1 });
        await setState(`sensor.${BATH}_towel_rail_status`, "idle2"); // answers the first press
        await accept(tile("Main Bathroom:towel"), "switch.turn_on", towel, "Queue drying");
        await setState(`sensor.${BATH}_towel_rail_status`, "idle");
        await setState(towel, "on");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "3h 10m", { waiting_for_off_peak: true, remaining_seconds: 11400 });
        await expect(tile("Main Bathroom:towel")).toHaveClass(/\bwait\b/);
        await expect(tile("Main Bathroom:towel")).toContainText("Queued");
        await choose(tile("Main Bathroom:towel"), "Keep it queued", "only heats at the off-peak price");
        expect(await calls()).toEqual([]);
        await setState(towel, "off");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "0m", { waiting_for_off_peak: false, remaining_seconds: 0 });
        // an unavailable control explains itself and cannot be tapped into a command
        await setState(fanRunning, "unavailable");
        await expect(tile("Main Bathroom:fan")).toHaveClass(/\bna\b/);
        await choose(tile("Main Bathroom:fan"), "Close", "cannot reach the fan");
        expect(await calls()).toEqual([]);
        await setState(fanRunning, "off");
        // stopping a fan in a damp room says what that leaves behind
        await clear();
        await tile("Ensuite:fan").click();
        await expect(confirm()).toContainText("still damp (71 %, usually about 50 %)");
        await page.screenshot({ path: `${output}/fan-question-${name}.png` });
        await page.keyboard.press("Escape");
        await expect(confirm()).toHaveCount(0);
        expect(await calls()).toEqual([]);
        await choose(tile("Ensuite:fan"), "Stop anyway");
        await assertCall("tapo_smart_controller.stop_fan", "switch.tapo_smart_controller_ensuite_fan_manual_override");
        // a fault is shown, never commanded
        await setState(`sensor.${BATH}_fan_status`, "fault_relay");
        await clear();
        await choose(tile("Main Bathroom:fan"), "Open the Bathrooms page", "relay fault");
        await expect(page).toHaveURL(`${base}/bathrooms`);
        expect(await calls()).toEqual([]);
        await setState(`sensor.${BATH}_fan_status`, "idle", { moisture: "normal" });

        // schedules: open a lamp's settings, read them, change one, add one, and leave with Back
        await go("home");
        await clear();
        await page.locator('thermowatt-home-page [data-cog="light.living_room_light"]').click();
        const sheet = page.locator("[data-tw-sheet] [role=dialog]");
        await expect(sheet).toContainText("Switched off by hand");
        await expect(sheet).toContainText("On · 45 min before sunset to sunrise · every day");
        await page.screenshot({ path: `${output}/light-popup-${name}.png` });
        await sheet.getByRole("button", { name: "Resume automatic now" }).click();
        await assertCall("tapo_smart_controller.household_resume", "light.living_room_light");
        await clear();
        await sheet.locator('select[data-k="hold"]').selectOption({ label: "For 2 hours" });
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0].data).toMatchObject({ on: false, hold: "duration", minutes: 120 });
        // a time is typed digit by digit and sent once, with its button
        await clear();
        await sheet.locator('input[data-k="until"]').pressSequentially("0930PM", { delay: 120 });
        expect(await calls()).toEqual([]);
        await sheet.getByRole("button", { name: "Set", exact: true }).click();
        await expect.poll(calls).toHaveLength(1);
        const held = (await calls())[0].data;
        expect(held).toMatchObject({ on: false, hold: "until" });
        expect(await page.evaluate((iso) => new Date(iso).toLocaleTimeString("en-AU", { timeZone: "Australia/Hobart", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }), held.until)).toBe("21:30");
        // the light changes while "Keep it off" is in use: the opposite is never sent
        await clear();
        await sheet.locator('select[data-k="hold"]').focus();
        await setState("light.living_room_light", "on", { supported_color_modes: ["brightness"], brightness: 255 });
        await expect(sheet.locator('[data-k="power"]')).toHaveAttribute("aria-checked", "true");
        await sheet.locator('select[data-k="hold"]').selectOption({ label: "For 1 hour" });
        await expect(sheet.locator(".say, [role=alert]").first()).toContainText("the light changed while you were choosing");
        expect(await calls()).toEqual([]);
        await setState("light.living_room_light", "off", { supported_color_modes: ["brightness"] });
        // a pause can be ended
        const lampsId = "sensor.tapo_smart_controller_lamps_automation";
        const lamps = await page.evaluate((id) => document.querySelector("home-assistant").hass.states[id], lampsId);
        await setState(lampsId, "Suspended", { ...lamps.attributes, suspended: true });
        await expect(sheet.locator('select[data-k="pause"]')).toHaveValue("forever");
        await sheet.locator('select[data-k="pause"]').selectOption({ label: "Not paused" });
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0].data).toEqual({ automation: "lamps", resume: true });
        await setState(lampsId, lamps.state, lamps.attributes);
        await clear();
        await sheet.getByRole("button", { name: /Weekend morning/ }).click();
        const form = page.locator("[data-tw-schedule] [role=dialog]");
        await expect(form).toBeVisible();
        await expect(form.getByLabel("Sat")).toBeChecked();
        await page.screenshot({ path: `${output}/schedule-form-${name}.png` });
        await page.goBack(); // Android's Back closes the form only
        await expect(form).toHaveCount(0);
        await expect(sheet).toBeVisible();
        expect(await calls()).toEqual([]);
        await sheet.getByRole("button", { name: "Add a schedule" }).click();
        await form.getByRole("button", { name: "Save" }).click();
        await expect(form.getByRole("alert")).toHaveText("Give the schedule a name.");
        await form.getByLabel("Name").fill("Dinner");
        await form.locator('[name="start_kind"]').selectOption("sunset");
        await form.locator('[name="start_offset"]').fill("-30");
        await form.locator('[name="end_at"]').fill("20:15");
        await form.getByLabel("Sun", { exact: true }).uncheck({ force: true });
        await form.getByRole("button", { name: "Save" }).click();
        await expect(form).toHaveCount(0);
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0]).toMatchObject({
          service: "tapo_smart_controller.household_save_schedule",
          data: { automation: "lamps", schedule: { name: "Dinner", mode: "on", start: { kind: "sunset", offset: -30 }, end: { kind: "time", at: "20:15" }, days: [0, 1, 2, 3, 4, 5], enabled: true } },
        });
        await clear();
        await sheet.getByRole("button", { name: /Weekend morning/ }).click();
        await form.getByRole("button", { name: "Delete" }).click();
        await expect(confirm()).toContainText("Weekend morning");
        expect(await calls()).toEqual([]);
        await confirm().getByRole("button", { name: "Delete schedule" }).click();
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0].data).toEqual({ automation: "lamps", schedule_id: "s2" });
        await page.goBack();
        await expect(sheet).toHaveCount(0);
        await expect(page).toHaveURL(`${base}/home`);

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
        // two problems at once on Home: the worst by name, the rest counted, and a tap opens the System page
        const problems = [{ message: "Front door contact is offline.", severity: "warning", device: "Front door contact", module: "front_door_lock", code: "contact_unavailable" }];
        await setState("binary_sensor.tapo_smart_controller_controller_health_problem", "on");
        await setState("sensor.tapo_smart_controller_active_health_warnings", "1", { issues: problems });
        await go("home");
        const system = page.locator("thermowatt-attention-strip .zone.sys");
        const faults = page.locator("thermowatt-attention-strip [data-problems]");
        await expect(faults).toContainText(/Heating control problem\s*\+\d more/);
        await expect(system).toHaveAttribute("aria-label", /Front door contact is offline/);
        await page.screenshot({ path: `${output}/home-problems-${name}.png` });
        // the problems open their details and lead to the affected page; "System" goes straight to its page
        await faults.click();
        await expect(confirm()).toContainText("Critical: Heating control problem");
        await expect(confirm()).toContainText("Front door contact is offline");
        await page.screenshot({ path: `${output}/problem-details-${name}.png` });
        await confirm().getByRole("button", { name: "Open Lights & Doors", exact: true }).click();
        await expect(page).toHaveURL(`${base}/lights-doors`);
        await go("home");
        await system.click();
        await expect(page).toHaveURL(`${base}/system`);
        await setState("binary_sensor.tapo_smart_controller_controller_health_problem", "off");
        await setState("sensor.tapo_smart_controller_active_health_warnings", "0", { issues: [] });
        await setState(fault, "none");
        await setState(supervision, "observing");

        await go("bathrooms");
        const mainBath = page.locator("thermowatt-bathroom-card").first();
        await setState(fanRunning, "unavailable");
        await choose(mainBath.locator("[data-fan]"), "Close", "cannot reach the fan");
        await setState(fanRunning, "off");
        await setState(fan, "off");
        await clear();
        await mainBath.locator("[data-fan]").click();
        await assertCall("switch.turn_on", fan);
        await setState(towel, "off");
        await setState(towelHeating, "off");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "0m", { waiting_for_off_peak: false, remaining_seconds: 0 });
        await accept(mainBath.locator("[data-towel]"), "switch.turn_on", towel, "Queue drying");
        await setState(towel, "on");
        await setState(`sensor.${BATH}_towel_rail_remaining_time`, "3h 10m", { waiting_for_off_peak: true, remaining_seconds: 11400 });
        await expect(mainBath.getByText(/waiting for off-peak/i).first()).toBeVisible();
        // running or waiting, however it was started: one button stops the cycle, after asking
        await expect(mainBath.locator("[data-towel]")).toContainText("Cancel queued drying");
        await accept(mainBath.locator("[data-towel]"), "button.press", `button.${BATH}_towel_rail_cancel_drying_schedule`, "Cancel drying");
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
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0].data).toEqual({ automation: "doors", delays: { garage_door: 11 } });
        await clear();
        // switching the alerts off says what is lost, and keeping them sends nothing
        await page.getByRole("switch", { name: "Alert when left open" }).click();
        await expect(confirm()).toContainText("Nobody will be told");
        await page.screenshot({ path: `${output}/door-alerts-off-${name}.png` });
        await confirm().getByRole("button", { name: "Keep the alerts" }).click();
        await expect(confirm()).toHaveCount(0);
        expect(await calls()).toEqual([]);
        await page.getByRole("switch", { name: "Alert when left open" }).click();
        await confirm().getByRole("button", { name: "Turn alerts off" }).click();
        await expect.poll(calls).toHaveLength(1);
        expect((await calls())[0].data).toEqual({ automation: "doors", enabled: false });
        await clear();
        await page.getByRole("switch", { name: "24-hour monitoring", exact: true }).click();
        await assertCall("tapo_smart_controller.household_watch_doors");
        expect((await calls())[0].data).toEqual({ on: true });
        await page.screenshot({ path: `${output}/door-popup-${name}.png` });
        await page.keyboard.press("Escape");
        await clear();
        const lights = page.locator("thermowatt-lights-card");
        const on = await lights.locator(".light.on [data-toggle]").evaluateAll((els) => els.map((el) => el.dataset.toggle));
        expect(on.length).toBeGreaterThan(0);
        await lights.locator("[data-alloff]").click();
        await assertCall("light.turn_off", ...on);

        await go("energy");
        const year = new Date().getFullYear();
        await action("Custom range").click();
        for (const [side, day] of [["from", "01"], ["to", "05"]]) await page.locator(`input[data-range="${side}"]`).pressSequentially(`12${day}${year}`, { delay: 80 });
        await action("Show").click();
        await expect(page.locator('tr[data-cost="custom"]')).toContainText("5 days");
        await action("Yesterday").click();
        await expect(page.locator("svg.sankey")).toBeVisible();
        await expect(page.getByText("Same period for every figure:", { exact: true })).toBeVisible();
        await page.getByText("Live power now", { exact: true }).click();
        await expect(page.locator("thermowatt-power-flow-card")).toBeVisible();
        await go("hot-water");
        await page.getByText("Earlier days and method").click();
        await expect(page.locator(".boost .kv")).toHaveCount(48);
        await page.getByText("Cloud and command diagnostics").click();
        await expect(page.getByText("Polling and cloud", { exact: true })).toBeVisible();
        await go("device-energy");
        await action("Yesterday").click();
        const list = page.locator("thermowatt-device-energy-card").filter({ has: page.locator("details.dl-row") });
        await expect(list.locator("details.dl-row[data-id]")).toHaveCount(3);
        await expect(list.locator(".residual summary")).toContainText("Other");
        await expect(list.locator(".residual .c-life")).toHaveText("—");
        await expect(list.locator(".residual .c-sel")).toContainText("kWh");
        await expect(page.locator(".rk.residual")).toContainText("Other");
        await list.locator('[data-table="list"][data-sort="name"]').click();
        const sorted = await list.locator("details.dl-row[data-id] > summary .n").allTextContents();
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
