# Design a Distributed Cache (Redis-as-a-service / "design Redis")

The pure distributed-systems question with zero product camouflage. Every round you're in,
some sub-question reduces to this — so making it a full file is cheap insurance. And it's
literally your home turf: you built GoRedis (PSYNC, replication, AOF/RDB, Bloom filters,
100K ops/sec). The interview strategy is different for this one: don't recite — structure.
Interviewers who ask this want **partitioning, hot keys, consistency of a cache, and
failure modes** argued from first principles. You can go deeper than they expect; the risk
is unstructured depth, not ignorance.

## Phase 1: Requirements (scope deliberately)

- Functional: `get(key)`, `set(key, value, ttl)`, `delete`, TTL expiry. v2: CAS/transactions,
  pub/sub, scan/iterate. Scope the KV core + TTL — everything else is additive.
- **A cache, not a source of truth — say this FIRST, it changes every answer below.**
  Losing data = cold misses, not corruption. If asked for a cache that must not lose data,
  it's a database with a cache in front — different problem, name the boundary.
- Non-functional: sub-ms p99, very high QPS (millions), horizontal scalability, no single
  point of failure. Availability > consistency (a stale value from a replica is usually
  acceptable — state WHICH staleness: seconds-bounded, not "arbitrarily stale").

## Phase 2: Estimation

- 100M keys × 1KB avg = 100GB data; 1M QPS reads, 100K writes.
- Single-node ceiling: ~100-200K ops/s (single-threaded event loop — you MEASURED this in
  GoRedis at 100K+ ops/sec; use your number). So ~10-20 nodes for 1M QPS, plus replicas.
- Network is the floor: 1M QPS × ~0.5ms RTT to a "cache" = the cache hop is a real latency
  line item. Say it: the best cache call is the one you don't make (local/in-process first).

## Phase 3: The skeleton

```
Clients (smart client library — knows the ring; no proxy hop for data path)
   │  key → hash(ring) → node
   ▼
Shards (primary nodes, consistent-hash ring w/ virtual nodes)
   ├─ each shard: in-memory hash table + expiry wheel
   ├─ each shard replicates to 1-2 replicas (async)
   └─ failure: replica promoted (sentinel/quorum) or reshard

Control plane: membership + failure detection (quorum)
Optional data path: proxy/mesh (memcached-proxy style, proxy-less is faster)
```

**Key move — say where the client's brains live**: smart client (knows the ring, talks
straight to nodes) vs proxy (one extra hop, but language-agnostic + safer topology changes).
Redis-cluster: smart client; Twitter's Twemproxy: proxy. Both defensible — state the
trade-off, pick by client ecosystem.

## Phase 4: Deep dives

**1. Consistent hashing + virtual nodes — derive it, don't recite.** Naive `hash(key) mod N`:
add one node → EVERY key remaps → total cache wipe, thundering miss storm on the database.
Consistent ring: add a node → only ~1/N keys move. Virtual nodes (100-200 ring positions
per physical node): smooths load skew (without them, one node's ring arc can be 3x its
neighbor's). This is the single most-asked derivation in HLD — be able to draw the ring,
the failure case, and the virtual-node fix. Tie-in to say out loud: "this is why rehash
storms are a named failure mode in the README deep-dive list — the fix is the ring."

**2. Hot key — THE problem interviewers fish for.** One viral key (celebrity tweet, IPL
score, flash-sale stock counter) → hash lands all QPS on one shard → that shard saturates
while 19 nodes idle. Mitigations, in order:
- **Client-side local cache** (tiny L1, 10-100ms TTL) — absorbs the head of the skew.
- **Key replication**: hot key copied to K nodes (appends a suffix: `key#1..key#K`, client
  picks a replica at random) — the production fix; say the invalidation cost honestly.
- **Read-your-writes escape hatch**: replicated hot keys serve staleness — cap it with
  shorter TTL on hot copies.
- This exact problem in another costume: hot shard in twitter.md, viral short link in
  url-shortener.md, celebrity fan-out. Name the pattern explicitly: **skew is the natural
  enemy of uniform hashing — plan for it or be surprised by it.**

**3. Replication + failover — your GoRedis story, told as a design.** Async replication:
fast, but replica lag → stale reads + a failover LOSES the un-replicated tail (ack the
loss: it's a cache — cold misses, not corruption). Sentinel/quorum: failure detectors
(some P failures, some Q acks), leader election, clients rerouted. You implemented PSYNC
(partial resync with replid/offset) — partial resync is the trick that makes failover
cheap: catch up the tail instead of full sync. Tell it in one breath; it's the single
strongest 1-2 YOE answer available on this topic.

**4. Expiry — the quiet correctness problem.** Options: lazy (check on access — expired
keys linger, memory bloats) vs active sweep (background scan of random keys) — production
Redis does BOTH; a pure TTL wheel is the fancier answer. Eviction when memory is full:
LRU (approximate, sampled — real Redis samples N keys, doesn't keep a global LRU list —
say "approximate LRU," it signals you've read the internals), LFU (better for
scan-once-never-again traffic), random, TTL-near. The decision to articulate: **LFU beats
LRU when popularity ≠ recency** (your typeahead Zipf argument again).

**5. Cache correctness patterns (they WILL ask "how do you use this cache").**
- **Cache-aside** (app reads cache, miss → DB → populate; writes → DB → invalidate):
  the default. Race: read-miss → DB read → another writer updates DB + invalidates → you
  populate STALE value. Fix: versioned keys or TTL as a safety net. Volunteer this race —
  it's the classic advanced question.
- **Write-through / write-behind**: write-through = consistent but pays cache write on
  every write; write-behind = fast writes, batched to DB, loses data on crash (acceptable
  only because cache is the truth... which we said it isn't — so write-behind is for
  specific cases only, say which: counters, analytics).
- **Thundering herd / stampede on miss**: one hot key expires → 1000 concurrent misses →
  1000 DB reads. Fixes: request coalescing (one flight refreshes, others wait — your
  singleflight / lock-on-miss knowledge), stale-while-revalidate (serve stale, refresh
  async), jittered TTLs. This is the README deep-dive list verbatim — you own this topic.

**6. Consistency model — what a cache can promise.** Eventual, bounded by TTL. If the app
needs read-your-writes, the WRITE must invalidate the specific key AND the reader may need
to bypass cache for one read (version stamps). Don't promise linearizable reads from a
cache — a cache that needs linearizability is a database. One crisp line, senior signal.

**7. Big values + abuse.** One 10MB value = head-of-line blocking on a single-threaded
event loop (you know this from GoRedis). Cap value size (say 100KB-1MB), move big blobs to
object storage + cache the pointer. Key explosion (unbounded key cardinality — per-request
keys) → shard-local memory exhaustion: namespace quotas. These two operational limits are
rarely volunteered by 1-2 YOE candidates.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Smart client (no proxy) | Proxy/mesh | Zero extra hop vs polyglot safety; Redis cluster vs Twemproxy |
| Async replication | Sync | Latency vs lost-tail-on-failover (acceptable: it's a cache) |
| Approximate LRU/LFU eviction | Global LRU list | O(1) sampled eviction vs bookkeeping memory/CPU |
| Consistent ring + virtual nodes | mod-N hashing | Node add/remove wipes ~everything vs ~1/N keys move |
| Cache-aside + TTL | Write-through | Simplicity + fault tolerance vs strict freshness |

## End-to-end flow diagram

```
════ READ PATH (1M QPS) ════

  App (L1 local cache, 10-100ms — absorbs hot-key head)
    ──GET k──▶ smart client: hash(k) → ring → node i
       ├─ hit → O(1) hash table → value (sub-ms)
       ├─ expired (lazy check) → miss → (app) DB read → SET k + TTL
       └─ miss → app reads DB → populate (with singleflight: one
                    concurrent miss refreshes, others wait — no stampede)

════ WRITE PATH (100K QPS) ════

  App ──SET k v TTL──▶ node i
     ├─ local apply + TTL wheel entry
     ├─ async replicate → replica i' (lag = ms-sec; stale reads bounded)
     └─ (if it's a counter: write-behind batch flush to DB)

════ TOPOLOGY CHANGES ════

  Node dies → control plane quorum detects (P detectors, Q acks)
    → promote replica i' (PSYNC-style: catch up tail, not full sync)
    → clients learn new ring; only keys of node i remap
  Node added → new virtual nodes join ring → only ~1/N keys move
    (vs mod-N: total wipe — THE failure mode the ring exists to prevent)

════ MEMORY PRESSURE ════

  Lazy expiry (on access) + background random-key sweep (both)
  Eviction: sampled LFU (popularity ≠ recency — Zipf again)
  Hot key detected (shard QPS skew) → replicate key K× + short TTL + L1
```

**Framing sentences**:
1. "Everything follows from one sentence: it's a cache, not a source of truth — loss is
   a cold miss, not corruption, and that licenses async replication and approximate
   eviction."
2. "Consistent hashing with virtual nodes exists because the alternative — mod-N — turns
   a topology change into a cache-wide wipe and a DB stampede; rehash storms are a design
   choice, not fate."
3. "I built the internals of one of these: replication via PSYNC, AOF/RDB persistence,
   Bloom filters, benchmarked at 100K ops/sec — so I can go as deep as you want."

## Interviewer follow-ups to prep

- "Add node: walk me through every step" (Ring join → virtual nodes claim arcs → keys in
  arcs migrate → clients learn → ~1/N of keys re-home; draw the before/after ring)
- "Replica-promoted but behind — stale reads?" (Bounded by TTL + client version escape
  hatch; if unacceptable, quorum reads = a database, we've crossed the boundary)
- "One key at 500K QPS?" (L1 → key replication K× → still hot? WAF/edge — same answer
  ladder as rate-limiter.md)
- "Why is Redis single-threaded — isn't that slow?" (Event loop: IO-bound workload, no
  context switching, no locks; threads help only for big values / offload (Redis 6 IO
  threads) — you benchmarked this, say the numbers)
- "Design the expiry system" (Lazy + sweep + wheel; memory bloat without sweep; O(1)
  per-op with wheel vs O(1)-amortized with sweep)
- "Bloom filter here?" (Membership prefilter for a lookaside cache backed by expensive
  lookups — misses are the expensive case; you implemented one, tell where it fits)
