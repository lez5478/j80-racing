// Builds the small real-race fixtures used by tests/real-races.test.js
// from the raw VTK logs in "Sail records/" (3 MB each, not committed):
// one race window per file, cleaned to 1 Hz, numbers rounded.
//
// Usage:  node tests/fixtures/make-fixtures.js
// Start line, wind and finish come from the app for those races (the
// start line is the committee's pinged line, the wind the fleet-implied
// direction, the finish the official elapsed time).

const fs = require("fs");
const path = require("path");
const { parseVTK } = require("../../track-parsers.js");
const { cleanTrack } = require("../../analysis.js");

const ROOT = path.join(__dirname, "..", "..");
const RACES = [
  {
    file: "Sail records/Meltemi/2026-03-28/SESSION_1.VTK", out: "2026-03-28-R3.json",
    name: "R3", title: "Frostbite 12 (windward-leeward)",
    start: "2026-03-28T06:18:00.000Z", elapsed: 2340, windDeg: 87.3,
    rc: { lat: 22.193356, lon: 114.152173 }, pin: { lat: 22.195077, lon: 114.152926 },
  },
  {
    file: "Sail records/Meltemi/2026-01-24/SESSION_1.VTK", out: "2026-01-24-R1.json",
    name: "R1", title: "Frostbite 1 (with reaching legs)",
    start: "2026-01-24T04:05:00.000Z", elapsed: 3316, windDeg: 349.5,
    rc: { lat: 22.192168, lon: 114.156359 }, pin: { lat: 22.195575, lon: 114.156853 },
  },
];

for (const r of RACES) {
  const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, r.file)));
  const parsed = parseVTK(bytes);
  const all = Array.isArray(parsed) ? parsed : parsed.points;
  const gun = Date.parse(r.start) / 1000;
  const raw = all.filter((p) => p.t >= gun - 180 && p.t <= gun + r.elapsed + 120);
  const points = cleanTrack(raw).map((p) => ({
    t: p.t, lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6),
    sog: +(p.sog ?? 0).toFixed(2), cog: +(p.cog ?? 0).toFixed(1),
  }));
  const fixture = {
    source: `Meltemi ${r.file.split("/")[2]} ${r.name}`, title: r.title,
    race: { name: r.name, start: r.start }, elapsed: r.elapsed, windDeg: r.windDeg,
    rc: r.rc, pin: r.pin,
    origin: { lat: (r.rc.lat + r.pin.lat) / 2, lon: (r.rc.lon + r.pin.lon) / 2 },
    points,
  };
  fs.writeFileSync(path.join(__dirname, r.out), JSON.stringify(fixture));
  console.log(`${r.out}: ${points.length} points`);
}
