// eval/lib/proc.js — start benchmark servers as separate processes and
// sample their CPU and memory from /proc (Linux).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CLK_TCK = 100;
const PAGE = 4096;

function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { cpuTicks: Number(f[11]) + Number(f[12]), rssBytes: Number(f[21]) * PAGE };
  } catch { return null; }
}

class Sampler {
  constructor(pid, intervalMs = 100) { this.pid = pid; this.intervalMs = intervalMs; this.samples = []; }
  start() {
    this.t0 = process.hrtime.bigint();
    this.p0 = readProc(this.pid);
    this.timer = setInterval(() => { const p = readProc(this.pid); if (p) this.samples.push(p.rssBytes); }, this.intervalMs);
  }
  stop() {
    clearInterval(this.timer);
    const p1 = readProc(this.pid);
    const secs = Number(process.hrtime.bigint() - this.t0) / 1e9;
    const cpuSecs = p1 && this.p0 ? (p1.cpuTicks - this.p0.cpuTicks) / CLK_TCK : NaN;
    const rss = this.samples.length ? this.samples : [p1 ? p1.rssBytes : NaN];
    return { cpuPercent: (cpuSecs / secs) * 100, rssPeakMB: Math.max(...rss) / 2 ** 20, rssMeanMB: rss.reduce((a, b) => a + b, 0) / rss.length / 2 ** 20 };
  }
}

// Start `node script` with env; resolves when the child prints READY <port>.
function startNode(script, env = {}, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
      cwd: path.join(__dirname, '..', '..')
    });
    const to = setTimeout(() => { child.kill(); reject(new Error(`${script} did not start`)); }, timeoutMs);
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      const m = buf.match(/READY (\d+)/);
      if (m) { clearTimeout(to); resolve({ child, pid: child.pid, port: Number(m[1]), origin: `http://127.0.0.1:${m[1]}`, stop: () => stop(child) }); }
    });
    child.on('exit', code => { clearTimeout(to); if (!buf.includes('READY')) reject(new Error(`${script} exited ${code}`)); });
  });
}

function stop(child) {
  return new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', () => r()); child.kill('SIGTERM'); });
}

module.exports = { startNode, Sampler, readProc };
