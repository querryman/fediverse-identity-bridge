/**
 * tests/sidecar/federation.test.js
 *
 * Several independent "ActivityPub servers", each with the sidecar mounted
 * at /amb, talking over real HTTP on localhost. Covers the scenarios the
 * thesis claimed but never tested end to end.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createSidecar } = require('../../sidecar/router');
const { Store } = require('../../sidecar/store');
const { Identity } = require('../../lib/protocol');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amb-test-'));
}

// A minimal ActivityPub server: serves actor documents, mounts the sidecar.
async function startServer(name) {
  const peers = [];
  const actors = new Map();
  const dataDir = tmpDir();
  const sidecar = createSidecar({ dataDir, peers, allowInsecure: true, timeoutMs: 1000 });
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
    name, origin, peers, actors, sidecar, dataDir, server,
    actorUrl: u => `${origin}/users/${u}`,
    publish(u, statements) {
      actors.set(u, { '@context': 'https://www.w3.org/ns/activitystreams', id: `${origin}/users/${u}`, type: 'Person', attachment: statements });
    },
    stop: () => new Promise(r => server.close(() => r())),
    async post(p, body) {
      const res = await fetch(origin + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return res.json();
    }
  };
}

describe('Sidecar federation (protocol v2)', function () {
  this.timeout(15000);
  let A, B, F, X;

  beforeEach(async () => {
    A = await startServer('A');      // Alice's original server
    B = await startServer('B');      // Alice's new server
    F = await startServer('F');      // a follower's server
    X = await startServer('X');      // an attacker-controlled server
    // Everyone gossips with everyone (X included: peers are not trusted).
    for (const s of [A, B, F, X]) s.peers.push(...[A, B, F, X].filter(o => o !== s).map(o => o.origin));
  });

  afterEach(async () => {
    for (const s of [A, B, F, X]) { try { await s.stop(); } catch { /* already stopped */ } }
  });

  async function aliceAtA() {
    const alice = Identity.create({ actor: A.actorUrl('alice') });
    const id = alice.identity;
    A.publish('alice', [id.identityStatement(A.actorUrl('alice'))]);
    // Alice's client hands her genesis to her home server's sidecar.
    await A.post(`/amb/did/${encodeURIComponent(id.did)}/ops`, { ops: id.ops });
    // The follower's server sees Alice (e.g. when it first follows her) and caches her document.
    const obs = await F.post('/amb/actors/observe', { id: A.actorUrl('alice') });
    assert.deepStrictEqual(obs.dids, [id.did]);
    return alice;
  }

  it('verifies a move after the old server has gone offline', async () => {
    const { identity: alice } = await aliceAtA();

    const op = alice.move(B.actorUrl('alice'));
    B.publish('alice', [alice.identityStatement(B.actorUrl('alice'))]);
    await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [op] });

    await A.stop(); // old server disappears

    const r = await F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: B.actorUrl('alice') });
    assert.strictEqual(r.valid, true, JSON.stringify(r));
    assert.strictEqual(r.currentActor, B.actorUrl('alice'));
  });

  it('gossip spreads operations to peers that were never told directly', async () => {
    const { identity: alice } = await aliceAtA();
    const op = alice.move(B.actorUrl('alice'));
    await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [op] });
    await new Promise(r => setTimeout(r, 200)); // push is asynchronous
    assert.strictEqual(X.sidecar.store.getOps(alice.did).length, 2);
  });

  it('rejects a forged move of Alice\'s account by an attacker DID', async () => {
    await aliceAtA();
    const { identity: mallory } = Identity.create({ actor: A.actorUrl('alice') }); // false claim
    const op = mallory.move(X.actorUrl('mallory'));
    X.publish('mallory', [mallory.identityStatement(X.actorUrl('mallory'))]);
    await X.post(`/amb/did/${encodeURIComponent(mallory.did)}/ops`, { ops: [...mallory.ops.slice(0, 1), op] });

    const r = await F.post('/amb/verify-move', { did: mallory.did, from: A.actorUrl('alice'), to: X.actorUrl('mallory') });
    assert.strictEqual(r.valid, false);
    assert.match(r.reason, /old_actor_not_bound/);
  });

  it('a hostile old server cannot erase the binding it served earlier', async () => {
    const { identity: alice } = await aliceAtA();
    A.publish('alice', []); // A turns hostile and strips the statement
    const op = alice.move(B.actorUrl('alice'));
    B.publish('alice', [alice.identityStatement(B.actorUrl('alice'))]);
    await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [op] });

    const r = await F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: B.actorUrl('alice') });
    assert.strictEqual(r.valid, true, JSON.stringify(r));
  });

  it('a stolen signing key loses to the owner\'s recovery key once both branches spread', async () => {
    const { identity: alice, recoveryKeyPair } = await aliceAtA();

    // Thief with Alice's signing key moves her to X.
    const thief = new Identity({ did: alice.did, ops: [...alice.ops], signingKeyPair: alice.signingKeyPair });
    const evilOp = thief.move(X.actorUrl('alice'));
    X.publish('alice', [thief.identityStatement(X.actorUrl('alice'))]);
    await X.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [evilOp] });

    let r = await F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: X.actorUrl('alice') });
    assert.strictEqual(r.valid, true, 'before recovery the theft works (unavoidable)');

    // Alice uses her offline recovery key and moves to B.
    const rec = alice.recover({ recoveryKeyPair, atSeq: 0 });
    const mv = alice.move(B.actorUrl('alice'));
    B.publish('alice', [alice.identityStatement(B.actorUrl('alice'))]);
    await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [rec, mv] });

    r = await F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: X.actorUrl('alice') });
    assert.strictEqual(r.valid, false);
    r = await F.post('/amb/verify-move', { did: alice.did, from: A.actorUrl('alice'), to: B.actorUrl('alice') });
    assert.strictEqual(r.valid, true, JSON.stringify(r));
  });

  it('ignores junk submitted to a sidecar', async () => {
    const { identity: alice } = await aliceAtA();
    const r = await A.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: [{ action: 'move', to: 'x' }, { hello: 1 }] });
    assert.deepStrictEqual(r, { added: 0, ignored: 2 });
  });
});

describe('Sidecar store', () => {
  it('persists every concurrent write and survives a restart', async () => {
    const dir = tmpDir();
    const ids = [];
    let store = new Store(dir);
    await Promise.all(Array.from({ length: 50 }, async (_, i) => {
      const { identity } = Identity.create({ actor: `https://s.example/users/u${i}` });
      ids.push(identity.did);
      await store.addOps(identity.did, identity.ops);
    }));
    await store.flush();
    store = new Store(dir); // restart
    assert.strictEqual(store.knownDids().length, 50);
    for (const did of ids) assert.strictEqual(store.getOps(did).length, 1);
  });

  it('refuses http and private addresses unless explicitly allowed', async () => {
    const { isPrivateHost } = require('../../sidecar/router');
    for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.169.254', '::1']) {
      assert.strictEqual(isPrivateHost(h), true, h);
    }
    assert.strictEqual(isPrivateHost('mastodon.social'), false);
    const sc = createSidecar({ dataDir: tmpDir() });
    await assert.rejects(sc.observeActor('http://example.com/users/a'), /https required/);
    await assert.rejects(sc.observeActor('https://127.0.0.1/users/a'), /private address/);
  });
});
