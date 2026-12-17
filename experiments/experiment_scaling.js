/**
 * experiment_scaling.js - Optimized for Research Summary Output
 */

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const fetch = require("node-fetch"); // Ensure fetch is available

const { generateVC, runLoadTest } = require("./helpers/bench_utils");
const { ProcessMonitor } = require("./helpers/process_monitor");

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const OUTDIR = path.join(__dirname, "results", `scaling_${stamp}`);
fs.mkdirSync(OUTDIR, { recursive: true });

const BRIDGE_PATH = path.join(__dirname, "../bridge.js");
const REQUESTS = 1000;
const CONCURRENCY = 20;
const SAMPLE_INTERVAL = 200;
const BRIDGE_PORT = 4000;

const CSV = path.join(OUTDIR, "scaling_raw.csv");
const SUMMARY_JSON = path.join(OUTDIR, "scaling_summary.json");

fs.writeFileSync(
  CSV,
  "i,latency_ms,valid,bridge_cpu,bridge_ram_mb,sys_cpu,sys_ram_mb\n"
);

function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

async function main() {
  console.log("=== SCALING EXPERIMENT STARTING ===");
  const startTime = Date.now(); // Defined for throughput calculation
  
  const bridge = spawn("node", [BRIDGE_PATH], {
    env: { ...process.env, BRIDGE_PORT: BRIDGE_PORT.toString() },
    stdio: "inherit",
    shell: false
  });

  await sleep(2000);
  const monitor = new ProcessMonitor(bridge.pid, SAMPLE_INTERVAL);
  monitor.start();

  const { vc } = await generateVC();

  console.log("Running cryptographic warm-up...");
  for (let i = 0; i < 10; i++) {
    try {
      const resp = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vc })
      });
      const json = await resp.json();
      if (json.valid) break;
    } catch (e) { await sleep(500); }
  }

  console.log(`Starting load test (${REQUESTS} requests)...`);
  const results = await runLoadTest({
    vc,
    total: REQUESTS,
    concurrency: CONCURRENCY,
    csvPath: CSV,
    monitor,
    baseUrl: `http://127.0.0.1:${BRIDGE_PORT}`
  });

  monitor.stop();

  // FIX: Accurate data mapping for the summary
  const durationSec = (Date.now() - startTime) / 1000;
  const rps = (REQUESTS / durationSec).toFixed(2);
  
  // Calculate success rate from the raw CSV data
  const lines = fs.readFileSync(CSV, "utf8").trim().split("\n").slice(1);
  const successCount = lines.filter(l => l.split(",")[2] === "1" || l.split(",")[2] === "true").length;
  const successRate = ((successCount / REQUESTS) * 100).toFixed(1);

  const summary = {
    requests: REQUESTS,
    concurrency: CONCURRENCY,
    throughput_rps: rps,
    success_rate: `${successRate}%`,
    avg_latency_ms: results.avgLatency,
    p95_latency_ms: results.p95,
    p99_latency_ms: results.p99,
    max_bridge_ram_mb: monitor.maxBridgeRam
  };
  fs.writeFileSync(SUMMARY_JSON, JSON.stringify(summary, null, 2));

  console.log(`\n=== SCALING PERFORMANCE SUMMARY ===`);
  console.log(`Throughput:    ${rps} req/sec`);
  console.log(`Success Rate:  ${successRate}%`);
  console.log(`Avg Latency:   ${Math.round(results.avgLatency)}ms`);
  console.log(`Peak RAM:      ${monitor.maxBridgeRam}MB`);

  console.log("\n=== Experiment Complete ===");
  console.log("Results saved:", OUTDIR);

  bridge.kill("SIGINT");
  process.exit(0);
}

main();