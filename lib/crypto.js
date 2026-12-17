// crypto.js — Ed25519-only cryptographic operations
const crypto = require("crypto");

// Polyfill for noble compatibility
if (!global.crypto) global.crypto = {};
if (!global.crypto.subtle) global.crypto.subtle = crypto.webcrypto.subtle;

let ed25519Module = null;

async function getEd25519() {
  if (ed25519Module) return ed25519Module;
  const ed = await import("@noble/ed25519");

  const sha512 = (msg) => {
    const hash = crypto.createHash("sha512");
    hash.update(msg);
    return hash.digest();
  };

  if (!ed.utils) ed.utils = {};
  ed.utils.sha512 = ed.utils.sha512 || sha512;
  if (!ed.hashes) ed.hashes = {};
  ed.hashes.sha512 = ed.hashes.sha512 || sha512;

  ed25519Module = ed;
  return ed;
}

async function generateKeypairEd25519() {
  const ed = await getEd25519();
  const priv = crypto.randomBytes(32);
  const getPub = ed.getPublicKey ?? ed.getPublicKeyAsync;
  const pub = await getPub(priv);

  return {
    type: "ed25519",
    publicKey: Buffer.from(pub).toString("base64"),
    privateKey: priv.toString("base64")
  };
}

async function signEd25519(privateKeyB64, msg) {
  // RESEARCH GUARD: Prevents ERR_INVALID_ARG_TYPE by validating key presence
  if (!privateKeyB64) {
      throw new TypeError("signEd25519: No private key provided for signing.");
  }

  const ed = await getEd25519();
  const priv = Buffer.from(privateKeyB64, "base64");
  const signFn = ed.sign ?? ed.signAsync;
  const msgBytes = Buffer.isBuffer(msg) ? msg : Buffer.from(String(msg));
  const sig = await signFn(msgBytes, priv);
  return Buffer.from(sig).toString("base64");
}

async function verifyEd25519(publicKeyB64, msg, sigB64) {
  const ed = await getEd25519();
  const pub = Buffer.from(publicKeyB64, "base64");
  const sig = Buffer.from(sigB64, "base64");
  const verifyFn = ed.verify ?? ed.verifyAsync;
  const msgBytes = Buffer.isBuffer(msg) ? msg : Buffer.from(String(msg));
  return await verifyFn(sig, msgBytes, pub);
}

module.exports = {
  generateKeypairEd25519,
  signEd25519,
  verifyEd25519
};