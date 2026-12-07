# Design Google Sheets / Collaborative Editing (OT / CRDT)

The consistency question disguised as a productivity app. The entire interview lives in one
place: **two people edit the same cell at the same time — what happens?** Everything else
(sheets, formulas, sharing) is commodity CRUD. JioHotstar reportedly asks this one. Two
strong answers exist — Operational Transformation (Google's actual answer) and CRDTs
(modern answer) — and at 1-2 YOE you win by knowing the difference and the trade-off, not
by deriving algorithms on the whiteboard.

## Phase 1: Requirements (scope deliberately)

- Functional: multi-sheet grid, concurrent collaborative editing (the problem), formulas
  (`=SUM(A1:A9)` — recalc), sharing/permissions, version history. v2: comments, charts,
  offline editing with later merge (the hardest version — scope it out loud, it doubles the
  problem).
- **Non-functional: the collaboration contract.** Two editors typing in the same cell:
  no lost keystrokes, no locks for normal editing (per-character locking is unusable),
  convergence — everyone ends at the same document. Latency of seeing someone else's edit:
  ~100-500ms is fine (not a phone call).
- Scale: most sheets are tiny and edited by 1-5 people; the distribution is extreme (10^5
  rows × 10^2 cols × 10B sheets is the ceiling). Say this: **the hard problem is
  coordination, not throughput** — a handful of ops/sec/sheet, billions of idle sheets.

## Phase 2: Estimation

- 1B docs, 100M concurrently open, ops tiny (cell edit = key + value + revision ≈ 100B).
- Write QPS: 100M open docs × ~1 edit/sec while edited × maybe 10% actively edited =
  single-digit millions ops/sec — real but not extraordinary. The interesting scaling fact:
  **per-document coordination is per-document** — total QPS is sliced into millions of tiny
  independent coordination problems. This is what makes the problem tractable (and it's why
  the per-account lock pattern from payments-upi.md is the right mental model: partition,
  never coordinate globally).

## Phase 3: The skeleton

```
Client (local model of the sheet — optimistic local edits, zero-latency UX)
   ── op {(sheet_id, cell, insert/replace, payload, base_revision)}──▶
LB ──▶ Collaboration service
   ├─ per-document coordination point:
   │    doc_id hashed → exactly one owner node (single writer per doc — the payments pattern)
   ├─ op log: append-only ordered log per document (the source of truth)
   ├─ transform/merge against concurrent ops (the OT/CRDT part)
   └─ broadcast: fan-out transformed ops to all live collaborators over websocket
        ▼
Other clients apply remote ops to local model → converge

Storage: doc snapshots (object store / columnar) + op log (log-structured store)
Formulas: dependency graph per sheet → dirty-cell recompute (topological, incremental)
Offline (v2): local CRDT merge on reconnect
```

**Key move**: the client NEVER waits for the server to render your own keystroke — local
optimistic application, server reconciliation. (Same principle as the phone-first UX
everywhere else.)

## Phase 4: Deep dives

**1. Concurrent edit of one cell — the two real answers.**
- **Last-write-wins per cell** — the honest baseline. Sheets are cell-addressed (not
  character-stream like Docs): an "op" = (cell, value, revision). Two people type into A1 —
  one wins, one gets an "overwritten" flash. For most collaborative spreadsheet use, LWW is
  what actually ships. SAY THIS FIRST — knowing when you don't need OT is the senior move.
- **OT (Operational Transformation)** — Google's answer. Ops are transformed against
  concurrent ops so every site applies them in a different order but converges: op `O`
  meant for revision 3, arriving when the doc is at revision 7, gets transformed by ops 4-7
  before application. Requires a central sequencer (the per-doc coordinator): clients send
  ops, server assigns order, transforms, broadcasts. Google's Wave/Jupiter lineage.
- **CRDT** — the modern answer, and the one to show you know: make the data type itself
  commutative/merge-safe (e.g., each cell a register where the higher (timestamp, site-id)
  wins; text as sequence CRDT). No transformation — concurrent edits merge deterministically
  by construction. Costs: metadata per cell, and implementing sequence CRDTs is subtle
  (RGA/Yjs-style libraries, never hand-rolled). Enables offline merge (v2) for free.
- **The trade-off sentence to memorize**: "OT = simpler wire ops, needs a central
  sequencer; CRDT = heavier data, but no sequencer and offline-first falls out. For a
  spreadsheet — cell-addressed, mostly LWW-safe — I'd use per-cell CRDT registers, which
  are trivially correct, and only pay sequence-CRDT complexity in cell text editing."
  That last sentence is the 1-2 YOE differentiator: most candidates conflate Sheets with Docs.

**2. The per-document coordinator.** All ops for one doc go through one owner (hash of
doc_id → node; ownership via consistent hashing; failover moves the doc's coordination to
another node with the op log). Why: the sequencer/ordering problem collapses to
single-writer per doc — exactly the payments-upi.md account-locking pattern. Cross-doc
coordination doesn't exist. This is the answer to "how does this scale": per-doc, not
global.

**3. The op log + snapshots.** Source of truth = per-doc append-only op log (events,
replayable — you know event sourcing from the README list). Snapshot the doc every N ops
(reconstruction = snapshot + replay tail). Version history = the log itself; named versions
= markers. Formula recalc: cells form a DAG (A1 depends on B2:B9); edit marks dependents
dirty; recompute topologically. Cross-sheet + cross-client consistency of recalc: derived
data — deterministic recompute from the same base state, don't persist what you can derive
(eventually, caching for speed).

**4. Realtime fan-out.** Collaborators on a doc = a websocket group; ops broadcast to the
group (the whatsapp.md machinery: presence, fan-out, acks). Late joiner: current snapshot +
subscribe to ops from that revision. Same join-path as GoRedis PSYNC (snapshot + replay
tail) — say it; it's literally the replication pattern you implemented.

**5. Permissions/sharing.** ACL per doc (reader/writer/owner); enforced at the
collaboration service entry (NOT trusted from clients — clients are hostile by default).
Public link sharing = a token-grant path. The boring part; one sentence, move on.

**6. Offline editing (v2 probe — say the shape, don't design it).** Local edits accumulate
as CRDT ops; on reconnect, sync = merge (CRDT converges without a coordinator present).
This is where CRDT strictly beats OT (OT offline merge is a research project). One line:
"offline-first is why the industry moved to CRDTs."

**7. Why not just lock the cell while editing?** Answer it before asked: locks turn
collaboration into turn-taking; users hold locks and leave for lunch; and lock-state
broadcast has the same consistency cost as the ops themselves. Optimistic + merge beats
pessimistic + locks at human-edit scale — the same argument as flash-sale inventory vs
cart-holding, miniaturized.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Per-cell LWW / CRDT registers | Full sequence CRDT / OT | Sheets are cell-addressed; per-cell merge is trivially correct; only cell text needs sequences |
| Single coordinator per doc | Peer-to-peer merge (pure CRDT) | Simpler ops, centralized ordering; CRDT only if offline-first matters |
| Op log + snapshots as truth | Document state as truth | History, replay, late-join, audit — events again |
| Optimistic local edits | Server-confirmed edits | Zero-latency typing UX; reconciliation is the cost, accepted everywhere |

## End-to-end flow diagram

```
════ OPEN A SHEET ════

  Client ──▶ Collaboration service
     └─ snapshot at revision R + websocket subscription (ops > R)
     ──▶ local model; user types immediately (optimistic, never blocked)

════ EDIT A CELL (the whole game) ════

  Alice types in A1: local apply instantly, op → server
  Bob types in A1 at the same time: same
     ──▶ per-doc coordinator (doc_id → one owner node)
        ├─ assign sequence: op log append (revision N+1, N+2)
        ├─ merge policy: per-cell CRDT/LWW (higher (ts, site-id) wins)
        ├─ broadcast both ops (transformed/ordered) to all clients
        └─ every client applies both ops in log order → converged
  (formula engine: dependents of A1 marked dirty → topological recompute)

════ PERSISTENCE ════

  op log (append-only, per doc) — source of truth
  periodic snapshots every N ops — fast load; reconstruction = snapshot + replay tail
  version history = log markers; ACLs at the coordinator entrance

════ RECONNECT / OFFLINE (v2) ════

  offline: local ops accumulate (CRDT)
  reconnect: merge local ops against doc head — CRDT converges deterministically
  late joiner = snapshot + ops subscription (same path as reconnect)
```

**Framing sentences**:
1. "The hard problem is one sentence: two people, one cell, same second — everything else
   is commodity CRUD."
2. "A spreadsheet is cell-addressed, so per-cell last-write-wins CRDT registers give
   trivially-correct merge; I only pay sequence-CRDT complexity inside one cell's text."
3. "Coordination is per-document: one owner node per doc via consistent hashing — the
   same single-writer-per-account partitioning I use for payment correctness."

## Interviewer follow-ups to prep

- "10,000 collaborators on one sheet" (Pub/sub fan-out ceiling; read-mostly live viewers;
  write coordination unchanged — single sequencer; broadcast at scale is websocket-land)
- "Formula references a cell someone is mid-edit on" (Ops are atomic per cell; recalc
  runs per committed revision; intermediate states are always "some valid prefix" —
  spreadsheets are eventually recomputed, display converges)
- "Why not Google Docs-style OT?" (Character-stream docs need sequence OT/CRDT; cell grids
  don't — matching the conflict unit to the data's natural granularity is the design move)
- "Conflict where LWW is wrong?" (Two users each type into different cells but the two
  values are semantically inconsistent — merge fixes representation, not meaning; that's
  a product/UX problem (e.g., warning), not a systems problem — SAY this boundary)
- "Where do you store 10B sheets?" (Columnar snapshots in object storage + log tail;
  idle docs cost nothing beyond one snapshot)
