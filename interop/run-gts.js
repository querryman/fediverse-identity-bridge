// interop/run-gts.js — end-to-end test against real, unmodified GoToSocial
// servers, each behind the drop-in amb proxy (see docker-compose.yml).
//
// Runs inside the compose network. Uses only GoToSocial's normal client API
// and admin CLI; no GoToSocial code or database is touched.
//
// Scenarios
//   S1  The proxy adds Alice's identity statement to her real actor document.
//   S2  A follower's server caches Alice while her server is online.
//   S3  Hostile old server: A's admin moves dave@a.test (DID-bound) to an
//       attacker account. F's proxy blocks the Move; fran keeps following dave.
//   S4  Control: the same hostile move of erin@a.test (no DID) goes through,
//       which is what happens today without the add-on.
//   S5  Legitimate move alice@a.test -> alice@b.test, backed by her signed
//       log. F's proxy verifies it and GoToSocial moves fran's follow.
//   S6  Old server offline: carol@a.test's server is stopped; carol's client
//       notifies F; F verifies locally and fires the webhook.

const http = require('http');
const { Identity } = require('../lib/protocol');

const PASSWORD = 'Correct-Horse-Battery-77';
const PROJECT = process.env.COMPOSE_PROJECT || 'interop';
const results = [];
const hooks = [];

const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(...a) { console.log(...a); }

// Docker Engine API over the mounted socket (no docker CLI needed in the image).
function dockerApi(method, path, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: '/var/run/docker.sock', method, path, headers: { 'Content-Type': 'application/json' } }, res => {
      let b = ''; res.on('data', c => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
}
async function dockerExec(container, cmd) {
  const c = await dockerApi('POST', `/containers/${container}/exec`, { Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const { Id } = JSON.parse(c.body);
  const out = await dockerApi('POST', `/exec/${Id}/start`, { Detach: false, Tty: false });
  const info = JSON.parse((await dockerApi('GET', `/exec/${Id}/json`)).body);
  if (info.ExitCode !== 0) throw new Error(`${cmd.join(' ')} failed: ${out.body.slice(-300)}`);
}
async function dockerStop(container) {
  await dockerApi('POST', `/containers/${container}/stop?t=2`);
}
function gtsAdmin(server, args) {
  return dockerExec(`${PROJECT}-gts-${server}-1`, ['/gotosocial/gotosocial', 'admin', 'account', ...args]);
}

// ---- tiny HTTP client with a cookie jar --------------------------------
async function req(url, { method = 'GET', headers = {}, body, jar, form, json, token } = {}) {
  const h = { ...headers };
  if (jar && jar.size) h.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  if (token) h.Authorization = `Bearer ${token}`;
  let payload = body;
  if (form) { payload = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  if (json) { payload = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
  const res = await fetch(url, { method, headers: h, body: payload, redirect: 'manual' });
  if (jar) for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
  return res;
}

async function jsonOrThrow(res, what) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// ---- GoToSocial accounts and tokens ------------------------------------
async function createAccount(server, username) {
  await gtsAdmin(server, ['create', '--username', username, '--email', `${username}@${server}.test`, '--password', PASSWORD]);
  await gtsAdmin(server, ['confirm', '--username', username]);
  const acct = await login(server, username);
  // Accept followers automatically, like most public accounts.
  await api(acct, '/api/v1/accounts/update_credentials', { method: 'PATCH', form: { locked: 'false' } });
  return acct;
}

async function login(server, username) {
  const base = `http://${server}.test`;
  const app = await jsonOrThrow(await req(`${base}/api/v1/apps`, {
    method: 'POST', json: { client_name: 'amb-interop', redirect_uris: 'urn:ietf:wg:oauth:2.0:oob', scopes: 'read write follow' }
  }), 'register app');
  const jar = new Map();
  const authUrl = `${base}/oauth/authorize?` + new URLSearchParams({
    client_id: app.client_id, redirect_uri: 'urn:ietf:wg:oauth:2.0:oob', response_type: 'code', scope: 'read write follow'
  });
  await req(authUrl, { jar });
  let r = await req(`${base}/auth/sign_in`, { method: 'POST', jar, form: { username: `${username}@${server}.test`, password: PASSWORD } });
  r = await req(new URL(r.headers.get('location') || '/oauth/authorize', base).href, { jar });
  r = await req(`${base}/oauth/authorize`, { method: 'POST', jar, form: {} });
  let loc = r.headers.get('location') || '';
  if (!/code=/.test(loc)) {
    r = await req(new URL(loc, base).href, { jar });
    loc = r.headers.get('location') || '';
    if (!/code=/.test(loc)) {
      const html = await r.text();
      const m = html.match(/<code>([^<]+)<\/code>/) || html.match(/code=([A-Za-z0-9_-]+)/);
      if (!m) throw new Error(`login ${username}@${server}: no code (${r.status}) ${html.slice(0, 200)}`);
      loc = `?code=${m[1]}`;
    }
  }
  const code = new URL(loc, base).searchParams.get('code');
  const tok = await jsonOrThrow(await req(`${base}/oauth/token`, {
    method: 'POST', form: { grant_type: 'authorization_code', code, client_id: app.client_id, client_secret: app.client_secret, redirect_uri: 'urn:ietf:wg:oauth:2.0:oob' }
  }), 'token');
  const me = await jsonOrThrow(await req(`${base}/api/v1/accounts/verify_credentials`, { token: tok.access_token }), 'verify_credentials');
  return { server, username, token: tok.access_token, id: me.id, base, actor: `${base}/users/${username}` };
}

const api = (acct, path, opts = {}) => req(acct.base + path, { ...opts, token: acct.token }).then(r => jsonOrThrow(r, path));

async function resolveRemote(acct, handle) {
  for (let i = 0; i < 10; i++) {
    const r = await api(acct, `/api/v2/search?${new URLSearchParams({ q: handle, resolve: 'true', type: 'accounts' })}`);
    if (r.accounts && r.accounts.length) return r.accounts[0];
    await sleep(500);
  }
  throw new Error(`cannot resolve ${handle} from ${acct.server}`);
}

async function follows(acct, handle) {
  const list = await api(acct, `/api/v1/accounts/${acct.id}/following?limit=80`);
  return list.some(a => a.acct === handle);
}

async function waitUntil(fn, ms = 20000, step = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch { /* retry */ } await sleep(step); }
  return false;
}

async function setDidField(acct, did) {
  await api(acct, '/api/v1/accounts/update_credentials', {
    method: 'PATCH', form: { 'fields_attributes[0][name]': 'DID', 'fields_attributes[0][value]': did }
  });
}

// The user's client registers her identity with her server's proxy.
async function publishIdentity(acct, identity) {
  const base = acct.base;
  await jsonOrThrow(await req(`${base}/amb/did/${encodeURIComponent(identity.did)}/ops`, { method: 'POST', json: { ops: identity.ops } }), 'ops');
  return jsonOrThrow(await req(`${base}/amb/actors/statements`, { method: 'POST', json: { statement: identity.identityStatement(acct.actor), accessToken: acct.token } }), 'statement');
}

async function gtsMove(origin, target) {
  await api(target, '/api/v1/accounts/alias', { method: 'POST', form: { also_known_as_uris: origin.actor } });
  await api(origin, '/api/v1/accounts/move', { method: 'POST', form: { password: PASSWORD, moved_to_uri: target.actor } });
}

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  const hookServer = http.createServer((rq, rs) => {
    let b = ''; rq.on('data', c => (b += c)); rq.on('end', () => { try { hooks.push(JSON.parse(b)); } catch { /* ignore */ } rs.end(); });
  }).listen(9000);

  log('creating accounts…');
  const fran = await createAccount('f', 'fran');
  const alice = await createAccount('a', 'alice');
  const dave = await createAccount('a', 'dave');
  const erin = await createAccount('a', 'erin');
  const carol = await createAccount('a', 'carol');
  const alice2 = await createAccount('b', 'alice');
  const carol2 = await createAccount('b', 'carol');
  const mallory = await createAccount('b', 'mallory');
  const mallory2 = await createAccount('b', 'mallory2');

  // Identities: keys created on the "user's device" (this script).
  const ids = {};
  for (const [name, acct] of [['alice', alice], ['dave', dave], ['carol', carol]]) {
    const { identity } = Identity.create({ actor: acct.actor });
    ids[name] = identity;
    await setDidField(acct, identity.did);
    await publishIdentity(acct, identity);
  }

  // S1: the proxy adds the statement to the real actor document.
  {
    const r = await req(`http://f.test/amb/actors/observe`, { method: 'POST', json: { id: alice.actor } });
    const body = await r.json();
    record('S1 statement added to a real GoToSocial actor document (signed fetch accepted)',
      r.ok && body.dids && body.dids[0] === ids.alice.did, JSON.stringify(body));
  }

  // fran follows everyone at A.
  for (const who of [alice, dave, erin, carol]) {
    const acc = await resolveRemote(fran, `@${who.username}@a.test`);
    await api(fran, `/api/v1/accounts/${acc.id}/follow`, { method: 'POST' });
  }
  const followed = await waitUntil(async () => (await Promise.all(['alice', 'dave', 'erin', 'carol'].map(u => follows(fran, `${u}@a.test`)))).every(Boolean));
  record('setup: fran@f.test follows alice, dave, erin, carol @a.test', followed);

  // S2: F's proxy saw A's deliveries (the Accepts) and cached the actor documents.
  {
    const ok = await waitUntil(async () => {
      const r = await (await fetch(`http://f.test/amb/actors/cached?id=${encodeURIComponent(carol.actor)}`)).json();
      return r.snapshots > 0 && r.dids[0] === ids.carol.did;
    });
    record('S2 follower server cached carol\'s actor document and DID binding from passing traffic', ok);
  }

  // S3: hostile admin at A moves dave (DID-bound) to mallory@b.test.
  await gtsMove(dave, mallory);
  await sleep(6000);
  const daveStill = await follows(fran, 'dave@a.test');
  const frToMallory = await follows(fran, 'mallory@b.test');
  record('S3 hostile old server cannot move a DID-bound account (Move blocked at f.test)', daveStill && !frToMallory,
    `fran follows dave=${daveStill}, mallory=${frToMallory}`);

  // S4: control: same hostile move for erin (no DID) succeeds, as it does today.
  await gtsMove(erin, mallory2);
  const erinMoved = await waitUntil(() => follows(fran, 'mallory2@b.test'), 20000);
  record('S4 control: without a DID, the same hostile move redirects fran (today\'s behaviour)', erinMoved);

  // S5: legitimate move alice@a -> alice@b, signed by alice's key first.
  ids.alice.move(alice2.actor);
  await setDidField(alice2, ids.alice.did);
  await publishIdentity(alice2, ids.alice);
  await gtsMove(alice, alice2);
  const aliceMoved = await waitUntil(() => follows(fran, 'alice@b.test'), 25000);
  record('S5 legitimate move verified at f.test and applied by unmodified GoToSocial', aliceMoved);

  // S6: a.test goes offline before carol can move.
  await dockerStop(`${PROJECT}-proxy-a-1`);
  await dockerStop(`${PROJECT}-gts-a-1`);
  ids.carol.move(carol2.actor);
  await setDidField(carol2, ids.carol.did);
  await publishIdentity(carol2, ids.carol);
  const n = await req('http://f.test/amb/notify-move', { method: 'POST', json: { did: ids.carol.did, from: carol.actor, to: carol2.actor } });
  const nb = await n.json();
  const hooked = await waitUntil(async () => hooks.some(h => h.did === ids.carol.did), 5000, 100);
  record('S6 old server offline: move verified locally at f.test and webhook fired', nb.valid === true && hooked, JSON.stringify({ valid: nb.valid, reason: nb.reason, webhook: nb.webhook }));
  const carolFollow = await follows(fran, 'carol@b.test');
  record('S6 note: unmodified GoToSocial does not re-follow by itself without a Move signed by the old server', !carolFollow, 'expected limitation');

  hookServer.close();
  const failed = results.filter(r => !r.ok);
  log(`\n${results.length - failed.length}/${results.length} checks passed`);
  console.log('RESULTS_JSON ' + JSON.stringify(results));
  process.exit(failed.length ? 1 : 0);
}

module.exports = { createAccount, login, api, req, jsonOrThrow, resolveRemote, follows, waitUntil, setDidField, publishIdentity, gtsMove, dockerApi, sleep, PASSWORD };
if (require.main === module) main().catch(e => { console.error('ERROR', e.stack || e.message); process.exit(2); });
