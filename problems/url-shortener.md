# Design a URL Shortener (TinyURL / bit.ly)

The "hello world" of HLD — which is exactly why it's a trap at 1-2 YOE: everyone has read the
same blog post, so the bar is differentiating on **ID generation, read scaling, and hot-key
behavior**, not on drawing three boxes. Interviewers use it to check fundamentals fast. Win it
with depth on the two or three decisions that actually matter.

## Phase 1: Requirements (scope deliberately)

- Functional v1: `shorten(long_url) → short_code`, `redirect(short_code) → 301/302`. v2: custom
  aliases, expiry, analytics (click counts), QR codes. Pick v1 + one v2 feature and say why.
- **Read:write ratio is the defining number**: ~100:1 or 1000:1 (one shorten, many clicks).
  State this early — it shapes everything (cache-everything design).
- Non-functional: redirect latency p99 < 50-100ms (it's on the hot path of every click),
  availability >> consistency (a redirect to a slightly-stale long URL is usually fine — EXCEPT
  for the deletion/update case; call that out).
- Consistency: eventual is fine; if a short code serves a few ms-stale target, nobody notices.
  Say "I'd pick eventual here deliberately, and here's the user-visible consequence: none that
  matters."

## Phase 2: Estimation (2 minutes, round aggressively)

- 100M new URLs/month ≈ 40 writes/s; read at 100:1 ≈ 4K reads/s average, ~40K/s peak. Tiny
  numbers — SAY that: "at this scale the interesting problems aren't throughput, they're
  correctness of ID generation and read-path latency."
- Storage: 100M URLs/month × 500 bytes ≈ 50GB/month ≈ 600GB/year. 5 years ≈ 3TB. Trivial.
- Short code length: 62 chars (a-z, A-Z, 0-9). 7 chars = 62^7 ≈ 3.5 **trillion** codes. 62^6 ≈
  56B — also plenty for most products. Choose 7, show the math, move on.

## Phase 3: The skeleton (on the board by minute 12)

```
Client ──POST /shorten──▶ LB ──▶ App servers (stateless)
   long_url + optional alias
      → ID/key gen service → short_code
      → write: KV store (code → long_url, TTL if expiry)
      → write-through to cache + async analytics event

Client ──GET /{code}──▶ LB ──▶ App
      → cache lookup (Redis: code → long_url)   ← 99%+ served here
      → miss → KV store → populate cache
      → 301/302 redirect (Location header)
      → async click event → Kafka → analytics (counts, geo, referrer)
```

## Phase 4: Deep dives (where the round is won)

**1. Short code generation — the real interview.** Options:
- **Random 7-char string + collision check**: generate random, check-and-insert. Collision
  probability at 62^7 is negligible until billions of keys; retry loop handles the rare case.
  Simple, hard to guess, no coordination. Good default — argue for it.
- **Base62 of a counter**: deterministic, zero collisions, but IDs are enumerable (anyone can
  walk your whole URL space) and the counter is a single point of coordination.
- **Counter + machine bits** (like Snowflake): counter ranges pre-allocated per app server
  (each instance grabs a block of 1000 IDs) — removes coordination AND stays compact. The
  production answer if you want sequence.
- **Hash of the URL (MD5/SHA, take first 7 chars of base62)**: same URL → same code (dedup),
  but collision risk with truncation still needs check-and-retry, and enumerable-ish.
- The senior framing: "the two axes are coordination-free-ness and guessability — I'd pick
  random 62^7 with check-and-insert; dedupe only matters if storage cost matters, and it
  doesn't at 600GB/year."
- **Your PhonePe hook**: SHA-256 body fingerprinting for idempotency is the same
  hash-to-a-key trick — mention it when hashing comes up.

**2. 301 vs 302 — the sneaky product question.** 301 (permanent) lets browsers cache the
redirect → less load on you, but you lose click analytics (browser stops asking). 302
(temporary) keeps every click coming through your servers. This is the analytics-vs-scale
trade-off in one decision — volunteer it, interviewers love it.

**3. Storage — KV, not SQL.** Access pattern is pure `get(code)` / `put(code, url)`. DynamoDB /
Cassandra / Redis-with-persistence all fit. Postgres with a `(code PRIMARY KEY, url TEXT)`
table is also defensible at this scale and gives free secondary indexes (url → code for dedup)
— state the alternative honestly. Don't shard a system that fits on one box, but describe how
you WOULD shard (by hash of code, ~no cross-key queries, easy).

**4. Read path / cache strategy.** 1000:1 read-heavy + tiny immutable rows = the perfect
cache-everything workload. Redis in front, ~99% hit rate, TTL even for permanent URLs (lazy
repopulate on miss). Hot key: a viral short link (millions of clicks/hour) → one Redis key
saturating one shard. Mitigations: key replication (copies of the hot key on multiple shards —
your GoRedis internals knowledge), local in-process cache with short TTL for extreme cases.
This is where you drop the "I implemented Redis internals" line.

**5. Expiry & deletion.** TTL in the KV store; lazy deletion is fine (space is cheap, and the
expired-key lookup just misses). Deletion semantics: redirect 404s — but if a URL was
"deleted", do you reclaim the code? (No — never reuse codes; old links in the wild.)
Edge case worth volunteering: malicious long URLs (phishing) → scan on write + blocklist;
your moderation answer shows operational maturity.

**6. Analytics (v2, if asked).** Never on the redirect hot path. Click event → Kafka →
batch/stream aggregation (per-code counts, geo, referrer) → warehouse + precomputed counters.
Exactly your CDN analytics pipeline shape (Protobuf events, stream aggregation) — tell it.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Random code + collision check | Base62 counter | Coordination-free vs enumerable; retry cost negligible at 62^7 |
| KV store | Postgres table | Pure key-lookup access; Postgres wins only if dedup/secondary indexes matter |
| 302 redirect | 301 | Keeps analytics flowing at the cost of your QPS — product call, say it |
| Cache-everything Redis | Read replicas | Row is tiny+immutable; cache hit rate ~99%, replicas are more ops for less effect |
| Eventual consistency | Strong | Stale redirect is harmless; not worth the latency |

## End-to-end flow diagram

```
════ SHORTEN (write, ~40/s) ════

  Client ──POST {long_url, alias?}──▶ LB ──▶ App
     │ validate URL (malware/phishing scan)
     ├─ generate code: random 62^7 → check-insert (retry on collision)
     ├─ KV put {code → long_url, owner, ts, TTL?}
     ├─ Redis SET code (write-through)
     └─ return https://sho.rt/aB3xK9q

════ REDIRECT (read, ~4K-40K/s) ════

  Client ──GET /aB3xK9q──▶ LB ──▶ App
     ├─ Redis GET aB3xK9q ──── hit (~99%) ──▶ 302 Location: long_url
     ├─ miss ──▶ KV store ──▶ populate Redis ──▶ 302
     └─ async: click event ──▶ Kafka ──▶ counts/geo/referrer aggregation

════ ASYNC, ALWAYS ════

  Analytics jobs batch/stream from Kafka → dashboards, billing, abuse detection
  Hot-key guard: viral code → replicate hot Redis key / local L1 cache
```

**Framing sentences**:
1. "At 40 writes a second, this isn't a throughput problem — the interesting decisions are
   code generation and keeping the read path in cache."
2. "1000:1 read-heavy with tiny immutable rows is the textbook cache-everything workload —
   I'd expect 99% Redis hit rate and the store barely breathing."
3. "301 would cut my QPS 10x and my analytics to zero — that's a product trade-off, not a
   technical one, and I'd make it explicit."

## Interviewer follow-ups to prep

- "Same URL shortened twice — same code?" (Only if you dedupe; costs a secondary index; I
  wouldn't at 600GB/year — say the number)
- "Codes guessable/enumerable?" (Random 62^7 effectively no; counter-based yes →
  predictable scraping)
- "10x traffic, what breaks first?" (Nothing at 4K reads/s; at 400K/s the hot-key/replication
  discussion becomes real)
- "Custom alias collides with an existing code?" (Reserve namespace check on write; treat
  custom aliases as a separate namespace or length floor)
- "How do you shard?" (Hash of code; no cross-key operations; the easiest sharding story in
  HLD — which is why nobody should be impressed by sharding talk here)
