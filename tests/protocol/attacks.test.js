/**
 * tests/protocol/attacks.test.js
 *
 * Every attack from the audit, run against lib/protocol. Each must FAIL here.
 * Compare tests/security/legacy_bridge_attacks.test.js, where the same
 * attacks succeed against the thesis-era bridge.
 */

const assert = require('assert');
const {
  Identity, keys, proof, resolveLog, verifyMove, createOperation, createGenesis, createIdentityStatement
} = require('../../lib/protocol');

const A = 'https://a.example/users/alice';
const B = 'https://b.example/users/alice';
const C = 'https://c.example/users/alice';
const EVIL = 'https://evil.example/users/mallory';

// Times are fixed so tests are deterministic.
let clock = Date.parse('2026-01-01T00:00:00Z');
const t = () => new Date((clock += 60000)).toISOString();

function actorDoc(id, statements) {
  return { '@context': 'https://www.w3.org/ns/activitystreams', id, type: 'Person', attachment: statements };
}

// Alice: identity created at A; A's actor document publishes her statement.
function setupAlice() {
  const { identity, recoveryKeyPair } = Identity.create({ actor: A, created: t() });
  const docA = actorDoc(A, [identity.identityStatement(A, t())]);
  return { alice: identity, recovery: recoveryKeyPair, docA };
}

describe('Protocol: legitimate migrations', () => {
  it('verifies A -> B using only the cached A document, with A offline', () => {
    const { alice, docA } = setupAlice();
    alice.move(B, t());
    const docB = actorDoc(B, [alice.identityStatement(B, t())]);
    // No network access anywhere in verifyMove: A being offline does not matter.
    const r = verifyMove({ did: alice.did, ops: alice.ops, from: A, to: B, fromActorDoc: docA, toActorDoc: docB });
    assert.strictEqual(r.valid, true, r.reason);
  });

  it('allows moving back to a former server (A -> B -> A), unlike the v1 cycle rule', () => {
    const { alice, docA } = setupAlice();
    alice.move(B, t());
    const docB = actorDoc(B, [alice.identityStatement(B, t())]);
    alice.move(A, t());
    const docA2 = actorDoc(A, [alice.identityStatement(A, t())]);
    const r = verifyMove({ did: alice.did, ops: alice.ops, from: B, to: A, fromActorDoc: docB, toActorDoc: docA2 });
    assert.strictEqual(r.valid, true, r.reason);
    assert.ok(docA); // original A doc also still valid as a binding
  });

  it('verifies a 32-hop history and keeps every hop signature-checked', () => {
    const { alice } = setupAlice();
    for (let i = 1; i <= 32; i++) alice.move(`https://s${i}.example/users/alice`, t());
    const r = resolveLog(alice.did, alice.ops);
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.history.length, 33);
    assert.strictEqual(r.state.actor, 'https://s32.example/users/alice');
  });

  it('resolves the same state whatever order the operations arrive in', () => {
    const { alice } = setupAlice();
    alice.move(B, t()); alice.rotate(t()); alice.move(C, t());
    const shuffled = [...alice.ops].reverse();
    assert.deepStrictEqual(resolveLog(alice.did, shuffled).state, resolveLog(alice.did, alice.ops).state);
  });
});

describe('Protocol: attacks from the audit are rejected', () => {
  it('A1: attacker creates their own DID claiming Alice\'s actor and "moves" it', () => {
    const { docA } = setupAlice();
    const { identity: mallory } = Identity.create({ actor: A, created: t() }); // claims A in its genesis
    mallory.move(EVIL, t());
    const docEvil = actorDoc(EVIL, [mallory.identityStatement(EVIL, t())]);
    const r = verifyMove({ did: mallory.did, ops: mallory.ops, from: A, to: EVIL, fromActorDoc: docA, toActorDoc: docEvil });
    assert.strictEqual(r.valid, false);
    assert.match(r.reason, /^old_actor_not_bound/);
  });

  it('A1b: attacker cannot reuse Alice\'s published statement for their own DID', () => {
    const { alice, docA } = setupAlice();
    const { identity: mallory } = Identity.create({ actor: A, created: t() });
    mallory.move(EVIL, t());
    const stolen = docA.attachment[0];
    const forgedDoc = actorDoc(A, [{ ...stolen, subject: mallory.did }]);
    const docEvil = actorDoc(EVIL, [mallory.identityStatement(EVIL, t())]);
    const r = verifyMove({ did: mallory.did, ops: mallory.ops, from: A, to: EVIL, fromActorDoc: forgedDoc, toActorDoc: docEvil });
    assert.strictEqual(r.valid, false);
    assert.ok(alice.did !== mallory.did);
  });

  it('A2: an operation for Alice\'s DID signed with any other key is rejected (no key registry to poison)', () => {
    const { alice } = setupAlice();
    const attackerKp = keys.generateKeyPair();
    const head = alice.head();
    const forged = createOperation({ did: alice.did, head, action: 'move', fields: { from: A, to: EVIL }, keyPair: attackerKp, created: t() });
    const r = resolveLog(alice.did, [...alice.ops, forged]);
    assert.strictEqual(r.state.actor, A);
    assert.ok(r.issues.some(i => i.includes('not_signed_by_signing_key')));
  });

  it('A3: an unsigned operation is rejected', () => {
    const { alice } = setupAlice();
    const head = alice.head();
    const unsigned = { type: 'IdentityOperation', version: 1, did: alice.did, action: 'move', seq: head.seq + 1, prev: head.hash, from: A, to: EVIL, created: t() };
    const r = resolveLog(alice.did, [...alice.ops, unsigned]);
    assert.strictEqual(r.state.actor, A);
    assert.ok(r.issues.some(i => i.includes('proof_missing_proof')));
  });

  it('A4: changing the destination of a signed move breaks the signature', () => {
    const { alice } = setupAlice();
    const op = alice.move(B, t());
    const tampered = { ...op, to: EVIL };
    const r = resolveLog(alice.did, [alice.ops[0], tampered]);
    assert.strictEqual(r.state.actor, A);
    assert.ok(r.issues.some(i => i.includes('proof_bad_signature')));
  });

  it('A5: a replayed old move does not override a newer one', () => {
    const { alice, docA } = setupAlice();
    alice.move(B, t());
    const docB = actorDoc(B, [alice.identityStatement(B, t())]);
    alice.move(C, t());
    const docC = actorDoc(C, [alice.identityStatement(C, t())]);
    // Someone replays the A -> B move after Alice has moved on to C.
    const r = verifyMove({ did: alice.did, ops: [...alice.ops, alice.ops[1]], from: A, to: B, fromActorDoc: docA, toActorDoc: docB });
    assert.strictEqual(r.valid, false);
    assert.strictEqual(r.reason, 'not_current_actor');
    assert.strictEqual(r.current, C);
    assert.ok(docC);
  });

  it('A6: two conflicting moves signed with the same key freeze the identity (equivocation)', () => {
    const { alice } = setupAlice();
    const head = alice.head();
    const m1 = createOperation({ did: alice.did, head, action: 'move', fields: { from: A, to: B }, keyPair: alice.signingKeyPair, created: t() });
    const m2 = createOperation({ did: alice.did, head, action: 'move', fields: { from: A, to: EVIL }, keyPair: alice.signingKeyPair, created: t() });
    const r = resolveLog(alice.did, [alice.ops[0], m1, m2]);
    assert.strictEqual(r.status, 'equivocated');
    assert.strictEqual(r.state.actor, A);
  });

  it('A7: a thief with the signing key moves the account; the owner\'s recovery key undoes it', () => {
    const { alice, recovery, docA } = setupAlice();
    // Thief steals the signing key and moves Alice to EVIL.
    const thief = new Identity({ did: alice.did, ops: [...alice.ops], signingKeyPair: alice.signingKeyPair });
    thief.move(EVIL, t());
    const docEvil = actorDoc(EVIL, [thief.identityStatement(EVIL, t())]);
    let r = verifyMove({ did: alice.did, ops: thief.ops, from: A, to: EVIL, fromActorDoc: docA, toActorDoc: docEvil });
    assert.strictEqual(r.valid, true, 'before recovery, the stolen key works (unavoidable)');

    // Owner uses the offline recovery key at the point before the theft.
    alice.recover({ recoveryKeyPair: recovery, atSeq: 0, created: t() });
    alice.move(B, t());
    const docB = actorDoc(B, [alice.identityStatement(B, t())]);

    // Servers that hold both branches converge on the owner's.
    const all = [...thief.ops, ...alice.ops];
    r = verifyMove({ did: alice.did, ops: all, from: A, to: EVIL, fromActorDoc: docA, toActorDoc: docEvil });
    assert.strictEqual(r.valid, false);
    r = verifyMove({ did: alice.did, ops: all, from: A, to: B, fromActorDoc: docA, toActorDoc: docB });
    assert.strictEqual(r.valid, true, r.reason);
    assert.ok(r.resolved.issues.some(i => i.includes('resolved_by_recovery_key')));
  });

  it('A8: the stolen signing key is useless after recovery (rotate-then-move is overridden)', () => {
    const { alice, recovery } = setupAlice();
    const thief = new Identity({ did: alice.did, ops: [...alice.ops], signingKeyPair: alice.signingKeyPair });
    thief.rotate(t()); thief.move(EVIL, t());
    alice.recover({ recoveryKeyPair: recovery, atSeq: 0, created: t() });
    const r = resolveLog(alice.did, [...thief.ops, ...alice.ops]);
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.state.actor, A);
    assert.ok(!r.state.signingKeys.includes(thief.signingKeyPair.didKey));
  });

  it('A9: the recovery key cannot sign ordinary moves', () => {
    const { alice, recovery } = setupAlice();
    const head = alice.head();
    const op = createOperation({ did: alice.did, head, action: 'move', fields: { from: A, to: EVIL }, keyPair: recovery, created: t() });
    const r = resolveLog(alice.did, [...alice.ops, op]);
    assert.strictEqual(r.state.actor, A);
  });

  it('A10: operations belonging to another DID are ignored', () => {
    const { alice } = setupAlice();
    const { identity: bob } = Identity.create({ actor: C, created: t() });
    bob.move(EVIL, t());
    const r = resolveLog(alice.did, [...alice.ops, ...bob.ops]);
    assert.strictEqual(r.state.actor, A);
  });

  it('A11: a genesis that does not hash to the DID is rejected', () => {
    const kp = keys.generateKeyPair();
    const { op } = createGenesis({ signingKeyPair: kp, recoveryDidKey: keys.generateKeyPair().didKey, actor: A, created: t() });
    const r = resolveLog('did:amb:zNotTheRightHash', [op]);
    assert.strictEqual(r.status, 'invalid');
  });

  it('A12: a statement signed by a key not in the DID\'s history does not bind an actor', () => {
    const { alice } = setupAlice();
    alice.move(B, t());
    const outsider = keys.generateKeyPair();
    const fakeStmt = createIdentityStatement({ did: alice.did, actor: EVIL, signingKeyPair: outsider, created: t() });
    const docEvil = actorDoc(EVIL, [fakeStmt]);
    const docB = actorDoc(B, [alice.identityStatement(B, t())]);
    const r = verifyMove({ did: alice.did, ops: alice.ops, from: B, to: EVIL, fromActorDoc: docB, toActorDoc: docEvil });
    assert.strictEqual(r.valid, false);
  });

  it('A13: wrong sequence number or parent hash is rejected', () => {
    const { alice } = setupAlice();
    const head = alice.head();
    const badSeq = createOperation({ did: alice.did, head: { seq: head.seq + 5, hash: head.hash }, action: 'move', fields: { from: A, to: B }, keyPair: alice.signingKeyPair, created: t() });
    const badPrev = createOperation({ did: alice.did, head: { seq: head.seq, hash: 'zBogus' }, action: 'move', fields: { from: A, to: B }, keyPair: alice.signingKeyPair, created: t() });
    const r = resolveLog(alice.did, [...alice.ops, badSeq, badPrev]);
    assert.strictEqual(r.state.actor, A);
  });

  it('A14: a forged proof on a valid-looking statement is rejected', () => {
    const { alice } = setupAlice();
    const stmt = alice.identityStatement(A, t());
    const tampered = { ...stmt, alsoKnownAs: EVIL };
    assert.strictEqual(proof.verify(tampered).valid, false);
  });
});
