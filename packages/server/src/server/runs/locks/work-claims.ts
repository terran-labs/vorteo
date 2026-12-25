import type { WorkItem } from "./work-item.js";

/**
 * The claims on one kind of work item, as a run uses them. A `generation` names one holding, so
 * two runs on the same Host never mistake each other's claim for their own.
 *
 * Every method throws when it could not find out, such as when GitHub does not answer. That never
 * means the claim is lost, and never means it is held.
 */
export interface WorkClaims {
  /**
   * Called again with the same generation, it returns the claim it already took. Like `renew`, it
   * answers "taken" or "held" only for a claim that was written during the call, to last for
   * `CLAIM_TTL_MS`. The holder counts that time from the call and not from the claim's date.
   */
  take(item: WorkItem, generation: string): Promise<TakeVerdict>;
  renew(item: WorkItem, generation: string): Promise<HoldVerdict>;
  /** Reads the claim now, from where every Host sees it. */
  check(item: WorkItem, generation: string): Promise<HoldVerdict>;
  /** Does nothing when this holding is already over. */
  release(item: WorkItem, generation: string): Promise<void>;
  /**
   * Pushes a branch and the claim in one step. "lost" means nothing was pushed. It throws when
   * the push could not be confirmed, or did not land though the claim is still held. Look at the
   * branch before trying again, and at the claim: it may be lost as well.
   */
  push(item: WorkItem, generation: string, work: ClaimedPush): Promise<"pushed" | "lost">;
}

export type TakeVerdict =
  | {
      kind: "taken";
      expiresAtMs: number;
      /** A branch with earlier work on the item. Start from its pushed commit. */
      continueFrom: string | null;
    }
  /** Another Host, or another run on this one, has it. */
  | { kind: "elsewhere"; installation: string | null }
  | { kind: "refused"; reason: string };

export type HoldVerdict = { kind: "held"; expiresAtMs: number } | { kind: "lost" };

export interface ClaimedPush {
  /** The full ref of the branch, such as `refs/heads/main`. */
  ref: string;
  expectedHead: string | null;
  head: string;
  /** A local repository that has `head`, when the remote does not. */
  sourceGitDirectory?: string;
  /** The provider that built the commit. An issue claim states it for whoever reviews the work. */
  builderProviderType?: string;
  /** The last check before the push. Throw to refuse. */
  authorize?(): Promise<void>;
}
