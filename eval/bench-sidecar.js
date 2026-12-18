// eval/bench-sidecar.js — the sidecar over real HTTP, one process per server.
//   E1 verify-move latency on a follower's server (first contact / normal / old server offline)
//   E2 verify-move throughput vs concurrency on one server, with CPU and memory
//   E3 "thundering herd": S follower servers verify the same move at once
//   E4 gossip: time for a new operation to reach every server (full mesh / sparse)
//   E5 storage: disk size and restart time vs number of identities
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Identity } = require('../lib/protocol');
const { Store } = require('../sidecar/store');
const { startNode, Sampler } = require('./lib/proc');
const { closedLoop } = require('./lib/load');
const { summarize } = require('./lib/stats');

const NODE = path.join(__dirname, 'fixtures', 'ap-node.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
const get = async url => (await fetch(url)).json();
const msSince = t => Number(process.hrtime.bigint() - t) / 1e6;

async function cluster(n, { delay = 0 } = {}) {
  const nodes = await Promise.all(Array.from({ length: n }, () => startNode(NODE, { BENCH_DELAY_MS: String(delay) })));
  return { nodes, async stop() { await Promise.all(nodes.map(x => x.stop())); } };
}
async function setPeers(node, peers) { await post(`${node.origin}/_bench/peers`, peers.map(p => p.origin)); }
async function fullMesh(nodes) { await Promise.all(nodes.map(n => setPeers(n, nodes.filter(o => o !== n)))); }

const doc = (id, st) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Person', attachment: st });

// Alice on A, with her statement published and her genesis on A's sidecar.
async function aliceOn(A, user) {
  const from = `${A.origin}/users/${user}`;
  const { identity } = Identity.create({ actor: from });
  await post(`${A.origin}/_bench/actor`, { user, doc: doc(from, [identity.identityStatement(from)]) });
  await post(`${A.origin}/amb/did/${encodeURIComponent(identity.did)}/ops`, { ops: identity.ops });
  return { identity, from };
}
// Alice moves to B: new actor doc on B, move op submitted to B (which gossips it).
async function moveTo(B, alice, user) {
  const to = `${B.origin}/users/${user}`;
  alice.identity.move(to);
  await post(`${B.origin}/_bench/actor`, { user, doc: doc(to, [alice.identity.identityStatement(to)]) });
  await post(`${B.origin}/amb/did/${encodeURIComponent(alice.identity.did)}/ops`, { ops: alice.identity.ops });
  alice.to = to;
  return alice;
}

// ---------------------------------------------------------------- E1
async function e1({ reps = 50, delays = [0, 25] } = {}) {
  const out = [];
  for (const delay of delays) {
    for (const mode of ['first_contact', 'normal', 'old_server_offline']) {
      const lat = []; let valid = 0;
      // Fresh A per rep only when we stop it; otherwise reuse the cluster.
      const c = await cluster(3, { delay });
      let [A, B, F] = c.nodes;
      await fullMesh([A, B, F]);
      for (let i = 0; i < reps; i++) {
        if (mode === 'old_server_offline' && i > 0) { A = await startNode(NODE, { BENCH_DELAY_MS: String(delay) }); await fullMesh([A, B, F]); }
        const alice = await aliceOn(A, `u${i}`);
        if (mode !== 'first_contact') await post(`${F.origin}/amb/actors/observe`, { id: alice.from });
        await moveTo(B, alice, `u${i}`);
        await sleep(20); // let gossip settle so we time verification, not propagation
        if (mode === 'old_server_offline') { await A.stop(); }
        const t = process.hrtime.bigint();
        const r = await post(`${F.origin}/amb/verify-move`, { did: alice.identity.did, from: alice.from, to: alice.to });
        lat.push(msSince(t));
        if (r.valid) valid++;
      }
      if (mode === 'old_server_offline') c.nodes[0] = { stop: async () => {} };
      await c.stop();
      out.push({ delayMsPerResponse: delay, mode, validRate: valid / reps, latencyMs: summarize(lat) });
      console.error(`E1 delay=${delay} ${mode}: p50 ${out.at(-1).latencyMs.p50.toFixed(1)}ms valid ${valid}/${reps}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- E2
async function e2({ levels = [1, 4, 16, 64, 128], durationMs = 8000, reps = 3 } = {}) {
  const out = [];
  const c = await cluster(3);
  const [A, B, F] = c.nodes;
  await fullMesh([A, B, F]);
  const alice = await aliceOn(A, 'alice');
  await post(`${F.origin}/amb/actors/observe`, { id: alice.from });
  await moveTo(B, alice, 'alice');
  await sleep(50);
  const body = JSON.stringify({ did: alice.identity.did, from: alice.from, to: alice.to });
  for (const conc of levels) {
    const runs = [];
    for (let r = 0; r < reps; r++) {
      await Promise.all([A, B, F].map(n => post(`${n.origin}/_bench/reset`, {})));
      const s = new Sampler(F.pid); s.start();
      const res = await closedLoop({
        concurrency: conc, durationMs, warmupMs: 1000,
        makeRequest: () => ({ url: `${F.origin}/amb/verify-move`, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body } }),
        check: (_, b) => b.includes('"valid":true')
      });
      const proc = s.stop();
      const ca = await get(`${A.origin}/_bench/counters`), cb = await get(`${B.origin}/_bench/counters`);
      runs.push({ ...res, follower: proc, originFetches: { A: ca, B: cb } });
    }
    const tp = runs.map(x => x.throughput);
    out.push({
      concurrency: conc,
      throughput: summarize(tp, { ci: false }),
      latencyP50: summarize(runs.map(x => x.latencyMs.p50), { ci: false }),
      latencyP95: summarize(runs.map(x => x.latencyMs.p95), { ci: false }),
      latencyP99: summarize(runs.map(x => x.latencyMs.p99), { ci: false }),
      errorRate: Math.max(...runs.map(x => x.errorRate)),
      followerCpuPercent: summarize(runs.map(x => x.follower.cpuPercent), { ci: false }).p50,
      followerRssPeakMB: Math.max(...runs.map(x => x.follower.rssPeakMB)),
      runs: runs.map(({ latencyMs, ...rest }) => ({ ...rest, latencyMs: { p50: latencyMs.p50, p95: latencyMs.p95, p99: latencyMs.p99 } }))
    });
    console.error(`E2 c=${conc}: ${tp.map(x => x.toFixed(0)).join('/')} req/s, p99 ${out.at(-1).latencyP99.p50.toFixed(1)}ms`);
  }
  await c.stop();
  return out;
}

// ---------------------------------------------------------------- E3
async function e3({ sizes = [1, 4, 16, 32], delays = [0, 25], reps = 5 } = {}) {
  const out = [];
  for (const delay of delays) {
    for (const S of sizes) {
      const c = await cluster(2 + S, { delay });
      const [A, B, ...Fs] = c.nodes;
      // Realistic topology: follower servers know A and B (they federate with them), not each other.
      await setPeers(A, [B]); await setPeers(B, [A]);
      await Promise.all(Fs.map(f => setPeers(f, [A, B])));
      const all = [], valid = [], originLoad = [], counters = [];
      for (let r = 0; r < reps; r++) {
        const alice = await aliceOn(A, `h${r}`);
        await Promise.all(Fs.map(f => post(`${f.origin}/amb/actors/observe`, { id: alice.from })));
        await moveTo(B, alice, `h${r}`);
        await sleep(20);
        await Promise.all([A, B].map(n => post(`${n.origin}/_bench/reset`, {})));
        const t0 = process.hrtime.bigint();
        const per = await Promise.all(Fs.map(async f => {
          const t = process.hrtime.bigint();
          const res = await post(`${f.origin}/amb/verify-move`, { did: alice.identity.did, from: alice.from, to: alice.to });
          return { ms: msSince(t), valid: res.valid };
        }));
        all.push(msSince(t0));
        valid.push(per.filter(p => p.valid).length / S);
        per.forEach(p => originLoad.push(p.ms));
        const ca = await get(`${A.origin}/_bench/counters`), cb = await get(`${B.origin}/_bench/counters`);
        counters.push({ A: ca, B: cb });
      }
      await c.stop();
      out.push({
        delayMsPerResponse: delay, followerServers: S,
        allVerifiedMs: summarize(all, { ci: false }),
        perServerMs: summarize(originLoad, { ci: false }),
        validRate: Math.min(...valid),
        requestsToOldServer: counters[0].A, requestsToNewServer: counters[0].B
      });
      console.error(`E3 delay=${delay} S=${S}: all verified p50 ${out.at(-1).allVerifiedMs.p50.toFixed(1)}ms`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- E4
function sparsePeers(n, k, seed = 7) {
  // Ring (guarantees connectivity) plus random extra links up to degree ~k.
  let s = seed; const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const adj = Array.from({ length: n }, () => new Set());
  for (let i = 0; i < n; i++) { adj[i].add((i + 1) % n); adj[(i + 1) % n].add(i); }
  for (let i = 0; i < n; i++) while (adj[i].size < Math.min(k, n - 1)) { const j = Math.floor(rnd() * n); if (j !== i) { adj[i].add(j); adj[j].add(i); } }
  return adj.map(x => [...x]);
}

async function e4({ sizes = [4, 8, 16, 32], delays = [0, 25], reps = 10 } = {}) {
  const out = [];
  for (const delay of delays) {
    for (const N of sizes) {
      for (const topology of ['full_mesh', 'sparse_k3']) {
        if (topology === 'sparse_k3' && N <= 4) continue;
        const c = await cluster(N, { delay });
        const nodes = c.nodes;
        if (topology === 'full_mesh') await fullMesh(nodes);
        else { const adj = sparsePeers(N, 3); await Promise.all(nodes.map((n, i) => setPeers(n, adj[i].map(j => nodes[j])))); }
        const times = [], msgs = [], coverage = [];
        for (let r = 0; r < reps; r++) {
          const { identity } = Identity.create({ actor: `${nodes[0].origin}/users/g${r}` });
          identity.move(`https://elsewhere.example/users/g${r}`);
          await Promise.all(nodes.map(n => post(`${n.origin}/_bench/reset`, {})));
          const enc = encodeURIComponent(identity.did);
          const t = process.hrtime.bigint();
          await post(`${nodes[0].origin}/amb/did/${enc}/ops`, { ops: identity.ops });
          const pending = new Set(nodes.slice(1));
          while (pending.size) {
            await Promise.all([...pending].map(async n => {
              const ops = await fetch(`${n.origin}/amb/did/${enc}/log`, { headers: { 'x-bench': '1' } }).then(x => x.json());
              if (ops.length === identity.ops.length) pending.delete(n);
            }));
            if (msSince(t) > 5000) break;
            if (pending.size) await sleep(5);
          }
          coverage.push((N - 1 - pending.size) / (N - 1));
          if (pending.size === 0) times.push(msSince(t));
          await sleep(200 + delay * 4); // let stragglers finish before counting
          const counts = await Promise.all(nodes.map(n => get(`${n.origin}/_bench/counters`)));
          msgs.push(counts.reduce((a, x) => a + x.opsPost, 0));
        }
        await c.stop();
        out.push({ delayMsPerResponse: delay, servers: N, topology, reachedAllMs: times.length ? summarize(times, { ci: false }) : null, runsReachingAll: `${times.length}/${reps}`, meanCoverage: coverage.reduce((a, b) => a + b, 0) / coverage.length, opsPostsPerUpdate: summarize(msgs, { ci: false }).p50 });
        console.error(`E4 delay=${delay} N=${N} ${topology}: ${out.at(-1).reachedAllMs ? out.at(-1).reachedAllMs.p50.toFixed(1) : '-'}ms, reached all ${out.at(-1).runsReachingAll}, ${out.at(-1).opsPostsPerUpdate} pushes`);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- E5
async function e5({ sizes = [1000, 10000, 30000] } = {}) {
  const out = [];
  for (const I of sizes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amb-store-'));
    let store = new Store(dir);
    const t = process.hrtime.bigint();
    for (let i = 0; i < I; i++) {
      const { identity } = Identity.create({ actor: `https://a.example/users/u${i}` });
      identity.move(`https://b.example/users/u${i}`);
      const st = identity.identityStatement(`https://a.example/users/u${i}`);
      await store.addOps(identity.did, identity.ops);
      await store.rememberActor(doc(`https://a.example/users/u${i}`, [st]));
    }
    await store.flush();
    const ingestMs = msSince(t);
    const bytes = fs.readdirSync(dir).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0);
    const heap0 = process.memoryUsage().heapUsed;
    store = null; global.gc && global.gc();
    const t2 = process.hrtime.bigint();
    const reopened = new Store(dir);
    const loadMs = msSince(t2);
    const known = reopened.knownDids ? reopened.knownDids().length : null;
    out.push({ identities: I, opsPerIdentity: 2, diskMB: bytes / 2 ** 20, bytesPerIdentity: bytes / I, ingestPerIdentityMs: ingestMs / I, restartLoadMs: loadMs, knownAfterRestart: known });
    console.error(`E5 I=${I}: ${(bytes / 2 ** 20).toFixed(1)} MB, restart ${loadMs.toFixed(0)}ms`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

module.exports = { e1, e2, e3, e4, e5 };
if (require.main === module) {
  const which = process.argv[2];
  const quick = process.argv.includes('--quick');
  const q = quick ? { e1: { reps: 5, delays: [0] }, e2: { levels: [1, 16], durationMs: 2000, reps: 1 }, e3: { sizes: [1, 4], delays: [0], reps: 2 }, e4: { sizes: [4, 8], delays: [0], reps: 3 }, e5: { sizes: [200] } } : {};
  module.exports[which](q[which]).then(r => console.log(JSON.stringify(require('./lib/stats').round(r), null, 1)));
}
