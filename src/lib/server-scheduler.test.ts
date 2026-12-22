import { describe, expect, it } from "vitest";
import {
  getIstScheduleParts,
  isPastNineTwentyAmIst,
  shouldTriggerNineTwentySnapshot,
  stopScheduler,
} from "./server-scheduler.server";

describe("server-scheduler IST timezone & lifecycle", () => {
  it("computes IST date and weekday accurately across UTC/IST midnight boundary", () => {
    // 2026-12-21T20:00:00Z == 2026-12-22 01:30 IST (Tuesday)
    const afterMidnightIst = new Date("2026-12-21T20:00:00Z");
    const parts = getIstScheduleParts(afterMidnightIst);
    expect(parts.dateStr).toBe("2026-12-22");
    expect(parts.weekday).toBe("Tue");
    expect(parts.isWeekday).toBe(true);
    expect(parts.minutesSinceMidnight).toBe(90);

    // 2026-12-20T18:30:00Z == 2026-12-21 00:00 IST (Monday midnight)
    const monMidnight = new Date("2026-12-20T18:30:00Z");
    const monParts = getIstScheduleParts(monMidnight);
    expect(monParts.dateStr).toBe("2026-12-21");
    expect(monParts.weekday).toBe("Mon");
    expect(monParts.isWeekday).toBe(true);
    expect(monParts.minutesSinceMidnight).toBe(0);
  });

  it("handles Saturday/Sunday suppression and 09:19 / 09:20 / 09:21 IST triggers", () => {
    // Saturday 2026-12-19 09:30 IST
    expect(shouldTriggerNineTwentySnapshot(new Date("2026-12-19T04:00:00Z"), "").trigger).toBe(false);
    // Sunday 2026-12-20 09:30 IST
    expect(shouldTriggerNineTwentySnapshot(new Date("2026-12-20T04:00:00Z"), "").trigger).toBe(false);
    // Friday 2026-12-18 09:20 IST
    expect(shouldTriggerNineTwentySnapshot(new Date("2026-12-18T03:50:00Z"), "").trigger).toBe(true);

    // Monday 2026-12-21 around 09:20 IST
    const t0919 = new Date("2026-12-21T03:49:00Z");
    const t0920 = new Date("2026-12-21T03:50:00Z");
    const t0921 = new Date("2026-12-21T03:51:00Z");

    expect(isPastNineTwentyAmIst(t0919)).toBe(false);
    expect(isPastNineTwentyAmIst(t0920)).toBe(true);
    expect(isPastNineTwentyAmIst(t0921)).toBe(true);

    expect(shouldTriggerNineTwentySnapshot(t0919, "")).toEqual({
      trigger: false,
      dateStr: "2026-12-21",
    });
    expect(shouldTriggerNineTwentySnapshot(t0920, "")).toEqual({
      trigger: true,
      dateStr: "2026-12-21",
    });
    // Deduplicated for same IST date
    expect(shouldTriggerNineTwentySnapshot(t0921, "2026-12-21")).toEqual({
      trigger: false,
      dateStr: "2026-12-21",
    });
  });

  it("allows repeated idempotent stopScheduler() calls safely", () => {
    expect(() => stopScheduler()).not.toThrow();
    expect(() => stopScheduler()).not.toThrow();
  });
});
