# Design a Web Crawler (Google's crawler / scraper fleet)

The distributed-systems question wearing a "spider" costume. The crawl is really three problems
stacked: **politeness (one host at a time, gently), frontier scheduling (what to crawl next),
and the fetch-then-process pipeline (millions of async IO-bound workers).** Interviewers at
1-2 YOE are checking whether you think about robots.txt, rate limits, DNS, and failure
semantics — the operational realities — not the HTTP GET.

## Phase 1: Requirements (scope deliberately)

- Functional: given seed URLs, continuously fetch pages, extract links, discover new pages,
  store content for indexing. v2: re-crawl on schedule, respect freshness per page type,
  JS rendering, respect robots.txt.
- Scale: Google-scale (billions of pages, continuous) vs focused crawler (one domain, or
  price comparison). Default: **general-purpose, ~10B pages, continuous recrawl** — but say
  the scope choice out loud.
- Non-functional: polite (never harm a target site), scalable, robust against infinite
  crawl spaces (calendars that generate URLs forever), and tolerant — every failure is normal,
  not exceptional (timeouts, 403s, redirects, DNS failures are the WEATHER, not incidents).
- Consistency: nothing strong anywhere. Duplicate fetches are wasteful, not wrong. State this
  — it licenses an eventually-consistent URL-seen layer.

## Phase 2: Estimation (do it, it's oddly satisfying)

- 10B pages, refresh each ~every 30 days → ~4K pages/s average, target capacity 20-40K pages/s
  with headroom.
- Page: ~500KB average with assets (crawl HTML only → ~100-500KB). At 4K/s ≈ 0.4-2GB/s
  ingress. Trivial for a fleet, big for one box.
- Storage: 10B pages × 200KB ≈ 2PB raw; with compression/dedup → less; final destination is
  the index pipeline anyway — the crawler just produces the river.

## Phase 3: The skeleton

```
Seeds + discovered URLs ──▶ URL Frontier (the scheduler — THE component)
   │  dedupe (URL-seen: normalized URL hash → KV store / Bloom filter)
   │  per-host queues (politeness): one queue per host
   │  priority: freshness × importance
   ▼
Fetcher fleet (async IO workers; thousands of concurrent connections)
   ├─ robots.txt cache per host (fetch once, honor)
   ├─ DNS resolver (cache — DNS is a quiet bottleneck)
   └─ GET with timeout, max redirects, size cap
        ▼
Content pipeline (async, queue-backed):
   ├─ store raw (object store) → for the index pipeline
   ├─ extract links → normalize → back to the frontier
   ├─ schedule recrawl: page-type-aware next-crawl time
   └─ emit events → Kafka → metrics, indexing, ranking inputs
```

## Phase 4: Deep dives (where the round is won)

**1. The URL frontier — politess + priority.** THE design decision. Requirements:
- **Per-host politeness**: never hit one host with parallel requests; ~1 request per few
  seconds per host (robots.txt often specifies Crawl-delay). One queue per host, N fetchers
  pull from K queues round-robin.
- **Priority**: don't FIFO 10B URLs — important, fresh pages go first. Score by page
  importance (PageRank-ish, link counts) × staleness.
- **Backpressure**: the frontier IS the buffer between "we discovered 500M new URLs" and
  "the fleet can fetch 40K/s." It's a priority queue system with per-host sub-queues — say
  this structure explicitly, it's the answer.
- Your PhonePe tie: this is queue backpressure from README.md made concrete — when consumers
  (fetchers) lag, the frontier grows; degradation is "crawl less important stuff later,"
  which is fine, not an outage.

**2. URL normalization + dedup — the silent correctness problem.** `example.com/`,
`www.example.com`, `example.com/index.html`, `example.com/?utm_source=x` — same page, four
URLs. Normalize (lowercase host, strip default ports, sort query params, strip tracking
params) THEN check the URL-seen store: KV (exact) + Bloom filter (cheap prefilter — you know
Bloom filters from GoRedis; say it). False positives on Bloom = occasionally skip an
uncrawled URL — acceptable, state the rate (1% at m/n ~10 bits). Infinite URL spaces
(calendars: `/2026/10/09`, `/2026/10/10`... forever) — cap URL length, cap query-param count,
count-per-host budgets. This is a REAL crawler killer and mentioning it unprompted is a
strong senior signal.

**3. The fetcher fleet — async everything.** A crawler is 99% waiting on network. One
thread per connection = dead; event-loop async IO (epoll/Go goroutines at 10K+ concurrent
per node) is the only shape. Timeouts on connect/read, max page size (stream, abort past
cap), redirect budget (5 hops, then drop). Failure taxonomy: retry-able (timeout, 503) vs
not (404, DNS NXDOMAIN) — backoff with jitter on retries (your CDN retry-scoping story
maps DIRECTLY: scope retries, add jitter, don't amplify).

**4. robots.txt — respect it, cache it.** Fetch once per host per day, cache. This is both
politeness and legal hygiene. A crawler that ignores robots.txt gets your IP range banned —
operational self-interest, not just ethics. Worth one crisp sentence.

**5. DNS at crawl scale — the quiet bottleneck.** 40K fetches/s = 40K+ DNS lookups/s naive.
Cache aggressively (TTL-bounded), use a local resolver, batch/prefetch for the frontier's
head. Interviewers who've operated crawlers light up when candidates find this unprompted.

**6. Freshness — when to re-crawl.** Not all pages equal: news homepages every few minutes,
static docs every month. Page-type crawl budgets + change-detection (checksum/ETag/Last-
Modified conditional GETs — fetch the 304, not the page). Adaptive: crawl rate tunes to
observed change rate. This is a scheduling optimization problem — frame it as such.

**7. Storage + handoff to indexing.** Raw HTML → object store (immutable, cheap, perfect
object-store workload) + metadata row + link-extract jobs downstream. The crawler should NOT
build the index — clean handoff via events (Kafka) → the search pipeline (different problem,
different interview round).

**8. Distributed frontier coordination.** Host-partitioned frontier: shard by host hash →
one node owns a host's queue (kills the politeness race by construction — same
deterministic-partitioning idea as one lock per account in payments-upi.md). If a shard
dies, its hosts pause, rebalance, resume. The URL-seen store is a shared KV/Bloom cluster —
eventually consistent on purpose.

**9. Abuse/politeness edge cases.** A site that 403s you → back off exponentially, reduce
crawl budget, eventually stop. A site that serves crawler-specific content (cloaking) →
compare with neutral fetches occasionally; it's a ranking/quality problem, not a crawler
problem — say that boundary.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Per-host queues (one at a time per host) | Parallel per host | Politeness; getting banned is worse than slow |
| Bloom + KV for URL-seen | Pure KV | Bloom filters hot-path lookups; FP rate acceptable |
| Async event-loop fetchers | Thread-per-fetch | 99% IO-wait; 10K concurrent per node vs ~100 |
| Host-hash sharded frontier | Global shared frontier | Politeness by construction; no cross-node coordination |
| Eventual everything | Strong dedup | Duplicate fetch = wasted bandwidth, not corruption |

## End-to-end flow diagram

```
════ CONTINUOUS CYCLE ════

  Seeds / Discovered URLs (normalized, deduped)
        │  (Bloom prefilter → URL-seen KV)
        ▼
  URL FRONTIER
    ├─ per-host queues (one request at a time per host, robots Crawl-delay honored)
    ├─ priority = importance × staleness
    └─ shard by host-hash → frontier node owns the host's politeness
        │
        ▼
  FETCHER FLEET (async IO, thousands of connections/node)
    robots.txt cache → DNS cache → GET (timeouts, size cap, redirect budget)
        │
        ├─── 2xx: raw HTML → object store; checksum → change detection
        │         link extraction → normalize → dedupe → back to FRONTIER
        │         next-crawl time = f(page type, observed change rate)
        ├─── 3xx: redirect within budget → re-enqueue target
        ├─── retryable (timeout/503): backoff + jitter → retry queue
        └─── permanent (404/DNS-dead): mark dead, drop from frontier
        │
        ▼
  Events → Kafka → indexing pipeline (NOT the crawler's problem),
    metrics (crawl rate, per-host health, frontier depth)

════ DEGRADATION (always expected) ════

  Frontier grows when fetchers lag → crawl lower-priority stuff later (fine)
  Host bans us → exponential backoff → reduced budget → eventual stop
  Calendar/infinite pages → URL caps + per-host page budgets
```

**Framing sentences**:
1. "The crawler is a politeness system first and a fetching system second — per-host queues
   are the core data structure, everything else is plumbing."
2. "Every failure mode is weather, not an incident — the design assumes timeouts, bans, and
   dead links as the steady state."
3. "The frontier is the buffer with a scheduler inside: importance × freshness under a
   politeness constraint. That's an optimization problem, not a queue."

## Interviewer follow-ups to prep

- "10B pages — how do you parallelize?" (Host-hash sharding of the frontier; fetchers
  stateless and horizontally scaled; URL-seen is the only shared state)
- "How do you avoid crawling a page forever?" (URL-seen + normalization + per-host budgets +
  conditional GETs)
- "The same URL discovered by two nodes simultaneously?" (Duplicate fetch possible —
  eventually consistent dedup; wasted bandwidth, no corruption; say this trade-off out loud)
- "How do you crawl JS-heavy pages?" (Headless browser pool — 100x the cost, so only for
  pages that need it; classify first, render only when necessary)
- "How would you build a focused crawler for one retailer instead?" (No politeness sharding
  drama, small frontier, but respect robots and rate limits — the ethics question becomes
  legal fast)
- "What breaks at 100x scale?" (DNS, the URL-seen store hot path, and frontier memory —
  the fetchers scale trivially)
