import type { AgentProfile } from "@getpaseo/protocol/messages";
import { isPayPerUseProvider } from "@/create-agent-preferences/preferences";

/**
 * Where a new thread starts (the owner's rule):
 * 1. The profile used last, found through the list's aliases when it was renamed.
 * 2. Otherwise the provider used last, as older apps also remember it. This covers the first
 *    run after an update and a remembered profile that has since been removed. It never
 *    presents the default profile as "last used".
 * 3. Only when nothing was used at all: the first subscription account in the owner's account
 *    order, on that account's own default model and settings, so Send works at once. A model
 *    gateway (paid per use) is skipped, unless it is the only account that can launch.
 */
export type NewThreadStart =
  | { kind: "profile"; profileId: string }
  | { kind: "last-provider"; provider: string }
  | { kind: "first-account"; provider: string }
  | { kind: "none" };

type SavedProfileName = Pick<AgentProfile, "id" | "name" | "legacyIds">;

export interface NewThreadStartInput {
  /** The remembered last-used profile id, if one is stored. */
  lastUsedProfileId?: string | null;
  /** Earlier profile ids mapped to their profile in the shared list. */
  aliases?: Readonly<Record<string, string>>;
  /** Profiles a new thread here can start on. */
  availableProfileIds: readonly string[];
  /** The last-used provider from the create-agent preferences. */
  lastUsedProvider?: string | null;
  /** Local provider ids of the owner's account order, in order. */
  orderedProviders: readonly string[];
  /** Providers that can launch now, in the Settings order. */
  availableProviders: readonly string[];
}

export function chooseNewThreadStart(input: NewThreadStartInput): NewThreadStart {
  if (input.lastUsedProfileId) {
    const id = input.aliases?.[input.lastUsedProfileId] ?? input.lastUsedProfileId;
    if (input.availableProfileIds.includes(id)) return { kind: "profile", profileId: id };
  }
  if (input.lastUsedProvider) return { kind: "last-provider", provider: input.lastUsedProvider };
  // KNOWN-LIMITATION(first-account-without-order): providers outside the saved order (or every
  // provider, with no order) follow it in the Settings order; accepted because a brand-new
  // install often has no order yet; to close: create the order when the first account connects.
  const launchable = [
    ...input.orderedProviders.filter((provider) => input.availableProviders.includes(provider)),
    ...input.availableProviders.filter((provider) => !input.orderedProviders.includes(provider)),
  ];
  // Nobody chose a pay-per-use account yet, so the first subscription account wins.
  const subscription = launchable.find((provider) => !isPayPerUseProvider(provider));
  if (subscription) return { kind: "first-account", provider: subscription };
  // A gateway only when nothing else can launch: an install whose only connected account is a
  // gateway made that choice by connecting it, and Send must still work at once.
  const gateway = launchable[0];
  return gateway ? { kind: "first-account", provider: gateway } : { kind: "none" };
}

/** Send needs either a saved profile or a chosen account that can launch on its defaults. */
export function newThreadConfigurationReady(input: {
  selectedProfileId?: string | null;
  selectedProvider?: string | null;
  availableProviders: readonly string[];
}): boolean {
  if (input.selectedProfileId) return true;
  return Boolean(
    input.selectedProvider && input.availableProviders.includes(input.selectedProvider),
  );
}

/** Local provider ids from the host's account-order status rows, keeping their order. */
export function orderedProvidersFromStatus(
  rows: readonly { providerId: string | null }[] | null | undefined,
): string[] {
  if (!rows) return [];
  return rows.flatMap((row) => (row.providerId ? [row.providerId] : []));
}

/**
 * Says which remembered profile a new thread could not start on and what it starts on instead, so
 * the owner never lands on a substitute unawares. Undefined until the saved profiles are known.
 */
export function missingProfileNote(input: {
  /** The remembered profile, with aliases resolved, that cannot start here. */
  profileId: string;
  savedProfiles: readonly SavedProfileName[] | null;
  /** The profile the draft is on now; none means the account's own defaults. */
  currentProfileId?: string;
}): string | undefined {
  const { profileId, savedProfiles, currentProfileId } = input;
  if (!savedProfiles) return undefined;
  const missing = savedProfiles.find(
    ({ id, legacyIds }) => id === profileId || legacyIds?.includes(profileId),
  );
  const current = savedProfiles.find(({ id }) => id === currentProfileId);
  const instead = `using ${current?.name ?? "defaults"}`;
  if (!missing) return `Last profile was removed — ${instead}.`;
  return `Last profile "${missing.name}" isn't available here — ${instead}.`;
}
