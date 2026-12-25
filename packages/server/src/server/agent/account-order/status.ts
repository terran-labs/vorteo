import { homedir } from "node:os";
import type {
  AccountOrderRowReason,
  AccountOrderRowStatus,
  AccountOrderStatus,
} from "@getpaseo/protocol/account-order";
import type { ProviderSnapshotEntry } from "../agent-sdk-types.js";
import { safeProviderType } from "../../system-project/launch-selection.js";
import { filterSelectableAgentModels } from "../agent-sdk-types.js";
import {
  accountCooldowns,
  liveView,
  ordinaryThread,
  readOrderRows,
  type AccountOrderTurnOptions,
  type ExcludedRow,
  type ThreadView,
} from "./owner-send.js";
import {
  capacityOf,
  eligibleDestination,
  NATURAL_RESET_WAIT_MS,
  type Capacity,
  type RowFacts,
  type ThreadAtBoundary,
} from "./walk.js";

/**
 * What the move rule sees for each row of the stored order now. It reads the same facts as an
 * owner send (`readOrderRows`) and judges them with the walk's own capacity and destination
 * checks, so what clients show is what the mover would do rather than an estimate.
 */
export async function readAccountOrderStatus(
  options: AccountOrderTurnOptions,
  requestedModel?: string,
): Promise<AccountOrderStatus> {
  const { order } = await options.store.read();
  const references = order.rows.map(({ account }) => account);
  const settings = options.getSettings();
  const nowMs = (options.now ?? Date.now)();
  const threads = options.switchDependencies.agentManager
    .listAgents()
    .map(liveView)
    .filter(ordinaryThread);
  const providers = await options.readProviders(threads[0]?.cwd ?? homedir());
  const model = requestedModel ?? chooseModel(threads, providers, settings);
  // Without a model or a reading the mover cannot judge capacity; rows say so rather than vanish.
  const usage = options.readUsage() ?? { fetchedAt: new Date(nowMs).toISOString(), providers: [] };
  const facts = await readOrderRows({
    options,
    references,
    thread: null,
    runningOn: threads.find((thread) => thread.model === model)?.provider,
    model: model ?? "",
    settings,
    source: null,
    usage,
    providers,
    nowMs,
  });

  const { counts, heldOff } = threadCounts(threads, nowMs);

  const rows = facts.map((row) => describeRow(row, model, nowMs, counts, heldOff));
  const now = rows.find((row) => row.reason === "room" || row.reason === "resets-soon") ?? null;
  const next = rows.find((row) => row.eligible && row !== now) ?? null;
  return {
    enabled: order.enabled,
    model,
    rows,
    now: now?.account ?? null,
    next: next?.account ?? null,
  };
}

/** Loaded ordinary threads per account, and threads held off an account until its reset. */
function threadCounts(threads: readonly ThreadView[], nowMs: number) {
  const counts = new Map<string, number>();
  const heldOff = new Map<string, number>();
  for (const thread of threads) {
    counts.set(thread.provider, (counts.get(thread.provider) ?? 0) + 1);
    for (const provider of accountCooldowns(thread, nowMs).keys())
      heldOff.set(provider, (heldOff.get(provider) ?? 0) + 1);
  }
  return { counts, heldOff };
}

function describeRow(
  row: RowFacts | ExcludedRow,
  model: string | null,
  nowMs: number,
  counts: ReadonlyMap<string, number>,
  heldOff: ReadonlyMap<string, number>,
): AccountOrderRowStatus {
  const base = {
    account: row.ref,
    providerId: row.providerId,
    threads: row.providerId ? (counts.get(row.providerId) ?? 0) : 0,
    heldOff: row.providerId ? (heldOff.get(row.providerId) ?? 0) : 0,
    remainingPct: null,
    resetsAt: null,
  };
  if ("excluded" in row) {
    // Without a thread there is no "same sign-in" exclusion, so only these two reach here.
    const reason: AccountOrderRowReason =
      row.excluded === "unsupported" ? "unsupported" : "missing";
    return { ...base, movable: false, eligible: false, reason };
  }
  const judged = judge(row, model, nowMs);
  const cause = judged.reason === "route" && row.routeCause ? { routeCause: row.routeCause } : {};
  const floor = row.floorPct === undefined ? {} : { floorPct: row.floorPct };
  return { ...base, movable: true, ...judged, ...cause, ...floor };
}

function judge(
  row: RowFacts,
  model: string | null,
  nowMs: number,
): Pick<AccountOrderRowStatus, "eligible" | "reason" | "remainingPct" | "resetsAt"> {
  const capacity = capacityOf(row, nowMs);
  const limited = capacity.kind === "limited" ? capacity : null;
  // A thread on no account yet: every row of the same provider is a possible destination.
  const anyThread: ThreadAtBoundary = {
    providerId: "",
    providerType: row.providerType,
    model,
    leftUntil: new Map(),
  };
  const eligible =
    model !== null && eligibleDestination(row, anyThread, model) && capacity.kind === "room";
  return {
    eligible,
    reason: rowReason(row, model, capacity, nowMs),
    remainingPct: limited?.binding?.remainingPct ?? null,
    resetsAt: limited ? resetIso(limited.resetAtMs) : null,
  };
}

/** The first check the row fails, in the order the mover applies them. */
function rowReason(
  row: RowFacts,
  model: string | null,
  capacity: Capacity,
  nowMs: number,
): AccountOrderRowReason {
  if (!row.ready) return "not-ready";
  if (model === null || row.exactModel !== model) return "model";
  // Billing the reading does not establish is unknown, never a confirmed plan or extra usage.
  if (row.route === "unknown") return "unmeasured";
  if (row.route !== "subscription") return "route";
  if (capacity.kind === "unmeasured") return "unmeasured";
  if (capacity.kind === "room") return "room";
  if (capacity.resetAtMs !== null && capacity.resetAtMs - nowMs <= NATURAL_RESET_WAIT_MS)
    return "resets-soon";
  if (capacity.exhausted) return "out";
  return capacity.atFloor ? "floor" : "low";
}

function resetIso(resetAtMs: number | null): string | null {
  return resetAtMs === null ? null : new Date(resetAtMs).toISOString();
}

/**
 * The model to judge rows for: the one most loaded ordinary Claude threads use, else the default
 * model of the first Claude account on this host. Rows are judged for one model at a time.
 */
function chooseModel(
  threads: readonly { provider: string; model: string | null | undefined }[],
  providers: readonly ProviderSnapshotEntry[],
  settings: Parameters<typeof safeProviderType>[1],
): string | null {
  const uses = new Map<string, number>();
  for (const thread of threads) {
    if (!thread.model || safeProviderType(thread.provider, settings) !== "claude") continue;
    uses.set(thread.model, (uses.get(thread.model) ?? 0) + 1);
  }
  const busiest = [...uses].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (busiest) return busiest[0];
  for (const entry of providers) {
    if (safeProviderType(entry.provider, settings) !== "claude") continue;
    const models = filterSelectableAgentModels(entry.models);
    const fallback = models.find((candidate) => candidate.isDefault) ?? models[0];
    if (fallback) return fallback.id;
  }
  return null;
}
