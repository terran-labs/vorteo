import { CLAIM_TTL_MS } from "./claim-lock.js";
import { whyLeanMayNotTurnOn, whyRunMayNotClaim } from "./lean-guard.js";
import type { ClaimedPush, HoldVerdict, TakeVerdict, WorkClaims } from "./work-claims.js";
import { workItemKey, type WorkItem } from "./work-item.js";

/**
 * Serializes work-item claim decisions and Lean Factory activation on one Host.
 *
 * Keeps one `WorkClaims` instance per `(kind, repository)` for the life of the daemon so
 * unchanged-claim timers survive across calls, enforces `whyRunMayNotClaim` on take/renew/check/push
 * (never on release), and checks `whyLeanMayNotTurnOn` atomically against both in-memory holdings
 * and unended run records before Lean turns on.
 */

export type GuardLeanTurnOnResult<T> =
  | { kind: "allowed"; value: T }
  | { kind: "refused"; reason: string };

export interface HostWorkClaimsOptions {
  /**
   * Builds the underlying claim store for a work item, called at most once per `(kind, repository)`
   * so observation timers stay intact. Return null when this Host cannot claim items like it.
   */
  claimsFor(item: WorkItem): WorkClaims | null;
  /**
   * Whether Lean Factory is on for this repository on this Host (active, paused, rehearsing,
   * dry-run, or still releasing claims).
   */
  isLeanOn(repository: string): Promise<boolean> | boolean;
  now(): Date;
  /**
   * Reads issue work items from unended (or recently ended, not-yet-released) runs on disk,
   * keeping Lean off those issues across a daemon restart even before `recover()` finishes.
   */
  recordedIssueItems?: () => Promise<readonly WorkItem[]>;
  /**
   * True once the owning daemon service is shutting down. Shutdown gives nothing back, so late
   * refusal cleanup must not release a remote claim a replacement daemon may already own.
   */
  isClosing?: () => boolean;
}

export interface HostWorkClaims {
  claimsFor(item: WorkItem): WorkClaims | null;
  /**
   * Runs `turnOn` inside the Host guard turn only if no graph run on this Host holds (or is
   * taking) an issue claim for `repository`.
   */
  guardLeanTurnOn<T>(
    repository: string,
    turnOn: () => Promise<T>,
  ): Promise<GuardLeanTurnOnResult<T>>;
  /** Deduplicated list of work items currently held (or provisionally taking) by runs here. */
  heldWorkItems(): Promise<WorkItem[]>;
}

interface HeldEntry {
  item: WorkItem;
  generation: string;
  expiresAtMs: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cacheKeyOf(item: WorkItem): string {
  return `${item.kind}:${item.repository.toLowerCase()}`;
}

function holdKeyOf(item: WorkItem, generation: string): string {
  return `${workItemKey(item)}:${generation}`;
}

export function createHostWorkClaims(options: HostWorkClaimsOptions): HostWorkClaims {
  const cached = new Map<string, WorkClaims>();
  const held = new Map<string, HeldEntry>();
  /** Unresolved remote takes/renewals, immune to TTL expiry until they settle. */
  const inFlight = new Map<symbol, WorkItem>();
  let turn: Promise<void> = Promise.resolve();

  function inGuardTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = turn.then(work);
    turn = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function pruneExpired(): void {
    const nowMs = options.now().getTime();
    for (const [key, entry] of held) {
      if (entry.expiresAtMs <= nowMs) held.delete(key);
    }
  }

  async function checkIssueAllowed(item: WorkItem): Promise<string | null> {
    if (item.kind !== "issue") return null;
    let leanOn: boolean;
    try {
      leanOn = await options.isLeanOn(item.repository);
    } catch (error) {
      return `Could not verify whether Lean Factory is on for ${item.repository}: ${messageOf(error)}`;
    }
    return whyRunMayNotClaim(item, leanOn);
  }

  async function allHeldItems(): Promise<WorkItem[]> {
    pruneExpired();
    const byKey = new Map<string, WorkItem>();
    for (const item of inFlight.values()) byKey.set(workItemKey(item), item);
    for (const entry of held.values()) byKey.set(workItemKey(entry.item), entry.item);
    if (options.recordedIssueItems) {
      for (const item of await options.recordedIssueItems()) {
        byKey.set(workItemKey(item), item);
      }
    }
    return [...byKey.values()];
  }

  function wrap(base: WorkClaims): WorkClaims {
    const closing = (): boolean => Boolean(options.isClosing?.());
    return {
      async take(item: WorkItem, generation: string): Promise<TakeVerdict> {
        const key = holdKeyOf(item, generation);
        const token = Symbol("take");
        const refusal = await inGuardTurn(async () => {
          if (closing()) return "Vorteo is shutting down.";
          const whyNot = await checkIssueAllowed(item);
          if (whyNot !== null) return whyNot;
          if (closing()) return "Vorteo is shutting down.";
          // Tracked independently of TTL expiry until base.take settles.
          inFlight.set(token, item);
          return null;
        });
        if (refusal !== null) return { kind: "refused", reason: refusal };
        if (closing()) {
          await inGuardTurn(async () => {
            inFlight.delete(token);
          });
          return { kind: "refused", reason: "Vorteo is shutting down." };
        }

        let verdict: TakeVerdict;
        try {
          verdict = await base.take(item, generation);
        } catch (error) {
          // Ambiguous throw: remote write may have landed, so keep a TTL-bounded hold until release or expiry.
          await inGuardTurn(async () => {
            inFlight.delete(token);
            held.set(key, {
              item,
              generation,
              expiresAtMs: options.now().getTime() + CLAIM_TTL_MS,
            });
          });
          throw error;
        }

        const lateRefusal = await inGuardTurn(async () => {
          if (verdict.kind !== "taken") {
            inFlight.delete(token);
            held.delete(key);
            return null;
          }
          if (closing()) {
            inFlight.delete(token);
            return "Vorteo is shutting down.";
          }
          const whyNot = await checkIssueAllowed(item);
          held.set(key, { item, generation, expiresAtMs: verdict.expiresAtMs });
          inFlight.delete(token);
          return whyNot;
        });
        if (lateRefusal !== null) {
          // Only release during normal operation; during shutdown a replacement service may own this claim.
          if (!closing()) {
            await base.release(item, generation).then(
              () =>
                inGuardTurn(async () => {
                  held.delete(key);
                }),
              () => undefined,
            );
          }
          return { kind: "refused", reason: lateRefusal };
        }
        return verdict;
      },

      async renew(item: WorkItem, generation: string): Promise<HoldVerdict> {
        const key = holdKeyOf(item, generation);
        const token = Symbol("renew");
        const disallowed = await inGuardTurn(async () => {
          if (item.kind === "issue") {
            const leanOn = await options.isLeanOn(item.repository);
            if (whyRunMayNotClaim(item, leanOn) !== null) return true;
          }
          inFlight.set(token, item);
          return false;
        });
        if (disallowed) return { kind: "lost" };

        let verdict: HoldVerdict;
        try {
          verdict = await base.renew(item, generation);
        } catch (error) {
          await inGuardTurn(async () => {
            inFlight.delete(token);
            const existing = held.get(key);
            held.set(key, {
              item,
              generation,
              expiresAtMs: Math.max(
                existing?.expiresAtMs ?? 0,
                options.now().getTime() + CLAIM_TTL_MS,
              ),
            });
          });
          throw error;
        }

        const lostToLean = await inGuardTurn(async () => {
          if (verdict.kind !== "held") {
            inFlight.delete(token);
            held.delete(key);
            return false;
          }
          held.set(key, { item, generation, expiresAtMs: verdict.expiresAtMs });
          inFlight.delete(token);
          if (item.kind !== "issue") return false;
          const leanOn = await options.isLeanOn(item.repository);
          return whyRunMayNotClaim(item, leanOn) !== null;
        });
        return lostToLean ? { kind: "lost" } : verdict;
      },

      async check(item: WorkItem, generation: string): Promise<HoldVerdict> {
        const key = holdKeyOf(item, generation);
        if (item.kind === "issue") {
          const disallowed = await inGuardTurn(async () => {
            const leanOn = await options.isLeanOn(item.repository);
            return whyRunMayNotClaim(item, leanOn) !== null;
          });
          if (disallowed) return { kind: "lost" };
        }
        const verdict = await base.check(item, generation);
        if (verdict.kind === "lost") {
          await inGuardTurn(async () => {
            held.delete(key);
          });
        }
        return verdict;
      },

      async push(
        item: WorkItem,
        generation: string,
        work: ClaimedPush,
      ): Promise<"pushed" | "lost"> {
        const key = holdKeyOf(item, generation);
        if (item.kind === "issue") {
          const disallowed = await inGuardTurn(async () => {
            const leanOn = await options.isLeanOn(item.repository);
            return whyRunMayNotClaim(item, leanOn) !== null;
          });
          if (disallowed) return "lost";
        }
        const outcome = await base.push(item, generation, work);
        if (outcome === "lost") {
          await inGuardTurn(async () => {
            held.delete(key);
          });
        }
        return outcome;
      },

      async release(item: WorkItem, generation: string): Promise<void> {
        const key = holdKeyOf(item, generation);
        // Never blocked by Lean: a run must always be able to give back its claim.
        await base.release(item, generation);
        await inGuardTurn(async () => {
          held.delete(key);
        });
      },
    };
  }

  return {
    claimsFor(item) {
      const key = cacheKeyOf(item);
      const existing = cached.get(key);
      if (existing) return existing;
      const created = options.claimsFor(item);
      if (!created) return null;
      const wrapped = wrap(created);
      cached.set(key, wrapped);
      return wrapped;
    },

    guardLeanTurnOn(repository, turnOn) {
      return inGuardTurn(async () => {
        let items: WorkItem[];
        try {
          items = await allHeldItems();
        } catch (error) {
          return {
            kind: "refused" as const,
            reason: `Could not verify whether graph runs hold issues of ${repository}: ${messageOf(error)}`,
          };
        }
        const refusal = whyLeanMayNotTurnOn(repository, items);
        if (refusal !== null) return { kind: "refused" as const, reason: refusal };
        return { kind: "allowed" as const, value: await turnOn() };
      });
    },

    heldWorkItems() {
      return inGuardTurn(() => allHeldItems());
    },
  };
}
