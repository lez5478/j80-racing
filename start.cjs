// Single-command launcher. On every launch:
//   1. ensure deps are installed
//   2. (re)scan VTK records          → records.js
//   3. download new race result PDFs → race-results/<season>/*.pdf
//   4. parse all PDFs                → race-results/races.js
//   5. start the static http-server.
//
// Network steps (3, and the HKO wind snapshots) run at most every 6 hours
// — results only change on race weekends — unless --refresh is passed;
// --offline skips them entirely. Step 4 only runs when a PDF (or the
// parser) is newer than races.js. If the network call fails the app still
// starts with whatever races.js already exists locally, so you can use it
// on a boat with no Wi-Fi.
const { spawnSync, spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

const offline = process.argv.includes("--offline");
const refresh = process.argv.includes("--refresh");
const NETWORK_EVERY_MS = 6 * 3600 * 1000;
const STAMP = path.join(__dirname, ".cache", "last-network-refresh");

function step(label, args, opts = {}) {
  console.log(`\n→ ${label}`);
  const r = spawnSync(process.execPath, args, { stdio: "inherit", ...opts });
  if (r.status !== 0 && !opts.allowFail) process.exit(r.status || 1);
  return r.status === 0;
}

// Newest modification time of any file under dir matching re (0 if none).
function newestMtime(dir, re) {
  let newest = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p, re));
    else if (re.test(e.name)) newest = Math.max(newest, fs.statSync(p).mtimeMs);
  }
  return newest;
}

if (!fs.existsSync(path.join(__dirname, "node_modules", "pdf-parse"))) {
  console.log("Installing dependencies (one-time)…");
  const inst = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm",
    ["install", "--silent"], { stdio: "inherit", cwd: __dirname, shell: true });
  if (inst.status !== 0) process.exit(inst.status || 1);
}

step("Scanning VTK records", [path.join(__dirname, "scan-records.js")]);

const lastNet = fs.existsSync(STAMP) ? fs.statSync(STAMP).mtimeMs : 0;
const networkDue = !offline && (refresh || Date.now() - lastNet > NETWORK_EVERY_MS);
if (!offline && !networkDue) {
  const mins = Math.round((Date.now() - lastNet) / 60000);
  console.log(`\n→ Skipping network refresh (last one ${mins} min ago; pass --refresh to force)`);
}

if (networkDue) {
  const ok = step("Downloading race-result PDFs (network)",
    [path.join(__dirname, "race-results", "fetch.js")],
    { allowFail: true });
  if (ok) {
    fs.mkdirSync(path.dirname(STAMP), { recursive: true });
    fs.writeFileSync(STAMP, new Date().toISOString());
  }
}

const racesJs = path.join(__dirname, "race-results", "races.js");
const racesAt = fs.existsSync(racesJs) ? fs.statSync(racesJs).mtimeMs : 0;
const inputsAt = Math.max(
  newestMtime(path.join(__dirname, "race-results"), /\.pdf$/i),
  fs.statSync(path.join(__dirname, "race-results", "parse.js")).mtimeMs);
if (refresh || !racesAt || inputsAt > racesAt) {
  step("Parsing race-result PDFs",
    [path.join(__dirname, "race-results", "parse.js")]);
} else {
  console.log("\n→ Race results up to date (no new PDFs)");
}

if (networkDue) {
  step("Fetching HKO wind text snapshots (last 24h)",
    [path.join(__dirname, "wind", "fetch-text.js")],
    { allowFail: true });
}

step("Indexing wind text snapshots",
  [path.join(__dirname, "wind", "scan-text.js")]);

const portArg = process.argv.find((a) => a.startsWith("--port="));
const port = portArg ? portArg.slice(7) : (process.env.PORT || "5174");
console.log(`Serving Sailing/ on http://127.0.0.1:${port}`);
const server = spawn("npx",
  ["--yes", "http-server", ".", "-p", port, "-c-1", "--cors"],
  { stdio: "inherit", cwd: __dirname, shell: true });
server.on("exit", (code) => process.exit(code ?? 0));
process.on("SIGINT", () => server.kill("SIGINT"));
process.on("SIGTERM", () => server.kill("SIGTERM"));
