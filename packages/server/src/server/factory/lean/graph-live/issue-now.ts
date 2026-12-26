import type { LeanGitHubFacts } from "../github.js";
import { isOnHold } from "../issue-judgment.js";
import { deriveStages, pullOf } from "../issue-state.js";
import type { AdmissionFacts, IssueStage, PullFacts } from "../types.js";
import {
  failed,
  waiting,
  type ActionAnswer,
  type Failed,
  type FactoryActionPorts,
  type FactoryRecord,
  type Waiting,
} from "./ports.js";

/** An issue as GitHub and Factory's record have it now. */
export interface IssueNow {
  kind: "now";
  facts: LeanGitHubFacts;
  record: FactoryRecord;
  admission: AdmissionFacts | undefined;
  stage: IssueStage | undefined;
  pull: PullFacts | undefined;
  merged: LeanGitHubFacts["merged"][number] | undefined;
}

export async function readIssueNow(
  ports: FactoryActionPorts,
  issue: number,
): Promise<IssueNow | Waiting> {
  const facts = await ports.readFacts(issue);
  const record = await ports.readRecord();
  // Asked last, so nothing read while Factory was stopping is acted on.
  if (!(await ports.mayAct())) {
    return waiting("Factory is not at work on this project here.");
  }
  const lease = facts.leases.find((entry) => entry.issue === issue && !entry.released);
  return {
    kind: "now",
    facts,
    record,
    admission: facts.issues.find((entry) => entry.number === issue),
    stage: deriveStages(facts, record, ports.here).get(issue),
    pull: pullOf(facts, lease),
    merged: facts.merged.find((entry) => entry.issue === issue),
  };
}

/** Why Factory's own passes would not go on with the issue now. Null when they would. */
export function whyNotNow(
  ports: FactoryActionPorts,
  issue: number,
  { record, stage, merged }: IssueNow,
): Waiting | Failed | null {
  if (merged) return failed("GitHub has already merged the issue's pull request.");
  if (isOnHold(record, issue, ports.now())) {
    return waiting("The issue is on hold in Factory, or a question about it is open.");
  }
  if (!stage || stage.kind === "queued" || stage.kind === "foreign") {
    return failed("The issue is closed, or this Host does not hold it in Factory.");
  }
  if (stage.kind === "blocked") return waiting(stage.reason);
  if (stage.kind === "parked") {
    const { reason } = stage;
    return waiting(reason.kind === "untrusted" ? reason.reason : "Factory has parked the issue.");
  }
  return null;
}

export function outOfDate(pull: PullFacts, head: string): ActionAnswer {
  const summary = `The pull request stands at ${pull.head} now. This step is about ${head}.`;
  return { kind: "out of date", summary };
}

export interface AtCommit {
  issue: number;
  /** The commit the step is about. */
  head: string;
}

/** The issue's open pull request, while it stands at the commit the step is about. */
export async function readPullAt(
  ports: FactoryActionPorts,
  { issue, head }: AtCommit,
): Promise<{ kind: "pull"; pull: PullFacts } | ActionAnswer> {
  const now = await readIssueNow(ports, issue);
  if (now.kind === "waiting") return now;
  const notNow = whyNotNow(ports, issue, now);
  if (notNow) return notNow;
  const { pull } = now;
  if (!pull) return failed("There is no open pull request from the issue's branch.");
  if (pull.head !== head) return outOfDate(pull, head);
  return { kind: "pull", pull };
}
