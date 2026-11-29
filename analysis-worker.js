// Background worker for the gap chart: comparing one boat against every
// other boat in the race, every 5 s, is the heaviest calculation in the
// app, so it runs here to keep playback smooth. Same code as the page
// (analysis.js + race-metrics.js).
importScripts("analysis.js", "race-metrics.js");

let dayKey = null;
self.onmessage = (e) => {
  const { id, day, me, rivals, mode, ctx, boatNames } = e.data;
  // Track ids restart at 0 every day, so per-track caches can't survive a
  // day change.
  if (day !== dayKey) {
    dayKey = day;
    _passageCache.clear();
    _courseProgCache.clear();
    _windProgressCache.clear();
    _courseProgressCache.clear();
  }
  globalThis.BOAT_NAMES = boatNames || {};
  try {
    self.postMessage({ id, series: gapSeries(me, rivals, mode, ctx) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
