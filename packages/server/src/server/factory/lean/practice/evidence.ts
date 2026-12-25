import type { CutShortOutcomes, Deed } from "../../../runs/practice/follow.js";
import type { OneIssueStep } from "./one-issue.js";
import type { MergeSighting, PassSighting, SeenPull, Sighting } from "./sighting.js";

/**
 * Tells what Factory did on an issue from what it left behind: plans, commits, verdicts and the
 * merge. Where Factory itself says the issue stands is never read here. A graph fed with that
 * would only agree with Factory about Factory.
 */

interface FactoryDeed extends Deed {
  step: OneIssueStep | null;
}

/** Every step Factory is seen to do, with the outcomes it is seen to have. */
export const TOLD: Record<OneIssueStep, readonly string[]> = {
  Plan: ["ready", "needs judgment"],
  "Judge the plan": ["go", "change"],
  "Clear to build": ["clear", "plan again"],
  Build: ["done"],
  Checks: ["passed", "failed", "out of date"],
  Review: ["approved", "changes needed", "out of date"],
  "Checks after review": ["passed", "failed", "out of date"],
  "Sensitive files": ["none", "some"],
  "Security review": ["approved", "changes needed", "out of date"],
  "Existing tests": ["unchanged", "changed"],
  "Test-change review": ["approved"],
  Accept: ["accepted", "sent back", "sent back too often", "out of date"],
  "Your decision": ["try again"],
  Merge: ["merged", "out of date"],
};

type CutShort = "new plan" | "new commit" | "checks failed";

/** A step that reads one plan or one commit has nothing left to read once that is replaced. */
export const CUT_SHORT: CutShortOutcomes = {
  "new plan": { "Judge the plan": "change", "Clear to build": "plan again" },
  "new commit": {
    Checks: "out of date",
    Review: "out of date",
    "Checks after review": "out of date",
    "Security review": "out of date",
    Accept: "out of date",
    "Your decision": "try again",
    Merge: "out of date",
  },
  "checks failed": {
    Review: "out of date",
    "Security review": "out of date",
    Accept: "out of date",
    "Your decision": "try again",
    Merge: "out of date",
  },
} satisfies Record<CutShort, Partial<Record<OneIssueStep, string>>>;

/** Outcomes after which the work goes back to the start of its Repeat. */
const SENT_BACK: ReadonlySet<string> = new Set(["failed", "changes needed", "sent back"]);

const ACCEPT_OUTCOME = {
  accepted: "accepted",
  "sent-back": "sent back",
  escalated: "sent back too often",
} as const;

export interface FactoryTold {
  /** What is new since the deeds already known, in the order it happened. */
  deeds: Deed[];
  /**
   * The commit moved after it was accepted, and nothing says yet whether it is a clean rebase,
   * which keeps its approvals, or new work, which needs its own.
   */
  undecided: boolean;
}

/** The deeds known so far, with new ones added as they are found. */
function openStory(before: readonly Deed[]) {
  const told = [...before];
  const found: Deed[] = [];

  /** From the last time the step was done. Null when it never was. */
  function since(step: OneIssueStep): Deed[] | null {
    const start = told.findLastIndex((deed) => deed.step === step);
    return start < 0 ? null : told.slice(start);
  }

  function current(step: OneIssueStep): Deed[] | null {
    const deeds = since(step);
    return deeds?.some(endsTrip) ? null : deeds;
  }

  return {
    found,
    since,
    /** As `since`, and null when that work was sent back or cut short after all. */
    current,
    /** Whether the step was done on the commit that is worked on now. */
    did: (step: OneIssueStep) => current("Build")?.some((deed) => deed.step === step) ?? false,
    tell(deed: Pick<FactoryDeed, "step" | "outcome" | "on"> & Partial<Deed>): void {
      const full: Deed = { thread: null, values: {}, basis: "seen", ...deed };
      told.push(full);
      found.push(full);
    },
    cutShort(why: CutShort, on: string | null): void {
      this.tell({ step: null, outcome: why, on });
    },
  };
}
type Story = ReturnType<typeof openStory>;

function endsTrip(deed: Deed): boolean {
  return deed.step === null || SENT_BACK.has(deed.outcome);
}

function tellPlanning(story: Story, seen: PassSighting): void {
  const { plan, approvedPlan, buildsPlan, builder } = seen;
  // Once it is clear to build, no trip back to the Builder asks for the plan again.
  if (story.since("Plan")?.some((deed) => deed.step === "Clear to build")) return;
  const known = story.current("Plan");
  const replaced = known !== null && known[0].on !== plan?.id && known[0].on !== buildsPlan;
  if (replaced) story.cutShort("new plan", plan?.id ?? null);

  if (plan && !story.current("Plan")) {
    const outcome = plan.needsJudgment ? "needs judgment" : "ready";
    const values = { files: plan.files };
    story.tell({ step: "Plan", outcome, on: plan.id, thread: builder, values });
  }
  const current = story.current("Plan");
  if (!current) return;
  const [{ outcome, on }] = current;
  const judged = current.some((deed) => deed.step === "Judge the plan");
  if (outcome === "needs judgment" && !judged && approvedPlan === on)
    story.tell({ step: "Judge the plan", outcome: "go", on });
  if (buildsPlan === on) story.tell({ step: "Clear to build", outcome: "clear", on });
}

/** Anything Factory decided about this very commit. */
function hasOwnDecision({ verdict, security, acceptances }: PassSighting, head: string): boolean {
  return (
    verdict?.head === head ||
    security?.head === head ||
    acceptances.some((acceptance) => acceptance.sha === head)
  );
}

/**
 * One commit as a pass saw it. `pull` is null for a commit the pull request has left: its files and
 * checks can no longer be seen, so only a decision whose step was already reached is told.
 */
interface SeenCommit {
  seen: PassSighting;
  head: string;
  pull: SeenPull | null;
  failing: boolean;
}

function tellChecks(story: Story, { head, pull, failing }: SeenCommit): boolean {
  if (story.did("Checks")) return true;
  if (failing) story.tell({ step: "Checks", outcome: "failed", on: head });
  else if (pull?.checks === "passing" || pull?.reviewable === true)
    story.tell({ step: "Checks", outcome: "passed", on: head });
  return !failing;
}

function tellReview(story: Story, { seen, head, pull, failing }: SeenCommit): boolean {
  if (story.did("Review")) return true;
  const verdict = seen.verdict?.head === head ? seen.verdict : null;
  if (verdict && (pull || story.did("Checks"))) {
    const outcome = verdict.approved ? "approved" : "changes needed";
    story.tell({ step: "Review", outcome, on: head, thread: verdict.reviewer });
    return verdict.approved;
  }
  if (failing) story.cutShort("checks failed", head);
  return !failing;
}

function tellChecksAfterReview(story: Story, { seen, head, pull, failing }: SeenCommit): boolean {
  if (!pull || !story.did("Review") || story.did("Checks after review")) return true;
  if (failing) {
    story.tell({ step: "Checks after review", outcome: "failed", on: head });
    return false;
  }
  if (seen.fullyChecked.includes(head)) {
    const passed = { step: "Checks after review", outcome: "passed", on: head } as const;
    story.tell({ ...passed, basis: "inferred" });
    const outcome = pull.sensitiveFiles.length ? "some" : "none";
    story.tell({ step: "Sensitive files", outcome, on: head });
  }
  return true;
}

function needsSecurityReview(story: Story): boolean {
  const deeds = story.current("Build") ?? [];
  const isSensitive = deeds.some(
    (deed) => deed.step === "Sensitive files" && deed.outcome === "some",
  );
  return isSensitive && !story.did("Security review");
}

function tellSecurityReview(story: Story, { seen, head, failing }: SeenCommit): boolean {
  if (!needsSecurityReview(story)) return true;
  const security = seen.security?.head === head ? seen.security : null;
  if (security) {
    const outcome = security.approved ? "approved" : "changes needed";
    story.tell({ step: "Security review", outcome, on: head, thread: security.reviewer });
    return security.approved;
  }
  if (failing) story.cutShort("checks failed", head);
  return !failing;
}

function tellExistingTests(story: Story, { head, pull }: SeenCommit): boolean {
  const isSecured = story.did("Sensitive files") && !needsSecurityReview(story);
  if (!pull || !isSecured || story.did("Existing tests")) return true;
  const changed = (pull.changedTests ?? []).length > 0;
  const basis = pull.changedTests ? "seen" : "inferred";
  const outcome = changed ? "changed" : "unchanged";
  story.tell({ step: "Existing tests", outcome, on: head, basis });
  // Factory has no such review, so the graph would be left waiting for it.
  if (changed) {
    const passed = { step: "Test-change review", outcome: "approved", on: head } as const;
    story.tell({ ...passed, basis: "graph-only" });
  }
  return true;
}

function tellAcceptance(story: Story, { seen, head, pull }: SeenCommit): boolean {
  const acceptance = seen.acceptances.findLast(({ sha }) => sha === head);
  if (!story.did("Accept") && acceptance && (pull || story.did("Existing tests"))) {
    const outcome = ACCEPT_OUTCOME[acceptance.outcome];
    story.tell({ step: "Accept", outcome, on: head, thread: acceptance.session });
  }
  return true;
}

/**
 * In the order in which a commit goes through them. Each tells what is new about its own part, and
 * answers whether the commit goes on: false once it is sent back.
 */
const PARTS = [
  tellChecks,
  tellReview,
  tellChecksAfterReview,
  tellSecurityReview,
  tellExistingTests,
  tellAcceptance,
];

/** Tells what was decided about one commit since it was built, step by step. */
function tellCommit(
  story: Story,
  seen: PassSighting,
  { head, pull }: Pick<SeenCommit, "head" | "pull">,
): void {
  const commit = { seen, head, pull, failing: pull?.checks === "failing" };
  const goesOn = PARTS.every((tell) => tell(story, commit));
  if (goesOn && commit.failing && story.current("Build")) story.cutShort("checks failed", head);
}

/** The checks of a commit they had failed on are no longer failing, without a new commit. */
function checksRanAgain(trip: Deed[], pull: SeenPull): boolean {
  const end = trip.find(endsTrip);
  const endedByChecks = end?.outcome === "failed" || end?.outcome === "checks failed";
  const checked = pull.checks === "passing" || (pull.checks === "pending" && pull.reviewable);
  return endedByChecks && checked;
}

function tellBuilding(story: Story, seen: PassSighting, pull: SeenPull): boolean {
  const { head } = pull;
  const known = story.current("Build")?.[0].on ?? null;
  if (known !== null && known !== head) {
    tellCommit(story, seen, { head: known, pull: null });
    const left = story.current("Build");
    if (left) {
      const accepted = left.some(
        ({ step, outcome }) => step === "Accept" && outcome === "accepted",
      );
      if (accepted && pull.checks !== "failing" && !hasOwnDecision(seen, head)) return true;
      story.cutShort("new commit", head);
    }
  }

  if (!story.current("Build")) {
    const last = story.since("Build");
    const sameCommit = last?.[0].on === head;
    if (last && sameCommit && !checksRanAgain(last, pull)) return false;
    const basis = sameCommit ? "inferred" : "seen";
    story.tell({ step: "Build", outcome: "done", on: head, thread: seen.builder, basis });
  }
  tellCommit(story, seen, { head, pull });
  return false;
}

function tellMerge(story: Story, { head, carriedOver }: MergeSighting): void {
  const built = story.since("Build")?.[0].on ?? null;
  if (built !== head && !carriedOver) {
    if (story.current("Build")) story.cutShort("new commit", head);
    story.tell({ step: "Build", outcome: "done", on: head });
  }
  const basis = carriedOver ? "carried-over" : "seen";
  story.tell({ step: "Merge", outcome: "merged", on: head, basis });
}

/** What Factory did that the known deeds do not tell yet. Asked twice, the second answer is nothing. */
export function whatFactoryDid(before: readonly Deed[], seen: Sighting): FactoryTold {
  const story = openStory(before);
  if (seen.kind === "merge") {
    if (!before.some((deed) => deed.step === "Merge" && deed.outcome === "merged"))
      tellMerge(story, seen);
    return { deeds: story.found, undecided: false };
  }
  if (seen.onHold) return { deeds: [], undecided: true };
  tellPlanning(story, seen);
  const undecided = seen.pull ? tellBuilding(story, seen, seen.pull) : false;
  return { deeds: story.found, undecided };
}
