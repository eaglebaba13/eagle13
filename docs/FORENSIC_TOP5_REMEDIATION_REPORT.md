# Forensic Top 5 Security & Reliability Remediation Report

> **Status:** `PARTIAL — IMPLEMENTATION COMPLETE, VERIFICATION PENDING` *(feature branch only; NOT merged to `production-release-v2`, NOT pushed, NOT deployed through Coolify — awaiting explicit operator approval)*  
> **Feature Branch:** `fix/forensic-top5-security-hardening` (branched from `production-release-v2` @ `8bfb31ef82f2049e10820670fed22c490a4db4c4`)  
> **Audit Reference:** [ARCHITECTURE_AND_FORENSIC_BLUEPRINT.md](./ARCHITECTURE_AND_FORENSIC_BLUEPRINT.md)

---

## 1. Findings Remediated & Root Causes

| ID | Original Finding | Root Cause | Remediation Implemented |
| --- | --- | --- | --- |
| **F-01** | Fail-open auth on `POST /api/ict-paper/screener-sync` | `if expected_secret:` skipped header check when `INTERNAL_BRIDGE_SECRET` was unset | Fail-closed: returns **HTTP `503`** when `INTERNAL_BRIDGE_SECRET` is empty/missing, **HTTP `401`** when header is missing/invalid (`hmac.compare_digest`), never logs secrets/headers |
| **F-02** | Permissive CORS (`allow_origins=["*"]`) | Hardcoded wildcard CORS allowlist & headers | Added `parse_cors_origins()` reading `ICT_PAPER_CORS_ORIGINS` (comma-separated). Rejects `*` in production (`RuntimeError`), never falls back to `*`, restricts methods to `GET, POST, OPTIONS` and headers to `Content-Type, Authorization, X-Internal-Bridge-Key` |
| **F-05** | Unbounded SSE listeners (`engine.listeners`) | `GET /api/ict-paper/stream` appended unbounded `asyncio.Queue` instances | Added `MAX_SSE_CLIENTS` (default `50`), `_sse_lock` (`asyncio.Lock`) guarding capacity check/registration/cleanup, HTTP `503` when full, guaranteed `finally` cleanup |
| **F-03** | UTC vs. IST date/weekday skew in scheduler | `toISOString().slice(0, 10)` and `getUTCDay()` used UTC instead of `Asia/Kolkata` | Added `getIstScheduleParts()` and `shouldTriggerNineTwentySnapshot()` using `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" })` independent of OS timezone |
| **F-06** | Missing `.unref()`, empty `catch {}`, no stop hook | 60s/30s `setInterval` lacked handles, `.unref()`, and error logging | Tracked all 5 interval handles, applied `.unref?.()` to all 5, replaced empty `catch {}` with structured `logSchedulerError()` (no tokens/secrets), exported idempotent `stopScheduler()` |
| **F-04** | Redundant independent Upstox polling *(Foundation only)* | Multiple modules independently poll Upstox REST APIs | Added non-breaking `SharedUpstoxRelayCache` + `buildUpstoxCacheKey()` foundation with TTL caching, in-flight deduplication, error-safe promise cleanup, explicit `null` handling, and freshness metadata preservation. Full cross-process bus (Node + Python) remains a separate architectural phase |

---

## 2. Modified & Created Files

| File | Action | Notes |
| --- | --- | --- |
| `backend/main.py` | Modified | Fail-closed auth (`503`/`401`), strict `ICT_PAPER_CORS_ORIGINS`, bounded `MAX_SSE_CLIENTS` with `asyncio.Lock` & `finally` cleanup |
| `backend/test_main_security.py` | Created | 4 unit tests covering CORS, `MAX_SSE_CLIENTS`, fail-closed auth (`503`/`401`/`200`), concurrent SSE cap & cleanup |
| `.env.example` | Modified | Documented `INTERNAL_BRIDGE_SECRET`, `ICT_PAPER_CORS_ORIGINS`, `MAX_SSE_CLIENTS` (no secret values) |
| `src/lib/server-scheduler.server.ts` | Modified | `Intl.DateTimeFormat` (`Asia/Kolkata`), `.unref()` on all 5 timers, structured error logging, exported `stopScheduler()` |
| `src/lib/server-scheduler.test.ts` | Created | 3 tests covering UTC/IST midnight boundaries, Sat/Sun/Fri/Mon, `09:19`/`09:20`/`09:21 IST`, and idempotent `stopScheduler()` |
| `src/lib/provider-foundation/upstox/shared-relay-cache.ts` | Created | Provider-neutral TTL + in-flight dedupe cache foundation (zero `any`, explicit keys, metadata preserved) |
| `src/lib/provider-foundation/upstox/shared-relay-cache.test.ts` | Created | 4 tests covering key isolation, TTL hit/miss/expiry, concurrent dedupe + rejection cleanup, explicit `null` |

---

## 3. Verification Results (Actual Executed Outputs)

- **Python syntax check (`py_compile main.py ict_paper_engine.py`)**: **PASS**
- **Python unit tests (`unittest discover`)**: **20 / 20 passed (`OK` in 0.205s)**
- **TypeScript unit tests (`vitest run src/lib/server-scheduler.test.ts src/lib/provider-foundation/upstox/shared-relay-cache.test.ts`)**: **2 / 2 files, 7 / 7 tests passed (`VITEST_EXIT=0`)**
- **TypeScript typecheck (`npx tsc --noEmit`)**: **PASS (`TSC_EXIT=0`)**
- **ESLint (4 touched TS files)**: **0 errors** (prettier formatting warnings only)
- **Production Vite build (`npm run build`)**: **PASS (`BUILD_EXIT=0`, built in 35.45s)**
- **Protected math files diff check (8 files)**: **0 diffs (`PROTECTED_EXIT=0`)**
- **Broker execution safety**: `COINDCX_TRADING_ENABLED = false`, `LIVE_ORDER_ENABLED = false`, `BROKER_ORDER_EXECUTION_ENABLED = false` — untouched and strictly disabled.

*Not executed in this phase (per instruction):* Full repository `npm test` run, branch merge to `production-release-v2`, push to `origin`, and Coolify deployment.

---

## 4. Coolify & Ubuntu VPS Production Handover

### Required Environment Variables (Configure in Coolify — Do NOT Print Secrets)
| Variable | Production Value | Target Services |
| --- | --- | --- |
| `INTERNAL_BRIDGE_SECRET` | Strong randomly generated secret (`openssl rand -hex 32`) | EagleBABA frontend container **and** `eaglebaba-ict-paper` |
| `ICT_PAPER_CORS_ORIGINS` | `https://eaglebaba.lwill.in` | `eaglebaba-ict-paper` |
| `MAX_SSE_CLIENTS` | `50` | `eaglebaba-ict-paper` |

### Post-Deployment Verification Commands (Run After Approved Merge & Deploy)
```bash
# 1. Container health
docker ps --format "table {{.Names}}\t{{.Status}}"

# 2. App & paper-engine health (localhost-only port 8100 preserved)
curl -sS -o /dev/null -w "frontend=%{http_code}\n" https://eaglebaba.lwill.in/
curl -sS -o /dev/null -w "paper_local=%{http_code}\n" http://127.0.0.1:8100/health

# 3. Internal sync auth MUST return 401 without header
curl -sS -o /dev/null -w "unauth_sync=%{http_code}\n" -X POST http://127.0.0.1:8100/api/ict-paper/screener-sync -H "Content-Type: application/json" -d '{}'

# 4. Scheduler logs
docker logs --tail 50 <frontend-container-name> | grep ServerScheduler
```

### Remaining Technical Debt
- **F-04 Full Integration**: Wire `SharedUpstoxRelayCache` into live RPC callers (`options-chain.functions.ts`, `server-scheduler.server.ts`) and evaluate a unified Node + Python tick relay in a separate architectural phase.
- **F-07 / F-08 / F-09 / F-10**: Centralize fallback WhatsApp JID, remove literal VPS IP from admin Telegram copy, consolidate dual lockfiles, and incrementally split god-files.
- **Full `npm test`**: Run prior to merging `fix/forensic-top5-security-hardening` into `production-release-v2`.
