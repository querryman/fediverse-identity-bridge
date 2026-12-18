// eval/bench-flood.js — a flood of forged Moves against one server's proxy,
// while ordinary traffic and one genuine Move keep coming.
//   attacker: `concurrency` workers sending forged Moves of a DID-bound account
//             (all from one sending server, i.e. one HTTP-signature keyId)
//   bystander: actor GETs at concurrency 1 (normal federation traffic)
//   genuine:  a real Move of the attacked account, and of another account, every 2.5 s
//             (below the per-account limit, as a real Move arrives once)
// Run with the proxy's "before" profile (phase 4: no caches or limits) and "after".
const net = require('net');
const path = require('path');
const { Identity } = require('../lib/protocol');
const { startNode, Sampler } = require('./lib/proc');
const { summarize } = require('./lib/stats');

const F = p => path.join(__dirname, 'fixtures', p);
const AP = 'application/activity+json';
const post = async (url, body, headers = {}) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.text() }; };
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const doc = (id, st) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Person', attachment: st });

async function once({ profile, concurrency, sameTarget, rotateKeys = false, durationMs }) {
  const [pPort, uPort] = [await freePort(), await freePort()];
  const proxyOrigin = `http://127.0.0.1:${pPort}`;
  const up = await startNode(F('upstream.js'), { PORT: String(uPort), PUBLIC_ORIGIN: proxyOrigin });
  const A = await startNode(F('ap-node.js'), { BENCH_PROFILE: 'after-nolimit' });
  const B = await startNode(F('ap-node.js'), { BENCH_PROFILE: 'after-nolimit' });
  const px = await startNode(F('proxy-node.js'), { PORT: String(pPort), AMB_UPSTREAM: up.origin, AMB_PEERS: [A.origin, B.origin].join(','), BENCH_PROFILE: profile });
  await post(`${up.origin}/_bench/user`, { user: 'fran' });

  // alice@A is followed by fran; she will genuinely move to B.
  const from = `${A.origin}/users/alice`, to = `${B.origin}/users/alice`;
  const { identity: alice } = Identity.create({ actor: from });
  await post(`${A.origin}/_bench/actor`, { user: 'alice', doc: doc(from, [alice.identityStatement(from)]) });
  await post(`${A.origin}/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
  await post(`${proxyOrigin}/users/fran/inbox`, { type: 'Follow', actor: from, object: `${proxyOrigin}/users/fran` }, { 'Content-Type': AP });
  alice.move(to);
  await post(`${B.origin}/_bench/actor`, { user: 'alice', doc: doc(to, [alice.identityStatement(to)]) });
  await post(`${B.origin}/amb/did/${encodeURIComponent(alice.did)}/ops`, { ops: alice.ops });
  // bob@A, followed too, also genuinely moving to B (not the attacker's target).
  const bFrom = `${A.origin}/users/bob`, bTo = `${B.origin}/users/bob`;
  const { identity: bob } = Identity.create({ actor: bFrom });
  await post(`${A.origin}/_bench/actor`, { user: 'bob', doc: doc(bFrom, [bob.identityStatement(bFrom)]) });
  await post(`${A.origin}/amb/did/${encodeURIComponent(bob.did)}/ops`, { ops: bob.ops });
  await post(`${proxyOrigin}/users/fran/inbox`, { type: 'Follow', actor: bFrom, object: `${proxyOrigin}/users/fran` }, { 'Content-Type': AP });
  bob.move(bTo);
  await post(`${B.origin}/_bench/actor`, { user: 'bob', doc: doc(bTo, [bob.identityStatement(bTo)]) });
  await post(`${B.origin}/amb/did/${encodeURIComponent(bob.did)}/ops`, { ops: bob.ops });
  await post(`${B.origin}/_bench/actor`, { user: 'mallory', doc: doc(`${B.origin}/users/mallory`, []) });
  await new Promise(r => setTimeout(r, 300));

  const move = (object, target) => JSON.stringify({ type: 'Move', actor: object, object, target });
  const end = Date.now() + 1000 + durationMs, recFrom = Date.now() + 1000;
  const attack = { sent: 0, statuses: {}, forgedForwarded: 0 };
  const bystander = [], genuine = [], genuineOther = [];
  let n = 0;
  const s = new Sampler(px.pid);
  setTimeout(() => s.start(), 1000);

  const attacker = async () => {
    while (Date.now() < end) {
      const target = sameTarget ? `${B.origin}/users/mallory` : `${B.origin}/users/m${n++}`;
      let st = 0;
      try {
        const r = await fetch(`${proxyOrigin}/users/fran/inbox`, { method: 'POST', headers: { 'Content-Type': AP, Signature: `keyId="https://${rotateKeys ? `a${n}.attacker.example` : 'attacker.example'}/actor#main-key",signature="x"` }, body: move(from, target) });
        await r.arrayBuffer(); st = r.status;
      } catch { st = 'err'; }
      if (Date.now() >= recFrom) { attack.sent++; attack.statuses[st] = (attack.statuses[st] || 0) + 1; if (st === 202) attack.forgedForwarded++; }
    }
  };
  const reader = async () => {
    while (Date.now() < end) {
      const t = process.hrtime.bigint();
      const r = await fetch(`${proxyOrigin}/users/fran`, { headers: { Accept: AP } }).catch(() => null);
      if (r) await r.arrayBuffer();
      if (Date.now() >= recFrom) bystander.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
  };
  const mover = (mFrom, mTo, list) => async () => {
    await new Promise(r => setTimeout(r, 1000));
    while (Date.now() < end) {
      const t = process.hrtime.bigint();
      const r = await fetch(`${proxyOrigin}/users/fran/inbox`, { method: 'POST', headers: { 'Content-Type': AP, Signature: `keyId="${B.origin}/actor#main-key",signature="x"` }, body: move(mFrom, mTo) }).catch(() => null);
      if (r) await r.arrayBuffer();
      list.push({ ms: Number(process.hrtime.bigint() - t) / 1e6, status: r ? r.status : 'err' });
      await new Promise(r2 => setTimeout(r2, 2500));
    }
  };
  await Promise.all([...Array.from({ length: concurrency }, attacker), reader(), mover(from, to, genuine)(), mover(bFrom, bTo, genuineOther)()]);
  const proc = s.stop();
  for (const x of [px, up, A, B]) await x.stop();
  const secs = durationMs / 1000;
  return {
    profile, attackerConcurrency: concurrency, sameTarget, rotateKeys,
    attackerRequestsPerSec: attack.sent / secs, attackerStatuses: attack.statuses, forgedMovesForwarded: attack.forgedForwarded,
    proxyCpuPercent: proc.cpuPercent, proxyRssPeakMB: proc.rssPeakMB,
    bystanderGetMs: summarize(bystander, { ci: false }),
    genuineMove: { attempts: genuine.length, accepted: genuine.filter(g => g.status === 202).length, statuses: [...new Set(genuine.map(g => g.status))], ms: summarize(genuine.map(g => g.ms), { ci: false }) },
    otherAccountMove: { attempts: genuineOther.length, accepted: genuineOther.filter(g => g.status === 202).length, statuses: [...new Set(genuineOther.map(g => g.status))], ms: summarize(genuineOther.map(g => g.ms), { ci: false }) }
  };
}

async function run({ durationMs = 10000, reps = 3, concurrency = 32 } = {}) {
  const out = [];
  const variants = [{ sameTarget: true }, { sameTarget: false }, { sameTarget: false, rotateKeys: true }];
  for (const v of variants) for (const profile of ['before', 'after']) {
    const { sameTarget, rotateKeys = false } = v;
    const runs = [];
    for (let r = 0; r < reps; r++) runs.push(await once({ profile, concurrency, sameTarget, rotateKeys, durationMs }));
    const med = f => summarize(runs.map(f), { ci: false }).p50;
    const row = {
      profile, sameTarget, rotateKeys, attackerConcurrency: concurrency, reps,
      attackerRequestsPerSec: med(x => x.attackerRequestsPerSec),
      attackerStatuses: runs[0].attackerStatuses,
      forgedMovesForwarded: Math.max(...runs.map(x => x.forgedMovesForwarded)),
      proxyCpuPercent: med(x => x.proxyCpuPercent),
      bystanderGetP50: med(x => x.bystanderGetMs.p50), bystanderGetP99: med(x => x.bystanderGetMs.p99),
      genuineMoveAccepted: `${runs.reduce((a, x) => a + x.genuineMove.accepted, 0)}/${runs.reduce((a, x) => a + x.genuineMove.attempts, 0)}`,
      genuineMoveStatuses: [...new Set(runs.flatMap(x => x.genuineMove.statuses))],
      genuineMoveP50: med(x => x.genuineMove.ms.p50), genuineMoveP99: med(x => x.genuineMove.ms.p99),
      otherMoveAccepted: `${runs.reduce((a, x) => a + x.otherAccountMove.accepted, 0)}/${runs.reduce((a, x) => a + x.otherAccountMove.attempts, 0)}`,
      otherMoveStatuses: [...new Set(runs.flatMap(x => x.otherAccountMove.statuses))],
      otherMoveP50: med(x => x.otherAccountMove.ms.p50), otherMoveP99: med(x => x.otherAccountMove.ms.p99)
    };
    out.push(row);
    console.error(`FLOOD ${profile} same=${sameTarget} rotate=${rotateKeys}: attacker ${row.attackerRequestsPerSec.toFixed(0)}/s ${JSON.stringify(row.attackerStatuses)}, cpu ${row.proxyCpuPercent.toFixed(0)}%, GET p99 ${row.bystanderGetP99.toFixed(1)}, victim ${row.genuineMoveAccepted} ${row.genuineMoveStatuses} p50 ${row.genuineMoveP50.toFixed(1)}, other ${row.otherMoveAccepted} p50 ${row.otherMoveP50.toFixed(1)}`);
  }
  return out;
}

module.exports = { run, once };
if (require.main === module) run(process.argv.includes('--quick') ? { durationMs: 3000, reps: 1 } : {}).then(r => console.log(JSON.stringify(require('./lib/stats').round(r), null, 1)));
