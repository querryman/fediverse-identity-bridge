---
slug: "1be6"
authors: Allen George Thadathil
status: DRAFT
dateReceived:
discussionsTo:
trackingIssue:
---
# FEP-1be6: Verifiable Account Migration

## Summary

This proposal lets an ActivityPub account move to a new server in a way that any other server can check for itself, **including when the old server is offline or hostile**.

The account owner holds a signing key and an offline recovery key. They keep a small, hash-linked log of signed operations (`create`, `move`, `rotate`, `recover`) under a self-certifying identifier. The actor document carries a [FEP-c390] `VerifiableIdentityStatement` that binds the actor to that identifier. Remote servers cache the statement during ordinary federation. When the account moves, a follower's server checks the move against the log and the cached statement. It does not need the old server, a blockchain, a central directory or a trusted third party.

The proposal adds to the existing `Move` activity and `alsoKnownAs` property and does not replace them. Servers that do not implement it keep handling `Move` as they do today.

> **Status of this draft.** It describes protocol v2 of the reference implementation (`lib/protocol/`, `sidecar/`, `proxy/` in the fediverse-identity-bridge repository). Sections marked **[subject to change]** cover caching, rate limits and how operations are spread between servers. That work is in progress, and those details are expected to change before this draft is submitted.

## Motivation

ActivityPub has no account migration of its own. The fediverse uses a convention, documented in [FEP-7628]:

1. The user adds the old actor to the new actor's `alsoKnownAs`.
2. The **old server** sends a `Move` (`actor` and `object` are the old actor, `target` is the new actor), signed with the old actor's HTTP signature key.
3. Followers' servers check that the new actor lists the old one in `alsoKnownAs`, then move their follows.

Everything rests on the old server. That causes three problems:

- **The old server is gone.** If it has shut down, lost its domain or been seized, nobody can sign a `Move` for its actors. Followers stay attached to a dead account. This is the most common way people lose their social graph, and it happens exactly when people most need to migrate.
- **The old server is hostile.** The server holds the actor's private key. It can refuse to send the `Move`, or send one to a destination the user never chose.
- **Nothing binds the person to the account.** The only proof of ownership is control of a server-held key. That key belongs to the server, not to the person.

Ledger-based self-sovereign identity systems can fix ownership, but they add a dependency on a ledger and seconds of resolution latency. Nomadic identity (Hubzilla, Streams) and [FEP-ef61] fix it by changing how actors and objects are identified, which every implementation then has to adopt. This proposal aims for the smallest change that removes the dependency on the old server. It keeps HTTPS actor IDs and the existing `Move` flow, and adds a check that servers can make on their own.

## Requirements

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in [RFC-2119].

## Overview

| Piece | What it is |
| --- | --- |
| Proofs | W3C Data Integrity proofs, cryptosuite `eddsa-jcs-2022`, as in [FEP-8b32] and [FEP-c390]. |
| Keys | Ed25519 keys, written only as `did:key`. There is no key registry that someone could overwrite. |
| Identity | `did:amb:<multibase SHA-256 of the genesis operation>`. Self-certifying, so nobody registers it and nobody can take it over. |
| Operation log | Signed, hash-linked operations: `create`, `move`, `rotate`, `recover`. |
| Actor binding | A FEP-c390 `VerifiableIdentityStatement` in the actor's `attachment`, signed by the identity's current signing key. |
| Move check | A deterministic function every receiving server runs locally (see "Verifying a move"). |

Roles:

- The **owner** holds the keys and writes operations. The signing key lives on the user's device. The recovery key is created once and kept offline. **Servers never hold either secret.**
- The **origin server** hosts the old actor.
- The **destination server** hosts the new actor.
- A **receiving server** is any server with local followers of the old actor. It decides whether to move those follows.

The flow:

1. The owner creates an identity. The genesis operation names their current actor.
2. The owner's actor document publishes a `VerifiableIdentityStatement` binding the actor to the identity.
3. Receiving servers **cache that statement** whenever they fetch the actor in the normal course of federation, for example on the first follow.
4. Later, the owner creates the new account, publishes a statement for it, and signs a `move` operation.
5. Receiving servers verify the move against the log, the cached old statement and the live new statement. If it checks out, they move their follows, whether the move was announced by the origin server or by the destination server.

## Identifiers and keys

### Keys

All keys MUST be Ed25519 public keys written as `did:key` identifiers (multicodec prefix `0xed01`, multibase base58btc). The verification method of a key is `<did:key>#<multibase value>`, as in the did:key specification.

### Proofs

Every signed object in this proposal carries a `proof` that MUST be a `DataIntegrityProof` with `cryptosuite` `eddsa-jcs-2022` and `proofPurpose` `assertionMethod`. The `verificationMethod` MUST be a `did:key` verification method. Canonicalisation is [RFC-8785] (JCS). The signer of an object is the `did:key` in its `verificationMethod`. A verifier MUST then check that this key is allowed to sign the object (see below). A valid signature alone is not enough.

The reference implementation matches the W3C `eddsa-jcs-2022` test vectors byte for byte (`tests/fixtures/w3c-eddsa-jcs-2022/`).

### Identity identifier

```
did:amb:<multibase base58btc( SHA-256( JCS(genesis operation, including its proof) ) )>
```

The identifier is the hash of the signed genesis operation. Anyone who holds the genesis can recompute it, and no one can register or reassign it.

> `did:amb` is not a registered DID method. See "Open questions".

## The operation log

### Operation format

Every operation is a JSON object with these fields:

| Field | Required | Meaning |
| --- | --- | --- |
| `type` | yes | `"IdentityOperation"` |
| `version` | yes | `1` |
| `did` | all but `create` | The identity this operation belongs to. |
| `action` | yes | `create`, `move`, `rotate` or `recover` |
| `seq` | yes | `0` for `create`, otherwise the parent's `seq` + 1 |
| `prev` | yes | `null` for `create`, otherwise the hash of the parent operation |
| `created` | yes | An ISO 8601 timestamp. MUST NOT be earlier than the parent's. |
| `proof` | yes | See "Proofs". |

The hash of an operation is `multibase base58btc(SHA-256(JCS(operation including proof)))`.

Fields and signers per action:

| Action | Extra fields | MUST be signed by | Effect |
| --- | --- | --- | --- |
| `create` | `signingKey`, `recoveryKey`, `actor` | its own `signingKey` | Genesis. `signingKey` and `recoveryKey` MUST be different. |
| `move` | `from`, `to` | the current signing key | `from` MUST equal the current actor. `to` MUST be a different HTTP(S) URL. The current actor becomes `to`. |
| `rotate` | `signingKey` | the current signing key | Replaces the signing key. The new key MUST differ from the current signing key and from the recovery key. |
| `recover` | `signingKey`, optional `recoveryKey`, optional `actor` | the current recovery key | Replaces the signing key, and optionally the recovery key and the current actor. |

The recovery key MUST NOT be accepted as the signer of `move` or `rotate`.

### Example: genesis

```json
{
  "type": "IdentityOperation",
  "version": 1,
  "action": "create",
  "seq": 0,
  "prev": null,
  "signingKey": "did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ",
  "recoveryKey": "did:key:z6Mkj6fafisRfRwNhsLBb4tH1AjmSz8DTs4sqDHcRvh4iB6U",
  "actor": "https://old.example/users/alice",
  "created": "2026-01-10T09:00:00Z",
  "proof": {
    "type": "DataIntegrityProof",
    "cryptosuite": "eddsa-jcs-2022",
    "verificationMethod": "did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ#z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ",
    "proofPurpose": "assertionMethod",
    "created": "2026-01-10T09:00:00Z",
    "proofValue": "z2aSLQjTfsqwunfjQdKG2eTcNDKrTrUk8X2PczCocS4j9hRfgsSuUw2jfYfpgH5gH7sAFiMGSuYMHV1FD5pD29WiL"
  }
}
```

This genesis hashes to `zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa`, so the identity is `did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa`.

### Example: move

```json
{
  "type": "IdentityOperation",
  "version": 1,
  "did": "did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa",
  "action": "move",
  "seq": 1,
  "prev": "zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa",
  "from": "https://old.example/users/alice",
  "to": "https://new.example/users/alice",
  "created": "2026-11-02T14:30:00Z",
  "proof": {
    "type": "DataIntegrityProof",
    "cryptosuite": "eddsa-jcs-2022",
    "verificationMethod": "did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ#z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ",
    "proofPurpose": "assertionMethod",
    "created": "2026-11-02T14:30:00Z",
    "proofValue": "z5xD4hkNJgfe9kGjZaWe56RwqkPrjc5Y5GvrPtnb6FFHHW6yyZaAzN1Mqc7bwPajum2dyg7q7wYNnpwFQGhmAv3ua"
  }
}
```

### Resolving a log

A server can collect operations from anywhere, in any order and with duplicates. It resolves them like this:

1. Remove duplicates by hash.
2. Find the genesis whose hash matches the identity. Check it: `seq` 0, `prev` null, valid keys, a valid proof by its own `signingKey`, an HTTP(S) `actor`. If any check fails, the identity is `invalid`.
3. Starting from the genesis, at each step collect the children whose `prev` is the current head. Keep the ones that are valid against the current state (right `did`, `seq`, `prev`, a `created` that does not go backwards, a valid proof, the right signer for the action, and the action's own rules).
4. If one child is valid, apply it and continue.
5. If several children are valid, that is a **fork**:
   - If exactly one of them is a `recover`, the recover branch wins.
   - Otherwise the identity is **equivocated**. Resolution stops at the fork point, and the identity stays frozen until the owner publishes a `recover` there.
6. Stop when there are no valid children.

The result is a status (`ok`, `equivocated` or `invalid`), the current state (signing key, recovery key, actor, head hash, every signing key that has been valid on the canonical branch), and the canonical history.

Every server that holds the same set of operations computes the same result, whatever order the operations came in. Servers SHOULD keep every operation that is valid on *some* branch, not only the canonical one, so that a later `recover` can still be checked against them.

Because of the fork rule, someone who steals only the signing key can never create the winning branch. The owner can undo the thief's operations by publishing a `recover` that branches off before them.

## Binding an actor to an identity

The log proves what the identity's owner signed. It does not prove that the owner also controls `https://old.example/users/alice`, because anyone can create an identity whose genesis names that actor. The link has to come from the actor's side too.

An actor that uses this proposal MUST publish a FEP-c390 `VerifiableIdentityStatement` in its `attachment`:

```json
{
  "type": "VerifiableIdentityStatement",
  "subject": "did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa",
  "alsoKnownAs": "https://old.example/users/alice",
  "proof": {
    "type": "DataIntegrityProof",
    "cryptosuite": "eddsa-jcs-2022",
    "verificationMethod": "did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ#z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ",
    "proofPurpose": "assertionMethod",
    "created": "2026-01-10T09:00:00Z",
    "proofValue": "z3xaXTSeQQE4EYHuhKTZur1G9T6tFuUusYquYyC98XPCaiGe8N8QYtrbLSW6tUS4KvG4BgzRSnNGjprUNvoNNK8X6"
  }
}
```

The statement is valid for an actor document if:

- `subject` is the identity.
- `alsoKnownAs` equals the actor document's `id`.
- The proof is valid.
- The signer is one of the signing keys on the canonical branch of the identity's log.

A statement only binds an actor if the actor document was **fetched from the actor's own URL**, so that it carries the authority of that server at the time it was fetched.

### Caching the binding

Receiving servers SHOULD keep a snapshot of the actor document, or at least the statements in it, whenever they fetch a remote actor in the normal course of federation. That includes fetches for a follow, for checking an HTTP signature, or for refreshing a profile.

- Snapshots MUST be kept until the actor has moved and the move has been processed.
- The **first** snapshot that contains a statement SHOULD be kept permanently. An origin server that later strips or replaces the statement then cannot erase the binding it served earlier.

Because the statement is signed, the cached copy stays verifiable after the origin server disappears. A server that followed the account has, by definition, fetched its actor document, so the servers that need the binding are the ones that already have it.

### How a user publishes a statement

The owner's device signs the statement. Ways to get it into the actor document:

- **The server supports this proposal.** It accepts the statement from its authenticated user and adds it to `attachment`.
- **The server is unmodified.** A reverse proxy in front of it injects the statement into actor documents served with an ActivityPub `Accept` header. The proxy confirms that the user controls the account through the user's own access token (Mastodon-compatible `verify_credentials`), or by finding the identity in a profile field or the bio. The reference proxy does this.

## Verifying a move

A receiving server MUST accept "actor `from` moved to actor `to`" for identity `did` only if all of these hold:

1. The log for `did` resolves with status `ok`.
2. A cached snapshot of `from`'s actor document, fetched from `from` while it was online, binds `from` to `did`. If the server has never seen `from` and `from` is online now, it MAY fetch it now. If `from` is offline and was never seen, the move MUST NOT be accepted.
3. The actor document of `to`, fetched now from `to`, binds `to` to `did`. The destination server is announcing the move, so it is online.
4. Both statements are signed by keys on the canonical branch of the log (part of the binding check).
5. `from` appears in the canonical history (as the genesis actor, a `move` source or target, or a `recover` actor), and the current actor of the log is `to`. A move that a later operation has superseded MUST be rejected (`not_current_actor`).

None of these steps needs the origin server, a shared registry, or a third party's verdict. In the reference implementation this is the pure function `verifyMove` (`lib/protocol/verify-move.js`). Given the same inputs, every server reaches the same verdict.

The new actor's statement for this example:

```json
{
  "type": "VerifiableIdentityStatement",
  "subject": "did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa",
  "alsoKnownAs": "https://new.example/users/alice",
  "proof": {
    "type": "DataIntegrityProof",
    "cryptosuite": "eddsa-jcs-2022",
    "verificationMethod": "did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ#z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ",
    "proofPurpose": "assertionMethod",
    "created": "2026-11-02T14:29:00Z",
    "proofValue": "z2dm9dACN4Wfd9sEzN53YmKpT9wH9qesRg4AX2dEFzdpCQCaEJ8RbHFWySXvju8VyPDnYrTogiyDcmv4pg5n4VEPF"
  }
}
```

## Fitting in with `Move` and `alsoKnownAs`

### Origin server online (normal case)

Nothing changes on the wire. The origin server sends the usual `Move`:

```json
{
  "@context": "https://www.w3.org/ns/activitystreams",
  "id": "https://old.example/users/alice#moves/1",
  "type": "Move",
  "actor": "https://old.example/users/alice",
  "object": "https://old.example/users/alice",
  "target": "https://new.example/users/alice"
}
```

The new actor still lists the old actor in `alsoKnownAs`, and the origin still sets `movedTo`, as [FEP-7628] describes.

A receiving server that implements this proposal additionally does the following:

- If the old actor's cached document binds an identity, the receiving server MUST run "Verifying a move" before applying the `Move`, and MUST reject the `Move` if the check fails. **This stops a hostile or compromised origin server from moving a bound account somewhere the owner never signed.**
- If the old actor binds no identity, the server handles the `Move` exactly as it does today.

### Origin server offline

An unmodified server cannot apply a move in this case, because the `Move` has to be signed by the origin. A server that implements this proposal accepts a move **announced by the destination**:

```json
{
  "@context": "https://www.w3.org/ns/activitystreams",
  "id": "https://new.example/users/alice#moves/1",
  "type": "Move",
  "actor": "https://new.example/users/alice",
  "object": "https://old.example/users/alice",
  "target": "https://new.example/users/alice",
  "instrument": {
    "type": "IdentityLog",
    "id": "did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa",
    "orderedItems": ["… the genesis operation …", "… the move operation …"]
  }
}
```

- The `Move` is delivered with the new actor's HTTP signature.
- `instrument` names the identity and MAY embed its operations, which authenticate themselves. Embedding them saves the receiver a fetch. **[subject to change]**: see "Spreading operations".
- The receiver runs "Verifying a move" with `from` = `object` and `to` = `actor` = `target`. If the check passes, it moves its local follows of `object` to `target`, just as it would for an ordinary `Move`.

A legacy server rejects this activity because its `actor` is not its `object`. That is safe: the legacy server is no worse off than today.

> The reference implementation does not send this activity yet. It reaches the same result through an HTTP endpoint (`POST /amb/notify-move`) that verifies the move and calls a webhook. Choosing the ActivityPub carrier is an open question.

**Which servers to notify.** When the origin is gone, its followers collection is gone too. The destination SHOULD deliver the `Move` to the shared inboxes of every server it knows had followers of the old account. Sources include a followers export the owner kept, the `/amb` peers, and servers that have pulled the identity's log. Delivering per server rather than per follower keeps the cost linear in the number of servers. **[subject to change]**

## Spreading operations **[subject to change]**

Operations authenticate themselves, so any server can store and pass them on without being trusted. The reference implementation runs a small HTTP service under `/amb` on each server:

| Endpoint | Purpose |
| --- | --- |
| `GET /amb/did/{did}/log` | Every stored operation for the identity, on all branches |
| `GET /amb/did/{did}` | The resolved state |
| `POST /amb/did/{did}/ops` | Submit operations. Only operations valid on some branch are stored, and new ones are pushed to peers. |

Before verifying a move, a receiving server pulls the log from its peers and from both actors' servers. One honest peer is then enough to deliver an owner's `recover` that a hostile server tried to hide.

Expected to change:

- **Fan-out.** A full mesh of gossip costs O(N²) pushes: 867 pushes at 32 servers in our evaluation. A sparse mesh with 3 peers per server took 111 pushes and was faster. A future version will probably RECOMMEND a small, fixed number of peers, and may replace push gossip with pull-on-demand plus operations embedded in the `Move`.
- **Caching verdicts.** Verification re-checks the whole log each time. A verdict cache keyed by (identity, `from`, `to`, log head) would make repeat checks constant time. A new operation changes the head, so the cache never serves a stale result.
- **Rate limits.** `POST /ops` and incoming `Move` verification need per-sender and per-identity limits (see "Denial of service").
- **Discovery.** `/amb` at the actor's origin is a convention of the prototype. A discoverable endpoint, for example in the actor's `endpoints` or in NodeInfo, is an open question.

## Backward compatibility

- **Servers that do not implement this proposal** see an ordinary `Move` when the origin is online, and handle it as today. The `attachment` entry is an extra `VerifiableIdentityStatement`, which FEP-c390 already defines and other software ignores if it does not know it.
- **Accounts with no identity** move exactly as today, including on servers that implement this proposal. The reference proxy passes such `Move`s through unchanged.
- **The destination-announced `Move`** is rejected by legacy servers. They keep following the dead account, which is what happens today.
- **No change to actor IDs, object IDs or HTTP signatures.** An existing server can adopt the proposal without code changes by running a reverse proxy in front of it. In our tests with three unmodified GoToSocial 0.22.6 servers, a legitimate move was applied by unmodified GoToSocial, a forged `Move` of a bound account was blocked, and an account with no identity moved normally.

## Security considerations

The table lists the threats we considered. "Test" names the case in `tests/protocol/attacks.test.js`. All 14 attacks are rejected by protocol v2. The 3 attacks in `tests/security/legacy_bridge_attacks.test.js` all succeed against the earlier credential-and-bridge design (v1), and v2 was designed to close them.

| Threat | Outcome | Test |
| --- | --- | --- |
| An attacker creates their own identity naming the victim's actor and "moves" it | Rejected: the victim's actor document does not bind the attacker's identity. | A1 |
| An attacker copies the victim's published statement into their own identity | Rejected: the statement's `subject` is the victim's identity. | A1b |
| An operation for the victim's identity signed with another key | Rejected. Keys come from `did:key`, so there is no registry to poison. | A2 |
| Unsigned or tampered operations, or a changed move destination | Rejected: the signature fails. | A3, A4, A14 |
| Replaying an old move | Rejected as superseded (`not_current_actor`). | A5 |
| The signing key is used to sign two conflicting moves | The identity is frozen (equivocated) until the owner recovers it. A thief can cause this denial of service but cannot win it. | A6 |
| The signing key is stolen and used to move the account | The owner's `recover` at the fork point overrides the thief's branch on every server that sees it. After recovery, the stolen key is useless. | A7, A8 |
| The recovery key is used for ordinary moves | Rejected. | A9 |
| Operations from another identity, or a genesis that does not match the identity | Ignored or rejected. | A10, A11 |
| A statement signed by a key that is not in the log | Does not bind the actor. | A12 |
| Wrong `seq` or `prev` | Rejected. | A13 |
| The origin server is offline | The move is verified from cached snapshots and the log. | E1 |
| The origin server is hostile | It never holds the user's keys, so it cannot sign moves. If it refuses to serve the log, other servers hold copies. If it strips the statement later, the first snapshot is kept. | sidecar federation tests |

In mutation fuzzing, we changed one signed value of a valid migration at a time (20,000 mutated inputs). `verifyMove` wrongly accepted none of them.

### Residual risks and requirements

- **Recovery key compromise.** This is not defended. Whoever holds the recovery key controls the identity. The recovery key MUST be kept offline and MUST NOT be held by a server.
- **First contact after the origin is gone.** A server that never fetched the old actor while it was online cannot verify the move and MUST NOT accept it. In practice this rarely matters, because every server with followers fetched the actor when the follow happened.
- **An origin that binds the account before the user does.** The origin controls the actor document. Before the user publishes a statement, the origin's admin could create their own identity and bind it to the user's actor. This gives the admin no power it lacks today, since it can already sign `Move`s for its actors. Once the user's statement is in a cached snapshot, though, a statement for a second identity added later SHOULD be treated as suspicious. Receiving servers SHOULD refuse moves based on an identity that does not appear in the earliest snapshot holding a statement. The reference implementation does not enforce this yet.
- **Unsigned `Move` requests.** A `Move` MUST still carry a valid HTTP signature from its `actor`. Verifying the identity log adds to the signature check and does not replace it. (An early prototype skipped the HTTP signature check for `Move` in favour of the credential. That is not allowed.)
- **Fetch safety (SSRF).** Verifying a move makes the receiver fetch URLs chosen by others (`to`, peers). Implementations MUST fetch only `https` URLs, SHOULD refuse private and loopback addresses, and SHOULD set a timeout, a size cap and no redirects. The reference values are 3 s, 512 KB and no redirects. DNS rebinding protection is not done yet.
- **Denial of service. [subject to change]** Verifying a move costs about 0.18 ms of CPU per log operation, plus network fetches. One server in our evaluation saturated at about 225 verifications per second. A flood of forged `Move`s could keep a core busy. Implementations SHOULD cache verdicts per (identity, `from`, `to`, log head). They SHOULD rate-limit incoming `Move` verification per sending server and per identity, and SHOULD rate-limit `POST /ops`. They MAY cap the log length they will verify. The exact limits are being worked out.
- **Clocks.** `created` is only checked to be non-decreasing along the log. The order of operations comes from the hash chain, not the clock, so a wrong clock cannot reorder history.
- **Privacy.** One identity links every account the owner has had. That is the point, but users SHOULD be told that the link is public and permanent. Logs and snapshots reveal the history of moves.
- **Post-quantum.** Ed25519 is not quantum-resistant. The `version` field and the cryptosuite name leave room to change suites later.

## Comparison with related work

| | This proposal | [FEP-ef61] portable objects | Nomadic identity (Hubzilla, Streams) | did:plc (Bluesky) |
| --- | --- | --- | --- | --- |
| Actor ID | Unchanged HTTPS URL | `ap://did:key:…` portable ID, served through gateways | Channel identity held in a key. Each hub serves the channel at its own URL. | DID. Handle and PDS URL live in the DID document. |
| Who must change | Receiving servers, or a proxy in front of them | Every implementation that handles the new IDs | Implementations of Zot/Nomad, or of ef61 in Streams | All AT Protocol software |
| Works when the old server dies | Yes, from cached statements and the log | Yes, if the actor already had other gateways | Yes, if a clone already exists on another hub | Yes |
| Preparation needed before the server dies | Publish a statement, and have it cached | Set up portable IDs and gateways | Clone the channel to a second hub | None beyond having the DID |
| Key rotation and recovery | `rotate`; `recover` with an offline key overrides forks | Not covered by did:key itself | Implementation-specific | Rotation keys ranked by priority, with a 72-hour window to override |
| Central component | None | None | None | The PLC directory orders operations |
| Content moves too | No, only the social graph (follows) | Yes, objects are portable | Yes, clones sync content | Yes, the repository moves with the account |

**FEP-ef61** goes much further. With portable objects, the account and its posts are no longer tied to a server at all. This proposal is narrower: it moves followers to a new HTTPS actor and changes nothing else. The two can coexist. An ef61 actor could also publish a statement and use this log for recovery, since did:key has no rotation.

**Nomadic identity** (Hubzilla, and Streams and its forks) solves the same problem with clones kept in sync across hubs. If a clone already exists when the primary hub dies, the user just keeps going. This proposal needs no second hub in advance. It only needs other servers to have cached a small signed statement, which happens anyway when they follow the account.

**did:plc** is the closest design. It also uses a hash of a genesis operation as the identifier, a signed operation log and ranked keys for recovery. The difference is ordering. did:plc relies on a directory to order operations and enforce its recovery window. This proposal has no directory, so it settles forks with a fixed rule instead: the recovery key wins, and otherwise the identity freezes.

**Ledger-based SSI** (Hyperledger Indy, did:cheqd and others) also anchors keys outside the server, but needs a ledger and seconds of resolution latency. Nothing here needs consensus, because each identity has a single writer, its owner.

**FEP-c390** is reused as the binding mechanism, unchanged.

## Implementation experience

The reference implementation is a Node.js library (`lib/protocol/`), a per-server sidecar (`sidecar/`) and a drop-in reverse proxy (`proxy/`). Measurements are from `docs/EVALUATION.md`: one 4-core VM, each server in its own process over real HTTP, with an optional 25 ms added per response.

| Measurement | Result |
| --- | --- |
| Verify a move (loopback) | p50 11.7 ms, p99 20 ms |
| Verify a move (25 ms per response) | p50 116 ms |
| Verify with the origin offline | p50 10.4 ms; all checks verified from cached snapshots |
| CPU cost per log operation | about 0.18 ms (1 move: 0.64 ms; 64 moves: 11 ms) |
| 32 follower servers verifying the same move at once | 145 ms (p50); load on the old and new servers grows linearly |
| Storage per identity | about 2.2 KB |
| Unmodified GoToSocial, 20 followers moved | about 0.55 s with or without the check |

Throughput and fan-out numbers are **[subject to change]** while the caching, rate-limit and fan-out work lands.

## Open questions

1. **The DID method.** Register `did:amb`, choose a better name, or describe the log as a generic "identity log" without a DID method.
2. **JSON-LD context** for `IdentityOperation`, `IdentityLog` and the operation fields. Today the objects are plain JSON signed with JCS, which does not need JSON-LD processing.
3. **The carrier for destination-announced moves.** `Move` with `instrument` (above), a separate activity type, or an extension property. Implementers' feedback is needed.
4. **Discovering the log endpoint**, instead of the `/amb` convention.
5. **Re-following on unmodified servers.** With the origin offline, an unmodified server cannot apply the move. The reference proxy verifies it and fires a webhook, and a small adapter could do the rest.
6. **More than one identity bound to one actor**: the policy to standardise (see "Residual risks").

## References

- [ActivityPub] Christine Lemmer-Webber, Jessica Tallon, [ActivityPub](https://www.w3.org/TR/activitypub/), 2018
- [RFC-2119] S. Bradner, [Key words for use in RFCs to Indicate Requirement Levels](https://tools.ietf.org/html/rfc2119.html), 1997
- [RFC-8785] A. Rundgren, B. Jordan, S. Erdtman, [JSON Canonicalization Scheme (JCS)](https://www.rfc-editor.org/rfc/rfc8785), 2020
- [FEP-7628] silverpill, [FEP-7628: Move actor](https://codeberg.org/fediverse/fep/src/branch/main/fep/7628/fep-7628.md)
- [FEP-c390] silverpill, [FEP-c390: Identity Proofs](https://codeberg.org/fediverse/fep/src/branch/main/fep/c390/fep-c390.md)
- [FEP-8b32] silverpill, [FEP-8b32: Object Integrity Proofs](https://codeberg.org/fediverse/fep/src/branch/main/fep/8b32/fep-8b32.md)
- [FEP-ef61] silverpill, [FEP-ef61: Portable Objects](https://codeberg.org/fediverse/fep/src/branch/main/fep/ef61/fep-ef61.md)
- [VC-DI-EDDSA] W3C, [Data Integrity EdDSA Cryptosuites v1.0](https://www.w3.org/TR/vc-di-eddsa/)
- [DID-KEY] W3C CCG, [The did:key Method](https://w3c-ccg.github.io/did-method-key/)
- [DID-PLC] Bluesky, [did:plc Method Specification](https://web.plc.directory/spec/v0.1/did-plc)
- [Thadathil2027] A. G. Thadathil, B. Raj, K. Natarajan, "Ledgerless Verifiable Account Migration: A Scalable Identity Bridge for Federated Social Networks", ComSIA 2026, LNNS 2086, pp. 77–87, Springer, 2027. https://doi.org/10.1007/978-3-032-33535-7_7

## Test vectors

The examples above are real output of the reference implementation (regenerate them with `node fep/1be6/examples/generate.js`; the full output is in `fep/1be6/examples/vectors.json`). The keys are derived from fixed seeds, so they are reproducible and **must never be used for real accounts**:

| | Value |
| --- | --- |
| Signing key secret (hex) | `ce3a4b5275c851c35563364165afa538c9bb69cc80e53a8b9fb4217c264f1566` |
| Signing key | `did:key:z6MkhEsXRk1dKq8asrUg4JQ2rK4n5kQ37fX5NT3g89EwdKhJ` |
| Recovery key secret (hex) | `2945b166a401cc4b4bfacb334168174a0d886ea7024e9988c092f93f9b43ee9f` |
| Recovery key | `did:key:z6Mkj6fafisRfRwNhsLBb4tH1AjmSz8DTs4sqDHcRvh4iB6U` |
| Identity | `did:amb:zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa` |
| Genesis hash | `zHzrjNeyCDKEzLLnQU58vCGxsrgSb8m58ho7maeXxcpRa` |
| Move hash (log head) | `zE5hBF3PNzLFq9LKR7ZkuWsf2bzpctdDfhjQPbz4BM97t` |

With the origin offline, `verifyMove` on these inputs returns `valid: true` and a current actor of `https://new.example/users/alice`.

## Copyright

CC0 1.0 Universal (CC0 1.0) Public Domain Dedication

To the extent possible under law, the authors of this Fediverse Enhancement Proposal have waived all copyright and related or neighboring rights to this work.
