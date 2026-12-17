# Evaluation results

2026-12-17T16:47:22.139Z · Node v22.23.5 · Intel(R) Xeon(R) Processor @ 2.10GHz · 4 cores · 16 GB · Linux 6.18.44-fc-v2771 x64 · commit 0106bf1 (uncommitted changes)

All latencies in milliseconds. pXX = percentile. CI = bootstrap 95% confidence interval of the median.

## M. Cryptographic building blocks (one core, in-process)

| Operation | p50 | p50 CI | p99 | n |
| --- | --- | --- | --- | --- |
| Ed25519 key pair | 0.052 | 0.052–0.052 | 0.146 | 1000 |
| JCS of an actor document | 0.003 | 0.003–0.003 | 0.028 | 1000 |
| Data Integrity proof: sign | 0.156 | 0.154–0.157 | 0.364 | 1000 |
| Data Integrity proof: verify | 0.140 | 0.140–0.141 | 0.244 | 1000 |
| Identity statement: create | 0.105 | 0.104–0.106 | 0.275 | 1000 |

### Verification cost vs history length

| Moves | Ops | Log size (KB) | resolveLog p50 | verifyMove p50 | verifyMove p99 | µs per op |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 2 | 1.3 | 0.35 | 0.64 | 1.47 | 318 |
| 2 | 3 | 2.0 | 0.56 | 0.87 | 2.17 | 289 |
| 4 | 5 | 3.3 | 0.84 | 1.12 | 4.24 | 223 |
| 8 | 9 | 5.9 | 1.65 | 1.98 | 5.45 | 220 |
| 16 | 17 | 11.1 | 2.87 | 3.18 | 6.89 | 187 |
| 32 | 33 | 21.7 | 6.11 | 6.39 | 10.56 | 194 |
| 64 | 65 | 42.7 | 11.02 | 11.11 | 15.85 | 171 |
| 128 | 129 | 84.8 | 23.12 | 22.52 | 27.90 | 175 |
| 256 | 257 | 169.3 | 45.95 | 45.95 | 49.98 | 179 |
| 512 | 513 | 338.2 | 89.72 | 90.48 | 96.38 | 176 |
| 1024 | 1025 | 676.2 | 195.78 | 187.18 | 202.12 | 183 |

Sizes: genesis 674 B, move op 669 B, identity statement 524 B. 64 moves with a key rotation every 4: verifyMove p50 14.40 ms (valid: true).

## S. Security

|  | Attacks tried | Attacks that succeeded |
| --- | --- | --- |
| Thesis bridge (bridge.js) | 3 | 3 |
| Protocol v2 | 14 | 0 |

Mutation fuzzing: one random change to a signed value in an otherwise valid migration; a correct verifier must reject every one.

| Verifier | Mutated inputs | Wrongly accepted | False acceptance rate |
| --- | --- | --- | --- |
| Protocol v2 (verifyMove) | 20000 | 0 | 0.000% |
| Thesis credential (lib/vc.js) | 5000 | 0 | 0.000% |
| NFIB credential (canonicaliser bug) | 5000 | 1152 | 23.04% |

NFIB: 1152 of 1631 changes to credentialSubject (oldActor/newActor) were accepted.

## E1. Move verification on a follower's server (separate processes, real HTTP)

"Delay" is added to every HTTP response of every server to stand in for network latency.

| Delay per response | Case | p50 | p50 CI | p95 | p99 | Valid | n |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 ms | first contact | 17.91 | 16.73–18.28 | 27.66 | 36.65 | 100% | 50 |
| 0 ms | normal | 11.65 | 11.09–12.22 | 14.92 | 20.30 | 100% | 50 |
| 0 ms | old server offline | 10.35 | 10.07–10.52 | 14.02 | 14.86 | 100% | 50 |
| 25 ms | first contact | 173.01 | 171.88–174.36 | 180.59 | 188.07 | 100% | 50 |
| 25 ms | normal | 115.78 | 115.17–116.89 | 121.02 | 128.10 | 100% | 50 |
| 25 ms | old server offline | 115.87 | 115.14–116.38 | 120.98 | 122.22 | 100% | 50 |

## E2. Verification throughput on one server

| Concurrency | Req/s (median of runs) | p50 | p95 | p99 | Errors | CPU % | Peak RSS MB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 130 | 7.35 | 11.29 | 14.40 | 0.0% | 79 | 158 |
| 4 | 215 | 17.93 | 25.79 | 28.06 | 0.0% | 101 | 175 |
| 16 | 230 | 68.38 | 81.82 | 88.42 | 0.0% | 102 | 200 |
| 64 | 223 | 270.20 | 353.26 | 383.71 | 0.0% | 105 | 219 |
| 128 | 224 | 536.74 | 586.95 | 616.46 | 0.0% | 106 | 220 |

## E3. Many follower servers verify the same move at once

| Delay | Follower servers | All verified p50 | Per-server p95 | Valid | Log fetches at old server | Log fetches at new server |
| --- | --- | --- | --- | --- | --- | --- |
| 0 ms | 1 | 13.01 | 22.54 | 100% | 2 | 2 |
| 0 ms | 4 | 26.94 | 37.08 | 100% | 8 | 8 |
| 0 ms | 16 | 70.33 | 224.24 | 100% | 32 | 32 |
| 0 ms | 32 | 145.07 | 550.66 | 100% | 64 | 64 |
| 25 ms | 1 | 119.56 | 186.32 | 100% | 2 | 2 |
| 25 ms | 4 | 126.41 | 135.31 | 100% | 8 | 8 |
| 25 ms | 16 | 154.99 | 267.32 | 100% | 32 | 32 |
| 25 ms | 32 | 206.51 | 597.80 | 100% | 64 | 64 |

## E4. Gossip: time until every server has a new operation

| Delay | Servers | Topology | p50 | p95 | Pushes per update |
| --- | --- | --- | --- | --- | --- |
| 0 ms | 4 | full mesh | 17.04 | 46.84 | 13 |
| 0 ms | 8 | full mesh | 30.65 | 102.93 | 57 |
| 0 ms | 8 | sparse k3 | 23.63 | 139.21 | 27 |
| 0 ms | 16 | full mesh | 72.08 | 209.41 | 241 |
| 0 ms | 16 | sparse k3 | 51.97 | 210.21 | 51 |
| 0 ms | 32 | full mesh | 245.02 | 718.83 | 867 |
| 0 ms | 32 | sparse k3 | 130.59 | 719.04 | 111 |
| 25 ms | 4 | full mesh | 91.51 | 133.30 | 13 |
| 25 ms | 8 | full mesh | 110.75 | 169.25 | 57 |
| 25 ms | 8 | sparse k3 | 98.44 | 184.80 | 27 |
| 25 ms | 16 | full mesh | 148.00 | 305.89 | 241 |
| 25 ms | 16 | sparse k3 | 143.93 | 375.29 | 51 |
| 25 ms | 32 | full mesh | 356.70 | 589.74 | 983.5 |
| 25 ms | 32 | sparse k3 | 228.08 | 822.61 | 111 |

## E5. Storage

| Identities | Disk MB | Bytes per identity | Restart load ms |
| --- | --- | --- | --- |
| 1000 | 2.1 | 2201 | 72 |
| 10000 | 21.1 | 2207 | 429 |
| 30000 | 63.3 | 2212 | 1413 |

## P. Drop-in proxy overhead (stand-in upstream)

| Request | Via | Concurrency | Req/s | p50 | p99 | Errors | Proxy CPU % |
| --- | --- | --- | --- | --- | --- | --- | --- |
| P1_get_actor | direct | 1 | 4154 | 0.17 | 0.82 | 0.0% |  |
| P1_get_actor | proxy | 1 | 1038 | 0.92 | 2.94 | 0.0% | 34 |
| P1_get_actor | direct | 32 | 10347 | 2.45 | 8.72 | 0.0% |  |
| P1_get_actor | proxy | 32 | 6920 | 4.08 | 12.19 | 0.0% | 64 |
| P2_get_api | direct | 1 | 5010 | 0.14 | 0.77 | 0.0% |  |
| P2_get_api | proxy | 1 | 1263 | 0.77 | 2.14 | 0.0% | 32 |
| P2_get_api | direct | 32 | 11087 | 2.27 | 8.41 | 0.0% |  |
| P2_get_api | proxy | 32 | 7881 | 3.46 | 11.39 | 0.0% | 61 |
| P3_inbox_create | direct | 1 | 2592 | 0.31 | 1.65 | 0.0% |  |
| P3_inbox_create | proxy | 1 | 921 | 1.02 | 3.24 | 0.0% | 32 |
| P3_inbox_create | direct | 32 | 6218 | 4.13 | 13.14 | 0.0% |  |
| P3_inbox_create | proxy | 32 | 5408 | 5.01 | 15.00 | 0.0% | 57 |
| P4_move_valid | direct | 1 | 2610 | 0.30 | 1.40 | 0.0% |  |
| P4_move_valid | proxy | 1 | 89 | 11.03 | 17.98 | 0.0% | 85 |
| P4_move_valid | direct | 32 | 5685 | 4.40 | 15.88 | 0.0% |  |
| P4_move_valid | proxy | 32 | 123 | 250.02 | 337.97 | 0.0% | 101 |
| P5_move_forged | proxy | 1 | 142 | 6.88 | 12.63 | 0.0% | 80 |
| P5_move_forged | proxy | 32 | 219 | 143.10 | 215.09 | 0.0% | 100 |
| P6_move_no_did | proxy | 1 | 372 | 2.54 | 6.77 | 0.0% | 55 |
| P6_move_no_did | proxy | 32 | 967 | 32.00 | 51.85 | 0.0% | 95 |

Checks: forged Move answered 403, valid Move answered 202.

## G. Real GoToSocial 0.22.6 servers in Docker

| Request | Via | Concurrency | Req/s | p50 | p99 | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| actor_get | direct | 1 | 727 | 1.27 | 2.75 | 0.0% |
| actor_get | proxy | 1 | 488 | 1.96 | 3.86 | 0.0% |
| actor_get | direct | 16 | 1527 | 9.69 | 22.87 | 0.0% |
| actor_get | proxy | 16 | 1754 | 8.14 | 22.34 | 0.0% |
| webfinger | direct | 1 | 1961 | 0.46 | 0.99 | 0.0% |
| webfinger | proxy | 1 | 852 | 1.09 | 2.35 | 0.0% |
| webfinger | direct | 16 | 9498 | 1.35 | 5.82 | 0.0% |
| webfinger | proxy | 16 | 4460 | 3.33 | 8.14 | 0.0% |
| instance_api | direct | 1 | 1347 | 0.70 | 1.10 | 0.0% |
| instance_api | proxy | 1 | 771 | 1.23 | 2.14 | 0.0% |
| instance_api | direct | 16 | 3875 | 2.92 | 18.99 | 0.0% |
| instance_api | proxy | 16 | 2755 | 5.18 | 16.81 | 0.0% |

Migration of an account with 20 followers (time from the move request until the new account has every follower):

| Account | Runs completed | p50 ms | min | max |
| --- | --- | --- | --- | --- |
| DID-bound (verified by proxy) | 3/3 | 548 | 546 | 1014 |
| No DID (passed through) | 3/3 | 551 | 538 | 571 |
