# EagleBABA Astro Dashboard — Architecture Blueprint & Forensic Audit

> **Audit Mode:** Read-Only Evidence-Based Forensic Audit (zero application source files modified)  
> **Workspace:** `E:\GitHub\EagleBABA-Astro-Dashboard`  
> **Branch Audited:** `production-release-v2` (HEAD `8bfb31e`)  
> **Audit Date:** 2026-12-22 (IST)  
> **Protected Math Engine Status:** Unmodified (8 core engine files untouched)

---

## Phase 1: Structural Drawing Base

### 1. System & Container Topology

```mermaid
flowchart TB
  subgraph Client["Browser / Client Layer (React 19 + TanStack Router)"]
    UI_Home["Landing & Quotes (/ -> src/routes/index.tsx)"]
    UI_Desk["PAPER-TRADING DESK (/ict-paper -> ICTPaperTradingDashboard.tsx)"]
    UI_Chart["Live Chart (/live-chart -> TradingViewLightweightChart.tsx)"]
    UI_OC["Options Chain (/options-chain -> options-chain.tsx)"]
    UI_Scr["Intraday Reversal Screener (/screener -> screener.tsx)"]
    UI_Admin["Admin & Settings (/admin.*, /settings)"]
  end

  subgraph FrontendApp["EagleBABA Frontend & SSR Server (TanStack Start + Nitro / Node.js)"]
    SSR["Nitro Entry (.output/server/index.mjs)"]
    ServerFns["createServerFn RPC Layer (src/lib/*.functions.ts)"]
    Sched["Autonomous Scheduler (src/lib/server-scheduler.server.ts)"]
    SSE_Local["Live Candle SSE (src/lib/live-candle-sse.ts)"]
    Cache["In-Memory Caches (server-cache.ts / LKG maps)"]
    Alerts_TS["Alert Dispatchers (telegram-delivery.server.ts, gtfPreTradeAlerts.server.ts)"]
    JSON_Cfg["File Persistence (config/*.json)"]
  end

  subgraph PaperSvc["Isolated Python Container (eaglebaba-ict-paper :8100->8000)"]
    FastAPI["FastAPI Service (backend/main.py)"]
    Engine["IctPaperEngine (backend/ict_paper_engine.py)"]
    SQLite[("SQLite DB (/app/data/ict_paper.db)")]
  end

  subgraph Sidecars["VPS Docker Sidecars (Coolify Network)"]
    WA["eaglebaba-whatsapp-bridge (:3105 whatsapp-web.js)"]
    V2T["eaglebaba-v2t (FastAPI + faster-whisper)"]
    Proxy["coolify-proxy (Traefik TLS)"]
    Supa[("Supabase (Auth / Postgres / Storage)")]
  end

  subgraph External["External Integrations"]
    Upstox["Upstox V2/V3 REST & V3 WS"]
    Yahoo["Yahoo Finance Chart API"]
    Binance["Binance REST & WSS (BTCUSDT / PAXGUSDT)"]
    CoinDCX["CoinDCX Public Socket (Market-Data Only)"]
    TG["Telegram Bot API (@EagleBABAAIBOT)"]
    Razorpay["Razorpay Checkout API"]
    LLM["LLM APIs (ai-assistant.functions.ts)"]
  end

  Proxy --> SSR
  Proxy --> FastAPI
  Proxy --> V2T

  UI_Home --> ServerFns
  UI_OC --> ServerFns
  UI_Chart --> ServerFns
  UI_Chart --> SSE_Local
  UI_Scr --> ServerFns
  UI_Desk -->|"SSE /api/ict-paper/stream & GET /state"| FastAPI
  UI_Admin --> ServerFns

  SSR --> ServerFns
  SSR --> Sched
  ServerFns --> Cache
  ServerFns --> JSON_Cfg
  ServerFns --> Supa
  ServerFns --> Alerts_TS
  Sched --> Alerts_TS

  Sched --> Upstox
  ServerFns --> Upstox
  ServerFns --> Yahoo
  ServerFns --> Binance
  ServerFns --> CoinDCX
  ServerFns --> Razorpay
  ServerFns --> LLM

  Alerts_TS --> TG
  Alerts_TS --> WA
  ServerFns -->|"POST /api/ict-paper/screener-sync"| FastAPI

  FastAPI --> Engine
  Engine --> SQLite
  Engine --> Upstox
  Engine --> Yahoo
  Engine --> Binance
  Engine --> TG
  Engine --> WA
```

### 2. Data Ingestion & Distribution Trace

This codebase uses a **hybrid fan-out + independent-polling architecture** — data does **not** enter once through a single global bus. Instead, several modules independently poll Upstox / Yahoo / Binance with localized in-memory caches:

```mermaid
sequenceDiagram
  autonumber
  participant Upstox as Upstox V2/V3 API / WS
  participant Yahoo as Yahoo Finance API
  participant Binance as Binance WSS / REST
  participant Sched as server-scheduler.server.ts
  participant RPC as Server RPCs (options-chain, market, screener)
  participant PyEng as eaglebaba-ict-paper (ict_paper_engine.py)
  participant DB as SQLite (ict_paper.db)
  participant UI as Browser Clients

  Note over Sched,PyEng: Path A — Scheduled Option-Chain / OI / Liquidity Polling (Node.js)
  loop Every 20s (ensureOiCollectorStarted)
    Sched->>Upstox: collectOiSession()
  end
  loop Every 120s (liquidityTimer)
    Sched->>Upstox: collectScheduledLiquidity()
  end
  loop Daily 09:20 IST (30s UTC check)
    Sched->>Upstox: fetchCanonicalOptionChain(NIFTY, BANKNIFTY, FINNIFTY, SENSEX)
    Sched->>RPC: processOptionChainToLtpCalculator()
  end

  Note over RPC,UI: Path B — Independent Per-Route / Per-Module REST Fetches (No Shared PubSub Bus)
  UI->>RPC: getMarketData() (refetch 15s-60s)
  RPC->>Yahoo: Direct HTTP fetch (cached via server-cache.ts)
  UI->>RPC: Screener scan (intradayReversalScreener.functions.ts)
  RPC->>Upstox: Batched 5m/1m candle fetch (with LKG cache)
  RPC->>Yahoo: Fallback 5m/1m candle fetch
  RPC->>Binance: BTC 5m/1m candle fetch

  Note over PyEng,DB: Path C — Autonomous Paper Engine (Separate Python Process)
  Binance-->>PyEng: Live kline_1m WSS (BTCUSDT & PAXGUSDT)
  loop Every 10s during NSE hours
    PyEng->>Upstox: GET /v2/market-quote/ltp + /v3/historical-candle + /v2/option/chain
    alt Upstox 401/error
      PyEng->>Yahoo: Fallback chart/%5ENSEI?interval=5m
    end
  end
  PyEng->>DB: Upsert trades & equity_history (SQLite)
  PyEng-->>UI: SSE fan-out via asyncio.Queue listeners (/api/ict-paper/stream)
```

### 3. Directory & Module Dependency Graph

```mermaid
flowchart LR
  subgraph Entry["Entry Points & Routes (src/routes/)"]
    R_Root["__root.tsx"]
    R_Index["index.tsx (969L)"]
    R_Chart["live-chart.tsx (2364L ⚠️)"]
    R_OC["_authenticated/options-chain.tsx (912L)"]
    R_Paper["ict-paper.tsx"]
    R_Scr["screener.tsx"]
    R_Astro["astro.tsx (1840L ⚠️)"]
    R_Back["backtest.tsx (1409L ⚠️)"]
    R_OptA["options-analytics.tsx (1801L ⚠️)"]
    R_Chrono["_authenticated/chronowheel.tsx (1520L ⚠️)"]
  end

  subgraph UI["Feature Components (src/components/)"]
    C_Research["backtest/ResearchPanel.tsx (3724L ⚠️)"]
    C_TV["chart/TradingViewLightweightChart.tsx (1575L ⚠️)"]
    C_Paper["ict-paper/ICTPaperTradingDashboard.tsx (1294L ⚠️)"]
    C_Four["option-chain/StockFourLineCard.tsx"]
  end

  subgraph Analytics["Analytics & Guards (src/lib/analytics/)"]
    A_GTF["gtfPreTradeAlerts.ts"]
    A_GTFS["gtfPreTradeAlerts.server.ts"]
    A_Check["gtfPreTradeChecklist.ts"]
    A_Audit["optionChainAuditGuards.ts"]
    A_Scr["intradayReversalScreener.ts"]
    A_ScrF["intradayReversalScreener.functions.ts"]
    A_OC["optionChainIntelligence.ts"]
  end

  subgraph Infra["Shared Infrastructure (src/lib/)"]
    I_Sched["server-scheduler.server.ts"]
    I_TG["smart-alerts/telegram-delivery.server.ts"]
    I_WA["notifications/whatsapp-bridge.functions.ts"]
    I_UpWS["provider-foundation/upstox/upstox-ws-transport.ts"]
    I_CDCX["providers/coindcx/execution-guard.ts"]
    I_Mkt["market.functions.ts"]
    I_Overlay["chart/ltp-overlay.ts"]
    I_Persist["smart-alerts/persistence.functions.ts (1240L)"]
  end

  subgraph Py["Python Paper Engine (backend/)"]
    P_Main["main.py"]
    P_Eng["ict_paper_engine.py (2300+L ⚠️)"]
    P_BT["ict_backtest.py"]
  end

  R_Paper --> C_Paper
  R_Paper --> I_Mkt
  C_Paper --> A_GTF
  R_Chart --> C_TV
  R_Chart --> I_Overlay
  R_OC --> A_OC
  R_OC --> C_Four
  R_Scr --> A_ScrF
  A_ScrF --> A_Scr
  A_ScrF --> A_Check
  A_GTFS --> A_GTF
  A_GTFS --> I_TG
  I_Sched --> I_TG
  I_Sched --> I_Persist
  P_Main --> P_Eng
  A_ScrF -.->|"POST /api/ict-paper/screener-sync"| P_Main
```

> ⚠️ **God-Files Identified** (`>1,200` lines): `ResearchPanel.tsx` (`3,724`), `live-chart.tsx` (`2,364`), `backend/ict_paper_engine.py` (`2,300+`), `astro.tsx` (`1,840`), `options-analytics.tsx` (`1,801`), `TradingViewLightweightChart.tsx` (`1,575`), `chronowheel.tsx` (`1,520`), `backtest.tsx` (`1,409`), `ICTPaperTradingDashboard.tsx` (`1,294`), `persistence.functions.ts` (`1,240`).

### 4. Execution & Alert Control Flow

```mermaid
flowchart TD
  Start["Signal Candidate (ICT / Screener 1m / GTF / Smart Alert)"] --> Scope{"In GTF Scope?\n(Indian Indices / Non-Ban F&O)"}
  Scope -->|"NO (BTC/GOLD/BAN)"| BlockOOS["NO_TRADE / OUT-OF-SCOPE\n(Suppressed on GTF Alert Path)"]
  Scope -->|"YES"| Gates{"5 GTF Pre-Trade Gates\n+ Parity / Invalidated Check"}
  Gates -->|"FAIL / STALE_CHAIN / INVALIDATED"| Policy{"noTradePolicy"}
  Policy -->|"SUPPRESS (default)"| Drop["Suppress Outbound Alert\n(Zero Dispatch)"]
  Policy -->|"TAGGED (explicit opt-in)"| TagMsg["Prefix [STALE_CHAIN] / [INVALIDATED] / [NO-TRADE]"]
  Gates -->|"PASS"| Format["formatTelegramGtfAlert()\nformatWhatsAppGtfAlert()"]
  TagMsg --> Format

  Format --> TG_Send["postTelegramMessage()\n(telegram-delivery.server.ts)"]
  Format --> WA_Send["sendGtfWhatsAppGroupMessage()\n(WHATSAPP_GROUP_ENABLED gate)"]

  TG_Send --> TG_API["Telegram Bot API\n(@EagleBABAAIBOT)"]
  WA_Send --> WA_API["eaglebaba-whatsapp-bridge:3105/send-group"]

  Start --> ExecCheck{"Any Live Broker Order Path?"}
  ExecCheck --> C1["COINDCX_TRADING_ENABLED = false\n(execution-guard.ts:8, compile-time)"]
  ExecCheck --> C2["LIVE_ORDER_ENABLED = false\n(env-validation/index.ts:88)"]
  ExecCheck --> C3["BROKER_ORDER_EXECUTION_ENABLED = false\n(env-validation/index.ts:94)"]
  ExecCheck --> C4["backend/ict_paper_engine.py\n(SQLite Paper Engine ONLY — no order API)"]
  C1 & C2 & C3 & C4 --> Safe["LIVE EXECUTION STRICTLY DISABLED"]
```

---

## Phase 2: Forensic Report

### 1. API & Data-Feed Efficiency Audit

#### Outbound Market / External API Inventory (Top Call Sites)
| File | Hits | Transports / Targets | Notes |
| --- | ---: | --- | --- |
| `backend/ict_paper_engine.py` | 8 | Binance WSS (`btcusdt`, `paxgusdt`), Upstox V2/V3 REST, Yahoo `^NSEI`, Telegram, WhatsApp | 10s poll loop for NIFTY50; exponential backoff (`1s–30s`) on Binance WSS |
| `src/lib/analytics/intradayReversalScreener.functions.ts` | 6 | Upstox intraday 5m/1m, Yahoo `.NS`, Binance REST, Telegram, WhatsApp | Two-stage fetch (`5m` first, `1m` only on extreme/latched) + LKG cache |
| `backend/ict_backtest.py` | 4 | Binance `/api/v3/klines` + `data-api.binance.vision`, Upstox V3 historical | Offline CLI script |
| `src/lib/ai-assistant.functions.ts` | 2 | External LLM endpoints | Server-only RPC |
| `src/lib/backtest.functions.ts` | 2 | Market-data REST | On-demand |
| `src/lib/cycles/market-data-adapter.server.ts` | 2 | Market-data REST | On-demand |
| `src/lib/market.functions.ts` | 1 | Yahoo Finance chart API | Cached via `server-cache.ts`; polled 15s–60s from clients |
| `src/lib/options-chain.functions.ts` | 1 | Upstox Option Chain | Independent of `ict_paper_engine.py` option-chain polling |
| `src/lib/market-data/liquidity-heatmap.server.ts` | 1 | Upstox | Scheduled every 120s in `server-scheduler.server.ts:51` |
| `src/lib/admin/telegram-manager.functions.ts` | 1 | Telegram Bot API | Channel management/dispatch |
| `src/lib/multi-asset/report-telegram.server.ts` | 1 | Telegram Bot API | Broadcast reports |
| `src/lib/notifications/whatsapp-bridge.functions.ts` | 1 | `eaglebaba-whatsapp-bridge:3105` | Falls back across 3 base URLs |
| `src/lib/razorpay-checkout.functions.ts` | 1 | Razorpay API | Payment flow |

#### Key Efficiency & Staleness Gaps
1. **Redundant External Polling Across Processes:** `server-scheduler.server.ts` polls Upstox Option Chain/OI (`20s`–`120s`), `options-chain.functions.ts` polls independently per UI request, and `backend/ict_paper_engine.py` independently polls Upstox `/v2/market-quote/ltp`, `/v3/historical-candle`, and `/v2/option/chain` every `10s` during NSE hours. There is no shared Redis/PubSub broker distributing a single canonical tick stream.
2. **UTC vs. IST Day Boundary Bug in Scheduler:** `src/lib/server-scheduler.server.ts:62,64` computes `todayStr` and `dayOfWeek` using UTC (`toISOString().slice(0, 10)` and `getUTCDay()`), causing a 5h30m date/weekday skew relative to NSE IST sessions.
3. **All-Time Balance vs. `LIMIT 200` Window Skew:** In `backend/ict_paper_engine.py`, `self.trades` loads `ORDER BY opened_at DESC LIMIT 200`, while `account_state.realized_balance` accumulates all-time realized P&L across older rows. (Already mitigated in headline UI by computing `IN-SCOPE` KPIs strictly from visible rows.)
4. **Hardcoded Fallback Group JID & Channel Handle:** `120363334827895116@g.us` appears in 3 files (`gtfPreTradeAlerts.server.ts:60`, `intradayReversalScreener.functions.ts:540`, `whatsapp-bridge.functions.ts:117`) and `@EagleBABAAIBOT` is hardcoded in `telegram-delivery.server.ts:183` and `report-telegram.server.ts:45`.

### 2. Security & Secrets Forensics
- **Tracked `.env*` Files:** **CLEAN** — only `.env.example` and `services/tradingview-ratio-collector/.env.example` are tracked in Git. `.gitignore:45,49-50` properly ignores `.env` and `.env.*` while allowing `.env.example`.
- **Execution Safety (Kill-Switches):** **CLEAN** — live order placement is strictly disabled at compile/config time (`COINDCX_TRADING_ENABLED = false` in `src/lib/providers/coindcx/execution-guard.ts:8`; `LIVE_ORDER_ENABLED = false` and `BROKER_ORDER_EXECUTION_ENABLED = false` in `src/lib/env-validation/index.ts:88,94` and `src/lib/release/v1-manifest.ts:55-57`). `backend/ict_paper_engine.py` contains zero broker order-placement endpoints.
- **Fail-Open Auth on Internal Sync Endpoint (`HIGH`):** `backend/main.py:55-58` only enforces `X-Internal-Bridge-Key` if `INTERNAL_BRIDGE_SECRET` is set (`if expected_secret:`). When unset, `POST /api/ict-paper/screener-sync` accepts unauthenticated writes.
- **Permissive CORS Policy (`MEDIUM`):** `backend/main.py:32-37` sets `allow_origins=["*"]` with `allow_methods=["GET", "POST"]` and `allow_headers=["*"]` on the FastAPI app.
- **Unauthenticated Read/Stream Endpoints (`MEDIUM`):** `backend/main.py:45,65` (`/api/ict-paper/state`, `/api/ict-paper/stream`) have no rate limit or connection cap on SSE `engine.listeners` (`asyncio.Queue` per client).
- **Hardcoded Infrastructure IP in Source (`LOW`):** `src/lib/admin/telegram-manager.functions.ts:215` embeds the production VPS IP (`200.234.35.116`) directly in alert copy.

### 3. Code Quality & Infrastructure Hygiene
- **Docker Healthchecks & Binding:** `docker-compose.ict-paper.yml:8-9,18-23` properly binds port `127.0.0.1:8100:8000` (localhost-only, not exposed publicly) and includes a 30s `HEALTHCHECK` in both `docker-compose.ict-paper.yml` and `backend/Dockerfile:16-17`.
- **Uncleaned Scheduler Timers & Swallowed Errors:** `src/lib/server-scheduler.server.ts:55-87` omits `.unref()` on the 60s smart-alert and 30s snapshot intervals (unlike lines 24, 48, 52), and uses empty `catch {}` blocks (lines 78–80, 84–86) that hide snapshot failures silently.
- **Dual Lockfiles:** Both `package-lock.json` and `bun.lock` exist at repo root, risking dependency drift across local/CI/Coolify builds.
- **God-Files:** 10 source files exceed `1,200` lines (led by `ResearchPanel.tsx` at `3,724` lines and `live-chart.tsx` at `2,364` lines), increasing merge conflict and regression risk.

### 4. Findings Ledger

| ID | Severity | Category | File:Line | Evidence | Exact Fix Recommendation |
| --- | --- | --- | --- | --- | --- |
| F-01 | **High** | Auth / API Security | `backend/main.py:55-58` | `if expected_secret:` makes `X-Internal-Bridge-Key` auth fail-open when `INTERNAL_BRIDGE_SECRET` is unset | Fail-closed: reject `POST /api/ict-paper/screener-sync` with `503` or `401` whenever `INTERNAL_BRIDGE_SECRET` is empty, and require it in `.env.example` |
| F-02 | **Medium** | CORS / Exposure | `backend/main.py:32-37` | `CORSMiddleware` configured with `allow_origins=["*"]`, `allow_headers=["*"]` | Restrict `allow_origins` to explicit origins (`https://eaglebaba.lwill.in`) via env var `ICT_PAPER_CORS_ORIGINS` |
| F-03 | **Medium** | Timezone / Logic | `src/lib/server-scheduler.server.ts:62,64` | `toISOString().slice(0, 10)` and `getUTCDay()` compute UTC date/weekday instead of IST | Convert `now` using `+330` min offset (Asia/Kolkata) before extracting date string and weekday |
| F-04 | **Medium** | API Efficiency | `backend/ict_paper_engine.py`, `server-scheduler.server.ts`, `options-chain.functions.ts` | Multiple independent Upstox REST pollers with no shared PubSub/Redis bus | Introduce a single Upstox V3 WS/REST ingestion relay caching ticks & chains in Redis/in-memory and fanning out to Node + Python |
| F-05 | **Medium** | Resource / DoS | `backend/main.py:65-89` | Unbounded `engine.listeners` list for SSE connections with no max-client cap | Add `MAX_SSE_CLIENTS` limit (e.g., 50) returning `503` when exceeded, plus periodic stale-listener pruning |
| F-06 | **Medium** | Observability | `src/lib/server-scheduler.server.ts:55-87` | 60s/30s `setInterval` missing `.unref()` and empty `catch {}` swallow snapshot failures | Call `.unref()` on all background timers, log caught errors with structured context, and export a stop/cleanup hook |
| F-07 | **Low** | Config Hygiene | `gtfPreTradeAlerts.server.ts:60`, `intradayReversalScreener.functions.ts:540`, `whatsapp-bridge.functions.ts:117` | Hardcoded fallback WhatsApp group JID `120363334827895116@g.us` duplicated in 3 files | Centralize into a single config module driven strictly by `WHATSAPP_GROUP_JID` env var |
| F-08 | **Low** | Config / Secrets Hygiene | `src/lib/admin/telegram-manager.functions.ts:215` | Production VPS IP (`200.234.35.116`) embedded in alert message text | Replace literal IP with `process.env.PUBLIC_SERVER_LABEL` or omit host IP from outbound messages |
| F-09 | **Low** | Build Hygiene | `package-lock.json`, `bun.lock` | Dual lockfiles present at repository root | Standardize on a single package manager lockfile matching Coolify's buildpack |
| F-10 | **Low** | Maintainability | `ResearchPanel.tsx` (3,724L), `live-chart.tsx` (2,364L), `backend/ict_paper_engine.py` (2,300+L) | Oversized god-files mix transport, domain logic, persistence, and UI rendering | Incrementally extract domain modules and hooks without touching the 8 protected math files |
