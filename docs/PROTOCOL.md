# Account Migration Bridge protocol, v2 (draft)

This is the protocol in `lib/protocol/`. It replaces the thesis-era credential
format checked by `bridge.js` (v1). Run `npm run test:protocol` for the test
suite, and `npm run test:legacy-attacks` for the attacks that succeed against v1.

## Goal

A user can move an ActivityPub account from one server to another. Any server
can check for itself that the account's owner authorised the move. This works
with no blockchain, no central directory and no trusted bridge, and it still
works when the old server is offline or hostile.

## Building blocks

| Piece | What it is | File |
| --- | --- | --- |
| Proofs | W3C Data Integrity, cryptosuite `eddsa-jcs-2022` (Ed25519 over RFC 8785 JCS). Matches the W3C test vectors byte for byte. | `proof.js`, `jcs.js` |
| Keys | Ed25519, exchanged only as `did:key`. There is no key registry that could be overwritten. | `keys.js` |
| Identity | `did:amb:<multibase sha-256 of the genesis operation>`. It is self-certifying, so nobody can register it. | `log.js` |
| Operation log | Signed, hash-linked operations: `create`, `move`, `rotate`, `recover`. | `log.js` |
| Actor binding | A FEP-c390 `VerifiableIdentityStatement` in the actor document's `attachment`, linking the actor to the DID. | `binding.js` |
| Move check | A pure function every server runs locally. | `verify-move.js` |
| User side | Holds the keys and writes operations. | `identity.js`, `scripts/identity-cli.js` |

## Keys and custody

- The **signing key** lives on the user's device. It signs moves, rotations and identity statements.
- The **recovery key** is generated once and kept offline. It signs only `recover` operations.
- Servers never hold either secret.

## Operation log

Every operation carries `did`, `seq` (parent + 1), `prev` (hash of the parent
operation), `action`, `created` and an `eddsa-jcs-2022` proof. The hash is
SHA-256 over the JCS form of the whole signed operation.

| Action | Fields | Must be signed by | Effect |
| --- | --- | --- | --- |
| `create` | `signingKey`, `recoveryKey`, `actor` | its own `signingKey` | Genesis. The DID is its hash. |
| `move` | `from` (must be the current actor), `to` | current signing key | Changes the actor. |
| `rotate` | `signingKey` | current signing key | Replaces the signing key. |
| `recover` | `signingKey`, optional `recoveryKey`, optional `actor` | current recovery key | Replaces the keys and can reset the actor. |

**Forks.** A fork is two valid operations with the same parent.
- If exactly one of them is a `recover`, the recovery branch wins.
- Otherwise the identity is *equivocated* and frozen at the fork point until the owner publishes a `recover` there.

A thief holding only the signing key therefore can never produce the winning branch.

**Order independence.** Servers can gather operations from anywhere, in any
order and with duplicates, and every server computes the same state.

## Verifying a move (`verifyMove`)

A follower's server accepts "`from` moved to `to`" only if all of these hold:

1. The DID's log resolves with status `ok`.
2. The **old actor document** binds `from` to the DID. This server cached that document when the old server was online, for example when it first followed the account. Because the statement is signed, the cached copy stays verifiable after the old server disappears.
3. The **new actor document** binds `to` to the DID. The new server is the one announcing the move, so it is online.
4. Both statements are signed by a signing key on the log's canonical branch.
5. `from` appears in the log's history and the log's current actor is `to`. A replayed old move is reported as `not_current_actor`.

No step uses the network, a shared registry or a bridge's opinion.

## Threat model

| Threat | Outcome |
| --- | --- |
| Attacker signs a move of someone else's account with their own key | Rejected: their DID is not bound by the victim's actor document (A1, A1b). |
| Overwriting a DID's key in a registry | Not possible: no registry exists, and keys come from `did:key` (A2). |
| Unsigned or tampered operations | Rejected (A3, A4, A14). |
| Replaying an old move | Rejected as superseded (A5). |
| Origin server offline | Verification still works from the cached actor document and the log. |
| Origin server hostile | It never holds the user's keys, so it cannot sign moves. It can refuse to serve the log, but other servers hold copies. |
| Signing key stolen | The thief can act until the owner notices. A `recover` with the offline key at the fork point undoes the thief's branch on every server that sees it (A7, A8). |
| Signing key used to sign two conflicting moves | Identity frozen until recovery (A6). The thief can cause this denial of service but cannot win. |
| Recovery key stolen | Not defended. The recovery key must be kept offline. |
| A server hides the owner's recovery operation | It only takes one honest peer: sidecars gossip every valid operation, and verifiers pull from all peers before deciding. |

## The sidecar (phase 2)

Every server runs its own copy of the sidecar (`sidecar.js`, or mount `sidecar/router.js` under `/amb`). There is no central bridge.

| Endpoint | Purpose |
| --- | --- |
| `GET /amb/did/:did/log` | Every stored operation for the DID, on all branches, so others can check recoveries and forks. |
| `GET /amb/did/:did` | The resolved state. |
| `POST /amb/did/:did/ops` | Submit operations. They authenticate themselves: only operations valid on some branch of the DID are stored, and the rest are ignored. New ones are pushed to peers. |
| `POST /amb/actors/observe` | Fetch an actor document from its own URL and cache it. Then pull the logs of the DIDs it names. |
| `POST /amb/verify-move` | Pull the log from peers and both actors' servers, then run `verifyMove` locally using the cached old actor document(s). |

**Storage** (`sidecar/store.js`):
- Append-only JSON-lines files written through one serialised queue. Nothing expires and no write is skipped.
- Actor documents are kept as snapshots. The first snapshot is never discarded, so an old server that later strips its statement cannot erase the binding it served earlier.

**Fetch safety:**
- `https` only.
- Private and loopback addresses are refused.
- 3-second timeout, 512 KB cap, no redirects.
- `AMB_ALLOW_INSECURE=1` lifts these for local testing.

**Tests** (`tests/sidecar/federation.test.js`): four servers on real HTTP, covering:
- the old server offline
- a forged move
- a hostile old server
- stolen-key recovery spreading by gossip
- junk submissions
- concurrent writes surviving a restart

## Drop-in proxy (phase 3)

The goal is that an existing ActivityPub server adds the bridge **without code changes**. `proxy/index.js` is a reverse proxy that sits in front of the server (where nginx or Caddy would otherwise point) and embeds the sidecar under `/amb`.

```
AMB_UPSTREAM=http://127.0.0.1:8080 \
AMB_PUBLIC_ORIGIN=https://social.example \
AMB_PEERS=https://other.example/amb \
npm run proxy
```

What it does:
- **Actor documents:** GET requests with an ActivityPub `Accept` header pass through, and the user's `VerifiableIdentityStatement` (FEP-c390) is added to the actor's `attachment`.
- **Inbox traffic:** the sender's actor is cached in the background (at most once an hour per actor), so bindings are recorded before any move happens.
- **Incoming `Move`:** checked with `verifyMove`. If the old actor has a DID and the log does not support the move, the proxy answers `403 move_not_authorised_by_identity` and the server never sees it. Actors with no DID pass through unchanged (`x-amb-move: no-did`), so nothing breaks for people who don't use the bridge.
- **Everything else** is forwarded byte for byte with the original `Host` header, so HTTP signatures still verify.
- **Instance actor:** answers WebFinger for `acct:amb-sidecar@host` itself and signs its fetches, so it works with servers that require authorized fetch.

**How a user attaches their statement**, with no server changes:
1. Their own access token: the proxy checks it against the server's Mastodon-compatible `/api/v1/accounts/verify_credentials`.
2. Or they put their DID in a profile field or the bio, and the proxy checks the public actor document.

**Old server offline:** a `Move` must be signed by the old server, so an unmodified server cannot apply a move when that server is gone. In that case `POST /amb/notify-move` verifies the move from the DID log and the cached snapshots, then calls `AMB_WEBHOOK`. A server (or a small adapter) can use that to re-follow.

### Real-server test (GoToSocial 0.22.6)

`interop/docker-compose.yml` starts three unmodified GoToSocial servers, each behind the proxy. `interop/run-gts.js` runs the scenarios:

```
sudo docker compose -f interop/docker-compose.yml up -d
sudo docker compose -f interop/docker-compose.yml run --rm --name amb-runner runner
```

| Scenario | Result |
| --- | --- |
| S1: statement injected into the real actor document; signed fetch accepted | pass |
| S2: f.test caches carol's binding from ordinary traffic | pass |
| S3: a hostile `Move` of a DID-bound account is blocked (GTS-A logs 403; followers stay) | pass |
| S4: control: an account with no DID moves normally | pass |
| S5: a legitimate move alice@a → alice@b is applied by unmodified GTS | pass |
| S6: a.test stopped; `notify-move` verifies and the webhook fires | pass (no automatic re-follow, see above) |

## Load protection

A server should not be easy to overload, by accident or on purpose. None of this changes what counts as a valid move. It only changes how often work is done. Defaults are in `sidecar/router.js` and `proxy/amb-proxy.js`, and all of them are options.

### Caching

- **Refusals.** A refusal is reused for 10 s, or until new operations for that DID arrive, whichever comes first. If a refusal is one that a new operation could turn into a yes (for example the move op hasn't arrived yet), the server still asks the server announcing the move, at most once a second.
- **Never a stale yes.** A valid verdict is not reused by default. Before answering yes, the server always re-pulls the log from every peer, so a recovery published anywhere is seen before followers are moved.
- **Repeated work.** Identical checks that arrive at the same time share one run. Resolved logs are cached per log version. A peer already asked about a DID in the last 5 s is skipped, except the server announcing the move. Operations already stored are not signature-checked again.

### Limits

| Limit | Default | When exceeded |
| --- | --- | --- |
| Moves per sending server (keyId host, else client IP) | 2/s, burst 20 | 429 with Retry-After |
| Moves per old account, whoever sends them | 0.5/s, burst 10 | 429 with Retry-After |
| POSTs to `/amb/*` per client IP | 10/s, burst 50 | 429 |
| Uncached checks, server-wide | 50/s, burst 100 | 503 with Retry-After |
| Checks running at once | 8, queue 64 | 503 with Retry-After |

ActivityPub servers retry deliveries refused with 429 or 503. A genuine Move that arrives during an attack is delivered later.

**Trade-off.** While someone floods forged Moves for one account, that account's genuine Move is delayed until the flood stops or the retry succeeds. Other accounts are not affected.

**Behind a TLS terminator.** The proxy trusts `X-Forwarded-For` only from loopback and private networks (`trustProxy` option).

### Gossip

A server that receives new operations from a client (the user or their new server) pushes them to all its peers. A server that receives them from a peer forwards them to 2 random peers (`gossipFanout`), never back to the sender.

This turns O(N²) messages per update into about `peers + 2N`. Gossip only makes things faster. Correctness never depends on it, because every check pulls from peers itself.

## Not done yet (later phases)

- **Phase 3 follow-up:** an optional adapter that re-follows on the webhook when the old server is offline.
- **Phase 4:** done, see `docs/EVALUATION.md`.
- **Known gaps:**
  - The proxy does not check HTTP signatures itself (the server does, after it), so the sender used for rate limits is not authenticated. The per-account and server-wide limits cover senders that rotate names.
  - DNS-rebinding protection for fetches.
  - Signed HTTP requests between sidecars. Not needed for integrity, since every operation is self-signed.
