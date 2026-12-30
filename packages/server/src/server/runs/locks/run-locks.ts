import { createHash } from "node:crypto";

import { CLAIM_TTL_MS } from "./claim-lock.js";
import { elapsedMs } from "./elapsed-clock.js";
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
   * Whether a step may begin on this claim now. No when it is not held here or has run out, and no
   * after a gap in which this process stood still, until the claim was renewed. `onSureAgain` then
   * says that the answer has changed.
   */
  isSure(claim: RunClaim): boolean;
  /**
   * Pushes a branch together with the claim, so a run that lost the claim cannot land it. When
   * it throws, the push may have landed, and `onLost` says separately if the claim is gone.
   */
  push(claim: RunClaim, work: ClaimedPush): Promise<"pushed" | "lost">;
  /**
   * For an effect that cannot share a Git push, such as a comment or a merge through the API.
   * Reads the claim, renews it when little time is left, then acts. Never for a claim that is not
   * held here, such as one already reported lost. This is weaker than `push`:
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
  /** The claim was renewed after `isSure` said no because of a gap. */
  onSureAgain?(claim: RunClaim): void;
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
 * How often to look whether a hold has ended. A timer may not run on while the computer sleeps, and
 * cannot wait longer than 24.8 days: beyond that it fires at once.
 */
const LOOK_EVERY_MS = 60 * 1000;
/**
 * This process stood still when two looks were further apart than this by either clock, or when the
 * two clocks moved apart by more than this.
 */
const GAP_MS = 2 * LOOK_EVERY_MS;
/** The waits before each renewal after a gap, since no step begins until one gets through. */
const AFTER_GAP_MS = [0, 15_000, 30_000, 60_000, 120_000];

/** The call that wrote a claim: when it began, and how many gaps there had been by then. */
interface Write {
  startedAtMs: number;
  gaps: number;
}

interface Hold {
  claim: RunClaim;
  /** When the call that last wrote the claim began, by the clock nobody can set. */
  writtenAtMs: number;
  /** The claim's own date. A paused virtual machine may show the time it lost only here. */
  expiresAtMs: number;
  /** How many gaps there had been when the call that last wrote the claim began. */
  gaps: number;
  /** Renewals begun since a later gap. Null while there was none. */
  triesAfterGap: number | null;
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
  let gaps = 0;
  let lookedAt = { elapsedMs: elapsed(), nowMs: now() };
  /** How far the two clocks were apart after the last gap. */
  let apartMs = lookedAt.nowMs - lookedAt.elapsedMs;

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

  /**
   * How often this process stood still so far. While a virtual machine is paused both clocks may
   * stop, and only one of them may be put right later. So the time left on a hold cannot be trusted
   * after a gap until its claim was written anew.
   *
   * It must be asked every minute while a hold or a write is under way, or the time in between
   * counts as a gap. A slow answer from GitHub is none.
   */
  function countGaps(): number {
    const before = lookedAt;
    lookedAt = { elapsedMs: elapsed(), nowMs: now() };
    const byElapsed = lookedAt.elapsedMs - before.elapsedMs;
    const byDate = lookedAt.nowMs - before.nowMs;
    const nowApartMs = lookedAt.nowMs - lookedAt.elapsedMs;
    if (Math.max(byElapsed, byDate, Math.abs(nowApartMs - apartMs)) > GAP_MS) {
      gaps += 1;
      apartMs = nowApartMs;
    }
    return gaps;
  }

  /** Makes a call that writes a claim, and keeps looking for gaps until it answers. */
  async function writing<T>(call: () => Promise<T>): Promise<{ verdict: T; write: Write }> {
    const write = { gaps: countGaps(), startedAtMs: elapsed() };
    const looks = setInterval(countGaps, LOOK_EVERY_MS);
    looks.unref();
    try {
      return { verdict: await call(), write };
    } finally {
      clearInterval(looks);
    }
  }

  /** Soon at first, and then as seldom as any other renewal that failed. */
  function renewAfterGap(hold: Hold): void {
    const tries = hold.triesAfterGap ?? 0;
    hold.triesAfterGap = tries + 1;
    renewIn(hold, AFTER_GAP_MS[tries] ?? RETRY_AFTER_MS);
  }

  /** Loses a hold that has run out. True while it can be relied on. */
  function look(hold: Hold): boolean {
    if (timeLeft(hold) <= 0) {
      lose(hold.claim);
      return false;
    }
    if (countGaps() === hold.gaps) return true;
    if (hold.triesAfterGap === null) renewAfterGap(hold);
    return false;
  }

  function watchEnd(hold: Hold): void {
    if (hold.end) clearTimeout(hold.end);
    const lookAgain = () => {
      look(hold);
      if (holds.get(keyOf(hold.claim)) === hold) watchEnd(hold);
    };
    hold.end = closed ? null : timerIn(Math.min(timeLeft(hold), LOOK_EVERY_MS), lookAgain);
  }

  function keep(claim: RunClaim, write: Write, expiresAtMs: number): void {
    const before = holds.get(keyOf(claim)) ?? { renewal: null, end: null, triesAfterGap: null };
    const hold: Hold = Object.assign(before, {
      claim,
      writtenAtMs: write.startedAtMs,
      expiresAtMs,
      gaps: write.gaps,
    });
    holds.set(keyOf(claim), hold);
    watchEnd(hold);
    // A gap during the call may have come after the write.
    if (countGaps() !== hold.gaps) return renewAfterGap(hold);
    renewIn(hold, timeLeft(hold) - RENEW_BEFORE_END_MS);
    const wasUnsure = hold.triesAfterGap !== null;
    hold.triesAfterGap = null;
    if (wasUnsure) tell(() => options.onSureAgain?.(claim));
  }

  /** Call in turn. Never throws. */
  async function renew(hold: Hold): Promise<void> {
    const { claim } = hold;
    // Once the run was told the claim is lost, or gave it back, a late answer changes nothing.
    const over = () => holds.get(keyOf(claim)) !== hold;
    if (closed || over()) return;
    try {
      const claims = claimsOf(claim);
      const { verdict, write } = await writing(() => claims.renew(claim.item, generationOf(claim)));
      if (over()) return;
      if (verdict.kind === "lost") lose(claim);
      else keep(claim, write, verdict.expiresAtMs);
    } catch (error) {
      if (!over() && hold.triesAfterGap !== null) renewAfterGap(hold);
      else if (!over()) renewIn(hold, RETRY_AFTER_MS);
      tell(() => options.onProblem(claim, error));
    }
  }

  /** Call in turn. Reads the claim, or renews it after a gap or when little time is left to act. */
  async function readyToAct(claim: RunClaim): Promise<boolean> {
    const hold = holds.get(keyOf(claim));
    // Asked again after each wait: once the run was told that the claim is lost, nothing is done.
    const stillHeld = () => hold !== undefined && holds.get(keyOf(claim)) === hold;
    if (!hold) return false;
    const sure = look(hold);
    if (!stillHeld()) return false;
    const claims = claimsOf(claim);
    if (sure && timeLeft(hold) >= ACT_BEFORE_END_MS) {
      const verdict = await claims.check(claim.item, generationOf(claim));
      if (verdict.kind === "lost") return false;
    } else {
      const { verdict, write } = await writing(() => claims.renew(claim.item, generationOf(claim)));
      if (verdict.kind === "lost") return false;
      if (stillHeld()) keep(claim, write, verdict.expiresAtMs);
    }
    if (stillHeld() && !look(hold) && stillHeld())
      throw new Error("The computer stood still while the claim was looked at. Try again.");
    return stillHeld();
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
        const { verdict, write } = await writing(() =>
          claims.take(claim.item, generationOf(claim)),
        );
        if (verdict.kind === "taken" && !closed) keep(claim, write, verdict.expiresAtMs);
        return verdict;
      });
    },
    resume(claim) {
      return inTurn(claim, async () => {
        const claims = claimsOf(claim);
        const { verdict, write } = await writing(() =>
          claims.renew(claim.item, generationOf(claim)),
        );
        if (verdict.kind === "lost") {
          // This answer tells the caller, so `onLost` must not tell it again later.
          drop(claim);
          return false;
        }
        if (!closed) keep(claim, write, verdict.expiresAtMs);
        return true;
      });
    },
    isSure(claim) {
      const hold = holds.get(keyOf(claim));
      return hold !== undefined && look(hold);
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
      if (closed) return Promise.resolve();
      return inTurn(claim, async () => {
        // A take or a resume that was under way may have kept it again.
        drop(claim);
        if (closed) return;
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
