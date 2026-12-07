# Design ChatGPT / a RAG System (LLM Serving + Retrieval-Augmented Generation)

The biggest new entrant in 1-2 YOE loops. Even backend roles now get "design ChatGPT" or
"design a chatbot that answers from our docs." The skeleton is small; the round is won on
**inference economics (GPU is scarce and slow), streaming UX, RAG chunking/retrieval
quality, and the eval/guardrail layer.** You have an unfair advantage: you're building an
AI agent at work — tell that early, this file tells you where.

Two versions — know which you're being asked:
- **Pure LLM chat** (ChatGPT): serving a model conversationally (history, context window,
  streaming, tool use).
- **RAG over a private corpus** (enterprise docs bot, "chat with your PDFs"): retrieval +
  generation. More common in interviews for backend folks because it has classic-systems
  bones (ingestion, indexing, cache, gateway).

## Phase 1: Requirements (scope deliberately)

- Functional v1: user asks a question, system answers grounded in the company's documents,
  with citations; chat history; streaming output. v2: multi-turn RAG, tool calling /
  agentic actions, image inputs. Scope v1 + citations — citations force the honesty of the
  retrieval design.
- **Non-functional — the numbers that ARE the problem**: p50 first-token latency ~1s,
  500-2000 tokens/sec decode (rate of a GPU, not a CPU); GPU cost per query is the
  dominant line item; **p95 request duration can be 30s+** — every timeout, LB, and
  gateway default in the system is wrong for this shape (say this — it's the
  systems-engineer observation interviewers want from a backend candidate).
- Correctness is not guaranteed — it's *engineered down*: hallucination rate, grounding
  rate (did the answer cite real passages?), eval suite. Availability: degrade to "no
  answer" rather than a lie; never hang.

## Phase 2: Estimation

- 10M DAU × 10 questions/day = 100M queries/day ≈ 1.2K QPS average, 5K+ peak.
- Each query: ~1 retrieval (vector search over ~100M chunks, top-k=10) + 1 LLM call
  (~1K input tokens, ~500 output tokens).
- GPU math — do it out loud, it's the estimation phase's win: one modern accelerator
  decodes ~2-4K tok/s aggregate for an 8B-class model. 5K QPS × 500 output tokens =
  2.5M tok/s → **~1000+ GPU replicas just for decode**, plus batching overhead. The
  point to make: **LLM serving is a capacity-planning problem (batching, quantization,
  smaller models) more than a cleverness problem.**
- Embeddings: 100M docs × ~20 chunks × ~1.5KB vector ≈ 3TB vector index (at 768 dims,
  fp32 — halve with fp16). HNSW needs RAM; IVF/disk-backed variants trade recall for cost.

## Phase 3: The skeleton (RAG version)

```
INGESTION (offline, async)
  Docs (PDFs, wikis, tickets) → extract → clean → chunk (~300-800 tokens,
  overlap ~15%) → embed (batch model) → vector DB + keyword index (both)
  → metadata (source, freshness, permissions)

QUERY (online)
  User ──▶ LLM Gateway (auth, rate limit, model routing, cache, budget)
    → Query service:
        ├─ chat history + query → rewrite (standalone question, hyde optional)
        ├─ RETRIEVE: vector ANN top-k + BM25 keyword top-k → hybrid merge + rerank
        ├─ prompt assembly: system + retrieved chunks (cited) + history + question
        └─ LLM call → STREAM tokens → user (SSE)
                       └─ post: citation check, moderation, log for evals

ASYNC ALWAYS
  All (query, retrieved, answer, user feedback 👍👎) → events → eval suite,
  bad-retrieval mining, index freshness, cost telemetry
```

**Key move**: the gateway is your familiar API-gateway work (rate limiting, caching,
failover — you've built all of it) with one new tenant: **streaming responses and long
requests**. Everything else is a pipeline around a slow, expensive function call.

## Phase 4: Deep dives

**1. Chunking — where RAG quality is actually decided.** Too big → diluted embeddings and
context waste; too small → orphaned fragments without context. 300-800 tokens with ~15%
overlap is the sane default; structure-aware chunking (headers, sections, code blocks)
beats fixed windows — a PDF's paragraph isn't a semantic unit. This is THE answer that
separates people who've built RAG from people who've read about it. You have the AI-agent
project — use a real observation from it.

**2. Hybrid retrieval + reranking.** Pure vector search misses exact terms (error codes,
API names — "ERR_CONN_1024" doesn't have "semantic neighbors"); pure keyword misses
paraphrase. Production answer: both (ANN top-50 + BM25 top-50) → merge (RRF: reciprocal
rank fusion) → cross-encoder **reranker** over top-50 → top-5 to the prompt. Two-stage
cheap-then-expensive AGAIN (candidates→rank from netflix-youtube.md, typeahead.md —
same shape everywhere; point that out in the interview, it's a pattern, not a coincidence).
HNSW vs IVF: HNSW = best recall/latency, RAM-hungry, slow incremental adds; IVF = cheaper,
disk-friendly, retrain centroids on drift. Answer by corpus size + update rate.

**3. Serving economics — the backend candidate's home ground.**
- **Continuous batching**: pack many concurrent decode streams into one GPU batch; without
  it, GPU utilization is tragic. Name it.
- **KV cache**: decode reuses attention state per conversation prefix; prefix caching makes
  multi-turn cheap (same system prompt cached across queries — the hot-key insight from
  GoRedis, applied to attention).
- **Quantization** (fp16 → int8/int4): ~2-4x throughput for small quality cost.
- **Model routing**: small model first, escalate on complexity/difficulty — your Arbiter
  rule-engine thinking (deterministic routing rules) applies verbatim.
- **Semantic cache**: embed the query, if a near-duplicate was asked (cosine > 0.97), serve
  the cached answer — huge cost cut on FAQ-shaped traffic, with a staleness/answer-drift
  trade-off you must state (same stale-while-revalidate judgment as CDN caching).

**4. The streaming + long-request transport problem.** 30s+ responses: browser timeouts,
LB idle timeouts (many default 60s — "check every default," it's the ops-senior line),
no server-side buffering of the stream (SSE/chunked), retries must be token-safe
(idempotency: a retried chat request re-generates and double-bills — cache by
conversation+message idempotency key; your SETNX+TTL pattern, transplanted).
Backpressure: when GPU queue grows, gate at the rate limiter — you've literally built
this story (token bucket throttling, 70% RU reduction): say "the GPU fleet is the scarce
resource, my rate limiter protects it, same as the DB."

**5. Hallucination containment — degradation with a straight face.**
- Grounding: instruct "answer only from context, cite chunks"; verify citations exist
  post-generation; refuse on weak retrieval ("I don't have enough information" — a
  designed answer, not a failure).
- Guardrails: moderation on input AND output; PII scrubbing before logging (you live
  this in payments — compliance instinct is your unfair advantage here).
- **Evals — the part most candidates skip**: golden Q&A set, retrieval precision/recall
  metrics (did the right chunk make top-k?), LLM-as-judge for groundedness, regression
  suite runs on every prompt/model/index change. One line: "the eval suite is the build
  CI for a probabilistic system."

**6. Context window management.** History + retrieved chunks + system prompt must fit
(and cost). Strategies: truncate oldest, summarize history when long, cap retrieved
tokens. Multi-turn RAG nuance: follow-up questions need query rewriting ("what about
pricing?" → standalone question using history) — miss this and retrieval breaks on the
second turn; volunteering it signals real RAG experience.

**7. Permissions & multi-tenancy — the silent enterprise killer.** Retrieval must filter
by the USER's document permissions — filter at query time (metadata filter in vector search),
not post-retrieval (leaks via prompt) and not by reindexing per tenant. One sentence in
the interview, instantly credible if the loop is an enterprise.

## Trade-offs to surface

| Decision | Alternative | Why |
|---|---|---|
| Hybrid (ANN+BM25) + rerank | Pure vector | Exact terms + paraphrase both covered; rerank fixes precision at the last mile |
| Small-model-first routing | One big model for all | Cost 5-10x; most queries are easy |
| Semantic cache with staleness | Always regenerate | FAQ-heavy traffic saves most spend; drift is the accepted cost |
| Chunk 300-800 tok, structure-aware | Fixed window / whole doc | Retrieval precision; context economy |
| Refuse on weak retrieval | Always answer | A confident wrong answer is a product failure; "I don't know" is a feature |

## End-to-end flow diagram

```
════ INGESTION (offline) ════

  Docs → extract/clean → structure-aware chunks (300-800 tok, overlap)
    → embed (batch) → vector DB (HNSW/IVF) + BM25 index + metadata
    (permissions, freshness, source) — permission-filtered at QUERY time

════ QUERY (online, first token ~1s, total ~5-30s) ════

  User ──▶ LLM Gateway ──(auth, token-bucket rate limit, semantic cache check)
     │  cache hit (cosine > .97) ──▶ stream cached answer (cheap path)
     ▼
  Query service:
    rewrite query w/ history → hybrid retrieve (ANN top-50 + BM25 top-50)
    → RRF merge → reranker → top-5 cited chunks
    → prompt: system + chunks + history + question
    → LLM (continuous batching, KV/prefix cache, quantized, routed small→large)
    → SSE stream to user
    → post-stream: citation verify, moderation, log (query, retrieved, answer)

════ ASYNC ALWAYS ════

  Events → eval suite (retrieval precision, groundedness, LLM-as-judge)
  Feedback 👍👎 → bad-retrieval mining → chunking/retrieval fixes
  Cost telemetry → routing + cache tuning (the GPU fleet is the budget)

════ DEGRADATION ════

  GPU queue deep → rate limiter gates (protects the scarce resource)
  Weak retrieval → refuse with "not enough info" (by design, not by failure)
  Model down → fallback model tier; never hang past a hard deadline
```

**Framing sentences**:
1. "An LLM system is a classic distributed system wrapped around one slow, expensive,
   non-deterministic function — the engineering is gateway, cache, batching, and evals."
2. "Two-stage retrieval — cheap recall (ANN+BM25) then expensive precision (reranker) —
   is the same candidates-then-rank shape as every feed/recommendation system I've designed."
3. "The eval suite is CI for a probabilistic system: retrieval precision and groundedness
   regressions must block prompt, model, and index changes."

## Interviewer follow-ups to prep

- "Answer is right but cites the wrong passage" (Grounding eval + citation verification
  post-stream; reranker usually the fix — retrieval was fine, ranking wasn't)
- "Fresh doc added — when is it answerable?" (Index freshness SLA; incremental vector adds
  (HNSW add is slow-ish — say it); BM25 is near-instant; per-source freshness budgets)
- "1B queries/day, cost?" (Routing + semantic cache + prefix caching + batching + quantized
  small models; do the GPU math live — you did it in Phase 2)
- "Multi-turn: 'and for the enterprise tier?'" (Query rewrite against history; re-retrieve
  per turn; context manager trims old turns)
- "Why not fine-tune instead of RAG?" (Knowledge freshness — RAG updates per-doc, fine-tune
  is frozen + expensive + unauditable citations; fine-tune is for style/format, retrieval
  for knowledge — SAY both, it's a real decision, not a religion)
- "Agentic version — search, call tools, act?" (Loop with tool calls; add: step budget,
  sandboxing, human approval at side-effect boundaries — payments instincts: idempotent
  actions, replay protection)
