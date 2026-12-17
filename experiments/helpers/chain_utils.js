// helpers/chain_utils.js
/**
 * Utility to generate synthetic multi-hop migration chains
 * usable by bench_chain_depth.js.
 */

const crypto = require("crypto");
const { generateKeypairEd25519 } = require("../../lib/crypto"); // Matches crypto.js
const { getDidFromPublicKey } = require("../../lib/did");       // Matches did.js
const { createMigrationVC } = require("../../lib/vc");           // Matches vc.js
const storage = require("../../lib/storage");

/**
 * Generate a synthetic chain:
 * depth=4 → A → B → C → D → E
 * Returns the FIRST VC (A→B)
 */
async function generateMultiHopChain(depth) {
  if (depth < 1) throw new Error("Depth must be >= 1");

  const actors = [];
  const keys = [];
  const dids = [];

  // Create actors A0..AN
  for (let i = 0; i <= depth; i++) {
    const actor = `http://example.org/actor/${crypto.randomUUID()}`;
    const pair = await generateKeypairEd25519(); // Ensure await
    const did = await getDidFromPublicKey(pair.publicKey);

    actors.push(actor);
    keys.push(pair.privateKey);
    dids.push(did);

    // Register DID in the shared storage
    await storage.putDid(did, pair.publicKey);
  }

  let firstVC = null;

  // Build and store VCs: A0→A1, A1→A2, ..., A{N-1}→AN
  for (let i = 0; i < depth; i++) {
    const vc = await createMigrationVC({
      issuerDid: dids[i],
      subjectDid: dids[i + 1],
      oldActor: actors[i],
      newActor: actors[i + 1],
      issuerPrivatePem: keys[i] // Correct key name for vc.js
    });

    if (i === 0) firstVC = vc;

    // The bridge will load this on startup
    await storage.saveCredential(vc);
  }

  return firstVC;
}

module.exports = { generateMultiHopChain };