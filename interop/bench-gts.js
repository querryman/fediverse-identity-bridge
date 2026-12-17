// interop/bench-gts.js — measurements against real, unmodified GoToSocial
// servers behind the proxy (run inside the compose network, like run-gts.js).
//   G1 overhead of the proxy on real requests: straight to GoToSocial vs through the proxy
//   G2 end-to-end migration time for an account with N followers, DID-bound
//      (verified by the proxy) vs no DID (passed through)
//
//   sudo docker compose -f interop/docker-compose.yml up -d
//   sudo docker compose -f interop/docker-compose.yml run --rm --name amb-runner runner node interop/bench-gts.js
const http = require('http');
const { Identity } = require('../lib/protocol');
const { summarize, round } = require('../eval/lib/stats');
const g = require('./run-gts');

const FOLLOWERS = Number(process.env.BENCH_FOLLOWERS || 20);
const REPS = Number(process.env.BENCH_REPS || 3);
const DURATION = Number(process.env.BENCH_DURATION_MS || 8000);

// Signed GETs (GoToSocial refuses unsigned actor fetches). Benchmark-only:
// borrow f.test's proxy instance-actor key, which f.test serves at /amb/actor.
let signer = null;
async function loadSigner() {
  const c = await g.dockerApi('POST', `/containers/${process.env.COMPOSE_PROJECT || 'interop'}-proxy-f-1/exec`, { Cmd: ['cat', '/tmp/amb/instance-actor-key.pem'], AttachStdout: true });
  const raw = Buffer.from((await g.dockerApi('POST', `/exec/${JSON.parse(c.body).Id}/start`, { Detach: false, Tty: true })).body, 'latin1').toString();
  const key = require('crypto').createPrivateKey(raw.slice(raw.indexOf('-----BEGIN')));
  const keyId = 'http://f.test/amb/actor#main-key';
  signer = (hostHeader, path) => {
    const date = new Date().toUTCString();
    const sig = require('crypto').sign('sha256', Buffer.from(`(request-target): get ${path}\nhost: ${hostHeader}\ndate: ${date}`), key).toString('base64');
    return { Date: date, Signature: `keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) host date",signature="${sig}"` };
  };
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
function hit({ host, port, path, hostHeader, headers = {} }) {
  return new Promise(resolve => {
    const t = process.hrtime.bigint();
    const sigH = headers.sign && signer ? signer(hostHeader, path) : {};
    const { sign, ...rest } = headers;
    const r = http.request({ host, port, path, agent, headers: { Host: hostHeader, 'User-Agent': 'amb-bench/1', ...rest, ...sigH } }, res => {
      res.resume(); res.on('end', () => resolve({ ok: res.statusCode < 400, ms: Number(process.hrtime.bigint() - t) / 1e6 }));
    });
    r.on('error', () => resolve({ ok: false, ms: Number(process.hrtime.bigint() - t) / 1e6 }));
    r.end();
  });
}
async function loop(target, concurrency) {
  const lat = []; let errors = 0;
  const warmEnd = Date.now() + 1000, end = warmEnd + DURATION;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (Date.now() < end) {
      const rec = Date.now() >= warmEnd;
      const r = await hit(target);
      if (rec) { lat.push(r.ms); if (!r.ok) errors++; }
    }
  }));
  const s = summarize(lat, { ci: false });
  return { concurrency, throughput: (lat.length - errors) / (DURATION / 1000), errorRate: errors / lat.length, p50: s.p50, p95: s.p95, p99: s.p99 };
}

async function g1(alice) {
  const AP = { Accept: 'application/activity+json', sign: true };
  await loadSigner();
  // Make sure f.test's instance actor exists (it is created on first use) and GTS-A knows it.
  await fetch('http://f.test/amb/actors/observe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'http://a.test/users/alice' }) });
  const probe = await hit({ host: 'gts-a', port: 8080, path: '/users/alice', hostHeader: 'a.test', headers: AP });
  console.log(`signed actor GET probe ok=${probe.ok}`);
  const cases = [
    { id: 'actor_get', path: '/users/alice', headers: AP },
    { id: 'webfinger', path: '/.well-known/webfinger?resource=acct:alice@a.test' },
    { id: 'instance_api', path: '/api/v1/instance' }
  ];
  const out = [];
  for (const c of cases) for (const conc of [1, 16]) for (const via of ['direct', 'proxy']) {
    const target = via === 'direct' ? { host: 'gts-a', port: 8080 } : { host: 'a.test', port: 80 };
    const runs = [];
    for (let r = 0; r < REPS; r++) runs.push(await loop({ ...target, path: c.path, hostHeader: 'a.test', headers: c.headers }, conc));
    const med = k => summarize(runs.map(x => x[k]), { ci: false }).p50;
    out.push({ case: c.id, via, concurrency: conc, throughput: med('throughput'), p50: med('p50'), p95: med('p95'), p99: med('p99'), errorRate: Math.max(...runs.map(x => x.errorRate)) });
    console.log(`G1 ${c.id} ${via} c=${conc}: ${out.at(-1).throughput.toFixed(0)} req/s p50 ${out.at(-1).p50.toFixed(2)}ms`);
  }
  return out;
}

async function followersOf(acct) {
  const list = await g.api(acct, `/api/v1/accounts/${acct.id}/followers?limit=80`);
  return list.length;
}

async function g2(fans) {
  const out = [];
  for (let r = 0; r < REPS; r++) {
    for (const kind of ['did', 'no_did']) {
      const src = await g.createAccount('a', `src${kind.replace('_', '')}${r}`);
      const dst = await g.createAccount('b', `dst${kind.replace('_', '')}${r}`);
      let identity = null;
      if (kind === 'did') {
        ({ identity } = Identity.create({ actor: src.actor }));
        await g.setDidField(src, identity.did);
        await g.publishIdentity(src, identity);
      }
      for (const fan of fans) {
        const acc = await g.resolveRemote(fan, `@${src.username}@a.test`);
        await g.api(fan, `/api/v1/accounts/${acc.id}/follow`, { method: 'POST' });
      }
      await g.waitUntil(async () => (await followersOf(src)) === fans.length, 60000, 500);
      // Let F's proxy observe the source (it does so from passing traffic).
      await g.sleep(1500);
      if (kind === 'did') {
        identity.move(dst.actor);
        await g.setDidField(dst, identity.did);
        await g.publishIdentity(dst, identity);
      }
      const t0 = Date.now();
      await g.gtsMove(src, dst);
      const tApi = Date.now() - t0;
      let done = false;
      while (Date.now() - t0 < 120000) {
        if ((await followersOf(dst)) === fans.length) { done = true; break; }
        await g.sleep(200);
      }
      const ms = Date.now() - t0;
      out.push({ rep: r, kind, followers: fans.length, completed: done, moveApiMs: tApi, allFollowersMovedMs: ms });
      console.log(`G2 rep ${r} ${kind}: ${done ? 'all' : 'NOT all'} ${fans.length} followers moved in ${ms} ms`);
    }
  }
  const sum = k => { const xs = out.filter(x => x.kind === k && x.completed).map(x => x.allFollowersMovedMs); return xs.length ? summarize(xs, { ci: false }) : null; };
  return { runs: out, summary: { did: sum('did'), no_did: sum('no_did') } };
}

async function main() {
  for (const h of ['a', 'b', 'f']) {
    const ok = await g.waitUntil(async () => (await fetch(`http://${h}.test/api/v1/instance`)).ok, 120000, 1000);
    if (!ok) throw new Error(`${h}.test not ready`);
  }
  console.log(`creating ${FOLLOWERS} follower accounts on f.test…`);
  const alice = await g.createAccount('a', 'alice');
  const fans = [];
  if (!process.env.G1_ONLY) for (let i = 0; i < FOLLOWERS; i++) fans.push(await g.createAccount('f', `fan${i}`));
  const res = { followers: FOLLOWERS, reps: REPS, durationMs: DURATION, g1: await g1(alice), g2: process.env.G1_ONLY ? null : await g2(fans) };
  console.log('RESULTS_JSON ' + JSON.stringify(round(res)));
  process.exit(0);
}
main().catch(e => { console.error('ERROR', e.stack || e.message); process.exit(2); });
