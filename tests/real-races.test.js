// Tests on two real races (Meltemi's own logs, cut to 1 Hz fixtures by
// tests/fixtures/make-fixtures.js): a windward-leeward and a course with
// reaching legs. A "rival" is the same track replayed later or slower, so
// the right answer is known exactly.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const A = require("../analysis.js");
const { liveTimeGap, gapSeries } = require("../race-metrics.js");

let nextId = 1000;
function load(file) {
  const f = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", file), "utf8"));
  const pts = f.points;
  const track = { id: nextId++, name: "Meltemi", points: pts, tStart: pts[0].t, tEnd: pts[pts.length - 1].t,
    meta: { boat: "Meltemi", race: { ...f.race } } };
  const gun = Date.parse(f.race.start) / 1000;
  return { f, track, gun, finish: gun + f.elapsed };
}
function setup(file) {
  const r = load(file);
  const series = A.fleetWindSeries([r.track], r.gun, r.finish, r.f.windDeg);
  const windAt = (t) => (series ? A.twdAt(series, t) : r.f.windDeg);
  const course = A.buildRaceCourse(r.track, { gunSec: r.gun, finishSec: r.finish, origin: r.f.origin, windAt });
  return { ...r, series, windAt, course };
}
// Same path, `delay` s later; `stretch` > 1 sails it slower.
function replay(r, delay, stretch = 1) {
  const pts = r.track.points.map((p) => ({ ...p,
    t: p.t < r.gun ? p.t + delay : r.gun + delay + (p.t - r.gun) * stretch }));
  const clean = A.cleanTrack(pts);
  return { id: nextId++, name: "Rival", points: clean, tStart: clean[0].t, tEnd: clean[clean.length - 1].t,
    meta: { boat: "Rival", race: { ...r.track.meta.race, start: new Date((r.gun + delay) * 1000).toISOString() } } };
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

for (const [file, legTypes] of [
  ["2026-03-28-R3.json", ["beat", "run", "beat", "run"]],
  ["2026-01-24-R1.json", null],
]) {
  test(`${file}: course legs and roundings`, () => {
    const r = setup(file);
    assert.ok(r.course, "course built");
    if (legTypes) assert.deepEqual(r.course.legs.map((l) => l.type), legTypes);
    else assert.ok(r.course.legs.some((l) => l.type === "reach"), "has reaching legs");
    const pass = A.markPassages(r.track, r.course, r.gun);
    assert.equal(pass.length, r.course.legs.length + 1, "every mark and the finish passed");
    for (let i = 1; i < pass.length; i++) assert.ok(pass[i] > pass[i - 1], "passages in order");
    near(pass[pass.length - 1], r.finish, 90, "finish passage near the official finish");
  });

  test(`${file}: gap to an identical boat 60 s behind holds at 60 s all race`, () => {
    const r = setup(file);
    const rival = replay(r, 60);
    for (let t = r.gun + 90; t <= r.finish; t += 5) {
      const g = liveTimeGap(r.track, rival, t, r.f.windDeg, r.f.origin, r.course);
      near(g.gapSec, 60, 4, `gap at ${((t - r.gun) / 60).toFixed(1)} min`);
    }
  });

  test(`${file}: a 4% slower boat loses on speed, not tactics`, () => {
    const r = setup(file);
    const rival = replay(r, 0, 1.04);
    const rows = A.legBreakdown(r.track, rival, r.course, r.gun, [], []);
    assert.equal(rows.length, r.course.legs.length);
    for (const row of rows) {
      near(row.gain, row.dtMe * 0.04, 3, `leg ${row.leg} total`);
      near(row.tacticsGain, 0, 0.15 * row.gain + 3, `leg ${row.leg} tactics`);
    }
  });

  test(`${file}: fleet wind follows the race wind`, () => {
    const r = setup(file);
    assert.ok(r.series?.length > 10, "series built");
    for (const s of r.series) {
      const d = Math.abs(((s.deg - r.f.windDeg) % 360 + 540) % 360 - 180);
      assert.ok(d < 25, `wind at +${((s.t - r.gun) / 60).toFixed(1)} min: ${s.deg.toFixed(0)}° vs ${r.f.windDeg}°`);
    }
  });
}

test("gap series vs the fleet leader and median", () => {
  const r = setup("2026-03-28-R3.json");
  const ahead = replay(r, -30), behind = replay(r, 40), wayBehind = replay(r, 90);
  const ctx = { windDeg: r.f.windDeg, origin: r.f.origin, course: r.course };
  const lead = gapSeries(r.track, [ahead, behind, wayBehind], "leader", ctx, 60)
    .filter((s) => s.t > r.gun + 120 && s.t <= r.finish);
  for (const s of lead) near(s.gap, -30, 4, "behind the leader");
  const med = gapSeries(r.track, [ahead, behind, wayBehind], "median", ctx, 60)
    .filter((s) => s.t > r.gun + 120 && s.t <= r.finish);
  for (const s of med) near(s.gap, 40, 4, "ahead of the median boat");
});

test("cleanTrack resamples to 1 Hz, drops spikes and keeps dropouts", () => {
  const pts = [];
  for (let s = 0; s < 120; s += 0.25) {
    if (s > 60 && s < 90) continue; // 30 s dropout
    pts.push({ t: 1e9 + s, lat: 22.2 + s * 1e-5, lon: 114.1, sog: 4, cog: s < 30 ? 350 : 10 });
  }
  pts.splice(40, 0, { t: 1e9 + 10.1, lat: 22.3, lon: 114.1, sog: 4, cog: 0 }); // 11 km spike
  const out = A.cleanTrack(pts);
  for (let i = 1; i < out.length; i++) {
    const dt = out[i].t - out[i - 1].t;
    assert.ok(dt === 1 || dt > 20, `steps are 1 s except the dropout (${dt})`);
    assert.ok(Math.abs(out[i].lat - out[i - 1].lat) < 1e-3, "spike removed");
  }
  assert.ok(!out.some((p) => p.t > 1e9 + 61 && p.t < 1e9 + 89), "dropout not filled in");
  const at30 = out.find((p) => p.t === 1e9 + 30);
  assert.ok(at30.cog > 340 || at30.cog < 20, `COG interpolates across north (${at30.cog})`);
});

test("startLineBias: favoured end and angle", () => {
  // Line runs north–south, 200 m; wind from 080° → the RC (north) end is
  // 10° closer to the wind.
  const pin = { lat: 22.2, lon: 114.1 }, rc = { lat: 22.2 + 200 / 111_320, lon: 114.1 };
  const b = A.startLineBias(rc, pin, 80);
  assert.equal(b.favouredEnd, "RC");
  near(b.biasDeg, 10, 0.2, "bias angle");
  near(b.aheadM, 200 * Math.sin(10 * Math.PI / 180), 0.5, "metres upwind");
  near(A.positionOnLine({ lat: 22.2 + 50 / 111_320, lon: 114.1 }, rc, pin), 0.25, 0.01, "line position");
});

test("polarTargets finds the best VMG angles", () => {
  const polar = (tws, twa) => 6 * Math.sin(Math.min(150, Math.abs(twa)) * Math.PI / 180) + 1;
  const t = A.polarTargets(polar, 10);
  assert.ok(t.up.twa > 32 && t.up.twa < 70);
  assert.ok(t.down.twa > 110);
  assert.ok(t.up.vmg > 0 && t.down.vmg > 0);
});
