# Design Instagram (Social Feed + Media)

Instagram is Twitter's data model + Netflix's media pipeline + typeahead's ranking layer —
but interviewers ask it as a standalone round, usually scoped to **the feed and the media
path**, and expect you to reuse patterns rather than re-derive them. The winning move at
1-2 YOE is explicitly SAYING which prior design each piece comes from: "feed = twitter.md
fan-out, media = netflix-youtube.md ingest pipeline, explore = two-stage ranking." That
sentence alone signals senior pattern-matching. This file covers the deltas and the
Instagram-specific surprises.

## Phase 1: Requirements (scope deliberately)

- Functional v1: post photo/video (with filters/crop client-side), home feed (followees +
  suggested), like/comment, profile grid. v2: stories (24h ephemeral), Reels (short video
  feed — a different beast), DMs (whatsapp.md, don't re-derive), explore/search.
- Non-functional: feed open < 300ms, upload → visible quickly, media delivery is the
  bandwidth story (images are 100x cheaper than video but 100x more requests), availability
  over consistency (stale like counts fine — twitter.md's consistency budget).
- Scale: 2B+ users, 100B+ photos, ~1.5B likes/day, stories viewed by 500M+ daily.

## Phase 2: Estimation

- 100M posts/day; each post = 1 media file → ~6 renditions (thumbnail, grid, full-size,
  different DPRs) → ~600M derived images/day. Media pipeline output dwarfs uploads —
  the same transcode-river point as YouTube: **derived assets exceed originals by 10x.**
- Feed reads: 2B users × 10 opens/day × 1 page ≈ 20B feed reads/day ≈ 230K QPS — all
  cache-served (twitter.md numbers, reused).
- Storage: 100B photos × ~1MB total per photo (all renditions) ≈ 100PB — object store,
  immutable, CDN-fronted. One line, move on.

## Phase 3: The skeleton

```
POST (write path)
  Client (filter/crop applied LOCALLY — never server-side image cooking on the hot path)
    ──upload──▶ Object store (raw) ──▶ async media pipeline:
       renditions (thumb, grid, full, DPRs) → moderation (ML + human escalation)
       → CDN push for predictable-popular accounts
    ──post metadata (caption, location, tags)──▶ Post service → Postgres/TAO-style store
       → event → Kafka → fan-out (twitter.md hybrid: on-write for normal, on-read merge
         for celebrity accounts) + ranking inputs + notification (comments/likes → notification.md)

FEED (read path)
  Home feed: timeline cache (Redis list of post_ids) + hydrated post cards (cache)
  Rank blended: recent followee posts + a few suggested posts interleaved
  Media by CDN (immutable renditions — 90%+ edge hit)

EXPLORE / REELS
  Two-stage: candidate generation (embedding-similarity pools) → ranker (fresh features)
  (netflix-youtube.md candidates→rank, same shape — say it)
```

## Phase 4: Deep dives (the Instagram-specific deltas)

**1. The media pipeline (vs netflix-youtube.md).** Same shape, smaller payloads: upload →
raw to object store → async derive renditions (image sizes/DPRs; video: ABR ladder
mini-version) → moderation gate before publish (CSAM/ML pre-screen + human review — for
UGC at 100M posts/day, moderation capacity is a first-class scaling number, not an
afterthought; interviewers at Meta-adjacent loops WILL probe this). Publish only after
pipeline green. **Client-side preprocessing (crop/filter) keeps CPU off your fleet and
bytes off your pipe** — practical detail that signals shipped-systems experience.

**2. The feed: reuse the hybrid fan-out.** Identical decision to twitter.md: fan-out-on-
write for normal accounts, on-read merge for the celebrity tier; timeline cache = capped
Redis list of post_ids; hydration = MGET on a post-card cache. Instagram's specific twist
to volunteer: **the feed is ranked, not purely chronological** — recency is one feature
among many. So the "timeline cache" is really a candidate pool, and the ranker picks the
order. Fan-out puts candidates in; ranking decides display. One sentence, shows you know
how modern feeds actually work.

**3. Likes at 1.5B/day — the counter problem (twitter.md #5, extended).** Hot-key writes
on viral posts (10M likes on one row). Redis INCR per post + replicated hot counters
(distributed-cache.md hot-key key-replication trick) + async batch flush to durable
store. Display rounds ("1.2M likes") — approximation is a feature (the exact number is
wrong the moment it's rendered anyway). This is your token-bucket-for-DB-throttling story
again — same pattern, third costume; say "I keep meeting this pattern in production:
throttle or batch hot-key writes, they're the same problem wearing different hats."

**4. Stories — ephemeral media, different access pattern.** 24h TTL changes the storage:
no rendition permanence, no fan-out at all — stories are **fan-out-on-READ** (viewer
fetches the followee's current story tray at view time; 24h data, ~100KB each, cache
hot). Why the difference vs feed (volunteer this contrast — it's the best sound-bite in
this round): **stories are low-stakes and short-lived (pull, cache 24h), feed posts are
durable and ranked (push, precomputed) — the data's lifespan chooses the fan-out
direction.** Trays per user = tiny list of story pointers, cached; view counts via
aggregated counters (same as likes).

**5. Reels — the bottomless feed.** No "follow" anchor: candidate generation from
embedding pools (watch-history similarity, co-watch graphs) → heavy ranker → cache the
result page per user-signature for minutes. Prefetch next page while watching (the
video is 15-30s — you have the whole watch duration to fetch the next candidate set).
Infinite scroll pagination: cursor = (rank_score, post_id) — stable ordering on a
changing corpus, the moving-feed pagination problem from twitter.md again.

**6. Comments — a second-order feed.** Comments on a viral post = fan-out inverted
(post → comment list, high write, moderate read) + notification fan-out to commenters
(reply threads) — the notification.md priority machinery applies (comment reply ≠
marketing blast). Cache top-level comments; paginate deep threads lazily.

**7. Moderation + integrity at scale (Meta-specific probe).** UGC pipeline gate (ML
pre-screen → human escalation queue → policy actions); graph-based fake-account detection
(your analytics event-stream instincts); rate limits on new accounts (rate-limiter.md
against spam account creation). One paragraph of operational maturity — 1-2 YOE
candidates who can speak to moderation CAPACITY (not just "we'll moderate") are rare.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Client-side crop/filter | Server-side processing | Your fleet CPU + upload bytes stay low; UX identical |
| Hybrid fan-out + ranker over candidates | Pure chronological | Engagement product: ranking IS the product |
| Stories = pull + 24h cache | Push fan-out | Ephemeral + low-stakes → lifespan chooses the direction |
| Approximate like counts | Exact | Hot-key relief; the number is stale at render anyway |
| Post-publish-after-moderation | Publish-then-remove | Safety + legal; publish gate costs latency — accepted |

## End-to-end flow diagram

```
════ POST A PHOTO ════

  Client (local crop/filter) ──upload──▶ object store (raw)
    ──▶ async pipeline: renditions (thumb/grid/full/DPRs)
         + moderation gate (ML → human escalation)
    ──metadata POST──▶ Post service → user-graph-aware store
         → Kafka: fan-out (hybrid — twitter.md) + ranking features
                   + notifications to mentioned/tagged users
    Publish only when pipeline green (v1 renditions ready)

════ OPEN FEED (230K QPS) ════

  Home feed: candidate pool (timeline cache, capped id list)
    + a few suggested posts interleaved → ranker orders → hydrate
    12 post cards → media refs → CDN (immutable renditions, ~90%+ hit)
    user actions (like/dwell/save) ──▶ events ──▶ ranker features

════ STORIES TRAY ════

  View: followee story trays (pull, fan-out-on-read, 24h cache)
    view counts: aggregated counters (likes machinery)
    TTL expiry: lazy + sweep (distributed-cache.md expiry)

════ REELS (bottomless) ════

  Watch session: candidate pool per user signature (minutes-cached)
    → ranker → page 1; prefetch page 2 while page 1 plays
    cursor (score, id) pagination; watch signals stream back

════ ASYNC ALWAYS ════

  Moderation queues; abuse/graph anomaly detection on event stream;
  counter batch flush; CDN push for predictable-popular accounts
```

**Framing sentences**:
1. "Instagram is three systems I've already designed: Twitter's fan-out, Netflix's media
   pipeline, and a two-stage ranker — the value is composing them, not re-deriving."
2. "Stories pull for 24 hours, feed posts push forever — the data's lifespan chooses the
   fan-out direction."
3. "Moderation capacity is a scaling number at 100M posts/day, not a policy footnote —
   the publish gate sits in the pipeline, not after it."

## Interviewer follow-ups to prep

- "Viral post at 10M likes/hour — what breaks?" (Hot counter → replicated hot key +
  batch flush — distributed-cache.md hot-key ladder; feed fan-out for that account
  shifts to on-read merge if celebrity-tier)
- "Ranking model refresh — stale suggestions?" (Features are minutes-fresh; per-signature
  caches TTL out; cold-start via popularity + content similarity — netflix-youtube.md
  cold-start answer, reused)
- "Upload from a bad network, 50MB video?" (Resumable multipart; client-paced token
  bucket; process-on-completion — dropbox-drive.md upload path, reused)
- "Celebrity posts and your feed cache cap?" (On-read merge covers the celebrity tier;
  the cap bounds memory per user — twitter.md's math)
- "Why not one monolithic 'posts' table?" (Access patterns differ: feed ids (KV-ish),
  profile grid (by user+time), comments (by post), explore (vector) — one store can't
  serve all four hot paths; denormalize into per-pattern stores)
