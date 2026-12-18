// eval/fixtures/ap-node.js — one "ActivityPub server" for the benchmarks:
// serves actor documents and mounts the real sidecar at /amb. Runs as its
// own process so that nodes do not share an event loop.
//
//   PORT=0  AMB_PEERS=origin,origin  BENCH_DELAY_MS=<added to every response>
//   POST /_bench/actor {id-suffix, doc}  (benchmark control, not part of AMB)
//   POST /_bench/peers [origins]          set gossip peers after start
//   GET  /_bench/counters                 requests received per route
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSidecar } = require('../../sidecar/router');

const delay = Number(process.env.BENCH_DELAY_MS || 0);
const peers = (process.env.AMB_PEERS || '').split(',').filter(Boolean);
const dataDir = process.env.AMB_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'amb-bench-'));
const profile = require('./profiles')(process.env.BENCH_PROFILE);
const { router } = createSidecar({ dataDir, peers, allowInsecure: true, timeoutMs: Number(process.env.AMB_TIMEOUT_MS || 3000), ...profile });
const actors = new Map();
const counters = { opsPost: 0, logGet: 0, actorGet: 0, verify: 0 };

const app = express();
if (delay) app.use((req, res, next) => (req.path.startsWith('/_bench') ? next() : setTimeout(next, delay)));
app.use((req, res, next) => {
  if (req.method === 'POST' && /\/amb\/did\/.+\/ops$/.test(req.path)) counters.opsPost++;
  else if (req.method === 'GET' && /\/amb\/did\/.+\/log$/.test(req.path)) counters.logGet++;
  else if (req.path.startsWith('/users/')) counters.actorGet++;
  else if (req.path === '/amb/verify-move') counters.verify++;
  next();
});
app.use('/amb', router);
app.get('/users/:u', (req, res) => {
  const doc = actors.get(req.params.u);
  if (!doc) return res.status(404).end();
  res.type('application/activity+json').send(JSON.stringify(doc));
});
app.post('/_bench/actor', express.json({ limit: '2mb' }), (req, res) => { actors.set(req.body.user, req.body.doc); res.json({ ok: true }); });
app.post('/_bench/peers', express.json(), (req, res) => { peers.length = 0; peers.push(...req.body); res.json({ peers }); });
app.get('/_bench/counters', (req, res) => res.json(counters));
app.post('/_bench/reset', (req, res) => { for (const k of Object.keys(counters)) counters[k] = 0; res.json({ ok: true }); });

const server = app.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log(`READY ${server.address().port}`));
server.keepAliveTimeout = 30000;
process.on('SIGTERM', () => { server.close(); process.exit(0); });
