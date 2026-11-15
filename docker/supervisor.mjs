// Container supervisor for Textoic Desktop.
//
// It installs Linux dependencies into Docker volumes, points the installed
// @textoic packages at the sibling checkouts, builds everything, runs the
// server, and polls the source trees: a change rebuilds what depends on it and
// restarts the server. A failed build keeps the last good server running.
// A small control page (port 4748) shows the log and has rebuild buttons.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { join } from "node:path";

const WORK = "/work";
const DESKTOP = join(WORK, "textoic-desktop");
const APP_PORT = 4747;
const CONTROL_PORT = 4748;
const POLL_MS = Number(process.env.POLL_SECONDS ?? "1.5") * 1000;
const APP_URL = process.env.APP_URL ?? "http://localhost:4757";
const INSTALL_MARK = ".textoic-docker-install";

// Sibling libraries in build order. `links` are the other siblings each one
// imports, so its node_modules copy is replaced by a link to the checkout.
const LIBS = [
  { name: "artisan", links: [], watch: ["src", "data", "package.json", "tsconfig.json", "tsconfig.src.json", "tsconfig.base.json"] },
  { name: "enlint", links: ["artisan"], watch: ["src", "package.json", "tsconfig.json", "tsconfig.src.json", "tsconfig.base.json"] },
  { name: "enlint-lsp", links: ["artisan", "enlint"], watch: ["src", "package.json", "tsconfig.json", "tsconfig.src.json", "tsconfig.base.json", "tsconfig.node.json"] },
  { name: "deepresearch", links: [], watch: ["src", "package.json", "tsconfig.json"] },
].map((lib) => ({ ...lib, dir: join(WORK, lib.name) }));

// Packages of this repo in build order; a change in one rebuilds it and those after it.
const PARTS = [
  { name: "core", watch: ["packages/core/src", "packages/core/tsconfig.json"] },
  { name: "server", watch: ["packages/server/src", "packages/server/tsconfig.json"] },
  { name: "web", watch: ["packages/web/src", "packages/web/index.html", "packages/web/vite.config.ts", "packages/web/tsconfig.json"] },
];
const DESKTOP_INSTALL_FILES = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ...PARTS.map((p) => `packages/${p.name}/package.json`)];
const LINKED_INTO_DESKTOP = ["artisan", "enlint", "enlint-lsp"];

// ---------- log ----------

const logLines = [];
function log(tag, text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = `${new Date().toISOString().slice(11, 19)} [${tag}] ${line}`;
    console.log(entry);
    logLines.push(entry);
  }
  if (logLines.length > 3000) logLines.splice(0, logLines.length - 3000);
}

const status = { state: "starting", detail: "", lastBuildOk: null, lastBuildAt: null, appRunning: false };
function setState(state, detail = "") {
  status.state = state;
  status.detail = detail;
  log("supervisor", detail ? `${state}: ${detail}` : state);
}

// ---------- commands ----------

function run(tag, command, args, cwd) {
  return new Promise((resolve, reject) => {
    log(tag, `$ ${command} ${args.join(" ")}  (in ${cwd})`);
    const child = spawn(command, args, { cwd, env: { ...process.env, CI: "true", FORCE_COLOR: "0" } });
    child.stdout.on("data", (d) => log(tag, d));
    child.stderr.on("data", (d) => log(tag, d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${tag}: "${command} ${args.join(" ")}" exited with ${code}`))));
  });
}

// ---------- install ----------

function hashFiles(dir, files) {
  const hash = createHash("sha256");
  for (const file of files) {
    const path = join(dir, file);
    hash.update(file).update(existsSync(path) ? readFileSync(path) : "missing");
  }
  return hash.digest("hex");
}

const libInstallFiles = () => ["package.json", "package-lock.json"];
const installFingerprint = (dir, files) => hashFiles(dir, files);
function isInstalled(dir, files) {
  const mark = join(dir, "node_modules", INSTALL_MARK);
  return existsSync(mark) && readFileSync(mark, "utf8") === installFingerprint(dir, files);
}
function markInstalled(dir, files) {
  writeFileSync(join(dir, "node_modules", INSTALL_MARK), installFingerprint(dir, files));
}

function linkTo(target, linkPath) {
  rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(target, linkPath, "dir");
}

function linkLibSiblings(lib) {
  for (const other of lib.links) {
    const path = join(lib.dir, "node_modules", "@textoic", other);
    if (existsSync(join(lib.dir, "node_modules", "@textoic"))) linkTo(join(WORK, other), path);
  }
}

// pnpm keeps each package at node_modules/.pnpm/@textoic+<name>@<version>/node_modules/@textoic/<name>.
function linkDesktopSiblings() {
  const store = join(DESKTOP, "node_modules", ".pnpm");
  for (const name of LINKED_INTO_DESKTOP) {
    for (const entry of readdirSync(store).filter((e) => e.startsWith(`@textoic+${name}@`))) {
      linkTo(join(WORK, name), join(store, entry, "node_modules", "@textoic", name));
      log("install", `linked ${entry} -> ${join(WORK, name)}`);
    }
  }
}

async function installLib(lib, force) {
  if (!force && isInstalled(lib.dir, libInstallFiles(lib))) return false;
  await run(lib.name, "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], lib.dir);
  markInstalled(lib.dir, libInstallFiles(lib));
  return true;
}

async function installDesktop(force) {
  if (!force && isInstalled(DESKTOP, DESKTOP_INSTALL_FILES)) return false;
  await run("install", "pnpm", ["install", "--frozen-lockfile", "--store-dir", "/pnpm-store", "--config.confirmModulesPurge=false"], DESKTOP);
  markInstalled(DESKTOP, DESKTOP_INSTALL_FILES);
  return true;
}

// Installs whatever is missing or whose lockfile changed. Links are redone every
// time because an install puts the registry copies back.
async function ensureInstalled(force = false) {
  let changed = false;
  for (const lib of LIBS) changed = (await installLib(lib, force)) || changed;
  changed = (await installDesktop(force)) || changed;
  for (const lib of LIBS) linkLibSiblings(lib);
  linkDesktopSiblings();
  return changed;
}

// ---------- build ----------

async function buildLib(lib) {
  await run(lib.name, "npm", ["run", "build"], lib.dir);
}

async function buildParts(fromIndex) {
  for (const part of PARTS.slice(fromIndex)) {
    await run(part.name, "pnpm", ["--filter", `./packages/${part.name}`, "run", "build"], DESKTOP);
  }
}

// Libraries that must rebuild when `names` change: those plus every library linking them.
function libsToBuild(names) {
  const dirty = new Set(names);
  for (const lib of LIBS) if (lib.links.some((l) => dirty.has(l))) dirty.add(lib.name);
  return LIBS.filter((lib) => dirty.has(lib.name));
}

async function build({ libs = [], parts = [] }) {
  const started = Date.now();
  setState("building", [...libs, ...parts].join(", ") || "everything");
  try {
    for (const lib of libsToBuild(libs)) await buildLib(lib);
    const firstPart = libs.length ? 0 : Math.min(...parts.map((p) => PARTS.findIndex((x) => x.name === p)));
    if (Number.isFinite(firstPart)) await buildParts(firstPart);
    status.lastBuildOk = true;
    log("supervisor", `build finished in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    return true;
  } catch (error) {
    status.lastBuildOk = false;
    setState("build failed", `${error.message}. The previous server keeps running; fix the code and save to retry.`);
    return false;
  } finally {
    status.lastBuildAt = new Date().toISOString();
  }
}

const buildEverything = () => build({ libs: LIBS.map((l) => l.name), parts: ["core"] });

// ---------- app process ----------

let app = null;
let stopping = false;
const crashes = [];

function startApp() {
  stopping = false;
  log("supervisor", "starting the server");
  app = spawn("node", ["packages/server/dist/bin.js", "--host", "0.0.0.0", "--port", String(APP_PORT)], { cwd: DESKTOP, env: process.env });
  status.appRunning = true;
  app.stdout.on("data", (d) => log("app", d));
  app.stderr.on("data", (d) => log("app", d));
  app.on("exit", (code, signal) => {
    status.appRunning = false;
    app = null;
    if (stopping) return;
    log("supervisor", `server exited (code ${code}, signal ${signal})`);
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
    if (crashes.length >= 3) {
      setState("crashed", "the server exited 3 times in a minute; waiting for a code change or a button press");
      return;
    }
    setTimeout(() => !app && startApp(), 2000);
  });
  setState("running", APP_URL);
}

function stopApp() {
  if (!app) return Promise.resolve();
  stopping = true;
  const child = app;
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

async function restartApp() {
  await stopApp();
  crashes.length = 0;
  startApp();
}

// ---------- change detection ----------

function collectStats(root, rel, out) {
  const path = join(root, rel);
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      collectStats(root, join(rel, entry), out);
    }
  } else {
    out.push(`${rel}:${stat.mtimeMs}:${stat.size}`);
  }
}

// Returns null when a folder cannot be read. Docker Desktop's Windows file
// sharing sometimes fails a scan with ENOMEM for a moment; the next poll retries.
function signature(root, paths) {
  const out = [];
  try {
    for (const rel of paths) collectStats(root, rel, out);
  } catch (error) {
    log("watch", `scan skipped: ${error.message}`);
    return null;
  }
  return createHash("sha1").update(out.join("\n")).digest("hex");
}

// Every watched unit: a library, a package of this repo, or an install manifest.
const UNITS = [
  ...LIBS.map((lib) => ({ key: `lib:${lib.name}`, root: lib.dir, paths: lib.watch })),
  ...LIBS.map((lib) => ({ key: `install:${lib.name}`, root: lib.dir, paths: libInstallFiles(lib) })),
  ...PARTS.map((part) => ({ key: `part:${part.name}`, root: DESKTOP, paths: part.watch })),
  { key: "install:desktop", root: DESKTOP, paths: DESKTOP_INSTALL_FILES },
];
const seen = new Map();

function changedUnits() {
  const changed = [];
  for (const unit of UNITS) {
    const sig = signature(unit.root, unit.paths);
    if (sig === null) continue;
    if (seen.has(unit.key) && seen.get(unit.key) !== sig) changed.push(unit.key);
    seen.set(unit.key, sig);
  }
  return changed;
}

// ---------- work queue ----------

let busy = false;
let queued = null;

async function handleChanges(keys) {
  log("watch", `changed: ${keys.join(", ")}`);
  if (keys.some((k) => k.startsWith("install:"))) await ensureInstalled();
  const libs = keys.filter((k) => k.startsWith("lib:") || (k.startsWith("install:") && k !== "install:desktop")).map((k) => k.split(":")[1]);
  const parts = keys.filter((k) => k.startsWith("part:")).map((k) => k.split(":")[1]);
  if (keys.includes("install:desktop")) parts.push("core");
  if (await build({ libs: [...new Set(libs)], parts })) await restartApp();
}

// Runs one job at a time; a request made while busy runs once the current job ends.
async function enqueue(job) {
  if (busy) {
    queued = job;
    return;
  }
  busy = true;
  try {
    await job();
  } catch (error) {
    setState("error", error.message);
  } finally {
    busy = false;
    const next = queued;
    queued = null;
    if (next) void enqueue(next);
  }
}

let pendingKeys = new Set();
function poll() {
  try {
    checkForChanges();
  } catch (error) {
    log("watch", `poll failed: ${error.message}`);
  }
  setTimeout(poll, POLL_MS);
}

function checkForChanges() {
  if (!busy) {
    const keys = changedUnits();
    if (keys.length) {
      // Wait one more poll so a burst of saves becomes one build.
      keys.forEach((k) => pendingKeys.add(k));
    } else if (pendingKeys.size) {
      const all = [...pendingKeys];
      pendingKeys = new Set();
      void enqueue(() => handleChanges(all));
    }
  }
}

// ---------- forwarders to the host ----------

function forwardToHost(port) {
  const server = net.createServer((socket) => {
    const upstream = net.connect(port, "host.docker.internal");
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  server.on("error", (error) => log("forward", `cannot forward port ${port}: ${error.message}`));
  server.listen(port, "127.0.0.1", () => log("forward", `127.0.0.1:${port} -> host.docker.internal:${port}`));
}

// ---------- control page ----------

const CONTROL_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Textoic Docker</title>
<style>
:root{color-scheme:light dark;--bg:#fafafa;--fg:#1d1d1f;--muted:#666;--panel:#fff;--line:#ddd;--ok:#1a7f37;--bad:#c62828;--busy:#9a6700}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#eee;--muted:#999;--panel:#1f1f22;--line:#333;--ok:#4ac26b;--bad:#ff6b6b;--busy:#e3b341}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 12px}.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
button{font:inherit;padding:7px 12px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--fg);cursor:pointer}
button:disabled{opacity:.5;cursor:default}#state{font-weight:600}.ok{color:var(--ok)}.bad{color:var(--bad)}.busy{color:var(--busy)}
pre{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:10px;height:65vh;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-word}
small{color:var(--muted)}a{color:inherit}
</style></head><body><main>
<h1>Textoic Desktop in Docker</h1>
<div class="row">State: <span id="state">…</span> <small id="detail"></small></div>
<div class="row"><a id="open" href="#" target="_blank">Open the app</a></div>
<div class="row">
<button data-action="restart">Restart server</button>
<button data-action="rebuild">Rebuild everything and restart</button>
<button data-action="reinstall">Reinstall dependencies, rebuild and restart</button>
</div>
<small>Saving a file in this repo, artisan, enlint, enlint-lsp or deepresearch rebuilds and restarts on its own. Reload the app tab afterwards.</small>
<pre id="log"></pre>
</main><script>
const $=(id)=>document.getElementById(id);
async function refresh(){
  try{
    const s=await (await fetch("status")).json();
    $("state").textContent=s.state;
    $("state").className=s.state==="running"?"ok":/fail|crash|error/.test(s.state)?"bad":"busy";
    $("detail").textContent=s.detail;$("open").href=s.appUrl;
    document.querySelectorAll("button").forEach(b=>b.disabled=s.busy);
    const pre=$("log"),atEnd=pre.scrollTop+pre.clientHeight>=pre.scrollHeight-20;
    pre.textContent=s.log.join("\\n");if(atEnd)pre.scrollTop=pre.scrollHeight;
  }catch{ $("state").textContent="supervisor unreachable";$("state").className="bad"; }
}
document.querySelectorAll("button").forEach(b=>b.onclick=async()=>{b.disabled=true;await fetch(b.dataset.action,{method:"POST"});refresh();});
refresh();setInterval(refresh,1500);
</script></body></html>`;

const ACTIONS = {
  restart: () => restartApp(),
  rebuild: async () => (await buildEverything()) && (await restartApp()),
  reinstall: async () => {
    setState("installing", "forced reinstall");
    await ensureInstalled(true);
    if (await buildEverything()) await restartApp();
  },
};

function startControlServer() {
  createServer((req, res) => {
    const path = req.url.split("?")[0].replace(/^\/+/, "");
    if (req.method === "GET" && path === "") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(CONTROL_HTML);
    } else if (req.method === "GET" && path === "status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...status, busy, appUrl: APP_URL, log: logLines.slice(-400) }));
    } else if (req.method === "POST" && ACTIONS[path]) {
      void enqueue(ACTIONS[path]);
      res.writeHead(202).end();
    } else {
      res.writeHead(404).end();
    }
  }).listen(CONTROL_PORT, "0.0.0.0", () => log("supervisor", `control page on port ${CONTROL_PORT}`));
}

// ---------- main ----------

process.on("SIGTERM", async () => {
  await stopApp();
  process.exit(0);
});

startControlServer();
for (const port of (process.env.FORWARD_TO_HOST ?? "").split(",").map(Number).filter(Boolean)) forwardToHost(port);
changedUnits(); // record the starting state of every watched path
await enqueue(async () => {
  setState("installing", "checking dependencies");
  await ensureInstalled();
  const built = await buildEverything();
  if (built || existsSync(join(DESKTOP, "packages/server/dist/bin.js"))) startApp();
});
poll();
