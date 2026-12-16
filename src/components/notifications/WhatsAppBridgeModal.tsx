import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Send, Smartphone, X } from "lucide-react";
import {
  getWhatsAppBridgeStatus,
  requestWhatsAppPairingCode,
  sendWhatsAppTestMessage,
  type WhatsAppBridgeStatus,
} from "@/lib/notifications/whatsapp-bridge.functions";

interface WhatsAppBridgeModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onStatusChange?: (status: WhatsAppBridgeStatus) => void;
}

export function WhatsAppBridgeModal({
  open,
  onClose,
  onStatusChange,
}: WhatsAppBridgeModalProps) {
  const [status, setStatus] = useState<WhatsAppBridgeStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getWhatsAppBridgeStatus();
      setStatus(next);
      onStatusChange?.(next);
    } finally {
      setLoading(false);
    }
  }, [onStatusChange]);

  useEffect(() => {
    if (!open) return;
    void refreshStatus();
    const id = setInterval(() => {
      void refreshStatus();
    }, 5000);
    return () => clearInterval(id);
  }, [open, refreshStatus]);

  if (!open) return null;

  const state = status?.state ?? "DISCONNECTED";

  const handlePairCode = async () => {
    setPairingBusy(true);
    setFeedback(null);
    try {
      const res = await requestWhatsAppPairingCode({ data: { phoneNumber } });
      if (res.ok && res.pairingCode) {
        setFeedback(`Pairing Code: ${res.pairingCode}`);
        await refreshStatus();
      } else {
        setFeedback(res.error || "Could not generate pairing code");
      }
    } finally {
      setPairingBusy(false);
    }
  };

  const handleSendTest = async () => {
    setTestBusy(true);
    setFeedback(null);
    try {
      const res = await sendWhatsAppTestMessage();
      setFeedback(res.message);
    } finally {
      setTestBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 font-mono">
      <div className="w-full max-w-md rounded-xl bg-[#11161f] border border-white/10 p-4 text-zinc-200 space-y-4">
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-emerald-400" />
            <span className="font-bold text-sm">WhatsApp Bridge Connect</span>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                state === "CONNECTED"
                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                  : state === "QR_READY"
                    ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
                    : "bg-rose-500/15 text-rose-300 border-rose-500/35"
              }`}
            >
              {state}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded hover:bg-white/10 text-zinc-400 cursor-pointer"
              aria-label="Close modal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {state === "CONNECTED" ? (
          <div className="space-y-3">
            <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs">
              WhatsApp Bridge is authenticated and ready to deliver Screener 1m EMA alerts.
            </div>
            <button
              type="button"
              onClick={() => void handleSendTest()}
              disabled={testBusy}
              className="w-full py-2 px-3 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold text-xs flex items-center justify-center gap-2 hover:bg-emerald-500/30 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {testBusy ? "Sending..." : "Send Test Message"}
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="p-3 rounded-lg bg-[#141b26] border border-white/10 text-center space-y-2">
              <div className="text-[11px] text-zinc-300">
                Open WhatsApp → Linked Devices → Link a Device
              </div>
              {status?.qrDataUrl ? (
                <div className="inline-block p-2 bg-white rounded-lg">
                  <img
                    src={status.qrDataUrl}
                    alt="WhatsApp Bridge QR"
                    className="w-52 h-52"
                  />
                </div>
              ) : (
                <div className="py-10 text-xs text-zinc-500">
                  {loading ? "Loading QR code..." : status?.error || "Waiting for QR code..."}
                </div>
              )}
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void refreshStatus()}
                  disabled={loading}
                  className="px-2.5 py-1 rounded bg-[#090c10] border border-white/10 text-[10px] text-zinc-300 flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                  Refresh QR
                </button>
              </div>
            </div>

            <div className="p-3 rounded-lg bg-[#141b26] border border-white/10 space-y-2">
              <div className="text-[10px] uppercase tracking-wider text-zinc-400 font-bold">
                Or Link via 8-Digit Phone Pairing Code
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder="9198XXXXXXXX"
                  className="flex-1 px-2.5 py-1.5 rounded bg-[#090c10] border border-white/10 text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:border-amber-500/40"
                />
                <button
                  type="button"
                  onClick={() => void handlePairCode()}
                  disabled={pairingBusy || !phoneNumber.trim()}
                  className="px-3 py-1.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold text-[11px] cursor-pointer disabled:opacity-50"
                >
                  {pairingBusy ? "..." : "Get Code"}
                </button>
              </div>
              {status?.pairingCode && (
                <div className="text-center py-1.5 rounded bg-[#090c10] border border-amber-500/30 text-amber-300 font-bold tracking-widest text-sm">
                  {status.pairingCode}
                </div>
              )}
            </div>
          </div>
        )}

        {feedback && (
          <div className="p-2.5 rounded bg-[#141b26] border border-white/10 text-[11px] text-zinc-200">
            {feedback}
          </div>
        )}
      </div>
    </div>
  );
}
