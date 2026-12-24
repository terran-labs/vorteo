import type { ProviderResetView } from "@getpaseo/protocol/provider-reset";
import { formatCountdown } from "./reset-time";

export function resetCountLabel(count: number): string {
  return `${count} ${count === 1 ? "reset" : "resets"}`;
}

export function currentResetPreparation(
  prepared: ProviderResetView | null,
  current: ProviderResetView | undefined,
): ProviderResetView | null {
  if (prepared?.snapshot.status !== "available" || current?.snapshot.status !== "available") {
    return null;
  }
  return prepared.providerId === current.providerId &&
    prepared.snapshot.accountId === current.snapshot.accountId
    ? prepared
    : null;
}

function hasResetCredits(snapshot: ProviderResetView["snapshot"] | undefined): boolean {
  return snapshot?.status === "available" && snapshot.availableCount > 0;
}

export function resetPresentation(input: {
  supported: boolean;
  connected: boolean;
  open: boolean;
  current?: ProviderResetView;
  displayed?: ProviderResetView;
  readFailed?: boolean;
  positiveOnly?: boolean;
}) {
  const snapshot = input.current?.snapshot;
  const available = input.displayed?.snapshot;
  const pending = input.displayed?.operation?.state === "pending";
  return {
    showBadge: !input.positiveOnly || hasResetCredits(snapshot),
    visible:
      input.supported &&
      Boolean(snapshot || input.open || input.readFailed) &&
      snapshot?.status !== "unsupported",
    badge:
      snapshot?.status === "available"
        ? resetCountLabel(snapshot.availableCount)
        : "Resets unavailable",
    pending,
    enabled:
      input.connected &&
      input.displayed?.canRedeem === true &&
      available?.status === "available" &&
      (available.availableCount > 0 || pending),
  };
}

export function selectableResetCredits(view: ProviderResetView | undefined, now = Date.now()) {
  if (view?.snapshot.status !== "available" || !view.canSelectCredit) return [];
  return (view.snapshot.credits ?? [])
    .filter(
      (credit) =>
        credit.status === "available" &&
        (credit.expiresAt === null || credit.expiresAt * 1000 > now),
    )
    .sort(
      (a, b) =>
        (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) ||
        a.grantedAt - b.grantedAt ||
        a.id.localeCompare(b.id),
    );
}

/** An unused reset credit this close to its expiry is called out wherever its account shows. */
export const RESET_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

export interface ExpiringReset {
  /** The soonest expiry among the account's unused credits, in epoch milliseconds. */
  expiresAt: number;
}

/**
 * The account's unused reset credit that expires soonest, when that is within the warning week.
 * Providers report an expiry as an exact moment, which is used as given; a credit without one,
 * or one already past, never warns.
 */
export function soonestExpiringReset(
  view: ProviderResetView | undefined,
  now: number,
): ExpiringReset | null {
  const snapshot = view?.snapshot;
  if (snapshot?.status !== "available" || snapshot.availableCount <= 0) return null;
  let soonest = Infinity;
  for (const credit of snapshot.credits ?? []) {
    if (credit.status !== "available" || credit.expiresAt === null) continue;
    const at = credit.expiresAt * 1000;
    if (at > now && at - now <= RESET_EXPIRY_WARNING_MS && at < soonest) soonest = at;
  }
  return Number.isFinite(soonest) ? { expiresAt: soonest } : null;
}

/** "6d 4h", "22h 11m" or "9m" until the credit expires; `compact` keeps the largest unit only. */
export function resetExpiryCountdown(
  expiring: ExpiringReset,
  now: number,
  { compact = false }: { compact?: boolean } = {},
): string {
  if (expiring.expiresAt - now < 60_000) return "under 1m";
  const text = formatCountdown(new Date(expiring.expiresAt).toISOString(), now) ?? "";
  return compact ? (text.split(" ")[0] ?? text) : text;
}
