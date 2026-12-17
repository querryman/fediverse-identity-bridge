const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");
const { generateVC, runLoadTest } = require("./helpers/bench_utils");
const { ProcessMonitor } = require("./helpers/process_monitor");

const CONCURRENCY_LEVELS = [1, 2, 5, 10, 20, 40, 80];
const REQUESTS_PER_LEVEL = 300;
const OUTDIR = path.join(__dirname, "results", `sweep_${Date.now()}`);
fs.mkdirSync(OUTDIR, { recursive: true });

function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

/**
 * Ensures the bridge process is fully up and responding on the expected port
 */
async function startBridgeAndDetectPort() {
  const bridge = spawn("node", ["bridge.js"], { 
    cwd: path.join(__dirname, ".."), 
    stdio: "inherit" // Helpful to see the "Multi-Worker Pool" log on startup
  });

  for (let i = 0; i < 20; i++) {
    await sleep(300);
    try {
      const res = await fetch(`http://127.0.0.1:4000/resolve/health`, { timeout: 500 });
      if (res.status === 404 || res.ok) return { bridge, port: 4000 };
    } catch { }
  }
  throw new Error("Bridge failed to start or port 4000 is occupied");
}

/**
 * Runs a single concurrency tier and processes the CSV results
 */
async function runLevel(level, vc, bridgePort) {
  console.log(`\n>>> STARTING LEVEL: Concurrency=${level}`);
  const csvPath = path.join(OUTDIR, `level_${level}.csv`);
  const monitor = new ProcessMonitor(global.bridgePid, 150);
  
  monitor.start();
  await runLoadTest({ 
    vc, 
    total: REQUESTS_PER_LEVEL, 
    concurrency: level, 
    csvPath, 
    monitor, 
    baseUrl: `http://127.0.0.1:${bridgePort}` 
  });
  monitor.stop();

  // Parse CSV: Identifies failures based on 'false' string in the 3rd column
  const lines = fs.readFileSync(csvPath, "utf8").trim().split("\n").slice(1);
  const data = lines.map(line => {
    const p = line.split(",");
    const latency = Number(p[1]);
    // Match the 'true'/'false' output from your benchmark CSVs
    const rawValid = p[2] ? p[2].trim().toLowerCase() : "";
    const isSuccess = rawValid === "true" || rawValid === "1";
    return { latency, failed: !isSuccess };
  });

  const latencies = data.map(d => d.latency).sort((a, b) => a - b);
  const stats = {
    concurrency: level,
    avgLatency: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    p95: latencies[Math.floor(latencies.length * 0.95)] || 0,
    p99: latencies[Math.floor(latencies.length * 0.99)] || 0,
    failures: data.filter(d => d.failed).length,
    maxBridgeRam: monitor.maxBridgeRam
  };

  console.log(`    Results: Avg=${stats.avgLatency}ms, P99=${stats.p99}ms, Failures=${stats.failures}`);
  return stats;
}

async function main() {
  console.log("\n=== Identity Bridge: Concurrency Sweep Experiment ===");
  console.log(`Saving results to: ${OUTDIR}\n`);

  try {
    const { bridge, port: bridgePort } = await startBridgeAndDetectPort();
    global.bridgePid = bridge.pid;

    // Setup Test Identity
    const { vc, issuerDid, publicKey } = await generateVC();
    await fetch(`http://127.0.0.1:${bridgePort}/register`, { 
      method: "POST", 
      headers: { "Content-Type": "application/json" }, 
      body: JSON.stringify({ did: issuerDid, publicKey }) 
    });

    // RESEARCH WARM-UP: Essential for neutralizing V8 JIT optimization bias
    console.log("Performing cryptographic warm-up (100 iterations)...");
    for (let i = 1; i <= 100; i++) {
        await fetch(`http://127.0.0.1:${bridgePort}/verify`, { 
          method: "POST", 
          headers: { "Content-Type": "application/json" }, 
          body: JSON.stringify({ vc }), 
          timeout: 2000 
        }).catch(() => null);
    }
    console.log("Warm-up complete. Starting measurements.");

    const summary = [];
    for (const level of CONCURRENCY_LEVELS) {
      summary.push(await runLevel(level, vc, bridgePort));
      
      // Dynamic Settle: Higher concurrency requires more time to drain socket buffers
      const settleTime = level >= 40 ? 4000 : 2000;
      await sleep(settleTime); 
    }

    // Finalize Results
    fs.writeFileSync(path.join(OUTDIR, "sweep_summary.json"), JSON.stringify(summary, null, 2));
    
    console.log("\n=== Sweep Complete ===");
    console.log(`Summary file: ${path.join(OUTDIR, "sweep_summary.json")}`);
    
    process.kill(global.bridgePid);
    process.exit(0);
  } catch (err) {
    console.error("\nEXPERIMENT FAILED:", err.message);
    if(global.bridgePid) process.kill(global.bridgePid);
    process.exit(1);
  }
}

main();