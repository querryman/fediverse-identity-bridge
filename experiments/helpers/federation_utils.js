// helpers/federation_utils.js
const { spawn } = require("child_process");
const path = require("path");

function sleep(ms) {
  return new Promise(res => setTimeout(res, ms));
}

async function spawnNode(port, users) {
  return new Promise(resolve => {
    const env = Object.assign({}, process.env, {
      PORT: String(port),
      DOMAIN: `localhost:${port}`,
      USERS: users.join(","),
      // Logic fix: Ensure Ed25519 keys are not overwritten by legacy envs
      NODE_ENV: "test" 
    });

    const child = spawn("node", ["server.js"], {
      cwd: path.join(__dirname, "../.."),
      env,
      stdio: "inherit",
    });

    // Wait for the asynchronous user initialization in server.js to finish
    setTimeout(() => resolve(child), 2000); 
  });
}

async function spawnBridge(port = 4000) {
  return new Promise(resolve => {
    const child = spawn("node", ["bridge.js"], {
      cwd: path.join(__dirname, "../.."),
      env: { ...process.env, BRIDGE_PORT: port.toString() },
      stdio: "inherit",
    });

    setTimeout(() => resolve(child), 1500);
  });
}

module.exports = { spawnNode, spawnBridge, sleep };