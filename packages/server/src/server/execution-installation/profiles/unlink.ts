import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentProfile, ProfileLibrary } from "@getpaseo/protocol/agent-profile";
import type {
  ProfileDeleteImpact,
  ProfileDefaultChange,
} from "@getpaseo/protocol/execution-installation";
import {
  isLibraryOnlyProfile,
  resolveProfileReference,
  sharedProfileType,
} from "@getpaseo/protocol/profile-library-migration";
import {
  canonicalProfileId,
  sharedProfileId,
  type ProviderDefaults,
} from "@getpaseo/protocol/provider-preferences";
import { ProfileSaveRefused } from "./merge.js";
import type { ProfileSharingState } from "./service.js";

// Cache acknowledgements and environment revisions can change without an owner edit.
export function profileDigest(state: ProfileSharingState, library: ProfileLibrary): string {
  const bindings = Object.entries(state.sources)
    .sort(([a], [b]) => {
      if (a === b) return 0;
      return a < b ? -1 : 1;
    })
    .map(([id, { projection }]) => ({
      id,
      legacy: projection?.legacyProfiles,
      accounts: projection?.workflowWorkerBindings,
      aliases: projection?.workflowAliases,
    }));
  const data = { providers: state.providers, bindings, library };
  // Schema parsing can reorder keys when a receipt is read after a restart.
  return createHash("sha256")
    .update(
      JSON.stringify(data, (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, value[key]]),
            )
          : value,
      ),
    )
    .digest("hex");
}

function profileName({ id, name }: AgentProfile) {
  return { id, name };
}

function member(library: ProfileLibrary, ref: string) {
  const resolved = resolveProfileReference(library, ref);
  if (!resolved)
    throw new ProfileSaveRefused(
      "Resolve the unknown helper reference before deleting this profile.",
    );
  return resolved;
}

function members(settings: ProviderDefaults, library: ProfileLibrary) {
  return (
    settings.workerProfileIds ?? (settings.workerProfileId ? [settings.workerProfileId] : [])
  ).map((id) => member(library, id));
}

function unlink(
  settings: ProviderDefaults,
  target: string,
  library: ProfileLibrary,
  inheritedAccount?: string,
) {
  const refs = settings.workerProfileIds;
  const remaining = refs?.filter((ref) => member(library, ref).id !== target);
  const single = settings.workerProfileId;
  const removeSingle = single && member(library, single).id === target;
  if (!removeSingle && remaining?.length === refs?.length) return false;
  // Absence may inherit a preset or lift the fence. [] is the explicit denial.
  settings.workerProfileIds = remaining ?? [];
  settings.workerProfileId = remaining?.[0] ?? "";
  if (inheritedAccount) settings.workerAccount = "";
  else delete settings.workerAccount;
  return true;
}

function cleanBindings(next: ProfileSharingState, removed: Set<string>) {
  for (const { projection } of Object.values(next.sources)) {
    if (!projection) continue;
    // Account-qualified references have local account names. Their owning workflow,
    // rather than the account spelling, identifies the single link being retired.
    for (const [type, bindings] of Object.entries(projection.workflowWorkerBindings ?? {})) {
      for (const id of Object.keys(bindings)) {
        const owner = canonicalProfileId(sharedProfileId(type, id), projection, {});
        if (removed.has(owner)) delete bindings[id];
      }
    }
    for (const [id, binding] of Object.entries(projection.legacyProfiles)) {
      if (removed.has(canonicalProfileId(id, projection, {}))) delete binding.workerProfileId;
    }
    projection.providers = structuredClone(next.providers);
  }
}

function unlinkGroup(input: {
  type: string;
  group: ProfileSharingState["providers"][string];
  library: ProfileLibrary;
  target: string;
  removed: Set<string>;
  impact: Omit<ProfileDeleteImpact, "confirmation">;
}) {
  const { type, group, library, target, removed, impact } = input;
  const defaults = structuredClone(group.defaults);
  if (unlink(group.defaults, target, library)) impact.providerDefaults.push(type);
  group.workflows = group.workflows.filter((item) => sharedProfileId(type, item.id) !== target);
  for (const workflow of group.workflows) {
    const id = sharedProfileId(type, workflow.id);
    const before = { ...defaults, ...workflow };
    const previous = members(before, library);
    const remaining = previous.filter((item) => item.id !== target);
    const changed = previous.length !== remaining.length;
    const oldSingle = before.workerProfileId;
    if (oldSingle && member(library, oldSingle).id === target) removed.add(id);
    // An inherited array may coexist with an explicit legacy mirror. Keep all
    // surviving choices even when the mirror names the deleted member.
    if (changed || removed.has(id)) {
      if (before.workerProfileIds !== undefined)
        workflow.workerProfileIds = before.workerProfileIds;
      if (oldSingle !== undefined) workflow.workerProfileId = oldSingle;
      unlink(workflow, target, library, group.defaults.workerAccount);
      impact.affected.push({ id, name: workflow.name, remaining: remaining.map(profileName) });
    }
    const after = { ...group.defaults, ...workflow };
    if (
      !isDeepStrictEqual(members(after, library), remaining) ||
      (!changed &&
        !removed.has(id) &&
        (before.workerAccount !== after.workerAccount ||
          before.workerProfileId !== after.workerProfileId ||
          !isDeepStrictEqual(before.workerProfileIds, after.workerProfileIds)))
    ) {
      throw new ProfileSaveRefused(
        `Deleting this profile would change another restriction on ${workflow.name}.`,
      );
    }
  }
}

function updateDefault(
  group: ProfileSharingState["providers"][string],
  type: string,
  target: string,
  selected: string | undefined,
) {
  if (group.defaultWorkflowId !== null && sharedProfileId(type, group.defaultWorkflowId) === target)
    group.defaultWorkflowId = group.workflows[0]?.id ?? null;
  if (!selected) return;
  const chosen = group.workflows.find((w) => sharedProfileId(type, w.id) === selected);
  if (chosen) group.defaultWorkflowId = chosen.id;
}

function changedDefaults(
  state: ProfileSharingState,
  next: ProfileSharingState,
  current: ProfileLibrary,
  library: ProfileLibrary,
  helperDefaults: string[],
): ProfileDefaultChange[] {
  const changes: ProfileDefaultChange[] = [];
  const name = (id: string | null) => (id === null ? null : profileName(member(current, id)));
  if (current.defaultProfileId !== library.defaultProfileId) {
    changes.push({
      kind: "installation",
      previous: name(current.defaultProfileId),
      replacement: name(library.defaultProfileId),
    });
  }
  for (const [provider, group] of Object.entries(next.providers)) {
    const previous = state.providers[provider].defaultWorkflowId;
    const replacement = group.defaultWorkflowId;
    if (previous !== replacement) {
      changes.push({
        kind: "provider",
        provider,
        previous: previous === null ? null : name(sharedProfileId(provider, previous)),
        replacement: replacement === null ? null : name(sharedProfileId(provider, replacement)),
      });
    }
  }
  for (const provider of helperDefaults) {
    changes.push({
      kind: "helpers",
      provider,
      previous: members(state.providers[provider].defaults, current).map(profileName),
      replacement: members(next.providers[provider].defaults, current).map(profileName),
    });
  }
  return changes;
}

type Links = Pick<ProviderDefaults, "workerProfileId" | "workerProfileIds" | "workerAccount">;

/** The profile a link names, or undefined for a link that was already broken. */
function linked(library: ProfileLibrary, ref: string | undefined) {
  return ref ? resolveProfileReference(library, ref)?.id : undefined;
}

function effectiveLinks(settings: Links, library: ProfileLibrary) {
  const refs =
    settings.workerProfileIds ?? (settings.workerProfileId ? [settings.workerProfileId] : []);
  return refs.map((ref) => linked(library, ref) ?? ref);
}

interface Relink {
  target: string;
  /** Undefined when the heir cannot be a helper: the links are then removed, not moved. */
  heir: string | undefined;
  owner?: string;
  library: ProfileLibrary;
}

/**
 * Points every link at `target` to `heir` instead, keeping each other link in its stored form.
 * A profile never ends up linking to itself or naming one helper twice.
 */
function relink(settings: Links, input: Relink, inheritedAccount?: string) {
  const { target, heir, owner, library } = input;
  const single = settings.workerProfileId;
  const refs = settings.workerProfileIds;
  let changed = linked(library, single) === target;
  const kept = new Set<string>();
  const next: string[] = [];
  for (const ref of refs ?? []) {
    const id = linked(library, ref) ?? ref;
    const hit = id === target;
    const moved = hit ? heir : id;
    changed ||= hit;
    if (moved === undefined || (hit && moved === owner) || kept.has(moved)) continue;
    kept.add(moved);
    next.push(hit ? moved : ref);
  }
  if (!changed) return false;
  if (refs) {
    settings.workerProfileIds = next;
    if (single !== undefined)
      settings.workerProfileId = heir !== undefined && kept.has(heir) ? heir : (next[0] ?? "");
  } else if (heir === undefined || heir === owner) {
    // [] is the explicit denial; absence could inherit the group's helpers.
    settings.workerProfileIds = [];
    settings.workerProfileId = "";
  } else {
    settings.workerProfileId = heir;
  }
  // The account was chosen for the deleted helper and may not fit its replacement.
  if (inheritedAccount) settings.workerAccount = "";
  else delete settings.workerAccount;
  return true;
}

function relinkGroup(input: {
  type: string;
  group: ProfileSharingState["providers"][string];
  library: ProfileLibrary;
  target: string;
  heir: string;
  moveHelperLinks: boolean;
  changed: Set<string>;
  impact: Omit<ProfileDeleteImpact, "confirmation">;
}) {
  const { type, group, library, target, heir, changed, impact } = input;
  const defaults = structuredClone(group.defaults);
  const link = { target, heir: input.moveHelperLinks ? heir : undefined, library };
  if (relink(group.defaults, link)) impact.providerDefaults.push(type);
  group.workflows = group.workflows.filter((item) => sharedProfileId(type, item.id) !== target);
  for (const workflow of group.workflows) {
    const id = sharedProfileId(type, workflow.id);
    const before = effectiveLinks({ ...defaults, ...workflow }, library);
    relink(workflow, { ...link, owner: id }, group.defaults.workerAccount);
    const inherited = { ...group.defaults, ...workflow };
    if (id === heir && effectiveLinks(inherited, library).includes(heir)) {
      // The group's helpers now include this profile; it keeps the others.
      const refs =
        inherited.workerProfileIds ??
        (inherited.workerProfileId ? [inherited.workerProfileId] : []);
      workflow.workerProfileIds = refs.filter((ref) => linked(library, ref) !== heir);
      workflow.workerProfileId = workflow.workerProfileIds[0] ?? "";
    }
    const after = effectiveLinks({ ...group.defaults, ...workflow }, library);
    if (isDeepStrictEqual(before, after)) continue;
    changed.add(id);
    impact.affected.push({
      id,
      name: workflow.name,
      remaining: helperNames(library, { ...group.defaults, ...workflow }),
    });
  }
}

/** Earlier ids and account bindings that named the deleted profile follow it to its heir. */
function moveBindings(
  next: ProfileSharingState,
  input: { target: string; heir: AgentProfile; changed: Set<string> },
) {
  const { target, heir, changed } = input;
  const heirType = isLibraryOnlyProfile(heir) ? undefined : sharedProfileType(heir.id);
  const heirWorkflow = decodeURIComponent(heir.id.split("/")[2] ?? "");
  for (const { projection } of Object.values(next.sources)) {
    if (!projection) continue;
    for (const [type, bindings] of Object.entries(projection.workflowWorkerBindings ?? {})) {
      for (const id of Object.keys(bindings)) {
        const owner = canonicalProfileId(sharedProfileId(type, id), projection, {});
        if (owner === target || changed.has(owner)) delete bindings[id];
      }
    }
    for (const [id, binding] of Object.entries(projection.legacyProfiles)) {
      const owner = canonicalProfileId(id, projection, {});
      if (changed.has(owner)) delete binding.workerProfileId;
      if (owner !== target) continue;
      // Groups can only name a profile of their own provider; the list's alias carries the rest.
      if (heirType === binding.providerType)
        projection.legacyProfiles[id] = {
          provider: binding.provider,
          providerType: binding.providerType,
          workflowId: heirWorkflow,
        };
      else delete projection.legacyProfiles[id];
    }
    for (const [type, aliases] of Object.entries(projection.workflowAliases ?? {})) {
      for (const [from, to] of Object.entries(aliases)) {
        if (sharedProfileId(type, to) !== target) continue;
        if (heirType === type) aliases[from] = heirWorkflow;
        else delete aliases[from];
      }
    }
    projection.providers = structuredClone(next.providers);
  }
}

/** Earlier ids that lead to a profile: the list's, and those each environment records. */
function earlierIds(state: ProfileSharingState, current: ProfileLibrary, target: AgentProfile) {
  const ids = [
    ...(target.legacyIds ?? []),
    ...Object.keys(current.aliases).filter((from) => current.aliases[from] === target.id),
  ];
  for (const { projection } of Object.values(state.sources)) {
    if (!projection) continue;
    for (const id of Object.keys(projection.legacyProfiles))
      if (canonicalProfileId(id, projection, {}) === target.id) ids.push(id);
    for (const [type, aliases] of Object.entries(projection.workflowAliases ?? {}))
      for (const [from, to] of Object.entries(aliases))
        if (sharedProfileId(type, to) === target.id) ids.push(sharedProfileId(type, from));
  }
  return [...new Set(ids)];
}

function helperNames(library: ProfileLibrary, settings: Links) {
  return effectiveLinks(settings, library).flatMap((ref) => {
    const profile = library.profiles.find((p) => p.id === ref);
    return profile ? [profileName(profile)] : [];
  });
}

/** A group whose default was deleted takes the heir when it holds it, else its first profile. */
function moveGroupDefault(
  group: ProfileSharingState["providers"][string],
  input: { type: string; target: string; heir: string; installationChanged: boolean },
) {
  const { type, target, heir } = input;
  const own = group.workflows.find((w) => sharedProfileId(type, w.id) === heir);
  const wasDefault =
    group.defaultWorkflowId !== null && sharedProfileId(type, group.defaultWorkflowId) === target;
  if (wasDefault) group.defaultWorkflowId = own?.id ?? group.workflows[0]?.id ?? null;
  if (input.installationChanged && own) group.defaultWorkflowId = own.id;
}

/**
 * COMPAT(profileReassign): deletes a profile and, in the same save, moves everything that named
 * it to `heirId`: earlier ids and aliases, helper links, and the default. The deleted id itself
 * becomes an earlier id of the heir, so threads, schedules and roles saved with it still launch.
 */
function planReassignment(
  state: ProfileSharingState,
  current: ProfileLibrary,
  target: AgentProfile,
  input: { heirId: string; moveHelperLinks: boolean },
) {
  const { heirId, moveHelperLinks } = input;
  const library = structuredClone(current);
  library.profiles = library.profiles.filter((p) => p.id !== target.id);
  const heir = library.profiles.find((p) => p.id === heirId);
  if (!heir) throw new ProfileSaveRefused("Choose another profile to move these to.");
  const earlier = earlierIds(state, current, target);
  const moved = [...new Set([target.id, ...earlier])].filter((id) => id !== heir.id);
  for (const id of moved) library.aliases[id] = heir.id;
  heir.legacyIds = [...new Set([...(heir.legacyIds ?? []), ...moved])];
  const installationChanged = current.defaultProfileId === target.id;
  if (installationChanged) library.defaultProfileId = heir.id;
  const nextDefault = library.profiles.find((p) => p.id === library.defaultProfileId);
  const impact: Omit<ProfileDeleteImpact, "confirmation"> = {
    revision: state.revision,
    target: profileName(target),
    affected: [],
    providerDefaults: [],
    defaultChanged: false,
    nextDefault: nextDefault ? profileName(nextDefault) : null,
    replacement: profileName(heir),
    movedEarlierIds: earlier,
    requiresConfirmation: true,
    ...(moveHelperLinks ? {} : { helperLinksRemoved: true }),
  };
  const next = structuredClone(state);
  const changed = new Set<string>();
  const link = { target: target.id, library: current };
  for (const [type, group] of Object.entries(next.providers)) {
    relinkGroup({ type, group, changed, impact, moveHelperLinks, heir: heir.id, ...link });
    moveGroupDefault(group, { type, target: target.id, heir: heir.id, installationChanged });
  }
  // Profiles the groups cannot represent keep their links only in the list.
  const helperId = moveHelperLinks ? heir.id : undefined;
  for (const profile of library.profiles) {
    const relinked = relink(profile, { ...link, heir: helperId, owner: profile.id });
    if (!relinked || changed.has(profile.id)) continue;
    changed.add(profile.id);
    impact.affected.push({ ...profileName(profile), remaining: helperNames(library, profile) });
  }
  impact.defaultChanges = changedDefaults(state, next, current, library, []);
  impact.defaultChanged = impact.defaultChanges.length > 0;
  impact.outgoingHelpers = helperNames(current, target);
  moveBindings(next, { target: target.id, heir, changed });
  return { next, library, impact };
}

export function planDeletion(
  state: ProfileSharingState,
  current: ProfileLibrary,
  profileId: string,
  replacementId?: string,
  /** False when the replacement cannot be a helper: links to the deleted profile are removed. */
  moveHelperLinks = true,
) {
  const target = current.profiles.find((p) => p.id === profileId);
  if (!target) throw new ProfileSaveRefused("This profile is no longer in the list.");
  // New threads need a profile to start with; the interface never offers this delete.
  if (current.profiles.length === 1)
    throw new ProfileSaveRefused("Keep at least one agent profile.");
  if (replacementId !== undefined)
    return planReassignment(state, current, target, { heirId: replacementId, moveHelperLinks });
  if (target.legacyIds?.length || Object.values(current.aliases).includes(profileId))
    throw new ProfileSaveRefused(`Keep ${target.name}. An earlier profile ID still uses it.`);
  const library = structuredClone(current);
  library.profiles = library.profiles.filter((p) => p.id !== profileId);
  const installationChanged = library.defaultProfileId === profileId;
  if (installationChanged) library.defaultProfileId = library.profiles[0]?.id ?? null;
  const nextDefault = library.profiles.find((p) => p.id === library.defaultProfileId);
  const impact: Omit<ProfileDeleteImpact, "confirmation"> = {
    revision: state.revision,
    target: profileName(target),
    affected: [],
    providerDefaults: [],
    defaultChanged: false,
    nextDefault: nextDefault ? profileName(nextDefault) : null,
  };
  const next = structuredClone(state);
  const removed = new Set([profileId]);
  for (const [type, group] of Object.entries(next.providers)) {
    unlinkGroup({ type, group, library: current, target: profileId, removed, impact });
    updateDefault(group, type, profileId, installationChanged ? nextDefault?.id : undefined);
  }
  // Selecting the installation replacement may also change another provider's default.
  impact.defaultChanges = changedDefaults(state, next, current, library, impact.providerDefaults);
  impact.defaultChanged = impact.defaultChanges.length > 0;
  impact.outgoingHelpers = members(target, current).map(profileName);
  impact.requiresConfirmation =
    impact.defaultChanged || impact.affected.length > 0 || impact.outgoingHelpers.length > 0;
  cleanBindings(next, removed);
  return { next, library, impact };
}
