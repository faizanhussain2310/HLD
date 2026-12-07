# Design a Rate Limiter (429s as a Service)

Simplest-looking question in HLD. It's a trap: the surface answer is "token bucket," the real
answer is about **where time lives, atomicity, and the precision-vs-cost trade-off**. At PhonePe
you built one in production (token bucket throttling DB queries, 70% RU reduction) — this round is
yours to lose. Tell that story in the first 5 minutes, then answer everything as "here's what I
learned building it."

## Phase 1: Requirements — ask these BEFORE anything

| Question | Why it changes the design |
|---|---|
| Client-side or server-side limiting? | Client-side is advisory only (defeated by curl); server-side is the real thing. Default: server. |
| Per-user, per-API, per-IP, or global? | Key granularity → cardinality → memory math |
| Hard limit or allow bursts? | Token bucket vs sliding window decision |
| What happens on violation? | 429 + Retry-After? Queue? Degrade to cheaper response? |
| Distributed (many limiter nodes) or single? | The whole hard part is here |
| Approximate OK? | If yes, everything gets cheaper. Nearly always yes — say so, justify it. |

Non-functional: sub-millisecond overhead (it's on the hot path of EVERY request), high availability
(if the limiter is down, do you fail open or fail closed?), low p99 added latency.

**Scope for the interview**: server-side, distributed, per-user+per-endpoint, soft-burst-allowed,
fail-open on limiter failure (state the trade-off: fail-open risks overload, fail-closed risks
outage from the protection layer itself — pick based on blast radius; for a payments API fail-closed
may actually be right, for a search API fail-open wins).

## Phase 2: Estimation (do it, it's fast and expected)

- 100M DAU, avg 20 API calls = 2B calls/day ≈ 25K QPS average, 75K QPS peak
- Keys: 100M users × ~50 endpoints. If each key entry costs ~100 bytes, active-at-once entries
  are bounded by concurrent users (~1M) → ~100 MB in Redis. Trivial. State this: **memory is never
  the problem in a rate limiter; atomicity and latency are.**

## Phase 3: Algorithms — the heart of the round

### Fixed Window Counter
Count requests in each calendar window ("per minute"). At window boundary, reset.
- ✅ O(1) memory, one Redis key, dead simple
- ❌ **Boundary burst problem**: 100 req/min limit → 100 requests at t=0:59 + 100 at t=1:01 =
  200 requests in 2 seconds. Twice the limit legally. This is THE classic failure interviewers
  probe for. Never propose this without naming this flaw.

### Sliding Window Log
Store a timestamp per request; count timestamps in the last 60s. Perfectly accurate.
- ✅ Exact, no boundary problem
- ❌ Memory O(requests), expensive trimming, Redis round trips with sorted sets (ZREMRANGEBYSCORE
  each call). Only worth it for billing-grade accuracy. Almost always the wrong default — say that.

### Sliding Window Counter (the hybrid most teams actually ship)
`weighted = count(prev_window) × overlap_fraction + count(curr_window)`. Approximates a sliding
window with two fixed windows.
- ✅ O(1) memory, smooth, fixes most of the boundary problem
- ❌ Approximate (assumes even distribution within a window — bursts at window edges are
  underestimated by up to ~1/weight). Fine for abuse prevention, not for exact quota billing.

### Token Bucket (your algorithm — know it cold)
Bucket of capacity B, refilled at rate R tokens/sec. Each request consumes 1 token; empty → reject.
- ✅ **Bursts allowed up to B** (matches real traffic: humans click in bursts), average rate
  enforced over time, O(1), one key (tokens + last_refill_ts as a hash)
- ✅ Two parameters = two independent dials: capacity = how much burst, refill = sustained rate.
  This expressiveness is why it's the default everywhere (AWS/GCP rate limits are token buckets).
- ❌ Refill is lazy (computed on access) — fine, but means idle buckets silently fill to capacity,
  so a user who was away for an hour arrives with a full burst budget. Usually desired; say it's a
  choice.
- Alternative framing: **leaky bucket** = constant outflow rate (smooths to a fixed rate, NO
  bursts allowed). Trade-off: leaky bucket protects a fragile downstream that needs steady pace
  (e.g., writes to a legacy DB); token bucket respects user behavior. Your PhonePe case: you
  throttled DB queries from batch sync jobs during peak hours — leaky-bucket-shaped goal
  (steady drain on the DB), implemented via token bucket parameters. Explain it that way and
  you've shown you understand the mapping between intent and algorithm.

### The decision to state out loud
> "Token bucket for user-facing APIs (bursty is human), sliding window counter if we need a hard
> global rate with no bursts, leaky bucket semantics via token-bucket params for protecting
> fragile downstreams. I built exactly this at PhonePe: token bucket throttling batch-sync DB
> queries, 70% peak RU reduction."

## Phase 4: Where does the limiter live?

### Option A: In-process (library inside each app server)
Each node keeps its own local buckets.
- ✅ Zero network hop, zero added latency, no Redis dependency
- ❌ Limit is per-node: N nodes = effective limit × N (either divide budget per node — uneven
  because LB spreads unevenly — or accept approximation). A user hammering one API can hit
  different nodes and get different buckets.
- Verdict: fine as a first layer / for coarse protection. Your token bucket at PhonePe was likely
  this: per-instance, throttling local DB query issuance — and that's the RIGHT choice there
  because the resource being protected (that instance's DB connection usage) is local too. Make
  this point: **the limiter should sit close to the resource it protects.**

### Option B: Centralized (Redis-backed)
Every request checks Redis.
- ✅ Global, accurate across all nodes
- ❌ Network hop on the hot path (~0.5–1ms), Redis is now a dependency of EVERY request
  (availability coupling), and — the classic distributed-systems trap — naive implementations
  have **race conditions**.

### The race condition (volunteer this — it's the moment you win the round)
Naive Redis flow: `GET tokens` → compute → `SET tokens`. Two concurrent requests both read "1
token left," both decrement, both pass → limit violated. Every interviewer who knows this topic
probes for it.
Fixes, in order of preference:
1. **Lua script**: read-modify-write executed atomically in Redis (single-threaded execution = no
   interleaving). One round trip, atomic. This is the production answer.
2. `MULTI/EXEC` with optimistic retries (WATCH) — correct but more round trips, worse p99.
3. Redis-cell module (GCRA algorithm) — built-in, but ops overhead of custom module.
**You implemented WATCH/MULTI/EXEC semantics in GoRedis — literally the strongest possible answer
to this exact follow-up.**

### Option C: Hybrid (local + async sync) — the senior answer
Each node keeps a local bucket; nodes sync consumed-quota to Redis asynchronously; Redis
redistributes budgets.
- ✅ Hot path is local (zero added latency), still globally approximately-correct
- ❌ Overshoot window during sync lag (nodes can collectively exceed by a few %)
- This is what big systems do at extreme QPS (Cloudflare does local + sync variants). Present as
  the evolution: "if Redis hop becomes the bottleneck at 100K+ QPS, I'd shard by key ranges —
  each user hashes to one Redis shard, no cross-shard coordination needed since a key lives on
  exactly one shard. If even that's too much, local buckets + async budget reconciliation."

## Phase 5: The store — why Redis and not X

This is the "why this DB" moment, and you know Redis internals better than anyone in the room.

**Why Redis:**
- The access pattern is pure read-modify-write on a small key, sub-ms, enormous QPS. That is
  exactly what an in-memory single-threaded event loop is best at.
- Atomic Lua execution gives correctness WITHOUT transactions (single-threaded = serialized).
- TTL natively solves the cleanup problem: every key `EXPIRE`d at window horizon → no GC job, no
  delete-scan. Lazy deletion on expiry. (You know this from implementing AOF/RDB — if asked
  about durability: `appendfsync everysec` loses ≤1s of counters on crash; consequence = some
  users get a slightly larger budget after a crash. Acceptable. State it.)
- Persistence is unnecessary strictness: counters can be rebuilt/lost with minor consequence.
  Running with no persistence + replica for HA is a legitimate choice for a rate limiter —
  contrast with cache-of-record systems where it isn't.

**Why NOT alternatives:**
- **Postgres**: a persistent write per request (or even per allowed burst) at 75K QPS = row-lock
  contention on the same hot user row + disk write amplification. A relational DB's strength
  (ACID across multi-row transactions, ad-hoc queries) is wasted on a single-key counter. Only
  consideration: durable quota for paid tiers — even then, async-flush from Redis to Postgres for
  accounting, never on the hot path.
- **Memcached**: fine (GET/SET/INCR are atomic), but no Lua → check-and-decrement needs two round
  trips or client-side math on a stale read → race condition. CAS exists but is retry-heavy.
- **In-memory in the app**: per-node only (Option A) — right when the protected resource is local.
- **Local SQLite**: wrong only because cross-node consistency is required in the centralized
  design — nothing wrong with the engine, wrong topology for the problem. (You know exactly why,
  you built SQLite WAL-mode read pools in Arbiter.)

**Why the app servers don't hold it in a shared DB row**: one UPDATE per request on a hot row =
classic lock convoy; you'd be building the hot-key problem into your own system.

## Phase 6: Data model (tiny, but say it)

```
key:    rl:{user_id}:{endpoint}
value:  hash { tokens: float, last_refill_ts: ms }
ttl:    capacity/refill_rate × 2 (bounded memory: idle users' keys expire)
```
Global limits get a separate key namespace. IP-based: `rl:ip:{ip}` for unauthenticated abuse —
note the shared-NAT problem (a college dorm behind one IP collectively throttled — state the
trade-off: strictness vs collateral damage; combine IP+user, never IP alone for authenticated
endpoints).

## Phase 7: Failure modes & edge cases (close strong)

- **Redis down**: fail open (serve traffic, log, alert) vs fail closed. Your call: fail-open for
  product APIs; fail-closed for the payment endpoint being protected. A **fail-static** middle
  ground: last-known budgets cached locally with generous inflation.
- **Clock skew**: token refill math uses Redis server time (single clock) — never the app node's
  clock. Say this; it's a real bug in naive designs.
- **Retry-After header**: on 429, tell the client when to retry (compute from tokens needed /
  refill rate). Politeness = fewer synchronized retries later (same jitter discipline as your
  CDN retry scoping: scope the retry to avoid retry storms).
- **Hot key**: one user at extreme QPS → all requests hash to one Redis shard → that shard
  saturates. Mitigations: local pre-check (bucket cached 10ms), key replication — at some point the
  user is attacking you and the answer is a WAF/edge block, not a finer rate limiter.
- **Testing**: the limiter is infrastructure — load test it (you benchmarked GoRedis at 100K+
  ops/sec; mention how you measured).

## Phase 8: Why NO message queue here (knowing where not to put one)

The limit check is synchronous — it's a gate on the hot path of every request. A queue between
"request" and "limit check" adds latency to every call and makes the answer stale by the time it's
consumed; limiting decisions can't be async. **Slapping Kafka on a synchronous hot path is an
anti-pattern, and saying so is a senior signal.**
Queues enter only in the hybrid design (Option C): async budget reconciliation between nodes and
Redis — low volume, any broker works, don't architect one in beyond "a lightweight async sync."
If the interviewer pushes: the Kafka-vs-RabbitMQ axis in one line — RabbitMQ is a broker (smart
routing, push, messages die on ack), Kafka is a log (retained, replayable, consumers own offsets);
this problem needs neither property, so the choice is uninteresting — which is exactly why the
design keeps the queue out of the hot path.

## Summary card (say this at the end)

> "Token bucket in Redis with atomic Lua refill, TTL-bounded keys, hot-path local pre-check if
> QPS demands it, fail-open with alerting for product APIs and fail-closed for money paths.
> The two real engineering problems are atomicity across nodes and keeping the limiter off the
> critical path — both solvable, and I've solved both in production."
