import { isDeepStrictEqual } from "node:util";
import { localInstallationProvider } from "@getpaseo/protocol/installation-settings";
import type { MutableDaemonConfig, ProviderUsage } from "@getpaseo/protocol/messages";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import { isKeptReading } from "../../../services/quota-fetcher/last-good-readings.js";
import type { ProviderUsageListResult } from "../../../services/quota-fetcher/service.js";
import { safeProviderType } from "../../system-project/launch-selection.js";
import { usageForLaunchModel } from "../account-pool/model-windows.js";
import { ProfileSwitchError, type ManagedAgent } from "../agent-manager.js";
import type { SerializableAgentConfig, StoredAgentRecord } from "../agent-storage.js";
import {
  filterSelectableAgentModels,
  findAgentModel,
  withoutReleaseDate,
  type ProviderSnapshotEntry,
} from "../agent-sdk-types.js";
import {
  switchAgentProfileCommand,
  type ProfileSwitchDependencies,
} from "../profile-switch/command.js";
import { normalizeClaudeManifestModelId } from "../providers/claude/model-manifest.js";
import { USAGE_LIMIT_UNKNOWN_RESET_MS } from "../usage-limit/account-quota-gate.js";
import { modelRecoveredSince } from "../usage-limit/early-reset.js";
import { hasManagedWorkers } from "../worker-limit.js";
import { FloorMemory } from "./floor-memory.js";
import {
  readSharedAccountOrder,
  type AccountOrderReading,
  type AccountOrderSource,
} from "./shared-order.js";
import { isGatewayAccount } from "./paid-usage.js";
import { isDirectClaudeBinding, keepsRunningModel } from "./running-model.js";
import {
  capacityOf,
  decideMove,
  FLOOR_RETURN_MARGIN_PCT,
  NATURAL_RESET_WAIT_MS,
  type MoveDecision,
  type RowFacts,
} from "./walk.js";

/** Why an account in the order did not take a waiting thread. */
export type PassedOverReason =
  | "not-ready"
  | "model"
  | "billing-unknown"
  | "extra-usage"
  | "plan"
  | "no-fresh-reading"
  | "out"
  | "floor"
  | "left-earlier";

export interface PassedOverAccount {
  account: string;
  reason: PassedOverReason;
}

/** Told about each ordinary thread that waits because every account in the order is out. */
export interface EndOfOrderListener {
  noteWaiting(input: {
    agentId: string;
    provider: string;
    model: string;
    /** The model's display name, never its id. */
    modelLabel: string;
    earliestResetAt: string | null;
    /** Another account in the order has usage left but does not offer this model. */
    modelOnlyElsewhere: boolean;
    /** The order chose the thread's account, and its newest reading would bill per use. */
    billing?: { account: string; cause: "plan" | "extra-usage" | "unknown" };
    /** Why each other account in the order did not take the thread, in order. */
    passedOver?: readonly PassedOverAccount[];
    /**
     * The thread's own connection is at the owner's floor, with this percent kept back: the
     * thread waits there for turns Vorteo starts by itself, though the connection is not out.
     */
    floor?: { account: string; pct: number };
  }): Promise<void>;
}

/**
 * What the owner's account order says about the turn about to start: it goes out, or it waits in
 * the thread's queue because the account the order chose would now bill per use and no other
 * account in the order can take it. "floor-wait": the thread's connection is at the owner's floor
 * and no other account can take it, so a turn Vorteo starts by itself waits in the queue, while
 * the owner's own message still goes out.
 */
export type AccountOrderTurnDisposition = "ready" | "hold" | "floor-wait";

export interface AccountOrderTurnOptions {
  store: AccountOrderSource;
  endOfOrder?: EndOfOrderListener;
  getSettings: () => MutableDaemonConfig;
  readUsage: () => ProviderUsageListResult | null;
  readProviders: (cwd: string) => Promise<ProviderSnapshotEntry[]>;
  switchDependencies: ProfileSwitchDependencies;
  /**
   * When Vorteo last carried out a usage reset on this account, or saw one confirmed, if it
   * knows of one: a reading taken at or after it proves a recovery without the usual wait.
   */
  knownResetAt?: (providerId: string) => number | null;
  now?: () => number;
}

/**
 * What the account check reads about a thread. A live thread and a saved record both provide it,
 * so a closed thread can be checked for a real move before anything loads it.
 */
export interface ThreadView {
  id: string;
  provider: string;
  cwd: string;
  model: string | null | undefined;
  config: Pick<
    SerializableAgentConfig,
    | "usageLimitHold"
    | "featureValues"
    | "thinkingOptionId"
    | "controllerExecutionId"
    | "quotaReserve"
    | "quotaPausedAt"
    | "profileLaunch"
    | "importHold"
  >;
  internal?: boolean;
  managed: boolean;
  profileSwitches?: ManagedAgent["profileSwitches"];
}

export function liveView(agent: ManagedAgent): ThreadView {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    model: agent.runtimeInfo?.model ?? agent.config.model,
    config: agent.config,
    internal: agent.internal,
    managed: Boolean(agent.owner || agent.workerGovernance),
    profileSwitches: agent.profileSwitches,
  };
}

export function storedView(record: StoredAgentRecord): ThreadView {
  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    model: record.runtimeInfo?.model ?? record.config?.model,
    config: {
      ...record.config,
      featureValues: record.config?.featureValues ?? undefined,
      thinkingOptionId: record.config?.thinkingOptionId ?? undefined,
    },
    internal: record.internal,
    managed: Boolean(record.owner || record.workerGovernance),
    profileSwitches: record.profileSwitches,
  };
}

/**
 * True when the saved order would move this closed thread now. Reads only the saved record,
 * settings, cached usage and the provider snapshot, so callers can decide whether to load it.
 */
export async function hasAccountOrderCandidate(
  options: AccountOrderTurnOptions,
  record: StoredAgentRecord,
  deferWait?: (note: () => Promise<void>) => void,
): Promise<boolean> {
  if (record.archivedAt) return false;
  const view = storedView(record);
  const judged = await judgeMove(options, view);
  if (!judged) return false;
  const { decision } = judged;
  // A held thread may still have a profile route. Announce a wait only after checking it.
  if (decision.kind === "wait" && view.id && sourceStop(view, (options.now ?? Date.now)())) {
    const note = () => noteEndOfOrder(options, judged, decision);
    if (deferWait) deferWait(note);
    else await note();
  }
  return decision.kind === "move";
}

export function accountLabel(settings: MutableDaemonConfig, provider: string): string {
  const label = settings.providers?.[provider]?.label;
  return typeof label === "string" && label ? label : provider;
}

function moveReason(
  settings: MutableDaemonConfig,
  from: string,
  decision: Extract<MoveDecision, { kind: "move" }>,
): string {
  const label = accountLabel(settings, from);
  const next = "The owner's account order selected the next eligible subscription.";
  if (decision.why === "billing")
    return `${label}'s newest reading shows it would bill per use. ${next}`;
  return decision.why === "out"
    ? `${label} reached its usage limit. ${next}`
    : `${label} had ${decision.binding?.remainingPct ?? 0}% left in the limiting quota window. ${next}`;
}

/**
 * Concurrent sends share their account check before either continues to normal dispatch. A check
 * that fails lets the turn go out, as without the order.
 */
export function createAccountOrderTurnPreparer(options: AccountOrderTurnOptions) {
  const pending = new Map<string, Promise<AccountOrderTurnDisposition>>();
  return (agentId: string): Promise<AccountOrderTurnDisposition> => {
    const current = pending.get(agentId);
    if (current) return current;
    const preparation = prepareAccountOrderTurn(options, agentId)
      .catch((error: unknown): AccountOrderTurnDisposition => {
        options.switchDependencies.logger.warn(
          { agentId, errorName: error instanceof Error ? error.name : "unknown" },
          "Could not prepare an automatic account move",
        );
        return "ready";
      })
      .finally(() => pending.delete(agentId));
    pending.set(agentId, preparation);
    return preparation;
  };
}

/**
 * KNOWN-LIMITATION(account-order-schedules): scheduled runs do not follow the account order;
 * a run whose account is out holds on quota as before, and a new scheduled thread starts on its
 * configured account; accepted because placing a scheduled thread needs the schedule service to
 * hold, not use up, an occurrence refused before dispatch, without undoing concurrent edits;
 * to close: the R7-schedules follow-up.
 */
export function ordinaryThread(thread: ThreadView): boolean {
  const { config } = thread;
  const managed = thread.internal || thread.managed || config.controllerExecutionId;
  const protectedTurn =
    config.quotaReserve || config.quotaPausedAt || hasManagedWorkers(config.profileLaunch);
  const optedOut = config.usageLimitHold?.optOut || config.usageLimitHold?.gaveUp;
  // A thread brought in from a folder stays on the account the owner chose for it until the hold
  // is lifted, so its text goes to no service the owner did not pick.
  const held = Boolean(config.importHold);
  return !managed && !protectedTurn && !optedOut && !held;
}

export function ordinaryIdleThread(agent: ManagedAgent): boolean {
  const idle = agent.lifecycle === "idle" || agent.lifecycle === "error";
  return idle && agent.pendingPermissions.size === 0 && ordinaryThread(liveView(agent));
}

/**
 * Accounts a thread left automatically and when it may return. A thread never moves back just
 * because an earlier account recovered: it moves again only when its current account runs low,
 * and then to the first account in the order with usage left, which may be the earlier one once
 * its recorded reset has passed, or sooner once `recoveredSince` says the account got its usage
 * back after the thread's latest departure from it (an owner's usage reset, or a limit the
 * provider lifted early). A thread that returns and is refused leaves again with a new departure
 * and needs new proof. A move the order made back onto an account ends that account's earlier
 * departure, so the order still governs the thread there.
 * KNOWN-LIMITATION(account-order-no-move-back): there is no move back up the order while the
 * current account still has usage; accepted because such a move would spend the earlier
 * account's fresh usage behind the owner's back and could bounce threads; to close: an
 * owner-chosen "move back" control on the moved thread.
 */
export function accountCooldowns(
  thread: ThreadView,
  nowMs: number,
  recoveredSince: (provider: string, leftAtMs: number) => boolean = () => false,
): ReadonlyMap<string, number> {
  const cooldowns = new Map<string, number>();
  for (const { marker, accountOrderReturnAfter, switchedAt } of thread.profileSwitches ?? []) {
    if (marker.reason !== "auto") continue;
    // The order brought the thread back here, so its earlier reason to stay away is over.
    cooldowns.delete(marker.to.provider);
    if (accountOrderReturnAfter === undefined) continue;
    const provider = marker.from.provider;
    // Judged against this, its latest, departure: a thread that returned and was refused left
    // again, and only a reading that proves a recovery since then lets it return once more.
    if (recoveredSince(provider, Date.parse(switchedAt))) {
      cooldowns.delete(provider);
      continue;
    }
    // Without a verified reset, the earlier account can still be selected manually.
    const reset = accountOrderReturnAfter === null ? Infinity : Date.parse(accountOrderReturnAfter);
    if (!(reset > nowMs)) continue;
    cooldowns.set(provider, Math.max(reset, cooldowns.get(provider) ?? 0));
  }
  return cooldowns;
}

/**
 * The row as a thread that left it must find it before returning: clearly above its floor, by
 * FLOOR_RETURN_MARGIN_PCT, so a reading that hovers at the floor moves nothing back and forth.
 */
function aboveFloorMargin(row: RowFacts): RowFacts {
  if (row.floorPct === undefined) return row;
  // Never above 99, so the highest floor still lets a full connection take its thread back.
  return Object.assign({}, row, {
    floorPct: Math.min(row.floorPct + FLOOR_RETURN_MARGIN_PCT, 99),
  });
}

/**
 * The admission every turn the order handles passes at its commit point, the last step before
 * the turn is handed to the provider: owner sends and ordinary queued messages, continuations
 * included, after session reload, reserve, quota, claim and attachment loading. It judges on the
 * newest sample with the stable-sample retry, applies the order's move, and judges again, because
 * a sample after a move's commit point does not undo the move but does decide whether this turn
 * goes out on the account the order chose. Such an account takes the turn only while the move
 * rule still accepts it; otherwise the turn moves on once more or waits in the thread's queue.
 * A sample that arrives after this admission is the next turn's to judge.
 *
 * A wait for usage is not a hold: the owner's own send is an override on any account the owner
 * or the order chose, as without the order. Only an account the order chose that would now bill
 * per use holds the turn.
 */
async function prepareAccountOrderTurn(
  options: AccountOrderTurnOptions,
  agentId: string,
): Promise<AccountOrderTurnDisposition> {
  const { agentManager } = options.switchDependencies;
  for (let pass = 0; pass < 3; pass += 1) {
    const agent = agentManager.getAgent(agentId);
    if (!agent || !ordinaryIdleThread(agent) || agentManager.hasInFlightRun(agentId))
      return "ready";
    const view = liveView(agent);
    const judged = await judgeAtCommitPoint(options, view);
    // Samples that keep changing cannot clear an account the order chose that is known to bill.
    if (judged === UNSTABLE)
      return chosenByOrder(view) && knownWouldBill(options, view.provider) ? "hold" : "ready";
    if (!judged || agentManager.hasInFlightRun(agentId)) return "ready";
    const { decision } = judged;
    if (decision.kind === "wait" && decision.billing) {
      await noteEndOfOrder(options, judged, decision);
      return "hold";
    }
    if (decision.kind === "wait" && decision.floorPct !== undefined) {
      if (!judged.unconfirmed) await noteEndOfOrder(options, judged, decision);
      return "floor-wait";
    }
    if (decision.kind !== "move") return "ready";
    // At most one further move per turn, and only away from an account that would bill.
    if (pass > 0 && decision.why !== "billing") return "ready";
    if (pass === 2) return "hold";
    await applyOwnerMove(options, {
      agent,
      source: judged.source,
      settings: judged.settings,
      revision: judged.order.revision,
      decision,
    });
  }
  return "ready";
}

/** What the order says about a saved thread's next turn now, without changing anything. */
export async function accountOrderTurnAdmits(
  options: AccountOrderTurnOptions,
  record: StoredAgentRecord,
): Promise<boolean> {
  if (record.archivedAt) return true;
  const judged = await judgeMove(options, storedView(record));
  const decision = judged?.decision;
  return !(decision?.kind === "wait" && (decision.billing || decision.floorPct !== undefined));
}

/**
 * The thread is on an account the order chose: its latest switch is an automatic account-order
 * move onto the account it is on now. An account the owner chose keeps today's behaviour.
 */
function chosenByOrder(view: ThreadView): boolean {
  const last = view.profileSwitches?.at(-1);
  return Boolean(
    last &&
    last.marker.reason === "auto" &&
    last.accountOrderReturnAfter !== undefined &&
    last.marker.to.provider === view.provider,
  );
}

/** The move rule's full judgement of one thread now, or null when the rule does not apply. */
interface Judgement {
  view: ThreadView;
  order: Extract<AccountOrderReading, { kind: "stored" }>;
  settings: MutableDaemonConfig;
  source: ProviderOverride;
  model: string;
  /** The usage sample judged, by the time the cache stamped on it; null when it had none. */
  sampleAt: string | null;
  providers: readonly ProviderSnapshotEntry[];
  rows: RowFacts[];
  /** Accounts the thread left automatically and may not return to yet. */
  leftUntil: ReadonlyMap<string, number>;
  decision: MoveDecision;
  /** The wait rests on no reading at all (just after a start), so no line is written for it. */
  unconfirmed?: true;
}

/** The last sample that established an account's billing. */
interface KnownBilling {
  route: "subscription" | "manual";
  routeCause?: "plan" | "extra-usage";
  fetchedAt: string;
}

/**
 * What samples established about each account's billing. D2 (a reading that says nothing lets
 * the turn go out) applies only when nothing is known: a would-bill reading holds after the
 * usage cache expires, and through newer samples that say nothing, until a newer sample shows
 * the account would not bill. Keyed by account; an account that leaves the order, is removed or
 * is switched off is dropped, so there is at most one entry per account in the order.
 * KNOWN-LIMITATION(account-order-billing-memory): kept in memory, so a daemon restart forgets
 * it and D2 applies until the first sample after start; accepted because the daemon samples
 * usage at start, and holding every moved thread on no evidence would strand its turns; to
 * close: keep the last known billing per account with the daemon's state.
 */
const knownBilling = new WeakMap<AccountOrderTurnOptions, Map<string, KnownBilling>>();

function billingMemory(options: AccountOrderTurnOptions): Map<string, KnownBilling> {
  let memory = knownBilling.get(options);
  if (!memory) {
    memory = new Map();
    knownBilling.set(options, memory);
  }
  return memory;
}

/** Learns from this sample's rows, then reads unknown rows with what earlier samples showed. */
function withKnownBilling(
  options: AccountOrderTurnOptions,
  settings: MutableDaemonConfig,
  rows: readonly RowFacts[],
  sampleAt: string,
  inOrder: ReadonlySet<string>,
): RowFacts[] {
  const memory = billingMemory(options);
  // Entries leave only with their account: out of the order, removed or switched off. Never
  // because one thread's candidate filter left a row out.
  for (const providerId of memory.keys()) {
    const binding = settings.providers?.[providerId];
    if (!inOrder.has(providerId) || !binding || binding.enabled === false)
      memory.delete(providerId);
  }
  for (const row of rows) {
    // A reading that is silent on extra usage establishes nothing to remember.
    if (row.route === "unknown" || row.routeAssumed) continue;
    const known = memory.get(row.providerId);
    // Dated by the reading itself: one kept through failed checks is as old as when it was read.
    const readAt = row.usage?.fetchedAt ?? sampleAt;
    if (known && Date.parse(known.fetchedAt) >= Date.parse(readAt)) continue;
    memory.set(row.providerId, {
      route: row.route,
      ...(row.routeCause ? { routeCause: row.routeCause } : {}),
      fetchedAt: readAt,
    });
  }
  return rows.map((row) => {
    const known = memory.get(row.providerId);
    const silent = row.route === "unknown" || row.routeAssumed === true;
    if (!silent || known?.route !== "manual") return row;
    return Object.assign({}, row, {
      route: known.route,
      routeCause: known.routeCause,
      routeAssumed: undefined,
    });
  });
}

/**
 * What the move rule needs to know about a provider family. Claude has its own entry, for the
 * money rules of a Claude sign-in; every other family shares the default, so a provider moves
 * between its own accounts as soon as it has usage readings, with nothing written for it here.
 */
interface FamilyRules {
  /** The account's binding when it may give up or take a moved thread, otherwise null. */
  movable(providerId: string, settings: MutableDaemonConfig): ProviderOverride | null;
  /** The id names one model, so the same id on another account is the same model. */
  exactModel(model: string): boolean;
  /** The thread itself stays where it is (Claude fast mode). */
  threadStays(view: ThreadView): boolean;
  /** What the account's own reading establishes about billing. */
  billing(
    reading: ProviderUsage | undefined,
  ): Pick<RowFacts, "route" | "routeCause" | "routeAssumed">;
  /**
   * Moves early, on a reading at 1% left. Only where the provider carries the session itself to
   * the next account. A move that starts a new session from a summary waits until the provider
   * has refused the thread at its usage limit, which also leaves alone an account the owner lets
   * go past its plan: it keeps running, so it is never refused.
   */
  readonly movesBeforeRefusal: boolean;
}

const CLAUDE_RULES: FamilyRules = {
  movable(providerId, settings) {
    const override = settings.providers?.[providerId];
    return isDirectClaudeBinding(override) ? override : null;
  },
  exactModel: (model) => normalizeClaudeManifestModelId(model) === model,
  threadStays: (view) => view.config.featureValues?.fast_mode === true,
  billing: billingRoute,
  movesBeforeRefusal: true,
};

// KNOWN-LIMITATION(account-order-needs-readings): outside Claude, an account takes a moved thread
// only on a fresh usage reading that shows room in every window, so a family without usage
// readings never moves, and a family whose readings refresh slowly moves a pass later; accepted
// because a move onto an account that may be out, or may bill, is worse than a wait; to close:
// give each family a usage reading kept fresh.
// KNOWN-LIMITATION(account-order-gateways-stay): a model gateway neither gives up nor takes a
// moved thread, in any family; accepted because a gateway is paid per use and runs only by the
// owner's explicit choice, and leaving one would spend plan usage the owner may be saving; to
// close: the owner's decision on gateways in the order.
const DEFAULT_RULES: FamilyRules = {
  movable(providerId, settings) {
    const override = settings.providers?.[providerId];
    if (!override || override.removed || override.enabled === false) return null;
    return isGatewayAccount(providerId, settings) ? null : override;
  },
  exactModel: (model) => model.trim().length > 0,
  threadStays: () => false,
  billing: (reading) => ({ route: reading?.status === "available" ? "subscription" : "unknown" }),
  movesBeforeRefusal: false,
};

function familyRules(providerType: string): FamilyRules {
  return providerType === "claude" ? CLAUDE_RULES : DEFAULT_RULES;
}

/**
 * Whether the owner's order governs this thread now: an ordinary thread, moves on, on an account
 * its family's rules let move, with an exact model. The judgement and the reservation's money
 * check share it, so they can never disagree.
 */
function orderGoverns(
  view: ThreadView,
  settings: MutableDaemonConfig,
  reading: AccountOrderReading,
): { model: string; providerType: string; source: ProviderOverride; rules: FamilyRules } | null {
  if (!ordinaryThread(view) || reading.kind !== "stored" || !reading.order.enabled) return null;
  const providerType = safeProviderType(view.provider, settings);
  const rules = familyRules(providerType);
  const model = view.model;
  if (!model || !rules.exactModel(model) || rules.threadStays(view)) return null;
  const source = rules.movable(view.provider, settings);
  return source ? { model, providerType, source, rules } : null;
}

/**
 * Who starts the turn a reservation is for. "owner": the owner's own words (a message they send,
 * queue or answer with), which no floor holds. "judged": a queued turn the asynchronous admission
 * judged a moment ago, moving the thread or holding the item. "automatic": anything else Vorteo
 * or another agent starts, which meets the floor here because nothing judged it before.
 */
export type AccountOrderTurnStarter = "owner" | "judged" | "automatic";

export interface AccountOrderHold {
  account: string;
  /** "floor": the connection is at its owner's floor. The others: it would bill per use. */
  cause: "plan" | "extra-usage" | "unknown" | "floor";
}

/**
 * The check of every turn's reservation: synchronous, on the newest state, so nothing can
 * change between it and the reservation. A turn on an account the order chose is held while
 * that account's newest sample, or failing one, its last known reading, shows it would bill.
 * A turn nobody judged, on a connection at its owner's floor, is held too, whoever started it
 * except the owner: that is the one place every automatic start meets the floor.
 * Returns the hold's reason, or null when the turn may go out. Asynchronous admission can move
 * the thread or hold the turn earlier, but never authorizes it: only this check does.
 */
export function accountOrderReservationHold(
  options: AccountOrderTurnOptions,
  view: ThreadView,
  starter: AccountOrderTurnStarter = "automatic",
): AccountOrderHold | null {
  const reading = options.store.readNow?.();
  if (!reading) return null;
  const settings = options.getSettings();
  const governed = orderGoverns(view, settings, reading);
  if (!governed) return null;
  const account = () => accountLabel(settings, view.provider);
  if (chosenByOrder(view)) {
    const billing = billingHold(options, view, governed.rules);
    if (billing) return { account: account(), cause: billing };
  }
  if (starter !== "automatic") return null;
  return ownFloorHold(options, view, settings, governed)
    ? { account: account(), cause: "floor" }
    : null;
}

/** The reservation's money check: what the newest sample, or the last known one, would bill. */
function billingHold(
  options: AccountOrderTurnOptions,
  view: ThreadView,
  rules: FamilyRules,
): "plan" | "extra-usage" | "unknown" | null {
  const usage = options.readUsage();
  const memory = billingMemory(options);
  if (usage) {
    const own = usage.providers.find(({ providerId }) => providerId === view.provider);
    const measured = rules.billing(own);
    const known = memory.get(view.provider);
    const readAt = own?.fetchedAt ?? usage.fetchedAt;
    if (
      measured.route !== "unknown" &&
      !measured.routeAssumed &&
      (!known || Date.parse(known.fetchedAt) < Date.parse(readAt))
    )
      memory.set(view.provider, {
        route: measured.route,
        ...(measured.routeCause ? { routeCause: measured.routeCause } : {}),
        fetchedAt: readAt,
      });
  }
  const known = memory.get(view.provider);
  return known?.route === "manual" ? (known.routeCause ?? "unknown") : null;
}

const knownFloors = new WeakMap<AccountOrderTurnOptions, FloorMemory>();

function floorMemory(options: AccountOrderTurnOptions): FloorMemory {
  let memory = knownFloors.get(options);
  if (!memory) {
    memory = new FloorMemory();
    knownFloors.set(options, memory);
  }
  return memory;
}

/** Whether the connection is a row of the owner's account order as it stands now. */
function inOwnerOrder(
  options: AccountOrderTurnOptions,
  settings: MutableDaemonConfig,
  providerId: string,
): boolean {
  const reading = options.store.readNow?.();
  const overrides = settings.providers ?? {};
  return (
    reading?.kind === "stored" &&
    reading.order.rows.some(
      ({ account }) => localInstallationProvider(account, overrides) === providerId,
    )
  );
}

/**
 * Whether the thread's own connection is at its owner's floor now, read without waiting: on the
 * newest sample, or failing one, on the last reading that showed it there. The same exceptions
 * as the move rule apply: a connection not in the order, a thread the owner put back by hand on
 * a connection it left, and a window about to reset hold nothing. `unconfirmed` marks the wait
 * right after a start, when no reading has arrived yet.
 */
function ownFloorHold(
  options: AccountOrderTurnOptions,
  view: ThreadView,
  settings: MutableDaemonConfig,
  governed: { model: string; providerType: string },
): { floorPct: number; resetAtMs: number | null; unconfirmed?: true } | null {
  const { floorPct, floorYields } = floorFor(options, settings, view.provider);
  if (floorPct === undefined || !inOwnerOrder(options, settings, view.provider)) return null;
  const nowMs = (options.now ?? Date.now)();
  // The order judged this thread at a floor that yields and found nothing better than staying.
  const memory = floorMemory(options);
  if (floorYields && memory.maySpend(view.id, nowMs)) return null;
  const stop = sourceStop(view, nowMs);
  if (accountCooldowns(view, nowMs).has(view.provider) && !stop) return null;
  const usage = options.readUsage();
  if (usage) memory.noteSample();
  const measured = usage?.providers.find(({ providerId }) => providerId === view.provider);
  const { model, providerType } = governed;
  const row = memory.read(
    {
      ref: view.provider,
      providerId: view.provider,
      providerType,
      ready: true,
      exactModel: model,
      route: "unknown",
      usage: modelUsage(measured, providerType, model),
      stop,
      floorPct,
      ...(floorYields ? { floorYields } : {}),
    },
    model,
    nowMs,
  );
  const capacity = capacityOf(row, nowMs);
  if (capacity.kind === "limited" && capacity.atFloor) {
    const soon = capacity.resetAtMs !== null && capacity.resetAtMs - nowMs <= NATURAL_RESET_WAIT_MS;
    return soon ? null : { floorPct, resetAtMs: capacity.resetAtMs };
  }
  if (usage || !memory.waitsForFirstReading(nowMs)) return null;
  return { floorPct, resetAtMs: null, unconfirmed: true };
}

async function judgeMove(
  options: AccountOrderTurnOptions,
  view: ThreadView,
): Promise<Judgement | null> {
  const reading = await options.store.read();
  const settings = options.getSettings();
  // KNOWN-LIMITATION(paid-usage-mover-plan-only): automatic moves judge plan windows only and
  // ignore "When a plan runs out" (Settings › Accounts): a thread still moves off an account at 1%
  // left even when that account may go past its plan, and a destination counts as having room
  // only on its plan; accepted because early moves happen only between direct Claude sign-ins,
  // where the default leaves extra usage to the owner's pick, every other family moves only
  // after its provider refused the thread, and moving early never spends money; to close: pass the per-account paid-usage verdict (mayGoPastPlan) into the
  // walk, keep a thread on an account allowed past its plan instead of moving it, rank a
  // destination allowed past its plan after every one with plan room.
  const governed = orderGoverns(view, settings, reading);
  if (!governed) return null;
  const { model, providerType, source, rules } = governed;
  const usage = options.readUsage();
  if (!usage) {
    // No sample: an account the order chose whose last known reading would bill still holds.
    const known = billingMemory(options).get(view.provider);
    const base = { view, order: reading, settings, source, model, sampleAt: null };
    const nothing = { providers: [], rows: [], leftUntil: new Map<string, number>() };
    if (chosenByOrder(view) && known?.route === "manual") {
      const decision: MoveDecision = {
        kind: "wait",
        earliestResetAt: null,
        billing: true,
        ...(known.routeCause ? { cause: known.routeCause } : {}),
      };
      return { ...base, ...nothing, decision };
    }
    // No sample: a connection last read at its floor still holds, and nothing can take the
    // thread, because no other account has a reading either.
    const floor = ownFloorHold(options, view, settings, governed);
    if (!floor) return null;
    const earliestResetAt =
      floor.resetAtMs === null ? null : new Date(floor.resetAtMs).toISOString();
    const decision: MoveDecision = { kind: "wait", earliestResetAt, floorPct: floor.floorPct };
    return {
      ...base,
      ...nothing,
      decision,
      ...(floor.unconfirmed ? { unconfirmed: true as const } : {}),
    };
  }
  const nowMs = (options.now ?? Date.now)();
  const providers = await options.readProviders(view.cwd);
  const ordered = await readOrderRows({
    options,
    references: reading.order.rows.map(({ account }) => account),
    thread: view,
    providerType,
    model,
    settings,
    source,
    usage,
    providers,
    nowMs,
  });
  const sampled = ordered.filter((row): row is RowFacts => !("excluded" in row));
  const inOrder = new Set(ordered.flatMap(({ providerId }) => (providerId ? [providerId] : [])));
  // A reading that cannot be judged now never releases a floor: the row is read as it last was.
  const floors = floorMemory(options);
  floors.noteSample();
  const rows = withKnownBilling(options, settings, sampled, usage.fetchedAt, inOrder).map((row) =>
    floors.read(row, model, nowMs),
  );
  // An account the thread left takes it back ahead of its recorded reset only on the one rule
  // for what a reading proves (early-reset.ts), and only while the reading is also one the
  // order would move on: fresh enough, and with room by the test every destination passes,
  // clearly above the account's own floor where it has one.
  const leftUntil = accountCooldowns(view, nowMs, (provider, sinceMs) => {
    const measured = usage.providers.find(({ providerId }) => providerId === provider);
    const row = rows.find(({ providerId }) => providerId === provider);
    if (!measured || !row) return false;
    const knownResetAtMs = options.knownResetAt?.(provider) ?? null;
    return (
      modelRecoveredSince(measured, { providerType, model, sinceMs, knownResetAtMs }) &&
      capacityOf(aboveFloorMargin(row), nowMs).kind === "room"
    );
  });
  // A thread put back by hand on an account it left stays until that account refuses it.
  if (leftUntil.has(view.provider) && !sourceStop(view, nowMs)) return null;
  const thread = {
    providerId: view.provider,
    providerType,
    model,
    leftUntil,
    chosenByOrder: chosenByOrder(view),
    movesBeforeRefusal: rules.movesBeforeRefusal,
  };
  const decision = decideMove({ order: reading.order, rows, thread, nowMs });
  // Staying to use up what a floor that yields held back: turns nobody judges go out too.
  const ownRow = rows.find(({ providerId }) => providerId === view.provider);
  const ownCapacity = ownRow ? capacityOf(ownRow, nowMs) : null;
  if (decision.kind === "stay" && ownCapacity?.kind === "limited" && ownCapacity.spendable)
    floors.allowSpend(view.id, nowMs);
  const sampleAt = usage.fetchedAt;
  const base = { view, order: reading, settings, source, model, sampleAt };
  return { ...base, providers, rows, leftUntil, decision };
}

/** Samples kept changing through every judgement: not the same as no evidence. */
const UNSTABLE = Symbol("unstable sample");

/**
 * The move rule's judgement on the usage sample that is current when the judgement ends. The
 * judgement awaits quota checks after reading usage; if a newer sample arrived meanwhile, it is
 * judged again on that one, and after repeated changes the move is refused for now. Samples are
 * told apart by the time the usage cache stamped on them, not by object identity.
 *
 * A move's commit point is its switch's last scope check, right before the thread's old session
 * closes: a newer sample up to there refuses the move. After it the move completes. A sample
 * that arrives later never undoes it: the turn's own admission (prepareAccountOrderTurn), at its
 * commit point right before dispatch, judges the turn on the newest sample, and it moves on or
 * waits.
 */
async function judgeAtCommitPoint(
  options: AccountOrderTurnOptions,
  view: ThreadView,
): Promise<Judgement | null | typeof UNSTABLE> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const judged = await judgeMove(options, view);
    if (!judged || (options.readUsage()?.fetchedAt ?? null) === judged.sampleAt) return judged;
  }
  return UNSTABLE;
}

/** The last sample that established this account's billing showed it would bill. */
function knownWouldBill(options: AccountOrderTurnOptions, providerId: string): boolean {
  return billingMemory(options).get(providerId)?.route === "manual";
}

interface OwnerMove {
  agent: ManagedAgent;
  source: ProviderOverride;
  settings: MutableDaemonConfig;
  revision: number;
  decision: Extract<MoveDecision, { kind: "move" }>;
}

async function applyOwnerMove(
  options: AccountOrderTurnOptions,
  { agent, source, settings, revision, decision }: OwnerMove,
) {
  const { agentManager, logger } = options.switchDependencies;
  const agentId = agent.id;
  const target = decision.toProviderId;
  const targetBinding = structuredClone(settings.providers?.[target]);
  const sourceBinding = structuredClone(source);
  const explanation = moveReason(settings, agent.provider, decision);
  const result = await switchAgentProfileCommand(
    options.switchDependencies,
    { agentId, provider: target, model: decision.model, explanation },
    {
      includeResult: true,
      actor: { kind: "daemon", id: "account-order" },
      accountOrderReturnAfter: decision.fromResetsAt,
      expectedQuotaModel: decision.model,
      async validateScope({ provider }) {
        const latest = await options.store.read();
        const current = options.getSettings().providers ?? {};
        const expectedOrder = latest.kind === "stored" && latest.revision === revision;
        const expectedSource =
          provider === agent.provider && isDeepStrictEqual(current[provider], sourceBinding);
        const live = agentManager.getAgent(agentId);
        const eligible =
          live &&
          ordinaryIdleThread(live) &&
          (live.runtimeInfo?.model ?? live.config.model) === decision.model;
        if (
          !expectedOrder ||
          !expectedSource ||
          !eligible ||
          !isDeepStrictEqual(current[target], targetBinding)
        )
          throw new ProfileSwitchError("The account order or route changed.", "source-changed");
        // Decide again with the readings as they are now, at the last moment before the switch:
        // a destination whose newer reading shows extra usage on, another plan or no usage left
        // is refused rather than taken on the reading the move was planned with.
        if (!live) throw new ProfileSwitchError("The thread is gone.", "source-changed");
        const fresh = await judgeAtCommitPoint(options, liveView(live));
        if (
          fresh === UNSTABLE ||
          fresh?.decision.kind !== "move" ||
          fresh.decision.toProviderId !== target ||
          fresh.decision.model !== decision.model
        )
          throw new ProfileSwitchError("The destination no longer qualifies.", "source-changed");
      },
    },
  );
  if (result.outcome !== "switched")
    logger.info({ agentId, refusalCode: result.refusalCode }, "Automatic account move refused");
}

async function noteEndOfOrder(
  options: AccountOrderTurnOptions,
  judged: Judgement,
  decision: Extract<MoveDecision, { kind: "wait" }>,
) {
  const { view, model, rows, providers, leftUntil } = judged;
  const nowMs = (options.now ?? Date.now)();
  const lacking = rows.filter(
    (row) =>
      row.providerId !== view.provider &&
      row.ready &&
      row.route === "subscription" &&
      row.exactModel !== model &&
      capacityOf(row, nowMs).kind === "room",
  );
  const listedBy = (providerId: string) => {
    const entry = providers.find(({ provider }) => provider === providerId);
    return findAgentModel(filterSelectableAgentModels(entry?.models), model);
  };
  const own = listedBy(view.provider);
  const { thinkingOptionId: level } = view.config;
  // An account with room that lists the model lacks the thread's level for it.
  const atLevel = lacking.some(({ providerId }) => listedBy(providerId))
    ? ` at ${own?.thinkingOptions?.find(({ id }) => id === level)?.label ?? level}`
    : "";
  const passedOver = rows
    .filter((row) => row.providerId !== view.provider)
    .map((row) => ({
      account: accountLabel(judged.settings, row.providerId),
      reason: passedOverReason(row, model, nowMs, leftUntil),
    }));
  // The wait line is written once per wait; the log keeps every judgement's reasons.
  options.switchDependencies.logger?.info(
    { agentId: view.id, model, earliestResetAt: decision.earliestResetAt, passedOver },
    "Account order has no destination",
  );
  try {
    await options.endOfOrder?.noteWaiting({
      agentId: view.id,
      provider: view.provider,
      model,
      modelLabel: `${own?.label ?? model}${atLevel}`,
      earliestResetAt: decision.earliestResetAt,
      modelOnlyElsewhere: lacking.length > 0,
      passedOver,
      ...(decision.floorPct !== undefined
        ? {
            floor: {
              account: accountLabel(judged.settings, view.provider),
              pct: decision.floorPct,
            },
          }
        : {}),
      ...(decision.billing
        ? {
            billing: {
              account: accountLabel(judged.settings, view.provider),
              cause: decision.cause ?? "unknown",
            },
          }
        : {}),
    });
  } catch (error) {
    options.switchDependencies.logger.warn(
      { agentId: view.id, errorName: error instanceof Error ? error.name : "unknown" },
      "Could not record a thread held at the end of the account order",
    );
  }
}

/** The first check a row fails as a destination, in the order the mover applies them. */
function passedOverReason(
  row: RowFacts,
  model: string,
  nowMs: number,
  leftUntil: ReadonlyMap<string, number>,
): PassedOverReason {
  if (!row.ready) return "not-ready";
  if (row.exactModel !== model) return "model";
  if (row.route === "unknown") return "billing-unknown";
  if (row.route === "manual") return row.routeCause === "plan" ? "plan" : "extra-usage";
  const capacity = capacityOf(row, nowMs);
  if (capacity.kind === "unmeasured") return "no-fresh-reading";
  if (capacity.kind === "limited") return capacity.atFloor ? "floor" : "out";
  return (leftUntil.get(row.providerId) ?? 0) > nowMs ? "left-earlier" : "out";
}

interface OwnerSendRowsInput {
  options: Pick<AccountOrderTurnOptions, "switchDependencies">;
  references: readonly string[];
  /** The thread being moved, or null when describing the order without one. */
  thread: ThreadView | null;
  /** Without a thread: an account that runs `model` now (see keepsRunningModel). */
  runningOn?: string;
  /** The provider family judged: a thread moves only inside its own. Absent: Claude. */
  providerType?: string;
  model: string;
  settings: MutableDaemonConfig;
  /** The thread's own binding; null without a thread. */
  source: ProviderOverride | null;
  usage: ProviderUsageListResult;
  providers: readonly ProviderSnapshotEntry[];
  nowMs: number;
}

/** A row the mover leaves out before judging it, and why. */
export interface ExcludedRow {
  readonly ref: string;
  readonly providerId: string | null;
  /** missing: names no account here; unsupported: another provider family, or an account its family's rules never move (for Claude, anything but a web sign-in on Anthropic's own address; a gateway); same-sign-in: another provider for the thread's own sign-in. */
  readonly excluded: "missing" | "unsupported" | "same-sign-in";
}

/** The facts the move rule judges, row by row, or why a row is left out. Shared with the status read. */
export async function readOrderRows(
  input: OwnerSendRowsInput,
): Promise<(RowFacts | ExcludedRow)[]> {
  const { options, references, thread, model, settings, source, usage, providers, nowMs } = input;
  const providerType = input.providerType ?? "claude";
  const rules = familyRules(providerType);
  const overrides = settings.providers ?? {};
  const runningOn = thread?.provider ?? input.runningOn;
  const running = providers.find((entry) => entry.provider === runningOn);
  return Promise.all(
    references.map(async (ref): Promise<RowFacts | ExcludedRow> => {
      const providerId = localInstallationProvider(ref, overrides);
      const provider = providers.find((entry) => entry.provider === providerId);
      const excluded = rowExclusion({
        providerId,
        provider,
        providerType,
        settings,
        source,
        thread,
      });
      if (excluded || !providerId || !provider)
        return { ref, providerId, excluded: excluded ?? "missing" };
      const measurement = usage.providers.find((entry) => entry.providerId === providerId);
      const ready =
        provider.enabled &&
        provider.status === "ready" &&
        !measurement?.authRecovery &&
        measurement?.credentialsMissing !== true;
      // Rows that reach here are accounts their family's rules let move; only one whose reading
      // establishes a plan that does not bill per use takes a moved thread.
      const billing = rules.billing(measurement);
      // The owner's strict choice: a reading that does not say extra usage is off establishes
      // nothing, as before the default changed.
      const { route, routeCause, routeAssumed } =
        billing.routeAssumed && settings.usageRollover?.extraUsageMustBeOff === true
          ? { route: "unknown" as const, routeCause: undefined, routeAssumed: undefined }
          : billing;
      const stop =
        thread && providerId === thread.provider
          ? sourceStop(thread, nowMs)
          : await destinationStop(
              options.switchDependencies.agentManager,
              providerId,
              model,
              ready && route === "subscription",
            );
      const level = thread?.config.thinkingOptionId;
      const offered = takesModel(provider, { model, level, source: running, settings });
      const facts: RowFacts = {
        ref,
        providerId,
        providerType,
        ready,
        exactModel: offered ? model : null,
        route,
        routeCause,
        routeAssumed,
        usage: modelUsage(measurement, providerType, model),
        stop,
      };
      return Object.assign(facts, floorFor(options, settings, providerId));
    }),
  );
}

/**
 * A connection's floor as the move rule and placement read it. Only the last connection of its
 * provider family in the owner's order keeps its floor back; on every earlier one the floor is
 * where threads move on, and what is under it is used once no connection has room (the owner's
 * choice of 24 December 2026: "Use Codex 3 up"). Only connections a thread can move to count: a
 * gateway or a signed-out connection after the last usable one never takes its place, which
 * would let automatic work use up what the owner keeps back there.
 */
export function floorFor(
  options: Pick<AccountOrderTurnOptions, "switchDependencies">,
  settings: MutableDaemonConfig,
  providerId: string,
): { floorPct?: number; floorYields?: true } {
  const overrides = settings.providers ?? {};
  const floor = floorOf(overrides[providerId]);
  if (floor.floorPct === undefined) return floor;
  const reading = readSharedAccountOrder(settings);
  if (reading.kind !== "stored") return floor;
  const family = safeProviderType(providerId, settings);
  const rules = familyRules(family);
  const { agentManager } = options.switchDependencies;
  const usable = reading.order.rows
    .map(({ account }) => localInstallationProvider(account, overrides))
    .filter(
      (id): id is string =>
        id !== null &&
        safeProviderType(id, settings) === family &&
        rules.movable(id, settings) !== null &&
        !agentManager.isAccountSignedOut?.(id),
    );
  const later = usable.includes(providerId) && usable.at(-1) !== providerId;
  return later ? { ...floor, floorYields: true } : floor;
}

/**
 * The owner's floor for a connection. The value arrives through the shared settings and is
 * checked again here; anything but a whole percent from 1 to 90 is no floor.
 */
export function floorOf(override: ProviderOverride | undefined): { floorPct?: number } {
  const floor = override?.moveOnAtPct;
  // 0 keeps nothing back, so it is no floor: the connection is used until it runs out.
  const valid = typeof floor === "number" && Number.isInteger(floor) && floor >= 1 && floor <= 90;
  return valid ? { floorPct: floor } : {};
}

/**
 * Whether an account takes this model: it lists it, or the thread keeps it (keepsRunningModel).
 * For a thread's own model `level` is the level it runs at. The switch refuses an account that
 * lists the model without that level, so automatic moves pass over it. The account the thread is
 * on needs no switch, so its level is not asked. A kept dated name answers for its undated entry.
 */
export function takesModel(
  provider: ProviderSnapshotEntry,
  thread: {
    model: string;
    level?: string;
    source: ProviderSnapshotEntry | undefined;
    settings: MutableDaemonConfig;
  },
): boolean {
  const { model, level, source, settings } = thread;
  let listed = findAgentModel(filterSelectableAgentModels(provider.models), model);
  if (!listed) {
    if (!keepsRunningModel({ model, source, target: provider, providers: settings.providers }))
      return false;
    // A dated name runs as the undated entry, and the switch asks that entry for the level. A
    // model in neither list has no entry to ask.
    listed = findAgentModel(provider.models ?? [], withoutReleaseDate(model));
    if (!listed) return true;
  }
  if (!level || provider.provider === source?.provider) return true;
  return listed.thinkingOptions?.some(({ id }) => id === level) ?? false;
}

/** Why the mover leaves a row out before judging it, or null when it judges it. */
function rowExclusion(input: {
  providerId: string | null;
  provider: ProviderSnapshotEntry | undefined;
  providerType: string;
  settings: MutableDaemonConfig;
  source: ProviderOverride | null;
  thread: ThreadView | null;
}): ExcludedRow["excluded"] | null {
  const { providerId, provider, providerType, settings, source, thread } = input;
  if (!providerId || !provider) return "missing";
  // A thread moves only inside its own provider family: another family is another model.
  if (safeProviderType(providerId, settings) !== providerType) return "unsupported";
  // For Claude, a setup-token sign-in, a custom command or another address is never a move
  // destination; in every family, a gateway never is.
  const override = familyRules(providerType).movable(providerId, settings);
  if (!override) return "unsupported";
  const sameBinding = sameSignIn(source, override);
  return sameBinding && providerId !== thread?.provider ? "same-sign-in" : null;
}

/**
 * Whether two bindings are the same Claude sign-in: the same installation account or the same
 * config folder. Two bindings with neither are not the same sign-in.
 */
function sameSignIn(left: ProviderOverride | null, right: ProviderOverride): boolean {
  const account = left?.installationAccountId;
  const dir = left?.env?.CLAUDE_CONFIG_DIR;
  return (
    (account !== undefined && account === right.installationAccountId) ||
    (dir !== undefined && dir === right.env?.CLAUDE_CONFIG_DIR)
  );
}

function modelUsage(
  reading: ProviderUsage | undefined,
  providerType: string,
  model: string,
): RowFacts["usage"] {
  if (reading?.status !== "available" || !reading.fetchedAt) return null;
  return {
    fetchedAt: reading.fetchedAt,
    windows: usageForLaunchModel(reading, providerType, model).windows,
    // A reading kept through a failed check stands in like one kept through throttling.
    ...(isKeptReading(reading) || reading.details?.some(({ id }) => id.endsWith("-rate-limited"))
      ? { throttled: true }
      : {}),
  };
}

/**
 * What the account's own reading establishes about billing, and why a manual route is manual,
 * from that same reading; unknown when it shows no plan.
 */
function billingRoute(
  reading: ProviderUsage | undefined,
): Pick<RowFacts, "route" | "routeCause" | "routeAssumed"> {
  if (reading?.status !== "available" || !reading.planLabel) return { route: "unknown" };
  if (!/^(?:Pro|Max)(?: |$)/.test(reading.planLabel))
    return { route: "manual", routeCause: "plan" };
  const extra = reading.details?.find(({ id }) => id === "extra_usage")?.value;
  // Claude's usage reply often leaves extra usage out. A Pro or Max plan then counts as a
  // subscription; only a reading that says extra usage is on refuses the account.
  if (extra === undefined) return { route: "subscription", routeAssumed: true };
  return extra === "Disabled"
    ? { route: "subscription" }
    : { route: "manual", routeCause: "extra-usage" };
}

function sourceStop(thread: ThreadView, nowMs: number): RowFacts["stop"] {
  const hold = thread.config.usageLimitHold;
  if (!hold || hold.releasedAt) return null;
  const end = hold.resetsAt
    ? Date.parse(hold.resetsAt)
    : Date.parse(hold.stoppedAt) + USAGE_LIMIT_UNKNOWN_RESET_MS;
  return end > nowMs ? { resetsAt: hold.resetsAt ?? null } : null;
}

export async function destinationStop(
  manager: ProfileSwitchDependencies["agentManager"],
  provider: string,
  model: string,
  mayQualify: boolean,
): Promise<RowFacts["stop"]> {
  if (!mayQualify) return null;
  const verdict = await manager.isAccountQuotaAllowed(provider, model);
  if (verdict.allowed || verdict.source === "usage_telemetry") return null;
  return { resetsAt: verdict.resetsAt ?? null };
}
