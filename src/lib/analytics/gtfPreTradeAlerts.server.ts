// Server-only GTF Pre-Trade Alert dispatcher.
// Wires evaluateGtfGates(), formatTelegramGtfAlert(), and formatWhatsAppGtfAlert()
// into the existing Telegram transport and whatsapp-web.js group bridge.
// PAPER_ONLY: liveBrokerExecution is strictly forced to false.
// NEVER expose TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, or bridge credentials to clients.

import {
  evaluateGtfGates,
  formatTelegramGtfAlert,
  formatWhatsAppGtfAlert,
  type GtfDecision,
  type GtfPreTradeAlertPayload,
} from "./gtfPreTradeAlerts";
import {
  postTelegramMessage,
  type TelegramDeliveryStatus,
} from "../smart-alerts/telegram-delivery.server";

export type GtfNoTradePolicy = "SUPPRESS" | "TAGGED";

export type GtfChannelDispatchStatus =
  | "DELIVERED"
  | "SUPPRESSED"
  | "DISABLED"
  | "FAILED"
  | "RETRYABLE_FAILURE"
  | "CONFIGURATION_ERROR";

export interface GtfChannelDispatchResult {
  readonly status: GtfChannelDispatchStatus;
  readonly errorCode: string | null;
}

export interface GtfPreTradeDispatchResult {
  readonly decision: GtfDecision;
  readonly suppressed: boolean;
  readonly reasons: readonly string[];
  readonly payload: GtfPreTradeAlertPayload;
  readonly telegramText: string;
  readonly whatsappText: string;
  readonly telegram: GtfChannelDispatchResult;
  readonly whatsapp: GtfChannelDispatchResult;
}

export interface GtfPreTradeDispatchOptions {
  /**
   * Controls how failed gates (`NO_TRADE`) are handled:
   * - `"SUPPRESS"` (default): never sends outbound alerts for failed gates.
   * - `"TAGGED"`: sends explicitly tagged `NO-TRADE` diagnostic messages only.
   */
  readonly noTradePolicy?: GtfNoTradePolicy;
  readonly sendTelegram?: (
    text: string,
  ) => Promise<{ status: TelegramDeliveryStatus; errorCode: string | null }>;
  readonly sendWhatsApp?: (text: string) => Promise<GtfChannelDispatchResult>;
  readonly timeoutMs?: number;
}

const DEFAULT_WHATSAPP_WEBHOOK_URL = "http://eaglebaba-whatsapp-bridge:3105/send-group";
const DEFAULT_WHATSAPP_GROUP_JID = "120363334827895116@g.us";

function isEnvTruthy(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Send a plain-text WhatsApp message via the self-hosted whatsapp-web.js group bridge.
 * Never throws; never logs secret values.
 */
export async function sendGtfWhatsAppGroupMessage(
  text: string,
  timeoutMs = 5_000,
): Promise<GtfChannelDispatchResult> {
  if (!isEnvTruthy(process.env.WHATSAPP_GROUP_ENABLED)) {
    return { status: "DISABLED", errorCode: "WHATSAPP_GROUP_DISABLED" };
  }

  const webhookUrl = (
    process.env.WHATSAPP_GROUP_WEBHOOK_URL || DEFAULT_WHATSAPP_WEBHOOK_URL
  ).trim();
  const groupJid = (
    process.env.WHATSAPP_GROUP_JID || DEFAULT_WHATSAPP_GROUP_JID
  ).trim();

  if (!webhookUrl || !groupJid) {
    return { status: "CONFIGURATION_ERROR", errorCode: "MISSING_WHATSAPP_CONFIG" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupJid, message: text }),
    });
    if (!res.ok) {
      return {
        status: res.status === 429 || res.status >= 500 ? "RETRYABLE_FAILURE" : "FAILED",
        errorCode: `WHATSAPP_HTTP_${res.status}`,
      };
    }
    return { status: "DELIVERED", errorCode: null };
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { status: "RETRYABLE_FAILURE", errorCode: "WHATSAPP_TIMEOUT" };
    }
    return { status: "RETRYABLE_FAILURE", errorCode: "WHATSAPP_NETWORK_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Evaluate all 5 GTF pre-trade gates, enforce PAPER_ONLY + liveBrokerExecution: false
 * + invariantRiskPct: 1.0 + Indian Indices / non-ban F&O scope, and dispatch formatted
 * Telegram and WhatsApp alerts independently.
 *
 * By default, `NO_TRADE` payloads are suppressed (`suppressed: true`) so failed gates
 * never masquerade as actionable entries.
 */
export async function dispatchGtfPreTradeAlert(
  rawPayload: GtfPreTradeAlertPayload,
  options: GtfPreTradeDispatchOptions = {},
): Promise<GtfPreTradeDispatchResult> {
  // Always normalize & re-evaluate all 5 gates and safety invariants before formatting.
  const evaluated = evaluateGtfGates({
    ...rawPayload,
    mode: "PAPER_ONLY",
    liveBrokerExecution: false,
    invariantRiskPct: 1.0,
    scope: "INDIAN_INDICES_AND_NON_BAN_FNO",
  });

  const telegramText = formatTelegramGtfAlert(evaluated);
  const whatsappText = formatWhatsAppGtfAlert(evaluated);
  const decision = evaluated.gates.noTradeGate.decision;
  const reasons = evaluated.gates.noTradeGate.reasons;
  const noTradePolicy: GtfNoTradePolicy = options.noTradePolicy ?? "SUPPRESS";

  if (decision === "NO_TRADE" && noTradePolicy === "SUPPRESS") {
    return {
      decision,
      suppressed: true,
      reasons,
      payload: evaluated,
      telegramText,
      whatsappText,
      telegram: { status: "SUPPRESSED", errorCode: "NO_TRADE_SUPPRESSED" },
      whatsapp: { status: "SUPPRESSED", errorCode: "NO_TRADE_SUPPRESSED" },
    };
  }

  const sendTelegram = options.sendTelegram ?? ((msg) => postTelegramMessage(msg));
  const sendWhatsApp =
    options.sendWhatsApp ?? ((msg) => sendGtfWhatsAppGroupMessage(msg, options.timeoutMs));

  const telegramWanted = evaluated.channels?.telegram ?? true;
  const whatsappWanted = evaluated.channels?.whatsapp ?? true;

  const [telegram, whatsapp] = await Promise.all([
    telegramWanted
      ? sendTelegram(telegramText).catch(
          (): GtfChannelDispatchResult => ({
            status: "FAILED",
            errorCode: "TELEGRAM_DISPATCH_EXCEPTION",
          }),
        )
      : Promise.resolve<GtfChannelDispatchResult>({
          status: "DISABLED",
          errorCode: "CHANNEL_OPT_OUT",
        }),
    whatsappWanted
      ? sendWhatsApp(whatsappText).catch(
          (): GtfChannelDispatchResult => ({
            status: "FAILED",
            errorCode: "WHATSAPP_DISPATCH_EXCEPTION",
          }),
        )
      : Promise.resolve<GtfChannelDispatchResult>({
          status: "DISABLED",
          errorCode: "CHANNEL_OPT_OUT",
        }),
  ]);

  return {
    decision,
    suppressed: false,
    reasons,
    payload: evaluated,
    telegramText,
    whatsappText,
    telegram: { status: telegram.status, errorCode: telegram.errorCode },
    whatsapp: { status: whatsapp.status, errorCode: whatsapp.errorCode },
  };
}
