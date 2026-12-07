# Design Dropbox / Google Drive (Cloud Storage & Sync)

The file-sync question. Two distinct problems stacked: **block storage (chunk, dedupe,
immutable blobs — an object-store workload) and the sync engine (who changed what, and how
every device converges).** The sync engine is the interesting half and it's event-sourcing +
delta + conflict resolution — closer to whatsapp.md's delivery machinery than most people
expect. And the dedupe math is the estimation phase's party trick.

## Phase 1: Requirements (scope deliberately)

- Functional v1: upload/download files, **sync across a user's devices**, share (link,
  folder). v2: versioning/history, offline edits + reconnect sync (the hard one — scope
  but name it), selective sync, large files (multi-GB).
- Non-functional: **sync latency < seconds** for small files; uploads resumable (mobile
  networks die mid-GB); eventual consistency across devices (explicit: two devices may
  briefly disagree — last-writer-wins with history retained); no data loss ever (unlike
  a cache — this IS the source of truth; state the contrast explicitly).
- Scale: 500M users, 1.2B files saved/day (Dropbox's published number), ~10KB-10GB per file.

## Phase 2: Estimation (the dedupe math is the star)

- 1.2B uploads/day × ~1MB average ≈ 1.2PB/day of naive storage. Before a single byte hits
  S3, chunk into 4MB blocks and SHA-256 each block → block-level dedupe. Common files
  (installers, shared PDFs, the same deck edited in one place) collapse hard — Dropbox
  published 1:1.1 dedupe on user data early on; internal dedupe is far higher. Say the
  shape: **dedupe before durability is a 10-90% cost lever — the numbers move the
  business.**
- Metadata: 1.2B files/day × 500B (path, size, versions, ACLs) = 600GB/day of metadata —
  a real database problem, unlike the blobs.
- Throughput: 1.2B uploads/day ≈ 14K/s average, 50K+ peak. Blob storage absorbs it; the
  metadata DB and notification fan-out are the systems you actually design.

## Phase 3: The skeleton

```
UPLOAD (write path)
  Client: chunk file → 4MB blocks → SHA-256 each → ask server "which blocks exist?"
     (dedupe by content hash — first trick)
     → upload only missing blocks → commit: file metadata + block list → metadata DB
     → version = new immutable block-list snapshot (event log)

STORAGE
  Block store: content-addressed blobs (hash → block), immutable — object store.
  Metadata DB: (user, path → block list, versions, ACLs) — sharded relational.

SYNC (the fan-out engine)
  Metadata commit → event (user, path, rev) → per-device sync queues (whatsapp.md shape)
  → each online device pulls deltas (changed block lists + new blocks) → converges
  → offline device: push notification on reconnect → drain from high-water mark

DOWNLOAD (read path)
  metadata first (block list) → fetch blocks by hash (CDN/cacheable, immutable)
  → client reassembles; identical block fetched once even if in 10 files (dedupe again)
```

**Key move**: blocks are immutable and content-addressed → the entire blob tier is
perfectly cacheable (CDN, edge, client-side block cache) and dedupable. Say "immutability
is what makes every layer after it cheap" — that's the architectural sentence.

## Phase 4: Deep dives

**1. Chunking + dedupe — where the money is.**
- Fixed 4MB chunks: simple, but one byte inserted at file start shifts EVERY chunk
  boundary → zero dedupe between versions of the same evolving file.
- **Content-defined chunking (CDC)**: cut boundaries at content fingerprints (rolling
  hash, e.g. Rabin) → boundaries stick to content → v2 of a doc shares ~most blocks with
  v1. This is the answer that shows you understand WHY dedupe ratios are high. Name
  Rabin fingerprinting, one sentence, move on.
- Per-user vs global dedupe: global = max savings but cross-tenant timing attacks
  (upload a file, see "already exists" → proves another user has that file — Dropbox
  actually had this as a real consideration; mention it as a security boundary, that's
  the senior version of this point). Your SHA-256 body fingerprinting at PhonePe is
  literally this pattern on requests — transplant the story.

**2. The metadata DB — the actual database design.** Per-user file tree (paths, block
lists, revision numbers) — shard by user_id, no cross-user queries on hot paths.
Write pattern: small, frequent, must be transactional per file-commit (file → block list
must commit atomically). The blob store is the dumb tier; THIS is where consistency lives.
Hot user (syncing 100K files) → per-user partition = the account-sharding pattern from
payments-upi.md; say it — one user = one ledger = one file tree, same sharding logic.

**3. Sync engine = per-device ordered queues.** Every device has a high-water mark
(last synced revision per user); sync = "give me everything since rev N" (delta log) —
this is EXACTLY the GoRedis PSYNC shape you implemented: snapshot + replay the tail, and
partial resync after brief disconnects instead of full re-listing. Say those words. Sync
notification: websocket/push to online devices, notification service machinery for the
wake-up.

**4. Conflicts — same file edited on two offline devices.**
- Detection: per-file revision numbers; two commits on same base rev = conflict.
- Resolution options (state them as a ladder): last-writer-wins per file (simple, loses
  one edit); rename-and-keep-both ("report v2 (conflicted copy from laptop)"); merge for
  mergeable formats (text). Dropbox: conflicted copies. Choose deliberately, state the
  user-visible consequence.
- The systems framing: sync is a **per-user event log, and conflict policy is a product
  decision layered on a log — the log is the engineering, the policy is the product.**

**5. Large files + resumable uploads.** Multipart resumable (session token + part
numbers, TUS-style protocol), client retries only missing parts — your CDN retry-scoping
discipline, miniaturized. Backpressure: client-side upload pacing (token bucket — your
production rate limiter again, on the client). Bandwidth economics: uploads are raw
egress/ingress — dedupe is the only lever (already covered) plus upload compression.

**6. Versioning + retention.** Every commit = an immutable block-list snapshot; history
is nearly free (blocks shared across versions — CDC from point 1). Retention: 30 days of
history for free tier, longer paid — block garbage collection = refcount blocks across
all file versions; delete version → decrement → zero refs → delete blob. GC is a classic
batch job; mention liveness of in-flight uploads (don't GC what a commit might still
reference — two-phase: tombstone, grace period, delete).

**7. Sharing + permissions.** ACLs on folders (owner/editor/viewer), enforced at the
metadata layer; link-sharing = capability token. The permission check rides the metadata
path, never the block path (blocks are content-addressed; a leaked hash doesn't grant
access — hashes are not capability tokens, the metadata layer is the gate). Encrypted
at rest; E2E if enterprise tier (metadata gets thinner — server can't dedupe E2E
content! state that trade-off, it's a beautiful tension: **E2E privacy vs storage
economics — pick per product tier.**)

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| CDC chunks (~4MB avg) | Fixed chunks | Cross-version dedupe survives edits; the whole cost model depends on it |
| LWW + conflicted copies | Merge / CRDT | File formats aren't mergeable; keep both + let the human decide |
| Per-user metadata shards | Global tree | One user = one shard (payments account pattern); no cross-user hot path |
| Immutable content-addressed blocks | Mutable files | Dedupe + caching + versioning all fall out of immutability |
| Server-side dedupe | E2E encryption | Storage economics vs privacy — a tier decision, say it as such |

## End-to-end flow diagram

```
════ UPLOAD A FILE (laptop) ════

  Client: chunk (CDC, ~4MB) → SHA-256 each block
    ──"have blocks {h1..h9}?"──▶ Metadata service
    ◀─"missing: h3, h7"  (dedupe: 7 blocks never re-uploaded)
    ──upload h3, h7 (resumable multipart)──▶ Block store (object store, immutable)
    ──COMMIT {path, [h1..h9], parent_rev}──▶ Metadata DB (atomic per user)
        └─ event (user, path, rev+1) → sync engine

════ SYNC TO OTHER DEVICES ════

  Sync engine: per-device queue + high-water mark
    online phone: push wake → "deltas since rev N" → new block lists
      → fetch missing blocks by hash (immutable → cacheable anywhere)
      → reassemble file; ack rev N+1
    offline tablet: queues; on reconnect, push → drain tail
      (partial resync — same shape as GoRedis PSYNC, and you can say so)

════ CONFLICT (two offline devices edit the same file) ════

  Both commit on same parent_rev → detected at metadata service
    → policy: keep both, one renamed "(conflicted copy from laptop)"
    → both devices converge to seeing both files; human decides

════ ASYNC ALWAYS ════

  Block GC: refcount across versions → tombstone → grace → delete
  Events → analytics (storage forecasts, dedupe ratios), abuse detection
```

**Framing sentences**:
1. "Immutability is the load-bearing decision: content-addressed immutable blocks make
   dedupe, caching, versioning, and resumable sync all fall out of one choice."
2. "Sync is a per-device event log with a high-water mark — snapshot plus replay the
   tail, the exact replication shape I implemented in GoRedis's PSYNC."
3. "Conflict resolution is a product policy layered on an engineered log: the log
   guarantees convergence, the policy decides what users see — keep those separate."

## Interviewer follow-ups to prep

- "1-byte change in a 1GB file — what transfers?" (CDC: one chunk + metadata ≈ 4MB, not
  1GB — the whole point of content-defined boundaries)
- "Same 2GB video uploaded by 1M users?" (Block-level global dedupe: stored once; but
  security: dedupe oracle — restrict cross-user dedupe or confirm-then-dedupe)
- "Metadata DB is huge — how do you scale it?" (Shard by user; no cross-user queries;
  the account-sharding pattern; hot-user throttling from your rate limiter file)
- "Sync storm: user moves a folder with 100K files" (Batch commits, one event per folder
  move; per-user backpressure — the queue-depth gauge from notification.md)
- "Why not rsync-style delta encoding?" (Byte-level deltas work too — chunk dedupe is a
  simpler approximation of the same goal; mention rsync's rolling-hash lineage: same
  Rabin idea, different layer)
