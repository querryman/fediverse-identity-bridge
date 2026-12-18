/**
 * tests/sidecar/guard.test.js — load protection: rate limits, concurrency
 * cap, verdict caching (without ever serving a stale "yes"), gossip fanout.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { RateLimiter, Limiter, TtlCache } = require('../../sidecar/guard');
const { createSidecar } = require('../../sidecar/router');
const { createAmbProxy } = require('../../proxy/amb-proxy');
const { Identity } = require('../../lib/protocol');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'amb-guard-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function startServer(opts = {}) {
  const peers = [];
  const actors = new Map();
  const sidecar = createSidecar({ dataDir: tmpDir(), peers, allowInsecure: true, timeoutMs: 1000, ...opts });
  const app = express();
  app.use('/amb', sidecar.router);
  app.get('/users/:u', (req, res) => {
    const doc = actors.get(req.params.u);
    if (!doc) return res.status(404).end();
    res.type('application/activity+json').send(JSON.stringify(doc));
  });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, peers, sidecar,
    actorUrl: u => `${origin}/users/${u}`,
    publish(u, st) { actors.set(u, { '@context': 'https://www.w3.org/ns/activitystreams', id: `${origin}/users/${u}`, type: 'Person', attachment: st }); },
    stop: () => new Promise(r => server.close(() => r())),
    async post(p, body) {
      const res = await fetch(origin + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    }
  };
}

describe('Guard primitives', () => {
  it('rate limiter allows a burst, then refuses until tokens refill', () => {
    const rl = new RateLimiter({ perSecond: 2, burst: 3 });
    const t = 1000000;
    assert.deepStrictEqual([0, 1, 2].map(() => rl.take('k', t)), [0, 0, 0]);
    assert.ok(rl.take('k', t) > 0, 'fourth refused');
    assert.strictEqual(rl.take('other', t), 0, 'keys are independent');
    assert.strictEqual(rl.take('k', t + 600), 0, 'refilled after 0.5 s');
  });

  it('limiter caps concurrency and refuses beyond the queue', async () => {
    const lim = new Limiter({ max: 2, queue: 1 });
    let running = 0, peak = 0;
    const job = () => lim.run(async () => { running++; peak = Math.max(peak, running); await sleep(30); running--; return 'ok'; });
    const results = await Promise.allSettled([job(), job(), job(), job()]);
    assert.strictEqual(peak, 2);
    assert.strictEqual(results.filter(r => r.status === 'fulfilled').length, 3);
    assert.strictEqual(results.filter(r => r.status === 'rejected' && r.reason.code === 'busy').length, 1);
  });

  it('ttl cache expires entries', () => {
    const c = new TtlCache();
    c.set('a', 1, 100, 0);
    assert.strictEqual(c.get('a', 50), 1);
    assert.strictEqual(c.get('a', 150), undefined);
  });
});

describe('Sidecar load protection', function () {
  this.timeout(15000);
  let A, B, F;
  afterEach(async () => { for (const s of [A, B, F]) if (s) await s.stop(); });

  async function setup(opts) {
    A = await startServer(opts); B = await startServer(opts); F = await startServer(opts);
    for (const s of [A, B, F]) s.peers.push(...[A, B, F].filter(o => o !== s).map(o => o.origin));
    const { identity } = Identity.create({ actor: A.actorUrl('alice') });
    A.publish('alice', [identity.identityStatement(A.actorUrl('alice'))]);
    await A.post(`/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
    await F.post('/amb/actors/observe', { id: A.actorUrl('alice') });
    return identity;
  }

  it('answers repeated forged checks from cache, then accepts the real move as soon as it exists', async () => {
    const alice = await setup();
    B.publish('mallory', []);
    const forged = { did: alice.did, from: A.actorUrl('alice'), to: B.actorUrl('mallory') };
    for (let i = 0; i < 20; i++) assert.strictEqual((await F.post('/amb/verify-move', forged)).body.valid, false);
    assert.strictEqual(F.sidecar.counters.verifications, 1, 'one real check for 20 identical forged requests');

    // Asked about alice@B before she moved: refused, and that refusal is cached.
    const real = { did: alice.did, from: A.actorUrl('alice'), to: B.actorUrl('alice') };
    B.publish('alice', []);
    assert.strictEqual((await F.post('/amb/verify-move', real)).body.valid, false);
    // Now she moves; the move op lives on B. The cached refusal must not stick.
    alice.move(B.actorUrl('alice'));
    B.publish('alice', [alice.identityStatement(B.actorUrl('alice'))]);
    await B.sidecar.addOps(alice.did, alice.ops); // stored on B only, not pushed
    await sleep(1100);
    const r = await F.post('/amb/verify-move', real);
    assert.strictEqual(r.body.valid, true, JSON.stringify(r.body));
  });

  it('refuses POSTs over the per-client rate limit with 429 and Retry-After', async () => {
    const alice = await setup({ rateLimit: { perSecond: 1, burst: 3 } });
    const q = { did: alice.did, from: A.actorUrl('alice'), to: A.actorUrl('nobody') };
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await F.post('/amb/verify-move', q)).status);
    assert.ok(statuses.includes(429), statuses.join(','));
  });

  it('answers 503 when too many checks are already running', async () => {
    const alice = await setup({ maxVerifications: { max: 1, queue: 0 }, rateLimit: false });
    const reqs = Array.from({ length: 6 }, (_, i) => F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: `${B.origin}/users/x${i}` }));
    const statuses = (await Promise.all(reqs)).map(r => r.status);
    assert.ok(statuses.includes(503), statuses.join(','));
    assert.ok(statuses.includes(200), statuses.join(','));
  });
});

describe('Gossip fanout', function () {
  this.timeout(15000);
  let nodes = [];
  afterEach(async () => { for (const n of nodes) await n.stop(); nodes = []; });

  it('relays to a few peers instead of flooding every peer', async () => {
    nodes = await Promise.all(Array.from({ length: 8 }, () => startServer({ gossipFanout: 1 })));
    for (const n of nodes) n.peers.push(...nodes.filter(o => o !== n).map(o => o.origin));
    const { identity } = Identity.create({ actor: nodes[0].actorUrl('alice') });
    nodes[0].publish('alice', [identity.identityStatement(nodes[0].actorUrl('alice'))]);
    await nodes[0].post(`/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
    await sleep(300);
    const pushes = nodes.reduce((a, n) => a + n.sidecar.counters.pushes, 0);
    assert.ok(pushes <= 7 + 7 * 1, `pushes ${pushes} (full flooding would be ${8 * 7})`);
    const holders = nodes.filter(n => n.sidecar.store.getOps(identity.did).length === 1).length;
    assert.strictEqual(holders, 8, 'origin pushed to all its peers');
  });
});

describe('Proxy: Move rate limit per sending server', function () {
  this.timeout(15000);
  it('answers 429 once a sender exceeds its Move budget', async () => {
    const upstream = http.createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(202).end()); });
    await new Promise(r => upstream.listen(0, '127.0.0.1', r));
    const front = http.createServer();
    await new Promise(r => front.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${front.address().port}`;
    const { handler } = createAmbProxy({ upstream: `http://127.0.0.1:${upstream.address().port}`, publicOrigin: origin, dataDir: tmpDir(), allowInsecure: true, timeoutMs: 300, moveRateLimit: { perSecond: 0.1, burst: 2 } });
    front.on('request', handler);
    const send = keyHost => fetch(`${origin}/users/fran/inbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/activity+json', Signature: `keyId="https://${keyHost}/actor#main-key",signature="x"` },
      body: JSON.stringify({ type: 'Move', actor: 'http://127.0.0.1:9/u/e', object: 'http://127.0.0.1:9/u/e', target: 'http://127.0.0.1:9/u/f' })
    }).then(r => r.status);
    const a = [await send('evil.example'), await send('evil.example'), await send('evil.example')];
    assert.deepStrictEqual(a.slice(0, 2), [202, 202]);
    assert.strictEqual(a[2], 429);
    assert.strictEqual(await send('other.example'), 202, 'other senders unaffected');
    await new Promise(r => front.close(r)); await new Promise(r => upstream.close(r));
  });
});
