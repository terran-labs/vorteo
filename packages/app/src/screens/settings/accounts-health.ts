import type { ProviderUsage } from "@/provider-usage/types";
import { wholePercent } from "@/provider-usage/ring-reading";
import {
  connectionLabel,
  type ProviderAccount,
  type ProviderFamily,
} from "./shared-providers-model";

/** "Codex Team": the provider with the account, since two providers can share an account name. */
function accountName(family: ProviderFamily, account: ProviderAccount): string {
  const label = connectionLabel(family, account);
  return label.startsWith(family.name) ? label : `${family.name} ${label}`;
}

/** The usage window with the least left that the Host reports for an account. */
function lowestWindow(
  account: ProviderAccount,
  serverId: string | null,
  usage: readonly ProviderUsage[],
): { label: string; left: number } | null {
  if (!serverId) return null;
  const localIds = new Set(
    account.definitions.flatMap((definition) => definition.bindings[serverId] ?? []),
  );
  let lowest: { label: string; left: number } | null = null;
  for (const window of usage.flatMap((reading) =>
    localIds.has(reading.providerId) ? reading.windows : [],
  )) {
    const left = window.remainingPct ?? (window.usedPct != null ? 100 - window.usedPct : null);
    if (left !== null && (!lowest || left < lowest.left)) lowest = { label: window.label, left };
  }
  return lowest;
}

/**
 * The Accounts page at a glance: "6 accounts ready · 1 needs sign-in · Lowest: Work, Weekly 14%
 * left". Counts enabled connections of enabled providers. The lowest reading is the usage window
 * with the least left among the accounts that are ready, as the Host reports it. Null when there
 * is nothing to count.
 */
export function accountsHealthLine({
  families,
  needingSignIn,
  serverId,
  usage,
}: {
  families: readonly ProviderFamily[];
  /** Account ids whose sign-in has expired or is missing. */
  needingSignIn: ReadonlySet<string>;
  /** The Host whose usage readings are given. */
  serverId: string | null;
  usage: readonly ProviderUsage[];
}): string | null {
  let ready = 0;
  let signedOut = 0;
  let lowest: { name: string; label: string; left: number } | null = null;
  for (const family of families) {
    if (!family.enabled || !family.connected) continue;
    for (const account of family.accounts) {
      if (!account.enabled) continue;
      if (needingSignIn.has(account.id)) {
        signedOut += 1;
        continue;
      }
      ready += 1;
      const found = lowestWindow(account, serverId, usage);
      if (found && (!lowest || found.left < lowest.left)) {
        lowest = { name: accountName(family, account), ...found };
      }
    }
  }
  if (ready + signedOut === 0) return null;
  const parts = [`${ready} ${ready === 1 ? "account" : "accounts"} ready`];
  if (signedOut > 0) parts.push(`${signedOut} ${signedOut === 1 ? "needs" : "need"} sign-in`);
  if (lowest) {
    const left = wholePercent(Math.max(0, Math.min(100, lowest.left)));
    parts.push(
      left === 0
        ? `Lowest: ${lowest.name}, ${lowest.label} used up`
        : `Lowest: ${lowest.name}, ${lowest.label} ${left}% left`,
    );
  }
  return parts.join(" · ");
}
