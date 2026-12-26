import { isAgentBackgroundWorkRunning } from "@getpaseo/protocol/agent-background-work";
import {
  getParentAddressFromLabels,
  getParentAgentIdFromLabels,
  isListedForOpenTab,
} from "@getpaseo/protocol/agent-labels";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { workerHold } from "@getpaseo/protocol/worker-finish";
import type { ManagedAgent } from "../agent/agent-manager.js";
import { storedStopFacts } from "../agent/agent-projections.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { pendingCodexAsyncQuestions } from "../agent/providers/codex/async-questions.js";
import { PROJECT_FACTORY_ROLE_LABEL } from "../factory/project/roles.js";
import { GRAPH_RUN_LABEL } from "../runs/daemon/labels.js";
import type { RunStandings } from "../runs/standing.js";
import { SYSTEM_AGENT_LABEL } from "../system-project/manifest.js";
import type { HelperMemory } from "./memory.js";
import { reasonToKeep, type HelperThread } from "./rule.js";

/** The app writes this label when a thread is pinned, and blanks it when the pin is taken off. */
const THREAD_PINNED_AT_LABEL = "vorteo.pinned-at";

/** What takes reading files, read once for all threads. */
export interface HelperIndex {
  runs: RunStandings;
  schedules: readonly StoredSchedule[];
  /** Threads that published a live preview. */
  previewing: ReadonlySet<string>;
  /** Whether the daemon holds a receipt of something the owner sent this thread. */
  hasOwnerReceipt(agentId: string): boolean;
}

type LiveThread = Pick<
  ManagedAgent,
  | "activeTurnId"
  | "backgroundWork"
  | "goalState"
  | "id"
  | "labels"
  | "lastError"
  | "lifecycle"
  | "pendingPermissions"
  | "questions"
  | "tasks"
>;

/** What the daemon holds in memory, so asking it never waits. */
export interface HelperSources {
  serverId: string;
  records(): readonly StoredAgentRecord[];
  record(agentId: string): StoredAgentRecord | null;
  /** False when a record could not be read, so nobody knows whose child it is. */
  hasEveryRecord(): boolean;
  loaded(): readonly LiveThread[];
  hasInFlightRun(agentId: string): boolean;
  /** A travelling message, an owner command, a finish notice or work a provider still does. */
  isWaitedOn(agentId: string): boolean;
  /** True too when the workspace is not known. */
  isInReservedWorkspace(thread: StoredAgentRecord): boolean;
}

const openItems = (tasks: readonly { completed: boolean }[] | undefined) =>
  (tasks ?? []).filter((task) => !task.completed).length;

/** A paused schedule still counts: the owner may start it again. */
function scheduleNeedsThread(schedule: StoredSchedule, agentId: string): boolean {
  if (schedule.runs.some((run) => run.status === "running" && run.agentId === agentId)) return true;
  return (
    schedule.status !== "completed" &&
    schedule.target.type === "agent" &&
    schedule.target.agentId === agentId
  );
}

/** Of a record at rest, and of the same thread while its session is loaded. */
function holdOf(
  thread: StoredAgentRecord,
  live: LiveThread | undefined,
  turnOpen: boolean,
): HelperThread["hold"] {
  const { config } = thread;
  // A turn that will go on by itself, or a thread the daemon runs for somebody else.
  if (thread.resumeOnStartup || thread.queueGoalHold || thread.owner) return "waiting";
  if (config?.importHold || config?.controllerExecutionId) return "waiting";
  // Its account's reserve stopped it, or somebody did.
  if (config?.quotaReserve && config.quotaReserve.state.kind !== "ready") return "waiting";
  if (live?.backgroundWork?.some(isAgentBackgroundWorkRunning)) return "working";
  const { usageLimitHold, quotaPausedAt } = config ?? {};
  const stored = workerHold({
    // A loaded thread says itself how it is.
    status: live ? "idle" : thread.lastStatus,
    turnOpen,
    lastError: thread.lastError,
    pendingPermissionCount: pendingCodexAsyncQuestions(thread.persistence).length,
    questions: thread.questions,
    tasks: thread.tasks,
    usageLimitHold,
    quotaPausedAt,
  });
  if (stored || !live) return stored;
  return workerHold({
    // Opening a thread loads its session, and that is not work.
    status: live.lifecycle === "initializing" ? "idle" : live.lifecycle,
    turnOpen: turnOpen || live.activeTurnId !== null,
    lastError: live.lastError,
    pendingPermissionCount: live.pendingPermissions.size,
    questions: live.questions,
    tasks: live.tasks,
    goalState: live.goalState,
    usageLimitHold,
    quotaPausedAt,
  });
}

/**
 * What the owner did in the thread, as far as it is stored. A dismissed question, an edited
 * checklist and a new name are not, so nobody can tell those here.
 */
function ownerTookPart(thread: StoredAgentRecord, index: HelperIndex): boolean {
  return (
    Boolean(thread.lastUserMessageAt) ||
    Boolean(thread.goalSubmissions?.length) ||
    Boolean(thread.ownerAnsweredPermissionAt) ||
    (thread.questions ?? []).some(
      (question) => question.status === "answered" && question.answeredByRole !== "supervisor",
    ) ||
    index.hasOwnerReceipt(thread.id)
  );
}

/**
 * When the thread that started this one handled its last result: the quiet hours start no earlier,
 * and another time starts them again. This is the only place that decides it. Null keeps the thread
 * listed: nobody told its starter, the starter has not ended a turn normally since, or nobody
 * recorded it. Being told or having read the result is not enough.
 */
function resultHandled(thread: StoredAgentRecord): string | null {
  // An open turn keeps the thread through its `hold`.
  const handledAt = storedStopFacts(thread, false).stopHandledByParentAt;
  if (!handledAt) return null;
  // Somebody marked it unread, to come back to it. Older records only have the time of that.
  const markedUnread =
    thread.requiresAttention &&
    (thread.markedUnread === true || (thread.attentionTimestamp ?? "") > handledAt);
  return markedUnread ? null : handledAt;
}

/** A label alone proves nothing: anybody can write one. The daemon recorded the creator itself. */
function starterOf(thread: StoredAgentRecord, serverId: string): HelperThread["startedBy"] {
  const parent = getParentAddressFromLabels(thread.labels, serverId);
  if (!parent) return "nobody";
  if (parent.serverId !== serverId) return "thread-elsewhere";
  if (parent.agentId === thread.id) return "unproven";
  return thread.createdByAgentId === parent.agentId ? "thread" : "unproven";
}

/** All threads at one moment. Each answer is worked out when first asked and then kept. */
export interface HelperPicture {
  listed: readonly StoredAgentRecord[];
  isFinished(agentId: string): boolean;
  /** Listed threads this one started, by id. */
  childrenOf(agentId: string): readonly string[];
  listedIn(workspaceId: string): readonly string[];
  workspaceOf(agentId: string): string | undefined;
  /** The last signs of life of a finished thread. */
  signsOfLife(agentId: string): string;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | null | undefined) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

export function takePicture(
  sources: HelperSources,
  index: HelperIndex,
  memory: Pick<HelperMemory, "mayHaveRemoteChild" | "seen">,
): HelperPicture {
  const records = new Map(sources.records().map((record) => [record.id, record]));
  const live = new Map(sources.loaded().map((thread) => [thread.id, thread]));
  const listed = [...records.values()].filter((record) => !record.archivedAt && !record.internal);
  // A loaded thread counts by itself: one the app does not list, or one not saved yet.
  const unsaved = [...live.values()].filter((thread) => {
    const record = records.get(thread.id);
    return !record || (record.internal && !record.archivedAt);
  });
  const children = groupBy([...listed, ...unsaved], ({ id, labels }) => {
    const parent = getParentAgentIdFromLabels(labels);
    return parent === id ? null : parent;
  });
  const byWorkspace = groupBy(listed, (thread) => thread.workspaceId);
  const reviewers = new Set(
    listed.flatMap((thread) =>
      (thread.questions ?? []).flatMap((question) =>
        question.status === "open" && question.reviewerAgentId ? [question.reviewerAgentId] : [],
      ),
    ),
  );
  const finished = new Map<string, boolean>();

  /** The runs a thread works for: its own, or that of any thread above it. */
  function runsAbove(thread: StoredAgentRecord): string[] {
    const runs: string[] = [];
    const seen = new Set<string>();
    let current: StoredAgentRecord | undefined = thread;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const run = current.labels[GRAPH_RUN_LABEL];
      if (run) runs.push(run);
      current = records.get(getParentAgentIdFromLabels(current.labels) ?? "");
    }
    return runs;
  }

  function runEndsOf(thread: StoredAgentRecord): (number | null)[] {
    return [...runsAbove(thread), ...index.runs.startedBy(thread.id)].map((runId) =>
      index.runs.outermostEnd(runId),
    );
  }

  const childrenOf = (agentId: string) => (children.get(agentId) ?? []).map(({ id }) => id);

  function read(thread: StoredAgentRecord): HelperThread {
    const { id, labels } = thread;
    const loaded = live.get(id);
    const { turn, goal, openProviderTasks } = memory.seen(id);
    const names = [id, thread.title].filter((name) => typeof name === "string");
    return {
      startedBy: starterOf(thread, sources.serverId),
      ownerTookPart: ownerTookPart(thread, index),
      hold: holdOf(thread, loaded, sources.hasInFlightRun(id)),
      resultHandled: resultHandled(thread) !== null,
      lastTurn: turn?.ended,
      goal,
      openTasks: openItems(thread.tasks) + openItems(loaded?.tasks) + (openProviderTasks ?? 1),
      waitedOn:
        sources.isWaitedOn(id) ||
        reviewers.has(id) ||
        index.schedules.some((schedule) => scheduleNeedsThread(schedule, id)),
      hasLivePreview: index.previewing.has(id),
      pinned: Boolean(labels[THREAD_PINNED_AT_LABEL]?.trim()),
      openInTab: isListedForOpenTab(labels),
      reserved:
        Boolean(labels[PROJECT_FACTORY_ROLE_LABEL] || labels[SYSTEM_AGENT_LABEL]) ||
        names.some((name) => index.runs.namedThreads.has(name)) ||
        sources.isInReservedWorkspace(thread),
      hasUnfinishedChild: childrenOf(id).some((child) => !isFinished(child)),
      mayHaveRemoteChild: memory.mayHaveRemoteChild(thread),
      runEnds: runEndsOf(thread),
    };
  }

  function isFinished(agentId: string): boolean {
    const known = finished.get(agentId);
    if (known !== undefined) return known;
    // Threads that name each other as parent never finish.
    finished.set(agentId, false);
    const thread = records.get(agentId);
    const answer =
      Boolean(thread && !thread.archivedAt && !thread.internal) &&
      reasonToKeep(read(thread!)) === null;
    finished.set(agentId, answer);
    return answer;
  }

  return {
    listed,
    isFinished,
    childrenOf,
    listedIn: (workspaceId) => (byWorkspace.get(workspaceId) ?? []).map(({ id }) => id),
    workspaceOf: (agentId) => records.get(agentId)?.workspaceId,
    signsOfLife(agentId) {
      const thread = records.get(agentId);
      const answers = (thread?.questions ?? []).map(({ answeredAt }) => answeredAt ?? "");
      return [
        memory.seen(agentId).turn?.at,
        thread && resultHandled(thread),
        ...answers,
        ...(thread ? runEndsOf(thread) : []),
      ].join(" ");
    },
  };
}
