# Design Zomato (Food Delivery)

Same marketplace shape as Uber — two moving populations, a match, a lifecycle, money — but the
**inventory is restaurants' menus (static-ish) and the moving part is the delivery partner**, and
there's a **hard time budget: food is hot for ~30 minutes**. The design's soul: **three states per
order (restaurant, rider, customer) that must be coordinated by events**, plus a read-heavy
discovery layer (search/browse/recommend) that looks like a standard catalog problem.

## Phase 1: Requirements (scope deliberately)

- Functional: browse/search restaurants & menus → cart → **place order → restaurant accepts → food prepared → rider assigned → picked up → delivered** → pay (or prepaid) → ratings. v2: live tracking, scheduled orders, groceries (10-min quick-commerce variant).
- Non-functional: **the 30-minute promise is the SLA** — the whole design serves it; order must never be lost (money + food already cooked!); live order status in near-real-time; menu/search reads at 100x order volume.
- Consistency: eventual for browsing/search; the ORDER is a state machine that must be right (payments-grade: order paid but restaurant never told = food disaster, the food version of "debited but not credited").

## Phase 2: Estimation

- 100M users, ~2–3M orders/day peak (big market, meal-time peaks) ≈ 30–35/s average but **3x spikes in 15-min meal windows** (~100/s lunch)
- Reads: 100–1000x order rate — browse/search/menu = ~10–50K QPS, all cacheable (menus barely change)
- Location: only active riders ping (~100K–1M active) — an order of magnitude lighter than Uber's driver river
- Storage: restaurants + menus (small, relational), orders (relational, transactional), events (Kafka, retained for disputes/analytics)

## Phase 3: The skeleton (three coordinated state machines)

```
DISCOVERY (read-heavy, cacheable — the easy 90%)
  app/web → CDN (images, restaurant pages) → search service (inverted index)
  → menu service (Redis + DB; menus change rarely → cache aggressively)

ORDER (the transactional core)
  Cart → Checkout (idempotent) → Payment (prepaid: pay NOW;
         or COD) → Order Service:
         order state machine: PLACED → ACCEPTED → PREPARING → READY
           → PICKED_UP → DELIVERED (or CANCELLED at defined points)
         → Kafka: order events

ASSIGNMENT (the moving part)
  Rider app (online riders ping location every few s → geo-index,
    same machinery as Uber but ~10x smaller)
  When food is ~READY: Assignment Service finds nearest free rider
    (geo-index + rider state: busy/free) → offer (10s expiry,
    auto re-offer on decline) → rider ACCEPTED → pickup
  Batch/zone optimizations where density allows (one rider, two
    orders stacked along a route)

LIVE TRACKING
  order events + rider location (filtered to the order) →
    websocket/push → customer watches the rider approach
```

**The key structural insight**: at any moment an order lives in THREE state machines that must agree — the restaurant's (accepting, cooking), the rider's (assigned, riding), the customer's (tracking, receiving). Kafka events are the coordination backbone; the order state machine is the single source of truth; each app's view is a projection of it (same event-sourcing shape as Uber's trip machine).

## Phase 4: Deep dives

**1. Menu caching (the free win).** Menus change ~daily; reads are ~1000x writes. Cache at Redis + CDN (menu JSON per restaurant, invalidate on change). This absorbs the entire discovery traffic; origin sees menu edits, not menu views. Same cacheable-vs-personal split as everything else.

**2. Order placement — the money-grade path.** Idempotency key per order placement (client-generated, per button press); cart priced SERVER-side (never trust client prices — classic bug class: price changed between add-to-cart and checkout → server re-prices atomically at placement); payment via the payments-upi.md machinery (saga: charge → order confirmed; failure → clean rollback). Order row is the state machine's durable record: every transition is a conditional update (`WHERE status='PLACED'` → `ACCEPTED`) — CAS everywhere, same as BMS payment/expiry race.

**3. Restaurant acceptance — the SLA risk.** Restaurant doesn't see the order (kitchen busy, internet down) → food never cooked → SLA dead. Patterns: multi-channel push (app + tablet + SMS fallback for small restaurants), **auto-accept SLA** (no response in N min → escalate: call center, then cancel+refund), confirmation heartbeat. The order event stream makes timeouts trivially detectable (the sweeper pattern again — same as BMS hold expiry: notifications optimize, sweepers guarantee).

**4. Rider assignment — Uber-lite.** Same geo-index (Redis GEO) + assignment service, but simpler: assignment happens when food is nearly ready (not at order time — a rider waiting 15 min at the restaurant wastes capacity... though dense markets assign at ACCEPT for speed: state the trade). Rider state machine: FREE → OFFERED → ASSIGNED → AT_RESTAURANT → PICKED_UP → DELIVERED. Offers expire ~10s, auto-retry next-nearest. Batch stacking (2 orders/rider) where route overlap — an optimization problem like Uber batch matching, smaller stakes.

**5. Live tracking.** Customer watches the rider: rider app pings location → Kafka → tracking service → websocket push filtered to that order's customer + restaurant. Low volume (only active orders), per-user data — websockets are correct here (contrast with BMS where the map is shared state for thousands).

**6. Payments/fees — three-way split.** Order total splits: restaurant share + platform fee + rider payout (+ taxes). Money correctness = payments-upi.md machinery verbatim: idempotent, ledger, saga, reconciliation. Worth naming: **three ledgers, one order event** — each payout is a consumer of the order-completed event, all idempotent by order_id.

**7. The 10-minute quick-commerce variant (Blinkit/Zepto).** The same design with the warehouse as the "restaurant" (prep time = picking time, 2–4 min) and dark stores placed by demand density. The assignment window shrinks (rider pre-positioned at the store); everything else identical. Say this if asked — it's the same architecture at a different clock speed.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Prepaid (pay at placement) | COD-first | Order loss risk collapses; COD kept for market coverage with penalty rules |
| Server-side re-pricing at checkout | Trust cart prices | Price-change race is a real bug class; server price is the truth |
| Assign at READY | Assign at ACCEPT | No wasted rider wait vs faster pickup — density decides; state the trade |
| Kafka event backbone for order lifecycle | Direct service calls | Three apps need consistent views; retries/replay for disputes; timeout detection via sweepers |
| WebSocket per active order | Polling | Only ~active orders connected; per-user real data |

## End-to-end flow diagram

```
════════ DISCOVERY (99% of traffic, never touches order system) ════════

  Customer app → CDN (images, static) → search (index) 
              → menu service (Redis+CDN cached menus; invalidation on edit)

════════ ORDER PLACED (money-grade path) ════════

  Cart → Checkout:
    server re-prices (never trust client prices)
    idempotency key (per order click)
    payment: charge (payments-upi machinery: saga, retry, reconcile)
      ── fail ──▶ clean abort
      ── ok ───▶ ORDER CREATED (Postgres, state=PLACED)
  → Kafka: order.placed

════════ RESTAURANT LOOP ════════

  Restaurant app/tablet/SMS ◀── order.placed push
    ACCEPT (tap) ──▶ CAS: PLACED→ACCEPTED ──▶ PREPARING
    no response in N min ──▶ sweeper escalates (call center → cancel+refund)
    food ready ──▶ READY

════════ RIDER LOOP (starts near READY) ════════

  Rider pool: online riders ping location → geo-index (Redis GEO)
  Assignment: nearest FREE rider → offer (10s expiry, websocket push)
    decline/timeout → next nearest; accept → ASSIGNED
  rider at restaurant → PICKED_UP (OTP/handshake)

════════ DELIVERY ════════

  rider location pings → Kafka → tracking service
    → websocket push → customer's live map + restaurant's view
  DELIVERED (OTP) ──▶ CAS: final transition
    → payments: three-way split (restaurant / platform / rider payout)
      — three idempotent ledger consumers of order.delivered
    → ratings prompt; events → analytics

════════ ALWAYS, ASYNC ════════

  Kafka order events → analytics, SLA monitors, fraud,
  demand-heatmaps (rider pre-positioning, dark-store placement)
```

**Framing sentences**:
1. "Three state machines — restaurant, rider, customer — coordinated by one event backbone; the order row is the truth, each app's screen is a projection."
2. "Discovery is a cacheable catalog problem; the order path is payments-grade — durability per consequence."
3. "The 30-minute SLA is the design driver: restaurant non-response detection and rider assignment latency are where it's won or lost."

## Interviewer follow-ups to prep

- "Restaurant never sees the order?" (multi-channel push, auto-accept SLA, sweeper escalation — same layered detection as BMS hold expiry)
- "Rider abandons mid-delivery?" (rider state machine + order re-assignment; support tooling; event stream reconstructs everything)
- "Price changed between cart and checkout?" (server re-prices at placement; atomic with order creation)
- "COD order, customer unreachable?" (rider returns food; penalty rules; order CANCELLED — the food-loss writeoff, cheaper than the fraud loss)
- "10-minute grocery?" (same design; dark store = restaurant with 3-min prep; rider pre-positioned)
