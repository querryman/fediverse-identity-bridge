// eval/fixtures/upstream.js — stand-in for an existing ActivityPub server that
// knows nothing about the bridge. Fixed, cheap responses so the benchmark
// measures what the proxy adds, not the server.
const http = require('http');
const actors = new Map();
const pad = 'x'.repeat(1200); // typical actor docs are 2–4 KB
function actorDoc(host, u, did) {
  return JSON.stringify({
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
    id: `${process.env.PUBLIC_ORIGIN}/users/${u}`, type: 'Person', preferredUsername: u,
    inbox: `${process.env.PUBLIC_ORIGIN}/users/${u}/inbox`, outbox: `${process.env.PUBLIC_ORIGIN}/users/${u}/outbox`,
    summary: pad, publicKey: { id: `${process.env.PUBLIC_ORIGIN}/users/${u}#main-key`, owner: `${process.env.PUBLIC_ORIGIN}/users/${u}`, publicKeyPem: '-----BEGIN PUBLIC KEY-----\n' + 'A'.repeat(392) + '\n-----END PUBLIC KEY-----' },
    attachment: did ? [{ type: 'PropertyValue', name: 'DID', value: did }] : []
  });
}
let inboxCount = 0;
const server = http.createServer((req, res) => {
  const m = req.url.match(/^\/users\/([^/]+)(\/inbox)?$/);
  if (req.method === 'POST' && req.url === '/_bench/user') {
    let b = ''; req.on('data', c => (b += c)); req.on('end', () => { const { user, did } = JSON.parse(b); actors.set(user, did || null); res.end('{}'); });
    return;
  }
  if (req.url === '/_bench/inbox') return res.end(JSON.stringify({ inboxCount }));
  if (m && req.method === 'GET' && !m[2]) {
    if (!actors.has(m[1])) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', 'application/activity+json');
    return res.end(actorDoc(req.headers.host, m[1], actors.get(m[1])));
  }
  if (m && req.method === 'POST' && m[2]) { req.resume(); req.on('end', () => { inboxCount++; res.statusCode = 202; res.end(); }); return; }
  if (req.url.startsWith('/api/v1/instance')) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ uri: 'bench', title: 'bench', description: pad })); }
  res.statusCode = 404; res.end();
});
server.keepAliveTimeout = 30000;
server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log(`READY ${server.address().port}`));
process.on('SIGTERM', () => process.exit(0));
