// sidecar/store.js — Durable, append-only storage for the sidecar.
//
// Fixes two legacy storage problems found in the audit:
//   * lib/storage.js skipped a write when another was in flight (data loss)
//   * lib/storage-redis.js expired credentials after 24 h (history loss)
// Here every write is appended to a JSON-lines file through one serialized
// queue, and nothing expires. Identity operations are self-authenticating,
// so only operations that are valid on some branch of their DID are kept.

const fs = require('fs');
const path = require('path');
const { opHash, validOperations, DID_PREFIX } = require('../lib/protocol/log');

const MAX_SNAPSHOTS_PER_ACTOR = 20;

class Store {
  constructor(dir, { skipKnown = true } = {}) {
    this.skipKnown = skipKnown;
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.opsFile = path.join(dir, 'operations.jsonl');
    this.actorsFile = path.join(dir, 'actors.jsonl');
    this.logs = new Map();   // did -> Map<hash, op>
    this.actors = new Map(); // actor id -> [{ doc, fetchedAt }] oldest first
    this.statementsFile = path.join(dir, 'statements.jsonl');
    this.statements = new Map(); // local actor id -> Map<did, statement> (latest per DID)
    this.queue = Promise.resolve();
    this._load();
  }

  _load() {
    for (const line of readLines(this.opsFile)) {
      const { did, op } = line;
      if (!this.logs.has(did)) this.logs.set(did, new Map());
      this.logs.get(did).set(opHash(op), op);
    }
    for (const rec of readLines(this.actorsFile)) this._rememberActor(rec);
    for (const rec of readLines(this.statementsFile)) this._setStatement(rec.actor, rec.statement);
  }

  _setStatement(actor, statement) {
    if (!this.statements.has(actor)) this.statements.set(actor, new Map());
    this.statements.get(actor).set(statement.subject, statement);
  }

  /** Identity statement to publish in a LOCAL actor's document (registered by its owner). */
  async setStatement(actor, statement) {
    this._setStatement(actor, statement);
    this._append(this.statementsFile, { actor, statement });
    await this.flush();
  }

  statementsFor(actor) {
    return [...(this.statements.get(actor) || new Map()).values()];
  }

  _append(file, record) {
    const line = JSON.stringify(record) + '\n';
    this.queue = this.queue.then(() => fs.promises.appendFile(file, line, 'utf8'));
    return this.queue;
  }

  /** Wait until every queued write has reached the file. */
  flush() {
    return this.queue;
  }

  getOps(did) {
    return [...(this.logs.get(did) || new Map()).values()];
  }

  knownDids() {
    return [...this.logs.keys()];
  }

  /**
   * Add operations for `did`. Keeps only those that are valid on some branch
   * of the DID's tree once combined with what is already stored.
   * Returns the newly added operations.
   */
  async addOps(did, ops) {
    if (typeof did !== 'string' || !did.startsWith(DID_PREFIX)) throw new Error('bad did');
    const existing = this.logs.get(did) || new Map();
    if (this.skipKnown) {
      // Already-stored operations need no second signature check.
      ops = (ops || []).filter(op => { try { return !existing.has(opHash(op)); } catch { return true; } });
      if (ops.length === 0) return [];
    }
    const valid = validOperations(did, [...existing.values(), ...(ops || [])]);
    const added = [];
    for (const [h, op] of valid) {
      if (existing.has(h)) continue;
      existing.set(h, op);
      added.push(op);
    }
    if (added.length) {
      this.logs.set(did, existing);
      for (const op of added) this._append(this.opsFile, { did, op });
      await this.flush();
    }
    return added;
  }

  _rememberActor({ id, doc, fetchedAt }) {
    const list = this.actors.get(id) || [];
    const last = list[list.length - 1];
    if (last && JSON.stringify(last.doc) === JSON.stringify(doc)) {
      last.lastSeenAt = fetchedAt;
      return false;
    }
    list.push({ doc, fetchedAt, lastSeenAt: fetchedAt });
    // Keep the first snapshot forever (it predates any later takeover) plus the newest ones.
    if (list.length > MAX_SNAPSHOTS_PER_ACTOR) list.splice(1, list.length - MAX_SNAPSHOTS_PER_ACTOR);
    this.actors.set(id, list);
    return true;
  }

  /** Record an actor document that this server fetched from the actor's own URL. */
  async rememberActor(doc, fetchedAt = new Date().toISOString()) {
    const rec = { id: doc.id, doc, fetchedAt };
    if (this._rememberActor(rec)) {
      this._append(this.actorsFile, rec);
      await this.flush();
    }
  }

  /** All cached snapshots of an actor document, oldest first. */
  actorSnapshots(id) {
    return (this.actors.get(id) || []).map(s => s.doc);
  }
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn last line after a crash is skipped */ }
  }
  return out;
}

module.exports = { Store };
