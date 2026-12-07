# System Design Prep — Faizan (SDE-1, 1 YOE)

Target: JioHotstar SDE loop + general HLD rounds. You know the basics — this folder is about
**approach, depth, and talking like a senior engineer**, not definitions.

## Your unfair advantages (from resume — steer interviews INTO these)

You have production stories interviewers rarely see at 1 YOE. Never wait to be asked — volunteer them at the right moment:

| Topic asked | Your story |
|---|---|
| CDN / streaming / Hotstar itself | Multi-CDN failover (Cloudflare↔Akamai), <20s recovery, 30% user recovery |
| Idempotency / exactly-once | SETNX+TTL Redis locks, SHA-256 body fingerprinting, 24h response cache across 6 financial endpoints |
| Rate limiting | Token bucket for DB throttling, 70% RU reduction |
| Replication / HA / failover | GoRedis: PSYNC, Sentinel quorum election, AOF/RDB |
| Caching internals | GoRedis: Bloom filters, HyperLogLog, 100K ops/sec |
| Config / feature flags / rollout | Arbiter rule engine, FNV-1a deterministic rollouts |
| Schema / event contracts | Protobuf contract-first analytics, CI-generated SDKs |
| Payments (PhonePe domain) | Expect "design UPI / design Splitwise" — you already lived this |

**Rule: every design you present should connect to at least one of these.** "At PhonePe I saw
this exact failure mode..." is the single strongest sentence available to you.

## How a 45-min HLD round actually runs

| Time | Phase | What the interviewer is grading |
|---|---|---|
| 0–5 | Requirements | Can you scope? Do you ask instead of assume? |
| 5–10 | Estimation | Can you do math under pressure? |
| 10–20 | HLD sketch | Component separation, API/data flow |
| 20–35 | Deep dives | THIS is where the round is won or lost |
| 35–45 | Trade-offs, bottlenecks, follow-ups | Senior signals |

## How to START any design (the script)

1. **Restate the problem in one sentence.** "A URL shortener: long URL in, short URL out, redirect fast."
2. **Ask 3–5 scoping questions, then propose the default and move on:**
   - Functional: what features are in scope for v1? (pick 2–3 max)
   - Scale: DAU? read:write ratio?
   - Consistency: eventual OK or strict? (pick one deliberately)
   - Latency: p99 targets?
3. **Back-of-envelope in <3 min:** DAU → QPS → storage → bandwidth. Round aggressively. Interviewers want to see you're comfortable with magnitude, not precision.
4. **Draw the happy path first** — client → LB → service → DB → cache. No failure handling, no sharding. Get a working skeleton on the board by minute 15.
5. **THEN let the interviewer pick the deep dive.** "There are three interesting problems here: ID generation, cache strategy, and hot-key handling. Which should I go into?" — asking this is itself a senior signal.
6. **Every component choice = statement + alternative + why.** "I'll use DynamoDB. The alternative is Postgres with a key-value table; I'd pick that if we needed secondary indexes or ACID. Here access is pure key-lookup so Dynamo fits."
7. **Close each deep dive with a failure mode.** "If this node dies / if traffic 10x's / if this cache goes stale — here's what happens."

## Deep-dive patterns (where rounds are actually won)

Practice articulating these — they map onto almost every problem:

- **Hot key / celebrity problem**: replicate hot shards, client-side caching, local L1
- **Thundering herd / cache stampede**: request coalescing, jitter, stale-while-revalidate, locks on miss (your CDN retry scoping story fits here)
- **Idempotency & exactly-once**: idempotency keys, dedupe windows — your specialty
- **Consistent hashing** + virtual nodes; when rehash storms hit
- **Fan-out on write vs read** (feeds), **CQRS**, **event sourcing** (name, know when NOT to use)
- **CAP/PACELC in practice**: pick a side and state the user-visible consequence
- **Queue backpressure**: what happens when consumers lag (your rate-limit story)
- **Shard sizing math**: how many shards at X QPS, resharding strategy
- **Multi-CDN + origin shield**: your home turf — tell it like you built it, because you did

## The Hotstar problem specifically

This is the canonical JioHotstar question. Study `problems/hotstar.md`. Also watch:
- Rootconf talk: "Scaling hotstar.com for 25M concurrent viewers"
- Key numbers to have on tap: 65M concurrent (2026 T20 semi), ~500K new concurrent/min at a wicket, ~5+ Tbps egress, ~90% CDN hit ratio, ~90s server warm-up (why reactive autoscaling fails), 800+ microservices on EKS.

## JioHotstar loop intelligence (recent reports)

- 4–5 rounds: DSA + machine coding + 1–2 HLD + hiring manager
- Reported HLD questions: video streaming (obviously), **Google Sheets** (OT/CRDT), profile-driven (payments candidates got UPI/Splitwise)
- They probe **estimation hard** and love **degradation/spike scenarios**
- Expect one question anchored to your PhonePe domain — prep `payments.md` properly

## What's trending in system design rounds (1-2 YOE, late 2025-26)

Scraped from GFG, InterviewBit, systemdesign.academy, dev.to, and interview-prep blogs
(Nov 2026). The list of hot topics, and what it means for you:

1. **The classics never moved**: URL shortener, rate limiter, notification service, web
   crawler, typeahead, Twitter feed, WhatsApp, Uber, BookMyShow — still the core 1-2 YOE
   rotation. All covered below. The bar moved though: interviewers now expect trade-off
   articulation + failure modes, not just the diagram.
2. **AI/LLM system design is now a real round** — the single biggest change since 2024.
   Expect: "design ChatGPT / a RAG system / a vector database / an LLM inference platform /
   an AI agent". Even backend loops now sprinkle one. Know: embedding + chunking, vector
   index (HNSW vs IVF), hybrid search (semantic + keyword), reranking, LLM gateway
   (caching, rate limiting, fallback), evals. Your AI-agent work covers this — prep a
   5-minute RAG walkthrough you can do cold.
3. **India-flavored problems dominate Indian loops**: UPI/Paytm/PhonePe, IRCTC (Tatkal
   spike), quick commerce (Blinkit/Zepto dark stores), Swiggy/Zomato meal-peak spikes,
   Dream11 contest deadline surge, Groww/Zerodha market-open spike, Razorpay/CRED. All
   share ONE shape: **predictable extreme spike + correctness** — which is flash-sale.md +
   hotstar.md + payments-upi.md. You live in this territory.
4. **LLD is merging into HLD rounds** at 1-2 YOE — expect a hybrid: design the system,
   then detail one component's schema/classes (e.g., the reservation state machine, the
   idempotency layer). Your interview-notes repo already covers this; keep linking them.
5. **Estimation + degradation scenarios are probed harder** — "traffic 10x's, what breaks
   first?" is now standard. Every file below ends with that follow-up list — drill them.
6. **Obs nine-lite questions appear**: caching strategy (cache-aside vs write-through,
   invalidation), idempotency, DB index choice, when NOT to use Kafka. Short-answer style
   inside the HLD round.

**Priority order given all that**: payments-upi, hotstar, flash-sale (your domain triad) →
rate-limiter, url-shortener, notification (guaranteed classics) → whatsapp, twitter, uber →
the rest → then build one RAG walkthrough from your AI-agent project.

**Priority order given all that**: payments-upi, hotstar, flash-sale (your domain triad) →
rate-limiter, url-shortener, notification (guaranteed classics) → whatsapp, twitter, uber →
the rest → then build one RAG walkthrough from your AI-agent project.

## Files

One `.md` per problem in `problems/` — each has: requirements to clarify, estimation
targets, the skeleton, the deep dives, and trade-offs the interviewer will steer toward.

| Problem | Why it's on the list | Pairs with |
|---|---|---|
| payments-upi | Domain anchor — expect it at PhonePe-tier loops | flash-sale |
| hotstar | The JioHotstar canonical question | flash-sale, zoom |
| flash-sale | Spike + correctness — the India shape | payments-upi, bookmyshow |
| rate-limiter | Guaranteed classic; your production story | — |
| url-shortener | Guaranteed classic (1-2 YOE) | — |
| notification | Guaranteed classic; priority isolation | whatsapp |
| web-crawler | Classic; distributed-systems fundamentals | typeahead |
| typeahead | Classic; tries, caching, Zipf | rate-limiter |
| twitter | THE fan-out question | instagram |
| whatsapp | Delivery guarantees / exactly-once | notification |
| uber | Geo-index + two-plane architecture | zomato |
| zomato | Hyperlocal + meal-peak spikes | uber, flash-sale |
| bookmyshow | Seat-level inventory flash sale | flash-sale |
| netflix-youtube | Media pipeline + recommendations | hotstar, instagram |
| instagram | Pattern-composition round (feed+media+rank) | twitter, netflix-youtube |
| google-sheets | OT vs CRDT — JioHotstar reportedly asks | whatsapp |
| distributed-cache | Pure distributed systems; your GoRedis home turf | rate-limiter |
| dropbox-drive | Chunking, dedupe, sync engine (event log) | whatsapp |
| zoom | Realtime media; SFU/simulcast; different shape from everything else | hotstar |
| rag-llm | THE new entrant — AI/LLM design rounds | instagram (two-stage rank) |

Every file cross-references its siblings — practice answering one problem by BORROWING
patterns from another out loud ("this is twitter.md's fan-out with seat granularity") —
that pattern-matching sentence is itself a senior signal.

## Weekly plan

- **W1**: URL shortener, rate limiter, web crawler, typeahead — drill the *script* above until automatic
- **W2**: Netflix/YouTube/CDN → then Hotstar deep dive
- **W3**: Uber, Twitter, WhatsApp, BookMyShow/flash sale
- **W4**: Google Sheets, notification system, payments/UPI, Zomato
- **W5**: distributed-cache, dropbox-drive, instagram, zoom, rag-llm (the newer/edge set)
- **W6–7**: One mock per day, 45 min timed, talk out loud, record yourself. Review with this checklist: did I scope? did I estimate? did I state alternatives? did I connect to my experience?

## Files

One `.md` per problem in `problems/` — each has: requirements to clarify, estimation targets, the skeleton, the deep dives, and trade-offs the interviewer will steer toward.
