export type GtfFoBanStatus =
  | "NORMAL"
  | "IN_BAN"
  | "UPCOMING_BAN"
  | "RECENTLY_UNBANNED"
  | "N/A";

export interface GtfPreTradeChecklist {
  readonly eligibleForOptionBuying: boolean;
  readonly direction: "CE (BULLISH)" | "PE (BEARISH)" | "NEUTRAL";
  readonly expectedMovePct: number | null;
  readonly timeWindow: string;
  readonly ivContext: string;
  readonly spreadLiquidity: "LIQUID" | "MODERATE" | "EXCLUDED";
  readonly foBanStatus: GtfFoBanStatus;
  readonly riskCapPct: 1.0;
  readonly gateReason: string | null;
}

export interface GtfChecklistInput {
  readonly symbol: string;
  readonly bucket: "INDEX" | "F&O" | "GOLD" | "SILVER" | "BTC" | string;
  readonly ltp: number | null;
  readonly reversalDirection: "BULLISH_REVERSAL" | "BEARISH_REVERSAL" | "NEUTRAL";
  readonly emaStatus: "CONFIRMED_BUY" | "CONFIRMED_SELL" | "WATCH_1M_EMA" | "NEUTRAL";
  readonly suggestedSl: number | null;
  readonly tp1?: number | null;
  readonly foBanStatus?: GtfFoBanStatus;
  readonly indiaVix?: number | null;
  readonly nowMs?: number;
}

function classifyNseTimeWindow(nowMs: number): string {
  const ist = new Date(nowMs + 19_800_000);
  const wd = ist.getUTCDay();
  if (wd === 0 || wd === 6) return "Weekend (NSE Closed)";
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins < 9 * 60 + 15 || mins > 15 * 60 + 30) return "After Hours (NSE Closed)";
  if (mins <= 11 * 60 + 30) return "09:15–11:30 IST (Prime Morning)";
  if (mins < 13 * 60 + 30) return "11:30–13:30 IST (Midday Chop)";
  return "13:30–15:30 IST (Afternoon / Close)";
}

/**
 * Pure GTF Sessions 1–10 pre-trade checklist metadata builder.
 * Option-buying scope applies strictly to Indian Indices & non-ban / non-upcoming-ban F&O stocks
 * (excludes BTC, GOLD, SILVER, and banned/upcoming-ban F&O tickers).
 */
export function buildGtfPreTradeChecklist(input: GtfChecklistInput): GtfPreTradeChecklist {
  const bucketUpper = String(input.bucket).toUpperCase();
  const isIndianMarket = bucketUpper === "INDEX" || bucketUpper === "F&O";
  const foBanStatus: GtfFoBanStatus =
    bucketUpper === "F&O" ? (input.foBanStatus ?? "NORMAL") : "N/A";

  const direction: GtfPreTradeChecklist["direction"] =
    input.emaStatus === "CONFIRMED_BUY" || input.reversalDirection === "BULLISH_REVERSAL"
      ? "CE (BULLISH)"
      : input.emaStatus === "CONFIRMED_SELL" || input.reversalDirection === "BEARISH_REVERSAL"
        ? "PE (BEARISH)"
        : "NEUTRAL";

  let expectedMovePct: number | null = null;
  if (input.ltp != null && input.ltp > 0) {
    if (input.tp1 != null && Number.isFinite(input.tp1)) {
      expectedMovePct = Math.round((Math.abs(input.tp1 - input.ltp) / input.ltp) * 10000) / 100;
    } else if (input.suggestedSl != null && Number.isFinite(input.suggestedSl)) {
      const riskPts = Math.abs(input.ltp - input.suggestedSl);
      expectedMovePct = Math.round(((1.5 * riskPts) / input.ltp) * 10000) / 100;
    }
  }

  const timeWindow = isIndianMarket
    ? classifyNseTimeWindow(input.nowMs ?? Date.now())
    : "Excluded (Non-Indian 24/7)";

  let ivContext = "N/A (Non-Indian)";
  if (isIndianMarket) {
    const vix = input.indiaVix;
    if (typeof vix === "number" && Number.isFinite(vix)) {
      ivContext = vix >= 18 ? `High VIX (${vix.toFixed(1)})` : vix <= 12 ? `Low VIX (${vix.toFixed(1)})` : `Normal VIX (${vix.toFixed(1)})`;
    } else {
      ivContext = "Normal / ATM Option Context";
    }
  }

  const spreadLiquidity: GtfPreTradeChecklist["spreadLiquidity"] = !isIndianMarket
    ? "EXCLUDED"
    : bucketUpper === "INDEX"
      ? "LIQUID"
      : "MODERATE";

  let gateReason: string | null = null;
  if (!isIndianMarket) {
    gateReason = "NON_INDIAN_EXCLUDED";
  } else if (foBanStatus === "IN_BAN" || foBanStatus === "UPCOMING_BAN") {
    gateReason = `FO_${foBanStatus}`;
  }

  return {
    eligibleForOptionBuying: gateReason === null,
    direction,
    expectedMovePct,
    timeWindow,
    ivContext,
    spreadLiquidity,
    foBanStatus,
    riskCapPct: 1.0,
    gateReason,
  };
}
