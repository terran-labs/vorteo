import { isMigratedFromDevAgent } from "@getpaseo/protocol/agent-labels";
import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import { hasActiveUsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { starterUnableToAct } from "@getpaseo/protocol/worker-finish";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { isBypassSafetyStop } from "@/open-questions/global-model";
import { oldestOwnerWait } from "@/open-questions/long-wait";
import { openQuestionCount } from "@/open-questions/model";
import { isInLiveList } from "@/utils/live-list";
import { taskState } from "@/task-checklist/review-wait";
import {
  STATUS_KEY_ORDER,
  deriveSidebarStateBucket,
  type SidebarStateBucket,
  type SidebarStatusKeyState,
} from "./sidebar-agent-state";
import { createThreadStateEntryTracker } from "./thread-state-entry";

export interface WorkspaceAgentActivity {
  agentId: string;
  status: WorkspaceDescriptor["status"];
  enteredAt: Date | null;
  /** Set when every unarchived agent in the workspace works one Factory issue. */
  factoryIssue?: WorkspaceFactoryIssue;
  /** Every finished thread here that the owner has not read was started by one that reads it. */
  finishedForStarters?: boolean;
}

/** A Factory issue workspace: its issue and the Factory that owns it, from its agents' labels. */
export interface WorkspaceFactoryIssue {
  issue: number;
  /** `<serverId>/<projectId>` of the owning Factory, or null when the agents do not name one. */
  installation: string | null;
}

/**
 * The issue every unarchived agent in each workspace carries in its `factory.issue` label, keyed by
 * workspace. A workspace with any agent outside one issue is absent.
 */
function factoryIssuesByWorkspace(agents: ReadonlyMap<string, Agent>) {
  const issues = new Map<string, WorkspaceFactoryIssue | null>();
  for (const agent of agents.values()) {
    if (agent.archivedAt || !agent.workspaceId) continue;
    const issue = Number(agent.labels["factory.issue"]);
    const current = issues.get(agent.workspaceId);
    if (current === null) continue;
    if (!Number.isInteger(issue) || issue <= 0 || (current && current.issue !== issue)) {
      issues.set(agent.workspaceId, null);
      continue;
    }
    if (!current) {
      issues.set(agent.workspaceId, {
        issue,
        installation: agent.labels["factory.installation"] ?? null,
      });
    }
  }
  return issues;
}

/** Whether the thread that started this one is still there to read what it did. */
function hasLiveStarter(agent: Agent, agents: ReadonlyMap<string, Agent>): boolean {
  const starter = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
  return starter !== undefined && !starter.archivedAt;
}

/**
 * Per workspace with a finished, unread thread of its own: whether every such thread has a live
 * starter. One thread the owner started themselves makes it false.
 */
function finishedForStartersByWorkspace(
  agents: ReadonlyMap<string, Agent>,
): ReadonlyMap<string, boolean> {
  const finished = new Map<string, boolean>();
  for (const agent of agents.values()) {
    if (agent.archivedAt || !agent.workspaceId || finished.get(agent.workspaceId) === false) {
      continue;
    }
    if (deriveThreadStateBucket(agent) !== "attention") continue;
    const parent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
    if (!isWorkspaceRootAgent(agent, parent)) continue;
    finished.set(agent.workspaceId, hasLiveStarter(agent, agents));
  }
  return finished;
}

function workspaceAgentStatus(agent: Agent): Agent["status"] {
  if (agent.rewind || agent.turn.phase === "open") return "running";
  return agent.status === "running" ? "idle" : agent.status;
}

/**
 * The bucket one thread is in by itself, before what its sub-agents and its checklist add
 * (`threadState`). A caller that shows a thread takes `threadStatusState`. A turn can be active
 * before the thread's record says so.
 */
export function deriveThreadStateBucket(agent: Agent, isTurnActive = false): SidebarStateBucket {
  return deriveSidebarStateBucket({
    status: isTurnActive ? "running" : workspaceAgentStatus(agent),
    pendingPermissionCount: agent.pendingPermissions.length,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    usageLimitHeld: isUsageLimitHeld(agent),
  });
}

/** Held at a usage limit and going to continue by itself once its account resets. */
function isUsageLimitHeld(agent: Agent): boolean {
  return hasActiveUsageLimitHold({
    usageLimitHold: agent.usageLimitHold,
    quotaPausedAt: agent.quotaPausedAt,
  });
}

/** A starter told of a failure: it can act on it, has finished a turn since, or cannot act now. */
export type StarterNotice = "seen" | "handled" | "unable";

/** One of a workspace's threads, as a line under its sidebar row. */
export interface WorkspaceThreadRow {
  agentId: string;
  title: string | null;
  state: SidebarStatusKeyState;
  openQuestions: number;
  /** Since when the oldest of those questions has waited for the owner. */
  questionsSince?: string | null;
  migratedFromDev?: boolean;
  /** Done for the thread that started it, which is still there to read the result. */
  finishedForStarter?: boolean;
  /** The first sentence of what it reported, on a thread that finished for its starter. */
  resultSummary?: string;
  /** What its starter did about its failure; absent when the Host has not seen it react. */
  starterNotice?: StarterNotice;
  /**
   * When it entered its state (`thread-state-entry`): newest first within a state. Work inside a
   * state does not change it, so a working thread keeps its place.
   */
  enteredAt: Date;
  /** When the usage limit of a `quota_held` thread resets, when the provider said. */
  quotaResetsAt?: string | null;
  /** The account a `quota_held` thread waits on. */
  quotaProvider?: string | null;
  /** Set on the row of a graph's run; `agentId` is then the run's id. */
  run?: GraphRunSummary;
}

/** Holds each thread line in its place within its state while the thread works. */
const threadRowEntries = createThreadStateEntryTracker();

const NO_PENDING_ARCHIVE: ReadonlySet<string> = new Set();
const NO_THREAD_ROWS: readonly WorkspaceThreadRow[] = [];

/** Whether an agent has a pending bypass-mode safety-stop permission blocking it. */
function hasPendingSafetyStop(agent: Agent): boolean {
  return agent.pendingPermissions.some((request) => isBypassSafetyStop(request));
}

/** A sub-agent whose turn is live: it counts as work for the thread that started it. */
function isSubagentWorking(agent: Agent): boolean {
  const bucket = deriveThreadStateBucket(agent);
  return bucket === "running" || bucket === "needs_input";
}

/**
 * The thread a working sub-agent works for: the root of its chain inside its own workspace, at any
 * depth. The daemon counts such work as Working for the workspace's own mark, so the thread that
 * started it shows Working too. Parents are looked up in the whole host map: a parent can live in
 * another workspace, which is what makes its child a thread of its own.
 */
export function threadWorkedForBy<
  T extends Pick<Agent, "id" | "workspaceId" | "parentAgentId" | "archivedAt">,
>(subagent: T, agents: ReadonlyMap<string, T>): T | null {
  const seen = new Set<string>([subagent.id]);
  let current = subagent;
  while (current.parentAgentId) {
    const parent = agents.get(current.parentAgentId);
    if (!parent || parent.archivedAt || seen.has(parent.id)) break;
    if (isWorkspaceRootAgent(current, parent)) break;
    seen.add(parent.id);
    current = parent;
  }
  const currentParent = current.parentAgentId ? agents.get(current.parentAgentId) : undefined;
  return current !== subagent && isWorkspaceRootAgent(current, currentParent) ? current : null;
}

/** What other threads say about one: work or a safety stop below it, or a finish it waits for. */
interface ThreadSurroundings {
  hasWorkingSubagent: boolean;
  hasSafetyStopSubagent: boolean;
  waitsForFinish: boolean;
}

/** The state a thread is shown in, wherever it is drawn. */
function threadState(
  agent: Agent,
  { hasWorkingSubagent, hasSafetyStopSubagent, waitsForFinish }: ThreadSurroundings,
): SidebarStatusKeyState {
  const own = deriveThreadStateBucket(agent);
  let bucket = own;
  if (hasSafetyStopSubagent && own !== "needs_input") {
    bucket = "needs_input";
  } else if (hasWorkingSubagent && (own === "attention" || own === "done")) {
    bucket = "running";
  }
  const tasks = taskState(agent, waitsForFinish);
  // A thread with nothing else to show that waits on its account's reset shows the held clock.
  if (bucket === "done" && isUsageLimitHeld(agent)) return "quota_held";
  // Only an idle row gives way to a confirmed wait; running, needs-input and failed say more.
  if (tasks === "waiting" && (bucket === "attention" || bucket === "done")) return "waiting";
  // Open tasks with nothing confirmed to wake the thread. An unread result still reads as Ready.
  if (bucket === "done" && tasks === "unfinished") return "unfinished";
  return bucket;
}

function threadRow(agent: Agent, state: SidebarStatusKeyState): WorkspaceThreadRow {
  return {
    agentId: agent.id,
    title: agent.title ?? null,
    state,
    openQuestions: openQuestionCount(agent.questions),
    questionsSince: oldestOwnerWait(agent.questions),
    migratedFromDev: isMigratedFromDevAgent(agent),
    enteredAt: threadRowEntries.enteredAt(agent.id, state, agent),
    ...(state === "quota_held"
      ? { quotaResetsAt: agent.usageLimitHold?.resetsAt ?? null, quotaProvider: agent.provider }
      : {}),
  };
}

/**
 * A failure its starter was told about stays red only while nobody can act on it: a starter that
 * is archived, out of usage or stopped itself leaves it to the owner. Without the Host's word that
 * the starter was told, it stays red whatever else the Host says.
 */
function failedRowForStarted(
  row: WorkspaceThreadRow,
  agent: Agent,
  starter: Agent,
): WorkspaceThreadRow {
  if (!agent.stopSeenByParentAt) return row;
  if (agent.stopHandledByParentAt) {
    return { ...row, state: "failed_seen", starterNotice: "handled" };
  }
  const archivedAt = starter.archivedAt?.toISOString();
  return starterUnableToAct({ ...starter, archivedAt })
    ? { ...row, starterNotice: "unable" }
    : { ...row, state: "failed_seen", starterNotice: "seen" };
}

/**
 * What a thread another thread started has for the owner. A finished one whose starter is still
 * there to read it has nothing to review, a failure its starter is handling is quiet, and one that
 * says it is working but has gone quiet stands out.
 */
export function rowForStarted(
  row: WorkspaceThreadRow,
  agent: Agent,
  agents: ReadonlyMap<string, Agent>,
): WorkspaceThreadRow {
  const starter = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
  if (!starter) return row;
  if (row.state === "running") return agent.quietSince ? { ...row, state: "stalled" } : row;
  if (row.state === "failed") return failedRowForStarted(row, agent, starter);
  if (starter.archivedAt || (row.state !== "attention" && row.state !== "done")) return row;
  return {
    ...row,
    state: "done",
    finishedForStarter: true,
    resultSummary: agent.resultSummary,
  };
}

function compareThreadRows(left: WorkspaceThreadRow, right: WorkspaceThreadRow): number {
  return (
    STATUS_KEY_ORDER.indexOf(left.state) - STATUS_KEY_ORDER.indexOf(right.state) ||
    right.enteredAt.getTime() - left.enteredAt.getTime() ||
    left.agentId.localeCompare(right.agentId)
  );
}

interface ThreadIndex {
  rowsByWorkspace: ReadonlyMap<string, readonly WorkspaceThreadRow[]>;
  /** `rowsByWorkspace` as `buildOwnerThreadRows` reads it, filled in as workspaces ask for it. */
  ownerRowsByWorkspace: Map<string, readonly WorkspaceThreadRow[]>;
  /** The threads started by another thread of their own workspace, which have no row of their own. */
  helpersByWorkspace: ReadonlyMap<string, readonly WorkspaceThreadRow[]>;
  /** The state of every thread in `rowsByWorkspace`. */
  stateByThread: ReadonlyMap<string, SidebarStatusKeyState>;
  /** Threads that wait for one they started to finish. */
  waitingCreators: ReadonlySet<string>;
}

const threadIndexes = new WeakMap<ReadonlyMap<string, Agent>, ThreadIndex>();

function addToWorkspace(byWorkspace: Map<string, Agent[]>, workspaceId: string, agent: Agent) {
  const list = byWorkspace.get(workspaceId);
  if (list) list.push(agent);
  else byWorkspace.set(workspaceId, [agent]);
}

/*
 * Every workspace row in the sidebar asks for its threads: the count on the row, the lines under
 * it and the hover card; a tab asks for its thread's state. Building rows per workspace walked the
 * host's whole agent map once per asker whenever any agent changed, so a title edit cost one walk
 * for each of them. Walk the map once and keep every workspace's rows until the store replaces the
 * map; the weak key drops a replaced host's rows with its map.
 *
 * Pending archives are left out of the index on purpose. Each asker holds its own pending set,
 * so keying on it would rebuild the index per asker; `buildWorkspaceThreadRows` filters instead.
 */
function threadIndexOf(agents: ReadonlyMap<string, Agent>): ThreadIndex {
  const cached = threadIndexes.get(agents);
  if (cached) return cached;
  const threads = new Map<string, Agent[]>();
  const helpers = new Map<string, Agent[]>();
  const workingSubagents: Agent[] = [];
  const safetyStopSubagents: Agent[] = [];
  const waitingCreators = new Set<string>();
  for (const agent of agents.values()) {
    if (!isInLiveList(agent)) continue;
    // A watched child confirms its creator waits for it to finish, even from another workspace.
    if (agent.permissionWatchedByCreator === true && agent.createdByAgentId) {
      waitingCreators.add(agent.createdByAgentId);
    }
    if (!agent.workspaceId) continue;
    const parentAgent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
    if (isWorkspaceRootAgent(agent, parentAgent)) {
      addToWorkspace(threads, agent.workspaceId, agent);
    } else {
      addToWorkspace(helpers, agent.workspaceId, agent);
    }
    if (agent.parentAgentId) {
      if (hasPendingSafetyStop(agent)) safetyStopSubagents.push(agent);
      else if (isSubagentWorking(agent)) workingSubagents.push(agent);
    }
  }
  const withWorkingSubagents = new Set<string>();
  for (const subagent of workingSubagents) {
    const thread = threadWorkedForBy(subagent, agents);
    // Work counts for a thread of the sub-agent's own workspace only.
    if (thread && thread.workspaceId === subagent.workspaceId) withWorkingSubagents.add(thread.id);
  }
  const withSafetyStopSubagents = new Set<string>();
  for (const subagent of safetyStopSubagents) {
    const thread = threadWorkedForBy(subagent, agents);
    if (thread && thread.workspaceId === subagent.workspaceId) {
      withSafetyStopSubagents.add(thread.id);
    }
  }
  const rowsByWorkspace = new Map<string, readonly WorkspaceThreadRow[]>();
  const stateByThread = new Map<string, SidebarStatusKeyState>();
  for (const [workspaceId, workspaceThreads] of threads) {
    const rows = workspaceThreads.map((agent) => {
      const state = threadState(agent, {
        hasWorkingSubagent: withWorkingSubagents.has(agent.id),
        hasSafetyStopSubagent: withSafetyStopSubagents.has(agent.id),
        waitsForFinish: waitingCreators.has(agent.id),
      });
      stateByThread.set(agent.id, state);
      return threadRow(agent, state);
    });
    rowsByWorkspace.set(workspaceId, rows.sort(compareThreadRows));
  }
  // A helper's row shows its own state: the threads under it have rows of their own beside it.
  const helpersByWorkspace = new Map<string, readonly WorkspaceThreadRow[]>();
  for (const [workspaceId, workspaceHelpers] of helpers) {
    const rows = workspaceHelpers.map((agent) =>
      threadRow(
        agent,
        threadState(agent, {
          hasWorkingSubagent: false,
          hasSafetyStopSubagent: false,
          waitsForFinish: waitingCreators.has(agent.id),
        }),
      ),
    );
    helpersByWorkspace.set(workspaceId, rows.sort(compareThreadRows));
  }
  const index = {
    rowsByWorkspace,
    ownerRowsByWorkspace: new Map(),
    helpersByWorkspace,
    stateByThread,
    waitingCreators,
  };
  threadIndexes.set(agents, index);
  return index;
}

/**
 * The state one thread is shown in outside its sidebar line: its tab, the command palette, the
 * link to a parent. It is the line's own state. A sub-agent, whose line shows its own state alone,
 * and a thread without a line follow the same rule by themselves. `isTurnActive` covers a message
 * on its way, before the host reports the turn.
 */
export function threadStatusState(
  agents: ReadonlyMap<string, Agent>,
  agent: Agent,
  isTurnActive = false,
): SidebarStatusKeyState {
  const index = threadIndexOf(agents);
  const state =
    index.stateByThread.get(agent.id) ??
    threadState(agent, {
      hasWorkingSubagent: false,
      hasSafetyStopSubagent: false,
      waitsForFinish: index.waitingCreators.has(agent.id),
    });
  return isTurnActive && state !== "needs_input" ? deriveThreadStateBucket(agent, true) : state;
}

/**
 * A workspace's own threads (unarchived, not subagents of a thread in the same workspace), each in
 * its own state, or Working while a sub-agent of it in the same workspace works. Need decides the
 * order (the hover key's order), then the newest first, the same rule every status list follows.
 * The rows come from one walk of the host's agents shared by every workspace; treat them as
 * read-only.
 */
export function buildWorkspaceThreadRows(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
  pendingArchive: ReadonlySet<string> = NO_PENDING_ARCHIVE,
): readonly WorkspaceThreadRow[] {
  const rows = threadIndexOf(agents).rowsByWorkspace.get(workspaceId) ?? NO_THREAD_ROWS;
  if (pendingArchive.size === 0) return rows;
  return rows.filter((row) => !pendingArchive.has(row.agentId));
}

/**
 * The same threads, by what each has for the owner: one another thread started reads Done once it
 * finished, because its starter reads the result.
 */
function buildOwnerThreadRows(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
  pendingArchive: ReadonlySet<string> = NO_PENDING_ARCHIVE,
): readonly WorkspaceThreadRow[] {
  const { rowsByWorkspace, ownerRowsByWorkspace } = threadIndexOf(agents);
  let rows = ownerRowsByWorkspace.get(workspaceId);
  if (!rows) {
    rows = (rowsByWorkspace.get(workspaceId) ?? NO_THREAD_ROWS)
      .map((row) => {
        const agent = agents.get(row.agentId);
        return agent ? rowForStarted(row, agent, agents) : row;
      })
      .sort(compareThreadRows);
    ownerRowsByWorkspace.set(workspaceId, rows);
  }
  if (pendingArchive.size === 0) return rows;
  return rows.filter((row) => !pendingArchive.has(row.agentId));
}

/** The rows a list draws: by what each thread has for the owner, or by its own state alone. */
export function threadRowBuilder(startedThreadsReadDone: boolean | undefined) {
  return startedThreadsReadDone ? buildOwnerThreadRows : buildWorkspaceThreadRows;
}

/**
 * The threads of a workspace that another thread of the same workspace started, each in its own
 * state. They are not the workspace's own threads; a list that draws them puts each under the
 * thread that started it. Read-only, from the same walk as `buildWorkspaceThreadRows`.
 */
export function buildWorkspaceHelperRows(
  agents: ReadonlyMap<string, Agent>,
  workspaceId: string,
  pendingArchive: ReadonlySet<string> = NO_PENDING_ARCHIVE,
): readonly WorkspaceThreadRow[] {
  const rows = threadIndexOf(agents).helpersByWorkspace.get(workspaceId) ?? NO_THREAD_ROWS;
  if (pendingArchive.size === 0) return rows;
  return rows.filter((row) => !pendingArchive.has(row.agentId));
}

/**
 * Whether two row lists show the same thing. Rows are rebuilt whenever any agent on the host
 * changes; a subscriber that keeps its previous list while this holds does not re-render for a
 * change in another workspace. Dates compare by value: an unchanged thread gets a new row object
 * but the same instant.
 */
export function sameWorkspaceThreadRows(
  left: readonly WorkspaceThreadRow[],
  right: readonly WorkspaceThreadRow[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((row, index) => {
    const other = right[index];
    return (
      row.agentId === other.agentId &&
      row.title === other.title &&
      row.state === other.state &&
      Boolean(row.finishedForStarter) === Boolean(other.finishedForStarter) &&
      row.resultSummary === other.resultSummary &&
      row.starterNotice === other.starterNotice &&
      row.openQuestions === other.openQuestions &&
      row.questionsSince === other.questionsSince &&
      Boolean(row.migratedFromDev) === Boolean(other.migratedFromDev) &&
      row.enteredAt.getTime() === other.enteredAt.getTime() &&
      row.quotaResetsAt === other.quotaResetsAt &&
      row.quotaProvider === other.quotaProvider
    );
  });
}

interface WorkspaceActivityCandidate {
  workspaceId: string;
  activity: WorkspaceAgentActivity;
}

function workspaceActivityCandidate(
  agent: Agent,
  agents: ReadonlyMap<string, Agent>,
  factoryIssues: ReadonlyMap<string, WorkspaceFactoryIssue | null>,
  finishedForStarters: ReadonlyMap<string, boolean>,
): WorkspaceActivityCandidate | null {
  if (agent.archivedAt || !agent.workspaceId) return null;
  const parentAgent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
  const isRoot = isWorkspaceRootAgent(agent, parentAgent);
  const hasSafetyStop = hasPendingSafetyStop(agent);
  if (!isRoot && !hasSafetyStop) return null;

  const enteredAt = agent.attentionTimestamp ?? agent.updatedAt;
  const status = hasSafetyStop ? "needs_input" : deriveThreadStateBucket(agent);
  const factoryIssue = factoryIssues.get(agent.workspaceId) ?? undefined;
  return {
    workspaceId: agent.workspaceId,
    activity: {
      agentId: agent.id,
      status,
      enteredAt,
      ...(factoryIssue ? { factoryIssue } : {}),
      ...(finishedForStarters.get(agent.workspaceId) ? { finishedForStarters: true } : {}),
    },
  };
}

function recordWorkspaceActivityCandidate(
  candidate: WorkspaceActivityCandidate,
  activityByWorkspaceId: Map<string, WorkspaceAgentActivity>,
  latestActivityAtByWorkspaceId: Map<string, Date>,
  needsInputAtByWorkspaceId: Map<string, Date>,
): void {
  const { workspaceId, activity } = candidate;
  const enteredAt = activity.enteredAt;
  if (!enteredAt) return;

  if (activity.status === "needs_input") {
    const latestNeedsInputAt = needsInputAtByWorkspaceId.get(workspaceId);
    if (latestNeedsInputAt && enteredAt <= latestNeedsInputAt) return;
    needsInputAtByWorkspaceId.set(workspaceId, enteredAt);
    activityByWorkspaceId.set(workspaceId, activity);
    return;
  }

  if (needsInputAtByWorkspaceId.has(workspaceId)) return;
  const latestActivityAt = latestActivityAtByWorkspaceId.get(workspaceId);
  if (latestActivityAt && enteredAt <= latestActivityAt) return;
  latestActivityAtByWorkspaceId.set(workspaceId, enteredAt);
  activityByWorkspaceId.set(workspaceId, activity);
}

export function buildWorkspaceAgentActivityIndex(
  agents: ReadonlyMap<string, Agent>,
  previous?: ReadonlyMap<string, WorkspaceAgentActivity>,
): Map<string, WorkspaceAgentActivity> {
  const activityByWorkspaceId = new Map<string, WorkspaceAgentActivity>();
  const latestActivityAtByWorkspaceId = new Map<string, Date>();
  const needsInputAtByWorkspaceId = new Map<string, Date>();
  const factoryIssues = factoryIssuesByWorkspace(agents);
  const finishedForStarters = finishedForStartersByWorkspace(agents);

  for (const agent of agents.values()) {
    const candidate = workspaceActivityCandidate(agent, agents, factoryIssues, finishedForStarters);
    if (!candidate) continue;
    recordWorkspaceActivityCandidate(
      candidate,
      activityByWorkspaceId,
      latestActivityAtByWorkspaceId,
      needsInputAtByWorkspaceId,
    );
  }

  for (const [workspaceId, activity] of activityByWorkspaceId) {
    const previousActivity = previous?.get(workspaceId);
    if (previousActivity && isSameActivity(previousActivity, activity)) {
      activityByWorkspaceId.set(workspaceId, previousActivity);
    }
  }

  if (previous && areWorkspaceAgentActivityIndexesIdentical(previous, activityByWorkspaceId)) {
    return previous instanceof Map ? previous : new Map(previous);
  }
  return activityByWorkspaceId;
}

/** Same agent, status, Factory issue and readers: the previous object can be kept for identity. */
function isSameActivity(previous: WorkspaceAgentActivity, next: WorkspaceAgentActivity): boolean {
  return (
    previous.agentId === next.agentId &&
    previous.status === next.status &&
    previous.finishedForStarters === next.finishedForStarters &&
    previous.factoryIssue?.issue === next.factoryIssue?.issue &&
    previous.factoryIssue?.installation === next.factoryIssue?.installation
  );
}

function areWorkspaceAgentActivityIndexesIdentical(
  previous: ReadonlyMap<string, WorkspaceAgentActivity>,
  next: ReadonlyMap<string, WorkspaceAgentActivity>,
): boolean {
  if (previous.size !== next.size) {
    return false;
  }
  for (const [workspaceId, activity] of next) {
    if (previous.get(workspaceId) !== activity) {
      return false;
    }
  }
  return true;
}
