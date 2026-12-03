// Screenshot runner for the visual harness. Development tool, not part of the install; no dependencies: it drives
// the installed Chrome over the DevTools protocol with Node's own WebSocket.
//
//   node tests/js/preview/shoot.mjs --data DATA_DIR --out OUT_DIR --jobs jobs.json [--chrome PATH] [--port 9333]
//
// jobs.json: [{ name, page, scenario, width, height, sidebar, dpr, full, eval, wait }]. DATA_DIR comes from
// make_dashboard_data.py. For every job it writes OUT_DIR/<name>.png and prints console errors and overflow.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith("--") ? [...acc, [v.slice(2), all[i + 1]]] : acc), []));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = path.resolve(args.data);
const outDir = path.resolve(args.out || ".");
const jobs = JSON.parse(readFileSync(args.jobs, "utf8"));
const port = Number(args.port || 9333);
const chrome = args.chrome || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"].find(existsSync);
if (!chrome) throw new Error("Chrome not found; pass --chrome");
mkdirSync(outDir, { recursive: true });

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css" };
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const rel = decodeURIComponent(url.pathname);
  const file = rel.startsWith("/__data/") ? path.join(dataDir, rel.slice(8)) : path.join(root, rel);
  const allowed = rel.startsWith("/__data/") ? dataDir : path.join(root, "tests/js/preview");
  // Expose only generated fixtures, this harness and the dashboard module.
  if (file !== path.join(root, "homeowner/www/thermowatt-power-flow-card.js") &&
      !file.startsWith(allowed + path.sep)) { res.writeHead(403).end(); return; }
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(path.join(tmpdir(), "tw-chrome-"));
const proc = spawn(chrome, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--force-color-profile=srgb", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let version;
for (let i = 0; i < 60; i += 1) {
  try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await sleep(250); }
}
if (!version) throw new Error("Chrome did not start");
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 0;
const waiting = new Map();
const logs = [];
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); return; }
  if (msg.method === "Runtime.exceptionThrown") logs.push(`EXCEPTION ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
  if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) logs.push(`${msg.params.type.toUpperCase()} ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") logs.push(`LOG ${msg.params.entry.text} ${msg.params.entry.url || ""}`);
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = (nextId += 1);
  waiting.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");

const results = [];
for (const job of jobs) {
  const { name, page = "home", scenario = "night", width = 1920, height = 1080, sidebar = "open", dpr = 1, full = false, wait = 900 } = job;
  logs.length = 0;
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: job.reducedMotion ? "reduce" : "no-preference" }] });
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: width < 700 });
  await send("Page.navigate", { url: `${base}/tests/js/preview/dashboard_harness.html?page=${page}&scenario=${scenario}&sidebar=${sidebar}` });
  for (let i = 0; i < 80; i += 1) {
    await sleep(250);
    if (await evaluate("Boolean(window.__ready)").catch(() => false)) break;
  }
  for (let i = 0; i < 60; i += 1) {
    await sleep(200);
    if (await evaluate("window.__idle ? window.__idle() : false").catch(() => false)) break;
  }
  if (!await evaluate("Boolean(window.__ready)").catch(() => false)) throw new Error(`${name}: dashboard harness did not initialise`);
  await sleep(wait);
  if (job.eval) { // a job body that has no `return` of its own returns its last statement
    const body = /return/.test(job.eval) ? job.eval : job.eval.replace(/([^;]*)$/, "return $1");
    const r = await evaluate(`(async () => { ${body} })()`); if (r !== undefined) console.log(`  ${name} eval -> ${typeof r === "string" ? r : JSON.stringify(r)}`); await sleep(job.evalWait || 700); }
  if (full) {
    const content = await evaluate("(() => { const v = document.getElementById('view'); return document.getElementById('bar').offsetHeight + v.scrollHeight; })()");
    await send("Emulation.setDeviceMetricsOverride", { width, height: Math.max(height, content), deviceScaleFactor: dpr, mobile: width < 700 });
    await sleep(900);
  }
  const measure = await evaluate(`(() => { const v = document.getElementById('view'); const d = document.documentElement; return { innerWidth, innerHeight, pageOverflowX: d.scrollWidth > innerWidth + 1, viewOverflowX: v.scrollWidth > v.clientWidth + 1, viewScrollH: v.scrollHeight, viewClientH: v.clientHeight, scrolls: v.scrollHeight > v.clientHeight + 1 }; })()`);
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  mkdirSync(path.dirname(path.join(outDir, `${name}.png`)), { recursive: true });
  writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(shot.data, "base64"));
  results.push({ name, ...measure, console: [...logs] });
  console.log(`${name}: ${width}x${height}${full ? " (full)" : ""} overflowX=${measure.pageOverflowX || measure.viewOverflowX} scroll=${measure.scrolls ? `${measure.viewScrollH}/${measure.viewClientH}` : "none"} console=${logs.length}${logs.length ? ` -> ${logs.slice(0, 3).join(" | ")}` : ""}`);
}
writeFileSync(path.join(outDir, "results.json"), JSON.stringify(results, null, 1));
ws.close();
proc.kill();
server.close();
process.exit(0);
