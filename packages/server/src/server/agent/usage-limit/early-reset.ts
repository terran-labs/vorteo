import type { ProviderUsage, ProviderUsageWindow } from "@getpaseo/protocol/messages";
import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { usageForLaunchModel } from "../account-pool/model-windows.js";

/**
 * Use of a window only grows until the window resets, and a reading trails a refusal by a few
 * points at most. So this much room, on a reading taken well after the refusal, means the
 * account got its allowance back before the reset the provider announced.
 */
const RESET_ROOM_PCT = 10;
/** Also bounds how often an account that keeps refusing despite its reading is tried again. */
const RESET_EVIDENCE_DELAY_MS = 10 * 60 * 1000;

/** What a refused turn said about the limit it hit. */
export type UsageStop = Pick<UsageLimitHold, "stoppedAt" | "window" | "claudeModelFamily">;

/** True when a reading shows the limit behind `stop` was reset after the stop. */
export function stopEndedEarly(
  reading: ProviderUsage,
  providerType: string,
  stop: UsageStop,
): boolean {
  return (
    readWellAfter(reading, Date.parse(stop.stoppedAt)) &&
    allHaveRoom(stopWindows(reading, providerType, stop))
  );
}

/** True when a reading shows room for `model` in every window, well after `sinceMs`. */
export function modelRecoveredSince(
  reading: ProviderUsage,
  target: { providerType: string; model: string; sinceMs: number },
): boolean {
  return (
    readWellAfter(reading, target.sinceMs) &&
    allHaveRoom(usageForLaunchModel(reading, target.providerType, target.model).windows)
  );
}

function readWellAfter(reading: ProviderUsage, sinceMs: number): boolean {
  if (reading.status !== "available") return false;
  return Date.parse(reading.fetchedAt ?? "") - sinceMs >= RESET_EVIDENCE_DELAY_MS;
}

function allHaveRoom(windows: readonly ProviderUsageWindow[]): boolean {
  return (
    windows.length > 0 &&
    windows.every(({ usedPct, remainingPct }) => {
      const remaining = remainingPct ?? (typeof usedPct === "number" ? 100 - usedPct : null);
      return remaining !== null && remaining >= RESET_ROOM_PCT;
    })
  );
}

/**
 * The windows that could have caused the stop, or none when the reading does not measure them
 * all. A reading that leaves out the window a turn was refused on proves nothing about it.
 *
 * KNOWN-LIMITATION(early-reset-claude-only): only a Claude stop names its window in terms the
 * usage reading can be matched to, so another provider's stop still waits for its recorded
 * reset; accepted because ending a stop on a guess sends threads back to a spent account; to
 * close: map each provider's reported window to its reading.
 */
function stopWindows(
  reading: ProviderUsage,
  providerType: string,
  stop: UsageStop,
): ProviderUsageWindow[] {
  if (providerType !== "claude") return [];
  const shared = (id: string) =>
    reading.windows.filter((window) => window.id === id && !window.claudeModelFamily);
  if (stop.window === "five_hour") return shared("five_hour");
  const weekly = shared("weekly");
  if (!stop.claudeModelFamily) return stop.window === "seven_day" ? weekly : [];
  const family = reading.windows.filter(
    (window) => window.claudeModelFamily === stop.claudeModelFamily,
  );
  return family.length > 0 && weekly.length > 0 ? [...family, ...weekly] : [];
}
