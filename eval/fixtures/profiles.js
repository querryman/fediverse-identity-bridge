// eval/fixtures/profiles.js — option sets for before/after comparisons.
//   before        phase 4 behaviour: no caches, no limits, gossip floods every peer
//   after         defaults (caching, rate limits, concurrency cap, gossip fanout 2)
//   after-nolimit defaults minus rate limits and the check budget (one benchmark client would hit them)
const PROFILES = {
  before: { cache: false, rateLimit: false, gossipFanout: Infinity, maxVerifications: { max: 1e9, queue: 0 }, verificationRate: false, moveRateLimit: false },
  after: {},
  'after-nolimit': { rateLimit: false, moveRateLimit: false, verificationRate: false }
};
module.exports = name => {
  const p = PROFILES[name || 'after'];
  if (!p) throw new Error(`unknown profile ${name}`);
  return p;
};
