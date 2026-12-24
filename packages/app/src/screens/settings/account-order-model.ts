import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import { groupInstallationProviders, type ProviderDetectionSource } from "./shared-providers-model";

/**
 * The owner's one account order. Provider families keep their rank in `policy.order`; inside a
 * family, accounts follow their place in `providerDefinitions`. Each definition's stored order is
 * its family rank plus its account's place over 100, so the account picker, which sorts by that
 * number, lists a family's accounts in the same order as moves follow. An older app that
 * reorders families rewrites whole ranks but keeps the array, so moves keep the order.
 */

/**
 * The one sequence every list of accounts follows: stored order, unranked last, ties in
 * `providerDefinitions` order. Settings rows, Move up and Move down, and the coordinator's
 * projection to hosts all read accounts in this sequence.
 */
export function inSettingsOrder(
  definitions: readonly InstallationProvider[],
): InstallationProvider[] {
  return definitions.toSorted(
    (left, right) =>
      (left.policy.order ?? Number.MAX_SAFE_INTEGER) -
      (right.policy.order ?? Number.MAX_SAFE_INTEGER),
  );
}

/** Places within a family run 0 to 99; more accounts share the last place. */
const PLACES_PER_RANK = 100;

export function rankedOrder(rank: number, place: number): number {
  return rank + Math.min(place, PLACES_PER_RANK - 1) / PLACES_PER_RANK;
}

/** Each active definition's account place within its family, in array order. */
export function accountPlaces(
  definitions: readonly InstallationProvider[],
  sources: readonly ProviderDetectionSource[] = [],
): ReadonlyMap<string, number> {
  const places = new Map<string, number>();
  for (const family of groupInstallationProviders(inSettingsOrder(definitions), "active", sources))
    family.accounts.forEach((account, place) => {
      for (const definition of account.definitions) places.set(definition.id, place);
    });
  return places;
}

/** A family's rank: its stored whole rank, else after every ranked family. */
function familyRank(definitions: readonly InstallationProvider[], familyId: string): number {
  const own = definitions.find(
    (entry) =>
      entry.providerType === familyId && !entry.removed && entry.policy.order !== undefined,
  )?.policy.order;
  if (own !== undefined) return Math.trunc(own);
  const ranked = definitions.flatMap((entry) =>
    entry.policy.order === undefined ? [] : [Math.trunc(entry.policy.order)],
  );
  return ranked.length ? Math.max(...ranked) + 1 : 0;
}

/**
 * Puts the named accounts of a family in the given order, as a drag does. The named accounts take
 * the places they already hold between them, so a list that shows only part of a long family
 * reorders just that part. Reorders the family's definitions within the slots they already hold
 * and restamps their order; other families and removed definitions keep their places. Null when
 * nothing would change or an id is not one of the family's accounts.
 */
export function reorderAccounts(
  definitions: readonly InstallationProvider[],
  familyId: string,
  orderedAccountIds: readonly string[],
  sources: readonly ProviderDetectionSource[] = [],
): InstallationProvider[] | null {
  const family = groupInstallationProviders(inSettingsOrder(definitions), "active", sources).find(
    (entry) => entry.id === familyId,
  );
  if (!family) return null;
  const byId = new Map(family.accounts.map((account) => [account.id, account]));
  const named = new Set(orderedAccountIds);
  if (named.size !== orderedAccountIds.length) return null;
  if (orderedAccountIds.some((id) => !byId.has(id))) return null;
  let taken = 0;
  const accounts = family.accounts.map((account) =>
    named.has(account.id) ? byId.get(orderedAccountIds[taken++]!)! : account,
  );
  if (accounts.every((account, place) => account === family.accounts[place])) return null;
  const rank = familyRank(definitions, familyId);
  const sequence = accounts.flatMap((account, place) =>
    account.definitions.map((definition) => ({
      ...definition,
      policy: { ...definition.policy, order: rankedOrder(rank, place) },
    })),
  );
  const ids = new Set(sequence.map((definition) => definition.id));
  let next = 0;
  return definitions.map((definition) => (ids.has(definition.id) ? sequence[next++]! : definition));
}

/**
 * Moves an account one place up (-1) or down (1) inside its family: the keyboard and screen
 * reader path to the order a drag sets. Null when the account cannot move that way.
 */
export function moveAccount(
  definitions: readonly InstallationProvider[],
  familyId: string,
  accountId: string,
  offset: -1 | 1,
  sources: readonly ProviderDetectionSource[] = [],
): InstallationProvider[] | null {
  const family = groupInstallationProviders(inSettingsOrder(definitions), "active", sources).find(
    (entry) => entry.id === familyId,
  );
  if (!family) return null;
  const ids = family.accounts.map((account) => account.id);
  const from = ids.indexOf(accountId);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  [ids[from], ids[to]] = [ids[to]!, ids[from]!];
  return reorderAccounts(definitions, familyId, ids, sources);
}

/** The account order of one family, as moves follow it: names in order. */
export function familyAccountOrder(
  definitions: readonly InstallationProvider[],
  familyId: string,
  sources: readonly ProviderDetectionSource[] = [],
): string[] {
  return (
    groupInstallationProviders(inSettingsOrder(definitions), "active", sources)
      .find((entry) => entry.id === familyId)
      ?.accounts.map((account) => account.name) ?? []
  );
}
