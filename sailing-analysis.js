// Race analytics: geometry helpers, the J/80 polar, tack/gybe and mark
// detection, legs, polar binning and the per-race summary. Moved out of
// app.js; loaded as a classic script before it (functions here call
// app.js helpers such as sampleAt only at run time).

// ---------- Race analytics ----------
// Convert lat/lon distance to metres (small-angle equirectangular — fine
// at HK scale, accurate to ~1 cm over a few km).
function metres(a, b) {
  const dLat = (b.lat - a.lat) * 111_320;
  const dLon = (b.lon - a.lon) * 111_320 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.sqrt(dLat * dLat + dLon * dLon);
}

// Signed perpendicular distance from point P to line AB (in metres).
function distanceToLine(p, a, b) {
  const lat0 = (a.lat + b.lat) / 2;
  const mLat = 111_320, mLon = 111_320 * Math.cos(lat0 * Math.PI / 180);
  const ax = a.lon * mLon, ay = a.lat * mLat;
  const bx = b.lon * mLon, by = b.lat * mLat;
  const px = p.lon * mLon, py = p.lat * mLat;
  const dx = bx - ax, dy = by - ay;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (len < 1e-6) return metres(p, a);
  return ((px - ax) * dy - (py - ay) * dx) / len;
}

// J/80 polar (typical class polar table — TWS in kn, TWA in deg → SOG in kn).
const J80_POLAR_TWS = [6, 8, 10, 12, 14, 16, 20];
const J80_POLAR_TWA = {
   36: [3.7, 4.4, 4.9, 5.2, 5.4, 5.5, 5.6],
   45: [4.5, 5.2, 5.7, 6.0, 6.2, 6.3, 6.4],
   52: [4.8, 5.5, 5.9, 6.2, 6.3, 6.4, 6.5],
   60: [5.0, 5.8, 6.2, 6.4, 6.5, 6.6, 6.7],
   75: [5.3, 6.0, 6.4, 6.6, 6.7, 6.8, 7.0],
   90: [5.4, 6.2, 6.6, 6.8, 7.0, 7.1, 7.4],
  110: [5.0, 6.0, 6.6, 7.0, 7.3, 7.5, 7.9],
  135: [3.8, 5.0, 6.0, 6.7, 7.1, 7.4, 7.8],
  150: [3.0, 4.2, 5.3, 6.1, 6.6, 7.0, 7.5],
  180: [2.5, 3.5, 4.4, 5.1, 5.6, 6.0, 6.6],
};
function polarSpeed(twsKn, twaDeg) {
  const a = Math.abs(twaDeg);
  const angles = Object.keys(J80_POLAR_TWA).map(Number).sort((x, y) => x - y);
  let aLo = angles[0], aHi = angles[angles.length - 1];
  for (let i = 0; i + 1 < angles.length; i++)
    if (a >= angles[i] && a <= angles[i + 1]) { aLo = angles[i]; aHi = angles[i + 1]; break; }
  const fA = aHi === aLo ? 0 : (a - aLo) / (aHi - aLo);
  let sLo = J80_POLAR_TWS[0], sHi = J80_POLAR_TWS[J80_POLAR_TWS.length - 1];
  for (let i = 0; i + 1 < J80_POLAR_TWS.length; i++)
    if (twsKn >= J80_POLAR_TWS[i] && twsKn <= J80_POLAR_TWS[i + 1])
      { sLo = J80_POLAR_TWS[i]; sHi = J80_POLAR_TWS[i + 1]; break; }
  const fS = sHi === sLo ? 0 : (twsKn - sLo) / (sHi - sLo);
  const lerp = (lo, hi) => lo + (hi - lo) * fS;
  const r1 = lerp(J80_POLAR_TWA[aLo][J80_POLAR_TWS.indexOf(sLo)],
                  J80_POLAR_TWA[aLo][J80_POLAR_TWS.indexOf(sHi)]);
  const r2 = lerp(J80_POLAR_TWA[aHi][J80_POLAR_TWS.indexOf(sLo)],
                  J80_POLAR_TWA[aHi][J80_POLAR_TWS.indexOf(sHi)]);
  return r1 + (r2 - r1) * fA;
}

// Detect tacks and gybes, with per-maneuver telemetry (entry/min/exit
// speed, recovery time to 90% of entry SOG, heel before vs during).
function detectTacksGybes(points, windDeg) {
  const n = points.length;
  if (n < 12) return { tacks: [], gybes: [] };
  // Smooth COG with a 5-point circular average.
  const cog = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = 0, sy = 0, c = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
      const r = points[j].cog * Math.PI / 180;
      sx += Math.sin(r); sy += Math.cos(r); c++;
    }
    cog[i] = (Math.atan2(sx / c, sy / c) * 180 / Math.PI + 360) % 360;
  }

  // Helper: average SOG / heel over a sample window centered around index i.
  const avg = (i, windowSec, key) => {
    const t0 = points[i].t - windowSec, t1 = points[i].t + windowSec;
    let s = 0, c = 0;
    for (const p of points) {
      if (p.t < t0) continue;
      if (p.t > t1) break;
      const v = p[key];
      if (typeof v === "number") { s += v; c++; }
    }
    return c ? s / c : null;
  };

  const enrich = (i, angle) => {
    // Look back ~30 sec for entry SOG / heel.
    const entrySog = avg(i, -30) ?? points[i].sog;
    // Actually use a directional avg — last 30s before, next 30s after:
    const t = points[i].t;
    const range = (a, b, key) => {
      let s = 0, c = 0;
      for (const p of points) {
        if (p.t < t + a) continue;
        if (p.t > t + b) break;
        const v = p[key];
        if (typeof v === "number") { s += v; c++; }
      }
      return c ? s / c : null;
    };
    const entry = range(-30, -5, "sog") ?? points[i].sog;
    const exit = range(5, 30, "sog") ?? points[i].sog;
    // Find local SOG minimum within ±15s of the maneuver center.
    let minSog = Infinity, minIdx = i;
    for (const p of points) {
      if (p.t < t - 15) continue;
      if (p.t > t + 15) break;
      if (p.sog < minSog) { minSog = p.sog; minIdx = points.indexOf(p); }
    }
    // Recovery: time after the minimum until SOG ≥ 90% of entry.
    const target = entry * 0.9;
    let recoveryT = null;
    for (let j = minIdx; j < points.length && points[j].t < t + 60; j++) {
      if (points[j].sog >= target) { recoveryT = points[j].t - points[minIdx].t; break; }
    }
    const heelBefore = range(-30, -5, "heel");
    const heelAfter = range(5, 30, "heel");
    return {
      t, lat: points[i].lat, lon: points[i].lon, angle,
      entrySog: entry, minSog, exitSog: exit, recoverySec: recoveryT,
      lostKn: Math.max(0, entry - exit),
      heelBefore, heelAfter,
    };
  };

  const tacks = [], gybes = [];
  let lastT = 0;
  for (let i = 5; i < n - 5; i++) {
    let delta = cog[i + 5] - cog[i - 5];
    if (delta > 180) delta -= 360; else if (delta < -180) delta += 360;
    if (Math.abs(delta) < 60) continue;
    if (points[i].t - lastT < 8) continue;
    const ev = enrich(i, Math.abs(delta));
    const wd = typeof windDeg === "function" ? windDeg(points[i].t) : windDeg;
    if (wd != null) {
      let twa = cog[i - 5] - wd;
      while (twa > 180) twa -= 360;
      while (twa < -180) twa += 360;
      (Math.abs(twa) < 90 ? tacks : gybes).push(ev);
    } else {
      tacks.push(ev);
    }
    lastT = points[i].t;
  }
  return { tacks, gybes };
}

// Split points into legs at each mark rounding. Returns:
//   [{ name, tStart, tEnd, points, type: "beat"|"run"|"reach"|"transit",
//      distM, durationSec, avgSog, vmg, polarRatio, tacks, gybes }]
// twsAt(t) (optional) → fleet wind speed in kn, for each leg's % of polar.
function buildLegs(points, marks, windDeg, polarFn, tacks, gybes, twsAt) {
  if (!points.length) return [];
  const splits = [points[0].t, ...marks.map((m) => m.t), points[points.length - 1].t];
  const legs = [];
  for (let i = 0; i + 1 < splits.length; i++) {
    const t0 = splits[i], t1 = splits[i + 1];
    const slice = points.filter((p) => p.t >= t0 && p.t <= t1);
    if (slice.length < 5) continue;
    let dist = 0;
    for (let j = 1; j < slice.length; j++) {
      const a = slice[j - 1], b = slice[j];
      const dLat = (b.lat - a.lat) * 111_320;
      const dLon = (b.lon - a.lon) * 111_320 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
      dist += Math.sqrt(dLat * dLat + dLon * dLon);
    }
    const duration = t1 - t0;
    const avgSog = slice.reduce((s, p) => s + p.sog, 0) / slice.length;
    // Average TWA over the leg → classify upwind/downwind/reach.
    let twaSum = 0, twaN = 0;
    if (windDeg != null) {
      for (const p of slice) {
        let twa = p.cog - windDeg;
        while (twa > 180) twa -= 360;
        while (twa < -180) twa += 360;
        twaSum += Math.abs(twa); twaN++;
      }
    }
    const avgTwa = twaN ? twaSum / twaN : null;
    let type = "transit";
    if (avgTwa != null) {
      if (avgTwa < 70) type = "beat";
      else if (avgTwa > 110) type = "run";
      else type = "reach";
    }
    let vmgSum = 0, vmgN = 0, polarSum = 0, polarN = 0;
    if (windDeg != null && polarFn) {
      for (const p of slice) {
        let twa = p.cog - windDeg;
        while (twa > 180) twa -= 360; while (twa < -180) twa += 360;
        const vmg = p.sog * Math.cos(twa * Math.PI / 180);
        vmgSum += Math.abs(vmg); vmgN++;
        const tws = twsAt ? twsAt(p.t) : null;
        if (tws != null) {
          const target = polarFn(tws, twa);
          if (target > 0.5) { polarSum += p.sog / target; polarN++; }
        }
      }
    }
    const tacksHere = tacks.filter((m) => m.t >= t0 && m.t <= t1).length;
    const gybesHere = gybes.filter((m) => m.t >= t0 && m.t <= t1).length;
    legs.push({
      name: `Leg ${i + 1}`,
      type,
      tStart: t0, tEnd: t1,
      distM: dist,
      durationSec: duration,
      avgSog,
      avgTwa,
      vmg: vmgN ? vmgSum / vmgN : null,
      polarRatio: polarN >= 10 ? polarSum / polarN : null,
      tacks: tacksHere,
      gybes: gybesHere,
    });
  }
  return legs;
}

// Polar plot data: bin (TWA, SOG) pairs across the race.
//   binsByTwa: { 30: { count, avgSog, maxSog }, 45: …, … }
function polarPlotData(points, windAtBoatFn) {
  const bins = {};
  for (const t of [30, 45, 60, 75, 90, 110, 135, 150, 180]) {
    bins[t] = { port: { count: 0, sumSog: 0, maxSog: 0 },
                stbd: { count: 0, sumSog: 0, maxSog: 0 } };
  }
  if (!windAtBoatFn) return bins;
  const angles = Object.keys(bins).map(Number);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const w = windAtBoatFn(p.t, p.lat, p.lon);
    if (!w || w.deg == null) continue;
    let twa = p.cog - w.deg;
    while (twa > 180) twa -= 360; while (twa < -180) twa += 360;
    const side = twa < 0 ? "port" : "stbd";
    const aTwa = Math.abs(twa);
    let nearest = angles[0];
    for (const a of angles) if (Math.abs(a - aTwa) < Math.abs(nearest - aTwa)) nearest = a;
    const bin = bins[nearest][side];
    bin.count++; bin.sumSog += p.sog;
    if (p.sog > bin.maxSog) bin.maxSog = p.sog;
  }
  return bins;
}


// Detect mark roundings on RHKYC geometric courses (windward-leeward).
// Skips Passage races (point-to-point — no marks).
//
// Wind-aware logic per fleet domain knowledge:
//   • The start line is perpendicular to the wind, first leg is upwind.
//   • The boat sails INTO the wind (TWA < 90°) on the beat, then ROUNDS
//     the windward mark and sails AWAY from the wind (TWA > 90°).
//   • The leeward mark is the reverse transition: downwind → upwind.
//   • Always rounded to port — the mark sits on the inside of the curve.
//
// We classify each point by its True Wind Angle (TWA) and look for the
// moment the smoothed TWA crosses 90°. Each crossing is one rounding.
// A 2-lap W-L course produces 4 events: W, L, W, L; clusterMarks() then
// merges them into 2 unique marker pins.
//
// Falls back to the old heading-reversal detector when wind data is
// missing (so old race days without HKO snapshots still get a best-effort
// mark guess).
function detectMarkRoundings(points, raceStartSec, raceEndSec, windDeg, raceTitle) {
  if (raceTitle && /passage/i.test(raceTitle)) return [];   // not geometric
  if (points.length < 30) return [];
  if (windDeg == null) return detectMarkRoundingsLegacy(points, raceStartSec, raceEndSec);

  // |TWA| per point — 0 means dead upwind, 180 means dead downwind.
  const twa = new Array(points.length);
  for (let i = 0; i < points.length; i++) {
    let a = points[i].cog - windDeg;
    while (a > 180) a -= 360;
    while (a < -180) a += 360;
    twa[i] = Math.abs(a);
  }
  // Rolling 30-sec average TWA so a single tack doesn't look like a leg
  // change. Two-pointer sliding window.
  const SMOOTH = 30;
  const smoothed = new Array(points.length);
  let lo = 0, sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += twa[i];
    while (points[lo].t < points[i].t - SMOOTH) { sum -= twa[lo++]; }
    smoothed[i] = sum / (i - lo + 1);
  }

  // Walk and find transitions where smoothed TWA crosses 90°.
  // Two stricter checks vs the naive "any single crossing" approach:
  //   * CONFIRM the new state holds for ≥ 60 s of subsequent samples —
  //     drops tactical wobbles that briefly look like leg flips.
  //   * DEEP CROSSING — the new state must reach ≥ 50° away from the 90°
  //     line (i.e. truly upwind/downwind, not just a reach segment).
  const tStart = raceStartSec ?? points[0].t;
  const tEnd = raceEndSec ?? points[points.length - 1].t;
  const MIN_GAP = 90;
  const CONFIRM_SEC = 60;
  const DEEP_SWING_DEG = 50;
  const out = [];
  let lastEvent = -Infinity;
  for (let i = 1; i < points.length; i++) {
    if (points[i].t < tStart) continue;
    if (points[i].t > tEnd) break;
    if (points[i].t - lastEvent < MIN_GAP) continue;
    const prev = smoothed[i - 1], curr = smoothed[i];
    if ((prev < 90) === (curr < 90)) continue;     // not a crossing
    // Stickiness test — does the new state hold? And does it go DEEP?
    const newUp = curr < 90;
    let stable = true, peak = 0;
    for (let j = i + 1; j < points.length; j++) {
      if (points[j].t > points[i].t + CONFIRM_SEC) break;
      if ((smoothed[j] < 90) !== newUp) { stable = false; break; }
      const dev = newUp ? (90 - smoothed[j]) : (smoothed[j] - 90);
      if (dev > peak) peak = dev;
    }
    if (!stable) continue;
    if (peak < DEEP_SWING_DEG) continue;
    const isWindward = prev < 90;                  // upwind to downwind = W mark
    // Refine the rounding position: average GPS over ±10 s around the
    // crossing, plus a 5 m port-side nudge for the mark's inside-of-curve.
    const cT = points[i].t;
    let cLat = 0, cLon = 0, n = 0, bestSog = Infinity, bestP = points[i];
    for (const p of points) {
      if (p.t < cT - 10) continue;
      if (p.t > cT + 10) break;
      cLat += p.lat; cLon += p.lon; n++;
      if (p.sog < bestSog) { bestSog = p.sog; bestP = p; }
    }
    if (n < 4) continue;
    cLat /= n; cLon /= n;
    const cogRad = bestP.cog * Math.PI / 180;
    const dLatPort = -Math.cos(cogRad) * 5 / 111_320;
    const dLonPort = Math.sin(cogRad) * 5 / (111_320 * Math.cos(cLat * Math.PI / 180));
    out.push({
      t: bestP.t,
      lat: cLat + dLatPort,
      lon: cLon + dLonPort,
      angle: Math.abs(curr - prev) * 2,            // "swing" in TWA terms
      isWindward,                                  // drives W/L labelling later
      bearingBefore: 0, bearingAfter: 0,
    });
    lastEvent = cT;
  }
  return out;
}

// Legacy heading-reversal detector — used only when wind direction is
// unavailable for the race (no HKO snapshots for that day).
function detectMarkRoundingsLegacy(points, raceStartSec, raceEndSec) {
  if (points.length < 30) return [];
  const WINDOW_SEC = 90, MIN_REVERSAL_DEG = 155, MIN_GAP_SEC = 180;
  function meanCog(tFrom, tTo) {
    let sx = 0, sy = 0, c = 0;
    for (const p of points) {
      if (p.t < tFrom) continue;
      if (p.t > tTo) break;
      const r = p.cog * Math.PI / 180;
      sx += Math.sin(r); sy += Math.cos(r); c++;
    }
    if (c === 0) return null;
    return (Math.atan2(sx / c, sy / c) * 180 / Math.PI + 360) % 360;
  }
  const out = [];
  let lastT = 0;
  const tStart = Math.max(points[0].t + WINDOW_SEC, raceStartSec ?? -Infinity);
  const tEnd = Math.min(points[points.length - 1].t - WINDOW_SEC, raceEndSec ?? Infinity);
  for (let t = tStart; t <= tEnd; t += 5) {
    if (t - lastT < MIN_GAP_SEC) continue;
    const before = meanCog(t - WINDOW_SEC, t - 5);
    const after = meanCog(t + 5, t + WINDOW_SEC);
    if (before == null || after == null) continue;
    let delta = after - before;
    if (delta > 180) delta -= 360; else if (delta < -180) delta += 360;
    if (Math.abs(delta) < MIN_REVERSAL_DEG) continue;
    const turnPoints = points.filter((p) => p.t >= t - 15 && p.t <= t + 15);
    if (turnPoints.length < 4) continue;
    let cLat = 0, cLon = 0, bestSog = Infinity, bestP = turnPoints[0];
    for (const p of turnPoints) {
      cLat += p.lat; cLon += p.lon;
      if (p.sog < bestSog) { bestSog = p.sog; bestP = p; }
    }
    cLat /= turnPoints.length; cLon /= turnPoints.length;
    const cogRad = bestP.cog * Math.PI / 180;
    const dLatPort = -Math.cos(cogRad) * 5 / 111_320;
    const dLonPort = Math.sin(cogRad) * 5 / (111_320 * Math.cos(cLat * Math.PI / 180));
    out.push({
      t: bestP.t,
      lat: cLat + dLatPort,
      lon: cLon + dLonPort,
      angle: Math.abs(delta),
      bearingBefore: before, bearingAfter: after,
    });
    lastT = t;
  }
  return out;
}

// Cluster rounding events into unique physical marks. Two roundings within
// `radius` metres of each other are the same mark; their positions average.
// Returns [{ lat, lon, label, rounded: [eventIndex, …] }].
function clusterMarks(events, windDeg, radius = 120) {
  if (!events.length) return [];
  const dist = (a, b) => {
    const dLat = (a.lat - b.lat) * 111_320;
    const dLon = (a.lon - b.lon) * 111_320 * Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
    return Math.sqrt(dLat * dLat + dLon * dLon);
  };
  // Start with one cluster per event.
  let clusters = events.map((e, i) => ({
    lat: e.lat, lon: e.lon, rounded: [i], label: "",
  }));
  // Iteratively merge the closest pair while it's within `radius`.
  // Hierarchical agglomerative — guarantees borderline pairs collapse
  // even when scanned in unfortunate order.
  while (clusters.length > 1) {
    let bestI = -1, bestJ = -1, bestD = Infinity;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const d = dist(clusters[i], clusters[j]);
        if (d < bestD) { bestD = d; bestI = i; bestJ = j; }
      }
    }
    if (bestD > radius) break;
    const a = clusters[bestI], b = clusters[bestJ];
    const total = a.rounded.length + b.rounded.length;
    a.lat = (a.lat * a.rounded.length + b.lat * b.rounded.length) / total;
    a.lon = (a.lon * a.rounded.length + b.lon * b.rounded.length) / total;
    a.rounded = [...a.rounded, ...b.rounded];
    clusters.splice(bestJ, 1);
  }
  // Label W vs L. Prefer the wind-aware `isWindward` flag set by the
  // wind-relative detector; fall back to bearing-based check for legacy
  // events (no wind data).
  for (const c of clusters) {
    const firstEv = events[c.rounded[0]];
    if (firstEv.isWindward != null) {
      c.label = firstEv.isWindward ? "W" : "L";
    } else if (windDeg != null && firstEv.bearingBefore != null) {
      let twa = firstEv.bearingBefore - windDeg;
      while (twa > 180) twa -= 360; while (twa < -180) twa += 360;
      c.label = Math.abs(twa) < 90 ? "W" : "L";
    } else {
      c.label = `M${clusters.indexOf(c) + 1}`;
    }
  }
  // The detector itself already enforces strong evidence per rounding
  // (smoothed TWA crosses 90°, state holds for ≥60 s, TWA reaches ≥50°
  // away from 90°), so we don't need an extra consensus filter on top.
  // Multi-boat / multi-lap data still helps centroid accuracy, but a
  // single solid rounding is sufficient to display a mark.
  const supported = clusters;

  // If two surviving clusters got the same W/L label, suffix them with a
  // counter (rare — happens when a course has two windward marks).
  const counts = {};
  for (const c of supported) counts[c.label] = (counts[c.label] || 0) + 1;
  const seen = {};
  for (const c of supported) {
    if (counts[c.label] > 1) {
      seen[c.label] = (seen[c.label] || 0) + 1;
      c.label = `${c.label}${seen[c.label]}`;
    }
  }
  return supported;
}

// Sanity check on the printed J/80 Start time. Each finisher reports its
// own finish + elapsed; subtracting gives an implied start for that boat.
// If every boat agrees on the same implied start, that's the truth — and
// it should match the printed start to the second. Discrepancies usually
// mean the PDF printout was rounded or pulled from the postponed time.
//
// Returns { stated: "HH:MM:SS", implied: "HH:MM:SS" or null,
//           impliedSecondsOfDay: number, deltaSec: number, agreement: 0..1 }
// where agreement = fraction of finishers that share the median implied start.
function impliedStartCheck(race) {
  const out = { stated: null, implied: null, impliedSecondsOfDay: null,
                deltaSec: null, agreement: 0, n: 0 };
  if (!race) return out;
  const stated = race.startH * 3600 + race.startM * 60;
  out.stated = `${String(race.startH).padStart(2,"0")}:${String(race.startM).padStart(2,"0")}:00`;
  const parts = (s) => s.split(":").map(Number);
  const implied = [];
  for (const f of race.finishers || []) {
    const [fh, fm, fs] = parts(f.finish);
    const [eh, em, es] = parts(f.elapsed);
    const fSec = fh * 3600 + fm * 60 + fs;
    const eSec = eh * 3600 + em * 60 + es;
    if (eSec <= 0) continue;
    implied.push(fSec - eSec);
  }
  if (!implied.length) return out;
  implied.sort((a, b) => a - b);
  const median = implied[Math.floor(implied.length / 2)];
  const matching = implied.filter((s) => Math.abs(s - median) <= 1).length;
  out.impliedSecondsOfDay = median;
  out.implied = `${String(Math.floor(median / 3600)).padStart(2,"0")}:${String(Math.floor((median % 3600) / 60)).padStart(2,"0")}:${String(median % 60).padStart(2,"0")}`;
  out.deltaSec = median - stated;
  out.agreement = matching / implied.length;
  out.n = implied.length;
  return out;
}

// Per-race summary. windAtBoatFn(t, lat, lon) -> {spd_kmh, deg} | null.
function analyzeRace(track, race, startMarks, windAtBoatFn) {
  const pts = track.points;
  const startSec = race ? Date.parse(race.start) / 1000 : pts[0].t;

  // Start-line metrics
  let startLine = null;
  if (startMarks?.rc && startMarks?.pin) {
    const sample = sampleAt(track, startSec);
    const distAtGun = Math.abs(distanceToLine(sample, startMarks.rc, startMarks.pin));
    let crossingT = null, prevD = null;
    for (const p of pts) {
      if (p.t < startSec - 60 || p.t > startSec + 120) continue;
      const d = distanceToLine(p, startMarks.rc, startMarks.pin);
      if (prevD != null && Math.sign(d) !== Math.sign(prevD) && d !== 0) {
        crossingT = p.t; break;
      }
      prevD = d;
    }
    const lateBy = crossingT != null ? crossingT - startSec : null;
    // Line bias against the wind at the gun, and where on the line the
    // boat crossed (0 % = pin end, 100 % = committee boat).
    const twdGun = typeof raceWindNow === "function" && race?.name ? raceWindNow(race.name, startSec) : null;
    const bias = startLineBias(startMarks.rc, startMarks.pin, twdGun);
    const crossAt = crossingT != null ? sampleAt(track, crossingT) : null;
    startLine = {
      distAtGun,
      crossingT,
      lateBy,
      ocs: lateBy != null && lateBy < -0.1,
      sogAtGun: sample.sog,
      bias,
      linePos: crossAt ? positionOnLine(crossAt, startMarks.rc, startMarks.pin) : null,
    };
  }

  // Average true-wind direction across the race for tack/gybe + mark
  // detection. Try the IDW interpolation from on-map stations first
  // (covers days where we have hourly HKO snapshots in R2/timeseries).
  let avgWindDeg = null;
  if (windAtBoatFn) {
    let sx = 0, sy = 0, c = 0;
    for (let i = 0; i < pts.length; i += Math.max(1, Math.floor(pts.length / 30))) {
      const w = windAtBoatFn(pts[i].t, pts[i].lat, pts[i].lon);
      if (!w || w.deg == null) continue;
      const r = w.deg * Math.PI / 180;
      sx += Math.sin(r); sy += Math.cos(r); c++;
    }
    if (c > 0) avgWindDeg = (Math.atan2(sx / c, sy / c) * 180 / Math.PI + 360) % 360;
  }
  // Fallback: the daily Lamma chip in window.WIND_DAILY covers many older
  // race days that the hourly snapshots don't. Same direction = same mark
  // classification logic.
  if (avgWindDeg == null && race?.date && window.WIND_DAILY?.[race.date]?.dir != null) {
    avgWindDeg = window.WIND_DAILY[race.date].dir;
  }

  // Wind at each moment: the fleet's shifting direction when known.
  const windNow = (t) => (typeof raceWindNow === "function" && race?.name
    ? raceWindNow(race.name, t) : null) ?? avgWindDeg;
  let { tacks, gybes } = detectTacksGybes(pts, avgWindDeg == null ? null : windNow);
  // Pre-start maneuvers are mostly boats holding position behind the line —
  // they're not tactical decisions and just inflate the count. Keep only
  // maneuvers after the gun (with a small grace second to absorb clock skew).
  if (startSec != null) {
    tacks = tacks.filter((m) => m.t >= startSec - 1);
    gybes = gybes.filter((m) => m.t >= startSec - 1);
  }
  // What each manoeuvre cost in metres and seconds.
  for (const m of [...tacks, ...gybes]) {
    const l = maneuverLoss(track, m.t, windNow(m.t));
    m.lossM = l?.lossM ?? null;
    m.lossSec = l?.lossSec ?? null;
  }
  // Fleet wind strength (kn) when ≥ 3 boats give one, else the stations.
  const fleetTws = (t) => (typeof raceTwsNow === "function" && race?.name ? raceTwsNow(race.name, t) : null);
  const stationTws = (t) => {
    if (!windAtBoatFn) return null;
    const i = Math.min(pts.length - 1, Math.max(0, pts.findIndex((p) => p.t >= t)));
    const w = windAtBoatFn(t, pts[i].lat, pts[i].lon);
    return w?.spd != null ? w.spd / 1.852 : null;
  };
  const haveFleetTws = fleetTws(startSec + 600) != null;
  const twsAt = haveFleetTws ? fleetTws : stationTws;
  const raceEndSec = race?.end ? Date.parse(race.end) / 1000 : null;
  const markEvents = detectMarkRoundings(pts, startSec, raceEndSec, avgWindDeg, race?.title);
  const marks = clusterMarks(markEvents, avgWindDeg);
  // Legs follow the race course (turning marks from the fleet's path) when
  // there is one; the boat's own TWA-based rounding detection otherwise.
  const course = typeof raceCourseByName !== "undefined" && race?.name ? raceCourseByName.get(race.name) : null;
  const passes = course ? markPassages(track, course, startSec) : null;
  // The last passage is the finish: legs end there.
  const finished = passes && passes.length === course.legs.length + 1;
  const finishT = finished ? passes[passes.length - 1] : Infinity;
  const legSplits = passes && passes.length > 1
    ? passes.slice(1, finished ? -1 : undefined).map((t) => ({ t })) : markEvents;
  const legs = buildLegs(pts.filter((p) => !passes || (p.t >= startSec && p.t <= finishT)), legSplits, avgWindDeg,
    polarSpeed, tacks, gybes, haveFleetTws ? fleetTws : null);
  if (passes && passes.length > 1) legs.forEach((l, i) => { if (course.legs[i]) l.type = course.legs[i].type; });
  const polar = polarPlotData(pts, windAtBoatFn);

  // Speed against the polar at the wind strength of the moment (fleet
  // estimate when there is one), every 5 s after the gun; turns, slow
  // patches and head-to-wind skipped. Also the wind and target VMGs.
  const polarSamples = [], twsSamples = [];
  let avgPolarRatio = null;
  if (avgWindDeg != null) {
    for (let i = 0; i < pts.length; i += 5) {
      const p = pts[i];
      if (p.t < startSec || !(p.sog > 1.5)) continue;
      const tws = twsAt(p.t);
      if (tws == null) continue;
      const twa = ((p.cog - windNow(p.t)) % 360 + 540) % 360 - 180;
      if (Math.abs(twa) < 30) continue;
      const target = polarSpeed(tws, twa);
      if (target > 0.5) { polarSamples.push(p.sog / target); twsSamples.push(tws); }
    }
    if (polarSamples.length >= 20)
      avgPolarRatio = polarSamples.reduce((s, x) => s + x, 0) / polarSamples.length;
  }
  const medTws = twsSamples.length ? twsSamples.slice().sort((a, b) => a - b)[twsSamples.length >> 1] : null;
  const targets = medTws != null ? polarTargets(polarSpeed, medTws) : null;

  // Heel statistics from quaternion-derived heel field (VTK only).
  let heelStats = null;
  const withHeel = pts.filter((p) => typeof p.heel === "number");
  if (withHeel.length >= 10) {
    const heels = withHeel.map((p) => Math.abs(p.heel));
    heels.sort((a, b) => a - b);
    heelStats = {
      median: heels[Math.floor(heels.length / 2)],
      max: heels[heels.length - 1],
      p90: heels[Math.floor(heels.length * 0.9)],
    };
  }

  return { startLine, tacks, gybes, marks, legs, polar, heelStats,
           avgPolarRatio, avgWindDeg, medTws, targets,
           twsSource: haveFleetTws ? "fleet" : (medTws != null ? "stations" : null) };
}

// Carry start-line marks across a day's races. Domain knowledge from the
// fleet: the committee boat is anchored once and stays put (it might
// shift slightly between races for a wind change, but the same line is
// reused unless re-pinged).
//
// Two passes:
//   1. FORWARD — at each race, snapshot the latest RC/PIN that fired
//      before the race's gun (with a 1-minute grace). Race 1 might have
//      neither yet if the helmsman pinged after the start sequence.
//   2. BACKWARD FILL — for any race still missing rc/pin, borrow from
//      the NEXT race that has it. The anchored committee boat hasn't
//      moved, so a ping before R3 is just as valid for R1 and R2.
//
// Returns an array of { rc, pin } | null aligned with raceStartsSec.
function startLinesForDay(buttons, raceStartsSec) {
  const out = [];
  let rc = null, pin = null, evIdx = 0;
  for (const start of raceStartsSec) {
    const cutoff = start + 60;
    while (evIdx < buttons.length && buttons[evIdx].t <= cutoff) {
      const ev = buttons[evIdx++];
      if (ev.type === "RC") rc = ev;
      else if (ev.type === "PIN") pin = ev;
      else if (ev.type === "LINE_CLEARED") { rc = null; pin = null; }
    }
    out.push({ rc, pin });
  }
  // Backward fill — race i borrows rc/pin from race i+1 if missing.
  for (let i = out.length - 2; i >= 0; i--) {
    if (!out[i].rc && out[i + 1].rc) out[i].rc = out[i + 1].rc;
    if (!out[i].pin && out[i + 1].pin) out[i].pin = out[i + 1].pin;
  }
  return out.map((s) => (s.rc || s.pin) ? s : null);
}

// The boat's own recorded gun (Vakaros RACE_START timer event) closest to
// the stated start, within 15 min — used to cross-check the RHKYC time.
function deviceGunNear(buttons, startSec) {
  let best = null;
  for (const ev of buttons) {
    if (ev.type !== "TIMER" || ev.event !== "RACE_START") continue;
    const d = Math.abs(ev.t - startSec);
    if (d <= 15 * 60 && (!best || d < Math.abs(best - startSec))) best = ev.t;
  }
  return best;
}

// Binary-search slice of points where windowStart ≤ t ≤ windowEnd.
function sliceByTime(points, t0, t1) {
  if (!points.length) return [];
  // Find first index ≥ t0
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t0) lo = mid + 1; else hi = mid;
  }
  const start = lo;
  // Find first index > t1
  lo = start; hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t1) lo = mid + 1; else hi = mid;
  }
  return points.slice(start, lo);
}
