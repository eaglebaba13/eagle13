import { execSync } from "node:child_process";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";

function resolveGitCommit(): string {
  const envCommit = (process.env.VITE_GIT_COMMIT ?? process.env.SOURCE_COMMIT ?? "").trim();
  if (envCommit) return envCommit.slice(0, 12);
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim() || "local";
  } catch {
    return "local";
  }
}

const buildVersion = (process.env.VITE_BUILD_VERSION ?? process.env.npm_package_version ?? "1.0.0").trim();
const gitCommit = resolveGitCommit();
const deployedAt = (process.env.VITE_DEPLOYED_AT ?? new Date().toISOString()).trim();

export default defineConfig({
  define: {
    __EAGLEBABA_BUILD_VERSION__: JSON.stringify(buildVersion),
    __EAGLEBABA_GIT_COMMIT__: JSON.stringify(gitCommit),
    __EAGLEBABA_DEPLOYED_AT__: JSON.stringify(deployedAt),
  },
  server: {
    port: 3000,
  },
  plugins: [
    tsConfigPaths(),
    tanstackStart(),
    nitro({
      preset: "node-server",
      plugins: ["./src/lib/scheduler-startup.server.ts"],
      routeRules: {
        "/**": {
          headers: {
            "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
            "X-Frame-Options": "DENY",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "strict-origin-when-cross-origin",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
            "Content-Security-Policy":
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://s3.tradingview.com https://*.tradingview.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: ws:; frame-ancestors 'none'; base-uri 'self'; form-action 'self';",
          },
        },
      },
    }),
    react(),
    tailwindcss(),
  ],
});
