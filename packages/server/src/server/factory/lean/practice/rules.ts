import type {
  PracticeRules,
  SightingReading,
  SightingSubject,
} from "../../../runs/practice/recorder.js";
import type { Deed } from "../../../runs/practice/follow.js";
import { CUT_SHORT, whatFactoryDid } from "./evidence.js";
import { stepsAllowed } from "./position.js";
import type { Sighting } from "./sighting.js";

/** The ways an issue can go that a count of matches should have seen before it is trusted. */
const PATHS = [
  "plan judged",
  "overlap",
  "check failed",
  "changes needed",
  "security review",
  "tests changed",
  "sent back",
  "sent back too often",
  "new commit",
  "clean rebase",
] as const;
type Way = (typeof PATHS)[number];

const WAY_OF_OUTCOME: Partial<Record<string, Way>> = {
  failed: "check failed",
  "checks failed": "check failed",
  "changes needed": "changes needed",
  "sent back": "sent back",
  "sent back too often": "sent back too often",
  "new commit": "new commit",
};
const WAY_OF_STEP: Partial<Record<string, Way>> = {
  "Judge the plan": "plan judged",
  "Security review": "security review",
  "Test-change review": "tests changed",
};

function waysOf({ step, outcome, basis }: Deed): (Way | undefined)[] {
  const rebased = basis === "carried-over" ? ("clean rebase" as const) : undefined;
  return [WAY_OF_OUTCOME[outcome], step === null ? undefined : WAY_OF_STEP[step], rebased];
}

function subjectOf(seen: Sighting): SightingSubject {
  const { issue, at } = seen;
  if (seen.kind === "merge") return { issue, at, claim: null, isOver: true, begins: "not-yet" };
  const { claim, givenBack: isOver } = seen;
  const about = { issue, at, claim, isOver };
  if (!seen.held || seen.onHold) return { ...about, begins: "not-yet" };
  if (seen.buildsPlan === null && !seen.pull) return { ...about, begins: "yes" };
  return { ...about, begins: { tooLate: "Factory was building it before practice mode began." } };
}

function read(before: readonly Deed[], seen: Sighting): SightingReading {
  const { deeds, undecided } = whatFactoryDid(before, seen);
  const ways = deeds.flatMap(waysOf).filter((way) => way !== undefined);
  if (seen.kind === "merge") return { deeds, allowed: null, met: ways, leftEarly: false };
  const met = seen.stage === "deferred" ? ["overlap", ...ways] : ways;
  const allowed = undecided ? null : stepsAllowed(seen);
  return { deeds, allowed, met, leftEarly: seen.givenBack };
}

/** How practice mode reads Lean Factory. */
export const FACTORY_RULES: PracticeRules<Sighting> = {
  version: 1,
  cutShort: CUT_SHORT,
  paths: PATHS,
  // Factory repairs without a limit, and the graph asks after its last try.
  asksOnPurpose: new Set(["out of tries"]),
  subjectOf,
  read,
};
