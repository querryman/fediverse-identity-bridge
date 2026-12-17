// eval/bench-micro.js — CPU cost of the protocol's building blocks, in-process.
//   keygen, JCS, proof sign/verify, log resolution and verifyMove vs log length,
//   and the size of what has to be stored and transferred.
const { Identity, resolveLog, verifyMove, proof, keys, jcs, createIdentityStatement } = require('../lib/protocol');
const { timeSync, summarize } = require('./lib/stats');

const actor = (h, u = 'alice') => `https://s${h}.example/users/${u}`;
const docFor = (id, statements) => ({ '@context': ['https://www.w3.org/ns/activitystreams'], id, type: 'Person', preferredUsername: 'alice', attachment: statements });

function buildChain(moves, rotateEvery = 0) {
  const { identity } = Identity.create({ actor: actor(0) });
  const fromStmt = identity.identityStatement(actor(0));
  let fromDoc = docFor(actor(0), [fromStmt]);
  let prevActor = actor(0);
  for (let i = 1; i <= moves; i++) {
    if (rotateEvery && i % rotateEvery === 0) identity.rotate();
    if (i === moves) { prevActor = identity.head().state.actor; fromDoc = docFor(prevActor, [identity.identityStatement(prevActor)]); }
    identity.move(actor(i));
  }
  const to = actor(moves);
  return { identity, from: prevActor, to, fromDoc, toDoc: docFor(to, [identity.identityStatement(to)]) };
}

function run({ quick = false } = {}) {
  const reps = quick ? 100 : 1000;
  const out = {};

  out.keygen = timeSync(() => keys.generateKeyPair(), { reps });
  const kp = keys.generateKeyPair();
  const sampleDoc = docFor(actor(0), []);
  out.jcs_actor_doc = timeSync(() => jcs.canonicalize(sampleDoc), { reps });
  out.proof_sign = timeSync(() => proof.sign({ type: 'Test', subject: 'x', n: 1 }, kp), { reps });
  const signed = proof.sign({ type: 'Test', subject: 'x', n: 1 }, kp);
  out.proof_verify = timeSync(() => proof.verify(signed), { reps });
  out.statement_create = timeSync(() => createIdentityStatement({ did: 'did:amb:zx', actor: actor(0), signingKeyPair: kp }), { reps });

  // Log length sweep: L moves (log has L+1 operations).
  const lengths = quick ? [1, 4, 16, 64] : [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
  out.chain = [];
  for (const L of lengths) {
    const c = buildChain(L);
    const ops = c.identity.ops;
    const r = Math.max(20, Math.floor((quick ? 2000 : 20000) / (L + 1)));
    const resolve = timeSync(() => resolveLog(c.identity.did, ops), { warmup: 5, reps: r });
    const vm = timeSync(() => verifyMove({ did: c.identity.did, ops, from: c.from, to: c.to, fromActorDoc: c.fromDoc, toActorDoc: c.toDoc }), { warmup: 5, reps: r });
    const ok = verifyMove({ did: c.identity.did, ops, from: c.from, to: c.to, fromActorDoc: c.fromDoc, toActorDoc: c.toDoc }).valid;
    const bytes = Buffer.byteLength(JSON.stringify(ops));
    out.chain.push({ moves: L, ops: ops.length, valid: ok, logBytes: bytes, bytesPerOp: bytes / ops.length, resolveMs: resolve, verifyMoveMs: vm, verifyMovePerOpUs: (vm.p50 * 1000) / ops.length });
  }

  // Same with a key rotation every 4 moves (realistic long-lived identity).
  const cr = buildChain(64, 4);
  out.chain_with_rotations = {
    moves: 64, ops: cr.identity.ops.length,
    valid: verifyMove({ did: cr.identity.did, ops: cr.identity.ops, from: cr.from, to: cr.to, fromActorDoc: cr.fromDoc, toActorDoc: cr.toDoc }).valid,
    verifyMoveMs: timeSync(() => verifyMove({ did: cr.identity.did, ops: cr.identity.ops, from: cr.from, to: cr.to, fromActorDoc: cr.fromDoc, toActorDoc: cr.toDoc }), { warmup: 5, reps: quick ? 50 : 300 })
  };

  out.sizes = {
    statementBytes: Buffer.byteLength(JSON.stringify(buildChain(1).fromDoc.attachment[0])),
    genesisBytes: Buffer.byteLength(JSON.stringify(buildChain(1).identity.ops[0])),
    moveOpBytes: Buffer.byteLength(JSON.stringify(buildChain(1).identity.ops[1]))
  };
  return out;
}

module.exports = { run, buildChain, docFor, actor };
if (require.main === module) console.log(JSON.stringify(require('./lib/stats').round(run({ quick: process.argv.includes('--quick') })), null, 1));
