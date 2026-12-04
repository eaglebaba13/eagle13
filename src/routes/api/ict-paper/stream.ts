import { createFileRoute } from "@tanstack/react-router";

const BACKEND_URL = () =>
  (process.env.ICT_PAPER_BACKEND_URL || "http://eaglebaba-ict-paper:8000").replace(/\/$/, "");

export const Route = createFileRoute("/api/ict-paper/stream")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const upstream = await fetch(`${BACKEND_URL()}/api/ict-paper/stream`, {
            headers: { Accept: "text/event-stream" },
            signal: request.signal,
          });
          if (!upstream.ok || !upstream.body) {
            return new Response("ICT Paper stream unavailable", { status: 503 });
          }
          return new Response(upstream.body, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
            },
          });
        } catch {
          return new Response("ICT Paper stream unavailable", { status: 503 });
        }
      },
    },
  },
});
