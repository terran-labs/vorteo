import { workItemKey, type WorkItem } from "./work-item.js";

/**
 * The lock on a work item: take, renew, release and take over, each by compare-and-swap on one
 * ref. Lean Factory's issue claims and the graph engine's claims both use this. What differs
 * between kinds of claim is its format, given as a `ClaimFormat`.
 *
 * Nothing here throws because a claim was lost. The caller gets an outcome and must look at it.
 */

/** A claim lapses this long after it was taken or last renewed. */
export const CLAIM_TTL_MS = 2 * 60 * 60 * 1000;

/** What every kind of claim says about its holder. */
export interface ClaimBase {
  installation: string;
  /** Names one holding of the item. Renewing keeps it, and every new holder brings its own. */
  generation: string;
  nonce: string;
  /** Seconds since 1970. */
  expiresAt: number;
  released: boolean;
}

export interface Claim<R extends ClaimBase = ClaimBase> {
  /** Changes with every write, renewals included. */
  revision: string;
  record: R;
}

export interface EncodedClaim<R extends ClaimBase> {
  record: R;
  body: string;
  /** Throws when the key that signed the claim is no longer trusted. */
  assertCurrent(): Promise<void>;
}

/** The part of a claim that depends on its kind: the bytes, the signature and extra fields. */
export interface ClaimFormat<R extends ClaimBase, F> {
  /** Throws when the body is not a valid claim on this item. */
  decode(item: WorkItem, body: string): Promise<R>;
  encode(item: WorkItem, fields: F): Promise<EncodedClaim<R>>;
  /** How long this claim was made to last. Left out, every claim lasts `CLAIM_TTL_MS`. */
  lastsMs?(record: R): number;
}

/** A change to one branch that lands together with a change to the claim, or not at all. */
export interface WorkUpdate {
  /** The full ref of the branch, such as `refs/heads/main`. */
  ref: string;
  /** Where the branch is now. Null creates it. */
  expectedHead: string | null;
  head: string;
  /** A local repository that has `head`, when the remote does not. */
  sourceGitDirectory?: string;
  /** Refuse a `head` that does not contain `expectedHead`. */
  fastForwardOnly?: boolean;
  /**
   * Call the push landed once the claim is at its new value, even when the branch has moved on
   * since. Both land or neither does. Without this, a branch that moved on reads as a refusal.
   */
  claimProvesPush?: boolean;
  /** The last check before the push. Throw to refuse. */
  authorize(): Promise<void>;
}

export interface ClaimStore {
  read(item: WorkItem): Promise<{ revision: string; body: string } | null>;
  /** False when the claim is no longer at `expected`. A null body deletes it. */
  compareAndSwap(item: WorkItem, expected: string | null, body: string | null): Promise<boolean>;
  /** Moves the claim and a branch in one step. False when either had moved. */
  compareAndSwapWork?(
    item: WorkItem,
    expected: string | null,
    body: string,
    work: WorkUpdate,
  ): Promise<boolean>;
}

export interface Observed<R extends ClaimBase> {
  claim: Claim<R> | null;
  head: string | null;
  /**
   * When this reader first saw the claim and the branch as they are now: by `elapsedMs` when the
   * lock has it, and otherwise by its own clock.
   */
  since: number;
}

export interface OwnClaim<R extends ClaimBase> {
  claim: Claim<R>;
  head: string | null;
}

export type TakeOutcome<R extends ClaimBase> =
  | { kind: "claimed"; record: R }
  /** This holder already has it. */
  | { kind: "held"; claim: Claim<R> }
  | { kind: "foreign"; record: R | null; since: number };

export type RenewOutcome<R extends ClaimBase> =
  | { kind: "renewed"; record: R }
  | { kind: "not-held" }
  | { kind: "changed" };

export type ReleaseOutcome =
  | { kind: "released" }
  /** There was nothing of this holder's to release. */
  | { kind: "nothing" }
  | { kind: "expired" }
  | { kind: "changed" };

export type PushOutcome = "pushed" | "expired" | "changed";

export interface ClaimLockOptions<R extends ClaimBase, F> {
  installation: string;
  store: ClaimStore;
  format: ClaimFormat<R, F>;
  now(): Date;
  /**
   * A clock nobody can set, such as `elapsedMs`. With it, a claim may be taken over once it was
   * seen unchanged for as long as it lasts, whatever its date says. That is safe when each holder
   * stops believing in its claim that long after writing it, by such a clock of its own.
   *
   * Left out, as Lean Factory has it, the wait goes by `now` and the date must have passed too.
   */
  elapsedMs?(): number;
  /** The tip of the branch that belongs to the item. Leave out for an item with no branch. */
  readHead?(item: WorkItem): Promise<string | null>;
  /**
   * The claim and its branch are created in one push. A branch seen with no claim then means the
   * push landed between the two reads, and the claim is read again.
   */
  createdTogether?: boolean;
}

/** Runs on when somebody sets the clock. On Linux it stands still while the computer sleeps. */
export const elapsedMs = (): number => performance.now();

/**
 * Expired, and seen unchanged for a whole expiry period by this reader's own clock. The second
 * half is what protects a live holder from a reader whose clock runs fast.
 */
export function mayTakeOver(
  { expiresAtMs, since, lastsMs }: { expiresAtMs: number; since: number; lastsMs?: number },
  nowMs: number,
): boolean {
  return expiresAtMs <= nowMs && since + (lastsMs ?? CLAIM_TTL_MS) <= nowMs;
}

export type ClaimLock<R extends ClaimBase, F> = ReturnType<typeof createClaimLock<R, F>>;

export function createClaimLock<R extends ClaimBase, F>(options: ClaimLockOptions<R, F>) {
  const { installation, store, format } = options;
  const observations = new Map<string, { revision: string; head: string | null; since: number }>();
  const now = () => options.now().getTime();
  const watchClock = options.elapsedMs ?? now;

  function isActive(record: ClaimBase): boolean {
    return !record.released && record.expiresAt * 1000 > now();
  }

  /** A new claim, or a renewed one, runs out at this time. */
  function nextExpiry(): number {
    return Math.ceil((now() + CLAIM_TTL_MS) / 1000);
  }

  /** This installation's claim. With a generation, only that one holding of it. */
  function isMine(record: ClaimBase, generation?: string): boolean {
    return (
      record.installation === installation &&
      (generation === undefined || record.generation === generation)
    );
  }

  async function read(item: WorkItem): Promise<Claim<R> | null> {
    const stored = await store.read(item);
    if (!stored) return null;
    return { revision: stored.revision, record: await format.decode(item, stored.body) };
  }

  async function observe(item: WorkItem): Promise<Observed<R>> {
    const key = workItemKey(item);
    let claim = await read(item);
    const head = (await options.readHead?.(item)) ?? null;
    if (options.createdTogether && !claim && head) claim = await read(item);
    if (!claim) {
      observations.delete(key);
      return { claim, head, since: watchClock() };
    }
    const previous = observations.get(key);
    if (previous?.revision === claim.revision && previous.head === head) {
      return { claim, head, since: previous.since };
    }
    const since = watchClock();
    observations.set(key, { revision: claim.revision, head, since });
    return { claim, head, since };
  }

  /** Whether another holder may take this claim, which this reader has seen since then. */
  function hasLapsed(record: R, since: number): boolean {
    const lastsMs = format.lastsMs?.(record);
    if (options.elapsedMs) return since + (lastsMs ?? CLAIM_TTL_MS) <= options.elapsedMs();
    return mayTakeOver({ expiresAtMs: record.expiresAt * 1000, since, lastsMs }, now());
  }

  /** The claim, when this installation holds it and it has not run out. */
  async function own(item: WorkItem, generation?: string): Promise<OwnClaim<R> | null> {
    const { claim, head } = await observe(item);
    if (!claim || !isMine(claim.record, generation) || !isActive(claim.record)) return null;
    return { claim, head };
  }

  /** Null when the claim is no longer at the expected revision. */
  async function write(item: WorkItem, expected: string | null, fields: F): Promise<R | null> {
    const { record, body } = await format.encode(item, fields);
    return (await store.compareAndSwap(item, expected, body)) ? record : null;
  }

  /** `write`, landing together with a branch change. `authorize` gets the claim about to land. */
  async function writeWithWork(
    item: WorkItem,
    expected: string | null,
    fields: F,
    work: Omit<WorkUpdate, "authorize"> & { authorize(next: EncodedClaim<R>): Promise<void> },
  ): Promise<R | null> {
    if (!store.compareAndSwapWork)
      throw new Error("This claim store cannot move a branch together with its claim.");
    const next = await format.encode(item, fields);
    const saved = await store.compareAndSwapWork(item, expected, next.body, {
      ...work,
      authorize: () => work.authorize(next),
    });
    return saved ? next.record : null;
  }

  return {
    isActive,
    nextExpiry,
    observe,
    own,
    write,
    writeWithWork,

    /**
     * Takes a claim that is free, released, or lapsed and seen unchanged for a whole period.
     * `write` makes the change, so a kind of claim can create its branch in the same push.
     */
    async take(
      item: WorkItem,
      { claim, since }: Observed<R>,
      save: (expected: string | null) => Promise<R | null>,
      generation?: string,
    ): Promise<TakeOutcome<R>> {
      if (claim && !claim.record.released) {
        const { record } = claim;
        if (isMine(record, generation) && isActive(record)) return { kind: "held", claim };
        if (!hasLapsed(record, since)) return { kind: "foreign", record, since };
      }
      const saved = await save(claim?.revision ?? null);
      if (saved) return { kind: "claimed", record: saved };
      const winner = (await observe(item)).claim;
      return { kind: "foreign", record: winner?.record ?? null, since: watchClock() };
    },

    async renew(
      item: WorkItem,
      fields: (own: OwnClaim<R>, expiresAt: number) => F,
      generation?: string,
    ): Promise<RenewOutcome<R>> {
      const held = await own(item, generation);
      if (!held) return { kind: "not-held" };
      const saved = await write(item, held.claim.revision, fields(held, nextExpiry()));
      return saved ? { kind: "renewed", record: saved } : { kind: "changed" };
    },

    /** `before` saves the holder's work. The claim must still be live when it returns. */
    async release(
      item: WorkItem,
      fields: (own: OwnClaim<R>) => F,
      before?: (own: OwnClaim<R>) => Promise<void>,
      generation?: string,
    ): Promise<ReleaseOutcome> {
      const { claim, head } = await observe(item);
      if (!claim || claim.record.released || !isMine(claim.record, generation))
        return { kind: "nothing" };
      const held = { claim, head };
      await before?.(held);
      if (!isActive(claim.record)) return { kind: "expired" };
      const saved = await write(item, claim.revision, fields(held));
      return { kind: saved ? "released" : "changed" };
    },

    /**
     * Moves a branch in the same push as the claim, so a holder that lost the claim cannot land
     * it. Checking the holder first and pushing after would leave a gap between the two.
     */
    async push(
      item: WorkItem,
      held: OwnClaim<R>,
      fields: F,
      work: WorkUpdate,
    ): Promise<PushOutcome> {
      let expired = false;
      try {
        const saved = await writeWithWork(item, held.claim.revision, fields, {
          ...work,
          async authorize(next) {
            await work.authorize();
            await next.assertCurrent();
            expired = !isActive(held.claim.record);
            if (expired) throw new Error("The claim expired before the push.");
          },
        });
        return saved ? "pushed" : "changed";
      } catch (error) {
        if (expired) return "expired";
        throw error;
      }
    },

    async remove(item: WorkItem, expected: string): Promise<boolean> {
      const deleted = await store.compareAndSwap(item, expected, null);
      if (deleted) observations.delete(workItemKey(item));
      return deleted;
    },
  };
}
