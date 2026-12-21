import { afterEach, describe, expect, it, vi } from "vitest";
import type { GtfPreTradeAlertPayload } from "./gtfPreTradeAlerts";
import {
  dispatchGtfPreTradeAlert,
  sendGtfWhatsAppGroupMessage,
} from "./gtfPreTradeAlerts.server";

function makeBasePayload(
  overrides: Partial<GtfPreTradeAlertPayload> = {},
): GtfPreTradeAlertPayload {
  return {
    schema: "eaglebaba.gtf.pretrade.v1",
    mode: "PAPER_ONLY",
    liveBrokerExecution: false,
    scope: "INDIAN_INDICES_AND_NON_BAN_FNO",
    invariantRiskPct: 1.0,
    timestampIst: "2026-12-21T10:30:00+05:30",
    instrument: {
      symbol: "NIFTY",
      expiry: "24DEC",
      strike: 25600,
      optionType: "CE",
      isFnOBanned: false,
    },
    gates: {
      directionAndZone: {
        passed: true,
        htfZone: "Demand zone hold",
        bias: "BULLISH",
      },
      expectedMoveAndTime: {
        passed: true,
        expectedMovePts: 150,
        window: "Intraday session",
        legPurpose: "DIRECTIONAL",
      },
      ivAndSpread: {
        passed: true,
        ivPct: 13.4,
        ivRankTag: "LOW_TO_MID",
        spreadPts: 0.4,
      },
      riskAndInvalidation: {
        passed: true,
        riskPct: 1.0,
        entryPrice: 118.5,
        invalidationLevel: 91.92,
        targetLevel: 162.0,
      },
      noTradeGate: {
        decision: "PASS",
        reasons: [],
      },
    },
    channels: {
      telegram: true,
      whatsapp: true,
    },
    ...overrides,
  };
}

describe("dispatchGtfPreTradeAlert", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("dispatches formatted Telegram & WhatsApp alerts when all 5 gates PASS", async () => {
    const sendTelegram = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });
    const sendWhatsApp = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });

    const res = await dispatchGtfPreTradeAlert(makeBasePayload(), {
      sendTelegram,
      sendWhatsApp,
    });

    expect(res.decision).toBe("PASS");
    expect(res.suppressed).toBe(false);
    expect(res.payload.mode).toBe("PAPER_ONLY");
    expect(res.payload.liveBrokerExecution).toBe(false);
    expect(res.payload.invariantRiskPct).toBe(1.0);
    expect(res.telegram).toEqual({ status: "DELIVERED", errorCode: null });
    expect(res.whatsapp).toEqual({ status: "DELIVERED", errorCode: null });

    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendTelegram.mock.calls[0][0]).toContain("5. Gate Status: PASS");
    expect(sendTelegram.mock.calls[0][0]).toContain("Live Execution: DISABLED");

    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect(sendWhatsApp.mock.calls[0][0]).toContain("Instrument: *NIFTY 24DEC 25600 CE*");
    expect(sendWhatsApp.mock.calls[0][0]).toContain("DISABLED (Paper Ready)");
  });

  it("suppresses outbound alerts by default on NO_TRADE (e.g. BTCUSDT or F&O ban)", async () => {
    const sendTelegram = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });
    const sendWhatsApp = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });

    const res = await dispatchGtfPreTradeAlert(
      makeBasePayload({
        instrument: { symbol: "BTCUSDT", isFnOBanned: false },
      }),
      { sendTelegram, sendWhatsApp },
    );

    expect(res.decision).toBe("NO_TRADE");
    expect(res.suppressed).toBe(true);
    expect(res.reasons).toContain("Instrument outside Indian Indices / F&O scope");
    expect(res.telegram.status).toBe("SUPPRESSED");
    expect(res.whatsapp.status).toBe("SUPPRESSED");
    expect(sendTelegram).not.toHaveBeenCalled();
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it("explicitly tags NO-TRADE alerts when noTradePolicy is TAGGED", async () => {
    const sendTelegram = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });
    const sendWhatsApp = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });

    const res = await dispatchGtfPreTradeAlert(
      makeBasePayload({
        instrument: { symbol: "SAIL", isFnOBanned: true },
      }),
      { noTradePolicy: "TAGGED", sendTelegram, sendWhatsApp },
    );

    expect(res.decision).toBe("NO_TRADE");
    expect(res.suppressed).toBe(false);
    expect(res.reasons).toContain("Instrument is in F&O ban");
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect(sendTelegram.mock.calls[0][0]).toContain("5. Gate Status: NO-TRADE: Instrument is in F&O ban");
    expect(sendWhatsApp.mock.calls[0][0]).toContain("NO TRADE (Instrument is in F&O ban)");
  });

  it("isolates Telegram and WhatsApp failures without throwing", async () => {
    const sendTelegram = vi.fn().mockRejectedValue(new Error("boom"));
    const sendWhatsApp = vi.fn().mockResolvedValue({ status: "DELIVERED", errorCode: null });

    const res = await dispatchGtfPreTradeAlert(makeBasePayload(), {
      sendTelegram,
      sendWhatsApp,
    });

    expect(res.decision).toBe("PASS");
    expect(res.telegram).toEqual({ status: "FAILED", errorCode: "TELEGRAM_DISPATCH_EXCEPTION" });
    expect(res.whatsapp).toEqual({ status: "DELIVERED", errorCode: null });
  });

  it("posts WhatsApp group bridge payload when WHATSAPP_GROUP_ENABLED is true", async () => {
    process.env.WHATSAPP_GROUP_ENABLED = "true";
    process.env.WHATSAPP_GROUP_WEBHOOK_URL = "http://bridge.local:3105/send-group";
    process.env.WHATSAPP_GROUP_JID = "120363334827895116@g.us";

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const res = await sendGtfWhatsAppGroupMessage("hello gtf");
    expect(res).toEqual({ status: "DELIVERED", errorCode: null });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://bridge.local:3105/send-group",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          groupJid: "120363334827895116@g.us",
          message: "hello gtf",
        }),
      }),
    );
  });

  it("returns DISABLED when WHATSAPP_GROUP_ENABLED is not enabled", async () => {
    process.env.WHATSAPP_GROUP_ENABLED = "false";
    const res = await sendGtfWhatsAppGroupMessage("should not send");
    expect(res).toEqual({ status: "DISABLED", errorCode: "WHATSAPP_GROUP_DISABLED" });
  });
});
