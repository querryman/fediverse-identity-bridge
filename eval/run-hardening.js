#!/usr/bin/env node
// eval/run-hardening.js — before/after for the load-protection changes.
//   before = phase 4 behaviour (profile "before"), after = defaults.
//   node eval/run-hardening.js [--quick]
const fs = require('fs');
const path = require('path');
const { environment } = require('./lib/env');
const { round } = require('./lib/stats');

async function main() {
  const quick = process.argv.includes('--quick');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(__dirname, 'results', `hardening-${stamp}${quick ? '-quick' : ''}`);
  fs.mkdirSync(dir, { recursive: true });
  const res = { environment: environment(), quick };
  const save = () => fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(round(res), null, 1));
  const sc = require('./bench-sidecar');
  const withProfile = async (profile, fn) => { process.env.BENCH_PROFILE = profile; try { return await fn(); } finally { delete process.env.BENCH_PROFILE; } };
  const step = async (name, fn) => { console.error(`== ${name}`); res[name] = await fn(); save(); };

  await step('flood', () => require('./bench-flood').run(quick ? { durationMs: 3000, reps: 1 } : {}));
  for (const p of ['before', 'after-nolimit']) {
    await step(`e2_${p}`, () => withProfile(p, () => sc.e2(quick ? { levels: [1, 16], durationMs: 2000, reps: 1 } : { levels: [1, 16, 64], reps: 3 })));
    await step(`e4_${p}`, () => withProfile(p, () => sc.e4(quick ? { sizes: [8], delays: [0], reps: 2 } : { sizes: [8, 16, 32], delays: [0, 25], reps: 10 })));
    await step(`e1_${p}`, () => withProfile(p, () => sc.e1(quick ? { reps: 5, delays: [0] } : { reps: 50, delays: [0, 25] })));
  }
  await step('proxy_after', () => withProfile('after-nolimit', () => require('./bench-proxy').run(quick ? { levels: [1, 16], durationMs: 1500, reps: 1 } : { levels: [1, 32], reps: 3 })));
  save();
  require('./report-hardening').write(dir, res);
  console.error(`results in ${path.relative(process.cwd(), dir)}`);
}
main().catch(e => { console.error(e); process.exit(1); });
