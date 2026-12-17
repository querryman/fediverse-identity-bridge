#!/usr/bin/env node
// proxy/index.js — run the drop-in proxy in front of an existing ActivityPub server.
//
//   AMB_UPSTREAM        where the existing server listens, e.g. http://127.0.0.1:3000   (required)
//   AMB_PUBLIC_ORIGIN   the server's public origin, e.g. https://social.example        (required)
//   AMB_PORT            port to listen on (default 8080); point your TLS terminator here
//   AMB_DATA_DIR        storage directory (default ./amb-data)
//   AMB_PEERS           comma-separated origins of other servers running the add-on
//   AMB_ENFORCE_MOVES   "0" to only label Moves instead of blocking unsupported ones
//   AMB_WEBHOOK         URL told about moves verified through /amb/notify-move
//   AMB_ALLOW_INSECURE  "1" for http:// and private addresses (local testing only)

const http = require('http');
const path = require('path');
const { createAmbProxy } = require('./amb-proxy');

const required = name => {
  if (!process.env[name]) { console.error(`${name} is required`); process.exit(1); }
  return process.env[name];
};

const { handler } = createAmbProxy({
  upstream: required('AMB_UPSTREAM'),
  publicOrigin: required('AMB_PUBLIC_ORIGIN').replace(/\/+$/, ''),
  dataDir: process.env.AMB_DATA_DIR || path.join(process.cwd(), 'amb-data'),
  peers: (process.env.AMB_PEERS || '').split(',').map(s => s.trim()).filter(Boolean),
  enforceMoves: process.env.AMB_ENFORCE_MOVES !== '0',
  webhook: process.env.AMB_WEBHOOK || null,
  allowInsecure: process.env.AMB_ALLOW_INSECURE === '1'
});

const port = Number(process.env.AMB_PORT || 8080);
http.createServer(handler).listen(port, () => {
  console.log(`amb-proxy on :${port} -> ${process.env.AMB_UPSTREAM} (public ${process.env.AMB_PUBLIC_ORIGIN})`);
});
