import { createServerFn } from "@tanstack/react-start";

export type WhatsAppBridgeUiState = "CONNECTED" | "QR_READY" | "DISCONNECTED";

export interface WhatsAppBridgeStatus {
  readonly state: WhatsAppBridgeUiState;
  readonly qrDataUrl: string | null;
  readonly pairingCode: string | null;
  readonly error?: string;
}

function getBridgeBaseUrls(): string[] {
  const configured = (process.env.WHATSAPP_BRIDGE_URL || "").trim().replace(/\/+$/, "");
  const defaults = [
    "http://eaglebaba-whatsapp-bridge:3105",
    "http://10.0.0.1:3105",
    "http://127.0.0.1:3105",
  ];
  return configured ? [configured, ...defaults] : defaults;
}

async function fetchBridgeJson<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = 7000,
): Promise<{ ok: boolean; data: T | null; error?: string }> {
  let lastError = "Bridge unreachable";
  for (const base of getBridgeBaseUrls()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${base}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(init.headers || {}),
        },
      });
      const json = (await resp.json().catch(() => null)) as T | null;
      if (resp.ok && json) {
        return { ok: true, data: json };
      }
      const errMsg =
        (json as { error?: string } | null)?.error || `HTTP ${resp.status}`;
      lastError = errMsg;
      if (resp.status >= 400 && resp.status < 500) {
        return { ok: false, data: json, error: errMsg };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Bridge timeout";
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, data: null, error: lastError };
}

export const getWhatsAppBridgeStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<WhatsAppBridgeStatus> => {
    const res = await fetchBridgeJson<{
      state?: WhatsAppBridgeUiState;
      qrDataUrl?: string | null;
      pairingCode?: string | null;
    }>("/qr-data");

    if (!res.ok || !res.data) {
      return {
        state: "DISCONNECTED",
        qrDataUrl: null,
        pairingCode: null,
        error: res.error,
      };
    }

    return {
      state: res.data.state ?? "DISCONNECTED",
      qrDataUrl: res.data.qrDataUrl ?? null,
      pairingCode: res.data.pairingCode ?? null,
    };
  },
);

export const requestWhatsAppPairingCode = createServerFn({ method: "POST" })
  .validator((input: { phoneNumber: string }) => ({
    phoneNumber: String(input?.phoneNumber ?? "").trim(),
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: boolean; pairingCode: string | null; error?: string }> => {
      const res = await fetchBridgeJson<{
        pairingCode?: string | null;
        error?: string;
      }>("/pair-code", {
        method: "POST",
        body: JSON.stringify({ phoneNumber: data.phoneNumber }),
      });

      if (!res.ok || !res.data) {
        return {
          ok: false,
          pairingCode: null,
          error: res.error || "Failed to generate pairing code",
        };
      }
      return {
        ok: true,
        pairingCode: res.data.pairingCode ?? null,
      };
    },
  );

export const sendWhatsAppTestMessage = createServerFn({ method: "POST" }).handler(
  async (): Promise<{ ok: boolean; message: string }> => {
    const groupJid = (
      process.env.WHATSAPP_GROUP_JID || "120363334827895116@g.us"
    ).trim();
    const res = await fetchBridgeJson<{ status?: string; error?: string }>(
      "/send-test",
      {
        method: "POST",
        body: JSON.stringify({
          groupJid,
          message:
            "[EagleBABA Screener Test] WhatsApp Bridge connected and delivering alerts.",
        }),
      },
      10_000,
    );

    if (!res.ok) {
      return {
        ok: false,
        message: res.error || "Failed to send WhatsApp test message",
      };
    }
    return {
      ok: true,
      message: "Test message sent to WhatsApp group.",
    };
  },
);
