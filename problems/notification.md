# Design a Notification Service

The quiet infrastructure question: every product has one, it's mostly plumbing, and the
design problems are **fan-out per channel, retry with idempotency, and priority isolation**
(a password-reset OTP must not queue behind a marketing blast). It's a deceptively good
1-2 YOE question because it has a clean skeleton and three or four genuinely deep pockets.
For you: this is your idempotency story plus your queue-backpressure knowledge in one
system.

## Phase 1: Requirements (scope deliberately)

- Functional: send notification to a user via channels (push, email, SMS, WhatsApp, in-app),
  user channel preferences + opt-outs, templating (order shipped, OTP, price drop),
  scheduling (digest at 9am), read/click tracking. Scope: multi-channel single-tenant-ish,
  templated, prioritized. v2: batching/digests, A/B experiments, quiet hours.
- **The requirement everyone misses — PRIORITY CLASSES**: transactional (OTP, payment
  receipt — seconds matter, never dropped) vs engagement (marketing — minutes/hours fine,
  droppable under load). State this split as a first-class requirement; it drives every
  queue decision below.
- Non-functional: transactional p99 delivery < a few seconds end-to-end; at-least-once
  delivery with client dedupe (double-push is embarrassing but safe; missing an OTP is a
  support ticket); 100M+ notifications/day; graceful degradation per channel.

## Phase 2: Estimation

- 100M DAU product; each user ~5 notifications/day → 500M/day ≈ 6K/s average, marketing
  blasts spike to 50K+/s (a campaign to all users at once).
- Storage: notification record ~1KB × 500M/day = 500GB/day — too much to keep hot; keep
  recent window (7-30 days) hot, archive/collapse the rest. Mostly write-once,
  read-once (read receipts/clicks).
- The interesting number: **burst asymmetry** — one campaign = a 10x-of-average wall of
  writes in a minute. Queue sizing and priority isolation exist because of this number.

## Phase 3: The skeleton

```
Event sources ──▶ Notification API/service
   (order-service: "order shipped", user opts, cron: "daily digest")
     ├─ resolve user → channel prefs + device tokens/emails/phones (from a User Prefs store)
     ├─ template render (cache templates; params in)
     ├─ dedupe key: (user, notif_type, entity_id) within window  ← idempotency, your story
     └─ publish to channel-+priority queues (Kafka topics)
            ▼
Channel workers (one pool per channel: push/email/SMS/WhatsApp)
   ├─ call provider APIs (FCM/APNs, SES, Twilio, WhatsApp Business)
   ├─ retry with backoff + jitter on 5xx/timeouts (provider weather is normal)
   ├─ provider rate limits (per-app token limits on FCM, domain limits on SES)
   │   → token-bucket throttle per provider  ← your PhonePe token bucket, say it
   ├─ delivery status webhooks back → read/click tracking store
   └─ dead-letter queue + alert after N attempts
```

## Phase 4: Deep dives

**1. Priority isolation — the round's core question.** One shared queue: a 10M-recipient
marketing campaign floods it; OTPs wait minutes = outage for users. Answer: separate
queues/topics per channel × priority tier; separate worker pools (OTP workers never share a
queue with campaign workers). Capacities sized per tier. The general principle to state:
**isolate the blast radius of bulk load from latency-critical traffic** — same reason
Hotstar separates control plane from data plane, same reason rate limiter tiers exist.
Marketing tier additionally gets a slow-leak rate (send over hours, not seconds — better
for provider reputation anyway).

**2. Idempotency + exactly-once-ish delivery.** Event source retries (their Kafka at-least-
once), user has 2 devices, provider webhook fires twice. Dedupe: (user, type, entity_id)
unique key within a window — SETNX+TTL Redis, your literal production pattern. On the device
side: same dedupe key in the push payload; client collapses duplicates. Say the honest
truth: at-least-once infra + dedupe at the edges = effectively-once; you've built this
across 6 financial endpoints.

**3. Provider fan-out and their rate limits.** FCM/APNs/SES/Twilio all have per-app or
per-account throughput limits and reputations. Token bucket per provider (capacity =
provider limit, refill = sustained allowance) — the exact machinery of your DB-throttling
work, 70% RU reduction story, retold. Providers go down: circuit breaker per provider,
multi-provider per channel where possible (two SMS providers), failover — and this is your
multi-CDN failover story transplanted (Cloudflare↔Akamai <20s recovery → Twilio↔MSG91 in
seconds). Use it — same discipline, different commodity.

**4. Delivery receipts + tracking.** Webhooks from providers → status store (sent/
delivered/opened/clicked). High-volume tiny writes: async to a stream (Kafka) → aggregate;
don't write a row synchronously per notification on the hot path. The pipeline shape from
your Protobuf analytics work applies — say "the tracking path is my analytics event
pipeline, transplanted."

**5. Scheduling & digests.** "Send at 9am", "batch all price-drops into one email."
Scheduled jobs = timer wheel / delayed queue (Redis sorted set by fire-time, or DB-backed
scan with SKIP LOCKED for distributed de-dupe of the scan itself). Digest = gather-then-
collapse: aggregate events per user with a cutoff, render one notification, mark
constituents consumed. One design point: the digest collapses N queue entries into 1 send —
queue depth control as a feature.

**6. User prefs + quiet hours + opt-out compliance.** Central prefs service (channel ×
category matrix); check at send time (not enqueue time — prefs may change in between; also
dedupes enqueued-but-unsent). Compliance: transactional vs marketing classification is a
legal distinction (TCPA/GDPR-ish); opt-out must be near-instant. Volunteer this — most
1-2 YOE candidates don't know it exists; you work at PhonePe where regulatory correctness
is table stakes.

**7. Backpressure & degradation.** Queue depth is the pressure gauge. Marketing tier:
shed/slow (nobody notices a late promo). Transactional: never shed — scale workers, retry,
alarm. DLQ after N attempts + reaper job + human review for transactional failures (the
OTP that never arrived MUST become visible to someone).

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Channel × priority queue topology | One shared queue | Bulk campaigns must not delay OTPs — blast-radius isolation |
| Per-provider token bucket | Unlimited calls to provider | Provider limits + reputation are hard walls; smooth the pace |
| Multi-provider per channel + circuit breaker | Single provider | Provider weather is normal; failover in seconds (your CDN story) |
| Send-time prefs check | Enqueue-time check | Prefs change; compliance demands recency |
| 7-30 day hot window for history | Keep everything | 500GB/day; tracking needs days, not years |

## End-to-end flow diagram

```
════ EVENT IN (sources) ════

  Order service: "ORDER_SHIPPED user=u1" ──▶ Notification API
  Campaign service: 10M recipients, PRIORITY=low
     ├─ resolve prefs: u1 → channels [push, email], quiet hours, opt-outs
     ├─ render template (cached) → per-channel payloads
     ├─ dedupe: SETNX (u1, ORDER_SHIPPED, order123) TTL 24h
     └─ Kafka: topic per channel × priority
            (push.transactional / push.marketing / email.marketing / sms.transactional ...)

════ CHANNEL WORKERS (isolated pools per queue) ════

  push.transactional workers: OTP, receipts — small fleet, sacred
  push.marketing workers: big fleet, slow-leak (spread over hours)
     ├─ token bucket per provider (FCM limit / SES limit / Twilio limit)
     ├─ circuit breaker per provider + failover to secondary provider
     ├─ retry ×3 with backoff + jitter → DLQ if still failing
     └─ provider webhooks (delivered/opened/clicked) → Kafka → status store

════ SCHEDULED / DIGEST ════

  Timer wheel (fire-time sorted set) → at 9am: digest job
     → collapse user's gathered events into 1 rendered email → normal path
     → mark constituents consumed (no double-send)

════ DEGRADATION ════

  Queue depth up → marketing slows first (the whole point), transactional scales
  DLQ + reaper + on-call for failed transactional (an OTP failure is an incident)
```

**Framing sentences**:
1. "The design is channel × priority queue isolation — a marketing blast must never be able
   to delay an OTP; that's the blast-radius principle."
2. "Effectively-once delivery is at-least-once queues plus dedupe at the edges — the exact
   pattern I run in production for financial notifications at PhonePe."
3. "Providers are weather: token-bucket pacing, circuit breakers, and multi-provider
   failover — I've run this discipline for CDNs, it transplants directly."

## Interviewer follow-ups to prep

- "10M-push campaign — walk me through load" (Enqueue burst absorbed by Kafka; workers
  drain at provider-paced rate over hours; transactional queues untouched)
- "User has 5 devices — one send or five?" (Five device-level pushes, one notification
  record; collapse to one inbox item client-side)
- "SMS provider is down during a Diwali sale" (Circuit break → secondary provider <seconds;
  degradation = slight latency, not silence; your multi-CDN story, told)
- "How do you prevent double-send if the worker crashes after send but before ack?"
  (You can't fully — provider call is not transactional; dedupe key means the RETRY is
  caught only if the first send was recorded; send-status write must precede retry →
  best effort + client dedupe; say this honestly — exactly-once across an external API
  boundary is not achievable, only effectively-once)
- "Why Kafka and not a DB-backed job table?" (Throughput + isolation + replay; DB scan at
  50K/s burst is the lock convoy you already know to avoid)
