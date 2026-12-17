
const fs = require('fs');
const path = require('path');
const { generateKeypairEd25519 } = require('./lib/crypto');
const { getDidFromPublicKey } = require('./lib/did');
const { createMigrationVC, verifyMigrationVC } = require('./lib/vc');
const storage = require('./lib/storage');
const { resolveLineage } = require('./lib/lineage');

const DEMO_KEYS_DIR = path.join(__dirname, 'demo_keys');

// Helper to save keys
function saveKeys(name, keys, did) {
    const dir = path.join(DEMO_KEYS_DIR, name);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'private.key'), keys.privateKey);
    fs.writeFileSync(path.join(dir, 'public.key'), keys.publicKey);
    fs.writeFileSync(path.join(dir, 'did.txt'), did);

    return dir;
}

async function main() {
    console.log("=== Fediverse Identity Bridge: Migration Demo ===\n");

    // 1. Setup Old Identity (Alice)
    console.log("1. Creating Old Identity (Alice)...");
    const aliceKeys = await generateKeypairEd25519();
    const aliceDid = await getDidFromPublicKey(aliceKeys.publicKey);
    const aliceActorUrl = "https://example.com/users/alice_" + Date.now();

    const aliceDir = saveKeys('alice', aliceKeys, aliceDid);

    console.log(`   Alice DID: ${aliceDid}`);
    console.log(`   Alice Actor URL: ${aliceActorUrl}`);
    console.log(`   Alice Keys saved to: ${aliceDir}`);

    // 2. Setup New Identity (Bob)
    console.log("\n2. Creating New Identity (Bob)...");
    const bobKeys = await generateKeypairEd25519();
    const bobDid = await getDidFromPublicKey(bobKeys.publicKey);
    const bobActorUrl = "https://example.com/users/bob_" + Date.now();

    const bobDir = saveKeys('bob', bobKeys, bobDid);

    console.log(`   Bob DID: ${bobDid}`);
    console.log(`   Bob Actor URL: ${bobActorUrl}`);
    console.log(`   Bob Keys saved to:   ${bobDir}`);

    // 3. Create Migration Credential (Alice -> Bob)
    // Alice signs a VC saying "I, Alice, have moved to Bob"
    console.log("\n3. Generating Migration Credential...");

    const migrationVC = await createMigrationVC({
        issuerDid: aliceDid,
        subjectDid: aliceDid,
        oldActor: aliceActorUrl,
        newActor: bobActorUrl,
        issuerPrivatePem: aliceKeys.privateKey // createMigrationVC expects this argument name, but treats it as base64 per lib/vc.js comments
    });

    console.log("   Migration VC Created:");
    console.log(JSON.stringify(migrationVC, null, 2));

    // 4. Verify Migration
    console.log("\n4. Verifying Migration Credential...");

    // In a real scenario, the verifier resolves the issuer DID to get the public key.
    // Since we have it, we pass it directly.
    const isValid = await verifyMigrationVC(migrationVC, aliceKeys.publicKey);

    console.log(`\n   Verification Status: ${isValid ? "VALID ✅" : "INVALID ❌"}`);

    if (isValid) {
        console.log("\n=== Migration Successful ===");
        console.log(`Old Identity: ${aliceActorUrl} (${aliceDid})`);
        console.log(`New Identity: ${bobActorUrl} (${bobDid})`);
        console.log("Proof verified against Old Identity's Public Key.");
    } else {
        console.error("\n=== Migration Verification Failed ===");
        return;
    }

    // 5. Lineage Resolution (FEP-390)
    console.log("\n5. Demonstrating Lineage Resolution...");
    console.log("   Saving Credential and DID to local registry...");

    // Save Alice's DID (so the resolver can verify the signature)
    await storage.putDid(aliceDid, aliceKeys.publicKey);

    // Save the VC (so the resolver can find it by OldActor)
    await storage.saveCredential(migrationVC);

    console.log("   Resolving lineage for:", aliceActorUrl);
    const lineage = await resolveLineage(aliceActorUrl);

    console.log("\n   === Lineage Result ===");
    console.log(`   Start: ${lineage.start}`);
    console.log(`   End:   ${lineage.end}`);
    console.log(`   Hops:  ${lineage.chain.length}`);

    if (lineage.issues.length > 0) {
        console.log("   Issues found:", lineage.issues);
    } else {
        console.log("   Status: Resolution Clean ✅");
    }

    console.log("\n   Chain Details:");
    lineage.chain.forEach((node, i) => {
        console.log(`   [${i + 1}] ${node.oldActor} -> ${node.newActor} (VC: ${node.id})`);
    });
}

main().catch(err => {
    console.error("Error running demo:", err);
});
