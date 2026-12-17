// sidecar/router.js — The per-server add-on (protocol v2).
//
// Mount this under /amb on any ActivityPub server (directly, or by routing
// /amb to a separate sidecar process from the reverse proxy). Each server
// runs its own copy. There is no central bridge: every server stores the
// identity logs it has seen, shares them with peers, and decides for itself
// whether a move is valid.
//
//   GET  /amb                         info: software, version, peers
//   GET  /amb/did/:did/log            every stored operation for the DID (all branches)
//   GET  /amb/did/:did                resolved state of the DID
//   POST /amb/did/:did/ops            submit operations { ops: [...] } (self-authenticating)
//   POST /amb/actors/observe          { id } fetch and cache an actor document from its own URL
//   POST /amb/verify-move             { did, from, to } local verification
//
// No endpoint trusts the caller: operations carry their own signatures, and
// actor documents are only ever cached from a fetch of the actor's own URL.

const express = require('express');
const net = require('net');
const { Store } = require('./store');
const { resolveLog, verifyMove, statementsFromActorDocument, verifyIdentityStatement, DID_PREFIX } = require('../lib/protocol');
const { createInstanceActor } = require('./instance-actor');

const VERSION = '2.0.0-draft';
const MAX_BODY = 512 * 1024;

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(h)) return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80');
  return false;
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir      where the store keeps its files
 * @param {string[]} [opts.peers]    origins of other sidecars to gossip with
 * @param {boolean} [opts.allowInsecure]  allow http:// and private hosts (tests, local dev only)
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.publicOrigin]  this server's public origin (enables signed fetches,
 *                                      the instance actor and statement registration)
 * @param {string} [opts.webhook]       URL told about moves verified through /amb/notify-move
 */
function createSidecar({ dataDir, peers = [], allowInsecure = false, timeoutMs = 3000, publicOrigin = null, webhook = null, verifyLocalAccount = null }) {
  const store = new Store(dataDir);
  const instance = publicOrigin ? createInstanceActor({ dataDir, publicOrigin }) : null;
  const router = express.Router();
  router.use(express.json({ limit: MAX_BODY, type: ['application/json', 'application/activity+json'] }));

  async function fetchJson(url) {
    const u = new URL(url);
    if (!allowInsecure) {
      if (u.protocol !== 'https:') throw new Error('https required');
      if (isPrivateHost(u.hostname)) throw new Error('private address refused');
    }
    const headers = { Accept: 'application/activity+json, application/ld+json, application/json', 'User-Agent': 'amb-sidecar/2 (+account-migration-bridge)' };
    if (instance) Object.assign(headers, instance.signGet(u.href));
    const res = await fetch(u, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BODY) throw new Error('response too large');
    return JSON.parse(text);
  }

  const logUrl = (origin, did) => `${origin}/amb/did/${encodeURIComponent(did)}/log`;

  // Pull a DID's operations from peers and from the given actors' own servers.
  async function pullLog(did, actorUrls = []) {
    const origins = new Set(peers);
    for (const a of actorUrls) { try { origins.add(new URL(a).origin); } catch { /* ignore */ } }
    let added = 0;
    await Promise.all([...origins].map(async origin => {
      try {
        const ops = await fetchJson(logUrl(origin, did));
        if (Array.isArray(ops)) added += (await store.addOps(did, ops)).length;
      } catch { /* unreachable or misbehaving peer: skip */ }
    }));
    return added;
  }

  // Push newly accepted operations to peers. Peers only re-push what is new
  // to them, so gossip stops once everyone has the operations.
  function pushOps(did, ops) {
    return Promise.all(peers.map(async origin => {
      try {
        await fetch(`${origin}/amb/did/${encodeURIComponent(did)}/ops`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ops }),
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch { /* peer down: it will pull later */ }
    }));
  }

  async function observeActor(id) {
    const doc = await fetchJson(id);
    if (!doc || doc.id !== id) throw new Error('actor document id does not match its URL');
    await store.rememberActor(doc);
    const dids = [...new Set(statementsFromActorDocument(doc).map(s => s.subject).filter(d => typeof d === 'string' && d.startsWith(DID_PREFIX)))];
    for (const did of dids) await pullLog(did, [id]);
    return { doc, dids };
  }

  async function verify({ did, from, to }) {
    await pullLog(did, [from, to]);

    // Old actor: prefer what we cached while it was online. Try a live fetch
    // only if we never saw it (then it must be online right now).
    let fromDocs = store.actorSnapshots(from);
    if (fromDocs.length === 0) {
      try { fromDocs = [(await observeActor(from)).doc]; } catch { /* offline and never seen */ }
    }
    if (fromDocs.length === 0) return { valid: false, reason: 'old_actor_never_observed' };

    // New actor: it is announcing the move, so fetch it now; fall back to cache.
    let toDocs = [];
    try { toDocs = [(await observeActor(to)).doc]; } catch { toDocs = store.actorSnapshots(to).reverse(); }
    if (toDocs.length === 0) return { valid: false, reason: 'new_actor_unreachable' };

    const ops = store.getOps(did);
    let last;
    for (const fromActorDoc of fromDocs) {
      for (const toActorDoc of toDocs) {
        last = verifyMove({ did, ops, from, to, fromActorDoc, toActorDoc });
        if (last.valid) break;
      }
      if (last.valid) break;
    }
    const r = last.resolved || {};
    return {
      valid: last.valid,
      reason: last.reason,
      did, from, to,
      status: r.status,
      currentActor: r.state ? r.state.actor : null,
      issues: r.issues || []
    };
  }

  router.get('/', (req, res) => res.json({ software: 'amb-sidecar', version: VERSION, peers }));

  router.get('/did/:did/log', (req, res) => res.json(store.getOps(req.params.did)));

  router.get('/did/:did', (req, res) => {
    const ops = store.getOps(req.params.did);
    if (ops.length === 0) return res.status(404).json({ error: 'unknown_did' });
    res.json(resolveLog(req.params.did, ops));
  });

  router.post('/did/:did/ops', async (req, res) => {
    const ops = Array.isArray(req.body && req.body.ops) ? req.body.ops : null;
    if (!ops) return res.status(400).json({ error: 'body must be { ops: [...] }' });
    try {
      const added = await store.addOps(req.params.did, ops);
      if (added.length) pushOps(req.params.did, added);
      res.json({ added: added.length, ignored: ops.length - added.length }); // ignored = invalid or already stored
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  // What this server has cached about a remote actor (for operators and tests).
  router.get('/actors/cached', (req, res) => {
    const snaps = store.actorSnapshots(String(req.query.id || ''));
    const dids = [...new Set(snaps.flatMap(d => statementsFromActorDocument(d).map(s => s.subject)))];
    res.json({ id: req.query.id, snapshots: snaps.length, dids });
  });

  router.post('/actors/observe', async (req, res) => {
    const id = req.body && req.body.id;
    if (typeof id !== 'string') return res.status(400).json({ error: 'id required' });
    try {
      const { dids } = await observeActor(id);
      res.json({ ok: true, dids });
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  router.post('/verify-move', async (req, res) => {
    const { did, from, to } = req.body || {};
    if (![did, from, to].every(x => typeof x === 'string')) return res.status(400).json({ error: 'did, from, to required' });
    try {
      res.json(await verify({ did, from, to }));
    } catch (e) {
      res.status(500).json({ valid: false, reason: 'internal', error: e.message });
    }
  });

  if (instance) {
    router.get('/actor', (req, res) => res.type('application/activity+json').send(JSON.stringify(instance.document)));
  }

  /*
   * POST /amb/actors/statements { statement, accessToken? }
   * The owner of a LOCAL account registers the FEP-c390 statement the proxy
   * should add to that account's actor document. Two ways to show account
   * control, neither needing server changes:
   *   - accessToken: a token for the account from the server's own client API
   *     (Mastodon-compatible verify_credentials); works with authorized fetch
   *   - otherwise: the DID must appear in a profile field or the bio of the
   *     actor document as served publicly
   */
  router.post('/actors/statements', async (req, res) => {
    const stmt = req.body && req.body.statement;
    const accessToken = req.body && req.body.accessToken;
    if (!publicOrigin) return res.status(501).json({ error: 'publicOrigin not configured' });
    if (!stmt || typeof stmt.alsoKnownAs !== 'string' || typeof stmt.subject !== 'string') {
      return res.status(400).json({ error: 'statement required' });
    }
    if (!stmt.alsoKnownAs.startsWith(publicOrigin + '/')) return res.status(400).json({ error: 'not a local actor' });
    const did = stmt.subject;
    await pullLog(did, []);
    const resolved = resolveLog(did, store.getOps(did));
    if (resolved.status !== 'ok') return res.status(400).json({ error: `identity ${resolved.status}; submit its operations first`, issues: resolved.issues });
    const v = verifyIdentityStatement(stmt, { did, actor: stmt.alsoKnownAs, resolved });
    if (!v.valid) return res.status(400).json({ error: v.reason });

    let controlled = false;
    if (typeof accessToken === 'string' && verifyLocalAccount) {
      controlled = await verifyLocalAccount(stmt.alsoKnownAs, accessToken).catch(() => false);
    } else {
      try { controlled = profileMentions(await fetchJson(stmt.alsoKnownAs), did); } catch { controlled = false; }
    }
    if (!controlled) {
      return res.status(403).json({ error: 'account control not shown: send an access token for the account, or add your DID to a profile field or bio' });
    }
    await store.setStatement(stmt.alsoKnownAs, stmt);
    res.json({ ok: true, actor: stmt.alsoKnownAs, did });
  });

  /*
   * POST /amb/notify-move { did, from, to }
   * For when the old server is gone and cannot send a Move. The user's
   * client (or new server) tells followers' servers directly; each checks
   * the move itself. A verified move is handed to the configured webhook,
   * because an unmodified server will only act on a Move signed by the old
   * server.
   */
  router.post('/notify-move', async (req, res) => {
    const { did, from, to } = req.body || {};
    if (![did, from, to].every(x => typeof x === 'string')) return res.status(400).json({ error: 'did, from, to required' });
    const result = await verify({ did, from, to });
    if (result.valid && webhook) {
      try {
        await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'verified_move', did, from, to, verifiedAt: new Date().toISOString() }),
          signal: AbortSignal.timeout(timeoutMs)
        });
        result.webhook = 'delivered';
      } catch (e) {
        result.webhook = `failed: ${e.message}`;
      }
    }
    res.json(result);
  });

  return { router, store, pullLog, pushOps, observeActor, verify, instance, fetchJson };
}

// True if the account's own profile (bio or a profile field) contains the DID.
// Injected identity statements are deliberately not looked at.
function profileMentions(doc, did) {
  const strip = h => String(h || '').replace(/<[^>]*>/g, ' ');
  if (strip(doc.summary).includes(did)) return true;
  const att = Array.isArray(doc.attachment) ? doc.attachment : doc.attachment ? [doc.attachment] : [];
  return att.some(a => a && a.type === 'PropertyValue' && (strip(a.value).includes(did) || strip(a.name).includes(did)));
}

module.exports = { createSidecar, isPrivateHost, profileMentions, VERSION };
