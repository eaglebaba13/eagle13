import { describe, expect, it } from "vitest";
import {
  attachQuoteProvenance,
  evaluateSetupInvalidation,
  evaluateSpotParityGuard,
  filterLiquidSrCandidates,
  isIlliquidMinTick,
  resolveUnifiedBias,
  sanitizeOptionIv,
  sanitizeOverlayTargets,
  sanitizeStrikeRow,
} from "./optionChainAuditGuards";
import { buildLtpChartLevels } from "../chart/ltp-overlay";

describe("optionChainAuditGuards", () => {
  it("attaches provenance and flags STALE_CHAIN / PRE_0920_UNSETTLED", () => {
    const row = attachQuoteProvenance(
      { strike: 25400, ltp: 112.5 },
      { ltpTimestamp: "2026-12-22T09:25:00+05:30", source: "UPSTOX_OC" },
    );
    expect(row.ltpTimestamp).toBe("2026-12-22T09:25:00+05:30");
    expect(row.source).toBe("UPSTOX_OC");

    const nowMs = Date.parse("2026-12-22T09:25:30+05:30");
    const ok = evaluateSpotParityGuard({
      liveSpot: 25410,
      impliedSpot: 25428,
      ltpTimestamp: "2026-12-22T09:25:00+05:30",
      source: "UPSTOX_OC",
      nowMs,
      enforcePost0920Settlement: true,
    });
    expect(ok.status).toBe("OK");
    expect(ok.isActionable).toBe(true);
    expect(ok.gapPts).toBe(18);

    const staleGap = evaluateSpotParityGuard({
      liveSpot: 25410,
      impliedSpot: 25530,
      ltpTimestamp: "2026-12-22T09:25:00+05:30",
      nowMs,
      maxSpotGapPts: 75,
    });
    expect(staleGap.status).toBe("STALE_CHAIN");
    expect(staleGap.isActionable).toBe(false);
    expect(staleGap.reasons.some((r) => r.includes("STALE_CHAIN"))).toBe(true);

    const pre0920 = evaluateSpotParityGuard({
      liveSpot: 25410,
      impliedSpot: 25415,
      ltpTimestamp: "2026-12-22T09:16:00+05:30",
      nowMs: Date.parse("2026-12-22T09:16:30+05:30"),
      enforcePost0920Settlement: true,
    });
    expect(pre0920.status).toBe("PRE_0920_UNSETTLED");
    expect(pre0920.isActionable).toBe(false);
  });

  it("sanitizes dead ₹0.05 ticks and solver-capped IV values", () => {
    expect(isIlliquidMinTick(0.05)).toBe(true);
    expect(isIlliquidMinTick(0)).toBe(true);
    expect(isIlliquidMinTick(12.4)).toBe(false);

    expect(sanitizeOptionIv(680, 0.05)).toBeNull();
    expect(sanitizeOptionIv(520, 45)).toBeNull();
    expect(sanitizeOptionIv(14.65, 85)).toBe(14.65);

    const s = sanitizeStrikeRow({ strike: 26000, ltp: 0.05, iv: 740 });
    expect(s.isIlliquid).toBe(true);
    expect(s.liquidityFlag).toBe("ILLIQUID_STRIKE");
    expect(s.sanitizedIv).toBeNull();

    const pool = filterLiquidSrCandidates([
      { strike: 25400, ltp: 112.5, iv: 14.2 },
      { strike: 26200, ltp: 0.05, iv: 800 },
    ]);
    expect(pool).toHaveLength(1);
    expect(pool[0].strike).toBe(25400);
  });

  it("forces NO_TRADE on conflicting bias, marks INVALIDATED, and enforces monotonic T1-T3", () => {
    const conflict = resolveUnifiedBias({
      flowBias: "CALL_FLOW_EDGE",
      scenarioBias: "BEARISH",
      ruleText: "STRICT NO CALLS",
    });
    expect(conflict.decision).toBe("NO_TRADE");
    expect(conflict.conflict).toBe(true);
    expect(conflict.reasons.length).toBeGreaterThanOrEqual(2);

    const aligned = resolveUnifiedBias({
      flowBias: "CALL_FLOW_EDGE",
      scenarioBias: "BULLISH",
    });
    expect(aligned.decision).toBe("ALLOW");
    expect(aligned.bias).toBe("BULLISH");

    expect(
      evaluateSetupInvalidation({ direction: "BULLISH", spot: 25340, eos: 25380, eor: 25520 }).status,
    ).toBe("INVALIDATED");
    expect(
      evaluateSetupInvalidation({ direction: "BEARISH", spot: 25560, eos: 25380, eor: 25520 }).status,
    ).toBe("INVALIDATED");
    expect(
      evaluateSetupInvalidation({ direction: "BULLISH", spot: 25420, eos: 25380, eor: 25520 }).status,
    ).toBe("ACTIVE");

    expect(
      sanitizeOverlayTargets({ direction: "BULLISH", entry: 100, targets: [140, 120, 90, 160] }),
    ).toEqual([120, 140, 160]);
    expect(
      sanitizeOverlayTargets({ direction: "BEARISH", entry: 100, targets: [60, 80, 110, 40] }),
    ).toEqual([80, 60, 40]);
    expect(
      sanitizeOverlayTargets({ direction: "BULLISH", entry: 100, targets: [120, 140], suppressed: true }),
    ).toEqual([]);

    expect(buildLtpChartLevels(null, null, { suppressed: true })).toEqual([]);
  });
});
