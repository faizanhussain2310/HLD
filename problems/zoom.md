# Design Zoom (Video Conferencing)

The realtime media question. Everything so far has been request-response or async; Zoom is
**continuous bidirectional low-latency streams between N participants** — a fundamentally
different shape. The round is won by knowing: (1) WebRTC/mesh vs SFU vs MCU, (2) the
control plane vs media plane split (your Hotstar instinct, inverted: tiny control plane,
enormous data plane), (3) how a meeting is created/joined/scaled. Audio/video quality on a
bad Indian mobile network is the empathy detail that wins Indian loops.

## Phase 1: Requirements (scope deliberately)

- Functional v1: create/schedule meeting, join via link, N-party (say up to 50) audio+video,
  screen share, mute. v2: recording, chat-in-meeting (whatsapp.md-lite), waiting rooms,
  breakout rooms, transcription.
- **Non-functional — the numbers that define the design**: end-to-end audio latency < 150ms
  (beyond ~300ms humans talk over each other — "satellite delay"), video is lossy-tolerant
  (a dropped frame is invisible; a dropped word is not — SAY THIS: audio and video have
  different sensitivity, different treatment), continuous sessions of 30-60+ min.
- Consistency: the meeting state (who's in, who's talking) must be strongly coherent
  enough for turn-taking, but media itself is fire-and-forget (UDP, no retransmit —
  late = lost, never replayed).
- Scale: most meetings are 2-10 people; the fleet cost is concurrent participants,
  not QPS.

## Phase 2: Estimation

- 1M concurrent meetings × ~4 participants avg = 4M concurrent streams (voice 64Kbps,
  video 1-2.5Mbps adaptive) → ingress + egress in the tens of Tbps across the fleet —
  but PER-MEETING it's tiny. The scaling unit is meetings, not bytes.
- SFU load per 4-person meeting: receive 3 uplink streams, send 3×3 downlinks ≈ ~12
  stream-relays; at 50 participants, 50×49 ≈ 2,450 downlinks from one meeting — this
  math is the argument for the architecture choice below. Do it on the board.

## Phase 3: The skeleton

```
CONTROL PLANE (tiny, fast, boring — design it in 5 minutes)
  Create meeting → meeting_id + join token (auth, TTL, waiting room)
  Join: reserve slot → media-plane assignment (which SFU region/node)
  Meeting state: participant list, mute, active speaker — small, replicated,
    strongly consistent enough (single coordinator per meeting)

MEDIA PLANE (the whole round)
  Clients ──DTLS-SRTP──▶ SFU (selective forwarding unit) ──▶ other clients
    each client sends ONE uplink (its best stream)
    SFU forwards each uplink to the other N-1 (no mixing, no decode)
    simulcast: client sends 3 quality layers; SFU picks per-receiver layer
  Signaling (websocket): join/leave, layer switching, active-speaker events
```

**Key move**: control plane and media plane have ~1000x different economics — control is
Kafka-less CRUD + presence; media is specialized UDP relay fleets placed near users.
Conflating them is the classic mistake; the split is the design.

## Phase 4: Deep dives

**1. Mesh vs SFU vs MCU — THE decision, derive it live.**
- **Mesh (P2P WebRTC)**: every participant sends to every other (N-1 uplinks each).
  4 people = fine; 10 people = 9 uplinks × 2.5Mbps from a phone — dead on arrival
  (uplink is the scarce resource on every network in the world). Mesh for 1:1 calls
  only — say "1:1 calls go mesh/direct (no server at all if NAT allows), 3+ go SFU."
- **MCU (mix)**: server decodes ALL streams, composites one, encodes, sends 1 downlink
  to each. N uplinks+downlinks per participant — but decode+encode+mix is CPU-brutal
  and everyone sees the same composite. Legacy/telecom pattern; know it, don't pick it.
- **SFU (forward)**: server receives and forwards WITHOUT decoding — no codec CPU, just
  packet relay. Each participant: 1 uplink, N-1 downlinks. Downlinks are cheap (they're
  the abundant direction). **The production answer.** Say the asymmetry insight out
  loud: "the network is asymmetric — uplink is scarce, downlink is abundant, and the SFU
  design moves the multiplication to the abundant direction."
- **Simulcast** (the SFU's power move): client encodes 3 versions (1080p/360p/180p) of
  itself simultaneously; SFU picks which layer each receiver gets — poor-network
  participant gets 360p, good one gets 1080p, no server-side transcode. This is how you
  survive "video calls on Indian mobile data." Connect it to ABR in hotstar.md /
  netflix-youtube.md: **same adapt-to-network idea, moved from the server's ladder to
  the client's uplink.**

**2. WebRTC — the stack in six sentences (know exactly this much).**
  Media over SRTP (encrypted), DTLS handshake, ICE/STUN/TURN for NAT traversal —
  most connections go direct-ish; TURN servers relay when NATs won't (the fallback relay
  is your own SFU anyway at 3+ participants). Signaling (WHO to connect to, SDP offer/
  answer) is YOUR choice — websockets to the control plane. Jitter buffers, packet-loss
  concealment, echo cancellation are client-side. This paragraph is enough — the
  interviewer wants architecture, not RFCs.

**3. Meeting lifecycle + control plane.** Create → meeting_id, auth tokens, scheduled
metadata (calendar-ish). Join → auth → waiting room / lobby rules → admission →
assignment to an SFU node: **geo-nearest with capacity headroom** (region assignment,
like CDN edge selection — your multi-CDN instinct transplanted: nearest-healthy with
failover). Meeting state (participant list, active speaker, mute) — small enough for a
single coordinator per meeting + replicated events to all SFU nodes and clients
(signaling bus). 50-person meeting on one SFU node; 300+ = distribute SFUs across nodes
for the same meeting (cross-node forwarding mesh — mention it as the scale ceiling).

**4. Active speaker + UI niceties.** Speaker detection: audio energy per uplink at the
SFU → signaling events → clients highlight. Simple, event-driven, 100ms-ish — a nice
concrete sub-design to narrate crisply.

**5. Failure modes — the media plane is chattier than you think.**
  SFU node dies mid-meeting: clients rejoin via control plane → reassigned → ~5-10s gap.
  Rejoin protocol = the resilience unit (meeting state survives; media re-establishes).
  Region assignment wrong (user on VPN): client measures RTT to 2-3 candidates, picks —
  measurement beats configuration, same lesson as multi-CDN.
  Bad-network participant: SFU drops their layer for others (simulcast), they get fewer
  downlinks or audio-only — **graceful degradation ladder: video layers → audio-only →
  nothing.** Present the ladder explicitly; it's the degradation-scenario answer
  JioHotstar-style loops probe for.
  Packet loss ≠ retransmit: late = dropped (UDP semantics). FEC/NACK within the codec's
  window; beyond it, concealment. One sentence, shows respect for the domain.

**6. Recording (v2 probe).** Recording = a headless participant that receives the
forwarded streams → composites/encodes (the ONE place MCU-style mixing exists) →
object store → media pipeline (netflix-youtube.md: transcode, thumbnail, storage).
Never on the live path; a separate fleet.

**7. Cost economics — the ops answer.** Media relay egress is the whole cost model;
simulcast reduces egress (send low layers to most), regional SFU placement reduces
backhaul, and idle SFU capacity re-shapes (meetings are bursty: 9am and 6pm peaks —
office-hours shaped traffic, unlike Hotstar's evening/event shape; say the contrast).

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| SFU (forward, no decode) | Mesh / MCU | Mesh kills uplink at N>4; MCU burns codec CPU; SFU multiplies downlink (abundant) |
| Simulcast (client sends 3 layers) | Server transcode | Adaptation without server CPU; poor networks get low layers |
| UDP fire-and-forget media | TCP retransmit | Late media is useless media; 150ms budget has no retransmit slack |
| Control/media plane split | One service | 1000x different economics, scaling and failure modes |
| Graceful degradation ladder (layers→audio-only) | Drop the call | Bad networks are the common case in India, not the exception |

## End-to-end flow diagram

```
════ MEETING SETUP (control plane) ════

  Host creates meeting ──▶ meeting_id + join tokens + schedule metadata
  Participant joins link ──▶ auth/waiting room ──▶ admission
    ──▶ SFU assignment: geo-nearest node with headroom
         (client probes RTT to candidates; measurement beats config)
    ──▶ signaling websocket: SDP offer/answer, ICE, join event

════ MEDIA FLOW (4-person meeting, steady state) ════

  Each client ──1 uplink (3 simulcast layers)──▶ SFU node
  SFU (no decode, pure relay):
    for each participant: forward the OTHER 3 uplinks,
      picking each receiver's layer (network-aware per downlink)
  Signaling events: active speaker (audio energy at SFU),
    layer switches, mute, join/leave
  Meeting state: single coordinator + replicated events to clients

════ DEGRADATION LADDER (bad network, by design) ════

  Congestion detected (REMB/transport-cc) ──▶ drop to lower layer
    ──▶ video off, audio persists ──▶ audio-only survivor
  Late packets = dropped packets (UDP); codec concealment covers the gaps

════ FAILURE ════

  SFU node dies ──▶ clients rejoin via control plane ──▶ reassign
    ──▶ ~5-10s gap; meeting state survived in control plane
  Recording: headless participant ──▶ composites ──▶ object store
    ──▶ media pipeline (offline, never on the live path)
```

**Framing sentences**:
1. "Media plane and control plane have thousand-fold different economics — the design is
   the split: boring CRUD and presence on one side, UDP relay fleets on the other."
2. "SFU beats mesh and MCU by putting stream multiplication on the abundant direction —
   downlink — and simulcast adapts quality per receiver without any server-side transcode."
3. "The 150ms conversational budget changes every instinct: late packets are dropped, never
   retransmitted; graceful degradation is a designed ladder, not an error state."

## Interviewer follow-ups to prep

- "1M concurrent meetings — how do you place SFUs?" (Geo-distributed fleet, capacity-based
  assignment, office-hours shaping vs Hotstar event shaping)
- "50-person meeting, one person on 2G?" (Simulcast: they receive 180p, their uplink is
  audio; others see them as low-res or tile-only — degradation per participant, not per
  meeting)
- "Why not serve video over HTTP/HLS like everything else?" (HLS latency = seconds of
  chunking; conversation needs < 300ms — the protocol follows the latency budget)
- "How does screen share differ?" (Content-type switch: sharp text needs keyframes and
  higher bitrate, no motion smoothing; same SFU path, different encoder config)
- "E2E encryption?" (DTLS-SRTP is already point-to-point encrypted; for E2E where the
  server can't see: keys negotiated out-of-band — Zoom E2E's actual design; SFU becomes
  an opaque relay — it already doesn't decode, so it's almost free — SAY that)
