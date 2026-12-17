#!/usr/bin/env node
// sidecar.js — run the protocol v2 sidecar as its own process.
//
// Route /amb/* from your ActivityPub server's reverse proxy to this process.
//
//   AMB_PORT        port (default 4100)
//   AMB_DATA_DIR    storage directory (default ./amb-data)
//   AMB_PEERS       comma-separated origins of peer sidecars, e.g. https://a.example,https://b.example
//   AMB_ALLOW_INSECURE=1  allow http:// and private addresses (local testing only)
//
// The thesis-era bridge.js is kept only to reproduce the published numbers;
// it is insecure (see tests/security/legacy_bridge_attacks.test.js).

const express = require('express');
const path = require('path');
const { createSidecar, VERSION } = require('./sidecar/router');

const port = Number(process.env.AMB_PORT || 4100);
const { router } = createSidecar({
  dataDir: process.env.AMB_DATA_DIR || path.join(process.cwd(), 'amb-data'),
  peers: (process.env.AMB_PEERS || '').split(',').map(s => s.trim()).filter(Boolean),
  allowInsecure: process.env.AMB_ALLOW_INSECURE === '1'
});

const app = express();
app.use('/amb', router);
app.listen(port, () => console.log(`amb-sidecar ${VERSION} listening on ${port}`));
