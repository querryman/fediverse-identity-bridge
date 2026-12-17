// lib/protocol/proof.js — W3C Data Integrity proofs, cryptosuite eddsa-jcs-2022
//
// The same proof format FEP-c390 (Identity Proofs) and FEP-8b32 (Object
// Integrity Proofs) use, so documents signed here can be checked by other
// Fediverse software that implements those FEPs.
//
// Algorithm (W3C VC Data Integrity EdDSA Cryptosuites v1.0, eddsa-jcs-2022):
//   proofConfig = proof options without proofValue (+ the document's @context)
//   hashData    = SHA-256(JCS(proofConfig)) || SHA-256(JCS(document without proof))
//   proofValue  = multibase base58btc( Ed25519.sign(hashData) )

const { canonicalize } = require('./jcs');
const keys = require('./keys');

function hashData(unsecured, proofConfig) {
  return Buffer.concat([
    keys.sha256(canonicalize(proofConfig)),
    keys.sha256(canonicalize(unsecured))
  ]);
}

function withoutProof(doc) {
  const copy = { ...doc };
  delete copy.proof;
  return copy;
}

/**
 * Sign a JSON document.
 * @param {object} doc      document (any existing proof is replaced)
 * @param {object} keyPair  { secretKey, didKey } from keys.js
 * @param {object} opts     { proofPurpose = 'assertionMethod', created }
 */
function sign(doc, keyPair, opts = {}) {
  const unsecured = withoutProof(doc);
  const proofConfig = {
    type: 'DataIntegrityProof',
    cryptosuite: 'eddsa-jcs-2022',
    verificationMethod: keys.verificationMethodFor(keyPair.didKey),
    proofPurpose: opts.proofPurpose || 'assertionMethod',
    created: opts.created || new Date().toISOString()
  };
  if (unsecured['@context']) proofConfig['@context'] = unsecured['@context'];

  const sig = keys.sign(keyPair.secretKey, hashData(unsecured, proofConfig));
  // The proof keeps its @context, as in the W3C eddsa-jcs-2022 test vectors.
  return { ...unsecured, proof: { ...proofConfig, proofValue: keys.multibase58(sig) } };
}

/**
 * Verify a signed document.
 * Returns { valid, signer, reason } where signer is the did:key that signed it.
 * A caller must still check that `signer` is a key it is willing to accept.
 */
function verify(doc, { proofPurpose = 'assertionMethod' } = {}) {
  const proof = doc && doc.proof;
  if (!proof || typeof proof !== 'object') return { valid: false, reason: 'missing_proof' };
  if (proof.type !== 'DataIntegrityProof' || proof.cryptosuite !== 'eddsa-jcs-2022') {
    return { valid: false, reason: 'unsupported_proof' };
  }
  if (proof.proofPurpose !== proofPurpose) return { valid: false, reason: 'wrong_proof_purpose' };
  if (typeof proof.verificationMethod !== 'string') return { valid: false, reason: 'missing_verification_method' };

  const signer = proof.verificationMethod.split('#')[0];
  let publicKey;
  try {
    publicKey = keys.publicKeyFromDidKey(signer);
  } catch {
    return { valid: false, reason: 'unresolvable_verification_method' };
  }
  if (proof.verificationMethod !== keys.verificationMethodFor(signer)) {
    return { valid: false, reason: 'bad_verification_method_fragment' };
  }

  let sig;
  try { sig = keys.decodeMultibase58(proof.proofValue); } catch { return { valid: false, reason: 'bad_proof_value' }; }

  const unsecured = withoutProof(doc);
  const proofConfig = { ...proof };
  delete proofConfig.proofValue;
  if (unsecured['@context']) proofConfig['@context'] = unsecured['@context'];

  let data;
  try { data = hashData(unsecured, proofConfig); } catch { return { valid: false, reason: 'not_canonicalizable' }; }
  const ok = keys.verify(publicKey, data, sig);
  return ok ? { valid: true, signer } : { valid: false, reason: 'bad_signature', signer };
}

module.exports = { sign, verify };
