/**
 * tests/proxy/proxy.test.js
 *
 * The drop-in proxy in front of a stand-in ActivityPub server that knows
 * nothing about the bridge. The stand-in only serves actor documents and
 * records what reaches its inbox, like an unmodified server would.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { createAmbProxy } = require('../../proxy/amb-proxy');
const { Identity } = require('../../lib/protocol');

const AP = 'application/activity+json';

// An "existing server" (upstream) plus the proxy in front of it.
async function startSite(name, { webhook } = {}) {
  const front = http.createServer();
  await new Promise(r => front.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${front.address().port}`;

  const profiles = new Map(); // username -> { fields: [], summary }
  const inbox = [];
  const upstreamApp = express();
  upstreamApp.use(express.raw({ type: '*/*', limit: '2mb' }));
  upstreamApp.get('/users/:u', (req, res) => {
    const p = profiles.get(req.params.u);
    if (!p) return res.status(404).end();
    res.type(AP).send(JSON.stringify({
      '@context': 'https://www.w3.org/ns/activitystreams',
      id: `${origin}/users/${req.params.u}`,
      type: 'Person',
      inbox: `${origin}/users/${req.params.u}/inbox`,
      summary: p.summary || '',
      attachment: (p.fields || []).map(([n, v]) => ({ type: 'PropertyValue', name: n, value: v }))
    }));
  });
  upstreamApp.post('/users/:u/inbox', (req, res) => {
    inbox.push({ host: req.headers.host, sha: crypto.createHash('sha256').update(req.body).digest('hex'), body: JSON.parse(req.body.toString()), amb: req.headers['x-amb-move'] });
    res.status(202).end();
  });
  const upstream = await new Promise(r => { const s = upstreamApp.listen(0, '127.0.0.1', () => r(s)); });

  const proxy = createAmbProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    publicOrigin: origin,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), `amb-proxy-${name}-`)),
    peers: [],
    allowInsecure: true,
    timeoutMs: 1000,
    webhook
  });
  front.on('request', proxy.handler);

  return {
    origin, profiles, inbox, proxy,
    actor: u => `${origin}/users/${u}`,
    async stop() { await new Promise(r => front.close(r)); await new Promise(r => upstream.close(r)); },
    async getActor(u) { return (await fetch(`${origin}/users/${u}`, { headers: { Accept: AP } })).json(); },
    async post(p, body, type = 'application/json') {
      const res = await fetch(origin + p, { method: 'POST', headers: { 'Content-Type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    }
  };
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 25)); }
  return false;
}

describe('Drop-in proxy in front of an unmodified ActivityPub server', function () {
  this.timeout(15000);
  let A, B, F, X;

  beforeEach(async () => {
    A = await startSite('A'); B = await startSite('B'); F = await startSite('F'); X = await startSite('X');
  });
  afterEach(async () => { for (const s of [A, B, F, X]) { try { await s.stop(); } catch { /* stopped */ } } });

  // Alice at A: identity, DID in her profile field, statement registered.
  async function setupAlice() {
    const { identity, recoveryKeyPair } = Identity.create({ actor: A.actor('alice') });
    A.profiles.set('alice', { fields: [['DID', identity.did]] });
    let r = await A.post(`/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
    assert.strictEqual(r.body.added, 1);
    r = await A.post('/amb/actors/statements', { statement: identity.identityStatement(A.actor('alice')) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return { alice: identity, recoveryKeyPair };
  }

  it('adds the identity statement to the actor document, leaving the rest unchanged', async () => {
    const { alice } = await setupAlice();
    const doc = await A.getActor('alice');
    assert.strictEqual(doc.attachment.length, 2);
    assert.deepStrictEqual(doc.attachment[0], { type: 'PropertyValue', name: 'DID', value: alice.did });
    assert.strictEqual(doc.attachment[1].type, 'VerifiableIdentityStatement');
    assert.strictEqual(doc.attachment[1].subject, alice.did);
  });

  it('refuses to register a statement unless the account\'s own profile names the DID', async () => {
    const { identity } = Identity.create({ actor: A.actor('bob') });
    A.profiles.set('bob', { fields: [] });
    await A.post(`/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
    const r = await A.post('/amb/actors/statements', { statement: identity.identityStatement(A.actor('bob')) });
    assert.strictEqual(r.status, 403);
  });

  it('refuses a statement for an account on another server', async () => {
    const { identity } = Identity.create({ actor: B.actor('bob') });
    await A.post(`/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
    const r = await A.post('/amb/actors/statements', { statement: identity.identityStatement(B.actor('bob')) });
    assert.strictEqual(r.status, 400);
  });

  it('forwards inbox deliveries byte for byte with the original Host header', async () => {
    F.profiles.set('fran', {});
    const raw = '{"type":"Create",  "actor":"https://elsewhere.example/u/x" ,"object":{"type":"Note"}}';
    const r = await F.post('/users/fran/inbox', raw, AP);
    assert.strictEqual(r.status, 202);
    assert.strictEqual(F.inbox[0].sha, crypto.createHash('sha256').update(raw).digest('hex'));
    assert.strictEqual(F.inbox[0].host, new URL(F.origin).host);
  });

  it('caches a remote actor (with its statement) when it first delivers to the inbox', async () => {
    const { alice } = await setupAlice();
    F.profiles.set('fran', {});
    await F.post('/users/fran/inbox', { type: 'Follow', actor: A.actor('alice'), object: F.actor('fran') }, AP);
    const ok = await waitFor(() => F.proxy.sidecar.store.actorSnapshots(A.actor('alice')).length > 0);
    assert.ok(ok, 'actor document cached');
    assert.ok(await waitFor(() => F.proxy.sidecar.store.getOps(alice.did).length === 1), 'log pulled from the actor\'s server');
  });

  it('blocks a Move sent by a hostile old server that the DID log does not support', async () => {
    await setupAlice();
    F.profiles.set('fran', {});
    await F.post('/users/fran/inbox', { type: 'Follow', actor: A.actor('alice'), object: F.actor('fran') }, AP);
    await waitFor(() => F.proxy.sidecar.store.actorSnapshots(A.actor('alice')).length > 0);

    // A's admin (hostile) moves Alice to an attacker account on X.
    X.profiles.set('mallory', {});
    const move = { type: 'Move', actor: A.actor('alice'), object: A.actor('alice'), target: X.actor('mallory') };
    const r = await F.post('/users/fran/inbox', move, AP);
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.error, 'move_not_authorised_by_identity');
    assert.ok(!F.inbox.some(a => a.body.type === 'Move'), 'the server never saw the Move');
  });

  it('forwards a Move the DID log supports, marked as verified', async () => {
    const { alice } = await setupAlice();
    F.profiles.set('fran', {});
    await F.post('/users/fran/inbox', { type: 'Follow', actor: A.actor('alice'), object: F.actor('fran') }, AP);
    await waitFor(() => F.proxy.sidecar.store.actorSnapshots(A.actor('alice')).length > 0);

    const op = alice.move(B.actor('alice'));
    B.profiles.set('alice', { fields: [['DID', alice.did]] });
    // Alice's client hands her whole log to her new server.
    assert.ok(op);
    await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
    assert.strictEqual((await B.post('/amb/actors/statements', { statement: alice.identityStatement(B.actor('alice')) })).status, 200);

    const move = { type: 'Move', actor: A.actor('alice'), object: A.actor('alice'), target: B.actor('alice') };
    const r = await F.post('/users/fran/inbox', move, AP);
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    const got = F.inbox.find(a => a.body.type === 'Move');
    assert.ok(got && got.amb.startsWith('verified'));
  });

  it('passes Moves of accounts without a DID through unchanged (backward compatible)', async () => {
    A.profiles.set('carol', {});
    F.profiles.set('fran', {});
    const move = { type: 'Move', actor: A.actor('carol'), object: A.actor('carol'), target: B.actor('carol') };
    const r = await F.post('/users/fran/inbox', move, AP);
    assert.strictEqual(r.status, 202);
    assert.strictEqual(F.inbox.find(a => a.body.type === 'Move').amb, 'no-did');
  });

  it('old server offline: notify-move is verified locally and handed to the webhook', async () => {
    const hits = [];
    const hook = await new Promise(r => {
      const s = express().use(express.json()).post('/hook', (req, res) => { hits.push(req.body); res.end(); }).listen(0, '127.0.0.1', () => r(s));
    });
    const F2 = await startSite('F2', { webhook: `http://127.0.0.1:${hook.address().port}/hook` });
    try {
      const { alice } = await setupAlice();
      F2.profiles.set('fran', {});
      await F2.post('/users/fran/inbox', { type: 'Follow', actor: A.actor('alice'), object: F2.actor('fran') }, AP);
      await waitFor(() => F2.proxy.sidecar.store.actorSnapshots(A.actor('alice')).length > 0);
      await waitFor(() => F2.proxy.sidecar.store.getOps(alice.did).length === 1);

      await A.stop(); // Alice's old server is gone

      const op = alice.move(B.actor('alice'));
      B.profiles.set('alice', { fields: [['DID', alice.did]] });
      assert.ok(op);
      await B.post(`/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
      await B.post('/amb/actors/statements', { statement: alice.identityStatement(B.actor('alice')) });

      // Alice's client tells her followers' servers; F2 pulls the new op from B (the "to" actor's server).
      const r = await F2.post('/amb/notify-move', { did: alice.did, from: A.actor('alice'), to: B.actor('alice') });
      assert.strictEqual(r.body.valid, true, JSON.stringify(r.body));
      assert.strictEqual(r.body.webhook, 'delivered');
      assert.strictEqual(hits[0].event, 'verified_move');
    } finally {
      await F2.stop(); await new Promise(r => hook.close(r));
    }
  });

  it('serves a signing instance actor for authorized-fetch servers', async () => {
    const res = await fetch(`${F.origin}/amb/actor`, { headers: { Accept: AP } });
    const doc = await res.json();
    assert.strictEqual(doc.id, `${F.origin}/amb/actor`);
    assert.match(doc.publicKey.publicKeyPem, /BEGIN PUBLIC KEY/);
  });
});
