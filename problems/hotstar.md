# Design JioHotstar (Live Streaming at 65M Concurrent)

The canonical JioHotstar question. The single most famous scaling story in Indian engineering.

## Numbers to have on tap (verified, cite them)

- 65.2M concurrent — 2026 T20 WC semi-final (world record); 59M — 2023 ODI final
- ~500K new concurrent viewers / minute when a wicket falls
- ~5+ Tbps peak egress (5.7 Tbps measured at just 10M concurrent in 2019)
- ~90% CDN cache hit ratio → origin sees ~10% of edge requests
- ~90s server warm-up, ~75s container health — spike resolves in ~60s → reactive autoscaling CANNOT work
- 800+ microservices on EKS, ~8000 vCPU / 16 TB RAM (control plane only)

## Phase 1: Requirements (agree before drawing)

Functional: live streaming + VOD, adaptive bitrate, sub-3s startup, entitlement/geo check, live scorecard/concurrency counter.
Non-functional: zero full outage at 65M, absorb 500K/min surge, playback path sacred (recommendations/social are not), multi-CDN, cost-efficient for a 3-hour peak 10–50x baseline.

## Phase 2: The one architectural insight that separates candidates

**Separate the data plane from the control plane.** Video bytes NEVER touch your servers — they flow CDN → client. The origin handles a burst of *session starts*; the edge handles the continuous river of *segment fetches*. Candidates who route video through app servers fail this round.

## Phase 3: Skeleton

```
Camera → Ingest/Transcoder (ABR ladder: 4K/1080p/720p/480p/360p/low)
  → segments (2–6s) + manifest → Origin (+ Origin Shield)
  → Multi-CDN (Akamai, CloudFront, Cloudflare) → Player

Client → API Gateway (Envoy) → Auth/Entitlement → signed manifest URL → client talks ONLY to CDN after
```

Player flow: fetch manifest → measure throughput per segment → pick rung (adaptation lives ON DEVICE, encode happens ONCE — you cannot do 65M encodes).

## Phase 4: Deep dives (where the round is won)

1. **Why a wicket breaks reactive autoscaling** — 90s boot vs 60s spike. Answer: predictive pre-warming, ladder provisioning per projected million-concurrent, ~2M standing buffer, custom autoscaler keyed on concurrency (leads) not CPU (lags). **Connect: "At PhonePe I built the multi-CDN failover layer — I'd love to tell you how we scoped retries to connection-level failures only."**

2. **Origin shield** — every new segment is a cache miss at EVERY edge simultaneously. Shield collapses N edge misses into 1 origin pull. This turns 65M viewers into single-digit origin reads per segment. Volunteer this unprompted.

3. **Panic mode** — server signals overload, clients exponential backoff WITH jitter (avoid synchronized retries). Shed tiers: recommendations → rich homepage → social. The play button never breaks. Frame as DESIGNED degradation, not failure.

4. **Multi-CDN** — no single CDN carries tens of Tbps; no single vendor is a SPOF for the final. In-house optimizer routes on health + cost + regional perf; failover mid-match. **This is literally your PhonePe project — tell it.** Trade-off to name: cache consistency + signed-URL auth complexity across vendors.

5. **Cacheable vs non-cacheable API split** — scorecard/match summary are identical for everyone → push to CDN domain; per-user APIs (entitlement, personalization) through full gateway. Edge-offload applied to JSON.

6. **Concurrency counting** — approximate, streaming aggregation, never exact. 65M heartbeats → roll up per time bucket. Feeds autoscaler + the on-screen counter.

## Data model highlights

- `entitlement`: heavily Redis-cached, checked every playback start, `allowed_max_streams` enforces device limits
- `playback_session`: fast store + rollups, never JOIN against 65M live rows transactionally
- `concurrency_rollup`: pre-aggregated, append-only, approximate by design

## Trade-offs to surface unprompted

| Decision | Alternative | Why |
|---|---|---|
| Pre-warm + ladder scaling | Pure reactive | 90s boot vs 60s spike; events are scheduled, cost is justified |
| Multi-CDN | Single best CDN | Redundancy + aggregate Tbps capacity > operational simplicity |
| Approximate concurrency | Exact counts | Fresh-and-directional beats precise-and-late for scaling decisions |
| Standard HLS (15–30s latency) | LL-HLS (seconds) | Segment cacheability vs glass-to-glass latency — pick per event |
| Fixed ABR ladder | Per-user encoding | Constant encode cost regardless of audience size |

## The full design narrative (the version to say out loud)

- **Numbers**: 65.2M concurrent (2026 T20 semi), 59M (2023 ODI final), 500K new concurrent/min at a wicket, 5+ Tbps egress, ~90% CDN hit ratio, ~90s boot vs ~60s spikes.
- **The one insight that separates candidates**: separate the data plane from the control plane. Video bytes NEVER touch your servers — CDN → client. Origin handles *session starts*; edge handles the segment river. Candidates who route video through app servers fail the round.
- **Encode once, adapt on device**: ABR ladder (4K/1080p/720p/480p/360p) encoded ONCE; 65M players pick their rung locally by measuring per-segment throughput. You cannot do 65M encodes; you do 6 and let clients self-select.
- **Estimation on the board**: 65M × ~5 Mbps ≈ 325 Tbps raw; ~90% at CDN → ~1 Tbps origin+shield on misses. Storage is trivial (hundreds of GB/match) — bandwidth and cache are everything.

### Deep dives (one-liners)

1. **Wicket vs autoscaling**: reactive sees CPU (lagging), boots pods in 90s; spike resolves in 60s. Fix: predictive pre-warming (events are scheduled), ladder-provision per projected million-concurrent, ~2M standing buffer, autoscaler keyed on **concurrency (leading)** not CPU (lagging).
2. **Origin shield**: every new segment misses at EVERY edge simultaneously; shield collapses N edge misses into 1 origin pull — 65M viewers become single-digit origin reads per segment. Volunteer unprompted.
3. **Panic mode**: clients exp backoff + JITTER (no synchronized retry wave); shed tiers: recommendations → rich home → social. Play button never breaks. Designed degradation, not failure.
4. **Multi-CDN**: no vendor carries 5+ Tbps or is a SPOF for a final; in-house optimizer on health+cost+regional perf; failover mid-match. **Your PhonePe project — tell it as "I built this" (real-time detection, connection-scoped retries, <20s).**
5. **Cacheable vs personal API split**: scorecard/summary identical for all → CDN-cache JSON; entitlement/profile via full gateway.
6. **Concurrency counting**: heartbeats every ~30s → time-bucketed rollups → approximate counter + autoscaler feed. Approximate-and-fresh beats exact-and-late.

### The framing sentences (open with these)

1. "Video never touches my servers — encode once, serve from CDN, adapt on device."
2. "Traffic is scheduled, so scaling is predictive, not reactive — a 90s boot can't fight a 60s spike."
3. "Degradation is designed: panic mode, jittered backoff, tier shedding — everything breaks except the play button."

## End-to-end flow diagram (the whole match)

```
══════════ PHASE 0: SETUP (hours before match) ══════════

  Ladder-provisioned fleet pre-warmed (2M-concurrent buffer)
  Custom autoscaler keyed on CONCURRENCY (leading), not CPU (lagging)
  CDN edges pre-warmed: player, homepage, static assets
  Prediction: 65M expected → fleet tier sized per projected million

══════════ PHASE 1: INGEST + TRANSCODE (live, continuous) ══════════

  Stadium camera feed
        │
        ▼
  Ingest service ──▶ Transcoder farm
        produces ABR ladder ONCE: 4K/1080p/720p/480p/360p/low
        chops each rendition into 2–6s SEGMENTS + a manifest
        │
        ▼
  Origin object store (+ Origin Shield cache in front)
  every few seconds: a handful of new segment files per rendition
  (a steady trickle — the ONLY thing origin ever "serves")

══════════ PHASE 2: MATCH START — 65M VIEWERS ARRIVE ══════════

  65M players ──▶ API Gateway (Envoy)
        │            (auth, entitlement: Redis-cached, device limits)
        ◀── signed CDN URLs (manifest + segments, short-lived)
        │
        ├── from here on, client talks ONLY to CDN for video
        ▼
  CDN edge PoP (nearest to viewer)
        cache MISS on new segments →
             199 of 200 edge PoPs hit ORIGIN SHIELD
             shield pulls from origin ONCE per segment
             (65M viewers ⇒ single-digit origin reads per segment)

  Player: fetch manifest → download first segments
        → measures throughput → picks bitrate rung
        → re-adapts EVERY segment (down-shift fast, up-shift slow)

══════════ PHASE 3: THE WICKET (500K new viewers/min) ══════════

  500K new players ──▶ gateway + entitlement burst (pre-warmed fleet absorbs)
                       CDN absorbs their segment fetches
        │
        ▼
  Autoscaler sees concurrency lead ──▶ scales UP proactively
  (reactive CPU-based would boot in 90s for a 60s spike — dead)

══════════ PHASE 4: STEADY STATE (mid-match) ══════════

  Video:      player ◀── CDN ◀── shield ◀── (origin rarely)
  Scorecard:  cacheable JSON at CDN (identical for all) — edge hit
  Personal:   entitlement/profile via gateway only
  Heartbeats: 65M players ping every ~30s
        → time-bucketed rollups (approximate)
        → on-screen "65,214,930 watching" + autoscaler feed

══════════ PHASE 5: FAILURE MODES (designed degradation) ══════════

  Vendor CDN degrades mid-final:
    in-house optimizer detects (health telemetry)
    ──▶ re-routes clients to healthy CDN
    ──▶ retries scoped to connection-level failures ONLY
    ──▶ <20s recovery   [PhonePe multi-CDN story — tell it]

  Origin/control-plane overload (panic mode):
    server signals overload ──▶ clients: exp backoff + JITTER
    (jitter = no synchronized retry wave)
    shed tiers in order: recommendations → rich home → social
    ▶ THE PLAY BUTTON NEVER BREAKS

══════════ PHASE 6: POST-MATCH ══════════

  Concurrency collapses → fleet de-provisions (ladder down)
  Segments become VOD (same pipeline, VOD manifests)
  Replay/archival: segments to cold storage
```

## Interviewer follow-ups to prep

- "How do you count 65M concurrent without melting a DB?" (heartbeat stream → windowed rollup)
- "One CDN degrades mid-final — walk me through exactly what happens." (your PhonePe story: real-time failure detection, scoped retry, <20s)
- "How do you load test for this?" (Project Hulk — simulated user journeys, ML-modeled spike shapes)
- "Why not WebRTC?" (per-connection cost, CDN incompatibility; HLS scales better; WebRTC only for tiny interactive streams)

---

# Plain-language appendix (Q&A drill-downs)

## The skeleton, in plain words

TV-broadcast station + library of video files. Camera feed → transcoder makes **multiple quality levels** (the ABR ladder) → each level chopped into **2–6s segments** (thousands of small files) + a **manifest** (table of contents listing every segment of every quality). Segments sit on your origin; CDNs copy them to hundreds of edge server rooms near viewers; viewers download from the nearest edge. One handshake with your API at play time ("subscribed? here are your signed URLs"), then **only CDN** for hours.

## Signed URLs — how the CDN lets strangers in safely

API returns URLs with a token baked in: `cdn3.../manifest.m3u8?token=abc&exp=1900`. The CDN doesn't know who you are or check subscriptions — it just verifies the signature (genuine? not expired?) and serves. No per-user decisions at CDN scale = instant service for 65M. URLs expire in 1–4h; mid-match expiry → player silently fetches a fresh one (invisible to user). "Your servers check the ticket; the CDN doesn't care who you are, just that the ticket is valid."

## Subscription ends mid-match

Nothing harsh: entitlement is checked at session start + token refresh, NOT per segment (the CDN can't stop serving mid-download anyway). When the signed URL expires and the player asks for a new one, the API sees "expired" → paywall at the next boundary. Hard cut (revocation list pushed to CDN) only for fraud. Product call: never ruin a match someone paid for.

## Joining mid-match — which manifest?

You get the **live manifest**: one file per stream, rewritten in place every 2–6s, always ending at the newest segment. No "which is latest" query — the file IS always-latest. Player starts a few segments (~15–20s) behind the live edge (starting AT the edge = buffering forever), climbs toward live. "Restart from the toss" = start downloading from segment #1 — old segments all still exist at the CDN, storage is trivial. Quality choice is still per-player: fetch low quality first (fast buffer fill → instant playback), climb once stable.

## Origin shield, simply

~200 edge locations all miss on each brand-new segment simultaneously → without a fix, 200 origin hits every 2s. Shield = one shared cache between all edges and origin: edge 1 pulls shield, shield pulls origin ONCE, edges 2–200 hit shield. 65M viewers ⇒ single-digit origin reads per segment.

## Multi-CDN — is the stream sent to all CDNs?

Yes — same segments served by 2–3 vendors simultaneously, like three delivery companies serving different cities from one warehouse. Why: no single vendor carries 5+ Tbps; no single vendor can be a SPOF for a final. An in-house router answers per user "you, in Nagpur, on Jio — Cloudflare today" based on health + cost + regional perf. Failover mid-match = the PhonePe story (real-time detection, connection-scoped retries, <20s). Trade-off: same file cached in multiple places + signed-URL auth must work across all vendors.

## Popularity tiers — how far a stream travels

```
ALL STREAMS LIVE AT ORIGIN
   HOT (the final)          → pushed to ALL 200 edges BEFORE the match
   MEDIUM (highlights)      → ~50 edges, filled naturally by demand
   COLD (2-yr-old rerun)     → origin only; fetched on demand, rarely
```
Rule: distance traveled = popularity. Hot content is predicted and pre-positioned; cold content costs nothing to leave at origin (one rare request is free). Storage is dirt cheap; bandwidth is the expensive part — the question is never "store or not", it's "how close".

## Data plane vs control plane

Control plane: tiny JSON, once per session ("subscribed? which URLs") — your servers. Data plane: the video bytes, terabits — CDN only. 65M × 5 Mbps = 325 Tbps; the biggest API fleet serves ~1 Tbps. Route video through your servers and you need a country's worth of network for one afternoon. "My servers sell tickets; the CDN holds the concert."

## Encode once, adapt on device — simply

Wrong model: per-viewer custom stream (65M live encodes — impossible). Right model: make 6 versions ONCE; each player measures its own download speed and picks a version. Player's first segments = a speed test. Down-shift fast (blur beats freeze), up-shift slowly (no flip-flopping). Adding viewer #65,000,001 costs the server zero extra work.

## Estimation, worked

65M × ~5 Mbps ≈ 325 Tbps raw (a country's internet). ~90% CDN hit → ~10% needs origin+shield, and the shield collapses duplicate misses → single-digit origin reads per segment. Storage: 3h × 6 renditions ≈ hundreds of GB = a few dollars. Conclusion to say: "storage is irrelevant; bandwidth and cache hit ratio are the entire problem."

## The deep dives, simply

- **Wicket vs autoscaling**: CPU-based reactive scaling takes 90s to boot servers; the spike is over in 60s — you finish turning on the AC after the party ends. Fix: cricket is scheduled → pre-warm hours before; autoscaler keyed on viewer count (leading indicator) not CPU (lagging).
- **Panic mode**: pre-decide the kill order — recommendations → rich homepage → social. Play button never on the list. Clients back off exponentially + jitter (without jitter, 65M devices retry in synchronized waves = self-DDoS).
- **Cacheable vs personal**: scorecard identical for all → short-TTL CDN cache (3–5s: one origin refresh, millions served the cached copy; 5s-stale scorecard = TV). Per-user entitlement → gateway.
- **Concurrency counting**: heartbeats every ~30s → HyperLogLog per time window (`PFADD`/`PFCOUNT`): millions of distinct users in ~12 KB at ~0.8% error — nobody can eyeball 65,214,930 vs 65,190,000. Same number feeds the autoscaler (leading indicator). I implemented HLL in GoRedis.

## Why not WebRTC / websockets for the video

HLS = plain HTTPS file downloads; a viewer costs a cache hit — zero server work. WebRTC (video-call tech) = a managed live connection per viewer: server CPU/memory per viewer, CDNs can't serve it (it's not files), and its benefit (sub-second latency) is worthless for cricket where 20s behind the stadium is fine. Websockets are for two-way messaging (chat, scorecard push, live seat maps) — never the video itself.

## Access token vs refresh token (asked often)

Login (rare, password checked) → **access token** (15-min passport, sent on EVERY request, verified by signature — no DB lookup) + **refresh token** (weeks-long renewal receipt, sent rarely, guarded). Access expiry → silent refresh, user notices nothing. Refresh expiry → login page. Point of the split: the frequently-exposed token is short-lived (small theft window); the long-lived one barely travels. The pasted JWT: `header.payload.signature` — payload readable by anyone, unforgeable by signature; `exp` inside the token is how staleness is known without asking anyone.
