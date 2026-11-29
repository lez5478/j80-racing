// Sidebar analysis panels for the selected boat:
//   • Gap chart, against one boat, the fleet leader or the fleet median
//     (computed in a background worker when the browser allows it)
//   • Where time went: per-leg split of time gained/lost against a rival
//     into speed, manoeuvres and tactics
//   • Which side paid: per beat/run, left vs right of the course
// Loaded before app.js; uses app.js globals (tracks, rivalsForMatch,
// raceCourseByName, …) only when called.

const gapRivalChoice = { value: null }; // "leader" | "median" | boat name
const $id = (id) => document.getElementById(id);

function hideAnalysisPanels() {
  for (const id of ["gapChart", "lossBreakdown", "sidePaid"]) {
    const el = $id(id);
    if (el) el.hidden = true;
  }
}

function fmtGain(sec) {
  if (sec == null || !isFinite(sec)) return "—";
  const a = Math.abs(sec);
  const s = a >= 60 ? `${Math.floor(a / 60)}:${String(Math.round(a % 60)).padStart(2, "0")}` : `${a.toFixed(0)}s`;
  return sec >= 0.5 ? `+${s}` : sec <= -0.5 ? `−${s}` : "0s";
}
const gainClass = (sec) => (sec == null ? "" : sec >= 0.5 ? "gain" : sec <= -0.5 ? "loss" : "");

// Wind, origin and course for one race, shared by every panel.
function raceContext(track) {
  const raceName = track.meta?.race?.name;
  const windDeg = raceName ? raceWindByName.get(raceName) : null;
  const sm = raceName ? startLineForRace(raceName) : null;
  const origin = (sm?.rc && sm?.pin)
    ? { lat: (sm.rc.lat + sm.pin.lat) / 2, lon: (sm.rc.lon + sm.pin.lon) / 2 }
    : track.points[0];
  return { raceName, windDeg, origin, course: raceName ? raceCourseByName.get(raceName) : null,
           gun: gunSecOf(track) };
}

// Tacks and gybes after the gun with their distance/time cost. Same
// method for every boat, so two boats compare fairly. Cached per track.
const _mansCache = new WeakMap();
function maneuversWithLoss(track) {
  const raceName = track.meta?.race?.name;
  const key = `${raceName}|${windSource}`;
  const hit = _mansCache.get(track);
  if (hit?.key === key) return hit.list;
  const gun = gunSecOf(track);
  const avg = raceName ? raceWindByName.get(raceName) : null;
  const windAt = (t) => (raceName ? raceWindNow(raceName, t) : null) ?? avg;
  const { tacks, gybes } = detectTacksGybes(track.points, avg == null ? null : windAt);
  const list = [
    ...tacks.map((m) => ({ ...m, type: "Tack" })),
    ...gybes.map((m) => ({ ...m, type: "Gybe" })),
  ].filter((m) => m.t >= gun - 1).sort((a, b) => a.t - b.t);
  for (const m of list) {
    const l = maneuverLoss(track, m.t, windAt(m.t));
    m.lossM = l?.lossM ?? null;
    m.lossSec = l?.lossSec ?? null;
  }
  _mansCache.set(track, { key, list });
  return list;
}

// ---------- Gap chart ----------
let _gapWorker = null; // null = not tried yet, false = unavailable
let _gapJob = 0;
function gapWorker() {
  if (_gapWorker === null) {
    try {
      _gapWorker = new Worker("analysis-worker.js");
      _gapWorker.addEventListener("error", () => { _gapWorker = false; });
    } catch { _gapWorker = false; }
  }
  return _gapWorker;
}
const slimTrack = (t) => ({
  id: t.id, name: t.name, points: t.points, tStart: t.tStart, tEnd: t.tEnd,
  meta: { boat: t.meta?.boat, race: t.meta?.race },
});
function computeGapSeries(me, rivals, mode, ctx) {
  const plain = { windDeg: ctx.windDeg, origin: ctx.origin, course: ctx.course };
  const w = gapWorker();
  if (!w) return Promise.resolve(gapSeries(me, rivals, mode, plain));
  const id = ++_gapJob;
  return new Promise((resolve) => {
    const onMsg = (e) => {
      if (e.data?.id !== id) return;
      w.removeEventListener("message", onMsg);
      resolve(e.data.series || gapSeries(me, rivals, mode, plain));
    };
    w.addEventListener("message", onMsg);
    w.postMessage({
      id, day: activeDayKey, mode, ctx: plain, boatNames: window.BOAT_NAMES || {},
      me: slimTrack(me), rivals: rivals.map(slimTrack),
    });
  });
}

// Best-placed rival in the official results (or the one furthest round
// the course at the end) — who "the leader" is for the loss breakdown.
function bestRival(rivals) {
  const names = window.BOAT_NAMES || {};
  const fins = rivals[0]?.meta?.race?.finishers || [];
  const placed = fins.slice().sort((a, b) => (Number(a.place) || 99) - (Number(b.place) || 99));
  for (const f of placed) {
    const r = rivals.find((t) => t.meta?.boat === names[f.sail]);
    if (r) return r;
  }
  return rivals.slice().sort((a, b) => b.tEnd - a.tEnd)[0];
}

let _gapRenderToken = 0;
function renderGapChart(myTrack) {
  const el = $id("gapChart");
  const rivals = rivalsForMatch(myTrack);
  renderSidePaid(myTrack);
  const ctx = raceContext(myTrack);
  if (!rivals.length || ctx.windDeg == null) {
    el.hidden = true; $id("lossBreakdown").hidden = true; return;
  }
  // Rival picker: fleet leader / fleet median (2+ rivals) and each boat.
  const sel = $id("gapRival");
  const opts = [];
  if (rivals.length >= 2) {
    opts.push(["leader", "fleet leader"], ["median", "fleet median"]);
  }
  for (const r of rivals) opts.push([`boat:${r.meta?.boat || r.name}`, r.meta?.boat || r.name]);
  const valid = opts.map((o) => o[0]);
  if (!valid.includes(gapRivalChoice.value)) gapRivalChoice.value = valid[0];
  sel.innerHTML = opts.map(([v, label]) =>
    `<option value="${v}"${v === gapRivalChoice.value ? " selected" : ""}>${label}</option>`).join("");
  sel.onchange = () => { gapRivalChoice.value = sel.value; renderGapChart(myTrack); };

  const choice = gapRivalChoice.value;
  const mode = choice.startsWith("boat:") ? "boat" : choice;
  const chosen = mode === "boat"
    ? rivals.filter((r) => `boat:${r.meta?.boat || r.name}` === choice)
    : rivals;
  const breakdownRival = mode === "boat" ? chosen[0] : mode === "leader" ? bestRival(rivals) : null;
  renderLossBreakdown(myTrack, breakdownRival, ctx);

  const svg = $id("gapSvg"), info = el.querySelector(".gc-info");
  el.hidden = false;
  info.textContent = "Working out the gap…";
  const token = ++_gapRenderToken;
  computeGapSeries(myTrack, chosen, mode, ctx).then((series) => {
    if (token !== _gapRenderToken) return; // a newer selection replaced it
    if (series.length < 5) { el.hidden = true; return; }
    const t0 = series[0].t, t1 = series[series.length - 1].t;
    const maxAbs = Math.max(10, ...series.map((s) => Math.abs(s.gap)));
    const W = 300, H = 80, midY = H / 2;
    const xOf = (t) => ((t - t0) / (t1 - t0)) * W;
    const yOf = (g) => midY - (g / maxAbs) * (H / 2 - 5);
    const path = series.map((s, i) =>
      `${i === 0 ? "M" : "L"}${xOf(s.t).toFixed(1)},${yOf(s.gap).toFixed(1)}`).join("");
    // Mark roundings of the selected boat as faint vertical ticks.
    let ticks = "";
    if (ctx.course) {
      const pass = markPassages(myTrack, ctx.course, ctx.gun).slice(1);
      ticks = pass.filter((t) => t > t0 && t < t1).map((t) =>
        `<line x1="${xOf(t).toFixed(1)}" y1="0" x2="${xOf(t).toFixed(1)}" y2="${H}" stroke="#334155" stroke-width="0.6"/>`).join("");
    }
    svg.innerHTML = `
      ${ticks}
      <line x1="0" y1="${midY}" x2="${W}" y2="${midY}" stroke="#475569" stroke-dasharray="2 3" stroke-width="0.5"/>
      <path d="${path}" stroke="#6ea8ff" stroke-width="1.4" fill="none"/>
      <text x="2" y="10" fill="#6fd06b" font-size="9">+${maxAbs.toFixed(0)}s ahead</text>
      <text x="2" y="${H - 2}" fill="#f87171" font-size="9">−${maxAbs.toFixed(0)}s behind</text>`;
    const me = myTrack.meta?.boat || "Me";
    const final = series[series.length - 1].gap;
    const who = mode === "boat" ? (chosen[0].meta?.boat || "them")
      : mode === "leader" ? "the leader" : "the fleet median";
    const abs = fmtGain(Math.abs(final)).replace(/^\+/, "");
    const what = Math.abs(final) < 0.5 ? `${me} ended level with ${who}`
      : mode === "leader" && final > 0 ? `${me} led by ${abs} at the end`
      : `${me} ended ${abs} ${final > 0 ? "ahead of" : "behind"} ${who}`;
    info.textContent = `${what}${ctx.course ? " · ticks = mark roundings" : ""}`;
  });
}

// ---------- Where time went ----------
function renderLossBreakdown(myTrack, rival, ctx) {
  const el = $id("lossBreakdown");
  if (!rival || !ctx.course) { el.hidden = true; return; }
  const rows = legBreakdown(myTrack, rival, ctx.course, ctx.gun,
    maneuversWithLoss(myTrack), maneuversWithLoss(rival));
  if (!rows.length) { el.hidden = true; return; }
  el.hidden = false;
  el.querySelector(".lb-vs").textContent = `vs ${rival.meta?.boat || rival.name}`;
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const cell = (v) => `<td class="${gainClass(v)}">${fmtGain(v)}</td>`;
  el.querySelector("tbody").innerHTML = rows.map((r) => `
    <tr><td>${r.leg}</td><td class="leg-${r.type}">${r.type}</td>
      ${cell(r.gain)}${cell(r.speedGain)}${cell(r.manGain)}${cell(r.tacticsGain)}</tr>`).join("") + `
    <tr class="lb-total"><td colspan="2">Total</td>
      ${cell(sum("gain"))}${cell(sum("speedGain"))}${cell(sum("manGain"))}${cell(sum("tacticsGain"))}</tr>`;
  el.querySelector(".lb-info").textContent =
    "+ = you gained. Speed = steady speed along the leg (manoeuvres cut out); " +
    "Man. = tack and gybe losses; Tactics = the rest: shifts, side of the course, distance sailed.";
}

// ---------- Which side paid ----------
function renderSidePaid(myTrack) {
  const el = $id("sidePaid");
  const ctx = raceContext(myTrack);
  const raceTracks = tracks.filter((t) => !t.removed && t.meta?.race?.name === ctx.raceName);
  if (!ctx.course || raceTracks.length < 3) { el.hidden = true; return; }
  const legs = sidePaid(raceTracks, ctx.course, ctx.gun);
  if (!legs.length) { el.hidden = true; return; }
  el.hidden = false;
  const me = myTrack.meta?.boat || myTrack.name;
  const side = (s, better) => s.n
    ? `<span class="${better ? "gain" : ""}">${fmtGain(s.avgGain)}</span> <span class="sp-n">(${s.n})</span>${s.boats.includes(me) ? " ◀ you" : ""}`
    : "—";
  el.querySelector("tbody").innerHTML = legs.map((l) => {
    const leftBetter = l.left.n && l.right.n && l.left.avgGain > l.right.avgGain;
    const rightBetter = l.left.n && l.right.n && l.right.avgGain > l.left.avgGain;
    return `<tr><td>${l.leg}</td><td class="leg-${l.type}">${l.type}</td>
      <td>${side(l.left, leftBetter)}</td><td>${side(l.right, rightBetter)}</td></tr>`;
  }).join("");
  el.querySelector(".sp-info").textContent =
    "Average time gained against the fleet's median leg time, by side of the mark-to-mark line " +
    "(looking up the beat / down the run). (n) = boats.";
}
