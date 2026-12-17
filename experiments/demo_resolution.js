const fetch = require("node-fetch");
const { generateVC } = require("./helpers/bench_utils");

async function runDemo() {
  const BRIDGE_URL = "http://127.0.0.1:4000";

  console.log("=== DID Resolution Demo ===");

  // 1. Generate a new identity and register it
  console.log("\n1. Generating new Identity (Alice)...");
  const { issuerDid, publicKey } = await generateVC();
  console.log(`   Generated DID: ${issuerDid}`);
  console.log(`   Public Key:    ${publicKey.slice(0, 30)}...`);

  console.log(`\n1.5. Registering ${issuerDid} with Bridge API...`);
  const regRes = await fetch(`${BRIDGE_URL}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ did: issuerDid, publicKey: publicKey })
  });
  const regData = await regRes.json();
  console.log(`     Registration Response:`, regData);

  // 2. Resolve the DID via the Bridge
  console.log(`\n2. Resolving ${issuerDid} via Bridge...`);
  try {
    const start = Date.now();
    const response = await fetch(`${BRIDGE_URL}/resolve/${issuerDid}`);
    const data = await response.json();
    const duration = Date.now() - start;

    if (data.ok || data.publicPem) { // Bridge returns publicPem
      console.log(`   Resolution Success (${duration}ms)`);
      console.log(`   Retrieved Key: ${data.publicPem}`);
        
      const matches = data.publicPem === publicKey;
      console.log(`   Integrity Check: ${matches ? "PASSED" : "FAILED"}`);
    } else {
      console.log("   Resolution failed: DID not found in registry.");
    }
  } catch (err) {
    console.error("   Error connecting to Bridge. Is it running?");
  }
}

runDemo();