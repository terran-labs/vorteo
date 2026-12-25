import type { ProviderUsage, ProviderUsageWindow } from "@getpaseo/protocol/messages";
import type { ResetClears } from "../../server/agent/agent-sdk-types.js";
import { toneFromUsedPct } from "./usage.js";

/** A reset the provider accepted, standing in until a usage check made after it is accepted. */
export interface ResetMark {
  appliedAtMs: number;
  clears: ResetClears;
}

function isUsedUp(window: ProviderUsageWindow): boolean {
  return (window.usedPct ?? 0) >= 100 || window.remainingPct === 0;
}

function withPercents(
  window: ProviderUsageWindow,
  usedPct: number | null,
  remainingPct: number | null,
): ProviderUsageWindow {
  return {
    ...window,
    usedPct,
    remainingPct,
    tone: toneFromUsedPct(usedPct),
    // The pace and run-out were worked out from the reading the reset replaced.
    runsOutAt: null,
    shortfallPct: null,
    forecast: undefined,
    updating: true,
  };
}

/**
 * The account's last reading as the reset left it. A window the reset clears reads as unused. A
 * used-up window it does not name reads as unknown: neither out nor available. Other windows
 * keep their last measured value.
 */
export function applyResetMark(usage: ProviderUsage, mark: ResetMark): ProviderUsage {
  if (usage.status !== "available") return usage;
  const { clears } = mark;
  const appliedAt = new Date(mark.appliedAtMs).toISOString();
  return {
    ...usage,
    fetchedAt: appliedAt,
    resetAppliedAt: appliedAt,
    windows: usage.windows.map((window) => {
      if (clears.scope === "account" || clears.windowIds.includes(window.id))
        return withPercents(window, 0, 100);
      return isUsedUp(window) ? withPercents(window, null, null) : window;
    }),
  };
}
