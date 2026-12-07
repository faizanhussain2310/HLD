# Design a Flash Sale System (Ticketmaster / MI phone sale / IPL tickets)

High-traffic, inventory-scarce, time-boxed. Combines a read storm with a write storm on the same hot rows.

## Numbers to work through live

- 1M users queuing, 50K items (e.g., 50K tickets / 20K phones), 5-minute window
- Read:write ratio ~1000:1 BEFORE checkout (browse, check stock) — flips to write-heavy in the last minute
- Sustained: ~100K+ QPS stock checks; purchase writes ~5K/s at open
- Storage: trivial (GB-scale). The hard parts are concurrency + fairness, never storage.

## Phase 1: Requirements to clarify

- One-per-user limit? (changes dedup design)
- Fairness: FCFS ok, or queue/lottery?
- Refunds/cancellations return inventory mid-sale?
- Payment: hold-then-confirm or pay-first?
- Overbooking tolerance: ZERO. Non-negotiable.

## Phase 2: The core insight

**Separate "who gets to try" from "who succeeds" — admission control before inventory.**

Naive design (1M users → LB → app → DB row lock on stock) dies instantly: DB connections exhaust, lock contention on 1 hot row, everyone times out. The fix is layers:

1. **CDN + cache for browse traffic** — product page, images, static stock display. 95% of reads never touch you.
2. **Queue gate at the front door** — virtual waiting room (numbered tokens, like BookMyShow/Ticketmaster). 1M arrive, ~50K admitted per wave. Everything else gets a "you're #238,412 in line" page served from cache. This converts a thundering herd into a controlled trickle.
3. **Pre-loaded inventory in Redis** — `DECR stock_key` is atomic; Lua script for check-and-decrement. DB is only written on successful purchase (async persist).
4. **Idempotent purchase + payment hold** — reserve stock for 10 min, release on expiry. **Tell your PhonePe idempotency story here: SETNX+TTL, body fingerprinting, response cache — you eliminated double-debits in production. This is the single best moment for it.**

## Phase 3: Skeleton

```
Users → CDN (browse, queue status) 
      → Virtual Waiting Room (token issue + wave admission)
      → Purchase API (rate limited, idempotent)
          → Redis (atomic stock DECR + hold + user-dedup set)
          → Queue (order events) → Order Service → DB (durable) → Payment (hold/confirm)
```

## Phase 4: Deep dives

**Atomic stock decrement.** Lua script: check stock > 0, check user not already in purchase set, DECR, set hold with TTL. One round trip, atomic. Alternative: DB `UPDATE stock SET n = n-1 WHERE n > 0` (correct but slow at 5K writes/s on hot rows). State the trade: Redis-first risks losing decrement on Redis crash → mitigation: persistence (AOF everysec), reconciliation job vs DB source of truth.

**User dedup / bots.** Signed-in session + user_id in a Redis SET with TTL (SADD is idempotent). Bot detection: fingerprint (your SHA-256 body fingerprinting knowledge applies), device attestation, queue token bound to session.

**Payment hold expiry → inventory return.** Delayed queue message or Redis keyspace-expiry notifications. This re-introduces stock mid-sale — the "hot item reappears" flash you've seen on real flash sales. Must handle: expired hold → INCR stock → purge user from purchase set (or they re-buy after expiry — policy decision, state it).

**The stampede at open.** All 1M users hit at T=0: cache the "sale starts in mm:ss" page fully at CDN; queue page polls with jittered intervals (exponential backoff — same pattern as your CDN retry scoping and Hotstar panic mode). Never let a synchronized poll hit origin.

**DB write path.** Even 5K orders/s is fine for sharded Postgres/DynamoDB via a queue — buffer bursts, write at DB's comfortable pace. Queue depth is your backpressure signal (your token-bucket-at-PhonePe story: throttling writes to protect downstream — 70% RU reduction).

**Why Kafka and not RabbitMQ here.** The queue is a shock absorber between a write burst and a DB. What it must survive: burst headroom (millions of events; RabbitMQ gets unhappy when consumer lag backs up into broker memory, Kafka was built for exactly this shape — write-heavy append, read-lagging consumers), consumer failure without loss (offset not committed → redelivery; RabbitMQ manual acks also work but the message is gone once acked), and audit/replay (every order event retained → dispute/compliance — same argument as payments). Plus consumer-group lag is an observable metric, not broker memory pressure. RabbitMQ is defensible at this scale (publisher confirms + manual acks); the principled reasons to prefer Kafka are replay + burst headroom. Delivery semantics: at-least-once from the broker → **idempotent consumers are mandatory** (dedupe by order id / idempotency key — your PhonePe system); exactly-once delivery is a myth, exactly-once effect is engineering.

## Phase 5: The waiting room in depth (how the Redis token actually works)

Think of it as a **take-a-number machine at a bank counter**, plus a whiteboard saying "now serving #X".
Redis holds exactly TWO integers:

```
next_token      = 1,000,000   (INCR'd on every arrival — the number dispenser)
admitted_upto   = 50,000     (the "now serving" whiteboard)
```

**User arrives**:
1. Browser GETs `/queue?event=ipl-final`. App server (stateless, any of hundreds): `INCR next_token` → returns **238,412** — that's their number. `INCR` is atomic: two simultaneous arrivals get different numbers, guaranteed, no lock needed.
2. Response is the same cached "you're in line" HTML for everyone, number filled in.

**User polls** (JS, jittered 3–7s so 1M users don't poll in a synchronized wave):
3. `/queue/status?token=238412` → handler does ONE comparison: `238412 <= admitted_upto?` No → keep waiting. These checks are one integer compare, cacheable — CDN absorbs almost all of it.

**Admission advances in waves**:
4. A leader-elected loop runs every ~2s: `admitted_upto += 50,000` (K sized to what the purchase system absorbs). 12:00 → first 50K pass; 12:02 → first 100K; everyone sees the line move (that's why it feels fair).

**Number comes up**:
5. Status response becomes "admitted" + a **signed admission cookie** (HMAC of token+event+expiry — can't be forged, can't be reused for another event).
6. Redirect to purchase page; purchase API checks the cookie first — no cookie → 302 back to queue. The gate is ENFORCED, not decorative.

**NOT a message queue.** No broker anywhere in this layer — two integers in Redis + CDN. Kafka only appears later (purchase API → DB).

```
T=0: 1M users hit "BUY"
   │
   ▼
CDN (static queue page — origin never sees polls)
   ▼
Waiting Room Service (stateless app servers)
   │
   ├─ REDIS: next_token, admitted_upto
   └─ ADMISSION LOOP (every 2s): admitted_upto += K
   │
   ▼
User polls (jittered): my_token <= admitted_upto?
   no  → keep polling (cached)
   yes → signed admission cookie → PURCHASE API (rejects no-cookie)
```

## Phase 6: Redis arbiter / DB durable record — the full flow

| | Redis | Postgres |
|---|---|---|
| Role | **Arbiter** — atomically decides who wins | **Durable record** — what happened (disputes/audit) |
| Question | "Does this user get the item?" | "What orders exist?" |
| Data | `stock:evt42 = 4987` | `orders(id, status, items, user, ts)` |

Timeline for one purchase:

```
T+0ms    Lua script: stock 5000→4999, SADD buyer, hold created → "reserved"
T+50ms   order.created → Kafka
T+200ms  Order consumer: INSERT orders status=RESERVED   ← DB learns here
T+2min   user pays → payment.confirmed → UPDATE status=CONFIRMED
```

Redis and DB are briefly out of sync (200ms) — fine; Kafka absorbs the burst, DB catches up at its own pace.

**Redis dies at T+100ms** (before the DB write lands):
- NOT lost: atomicity — no oversell ever, the Lua script decided atomically before the crash.
- Possibly lost: ≤1s of decrements (AOF everysec) — those holds vanish.
- Recovery: standby promotes / restart from AOF → **reconciliation rebuilds truth from the DB**:
  `sold = COUNT(orders WHERE event=evt42 AND status IN (RESERVED,CONFIRMED))` → `SET stock:evt42 = 50000 - sold`. Sweep expired-unpaid orders → cancel.
- **Phantom-sold-out**: user's DECR succeeded but the event was lost → item looks sold out but one is really available → reconciliation catches it (order never landed in DB) → stock "reappears".

**Memorize**: "Oversell is prevented by atomicity (Lua, in Redis, at decision time); phantom-sold-out is repaired by reconciliation (DB is truth, Redis is rebuilt from it)."

## Phase 7: Payment-hold expiry — step by step

Setup at reserve time: Redis `hold:order:9918` TTL 600s + Postgres `orders(9918, status=PENDING, expires_at=+10min)`.

**Three detection layers (all call the SAME idempotent handler):**

1. **Redis keyspace notification** (`notify-keyspace-events Ex`): when Redis deletes the expired key it PUBLISHES on `__keyevent@0__:expired` with body `"hold:order:9918"`. A subscribed listener parses 9918 → release handler. ⚠️ Pub/sub is fire-and-forget: listener down at that instant = event lost FOREVER. Optimization, never the guarantee. (Note: Redis TTL expiry is lazy+active — key vanishes lazily on next touch or via the ~20 keys/s active cycle; the notification fires at actual deletion.)
2. **Delayed job**: scheduled at reserve time — "check order 9918 at T+10m" (delayed_jobs table + poller, or RabbitMQ delayed exchange; Kafka has no native delay). Fires → paid? no-op. Unpaid? release.
3. **Backstop sweeper** (ALWAYS runs in production, every 30–60s): `SELECT id FROM orders WHERE status='PENDING' AND expires_at < now()` — needs no notification at all; reads the DB's own `expires_at`. **Notifications are an optimization; the sweeper is the guarantee.**

**The release handler (idempotent):**
```
release(order 9918):
  rows = UPDATE orders SET status='CANCELLED'
        WHERE id=9918 AND status='PENDING';   ← CAS
  if rows == 0: return           // payment already won — do nothing
  INCR stock:evt42               // the STOCK key, never expires
  SREM buyers:evt42 user7
  publish stock.returned
```

**The race — user pays at 9:59, expiry fires at 10:00**: never arbitrate by wall clock. Two conditional updates:
```sql
-- expiry path:  UPDATE orders SET status='CANCELLED' WHERE id=9918 AND status='PENDING';
-- payment path: UPDATE orders SET status='CONFIRMED'  WHERE id=9918 AND status='PENDING';
```
Postgres serializes them; exactly one gets `rows=1`, the other `rows=0`:
- Payment wins → expiry handler sees 0 rows → does NOT INCR stock. User keeps item.
- Expiry wins → payment confirm sees 0 rows → triggers refund of the held payment.

The DB row's state transition is the single arbiter (CAS on the order row).

**User-visible**: stock 0 → 1 → 0 in seconds ("hot item reappears"). Stale "sold out" pages → BUY button must always trigger a live server-side check, never trust the cached page.

## Phase 8: Request coalescing (where it applies and where it must not)

- **Stock reads**: stale-while-revalidate + singleflight (one origin request, N waiters share it). If reads hit Redis directly, misses are rare — coalescing is the backstop.
- **Queue-status polls**: page fully cacheable; the real weapon is **jittered exponential backoff** — coalescing without jitter just builds a metronome.
- **At open**: countdown page fully at CDN, **pre-warmed before T=0** — first user after open gets a cache hit, not a stampede.
- **Write path**: never coalesce purchases themselves (correctness is per-request). Kafka gives coalescing's cousin at persistence: bursty writes become sequential group-consumption at DB pace.
- **Never coalesce**: payment confirm, idempotency checks.

## Phase 9: End-to-end flow diagram (the whole sale)

```
════════ PHASE 0: PRE-OPEN (T-30s to T=0) ════════
  Origin warms CDN (product, countdown, images)
  Redis pre-loaded: stock:evt42 = 50,000 │ buyers:evt42 = {}

════════ PHASE 1: OPEN + WAITING ROOM (T=0) ════════
  1M users → CDN (static pages)
    → Waiting Room: INCR next_token → "you're #238,412"
    → jittered polls (cached); admitter: admitted_upto += 50K/2s
    → token ≤ admitted_upto → signed admission cookie → purchase flow

════════ PHASE 2: BROWSE / SELECT ════════
  Stock DISPLAY: cached, advisory, may be stale
  (truth is decided in Phase 3, never by the display)

════════ PHASE 3: RESERVE (BUY click) ════════
  Gateway: auth, rate limit, admission-cookie check
  Idempotency: SETNX idem:{key} = IN_FLIGHT + SHA256(body), TTL 24h
    same key + same body → replay/block; diff body → 422
  REDIS LUA (atomic):
    SISMEMBER buyers user7? yes → reject (one per user)
    stock > 0? no → out of stock
    DECR stock; SADD buyer; SET hold:order:9918 TTL 600s
  → "Reserved — pay in 10 min" → Kafka: order.created

════════ PHASE 4: PERSIST (async) ════════
  Order consumer (idempotent by order_id):
    INSERT orders(9918, PENDING, expires_at=+10min)   ← Postgres
  (DB writes at its own pace; queue depth = backpressure signal)

════════ PHASE 5: PAYMENT ════════
  User pays (UPI PIN / card auth) → Payment Service: hold → confirm
  Kafka: payment.confirmed
  Consumer: UPDATE orders SET status='CONFIRMED'
            WHERE id=9918 AND status='PENDING'        ← CAS #1
    rows=1 → final; outbox → SMS/push (out-of-band)
    rows=0 → expiry won → refund

════════ PHASE 6: EXPIRY (unpaid holds) ════════
  hold:order:9918 TTL hits 0:
    layer 1: keyspace-notify "expired" → listener (fast, may be lost)
    layer 2: delayed job "check 9918 at T+10m"
    layer 3: sweeper: WHERE expires_at < now() AND status='PENDING' (guarantee)
  → UPDATE orders SET status='CANCELLED' WHERE status='PENDING'   ← CAS #2
    rows=1 → INCR stock, SREM buyer, publish stock.returned
    rows=0 → payment won; do nothing

════════ PHASE 7: RECONCILIATION (always running) ════════
  sold = COUNT(orders CONFIRMED) + live holds
  SET stock:evt42 = 50,000 − sold    ← Redis rebuilt from DB truth
  alert on drift; disputes/audit: replay Kafka orders topic
```

**The three ideas it hangs on**:
1. **Admission before inventory** — waiting room turns a 1M stampede into 5K/s before anyone touches stock.
2. **Redis decides atomically, DB records durably** — Lua prevents oversell; Kafka buffers; reconciliation repairs the rest.
3. **Conditional updates arbitrate every race** — payment-vs-expiry settled by `WHERE status='PENDING'`, never by timing.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Virtual waiting room | First-come-first-served direct | FCFS collapses the stack; queue trades UX honesty for survival |
| Redis as stock source of truth | DB row locks | Atomic DECR at 100K+ ops/s (you benchmarked GoRedis at 100K+ — say so) |
| Hold-then-confirm | Pay-first | Hold prevents stock-lock during slow payments; expiry handles abandonment |
| Wave admission | Lottery | Waves feel fairer, lottery handles extreme oversubscription better |

## Interviewer follow-ups to prep

- "Redis dies mid-sale?" (AOF everysec, standby replica, degrade to queue-only mode, reconcile vs DB)
- "How do you prevent the same user buying twice?" (SADD dedup + idempotency key — your production system)
- "Stock shows 1 left — 10K users see it. What happens?" (DECR is the arbiter; 9,999 get clean out-of-stock, no double-sell)
- "Sell 500 different events at once, not one?" (shard by event_id; hot-event keys get replica spread — celebrity-key handling)
- "Why not just add DBs?" (hot-row contention is a single-row problem — horizontal scaling doesn't fix a lock)
