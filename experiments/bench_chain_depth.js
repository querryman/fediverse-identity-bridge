/**
 * bench_chain_depth.js
 * Measures verification latency across VC chain depths.
 * Optimized with Warm Start to remove process startup noise.
 * Results written to results/chain_<timestamp>/
 */

const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");
const { generateMultiHopChain } = require("./helpers/chain_utils");

function nowFolder() {
  return `chain_${new Date().toISOString().replace(/[:.]/g, "-")}`;
}

async function main() {
  console.log("=== Optimized Chain Depth Benchmark (Warm Start) ===\n");

  const OUTDIR = path.join(__dirname, "results", nowFolder());
  fs.mkdirSync(OUTDIR, { recursive: true });

  const CSV = path.join(OUTDIR, "chain_raw.csv");
  fs.writeFileSync(CSV, "depth,latency_ms,valid\n");

  const depths = [1, 2, 4, 8, 16, 32];
  const { spawn } = require("child_process");
  const BRIDGE_PATH = path.join(__dirname, "../bridge.js");
  const BRIDGE_PORT = 5000; 

  function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

  // 1. START BRIDGE ONCE (Warm Start)
  // This removes the ~800ms Node.js startup and Express binding overhead from individual results
  console.log(`Starting bridge on port ${BRIDGE_PORT} (Warm Start)...`);
  const bridge = spawn("node", [BRIDGE_PATH], {
    env: {
      ...process.env,
      BRIDGE_PORT: BRIDGE_PORT.toString(),
      BRIDGE_OFFLINE: "true"
    },
    stdio: "ignore",
    shell: false
  });

  // Give the bridge process sufficient time to fully initialize and load the registry
  await sleep(5000);
  console.log("Performing cryptographic warm-up...");
try {
  await fetch(`http://127.0.0.1:${BRIDGE_PORT}/resolve/dummy`); // Forces internal module load
} catch (e) {}

  for (const depth of depths) {
    console.log(`Building synthetic chain of depth ${depth}...`);
    // Generates actors and VCs, writing them to the shared registry on disk
    const firstVC = await generateMultiHopChain(depth);

    // Short wait for the bridge's storage logic to detect or permit file access
    await sleep(500);

    console.log(`Verifying first VC in ${depth}-hop chain...`);

    const start = Date.now();
    let valid = false;
    try {
      // Using 127.0.0.1 directly to bypass DNS/IPv6 (::1) lookup delays
      const resp = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vc: firstVC })
      });
      const json = await resp.json();
      valid = json.valid === true;
    } catch (e) {
      console.log("Fetch error:", e.message);
    }

    const latency = Date.now() - start;
    console.log(`Depth ${depth} → ${latency} ms (valid=${valid})\n`);
    fs.appendFileSync(CSV, `${depth},${latency},${valid}\n`);
  }

  // 2. SHUTDOWN BRIDGE AFTER ALL TESTS
  console.log("Benchmark complete. Shutting down bridge...");
  bridge.kill();
  await sleep(1000); // wait for port release

  const summary = {
    depths,
    note: "Benchmarked using a persistent bridge instance to isolate logic latency from process startup overhead."
  };

  fs.writeFileSync(
    path.join(OUTDIR, "chain_summary.json"),
    JSON.stringify(summary, null, 2)
  );

  console.log("Results saved to:", OUTDIR);
}

main();