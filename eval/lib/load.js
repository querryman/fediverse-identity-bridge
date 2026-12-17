// eval/lib/load.js — closed-loop HTTP load generator.
// `concurrency` workers each send a request, wait for the reply, repeat,
// for `durationMs` (after `warmupMs` that is not recorded).
const { summarize } = require('./stats');

async function closedLoop({ makeRequest, concurrency, durationMs = 5000, warmupMs = 1000, check, expectStatus }) {
  const lat = [];
  let errors = 0, ok = 0, recording = false, stopAt = Infinity;
  const tStart = Date.now();
  setTimeout(() => { recording = true; stopAt = Date.now() + durationMs; }, warmupMs);
  const hardStop = tStart + warmupMs + durationMs;
  let recStart = null, recEnd = null;

  async function worker() {
    while (Date.now() < Math.max(hardStop, stopAt)) {
      const rec = recording && Date.now() < stopAt;
      if (rec && recStart === null) recStart = Date.now();
      const t = process.hrtime.bigint();
      let good = false;
      try {
        const { url, init } = makeRequest();
        const res = await fetch(url, init);
        const body = await res.text();
        good = (expectStatus ? res.status === expectStatus : res.ok) && (!check || check(res, body));
      } catch { good = false; }
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      if (rec) { lat.push(ms); if (good) ok++; else errors++; recEnd = Date.now(); }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const secs = ((recEnd || Date.now()) - (recStart || tStart)) / 1000;
  return { concurrency, requests: lat.length, ok, errors, errorRate: lat.length ? errors / lat.length : 0, throughput: ok / secs, latencyMs: summarize(lat) };
}

module.exports = { closedLoop };
