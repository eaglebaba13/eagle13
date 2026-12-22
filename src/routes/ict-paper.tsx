import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ICTPaperTradingDashboard } from "@/components/ict-paper/ICTPaperTradingDashboard";
import { NavMenuTrigger } from "@/components/navigation/NavMenuTrigger";
import { ThemeToggle } from "@/components/ThemeToggle";
import { getMarketData, type MarketDataResponse } from "@/lib/market.functions";

export const Route = createFileRoute("/ict-paper")({
  component: IctPaperPage,
  head: () => ({
    meta: [{ title: "PAPER-TRADING DESK | EagleBABA" }],
  }),
});

function IctPaperPage() {
  const { data: marketData } = useQuery<MarketDataResponse>({
    queryKey: ["ictPaperNiftyFallback"],
    queryFn: () => getMarketData(),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });

  const niftyQuote = marketData?.nifty;
  const fallbackPrice = niftyQuote?.livePrice ?? niftyQuote?.prevDay?.close ?? null;
  const niftyFallbackQuote =
    fallbackPrice != null && Number.isFinite(fallbackPrice) && fallbackPrice > 0
      ? {
          price: fallbackPrice,
          change: niftyQuote?.change ?? null,
          changePct: niftyQuote?.changePct ?? null,
          lastVerifiedAt: niftyQuote?.updatedAt ?? null,
          label: niftyQuote?.marketState === "OPEN" ? "LIVE QUOTE FALLBACK" : "LAST CLOSE",
        }
      : null;

  return (
    <div className="min-h-screen bg-[#090c10] text-zinc-200 flex flex-col">
      <header className="px-4 xl:px-6 py-2.5 border-b border-white/10 bg-[#090c10]/95 flex items-center justify-between">
        <div className="flex items-center gap-2 font-mono text-xs">
          <span className="font-bold text-amber-400 tracking-wider">EAGLEBABA</span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-300">PAPER-TRADING DESK</span>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <NavMenuTrigger />
        </div>
      </header>
      <main className="flex-1 w-full max-w-none px-4 xl:px-6 py-4">
        <ICTPaperTradingDashboard
          streamUrl="/api/ict-paper/stream"
          stateUrl="/api/ict-paper/state"
          niftyFallbackQuote={niftyFallbackQuote}
        />
      </main>
    </div>
  );
}
