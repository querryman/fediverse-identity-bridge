// lib/protocol/identity.js — The user's side: holds the keys, writes operations.
//
// Key custody (chosen design): the signing key lives on the user's own device;
// a separate recovery key is generated once and kept offline (printed, or in a
// password manager). Servers never see either secret. They only receive
// signed operations and identity statements.

const keys = require('./keys');
const log = require('./log');
const { createIdentityStatement } = require('./binding');

class Identity {
  constructor({ did, ops, signingKeyPair, recoveryKeyPair = null }) {
    this.did = did;
    this.ops = ops;
    this.signingKeyPair = signingKeyPair;
    this.recoveryKeyPair = recoveryKeyPair; // normally null: kept offline
  }

  /**
   * Create a new identity for `actor`. Returns the identity and the recovery
   * key, which the caller must store offline and then drop from memory.
   */
  static create({ actor, created }) {
    const signingKeyPair = keys.generateKeyPair();
    const recoveryKeyPair = keys.generateKeyPair();
    const { op, did } = log.createGenesis({
      signingKeyPair,
      recoveryDidKey: recoveryKeyPair.didKey,
      actor,
      created
    });
    return { identity: new Identity({ did, ops: [op], signingKeyPair }), recoveryKeyPair };
  }

  resolve() {
    return log.resolveLog(this.did, this.ops);
  }

  head() {
    const r = this.resolve();
    if (r.status !== 'ok') throw new Error(`identity is ${r.status}: ${r.issues.join('; ')}`);
    return { seq: r.state.seq, hash: r.state.head, state: r.state };
  }

  _append(action, fields, keyPair, created) {
    const h = this.head();
    const op = log.createOperation({ did: this.did, head: h, action, fields, keyPair, created });
    this.ops.push(op);
    return op;
  }

  /** Statement to publish in the actor document's `attachment` (FEP-c390). */
  identityStatement(actor, created) {
    return createIdentityStatement({ did: this.did, actor, signingKeyPair: this.signingKeyPair, created });
  }

  move(to, created) {
    const { state } = this.head();
    return this._append('move', { from: state.actor, to }, this.signingKeyPair, created);
  }

  rotate(created) {
    const next = keys.generateKeyPair();
    const op = this._append('rotate', { signingKey: next.didKey }, this.signingKeyPair, created);
    this.signingKeyPair = next;
    return op;
  }

  /**
   * Use the offline recovery key: replace the signing key and optionally
   * reset the actor. `atSeq` lets the owner branch off before operations
   * made with a stolen signing key; the recovery branch then wins.
   */
  recover({ recoveryKeyPair, actor, atSeq, newRecoveryKeyPair, created }) {
    const r = this.resolve();
    let base;
    if (atSeq === undefined) {
      if (!r.state) throw new Error('cannot recover an invalid identity');
      base = { seq: r.state.seq, hash: r.state.head };
    } else {
      const entry = r.history.find(h => h.seq === atSeq);
      if (!entry) throw new Error(`seq ${atSeq} is not on the canonical branch`);
      base = { seq: entry.seq, hash: entry.hash };
    }
    const nextSigning = keys.generateKeyPair();
    const fields = { signingKey: nextSigning.didKey };
    if (newRecoveryKeyPair) fields.recoveryKey = newRecoveryKeyPair.didKey;
    if (actor) fields.actor = actor;
    const op = log.createOperation({ did: this.did, head: base, action: 'recover', fields, keyPair: recoveryKeyPair, created });
    this.ops.push(op);
    this.signingKeyPair = nextSigning;
    return op;
  }
}

module.exports = { Identity };
