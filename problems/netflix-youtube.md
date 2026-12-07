# Design Netflix / YouTube (Video Streaming at Scale)

Same skeleton as Hotstar but READ-heavy steady-state instead of scheduled spikes. The core insight
transfers: **video bytes never touch your servers — CDN + adaptive bitrate, encode once, adapt on device.**
The differences interviewers probe: the recommendation engine, the catalog, and YouTube's
upload-vs-Netflix's licensed-content asymmetry.

## Phase 1: Requirements (scope deliberately)

- **Netflix profile** (licensed + original content): playback, browse/catalog, recommendations, downloads, profiles, multi-language subtitles/dubs. Content drops at known times (a release) — mini-Hotstar spikes.
- **YouTube profile** (UGC): all of the above + **upload → transcode pipeline** (the hard direction Netflix doesn't have), search-first discovery, live streams, monetization/ads. 500+ hours uploaded PER MINUTE.
- Non-functional: sub-3s startup, minimal rebuffering (each rebuffer = churn — Netflix publishes this: 1% rebuffer → minutes of watch-time lost), p99 catalog browse < 500ms, playback availability sacred.

## Phase 2: Estimation (do it live)

- YouTube-scale: 2.5B+ users, ~1B hours watched/day. 500 hrs uploaded/min → ~720K hrs/day of new content → at ~5 renditions ≈ 3.6M hours/day of transcode output.
- Playback egress: 1B hrs/day × ~1 GB/hr average ≈ **petabytes/day** — all CDN. Your origin serves manifests + the transcode pipeline, not viewers.
- Catalog: YouTube ~10K hrs added every minute of *watchable* content; Netflix: ~10K titles but 100Ks of encoded assets (title × rendition × language × dub).
- Storage: PB-scale object store (S3/GCS) — cheap, sequential, immutable files. The perfect object-store workload.

## Phase 3: The three pipelines (the architecture IS three pipelines)

```
PIPELINE 1 — CONTENT IN (write path, async, hours)
  YouTube upload (resumable, multipart) → object store raw
    → transcode DAG (ABR ladder: 2160p→144p, per-codec: H.264/VP9/AV1)
    → thumbnails (multiple auto-generated frames + upload custom)
    → audio tracks, subtitles, dubbed language tracks
    → content moderation (before publish, not after)
    → catalog service: metadata, searchable index, eligibility by region
  Netflix version: studio master → same transcode farm, weeks ahead of release

PIPELINE 2 — PLAYBACK (read path, the sacred one)
  Player → API: manifest request (entitlement/ads check)
    → signed manifest URL → CDN only from here
  Player: manifest → measure first segments → pick rung → adapt
  Identical to Hotstar's data plane — reuse the whole story

PIPELINE 3 — RECOMMENDATIONS (the differentiator)
  Two stages: CANDIDATE GENERATION (millions → hundreds:
    collaborative filtering + embeddings, per-user, refreshed async)
    then RANKING (hundreds → dozens: heavier model, fresh features:
    "user is 70% through episode 3 at 11pm on a phone")
  Events (plays, pauses, skips, rewinds, abandons, dwell) → Kafka
    → stream/batch features → models retrain offline, served from
    feature store; rankings personalized per row ("Because you watched")
```

## Phase 4: Deep dives

**1. The Netflix recommendation trick — row generation.** Homepage isn't a list, it's ~40 rows each with a reason to exist. Row templates (trending, continue-watching, because-you-watched, new) generate candidates in parallel; rankers score per row. The page itself is assembled per-user but cacheable for minutes. Mention: Netflix's famous 80% of watch-time from recommendations — personalization IS the product.

**2. Continue-watching / playback position sync.** Cross-device resume: player heartbeats position every N seconds → keyed store (user+title). Last-write-wins is fine — it's advisory UX, not money. The distinction to state: **this is data you can lose harmlessly; entitlement is not** — different durability budgets per data class, that's a senior signal.

**3. CDN strategy — Netflix's Open Connect (own CDN), YouTube on Google edge.** Netflix built its own CDN: embedded OCAs (cache appliances) inside ISPs — video is so bandwidth-doministic and cacheable that owning the box inside the ISP is cheaper than paying a CDN. Content pushed to OCAs by popularity prediction BEFORE release (a new season pre-populated at the edge — the scheduled-spike trick again). YouTube rides Google's edge for free. Interview version: "cache where the bytes are cheapest; for licensed-content catalogs, popularity is predictable, so pre-positioning works."

**4. AV1/codec ladder economics.** Storage is cheap, bandwidth is expensive: encode MORE renditions (per-title encoding — a cartoon needs 1 Mbps where sports needs 8). Netflix's per-title/per-shot encoding: analyze complexity, build a custom ladder per title — cuts bandwidth 20–50% with same perceived quality. Volunteer this — it's a cost-insight interviewers love.

**5. YouTube's upload pipeline at 500 hrs/min.** Resumable uploads; raw stored before processing; transcode is a massive async DAG (chunked parallelism per video); moderation (copyright ContentID fingerprinting — audio/video fingerprints matched against a reference DB; ML pre-screen + human escalations); publish only after transcode + moderation pass. The write path must never block the viewer-facing read path — separate pipelines entirely.

**6. Search + catalog.** Catalog metadata in a relational DB (small); search on an inverted index (Elasticsearch-class) sharded; popularity-boosted ranking; entity graph (actors, channels, related). YouTube: title/description/tags mostly low-quality (UGC) → rank by engagement signals heavily.

**7. Live (YouTube Live) — the Hotstar subproblem.** Live reuses the Hotstar design: ingest → HLS segments → CDN. Mention it in one sentence, redirect: "live at scale is a separate design — I can go deep if you want" (the interviewer picks; you already have hotstar.md loaded).

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| HLS/DASH + CDN (chunked segments) | Progressive download / WebRTC | Segment cacheability at edge; per-segment adaptation |
| Two-stage candidates→rank recommendations | Single model | Two cheap-to-expensive stages; can't run a heavy model over millions |
| Own CDN (Netflix OCA) vs pay CDN | — | Break-even at PB/day scale; only for predictable, cacheable catalogs |
| Per-title encoding | Fixed ladder | 20–50% bandwidth saving; compute spent once per title |
| Position sync last-write-wins | Transactional | Advisory UX data — cheap durability is CORRECT here |

## End-to-end flow diagram (YouTube upload → watch)

```
══════════ UPLOAD (creator → platform) ══════════

  Creator ──▶ resumable multipart upload ──▶ object store (raw)
        │
        ▼ (async)
  Transcode DAG: ABR ladder (2160p→144p) × codecs (H.264/VP9/AV1)
        parallel chunked processing, hours of queue tolerance
  Thumbnails (auto frames + custom) │ audio │ subs │ dubs
        │
        ▼
  Moderation: ContentID fingerprints vs reference DB
              + ML pre-screen → human escalation gray zone
        │
        ▼ (all green)
  Catalog service: metadata indexed (search), eligibility per region
  Object store: renditions live next to raw

══════════ VIEWER ARRIVES (homepage) ══════════

  User ──▶ Home API
    rows: trending (cacheable globally) + continue-watching (per-user)
          + "because you watched" (candidates→ranker, cached minutes)
    events (dwell, hover, skip) ──▶ Kafka ──▶ features ──▶ retrain

══════════ PLAYBACK (the sacred path) ══════════

  Player ──▶ manifest API (entitlement check, ads decision)
        ◀── signed CDN URLs
        │
        ▼ (client talks ONLY to CDN from here)
  CDN edge: manifest + segments (~90%+ hit)
  Player: probe throughput → pick rung → adapt per segment
  Position heartbeats ──▶ keyed store (last-write-wins, advisory)

══════════ STEADY STATE ══════════

  Playback: player ◀── CDN (bytes never touch origin app servers)
  Catalog: relational (metadata) + inverted index (search)
  Events: plays/skips/rewinds ──▶ Kafka ──▶ feature store ──▶ models
  Pre-positioning: predicted-popular content pushed toward the edge
```

**Framing sentences**:
1. "Three pipelines: content-in (async, hours), playback (sacred, CDN-only), recommendations (the differentiator) — they never block each other."
2. "Same data plane as live streaming — encode once, cache at the edge, adapt on device. Live just adds a scheduled spike."
3. "Per-data-class durability: entitlement is money-grade, playback position is advisory — sizing durability per consequence is the engineering."

## Interviewer follow-ups to prep

- "500 hrs/min of uploads — where does it hurt?" (transcode DAG throughput + moderation queue; the read path never feels it)
- "New season drops, everyone hits play at midnight — is that YouTube's problem?" (mini-Hotstar: predictable → pre-populate the edge; same trick, smaller scale)
- "Recommendations cold-start?" (popularity + content-based similarity → collaborative once behavior exists)
- "How do ads slot into playback?" (ad markers in manifest; ad decision per-user at manifest request; ads served from same CDN machinery — insertion without re-encoding via SSAI-style stitching)
- "Why does Netflix own its CDN?" (PB/day + predictable popularity → pre-positioning inside ISPs beats per-byte CDN pricing; YouTube gets Google's edge for free — both are 'cache at the cheapest point')

---

# Plain-language appendix (Q&A drill-downs)

## Open Connect — why the ISP lets Netflix put a box in its building

Internet = apartment buildings connected by toll roads. When you watch Netflix on Airtel, Airtel pays for the long-distance capacity carrying those bytes (Netflix can be 30%+ of night traffic). Netflix's offer: "keep this server box, filled with content, in YOUR building — free." Result: Netflix bytes for Airtel customers come from down the hall — no toll road used. Airtel saves transit money and gets happier customers; Netflix pays ONCE for a box instead of per-byte CDN fees forever. Everyone wins except paid CDNs. **At petabytes/day, owning your distribution beats renting it.**

## Routing to Netflix's CDN: plain DNS

Your device asks "where is netflix.com?" → Netflix's DNS answer, knowing where you are: "you're on Airtel Mumbai — the nearest Open Connect box is inside Airtel's building, here's its address." Same nearest-healthy-cache idea as multi-CDN; Netflix just owns every layer.

## Encode cost = per title, not per viewer

Like printing books: making the book costs once; the 2nd through 300-millionth reader cost nothing extra. Transcode cost scales with CATALOG size; delivery cost scales with VIEWERS. A 3-hour and a 3M-hour catalog cost the same per viewer to deliver. This is why encoding can never be the bottleneck — and why WebRTC-style per-viewer processing doesn't scale while HLS does.

## Per-title encoding — plain words

All video does not compress equally: cartoon = flat colors → 1 Mbps looks perfect; cricket = confetti crowd + fast motion → needs 6–8 Mbps. Old way: one fixed ladder for every title → cartoons overpay, cricket gets mud. Netflix way: analyze each title, build a custom ladder per title (cartoon: 0.4/0.8/1.2/1.6 Mbps; cricket: 2/4/6/8). The player STILL picks rungs by measuring downloads — per-title encoding doesn't replace ABR, it changes WHAT the choices are. Same picture quality, 20–50% fewer bits — and bits are the expensive part. Shows you think in cost, not just scale.

## Position sync — storage + the conflict

Hot path: KV store (Redis/DynamoDB class) — one tiny row `user_id+title → {position, ts}`, written every few seconds. Postgres works but is overkill for high-frequency disposable state.

Mobile at 5:00, PC at 10:00 → most products resume from the FURTHEST position (10:00), or offer a choice. Last-write-wins is fine because the data is ADVISORY: worst case you rewind a few minutes and drag the seek bar. Contrast entitlement (wrong = free video for non-payers = money). **Same architecture, different consequence classes → different durability budgets.** "I don't ask 'where do I store this' — I ask 'what happens if this data is wrong', and size the storage to the consequence."

## Hover/scrub preview thumbnails (sprite sheets)

Made ONCE during transcode: every ~5–10s of video → one tiny frame → hundreds of frames stitched into ONE image file (sprite sheet), e.g. 6 columns × N rows, plus the two constants (frame interval, grid width). When you scrub: player does pure math — `minute 42 → frame #252 → row = 252÷6, col = 252%6` — crops that cell from the already-downloaded image. NO server calls while scrubbing (65M people scrubbing = zero origin traffic), no index DB — the "index" is arithmetic. Same precompute-once principle as encoding.

## The recommendation loop

watch/skip/rewind/dwell → events → Kafka → feature store → better candidates → better homepage → more watching. It's a flywheel, not a lookup. Skip-after-20s is a strong negative signal. Homepage = ~40 rows, each row a different candidate source; two-stage pipeline (cheap candidates millions→500, then expensive ranking 500→40 with fresh context: "11pm, phone, mid-episode-3").
