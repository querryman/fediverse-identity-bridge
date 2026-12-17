const fetch = require("node-fetch");
const { generateKeypairEd25519, signEd25519 } = require("../../lib/crypto");
const { getDidFromPublicKey } = require("../../lib/did");
const storage = require("../../lib/storage");
const fs = require("fs");

function sortObject(o) {
  if (Array.isArray(o)) return o.map(sortObject);
  if (o && typeof o === "object") {
    const out = {};
    for (const k of Object.keys(o).sort()) out[k] = sortObject(o[k]);
    return out;
  }
  return o;
}

async function generateVC() {
  const kp = await generateKeypairEd25519();
  const issuerDid = await getDidFromPublicKey(kp.publicKey);
  await storage.putDid(issuerDid, kp.publicKey);
  const vc = {
    "@context": ["https://www.w3.org/2018/credentials/v1"],
    id: `vc:test:${Date.now()}:${Math.random()}`,
    type: ["VerifiableCredential", "MigrationCredential"],
    issuer: issuerDid,
    issuanceDate: new Date().toISOString(),
    credentialSubject: {
      id: issuerDid,
      oldActor: `http://example.org/old/${Math.random()}`,
      newActor: `http://example.org/new/${Math.random()}`
    }
  };
  const toSign = JSON.stringify(sortObject(vc));
  vc.proof = {
    type: "Ed25519Signature2020",
    created: vc.issuanceDate,
    proofPurpose: "assertionMethod",
    verificationMethod: `${issuerDid}#owner`,
    signature: await signEd25519(kp.privateKey, toSign)
  };
  return { vc, issuerDid, publicKey: kp.publicKey };
}

async function runLoadTest({ vc, total, concurrency, csvPath, monitor, baseUrl = "http://127.0.0.1:4000" }) {
  let completed = 0;
  const results = [], writeBuffer = [];

  async function worker() {
    while (true) {
      const index = completed++;
      if (index >= total) break;
      const start = Date.now();
      let ok = false, latency = 0;
      try {
        const res = await fetch(`${baseUrl}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ vc }),
          timeout: 5000 // Strict threshold for failures
        });
        const json = await res.json().catch(() => null);
        latency = Date.now() - start;
        if (json && json.valid === true && latency < 5000) ok = true;
      } catch {
        latency = Date.now() - start;
        ok = false;
      }
      const snap = monitor.lastSample();
      const statusBit = ok ? 1 : 0; // Fixes JSON parsing failures
      writeBuffer.push([index, latency, statusBit, snap.bridgeRAM || 0].join(","));
      if (writeBuffer.length >= 20 || index === total - 1) {
        fs.appendFileSync(csvPath, writeBuffer.join("\n") + "\n");
        writeBuffer.length = 0;
      }
      results.push(latency);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  results.sort((a, b) => a - b);
  return { 
    avgLatency: results.reduce((a, b) => a + b, 0) / results.length, 
    p95: results[Math.floor(results.length * 0.95)] || 0,
    p99: results[Math.floor(results.length * 0.99)] || 0
  };
}

module.exports = { generateVC, runLoadTest };