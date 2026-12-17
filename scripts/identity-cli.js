#!/usr/bin/env node
// scripts/identity-cli.js — user-side tool: keys stay on this machine.
//
//   node scripts/identity-cli.js create  <actorUrl>          new identity; prints the recovery key ONCE
//   node scripts/identity-cli.js statement <actorUrl>        FEP-c390 statement to put in the actor's attachment
//   node scripts/identity-cli.js move    <newActorUrl>       sign a move to the new actor
//   node scripts/identity-cli.js rotate                      replace the signing key
//   node scripts/identity-cli.js recover <recoveryKey> [--at <seq>] [--actor <url>]
//   node scripts/identity-cli.js show                        print DID, state and the operation log
//
// State lives in $AMB_HOME (default ~/.amb-identity), file mode 0600.
// The recovery key is never written to disk by this tool.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Identity, keys } = require('../lib/protocol');

const HOME = process.env.AMB_HOME || path.join(os.homedir(), '.amb-identity');
const FILE = path.join(HOME, 'identity.json');

function save(identity) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const data = {
    did: identity.did,
    ops: identity.ops,
    signingSecret: keys.multibase58(identity.signingKeyPair.secretKey)
  };
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function load() {
  if (!fs.existsSync(FILE)) throw new Error(`no identity at ${FILE}; run "create" first`);
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return new Identity({
    did: data.did,
    ops: data.ops,
    signingKeyPair: keys.keyPairFromSecret(keys.decodeMultibase58(data.signingSecret))
  });
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const [cmd, value] = process.argv.slice(2);
const out = x => console.log(JSON.stringify(x, null, 2));

try {
  switch (cmd) {
    case 'create': {
      if (fs.existsSync(FILE)) throw new Error(`${FILE} already exists`);
      const { identity, recoveryKeyPair } = Identity.create({ actor: value });
      save(identity);
      console.log(`DID: ${identity.did}`);
      console.log('\nRECOVERY KEY (store offline now; it is not saved anywhere):');
      console.log(keys.multibase58(recoveryKeyPair.secretKey));
      break;
    }
    case 'statement':
      out(load().identityStatement(value));
      break;
    case 'move': {
      const id = load(); const op = id.move(value); save(id); out(op);
      break;
    }
    case 'rotate': {
      const id = load(); const op = id.rotate(); save(id); out(op);
      break;
    }
    case 'recover': {
      const id = load();
      const recoveryKeyPair = keys.keyPairFromSecret(keys.decodeMultibase58(value));
      const at = arg('--at');
      const op = id.recover({ recoveryKeyPair, atSeq: at === undefined ? undefined : Number(at), actor: arg('--actor') });
      save(id); out(op);
      break;
    }
    case 'show': {
      const id = load(); const r = id.resolve();
      out({ did: id.did, status: r.status, state: r.state, history: r.history, issues: r.issues });
      break;
    }
    default:
      console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 11).join('\n'));
      process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  console.error('error:', e.message);
  process.exitCode = 1;
}
