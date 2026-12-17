// eval/lib/stats.js — summary statistics used by every benchmark.

function quantile(sorted, q) {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Percentile bootstrap 95% CI of the median (deterministic seed).
function bootstrapMedianCI(xs, iters = 1000) {
  if (xs.length < 2) return [xs[0], xs[0]];
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const meds = [];
  const buf = new Array(xs.length);
  for (let i = 0; i < iters; i++) {
    for (let j = 0; j < xs.length; j++) buf[j] = xs[Math.floor(rnd() * xs.length)];
    meds.push(quantile(buf.slice().sort((a, b) => a - b), 0.5));
  }
  meds.sort((a, b) => a - b);
  return [quantile(meds, 0.025), quantile(meds, 0.975)];
}

function summarize(xs, { ci = true } = {}) {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const out = {
    n, mean, sd,
    min: s[0], p50: quantile(s, 0.5), p90: quantile(s, 0.9), p95: quantile(s, 0.95), p99: quantile(s, 0.99), max: s[n - 1]
  };
  if (ci) out.p50_ci95 = bootstrapMedianCI(s.length > 5000 ? s.filter((_, i) => i % Math.ceil(s.length / 5000) === 0) : s);
  return out;
}

const r = (x, d = 3) => (typeof x === 'number' && isFinite(x) ? Number(x.toFixed(d)) : x);
function round(obj, d = 3) {
  if (Array.isArray(obj)) return obj.map(v => round(v, d));
  if (obj && typeof obj === 'object') return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, round(v, d)]));
  return r(obj, d);
}

// Time a synchronous function: warm up, then `reps` timed calls (ms each).
function timeSync(fn, { warmup = 50, reps = 500 } = {}) {
  for (let i = 0; i < warmup; i++) fn(i);
  const xs = new Array(reps);
  for (let i = 0; i < reps; i++) {
    const t = process.hrtime.bigint();
    fn(i);
    xs[i] = Number(process.hrtime.bigint() - t) / 1e6;
  }
  return summarize(xs);
}

module.exports = { quantile, summarize, round, timeSync, bootstrapMedianCI };
