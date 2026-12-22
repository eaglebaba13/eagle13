// Pure telemetry/display-layer audit guards derived from the 7-Video LTP/GTF review.
// Does NOT touch any of the 8 protected mathematical engine files.

export type ParityGuardStatus = "OK" | "STALE_CHAIN" | "PRE_0920_UNSETTLED";

export interface QuoteProvenance {
  readonly ltpTimestamp: string;
  readonly source: string;
}

export function attachQuoteProvenance<T extends Record<string, unknown>>(
  row: T,
  provenance: QuoteProvenance,
): T & QuoteProvenance {
  return {
    ...row,
    ltpTimestamp: provenance.ltpTimestamp,
    source: provenance.source,
  };
}

export interface SpotParityGuardInput {
  readonly liveSpot: number | null;
  readonly impliedSpot: number | null;
  readonly ltpTimestamp?: string | null;
  readonly source?: string | null;
  readonly nowMs?: number;
  readonly maxSpotGapPts?: number;
  readonly maxAgeMs?: number;
  readonly enforcePost0920Settlement?: boolean;
}

export interface SpotParityGuardResult {
  readonly status: ParityGuardStatus;
  readonly isActionable: boolean;
  readonly gapPts: number | null;
  readonly ageMs: number | null;
  readonly ltpTimestamp: string | null;
  readonly source: string;
  readonly reasons: readonly string[];
}

export function isPre0920Ist(nowMs: number): boolean {
  const ist = new Date(nowMs + 19_800_000);
  const wd = ist.getUTCDay();
  if (wd === 0 || wd === 6) return false;
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return mins >= 9 * 60 && mins < 9 * 60 + 20;
}

/**
 * Snapshot, timestamp & spot-parity guard (Videos 1, 2, 3):
 * Flags STALE_CHAIN when impliedSpot deviates excessively from liveSpot or timestamp is stale,
 * and flags PRE_0920_UNSETTLED during NSE opening settlement (09:00–09:20 IST).
 */
export function evaluateSpotParityGuard(input: SpotParityGuardInput): SpotParityGuardResult {
  const nowMs = input.nowMs ?? Date.now();
  const maxSpotGapPts = input.maxSpotGapPts ?? 75;
  const maxAgeMs = input.maxAgeMs ?? 120_000;
  const reasons: string[] = [];

  const ltpTimestamp = input.ltpTimestamp?.trim() || null;
  const source = input.source?.trim() || "UNKNOWN";
  let ageMs: number | null = null;
  let gapPts: number | null = null;
  let status: ParityGuardStatus = "OK";

  if (input.enforcePost0920Settlement && isPre0920Ist(nowMs)) {
    status = "PRE_0920_UNSETTLED";
    reasons.push("Pre-09:20 IST opening settlement — wait for 09:20 sync");
  }

  if (ltpTimestamp) {
    const tsMs = Date.parse(ltpTimestamp);
    if (Number.isFinite(tsMs)) {
      ageMs = Math.max(0, nowMs - tsMs);
      if (ageMs > maxAgeMs) {
        status = "STALE_CHAIN";
        reasons.push(`STALE_CHAIN: quote age ${Math.round(ageMs / 1000)}s > ${Math.round(maxAgeMs / 1000)}s`);
      }
    } else {
      status = "STALE_CHAIN";
      reasons.push("STALE_CHAIN: invalid ltpTimestamp");
    }
  } else {
    status = "STALE_CHAIN";
    reasons.push("STALE_CHAIN: missing ltpTimestamp");
  }

  if (
    input.liveSpot != null &&
    Number.isFinite(input.liveSpot) &&
    input.liveSpot > 0 &&
    input.impliedSpot != null &&
    Number.isFinite(input.impliedSpot) &&
    input.impliedSpot > 0
  ) {
    gapPts = Math.round(Math.abs(input.impliedSpot - input.liveSpot) * 100) / 100;
    if (gapPts > maxSpotGapPts) {
      status = "STALE_CHAIN";
      reasons.push(`STALE_CHAIN: impliedSpot gap ${gapPts} pts > ${maxSpotGapPts} pts`);
    }
  }

  return {
    status,
    isActionable: status === "OK",
    gapPts,
    ageMs,
    ltpTimestamp,
    source,
    reasons,
  };
}

export const MIN_LIQUID_PREMIUM_FLOOR = 0.05;
export const MAX_VALID_IV_PCT = 250;

export function isIlliquidMinTick(
  ltp: number | null | undefined,
  minTickFloor = MIN_LIQUID_PREMIUM_FLOOR,
): boolean {
  if (ltp == null || !Number.isFinite(ltp)) return true;
  return ltp <= minTickFloor;
}

/**
 * Sanitize option IV output (Video 7):
 * Dead ₹0.05 ticks and solver-capped values (e.g. 500–800%+) are returned as null
 * so weekly-range bounds and IV EXPANSION badges exclude them.
 */
export function sanitizeOptionIv(
  rawIv: number | null | undefined,
  ltp: number | null | undefined,
  minTickFloor = MIN_LIQUID_PREMIUM_FLOOR,
  maxValidIvPct = MAX_VALID_IV_PCT,
): number | null {
  if (isIlliquidMinTick(ltp, minTickFloor)) return null;
  if (rawIv == null || !Number.isFinite(rawIv)) return null;
  if (rawIv <= 0 || rawIv >= maxValidIvPct) return null;
  return Math.round(rawIv * 100) / 100;
}

export interface SanitizableStrikeRow {
  readonly strike: number;
  readonly ltp: number | null;
  readonly iv?: number | null;
  readonly volume?: number | null;
  readonly oi?: number | null;
}

export interface SanitizedStrikeRow<T extends SanitizableStrikeRow> {
  readonly row: T;
  readonly sanitizedIv: number | null;
  readonly isIlliquid: boolean;
  readonly liquidityFlag: "LIQUID" | "ILLIQUID_STRIKE";
}

export function sanitizeStrikeRow<T extends SanitizableStrikeRow>(row: T): SanitizedStrikeRow<T> {
  const illiquid = isIlliquidMinTick(row.ltp);
  return {
    row,
    sanitizedIv: sanitizeOptionIv(row.iv, row.ltp),
    isIlliquid: illiquid,
    liquidityFlag: illiquid ? "ILLIQUID_STRIKE" : "LIQUID",
  };
}

export function filterLiquidSrCandidates<T extends SanitizableStrikeRow>(
  rows: readonly T[],
): T[] {
  return rows.filter((r) => !isIlliquidMinTick(r.ltp));
}

export type UnifiedBiasDirection = "BULLISH" | "BEARISH" | "NEUTRAL";

export interface UnifiedBiasResult {
  readonly bias: UnifiedBiasDirection;
  readonly decision: "ALLOW" | "NO_TRADE";
  readonly conflict: boolean;
  readonly reasons: readonly string[];
}

/**
 * Single-source bias derivation (Videos 2 & 4):
 * Forces NO_TRADE on any contradiction between flow flags (CALL_FLOW_EDGE / PUT_FLOW_EDGE),
 * OVM-9 / COA / RSB scenario bias, and hard rule text (e.g. "STRICT NO CALLS").
 */
export function resolveUnifiedBias(input: {
  readonly flowBias?: "CALL_FLOW_EDGE" | "PUT_FLOW_EDGE" | "BALANCED" | "NEUTRAL" | string | null;
  readonly scenarioBias?: "BULLISH" | "BEARISH" | "NEUTRAL" | "RANGE" | string | null;
  readonly ruleText?: string | null;
}): UnifiedBiasResult {
  const reasons: string[] = [];
  const flow = String(input.flowBias ?? "").trim().toUpperCase();
  const scen = String(input.scenarioBias ?? "").trim().toUpperCase();
  const rule = String(input.ruleText ?? "").trim().toUpperCase();

  const flowDir: UnifiedBiasDirection = flow.includes("CALL_FLOW")
    ? "BULLISH"
    : flow.includes("PUT_FLOW")
      ? "BEARISH"
      : "NEUTRAL";

  const scenDir: UnifiedBiasDirection = scen === "BULLISH"
    ? "BULLISH"
    : scen === "BEARISH"
      ? "BEARISH"
      : "NEUTRAL";

  const noCalls = rule.includes("NO CALL") || rule.includes("STRICT NO CALLS");
  const noPuts = rule.includes("NO PUT") || rule.includes("STRICT NO PUTS");
  const bloodbath = rule.includes("BLOODBATH");

  if (flowDir !== "NEUTRAL" && scenDir !== "NEUTRAL" && flowDir !== scenDir) {
    reasons.push(`CONFLICT: flow (${flow}) opposes scenario (${scen})`);
  }
  if (noCalls && (flowDir === "BULLISH" || scenDir === "BULLISH")) {
    reasons.push("CONFLICT: bullish bias blocked by STRICT NO CALLS rule");
  }
  if (noPuts && (flowDir === "BEARISH" || scenDir === "BEARISH")) {
    reasons.push("CONFLICT: bearish bias blocked by STRICT NO PUTS rule");
  }
  if (bloodbath && (flowDir === "BULLISH" || scenDir === "BULLISH")) {
    reasons.push("CONFLICT: bullish bias blocked during BLOODBATH regime");
  }

  if (reasons.length > 0) {
    return {
      bias: "NEUTRAL",
      decision: "NO_TRADE",
      conflict: true,
      reasons,
    };
  }

  const resolved: UnifiedBiasDirection = scenDir !== "NEUTRAL" ? scenDir : flowDir;
  if (resolved === "NEUTRAL") {
    return {
      bias: "NEUTRAL",
      decision: "NO_TRADE",
      conflict: false,
      reasons: ["Neutral / center state — no directional edge"],
    };
  }
  return {
    bias: resolved,
    decision: "ALLOW",
    conflict: false,
    reasons: [],
  };
}

export type SetupLifecycleStatus = "ACTIVE" | "INVALIDATED" | "EXPIRED";

/**
 * Mark setups INVALIDATED when spot reclaims/breaches EOR/EOS against the thesis (Video 4).
 */
export function evaluateSetupInvalidation(input: {
  readonly direction: "BULLISH" | "BEARISH";
  readonly spot: number;
  readonly eos: number;
  readonly eor: number;
  readonly expired?: boolean;
}): { readonly status: SetupLifecycleStatus; readonly reason: string | null } {
  if (input.expired) {
    return { status: "EXPIRED", reason: "Session or expiry window elapsed" };
  }
  if (!Number.isFinite(input.spot) || input.spot <= 0) {
    return { status: "INVALIDATED", reason: "Invalid spot reference" };
  }
  if (input.direction === "BULLISH" && Number.isFinite(input.eos) && input.eos > 0 && input.spot < input.eos) {
    return { status: "INVALIDATED", reason: `Spot ${input.spot} breached below EOS ${input.eos}` };
  }
  if (input.direction === "BEARISH" && Number.isFinite(input.eor) && input.eor > 0 && input.spot > input.eor) {
    return { status: "INVALIDATED", reason: `Spot ${input.spot} reclaimed above EOR ${input.eor}` };
  }
  return { status: "ACTIVE", reason: null };
}

/**
 * Enforce monotonic T1–T3 target ordering and suppress overlays for blocked/suppressed setups.
 */
export function sanitizeOverlayTargets(input: {
  readonly direction: "BULLISH" | "BEARISH";
  readonly entry: number;
  readonly targets: readonly number[];
  readonly suppressed?: boolean;
}): number[] {
  if (input.suppressed || !Number.isFinite(input.entry) || input.entry <= 0) {
    return [];
  }
  const clean = input.targets.filter((t) => Number.isFinite(t) && t > 0);
  if (input.direction === "BULLISH") {
    return clean
      .filter((t) => t > input.entry)
      .sort((a, b) => a - b)
      .slice(0, 3);
  }
  return clean
    .filter((t) => t < input.entry)
    .sort((a, b) => b - a)
    .slice(0, 3);
}
