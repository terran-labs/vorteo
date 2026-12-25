import { profileModels, type AgentProfile } from "@getpaseo/protocol/agent-profile";
import { resolveProfileLineMode } from "@getpaseo/protocol/profile-permission-level";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import type {
  ProfileModelChoice,
  ProfileRoute,
  ProfileRouteInput,
} from "../account-order/profile-route.js";
import { profileModelsForRoute, resolveSavedProfileRoute } from "../account-order/profile-route.js";
import { isGatewayAccount, localConfiguredProvider } from "../account-order/profile-facts.js";
import { profileExcluded, type ReadProjectExclusions } from "./project-exclusions.js";
import type { NotReadyCause } from "../account-order/profile-route.js";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { ProfileLaunchError, profileLineLaunchMode } from "./profile.js";
import { accountLabel } from "../account-order/owner-send.js";
import { installationProviderReference } from "@getpaseo/protocol/installation-settings";

/** Reads the order and account facts for one profile launch (see account-order/profile-facts). */
export type ReadProfileRouteFacts = (input: {
  choices: readonly ProfileModelChoice[];
  cwd?: string;
  /** Local accounts the launch's project excludes: skipped, and never counted as subscriptions. */
  excludedAccounts?: readonly string[];
  /** On an installation daemon, the only local accounts that can launch here (bound for it). */
  routableAccounts?: readonly string[];
  /** The account the owner picked for this launch; only it is read. */
  explicitAccount?: string | null;
}) => Promise<
  Pick<ProfileRouteInput, "order" | "accounts" | "nowMs" | "subscriptionTypes"> & {
    /** Catalog labels for the profile's model ids, for the owner-facing hold text. */
    modelLabels?: Record<string, string>;
    /** The owner's time zone (IANA name) for the reset time in that text; absent: UTC, named. */
    timeZone?: string;
    /** Accounts the profile could use whose catalog was still loading at the launch deadline. */
    catalogLoading?: string[];
    /** Unnamed gateways of a type the profile names, still loading (not waited for). */
    gatewaysLoading?: string[];
    /** Subscription accounts the profile could use that are turned off (outside the order). */
    subscriptionsTurnedOff?: string[];
    /** How long the reads before the launch waited. */
    waitedMs?: number;
  }
>;

/** Where a routing decision that the owner may ask about is written (the daemon log). */
export interface ProfileRouteLog {
  info(fields: Record<string, unknown>, message: string): void;
}

/**
 * No account can run any of the profile's models now. The message is for the owner; `hold`
 * keeps the machine facts (each model's per-account reasons, the earliest reset as ISO).
 */
export class ProfileRouteHoldError extends ProfileLaunchError {
  constructor(
    profileId: string,
    message: string,
    readonly hold: Extract<ProfileRoute, { kind: "hold" }>,
  ) {
    super(profileId, message, "profile-route-hold");
    this.name = "ProfileRouteHoldError";
  }
}

/**
 * A NEW thread on a profile from the shared list starts on the first of its models, in the
 * profile's order, that an account in the owner's order can run now (model order first); a
 * single-model profile is a list of one. An account the owner picked for this thread
 * (`accountChosenByOwner`) is the only account tried. A profile that inherits its model, and
 * launches without a library profile, are unchanged. This never moves an existing thread.
 */
export async function routeNewThreadProfile(input: {
  config: { profileId?: string; provider?: string; accountChosenByOwner?: boolean };
  built: AgentSessionConfig;
  settings: MutableDaemonConfig | undefined;
  readFacts: ReadProfileRouteFacts | undefined;
  /** The project's exclusions for the launch's folder; read before anything else routing reads. */
  readExclusions?: ReadProjectExclusions;
  logger?: ProfileRouteLog;
}): Promise<AgentSessionConfig> {
  const { config, settings, readFacts, logger } = input;
  // The flag describes this launch only: it never reaches the agent, its record or a replay.
  const built = withoutLaunchFlags(input.built);
  const profile = routableProfile(config.profileId, settings);
  if (!profile || !readFacts) return lineChecked(built, settings);
  const project = await projectStepsAside(input.readExclusions, config, built, profile);
  if (project === null) return lineChecked(built, settings);
  const { excludedAccounts, routableAccounts } = project;
  const models = profileModelsForRoute(profile);
  if (!models) {
    await checkInheritLaunch({
      profile,
      built,
      config,
      settings,
      readFacts,
      excludedAccounts,
      routableAccounts,
    });
    return lineChecked(built, settings);
  }
  const explicitAccount =
    config.accountChosenByOwner && config.provider
      ? installationProviderReference(config.provider, settings?.providers ?? {})
      : null;
  const facts = await readFacts({
    choices: models.models,
    cwd: built.cwd,
    explicitAccount,
    excludedAccounts,
    routableAccounts,
  });
  if (explicitAccount && config.provider)
    assertPickedAccountReady(profile.id, config.provider, facts, settings, routableAccounts);
  if (unknownCatalogSkipsRouting(profile.id, built.provider, facts, logger)) {
    assertUnroutedGatewayMayPay({
      profile,
      built,
      config,
      settings,
      facts,
      excludedAccounts,
      routableAccounts,
    });
    return lineChecked(built, settings);
  }
  const route = resolveSavedProfileRoute(profile, {
    ...facts,
    explicitAccount,
    currentProviderType: null,
  });
  if (
    route.kind === "hold" &&
    gatewayMayStillOffer(profile.id, built.provider, facts, settings, logger)
  ) {
    assertUnroutedGatewayMayPay({
      profile,
      built,
      config,
      settings,
      facts,
      excludedAccounts,
      routableAccounts,
    });
    return lineChecked(built, settings);
  }
  if (route.kind === "hold") {
    const text = describeHold(profile, route, {
      account: (ref) => labelOf(settings, ref),
      model: (model) => facts.modelLabels?.[model] ?? model,
      timeZone: facts.timeZone,
      nowMs: facts.nowMs,
      pickedAccount: explicitAccount,
      turnedOff: facts.subscriptionsTurnedOff,
      gatewaysToPick: facts.gatewaysLoading,
    });
    throw new ProfileRouteHoldError(profile.id, text, route);
  }
  return applyRoute(profile, built, route);
}

type RouteFacts = Awaited<ReturnType<ReadProfileRouteFacts>>;

/** A launch the route did not decide runs the line it was built with: check it now. */
function lineChecked(
  built: AgentSessionConfig,
  settings: MutableDaemonConfig | undefined,
): AgentSessionConfig {
  const profile = built.profileLaunch?.profile;
  if (profile?.permissionLevel !== undefined) profileLineLaunchMode(profile, settings);
  return built;
}

/**
 * A profile with no model of its own is not routed. A pressed account is still judged first
 * (refused when turned off, signed out, failing or gone); an unpressed one meets the money rule.
 */
async function checkInheritLaunch(input: Parameters<typeof assertInheritMayPay>[0]): Promise<void> {
  const { profile, built, config, settings, readFacts, excludedAccounts } = input;
  if (!config.accountChosenByOwner || !built.provider) {
    await assertInheritMayPay(input);
    return;
  }
  const providers = settings?.providers ?? {};
  const facts = await readFacts({
    choices: [
      { model: built.model ?? "", provider: resolveProviderType(built.provider, providers) },
    ],
    cwd: built.cwd,
    explicitAccount: installationProviderReference(built.provider, providers),
    excludedAccounts,
    routableAccounts: input.routableAccounts,
  });
  assertPickedAccountReady(profile.id, built.provider, facts, settings, input.routableAccounts);
}

const PICKED_NOT_READY: Record<NotReadyCause, string> = {
  "turned-off": "is turned off.",
  "signed-out": "is signed out.",
  error: "has an error.",
};

/**
 * The account the owner pressed is judged first: one that is turned off, signed out, failing or
 * gone is refused with that cause, naming it. No launch, and never another account. A catalog
 * that is only still loading is not a refusal (the launch then runs unrouted on it, as today).
 */
function assertPickedAccountReady(
  profileId: string,
  providerId: string,
  facts: RouteFacts,
  settings: MutableDaemonConfig | undefined,
  routableAccounts: readonly string[] | undefined,
): void {
  if (facts.catalogLoading?.includes(providerId)) return;
  const name = settings ? accountLabel(settings, providerId) : providerId;
  if (gatewayNotBoundHere(providerId, settings, routableAccounts))
    throw pickedRefusal(profileId, gatewayNotSetUpMessage(name));
  const picked = facts.accounts.find((account) => account.providerId === providerId);
  if (!picked) throw pickedRefusal(profileId, accountGoneMessage(providerId, settings));
  if (picked.ready) return;
  const cause = picked.notReady ? PICKED_NOT_READY[picked.notReady] : "isn't ready.";
  throw pickedRefusal(profileId, `${name} ${cause}`);
}

function pickedRefusal(profileId: string, message: string): ProfileRouteHoldError {
  return new ProfileRouteHoldError(profileId, message, {
    kind: "hold",
    reason: "unknown-account",
    models: [],
    earliestResetAt: null,
  });
}

/**
 * Before the profile is resolved: the account a new thread names must still exist here.
 * Otherwise resolving a remembered profile for it would fail with a misleading workflow error.
 * An account with its own settings entry exists unless removed; any other one exists when the
 * daemon has a client registered for it (built-in and plugin-provided providers, such as
 * Antigravity, have no settings entry until the owner changes one; the launch uses that client).
 */
export function assertLaunchAccountConfigured(
  profileId: string | undefined,
  providerId: string | undefined,
  settings: MutableDaemonConfig | undefined,
  registered: (providerId: string) => boolean,
): void {
  if (!providerId || !settings) return;
  const override = settings.providers?.[providerId] as { removed?: boolean } | undefined;
  const configured = override ? override.removed !== true : registered(providerId);
  if (configured) return;
  throw new ProfileLaunchError(
    profileId ?? "",
    accountGoneMessage(providerId, settings),
    "account-not-configured",
  );
}

/**
 * A gateway this daemon still has (its settings entry, not removed, and its client) that the
 * installation does not bind here right now: its saved gateways are paused because their
 * definitions file could not be read when the coordinator started. A removed gateway has neither
 * an entry nor a client and is refused by the launch check with the removed-account message.
 */
function gatewayNotBoundHere(
  providerId: string,
  settings: MutableDaemonConfig | undefined,
  routableAccounts: readonly string[] | undefined,
): boolean {
  if (!settings || !routableAccounts || routableAccounts.includes(providerId)) return false;
  const entry = settings.providers?.[providerId] as { removed?: boolean } | undefined;
  return Boolean(entry && entry.removed !== true && isGatewayAccount(providerId, settings));
}

function gatewayNotSetUpMessage(name: string): string {
  return `${name} isn't set up on this installation right now. Pick another account. If its gateway settings were just restored, restart Vorteo.`;
}

/**
 * "Work isn't available any more. Pick another account." while this daemon still knows the
 * account's label; otherwise the account is named by its id, in a sentence that still reads.
 */
function accountGoneMessage(providerId: string, settings: MutableDaemonConfig | undefined): string {
  const label = settings ? accountLabel(settings, providerId) : providerId;
  // KNOWN-LIMITATION(removed-account-named-by-id): a removed account has no label left on the
  // daemon, so the refusal names it by its id ("The account you picked (gateway-account-…) isn't
  // available any more."); accepted because the refusal itself is right and names the account
  // the owner can recognise from his draft; to close: the app sends the label it last showed
  // with the request, or the coordinator keeps the labels of removed accounts.
  if (label === providerId)
    return `The account you picked (${providerId}) isn't available any more. Pick another account.`;
  return `${label} isn't available any more. Pick another account.`;
}

/** The list profile a launch names, when the daemon has the list; otherwise nothing is routed. */
function routableProfile(
  profileId: string | undefined,
  settings: MutableDaemonConfig | undefined,
): AgentProfile | undefined {
  const library = (settings as { profileLibrary?: Parameters<typeof resolveProfileReference>[0] })
    ?.profileLibrary;
  if (!profileId || !library) return undefined;
  return resolveProfileReference(library, profileId, settings?.providers ?? {});
}

/**
 * The accounts the launch's project excludes, or null when routing must step aside: the project
 * excludes the profile, or the account the owner picked. The launch check after routing then
 * refuses with its own message, at once, before anything else routing would read or wait for.
 */
async function projectStepsAside(
  readExclusions: ReadProjectExclusions | undefined,
  config: { profileId?: string; provider?: string; accountChosenByOwner?: boolean },
  built: AgentSessionConfig,
  profile: AgentProfile,
): Promise<{
  excludedAccounts: readonly string[];
  routableAccounts: readonly string[] | undefined;
} | null> {
  const exclusions = (await readExclusions?.(built.cwd)) ?? null;
  const excludedProfile = profileExcluded(exclusions, {
    requested: config.profileId,
    profileId: built.profileLaunch?.profile.id ?? profile.id,
    workflowId: built.profileLaunch?.workflowId,
  });
  const accounts = exclusions?.accounts ?? [];
  const excludedPick = Boolean(
    config.accountChosenByOwner && config.provider && accounts.includes(config.provider),
  );
  if (excludedProfile || excludedPick) return null;
  // On an installation daemon only the accounts the installation binds here can launch; a
  // standalone daemon (no exclusions read) keeps every account, as before.
  return { excludedAccounts: accounts, routableAccounts: exclusions?.boundAccounts };
}

/**
 * A profile with no model of its own is not routed: it runs on the draft's account and that
 * account's own model. The money rule still holds for it: an unpicked, unnamed pay-per-use
 * account (a model gateway) does not run when a subscription of its provider type is configured
 * here. Then the launch holds and says how to pay on purpose. Nothing else is judged, so every
 * other launch of such a profile starts as it does today.
 */
async function assertInheritMayPay(input: {
  profile: AgentProfile;
  built: AgentSessionConfig;
  config: { provider?: string; accountChosenByOwner?: boolean };
  settings: MutableDaemonConfig | undefined;
  readFacts: ReadProfileRouteFacts;
  excludedAccounts: readonly string[];
  routableAccounts?: readonly string[];
}): Promise<void> {
  const { profile, built, config, settings } = input;
  const providerId = built.provider;
  if (!settings || !providerId || !isGatewayAccount(providerId, settings)) return;
  // An excluded draft account is refused by the launch check with its own message.
  if (input.excludedAccounts.includes(providerId)) return;
  if (config.accountChosenByOwner) return;
  const name = labelOf(
    settings,
    installationProviderReference(providerId, settings.providers ?? {}),
  );
  // A paused gateway is not used, and the hint never sends the owner to it.
  if (gatewayNotBoundHere(providerId, settings, input.routableAccounts))
    throw new ProfileRouteHoldError(
      profile.id,
      `${profile.name} runs on the account's own model. ${gatewayNotSetUpMessage(name)}`,
      { kind: "hold", reason: "no-route", models: [], earliestResetAt: null },
    );
  if (profileModels(profile).some((entry) => entry.provider === providerId)) return;
  const providerType = resolveProviderType(providerId, settings.providers ?? {});
  const facts = await input.readFacts({
    choices: [{ model: built.model ?? "", provider: providerType }],
    cwd: built.cwd,
    explicitAccount: null,
    excludedAccounts: input.excludedAccounts,
    routableAccounts: input.routableAccounts,
  });
  if (!facts.subscriptionTypes?.includes(providerType)) return;
  throw new ProfileRouteHoldError(
    profile.id,
    `${profile.name} runs on the account's own model. ${name} is pay-per-use. Pick ${name} yourself to pay for it per use.`,
    { kind: "hold", reason: "no-route", models: [], earliestResetAt: null },
  );
}

/**
 * Even when routing steps aside because a catalog is still loading, an unpicked, unnamed
 * pay-per-use gateway never runs silently while a subscription of its provider type exists here.
 */
function assertUnroutedGatewayMayPay(input: {
  profile: AgentProfile;
  built: AgentSessionConfig;
  config: { provider?: string; accountChosenByOwner?: boolean };
  settings: MutableDaemonConfig | undefined;
  facts: RouteFacts;
  excludedAccounts: readonly string[];
  routableAccounts?: readonly string[];
}): void {
  const { profile, built, config, settings, facts } = input;
  const providerId = built.provider;
  if (!settings || !providerId || !isGatewayAccount(providerId, settings)) return;
  if (input.excludedAccounts.includes(providerId)) return;
  if (config.accountChosenByOwner) return;
  const ref = installationProviderReference(providerId, settings.providers ?? {});
  const name = labelOf(settings, ref);
  if (gatewayNotBoundHere(providerId, settings, input.routableAccounts))
    throw new ProfileRouteHoldError(
      profile.id,
      `${profile.name} could not route yet. ${gatewayNotSetUpMessage(name)}`,
      { kind: "hold", reason: "no-route", models: [], earliestResetAt: null },
    );
  const primary = profileModels(profile)[0];
  if (
    primary &&
    (primary.provider === providerId || primary.provider === ref) &&
    (!built.model || primary.model === built.model)
  )
    return;
  const providerType = resolveProviderType(providerId, settings.providers ?? {});
  if (!facts.subscriptionTypes?.includes(providerType)) return;
  throw new ProfileRouteHoldError(
    profile.id,
    `${profile.name} could not route yet. ${name} is pay-per-use. Pick ${name} yourself to pay for it per use.`,
    { kind: "hold", reason: "no-route", models: [], earliestResetAt: null },
  );
}

/** Logs a long wait, and says whether a catalog still loading leaves the launch unrouted. */
function unknownCatalogSkipsRouting(
  profileId: string,
  provider: string,
  facts: RouteFacts,
  logger: ProfileRouteLog | undefined,
): boolean {
  if ((facts.waitedMs ?? 0) > 1_000)
    logger?.info(
      { profileId, waitedMs: facts.waitedMs },
      "Profile launch waited for account catalogs or usage before routing",
    );
  if (!facts.catalogLoading?.length) return false;
  // KNOWN-LIMITATION(profile-route-catalog-loading): when an account this profile could use is
  // still loading its catalog at the launch deadline (just after a daemon start, or in a folder
  // not read yet), the launch skips routing and runs on the account the app named, as before
  // profiles; accepted because its models are unknown, not missing, and a launch that works
  // today must not fail or be explained wrongly; to close: route once the catalog is ready by
  // holding the launch in the app with a "still loading" state.
  logger?.info(
    { profileId, provider, catalogLoading: facts.catalogLoading, waitedMs: facts.waitedMs },
    "Profile launch not routed: account catalogs still loading at the deadline",
  );
  return true;
}

/** A gateway that may yet offer the model is unknown, not missing: no hold that says otherwise. */
function gatewayMayStillOffer(
  profileId: string,
  provider: string,
  facts: RouteFacts,
  settings: MutableDaemonConfig | undefined,
  logger: ProfileRouteLog | undefined,
): boolean {
  // Under the literal rule an unchosen gateway never runs while a subscription of its type is
  // configured here, so only a gateway of a type with none may still change the answer.
  const types = new Set(facts.subscriptionTypes ?? []);
  const mayRun = (facts.gatewaysLoading ?? []).filter(
    (id) => !types.has(resolveProviderType(id, settings?.providers ?? {})),
  );
  if (!mayRun.length) return false;
  logger?.info(
    { profileId, provider, gatewaysLoading: mayRun },
    "Profile launch not routed: a gateway that might run it is still loading",
  );
  return true;
}

function applyRoute(
  profile: AgentProfile,
  built: AgentSessionConfig,
  route: Extract<ProfileRoute, { kind: "run" }>,
): AgentSessionConfig {
  const candidates = profileModels(profile).filter((candidate) => candidate.model === route.model);
  const entry =
    (route.choiceProvider !== undefined
      ? candidates.find((candidate) => candidate.provider === route.choiceProvider)
      : undefined) ??
    candidates.find((candidate) => candidate.provider === route.providerId) ??
    candidates.find(
      (candidate) => !candidate.provider || candidate.provider === route.providerType,
    );
  const next: AgentSessionConfig = {
    ...built,
    provider: route.providerId,
    model: route.model,
    ...(built.profileLaunch
      ? { profileLaunch: launchRecordFor(built.profileLaunch, route, entry) }
      : {}),
  };
  // The chosen model's own permissions and speed; its provider's defaults when it names none.
  // The route never chooses a line that cannot run at the profile's level.
  const modeId = entry ? routedLineMode(profile, entry, route.providerType) : undefined;
  delete next.modeId;
  delete next.thinkingOptionId;
  delete next.featureValues;
  return {
    ...next,
    ...(modeId ? { modeId } : {}),
    ...(entry?.thinkingOptionId ? { thinkingOptionId: entry.thinkingOptionId } : {}),
    ...(entry?.featureValues ? { featureValues: entry.featureValues } : {}),
  };
}

function routedLineMode(
  profile: Pick<AgentProfile, "permissionLevel">,
  entry: ReturnType<typeof profileModels>[number],
  providerType: string,
): string | undefined {
  const result = resolveProfileLineMode(profile, entry, providerType);
  return result.kind === "mode" || result.kind === "provider-set" ? result.modeId : undefined;
}

/**
 * The launch record names the entry that runs, not the profile's first entry: its provider type,
 * and the profile's model fields (provider, model, mode, thinking, features) set from that entry.
 * Profile-wide fields (id, name, instructions, its model list, workers) stay as they are.
 */
function launchRecordFor(
  launch: NonNullable<AgentSessionConfig["profileLaunch"]>,
  route: Extract<ProfileRoute, { kind: "run" }>,
  entry: ReturnType<typeof profileModels>[number] | undefined,
): NonNullable<AgentSessionConfig["profileLaunch"]> {
  // KNOWN-LIMITATION(profile-route-launch-record-workflow): when the chosen entry is of another
  // provider type, the record keeps `workflowId` and `configurationRevision` of the per-provider
  // workflow the launch was resolved from (the first entry's type), so project policy still
  // matches the profile by that workflow; accepted because they identify the profile, not the
  // model that runs; to close: resolve every launch through the profile list
  // (library-after-legacy) and drop the per-provider workflow identity.
  const profile: AgentProfile = {
    ...launch.profile,
    provider: route.providerId,
    model: route.model,
  };
  delete profile.modeId;
  delete profile.thinkingOptionId;
  delete profile.featureValues;
  const modeId = entry ? routedLineMode(launch.profile, entry, route.providerType) : undefined;
  return {
    ...launch,
    ...(launch.providerType === undefined ? {} : { providerType: route.providerType }),
    profile: {
      ...profile,
      ...(modeId ? { modeId } : {}),
      ...(entry?.thinkingOptionId ? { thinkingOptionId: entry.thinkingOptionId } : {}),
      ...(entry?.featureValues ? { featureValues: entry.featureValues } : {}),
    },
  };
}

/** Each reason as the owner reads it, for one account and for several. */
const REASONS: Record<string, readonly [string, string]> = {
  excluded: ["is excluded by this project", "are excluded by this project"],
  "not-offered": ["doesn't offer it", "don't offer it"],
  "not-ready": ["isn't ready", "aren't ready"],
  "may-substitute": ["may serve a different model", "may serve a different model"],
  "needs-explicit-choice": ["needs you to choose it", "need you to choose them"],
  "pay-per-use": ["is pay-per-use", "are pay-per-use"],
  "extra-usage": [
    "is out of its plan and would use extra usage",
    "are out of their plans and would use extra usage",
  ],
  credits: [
    "is out of its plan and would use credits",
    "are out of their plans and would use credits",
  ],
  low: ["is nearly out", "are nearly out"],
  "past-plan": ["would go past its plan", "would go past their plans"],
  "metered-unknown": [
    "has no usage reading and may use extra usage",
    "have no usage reading and may use extra usage",
  ],
  "not-ready:signed-out": ["is signed out", "are signed out"],
  "not-ready:turned-off": ["is turned off", "are turned off"],
  "not-ready:error": ["has an error", "have errors"],
  floor: ["is at the floor you set for it", "are at the floors you set for them"],
  out: ["is out", "are out"],
};

/** How the owner can spend money on purpose, for the first account skipped only for cost. */
const PICK_TO_PAY: Record<string, (name: string) => string> = {
  "extra-usage": (name) => `Pick ${name} yourself to use its extra usage.`,
  credits: (name) => `Pick ${name} yourself to use its credits.`,
  "pay-per-use": (name) => `Pick ${name} yourself to pay for it per use.`,
  floor: (name) => `Pick ${name} yourself to use what its floor keeps back.`,
};

export interface HoldLabels {
  account?: (account: string) => string;
  model?: (model: string) => string;
  timeZone?: string;
  nowMs?: number;
  /** Subscription accounts the profile could use that are turned off; a hold names them. */
  turnedOff?: readonly string[];
  /** Unnamed gateways still loading: the hold says how to use one on purpose. */
  gatewaysToPick?: readonly string[];
  /** The account the owner picked for this launch; a hold then names it. */
  pickedAccount?: string | null;
}

/**
 * A reason the owner can read, e.g. "No account can run Planner right now. Opus: Work and Home
 * are out. Sonnet: Work is out. Earliest reset: 7:00 pm."
 */
export function describeHold(
  profile: AgentProfile,
  route: Extract<ProfileRoute, { kind: "hold" }>,
  labels: HoldLabels = {},
): string {
  const account = labels.account ?? ((ref: string) => ref);
  const model = labels.model ?? ((id: string) => id);
  if (route.reason === "needs-model") return `${profile.name} names no model to start with.`;
  if (route.reason === "no-models") return `${profile.name} has no models.`;
  const picked = labels.pickedAccount ? account(labels.pickedAccount) : null;
  if (route.reason === "unknown-account")
    return picked
      ? `${picked} isn't available to run ${profile.name}.`
      : `No account in your order can run ${profile.name}.`;
  const lines = route.models.map((outcome) => {
    // Nothing offers it, and nothing that might is still loading: say so plainly. When a gateway
    // is still loading, the subscriptions that lack the model are named instead (below).
    if (!outcome.offered && outcome.accounts.length === 0)
      return `${model(outcome.model)}: ${picked ? `${picked} doesn't offer` : "no account offers"} it.`;
    const byReason = new Map<string, string[]>();
    for (const { account: ref, reason, cause } of outcome.accounts) {
      const key = cause ? `${reason}:${cause}` : reason;
      byReason.set(key, [...(byReason.get(key) ?? []), account(ref)]);
    }
    const parts = [...byReason].map(([reason, names]) => {
      const [one, many] = REASONS[reason] ?? [reason, reason];
      return `${joinNames(names)} ${names.length === 1 ? one : many}`;
    });
    return `${model(outcome.model)}: ${parts.join("; ")}.`;
  });
  const reset = route.earliestResetAt
    ? ` Earliest reset: ${resetTime(route.earliestResetAt, labels.timeZone, labels.nowMs)}.`
    : "";
  const off = labels.turnedOff?.length
    ? ` ${joinNames(labels.turnedOff.map(account))} ${labels.turnedOff.length === 1 ? "is" : "are"} turned off.`
    : "";
  const gateway = labels.gatewaysToPick?.[0];
  // A gateway still loading has not been checked: say that, rather than that it lacks the model.
  const pick =
    pickToPay(route, account) ||
    (gateway
      ? ` ${account(gateway)} is still loading and is pay-per-use; pick it yourself to use it.`
      : "");
  return `No account can run ${profile.name} right now. ${lines.join(" ")}${off}${reset}${pick}`;
}

/** " Pick Work yourself to use its extra usage." when an account was skipped only for cost. */
function pickToPay(
  route: Extract<ProfileRoute, { kind: "hold" }>,
  account: (ref: string) => string,
): string {
  for (const outcome of route.models) {
    const costly = outcome.accounts.find(({ reason }) => PICK_TO_PAY[reason]);
    if (costly) return ` ${PICK_TO_PAY[costly.reason](account(costly.account))}`;
  }
  return "";
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * "7:00 pm" today, "Fri 7:00 pm" on another day, in the owner's time zone. With no owner time
 * zone set it names UTC ("7:00 pm UTC") rather than silently using the server's clock zone.
 */
function resetTime(iso: string, timeZone: string | undefined, nowMs = Date.now()): string {
  const at = new Date(iso);
  const zone = timeZone || "UTC";
  const suffix = timeZone ? "" : " UTC";
  const day = (date: Date) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "short" }).format(date);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
  })
    .format(at)
    // Node separates the period with a narrow no-break space; the owner reads "7:00 pm".
    .replace(/\s(AM|PM)$/u, (_match, period: string) => ` ${period.toLowerCase()}`);
  if (day(at) === day(new Date(nowMs))) return `${time}${suffix}`;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short" }).format(at);
  return `${weekday} ${time}${suffix}`;
}

/** The account's own label from settings, as the mover names accounts to the owner. */
function labelOf(settings: MutableDaemonConfig | undefined, ref: string): string {
  if (!settings) return ref;
  const providerId = localConfiguredProvider(ref, settings.providers ?? {});
  return providerId ? accountLabel(settings, providerId) : ref;
}

/** Removes per-launch flags a spread would otherwise carry into the agent's config. */
function withoutLaunchFlags(config: AgentSessionConfig): AgentSessionConfig {
  if (!("accountChosenByOwner" in config)) return config;
  const next = { ...config } as AgentSessionConfig & { accountChosenByOwner?: boolean };
  delete next.accountChosenByOwner;
  return next;
}
