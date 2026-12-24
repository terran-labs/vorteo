import type { ProviderUsage, ProviderUsageWindow } from "@getpaseo/protocol/messages";
import type { UsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { usageForLaunchModel } from "../account-pool/model-windows.js";

/**
 * The one rule for what a usage reading proves about an account that refused a turn, or that a
 * thread left: whether it got its allowance back before the reset the provider announced.
 *
 * 1. The reading is taken after the stop, and measures every window that could have caused it.
 *    A reading that leaves such a window out proves nothing.
 * 2. Every one of those windows has room: at least RESET_ROOM_PCT left. Use of a window only
 *    grows until the window resets, and a reading trails a refusal by a few points at most.
 * 3. The reading is at least RESET_EVIDENCE_DELAY_MS newer than the stop, because one taken close
 *    to the stop can be an old one that has not caught up. A reset Vorteo carried out or saw
 *    confirmed after the stop (`knownResetAtMs`) needs no such wait: the first reading taken at
 *    or after it counts at once.
 *
 * A caller that knows more adds to this and never loosens it: the account order also asks for a
 * reading fresh enough to move on, above the account's own floor.
 */
export const RESET_ROOM_PCT = 10;
/** Also bounds how often an account that keeps refusing despite its reading is tried again. */
const RESET_EVIDENCE_DELAY_MS = 10 * 60 * 1000;

/** What a refused turn said about the limit it hit. */
export type UsageStop = Pick<UsageLimitHold, "stoppedAt" | "window" | "claudeModelFamily">;

/** True when a reading shows the limit behind `stop` was reset after the stop. */
export function stopEndedEarly(
  reading: ProviderUsage,
  providerType: string,
  stop: UsageStop,
  knownResetAtMs: number | null = null,
): boolean {
  return (
    readWellAfter(reading, Date.parse(stop.stoppedAt), knownResetAtMs) &&
    allHaveRoom(stopWindows(reading, providerType, stop))
  );
}

/**
 * True when a reading shows that a thread on `model` may return to the account it left at
 * `sinceMs`. A departure records no window, so the reading must measure every window a stop on
 * this model could name, and show room in all of them.
 */
export function modelRecoveredSince(
  reading: ProviderUsage,
  target: {
    providerType: string;
    model: string;
    sinceMs: number;
    knownResetAtMs?: number | null;
  },
): boolean {
  const windows = usageForLaunchModel(reading, target.providerType, target.model).windows;
  return (
    readWellAfter(reading, target.sinceMs, target.knownResetAtMs ?? null) &&
    measuresEveryWindow(windows, target.providerType) &&
    allHaveRoom(windows)
  );
}

function readWellAfter(
  reading: ProviderUsage,
  sinceMs: number,
  knownResetAtMs: number | null,
): boolean {
  if (reading.status !== "available") return false;
  const readAtMs = Date.parse(reading.fetchedAt ?? "");
  if (!(readAtMs > sinceMs)) return false;
  if (knownResetAtMs !== null && knownResetAtMs > sinceMs && readAtMs >= knownResetAtMs)
    return true;
  return readAtMs - sinceMs >= RESET_EVIDENCE_DELAY_MS;
}

/**
 * Whether the windows include every one a refusal could name. Claude refuses on its session or
 * its weekly allowance, so a reading without either says nothing about a thread that left; other
 * providers name no window, and every window their reading has is asked for room.
 */
function measuresEveryWindow(windows: readonly ProviderUsageWindow[], providerType: string) {
  if (providerType !== "claude") return true;
  const shared = (id: string) =>
    windows.some((window) => window.id === id && !window.claudeModelFamily);
  return shared("five_hour") && shared("weekly");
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
