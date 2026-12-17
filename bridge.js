// bridge.js — Final Ed25519-Only FEP-c390 Migration Verifier with Worker Pool
// -------------------------------------------------------------------------

const express = require("express");
const bodyParser = require("body-parser");
const fetch = require("node-fetch");
const cors = require('cors');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');

// Use Redis storage if configured, otherwise fall back to file-based storage
const storage = process.env.REDIS_HOST
  ? require("./lib/storage-redis")
  : require("./lib/storage");

const { resolveLineage, resolveLineageByDid } = require("./lib/lineage");
const { getBase64FromDid } = require("./lib/did");
const { signEd25519, verifyEd25519 } = require("./lib/crypto");
const vcResolution = require("./lib/vc-resolution");

/* -------------------------------------------------------
 * Worker Pool Setup
 * ----------------------------------------------------- */
const poolSize = os.cpus().length;
const workers = [];
let nextWorker = 0;
const pendingVerifications = new Map();

// Initialize the pool
for (let i = 0; i < poolSize; i++) {
  const worker = new Worker(path.join(__dirname, './lib/crypto-worker.js'));
  
  worker.on('message', ({ id, isValid, error }) => {
    const task = pendingVerifications.get(id);
    if (task) {
      clearTimeout(task.timeout); // Prevent the safety timeout from firing
      if (error) console.error(`Worker Error for task ${id}:`, error);
      task.resolve(isValid);
      pendingVerifications.delete(id);
    }
  });

  worker.on('error', (err) => {
    console.error(`Worker Thread ${i} Critical Error:`, err);
  });

  workers.push(worker);
}

/* -------------------------------------------------------
 * Canonical JSON with stable key sorting
 * ----------------------------------------------------- */
function canonicalize(obj) {
  return JSON.stringify(sortObject(obj));
}

function sortObject(o) {
  if (Array.isArray(o)) return o.map(sortObject);
  if (o && typeof o === "object") {
    const out = {};
    for (const k of Object.keys(o).sort()) {
      out[k] = sortObject(o[k]);
    }
    return out;
  }
  return o;
}

/* -------------------------------------------------------
 * Create Migration VC Unsigned
 * ----------------------------------------------------- */
async function createMigrationVCUnsigned({issuerDid,subjectDid,oldActor,newActor}) {
  const issuanceDate = new Date().toISOString();
  const vc = {
    "@context": ["https://www.w3.org/2018/credentials/v1"],
    id: `${oldActor}/credentials/migration/${Date.now()}`,
    type: ["VerifiableCredential", "MigrationCredential"],
    issuer: issuerDid,
    issuanceDate,
    credentialSubject: {
      id: subjectDid,
      oldActor,
      newActor
    }
  };
  return vc;
}

/* -------------------------------------------------------
 * Verify Migration VC (Pooled Worker Execution)
 * ----------------------------------------------------- */
async function verifyMigrationVC(vc, publicKeyBase64) {
  if (!vc?.proof?.signature) return false;

  const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const signature = vc.proof.signature;
  
  const stripped = { ...vc };
  delete stripped.proof;
  const canonical = canonicalize(stripped);

  return new Promise((resolve) => {
    // Safety Timeout: Prevent hanging if a worker thread crashes or skips a message
    const timeout = setTimeout(() => {
      if (pendingVerifications.has(id)) {
        console.warn(`Verification task ${id} timed out after 4000ms`);
        pendingVerifications.delete(id);
        resolve(false); 
      }
    }, 4000);

    pendingVerifications.set(id, { resolve, timeout });

    // Round-robin worker selection
    const worker = workers[nextWorker];
    nextWorker = (nextWorker + 1) % poolSize;

    worker.postMessage({ 
      publicKeyBase64, 
      message: canonical, 
      signature, 
      id 
    });
  });
}

// FETCH HELPERS
async function fetchAuthoritativeVC(actorUrl) {
  const resolved = await vcResolution.resolveVC(actorUrl);
  return resolved ? resolved.vc : null;
}

async function fetchRevocationStatus(actorUrl) {
  return vcResolution.getRevocationStatus(actorUrl);
}

// Chain follower
async function followChain(vc) {
  let current = vc;
  for (let i = 0; i < 10; i++) {
    const next = current?.credentialSubject?.newActor;
    if (!next) break;
    const remote = await fetchAuthoritativeVC(next);
    if (!remote) break;
    const status = await fetchRevocationStatus(next);
    if (status?.[remote.id]?.revoked) break;
    current = remote;
  }
  return current;
}

// Express setup
const app = express();
app.use(bodyParser.json());
app.use(cors());

app.post("/migrate", async (req, res) => {
  const { issuerDid, subjectDid, oldActor, newActor } = req.body;
  if (!issuerDid || !subjectDid || !oldActor || !newActor) {
    return res.status(400).json({ error: "Required fields missing" });
  }
  try {
    const vc = await createMigrationVCUnsigned({ issuerDid, subjectDid, oldActor, newActor });
    await storage.saveCredential(vc);
    res.json({ vc });
  } catch (e) {
    res.status(500).json({ error: "internal" });
  }
});

app.post("/store", async (req, res) => {
  const vc = req.body.vc || req.body;
  if (!vc || !vc.id || !vc.proof) return res.status(400).json({ error: "Signed VC required" });

  try {
    const issuerDid = vc.issuer;
    let publicPem = await storage.getDid(issuerDid);
    if (!publicPem && issuerDid.startsWith("did:key:z")) {
      const publicKeyBase64 = getBase64FromDid(issuerDid);
      if (publicKeyBase64) {
        publicPem = publicKeyBase64;
        await storage.putDid(issuerDid, publicKeyBase64);
      }
    }
    if (!publicPem) return res.status(400).json({ error: "Unknown issuer" });

    const ok = await verifyMigrationVC(vc, publicPem);
    if (!ok) return res.status(400).json({ error: "Invalid signature" });

    await storage.saveCredential(vc);
    res.json({ ok: true, vc });
  } catch (e) {
    res.status(500).json({ error: "internal" });
  }
});

app.post("/verify", async (req, res) => {
  try {
    const vc = req.body.vc || req.body;
    if (!vc) return res.json({ valid: false, reason: "missing_vc" });

    const issuerDid = vc.issuer;
    let publicPem = await storage.getDid(issuerDid);
    
    if (!publicPem && issuerDid.startsWith("did:key:z")) {
      const publicKeyBase64 = getBase64FromDid(issuerDid);
      if (publicKeyBase64) {
        publicPem = publicKeyBase64;
        await storage.putDid(issuerDid, publicKeyBase64);
      }
    }
    
    if (!publicPem) return res.json({ valid: false, reason: "unknown_issuer" });

    const ok = await verifyMigrationVC(vc, publicPem);
    if (!ok) return res.json({ valid: false, reason: "invalid_signature" });

    const rev = await fetchRevocationStatus(vc.credentialSubject.oldActor);
    if (rev?.[vc.id]?.revoked) return res.json({ valid: false, reason: "revoked" });

    const terminal = await followChain(vc);
    await storage.saveCredential(vc);
    res.json({ valid: true, vc: terminal });
  } catch (e) {
    res.status(500).json({ valid: false, reason: "internal" });
  }
});

app.get("/lineage/actor", async (req, res) => {
  if (!req.query.url) return res.status(400).json({ error: "missing ?url=" });
  res.json(await resolveLineage(req.query.url));
});

app.get("/lineage/did/:d", async (req, res) => {
  res.json(await resolveLineageByDid(req.params.d));
});

app.get("/resolve/:did", async (req, res) => {
  const pem = await storage.getDid(req.params.did);
  if (!pem) return res.status(404).json({ error: "not_found" });
  res.json({ did: req.params.did, publicPem: pem });
});

app.post("/register", async (req, res) => {
  try {
    const { did, publicKey } = req.body || {};
    if (!did || !publicKey) return res.status(400).json({ error: "did and publicKey required" });
    await storage.putDid(did, publicKey);
    res.json({ ok: true, did, publicKey });
  } catch (e) {
    res.status(500).json({ error: "internal" });
  }
});

function listen(port = process.env.BRIDGE_PORT || 4000) {
  const host = '127.0.0.1'; 
  return new Promise(resolve => {
    const srv = app
      .listen(port, host, () => {
        console.log(`Bridge listening on ${host}:${port} (Multi-Worker Pool: ${poolSize} threads)`);
        resolve(srv);
      })
      .on("error", err => {
        if (err.code === "EADDRINUSE") return resolve(listen(port + 1));
        throw err;
      });
  });
}

if (require.main === module) listen();

const shutdown = async () => {
  console.log("\nGracefully shutting down Bridge and Worker Pool...");
  // Terminate all workers in the pool
  await Promise.all(workers.map(w => w.terminate()));
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

module.exports = { app, listen };