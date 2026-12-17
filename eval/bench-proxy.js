// eval/bench-proxy.js — what the drop-in proxy costs in front of a server.
// Same requests sent straight to the upstream and through the proxy.
//   P1 GET actor (ActivityPub)  — proxy adds the identity statement
//   P2 GET other API            — plain pass-through
//   P3 POST inbox Create        — pass-through, sender cached in background
//   P4 POST inbox Move, DID-bound, valid   — verified via the DID log, then forwarded
//   P5 POST inbox Move, DID-bound, forged  — blocked with 403
//   P6 POST inbox Move, no DID             — passed through unchanged
const net = require('net');
const path = require('path');
const { Identity } = require('../lib/protocol');
const { startNode, Sampler } = require('./lib/proc');
const { closedLoop } = require('./lib/load');
const { summarize } = require('./lib/stats');

const F = p => path.join(__dirname, 'fixtures', p);
const AP = 'application/activity+json';
const post = async (url, body, type = 'application/json') => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify(body) }); return { status: r.status, body: await r.text() }; };
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const doc = (id, st) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Person', attachment: st });

async function run({ levels = [1, 32], durationMs = 6000, reps = 3 } = {}) {
  const [pPort, uPort] = [await freePort(), await freePort()];
  const proxyOrigin = `http://127.0.0.1:${pPort}`;
  const up = await startNode(F('upstream.js'), { PORT: String(uPort), PUBLIC_ORIGIN: proxyOrigin });
  const A = await startNode(F('ap-node.js')), B = await startNode(F('ap-node.js'));
  const px = await startNode(F('proxy-node.js'), { PORT: String(pPort), AMB_UPSTREAM: up.origin, AMB_PEERS: [A.origin, B.origin].join(',') });

  // Local user fran with a DID, statement registered through the proxy.
  const { identity: fran } = Identity.create({ actor: `${proxyOrigin}/users/fran` });
  await post(`${up.origin}/_bench/user`, { user: 'fran', did: fran.did });
  await post(`${proxyOrigin}/amb/did/${encodeURIComponent(fran.did)}/ops`, { ops: fran.ops });
  const reg = await post(`${proxyOrigin}/amb/actors/statements`, { statement: fran.identityStatement(`${proxyOrigin}/users/fran`) });
  if (reg.status !== 200) throw new Error('statement registration failed: ' + reg.body);

  // Remote alice on A, moving to B; the proxy has seen her before (she follows fran).
  const from = `${A.origin}/users/alice`, to = `${B.origin}/users/alice`;
  const { identity: alice } = Identity.create({ actor: from });
  await post(`${A.origin}/_bench/actor`, { user: 'alice', doc: doc(from, [alice.identityStatement(from)]) });
  await post(`${A.origin}/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
  await post(`${proxyOrigin}/users/fran/inbox`, { type: 'Follow', actor: from, object: `${proxyOrigin}/users/fran` }, AP);
  alice.move(to);
  await post(`${B.origin}/_bench/actor`, { user: 'alice', doc: doc(to, [alice.identityStatement(to)]) });
  await post(`${B.origin}/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
  // An attacker-controlled target that the log does not support.
  const evil = `${B.origin}/users/mallory`;
  await post(`${B.origin}/_bench/actor`, { user: 'mallory', doc: doc(evil, []) });
  // A remote account without a DID.
  await post(`${A.origin}/_bench/actor`, { user: 'erin', doc: doc(`${A.origin}/users/erin`, []) });
  await new Promise(r => setTimeout(r, 300));

  const note = JSON.stringify({ '@context': 'https://www.w3.org/ns/activitystreams', type: 'Create', actor: from, object: { type: 'Note', content: 'x'.repeat(500) } });
  const move = (object, target) => JSON.stringify({ '@context': 'https://www.w3.org/ns/activitystreams', type: 'Move', actor: object, object, target });
  const cases = [
    { id: 'P1_get_actor', direct: true, req: o => ({ url: `${o}/users/fran`, init: { headers: { Accept: AP } } }), check: (r, b) => (b.includes('VerifiableIdentityStatement') || r.url.includes(String(uPort))) },
    { id: 'P2_get_api', direct: true, req: o => ({ url: `${o}/api/v1/instance`, init: {} }) },
    { id: 'P3_inbox_create', direct: true, req: o => ({ url: `${o}/users/fran/inbox`, init: { method: 'POST', headers: { 'Content-Type': AP }, body: note } }) },
    { id: 'P4_move_valid', direct: true, req: o => ({ url: `${o}/users/fran/inbox`, init: { method: 'POST', headers: { 'Content-Type': AP }, body: move(from, to) } }) },
    { id: 'P5_move_forged', direct: false, req: o => ({ url: `${o}/users/fran/inbox`, init: { method: 'POST', headers: { 'Content-Type': AP }, body: move(from, evil) } }), expectStatus: 403 },
    { id: 'P6_move_no_did', direct: false, req: o => ({ url: `${o}/users/fran/inbox`, init: { method: 'POST', headers: { 'Content-Type': AP }, body: move(`${A.origin}/users/erin`, evil) } }) }
  ];

  const out = [];
  for (const c of cases) {
    for (const conc of levels) {
      for (const via of c.direct ? ['direct', 'proxy'] : ['proxy']) {
        const origin = via === 'direct' ? up.origin : proxyOrigin;
        const runs = [];
        for (let r = 0; r < reps; r++) {
          const s = new Sampler(px.pid); s.start();
          const res = await closedLoop({
            concurrency: conc, durationMs, warmupMs: 1000,
            makeRequest: () => c.req(origin),
            check: c.check, expectStatus: c.expectStatus
          }).catch(e => ({ error: e.message }));
          const proc = s.stop();
          runs.push({ ...res, proxyCpu: proc.cpuPercent, proxyRssPeakMB: proc.rssPeakMB });
        }
        const row = {
          case: c.id, via, concurrency: conc,
          throughput: summarize(runs.map(x => x.throughput), { ci: false }).p50,
          p50: summarize(runs.map(x => x.latencyMs.p50), { ci: false }).p50,
          p95: summarize(runs.map(x => x.latencyMs.p95), { ci: false }).p50,
          p99: summarize(runs.map(x => x.latencyMs.p99), { ci: false }).p50,
          errorRate: Math.max(...runs.map(x => x.errorRate)),
          proxyCpuPercent: via === 'proxy' ? summarize(runs.map(x => x.proxyCpu), { ci: false }).p50 : null,
          proxyRssPeakMB: via === 'proxy' ? Math.max(...runs.map(x => x.proxyRssPeakMB)) : null
        };
        out.push(row);
        console.error(`${c.id} ${via} c=${conc}: ${row.throughput.toFixed(0)} req/s p50 ${row.p50.toFixed(2)} p99 ${row.p99.toFixed(2)} err ${row.errorRate}`);
      }
    }
  }
  // A forged move must be answered 403, not counted as an error by status: check once.
  const forged = await fetch(`${proxyOrigin}/users/fran/inbox`, { method: 'POST', headers: { 'Content-Type': AP }, body: move(from, evil) });
  const valid = await fetch(`${proxyOrigin}/users/fran/inbox`, { method: 'POST', headers: { 'Content-Type': AP }, body: move(from, to) });
  const checks = { forgedStatus: forged.status, validStatus: valid.status };
  for (const n of [px, up, A, B]) await n.stop();
  return { results: out, checks };
}

module.exports = { run };
if (require.main === module) {
  const quick = process.argv.includes('--quick');
  run(quick ? { levels: [1, 16], durationMs: 1500, reps: 1 } : {}).then(r => console.log(JSON.stringify(require('./lib/stats').round(r), null, 1)));
}
