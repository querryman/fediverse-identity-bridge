// eval/report-hardening.js — tables for run-hardening.js results.
const fs = require('fs');
const path = require('path');
const f = (x, d = 1) => (x === null || x === undefined || Number.isNaN(x) ? '–' : typeof x === 'number' ? x.toFixed(d) : String(x));
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');

function render(res) {
  const e = res.environment, L = [];
  L.push(`# Load protection: before and after${res.quick ? ' (quick run, not for citation)' : ''}`, '');
  L.push(`${e.date} · Node ${e.node} · ${e.cpu} · ${e.cores} cores · commit ${e.commit}${e.dirty ? ' (uncommitted changes)' : ''}`, '');
  L.push('"before" is the phase 4 behaviour (no caches, no limits, gossip to every peer); "after" is the new default. Latencies in ms.', '');
  if (res.flood) {
    L.push('## Flood of forged Moves at one server (32 attacker connections)', '');
    L.push('Alongside the flood: actor GETs (bystander), a genuine Move of the attacked account and of another account, each every 2.5 s.', '');
    L.push(table(['Attack', 'Profile', 'Attacker req/s answered', 'Answers', 'Forged forwarded', 'Proxy CPU %', 'Bystander GET p50 / p99', 'Attacked account: genuine Moves accepted', 'Other account: accepted', 'Other account p50 / p99'],
      res.flood.map(r => [
        r.sameTarget ? 'same forged target' : r.rotateKeys ? 'new target and new sender name each time' : 'new target each time',
        r.profile, f(r.attackerRequestsPerSec, 0), Object.entries(r.attackerStatuses).map(([k, v]) => `${k}: ${v}`).join(', '), r.forgedMovesForwarded, f(r.proxyCpuPercent, 0),
        `${f(r.bystanderGetP50, 2)} / ${f(r.bystanderGetP99, 1)}`, `${r.genuineMoveAccepted} (${r.genuineMoveStatuses.join(', ')})`, `${r.otherMoveAccepted} (${r.otherMoveStatuses.join(', ')})`, `${f(r.otherMoveP50)} / ${f(r.otherMoveP99)}`
      ])), '');
  }
  if (res.e2_before) {
    L.push('## Verification throughput, same valid move repeatedly (one server)', '');
    const rows = [];
    for (const p of ['before', 'after-nolimit']) for (const r of res[`e2_${p}`]) rows.push([p === 'before' ? 'before' : 'after', r.concurrency, f(r.throughput.p50, 0), f(r.latencyP50.p50), f(r.latencyP99.p50), f(r.followerCpuPercent, 0)]);
    L.push(table(['Profile', 'Concurrency', 'Req/s', 'p50', 'p99', 'CPU %'], rows), '');
  }
  if (res.e1_before) {
    L.push('## Move verification latency on a follower\'s server', '');
    const rows = [];
    for (const p of ['before', 'after-nolimit']) for (const r of res[`e1_${p}`]) rows.push([p === 'before' ? 'before' : 'after', `${r.delayMsPerResponse} ms`, r.mode.replace(/_/g, ' '), f(r.latencyMs.p50), f(r.latencyMs.p99), `${f(r.validRate * 100, 0)}%`]);
    L.push(table(['Profile', 'Delay', 'Case', 'p50', 'p99', 'Valid'], rows), '');
  }
  if (res.e4_before) {
    L.push('## Gossip', '');
    const rows = [];
    for (const p of ['before', 'after-nolimit']) for (const r of res[`e4_${p}`]) rows.push([p === 'before' ? 'before' : 'after', `${r.delayMsPerResponse} ms`, r.servers, r.topology.replace('_', ' '), r.reachedAllMs ? f(r.reachedAllMs.p50) : '–', r.reachedAllMs ? f(r.reachedAllMs.p95) : '–', r.runsReachingAll, `${f(r.meanCoverage * 100, 1)}%`, r.opsPostsPerUpdate]);
    L.push(table(['Profile', 'Delay', 'Servers', 'Topology', 'All reached p50', 'p95', 'Runs reaching all', 'Mean coverage', 'Pushes per update'], rows), '');
  }
  if (res.proxy_after) {
    L.push('## Proxy overhead after the change (limits off, caches on)', '');
    L.push(table(['Request', 'Via', 'Concurrency', 'Req/s', 'p50', 'p99', 'Errors'],
      res.proxy_after.results.map(r => [r.case, r.via, r.concurrency, f(r.throughput, 0), f(r.p50, 2), f(r.p99, 2), `${f(r.errorRate * 100, 1)}%`])), '');
  }
  return L.join('\n');
}
function write(dir, res) { fs.writeFileSync(path.join(dir, 'REPORT.md'), render(res)); }
module.exports = { render, write };
if (require.main === module) { const dir = process.argv[2]; write(dir, JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'))); }
