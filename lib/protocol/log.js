// lib/protocol/log.js — Self-certifying, hash-linked identity operation log
//
// Each identity is a DID of the form  did:amb:<multibase sha-256 of its genesis op>.
// Its history is a chain of signed operations, each naming the hash of the
// one before it and a sequence number. No ledger, directory or bridge is
// trusted: anyone holding the operations can recompute the current state.
//
// Actions
//   create   genesis. Sets signingKey, recoveryKey and the first actor. Signed by signingKey.
//   move     from -> to. `from` must be the current actor. Signed by signingKey.
//   rotate   replaces signingKey. Signed by signingKey.
//   recover  replaces signingKey (and optionally recoveryKey / actor). Signed by recoveryKey.
//
// Forks (two valid operations with the same parent)
//   * exactly one child signed by the recovery key  -> the recovery branch wins
//   * otherwise                                     -> identity is "equivocated" and frozen
//                                                      at the fork point until a recover op
//                                                      is published there
// This lets the owner undo anything done with a stolen signing key, while a
// thief holding only the signing key can never produce a branch that wins.

const proof = require('./proof');
const keys = require('./keys');
const { canonicalize } = require('./jcs');

const DID_PREFIX = 'did:amb:';
const ACTIONS = new Set(['create', 'move', 'rotate', 'recover']);

function opHash(op) {
  return keys.multibase58(keys.sha256(canonicalize(op)));
}

function didFromGenesis(genesis) {
  return DID_PREFIX + opHash(genesis);
}

function isActorUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Creating operations (runs on the user's device, with the user's keys)
 * ------------------------------------------------------------------ */

function createGenesis({ signingKeyPair, recoveryDidKey, actor, created }) {
  const op = {
    type: 'IdentityOperation',
    version: 1,
    action: 'create',
    seq: 0,
    prev: null,
    signingKey: signingKeyPair.didKey,
    recoveryKey: recoveryDidKey,
    actor,
    created: created || new Date().toISOString()
  };
  const signed = proof.sign(op, signingKeyPair, { created: op.created });
  return { op: signed, did: didFromGenesis(signed) };
}

/**
 * Build and sign the next operation.
 * @param {object} p  { did, head: {seq, hash}, action, fields, keyPair, created }
 */
function createOperation({ did, head, action, fields = {}, keyPair, created }) {
  if (!ACTIONS.has(action) || action === 'create') throw new Error(`invalid action ${action}`);
  const op = {
    type: 'IdentityOperation',
    version: 1,
    did,
    action,
    seq: head.seq + 1,
    prev: head.hash,
    ...fields,
    created: created || new Date().toISOString()
  };
  return proof.sign(op, keyPair, { created: op.created });
}

/* ------------------------------------------------------------------ *
 * Resolving a log (runs on every verifying server)
 * ------------------------------------------------------------------ */

function validateGenesis(did, op) {
  if (!op || op.action !== 'create' || op.seq !== 0 || op.prev !== null) return 'not_genesis';
  if (didFromGenesis(op) !== did) return 'genesis_hash_mismatch';
  if (!keys.isDidKey(op.signingKey) || !keys.isDidKey(op.recoveryKey)) return 'bad_keys';
  if (op.signingKey === op.recoveryKey) return 'recovery_key_must_differ';
  if (!isActorUrl(op.actor)) return 'bad_actor';
  if (Number.isNaN(Date.parse(op.created))) return 'bad_created';
  const v = proof.verify(op);
  if (!v.valid) return `proof_${v.reason}`;
  if (v.signer !== op.signingKey) return 'wrong_signer';
  return null;
}

// Returns { state } for a valid child, or { error }.
function applyOperation(state, op) {
  if (op.did !== state.did) return { error: 'wrong_did' };
  if (!ACTIONS.has(op.action) || op.action === 'create') return { error: 'bad_action' };
  if (op.seq !== state.seq + 1) return { error: 'bad_seq' };
  if (op.prev !== state.head) return { error: 'bad_prev' };
  const t = Date.parse(op.created);
  if (Number.isNaN(t) || t < Date.parse(state.created)) return { error: 'bad_created' };

  const v = proof.verify(op);
  if (!v.valid) return { error: `proof_${v.reason}` };

  const role = op.action === 'recover' ? 'recovery' : 'signing';
  const expected = role === 'recovery' ? state.recoveryKey : state.signingKey;
  if (v.signer !== expected) return { error: role === 'recovery' ? 'not_signed_by_recovery_key' : 'not_signed_by_signing_key' };

  const next = {
    ...state,
    seq: op.seq,
    head: opHash(op),
    created: op.created,
    signingKeys: state.signingKeys
  };

  switch (op.action) {
    case 'move':
      if (op.from !== state.actor) return { error: 'move_from_not_current_actor' };
      if (!isActorUrl(op.to) || op.to === op.from) return { error: 'bad_move_target' };
      next.actor = op.to;
      break;
    case 'rotate':
      if (!keys.isDidKey(op.signingKey) || op.signingKey === state.signingKey || op.signingKey === state.recoveryKey) {
        return { error: 'bad_rotation_key' };
      }
      next.signingKey = op.signingKey;
      next.signingKeys = [...state.signingKeys, op.signingKey];
      break;
    case 'recover': {
      if (!keys.isDidKey(op.signingKey)) return { error: 'bad_recovered_key' };
      const newRecovery = op.recoveryKey === undefined ? state.recoveryKey : op.recoveryKey;
      if (!keys.isDidKey(newRecovery) || newRecovery === op.signingKey) return { error: 'bad_recovery_key' };
      if (op.actor !== undefined && !isActorUrl(op.actor)) return { error: 'bad_actor' };
      next.signingKey = op.signingKey;
      next.recoveryKey = newRecovery;
      next.signingKeys = [...state.signingKeys, op.signingKey];
      if (op.actor !== undefined) next.actor = op.actor;
      break;
    }
    default:
      return { error: 'bad_action' };
  }
  return { state: next, role };
}

/**
 * Compute the current state of `did` from any set of operations
 * (gathered from any number of servers, in any order, with duplicates).
 *
 * @returns {{
 *   did, status: 'ok'|'equivocated'|'invalid',
 *   state: {signingKey, recoveryKey, actor, seq, head, created, signingKeys} | null,
 *   history: Array<{seq, action, hash, from?, to?}>,
 *   issues: string[]
 * }}
 */
function resolveLog(did, ops) {
  const issues = [];
  const byHash = new Map();
  for (const op of ops || []) {
    if (!op || typeof op !== 'object') continue;
    let h;
    try { h = opHash(op); } catch { issues.push('uncanonicalizable_op'); continue; }
    byHash.set(h, op);
  }

  const genesis = [...byHash.values()].find(op => op.action === 'create' && didFromGenesis(op) === did);
  if (!genesis) return { did, status: 'invalid', state: null, history: [], issues: [...issues, 'genesis_not_found'] };
  const gErr = validateGenesis(did, genesis);
  if (gErr) return { did, status: 'invalid', state: null, history: [], issues: [...issues, `genesis_${gErr}`] };

  const children = new Map();
  for (const [h, op] of byHash) {
    if (op === genesis) continue;
    if (op.did !== did) { issues.push(`ignored_foreign_op:${h}`); continue; }
    if (!children.has(op.prev)) children.set(op.prev, []);
    children.get(op.prev).push(op);
  }

  let state = {
    did,
    seq: 0,
    head: opHash(genesis),
    created: genesis.created,
    signingKey: genesis.signingKey,
    recoveryKey: genesis.recoveryKey,
    actor: genesis.actor,
    signingKeys: [genesis.signingKey]
  };
  const history = [{ seq: 0, action: 'create', hash: state.head, actor: genesis.actor }];
  let status = 'ok';
  const visitedHeads = new Set();

  for (;;) {
    visitedHeads.add(state.head);
    const kids = children.get(state.head) || [];
    const valid = [];
    for (const op of kids) {
      const r = applyOperation(state, op);
      if (r.error) issues.push(`rejected_op seq=${op.seq} action=${op.action}: ${r.error}`);
      else valid.push({ op, ...r });
    }
    if (valid.length === 0) break;

    let chosen;
    if (valid.length === 1) {
      chosen = valid[0];
    } else {
      const recoveries = valid.filter(v => v.role === 'recovery');
      if (recoveries.length === 1) {
        chosen = recoveries[0];
        issues.push(`fork_at_seq_${state.seq + 1}_resolved_by_recovery_key`);
      } else {
        status = 'equivocated';
        issues.push(`equivocation_at_seq_${state.seq + 1}: ${valid.length} conflicting operations; publish a recover operation to resolve`);
        break;
      }
    }

    const { op } = chosen;
    state = chosen.state;
    const entry = { seq: op.seq, action: op.action, hash: state.head };
    if (op.action === 'move') { entry.from = op.from; entry.to = op.to; }
    if (op.action === 'recover' && op.actor !== undefined) entry.actor = op.actor;
    history.push(entry);
  }

  for (const [prev, ops] of children) {
    if (!visitedHeads.has(prev)) issues.push(`unreachable_ops: ${ops.length} op(s) with unknown or non-canonical parent ${prev}`);
  }

  return { did, status, state, history, issues };
}

/**
 * Every operation that is valid on SOME branch of the DID's tree (not only
 * the canonical one). A store keeps all of them so that a later recovery
 * operation, or the losing side of a fork, can still be checked by others.
 * Returns Map<hash, op>. Anything else (forged, unsigned, foreign, orphaned)
 * is excluded, so a store cannot be filled with junk.
 */
function validOperations(did, ops) {
  const byHash = new Map();
  for (const op of ops || []) {
    if (!op || typeof op !== 'object') continue;
    try { byHash.set(opHash(op), op); } catch { /* skip */ }
  }
  const out = new Map();
  const genesis = [...byHash.values()].find(op => op.action === 'create' && didFromGenesis(op) === did);
  if (!genesis || validateGenesis(did, genesis)) return out;

  const children = new Map();
  for (const op of byHash.values()) {
    if (op === genesis || op.did !== did) continue;
    if (!children.has(op.prev)) children.set(op.prev, []);
    children.get(op.prev).push(op);
  }
  const root = {
    did, seq: 0, head: opHash(genesis), created: genesis.created,
    signingKey: genesis.signingKey, recoveryKey: genesis.recoveryKey,
    actor: genesis.actor, signingKeys: [genesis.signingKey]
  };
  out.set(root.head, genesis);
  const queue = [root];
  while (queue.length) {
    const state = queue.shift();
    for (const op of children.get(state.head) || []) {
      const r = applyOperation(state, op);
      if (r.error || out.has(r.state.head)) continue;
      out.set(r.state.head, op);
      queue.push(r.state);
    }
  }
  return out;
}

module.exports = {
  DID_PREFIX,
  validOperations,
  opHash,
  didFromGenesis,
  createGenesis,
  createOperation,
  resolveLog
};
