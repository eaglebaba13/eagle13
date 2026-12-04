import { createFileRoute } from "@tanstack/react-router";

const BACKEND_URL = () =>
  (process.env.ICT_PAPER_BACKEND_URL || "http://eaglebaba-ict-paper:8000").replace(/\/$/, "");

export const Route = createFileRoute("/api/ict-paper/state")({
  server: {
    handlers: {
      GET: async () => {
        try {
          const resp = await fetch(`${BACKEND_URL()}/api/ict-paper/state`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(5000),
          });
          const body = await resp.text();
          return new Response(body, {
            status: resp.status,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        } catch {
          return new Response(
            JSON.stringify({ error: "ICT Paper Trading backend unavailable" }),
            {
              status: 503,
              headers: { "Content-Type": "application/json; charset=utf-8" },
            },
          );
        }
      },
    },
  },
});
