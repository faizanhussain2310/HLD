# Design Twitter (Timeline, Feed, and the Fan-Out Problem)

The canonical fan-out question. Twitter is really three problems: **write path (tweet), read
path (timeline), and the fan-out-on-write vs fan-out-on-read decision that connects them.**
At 1-2 YOE, the round hinges on whether you can reason about celebrity asymmetry (Hotstar's
wicket in social form) and recency models. Heavy overlap with the README's deep-dive list:
this file IS the fan-out pattern applied.

## Phase 1: Requirements (scope deliberately)

- Functional v1: post tweet, follow/unfollow, home timeline (reverse-chronological),
  tweet detail. v2: likes/RTs, replies, algorithmic timeline, search. Scope v1 + likes —
  keep recency-based timeline for v1; algorithmic ranking is a v2 discussion (see deep dive).
- **The numbers that shape everything**: read:write ratio of timelines vs tweets (huge —
  posting is rare, scrolling is constant), follower distribution (power law — most users have
  ~100 followers, celebrities have 100M+).
- Non-functional: timeline p99 < 200-300ms, post visible to own timeline immediately,
  feed is **eventually consistent for other users' timelines** (seconds of delay is fine —
  the user-visible consequence to state out loud). Availability over consistency — Twitter
  famously shows stale/partial timelines during incidents rather than erroring.

## Phase 2: Estimation (the follower math is the point)

- 300M DAU, each opens timeline 10x/day, 5 pages per open → 15B timeline reads/day ≈ 175K QPS.
- 200M tweets/day ≈ 2.3K tweets/s write. Tweets are tiny (~140 chars + metadata ≈ 1KB).
  Storage: 200M/day × 1KB ≈ 200GB/day ≈ 70TB/year — fine.
- **Follower asymmetry**: average user 100 followers → their tweet fans out 100x. A
  celebrity with 100M followers fans out 100M×. One Katy Perry tweet = 100M timeline inserts
  — the hot-key problem in social form. This number is the interview.

## Phase 3: The skeleton

```
Write path:  User ──POST /tweet──▶ Tweet service
               → tweet store (tweets sharded by tweet_id) + media → object store
               → event → Kafka → Fan-out workers

Fan-out (the decision):
  normal user (followers < ~10K): fan-out-on-WRITE
    for each follower: prepend tweet_id to their home timeline cache (Redis list)
  celebrity (followers > ~10K): fan-out-on-READ
    follower timeline = merge(followed-celebrities' recent tweets, cached timeline)

Read path:  User ──GET /timeline──▶ Timeline service
               → Redis list of tweet_ids (top ~800, pages) → hydrate tweets (cache → store)
               → return page in <300ms
```

## Phase 4: Deep dives

**1. Fan-out-on-write vs fan-out-on-read — THE decision.**
- **On-write (push)**: posting = insert tweet_id into every follower's timeline cache
  (Redis LPUSH or precomputed lists). Read = O(1), perfect for 175K QPS timelines.
  Cost: write amplification — 100-follower user = 100 inserts (fine), 100M-follower
  celebrity = 100M inserts in seconds (not fine — takes minutes, wastes cache space, most
  followers never open the app).
- **On-read (pull)**: timeline = live merge of all followees' recent tweets at read time.
  No write amplification. Cost: read = query N followee tweet stores + merge sort — 175K
  QPS × N lookups = the read path dies for heavy followers (someone following 1000 accounts).
- **The hybrid (production answer)**: fan-out-on-write for normal accounts, on-read merge
  only for the celebrity tier. Threshold ~10-100K followers. Twitter actually did exactly
  this historically ( pull-based for celebrities). State the threshold and the reason:
  the marginal cost of a celebrity push is 100M cache ops for negligible read benefit.
- Edge cases to volunteer: **unfollow** (tweet stays in the precomputed timeline — filter at
  read time by checking follow-state against the hydrated set — eventual is fine);
  **inactive users** (don't fan out to users who haven't opened the app in 30 days —
  hydrate on their return via pull; big cost saver, say it).

**2. Timeline cache — data structure choice.** Redis LIST of tweet_ids per user, capped at
~800 entries (nobody scrolls further; a cap = bounded memory per user, 300M users × 800 ×
8B ≈ 200GB — say the number, it shows you size things). Hydration: 20 tweet_ids → 20 MGET
from a tweet-id cache (this is the "return snapshot not internal refs" + precompute pattern
again). Page = take 20 ids off the list, hydrate, done.

**3. Tweet store + sharding.** Tweets: key-value by tweet_id, hash-sharded (no cross-tweet
queries on the hot path). User → follow graph: follow edges are the second-biggest data set
(followers × followees). One table for follows (user → set of followees) and a reverse for
followers (needed for fan-out and for "who follows me"). Shard by user_id; celebrity
follower lists are the hot edge — this is where you mention the read-replica hot-shard story
from the README deep-dive list if asked to go further.

**4. The tweet_id and the timeline ORDER.** Snowflake-style IDs: timestamp in the high bits →
tweet_ids sort chronologically → timeline = sorted-by-id list, no timestamp ordering needed.
The classic bonus: **pagination on a moving feed** — page 2 of a timeline that got new
tweets while you read page 1. Cursor-based pagination (last-seen tweet_id, "fetch older
than X") instead of offset. Volunteer this — it's the subtle detail that separates prepared
candidates.

**5. Likes/RTs (v2 scope).** Counters: hot-key writes on viral tweets (millions of likes on
one row). Answer: Redis INCR per tweet (sharded/replicated for viral keys — your GoRedis
hot-key knowledge), async batch flush to durable store, approximate display until flushed
("1.2M likes" doesn't need exactness). Display reads from the counter cache, never the DB.
This is your token-bucket-for-DB-throttling story's cousin — batched writes, no hot-row
lock convoy.

**6. Algorithmic timeline (v2, say the shape and stop).** Same candidates→rank two-stage
shape as netflix-youtube.md: candidate generation (who you follow + a few "you might like"
sources) then ranking model on fresh features. v1 recency sort is the honest default for
the interview's scope; name the two-stage shape for v2 and offer the deep dive — the
"there are three interesting problems here, which should I go into" move.

**7. Consistency model — state it explicitly.** A tweet is visible to the poster instantly
(write-your-own-timeline synchronously — users notice THEIR post lagging), everyone else
eventually (seconds). Likes counts approximate. This per-feature consistency budget is the
senior framing: different user-visible consequences, different guarantees.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Hybrid fan-out (threshold ~10K followers) | Pure on-write / pure on-read | Celebrity push = 100M inserts for no benefit; pure pull dies at 175K QPS timelines |
| Redis list per user, cap 800 | On-read merge for all | O(1) read at scale; capped memory per user |
| Snowflake IDs (time-ordered) | UUIDs | Free chronological sort, cursor pagination |
| Async fan-out via Kafka | Synchronous fan-out on post | Poster's latency is 1 insert, not 100M |
| Approximate like counts | Exact durable counts | Hot-key relief; nobody counts to 1.2M |

## End-to-end flow diagram

```
════ POST A TWEET (normal user, 100 followers) ════

  User ──POST /tweet──▶ Tweet service
     ├─ tweet store: put(tweet_id → content)   [Snowflake id, time-ordered]
     ├─ user's OWN timeline: synchronous LPUSH (poster sees it instantly)
     └─ event → Kafka
            ▼
     Fan-out workers:
        fetch follower list (reverse edges, cached)
        for each follower (if active, if not celebrity-heavy):
            LPUSH follower_timeline tweet_id    (cap 800, LTRIM)

════ POST A TWEET (celebrity, 100M followers) ════

  Same write path — but fan-out SKIPS the celebrity's follower lists
  Celebrities' tweets enter followers' timelines at READ time (pull merge)

════ READ HOME TIMELINE (175K QPS) ════

  User ──GET /timeline?cursor=──▶ Timeline service
     ├─ Redis: LRANGE home_timeline 0..19 (tweet_ids)     [~100% cache]
     ├─ hydrate 20 tweet_ids → tweet cache (MGET) → store fallback
     ├─ merge in followed-celebrities' recent tweets (pull, small N)
     ├─ filter: unfollowed since fan-out? (follow-state check at read)
     └─ ◀─ 20 tweets, cursor = oldest id for next page

════ ASYNC, ALWAYS ════

  Likes: Redis INCR per tweet (replicated if viral) → batch flush
  Search/DMs/notifications: separate systems, separate events from Kafka
```

**Framing sentences**:
1. "Fan-out-on-write buys O(1) timelines and costs write amplification; the celebrity tier
   is where the amplification explodes, so celebrities fan out on read — the threshold is
   an economic choice, not a technical one."
2. "Consistency budget per feature: my own tweet appears instantly, others' within seconds,
   like counts approximate — each sized to its user-visible consequence."
3. "The timeline cache is a bounded per-user snapshot (800 ids), never a live query —
   scrolling should cost one Redis read."

## Interviewer follow-ups to prep

- "Follow someone new — does their history appear?" (Backfill job: merge their recent tweets
  into your cache async; on-read merge covers the gap meanwhile)
- "A fan-out worker dies mid-fan-out?" (Kafka offset replay — at-least-once delivery, dedupe
  by checking id presence; eventual is fine, say why)
- "How do DMs differ?" (They're NOT tweets — point-to-point, delivery-guaranteed (whatsapp.md
  machinery), never in the public fan-out)
- "300M users × 800 ids — cache too big?" (Eviction of inactive users, pull-on-return, the
  200GB math above — show you sized it)
- "Retweet/quote semantics?" (Tweet with reference_id — same store, rendered differently;
  no separate fan-out machinery)
