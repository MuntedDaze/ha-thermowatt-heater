// The override and holiday forms on the REAL Home Assistant page, on this computer, before anything is pushed.
//
//   node tools/readiness/override_forms_local.mjs [--image TAG] [--out DIR] [--chrome PATH]
//
// Needs Docker (with the Home Assistant image already present) and Google Chrome; nothing is installed or downloaded.
// The container has NO network: the browser reaches it through `docker exec`. All entities are synthetic, and
// home_dashboard_server.py records every action instead of running it, so nothing real can be commanded.
// Port 8123 of this computer must be free. The GitHub check home_dashboard.cjs covers the rest of the dashboard.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]]] : acc), []));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const image = `ghcr.io/home-assistant/home-assistant:${args.image || "2026.12.3"}`;
const chrome = args.chrome || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
const out = path.resolve(args.out || mkdtempSync(path.join(tmpdir(), "forms-")));
const secret = mkdtempSync(path.join(tmpdir(), "forms-private-"));
const NAME = "thermowatt-forms-local";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => spawnSync("docker", a, { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
mkdirSync(out, { recursive: true });

const RELAY = "import socket,sys,threading,os\ns=socket.create_connection(('127.0.0.1',8123))\ndef up():\n  while (d:=os.read(0,65536)): s.sendall(d)\n  s.shutdown(1)\nthreading.Thread(target=up,daemon=True).start()\nwhile (d:=s.recv(65536)): sys.stdout.buffer.write(d); sys.stdout.buffer.flush()";
let browser = null;
const relays = new Set();
const tunnel = createServer((socket) => {
  const p = spawn("docker", ["exec", "-i", NAME, "python3", "-u", "-c", RELAY], { stdio: ["pipe", "pipe", "ignore"] });
  relays.add(p);
  socket.pipe(p.stdin);
  p.stdout.pipe(socket);
  const end = () => { relays.delete(p); p.kill(); socket.destroy(); };
  for (const x of [socket, p, p.stdin, p.stdout]) x.on("error", end);
  socket.on("close", end);
  p.on("exit", end);
});
let failed = 0;
const is = (name, ok, got) => {
  if (!ok) failed += 1;
  console.log(ok ? "ok  " : "FAIL", name, ok ? "" : JSON.stringify(got));
};

async function run() {
  docker("rm", "-f", NAME);
  const started = docker("run", "-d", "--name", NAME, "--network", "none", "--entrypoint", "python3", "--mount", `type=bind,src=${root},dst=/workspace,readonly`, "--mount", `type=bind,src=${secret},dst=/private`, image, "/workspace/tools/readiness/home_dashboard_server.py");
  if (started.status) throw new Error(started.stderr);
  for (let i = 0; i < 120 && !existsSync(path.join(secret, "browser.json")); i += 1) await sleep(1000);
  const { auth } = JSON.parse(readFileSync(path.join(secret, "browser.json"), "utf8"));
  await new Promise((resolve, reject) => tunnel.once("error", reject).listen(8123, "127.0.0.1", resolve));

  browser = spawn(chrome, ["--headless=new", "--remote-debugging-port=9517", `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "forms-chrome-"))}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 80; i += 1) { try { await fetch("http://127.0.0.1:9517/json/version"); break; } catch { await sleep(250); } }
  const target = await (await fetch("http://127.0.0.1:9517/json/new?about:blank", { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((r) => { id += 1; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async()=>{${body}})()`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
    return r.result.result.value;
  };
  const key = async (k, modifiers = 0) => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: { Tab: 9, Escape: 27 }[k], modifiers }); };
  const shot = async (name) => writeFileSync(path.join(out, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `if (location.hostname === "127.0.0.1") { localStorage.setItem("hassTokens", ${JSON.stringify(JSON.stringify(auth))}); localStorage.setItem("selectedLanguage", '"en"'); }
    window.find_ = (sel, n = document) => { const hit = n.querySelector(sel); if (hit) return hit; for (const el of n.querySelectorAll("*")) if (el.shadowRoot) { const h = find_(sel, el.shadowRoot); if (h) return h; } return null; };
    window.ha = () => document.querySelector("home-assistant").hass;
    window.card = () => find_("thermowatt-override-card");
    window.tap = (sel) => card().shadowRoot.querySelector(sel).click();
    window.dlg = () => document.querySelector("[data-tw-override]")?.shadowRoot;
    window.conf = () => document.querySelector("[data-tw-confirm]")?.shadowRoot;
    window.pause = (ms) => new Promise((r) => setTimeout(r, ms));
    window.set = (n, v) => { const f = dlg().querySelector("form"), e = f.elements[n]; if (e.type === "checkbox") e.checked = v; else if (e.length) [...e].find((r) => r.value === v).checked = true; else e.value = v; (e.length ? e[0] : e).dispatchEvent(new Event("change", { bubbles: true })); };
    window.vis = (s) => { const n = dlg()?.querySelector(s); return n && !n.hidden && getComputedStyle(n).display !== "none" ? n.textContent.trim() : null; };
    window.at = (m) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Hobart", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(Date.now() + m * 60e3)).map((x) => [x.type, x.value])); return { d: p.year + "-" + p.month + "-" + p.day, t: p.hour + ":" + p.minute }; };
    window.iso = (m) => new Date(Date.now() + m * 60e3).toISOString();
    window.state = async (s, a) => { await ha().callApi("POST", "home_ui_state", { entity_id: "sensor.thermann_shadow_hot_water_override", state: s, attributes: { time_zone: "Australia/Hobart", scheduled: [], recent: [], start_would_end: [], next_command_at: null, holiday: null, ...a } }); await pause(400); };
    window.calls = async () => (await ha().callApi("GET", "home_ui_calls")).filter((c) => c.service.startsWith("thermann_shadow."));
    window.clear_ = () => ha().callApi("DELETE", "home_ui_calls");
    window.paid = () => { set("permission", "paid_grid"); set("accept", true); };
    window.times = (a, b) => { set("date", at(a).d); set("start", at(a).t); set("endDate", at(b).d); set("end", at(b).t); };
    window.rec = (o) => ({ id: "a1", target_c: 62, permission: "paid_grid", start: iso(-15), end: iso(75), returns_to_normal_at: iso(75), applied: true, blocked: null, reason: "", ...o });` });

  // A fresh Home Assistant first asks to keep its test address. That dialog is modal, so it would hold the focus.
  let settled = false;
  const settle = async () => {
    for (let i = 0; !settled && i < 60; i += 1) {
      settled = await ev(`const d = find_("dialog-http-pending-config"); const b = d && [...(d.shadowRoot?.querySelectorAll("ha-button") || [])].find((x) => x.textContent.trim() === "Confirm"); if (!b) return false; b.click(); await pause(1500); return true`);
      await sleep(250);
    }
  };
  const open = async (w, h) => {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: "http://127.0.0.1:8123/home-test/hot-water" });
    for (let i = 0; i < 160; i += 1) {
      if (await ev("return Boolean(card()?.shadowRoot?.querySelector('[data-do=now]'))").catch(() => false)) return settle();
      await sleep(250);
    }
    await shot("not_loaded");
    throw new Error("the Hot water page did not load");
  };
  const OK = 'dlg().querySelector("button.ok").click(); await pause(500);';

  await open(1204, 633);
  let r = await ev(`await state("none", {}); await clear_(); tap("[data-do=later]"); paid(); times(5, 35); const line = vis(".length"); ${OK} return { line, sent: await calls(), open: Boolean(dlg()) }`);
  is("a 30-minute schedule is shown and sent as chosen", /: 30 min/.test(r.line) && r.sent.length === 1 && r.sent[0].service === "thermann_shadow.schedule_override" && !r.open, r);
  r = await ev(`await clear_(); tap("[data-do=later]"); paid(); times(-10, 60); const p = vis(".passed"); ${OK} return { p, sent: await calls() }`);
  is("a passed start is offered as a start now with the same finish", /has passed/.test(r.p) && r.sent[0]?.service === "thermann_shadow.start_override" && Boolean(r.sent[0].data.end), r);
  r = await ev(`await clear_(); tap("[data-do=later]"); paid(); times(-10, 24 * 60 + 60); const out = { p: vis(".passed"), off: dlg().querySelector("button.ok").disabled }; ${OK} out.sent = (await calls()).length; dlg().querySelector("button.cancel").click(); await pause(300); return out`);
  is("M-2: a passed start more than 24 hours before the finish cannot be started", /at most 24 hours/.test(r.p) && r.off && r.sent === 0, r);
  r = await ev(`await clear_(); await state("scheduled", { start_would_end: ["release_hold"], scheduled: [rec({ blocked: "owner_hold", applied: false })] }); tap("[data-do=edit]"); set("accept", true); set("endDate", at(16).d); set("end", at(16).t); const line = vis(".length"); ${OK} const out = { line, err: vis(".error"), sent: (await calls()).length }; set("endDate", at(40).d); set("end", at(40).t); ${OK} return { ...out, after: await calls() }`);
  is("M-3: shortening a waiting override below 20 minutes is refused, longer is saved", /Less than 20 minutes/.test(r.line) && r.sent === 0 && r.after[0]?.data.override_id === "a1", r);

  // M-1: the box is ticked for Hold; then a holiday begins as well
  const ends = (codes, extra = "") => `await state("none", { start_would_end: ${JSON.stringify(codes)} ${extra} });`;
  const HOLIDAY = `, holiday: { status: "active", start: iso(-60), return: iso(4000), heating_resumes: iso(3000), waiting: null }`;
  r = await ev(`await clear_(); ${ends(["release_hold"])} tap("[data-do=now]"); paid(); set("confirmed", true); const before = [vis(".what"), dlg().querySelector("[name=confirmed]").checked]; ${ends(["release_hold", "end_holiday"], HOLIDAY)} const after = [vis(".what"), dlg().querySelector("[name=confirmed]").checked]; ${OK} const refused = [vis(".error"), (await calls()).length]; set("confirmed", true); ${OK} return { before, after, refused, sent: await calls() }`);
  is("M-1: a new conflict clears the tick, is shown at once, and needs its own yes", r.before[1] === true && /Holiday is on until/.test(r.after[0]) && r.after[1] === false && /Tick the box/.test(r.refused[0]) && r.refused[1] === 0 && JSON.stringify(r.sent[0]?.data.confirm) === '["release_hold","end_holiday"]', r);
  r = await ev(`await clear_(); await state("active", { start_would_end: ["replace_active"], active: rec({ id: "one", target_c: 62 }) }); tap("[data-do=now]"); paid(); set("confirmed", true); await state("active", { start_would_end: ["replace_active"], active: rec({ id: "two", target_c: 70, end: iso(200) }) }); ${OK} const out = [vis(".what"), vis(".error"), (await calls()).length]; dlg().querySelector("button.cancel").click(); await pause(300); return out`);
  is("M-1: the same kind of conflict with another override is not covered by the old tick", /70 °C until/.test(r[0]) && /Tick the box/.test(r[1]) && r[2] === 0, r);
  r = await ev(`await clear_(); await state("scheduled", { start_would_end: ["release_hold"], scheduled: [rec({ blocked: "owner_hold", applied: false })] }); tap("[data-do=activate]"); await pause(200); await state("scheduled", { start_would_end: ["release_hold"], scheduled: [rec({ blocked: "owner_hold", applied: false, target_c: 70 })] }); conf().querySelector("button.ok").click(); await pause(500); const none = (await calls()).length; tap("[data-do=activate]"); await pause(200); const q = conf().querySelector("p").textContent; conf().querySelector("button.ok").click(); await pause(500); return { none, q, sent: await calls() }`);
  is("M-1: a waiting override that changed under the question is not started", r.none === 0 && /Start 70 °C now/.test(r.q) && r.sent[0]?.data.target_temperature === "70", r);
  r = await ev(`await clear_(); await state("active", { active: rec({ id: "run1" }) }); tap("[data-do=cancel]"); await pause(200); const q = conf().querySelector("p").textContent; conf().querySelector("button.ok").click(); await pause(400); return { q, sent: await calls() }`);
  is("cancelling names the override that was on screen", /active override/.test(r.q) && r.sent[0]?.data.override_id === "run1", r);

  // M-4: an active holiday that began at 02:30, the second time that hour happened. The page's clock is set to April for it.
  r = await ev(`await clear_(); const real = Date.now, shift = Date.parse("2027-04-06T00:00:00Z") - real(); Date.now = () => real() + shift; await state("none", { holiday: { status: "active", start: "2027-04-03T16:30:41+00:00", return: "2027-04-08T07:00:00+00:00", heating_resumes: "2027-04-07T14:00:00+00:00", waiting: null } }); tap("[data-do=holiday]"); set("returnDate", "2027-04-12"); const out = [vis(".error"), vis(".summary")]; ${OK} Date.now = real; return { out, sent: await calls() }`);
  is("M-4: a holiday begun in the repeated hour can still be changed", !r.out[0] && /starts again/.test(r.out[1]) && r.sent[0]?.data.departure === "2027-04-03T16:30:41+00:00", r);
  r = await ev(`await clear_(); await state("none", {}); tap("[data-do=holiday]"); set("returnDate", at(5 * 1440).d); ${OK} return await calls()`);
  is("a holiday can be started", r[0]?.service === "thermann_shadow.set_holiday", r);

  // Back, Escape and Tab
  for (const [name, button] of [["override", "later"], ["holiday", "holiday"]]) {
    r = await ev(`tap("[data-do=${button}]"); await pause(200); const was = location.pathname; history.back(); await pause(700); return { was, now: location.pathname, open: Boolean(dlg()), page: Boolean(card()) }`);
    is(`Back closes only the ${name} form`, !r.open && r.was === r.now && r.page, r);
    await ev(`tap("[data-do=${button}]"); await pause(200)`);
    const seen = new Set([await ev("return dlg() ? 'open' : 'NOT OPEN'")]);
    for (let i = 0; i < 24; i += 1) { await key("Tab"); seen.add(await ev(`const a = dlg()?.activeElement; return a ? (a.name || a.className) : "OUTSIDE"`)); }
    await key("Escape");
    await sleep(500);
    r = await ev("return { open: Boolean(dlg()), path: location.pathname }");
    is(`Tab stays inside the ${name} form and Escape closes it`, !seen.has("OUTSIDE") && seen.has("ok") && seen.has("cancel") && !r.open && r.path.endsWith("/hot-water"), [[...seen], r]);
  }
  for (const [w, h] of [[390, 844], [753, 1100], [1204, 633], [1920, 1080]]) {
    await open(w, h);
    for (const [name, button, after] of [["override", "later", "times(-10, 60)"], ["holiday", "holiday", 'set("leave", "later")']]) {
      r = await ev(`await state("none", { start_would_end: ["release_hold"] }); tap("[data-do=${button}]"); ${after}; await pause(200); const f = dlg().querySelector("form"), b = f.getBoundingClientRect(); f.scrollTop = 1e5; const k = dlg().querySelector("button.ok").getBoundingClientRect(); return { b: [b.left, b.top, b.right, b.bottom], k: [k.right, k.bottom], wide: f.scrollWidth > f.clientWidth }`);
      is(`the ${name} form fits ${w}x${h}`, r.b[0] >= 0 && r.b[1] >= 0 && r.b[2] <= w && r.b[3] <= h && r.k[1] <= h && !r.wide, r);
      await shot(`${name}_${w}x${h}`);
      await ev(`dlg().querySelector("button.cancel").click(); await pause(400)`);
    }
  }
  // The tariff form on the Energy page shares the same handling.
  await send("Page.navigate", { url: "http://127.0.0.1:8123/home-test/energy" });
  for (let i = 0; i < 80 && !(await ev('return Boolean(find_("[data-tariff=record]"))').catch(() => false)); i += 1) await sleep(250);
  r = await ev(`const open = () => Boolean(document.querySelector("[data-tw-tariff]")); find_("[data-tariff=record]").click(); await pause(300); const first = open(); history.back(); await pause(700); const back = open(); find_("[data-tariff=record]").click(); await pause(300); return { first, back, again: open(), path: location.pathname }`);
  await key("Tab");
  const inside = await ev('return Boolean(document.querySelector("[data-tw-tariff]")?.shadowRoot.activeElement)');
  await key("Escape");
  await sleep(500);
  is("Back, Tab and Escape work in the tariff form too", r.first && !r.back && r.again && inside && r.path.endsWith("/energy") && !(await ev('return Boolean(document.querySelector("[data-tw-tariff]"))')), [r, inside]);
  is("no error on the page", !errors.length, errors);
}

try {
  await run();
} catch (error) {
  failed += 1;
  console.log("FAIL", error.stack || error);
  console.log((docker("logs", "--tail", "15", NAME).stderr || "").slice(-1500));
} finally {
  browser?.kill();
  for (const p of relays) p.kill();
  tunnel.close();
  docker("rm", "-f", NAME);
}
console.log(failed ? `${failed} FAILED` : "ALL OK", "screenshots:", out);
process.exit(failed ? 1 : 0);
