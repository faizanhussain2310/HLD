# Design Uber (Ride Hailing)

The matching problem: a marketplace of two moving populations (riders + drivers) where supply
physically moves toward demand, and every decision is latency-sensitive (a match that takes 5s
feels broken). Core entities: **location updates, matching/dispatch, trip lifecycle, pricing**.

## Phase 1: Requirements (scope deliberately)

- Functional: request ride → match to a nearby driver → track trip → pay/price. v2: pooling, different tiers (bike/auto/premium), driver-side accept/decline, ETA.
- Non-functional: **match in <1–3s** (riders abandon), location updates must never crash the system (they're the highest-volume write), ETAs within reason, money correctness (payments-upi.md machinery applies to fares), driver fairness (no driver starved by bad matching).
- Consistency: **eventual everywhere except the money path** — a 2s-stale car icon is fine; a double-charged card is not. Say this split explicitly.

## Phase 2: Estimation

- 100M riders, 3–5M drivers online peak, ~10M trips/day in a big market ≈ 115 trips/s average, ~3x peak
- **The real number: location updates.** Every online driver + every in-trip rider phone sends GPS every 3–5s → 5M drivers × 0.25 Hz ≈ **1.25M location writes/sec**. This is the load that shapes the entire architecture — not trips.
- Storage: location is ephemeral hot state (where drivers are RIGHT NOW) + cold trip history (analytics) — two different data classes again.

## Phase 3: The skeleton

```
Driver app ──▶ Location Ingest (LB → stateless consumers)
                 every 3–5s: (driver_id, lat, lng, status)
                 → Kafka (location stream) → Location Service
                 → Geo-index (Redis GEO / spatial store): "who is WHERE, now"
                 → hot cache only; trip history goes to warehouses

Rider app ──▶ "request ride" ──▶ Matching Service
                 reads geo-index: nearby online drivers (400m radius)
                 runs matching (below) ──▶ push offer to ONE driver
                 accept → trip created (Postgres) → trip state machine
                 → tracking (rider watches car move = location stream filtered)
                 → completion → Pricing/Fare (money path, idempotent)
                    → payments-upi.md machinery

Both apps ◀── WebSocket/push (driver offers, car position, trip events)
```

**Key design fact: location updates and ride requests are different planes.** 1.25M tiny writes/s of "where am I" (hot, ephemeral, eventually consistent, losable) vs 115 trips/s of "who matches whom" (must be right, must be fast). Same data-class discipline as streaming: durability per consequence.

## Phase 4: Deep dives

**1. The geo-index — how "find drivers near me" works.** Don't query "all drivers" — index drivers by location. Options:
- **Redis GEO** (geohash on sorted sets): `GEOADD drivers geo lat lng driver_id` on every ping; `GEORADIUS drivers lat lng 400 m` on request. O(log n), sub-ms, and you already know Redis deeply (GoRedis — say it). The production answer at Uber scale.
- **Geohashing** (if asked to go deeper): the world divided into string cells (`w4xkf` = a few hundred meters); "nearby" = drivers in your cell + neighbors. Simple, but cell-boundary math is annoying — GEO/S2/H3 solve it.
- **H3/S2 (Uber's actual answer)**: hexagonal grid cells of the planet; hexagons have uniform neighbor distances (squares don't). Say "Uber literally open-sourced H3 for this" — instant credibility.
- State: the geo-index is a **cache of the present**, rebuilt continuously from the location stream. If it's lost, it refills within one ping cycle (~5s). No DB is involved in "who's near me."

**2. Matching/dispatch — one driver, many riders; one rider, many drivers.** The naive version: rider request → geo query → offer to the single nearest driver. Problems: (a) two riders offered the same driver; (b) nearest driver declines → 10s wasted → re-match. Production patterns:
- **Single-dispatcher per region**: one writer per market cell assigns drivers (deterministic partitioning — same idea as one lock per account in payments). No double-assignment.
- **Batch matching** (Uber's actual evolution): collect requests ~2s window, collect candidate drivers, solve as an assignment problem (minimize total pickup time — Hungarian algorithm / greedy). 15–20% better ETAs than nearest-first. State it; it's the senior answer.
- **Timeouts + re-dispatch**: offer expires in ~10s → re-match automatically; driver status flips back to available.
- **Why not rider's choice of driver**: two buyers picking the same item = the flash-sale race. Uber assigns; you don't get to pick. Auction variants (drivers bid) exist for premium tiers — mention as an alternative.

**3. The trip state machine.** REQUESTED → DRIVER_ASSIGNED → ARRIVING → IN_TRIP → COMPLETED (or CANCELLED at defined points). Every transition is an event → Kafka → trip store + rider app push + driver earnings aggregation. Events (not polling) drive both apps; websockets push the state transitions and the car position. Money is computed only on COMPLETED (fare = pricing engine output, charged via the payments machinery — idempotency keys per charge).

**4. ETAs.** Two parts: pickup ETA (distance to rider ÷ expected speed — from the geo-index + road data) and trip ETA (routing service). Don't invent: "ETA = routing service estimate + historical segment times; ML improves it; display with humility ('~4 min') because a wrong exact number angers more than a right fuzzy one."

**5. Location ingest at 1.25M writes/s.** This is the fan-in problem. Stateless consumers → Kafka (location topic, partitioned by region/driver) → Location Service writes geo-index (hot, in-memory) + appends to trip history (async, batched, warehouse). **Redis would die as the only ingestion point** — Kafka absorbs the write river, Redis holds the current-state snapshot. Same stream-then-snapshot layering as concurrency counting in Hotstar.

**6. Pricing (surge).** Demand > supply in a zone → price multiplier to balance (raise price → fewer requests + more drivers log in). Mechanism: per-zone demand/supply ratios from the location + request streams → pricing service → shown before request. Worth saying: surge is a **market-clearing mechanism, not gouging** — and it self-corrects supply. (Also why drivers flock to surge zones — an emergent behavior, not dispatch.)

**7. WebSocket layer.** Both apps hold websockets AFTER a trip exists (driver offers, trip events, car position updates — low volume, per-user data). Pre-trip, apps poll/push on region topics (drivers listen to their zone for demand hints). Car position on the rider's map = the driver's location stream, filtered to the matched trip — a few bytes/sec.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Redis GEO / H3 geo-index | PostGIS query per request | Sub-ms lookups on hot ephemeral state; index rebuilt by stream |
| Batch matching | Nearest-first dispatch | 15–20% better ETAs; costs ~2s latency budget |
| Kafka for location stream | Direct writes to Redis | 1.25M writes/s burst absorbed; replay; consumer isolation |
| Eventual consistency for positions | Strong consistency | A 2s-stale car icon is harmless; strong would cost latency |
| WebSocket post-match only | WebSocket for all | Millions of idle connections cost; events flow only when there's a trip |

## End-to-end flow diagram

```
════════ CONSTANT BACKGROUND RIVER (every second, always) ════════

  5M driver apps ──GPS every 3–5s──▶ LB → stateless ingest
        → Kafka (location topic, by region)
             → Location Service:
                 ├─ Redis GEO / H3 index: "drivers near X, now" (hot cache)
                 └─ trip history append (async, batched → warehouse)

════════ RIDER REQUESTS A RIDE ════════

  Rider app ──▶ "request ride" (+ pickup, dest, tier)
        │
        ▼
  Matching Service:
    GEORADIUS around rider → candidate drivers (available, ~400m)
    batch window (~2s) + assignment optimization (min total pickup time)
    ──▶ offer to ONE driver (websocket push, 10s expiry)
        ├─ accept ──▶ trip CREATED (Postgres) → state machine runs
        └─ decline/timeout ──▶ re-dispatch (next candidate)

════════ TRIP LIFECYCLE ════════

  DRIVER_ASSIGNED → ARRIVING (rider watches car = location stream
      filtered to this trip, pushed over websocket)
  → IN_TRIP (tracking, ETA updates)
  → COMPLETED ──▶ Pricing engine computes fare
      ──▶ charge (idempotent, payments-upi.md machinery: saga, retry,
          reconciliation — money path is the ONE strongly consistent path)
      ──▶ driver earnings event; both apps get receipts
  OR CANCELLED at defined points (with cancellation fee rules)

════════ ALWAYS, ASYNC ════════

  All events → Kafka → analytics, fraud (driver-rider collusion,
      GPS spoofing), surge pricing inputs (demand/supply per zone)
```

**Framing sentences**:
1. "Two planes: a location river (1M+ writes/s, ephemeral, eventually consistent) and a trip flow (must be fast and right) — durability per consequence."
2. "Geo-index is a cache of the present, rebuilt every ping cycle; no DB answers 'who's near me'."
3. "Batch matching over nearest-first: 15–20% better ETAs — matching is an optimization problem, not a search problem."

## Interviewer follow-ups to prep

- "Driver and rider see different car positions?" (both read the same location stream; eventual consistency; harmless)
- "GPS spoofing?" (plausibility checks: speed jumps, impossible routes; fraud models on the event stream)
- "Why Kafka for locations — isn't Redis enough?" (write bursts, replay after consumer crash, isolation between ingest and index)
- "5M drivers in one city?" (region partitioning all the way down: per-zone Kafka partitions, per-zone dispatchers)
- "Rider requests, no drivers nearby?" (spill radius grows, pool into a waitlist, surge signal triggers)
