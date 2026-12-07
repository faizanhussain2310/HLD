# Design a Payments System (UPI-style)

Your home turf — you work at PhonePe on financial endpoints, and interviewers WILL anchor to your
domain (JioHotstar did exactly this to a payments candidate: "how UPI works" + "design Splitwise").
This file is UPI-first because it's the Indian-market canonical question, with the generic
payments-system skeleton underneath.

## Phase 1: Requirements

### Functional
- P2P transfer (core; scope to this if told to shrink)
- Balance check / mini-statement
- Idempotency: a retried payment must NEVER double-debit (the #1 non-functional requirement, in practice)
- Refund, and reverse of a failed-but-debited transaction
- 2FA (UPI PIN / OTP)
- (Deferred: bill pay, P2M, QR collect, mandates/subscriptions, cross-border — name them, park them)

### Non-functional (the actual round)
- **Correctness over availability**: an unavailable payment is annoying; a wrong balance is a
  regulator incident and a run on trust. State this explicitly — it inverts the usual "availability
  first" instinct and interviewers score the inversion.
- p99 payment completion < 3–5s (user abandons / walks out of the shop otherwise)
- Zero double-spend, zero negative balances — enforced by mechanism, not by hope
- Auditability: immutable ledger, every state transition append-only
- Refund path MUST work even when the rest is degraded

## Phase 2: Estimation

- 400M users, 100M DAU, ~150–200M transactions/day (UPI does 13–16B/month in 2025) ≈
  1,500–2,000 TPS average, 6–10K TPS peak (festivals, salary day, IPL ticket drops)
- Money math: a transaction = ledger rows (debit+credit) + idempotency row + audit rows ≈ 1–2 KB
  → 300M txn/day ≈ ~500 GB/day raw → keep 7 years for compliance → ~1.3 PB cold. Per-day hot
  data is TBs. Postgres-at-scale numbers, not petabyte-scale — the bottleneck is never storage,
  it's **contention and correctness**. Say that; it's the insight that frames everything.

## Phase 3: The UPI architecture (the version you should be able to draw)

UPI is a switch between banks, run by NPCI:
```
Payer app (PhonePe) → Payer PSP (PhonePe's server)
   → NPCI switch (routes by handle, e.g. faizan@ybl)
   → Payee PSP → Payee bank core banking (CBS)
        (debit happens on payer side in parallel)
```
- VPA/handle (`user@bank`) maps to bank account via NPCI's mapper — no IFSC+acct typing
- **Mandate flow**: payer app creates transaction with a TxnID → both banks pre-validate →
  single-stage debit/credit through NPCI with 2-phase response — designed so the banks see a
  transaction ID exactly once, and every retry carries the same ID
- Offline/async states: payer bank debits, NPCI confirmation is lost → **reversal TAT**: NPCI
  mandates auto-reversal within T+1 if credit isn't confirmed — study this; it's the most asked
  follow-up ("what if money is debited but the payee never gets it?")
- 2FA: UPI PIN at the payer app, validated by the payer bank (regulation: second factor cannot
  be with the PSP)

In the interview, you can compress this to: "NPCI is the atomicity coordinator between two bank
CBS systems that don't trust each other, and the TxnID is the idempotency key end-to-end." One
sentence, extremely senior.

## Phase 4: The core design problem — double-spend (this is the round)

Naive: read balance → check ≥ amount → write new balance. At 2 TPS it's correct; at 2,000 TPS two
concurrent payments read the same balance and both pass → double-spend. This race is THE reason
payment databases look the way they do. Three mechanisms to know:

### A. Row lock (SELECT ... FOR UPDATE) on the account row
- ✅ Correct, simple, one DB
- ❌ Serializes ALL payments for an account (fine — a person makes one payment at a time), but
  more importantly serializes contention on hot merchant accounts (a big merchant's account row
  is the hottest row in the system)
- Postgres handles this well up to a few thousand TPS on distinct rows. This is the correct v1
  answer. Say "Postgres with row locks is not a toy — it's correct at surprising scale, and
  premature distribution is how fintech startups lose money."

### B. Optimistic concurrency (version column / compare-and-swap)
- ✅ No locks, great under low contention per account
- ❌ Under high contention (hot merchant), retries explode → worse than locking
- When to choose: per-user accounts (self-contended only by the same user's devices) — most
  payments traffic is exactly this shape

### C. Balance as ledger + constraint (the production pattern)
Never store a mutable balance. Store an **append-only ledger** of entries, with:
```sql
ledger(account_id, seq, amount_delta, txn_id, created_at, ...)
-- and either:
balance_cache(account_id, balance)  -- derived, rebuilt from ledger
-- plus a DB CHECK constraint or unique index on (account_id, seq) making out-of-order
-- concurrent writes impossible for the same account
```
- Balance = `SUM(delta)` (materialized, updated transactionally with the insert, but the LEDGER
  is truth; cache can always be rebuilt)
- Insert is append-only → no write-write conflict on the balance row; concurrency control shrinks
  to per-account sequencing
- ⚠️ "Balance as SUM over a growing table" — pre-aggregate: running balance column updated in the
  same transaction as each insert (best of both: O(1) reads, ledger truth)
- This is also your audit trail for free. Regulators want the ledger; you'd build it anyway.

### Why ACID Postgres (or a proper relational DB) and NOT the usual HLD answers
This is your "why this DB" moment — spend real time here:
- **MongoDB/sharded NoSQL first**: transactions spanning multiple documents historically weak
  (multi-doc ACID arrived late and costs throughput); the domain needs multi-row constraints
  (balance ≥ 0 across accounts), foreign keys, and strict serializability on hot rows. NoSQL's
  trade (availability + partition tolerance over consistency) is exactly backwards for money.
  **CAP made concrete: in a network partition, would you rather be unavailable (CP) or risk
  double-spend (AP)? For payments: CP, every time. An unavailable payment retries harmlessly;
  a wrong payment is irreversible.**
- **Sharded eventually-consistent KV (Dynamo/Cassandra)**: brilliant for high-volume
  low-contention workloads (analytics, feed data) — but money needs read-modify-write
  transactions on hot keys, which these systems make expensive or impossible. Use Cassandra for
  the event stream AROUND payments (fraud signals, notifications), never for the ledger.
- **Redis as primary store**: fast counters, but durability semantics (AOF everysec = up to 1s
  loss) and single-node failover windows are not money-grade as the source of truth. Correct
  role: hot balance cache, idempotency-key fast path, distributed locks — with the ledger in
  Postgres. **This is exactly the architecture of your own idempotency system at PhonePe (Redis
  SETNX + 24h cache in front of durable financial state) — tell it here.**
- **Sharding Postgres**: shard by account_id (a user's rows colocate; cross-shard txn becomes a
  two-phase-commit problem → instead design transfers as sagas, below). When to shard: when a
  single primary can't hold write QPS or working set — NOT day one.

## Phase 5: Distributed payments = sagas (transfers without 2PC across shards/banks)

A transfer touches payer account, payee account, maybe different shards or different banks. Two
distributed-transaction options:

- **2PC**: blocking, coordinator failure freezes participants (locks held while status unknown) —
  correct but availability-hostile; this is why banks' batch settlement systems feel slow.
- **Saga with compensating transactions (the production pattern)**:
  ```
  1. Txn record created: status=PENDING, idempotency key set (UNIQUE constraint)
  2. Debit payer (local txn, guarded: balance ≥ 0 check)
  3. Credit payee (local txn)
  4. Mark Txn SUCCESS
  -- any step fails → compensating action:
  --   debit succeeded, credit failed → REVERSAL entry crediting payer back
  --   txn stuck > timeout → reconciliation job reverses it (this is NPCI's T+1 auto-reversal, same idea)
  ```
- ⚠️ State the weakness honestly: sagas lose isolation — intermediate states are visible (payer
  debited, payee not yet credited). Mitigations: short windows, status-aware reads ("balance"
  shows only settled txns, or available_balance = settled − pending_out), and reconciliation as
  the backstop. Reconciliation (a job comparing ledger vs. bank/counterparty statements, fixing
  breaks via reversals) is not an afterthought — in production it's where correctness actually
  lives. **Interviewers at fintechs care more about your reconciliation story than your
  architecture diagram.**

## Phase 6: Idempotency (your production system — center it)

The full pattern you built at PhonePe, presented as a design decision:
1. Client generates `Idempotency-Key` per logical operation (per button press, not per retry)
2. `SETNX idem:{key} → {status: IN_FLIGHT, fingerprint: SHA256(body)}` with TTL (24h)
3. Same key + same fingerprint → replay cached response if COMPLETE, block/reject if IN_FLIGHT
   (prevents concurrent double-execution while the first is running)
4. Same key + DIFFERENT fingerprint → 422: client bug, same key for different operations
   (this catches the retry-with-different-body bug class — most implementations miss it)
5. Backend executes the real (idempotent-by-key) transaction against Postgres; Redis is the fast
   path, the DB unique constraint is the wall — if Redis is down, the DB constraint alone still
   prevents double-debit (defense in depth: cache is an optimization, constraint is the guarantee)
6. TTL 24h > max retry window. CDN/intermediary retries all collapse (scope retries to
   connection-level failures only — your exact PhonePe learning)

**Why the DB constraint and not just Redis**: Redis can lose the key (eviction, failover) — if a
key is lost, a retried request executes twice. The `UNIQUE(idempotency_key)` index on the txn
table makes double-execution impossible regardless of cache state. This layered story — cache for
speed, constraint for correctness — is the answer that separates candidates.

## Phase 7: The rest of the skeleton

```
Client → LB → API Gateway (auth, rate limit — your token bucket, per-user,
          strict for money endpoints: fail-closed)
        → Payment Service (orchestrates saga, holds idempotency)
            → Ledger Service (Postgres, sharded by account)
            → Banking Adapter (per-bank integrations, circuit breakers —
              a slow bank must not tie up your threads: bulkheads + timeouts)
        → Kafka: txn events → fraud scoring (real-time), notifications, analytics
        → Redis: idempotency fast path, balance cache
```
- **Fraud/risk check synchronous before debit** (rule engine first, ML-scoring async, review
  queue for the gray zone — you built a rule engine, Arbiter; mention deterministic-first design:
  rules catch 90% with zero latency, ML catches the rest)
- **Notifications must be out-of-band**: success SMS/push via queue after commit; never inline
  (a slow SMS gateway can't fail a payment)
- **Bank adapter patterns**: per-bank circuit breaker, timeout budget (leave the bank, don't let
  it leave you), and idempotent status queries for reconciliation — you do this at PhonePe
  (CDN-edge retry coordination has the same shape: scope what you retry, never replay non-safe ops)

## Phase 8: Why Kafka in this design (the "why that queue" follow-up)

The fundamental difference, one paragraph: **RabbitMQ is a message broker** — it routes individual
messages to consumers and deletes them once acknowledged; the broker owns delivery. **Kafka is a
distributed log** — messages are appended to an immutable, partitioned, time-retained log;
consumers track their own offset; the log IS the database. Every trade-off falls out of that.

Why Kafka here:
- **N independent consumers of the same stream**: fraud scoring, notifications, analytics,
  warehouse sync. RabbitMQ needs a bound queue per consumer and broker-side duplication; Kafka:
  one log, each consumer group reads independently at its own pace.
- **Replay = reconciliation backstop**: re-read raw txn events to rebuild state. Impossible in
  RabbitMQ (acked messages are gone). In fintech "I can replay the source of truth" is an audit
  requirement.
- **Consumer-down durability**: fraud service offline 2 hours → resumes from its offset, nothing
  lost.
- **Per-account ordering**: `partition key = account_id` → one account's entries land on one
  partition in order. Caveat to state: order is per-key, not global; global order = single
  partition = no parallelism — name the trade, pick per-key.
- **Where RabbitMQ would still fit**: per-request side-tasks with rich routing (regional SMS
  providers with fallback, priority queues, delayed messages — routing is RabbitMQ's strength).
  "Kafka as event backbone + RabbitMQ for ops-style task queues" is a principled hybrid, scores
  well when the split is justified like this, not fashion.

**Delivery semantics** (asked in every queue conversation): at-most-once = ack before processing
(may drop); at-least-once = ack after processing (may duplicate — a fact of life, not a
misconfiguration); **exactly-once delivery is a myth — exactly-once EFFECT is engineering**:
at-least-once delivery + idempotent consumers deduping by key. "I built exactly that at PhonePe
for financial endpoints" is the strongest available answer to this question. Kafka transactions
only cover Kafka→Kafka consume-transform-produce flows, not side-effects like DB writes.

**Outbox pattern** (volunteer this unprompted — strong senior signal): the dual-write problem —
committing to Postgres and publishing to Kafka are two systems; a crash between them = lost or
phantom event. Fix: write the event to an outbox table in the SAME DB transaction as the state
change; a CDC relay (Debezium) or poller publishes to Kafka. This is the pattern for txn events
here.

**Poison messages**: consumer fails on a malformed event forever → RabbitMQ: dead-letter exchange
after N retries (built-in); Kafka: retry topic + dead-letter topic (build it yourself — the cost
of the dumb broker).

## Phase 9: Numbers you should be able to defend

- Postgres on a big box: comfortably 5–20K simple TPS; payment writes are small row inserts →
  a single primary handles UPI-peak TPS until sharding by account
- Sharding trigger: write TPS > ~10K sustained OR working set > RAM OR per-shard contention on
  hot merchants (the real trigger first — a single merchant's account row IS the hot key)
- Hot merchant fix: **sub-account fan-out** (merchant has N ledger sub-accounts, credits round-robin,
  balance = aggregate) — the celebrity-key answer, applied to money

- Hot merchant fix: **sub-account fan-out** (merchant has N ledger sub-accounts, credits round-robin,
  balance = aggregate) — the celebrity-key answer, applied to money

## Phase 10: Sub-account fan-out in depth (how hot-merchant lock contention is actually solved)

### The problem, precisely

With `SELECT ... FOR UPDATE` on the account row, the lock is taken on **debits AND credits** —
both write a ledger entry against the same account row (and its running-balance column).

- **Personal account**: the only writers are the same user's devices. A person makes one payment
  at a time → the lock is held for microseconds, contention ≈ 0. **The lock design is already
  correct for 99.9% of accounts — say this first; the problem is not locking, it's ONE specific
  key shape.**
- **Merchant account (the hot key)**: a big merchant — IRCTC, a fuel-station chain, a top
  e-commerce merchant — takes credits from thousands of P2M txns/sec, all hitting ONE account row.
  Every credit serializes behind every other credit AND every debit (merchant payouts/settlements).
  Lock wait queue explodes, connections pile up holding locks, and the whole payment path for
  that merchant degrades. This is the celebrity-key problem wearing a suit.

Key insight to state: **horizontal scaling doesn't help** — the contention is on a single row;
adding app servers or DB shards adds traffic TO the hot row, not capacity. The only fixes change
the *key shape*.

### The fix: shard the account, not the database

Give the merchant N ledger sub-accounts (`merchant:{id}#0 … merchant:{id}#N`):

```
ledger(account_id, seq, amount_delta, txn_id, ...)
   account_id ∈ {merchant:123#0, merchant:123#1, ... merchant:123#15}
```

- **Credits round-robin** (or hash by txn_id) across sub-accounts → 16 sub-accounts = 1/16th the
  per-row lock contention. N is a knob; grow it with merchant volume.
- **Reads aggregate**: balance = SUM over sub-accounts (cheap: N small, and the running-balance
  columns are per sub-account). For hot reads, maintain a merchant-level **balance_cache** updated
  async from the credit path — it's display-only, so slight staleness is consequence-free (same
  "display-only stale is fine" rule as the balance cache in the follow-ups).
- **Debits (payouts/settlement to the merchant's bank)**: two options —
  1. aggregate-lock briefly (take locks on all N sub-accounts in sorted order — the standard
     multi-lock ordering rule to avoid deadlock), compute sum, debit across, release; or
  2. (better) payouts are batch settlement anyway — drain sub-accounts one at a time, each an
     independent small txn. Payouts are not latency-sensitive; credits are. Optimize for credits.
- **What each individual credit looks like**: pick sub-account (round-robin counter), row-lock
  THAT row, insert ledger entry + update running balance. No credit ever waits on another credit's
  merchant row — only on the ≤1/N chance of hitting the same sub-account.

### Why this is the celebrity-key answer

It's structurally identical to fixing a hot cache key or hot Kafka partition by replicating /
spreading the key — except here the spread must preserve **correctness**: money can't be created
or destroyed by the split. The invariant that makes it safe: **the SUM over sub-accounts is the
truth; each sub-account is a shard of the ledger, not a separate account.** No funds can leak
because every debit/credit is an append to SOME shard, and the aggregate is conserved.

### Trade-offs to state out loud

- **Complexity tax**: reads need aggregation (or an async cache); payouts need the multi-row
  protocol. Only apply to merchants above a contention threshold — don't fan out 400M personal
  accounts (they don't need it; YAGNI applies to money too).
- **Per-account sequencing**: (account_id, seq) uniqueness is now per SUB-account — global
  ordering per merchant is traded for throughput. Same trade as Kafka per-key partitioning:
  per-key order, not global order. Name the trade, pick it deliberately.
- **Alternative — Redis buffer then batch flush** (the "merchant credit buffer"): accumulate
  credits in Redis (INCR on merchant key), flush to the ledger in batches every X ms or N entries.
  Fewer row writes, but introduces a durability window and a reconciliation dependency — you're
  now holding money state in Redis. Sub-account fan-out keeps everything in the ACID DB. In an
  interview, present fan-out as the default and the buffer as the "if credits are 50K+/sec even
  after fan-out" escalation.

### Worked example (say this on the board)

Merchant "BigMart", 4 sub-accounts, ledger rows `(account_id, seq, delta, running_balance, txn_id)`,
account_ids `bigmart#0…#3`. Opening balances all 0; **true balance = SUM = 0**.

8 customers pay ₹100 each, credits round-robin:

| account_id | seq | delta | running_balance | txn_id |
|---|---|---|---|---|
| bigmart#0 | 1 | +100 | 100 | T1 |
| bigmart#1 | 1 | +100 | 100 | T2 |
| bigmart#2 | 1 | +100 | 100 | T3 |
| bigmart#3 | 1 | +100 | 100 | T4 |
| bigmart#0 | 2 | +100 | 200 | T5 |
| bigmart#1 | 2 | +100 | 200 | T6 |
| bigmart#2 | 2 | +100 | 200 | T7 |
| bigmart#3 | 2 | +100 | 200 | T8 |

Balance = 200×4 = **₹800** ✓ (8 × ₹100). Without fan-out, T1–T8 serial Single-file on ONE row;
with 4 sub-accounts T1–T4 run in parallel (different rows). Throughput ×4.

**Payout of ₹500** — two ways:
- *(a) Sorted multi-lock (online)*: `SELECT ... FOR UPDATE WHERE account_id IN (#0..#3) ORDER BY account_id` (fixed sorted order = deadlock impossible), check SUM=800 ≥ 500, debit 125 from each in one txn. After: 75×4 = ₹300 ✓.
- *(b) Drain lazily (batch — the production choice)*: payout is nightly settlement, not latency-sensitive. Drain #0 fully (−200 → 0), then #1 (−200 → 0), then #2 (−100 → 0), leaving #3 at 200. Four independent small txns, one lock at a time. Total 300 ✓.

**Correctness invariant, concretely**: every rupee entered through exactly one sub-account and leaves through one; `SUM(running_balance)` is conserved at every instant. No row ever knew the whole story — the aggregate is the truth.

**Seq caveat, concretely**: T5 (seq 2 on #0) and T6 (seq 2 on #1) are both "second" on their shard — "BigMart's 5th transaction" is ambiguous. You traded global statement order for 4× throughput; `created_at` gives approximate order. Same trade as Kafka per-key partitioning.

### The 30-second interview version

"Row locks serialize a merchant's credits against one account row — that's a celebrity key. I
don't shard the DB, I shard the ACCOUNT: N ledger sub-accounts, credits round-robin, balance is
the aggregate. Contention drops by N without giving up ACID — each sub-account is still a
row-locked ledger. Payouts aggregate in sorted lock order or drain lazily since they're batch
anyway. Reads get an async aggregate cache because display staleness is consequence-free."

## Interviewer follow-ups to prep

1. "Money debited, payee not credited" → saga stuck in debit-done; reversal job within T+1; the
   user sees a pending reversal in mini-statement. Full answer, confidently.
2. "Where does the transaction ID live end-to-end?" → generated at the gateway, persisted at txn
   creation, propagated through the saga, used as the idempotency key at EVERY layer — same key
   through your system AND through NPCI/bank.
3. Balance check at 2K TPS" → Redis cache with write-through on commit + short TTL; stale read bounded and consequence-free (display-only)
4. "Why not microservices per payment type?" → the money path is ONE service (saga needs to see
   all steps; distribute and you buy 2PC back through the network); fan out AROUND it (fraud,
   notif, analytics), not through it.
5. "Splitwise variant" → the same ledger with per-group accounts: simplify owes ledger entries to
   net against per-pair balances (debt simplification = min cash flow, a graph problem — mention
   the algorithm; they ask this variant a lot).
