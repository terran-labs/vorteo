import { resolveProfileLineMode } from "@getpaseo/protocol/profile-permission-level";
import type { AccountOrder } from "@getpaseo/protocol/account-order";
import {
  profileModels,
  profileModelSelection,
  type AgentProfile,
} from "@getpaseo/protocol/agent-profile";
import { capacityOf, type Capacity, type RowFacts } from "./walk.js";

/**
 * Chooses the account and model for a profile's turn. Model order comes first (owner decision,
 * 9 December 2026): for each model the profile allows, in the profile's order, walk the accounts
 * in the owner's order and take the first that may run exactly that model now (accountVerdict).
 * Only when no account can run a model does the next model get a turn. A profile with one model
 * is therefore exact: it runs that model or holds. The caller owns launch, switching and any
 * context handoff.
 */

export interface OfferedModel {
  readonly model: string;
  /** False for a gateway alias that may silently serve a different model. */
  readonly guaranteed: boolean;
  /** Freshness is checked here. Windows must already be scoped to this model. */
  readonly usage: RowFacts["usage"];
  /** An active recorded stop or hold scoped to this model. */
  readonly stop: RowFacts["stop"];
}

/** Why an account cannot run now, in words the owner can act on. */
export type NotReadyCause = "signed-out" | "turned-off" | "error";

export interface ProfileAccountFacts {
  readonly ref: string;
  readonly providerId: string;
  readonly providerType: string;
  /** Enabled, signed in, ready and available in this environment. */
  readonly ready: boolean;
  /** Why an account that is not ready isn't, when known; the hold names it to the owner. */
  readonly notReady?: NotReadyCause;
  /** Who pays when this account runs, as accountVerdict judges it. */
  readonly payer: AccountPayer;
  /** The models this account's catalog actually offers. */
  readonly models: readonly OfferedModel[];
  /**
   * The profile itself names this account, which counts as the owner's explicit choice of it
   * (for example a model gateway, never chosen otherwise). Set only by the facts reader.
   */
  readonly pinnedByProfile?: boolean;
  /** The launch's project excludes this account; the launch check would refuse it. */
  readonly excludedByProject?: boolean;
  /** Paid usage past the plan is readable now: Codex credits above 0, or Claude extra usage on. */
  readonly pastPlanReadable?: boolean;
  /**
   * The owner's "When a plan runs out" setting lets Vorteo, picking this account by itself, go
   * past its plan (Keep going, or Per account with this account on "use").
   */
  readonly pastPlanByItself?: boolean;
  /** The owner's floor for this connection (see RowFacts.floorPct); absent when none is set. */
  readonly floorPct?: number;
  /** The floor is no reserve (see RowFacts.floorYields). */
  readonly floorYields?: true;
}

/**
 * - `plan`: a subscription measured by its plan (a Claude Pro or Max plan with extra usage off),
 *   or another provider under the "quota-gate" payer policy.
 * - `metered`: a Claude sign-in that may spend money past its plan: extra usage on, an API key,
 *   or any Claude sign-in the mover calls "manual" (the two cannot be told apart reliably).
 * - `pay-per-use`: a model gateway; every turn costs money.
 * - `named-only`: another provider the payer policy admits only when the profile names it.
 */
export type AccountPayer = "plan" | "metered" | "pay-per-use" | "named-only";

export interface ProfileModelChoice {
  readonly model: string;
  /** A provider type or local account id that must serve this entry; absent allows any. */
  readonly provider?: string;
  /** The account a thread runs this model on now, when the choice is that thread's own model. */
  readonly runningOn?: string;
  /** The level that thread runs at: another account must offer it for this model. */
  readonly level?: string;
}

/**
 * The part of a profile the resolver reads. Local on purpose: the profile schema change (an
 * ordered models list in one installation-wide profile list) is owned by the migration branch,
 * and this maps from it once it lands.
 */
export interface ProfileModels {
  /** A single profile is exact: only its first entry is used. */
  readonly kind: "single" | "multi";
  /** Allowed models in the profile's order. */
  readonly models: readonly ProfileModelChoice[];
}

export interface ProfileRouteInput {
  /** Unattended moves must never use a launch last resort. */
  readonly eligibleOnly?: boolean;
  /**
   * The owner's account order, used whether or not moves are on. When absent, `accounts` is
   * taken in its given order.
   */
  readonly order: AccountOrder | null;
  readonly accounts: readonly ProfileAccountFacts[];
  readonly profile: ProfileModels;
  /** An account the owner picked for this turn; only that account is then considered. */
  readonly explicitAccount: string | null;
  /** The provider type the thread runs on now; null for a new thread. */
  readonly currentProviderType: string | null;
  readonly nowMs: number;
  /**
   * The provider types with a subscription account (not pay-per-use) configured on this Host, in
   * or out of the order, ready or not. An unnamed, unpicked gateway runs only for a type with
   * none (the owner's rule, 11 December: a paid gateway is used only by an explicit choice; a
   * subscription that is signed out, or whose catalog lacks the model, is not a choice). When
   * absent it is taken from `accounts`.
   */
  readonly subscriptionTypes?: readonly string[];
  /**
   * Unnamed gateways of a type the profile names whose catalog is still loading. They are not
   * candidates, but a hold names the subscriptions that lack a model beside them, so "still
   * loading" is never reported as "no account offers it".
   */
  readonly gatewaysLoading?: readonly string[];
}

export type AccountRejection =
  | "excluded"
  | "not-offered"
  | "not-ready"
  | "may-substitute"
  | "needs-explicit-choice"
  | "pay-per-use"
  | "extra-usage"
  | "credits"
  | "low"
  | "past-plan"
  | "metered-unknown"
  | "floor"
  | "out";

export interface ModelOutcome {
  readonly model: string;
  /** False when no considered account offers this model; it is skipped. */
  readonly offered: boolean;
  readonly accounts: readonly {
    readonly account: string;
    readonly reason: AccountRejection;
    /** For `not-ready`: why, when known. */
    readonly cause?: NotReadyCause;
  }[];
}

type HoldReason = "needs-model" | "no-models" | "unknown-account" | "no-route";

export type ProfileRoute =
  | {
      readonly kind: "run";
      readonly account: string;
      readonly providerId: string;
      readonly providerType: string;
      readonly model: string;
      /** The winning choice's provider selector (account id or provider type), when specified. */
      readonly choiceProvider?: string;
      /** True when the owner's explicit account choice admitted this route. */
      readonly explicit: boolean;
      /** False when an explicitly chosen alias may serve a different model. */
      readonly modelGuaranteed: boolean;
      /** The thread changes provider type, so the caller needs a context handoff. */
      readonly crossesProvider: boolean;
      /** Earlier models in the profile that no account could run, and why. */
      readonly passedOver: readonly ModelOutcome[];
    }
  | {
      readonly kind: "hold";
      /** `needs-model`: the profile inherits its model, so the caller must name one. */
      readonly reason: HoldReason;
      readonly models: readonly ModelOutcome[];
      /** The earliest known reset among accounts that were only out of capacity. */
      readonly earliestResetAt: string | null;
    };

type LastResortReason = Extract<AccountVerdict, { kind: "last-resort" }>["reason"];
const LAST_RESORT_ORDER: readonly LastResortReason[] = ["low", "past-plan", "metered-unknown"];

export function resolveProfileRoute(input: ProfileRouteInput): ProfileRoute {
  const models = allowedModels(input.profile);
  const named = namedAccounts(input.accounts);
  if (models.length === 0) return hold("no-models", [], null);
  const explicit = input.explicitAccount !== null;
  const candidates = explicit
    ? input.accounts.filter(({ ref }) => ref === input.explicitAccount)
    : orderedAccounts(input.order, input.accounts);
  if (candidates.length === 0) return hold("unknown-account", [], null);
  const subscriptionTypes = new Set(input.subscriptionTypes ?? subscriptionTypesOf(input.accounts));

  const passedOver: ModelOutcome[] = [];
  let earliestReset = Infinity;
  // Last resorts, used only when no account can run any of the profile's models: a plan that is
  // nearly out first (it cannot cost money), then an account the owner's setting lets past its
  // plan, then a metered account whose usage is unknown. The first of each kind is kept.
  const lastResorts: Partial<Record<LastResortReason, Extract<ProfileRoute, { kind: "run" }>>> = {};
  for (const { model, provider } of models) {
    const rejected: { account: string; reason: AccountRejection; cause?: NotReadyCause }[] = [];
    for (const account of candidates) {
      const offer = servesProvider(account, provider, named)
        ? account.models.find((offered) => offered.model === model)
        : undefined;
      if (!offer) continue;
      const namedByProfile = choicePinsAccount(account, provider);
      const guaranteed = offer.guaranteed || namedByProfile;
      const verdict = accountVerdict({
        payer: account.payer,
        ready: account.ready,
        guaranteed,
        capacity: capacityOf(rowFacts(account, offer, explicit), input.nowMs),
        pickedByOwner: explicit,
        namedByProfile,
        excludedByProject: account.excludedByProject === true,
        noSubscriptionOffers: !subscriptionTypes.has(account.providerType),
        pastPlanReadable: account.pastPlanReadable === true,
        pastPlanByItself: account.pastPlanByItself === true,
        stopped: offer.stop !== null,
      });
      const run = runOn(account, { ...offer, guaranteed }, input, passedOver, provider);
      if (verdict.kind === "eligible") return run;
      if (verdict.kind === "last-resort") {
        lastResorts[verdict.reason] ??= run;
      }
      earliestReset = Math.min(earliestReset, verdict.resetAtMs ?? Infinity);
      rejected.push({
        account: account.ref,
        reason: verdict.reason,
        ...(verdict.reason === "not-ready" && account.notReady ? { cause: account.notReady } : {}),
      });
    }
    passedOver.push({
      model,
      offered: rejected.length > 0,
      accounts: withNotOffered(rejected, candidates, provider, model, input.gatewaysLoading, named),
    });
  }
  // Nothing has room, but an account that is only nearly out (the 1% rule), or a metered one whose
  // usage is unknown, would start today.
  const lastResort = LAST_RESORT_ORDER.map((reason) => lastResorts[reason]).find(Boolean);
  if (lastResort && !input.eligibleOnly) return lastResort;
  return hold("no-route", passedOver, isoTime(earliestReset));
}

/**
 * Pinning is scoped to the current choice: a gateway or named-only account pinned by one entry
 * never authorizes a different entry of the same provider family, and a family-level choice
 * (e.g. `"claude"` or `"codex"`) never pins a built-in account whose `providerId === providerType`.
 */
function choicePinsAccount(account: ProfileAccountFacts, choiceProvider?: string): boolean {
  if (account.pinnedByProfile === false) return false;
  if (choiceProvider !== undefined) {
    return (
      choiceProvider !== account.providerType &&
      (choiceProvider === account.providerId || choiceProvider === account.ref)
    );
  }
  return account.pinnedByProfile === true;
}

function runOn(
  account: ProfileAccountFacts,
  offer: OfferedModel,
  input: ProfileRouteInput,
  passedOver: readonly ModelOutcome[],
  choiceProvider?: string,
): Extract<ProfileRoute, { kind: "run" }> {
  return {
    kind: "run",
    account: account.ref,
    providerId: account.providerId,
    providerType: account.providerType,
    model: offer.model,
    ...(choiceProvider !== undefined ? { choiceProvider } : {}),
    explicit: input.explicitAccount !== null,
    modelGuaranteed: offer.guaranteed,
    crossesProvider: crossesProvider(input.currentProviderType, account.providerType),
    passedOver: [...passedOver],
  };
}

/** The provider types of the subscription accounts among `accounts` (see subscriptionTypes). */
function subscriptionTypesOf(accounts: readonly ProfileAccountFacts[]): string[] {
  return accounts
    .filter(({ payer }) => payer !== "pay-per-use")
    .map(({ providerType }) => providerType);
}

/**
 * When a gateway was refused only because it is pay-per-use, the subscriptions of its type that
 * lack the model are named too ("Home doesn't offer it"), so the owner sees why the gateway did
 * not run and that picking it is the way. Other holds list only the accounts that offer it.
 */
function withNotOffered(
  rejected: readonly { account: string; reason: AccountRejection; cause?: NotReadyCause }[],
  candidates: readonly ProfileAccountFacts[],
  provider: string | undefined,
  model: string,
  gatewaysLoading: readonly string[] | undefined,
  named: NamedAccounts,
): { account: string; reason: AccountRejection; cause?: NotReadyCause }[] {
  const gatewayLoading = (gatewaysLoading?.length ?? 0) > 0;
  if (!gatewayLoading && !rejected.some(({ reason }) => reason === "pay-per-use"))
    return [...rejected];
  const lacking = candidates.filter(
    (account) =>
      account.payer !== "pay-per-use" &&
      servesProvider(account, provider, named) &&
      !account.models.some((offered) => offered.model === model),
  );
  return [
    ...lacking.map(({ ref }) => ({ account: ref, reason: "not-offered" as const })),
    ...rejected,
  ];
}

export interface VerdictInput {
  /** The launch's project excludes this account. */
  readonly excludedByProject?: boolean;
  readonly payer: AccountPayer;
  /** Enabled, signed in, ready and available in this environment. */
  readonly ready: boolean;
  /** False for a gateway alias that may silently serve a different model. */
  readonly guaranteed: boolean;
  /** For this model, from the account's reading and any recorded stop (walk.ts capacityOf). */
  readonly capacity: Capacity;
  /** The owner picked this account for the launch (accountChosenByOwner). */
  readonly pickedByOwner: boolean;
  /** The profile entry names this account. */
  readonly namedByProfile: boolean;
  /** No subscription account of this account's provider type is configured on this Host. */
  readonly noSubscriptionOffers: boolean;
  /** Paid usage past the plan is readable now (ProfileAccountFacts.pastPlanReadable). */
  readonly pastPlanReadable?: boolean;
  /** The owner's setting lets Vorteo go past the plan by itself (pastPlanByItself). */
  readonly pastPlanByItself?: boolean;
  /** A provider refused this account for this model (a recorded stop), not only its windows. */
  readonly stopped?: boolean;
}

export type AccountVerdict =
  | { readonly kind: "eligible" }
  /**
   * Used only when no account can run any of the profile's models: nearly out (the 1% rule), past
   * its plan where the owner's setting lets Vorteo spend credits or extra usage, or metered with
   * unknown usage (it may already be past its plan and spending extra usage).
   */
  | {
      readonly kind: "last-resort";
      readonly reason: "low" | "past-plan" | "metered-unknown";
      readonly resetAtMs: number | null;
    }
  | {
      readonly kind: "skip";
      readonly reason: Exclude<
        AccountRejection,
        "low" | "past-plan" | "metered-unknown" | "not-offered"
      >;
      readonly resetAtMs: number | null;
    };

/**
 * May a profile launch use this account for this model (the owner's rule, 10 December 2026):
 * never make a launch that works today fail, and never spend pay-per-use money the owner did not
 * choose. The launch quota gate keeps the last word, as for any launch today.
 */
export function accountVerdict(input: VerdictInput): AccountVerdict {
  const skip = (
    reason: Exclude<AccountRejection, "low" | "past-plan" | "metered-unknown" | "not-offered">,
    resetAtMs: number | null = null,
  ) => ({ kind: "skip", reason, resetAtMs }) as const;
  if (input.excludedByProject) return skip("excluded");
  if (!input.ready) return skip("not-ready");
  // Chosen: picked by the owner for this launch, or named by the profile. The installation's
  // primary connection is not a choice here: it is the account system threads start on, not
  // consent to bill the owner's own threads (reviewer X1, 11 December).
  const chosen = input.pickedByOwner || input.namedByProfile;
  if (input.payer === "named-only" && !chosen) return skip("needs-explicit-choice");
  // A gateway is used unchosen only when no subscription on this Host offers the model, as the
  // first-thread rule does: an install whose only account for it is a gateway chose it then.
  const admitted = chosen || (input.payer === "pay-per-use" && input.noSubscriptionOffers);
  if (input.payer === "pay-per-use" && !admitted) return skip("pay-per-use");
  if (!input.guaranteed && !admitted) return skip("may-substitute");

  const { capacity } = input;
  // KNOWN-LIMITATION(profile-route-unknown-usage-eligible): an account with no reading, a stale
  // reading, or a provider that has no usage readings at all is eligible after the bounded fresh
  // read, so a profile launch may start on an account that turns out to be out; a metered Claude
  // account (extra usage on, a setup-token sign-in without the detail, an API key) with unknown
  // usage is only a last resort, but then, with every other account out, a launch can still land
  // on it and spend extra usage Vorteo has not seen; accepted because it is what every launch
  // does today (the quota gate allows when there is no reading) and a launch right after a
  // restart must not hold on an empty cache; to close: give every provider a usage reading that
  // is kept fresh, then skip unknown accounts while a measured one has room.
  if (capacity.kind !== "limited") return roomOrUnknown(input, capacity, chosen);
  return limitedVerdict(input, capacity, chosen);
}

type VerdictSkip = Extract<AccountVerdict, { kind: "skip" }>;

function skipFor(reason: VerdictSkip["reason"], resetAtMs: number | null): VerdictSkip {
  return { kind: "skip", reason, resetAtMs };
}

/**
 * A plan at or below 1% left, or used up. Paid usage past the plan ("When a plan runs out",
 * Settings › Accounts) counts only while it is readable now and no provider has refused the
 * account: a recorded stop means the provider itself said no, credits or not.
 */
function limitedVerdict(
  input: VerdictInput,
  capacity: Extract<Capacity, { kind: "limited" }>,
  chosen: boolean,
): AccountVerdict {
  // At the owner's floor the connection takes no thread placed automatically, whatever is left
  // or could be paid for: it is a hold with a reason, never a last resort.
  // A floor that yields is used once no account can run any of the profile's models.
  if (capacity.spendable)
    return { kind: "last-resort", reason: "low", resetAtMs: capacity.resetAtMs };
  if (capacity.atFloor) return skipFor("floor", capacity.resetAtMs);
  const pastPlan = input.pastPlanReadable === true && input.stopped !== true;
  // KNOWN-LIMITATION(paid-usage-free-room-first): an account the setting lets past its plan is a
  // last resort, behind every account that can run any of the profile's models on its plan (and
  // behind a nearly-out plan), so under Keep going a profile may start on a later account or a
  // later model rather than spend; accepted because free room should be used before money and
  // the owner's own pick still runs at once; to close: if the owner wants the order to win over
  // cost, make past-plan eligible in its place instead of a last resort.
  const byItself = pastPlan && input.pastPlanByItself === true;
  const spend = {
    kind: "last-resort",
    reason: "past-plan",
    resetAtMs: capacity.resetAtMs,
  } as const;
  if (!capacity.exhausted) {
    // At 1% left a metered account (extra usage on, or an API-key sign-in) would almost surely
    // run into paid usage, so it needs the owner's choice, like one that is out.
    if (input.payer === "metered") {
      if (chosen) return { kind: "eligible" };
      return byItself ? spend : skipFor("extra-usage", capacity.resetAtMs);
    }
    // KNOWN-LIMITATION(profile-route-nearly-out-last-resort): a subscription with extra usage off
    // at or below 1% left (the mover's rule) runs only when no account can run any of the
    // profile's models; accepted because it cannot cost money and a launch there works today, so
    // it must not hold; to close: let the owner choose, per profile, to wait instead.
    return { kind: "last-resort", reason: "low", resetAtMs: capacity.resetAtMs };
  }
  // Past its plan a metered account spends money: when the owner picked it, or, as a last
  // resort, when his setting lets Vorteo do it by itself.
  if (input.payer === "metered") {
    if (input.pickedByOwner) return { kind: "eligible" };
    return byItself ? spend : skipFor("extra-usage", capacity.resetAtMs);
  }
  // A plan whose paid usage is readable (Codex credits above 0): the owner's own pick may always
  // use it, under every setting; Vorteo by itself only as the setting allows, and otherwise the
  // hold tells him he can pick it to use its credits.
  if (input.payer === "plan" && pastPlan) {
    if (input.pickedByOwner) return { kind: "eligible" };
    return byItself ? spend : skipFor("credits", capacity.resetAtMs);
  }
  return skipFor("out", capacity.resetAtMs);
}

/** Known room is eligible; so is unknown usage, except on a metered account nobody chose. */
function roomOrUnknown(
  input: VerdictInput,
  capacity: Exclude<Capacity, { kind: "limited" }>,
  chosen: boolean,
): AccountVerdict {
  // Unknown usage on a metered account may already be extra usage: never ahead of an account
  // with known room, and never taking the launch from one that can run it.
  if (capacity.kind === "unmeasured" && input.payer === "metered" && !chosen)
    return { kind: "last-resort", reason: "metered-unknown", resetAtMs: null };
  return { kind: "eligible" };
}

function allowedModels(profile: ProfileModels): readonly ProfileModelChoice[] {
  const seen = new Set<string>();
  const models = profile.models.filter(({ model, provider }) => {
    const key = `${provider ?? ""}\u0000${model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return profile.kind === "single" ? models.slice(0, 1) : models;
}

/** The accounts a profile line may name, by account id, built once for each route. */
type NamedAccounts = ReadonlyMap<string, ProfileAccountFacts>;

/**
 * Whether an account may serve a line. A line that names one account is served by that account
 * only when naming it is the consent to spend: a pay-per-use gateway, or an account the payer
 * policy admits only when a profile names it. A line naming a subscription (a plan or a metered
 * sign-in) is served by any account of that provider type, in the owner's order. The saved
 * line is not changed.
 */
function servesProvider(
  account: ProfileAccountFacts,
  provider: string | undefined,
  named: NamedAccounts,
): boolean {
  if (
    provider === undefined ||
    provider === account.providerType ||
    provider === account.providerId
  )
    return true;
  const target = named.get(provider);
  return (
    target !== undefined &&
    (target.payer === "plan" || target.payer === "metered") &&
    target.providerType === account.providerType
  );
}

function namedAccounts(accounts: readonly ProfileAccountFacts[]): NamedAccounts {
  const named = new Map<string, ProfileAccountFacts>();
  for (const account of accounts) {
    named.set(account.providerId, account);
    named.set(account.ref, account);
  }
  return named;
}

/**
 * Maps a saved profile to the resolver's input. An `inherit` profile names no model; it
 * returns null so the caller supplies one (the account's current model) or holds with
 * `needs-model`. Entries of an ordered profile that name no model are left out.
 */
export function profileModelsForRoute(
  profile: AgentProfile,
  typeOf?: (provider: string) => string,
): ProfileModels | null {
  const selection = profileModelSelection(profile);
  if (selection === "inherit") return null;
  const models = profileModels(profile).flatMap((line) => {
    const name = line.model?.trim();
    // A line no mode of its provider fits at the profile's permission level cannot run; it is
    // passed over like a model no account offers.
    if (
      typeOf &&
      line.provider &&
      resolveProfileLineMode(profile, line, typeOf(line.provider)).kind === "cannot-run"
    )
      return [];
    return name ? [{ model: name, provider: line.provider }] : [];
  });
  return { kind: selection === "exact" ? "single" : "multi", models };
}

/** Resolves a saved profile; an inheriting profile holds until the caller names a model. */
export function resolveSavedProfileRoute(
  profile: AgentProfile,
  input: Omit<ProfileRouteInput, "profile">,
): ProfileRoute {
  const typeOf = (provider: string) =>
    input.accounts.find((account) => account.providerId === provider || account.ref === provider)
      ?.providerType ?? provider;
  const models = profileModelsForRoute(profile, typeOf);
  if (models === null) return hold("needs-model", [], null);
  return resolveProfileRoute({ ...input, profile: models });
}

/**
 * Accounts in the owner's order, which leaves out every account it does not list. Whether moves
 * are on (`enabled`) does not matter here: it governs only automatic moves of running threads.
 */
function orderedAccounts(
  order: AccountOrder | null,
  accounts: readonly ProfileAccountFacts[],
): readonly ProfileAccountFacts[] {
  if (!order) return accounts;
  const byRef = new Map(accounts.map((account) => [account.ref, account]));
  return order.rows.flatMap(({ account }) => byRef.get(account) ?? []);
}

function rowFacts(
  account: ProfileAccountFacts,
  offer: OfferedModel,
  pickedByOwner: boolean,
): RowFacts {
  return {
    ref: account.ref,
    providerId: account.providerId,
    providerType: account.providerType,
    ready: account.ready,
    exactModel: offer.guaranteed ? offer.model : null,
    // capacityOf reads only the usage and the stop; who pays is judged by accountVerdict.
    route: account.payer === "plan" ? "subscription" : "manual",
    usage: offer.usage,
    stop: offer.stop,
    // The floor keeps usage back from automatic placement only: the owner's own pick ignores it.
    ...(account.floorPct !== undefined && !pickedByOwner ? { floorPct: account.floorPct } : {}),
    ...(account.floorYields && !pickedByOwner ? { floorYields: true as const } : {}),
  };
}

function crossesProvider(current: string | null, next: string): boolean {
  return current !== null && current !== next;
}

function hold(
  reason: HoldReason,
  models: readonly ModelOutcome[],
  earliestResetAt: string | null,
): ProfileRoute {
  return { kind: "hold", reason, models, earliestResetAt };
}

function isoTime(timestamp: number): string | null {
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}
