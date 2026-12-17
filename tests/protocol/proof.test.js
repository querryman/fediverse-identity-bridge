const assert = require('assert');
const path = require('path');
const { proof, keys, jcs } = require('../../lib/protocol');

const FIX = path.join(__dirname, '..', 'fixtures', 'w3c-eddsa-jcs-2022');
const keyPair = require(path.join(FIX, 'keyPair.json'));
const unsigned = require(path.join(FIX, 'unsigned.json'));
const signedVector = require(path.join(FIX, 'signedJCS.json'));

function vectorKeyPair() {
  // privateKeyMultibase = base58btc( 0x80 0x26 || 32-byte seed )
  const raw = keys.decodeMultibase58(keyPair.privateKeyMultibase);
  assert.deepStrictEqual([...raw.subarray(0, 2)], [0x80, 0x26]);
  return keys.keyPairFromSecret(raw.subarray(2));
}

describe('eddsa-jcs-2022 Data Integrity proofs', () => {
  it('derives the W3C test vector public key', () => {
    const kp = vectorKeyPair();
    assert.strictEqual(kp.didKey, 'did:key:' + keyPair.publicKeyMultibase);
  });

  it('verifies the W3C signed test vector', () => {
    const v = proof.verify(signedVector);
    assert.deepStrictEqual(v, { valid: true, signer: 'did:key:' + keyPair.publicKeyMultibase });
  });

  it('produces the byte-identical W3C proofValue', () => {
    const signed = proof.sign(unsigned, vectorKeyPair(), { created: signedVector.proof.created });
    assert.strictEqual(signed.proof.proofValue, signedVector.proof.proofValue);
    assert.strictEqual(jcs.canonicalize(signed), jcs.canonicalize(signedVector));
  });

  it('rejects a change to a nested field (the legacy canonicalisation bug)', () => {
    const tampered = JSON.parse(JSON.stringify(signedVector));
    tampered.credentialSubject.alumniOf = 'Somewhere Else';
    assert.strictEqual(proof.verify(tampered).valid, false);
  });

  it('rejects the wrong proof purpose', () => {
    assert.strictEqual(proof.verify(signedVector, { proofPurpose: 'authentication' }).reason, 'wrong_proof_purpose');
  });

  it('rejects a proof whose verificationMethod points at a different key', () => {
    const other = keys.generateKeyPair();
    const tampered = JSON.parse(JSON.stringify(signedVector));
    tampered.proof.verificationMethod = keys.verificationMethodFor(other.didKey);
    assert.strictEqual(proof.verify(tampered).valid, false);
  });
});
