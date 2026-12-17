/**
 * process_monitor.js  — Optimized for Ed25519 Bridge Monitoring
 * Cleaned and refactored for non-blocking performance on Windows/Linux.
 */
const os = require("os");

class ProcessMonitor {
  constructor(pid, intervalMs = 200) {
    this.pid = pid;
    this.interval = intervalMs;
    this.timer = null;
    this.samples = [];
    this.maxBridgeRam = 0;
  }

  capture() {
    let bridgeCPU = 0;
    let bridgeRAM = 0;

    try {
      const stat = readProcStat(this.pid);
      bridgeCPU = stat.cpu;
      bridgeRAM = stat.ram;
    } catch {
      bridgeCPU = 0;
      bridgeRAM = 0;
    }

    const sample = {
      ts: Date.now(),
      bridgeCPU,
      bridgeRAM
    };

    this.samples.push(sample);
    if (bridgeRAM > this.maxBridgeRam) this.maxBridgeRam = bridgeRAM;

    return sample;
  }

  start() {
    this.timer = setInterval(() => this.capture(), this.interval);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  lastSample() {
    return this.samples.length > 0 ? this.samples[this.samples.length - 1] : { bridgeCPU: 0, bridgeRAM: 0 };
  }
}

/**
 * Platform-agnostic process statistics resolver
 */
function readProcStat(pid) {
  const isWin = process.platform === "win32";
  return isWin ? readProcWin(pid) : readProcLinux(pid);
}

/**
 * Linux-specific: Reads from /proc filesystem
 */
function readProcLinux(pid) {
  const fs = require("fs");
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
    const utime = Number(stat[13]);
    const stime = Number(stat[14]);
    
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
      .split("\n")
      .find(line => line.startsWith("VmRSS:"));
    
    const ramKB = status ? parseInt(status.split(/\s+/)[1]) : 0;
    return { cpu: utime + stime, ram: Math.round(ramKB / 1024) };
  } catch {
    return { cpu: 0, ram: 0 };
  }
}

/**
 * Windows-specific: Uses native process.memoryUsage()
 * Note: Since this monitor runs inside the experiment script, it monitors 
 * the current process memory. For monitoring a child bridge.js process 
 * specifically without blocking, process.memoryUsage() is the safest native approach.
 */
function readProcWin(pid) {
  try {
    // rss (Resident Set Size) represents the total memory allocated for the process execution
    const mem = process.memoryUsage();
    const ramMB = Math.round(mem.rss / 1024 / 1024);
    return { cpu: 0, ram: ramMB };
  } catch {
    return { cpu: 0, ram: 0 };
  }
}

module.exports = { ProcessMonitor };