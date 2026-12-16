export interface JournalTradeLogicInput {
  readonly symbol: string;
  readonly model: string;
  readonly direction: "LONG" | "SHORT" | string;
  readonly strategy?: "ICT" | "SCREENER_1M" | string;
  readonly entry_price: number;
  readonly sl_price: number;
  readonly initial_sl_price: number;
  readonly tp_price: number;
  readonly tp1Price?: number | null;
  readonly status: "OPEN" | "CLOSED" | string;
  readonly be_moved: boolean;
  readonly exit_reason: string | null;
  readonly kill_zone: string;
  readonly rationale: string;
  readonly setupTag?: string | null;
  readonly amdPhase?: string | null;
  readonly crtStatus?: string | null;
  readonly ifvgActive?: boolean;
  readonly trailMode?: string | null;
  readonly maxHoldMinutes?: number | null;
}

export interface TradeLogicBreakdown {
  readonly setupTrigger: string;
  readonly riskExitRule: string;
  readonly rawDetail: string;
}

const IST_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatIstTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return "—";
  const ist = new Date(parsedMs + 19_800_000);
  const day = String(ist.getUTCDate()).padStart(2, "0");
  const month = IST_MONTHS[ist.getUTCMonth()] ?? "Jan";
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${day} ${month}, ${hh}:${mm} IST`;
}

export function formatHoldDuration(
  openedAt: string,
  closedAt: string | null | undefined,
  holdMinutes?: number | null,
  nowMs: number = Date.now(),
): string {
  let mins =
    holdMinutes != null && Number.isFinite(holdMinutes) && holdMinutes >= 0
      ? Math.floor(holdMinutes)
      : -1;

  if (mins < 0) {
    const startMs = Date.parse(openedAt);
    if (!Number.isFinite(startMs)) return "—";
    const endMs = closedAt ? Date.parse(closedAt) : nowMs;
    if (!Number.isFinite(endMs)) return "—";
    mins = Math.max(0, Math.floor((endMs - startMs) / 60_000));
  }

  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function buildTradeLogicSummary(trade: JournalTradeLogicInput): TradeLogicBreakdown {
  const strat = (trade.strategy ?? "ICT").toUpperCase();
  const isScreener = strat === "SCREENER_1M";

  let setupTrigger: string;
  if (isScreener) {
    setupTrigger = `5m triple-oscillator extreme + 1m 5/15/50 EMA alignment (${trade.direction} · ${trade.kill_zone})`;
  } else {
    const modelLower = trade.model.toLowerCase();
    const confluences: string[] = [];
    if (trade.setupTag) confluences.push(trade.setupTag);
    if (trade.ifvgActive) confluences.push("IFVG");
    if (trade.crtStatus && trade.crtStatus !== "INSIDE_RANGE") confluences.push(trade.crtStatus);
    if (trade.amdPhase) confluences.push(`AMD:${trade.amdPhase}`);

    let coreMechanism = `${trade.model} Sweep + Displacement + FVG`;
    if (modelLower.includes("11")) coreMechanism = `${trade.model}: Liquidity Sweep + Opposing MSS`;
    else if (modelLower.includes("silver bullet")) coreMechanism = `${trade.model}: Time-Window Sweep + FVG`;
    else if (modelLower.includes("unicorn")) coreMechanism = `${trade.model}: Breaker Block + Overlapping FVG`;
    else if (modelLower.includes("crt")) coreMechanism = `${trade.model}: Range Sweep + Inside Close`;
    else if (modelLower.includes("ifvg")) coreMechanism = `${trade.model}: Body-Close Inverted FVG`;

    const suffix = confluences.length > 0 ? ` [${confluences.join(" · ")}]` : "";
    setupTrigger = `${coreMechanism}${suffix} (${trade.kill_zone})`;
  }

  const parts: string[] = [];
  if (isScreener) {
    if (trade.tp1Price != null) parts.push(`TP1 @ 1.5R (${trade.tp1Price}) -> BE`);
    parts.push(`TP2 @ 2.5R (${trade.tp_price})`);
    parts.push(`1m 5/15 EMA Trail`);
  } else {
    if (trade.symbol === "NIFTY50") parts.push("15-25p Index SL Cap");
    parts.push(trade.be_moved ? "BE Moved @ 75% Target" : "Auto-BE @ 75% Target");
    parts.push(`Max Hold ${trade.maxHoldMinutes ?? 240}m`);
  }

  if (trade.status === "CLOSED" && trade.exit_reason) {
    parts.push(`Exit: ${trade.exit_reason}`);
  } else {
    parts.push("Status: ACTIVE");
  }

  return {
    setupTrigger,
    riskExitRule: parts.join(" · "),
    rawDetail: trade.rationale,
  };
}
