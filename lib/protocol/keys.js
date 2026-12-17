// lib/protocol/keys.js — Ed25519 keys, did:key and multibase helpers
//
// Uses Node's built-in Ed25519 (no third-party crypto). Keys are handled as
// raw 32-byte values; public keys are exchanged only as did:key strings so
// there is no separate "DID -> key" registry that could be overwritten.

const crypto = require('crypto');
const bs58 = require('bs58');

const ED25519_PUB_PREFIX = Buffer.from([0xed, 0x01]);

const b64url = buf => Buffer.from(buf).toString('base64url');

function multibase58(bytes) {
  return 'z' + bs58.encode(Buffer.from(bytes));
}

function decodeMultibase58(str) {
  if (typeof str !== 'string' || !str.startsWith('z')) throw new Error('expected base58btc multibase');
  return Buffer.from(bs58.decode(str.slice(1)));
}

function didKeyFromPublicKey(raw) {
  const pub = Buffer.from(raw);
  if (pub.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return 'did:key:' + multibase58(Buffer.concat([ED25519_PUB_PREFIX, pub]));
}

// Returns the raw 32-byte key, or throws if the string is not an Ed25519 did:key.
function publicKeyFromDidKey(didKey) {
  if (typeof didKey !== 'string' || !didKey.startsWith('did:key:z')) throw new Error('not a did:key');
  const id = didKey.slice('did:key:'.length).split('#')[0];
  const bytes = decodeMultibase58(id);
  if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 0x01) throw new Error('not an Ed25519 did:key');
  return bytes.subarray(2);
}

function isDidKey(s) {
  try { publicKeyFromDidKey(s); return true; } catch { return false; }
}

// did:key verification method id, as the did:key spec defines it.
function verificationMethodFor(didKey) {
  const id = didKey.slice('did:key:'.length);
  return `${didKey}#${id}`;
}

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = Buffer.from(jwk.x, 'base64url');
  return {
    publicKey: pub,
    secretKey: Buffer.from(jwk.d, 'base64url'),
    didKey: didKeyFromPublicKey(pub)
  };
}

// PKCS#8 DER header for a raw 32-byte Ed25519 seed (RFC 8410).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function privateKeyObject(secretKey) {
  const seed = Buffer.from(secretKey);
  if (seed.length !== 32) throw new Error('Ed25519 secret key must be 32 bytes');
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

function keyPairFromSecret(secretKey) {
  const jwk = crypto.createPublicKey(privateKeyObject(secretKey)).export({ format: 'jwk' });
  const pub = Buffer.from(jwk.x, 'base64url');
  return { publicKey: pub, secretKey: Buffer.from(secretKey), didKey: didKeyFromPublicKey(pub) };
}

function sign(secretKey, data) {
  return crypto.sign(null, Buffer.from(data), privateKeyObject(secretKey));
}

function verify(publicKey, data, signature) {
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64url(publicKey) }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(data), key, Buffer.from(signature));
  } catch {
    return false;
  }
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

module.exports = {
  generateKeyPair,
  keyPairFromSecret,
  didKeyFromPublicKey,
  publicKeyFromDidKey,
  isDidKey,
  verificationMethodFor,
  multibase58,
  decodeMultibase58,
  sign,
  verify,
  sha256
};
