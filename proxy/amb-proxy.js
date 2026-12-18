// proxy/amb-proxy.js — Drop-in reverse proxy that adds verifiable migration
// to an existing ActivityPub server with no changes to the server's code.
//
//   internet ──> amb-proxy ──> your Mastodon / GoToSocial / … (unchanged)
//                  │
//                  └── /amb/*  sidecar (logs, gossip, verification)
//
// What it does to passing traffic:
//   1. GET of a local actor document: adds the owner's registered FEP-c390
//      identity statements to `attachment`. Everything else is untouched.
//   2. POST to an inbox: remembers the sending actor (caches its document,
//      with any identity statements, while its server is online).
//   3. POST of a Move to an inbox: if the old account is bound to a DID, the
//      move is forwarded only when the DID's signed log agrees. A hostile or
//      compromised old server can no longer redirect followers on its own.
//      Accounts with no DID are passed through as before.
// Request bodies are forwarded byte for byte with the original Host header,
// so the server's HTTP-signature checks still pass.

const http = require('http');
const https = require('https');
const express = require('express');
const { createSidecar } = require('../sidecar/router');
const { statementsFromActorDocument } = require('../lib/protocol');
const { RateLimiter } = require('../sidecar/guard');

const MAX_BODY = 2 * 1024 * 1024;
const ACTOR_TYPES = new Set(['Person', 'Service', 'Application', 'Group', 'Organization']);
const AP_TYPES = /application\/(activity\+json|ld\+json)/i;
const OBSERVE_INTERVAL_MS = 60 * 60 * 1000;

const idOf = x => (typeof x === 'string' ? x : x && typeof x.id === 'string' ? x.id : null);

/**
 * @param {object} opts
 * @param {string} opts.upstream       e.g. http://127.0.0.1:3000 (the existing server)
 * @param {string} opts.publicOrigin   e.g. https://social.example (what the internet sees)
 * @param {string} opts.dataDir
 * @param {string[]} [opts.peers]
 * @param {boolean} [opts.enforceMoves=true]  block Moves the DID log does not support
 * @param {boolean} [opts.allowInsecure]
 * @param {string} [opts.webhook]
 * @param {object|false} [opts.moveRateLimit]  Moves accepted per sending server: { perSecond, burst }.
 *                                       Beyond it the proxy answers 429; senders retry later.
 * @param {object|false} [opts.accountMoveRateLimit]  Moves accepted per old account (the Move's object),
 *                                       whoever sends them: { perSecond, burst }. A real account moves rarely;
 *                                       this stops senders that rotate their names from all hitting one account.
 * @param {string|boolean} [opts.trustProxy]   which hops may set X-Forwarded-For (express syntax);
 *                                       default: loopback and private networks (a TLS terminator in front)
 * Other options (caching, gossip fanout, rate limits, concurrency) go to the sidecar; see sidecar/router.js.
 */
function createAmbProxy(opts) {
  const { upstream, publicOrigin, enforceMoves = true } = opts;
  const up = new URL(upstream);
  const client = up.protocol === 'https:' ? https : http;
  // Account control through the server's own Mastodon-compatible client API,
  // called directly on the upstream (no public round trip, no signed fetch).
  function verifyLocalAccount(actorUrl, accessToken) {
    return new Promise(resolve => {
      const r = client.request({
        protocol: up.protocol, hostname: up.hostname, port: up.port, method: 'GET',
        path: '/api/v1/accounts/verify_credentials',
        headers: { Host: new URL(publicOrigin).host, Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'User-Agent': 'amb-sidecar/2 (+account-migration-bridge)' }
      }, res => {
        let b = ''; res.on('data', c => (b += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            const me = JSON.parse(b);
            const last = decodeURIComponent(new URL(actorUrl).pathname.split('/').filter(Boolean).pop() || '');
            resolve(me.url === actorUrl || (typeof me.username === 'string' && me.username === last));
          } catch { resolve(false); }
        });
      });
      r.on('error', () => resolve(false));
      r.setTimeout(3000, () => { r.destroy(); resolve(false); });
      r.end();
    });
  }

  const sidecar = createSidecar({ ...opts, publicOrigin, verifyLocalAccount });
  const moveLimiter = opts.moveRateLimit === false ? null : new RateLimiter(opts.moveRateLimit || { perSecond: 2, burst: 20 });
  const accountLimiter = opts.accountMoveRateLimit === false || opts.moveRateLimit === false ? null : new RateLimiter(opts.accountMoveRateLimit || { perSecond: 0.5, burst: 10 });
  const ambApp = express();
  ambApp.set('trust proxy', opts.trustProxy === undefined ? 'loopback, linklocal, uniquelocal' : opts.trustProxy);
  ambApp.use('/amb', sidecar.router);

  const lastObserved = new Map();
  const stats = { movesVerified: 0, movesBlocked: 0, movesPassedNoDid: 0, movesRateLimited: 0, movesDeferred: 0, statementsInjected: 0 };

  // Who is sending: the host in the HTTP signature's keyId if there is one,
  // else the client address. Not yet authenticated (the server checks the
  // signature later), so it only decides whose budget a Move is charged to.
  function senderKey(req) {
    const m = /keyId="([^"]+)"/.exec(req.headers.signature || '');
    if (m) { try { return 'key:' + new URL(m[1]).host; } catch { /* fall through */ } }
    const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return 'ip:' + (fwd || req.socket.remoteAddress || 'unknown');
  }

  function observeInBackground(actorId) {
    if (!actorId || actorId.startsWith(publicOrigin + '/')) return;
    const last = lastObserved.get(actorId) || 0;
    if (Date.now() - last < OBSERVE_INTERVAL_MS) return;
    if (lastObserved.size > 50000) lastObserved.clear();
    lastObserved.set(actorId, Date.now());
    sidecar.observeActor(actorId).catch(() => lastObserved.delete(actorId));
  }

  function boundDids(actorId) {
    const dids = new Set();
    for (const doc of sidecar.store.actorSnapshots(actorId)) {
      for (const s of statementsFromActorDocument(doc)) if (typeof s.subject === 'string') dids.add(s.subject);
    }
    return [...dids];
  }

  // Returns null to forward, or { status, body } to answer without forwarding.
  async function checkMove(activity) {
    const from = idOf(activity.object);
    const to = idOf(activity.target);
    if (!from || !to) return null;
    if (boundDids(from).length === 0) {
      try { await sidecar.observeActor(from); } catch { /* old server may be down */ }
    }
    const dids = boundDids(from);
    if (dids.length === 0) {
      stats.movesPassedNoDid++;
      return { header: 'no-did' };
    }
    let last = null;
    for (const did of dids) {
      last = await sidecar.verify({ did, from, to });
      if (last.valid) {
        stats.movesVerified++;
        return { header: `verified ${did}` };
      }
      if (last.reason === 'busy') {
        stats.movesDeferred++;
        return { status: 503, retryAfter: 5, body: { error: 'busy_try_later' } };
      }
    }
    if (!enforceMoves) return { header: `failed ${last.reason}` };
    stats.movesBlocked++;
    return {
      status: 403,
      body: { error: 'move_not_authorised_by_identity', did: last.did, reason: last.reason, currentActor: last.currentActor }
    };
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', c => {
        size += c.length;
        if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function injectStatements(buf) {
    let doc;
    try { doc = JSON.parse(buf.toString('utf8')); } catch { return null; }
    if (!doc || typeof doc.id !== 'string' || !ACTOR_TYPES.has(doc.type)) return null;
    const stmts = sidecar.store.statementsFor(doc.id);
    if (stmts.length === 0) return null;
    const att = Array.isArray(doc.attachment) ? doc.attachment : doc.attachment ? [doc.attachment] : [];
    const kept = att.filter(a => !(a && a.type === 'VerifiableIdentityStatement'));
    doc.attachment = [...kept, ...stmts];
    stats.statementsInjected++;
    return Buffer.from(JSON.stringify(doc), 'utf8');
  }

  // WebFinger for the sidecar's own instance actor; everything else goes to the server.
  function instanceWebfinger(req, res) {
    if (req.method !== 'GET' || !req.url.startsWith('/.well-known/webfinger')) return false;
    const resource = new URL(req.url, publicOrigin).searchParams.get('resource') || '';
    const host = new URL(publicOrigin).host;
    const inst = sidecar.instance;
    if (!inst || (resource !== `acct:amb-sidecar@${host}` && resource !== inst.id)) return false;
    res.writeHead(200, { 'Content-Type': 'application/jrd+json' });
    res.end(JSON.stringify({
      subject: `acct:amb-sidecar@${host}`,
      aliases: [inst.id],
      links: [{ rel: 'self', type: 'application/activity+json', href: inst.id }]
    }));
    return true;
  }

  async function handler(req, res) {
    if (req.url === '/amb' || req.url.startsWith('/amb/') || req.url.startsWith('/amb?')) return ambApp(req, res);
    if (instanceWebfinger(req, res)) return;

    let body = Buffer.alloc(0);
    const headers = { ...req.headers };
    const extra = {};
    try {
      if (!['GET', 'HEAD'].includes(req.method)) body = await readBody(req);
    } catch (e) {
      res.writeHead(e.status || 400).end();
      return;
    }

    const isInboxPost = req.method === 'POST' && /\/inbox\/?$/.test(req.url.split('?')[0]) && AP_TYPES.test(headers['content-type'] || '');
    if (isInboxPost) {
      let activity = null;
      try { activity = JSON.parse(body.toString('utf8')); } catch { /* let the server reject it */ }
      if (activity && typeof activity === 'object') {
        observeInBackground(idOf(activity.actor));
        if (activity.type === 'Move') {
          const wait = (moveLimiter ? moveLimiter.take(senderKey(req)) : 0) || (accountLimiter ? accountLimiter.take(String(idOf(activity.object))) : 0);
          if (wait) {
            stats.movesRateLimited++;
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(wait) });
            res.end(JSON.stringify({ error: 'rate_limited', retryAfter: wait }));
            return;
          }
          const decision = await checkMove(activity).catch(e => ({ header: `error ${e.message}` }));
          if (decision && decision.status) {
            const h = { 'Content-Type': 'application/json', 'X-AMB-Move': decision.status === 403 ? 'blocked' : 'deferred' };
            if (decision.retryAfter) h['Retry-After'] = String(decision.retryAfter);
            res.writeHead(decision.status, h);
            res.end(JSON.stringify(decision.body));
            return;
          }
          if (decision) extra['x-amb-move'] = decision.header;
        }
      }
    }

    const wantsAp = req.method === 'GET' && AP_TYPES.test(headers.accept || '');
    if (wantsAp) delete headers['accept-encoding']; // keep the body readable for injection

    const outHeaders = { ...headers, ...extra };
    delete outHeaders['transfer-encoding'];
    if (body.length || !['GET', 'HEAD'].includes(req.method)) outHeaders['content-length'] = String(body.length);
    else delete outHeaders['content-length'];

    const upReq = client.request({
      protocol: up.protocol,
      hostname: up.hostname,
      port: up.port,
      method: req.method,
      path: req.url,
      headers: outHeaders
    }, upRes => {
      const ct = upRes.headers['content-type'] || '';
      if (!wantsAp || !AP_TYPES.test(ct) || upRes.statusCode !== 200) {
        res.writeHead(upRes.statusCode, upRes.headers);
        upRes.pipe(res);
        return;
      }
      const chunks = [];
      upRes.on('data', c => chunks.push(c));
      upRes.on('end', () => {
        const original = Buffer.concat(chunks);
        const changed = injectStatements(original);
        const out = changed || original;
        const h = { ...upRes.headers, 'content-length': out.length };
        if (changed) { delete h.etag; delete h['content-encoding']; }
        res.writeHead(upRes.statusCode, h);
        res.end(out);
      });
    });
    upReq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    upReq.end(body.length ? body : undefined);
  }

  return { handler, sidecar, stats };
}

module.exports = { createAmbProxy };
