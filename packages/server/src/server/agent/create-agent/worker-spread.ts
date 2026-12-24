import type { AccountOrder } from "@getpaseo/protocol/account-order";
import type { ReadProfileRouteFacts } from "./profile-route-launch.js";

/**
 * Spreads the workers a thread starts across accounts by headroom (owner decision, 23 December
 * 2026). It only changes the ORDER the router walks: the router still decides, with every rule
 * it has, whether an account may run the model now. So an account that is out, nearly out,
 * signed out, turned off or excluded is skipped exactly as before.
 *
 * The rule, for a launch that names no account:
 * 1. Accounts with a fresh usage reading and room for the model come first, highest score first.
 *    Score = headroom percent for that model / (workers placed there since that reading + 1).
 *    The first worker goes to the most headroom; a burst then divides in proportion to headroom
 *    instead of piling onto one account while the cached reading stays the same.
 * 2. Accounts with no usable reading come next, fewest placed workers first.
 * 3. Accounts the picker rules out come last. An account switched off for automatic placement
 *    or outside the quota pool is among them, so it is used only when nothing else can run.
 * Ties keep the owner's account order.
 */

/** What the headroom picker knows about one account for the model being launched. */
export interface WorkerSpreadCandidate {
  provider: string;
  eligibility: "eligible" | "known-low" | "unreadable" | "ineligible";
  /** The least room left in any window that limits this model, or null when unread. */
  remainingPct: number | null;
  readingAgeMs: number | null;
  exclusionReason: string | null;
}

/** Two readings this close in time are the same cached reading. */
const SAME_READING_MS = 5_000;
/** Placements against an account with no reading are forgotten after this long. */
const UNREAD_PLACEMENT_MS = 10 * 60 * 1000;

interface Placement {
  readingAt: number | null;
  firstAt: number;
  count: number;
}

/** Workers this Host placed on each account since that account's last fresh usage reading. */
export class WorkerSpreadLedger {
  private readonly placements = new Map<string, Placement>();

  placed(provider: string, readingAt: number | null, nowMs: number): number {
    const entry = this.placements.get(provider);
    return entry && sameReading(entry, readingAt, nowMs) ? entry.count : 0;
  }

  record(provider: string, readingAt: number | null, nowMs: number): void {
    const entry = this.placements.get(provider);
    if (entry && sameReading(entry, readingAt, nowMs)) entry.count += 1;
    else this.placements.set(provider, { readingAt, firstAt: nowMs, count: 1 });
  }

  /** Gives back one placement taken against the same reading; a newer reading already forgot it. */
  release(provider: string, readingAt: number | null, nowMs: number): void {
    const entry = this.placements.get(provider);
    if (entry && entry.count > 0 && sameReading(entry, readingAt, nowMs)) entry.count -= 1;
  }
}

function sameReading(entry: Placement, readingAt: number | null, nowMs: number): boolean {
  if (entry.readingAt === null || readingAt === null)
    return (
      entry.readingAt === readingAt &&
      nowMs - entry.firstAt >= 0 &&
      nowMs - entry.firstAt < UNREAD_PLACEMENT_MS
    );
  return Math.abs(entry.readingAt - readingAt) < SAME_READING_MS;
}

/** The daemon's ledger. Tests pass their own. */
export const workerSpreadLedger = new WorkerSpreadLedger();

/**
 * One launch with no router walk: the usable account with the most room per worker already
 * placed there, counted at once so launches that start together divide. Null when no account
 * has a reading with room, which leaves the choice to the picker.
 */
export function placeByHeadroom(
  candidates: readonly WorkerSpreadCandidate[],
  ledger: WorkerSpreadLedger,
  nowMs: number,
): { provider: string; release(): void } | null {
  const usable = candidates.filter(
    (candidate) => candidate.exclusionReason === null && candidate.eligibility === "eligible",
  );
  const [first] = spreadByHeadroom(
    usable,
    (candidate) => candidate.provider,
    usable,
    ledger,
    nowMs,
  );
  if (!first) return null;
  const readingAt = readingTimeOf(first, nowMs);
  ledger.record(first.provider, readingAt, nowMs);
  let held = true;
  return {
    provider: first.provider,
    release: () => {
      if (held) ledger.release(first.provider, readingAt, nowMs);
      held = false;
    },
  };
}

function readingTimeOf(candidate: WorkerSpreadCandidate, nowMs: number): number | null {
  return candidate.readingAgeMs === null ? null : nowMs - candidate.readingAgeMs;
}

/** Sort key: tier first (lower is earlier), then score (higher is earlier). */
function rank(
  candidate: WorkerSpreadCandidate | undefined,
  ledger: WorkerSpreadLedger,
  nowMs: number,
): { tier: number; score: number } {
  // An account the picker did not assess (another provider type) keeps the owner's order.
  if (!candidate) return { tier: 1, score: 0 };
  const placed = ledger.placed(candidate.provider, readingTimeOf(candidate, nowMs), nowMs);
  if (candidate.exclusionReason !== null) return { tier: 2, score: 0 };
  if (candidate.eligibility === "eligible" && candidate.remainingPct !== null)
    return { tier: 0, score: candidate.remainingPct / (placed + 1) };
  return { tier: 1, score: -placed };
}

/** The accounts in the order a worker launch should try them; `items` arrive in owner order. */
export function spreadByHeadroom<T>(
  items: readonly T[],
  providerOf: (item: T) => string | undefined,
  candidates: readonly WorkerSpreadCandidate[],
  ledger: WorkerSpreadLedger,
  nowMs: number,
): T[] {
  const byProvider = new Map(candidates.map((candidate) => [candidate.provider, candidate]));
  return items
    .map((item, index) => {
      const provider = providerOf(item);
      return {
        item,
        index,
        ...rank(provider ? byProvider.get(provider) : undefined, ledger, nowMs),
      };
    })
    .sort((a, b) => a.tier - b.tier || b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}

type RouteFacts = Awaited<ReturnType<ReadProfileRouteFacts>>;

export interface WorkerSpread {
  readFacts: ReadProfileRouteFacts;
  /** The account the router chose. Moves the reservation when it is not the one ranked first. */
  record(provider: string): void;
  /** The launch failed before a thread was registered: its reservation is given back. */
  release(): void;
}

const heldByLaunch = new WeakMap<object, Pick<WorkerSpread, "release">>();

/** Ties a launch's spread to its request, so a failure anywhere in the create can release it. */
export function holdWorkerSpread(
  launch: object,
  spread: Pick<WorkerSpread, "release"> | null,
): void {
  if (spread) heldByLaunch.set(launch, spread);
}

export function releaseWorkerSpread(launch: object): void {
  heldByLaunch.get(launch)?.release();
}

/**
 * Wraps the router's facts reader for one worker launch. `readCandidates` is the linked-worker
 * headroom picker's view for the launch's first model; when it cannot answer, the owner's order
 * stands. A launch whose account the owner picked is left alone.
 */
export function spreadWorkerLaunch(input: {
  readFacts: ReadProfileRouteFacts;
  readCandidates: (
    choice: { model: string; provider?: string } | undefined,
  ) => Promise<readonly WorkerSpreadCandidate[] | undefined>;
  ledger?: WorkerSpreadLedger;
  now?: () => number;
}): WorkerSpread {
  const ledger = input.ledger ?? workerSpreadLedger;
  const now = input.now ?? Date.now;
  // The reading time of each account as first seen, so a reservation is taken, moved and given
  // back against one value; recomputing it later would look like a new reading.
  const readingTimes = new Map<string, number | null>();
  let held: { provider: string; readingAt: number | null } | null = null;
  const drop = () => {
    if (held) ledger.release(held.provider, held.readingAt, now());
    held = null;
  };
  const take = (provider: string) => {
    held = { provider, readingAt: readingTimes.get(provider) ?? null };
    ledger.record(provider, held.readingAt, now());
  };
  return {
    readFacts: async (request) => {
      const facts = await input.readFacts(request);
      if (request.explicitAccount) return facts;
      const candidates = await input.readCandidates(request.choices[0]).catch(() => undefined);
      if (!candidates?.length) return facts;
      // From here to the return nothing awaits: launches that start together each see the
      // reservations of those that ranked before them.
      const nowMs = now();
      for (const candidate of candidates)
        readingTimes.set(candidate.provider, readingTimeOf(candidate, nowMs));
      const spread = reorder(facts, candidates, ledger, nowMs);
      drop();
      const first = firstUsable(spread, candidates);
      if (first) take(first);
      return spread;
    },
    record: (provider) => {
      // Nothing was spread (an owner pick, or no picker answer): there is nothing to count.
      if (readingTimes.size === 0 || held?.provider === provider) return;
      drop();
      take(provider);
    },
    release: drop,
  };
}

/** The account the reordered walk reaches first that the picker has not ruled out. */
function firstUsable(
  facts: RouteFacts,
  candidates: readonly WorkerSpreadCandidate[],
): string | undefined {
  const usable = new Set(
    candidates.filter((candidate) => candidate.exclusionReason === null).map((c) => c.provider),
  );
  const providerByRef = new Map(facts.accounts.map((account) => [account.ref, account.providerId]));
  const walk = facts.order
    ? facts.order.rows.map((row) => providerByRef.get(row.account) ?? row.account)
    : facts.accounts.map((account) => account.providerId);
  return walk.find((provider) => usable.has(provider));
}

function reorder(
  facts: RouteFacts,
  candidates: readonly WorkerSpreadCandidate[],
  ledger: WorkerSpreadLedger,
  nowMs: number,
): RouteFacts {
  const providerByRef = new Map(facts.accounts.map((account) => [account.ref, account.providerId]));
  if (!facts.order) {
    const accounts = spreadByHeadroom(
      facts.accounts,
      (account) => account.providerId,
      candidates,
      ledger,
      nowMs,
    );
    return { ...facts, accounts };
  }
  const order: AccountOrder = {
    ...facts.order,
    rows: spreadByHeadroom(
      facts.order.rows,
      (row) => providerByRef.get(row.account) ?? row.account,
      candidates,
      ledger,
      nowMs,
    ),
  };
  return { ...facts, order };
}
