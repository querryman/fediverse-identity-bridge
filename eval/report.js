// eval/report.js — turn results.json into REPORT.md (tables only; the
// interpretation lives in docs/EVALUATION.md).
const fs = require('fs');
const path = require('path');

const f = (x, d = 2) => (x === null || x === undefined || Number.isNaN(x) ? '–' : typeof x === 'number' ? x.toFixed(d) : String(x));
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');

function render(res) {
  const L = [];
  const e = res.environment;
  L.push(`# Evaluation results${res.quick ? ' (quick run, not for citation)' : ''}`, '');
  L.push(`${e.date} · Node ${e.node} · ${e.cpu} · ${e.cores} cores · ${e.memGB} GB · ${e.platform} · commit ${e.commit}${e.dirty ? ' (uncommitted changes)' : ''}`, '');
  L.push('All latencies in milliseconds. pXX = percentile. CI = bootstrap 95% confidence interval of the median.', '');

  const m = res.micro;
  if (m) {
    L.push('## M. Cryptographic building blocks (one core, in-process)', '');
    L.push(table(['Operation', 'p50', 'p50 CI', 'p99', 'n'], [
      ['Ed25519 key pair', m.keygen], ['JCS of an actor document', m.jcs_actor_doc], ['Data Integrity proof: sign', m.proof_sign],
      ['Data Integrity proof: verify', m.proof_verify], ['Identity statement: create', m.statement_create]
    ].map(([n, s]) => [n, f(s.p50, 3), `${f(s.p50_ci95[0], 3)}–${f(s.p50_ci95[1], 3)}`, f(s.p99, 3), s.n])), '');
    L.push('### Verification cost vs history length', '');
    L.push(table(['Moves', 'Ops', 'Log size (KB)', 'resolveLog p50', 'verifyMove p50', 'verifyMove p99', 'µs per op'],
      m.chain.map(c => [c.moves, c.ops, f(c.logBytes / 1024, 1), f(c.resolveMs.p50), f(c.verifyMoveMs.p50), f(c.verifyMoveMs.p99), f(c.verifyMovePerOpUs, 0)])), '');
    L.push(`Sizes: genesis ${m.sizes.genesisBytes} B, move op ${m.sizes.moveOpBytes} B, identity statement ${m.sizes.statementBytes} B. 64 moves with a key rotation every 4: verifyMove p50 ${f(m.chain_with_rotations.verifyMoveMs.p50)} ms (valid: ${m.chain_with_rotations.valid}).`, '');
  }

  const s = res.security;
  if (s) {
    L.push('## S. Security', '');
    L.push(table(['', 'Attacks tried', 'Attacks that succeeded'], [
      ['Thesis bridge (bridge.js)', s.attackSuites.legacy.attacks, s.attackSuites.legacy.succeeded],
      ['Protocol v2', s.attackSuites.v2.attackTests, s.attackSuites.v2.attacksSucceeded]
    ]), '');
    L.push('Mutation fuzzing: one random change to a signed value in an otherwise valid migration; a correct verifier must reject every one.', '');
    L.push(table(['Verifier', 'Mutated inputs', 'Wrongly accepted', 'False acceptance rate'], [
      ['Protocol v2 (verifyMove)', s.fuzz.v2.trials, s.fuzz.v2.accepted, f(s.fuzz.v2.falseAcceptanceRate * 100, 3) + '%'],
      ['Thesis credential (lib/vc.js)', s.fuzz.legacy.trials, s.fuzz.legacy.accepted, f(s.fuzz.legacy.falseAcceptanceRate * 100, 3) + '%'],
      ['NFIB credential (canonicaliser bug)', s.fuzz.nfib.trials, s.fuzz.nfib.accepted, f(s.fuzz.nfib.falseAcceptanceRate * 100, 2) + '%']
    ]), '');
    if (s.fuzz.nfib.credentialSubjectMutations) L.push(`NFIB: ${s.fuzz.nfib.credentialSubjectAccepted} of ${s.fuzz.nfib.credentialSubjectMutations} changes to credentialSubject (oldActor/newActor) were accepted.`, '');
  }

  if (res.e1_verify_latency) {
    L.push('## E1. Move verification on a follower\'s server (separate processes, real HTTP)', '');
    L.push('"Delay" is added to every HTTP response of every server to stand in for network latency.', '');
    L.push(table(['Delay per response', 'Case', 'p50', 'p50 CI', 'p95', 'p99', 'Valid', 'n'],
      res.e1_verify_latency.map(r => [`${r.delayMsPerResponse} ms`, r.mode.replace(/_/g, ' '), f(r.latencyMs.p50), `${f(r.latencyMs.p50_ci95[0])}–${f(r.latencyMs.p50_ci95[1])}`, f(r.latencyMs.p95), f(r.latencyMs.p99), `${f(r.validRate * 100, 0)}%`, r.latencyMs.n])), '');
  }
  if (res.e2_verify_throughput) {
    L.push('## E2. Verification throughput on one server', '');
    L.push(table(['Concurrency', 'Req/s (median of runs)', 'p50', 'p95', 'p99', 'Errors', 'CPU %', 'Peak RSS MB'],
      res.e2_verify_throughput.map(r => [r.concurrency, f(r.throughput.p50, 0), f(r.latencyP50.p50), f(r.latencyP95.p50), f(r.latencyP99.p50), `${f(r.errorRate * 100, 1)}%`, f(r.followerCpuPercent, 0), f(r.followerRssPeakMB, 0)])), '');
  }
  if (res.e3_herd) {
    L.push('## E3. Many follower servers verify the same move at once', '');
    L.push(table(['Delay', 'Follower servers', 'All verified p50', 'Per-server p95', 'Valid', 'Log fetches at old server', 'Log fetches at new server'],
      res.e3_herd.map(r => [`${r.delayMsPerResponse} ms`, r.followerServers, f(r.allVerifiedMs.p50), f(r.perServerMs.p95), `${f(r.validRate * 100, 0)}%`, r.requestsToOldServer.logGet, r.requestsToNewServer.logGet])), '');
  }
  if (res.e4_gossip) {
    L.push('## E4. Gossip: time until every server has a new operation', '');
    L.push(table(['Delay', 'Servers', 'Topology', 'p50', 'p95', 'Pushes per update'],
      res.e4_gossip.map(r => [`${r.delayMsPerResponse} ms`, r.servers, r.topology.replace('_', ' '), f(r.reachedAllMs.p50), f(r.reachedAllMs.p95), r.opsPostsPerUpdate])), '');
  }
  if (res.e5_storage) {
    L.push('## E5. Storage', '');
    L.push(table(['Identities', 'Disk MB', 'Bytes per identity', 'Restart load ms'],
      res.e5_storage.map(r => [r.identities, f(r.diskMB, 1), f(r.bytesPerIdentity, 0), f(r.restartLoadMs, 0)])), '');
  }
  if (res.proxy) {
    L.push('## P. Drop-in proxy overhead (stand-in upstream)', '');
    L.push(table(['Request', 'Via', 'Concurrency', 'Req/s', 'p50', 'p99', 'Errors', 'Proxy CPU %'],
      res.proxy.results.map(r => [r.case, r.via, r.concurrency, f(r.throughput, 0), f(r.p50), f(r.p99), `${f(r.errorRate * 100, 1)}%`, r.proxyCpuPercent === null ? '' : f(r.proxyCpuPercent, 0)])), '');
    L.push(`Checks: forged Move answered ${res.proxy.checks.forgedStatus}, valid Move answered ${res.proxy.checks.validStatus}.`, '');
  }
  const g = res.gotosocial;
  if (g) {
    L.push('## G. Real GoToSocial 0.22.6 servers in Docker', '');
    L.push(table(['Request', 'Via', 'Concurrency', 'Req/s', 'p50', 'p99', 'Errors'],
      g.g1.map(r => [r.case, r.via, r.concurrency, f(r.throughput, 0), f(r.p50), f(r.p99), `${f(r.errorRate * 100, 1)}%`])), '');
    if (g.g2) {
      L.push(`Migration of an account with ${g.followers} followers (time from the move request until the new account has every follower):`, '');
      L.push(table(['Account', 'Runs completed', 'p50 ms', 'min', 'max'],
        ['did', 'no_did'].map(k => { const s2 = g.g2.summary[k]; const n = g.g2.runs.filter(x => x.kind === k); return [k === 'did' ? 'DID-bound (verified by proxy)' : 'No DID (passed through)', `${n.filter(x => x.completed).length}/${n.length}`, s2 ? f(s2.p50, 0) : '–', s2 ? f(s2.min, 0) : '–', s2 ? f(s2.max, 0) : '–']; })), '');
    }
  }
  return L.join('\n');
}

function write(dir, res) { fs.writeFileSync(path.join(dir, 'REPORT.md'), render(res)); }
module.exports = { render, write };
if (require.main === module) { const dir = process.argv[2]; write(dir, JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'))); }
