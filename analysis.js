// Race analysis beyond the raw track: GPS clean-up, time-varying fleet
// wind, the race course (legs between turning marks), course progress
// along those legs, manoeuvre losses, per-leg loss breakdown, which side
// of the course paid, and polar targets. Pure functions over track
// objects ({ id, points, tStart, tEnd, meta }). Loaded as a classic script
// before app.js; also require()-able for tests and the analysis worker.

const AN_M_PER_DEG = 111_320;
const anToRad = Math.PI / 180;
const anWrap = (a) => ((a % 360) + 540) % 360 - 180;
function anCircMean(degs, weights) {
  let s = 0, c = 0;
  for (let i = 0; i < degs.length; i++) {
    const w = weights ? weights[i] : 1;
    s += w * Math.sin(degs[i] * anToRad); c += w * Math.cos(degs[i] * anToRad);
  }
  if (!s && !c) return null;
  return (Math.atan2(s, c) / anToRad + 360) % 360;
}
function anDist(a, b) {
  const dy = (b.lat - a.lat) * AN_M_PER_DEG;
  const dx = (b.lon - a.lon) * AN_M_PER_DEG * Math.cos(((a.lat + b.lat) / 2) * anToRad);
  return Math.hypot(dx, dy);
}
// Local flat-earth frame around `ref` (metres east / north).
function anFrame(ref) {
  const mLon = AN_M_PER_DEG * Math.cos(ref.lat * anToRad);
  return {
    xy: (p) => ({ x: (p.lon - ref.lon) * mLon, y: (p.lat - ref.lat) * AN_M_PER_DEG }),
    ll: (x, y) => ({ lat: ref.lat + y / AN_M_PER_DEG, lon: ref.lon + x / mLon }),
  };
}
// Unit vector pointing TOWARDS bearing `deg` (east, north components).
const anUnit = (deg) => ({ x: Math.sin(deg * anToRad), y: Math.cos(deg * anToRad) });
function anIdxAtTime(points, t) {
  let lo = 0, hi = points.length - 1;
  if (hi < 0) return -1;
  if (t <= points[0].t) return 0;
  if (t >= points[hi].t) return hi;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) lo = mid; else hi = mid;
  }
  return lo;
}

// ---------- 1. GPS clean-up ----------
// Drops invalid fixes and position spikes (implied speed > maxKn), then
// resamples to a steady 1 Hz so 4 Hz and 1 Hz loggers feed every
// downstream metric the same way. Real dropouts (no data for longer than
// 5× the file's own rate, min 15 s) stay as gaps — they're not filled in.
// Numeric fields are interpolated linearly, COG along the shorter arc.
function cleanTrack(points, opts = {}) {
  const maxMs = (opts.maxKn ?? 25) * 0.514444;
  const pts = points
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.lat) && Number.isFinite(p.lon) &&
      Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && !(p.lat === 0 && p.lon === 0))
    .sort((a, b) => a.t - b.t);
  if (pts.length < 3) return pts;
  const dedup = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t - dedup[dedup.length - 1].t > 1e-3) dedup.push(pts[i]);
  }
  // Spike removal: a fix that is too far from the last good one AND not
  // confirmed by the fix after it is dropped. After 10 rejections in a
  // row we accept the new position (the boat really is there).
  const kept = [dedup[0]];
  let rejected = 0;
  for (let i = 1; i < dedup.length; i++) {
    const prev = kept[kept.length - 1], p = dedup[i];
    const d = anDist(prev, p), dt = p.t - prev.t;
    if (d > 15 && d / dt > maxMs && rejected < 10) {
      const nx = dedup[i + 1];
      const confirmed = nx && anDist(p, nx) / (nx.t - p.t) <= maxMs &&
        anDist(prev, nx) / (nx.t - prev.t) > maxMs;
      if (!confirmed) { rejected++; continue; }
    }
    rejected = 0;
    kept.push(p);
  }
  if (opts.resample === false) return kept;
  const dts = [];
  for (let i = 1; i < kept.length; i++) dts.push(kept[i].t - kept[i - 1].t);
  const typicalDt = dts.slice().sort((a, b) => a - b)[dts.length >> 1] || 1;
  const gapSec = Math.max(15, typicalDt * 5);
  const keys = Object.keys(kept[0]).filter((k) => k !== "t" && k !== "lat" && k !== "lon");
  const out = [];
  let j = 0;
  for (let t = Math.ceil(kept[0].t); t <= kept[kept.length - 1].t; t++) {
    while (j + 1 < kept.length && kept[j + 1].t < t) j++;
    const a = kept[j], b = kept[Math.min(j + 1, kept.length - 1)];
    if (b.t - a.t > gapSec) continue; // inside a dropout
    const f = b.t === a.t ? 0 : Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
    const p = { t, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
    for (const k of keys) {
      const va = a[k], vb = b[k];
      if (typeof va === "number" && typeof vb === "number") {
        p[k] = k === "cog" ? (va + anWrap(vb - va) * f + 360) % 360 : va + (vb - va) * f;
      } else {
        p[k] = f < 0.5 ? va : vb;
      }
    }
    out.push(p);
  }
  return out.length >= 3 ? out : kept;
}

// ---------- 2. Time-varying fleet wind direction ----------
// The fleet's own headings tell the wind: close-hauled boats sit at equal
// angles either side of it, and so do boats gybing downwind. Every `step`
// seconds, the bisector of starboard- and port-tack headings within ±halfW
// gives the true wind direction then. Upwind and downwind estimates are
// combined (weighted by sample count); windows without both tacks are
// filled from their neighbours, and the series is lightly smoothed.
// Returns [{ t, deg }] or null.
function fleetWindSeries(tracks, t0, t1, seedDeg, opts = {}) {
  if (seedDeg == null || !Number.isFinite(seedDeg) || !(t1 > t0)) return null;
  const step = opts.step ?? 30, halfW = opts.halfW ?? 300, minN = opts.minN ?? 15;
  const samples = [];
  for (const tr of tracks) {
    let lastT = -Infinity;
    for (const p of tr.points) {
      // From the gun only: pre-start manoeuvring points every which way.
      if (p.t < t0 || p.t > t1 + halfW) continue;
      if (p.t - lastT < 2 || !(p.sog > 2.5) || !Number.isFinite(p.cog)) continue;
      lastT = p.t;
      samples.push({ t: p.t, h: p.cog });
    }
  }
  samples.sort((a, b) => a.t - b.t);
  const bisect = (heads, est, lo, hi) => {
    let twd = est, s = [], pt = [];
    for (let k = 0; k < 6; k++) {
      s = []; pt = [];
      for (const h of heads) {
        const r = anWrap(h - twd);
        if (Math.abs(r) < 12 || Math.abs(r) > 80) continue;
        (r > 0 ? s : pt).push(h);
      }
      if (s.length < minN || pt.length < minN) return null;
      const next = anCircMean([anCircMean(s), anCircMean(pt)]);
      const moved = Math.abs(anWrap(next - twd));
      twd = next;
      if (moved < 0.2) break;
    }
    const spread = Math.abs(anWrap(anCircMean(s) - anCircMean(pt)));
    if (spread < lo || spread > hi) return null;
    return { deg: twd, n: s.length + pt.length };
  };
  const out = [];
  let est = seedDeg, a = 0;
  for (let t = t0; t <= t1; t += step) {
    while (a < samples.length && samples[a].t < t - halfW) a++;
    const up = [], down = [];
    for (let i = a; i < samples.length && samples[i].t <= t + halfW; i++) {
      const r = Math.abs(anWrap(samples[i].h - est));
      if (r > 15 && r < 80) up.push(samples[i].h);
      else if (r > 105 && r < 170) down.push((samples[i].h + 180) % 360);
    }
    const u = bisect(up, est, 60, 115);
    const d = bisect(down, est, 25, 120);
    let deg = null;
    if (u && d && Math.abs(anWrap(u.deg - d.deg)) < 25) deg = anCircMean([u.deg, d.deg], [u.n, d.n]);
    else if (u) deg = u.deg;
    else if (d) deg = d.deg;
    if (deg != null) est = deg;
    out.push({ t, deg });
  }
  const known = out.filter((s) => s.deg != null);
  if (!known.length) return null;
  // Fill gaps: linear (circular) interpolation between known neighbours.
  for (let i = 0; i < out.length; i++) {
    if (out[i].deg != null) continue;
    let p = i - 1; while (p >= 0 && out[p].deg == null) p--;
    let n = i + 1; while (n < out.length && out[n].deg == null) n++;
    if (p < 0) out[i].fill = out[n].deg;
    else if (n >= out.length) out[i].fill = out[p].deg;
    else {
      const f = (i - p) / (n - p);
      out[i].fill = (out[p].deg + anWrap(out[n].deg - out[p].deg) * f + 360) % 360;
    }
  }
  for (const s of out) if (s.deg == null) { s.deg = s.fill; s.filled = true; delete s.fill; }
  // Smooth over ±2 steps.
  const sm = out.map((s, i) => {
    const win = out.slice(Math.max(0, i - 2), i + 3).map((x) => x.deg);
    return { t: s.t, deg: anCircMean(win), filled: !!s.filled };
  });
  return sm;
}
// Wind direction at time t from a series (clamped at the ends).
function twdAt(series, t) {
  if (!series?.length) return null;
  if (t <= series[0].t) return series[0].deg;
  const last = series[series.length - 1];
  if (t >= last.t) return last.deg;
  let lo = 0, hi = series.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t <= t) lo = mid; else hi = mid;
  }
  const a = series[lo], b = series[hi];
  const f = (t - a.t) / (b.t - a.t);
  return (a.deg + anWrap(b.deg - a.deg) * f + 360) % 360;
}

// ---------- 3. Fleet wind strength + polar targets ----------
// Wind speed for the whole fleet over time: the median of every boat's
// polar-inverted readings ({ t, tws }) within ±halfW. With several boats
// this is the breeze an average boat sailed in, so one boat's speed can
// be judged against it. Returns [{ t, tws, n }].
function fleetTwsSeries(samples, t0, t1, opts = {}) {
  const step = opts.step ?? 30, halfW = opts.halfW ?? 120, minN = opts.minN ?? 6;
  const s = samples.slice().sort((a, b) => a.t - b.t);
  const out = [];
  let a = 0;
  for (let t = t0; t <= t1; t += step) {
    while (a < s.length && s[a].t < t - halfW) a++;
    const v = [];
    for (let i = a; i < s.length && s[i].t <= t + halfW; i++) v.push(s[i].tws);
    if (v.length < minN) continue;
    v.sort((x, y) => x - y);
    out.push({ t, tws: v[v.length >> 1], n: v.length });
  }
  return out;
}
function seriesValueAt(series, t, key) {
  if (!series?.length) return null;
  const i = anIdxAtTime(series, t);
  const a = series[i], b = series[Math.min(i + 1, series.length - 1)];
  if (b === a || t <= a.t) return a[key];
  if (t >= b.t) return b[key];
  return a[key] + (b[key] - a[key]) * (t - a.t) / (b.t - a.t);
}
// Best upwind and downwind VMG from a polar at one wind strength.
function polarTargets(polarFn, tws) {
  const best = (from, to, sign) => {
    let top = null;
    for (let a = from; a <= to; a += 0.5) {
      const sog = polarFn(tws, a);
      const vmg = sign * sog * Math.cos(a * anToRad);
      if (!top || vmg > top.vmg) top = { twa: a, sog, vmg };
    }
    return top;
  };
  return { up: best(32, 70, 1), down: best(110, 180, -1) };
}

// ---------- 4. Race course from a reference track ----------
// The course is the sequence of legs between turning marks. It's read off
// one boat's path (the reference — ideally the first finisher): smooth
// out the tacks/gybes, simplify the path, classify each piece as beat,
// run or reach against the wind at that time, and merge neighbours of the
// same kind (a beat's tacks are all "beat"). A turning mark is where the
// kind changes, or where a reach bends by > 40° (gybe mark).
//
// Each leg is measured along its own axis: beats and runs along the wind
// (the ladder), reaches along the line from mark to mark. That's what
// makes progress — and the time gap — work on reaching legs, where the
// wind-axis "ladder" doesn't move.
//
// opts: { gunSec, finishSec, origin (start-line midpoint), windAt(t) }
// Returns { id, legs: [{ type, from, to, axis:{x,y}, len, tFrom, tTo }],
//           ref } or null.
let _courseSeq = 0;
function buildRaceCourse(refTrack, opts) {
  const { gunSec, finishSec, origin, windAt } = opts;
  if (!refTrack?.points?.length || gunSec == null || !windAt) return null;
  const end = Number.isFinite(finishSec) ? finishSec : refTrack.tEnd;
  const pts = refTrack.points.filter((p) => p.t >= gunSec && p.t <= end);
  if (pts.length < 120) return null;
  const ref = origin || pts[0];
  const F = anFrame(ref);
  const xy = pts.map((p) => F.xy(p));
  // ±45 s moving average (by time) irons out the tack zigzag.
  const HALF = 45;
  const sm = [];
  let lo = 0, hi = 0, sx = 0, sy = 0;
  for (let i = 0; i < pts.length; i++) {
    while (hi < pts.length && pts[hi].t <= pts[i].t + HALF) { sx += xy[hi].x; sy += xy[hi].y; hi++; }
    while (pts[lo].t < pts[i].t - HALF) { sx -= xy[lo].x; sy -= xy[lo].y; lo++; }
    sm.push({ x: sx / (hi - lo), y: sy / (hi - lo), t: pts[i].t, i });
  }
  // Thin to every 10 s, then Ramer–Douglas–Peucker at 60 m.
  const thin = [];
  let lastT = -Infinity;
  for (const s of sm) if (s.t - lastT >= 10) { thin.push(s); lastT = s.t; }
  if (thin[thin.length - 1] !== sm[sm.length - 1]) thin.push(sm[sm.length - 1]);
  const keep = new Uint8Array(thin.length);
  keep[0] = keep[thin.length - 1] = 1;
  const rdp = (a, b) => {
    const A = thin[a], B = thin[b];
    const dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1e-9;
    let worst = -1, wd = 0;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((thin[i].x - A.x) * dy - (thin[i].y - A.y) * dx) / L;
      if (d > wd) { wd = d; worst = i; }
    }
    if (wd > 60) { keep[worst] = 1; rdp(a, worst); rdp(worst, b); }
  };
  rdp(0, thin.length - 1);
  const verts = thin.filter((_, i) => keep[i]);
  // Classify each simplified segment.
  const segs = [];
  for (let k = 0; k + 1 < verts.length; k++) {
    const A = verts[k], B = verts[k + 1];
    const dx = B.x - A.x, dy = B.y - A.y;
    const len = Math.hypot(dx, dy);
    const brg = (Math.atan2(dx, dy) / anToRad + 360) % 360;
    const twd = windAt((A.t + B.t) / 2);
    const twa = Math.abs(anWrap(brg - twd));
    const type = twa < 62 ? "beat" : twa > 118 ? "run" : "reach";
    segs.push({ A, B, len, brg, type });
  }
  // Merge neighbours of the same kind; reaches only while they don't bend.
  const merged = [];
  for (const s of segs) {
    const m = merged[merged.length - 1];
    if (m && m.type === s.type &&
        (s.type !== "reach" || Math.abs(anWrap(s.brg - m.brg)) < 40)) {
      m.B = s.B;
      const dx = m.B.x - m.A.x, dy = m.B.y - m.A.y;
      m.brg = (Math.atan2(dx, dy) / anToRad + 360) % 360;
      m.len = Math.hypot(dx, dy);
    } else merged.push({ ...s });
  }
  // Drop slivers (< 80 m) by folding them into the previous leg.
  const legsRaw = [];
  for (const m of merged) {
    if (legsRaw.length && m.len < 80) { legsRaw[legsRaw.length - 1].B = m.B; continue; }
    legsRaw.push(m);
  }
  if (!legsRaw.length) return null;
  // Snap each turning mark to the corner of the RAW path near it: the
  // point that sticks out furthest along the incoming leg and against the
  // outgoing one. Smoothing cuts corners by tens of metres.
  const corner = (inLeg, outLeg, t) => {
    const uin = anUnit(inLeg.brg), uout = anUnit(outLeg.brg);
    let best = null, bestV = -Infinity;
    const i0 = anIdxAtTime(pts, t - 75), i1 = anIdxAtTime(pts, t + 75);
    for (let i = i0; i <= i1; i++) {
      const v = xy[i].x * uin.x + xy[i].y * uin.y - (xy[i].x * uout.x + xy[i].y * uout.y);
      if (v > bestV) { bestV = v; best = i; }
    }
    return best;
  };
  const marks = [{ x: 0, y: 0, t: gunSec }]; // start-line midpoint (origin)
  if (!origin) { marks[0] = { x: xy[0].x, y: xy[0].y, t: pts[0].t }; }
  for (let k = 0; k + 1 < legsRaw.length; k++) {
    const i = corner(legsRaw[k], legsRaw[k + 1], legsRaw[k].B.t);
    marks.push(i != null ? { x: xy[i].x, y: xy[i].y, t: pts[i].t }
                         : { x: legsRaw[k].B.x, y: legsRaw[k].B.y, t: legsRaw[k].B.t });
  }
  const lastP = xy[xy.length - 1];
  marks.push({ x: lastP.x, y: lastP.y, t: pts[pts.length - 1].t });
  const makeLeg = (A, B, type) => {
    let axis;
    const twd = anCircMean(sampleTimes(A.t, B.t).map(windAt));
    if (type === "beat") axis = anUnit(twd);
    else if (type === "run") axis = anUnit(twd + 180);
    let len = axis ? (B.x - A.x) * axis.x + (B.y - A.y) * axis.y : 0;
    if (!axis || len < 40) {
      // Reach, or a beat/run whose ends barely differ up the wind: use the chord.
      const L = Math.hypot(B.x - A.x, B.y - A.y) || 1;
      axis = { x: (B.x - A.x) / L, y: (B.y - A.y) / L };
      len = L;
    }
    return {
      type, axis, len,
      from: F.ll(A.x, A.y), to: F.ll(B.x, B.y),
      fromXY: { x: A.x, y: A.y }, toXY: { x: B.x, y: B.y },
      tFrom: A.t, tTo: B.t, A, B,
    };
  };
  let legs = [];
  for (let k = 0; k + 1 < marks.length; k++) legs.push(makeLeg(marks[k], marks[k + 1], legsRaw[k].type));
  // Snapping can leave two marks almost on top of each other: fold any
  // leg shorter than 40 m into its neighbour.
  for (let k = 0; k < legs.length && legs.length > 1;) {
    if (Math.hypot(legs[k].toXY.x - legs[k].fromXY.x, legs[k].toXY.y - legs[k].fromXY.y) >= 40) { k++; continue; }
    if (k > 0) legs[k - 1] = makeLeg(legs[k - 1].A, legs[k].B, legs[k - 1].type);
    else legs[1] = makeLeg(legs[0].A, legs[1].B, legs[1].type);
    legs.splice(k, 1);
  }
  legs = legs.map(({ A, B, ...l }) => l);
  return { id: `c${++_courseSeq}`, ref, legs, refTrackId: refTrack.id };
}
function sampleTimes(t0, t1, n = 8) {
  const out = [];
  for (let k = 0; k <= n; k++) out.push(t0 + (t1 - t0) * k / n);
  return out;
}

// When a boat rounded each turning mark of the course: its closest
// approach to that mark once it's at least 70% of the way down the leg
// (so passing near the mark early, on the wrong leg, doesn't count).
// Returns [gunSec, t1, t2, …, tFinish] — gun, each rounding reached and,
// last, the finish (closest approach to the course's end point).
const _passageCache = new Map();
function markPassages(track, course, gunSec) {
  const key = `${track.id}|${course.id}|${track.points.length}`;
  if (_passageCache.has(key)) return _passageCache.get(key);
  const F = anFrame(course.ref);
  const pts = track.points;
  const out = [gunSec];
  let i = anIdxAtTime(pts, gunSec);
  for (let k = 0; k < course.legs.length; k++) {
    const leg = course.legs[k];
    const M = leg.toXY;
    let minD = Infinity, minI = -1;
    for (; i < pts.length; i++) {
      const p = F.xy(pts[i]);
      const along = (p.x - leg.fromXY.x) * leg.axis.x + (p.y - leg.fromXY.y) * leg.axis.y;
      if (along < leg.len * 0.7) { if (minI >= 0 && minD < 300) break; continue; }
      const d = Math.hypot(p.x - M.x, p.y - M.y);
      if (d < minD) { minD = d; minI = i; }
      if (minD < 300 && d > minD + 150) break;
    }
    if (minI < 0 || minD > 300) break;
    out.push(pts[minI].t);
    i = minI + 1;
  }
  _passageCache.set(key, out);
  return out;
}

// Monotonic progress round the course (metres), one value per track
// point: completed legs + the furthest the boat has got along the
// current leg's axis (capped at the leg length). Before the gun: raw
// position along the first leg's axis.
const _courseProgCache = new Map();
function courseProgressOnCourse(track, course, gunSec) {
  const key = `${track.id}|${course.id}|${track.points.length}`;
  if (_courseProgCache.has(key)) return _courseProgCache.get(key);
  const pass = markPassages(track, course, gunSec);
  const F = anFrame(course.ref);
  const pts = track.points;
  const out = new Float64Array(pts.length);
  const cumStart = [0];
  for (const l of course.legs) cumStart.push(cumStart[cumStart.length - 1] + l.len);
  let leg = 0, runMax = -Infinity, prev = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const t = pts[i].t;
    const p = F.xy(pts[i]);
    if (t < gunSec) {
      const l0 = course.legs[0];
      out[i] = (p.x - l0.fromXY.x) * l0.axis.x + (p.y - l0.fromXY.y) * l0.axis.y;
      continue;
    }
    while (leg + 1 < pass.length && t >= pass[leg + 1]) { leg++; runMax = -Infinity; }
    if (leg >= course.legs.length) { out[i] = prev = Math.max(prev, cumStart[course.legs.length]); continue; }
    const L = course.legs[leg];
    const along = (p.x - L.fromXY.x) * L.axis.x + (p.y - L.fromXY.y) * L.axis.y;
    runMax = Math.max(runMax, along);
    let v = cumStart[leg] + Math.min(runMax, L.len);
    if (v < prev) v = prev;
    out[i] = v; prev = v;
  }
  _courseProgCache.set(key, out);
  return out;
}
// Which course leg a boat is on at time t (index into course.legs).
function legIndexAt(track, course, gunSec, t) {
  const pass = markPassages(track, course, gunSec);
  let k = 0;
  while (k + 1 < pass.length && t >= pass[k + 1]) k++;
  return Math.min(k, course.legs.length - 1);
}

// ---------- 5. Manoeuvre loss ----------
// Distance (m) and time (s) a tack or gybe cost, against carrying on at
// the speed made good before it: over the 30 s from 10 s before to 20 s
// after, how much less ground was gained along the wind than the boat's
// entry VMG would have made. Negative = gained (e.g. tacked onto a lift).
function maneuverLoss(track, t, twd) {
  if (twd == null) return null;
  const pts = track.points;
  const at = (tt) => {
    const i = anIdxAtTime(pts, tt);
    return pts[i] && Math.abs(pts[i].t - tt) <= 3 ? pts[i] : null;
  };
  const a = at(t - 30), b = at(t - 10), c = at(t + 20);
  if (!a || !b || !c) return null;
  const twa = Math.abs(anWrap((b.cog ?? 0) - twd));
  const axis = anUnit(twa < 90 ? twd : twd + 180);
  const F = anFrame(b);
  const proj = (p) => { const q = F.xy(p); return q.x * axis.x + q.y * axis.y; };
  const vmg = (proj(b) - proj(a)) / (b.t - a.t);
  if (!(vmg > 0.5)) return null; // wasn't making way along the wind
  const made = proj(c) - proj(b);
  const lossM = vmg * (c.t - b.t) - made;
  return { lossM, lossSec: lossM / vmg, vmgEntry: vmg };
}

// ---------- 6. Per-leg loss breakdown (me vs rival) ----------
// For each course leg both boats completed: time gained (+) or lost (−),
// split into
//   speed      — steady-state speed along the leg axis (manoeuvres cut out)
//   manoeuvres — difference in tack/gybe losses
//   tactics    — the rest: shifts played, side of course, distance sailed
// mansMe / mansRival: [{ t, lossSec }].
function legBreakdown(me, rival, course, gunSec, mansMe, mansRival) {
  const pA = markPassages(me, course, gunSec);
  const pB = markPassages(rival, course, gunSec);
  const F = anFrame(course.ref);
  const steadySpeed = (track, mans, leg, t0, t1) => {
    const pts = track.points;
    let gained = 0, time = 0;
    const blocked = (t) => mans.some((m) => t >= m.t - 10 && t <= m.t + 20);
    for (let i = anIdxAtTime(pts, t0) + 1; i < pts.length && pts[i].t <= t1; i++) {
      const p = pts[i - 1], q = pts[i];
      if (q.t - p.t > 3 || blocked(p.t) || blocked(q.t)) continue;
      const a = F.xy(p), b = F.xy(q);
      gained += (b.x - a.x) * leg.axis.x + (b.y - a.y) * leg.axis.y;
      time += q.t - p.t;
    }
    return time > 20 && gained > 0 ? gained / time : null;
  };
  const rows = [];
  for (let k = 0; k < course.legs.length; k++) {
    if (pA[k + 1] == null || pB[k + 1] == null) break;
    const leg = course.legs[k];
    const dtA = pA[k + 1] - pA[k], dtB = pB[k + 1] - pB[k];
    const gain = dtB - dtA;
    const inLeg = (m, a, b) => m.t >= a && m.t < b;
    const lossA = mansMe.filter((m) => inLeg(m, pA[k], pA[k + 1])).reduce((s, m) => s + (m.lossSec ?? 0), 0);
    const lossB = mansRival.filter((m) => inLeg(m, pB[k], pB[k + 1])).reduce((s, m) => s + (m.lossSec ?? 0), 0);
    const manGain = lossB - lossA;
    const vA = steadySpeed(me, mansMe, leg, pA[k], pA[k + 1]);
    const vB = steadySpeed(rival, mansRival, leg, pB[k], pB[k + 1]);
    const speedGain = vA && vB ? leg.len / vB - leg.len / vA : 0;
    rows.push({
      leg: k + 1, type: leg.type, len: leg.len,
      dtMe: dtA, dtRival: dtB, gain,
      speedGain, manGain, tacticsGain: gain - speedGain - manGain,
      nManMe: mansMe.filter((m) => inLeg(m, pA[k], pA[k + 1])).length,
      nManRival: mansRival.filter((m) => inLeg(m, pB[k], pB[k + 1])).length,
    });
  }
  return rows;
}

// ---------- 7. Which side paid ----------
// For each beat and run: every boat's leg time, and its average offset
// from the mark-to-mark line (left/right as seen looking up the leg's
// axis — for a run, looking downwind). Boats are compared with the
// fleet's median leg time. Needs ≥ 3 boats on the leg.
function sidePaid(trackList, course, gunSec) {
  const F = anFrame(course.ref);
  const out = [];
  course.legs.forEach((leg, k) => {
    if (leg.type === "reach") return;
    const rows = [];
    for (const tr of trackList) {
      const p = markPassages(tr, course, gunSec);
      if (p[k + 1] == null) continue;
      const perp = { x: leg.axis.y, y: -leg.axis.x }; // right of the axis
      let s = 0, n = 0;
      for (let i = anIdxAtTime(tr.points, p[k]); i < tr.points.length && tr.points[i].t <= p[k + 1]; i += 5) {
        const q = F.xy(tr.points[i]);
        s += (q.x - leg.fromXY.x) * perp.x + (q.y - leg.fromXY.y) * perp.y; n++;
      }
      if (!n) continue;
      rows.push({ boat: tr.meta?.boat || tr.name, legTime: p[k + 1] - p[k], offsetM: s / n });
    }
    if (rows.length < 3) return;
    const times = rows.map((r) => r.legTime).sort((a, b) => a - b);
    const med = times[times.length >> 1];
    for (const r of rows) r.gainSec = med - r.legTime;
    const side = (sgn) => {
      const g = rows.filter((r) => Math.sign(r.offsetM) === sgn);
      return { n: g.length, avgGain: g.length ? g.reduce((a, r) => a + r.gainSec, 0) / g.length : null,
               boats: g.map((r) => r.boat) };
    };
    out.push({ leg: k + 1, type: leg.type, left: side(-1), right: side(1), rows });
  });
  return out;
}

// ---------- 8. Start-line geometry ----------
// Line bias against the wind at the gun: metres the RC end lies upwind of
// the pin (positive = RC end favoured) and the same as an angle. Plus
// where along the line (0 = pin, 1 = RC) a crossing point lies.
function startLineBias(rc, pin, twd) {
  if (!rc || !pin || twd == null) return null;
  const F = anFrame(pin);
  const r = F.xy(rc);
  const up = anUnit(twd);
  const upM = r.x * up.x + r.y * up.y;
  const len = Math.hypot(r.x, r.y) || 1;
  return { favouredEnd: upM >= 0 ? "RC" : "pin", aheadM: Math.abs(upM),
           biasDeg: Math.asin(Math.min(1, Math.abs(upM) / len)) / anToRad, lineLenM: len };
}
function positionOnLine(p, rc, pin) {
  const F = anFrame(pin);
  const r = F.xy(rc), q = F.xy(p);
  const L2 = r.x * r.x + r.y * r.y || 1;
  return (q.x * r.x + q.y * r.y) / L2;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    cleanTrack, fleetWindSeries, twdAt, fleetTwsSeries, seriesValueAt, polarTargets,
    buildRaceCourse, markPassages, courseProgressOnCourse, legIndexAt,
    maneuverLoss, legBreakdown, sidePaid, startLineBias, positionOnLine,
  };
}
