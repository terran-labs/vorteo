import { createHash } from "node:crypto";

import { CLAIM_TTL_MS, elapsedMs } from "./claim-lock.js";
import type { ClaimedPush, TakeVerdict, WorkClaims } from "./work-claims.js";
import { workItemKey, type WorkItem } from "./work-item.js";

/**
 * The claims held by the runs of this daemon. It takes a claim for a run, renews it on a timer,
 * and says so once when the claim is lost. A run that loses its claim must close its steps and
 * end. It never carries on.
 *
 * A hold begins with a claim this process wrote, and ends `CLAIM_TTL_MS` after that write began, by
 * a clock nobody can set. Another Host takes a job over only after seeing its claim unchanged for
 * that long, by such a clock too. So no two Hosts believe they hold one job, whatever the time is set
 * to. A claim on an issue is still taken over by its date, as Lean Factory has it.
 */

/** One claim held by a run, or by one step of it. */
export interface RunClaim {
  runId: string;
  item: WorkItem;
  /**
   * The ticket of the step that holds it, when the claim lasts one step only. A job taken again
   * in a later try is then a new holding, so nothing left over from the first can use it.
   */
  step?: string;
}

export interface RunLocks {
  /**
   * Call before a run or a step starts. Called again for the same claim, it returns the claim
   * already taken. Call `resume` for a run that was at work before a restart.
   */
  take(claim: RunClaim): Promise<TakeVerdict>;
  /**
   * After a daemon start. True when the claim is still held. It is renewed at once, since nobody
   * here knows how long ago it was written, and from then on. False when it is lost, even if nobody
   * else has it. Throws when it could not be renewed: neither carry on nor end the run, and ask
   * again.
   */
  resume(claim: RunClaim): Promise<boolean>;
  /**
   * Pushes a branch together with the claim, so a run that lost the claim cannot land it. When
   * it throws, the push may have landed, and `onLost` says separately if the claim is gone.
   */
  push(claim: RunClaim, work: ClaimedPush): Promise<"pushed" | "lost">;
  /**
   * For an effect that cannot share a Git push, such as a comment or a merge through the API.
   * Reads the claim, renews it when little time is left, then acts. This is weaker than `push`:
   * the claim can change between the two, or run out during a slow effect. So the effect must be
   * safe to repeat, and must do no harm when another holder makes it too.
   */
  actWhileHeld<T>(
    claim: RunClaim,
    effect: () => Promise<T>,
  ): Promise<{ kind: "done"; value: T } | { kind: "lost" }>;
  /** Call when the run or the step ended. Safe to call again, and after a restart. */
  release(claim: RunClaim): Promise<void>;
  /** Before a shutdown. Stops renewing and releases nothing, so `resume` finds the claims. */
  close(): Promise<void>;
}

export interface RunLocksOptions {
  /** The claims for an item, or null when this Host cannot claim items like it. */
  claimsFor(item: WorkItem): WorkClaims | null;
  now(): Date;
  /** A clock nobody can set. Left out, the real one. */
  elapsedMs?(): number;
  /**
   * Called once for each claim found lost while it was held here, at the latest when it runs out,
   * even if a renewal or a push is still waiting for an answer.
   */
  onLost(claim: RunClaim): void;
  /** A renewal did not get through. It is tried again until the claim runs out. */
  onProblem(claim: RunClaim, error: unknown): void;
}

/** Halfway, so an hour of failed renewals passes before a claim runs out. */
const RENEW_BEFORE_END_MS = CLAIM_TTL_MS / 2;
/** Each try may cost one of the Host's writes to GitHub, which are limited. */
const RETRY_AFTER_MS = 5 * 60 * 1000;
/** An effect outside Git starts only with this much time left on the claim. */
const ACT_BEFORE_END_MS = 10 * 60 * 1000;
/**
 * How often to look whether a hold has ended. A timer does not run on while the computer sleeps,
 * and cannot wait longer than 24.8 days: beyond that it fires at once.
 */
const LOOK_AT_END_EVERY_MS = 60 * 1000;

interface Hold {
  claim: RunClaim;
  /** When the call that last wrote the claim began, by the clock nobody can set. */
  writtenAtMs: number;
  /** The claim's own date. Only this ends a hold after a sleep that the other clock left out. */
  expiresAtMs: number;
  renewal: NodeJS.Timeout | null;
  /** Runs apart from the claim's turns, so a call that never answers cannot hide the end. */
  end: NodeJS.Timeout | null;
}

function keyOf({ runId, item, step }: RunClaim): string {
  return JSON.stringify([runId, step ?? null, workItemKey(item)]);
}

/**
 * The same claim always gets the same generation. After a crash between taking the claim and
 * writing that down, the run still knows its own claim, and no other run takes it for theirs.
 */
function generationOf(claim: RunClaim): string {
  const hex = createHash("sha256").update(keyOf(claim)).digest("hex");
  // The fixed digits mark a UUID made from other data (version 8).
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createRunLocks(options: RunLocksOptions): RunLocks {
  const holds = new Map<string, Hold>();
  const turns = new Map<string, Promise<void>>();
  let closed = false;
  const now = () => options.now().getTime();
  const elapsed = options.elapsedMs ?? elapsedMs;

  /** One change to a claim at a time, so a renewal never moves it under a push. */
  function inTurn<T>(claim: RunClaim, action: () => Promise<T>): Promise<T> {
    const key = keyOf(claim);
    const result = (turns.get(key) ?? Promise.resolve()).then(action);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    turns.set(key, settled);
    void settled.then(() => {
      if (turns.get(key) === settled) turns.delete(key);
      return undefined;
    });
    return result;
  }

  function claimsOf(claim: RunClaim): WorkClaims {
    const claims = options.claimsFor(claim.item);
    if (!claims) throw new Error("This Host cannot claim this work item.");
    return claims;
  }

  /** A listener that throws must not change what happens to the claim. */
  function tell(listener: () => void): void {
    try {
      listener();
    } catch {
      // There is nobody else to tell.
    }
  }

  function stopTimers(hold: Hold): void {
    if (hold.renewal) clearTimeout(hold.renewal);
    if (hold.end) clearTimeout(hold.end);
    hold.renewal = null;
    hold.end = null;
  }

  function drop(claim: RunClaim): boolean {
    const hold = holds.get(keyOf(claim));
    if (hold) stopTimers(hold);
    return holds.delete(keyOf(claim));
  }

  function lose(claim: RunClaim): void {
    if (drop(claim)) tell(() => options.onLost(claim));
  }

  /** How much longer to believe in this hold. Never more than `CLAIM_TTL_MS`. */
  function timeLeft(hold: Hold): number {
    return Math.min(hold.writtenAtMs + CLAIM_TTL_MS - elapsed(), hold.expiresAtMs - now());
  }

  function timerIn(delayMs: number, action: () => void): NodeJS.Timeout {
    const timer = setTimeout(action, Math.max(0, delayMs));
    timer.unref();
    return timer;
  }

  function renewIn(hold: Hold, delayMs: number): void {
    if (hold.renewal) clearTimeout(hold.renewal);
    const start = () => void inTurn(hold.claim, () => renew(hold));
    hold.renewal = closed ? null : timerIn(delayMs, start);
  }

  function watchEnd(hold: Hold): void {
    if (hold.end) clearTimeout(hold.end);
    hold.end = closed
      ? null
      : timerIn(Math.min(timeLeft(hold), LOOK_AT_END_EVERY_MS), () => {
          if (timeLeft(hold) > 0) watchEnd(hold);
          else lose(hold.claim);
        });
  }

  function keep(claim: RunClaim, writtenAtMs: number, expiresAtMs: number): void {
    const before = holds.get(keyOf(claim)) ?? { renewal: null, end: null };
    const hold: Hold = Object.assign(before, { claim, writtenAtMs, expiresAtMs });
    holds.set(keyOf(claim), hold);
    renewIn(hold, timeLeft(hold) - RENEW_BEFORE_END_MS);
    watchEnd(hold);
  }

  /** Call in turn. Never throws. */
  async function renew(hold: Hold): Promise<void> {
    const { claim } = hold;
    // Once the run was told the claim is lost, or gave it back, a late answer changes nothing.
    const over = () => holds.get(keyOf(claim)) !== hold;
    if (closed || over()) return;
    const startedAtMs = elapsed();
    try {
      const verdict = await claimsOf(claim).renew(claim.item, generationOf(claim));
      if (over()) return;
      if (verdict.kind === "lost") lose(claim);
      else keep(claim, startedAtMs, verdict.expiresAtMs);
    } catch (error) {
      if (!over()) renewIn(hold, RETRY_AFTER_MS);
      tell(() => options.onProblem(claim, error));
    }
  }

  /** Call in turn. Reads the claim, or renews it when too little time is left to act. */
  async function readyToAct(claim: RunClaim): Promise<boolean> {
    const claims = claimsOf(claim);
    const generation = generationOf(claim);
    const hold = holds.get(keyOf(claim));
    if (hold && timeLeft(hold) >= ACT_BEFORE_END_MS)
      return (await claims.check(claim.item, generation)).kind === "held";
    const startedAtMs = elapsed();
    const renewed = await claims.renew(claim.item, generation);
    if (renewed.kind === "lost") return false;
    if (holds.has(keyOf(claim))) keep(claim, startedAtMs, renewed.expiresAtMs);
    return true;
  }

  /** Call in turn. A push that failed says nothing about the claim, so that is asked by itself. */
  async function loseIfGone(claim: RunClaim): Promise<void> {
    try {
      const verdict = await claimsOf(claim).check(claim.item, generationOf(claim));
      if (verdict.kind === "lost") lose(claim);
    } catch {
      // Not known. The next renewal finds out, or the claim runs out.
    }
  }

  return {
    take(claim) {
      return inTurn(claim, async () => {
        if (closed) return { kind: "refused", reason: "Vorteo is shutting down." };
        const claims = options.claimsFor(claim.item);
        if (!claims) return { kind: "refused", reason: "This Host cannot claim this work item." };
        const startedAtMs = elapsed();
        const verdict = await claims.take(claim.item, generationOf(claim));
        if (verdict.kind === "taken") keep(claim, startedAtMs, verdict.expiresAtMs);
        return verdict;
      });
    },
    resume(claim) {
      return inTurn(claim, async () => {
        const startedAtMs = elapsed();
        const verdict = await claimsOf(claim).renew(claim.item, generationOf(claim));
        if (verdict.kind === "lost") {
          // This answer tells the caller, so `onLost` must not tell it again later.
          drop(claim);
          return false;
        }
        keep(claim, startedAtMs, verdict.expiresAtMs);
        return true;
      });
    },
    push(claim, work) {
      return inTurn(claim, async () => {
        try {
          const outcome = await claimsOf(claim).push(claim.item, generationOf(claim), work);
          if (outcome === "lost") lose(claim);
          return outcome;
        } catch (error) {
          await loseIfGone(claim);
          throw error;
        }
      });
    },
    async actWhileHeld(claim, effect) {
      // Only the check waits its turn. A slow effect must not hold up a renewal.
      if (!(await inTurn(claim, () => readyToAct(claim)))) {
        lose(claim);
        return { kind: "lost" };
      }
      return { kind: "done", value: await effect() };
    },
    release(claim) {
      drop(claim);
      return inTurn(claim, async () => {
        // A take or a resume that was under way may have kept it again.
        drop(claim);
        await claimsOf(claim).release(claim.item, generationOf(claim));
      });
    },
    async close() {
      closed = true;
      for (const hold of holds.values()) stopTimers(hold);
      await Promise.all(turns.values());
    },
  };
}
