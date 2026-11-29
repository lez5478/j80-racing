// Match-race metrics: wind-axis course progress with leg detection and the
// live time gap between two boats. Pure functions over track objects
// ({ id, points, tStart, tEnd, meta }). Loaded as a classic script before
// app.js; also require()-able for tests.

// Cache of per-point wind-axis projections. Float64Array of metres "upwind
// from origin" for each track sample. Keyed by track + wind + origin so
// it only rebuilds when something changes.
const _windProgressCache = new Map();
function getWindProgress(track, windDeg, origin) {
  const key = `${track.id}|${windDeg.toFixed(1)}|${origin.lat.toFixed(5)}|${origin.lon.toFixed(5)}`;
  const cached = _windProgressCache.get(key);
  if (cached) return cached;
  const windRad = windDeg * Math.PI / 180;
  const upE = Math.sin(windRad), upN = Math.cos(windRad);
  const mLat = 111_320;
  const mLon = 111_320 * Math.cos(origin.lat * Math.PI / 180);
  const arr = new Float64Array(track.points.length);
  for (let i = 0; i < track.points.length; i++) {
    const p = track.points[i];
    const dE = (p.lon - origin.lon) * mLon;
    const dN = (p.lat - origin.lat) * mLat;
    arr[i] = dE * upE + dN * upN;
  }
  _windProgressCache.set(key, arr);
  return arr;
}

// MONOTONIC course progress with proper leg detection.
//
// Tactical sailing (tacks, headers, lay-line corrections) causes small
// wind-axis oscillations that inflate cumulative-abs metrics. Instead we
// detect actual legs by tracking peaks/troughs in the smoothed wind-axis
// projection: a leg ends when the projection reverses by more than a
// hysteresis distance from its peak. Each completed leg contributes its
// peak-to-start range to the total — tactical loops add ZERO.
//
// Within each leg we use the rolling max excursion from the leg start, so
// the metric is non-decreasing across the entire race.
//
// Legs are split at the actual turning point (the mark), not at the moment
// the hysteresis confirms the turn — otherwise a boat that has just rounded
// would sit frozen for ~80 m and then jump, which made the gap to a rival
// still on the previous leg collapse and then overshoot. Replays know the
// whole track, so looking ahead is fine.
//
// From the gun, the first leg is measured from the start line (origin), so
// a boat that starts 50 m below the line is 50 m behind. Pre-gun samples
// keep their raw distance from the line (not monotonic).
const _courseProgressCache = new Map();
const LEG_HYSTERESIS_M = 80;   // must "fall back" 80 m before counting a flip
const SMOOTH_HALF_W = 15;       // ±15 samples ≈ ±30 s smoothing
function getCourseProgress(track, windDeg, origin) {
  const gunSec = track.meta?.race?.start ? Date.parse(track.meta.race.start) / 1000 : null;
  const key = `${track.id}|${windDeg.toFixed(1)}|${origin.lat.toFixed(5)}|${origin.lon.toFixed(5)}|${gunSec}`;
  const cached = _courseProgressCache.get(key);
  if (cached) return cached;
  const raw = getWindProgress(track, windDeg, origin);
  const n = raw.length;
  const smooth = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - SMOOTH_HALF_W), hi = Math.min(n - 1, i + SMOOTH_HALF_W);
    let sum = 0;
    for (let j = lo; j <= hi; j++) sum += raw[j];
    smooth[i] = sum / (hi - lo + 1);
  }
  const cum = new Float64Array(n);
  if (!n) return cum;
  // First sample at/after the gun (or the track start when unknown).
  let g = 0;
  if (gunSec != null && isFinite(gunSec)) {
    while (g < n - 1 && track.points[g].t < gunSec) g++;
  }
  const fromLine = gunSec != null && isFinite(gunSec);

  // Pass 1: indices of the turning points (marks), found with hysteresis.
  const turns = [g];
  let dir = 0, peakVal = smooth[g], peakIdx = g;
  for (let i = g + 1; i < n; i++) {
    const v = smooth[i];
    if (dir === 0) {
      if (Math.abs(v - smooth[g]) > 20) { dir = v > smooth[g] ? 1 : -1; peakVal = v; peakIdx = i; }
      continue;
    }
    if ((v - peakVal) * dir > 0) { peakVal = v; peakIdx = i; }
    if ((peakVal - v) * dir > LEG_HYSTERESIS_M) {
      turns.push(peakIdx);
      dir = -dir; peakVal = v; peakIdx = i;
    }
  }

  // Pass 2: progress = completed legs + running max excursion in this leg.
  let cumLegs = 0;
  for (let k = 0; k < turns.length; k++) {
    const i0 = turns[k];
    const i1 = k + 1 < turns.length ? turns[k + 1] : n - 1;
    const base = k === 0 && fromLine ? 0 : smooth[i0];
    // Leg direction: towards the next turning point (or the leg's furthest
    // excursion for the last, unfinished leg). The first leg off the line
    // is a beat unless the data clearly says otherwise.
    let legDir;
    if (k + 1 < turns.length) legDir = smooth[i1] >= smooth[i0] ? 1 : -1;
    else {
      let hiV = -Infinity, loV = Infinity;
      for (let i = i0; i <= i1; i++) { hiV = Math.max(hiV, smooth[i]); loV = Math.min(loV, smooth[i]); }
      legDir = hiV - smooth[i0] >= smooth[i0] - loV ? 1 : -1;
    }
    let runMax = -Infinity;
    for (let i = (k === 0 ? i0 : i0 + 1); i <= i1; i++) {
      runMax = Math.max(runMax, (smooth[i] - base) * legDir);
      cum[i] = cumLegs + runMax;
    }
    cumLegs += runMax === -Infinity ? 0 : runMax;
  }
  // Before the gun: raw distance from the line (or 0 without a gun).
  for (let i = 0; i < g; i++) cum[i] = fromLine ? smooth[i] : cum[g];
  _courseProgressCache.set(key, cum);
  return cum;
}

function _idxAtTime(track, t) {
  let lo = 0, hi = track.points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (track.points[mid].t <= t) lo = mid; else hi = mid;
  }
  return lo;
}

// Live single-value time gap between two boats at one instant, using
// **wind-axis ladder progress** as the metric — not total distance
// sailed. Boat that is furthest up the ladder (on upwind legs) or down
// it (on downwind legs) is "ahead". To convert metres of ladder lead
// into seconds, look back through the leader's history for when it had
// the trailing boat's CURRENT ladder progress — that delta is the gap.
//
// Leg sign auto-detected from recent wind-axis velocity of both boats.
// Lateral offset = projection of selected boat onto axis perpendicular
// to wind (positive = right of rhumb when looking upwind).
// Look up a track's OFFICIAL elapsed time from the committee-boat results
// (race.finishers from race-results/races.js). Returns seconds elapsed
// since the gun, or null if the boat didn't finish / no result yet.
function officialFinishElapsed(track) {
  const race = track.meta?.race;
  if (!race?.finishers || !track.meta?.boat) return null;
  const names = globalThis.BOAT_NAMES || {};
  const fin = race.finishers.find((f) => names[f.sail] === track.meta.boat);
  if (!fin?.elapsed) return null;
  const parts = String(fin.elapsed).split(":").map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return null;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

// Course-progress helpers from analysis.js (a global in the browser).
function _analysisApi() {
  if (typeof courseProgressOnCourse === "function") return { courseProgressOnCourse, legIndexAt, markPassages };
  if (typeof require === "function") { try { return require("./analysis.js"); } catch { /* none */ } }
  return null;
}

// `course` (optional, from buildRaceCourse) switches progress from the
// wind-axis ladder to progress round the course's legs, which also counts
// reaching legs.
function liveTimeGap(trackA, trackB, atSec, windDeg, origin, course) {
  if (!trackA?.points?.length || !trackB?.points?.length) return null;
  // ---------- Frozen post-finish gap from committee results ----------
  // Once BOTH boats have crossed the line per the official elapsed times,
  // lock the gap to (trailing.elapsed − leading.elapsed). No more live
  // re-projection, no drift from extra metres sailed celebrating.
  const elA = officialFinishElapsed(trackA);
  const elB = officialFinishElapsed(trackB);
  const raceStartSec = trackA.meta?.race?.start
    ? Date.parse(trackA.meta.race.start) / 1000 : null;
  if (elA != null && elB != null && raceStartSec != null) {
    const finA = raceStartSec + elA;
    const finB = raceStartSec + elB;
    if (atSec >= Math.max(finA, finB)) {
      const gap = elB - elA; // positive = A finished sooner / ahead
      return {
        gapSec: gap,
        leader: gap > 0 ? (trackA.meta?.boat || trackA.name)
                        : (trackB.meta?.boat || trackB.name),
        lateralM: null,
        legSign: 0,
        official: true,
      };
    }
  }
  if (windDeg == null || !origin) return null;
  const aT = Math.max(trackA.tStart, Math.min(trackA.tEnd, atSec));
  const bT = Math.max(trackB.tStart, Math.min(trackB.tEnd, atSec));
  const api = course ? _analysisApi() : null;
  const gunSec = trackA.meta?.race?.start ? Date.parse(trackA.meta.race.start) / 1000 : trackA.tStart;
  const useCourse = !!(api && course?.legs?.length);
  // Both boats past the course's finish (no committee result loaded):
  // freeze to the difference in their finish times.
  if (useCourse && api.markPassages) {
    const pa = api.markPassages(trackA, course, gunSec);
    const pb = api.markPassages(trackB, course, gunSec);
    const n = course.legs.length + 1;
    if (pa.length === n && pb.length === n && atSec >= Math.max(pa[n - 1], pb[n - 1])) {
      const gap = pb[n - 1] - pa[n - 1];
      return {
        gapSec: gap,
        leader: Math.abs(gap) < 1 ? null : gap > 0 ? (trackA.meta?.boat || trackA.name) : (trackB.meta?.boat || trackB.name),
        lateralM: null, legSign: 0, finished: true,
      };
    }
  }
  const courseA = useCourse ? api.courseProgressOnCourse(trackA, course, gunSec)
                            : getCourseProgress(trackA, windDeg, origin);
  const courseB = useCourse ? api.courseProgressOnCourse(trackB, course, gunSec)
                            : getCourseProgress(trackB, windDeg, origin);
  const rawA = getWindProgress(trackA, windDeg, origin);
  const iA = _idxAtTime(trackA, aT);
  const iB = _idxAtTime(trackB, bT);
  // Leg sign for the selected boat (display only): direction of recent
  // raw wind-axis motion. Positive = upwind, negative = downwind; 0 = reach
  // (only known with a course).
  const back = 30;
  const iAprev = _idxAtTime(trackA, Math.max(trackA.tStart, aT - back));
  const dtA = Math.max(1, aT - trackA.points[iAprev].t);
  const vA = (rawA[iA] - rawA[iAprev]) / dtA;
  let sign = vA >= 0 ? 1 : -1;
  if (useCourse && aT >= gunSec) {
    const type = course.legs[api.legIndexAt(trackA, course, gunSec, aT)]?.type;
    sign = type === "beat" ? 1 : type === "run" ? -1 : 0;
  }
  // Lateral offset of trackA from the rhumb through origin along wind axis.
  const windRad = windDeg * Math.PI / 180;
  const perpE = Math.cos(windRad), perpN = -Math.sin(windRad);
  const pA = trackA.points[iA];
  const mLat = 111_320;
  const mLon = 111_320 * Math.cos(origin.lat * Math.PI / 180);
  const dE = (pA.lon - origin.lon) * mLon;
  const dN = (pA.lat - origin.lat) * mLat;
  const lateralM = dE * perpE + dN * perpN;
  // Time gap from monotonic course progress (handles leg transitions).
  const cA = courseA[iA];
  const cB = courseB[iB];
  if (Math.abs(cA - cB) < 1) {
    return { gapSec: 0, leader: null, lateralM, legSign: sign };
  }
  const lead = cA > cB ? trackA : trackB;
  const leadCourse = cA > cB ? courseA : courseB;
  const trail = cA > cB ? trackB : trackA;
  const trailNow = cA > cB ? cB : cA;
  // Course progress is monotonic → walk lead's history backward until
  // it drops below the trailing boat's CURRENT course progress. Linear
  // interpolate for sub-step resolution.
  const leadIdxNow = lead === trackA ? iA : iB;
  let crossT = null;
  for (let j = leadIdxNow; j > 0; j--) {
    if (leadCourse[j] < trailNow) {
      const p0 = leadCourse[j], p1 = leadCourse[j + 1];
      const t0 = lead.points[j].t, t1 = lead.points[j + 1].t;
      const frac = p1 === p0 ? 0 : (trailNow - p0) / (p1 - p0);
      crossT = t0 + (t1 - t0) * frac;
      break;
    }
  }
  if (crossT == null) return { gapSec: null, leader: null, lateralM, legSign: sign };
  const trailTimeNow = trail === trackA ? aT : bT;
  // Plateau: progress stalls whenever a boat makes no ground (overstanding
  // a mark, luffing, a reach the axis doesn't see). If the trailer is on
  // such a flat stretch, match how long it has been stuck there against
  // the leader's own stall at the same place — otherwise the gap would
  // grow by the trailer's whole stall time and snap back afterwards.
  const trailCourse = trail === trackA ? courseA : courseB;
  const trailIdx = trail === trackA ? iA : iB;
  let k = trailIdx;
  while (k > 0 && trailCourse[k - 1] >= trailNow - 0.5) k--;
  if (k < trailIdx) {
    const stuckFor = trailTimeNow - trail.points[k].t;
    let e = leadIdxNow;
    for (let j = leadIdxNow; j > 0 && leadCourse[j - 1] >= trailNow - 0.5; j--) e = j - 1;
    let f = e;
    while (f + 1 <= leadIdxNow && leadCourse[f + 1] <= trailNow + 0.5) f++;
    const leadFlatEnd = lead.points[f].t;
    crossT = Math.min(crossT + stuckFor, leadFlatEnd);
  }
  const gapAbs = trailTimeNow - crossT;
  const signedGap = (lead === trackA) ? gapAbs : -gapAbs;
  return {
    gapSec: signedGap,
    leader: lead.meta?.boat || lead.name,
    lateralM,
    legSign: sign,
  };
}

// Gap of `me` over the race, every `step` s, against one boat
// (mode "boat", rivals = [that boat]), the fleet leader at each moment
// ("leader": the rival I'm furthest behind, or my margin over the next
// boat when I'm leading) or the fleet median ("median"). Positive = ahead.
// ctx: { windDeg, origin, course }. Returns [{ t, gap }].
function gapSeries(me, rivals, mode, ctx, step = 5) {
  if (!rivals.length) return [];
  const { windDeg, origin, course } = ctx;
  const gun = me.meta?.race?.start ? Date.parse(me.meta.race.start) / 1000 : me.tStart;
  const t0 = Math.max(me.tStart, gun);
  const t1 = mode === "boat" ? Math.min(me.tEnd, rivals[0].tEnd) : me.tEnd;
  const out = [];
  for (let t = t0; t <= t1; t += step) {
    const gaps = [];
    for (const r of rivals) {
      // Past a rival's last fix its gap stays frozen (finished) or uses its
      // last position, so only skip boats that haven't started recording.
      if (t < r.tStart) continue;
      const g = liveTimeGap(me, r, t, windDeg, origin, course);
      if (g?.gapSec != null) gaps.push(g.gapSec);
    }
    if (!gaps.length) continue;
    let gap;
    if (mode === "median") { gaps.sort((a, b) => a - b); gap = gaps[gaps.length >> 1]; }
    else gap = Math.min(...gaps);
    out.push({ t, gap });
  }
  return out;
}

// True-wind direction implied by how the fleet sailed the first beat.
// Close-hauled boats sail at roughly equal angles either side of the wind,
// so the bisector of the mean starboard- and port-tack COGs is the TWD on
// the course — often better than a shore station bent by the hills.
// Beat = gun → each boat's closest approach to the windward mark (or the
// first 35% of the race without one). Samples are thinned to ~1 Hz so
// 4 Hz loggers don't outweigh 1 Hz ones, and slow (< 2.5 kn) ones dropped.
// `seedDeg` (station wind or start→W bearing) only picks which side is
// upwind; the split/bisect step is iterated to convergence.
// Returns { deg, tackAngle, nStbd, nPort } or null when the beat doesn't
// look like two clean tacks.
function impliedWindFromBeat(tracks, startSec, endSec, wMark, seedDeg) {
  if (seedDeg == null || !isFinite(seedDeg)) return null;
  const toRad = Math.PI / 180;
  const wrap = (a) => ((a + 540) % 360) - 180;
  const cmean = (arr) => {
    let s = 0, c = 0;
    for (const a of arr) { s += Math.sin(a * toRad); c += Math.cos(a * toRad); }
    return (Math.atan2(s, c) / toRad + 360) % 360;
  };
  const distM = (a, b) => Math.hypot(
    (a.lat - b.lat) * 111_320,
    (a.lon - b.lon) * 111_320 * Math.cos(a.lat * toRad));
  const beatEnd = startSec + ((endSec || startSec + 3600) - startSec) * (wMark ? 0.6 : 0.35);
  const cogs = [];
  for (const t of tracks) {
    const pts = t.points.filter((p) => p.t >= startSec && p.t <= beatEnd);
    if (!pts.length) continue;
    let stop = pts.length - 1;
    if (wMark) {
      let best = Infinity;
      for (let i = 0; i < pts.length; i++) {
        const d = distM(pts[i], wMark);
        if (d < best) { best = d; stop = i; }
        if (d < 40) break;
      }
    }
    let lastT = -Infinity;
    for (let i = 0; i <= stop; i++) {
      const p = pts[i];
      if (p.t - lastT < 1 || !(p.sog > 2.5)) continue;
      lastT = p.t;
      cogs.push(p.cog);
    }
  }
  let twd = seedDeg, stbd = [], port = [];
  for (let k = 0; k < 10; k++) {
    stbd = []; port = [];
    for (const h of cogs) {
      const r = wrap(h - twd);
      if (Math.abs(r) < 15 || Math.abs(r) > 80) continue; // tacking / reaching
      (r > 0 ? stbd : port).push(h);
    }
    if (stbd.length < 30 || port.length < 30) return null;
    const next = cmean([cmean(stbd), cmean(port)]);
    const moved = Math.abs(wrap(next - twd));
    twd = next;
    if (moved < 0.1) break;
  }
  const tackAngle = Math.abs(wrap(cmean(stbd) - cmean(port)));
  if (tackAngle < 60 || tackAngle > 115) return null;
  return { deg: twd, tackAngle, nStbd: stbd.length, nPort: port.length };
}

// ---------- Wind strength read from boat speed ----------
// Inverts a polar: the true wind speed (kn) at which a boat on `twaDeg`
// would sail `sogKn`. Clamped to 4–20 kn — above ~16 kn the polar is
// nearly flat, so stronger readings would be noise.
function invertPolar(polarFn, sogKn, twaDeg) {
  const lo = 4, hi = 20;
  if (sogKn <= polarFn(lo, twaDeg)) return lo;
  if (sogKn >= polarFn(hi, twaDeg)) return hi;
  let a = lo, b = hi;
  for (let k = 0; k < 20; k++) {
    const m = (a + b) / 2;
    if (polarFn(m, twaDeg) < sogKn) a = m; else b = m;
  }
  return (a + b) / 2;
}

// Wind-strength samples along one boat's track: every `step` s between
// t0 and t1, the boat's SOG and COG averaged over the previous `avg` s are
// read against the polar. Skipped: turning (COG spread > 20°), slow
// (< 1.5 kn), or within 30° of the wind (pinching / head to wind).
// Returns [{ t, lat, lon, tws }] (tws in kn).
function boatWindSamples(track, twdDeg, polarFn, t0, t1, step = 10, avg = 30) {
  const pts = track.points;
  const out = [];
  if (twdDeg == null || !pts.length) return out;
  const toRad = Math.PI / 180;
  const wrap = (a) => ((a + 540) % 360) - 180;
  let lo = 0, hi = 0;
  for (let t = Math.max(t0, pts[0].t + avg); t <= Math.min(t1, pts[pts.length - 1].t); t += step) {
    while (lo < pts.length && pts[lo].t < t - avg) lo++;
    while (hi < pts.length && pts[hi].t <= t) hi++;
    const n = hi - lo;
    if (n < 3) continue;
    let sog = 0, sx = 0, sy = 0;
    for (let i = lo; i < hi; i++) {
      sog += pts[i].sog || 0;
      sx += Math.sin(pts[i].cog * toRad); sy += Math.cos(pts[i].cog * toRad);
    }
    sog /= n;
    const cog = (Math.atan2(sx, sy) / toRad + 360) % 360;
    let spread = 0;
    for (let i = lo; i < hi; i++) spread = Math.max(spread, Math.abs(wrap(pts[i].cog - cog)));
    if (spread > 20 || sog < 1.5) continue;
    const twa = wrap(cog - twdDeg);
    if (Math.abs(twa) < 30) continue;
    const p = pts[hi - 1];
    out.push({ t, lat: p.lat, lon: p.lon, twa, tws: invertPolar(polarFn, sog, twa) });
  }
  return out;
}

// Leave only where and when boats were faster or slower than usual:
// 1. per point of sail across the fleet — a generic polar under-reads
//    reaches and over-reads spinnaker runs, so each band (upwind < 70°,
//    reach 70–120°, downwind) is scaled to the fleet median;
// 2. per boat — crew skill and sails, same scaling.
// Mutates and returns perBoat.
function normalizeBoatWind(perBoat) {
  const median = (arr) => {
    const s = arr.slice().sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const all = perBoat.flat();
  const fleet = median(all.map((s) => s.tws));
  if (fleet == null) return perBoat;
  const band = (s) => {
    const a = Math.abs(s.twa ?? 90);
    return a < 70 ? "up" : a < 120 ? "reach" : "down";
  };
  for (const b of ["up", "reach", "down"]) {
    const group = all.filter((s) => band(s) === b);
    const m = median(group.map((s) => s.tws));
    if (m) for (const s of group) s.tws *= fleet / m;
  }
  for (const samples of perBoat) {
    const m = median(samples.map((s) => s.tws));
    if (!m) continue;
    for (const s of samples) s.tws *= fleet / m;
  }
  return perBoat;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getWindProgress, getCourseProgress, officialFinishElapsed, liveTimeGap, gapSeries,
    impliedWindFromBeat, invertPolar, boatWindSamples, normalizeBoatWind };
}
