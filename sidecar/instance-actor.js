// sidecar/instance-actor.js — the sidecar's own ActivityPub "Application" actor.
//
// Many servers (GoToSocial, Mastodon in authorized-fetch mode) refuse unsigned
// GETs for actor documents. The sidecar therefore signs its fetches with its
// own key (HTTP Signatures, draft-cavage, rsa-sha256), and serves the matching
// actor at <publicOrigin>/amb/actor so remote servers can check the signature.
// This key only authenticates fetches. It never signs identity operations.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadOrCreateKey(dataDir) {
  const file = path.join(dataDir, 'instance-actor-key.pem');
  if (fs.existsSync(file)) {
    const privateKey = crypto.createPrivateKey(fs.readFileSync(file, 'utf8'));
    return { privateKey, publicKeyPem: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }) };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

function createInstanceActor({ dataDir, publicOrigin }) {
  const { privateKey, publicKeyPem } = loadOrCreateKey(dataDir);
  const id = `${publicOrigin}/amb/actor`;
  const keyId = `${id}#main-key`;

  const document = {
    '@context': ['https://www.w3.org/ns/activitystreams', 'https://w3id.org/security/v1'],
    id,
    type: 'Application',
    preferredUsername: 'amb-sidecar',
    name: 'Account Migration Bridge sidecar',
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    manuallyApprovesFollowers: true,
    publicKey: { id: keyId, owner: id, publicKeyPem }
  };

  // Headers to add to a GET so the remote server accepts it.
  function signGet(url) {
    const u = new URL(url);
    const date = new Date().toUTCString();
    const target = `get ${u.pathname}${u.search}`;
    const signingString = `(request-target): ${target}\nhost: ${u.host}\ndate: ${date}`;
    const signature = crypto.sign('sha256', Buffer.from(signingString), privateKey).toString('base64');
    return {
      Date: date,
      Signature: `keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) host date",signature="${signature}"`
    };
  }

  return { id, keyId, document, signGet };
}

module.exports = { createInstanceActor };
