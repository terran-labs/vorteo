import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentConfigApply, AgentProfile } from "@getpaseo/protocol/messages";
import { profileModels } from "@getpaseo/protocol/agent-profile";
import {
  resolveProviderType,
  type ProviderAncestry,
} from "@getpaseo/protocol/provider-preferences";
import { sharedChoiceState } from "../shared-choices";
import { assertProfileNodeAccessSupported } from "./capabilities";

export function profilePickerAccounts(input: {
  profile: AgentProfile;
  available: readonly string[];
  providers: Readonly<Record<string, ProviderAncestry>>;
  useAccountOrder?: boolean;
}): string[] {
  const { profile, available, providers, useAccountOrder } = input;
  const shared = profile.id.startsWith("shared-profile/");
  const primary = available.filter(
    (account) =>
      account === profile.provider ||
      (shared && resolveProviderType(account, providers) === profile.provider),
  );
  if (primary.length || !useAccountOrder || !shared) return primary;
  const fallbacks = profileModels(profile).filter((line) => line.model?.trim());
  return available.filter((account) =>
    fallbacks.some(
      (line) =>
        line.provider === account || line.provider === resolveProviderType(account, providers),
    ),
  );
}

/** The accounts a draft can start on now. The draft form ignores any other account. */
export function readyAccounts(
  accounts: readonly string[],
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "enabled" | "status">[] | undefined,
): string[] {
  return accounts.filter((account) =>
    entries?.some(
      (entry) => entry.provider === account && entry.enabled && entry.status === "ready",
    ),
  );
}

/**
 * The account a profile starts on when none was pressed: the preferred one, else the first. A
 * draft drops an account that is not ready, and the profile with it, so a ready one wins there.
 */
export function defaultProfileAccount(input: {
  accounts: readonly string[];
  preferred: string | null | undefined;
  draftEntries?: Parameters<typeof readyAccounts>[1];
}): string | undefined {
  const ready = readyAccounts(input.accounts, input.draftEntries);
  const candidates = ready.length > 0 ? ready : input.accounts;
  return candidates.find((account) => account === input.preferred) ?? candidates[0];
}

/**
 * Whether an account here can run the profile. The Host tries each of a shared profile's model
 * lines on every account of that line's type, so one that offers any line's model and reasoning
 * level is enough. An account whose model list has not loaded, or failed, is not ruled out.
 */
export function profileCanRun(input: {
  profile: AgentProfile;
  available: readonly string[];
  providers: Readonly<Record<string, ProviderAncestry>>;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  useAccountOrder?: boolean;
}): boolean {
  const { profile, available, providers, entries } = input;
  const accounts = profilePickerAccounts(input);
  if (accounts.length === 0) return false;
  const shared = profile.id.startsWith("shared-profile/");
  const type = (account: string) => resolveProviderType(account, providers);
  return profileModels(profile).some((line) =>
    (shared ? available : accounts).some(
      (account) =>
        (account === line.provider || (shared && type(account) === type(line.provider))) &&
        !sharedChoiceState({
          profile: { ...profile, model: line.model, thinkingOptionId: line.thinkingOptionId },
          choices: {},
          entry: entries?.find((entry) => entry.provider === account),
        }).unavailable,
    ),
  );
}

/**
 * A profile with its blank fields resolved away. Storage keeps every field
 * optional and lets the user clear one to an empty string; applying has to know
 * the difference between "set this" and "leave whatever is there alone", and
 * every consumer would otherwise re-derive the same trim-and-drop rules.
 */
export interface MaterializedAgentProfile {
  profileId?: string;
  provider: string;
  /** Empty when the profile names no model, meaning "leave the model alone". */
  modelId: string;
  modeId: string;
  thinkingOptionId: string;
  featureValues: Record<string, unknown>;
  /** Set only when the owner pressed the account; never set by an automatic fill. */
  chosenByOwner?: boolean;
}

function trimmed(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function materializeAgentProfile(
  profile: AgentProfile,
  draftHost?: { supportsLaunch: boolean; supportsNodeAccess: boolean },
): MaterializedAgentProfile {
  const useLegacyDraft = draftHost?.supportsLaunch === false;
  if (draftHost) {
    assertProfileNodeAccessSupported(
      profile,
      draftHost.supportsLaunch && draftHost.supportsNodeAccess,
    );
  }
  if (
    useLegacyDraft &&
    (profile.instructions || profile.workerProfileId || profile.workerProfileIds?.length)
  ) {
    throw new Error(
      "Enable Vorteo Mode on a supported host to launch a preset with instructions or workers.",
    );
  }
  return {
    ...(useLegacyDraft ? {} : { profileId: profile.id }),
    provider: trimmed(profile.provider),
    modelId: trimmed(profile.model),
    modeId: trimmed(profile.modeId),
    thinkingOptionId: trimmed(profile.thinkingOptionId),
    featureValues: profile.featureValues ?? {},
  };
}

export function reconcileMaterializedProfileMode(
  profile: MaterializedAgentProfile,
  availableModeIds: readonly string[] | null,
): MaterializedAgentProfile | null {
  if (availableModeIds === null) {
    return null;
  }
  if (!profile.modeId || availableModeIds.includes(profile.modeId)) {
    return profile;
  }
  return { ...profile, modeId: "" };
}

/**
 * The payload for a running agent. Omitted fields are left alone by the daemon,
 * so a profile that names no mode does not reset the agent's mode. Provider is
 * absent because a running agent cannot change the process it is.
 */
export function toAgentConfigApply(profile: MaterializedAgentProfile): AgentConfigApply {
  return {
    ...(profile.modelId ? { modelId: profile.modelId } : {}),
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(Object.keys(profile.featureValues).length > 0
      ? { featureValues: profile.featureValues }
      : {}),
  };
}
