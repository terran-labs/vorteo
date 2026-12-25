import { homedir } from "node:os";
import {
  installationProviderReference,
  paidUsageAllowedByDefault,
} from "@getpaseo/protocol/installation-settings";
import type { ProviderOverrides } from "@getpaseo/protocol/provider-config";
import type { MutableDaemonConfig, ProviderUsage } from "@getpaseo/protocol/messages";
import { safeProviderType } from "../../system-project/launch-selection.js";
import { usageForLaunchModel } from "../account-pool/model-windows.js";
import type { ProviderSnapshotEntry } from "../agent-sdk-types.js";
import {
  destinationStop,
  floorFor,
  takesModel,
  type AccountOrderTurnOptions,
} from "./owner-send.js";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import { hasCreditsBalance, isGatewayAccount, paidModeReadable } from "./paid-usage.js";
import type {
  AccountPayer,
  NotReadyCause,
  OfferedModel,
  ProfileAccountFacts,
  ProfileModelChoice,
  ProfileRouteInput,
} from "./profile-route.js";

/**
 * The facts the profile resolver judges, per account and per model the profile names. Built
 * here, separately from the account-order mover's rows (readOrderRows), so the mover's
 * own rules for each provider family stay separate from launch and profile switch routing.
 */

/** How a non-Claude, non-gateway account (Codex first) may be used by a profile launch. */
export type OtherPayerPolicy =
  /** Same as today's direct launch: ready, offers the model, and not known to be out. */
  | "quota-gate"
  /** The same, and only while the account's reading shows no credits balance to spend. */
  | "no-credits"
  /** Only when the profile entry names that account. */
  | "pinned-only";

// KNOWN-LIMITATION(profile-codex-payer): "quota-gate" (same as today's direct Codex launch) is
// the owner's choice of 11 December (option 1, "Use the Codex plan"). It never reads
// the credits balance: a Codex account is a plan payer, judged by its plan windows alone, so a
// profile may start it while its plan has room or its usage is unknown, credits or not. Going on
// past a used-up plan is decided separately by the owner's "When a plan runs out" setting
// (Settings › Accounts; pastPlanReadable and pastPlanByItself on these facts), which looks at the
// credits balance; accepted because Vorteo cannot tell gifted credits from bought ones or see
// auto top-up, and whether the Codex CLI itself spends credits once the plan is out is not
// verified (paid-usage-codex-cli-unverified); to close: read a credits source or auto-top-up flag
// if OpenAI ever exposes one. "no-credits" and "pinned-only" remain one-value changes, covered by
// the test table in profile-facts.test.ts.
export const PROFILE_OTHER_PAYER_POLICY: OtherPayerPolicy = "quota-gate";

export interface PayerInput {
  readonly providerType: string;
  /** A model gateway account: paid per use. */
  readonly gateway: boolean;
  /** The profile entry names this exact account. */
  readonly pinned: boolean;
  readonly reading: ProviderUsage | undefined;
  readonly policy: OtherPayerPolicy;
  /** The owner's strict choice: a Claude reading must say extra usage is off. */
  readonly extraUsageMustBeOff?: boolean;
}

export interface PayerDecision {
  /** Who pays when this account runs; accountVerdict (profile-route.ts) judges the rest. */
  readonly payer: AccountPayer;
  /** The profile's own naming of the account counts as the owner's explicit choice. */
  readonly pinnedByProfile: boolean;
}

/**
 * The one place that classifies who pays for an account in a profile launch. Claude: a measured
 * Pro or Max plan with extra usage off is `plan`; any other Claude sign-in is `metered` (extra
 * usage on, an API key, or no reading yet). Gateways are `pay-per-use`. Others: the policy.
 */
export function profileLaunchPayer(input: PayerInput): PayerDecision {
  if (input.gateway) return { payer: "pay-per-use", pinnedByProfile: input.pinned };
  if (input.providerType === "claude") {
    // KNOWN-LIMITATION(profile-claude-api-key-metered): an API-key Claude sign-in is judged like
    // a subscription with extra usage on (eligible while its plan shows room or is unknown); the
    // mover's facts (isDirectClaudeBinding, claudeSignInMode) do not tell an API key from a
    // setup-token subscription, and a reading's missing plan label could also be a Team plan or
    // a failed read; accepted because an install whose only Claude account is an API key must
    // keep launching, as it does today; to close: record the sign-in kind on the account and
    // treat an API key as pay-per-use.
    return {
      payer: claudeMeasuredSubscription(input.reading, input.extraUsageMustBeOff)
        ? "plan"
        : "metered",
      pinnedByProfile: false,
    };
  }
  switch (input.policy) {
    case "quota-gate":
      return { payer: "plan", pinnedByProfile: false };
    case "no-credits":
      return {
        payer: hasCreditsBalance(input.reading) ? "named-only" : "plan",
        pinnedByProfile: input.pinned,
      };
    case "pinned-only":
      return { payer: "named-only", pinnedByProfile: input.pinned };
  }
}

/**
 * A copy of the mover's own subscription test (owner-send.ts isMeasuredSubscription), which stays
 * private to the mover by decision; profile-facts.test.ts pins the readings it accepts.
 */
export function claudeMeasuredSubscription(
  reading: ProviderUsage | undefined,
  extraUsageMustBeOff = false,
): boolean {
  const extra = reading?.details?.find(({ id }) => id === "extra_usage")?.value;
  if (extraUsageMustBeOff && extra !== "Disabled") return false;
  return (
    reading?.status === "available" &&
    /^(?:Pro|Max)(?: |$)/.test(reading.planLabel ?? "") &&
    // Silence on extra usage is the usual reply; only a reading that says it is on refuses.
    !reading.details?.some(({ id, value }) => id === "extra_usage" && value !== "Disabled")
  );
}

const ACCOUNT_REFERENCE_PREFIX = "installation-account/";

/**
 * Resolves an `installation-account/<uuid>` reference to its non-removed local provider id even
 * when turned off (`enabled: false`), so routing diagnostics and pressed-account refusals name
 * the account accurately instead of treating it as removed.
 */
export function localConfiguredProvider(
  reference: string,
  providers: ProviderOverrides,
): string | null {
  if (!reference.startsWith(ACCOUNT_REFERENCE_PREFIX)) return reference;
  const accountId = reference.slice(ACCOUNT_REFERENCE_PREFIX.length);
  const matches = Object.entries(providers).filter(
    ([, provider]) => provider.installationAccountId === accountId && !provider.removed,
  );
  return matches.length === 1 ? matches[0][0] : null;
}

export { isGatewayAccount };

export interface ProfileFactsInput {
  readonly options: AccountOrderTurnOptions;
  /** The models the profile allows, in its order. */
  readonly choices: readonly ProfileModelChoice[];
  readonly cwd?: string;
  readonly policy?: OtherPayerPolicy;
  /** The account the owner picked for this launch; then only it is read. */
  readonly explicitAccount?: string | null;
  /**
   * A fresh usage read, used only when the cached reading is missing or stale (as in the first
   * minutes after a restart). It is bounded by the launch's one deadline (`deadlineMs`).
   */
  readonly readFreshUsage?: () => Promise<ProviderUsageListResult | null>;
  /**
   * Waits for these accounts' catalogs in `cwd` (the snapshot's own warm-up) and returns their
   * entries. Used only for accounts the profile can use whose catalog is still loading, and
   * bounded by the launch's one deadline. Without it, the catalog is read as it is now.
   */
  readonly readCatalog?: (input: {
    cwd: string;
    providers: string[];
  }) => Promise<readonly ProviderSnapshotEntry[]>;
  /** One deadline for everything read before the launch: the catalog wait and the usage read. */
  readonly deadlineMs?: number;
  /** Local accounts the launch's project excludes: skipped, and never counted as subscriptions. */
  readonly excludedAccounts?: readonly string[];
  /**
   * On an installation daemon, the only local accounts that can launch here (bound for it by the
   * installation). Others, such as the daemon's own built-in provider entries, are neither
   * candidates nor subscriptions. Absent on a standalone daemon: every account counts.
   */
  readonly routableAccounts?: readonly string[];
}

/**
 * How long a profile launch may wait, in total, for the catalogs and usage it needs (a real Claude
 * or Codex catalog can take seconds after a restart). What is still unknown then follows its own
 * fallback: a catalog still loading leaves the launch unrouted, unknown usage counts as eligible.
 */
export const PROFILE_ROUTE_DEADLINE_MS = 10_000;

/** One shared timer: every read raced against it ends by the same moment. */
function startDeadline(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return {
    race: <T>(read: Promise<T>): Promise<T | null> =>
      Promise.race([read.catch(() => null), expired]),
    clear: () => clearTimeout(timer),
  };
}

/** Reads the order and every account's facts for one profile launch. */
export async function readProfileRouteFacts(input: ProfileFactsInput): Promise<
  Pick<ProfileRouteInput, "order" | "accounts" | "nowMs" | "subscriptionTypes"> & {
    modelLabels: Record<string, string>;
    /**
     * Accounts the profile could use whose catalog was still loading at the deadline. Their models
     * are unknown, not missing: the caller must not explain a hold with "no account offers it".
     */
    catalogLoading: string[];
    /**
     * Gateways of a type the profile names, not named by it, still loading. They are not waited
     * for, but a hold must not blame "no account offers it" while one of them might.
     */
    gatewaysLoading: string[];
    /** Subscription accounts of a type the profile can use that are turned off (outside the order). */
    subscriptionsTurnedOff: string[];
    /** How long the reads waited (catalog and usage together). */
    waitedMs: number;
  }
> {
  const startedMs = Date.now();
  const deadline = startDeadline(input.deadlineMs ?? PROFILE_ROUTE_DEADLINE_MS);
  try {
    return await readFactsBefore(input, deadline, startedMs);
  } finally {
    deadline.clear();
  }
}

async function readFactsBefore(
  input: ProfileFactsInput,
  deadline: ReturnType<typeof startDeadline>,
  startedMs: number,
) {
  const { options } = input;
  const reading = await options.store.read();
  const order = reading.kind === "stored" ? reading.order : null;
  const settings = options.getSettings();
  const cwd = input.cwd ?? homedir();
  // The mover's own read: whatever the catalog holds now, without waiting.
  let providers = await options.readProviders(cwd);
  const overrides = settings.providers ?? {};
  let references: string[];
  if (input.explicitAccount) references = [input.explicitAccount];
  // The owner's rows always set where a new thread starts; "Move in order" (`enabled`) governs
  // only automatic moves of running threads.
  else if (order) references = order.rows.map(({ account }) => account);
  else
    references = providers.map(({ provider }) =>
      installationProviderReference(provider, overrides),
    );
  // Wait only for what this profile can use: accounts of the provider types its entries name, and
  // a gateway an entry names; a slow or signed-out provider it never mentions delays nothing.
  // An account the project excludes is never waited for, named or counted.
  const routable = (id: string) => !input.routableAccounts || input.routableAccounts.includes(id);
  const usable = references.filter((ref) => {
    const id = localConfiguredProvider(ref, overrides) ?? "";
    return !input.excludedAccounts?.includes(id) && routable(id);
  });
  const { needed, unnamedGateways } = accountsTheProfileCanUse(usable, input.choices, settings);
  const loading = (entries: readonly ProviderSnapshotEntry[], ids = needed) =>
    ids.filter((id) => entries.find((entry) => entry.provider === id)?.status === "loading");
  const waitFor = loading(providers);
  const cached = options.readUsage();
  const waitForCatalog = async () =>
    waitFor.length > 0 && input.readCatalog
      ? deadline.race(input.readCatalog({ cwd, providers: waitFor }))
      : null;
  const readUsageIfUnknown = async () => {
    if (cached || !input.readFreshUsage) return null;
    return deadline.race(input.readFreshUsage());
  };
  const [catalog, fresh] = await Promise.all([waitForCatalog(), readUsageIfUnknown()]);
  if (catalog) {
    const latest = new Map(catalog.map((entry) => [entry.provider, entry]));
    providers = providers.map((entry) => latest.get(entry.provider) ?? entry);
  }
  const usage = cached ?? fresh ?? null;
  const catalogLoading = loading(providers);
  const gatewaysLoading = loading(providers, unnamedGateways);
  const waitedMs = Date.now() - startedMs;
  const nowMs = (options.now ?? Date.now)();
  const accounts = await Promise.all(
    references
      // An account the installation does not bind here can never launch: not a candidate.
      .filter((ref) => routable(localConfiguredProvider(ref, overrides) ?? ""))
      .map((ref) => {
        const providerId = localConfiguredProvider(ref, overrides);
        return accountFacts({
          ref,
          providerId,
          providers,
          settings,
          usage: usage?.providers ?? [],
          choices: input.choices,
          policy: input.policy ?? PROFILE_OTHER_PAYER_POLICY,
          options,
          excluded: input.excludedAccounts?.includes(providerId ?? "") === true,
        });
      }),
  );
  const wanted = new Set(input.choices.map((choice) => choice.model));
  // Turned-off subscription accounts of a type the profile can use are not in the order (the
  // order leaves out accounts that are off), so a hold names them apart.
  const subscriptionsTurnedOff = providers.flatMap((provider) => {
    const id = provider.provider;
    if (provider.enabled || !isConfiguredAccount(provider, settings)) return [];
    if (isGatewayAccount(id, settings) || needed.includes(id)) return [];
    if (input.excludedAccounts?.includes(id) || !routable(id)) return [];
    if (!accountsTheProfileCanUse([id], input.choices, settings).needed.length) return [];
    return [installationProviderReference(id, overrides)];
  });
  // Provider types with a subscription account configured here, ready or not (the literal rule).
  const subscriptionTypes = [
    ...new Set(
      providers
        .filter(
          (provider) =>
            isConfiguredAccount(provider, settings) &&
            !isGatewayAccount(provider.provider, settings) &&
            !input.excludedAccounts?.includes(provider.provider) &&
            routable(provider.provider),
        )
        .map((provider) => safeProviderType(provider.provider, settings)),
    ),
  ];
  const modelLabels: Record<string, string> = {};
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      if (wanted.has(model.id) && !modelLabels[model.id]) modelLabels[model.id] = model.label;
    }
  }
  return {
    order,
    accounts: accounts.flatMap((account) => (account ? [account] : [])),
    nowMs,
    modelLabels,
    subscriptionTypes,
    catalogLoading,
    gatewaysLoading,
    subscriptionsTurnedOff,
    waitedMs,
  };
}

/**
 * The local accounts, among `references`, that could serve one of the profile's entries: an entry
 * that names a provider type admits that type's accounts (not gateways, which run only when an
 * entry names them); an entry that names an account admits it; an entry without a provider admits
 * every account but gateways. Gateways of an admitted type that no entry names are listed apart.
 */
function accountsTheProfileCanUse(
  references: readonly string[],
  choices: readonly ProfileModelChoice[],
  settings: MutableDaemonConfig,
): { needed: string[]; unnamedGateways: string[] } {
  const overrides = settings.providers ?? {};
  const named = new Set(choices.flatMap((choice) => (choice.provider ? [choice.provider] : [])));
  const anyType = choices.some((choice) => !choice.provider);
  // A provider type resolves to itself; an account id resolves to its type and admits only itself.
  const types = new Set(
    [...named].filter((provider) => safeProviderType(provider, settings) === provider),
  );
  const needed: string[] = [];
  const unnamedGateways: string[] = [];
  for (const ref of references) {
    const id = localConfiguredProvider(ref, overrides);
    if (!id) continue;
    if (named.has(id) || named.has(ref)) needed.push(id);
    else if (anyType || types.has(safeProviderType(id, settings)))
      (isGatewayAccount(id, settings) ? unnamedGateways : needed).push(id);
  }
  return { needed, unnamedGateways };
}

/**
 * An account the owner has on this Host: not removed, and either enabled or an account of its
 * own (a built-in provider switched off, as an installation does with built-ins, is not one).
 */
function isConfiguredAccount(
  provider: ProviderSnapshotEntry,
  settings: MutableDaemonConfig,
): boolean {
  const override = settings.providers?.[provider.provider] as
    | { removed?: boolean; extends?: string }
    | undefined;
  if (override?.removed) return false;
  return provider.enabled || override?.extends !== undefined;
}

/** Why an account is not ready, in words the owner can act on; undefined when not known. */
function notReadyCause(
  provider: ProviderSnapshotEntry,
  reading: ProviderUsage | undefined,
): NotReadyCause | undefined {
  if (!provider.enabled) return "turned-off";
  if (reading?.authRecovery || reading?.credentialsMissing === true) return "signed-out";
  if (provider.status === "error") return "error";
  return undefined;
}

function isReady(provider: ProviderSnapshotEntry, reading: ProviderUsage | undefined): boolean {
  return (
    provider.enabled &&
    provider.status === "ready" &&
    !reading?.authRecovery &&
    reading?.credentialsMissing !== true
  );
}

async function accountFacts(input: {
  ref: string;
  providerId: string | null;
  providers: readonly ProviderSnapshotEntry[];
  settings: MutableDaemonConfig;
  usage: readonly ProviderUsage[];
  choices: readonly ProfileModelChoice[];
  policy: OtherPayerPolicy;
  options: AccountOrderTurnOptions;
  excluded: boolean;
}): Promise<ProfileAccountFacts | null> {
  const { providerId, settings } = input;
  const provider = input.providers.find((entry) => entry.provider === providerId);
  if (!providerId || !provider) return null;
  const providerType = safeProviderType(providerId, settings);
  const reading = input.usage.find((entry) => entry.providerId === providerId);
  const ready = isReady(provider, reading);
  const gateway = isGatewayAccount(providerId, settings);
  const payer = profileLaunchPayer({
    providerType,
    gateway,
    pinned: input.choices.some(
      (choice) =>
        choice.provider !== providerType &&
        (choice.provider === providerId || choice.provider === input.ref),
    ),
    reading,
    policy: input.policy,
    extraUsageMustBeOff: settings.usageRollover?.extraUsageMustBeOff === true,
  });
  const wanted = [...new Set(input.choices.map((choice) => choice.model))];
  const models: OfferedModel[] = [];
  // A subscription that is not ready and has no ready catalog may offer any of the models: list
  // them, so a hold names it and why ("Home is signed out") instead of leaving it out.
  // A gateway is judged like a subscription only for models whose choice names that exact gateway,
  // so a turned-off gateway pinned on a later entry never injects an offer into an earlier one.
  for (const model of wanted) {
    const pinnedModel = input.choices.some(
      (choice) =>
        choice.model === model &&
        choice.provider !== providerType &&
        (choice.provider === providerId || choice.provider === input.ref),
    );
    const catalogUnknown = !ready && (!gateway || pinnedModel) && provider.status !== "ready";
    const { runningOn, level } = input.choices.find((choice) => choice.model === model) ?? {};
    const source = input.providers.find((entry) => entry.provider === runningOn);
    const offered = takesModel(provider, { model, level, source, settings });
    if (!catalogUnknown && !offered) continue;
    models.push({
      model,
      // A gateway may serve another model under the same name unless the choice itself pins it
      // (enforced per choice in resolveProfileRoute).
      guaranteed: !gateway,
      usage:
        reading?.status === "available" && reading.fetchedAt
          ? {
              fetchedAt: reading.fetchedAt,
              windows: usageForLaunchModel(reading, providerType, model).windows,
            }
          : null,
      stop: await destinationStop(
        input.options.switchDependencies.agentManager,
        providerId,
        model,
        // A known stop is a skip for every payer (accountVerdict), so it is read for each.
        ready,
      ),
    });
  }
  const cause = ready ? undefined : notReadyCause(provider, reading);
  return {
    ref: input.ref,
    providerId,
    providerType,
    ready,
    ...(cause ? { notReady: cause } : {}),
    ...(input.excluded ? { excludedByProject: true } : {}),
    payer: payer.payer,
    models,
    pinnedByProfile: payer.pinnedByProfile,
    ...floorFor(input.options, settings, providerId),
    // "When a plan runs out" (Settings › Accounts). A gateway never takes part.
    pastPlanReadable: !gateway && paidModeReadable(reading, providerType),
    pastPlanByItself: paidUsageAllowedByDefault({
      paidUsage: settings.paidUsage,
      account: providerId,
      providerType,
      gateway,
    }),
  };
}
