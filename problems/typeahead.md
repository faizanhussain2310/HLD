# Design Typeahead / Search Autocomplete (Google Suggest)

Small surface, sneaky depth: the top-10 hardest constraints are all in one sentence —
**sub-50ms responses, typed one keystroke at a time, over a corpus that changes constantly.**
At 1-2 YOE this question is really testing data-structure fluency (tries) plus honest thinking
about "do I even need the fancy thing." It pairs naturally with rate-limiter thinking (per-user
query storms) and your analytics/CDN instincts (precompute what you can, cache the rest).

## Phase 1: Requirements (scope deliberately)

- Functional: given a query prefix, return top-10 completions, ranked. v2: personalization,
  spell-correction ("did you mean"), trending boost. Scope v1 + trending — it's the fun part.
- **The non-functional that IS the problem**: p99 < 50-100ms *including network* — humans
  type ~200ms between keystrokes; suggestions must land within that gap or they're noise.
- Corpus: is it global (Google-scale web) or per-domain (Zomato dishes, PhonePe merchants)?
  Pick per-domain and say so — 100M-ish distinct queries, not the entire web.
- Read:write ~ 100:1; queries are highly skewed (Zipf — a small head of prefixes gets most
  traffic). SAY "Zipf" — skew is what makes caching work.

## Phase 2: Estimation (fast, confident)

- 100M DAU, each searches ~10 queries/day, each query = ~6 keystrokes → ~6B prefix requests/day
  ≈ **70K QPS average, 200K+ peak**. Say it: the keystroke-per-character multiplier is the
  number everyone forgets.
- Corpus: 100M distinct completed queries with frequency counts. Trie memory: the naive
  character-trie over 100M strings = tens of GB. This motivates the top-k trick below.

## Phase 3: The skeleton

```
Client (debounced, 100ms) ──GET /suggest?q=phy──▶ CDN/edge (static popular prefixes)
    │                                              miss ↓
    ▼
  LB ──▶ Suggest service (stateless)
    ├─ cache: prefix → top-10 (Redis, ~95%+ hits, TTL short)
    ├─ miss → trie lookup (in-memory on the suggest nodes)
    │          each node stores: top-10 completions precomputed at/below it
    └─ return ≤10 ranked suggestions

Offline/async (the parts interviewers let you hand-wave — don't):
  query logs → count/aggregation → score (freq × recency × personalization) → rebuild trie
  snapshot → ship to suggest nodes (copy-on-swap, no locks on read path)
```

**Key move: don't walk the trie at query time.** Store the top-10 precomputed completions
*at each node*; a lookup is then a trie walk of ≤ prefix-length nodes and zero heap-walking
of children. One read, no computation. Same precompute-once principle as sprite-sheet
thumbnails in netflix-youtube.md.

## Phase 4: Deep dives

**1. The data structure question — trie vs the honest alternative.**
- **Trie with top-k at nodes**: the canonical answer; walk prefix → read cached top-10. O(prefix
  length). Memory is the cost.
- **Redis sorted sets**: one ZSET per popular prefix, score = query frequency. Simple,
  battle-tested, ZREVRANGE gives top-k. But 6-7 prefixes per query × corpus size = lots of
  sets; only popular prefixes get sets (the Zipf argument covers you — cache the head, fall
  back to trie for the tail).
- **Honest option (say it, it's senior):** do you need a trie at all? A Redis GET of a string
  key `suggest:{prefix}` holds the top-10 for every prefix seen >N times; only rare prefixes
  miss. At Google scale you build the trie; at Zomato scale a prefix→JSON KV with Zipf head
  caching is enough and 10x simpler. **Choose based on corpus size, and say the threshold.**
- Shrinking the trie: store top-k only (skip the whole subtree — you never return anything
  below the top 10 anyway); n-gram/edge n-gram buckets; compact string dictionaries instead of
  char-by-char nodes. Mention succinct structures (succinct trie) by name, don't derive.

**2. Ranking — frequency is the floor, freshness is the game.** Score = f(historical query
frequency, recency/trending boost, user context, entity quality). "phy" → "physics" in December
(worldwide) but "physiology" in a medical app. State the shape: offline-computed base score +
small online adjustments. Trending: a fast-layer (last-1h counts from the query stream — your
Kafka aggregation instinct) blended over the daily-computed base. This is exactly candidates-
then-rerank from netflix-youtube.md, smaller.

**3. Caching layers — where the QPS actually dies.**
- Client-side: cache the last response per prefix (back arrow), 100ms debounce, cancel
  in-flight request on new keystroke. These three client behaviors cut server QPS 2-3x —
  volunteer them, it's practical competence.
- Edge/CDN: popular prefixes (the Zipf head) as short-TTL static responses — global cache hit
  rate for one-letter/short prefixes.
- Redis prefix cache: the workhorse. TTL 10-60s for fresh-ish trending, longer for stable head.
- Stale-while-revalidate everywhere: serve stale, refresh async — a suggestion being 30s old
  is invisible. Same SWR pattern as your CDN failover work.

**4. Write side / freshness pipeline.** Query logs → Kafka → streaming counts (1h window) +
batch counts (daily) → recompute affected prefixes' top-10 → push updates (don't rebuild the
world). Full trie rebuild is daily snapshot; hot updates go to the Redis layer only. Key
principle to state: **freshness lives in the cache layer, cheapness lives in the snapshot.**

**5. Failure & degradation.** Suggest service down → search still works (suggestions are an
accelerant, not a dependency). Fail-open: return nothing, or last-known-good from the client
cache. This "is it critical path?" question is the one 1-2 YOE candidates miss — ask it
yourself.

**6. Personalization (v2 probe).** Blend: global top-10 + user's own recent queries/queries by
similar users. Served from a per-user small store; done client-side merge at the edge of the
response. One line: "the personal layer is a merge, not a separate index."

**7. Security/abuse.** Prefix spam (SEO poisoning — people typing queries to plant
suggestions), offensive completions (blocklist + human review queue), and the privacy question
(autocomplete remembers searches — retention policies). Mentioning moderation unprompted is
the 1-2 YOE differentiator.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Trie + top-k at nodes | Redis prefix keys only | Corpus-size dependent; trie wins at web scale, KV wins at product scale — state your threshold |
| Precomputed top-10 per node | Runtime heap over subtree | 50ms budget: precompute wins; costs rebuild complexity |
| 100ms debounce + cancel-in-flight | Fire per keystroke | 2-3x QPS reduction, zero UX cost |
| Daily snapshot + 1h streaming layer | Real-time trie updates | Freshness where users see it (cache), cheapness where they don't (snapshot) |
| Global only | Personalized | Merge layer, no separate index — keep v1 global + own-history |

## End-to-end flow diagram

```
════ ONLINE (per keystroke, 200K QPS peak) ════

  Client (debounce 100ms, cancel stale requests)
    ──GET /suggest?q=phy──▶ CDN edge (Zipf-head prefixes, static, 60s TTL)
        │ miss
        ▼
     LB ──▶ Suggest service (stateless, trie snapshot in memory)
        ├─ Redis: suggest:phy → top-10 (95%+ hit, TTL 30s)
        ├─ miss → trie walk to node "phy" → read node's top-10 (precomputed)
        └─ ◀─ ranked suggestions (base score + trending blend)

════ OFFLINE (continuous, never on the query path) ════

  Query logs ──▶ Kafka ──▶ ┬─ streaming counts (1h window) → trending overlay
                          └─ batch counts (daily) → rebuild trie snapshot
  Scoring: freq × recency × quality (+ personalization merge at read)
  Ship snapshot to suggest nodes (copy-on-swap; hot updates hit Redis only)

════ DEGRADATION ════

  Suggest down → search unaffected (accelerant, not dependency)
  Serve stale from client cache; fail-open
```

**Framing sentences**:
1. "The 200ms typing gap is the entire latency budget — everything (precompute, cache, edge)
   exists to fit inside it."
2. "Zipf saves us: a tiny head of prefixes carries most requests, so the cache hit rate is
   structurally high — I design for the head, fall back for the tail."
3. "I'd choose trie vs plain prefix-KV by corpus size — at web scale the trie, at product
   scale the KV; picking either without stating the threshold is the real mistake."

## Interviewer follow-ups to prep

- "Memory blows up — what do you cut?" (top-k-only nodes; drop the long tail entirely —
  prefixes never seen in logs get no precomputed suggestions, just search results)
- "Typo in prefix — 'physisc'?" (Fuzzy match layer: edit-distance candidates for the prefix
  against a much smaller correction dictionary — a separate, smaller service, not the trie)
- "Why not Elasticsearch for everything?" (ES answers prefix queries fine at 10K QPS with a
  small corpus; at 200K QPS p99 < 50ms, an in-memory precomputed structure wins — know when
  the boring tool is enough)
- "How does trending work for breaking news?" (1h streaming window overlay — a fast thin layer
  over a stable base; old trending terms decay out)
- "Zero-result prefixes?" (Return nothing, but log it — zero-result prefixes are gold for the
  content team; mention that, it's a product signal)
