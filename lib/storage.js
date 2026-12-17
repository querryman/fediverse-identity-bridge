const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');

const REG_DIR = path.join(__dirname, '..', 'registry');
if (!fs.existsSync(REG_DIR)) fs.mkdirSync(REG_DIR, { recursive: true });

const DID_FILE = path.join(REG_DIR, 'did_registry.json');
const VC_FILE  = path.join(REG_DIR, 'vc_registry.json');

let didCache = {}, vcCache = {};
const idxIssuer = new Map(), idxSubject = new Map(), idxOld = new Map(), idxNew = new Map();

// FIX: Busy flag prevents overlapping writes from blocking the event loop
let isWriting = { [DID_FILE]: false, [VC_FILE]: false };

function loadJSON(file) {
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
  } catch (e) { return {}; }
}

async function writeJSON(file, obj) {
  if (isWriting[file]) return; 
  isWriting[file] = true;
  try {
    const data = JSON.stringify(obj, null, 2);
    await fsPromises.writeFile(file, data, 'utf8');
  } catch (e) {
    console.error('[storage] Write error:', e.message);
  } finally {
    isWriting[file] = false;
  }
}

function pushIndex(map, key, vcId) {
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(vcId);
}

function indexVC(vc) {
  const id = vc.id, cs = vc.credentialSubject || {};
  pushIndex(idxIssuer, vc.issuer, id);
  pushIndex(idxSubject, cs.id, id);
  pushIndex(idxOld, cs.oldActor, id);
  pushIndex(idxNew, cs.newActor, id);
}

didCache = loadJSON(DID_FILE);
vcCache = loadJSON(VC_FILE);
for (const id of Object.keys(vcCache)) { indexVC(vcCache[id]); }

module.exports = {
  putDid: async (did, key) => {
    didCache[did] = key;
    await writeJSON(DID_FILE, didCache);
  },
  getDid: async (did) => didCache[did] || null,
  saveCredential: async (vc) => {
    if (!vc || !vc.id) return;
    vcCache[vc.id] = vc;
    indexVC(vc);
    await writeJSON(VC_FILE, vcCache);
  },
  getCredential: async (id) => vcCache[id] || null,
  getVCsByIssuer: (id) => (idxIssuer.get(id) || []).map(i => vcCache[i]).filter(Boolean),
  getVCsBySubject: (id) => (idxSubject.get(id) || []).map(i => vcCache[i]).filter(Boolean),
  getVCsByOldActor: (u) => (idxOld.get(u) || []).map(i => vcCache[i]).filter(Boolean),
  getVCsByNewActor: (u) => (idxNew.get(u) || []).map(i => vcCache[i]).filter(Boolean)
};