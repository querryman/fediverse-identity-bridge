# Load protection: before and after

2026-12-18T10:21:35.960Z · Node v22.23.5 · Intel(R) Xeon(R) Processor @ 2.30GHz · 4 cores · commit bde5791 (uncommitted changes)

"before" is the phase 4 behaviour (no caches, no limits, gossip to every peer); "after" is the new default. Latencies in ms.

## Flood of forged Moves at one server (32 attacker connections)

Alongside the flood: actor GETs (bystander), a genuine Move of the attacked account and of another account, each every 2.5 s.

| Attack | Profile | Attacker req/s answered | Answers | Forged forwarded | Proxy CPU % | Bystander GET p50 / p99 | Attacked account: genuine Moves accepted | Other account: accepted | Other account p50 / p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| same forged target | before | 270 | 403: 2892 | 0 | 101 | 47.65 / 88.4 | 12/12 (202) | 12/12 (202) | 261.4 / 389.9 |
| same forged target | after | 6626 | 403: 5, 429: 76033 | 0 | 29 | 5.59 / 14.2 | 1/12 (429, 202) | 12/12 (202) | 17.5 / 24.8 |
| new target each time | before | 365 | 403: 3705 | 0 | 105 | 36.68 / 68.7 | 12/12 (202) | 12/12 (202) | 152.2 / 317.6 |
| new target each time | after | 6936 | 403: 5, 429: 55580 | 0 | 29 | 5.37 / 17.4 | 1/12 (429, 202) | 12/12 (202) | 16.4 / 26.7 |
| new target and new sender name each time | before | 329 | 403: 3293 | 0 | 104 | 40.01 / 85.6 | 12/12 (202) | 12/12 (202) | 166.3 / 397.5 |
| new target and new sender name each time | after | 5736 | 403: 5, 429: 60053 | 0 | 27 | 6.33 / 18.2 | 0/12 (429) | 12/12 (202) | 19.2 / 28.3 |

## Verification throughput, same valid move repeatedly (one server)

| Profile | Concurrency | Req/s | p50 | p99 | CPU % |
| --- | --- | --- | --- | --- | --- |
| before | 1 | 171 | 5.5 | 11.3 | 87 |
| before | 16 | 234 | 72.2 | 93.3 | 104 |
| before | 64 | 243 | 249.8 | 385.6 | 105 |
| after | 1 | 327 | 2.8 | 8.6 | 74 |
| after | 16 | 3076 | 4.6 | 13.4 | 83 |
| after | 64 | 4257 | 14.3 | 30.1 | 72 |

## Move verification latency on a follower's server

| Profile | Delay | Case | p50 | p99 | Valid |
| --- | --- | --- | --- | --- | --- |
| before | 0 ms | first contact | 12.6 | 21.6 | 100% |
| before | 0 ms | normal | 8.7 | 17.5 | 100% |
| before | 0 ms | old server offline | 7.9 | 10.9 | 100% |
| before | 25 ms | first contact | 169.4 | 181.5 | 100% |
| before | 25 ms | normal | 112.6 | 121.6 | 100% |
| before | 25 ms | old server offline | 112.8 | 118.9 | 100% |
| after | 0 ms | first contact | 10.2 | 22.7 | 100% |
| after | 0 ms | normal | 6.4 | 15.4 | 100% |
| after | 0 ms | old server offline | 7.8 | 13.7 | 100% |
| after | 25 ms | first contact | 139.5 | 154.4 | 100% |
| after | 25 ms | normal | 111.1 | 117.9 | 100% |
| after | 25 ms | old server offline | 111.7 | 118.9 | 100% |

## Gossip

| Profile | Delay | Servers | Topology | All reached p50 | p95 | Runs reaching all | Mean coverage | Pushes per update |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| before | 0 ms | 8 | full mesh | 24.9 | 57.3 | 10/10 | 100.0% | 50 |
| before | 0 ms | 8 | sparse k3 | 19.4 | 92.4 | 10/10 | 100.0% | 20 |
| before | 0 ms | 16 | full mesh | 61.4 | 226.0 | 10/10 | 100.0% | 226 |
| before | 0 ms | 16 | sparse k3 | 39.9 | 200.6 | 10/10 | 100.0% | 36 |
| before | 0 ms | 32 | full mesh | 230.2 | 437.6 | 10/10 | 100.0% | 888.5 |
| before | 0 ms | 32 | sparse k3 | 80.5 | 480.6 | 10/10 | 100.0% | 80 |
| before | 25 ms | 8 | full mesh | 107.3 | 158.1 | 10/10 | 100.0% | 50 |
| before | 25 ms | 8 | sparse k3 | 91.3 | 169.8 | 10/10 | 100.0% | 20 |
| before | 25 ms | 16 | full mesh | 144.0 | 240.7 | 10/10 | 100.0% | 226 |
| before | 25 ms | 16 | sparse k3 | 129.1 | 265.9 | 10/10 | 100.0% | 36 |
| before | 25 ms | 32 | full mesh | 326.2 | 740.7 | 10/10 | 100.0% | 962 |
| before | 25 ms | 32 | sparse k3 | 187.1 | 541.8 | 10/10 | 100.0% | 80 |
| after | 0 ms | 8 | full mesh | 21.7 | 98.0 | 10/10 | 100.0% | 22 |
| after | 0 ms | 8 | sparse k3 | 22.6 | 113.9 | 10/10 | 100.0% | 18 |
| after | 0 ms | 16 | full mesh | 41.8 | 204.2 | 10/10 | 100.0% | 46 |
| after | 0 ms | 16 | sparse k3 | 37.5 | 208.6 | 10/10 | 100.0% | 34 |
| after | 0 ms | 32 | full mesh | 89.5 | 339.1 | 10/10 | 100.0% | 94 |
| after | 0 ms | 32 | sparse k3 | 93.3 | 651.5 | 7/10 | 99.0% | 67 |
| after | 25 ms | 8 | full mesh | 96.3 | 165.8 | 10/10 | 100.0% | 22 |
| after | 25 ms | 8 | sparse k3 | 122.4 | 198.2 | 10/10 | 100.0% | 18 |
| after | 25 ms | 16 | full mesh | 109.3 | 193.9 | 10/10 | 100.0% | 46 |
| after | 25 ms | 16 | sparse k3 | 163.5 | 300.5 | 10/10 | 100.0% | 34 |
| after | 25 ms | 32 | full mesh | 146.7 | 369.3 | 10/10 | 100.0% | 94 |
| after | 25 ms | 32 | sparse k3 | 246.7 | 617.1 | 10/10 | 100.0% | 67 |

## Proxy overhead after the change (limits off, caches on)

| Request | Via | Concurrency | Req/s | p50 | p99 | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| P1_get_actor | direct | 1 | 4578 | 0.16 | 0.73 | 0.0% |
| P1_get_actor | proxy | 1 | 2435 | 0.32 | 1.60 | 0.0% |
| P1_get_actor | direct | 32 | 10151 | 2.73 | 8.68 | 0.0% |
| P1_get_actor | proxy | 32 | 6578 | 3.92 | 13.08 | 0.0% |
| P2_get_api | direct | 1 | 4567 | 0.17 | 0.70 | 0.0% |
| P2_get_api | proxy | 1 | 1931 | 0.49 | 1.23 | 0.0% |
| P2_get_api | direct | 32 | 11516 | 2.17 | 8.29 | 0.0% |
| P2_get_api | proxy | 32 | 6476 | 4.15 | 12.27 | 0.0% |
| P3_inbox_create | direct | 1 | 4111 | 0.18 | 0.77 | 0.0% |
| P3_inbox_create | proxy | 1 | 1661 | 0.52 | 1.62 | 0.0% |
| P3_inbox_create | direct | 32 | 7922 | 3.21 | 10.45 | 0.0% |
| P3_inbox_create | proxy | 32 | 6580 | 4.27 | 12.71 | 0.0% |
| P4_move_valid | direct | 1 | 3656 | 0.20 | 0.87 | 0.0% |
| P4_move_valid | proxy | 1 | 193 | 5.10 | 10.05 | 0.0% |
| P4_move_valid | direct | 32 | 6397 | 4.29 | 12.28 | 0.0% |
| P4_move_valid | proxy | 32 | 3747 | 7.86 | 19.53 | 0.0% |
| P5_move_forged | proxy | 1 | 2989 | 0.25 | 1.20 | 0.0% |
| P5_move_forged | proxy | 32 | 7092 | 3.70 | 11.78 | 0.0% |
| P6_move_no_did | proxy | 1 | 537 | 1.78 | 4.76 | 0.0% |
| P6_move_no_did | proxy | 32 | 1251 | 25.00 | 42.85 | 0.0% |
