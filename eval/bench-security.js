// eval/bench-security.js — security results as numbers.
//   S1 attack suites: how many of the documented attacks succeed (legacy vs protocol v2)
//   S2 mutation fuzzing: change one value in a valid migration and count how
//      often the verifier still accepts it (false acceptances)
const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const { verifyMove } = require('../lib/protocol');
const { buildChain } = require('./bench-micro');
const legacyVc = require('../lib/vc');
const legacyCrypto = require('../lib/crypto');

const ROOT = path.join(__dirname, '..');

function mochaCounts(file) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), file, '--reporter', 'json', '--exit', '--timeout', '20000'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, REDIS_HOST: '' } });
  const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
  return { tests: j.stats.tests, passes: j.stats.passes, failures: j.stats.failures, titles: j.passes.map(t => t.fullTitle) };
}

function s1() {
  const legacy = mochaCounts('tests/security/legacy_bridge_attacks.test.js');
  const v2 = mochaCounts('tests/protocol/attacks.test.js');
  // Legacy tests assert the attack SUCCEEDS; v2 tests assert it is REJECTED (plus a few legitimate flows).
  const v2Attacks = v2.titles.filter(t => /\bA\d+\b/.test(t));
  return {
    legacy: { attacks: legacy.tests, succeeded: legacy.passes },
    v2: { tests: v2.tests, passing: v2.passes, attackTests: v2Attacks.length, attacksSucceeded: v2.failures }
  };
}

// ---- mutation helpers (deterministic) ----
let seed = 1234;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = a => a[Math.floor(rnd() * a.length)];
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function leaves(obj, p = []) {
  if (Array.isArray(obj) && obj.length) return obj.flatMap((v, i) => leaves(v, [...p, i]));
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length) return Object.keys(obj).flatMap(k => leaves(obj[k], [...p, k]));
  return [p];
}
function getAt(o, p) { return p.reduce((x, k) => x[k], o); }
function setAt(o, p, v) { const parent = getAt(o, p.slice(0, -1)); if (v === undefined) { if (Array.isArray(parent)) parent.splice(p.at(-1), 1); else delete parent[p.at(-1)]; } else parent[p.at(-1)] = v; }

// One random change to a random leaf (or add a key). Returns a description.
function mutate(obj) {
  const ls = leaves(obj).filter(p => p.length);
  const p = pick(ls);
  const old = getAt(obj, p);
  const kind = pick(['flip', 'flip', 'flip', 'delete', 'add', 'replace']);
  if (kind === 'add') { const parent = getAt(obj, p.slice(0, -1)); if (!Array.isArray(parent)) { parent['x' + Math.floor(rnd() * 1e6)] = 'injected'; return `add key near ${p.join('.')}`; } }
  if (kind === 'delete') { setAt(obj, p, undefined); return `delete ${p.join('.')}`; }
  if (typeof old === 'string' && old.length) {
    if (kind === 'replace') { setAt(obj, p, old.replace(/alice|s\d+\.example/, 'mallory.example') === old ? old + 'x' : old.replace(/alice|s\d+\.example/, 'mallory.example')); return `replace ${p.join('.')}`; }
    const i = Math.floor(rnd() * old.length); let c; do { c = pick(B58); } while (c === old[i]);
    setAt(obj, p, old.slice(0, i) + c + old.slice(i + 1)); return `flip ${p.join('.')}`;
  }
  if (typeof old === 'number') { setAt(obj, p, old + 1); return `inc ${p.join('.')}`; }
  if (typeof old === 'boolean') { setAt(obj, p, !old); return `not ${p.join('.')}`; }
  setAt(obj, p, 'mutated'); return `set ${p.join('.')}`;
}
const clone = o => JSON.parse(JSON.stringify(o));

function fuzzV2(trials) {
  const scenarios = [buildChain(1), buildChain(3), buildChain(8, 3)];
  let accepted = 0, total = 0, unchanged = 0;
  const byTarget = {}, examples = [];
  for (let t = 0; t < trials; t++) {
    const sc = scenarios[t % scenarios.length];
    const did = sc.identity.did;
    const ops = clone(sc.identity.ops), fromDoc = clone(sc.fromDoc), toDoc = clone(sc.toDoc);
    const target = pick(['op', 'op', 'fromStatement', 'toStatement']);
    let desc;
    if (target === 'op') { const i = Math.floor(rnd() * ops.length); desc = `op[${i}] ` + mutate(ops[i]); }
    else if (target === 'fromStatement') desc = 'from ' + mutate(fromDoc.attachment[0]);
    else desc = 'to ' + mutate(toDoc.attachment[0]);
    if (JSON.stringify(ops) === JSON.stringify(sc.identity.ops) && JSON.stringify(fromDoc) === JSON.stringify(sc.fromDoc) && JSON.stringify(toDoc) === JSON.stringify(sc.toDoc)) { unchanged++; continue; }
    total++;
    let ok = false;
    try { ok = verifyMove({ did, ops, from: sc.from, to: sc.to, fromActorDoc: fromDoc, toActorDoc: toDoc }).valid; } catch { ok = false; }
    byTarget[target] = byTarget[target] || { trials: 0, accepted: 0 };
    byTarget[target].trials++;
    if (ok) { accepted++; byTarget[target].accepted++; if (examples.length < 10) examples.push(desc); }
  }
  return { trials: total, accepted, falseAcceptanceRate: accepted / total, byTarget, acceptedExamples: examples, skippedNoChange: unchanged };
}

// Legacy (thesis bridge) credential: lib/vc.js, as used by bridge.js.
async function fuzzLegacy(trials) {
  const kp = await legacyCrypto.generateKeypairEd25519();
  const vc = await legacyVc.createMigrationVC({ issuerDid: 'did:key:zLegacy', subjectDid: 'did:key:zLegacy', oldActor: 'https://a.example/users/alice', newActor: 'https://b.example/users/alice', issuerPrivatePem: kp.privateKey });
  let accepted = 0, total = 0; const examples = [];
  for (let t = 0; t < trials; t++) {
    const m = clone(vc);
    const { proof, ...body } = m;
    const desc = mutate(body);
    const mm = { ...body, proof };
    if (JSON.stringify(mm) === JSON.stringify(vc)) continue;
    total++;
    if (await legacyVc.verifyMigrationVC(mm, kp.publicKey)) { accepted++; if (examples.length < 10) examples.push(desc); }
  }
  return { trials: total, accepted, falseAcceptanceRate: accepted / total, acceptedExamples: examples };
}

// NFIB variant (/mnt/project-files/Network Federated Identity Bridge/lib/vc.js).
// Its canonicaliser is JSON.stringify(obj, Object.keys(obj).sort()): the key
// list acts as an allow-list at every depth, so nested fields are not signed.
// Reproduced here with Node's Ed25519 so it runs without that tree's deps.
function fuzzNfib(trials) {
  const canon = obj => JSON.stringify(obj, Object.keys(obj).sort());
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const vc = {
    '@context': ['https://www.w3.org/2018/credentials/v1'], id: 'urn:uuid:1', type: ['VerifiableCredential', 'MigrationCredential'],
    issuer: 'did:key:zN', issuanceDate: new Date().toISOString(),
    credentialSubject: { id: 'did:key:zN', oldActor: 'https://a.example/users/alice', newActor: 'https://b.example/users/alice' }
  };
  const sig = crypto.sign(null, Buffer.from(canon(vc)), privateKey);
  let accepted = 0, total = 0, subjectAccepted = 0, subjectTotal = 0; const examples = [];
  for (let t = 0; t < trials; t++) {
    const m = clone(vc);
    const desc = mutate(m);
    if (JSON.stringify(m) === JSON.stringify(vc)) continue;
    total++;
    const isSubject = desc.includes('credentialSubject');
    if (isSubject) subjectTotal++;
    if (crypto.verify(null, Buffer.from(canon(m)), publicKey, sig)) { accepted++; if (isSubject) subjectAccepted++; if (examples.length < 10) examples.push(desc); }
  }
  return { trials: total, accepted, falseAcceptanceRate: accepted / total, credentialSubjectMutations: subjectTotal, credentialSubjectAccepted: subjectAccepted, acceptedExamples: examples };
}

async function run({ trials = 20000 } = {}) {
  return { attackSuites: s1(), fuzz: { v2: fuzzV2(trials), legacy: await fuzzLegacy(Math.min(trials, 5000)), nfib: fuzzNfib(Math.min(trials, 5000)) } };
}

module.exports = { run };
if (require.main === module) run({ trials: process.argv.includes('--quick') ? 500 : 20000 }).then(r => console.log(JSON.stringify(require('./lib/stats').round(r), null, 1)));
