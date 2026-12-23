# F-04 — Upstox Live Polling Consolidation (Node.js In-Process Relay)

> **Branch:** `feat/upstox-live-polling-consolidation`  
> **Production Baseline:** `bc4599666290f85a56c0910adffe1b75a2c1bfed` (`production-release-v2`)  
> **Scope:** Node.js in-process Upstox REST consolidation only (cross-process Python/Node relay is `NOT IN SCOPE` pending separate Redis/PubSub architecture approval).

---

## 1. Full Upstox REST Caller Inventory

| Caller Module | Endpoint / Boundary | Trigger / Frequency | Previous Cache | New Shared Relay |
| --- | --- | --- | --- | --- |
| `src/lib/option-chain/canonical-snapshot.server.ts` | `v2/option/chain` (via `UpstoxOptionChainProvider`) | Funnel for 15 Node.js call sites below | None (every call hit Upstox) | **`SharedUpstoxRelayCache` (10s TTL + in-flight dedupe)** |
| `src/lib/option-chain/upstox-provider.server.ts` | `v2/option/contract` (`listExpiries`) | Called on **every** `fetchSnapshot()` (even when `expiry` was passed) | None | **`SharedUpstoxRelayCache` (300s TTL + in-flight dedupe)** |
| `src/lib/server-scheduler.server.ts` | `fetchCanonicalOptionChain()` | Daily `09:20 IST` snapshot (4 indices) | None | Protected by canonical 10s relay |
| `src/lib/options/oi-direction-scanner.server.ts` | `fetchCanonicalOptionChain()` | Every 20s (`ensureOiCollectorStarted`) | Per-symbol `flights` map only | Protected by canonical 10s relay |
| `src/lib/market-data/liquidity-heatmap.server.ts` | `fetchCanonicalOptionChain()` | Every 120s (`liquidityTimer`) | Per-asset `pending` map only | Protected by canonical 10s relay |
| `src/lib/options-chain.functions.ts` | `fetchCanonicalOptionChain()` | UI poll / on-demand | None | Protected by canonical 10s relay |
| `src/lib/option-chain/option-chain.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/combined-pcr/combined-pcr.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/gti-summary/gti-summary.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/institutional-flow/institutional-flow.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC (NIFTY/BANKNIFTY) | None | Protected by canonical 10s relay |
| `src/lib/market-breadth/market-breadth.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/options/ltp-calculator.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/orderflow/oi-profile.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/runtime-readiness/collect.functions.ts` | `fetchCanonicalOptionChain()` | On-demand diagnostic | None | Protected by canonical 10s relay |
| `src/lib/smart-alerts/modular-alert-content.server.ts` | `fetchCanonicalOptionChain()` | Modular alert heartbeat (15s) | None | Protected by canonical 10s relay |
| `src/lib/decision.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC (NIFTY/BANKNIFTY) | None | Protected by canonical 10s relay |
| `src/lib/option-strategy.functions.ts` | `fetchCanonicalOptionChain()` | On-demand RPC | None | Protected by canonical 10s relay |
| `src/lib/analytics/intradayReversalScreener.functions.ts` | `v3/historical-candle` | Screener scan (5m stage 1, 1m stage 2) | Existing per-symbol LKG (`90s`/`300s`) | Kept as-is (already has equivalent LKG protection) |
| `backend/ict_paper_engine.py` *(separate Python container)* | `v2/market-quote/ltp`, `v2/option/contract`, `v2/option/chain`, `v3/historical-candle` | Every 10s during NSE hours | Local Python cache (`300s` expiry, `10s` OC) | **`NOT IN SCOPE`** (cross-process boundary) |

---

## 2. Endpoint-Specific TTL Rationale

- **`v2/option/chain` — `10_000 ms` (10s):** Aligns with the fastest Node.js collector (`20s` OI scanner) while collapsing concurrent bursts across UI routes, alert heartbeats, Decision Center, Combined PCR, GTI Summary, and Liquidity Heatmap into a single upstream request.
- **`v2/option/contract` — `300_000 ms` (5 min):** Exchange expiry calendars do not change minute-by-minute; matches the existing 300s expiry cache in `backend/ict_paper_engine.py` and eliminates redundant contract requests on every `fetchSnapshot()`.
- **Safety Invariants:**
  - Explicit `useMock` test paths bypass the relay cache only when `NODE_ENV === "test"`; outside test environments, `useMock: true` explicitly returns a failed `UNAVAILABLE` canonical result instead of silently hitting live Upstox or returning mock data.
  - Unexpected upstream exceptions from `getOrFetch()` are caught at the canonical boundary, redacted, and mapped to structured `UNAVAILABLE` / `PROVIDER_ERROR` results while cleaning up `inFlight` tracking.
  - Custom injected `UpstoxHttpClient` instances bypass the shared expiry cache so unit tests remain fully isolated.
  - Failed responses (`!ok`, `!snapshot`, `dataQuality === "FAILED"`, or empty expiry lists) and zero-TTL reads are **never cached** (incrementing `skippedCache`), and expired cache entries encountered on a miss are evicted immediately.
  - Cache keys use injective typed encoding across `endpoint`, `instrument`, `expiry`, and sorted `params`, with trimmed provider IDs defaulting to `"UPSTOX"`.
  - Protected math engines (8 files) and broker execution controls remain strictly untouched.

---

## 3. Process Boundary & Remaining Technical Debt

- **Resolved (In-Process Node.js):** All 15 `fetchCanonicalOptionChain()` call sites and `UpstoxOptionChainProvider.listExpiries()` now share deterministic TTL caching and in-flight deduplication within the Node.js frontend/SSR process.
- **Not In Scope (Cross-Process):** `eaglebaba-ict-paper` (Python container) continues to poll Upstox independently every 10s during NSE hours (`~360` LTP requests/hour + cached OC/expiry). Consolidating across Node.js and Python requires a shared Redis/PubSub or internal relay endpoint (deferred to a separate approved phase).

---

## 4. Measured Test Evidence (Observed, Non-Fabricated)

In `src/lib/option-chain/canonical-snapshot.test.ts`:
- `4` concurrent identical `NIFTY` (`2026-12-24`) calls → **`1` upstream request** (`inFlightDedupes: 3`).
- `1` subsequent `NIFTY` (`2026-12-24`) call within `10s` TTL → **`0` additional upstream requests** (`hits: 1`).
- `1` `BANKNIFTY` (`2026-12-24`) + `1` `NIFTY` (`2026-12-31`) → **`2` isolated upstream requests** (zero cross-key leakage).
- `2` failing `FINNIFTY` calls → **`2` upstream requests** (`skippedCache: 2`; failures never cached, retry works immediately).
- Total recorded stats: `{ hits: 1, misses: 5, inFlightDedupes: 3, skippedCache: 2, errors: 0 }`.
