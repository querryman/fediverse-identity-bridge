# Evaluation (phase 4)

This replaces the evaluation in the thesis and the ComSIA 2026 paper. The old numbers measured `bridge.js`, which skipped the checks that make a migration trustworthy (see `tests/security/legacy_bridge_attacks.test.js`). They came from one load generator and could not be reproduced from `archive/`. Everything here measures the protocol v2 code (`lib/protocol`, `sidecar/`, `proxy/`). Any number can be regenerated with one command.

- Raw results: `eval/results/eval-2026-12-17T16-47-21/results.json`
- Tables: `eval/results/eval-2026-12-17T16-47-21/REPORT.md`

## How to reproduce

```
node eval/run-all.js                 # local benchmarks, about 25 minutes
node eval/run-all.js --quick         # smoke test, about 2 minutes (not for citation)

# Real GoToSocial (Docker):
sudo docker compose -f interop/docker-compose.yml up -d
sudo docker compose -f interop/docker-compose.yml run --rm --name amb-runner runner node interop/bench-gts.js > gts.log
node eval/run-all.js --gts gts.log   # includes it in the report
```

## Method

**Separate processes.** Every server (sidecar node, proxy, stand-in upstream) runs as its own Node process and talks over real HTTP on loopback. In the thesis, the "federation" shared one process.

**Repeated runs.** Each case is repeated:
- **Latencies:** 50 timed requests.
- **Throughput:** 3 runs of 6–8 s each, after 1 s of warm-up. We report the median of the runs.
- **Gossip and herd:** 5–10 repetitions, each with a fresh identity, so no result is served from cache.

**Statistics.**
- Reported percentiles: p50, p95 and p99.
- Confidence intervals: the median carries a bootstrap 95% interval.
- Error rate: requests that failed or returned an unexpected status.

**Load generator.** Closed loop: each of *c* workers sends a request and waits for the reply before sending the next.

**Network latency.** Loopback has no network latency, so E1, E3 and E4 also run with 25 ms added to every HTTP response of every server. That is about one intercontinental half round trip.

**Resources.** CPU and resident memory (RSS) are read from `/proc` for the server under test.

**Environment.** One cloud VM: Intel Xeon 2.1 GHz, 4 cores, 16 GB, Node 22.23, Linux 6.18. Every process (up to 34) shares those 4 cores, so absolute throughput is a lower bound.

**Real servers.** Three unmodified GoToSocial 0.22.6 instances (SQLite) in Docker, each behind the proxy.

## Results

### What a migration costs

| Measurement | Result |
| --- | --- |
| Verify a move, servers on loopback (E1, normal case) | p50 11.7 ms, p99 20 ms |
| Same, with 25 ms per response (E1) | p50 116 ms (about 4–5 sequential fetches) |
| Same, old server already offline (E1) | p50 10.4 ms / 116 ms, 100% verified from cached snapshots |
| First contact: the follower's server never saw the old actor (E1) | p50 17.9 ms / 173 ms |
| Real GoToSocial, 20 followers, move request until all 20 follow the new account (G) | p50 548 ms with DID verification, 551 ms without. The proxy's check is not visible end to end. |

Every one of the 300 E1 verifications was correct.

### Cost grows with history length (M)

`verifyMove` re-checks the whole signed log, at about 0.18 ms per operation:
- 1 move: 0.64 ms
- 64 moves: 11 ms
- 1024 moves: 187 ms

**This corrects the paper.** The paper said verification time stays flat as the chain gets deeper. That came from caching, not from the verification itself. In practice accounts move a handful of times, so real logs cost 1–3 ms. A cache of resolved state per log head would make repeat checks constant.

### Load

**One server's verification throughput (E2).** About 225 verifications per second, at around 100% of one core.
- It is CPU-bound: every check re-pulls the log from peers and re-fetches the new actor.
- Latency grows linearly once that limit is reached: p99 88 ms at 16 concurrent, 616 ms at 128.
- Moves are rare (one per follower server per migration), so this is ample for real migrations.
- But someone flooding a server with forged Moves could keep one core busy. Fix for phase 5: cache verdicts per (DID, from, to, log head), plus rate limits.

**Many servers verifying the same move at once (E3).** 32 follower servers checked the same move together.
- All of them finished in 145 ms (p50) with no added latency, and 207 ms with 25 ms per response.
- Load on the old and new servers is linear: two log fetches per follower server each. There is no amplification.

**Gossip (E4).** Every server had a new operation within 17–245 ms (p50) with no added latency, and 92–357 ms with 25 ms per response, at 4 to 32 servers.
- A full mesh costs O(N²) pushes: 867 at 32 servers.
- A sparse mesh with 3 peers each costs 111 pushes and is faster at 32 servers.
- Operators should peer with a few servers, not all of them.

**Storage (E5).** 2.2 KB per identity, covering its log plus the cached actor snapshot. Restart time is linear: 1.4 s for 30,000 identities.

### What the drop-in proxy adds (P, G)

**Requests that pass through.** Against a stand-in upstream that answers in about 0.2 ms, the proxy adds 0.6–0.8 ms at p50. At 32 concurrent requests it keeps 67–87% of the direct throughput.

**Real GoToSocial (G).**
- Actor fetch: +0.7 ms at p50 for a single request, and no measurable difference at 16 concurrent (GoToSocial is the bottleneck).
- WebFinger: the proxy halves throughput because the endpoint is so cheap, but it still serves 4,460 req/s.

**Incoming Moves.**
- A Move from a DID-bound account costs one verification: 11 ms locally.
- A forged one is refused with 403 in 7 ms.
- A Move from an account without a DID passes through in 2.5 ms, after one fetch of the old actor.

### Security (S)

**Documented attacks.** All 3 attacks on the thesis bridge succeed. None of the 14 attacks on protocol v2 succeed:
- forged moves
- key substitution
- a hostile old server
- replays
- forks
- stolen keys and recovery

**Mutation fuzzing.** We took valid migrations and changed one signed value at a time: a log operation, the old statement or the new statement. Each change was a character flip, a deleted field, an added field or a swapped actor.

| Verifier | Mutated inputs | Wrongly accepted |
| --- | --- | --- |
| Protocol v2 (`verifyMove`) | 20,000 | 0 |
| Thesis credential (`lib/vc.js`) | 5,000 | 0 |
| NFIB credential | 5,000 | 1,152 (23%) |

In the NFIB credential, 1,152 of 1,631 changes to `oldActor`/`newActor` were accepted. The thesis credential's signature holds, but `bridge.js` still accepts a move by anyone who registers a key (the attack suite).

## Compared with the published claims

| Published claim | What we measured now |
| --- | --- |
| Verification 5–30 ms with a warm cache | 0.6 ms CPU for a typical log. Network fetches dominate: 12 ms locally, about 116 ms with realistic latency. |
| p95 118 ms at 20 concurrent workers | Protocol v2 does more work per check: p95 82 ms at 16 concurrent. |
| Constant cost as the chain gets deeper | Linear, about 0.18 ms per operation. The flat curve was the cache. |
| Cycle detection across three nodes | Replaced by the hash-linked log. Forks and replays are rejected (attack suite). |
| Linear scaling to 80 workers | One server saturates at about 225 verifications per second. Latency then grows linearly, with no errors up to 128 concurrent. |
| Migration across servers | Shown on real, unmodified GoToSocial: 20 followers moved in about 0.55 s, and forged moves blocked. |

## Limits of this evaluation

- **One machine.** Everything ran on one 4-core VM. The 32-server runs share CPU, so their tail latencies (p95) are pessimistic.
- **Simulated network latency.** It is added at the application level, not with packet-level emulation, so there is no packet loss or bandwidth limit.
- **GoToSocial only.** No Mastodon. GoToSocial used SQLite and ran 3 repetitions with 20 followers on one follower server. The migration time is polled every 200 ms.
- **Stand-in upstream.** Its responses are deliberately cheap, so the proxy's relative overhead there is an upper bound.

## Load protection: before and after

Phase 4 found that one server can be kept busy by a flood of forged Moves, and that gossip messages grow as O(N²). The fixes are described in `docs/PROTOCOL.md` under "Load protection". Results are in `eval/results/hardening-2026-12-18T10-21-35/` (`REPORT.md`, `results.json`). To reproduce them, run `node eval/run-hardening.js`.

"Before" is the phase 4 behaviour, turned on through options in the same code: no caches, no limits, gossip to every peer. "After" is the new default. 3 runs of 10 s each.

### A flood of forged Moves

One attacker sends forged Moves of a DID-bound account over 32 connections. During the flood:
- a bystander fetches actor documents;
- the attacked account and another account each send a genuine Move every 2.5 s.

| Attack | Before | After |
| --- | --- | --- |
| Proxy CPU | 101–105% (one core saturated) | 27–29% |
| Bystander actor fetch, p99 | 69–88 ms | 14–18 ms |
| Genuine Move of another account | 12/12 accepted, p50 152–261 ms | 12/12 accepted, p50 16–19 ms |
| Genuine Move of the attacked account | 12/12 accepted, p50 169–249 ms | 0–1/12 accepted. The rest got 429, so it is retried after the flood. |
| Forged Moves forwarded | 0 | 0 |
| How the attacker was answered | 270–365/s, each answer a full check (403) | 5,700–6,900/s, almost all 429 without any check |

The three attack variants were:
- the same forged target each time;
- a new target each time;
- a new target and a new sender name each time.

All three behave the same after the change, because the per-account limit and the server-wide budget do not depend on the sender's name. The cost is the trade-off in the last rows: the attacked account's own migration waits until the flood stops.

### Ordinary verification

| | Before | After |
| --- | --- | --- |
| Verify a move, follower's server, loopback (p50) | 8.7 ms | 6.4 ms |
| Same, first contact | 12.6 ms | 10.2 ms |
| Same, 25 ms per response | 112.6 ms | 111.1 ms (network-bound) |
| Same valid move checked repeatedly, 16 concurrent | 234 req/s, p99 93 ms | 3,076 req/s, p99 13 ms. Simultaneous identical checks share one run. A yes is never reused afterwards. |
| Proxy: valid Move, 32 concurrent | 123 req/s (phase 4) | 3,747 req/s |
| Proxy: forged Move, 32 concurrent | 219 req/s (phase 4) | 7,092 req/s |

For requests that pass through, the proxy adds 0.2–0.3 ms at p50 for a single request. The phase 4 run measured 0.6–0.8 ms, but the pass-through path did not change, so the difference is most likely run-to-run noise.

### Gossip

| Servers (full mesh) | Pushes per update, before | Pushes per update, after | Time for every server to get it (p50, no added delay), before | After |
| --- | --- | --- | --- | --- |
| 8 | 50 | 22 | 25 ms | 22 ms |
| 16 | 226 | 46 | 61 ms | 42 ms |
| 32 | 889 | 94 | 230 ms | 90 ms |

With 25 ms per response, 32 servers went from 326 ms to 147 ms.

Relaying to 2 random peers is not guaranteed to reach everyone. In one sparse 32-server setup (3 peers each), 3 of 10 updates had not reached 1% of the servers within 5 s. This does not affect correctness, because a server checking a move pulls from its peers itself. Operators who want full coverage from push alone can raise `gossipFanout`.
