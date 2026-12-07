# Design WhatsApp (Real-Time Chat)

The delivery-guarantees question. Chat looks like Twitter-lite but the requirements invert:
**every message must arrive exactly once, in order, across flaky mobile networks, with the
sender and receiver offline at arbitrary times.** The whole design hangs on one idea — the
message queue as the unit of delivery — plus the device-pair sync problem. For you
specifically: this is the idempotency/dedupe pattern from payments-upi.md in a different
costume, minus the money.

## Phase 1: Requirements (scope deliberately)

- Functional v1: 1:1 chat, delivery receipts (sent ✓ / delivered ✓✓ / read ✓✓ blue), online
  presence (typing, last-seen). v2: groups, media, end-to-end encryption. Scope v1 + groups
  (the fan-out twist) — say E2E is a crypto layer that mostly doesn't change the system
  design (server stores ciphertext), state it in one line and move on.
- **Non-functional, the actual problem**: delivery is at-least-once infrastructure with
  client-side dedupe to reach effectively-once. A message may be retried by a phone on a
  bad train connection 10 times; it must land once. Offline delivery: recipient's phone
  off for 3 days → message waits. Message order per conversation must hold.
- Availability over strong consistency (a chat app erroring is worse than a chat app
  delayed), but NO message loss, ever.

## Phase 2: Estimation

- 1B users, 60B messages/day ≈ 700K msg/s average, 2M+/s peak (NYE). Message ~100B-1KB;
  60B/day ≈ 6-60GB/day — trivial storage. Small writes, ENORMOUS fan-out of connections.
- **The real number: concurrent connections.** Say half the users are online-ish during peak
  → hundreds of millions of long-lived TCP/websocket connections. Connection state — not
  message throughput — is what shapes the fleet. This insight is the estimation phase's win.

## Phase 3: The skeleton

```
Sender phone ──▶ Chat gateway (websocket, sticky by user) ──▶ Message service
   msg = (conv_id, client_msg_id [UUID], sender_id, body, ts)
     ├─ dedupe: client_msg_id + sender_id (unique key)  ← idempotency key, your specialty
     ├─ append to conversation log (ordered store, conv_id partitioned)
     ├─ ack to sender: "✓ sent"
     └─ enqueue per-recipient delivery queues
            ▼
Delivery:  Push notification (phone offline/dead) + websocket push (online)
     recipient gateway ──▶ recipient phone ── acks ▶ "✓✓ delivered" routed back to sender
Read receipts: phone ──▶ "read up to msg_id N" ──▶ routed to sender ──▶ "✓✓ blue"
Presence: heartbeat ping/pong → last_seen store, typing = ephemeral fire-and-forget
```

**Core abstraction to say out loud**: every conversation is an ordered log, and every
recipient has a per-device delivery queue with a high-water mark (last delivered msg_id).
Delivery = pushing the queue tail up to the log head. Everything else is bookkeeping.

## Phase 4: Deep dives

**1. Message idempotency & exactly-once — your home turf.** Phone retries on flaky networks
by design. (sender_id, client_msg_id) unique key → INSERT dedupe. Identical to SETNX+TTL
Redis locks and SHA-256 body fingerprinting at PhonePe (payments-upi.md) — literally your
interview story transplanted: at-least-once transport + dedupe at the processing point =
effectively-once. Say this sentence; the interviewer will remember it. Volunteering WHY
(the phone can't know if the send worked — the ack may have been lost) shows you understand
the distributed-systems cause, not just the pattern.

**2. Ordering per conversation.** The log is per-conversation (conversation_id partitioned
→ single writer or per-partition serial number). Sequence number assigned at the message
service (server-side, monotonic per conversation) — NOT client timestamps (clock skew).
Receiver reorders by sequence number if needed. Tie to your GoRedis PSYNC/replid knowledge
if asked about how a strictly-ordered log works under the hood.

**3. The connection layer — websockets at hundreds of millions of devices.**
- Gateway fleet, stateless-ish; sticky routing via a user→gateway registry (or a pub/sub
  message bus between message service and the right gateway).
- Presence heartbeats at intervals (30s-5min by app state) — mobile means battery budget
  matters; piggyback acks on existing frames.
- **Multi-device**: one user = phone + laptop + tablet, each with its own delivery queue and
  high-water mark. A message is "delivered" when ALL devices ack — or per-device receipts
  (WhatsApp does per-device queues). Volunteer the multi-device problem — it's the modern
  version everyone lives with now.

**4. Offline delivery & push.** Phone offline → the per-device queue holds messages;
APNs/FCM push wakes the app → app connects → drains queue from high-water mark. The queue
is the interface between the realtime web and the offline world. Notifications and in-app
delivery are the same message, two transports.

**5. Groups — the fan-out twist.** Group of 100: one message → 100 delivery queues. This is
twitter.md fan-out with N≤~1000 (WhatsApp caps ~1024 members), so write amplification is
bounded and manageable — no celebrity-tier problem. Delivery receipts per group are
aggregated (sent to all / delivered to all / read counts) — one aggregated read-state
object per conversation, not 100 rows.

**6. Storage — the conversation log.** Per-conversation ordered log: KV (conversation_id +
seq → message) on a sharded store (Cassandra/DynamoDB-class; write-heavy, key-based access,
no joins — the textbook fit). Hot history cache for instant scroll-back (Redis per-conv
recent window). Full history: WhatsApp famously does NOT keep server history forever for
E2E chats — messages live on the devices; the server is a transient queue, not an archive.
That distinction (queue vs archive) is a senior framing: **the server's job is delivery,
not retention.**

**7. E2E encryption (one paragraph, know the shape).** Signal protocol: per-device key
pairs; server routes ciphertext blobs; delivery machinery is unchanged. The design impact:
server can't do search/read-receipts server-side — receipts are client-generated. Nothing
else in the architecture changes — say exactly this and move on.

**8. Read/delivery receipts as an inverse control plane.** Receipts are tiny, high-volume,
per-conversation state updates flowing the OPPOSITE direction of messages. Same websocket,
different message type, same dedupe (idempotent "read up to N" is naturally idempotent —
a monotonic high-water mark, no dedupe needed. POINT THIS OUT: read-state is idempotent by
construction — the receipts problem is easier than the messages problem).

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| At-least-once + client dedupe | True exactly-once protocol | Exactly-once across the wire is a myth; dedupe at the point of persistence is provable |
| Server-side seq numbers | Client timestamps | Clock skew breaks order; server-side single-writer per conversation |
| Server as queue, devices as archive | Server as archive | E2E + storage economics; retention is a policy choice — state it |
| Per-device delivery queues | Per-user single queue | Multi-device correctness; per-device high-water marks |
| Aggregated group receipts | Per-member receipts | 100-member groups × every message = receipt storm |

## End-to-end flow diagram

```
════ SEND A MESSAGE ════

  Sender phone (msg_id = client UUID, retry on ack timeout)
    ──websocket──▶ Gateway ──▶ Message service
       ├─ dedupe on (sender, client_msg_id) → skip if duplicate
       ├─ append: conversation log (conv_id, server_seq) ← ordering assigned here
       ├─ ◀── ack "sent ✓" (idempotent: retried sends get same ack)
       └─ enqueue per-recipient-device delivery queue

════ DELIVERY (per device) ════

  Device online:  gateway push ──▶ phone ── ack ─▶ "delivered ✓✓" → back to sender
  Device offline: FCM/APNs push wakes app → connect → drain queue from
                  device high-water mark → ack → ✓✓
  Phone shows:    ── "read up to seq N" ──▶ sender sees blue ✓✓
                  (monotonic high-water mark = idempotent by construction)

════ GROUP MESSAGE (N ≤ ~1000) ════

  Same path; fan-out = N delivery queues; receipts aggregated per conversation

════ PRESENCE ════

  Heartbeats over existing frames → last_seen store (eventual, minutes-stale OK)
  "typing…" = fire-and-forget ephemeral event, zero delivery guarantee

════ STATE TO KEEP ════

  Per conversation: ordered log (hot window cached)
  Per device: delivery queue + high-water mark (last delivered seq)
  Per conversation: read-state high-water marks per participant
```

**Framing sentences**:
1. "The server is a delivery machine, not an archive: ordered log + per-device queues with
   high-water marks, and everything else is bookkeeping."
2. "Effectively-once delivery = at-least-once transport + dedupe at the persistence point
   — the same pattern I run in production at PhonePe for financial retries."
3. "The connection fleet, not message throughput, is the scaling constraint — hundreds of
   millions of long-lived websockets are the real load."

## Interviewer follow-ups to prep

- "Message to a user online on 2 devices?" (Per-device queues; delivered when each acks or
  per-device receipts — state which and why)
- "Two messages race from one sender?" (Single server-side sequencer per conversation
  resolves it; client sees final order by seq, may reorder locally briefly)
- "Queue grows unbounded for a dead device?" (TTL on retention = policy; on device return,
  missed messages either still in queue (if within TTL) or fetched from the log via sync
  protocol — say the boundary honestly)
- "How do you handle a recipient's phone switching gateways mid-message?" (Registry
  handoff; queues are addressed to the user's device, not the gateway — gateway is
  replaceable plumbing)
- "Spam/abuse?" (Server can't read E2E content — metadata signals only: rate, graph
  anomalies, reports; your rate-limiter file applies to outbound message rate per sender)
