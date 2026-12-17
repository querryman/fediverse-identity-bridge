#!/usr/bin/env node
// eval/run-all.js — run every local benchmark and write results/eval-<stamp>/results.json
//   node eval/run-all.js [--quick]
// The GoToSocial measurements run separately in Docker (interop/bench-gts.js);
// pass --gts <file with its RESULTS_JSON line> to include them.
const fs = require('fs');
const path = require('path');
const { environment } = require('./lib/env');
const { round } = require('./lib/stats');

async function main() {
  const quick = process.argv.includes('--quick');
  const gi = process.argv.indexOf('--gts');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(__dirname, 'results', `eval-${stamp}${quick ? '-quick' : ''}`);
  fs.mkdirSync(dir, { recursive: true });
  const res = { environment: environment(), quick };
  const save = () => fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(round(res), null, 1));

  const step = async (name, fn) => { const t = Date.now(); console.error(`== ${name}`); res[name] = await fn(); res[name + '_seconds'] = (Date.now() - t) / 1000; save(); };
  await step('micro', () => require('./bench-micro').run({ quick }));
  await step('security', () => require('./bench-security').run({ trials: quick ? 500 : 20000 }));
  const sc = require('./bench-sidecar');
  const q = quick;
  await step('e1_verify_latency', () => sc.e1(q ? { reps: 5, delays: [0] } : {}));
  await step('e2_verify_throughput', () => sc.e2(q ? { levels: [1, 16], durationMs: 2000, reps: 1 } : {}));
  await step('e3_herd', () => sc.e3(q ? { sizes: [1, 4], delays: [0], reps: 2 } : {}));
  await step('e4_gossip', () => sc.e4(q ? { sizes: [4, 8], delays: [0], reps: 3 } : {}));
  await step('e5_storage', () => sc.e5(q ? { sizes: [200] } : {}));
  await step('proxy', () => require('./bench-proxy').run(q ? { levels: [1, 16], durationMs: 1500, reps: 1 } : {}));
  if (gi > 0) {
    const line = fs.readFileSync(process.argv[gi + 1], 'utf8').split('\n').find(l => l.startsWith('RESULTS_JSON '));
    res.gotosocial = line ? JSON.parse(line.slice('RESULTS_JSON '.length)) : null;
  }
  save();
  require('./report').write(dir, res);
  console.error(`results in ${path.relative(process.cwd(), dir)}`);
}
main().catch(e => { console.error(e); process.exit(1); });
