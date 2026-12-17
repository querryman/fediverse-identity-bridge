// lib/crypto-worker.js
const { parentPort } = require('worker_threads');
const { verifyEd25519 } = require('./crypto');

// Listen for messages from the main bridge process
parentPort.on('message', async ({ publicKeyBase64, message, signature, id }) => {
  try {
    const isValid = await verifyEd25519(publicKeyBase64, message, signature);
    // Send the result back with the unique ID to match it to the request
    parentPort.postMessage({ id, isValid });
  } catch (error) {
    parentPort.postMessage({ id, isValid: false, error: error.message });
  }
});