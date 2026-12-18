// lib/protocol/verify-move.js — The check a follower's server runs before
// accepting "actor `from` has moved to actor `to`".
//
// Pure function: no network, no shared registry, no trusted bridge. Inputs are
// the DID's operations (from anywhere), the old actor document as this server
// cached it when the old server was online, and the new actor document
// (fetched now; the destination server is delivering the move, so it is up).

const { resolveLog } = require('./log');
const { verifyActorBinding } = require('./binding');

/**
 * @param {object} p
 * @param {string} p.did
 * @param {object[]} p.ops          identity operations for the DID
 * @param {string} p.from           old actor id
 * @param {string} p.to             new actor id
 * @param {object} p.fromActorDoc   cached actor document of `from` (must contain a statement for did)
 * @param {object} p.toActorDoc     actor document of `to`
 * @param {object} [p.resolved]     resolveLog(did, ops), if the caller already has it (cache)
 * @returns {{valid: boolean, reason?: string, resolved?: object, moveSeq?: number}}
 */
function verifyMove({ did, ops, from, to, fromActorDoc, toActorDoc, resolved = resolveLog(did, ops) }) {
  if (resolved.status === 'invalid') return { valid: false, reason: 'invalid_log', resolved };
  if (resolved.status === 'equivocated') return { valid: false, reason: 'equivocated_identity', resolved };

  if (!fromActorDoc || fromActorDoc.id !== from) return { valid: false, reason: 'missing_old_actor_document', resolved };
  const fromBinding = verifyActorBinding(fromActorDoc, { did, resolved });
  if (!fromBinding.valid) return { valid: false, reason: `old_actor_not_bound:${fromBinding.reason}`, resolved };

  if (!toActorDoc || toActorDoc.id !== to) return { valid: false, reason: 'missing_new_actor_document', resolved };
  const toBinding = verifyActorBinding(toActorDoc, { did, resolved });
  if (!toBinding.valid) return { valid: false, reason: `new_actor_not_bound:${toBinding.reason}`, resolved };

  // The old actor must appear in the canonical history, and the identity
  // must live at `to` now. A replayed or superseded move is reported as such.
  const wasAt = resolved.history.some(h => h.actor === from || h.from === from || h.to === from);
  if (!wasAt) return { valid: false, reason: 'old_actor_not_in_history', resolved };
  if (resolved.state.actor !== to) {
    return { valid: false, reason: 'not_current_actor', current: resolved.state.actor, resolved };
  }

  const lastMove = [...resolved.history].reverse().find(h => h.action === 'move' || (h.action === 'recover' && h.actor));
  return { valid: true, resolved, moveSeq: lastMove ? lastMove.seq : 0 };
}

module.exports = { verifyMove };
