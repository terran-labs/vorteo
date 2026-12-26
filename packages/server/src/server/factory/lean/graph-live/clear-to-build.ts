import { isDeepStrictEqual } from "node:util";
import { overlappingBuild, planNeedsJudgment, sameFiles } from "../plan-rules.js";
import { protectedChanges } from "../protected-paths.js";
import type { AdmissionFacts } from "../types.js";
import { readIssueNow, whyNotNow, type IssueNow } from "./issue-now.js";
import {
  failed,
  named,
  waiting,
  type ActionAnswer,
  type FactoryActionPorts,
  type Waiting,
} from "./ports.js";

/**
 * Whether the issue's plan may be built, by the same rules as when Factory tells a Builder to go.
 * "Clear" reserves nothing: whoever starts the build writes the go into Factory's record, and
 * checks there and then that no other build has taken one of the files.
 */

type Plan = NonNullable<AdmissionFacts["plan"]>;
type Policy = Awaited<ReturnType<FactoryActionPorts["readPolicy"]>>;

interface PlanFault {
  why: "no plan" | "another plan" | "protected files" | "needs judgment";
  reason: string;
  /** The files the reason is about. */
  files: string[];
}

function faultOf(
  plan: Plan,
  about: {
    labels: readonly string[];
    approved: Plan | undefined;
    handedOn: readonly string[];
    policy: Policy;
  },
): PlanFault | null {
  const { labels, approved, handedOn, policy } = about;
  const { files } = plan;
  if (!sameFiles(files, handedOn)) {
    const reason = `The plan on record in Factory names other files: ${named(files)}.`;
    return { why: "another plan", reason, files };
  }
  const denied = protectedChanges(files, policy.recipeFiles);
  if (denied.length) {
    const reason = `The plan changes files only the owner may change: ${named(denied)}.`;
    return { why: "protected files", reason, files: denied };
  }
  const { sensitivePaths } = policy;
  if (planNeedsJudgment({ labels, files, sensitivePaths }) && !isDeepStrictEqual(approved, plan)) {
    const reason = "This plan has to be judged before it is built, and nobody has approved it.";
    return { why: "needs judgment", reason, files };
  }
  return null;
}

function planAgain({ why, reason, files }: PlanFault): ActionAnswer {
  const values = { plan_again_because: why, plan_again_files: files };
  return { kind: "done", outcome: "plan again", summary: reason, values, commit: null };
}

function behindAnother(
  ports: FactoryActionPorts,
  issue: number,
  { record, stage }: IssueNow,
  { files }: Plan,
): Waiting | null {
  const other = overlappingBuild(record, { issue, here: ports.here, files })?.issue;
  const behind = stage?.kind === "deferred" ? stage.overlapsIssue : other;
  if (behind === undefined) return null;
  return waiting(`Issue #${behind} is being built and changes some of the same files.`);
}

export async function clearToBuild(
  ports: FactoryActionPorts,
  { issue, handedOn }: { issue: number; handedOn: readonly string[] },
): Promise<ActionAnswer> {
  const now = await readIssueNow(ports, issue);
  if (now.kind === "waiting") return now;
  const notNow = whyNotNow(ports, issue, now);
  if (notNow) return notNow;
  if (now.pull)
    return failed("The issue already has a pull request, so its plan was built before.");
  const { admission, record } = now;
  if (!admission?.plan) {
    return planAgain({ why: "no plan", reason: "Factory has no plan on record.", files: [] });
  }
  const { plan, labels, go } = admission;
  const approved = record.runtimePlanApproval?.[issue];
  const policy = await ports.readPolicy();
  const fault = faultOf(plan, { labels, approved, handedOn, policy });
  if (fault) return planAgain(fault);
  // A go on record is for this very plan, and other builds already keep off its files.
  const behind = go ? null : behindAnother(ports, issue, now, plan);
  if (behind) return behind;
  const summary = `The plan may be built. It changes ${named(plan.files)}.`;
  return { kind: "done", outcome: "clear", summary, values: {}, commit: null };
}
