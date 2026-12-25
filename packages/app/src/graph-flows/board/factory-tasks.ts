import type { FactoryQueue } from "@/screens/factory/queue";
import {
  leanBoardQueue,
  leanMachineName,
  leanRunnerGroups,
} from "@/screens/factory/lean/lean-model";
import type {
  FactoryLeanStatus,
  FactoryLeanView,
} from "../../../../../plugins/factory/shared/lean";
import { placeFactoryStage } from "./placement";
import type { FlowTask, TaskPlace, TaskReason } from "./tasks";

type QueueIssue = FactoryQueue["issues"][number];
type IssueLine = FactoryLeanStatus["issues"][number];

/** Everything the board reads about one project's Factory. Reads only; nothing here acts. */
export interface FactoryReads {
  queue: FactoryQueue | null;
  status: FactoryLeanStatus | null;
  view: FactoryLeanView | null;
  repository: string | null;
  serverId: string;
}

const FINISHED_LIMIT = 20;

/**
 * Whether the queue says what waits. Before its first read, and after a read that failed, a host
 * answers an empty list that only looks like an empty queue. Once the queue was `readBefore`, an
 * empty list that comes while the host reads again is the last one it read.
 */
export function queueIsKnown(queue: FactoryQueue | null | undefined, readBefore: boolean): boolean {
  if (!queue) return false;
  return queue.issues.length > 0 || (!queue.error && (!queue.refreshing || readBefore));
}

/** Every open issue Factory knows, with the stage, threads and pull request it reports. */
export function factoryIssues(reads: FactoryReads): QueueIssue[] {
  const { status, view, repository, serverId } = reads;
  // A host too old for the queue still reports the issues it is working on.
  const base = reads.queue ?? { fetchedAt: "", error: null, issues: [] };
  return leanBoardQueue(base, status, view, repository, serverId)?.issues ?? [];
}

/** Factory's issues as tasks of the "Factory: one issue" flow, each column in Factory's order. */
export function factoryTasks(reads: FactoryReads): FlowTask[] {
  const { status, view } = reads;
  const lines = new Map((status?.issues ?? view?.inFlight ?? []).map((line) => [line.issue, line]));
  const issues = factoryIssues(reads);
  const rank = new Map(
    (view?.priorityOrder ?? status?.priorityOrder ?? []).map((issue, index) => [issue, index]),
  );
  const last = Number.POSITIVE_INFINITY;
  const machines = machinesByIssue(reads, lines);
  const open = [...issues]
    .sort((left, right) => {
      const [first, second] = [rank.get(left.number) ?? last, rank.get(right.number) ?? last];
      // The queue arrives oldest first, which is Factory's own order after the owner's.
      return first === second ? 0 : first - second;
    })
    .map((issue): FlowTask => {
      const line = lines.get(issue.number);
      const at = placeIssue(issue, line);
      return {
        key: String(issue.number),
        label: `#${issue.number}`,
        title: issue.title,
        at,
        reason: reasonFor(at, issue, line, status),
        machine: machines.get(issue.number) ?? issue.claim?.installation ?? null,
        threads: issue.agents,
        pull: issue.pr,
        url: issue.url || null,
        run: null,
      };
    });
  return [...open, ...finishedTasks(reads, new Set(issues.map((issue) => issue.number)))];
}

function placeIssue(issue: QueueIssue, line: IssueLine | undefined): TaskPlace {
  const known = line ? placeFactoryStage(line.stage) : null;
  if (known) return known;
  if (issue.label === "human-review") return "needs-input";
  return placeFactoryStage(issue.stage) ?? "waiting";
}

function reasonFor(
  at: TaskPlace,
  issue: QueueIssue,
  line: IssueLine | undefined,
  status: FactoryLeanStatus | null,
): TaskReason | null {
  if (at !== "needs-input" && at !== "waiting") return null;
  const question = status?.escalations.find((entry) =>
    entry.blocksIssues.includes(issue.number),
  )?.question;
  const text = line?.waitingOn ?? question;
  if (text) return { kind: "said", text };
  return at === "needs-input" && issue.label === "human-review" ? { kind: "review" } : null;
}

function machinesByIssue(
  { status, view, serverId }: FactoryReads,
  lines: ReadonlyMap<number, IssueLine>,
): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of lines.values()) {
    if (line.installation) {
      names.set(line.issue, leanMachineName(line.installation, view?.machines ?? []));
    }
  }
  for (const group of leanRunnerGroups(status, view, serverId)) {
    const machine = group.runners.find((runner) => runner.machine)?.machine;
    if (machine) names.set(group.issue, machine);
  }
  return names;
}

/** Merged issues Factory still lists, then those in its betas, newest first. */
function finishedTasks(
  { status, view, repository }: FactoryReads,
  open: ReadonlySet<number>,
): FlowTask[] {
  const merged = (status?.issues ?? [])
    .filter((line) => line.stage === "merged")
    .map((line) => ({ issue: line.issue, title: line.title, pr: line.pr?.number ?? null }));
  const shipped = (view?.betas ?? []).flatMap((beta) =>
    beta.contents.flatMap(({ issue, title, pr }) => (issue === null ? [] : [{ issue, title, pr }])),
  );
  const finished = new Map<number, FlowTask>();
  for (const { issue, title, pr } of [...merged, ...shipped]) {
    if (finished.size >= FINISHED_LIMIT) break;
    if (open.has(issue) || finished.has(issue)) continue;
    const site = repository ? `https://github.com/${repository}` : null;
    finished.set(issue, {
      key: String(issue),
      label: `#${issue}`,
      title,
      at: "finished",
      reason: null,
      machine: null,
      threads: [],
      pull: site && pr !== null ? { number: pr, url: `${site}/pull/${pr}`, checks: null } : null,
      url: site ? `${site}/issues/${issue}` : null,
      run: null,
    });
  }
  return [...finished.values()];
}
