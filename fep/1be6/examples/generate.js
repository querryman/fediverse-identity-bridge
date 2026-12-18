// Regenerates the FEP-1be6 examples and test vectors: node fep/1be6/examples/generate.js
const path=require('path').join(__dirname,'..','..','..','lib','protocol')+'/';
const keys=require(path+'keys'), log=require(path+'log'), {createIdentityStatement}=require(path+'binding'), {verifyMove}=require(path+'verify-move');
const seed = s => keys.keyPairFromSecret(keys.sha256('fep-example-'+s));
const sk=seed('signing'), rk=seed('recovery');
const OLD='https://old.example/users/alice', NEW='https://new.example/users/alice';
const {op:g, did}=log.createGenesis({signingKeyPair:sk, recoveryDidKey:rk.didKey, actor:OLD, created:'2026-01-10T09:00:00Z'});
const m=log.createOperation({did, head:{seq:0,hash:log.opHash(g)}, action:'move', fields:{from:OLD,to:NEW}, keyPair:sk, created:'2026-11-02T14:30:00Z'});
const s1=createIdentityStatement({did, actor:OLD, signingKeyPair:sk, created:'2026-01-10T09:00:00Z'});
const s2=createIdentityStatement({did, actor:NEW, signingKeyPair:sk, created:'2026-11-02T14:29:00Z'});
const oldDoc={id:OLD,type:'Person',attachment:[s1]}, newDoc={id:NEW,type:'Person',alsoKnownAs:[OLD],attachment:[s2]};
const r=verifyMove({did, ops:[m,g], from:OLD, to:NEW, fromActorDoc:oldDoc, toActorDoc:newDoc});
console.log(JSON.stringify({did, signingKey:sk.didKey, signingSecretHex:sk.secretKey.toString('hex'), recoveryKey:rk.didKey, recoverySecretHex:rk.secretKey.toString('hex'), genesis:g, genesisHash:log.opHash(g), move:m, moveHash:log.opHash(m), oldStatement:s1, newStatement:s2, verify:{valid:r.valid, reason:r.reason, state:r.resolved.state}},null,2));
