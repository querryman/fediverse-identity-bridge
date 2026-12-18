// sidecar/guard.js — small tools that keep the bridge from being overloaded:
// token-bucket rate limits, a cap on concurrent work, and TTL caches.
// In memory and per process. Nothing here affects what is valid, only how often work is done.

/** Token bucket per key: `burst` requests at once, refilled at `perSecond`. */
class RateLimiter {
  constructor({ perSecond = 2, burst = 20, maxKeys = 10000 } = {}) {
    this.rate = perSecond; this.burst = burst; this.maxKeys = maxKeys;
    this.buckets = new Map();
  }
  /** Returns 0 if allowed, otherwise the seconds to wait. */
  take(key, now = Date.now()) {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this._sweep(now);
      b = { tokens: this.burst, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.rate);
    b.at = now;
    if (b.tokens >= 1) { b.tokens -= 1; return 0; }
    return Math.ceil((1 - b.tokens) / this.rate);
  }
  _sweep(now) {
    for (const [k, b] of this.buckets) if (b.tokens + ((now - b.at) / 1000) * this.rate >= this.burst) this.buckets.delete(k);
    if (this.buckets.size >= this.maxKeys) this.buckets.clear();
  }
}

/** At most `max` tasks run at once; up to `queue` more wait; the rest are refused. */
class Limiter {
  constructor({ max = 8, queue = 64 } = {}) { this.max = max; this.queueMax = queue; this.running = 0; this.waiting = []; }
  /** Resolves with fn's result, or rejects with err.code === 'busy' when full. */
  run(fn) {
    if (this.running < this.max) return this._go(fn);
    if (this.waiting.length >= this.queueMax) { const e = new Error('busy'); e.code = 'busy'; return Promise.reject(e); }
    return new Promise((resolve, reject) => this.waiting.push(() => this._go(fn).then(resolve, reject)));
  }
  async _go(fn) {
    this.running++;
    try { return await fn(); } finally {
      this.running--;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
}

/** Map with per-entry expiry and a size bound (oldest dropped first). */
class TtlCache {
  constructor({ max = 10000 } = {}) { this.max = max; this.map = new Map(); }
  get(key, now = Date.now()) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp <= now) { this.map.delete(key); return undefined; }
    return e.value;
  }
  set(key, value, ttlMs, now = Date.now()) {
    if (ttlMs <= 0) return;
    this.map.delete(key);
    this.map.set(key, { value, exp: now + ttlMs });
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  delete(key) { this.map.delete(key); }
  deleteWhere(pred) { for (const k of this.map.keys()) if (pred(k)) this.map.delete(k); }
}

/** Concurrent calls with the same key share one in-flight promise. */
function singleFlight() {
  const inflight = new Map();
  return (key, fn) => {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
}

module.exports = { RateLimiter, Limiter, TtlCache, singleFlight };
