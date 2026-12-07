# Design BookMyShow (Movie Ticket Booking)

The flash-sale design with **seat-level inventory**. Same skeleton: waiting room → admission →
atomic reserve → payment hold → expiry release → reconciliation. What changes: inventory is not
one counter but a **seat map**, the read pattern is seat-availability browsing, and hold flow is
the core UX (nobody pays before seeing seats). This file highlights the DELTAS from flash-sale.md
— the base design is assumed.

## Phase 1: Requirements (the deltas that matter)

- Browse movies/cinemas → showtimes → **seat map for a show** → select seats → **hold** → pay → confirmed
- One user, one booking flow at a time; per-show capacity strictly enforced
- **Overbooking tolerance: ZERO** (same as flash sale)
- Refunds/cancellations → seats return to the map mid-sale (the "hot seat reappears" — same expiry machinery)

## Phase 2: Numbers (work them live)

- 10M users browsing at 9am Friday when a big film's tickets open; ~50K seats/screening-day; sell-out in minutes
- Read:write ~1000:1 before seat-map view (movie pages, showtimes — all cacheable, identical for everyone); write-heavy only at checkout
- The spike shape is EXACTLY the flash sale: T=0 (tickets open at 9am) → thundering herd → the whole inventory is gone in <10 min, then traffic collapses back to browsing
- Seat data per show: a few hundred seats × status — trivial storage; the hard parts are admission control + seat-level concurrency, never storage

## Phase 3: The skeleton (deltas from flash sale)

```
Users → CDN (movie pages, showtimes — cacheable, identical)
      → Waiting Room at T=0 (tokens, waves — identical to flash sale)
      → Seat Map API
          → seat availability: Redis bitmap/set per show
      → Reserve API (idempotent, rate limited)
          → Lua: check seats free AND user-dedup → mark HELD + hold TTL (7–10 min)
      → Payment (hold/confirm) → Kafka → Order Service → Postgres
      → Expiry sweeper releases unpaid holds → seats reappear
```

The structural differences from the phone flash sale:

1. **Inventory is a SET of seats, not a counter.** No `DECR` — the atomic op becomes "are seats S1,S4,S5 all free? → mark all held" (check-and-set across multiple keys → Lua script again).
2. **The seat map must be shown live.** A phone flash sale can show a cached "X left" number; a seat map the user is clicking needs to be *fresh-ish* — a 5s-stale seat map is fine ONLY because the reserve call is the real arbiter. Say this: **display is advisory, the Lua script is the truth** — same principle, seat edition.
3. **Two users picking overlapping seats is the COMMON case, not the edge case.** Flash sale: users contend on the same item. Here: users actively contend on the same good seats — the top ~10% of seats get 90% of the contention. Reserve response must be fast and clean: "someone beat you to those — here's the updated map."

## Phase 4: Deep dives

**1. Seat representation in Redis.** Per show: a SET of free seat ids (`free:{show_id}`) + a per-seat hold (`hold:{show}:{seat}` TTL, or one hash `holds:{show}` with per-seat expiry handled by a sorted set of expiry timestamps). The atomic reserve Lua script:

```lua
-- KEYS[1]=free:{show}, KEYS[2]=holds:{show}, ARGV=seat list + user + ttl
for each seat in seats:
  if not SISMEMBER(free, seat) → return CONFLICT(seat)
for each seat in seats:
  SREM(free, seat); HSET(holds, seat, user, expires_at)
return OK
```

Two loops — check ALL first, then take ALL (all-or-nothing; a partial hold of S1 but not S4 is a broken booking). One round trip, atomic. Conflicts get a clean CONFLICT with the seat ids that vanished — the client re-renders the map.

**2. Seat map reads at scale.** 100K users polling the seat map of the same show = hot key. Options: serve the free-seat bitmap from Redis replicas (reads scale horizontally); publish the map to CDN with 3–5s TTL (display is advisory — the reserve script re-checks anyway); push a compact seat-diff feed over websockets to locked-in users on the map screen. Pick: CDN short-TTL for browsers + Lua as the arbiter. Same layering as flash-sale stock display, one level hotter because the map is the purchase UI.

**3. Hold lifecycle (identical machinery, seat semantics).**
- Hold TTL 7–10 min (booking UX is longer than flash-sale: coupons, food add-ons, wallet+card splits)
- Payment confirm → seats go from HELD to BOOKED (CAS in Postgres: `UPDATE bookings SET status='CONFIRMED' WHERE id=? AND status='PENDING'`)
- Expiry → release: `SADD free:{show} seat1 seat2`, SREM user dedup, publish `seats.returned` → map refreshes (the "2 seats just reappeared" moment every moviegoer has seen)
- Three-layer expiry detection: keyspace notify + delayed job + DB sweeper (`WHERE expires_at < now() AND status='PENDING'`) — notifications are an optimization, the sweeper is the guarantee

**4. The wait-time UX question ("why is my 7-min hold fairer than FCFS?").** Answer honestly: holds trade map throughput for payment-completion rate. Alternatives: shorter hold (5 min), pay-first-then-pick (terrible UX), or hold-release with priority re-entry (user who lost seats at expiry rejoins at front of the queue — a fairness patch worth stating).

**5. Refunds/cancellations mid-sale.** Same as expiry release, plus idempotent refund (money — payments-upi.md machinery applies: idempotency key, saga refund, reconciliation against the payments provider). Seat release is the cheap half; refund correctness is the expensive half. Money path reuses the payments design verbatim.

**6. Why Kafka here (same argument as flash sale).** order events are bursty at T=0 (sell-out minutes), need replay for disputes ("I paid but my seats show as sold"), and consumer-group lag is the backpressure signal. RabbitMQ defensible; the principled reasons: replay + burst headroom.

**7. The 9am T=0 stampede (identical to flash sale).** Waiting room with waves sized to the reserve path; movie/showtime pages fully CDN'd; seat maps short-TTL CDN + Redis replicas; jittered polls; never a synchronized poll on origin. One additional BMS-specific: the *showtimes* page is global cacheable data — 95% of 9am traffic is browsing, not buying. Only the seat-select click needs admission.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Redis SET + Lua all-or-nothing reserve | DB row locks on seat rows | Check-all-then-take-all must be atomic; DB works but serializes show-level contention; Redis absorbs the click storm |
| Short-TTL CDN seat map | Live websocket push for everyone | Display is advisory (Lua re-checks); CDN scales to 100K viewers; push only for users mid-booking |
| 7–10 min hold | Pay-first, no hold | Holds convert way better; expiry machinery handles abandonment (cost: seats locked by tire-kickers) |
| Wave admission at T=0 | FCFS | Same as flash sale: FCFS collapses the stack |

## End-to-end flow diagram

```
══════════ PHASE 0: BEFORE T=0 (9am Friday) ══════════

  Movie pages, trailers, showtimes — fully CDN'd (identical for all)
  Redis per show: free:{show_id} = full seat set; holds:{} empty
  Postgres: shows, seat inventory, zero bookings
  Waiting room armed for 9:00:00.000

══════════ PHASE 1: T=0 — TICKETS OPEN ══════════

  ~10M users → CDN (movie/showtime browsing — never touches origin)
  Click "book" → Waiting Room
    INCR next_token → "you're #214,733"
    waves: admitted_upto += K every few seconds
    (95% of the storm is browsing — only seat-select needs admission)

══════════ PHASE 2: SEAT MAP ════════

  Admitted user (signed cookie) ──▶ Seat Map API
    read: CDN short-TTL (3–5s) OR Redis replica
    → map rendered (display is ADVISORY)
    user picks seats S1, S4, S5

══════════ PHASE 3: RESERVE (the hot write) ════════

  Reserve API → Lua script (atomic, one round trip):
    for s in [S1,S4,S5]: SISMEMBER free:{show} s?  any missing → CONFLICT
    for s in [S1,S4,S5]: SREM free s; HSET holds s → (user, +10min)
  → "Held — pay within 10 min"
  → Kafka: order.created(order 9918, seats, show)
  → Order consumer: INSERT bookings(PENDING, expires_at=+10min)
  CONFLICT path: clean error + updated map; user re-picks
  (two users racing the same good seats is the COMMON case —
   top seats = celebrity keys inside the show)

══════════ PHASE 4: PAYMENT ════════

  Gateway: auth, idempotency key (per pay click)
  Payment: hold/authorize (UPI mandate/card auth)
    Kafka: payment.confirmed
    Consumer: UPDATE bookings SET status='CONFIRMED'
              WHERE id=9918 AND status='PENDING'      ← CAS
      rows=1 → seats S1,S4,S5 BOOKED; SMS/push out-of-band
      rows=0 → expiry won the race → refund the payment
  Money path: idempotency + saga + reconciliation (payments-upi.md)

══════════ PHASE 5: EXPIRY / CANCELLATION ════════

  Unpaid hold at T+10m:
    layer 1: keyspace-notify (fast, may be lost)
    layer 2: delayed job per booking
    layer 3: sweeper: WHERE expires_at < now() AND status='PENDING' (guarantee)
  → UPDATE bookings SET status='CANCELLED' WHERE status='PENDING'  ← CAS
    rows=1 → SADD free S1,S4,S5; publish seats.returned
             → map shows "2 seats just appeared" (mid-sale flash)
    rows=0 → payment won; do nothing
  Cancellation/refund: same release path + idempotent money refund

══════════ PHASE 6: RECONCILIATION (always) ════════

  DB is truth: BOOKED seats per show
  Rebuild free:{show} = all_seats − booked − live holds
  Kafka orders topic replay for disputes ("paid but not booked")
  Queue depth = backpressure signal for the waves
```

**Framing sentences**:
1. "It's the flash-sale design with set-semantics instead of counter-semantics — admission before inventory, Redis as arbiter, DB as record, reconciliation as repair."
2. "The seat map is advisory; the Lua check-all-then-take-all is the truth — the display can be stale because the reserve call re-checks atomically."
3. "Two users racing the same good seats isn't an edge case, it's the workload — top seats are celebrity keys inside the show."

## Interviewer follow-ups to prep

- "Two users click the same seat at the same millisecond?" (Lua serializes; one OK, one CONFLICT with updated map — no partial holds)
- "Why not just lock seat rows in Postgres?" (correct but the click-storm serializes at the DB; Redis takes the storm, DB writes only real bookings via Kafka)
- "Hold expires while user is on the payment screen?" (same race as flash sale — CAS on the booking row decides; payment late = refund)
- "How do seat maps stay fresh for 100K viewers?" (short-TTL CDN + replicas + diffs for mid-booking users; advisory display + atomic reserve makes staleness safe)
- "Sell-out in 3 minutes, traffic collapses — what happens to the fleet?" (ladder down; waiting room drains; CDN absorbs the browse tail)

---

# Plain-language appendix (Q&A drill-downs)

## The waiting room poll storm — why it doesn't kill the backend

10M users polling every ~5s = 2M req/s — but they're polling a page that is IDENTICAL for millions of people → a cacheable response. ~99% answered by CDN edge servers in memory; the only origin traffic is the occasional refresh of one integer ("how far is the line"). Plus jitter (random 3–7s per user) so polls never synchronize into waves. The expensive work (seat checks, bookings) happens only for admitted users, admitted at a rate the backend chooses. Industry standard: Ticketmaster, BMS, IRCTC, and Cloudflare/AWS literally sell "Waiting Room" as a product. Websockets lose here (10M live connections = a fleet); polling rides free on CDN. Websockets ARE used post-admission for live seat maps (50K users, per-user data).

## The signed admission cookie, plainly

When your number comes up, the waiting room issues: `value = "token 214733, event X, expires 9:15"`, `stamp = HMAC(server_secret, value)`. The booking API verifies the stamp by recomputing it (no DB lookup, math proves it) — forged "admitted=true" cookies are mathematically impossible without the secret. Without the signature, anyone could edit their cookie and skip the queue. Same idea as signed CDN URLs: one handshake → unforgeable short-lived pass → no central check per request.

## The story of one booking (the whole system in narrative)

9:00 tickets open — most of the 10M are BROWSING (movie/showtime pages = identical for everyone = CDN). Book-clicks hit the waiting room → token #214,733 → admitted in waves → signed cookie. 9:02 seat map (Redis replicas / short-TTL cache — advisory display). 9:03 pick A1,A2,A5 → Lua check-ALL-then-take-ALL (atomic; conflicts get a clean error + fresh map). Booking PENDING in Postgres (via Kafka). Pay → CAS to CONFIRMED (`WHERE status='PENDING'`); lose the race to expiry → refund. Someone else's hold expires → seats reappear on the map. Reconciliation forever rebuilds Redis from DB truth.

## Why holds, not sales; why CAS everywhere

Never lock inventory behind a payment in progress — lock it behind a 10-minute promise; expiry machinery (notify + delayed job + sweeper) catches the liars. Every race (pay at 9:12:59 vs expiry at 9:13:00) is settled by a conditional UPDATE on status, never by wall clocks: one path flips PENDING first, the other sees 0 rows and behaves (refund / no-op).

## Hot-path storage summary

Seat availability: Redis SET per show (replicas for reads). Bookings: Postgres (truth). Queue: two integers in Redis. Seat-map reads: short-TTL CDN / Redis replicas. The display is advisory; the Lua script is the truth.
