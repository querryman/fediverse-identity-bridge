// lib/protocol/binding.js — Linking an ActivityPub actor to a DID (FEP-c390 style)
//
// A migration log alone proves what the DID's owner signed. It does not prove
// that the owner of the DID owns @alice@server-a: anyone can create a DID whose
// genesis claims that actor. The link has to come from the actor side too.
//
// The actor document publishes a VerifiableIdentityStatement in its
// `attachment` (FEP-c390), signed by the DID's current signing key:
//   { type: "VerifiableIdentityStatement", subject: <did>, alsoKnownAs: <actor id>, proof }
//
// Servers record that statement when they first fetch the actor (for example
// when a follower's server first follows it). Because it is signed, the cached
// copy stays verifiable after the origin server disappears.

const proof = require('./proof');

const STATEMENT_TYPE = 'VerifiableIdentityStatement';

function createIdentityStatement({ did, actor, signingKeyPair, created }) {
  const stmt = { type: STATEMENT_TYPE, subject: did, alsoKnownAs: actor };
  return proof.sign(stmt, signingKeyPair, { created });
}

/**
 * Check a statement against a resolved identity log.
 * The signer must be a signing key on the canonical branch of the log
 * (keys only used on a branch the owner overrode with the recovery key do not count).
 */
function verifyIdentityStatement(stmt, { did, actor, resolved }) {
  if (!stmt || stmt.type !== STATEMENT_TYPE) return { valid: false, reason: 'not_identity_statement' };
  if (stmt.subject !== did) return { valid: false, reason: 'subject_mismatch' };
  if (stmt.alsoKnownAs !== actor) return { valid: false, reason: 'actor_mismatch' };
  if (!resolved || !resolved.state) return { valid: false, reason: 'unresolved_did' };
  const v = proof.verify(stmt);
  if (!v.valid) return { valid: false, reason: `proof_${v.reason}` };
  if (!resolved.state.signingKeys.includes(v.signer)) return { valid: false, reason: 'signer_not_in_log' };
  return { valid: true, signer: v.signer };
}

// Pull FEP-c390 statements out of an ActivityPub actor document.
function statementsFromActorDocument(actorDoc) {
  const att = actorDoc && actorDoc.attachment;
  const list = Array.isArray(att) ? att : att ? [att] : [];
  return list.filter(a => a && a.type === STATEMENT_TYPE);
}

/**
 * Verify that an actor document (fetched from that actor's own URL, or a
 * cached copy of such a fetch) binds the actor to `did`.
 */
function verifyActorBinding(actorDoc, { did, resolved }) {
  if (!actorDoc || typeof actorDoc.id !== 'string') return { valid: false, reason: 'bad_actor_document' };
  const candidates = statementsFromActorDocument(actorDoc).filter(s => s.subject === did);
  if (candidates.length === 0) return { valid: false, reason: 'no_statement_for_did' };
  let last = { valid: false, reason: 'no_statement_for_did' };
  for (const s of candidates) {
    last = verifyIdentityStatement(s, { did, actor: actorDoc.id, resolved });
    if (last.valid) return last;
  }
  return last;
}

module.exports = {
  STATEMENT_TYPE,
  createIdentityStatement,
  verifyIdentityStatement,
  statementsFromActorDocument,
  verifyActorBinding
};
