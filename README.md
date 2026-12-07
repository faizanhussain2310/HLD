# High-Level Design (System Design) Prep

Notes and worked designs for system design interviews, aimed at engineers with roughly 1–3 years of experience.
The focus is **approach, trade-offs and clear communication**, not memorising definitions.

## Repo layout

| Path | What's inside |
|---|---|
| `problems/` | One Markdown file per problem: requirements, estimation, skeleton design, deep dives, trade-offs, follow-ups |
| `visual/` | Interactive HTML diagrams and notes for each problem. Open `visual/index.html` in a browser |

## How a 45-minute round usually runs

| Time | Phase | What is being evaluated |
|---|---|---|
| 0–5 | Requirements | Do you scope the problem and ask, instead of assuming? |
| 5–10 | Estimation | Can you reason about scale with rough numbers? |
| 10–20 | High-level sketch | Component separation, API and data flow |
| 20–35 | Deep dives | Depth on the 2–3 hardest parts of the system |
| 35–45 | Trade-offs and follow-ups | Bottlenecks, failures, scaling |

## A repeatable way to start any design

1. **Restate the problem in one sentence.** "A URL shortener: long URL in, short URL out, redirect fast."
2. **Ask 3–5 scoping questions**, then state your assumption and move on:
   - Functional: which 2–3 features are in scope?
   - Scale: daily active users? read:write ratio?
   - Consistency: is eventual consistency acceptable?
   - Latency: what p99 target?
3. **Back-of-envelope estimate (under 3 min):** users → QPS → storage → bandwidth. Round aggressively; magnitude matters, not precision.
4. **Draw the happy path first:** client → load balancer → service → DB / cache. Add failures and sharding later.
5. **Let the interviewer pick a deep dive**, or propose one: "The interesting parts are ID generation, caching and hot keys. Which should I go deeper on?"
6. **For each component choice, state the alternative and why you chose differently.** "I'll use a key-value store because access is pure key lookup. Postgres would be better if we needed secondary indexes or transactions."
7. **End each deep dive with a failure mode.** "If this node dies / traffic grows 10x / the cache goes stale, here's what happens."

## Concepts that come up in almost every problem

- **Hot keys / celebrity problem:** replicate hot shards, local caches
- **Cache stampede (thundering herd):** request coalescing, jitter, stale-while-revalidate
- **Idempotency and exactly-once effects:** idempotency keys, dedupe windows
- **Consistent hashing** and virtual nodes
- **Fan-out on write vs on read** (feeds), CQRS, event sourcing and when not to use them
- **CAP / PACELC** in practice: pick a side and state the user-visible consequence
- **Queue backpressure:** what happens when consumers fall behind
- **Rate limiting:** token bucket, sliding window
- **Sharding and replication:** shard sizing, resharding, leader election, failover
- **CDN and caching layers:** cache-aside, write-through, invalidation

## Problems

| Problem | Core concepts | Pairs well with |
|---|---|---|
| url-shortener | ID generation, caching, read-heavy design | rate-limiter |
| rate-limiter | Token bucket, distributed counters | distributed-cache |
| notification | Queues, priority isolation, retries | whatsapp |
| web-crawler | Distributed crawling, dedupe, politeness | typeahead |
| typeahead | Tries, caching, ranking | rate-limiter |
| twitter | Fan-out on write vs read, timelines | instagram |
| instagram | Feed + media + ranking composition | twitter, netflix-youtube |
| whatsapp | Delivery guarantees, ordering, presence | notification |
| uber | Geo-indexing, matching, real-time location | zomato |
| zomato | Hyperlocal search, peak-hour spikes | uber, flash-sale |
| bookmyshow | Seat inventory, locking, booking spikes | flash-sale |
| flash-sale | Traffic spikes plus correctness | payments-upi, bookmyshow |
| payments-upi | Idempotency, ledgers, reconciliation | flash-sale |
| netflix-youtube | Media pipeline, CDN, recommendations | hotstar |
| hotstar | Live streaming at huge concurrency, autoscaling | flash-sale, zoom |
| zoom | Real-time media, SFU, simulcast | hotstar |
| google-sheets | Collaborative editing: OT vs CRDT | whatsapp |
| distributed-cache | Sharding, replication, eviction | rate-limiter |
| dropbox-drive | Chunking, dedupe, sync | whatsapp |
| rag-llm | Embeddings, vector search, LLM gateway, evals | instagram |

Practise borrowing patterns across problems out loud ("this is the Twitter fan-out idea, applied to seats"). It shows you understand the patterns rather than memorised answers.

## Suggested study plan

- **Week 1:** URL shortener, rate limiter, web crawler, typeahead. Practise the start-of-design script until it's automatic.
- **Week 2:** Netflix/YouTube, Hotstar (CDN, streaming, spikes).
- **Week 3:** Uber, Twitter, WhatsApp, BookMyShow / flash sale.
- **Week 4:** Google Sheets, notification system, payments/UPI, Zomato.
- **Week 5:** Distributed cache, Dropbox, Instagram, Zoom, RAG/LLM.
- **Weeks 6–7:** One timed 45-minute mock per day, spoken aloud. Afterwards check: did I scope? estimate? state alternatives? cover failure modes?

## Current trends worth knowing

- Trade-off reasoning and failure handling are expected, not just a box diagram.
- AI/LLM design questions (RAG, vector search, LLM gateways) now appear in many loops.
- "What breaks first if traffic grows 10x?" is a standard follow-up, so every problem file ends with follow-ups to practise.
- Some rounds mix HLD and LLD: design the system, then detail one component's schema or classes.
