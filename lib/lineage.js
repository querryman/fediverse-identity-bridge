// lineage.js — FEP-390 lineage resolver (Ed25519-compatible)
//
// Resolves full migration lineage from either:
//   - start actor URL
//   - subject DID
// --------------------------------------------------------------

const storage = require('./storage');
const vcResolution = require('./vc-resolution');

/* --------------------------------------------------------------
 * Normalize an actor URL (canonical form)
 * ------------------------------------------------------------*/
function normalizeActor(url) {
  if (!url) return null;
  return String(url)
    .trim()
    .replace(/#.*$/, '')     // remove fragments
    .replace(/\/+$/, '');    // remove trailing slash
}

/* --------------------------------------------------------------
 * Extract relevant VC fields
 * ------------------------------------------------------------*/
function unpackVC(vc) {
  const cs = vc.credentialSubject || {};
  return {
    id: vc.id,
    issuerDid: vc.issuer,
    subjectDid: cs.id,
    oldActor: normalizeActor(cs.oldActor),
    newActor: normalizeActor(cs.newActor)
  };
}

/* --------------------------------------------------------------
 * Main chain resolver — actor → actor → actor…
 * ------------------------------------------------------------*/
async function resolveLineage(startActor, opts = {}) {
  const start = normalizeActor(startActor);
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 10;

  const chain = [];
  const issues = [];
  const visited = new Set();
  let current = start;

  while (true) {
    if (!current) break;

    // 1. Cycle Detection
    if (visited.has(current)) {
      issues.push(`Cycle detected involving: ${current}`);
      break;
    }
    visited.add(current);

    // 2. Fork Detection: check if multiple VCs originate from this oldActor
    try {
      // In file-based storage, we check the registry for multiple moves
      if (typeof storage.getVCsByOldActor === 'function') {
        const forks = await storage.getVCsByOldActor(current);
        if (Array.isArray(forks) && forks.length > 1) {
          issues.push(`Fork detected for actor: ${current} (multiple migration VCs)`);
          break;
        }
      }
    } catch (e) {
      // Non-fatal; continue resolution
    }

    // 3. Resolve VC using dual-strategy (Authoritative + Cached)
    const resolved = await vcResolution.resolveVC(current);

    if (!resolved) {
      // Reached terminal node (no migration VC found for this actor)
      break;
    }

    const vc = resolved.vc;
    const node = unpackVC(vc);
    chain.push(node);

    // 4. Revocation Check
    const revoked = await vcResolution.isVCRevoked(vc, current);
    if (revoked) {
      issues.push(`VC revoked for actor: ${current}`);
      break;
    }

    // 5. Depth Guard
    if (chain.length >= maxDepth) {
      issues.push(`Max chain depth exceeded (${maxDepth}) at actor: ${current}`);
      break;
    }

    // Follow the chain to next hop
    current = node.newActor;
  }

  return {
    start,
    end: current,
    chain,
    issues
  };
}

/* --------------------------------------------------------------
 * DID-based resolver
 * ------------------------------------------------------------*/
async function resolveLineageByDid(subjectDid) {
  // Fetch all VCs where subjectDid matches from local storage
  const list = storage.getVCsBySubject(subjectDid);

  if (!list || list.length === 0) {
    return {
      start: subjectDid,
      end: subjectDid,
      chain: [],
      issues: ["No migration VCs found for this DID"]
    };
  }

  // Ambiguity Check: If the same DID has multiple disjointed migration start points
  if (list.length > 1) {
    // Note: This often happens if a user is migrated, but the resolver 
    // hasn't yet linked them into a single linear chain.
    const issues = ["Multiple VCs found for same DID (ambiguous origin)"];
    
    // We attempt to resolve from the first one found, but flag the issue
    const u = unpackVC(list[0]);
    const result = await resolveLineage(u.oldActor);
    return { ...result, issues: [...result.issues, ...issues] };
  }

  const only = list[0];
  const u = unpackVC(only);

  return resolveLineage(u.oldActor);
}

/* --------------------------------------------------------------
 * EXPORTS
 * ------------------------------------------------------------*/
module.exports = {
  resolveLineage,
  resolveLineageByDid
};