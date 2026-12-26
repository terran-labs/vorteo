import type { StepResult } from "../../../runs/record/moves.js";
import type { LeanGitHubFacts } from "../github.js";
import type { IssueJudgmentLedger } from "../issue-judgment.js";
import type { IssueLedger } from "../issue-state.js";
import type { RecoverableMergeGate } from "../merge-gate.js";
import type { VerifiedHostedChecks } from "../pull-checks.js";
import type { Installation } from "../types.js";

/**
 * What Factory's graph actions ask of Factory. Each is something one of its passes already does
 * for an issue, so an action adds no rule of its own about when work may go on.
 *
 * A step does not wait for a question for ever. Those that go to GitHub get a signal that aborts
 * once nobody waits for the answer any more, so the request can be ended too.
 */

export type FactoryRecord = IssueLedger & IssueJudgmentLedger;

export interface FactoryActionPorts {
  here: Installation;
  now(): Date;
  /** Whether Factory is at work on the project and this Host leads it. */
  mayAct(): Promise<boolean>;
  /**
   * The issue on GitHub, read now and not from a copy. As in a pass, `checks` and `reviewEligible`
   * already say what Factory verified for the review of that commit.
   */
  readFacts(issue: number, signal?: AbortSignal): Promise<LeanGitHubFacts>;
  readRecord(): Promise<FactoryRecord>;
  /** From the project's Factory configuration on the default branch. Throws when it is unreadable. */
  readPolicy(): Promise<{ sensitivePaths: readonly string[]; recipeFiles: readonly string[] }>;
  /**
   * Every check of this commit, the owner's own commands among them. Null until all are verified.
   * It starts none of them. A command that failed is null too, as in a pass.
   */
  completeChecks(
    issue: number,
    head: string,
    signal?: AbortSignal,
  ): Promise<VerifiedHostedChecks | null>;
  /** Whether the shared heavy checks passed on this commit. True where the project has none. */
  heavyChecksReady(issue: number, head: string, signal?: AbortSignal): Promise<boolean>;
  /** The gate that Factory's own passes merge through. */
  mergeGate: RecoverableMergeGate;
  /** Writes the merge into Factory's record. Safe to call again for the same merge. */
  recordMerge(issue: number, head: string, mergeSha: string): Promise<void>;
}

/** Factory's own passes would wait here too, so the step looks again later. */
export interface Waiting {
  kind: "waiting";
  reason: string;
}

export interface Failed {
  kind: "failed";
  reason: string;
}

/** What one look at a step came to. */
export type ActionAnswer =
  | (Omit<StepResult, "attachments"> & { kind: "done"; outcome: string })
  /** The pull request stands at another commit than the one the step is about. */
  | { kind: "out of date"; summary: string }
  | Waiting
  | Failed;

export function waiting(reason: string): Waiting {
  return { kind: "waiting", reason };
}

export function failed(reason: string): Failed {
  return { kind: "failed", reason };
}

const MOST_NAMED = 20;

/** For a sentence. The full list goes into the values of the result. */
export function named(files: readonly string[]): string {
  const rest = files.length - MOST_NAMED;
  const first = files.slice(0, MOST_NAMED).join(", ");
  return rest > 0 ? `${first} and ${rest} more` : first;
}
