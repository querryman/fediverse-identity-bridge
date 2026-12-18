// eval/fixtures/proxy-node.js — the real drop-in proxy, on an ephemeral port.
// Its public origin is its own address (as if TLS terminated in front of it).
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAmbProxy } = require('../../proxy/amb-proxy');

const front = http.createServer();
front.keepAliveTimeout = 30000;
front.listen(Number(process.env.PORT || 0), '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${front.address().port}`;
  const { handler } = createAmbProxy({
    upstream: process.env.AMB_UPSTREAM,
    publicOrigin: process.env.PUBLIC_ORIGIN || origin,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'amb-bench-proxy-')),
    peers: (process.env.AMB_PEERS || '').split(',').filter(Boolean),
    allowInsecure: true,
    enforceMoves: process.env.AMB_ENFORCE_MOVES !== '0',
    ...require('./profiles')(process.env.BENCH_PROFILE)
  });
  front.on('request', handler);
  console.log(`READY ${front.address().port}`);
});
process.on('SIGTERM', () => process.exit(0));
