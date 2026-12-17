// tests/multi_federation.test.js
const { expect } = require('chai');
const fetch = require('node-fetch');
const { listen } = require('../server'); // Updated from makeApp
const bridgeModule = require('../bridge');
const storage = require('../lib/storage');
const { getDidFromPublicKey } = require('../lib/did'); // Matches did.js
const fs = require('fs');

describe('Multi-Federation Robustness', function () {
    this.timeout(40000);

    const INITIAL_BRIDGE_PORT = 4100;
    const NODES = [
        { name: 'alice', port: 3100 },
        { name: 'bob', port: 3101 },
        { name: 'carol', port: 3102 }
    ];

    let servers = [];
    let bridgeServer;
    let bridgePort;

    before(async function () {
        // Start Bridge
        bridgeServer = await bridgeModule.listen(INITIAL_BRIDGE_PORT);
        bridgePort = bridgeServer.address().port;
        console.log(`Bridge started on port ${bridgePort}`);

        // Start Nodes using the listen() function
        for (const node of NODES) {
            // Configure environment for this specific node
            process.env.DOMAIN = `localhost:${node.port}`;
            process.env.USERS = node.name;
            process.env.PORT = node.port.toString();

            const server = await listen(node.port);
            servers.push(server);
        }
    });

    after(async function () {
        for (const s of servers) s.close();
        if (bridgeServer) bridgeServer.close();
    });

    it('performs circular migration (Alice -> Bob -> Carol -> Alice) and verifies VCs', async function () {
        const migrations = [
            { from: NODES[0], to: NODES[1] }, // Alice -> Bob
            { from: NODES[1], to: NODES[2] }, // Bob -> Carol
            { from: NODES[2], to: NODES[0] }  // Carol -> Alice
        ];

        const issuedVCs = [];

        // Pre-register DIDs for all actors
        for (const node of NODES) {
            const pubKey = fs.readFileSync(`./keys/${node.name}/public.key`, 'utf8').trim();
            const did = await getDidFromPublicKey(pubKey);
            await storage.putDid(did, pubKey);
        }

        for (const m of migrations) {
            const fromActorUrl = `http://localhost:${m.from.port}/actor/${m.from.name}`;
            const toActorUrl = `http://localhost:${m.to.port}/actor/${m.to.name}`;

            // 1. Trigger Migration on Origin Node
            const res = await fetch(`${fromActorUrl}/migrate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ newActor: toActorUrl })
            });

            if (!res.ok) throw new Error(`Migration failed for ${m.from.name}`);

            const json = await res.json();
            expect(json.vc).to.exist;
            issuedVCs.push(json.vc);

            // 2. Verify with Bridge (Port 4100)
            const vRes = await fetch(`http://127.0.0.1:${bridgePort}/verify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ vc: json.vc })
            });
            const vJson = await vRes.json();
            expect(vJson.valid).to.equal(true);
        }

        // 3. Evaluation: Verify stability under small load
        let successes = 0;
        for (let i = 0; i < 50; i++) {
            const vc = issuedVCs[i % issuedVCs.length];
            const res = await fetch(`http://127.0.0.1:${bridgePort}/verify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ vc })
            });
            const json = await res.json();
            if (json.valid) successes++;
        }
        expect(successes).to.equal(50);
    });
});