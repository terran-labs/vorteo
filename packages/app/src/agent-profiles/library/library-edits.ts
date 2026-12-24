import {
  profileModels,
  type AgentProfile,
  type ProfileLibrary,
  type ProfileModelEntry,
} from "@getpaseo/protocol/agent-profile";

export function findProfile(library: ProfileLibrary, id: string): AgentProfile | undefined {
  return library.profiles.find((profile) => profile.id === id);
}

export function replaceProfile(library: ProfileLibrary, profile: AgentProfile): ProfileLibrary {
  if (!findProfile(library, profile.id)) throw new Error(`Unknown profile ${profile.id}.`);
  return {
    ...library,
    profiles: library.profiles.map((item) => (item.id === profile.id ? profile : item)),
  };
}

/** Older coordinators accept a library save only when no other profile needs this one. */
export function deleteProfile(library: ProfileLibrary, id: string): ProfileLibrary {
  if (!findProfile(library, id)) throw new Error(`Unknown profile ${id}.`);
  const profiles = library.profiles.filter((profile) => profile.id !== id);
  const defaultProfileId =
    library.defaultProfileId === id ? (profiles[0]?.id ?? null) : library.defaultProfileId;
  return { ...library, profiles, defaultProfileId };
}

export function makeDefault(library: ProfileLibrary, id: string): ProfileLibrary {
  if (!findProfile(library, id)) throw new Error(`Unknown profile ${id}.`);
  return { ...library, defaultProfileId: id };
}

/**
 * Why a model cannot be removed, or undefined when it can. Every profile keeps at least one
 * model; v2 shared profiles can move wholly off the provider named in their legacy id.
 */
export function removeModelBlocker(
  profile: AgentProfile,
  index: number,
  _providerLabel?: string,
): string | undefined {
  const models = profileModels(profile);
  if (index < 0 || index >= models.length) return "There is no such model.";
  if (models.length === 1) return "Keep at least one model.";
  return undefined;
}

/** Both the agent profile list and each model list use the same order rule. */
export function moveRow<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= items.length || to < 0 || to >= items.length) return items;
  const result = [...items];
  const [moving] = result.splice(from, 1);
  result.splice(to, 0, moving!);
  return result;
}

/** Only the fields exposed by the agent profile editor, never stored helper settings. */
export type ProfileWideFields = Pick<
  AgentProfile,
  | "name"
  | "nickname"
  | "icon"
  | "color"
  | "instructions"
  | "notes"
  | "skillPolicy"
  | "excludedEnvironments"
  | "nodeAccess"
  | "permissionLevel"
>;

/** "Fable 5.2 · High" for the model chip; the model id when no label is known. */
export function modelChipLabel(
  entry: ProfileModelEntry,
  labels: { model?: string; speed?: string } = {},
): string {
  const model = labels.model ?? entry.model ?? "Account's current model";
  const speed = labels.speed ?? entry.thinkingOptionId;
  return speed ? `${model} · ${speed}` : model;
}

/** The worker links a profile holds, the team first and then the single older slot. */
export function workerLinks(
  profile: Pick<AgentProfile, "workerProfileId" | "workerProfileIds">,
): string[] {
  const links = [...(profile.workerProfileIds ?? [])];
  if (profile.workerProfileId && !links.includes(profile.workerProfileId))
    links.push(profile.workerProfileId);
  return links;
}

/** The fields to save once one worker link is removed. An empty team means no workers. */
export function withoutWorkerLink(
  profile: Pick<AgentProfile, "workerProfileId" | "workerProfileIds">,
  reference: string,
): Required<Pick<AgentProfile, "workerProfileId" | "workerProfileIds">> {
  const workerProfileIds = workerLinks(profile).filter((link) => link !== reference);
  return { workerProfileIds, workerProfileId: workerProfileIds[0] ?? "" };
}

/** The fields to save once one worker link is added. */
export function withWorkerLink(
  profile: Pick<AgentProfile, "workerProfileId" | "workerProfileIds">,
  reference: string,
): Required<Pick<AgentProfile, "workerProfileId" | "workerProfileIds">> {
  const workerProfileIds = [...new Set([...workerLinks(profile), reference])];
  return { workerProfileIds, workerProfileId: workerProfileIds[0] ?? "" };
}

/**
 * The profiles a profile can still link as workers. The Host refuses a worker that is the
 * profile itself, has worker links of its own, or names no model, so those are left out.
 */
export function workerLinkCandidates(
  library: ProfileLibrary,
  profile: Pick<AgentProfile, "id" | "workerProfileId" | "workerProfileIds">,
): AgentProfile[] {
  const linked = new Set(
    workerLinks(profile).map((reference) => workerLinkTarget(library, reference)?.id ?? reference),
  );
  return library.profiles.filter(
    (candidate) =>
      candidate.id !== profile.id &&
      !linked.has(candidate.id) &&
      workerLinks(candidate).length === 0 &&
      Boolean(candidate.model?.trim()),
  );
}

/** The profile a worker link names, by its id, an earlier id or an alias. */
export function workerLinkTarget(
  library: ProfileLibrary,
  reference: string,
): AgentProfile | undefined {
  const id = library.aliases[reference] ?? reference;
  return library.profiles.find(
    (profile) => profile.id === id || profile.legacyIds?.includes(reference),
  );
}

/** The profiles whose name, nickname or a model matches every word typed. */
export function matchingProfiles(profiles: readonly AgentProfile[], query: string): number[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return profiles.flatMap((profile, index) => {
    const text = [
      profile.name,
      profile.nickname,
      ...profileModels(profile).flatMap((entry) => [entry.model, entry.provider]),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word)) ? [index] : [];
  });
}
