import type { ProviderUsage } from "../../server/messages.js";

// Loads nothing at run time: every provider reaches this file, and the message schemas that the
// stored readings need would come along otherwise.

/** Marks a reading handed out again because the check after it failed. */
export const KEPT_READING_DETAIL = "usage-check-failed";

/** The reading says a check failed and an earlier reading stands in for it. */
export function isKeptReading(reading: Pick<ProviderUsage, "details">): boolean {
  return reading.details?.some(({ id }) => id === KEPT_READING_DETAIL) ?? false;
}
