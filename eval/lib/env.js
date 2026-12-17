// eval/lib/env.js — record the environment alongside every result.
const os = require('os');
const { execSync } = require('child_process');

function environment() {
  let commit = null, dirty = null;
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim();
    dirty = execSync('git status --porcelain', { cwd: __dirname }).toString().trim().length > 0;
  } catch { /* not a checkout */ }
  const cpus = os.cpus();
  return {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: cpus[0] ? cpus[0].model : 'unknown',
    cores: cpus.length,
    memGB: Math.round(os.totalmem() / 2 ** 30),
    commit, dirty
  };
}

module.exports = { environment };
