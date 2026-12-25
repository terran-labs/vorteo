import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { getParentAddressFromLabels, hasOpenAgentTab } from "@getpaseo/protocol/agent-labels";
import { hasActiveUsageLimitHold } from "@getpaseo/protocol/usage-limit";
import { countOpenQuestions, hasRecordedWait } from "@getpaseo/protocol/worker-finish";
import { useCallback, useEffect, useMemo } from "react";
import { toArchiveKey, usePendingArchiveAgentKeys } from "@/hooks/use-archive-agent";
import equal from "fast-deep-equal";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { refreshProviderSubagents, useProviderSubagentStore } from "./provider-store";
import { managedWorkerGroup, managedWorkerHold, type ManagedWorkerFacts } from "./row-group";
import type { ManagedSubagentLookup } from "./archive-finished";
import { taskState, type TaskState } from "@/task-checklist/review-wait";
import type { AgentProfile, ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";
import { presetNickname } from "@/agent-profiles/nickname";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";
import { deriveWorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import { isPostponed } from "@/open-questions/model";

export interface PaseoSubagentRow {
  kind: "paseo";
  address: AgentAddress;
  id: Agent["id"];
  provider: Agent["provider"];
  title: Agent["title"];
  /** Managed agents have a real title, so the union's task line is always absent for them. */
  description: null;
  subtitle: string | null;
  /** Latest reported token and cost usage, shown in the row's details tooltip. */
  usage?: Agent["lastUsage"] | null;
  status: Agent["status"];
  turn: Agent["turn"];
  requiresAttention: Agent["requiresAttention"];
  /** Permission prompts the worker is stopped on; its turn stays open while it waits. */
  pendingPermissionCount?: number;
  /** Set when its last turn failed; it survives the release of an idle session. */
  lastError?: string | null;
  /** Open questions in the question box, waiting for the owner. */
  openQuestionCount?: number;
  /** Something on its record will wake it: a blocked or review item, a usage hold, a goal. */
  recordedWait?: boolean;
  /** Its checklist's state, by the thread rule (`taskState`). */
  taskState?: TaskState;
  /** Concise reason why this worker is waiting (shown in the row tooltip). */
  waitReason?: string | null;
  usageLimitHeld?: boolean;
  /** A worker it started, which archiving it would take along, is not finished. */
  unfinishedBelow?: boolean;
  /** A worker it started, which archiving it would take along, is still running or needs input. */
  hasRunningBelow?: boolean;
  /** Set when its host does not advertise `finishedWorkerArchive`: main's rule judges it. */
  mainFinishRule?: boolean;
  createdAt: Agent["createdAt"];
  /** When the worker last did something: for a stopped worker, when it entered its state. */
  lastActivityAt?: Agent["lastActivityAt"] | null;
  /** When the worker last received a message; it changes with each new run, even in one state. */
  lastUserMessageAt?: Agent["lastUserMessageAt"];
  /**
   * False for a thread listed because it shares the workspace, not because this thread started
   * it. It opens from the row, but it is not this thread's to detach, archive or clear.
   */
  ownWorker?: boolean;
  /** The thread the card is shown in. It is listed so the card names every thread. */
  current?: boolean;
}

export interface ProviderSubagentRow {
  kind: "provider";
  id: string;
  parentAgentId: string;
  provider: ProviderSubagentDescriptorPayload["provider"];
  // `title` is the subagent type ("Explore", "general-purpose") and repeats across a fan-out;
  // `description` is the task it was given. Both are carried so presentation can choose which
  // one names the row — collapsing them here is what makes every row read alike.
  title: string | null;
  description: string | null;
  /** Compact provider-owned context. The app displays it without interpreting its contents. */
  subtitle: string | null;
  status: ProviderSubagentDescriptorPayload["status"];
  requiresAttention: boolean;
  /** Set when its host does not advertise `finishedWorkerArchive`: main's rule judges it. */
  mainFinishRule?: boolean;
  createdAt: Date;
  /** When the provider last reported a change to it. */
  updatedAt?: Date;
}

export type SubagentRow = PaseoSubagentRow | ProviderSubagentRow;

/** Open turns are authoritative for managed workers, including turns waiting for input. */
export function isActiveSubagent(row: SubagentRow): boolean {
  return row.kind === "paseo" ? row.turn.phase === "open" : row.status === "running";
}

type SessionStoreSnapshot = ReturnType<typeof useSessionStore.getState>;
type ProviderSubagentStoreSnapshot = ReturnType<typeof useProviderSubagentStore.getState>;

interface SelectSubagentsParams {
  serverId: string;
  parentAgentId: string;
  /** Select children of this provider subagent instead of children of the managed agent. */
  providerParentSubagentId?: string;
  /** Also list the other threads of the parent's workspace (the Threads card). */
  includeWorkspaceThreads?: boolean;
}

const EMPTY_SUBAGENT_ROWS: SubagentRow[] = [];
const EMPTY_PROVIDER_SUBAGENT_ROWS: ProviderSubagentRow[] = [];

/** The unarchived managed children of a parent, by the parent's host and thread. */
type ChildIndex = (parentServerId: string, parentAgentId: string) => readonly Agent[];

function parentKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

/**
 * Children across every connected host, leaving out those whose archive is pending. It reads
 * each host's cached child index, so repeated lookups do not walk an unchanged agents map.
 */
function buildChildIndex(
  state: SessionStoreSnapshot,
  pendingArchiveIds: ReadonlySet<string>,
): ChildIndex {
  return (parentServerId, parentAgentId) => {
    const children: Agent[] = [];
    for (const serverId in state.sessions) {
      const params = { serverId: parentServerId, parentAgentId };
      for (const agent of childAgentsInSession(state.sessions[serverId].agents, serverId, params)) {
        if (!pendingArchiveIds.has(`${serverId}:${agent.id}`)) children.push(agent);
      }
    }
    return children;
  };
}

function describeOwnWaitReason(agent: Agent): string | null {
  if (agent.triageQuestions?.some((question) => question.status === "open")) {
    return "supervisor review";
  }
  const blocked = (agent.tasks ?? []).some((task) => !task.completed && task.status === "blocked");
  if (blocked) return "blocked task";
  const inReview = (agent.tasks ?? []).some((task) => !task.completed && task.status === "review");
  if (inReview) return "waiting for review";
  const undeliveredAnswer = !agent.isSummary
    ? (agent.questions ?? []).some(
        (question) => question.status === "answered" && !question.answerDeliveredAt,
      )
    : false;
  if (undeliveredAnswer) return "delivering answer";
  if (agent.questions?.some((question) => question.status === "open" && isPostponed(question))) {
    return "postponed question";
  }
  if (hasActiveUsageLimitHold(agent)) return "usage limit";
  const goal = agent.goalState?.goal?.status;
  if (goal === "usageLimited") return "usage limit";
  if (goal === "active") return "active goal";
  return null;
}

function ownWorkerFacts(agent: Agent): ManagedWorkerFacts {
  const usageLimitHeld = hasActiveUsageLimitHold(agent);
  const recordedWait = hasRecordedWait({
    status: agent.status,
    turnOpen: agent.turn.phase === "open",
    pendingPermissionCount: agent.pendingPermissions.length,
    // A summary leaves answered questions out and the merge keeps an older copy, so an
    // answer's delivery is read only from a full snapshot. The daemon checks it on archive.
    // Open ones are current there, and one the owner postponed keeps its worker waiting.
    questions: agent.isSummary
      ? agent.questions?.filter((question) => question.status === "open")
      : agent.questions,
    triageQuestions: agent.triageQuestions,
    tasks: agent.tasks,
    usageLimitHold: agent.usageLimitHold,
    quotaPausedAt: agent.quotaPausedAt,
    goalState: agent.goalState,
  });
  const tasks = taskState(agent);
  return {
    status: agent.status,
    turn: agent.turn,
    lastError: agent.lastError,
    pendingPermissionCount: agent.pendingPermissions.length,
    openQuestionCount: countOpenQuestions(agent.questions),
    recordedWait,
    ...(tasks ? { taskState: tasks } : {}),
    ...(usageLimitHeld ? { usageLimitHeld } : {}),
    waitReason: recordedWait ? describeOwnWaitReason(agent) : null,
  };
}

interface DescendantWorkerState {
  unfinishedBelow: boolean;
  hasRunningBelow: boolean;
}

/**
 * Inspects workers that an archive of `root` would take, at any depth. The daemon's cascade
 * detaches, rather than archives, a child in another workspace or with an open tab, so such a
 * child and the workers below it are not part of the archive.
 */
function inspectWorkersBelow(
  index: ChildIndex,
  root: Pick<Agent, "serverId" | "id" | "workspaceId">,
): DescendantWorkerState {
  const seen = new Set<string>([parentKey(root.serverId, root.id)]);
  const childrenOf = (parent: Pick<Agent, "serverId" | "id" | "workspaceId">) =>
    index(parent.serverId, parent.id).filter(
      (child) =>
        !hasOpenAgentTab(child.labels) &&
        (parent.workspaceId === undefined ||
          child.workspaceId === undefined ||
          parent.workspaceId === child.workspaceId),
    );
  const pending = childrenOf(root);
  let unfinishedBelow = false;
  let hasRunningBelow = false;
  while (pending.length > 0) {
    const agent = pending.shift()!;
    const key = parentKey(agent.serverId, agent.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const facts = ownWorkerFacts(agent);
    if (managedWorkerGroup(facts) !== "finished") unfinishedBelow = true;
    const hold = managedWorkerHold(facts);
    if (hold === "working" || hold === "needs_you") {
      hasRunningBelow = true;
      return { unfinishedBelow: true, hasRunningBelow: true };
    }
    pending.push(...childrenOf(agent));
  }
  return { unfinishedBelow, hasRunningBelow };
}

function resolveWaitReason(
  ownReason: string | null | undefined,
  below: DescendantWorkerState,
): string | null {
  if (ownReason) return ownReason;
  if (below.hasRunningBelow) return "active sub-agents";
  if (below.unfinishedBelow) return "unfinished sub-agents";
  return null;
}

// COMPAT(finishedWorkerArchive): added in Unreleased after 26.12.1006. A host without it keeps
// main's Clear finished: main's rule and main's plain archive.
export function hostLacksFinishRule(state: SessionStoreSnapshot, serverId: string): boolean {
  return state.sessions[serverId]?.serverInfo?.features?.finishedWorkerArchive !== true;
}

function finishRuleMark(state: SessionStoreSnapshot, serverId: string) {
  return hostLacksFinishRule(state, serverId) ? { mainFinishRule: true } : {};
}

/**
 * Clear finished's view of one worker in the store now. A local archive time counts as confirmed
 * only when no individual archive of that thread is still pending: that archive writes the time
 * before its host answers and takes it back if the host refuses, so until then the worker is
 * treated as unsettled ("missing") and its host is asked.
 */
export function selectManagedSubagentLookup(
  state: SessionStoreSnapshot,
  address: AgentAddress,
  parent: AgentAddress,
  pendingArchive: Readonly<Record<string, unknown>>,
): ManagedSubagentLookup {
  const agent = state.sessions[address.serverId]?.agents.get(address.agentId);
  if (!agent) return "missing";
  if (agent.archivedAt) {
    return pendingArchive[toArchiveKey(address)] ? "missing" : "archived";
  }
  const current = getParentAddressFromLabels(agent.labels, address.serverId);
  if (current?.serverId !== parent.serverId || current.agentId !== parent.agentId) return "moved";
  return selectManagedWorkerFacts(state, agent);
}

/** A managed worker's facts for Clear finished's rule, read from the store now. */
export function selectManagedWorkerFacts(
  state: SessionStoreSnapshot,
  agent: Agent,
): ManagedWorkerFacts {
  const own = ownWorkerFacts(agent);
  const below = inspectWorkersBelow(buildChildIndex(state, new Set()), agent);
  return {
    ...own,
    ...below,
    waitReason: resolveWaitReason(own.waitReason, below),
    ...finishRuleMark(state, agent.serverId),
  };
}

function toSubagentRow(
  state: SessionStoreSnapshot,
  agent: Agent,
  profiles: readonly AgentProfile[],
  index: ChildIndex,
): PaseoSubagentRow {
  const definition = profiles.find((profile) => profile.id === agent.profile?.id);
  const profileCode = agent.profile
    ? presetNickname({ name: agent.profile.name, nickname: definition?.nickname })
    : "No profile";
  const model = agent.runtimeInfo?.model ?? agent.model ?? "Model not reported";
  const effort = agent.runtimeInfo?.thinkingOptionId ?? agent.thinkingOptionId;
  const subtitle = [profileCode, model, effort].filter(Boolean).join(" · ");
  const own = ownWorkerFacts(agent);
  const below = inspectWorkersBelow(index, agent);
  return {
    kind: "paseo",
    address: { serverId: agent.serverId, agentId: agent.id },
    id: agent.id,
    provider: agent.provider,
    title: agent.title,
    description: null,
    subtitle,
    usage: agent.lastUsage ?? null,
    requiresAttention: agent.requiresAttention,
    ...own,
    lastError: agent.lastError ?? null,
    ...below,
    waitReason: resolveWaitReason(own.waitReason, below),
    ...finishRuleMark(state, agent.serverId),
    createdAt: agent.createdAt,
    lastActivityAt: agent.lastActivityAt,
    lastUserMessageAt: agent.lastUserMessageAt,
  };
}

type ChildrenByParent = ReadonlyMap<string, ReadonlyMap<string, readonly Agent[]>>;

const EMPTY_CHILD_AGENTS: readonly Agent[] = [];
const childIndexes = new WeakMap<
  ReadonlyMap<string, Agent>,
  { serverId: string; byParent: ChildrenByParent }
>();

// Parent server → parent agent → unarchived children, built once per agents map. The store
// replaces the map whenever an agent changes, so every lookup until then skips the label parse.
function getChildIndex(agents: ReadonlyMap<string, Agent>, serverId: string): ChildrenByParent {
  const cached = childIndexes.get(agents);
  if (cached?.serverId === serverId) return cached.byParent;
  const byParent = new Map<string, Map<string, Agent[]>>();
  for (const agent of agents.values()) {
    if (agent.archivedAt) continue;
    const parent = getParentAddressFromLabels(agent.labels, serverId);
    if (!parent) continue;
    let byAgent = byParent.get(parent.serverId);
    if (!byAgent) {
      byAgent = new Map();
      byParent.set(parent.serverId, byAgent);
    }
    const children = byAgent.get(parent.agentId);
    if (children) children.push(agent);
    else byAgent.set(parent.agentId, [agent]);
  }
  childIndexes.set(agents, { serverId, byParent });
  return byParent;
}

function childAgentsInSession(
  agents: ReadonlyMap<string, Agent>,
  serverId: string,
  params: SelectSubagentsParams,
): readonly Agent[] {
  return (
    getChildIndex(agents, serverId).get(params.serverId)?.get(params.parentAgentId) ??
    EMPTY_CHILD_AGENTS
  );
}

export function selectSubagentsForParent(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
  profiles: readonly AgentProfile[] = [],
): SubagentRow[] {
  const index = buildChildIndex(state, pendingArchiveIds);
  const children = index(params.serverId, params.parentAgentId);
  const others = params.includeWorkspaceThreads
    ? otherWorkspaceThreads(state, params, children, pendingArchiveIds)
    : EMPTY_CHILD_AGENTS;
  if (children.length === 0 && others.length === 0) {
    // Only the open thread, at most: the card stays hidden.
    return EMPTY_SUBAGENT_ROWS;
  }
  const rows: SubagentRow[] = children.map((agent) => toSubagentRow(state, agent, profiles, index));
  for (const agent of others) {
    rows.push({ ...toSubagentRow(state, agent, profiles, index), ownWorker: false });
  }
  if (params.includeWorkspaceThreads) {
    // The Threads card names every thread of the workspace, the open one included, so it reads
    // the same from any of them. A workspace with a single thread has nothing to list.
    const open = state.sessions[params.serverId]?.agents.get(params.parentAgentId);
    if (open && !open.archivedAt) {
      rows.push({
        ...toSubagentRow(state, open, profiles, index),
        ownWorker: false,
        current: true,
      });
    }
    if (rows.length < 2) return EMPTY_SUBAGENT_ROWS;
  }

  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

/**
 * The other unarchived threads of the parent's workspace: every thread the workspace shows as
 * its own (run there, or grouped under it), except the parent itself and its own workers, which
 * are already listed. Read from the parent's host only, where the workspace lives.
 */
function otherWorkspaceThreads(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  children: readonly Agent[],
  pendingArchiveIds: ReadonlySet<string>,
): readonly Agent[] {
  const session = state.sessions[params.serverId];
  const parent = session?.agents.get(params.parentAgentId);
  if (!session || !parent?.workspaceId) return EMPTY_CHILD_AGENTS;
  const { activeAgentIds } = deriveWorkspaceAgentVisibility({
    sessionAgents: session.agents,
    workspaceId: parent.workspaceId,
    workspaces: session.workspaces,
  });
  const listed = new Set(children.map((child) => parentKey(child.serverId, child.id)));
  const others: Agent[] = [];
  for (const agentId of activeAgentIds) {
    if (agentId === params.parentAgentId) continue;
    const key = parentKey(params.serverId, agentId);
    if (listed.has(key) || pendingArchiveIds.has(key)) continue;
    const agent = session.agents.get(agentId);
    if (agent) others.push(agent);
  }
  return others;
}

/** Managed children of the parent that `isActiveSubagent` would count, without building rows. */
export function countActiveSubagentsForParent(
  state: SessionStoreSnapshot,
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const serverId in state.sessions) {
    for (const agent of childAgentsInSession(state.sessions[serverId].agents, serverId, params)) {
      if (agent.turn.phase !== "open") continue;
      if (pendingArchiveIds.size > 0 && pendingArchiveIds.has(`${serverId}:${agent.id}`)) continue;
      count += 1;
    }
  }
  return count;
}

/**
 * Working managed subagents of the given parents, as the sidebar badge counts them. The pending
 * archive state is keyed `<serverId>:<agentId>`, the key the count checks, so a child whose
 * archive is pending leaves the count at once.
 */
export function countActiveManagedSubagents(
  state: SessionStoreSnapshot,
  serverId: string,
  parentAgentIds: readonly string[],
  pendingArchive: Readonly<Record<string, unknown>>,
): number {
  const pendingKeys = new Set(Object.keys(pendingArchive));
  let count = 0;
  for (const parentAgentId of parentAgentIds)
    count += countActiveSubagentsForParent(state, { serverId, parentAgentId }, pendingKeys);
  return count;
}

/**
 * Keeps the previous object of every row that reads the same, and the previous array when all of
 * them do, so a change to one thread reaches only that thread's row.
 */
function keepUnchangedRows(previous: SubagentRow[], rows: SubagentRow[]): SubagentRow[] {
  const keyOf = (row: SubagentRow) =>
    row.kind === "paseo" ? parentKey(row.address.serverId, row.id) : row.id;
  const byKey = new Map(previous.map((row) => [keyOf(row), row]));
  const kept = rows.map((row) => {
    const before = byKey.get(keyOf(row));
    return before && equal(before, row) ? before : row;
  });
  const unchanged =
    kept.length === previous.length && kept.every((row, index) => row === previous[index]);
  return unchanged ? previous : kept;
}

// Session-store selectors run on every store update, including every stream tick, which
// leaves the agent map untouched. Reuse the previous rows until the map changes, and keep
// every row that a recompute leaves equal. Off screen the last rows stand until the card is
// shown again, since every kept conversation would otherwise rebuild its list on each update.
export function createSubagentsForParentSelector(
  params: SelectSubagentsParams,
  pendingArchiveIds: ReadonlySet<string>,
  profiles: readonly AgentProfile[] = [],
): (state: SessionStoreSnapshot, onScreen?: boolean) => SubagentRow[] {
  let previousAgents: Array<[string, Map<string, Agent>, boolean]> = [];
  let previousWorkspaces: unknown = undefined;
  let previousRows: SubagentRow[] | null = null;

  return (state, onScreen = true) => {
    if (!onScreen && previousRows) return previousRows;
    // A host's finish rule decides the rows' groups, so a change to it alone recomputes them.
    const agents = Object.entries(state.sessions).map(
      ([serverId, session]) =>
        [serverId, session.agents, hostLacksFinishRule(state, serverId)] as [
          string,
          Map<string, Agent>,
          boolean,
        ],
    );
    // Workspace grouping decides which threads the workspace shows as its own.
    const workspaces = params.includeWorkspaceThreads
      ? state.sessions[params.serverId]?.workspaces
      : undefined;
    if (
      previousRows &&
      workspaces === previousWorkspaces &&
      agents.length === previousAgents.length &&
      agents.every(
        ([serverId, map, mainRule], index) =>
          previousAgents[index]?.[0] === serverId &&
          previousAgents[index]?.[1] === map &&
          previousAgents[index]?.[2] === mainRule,
      )
    ) {
      return previousRows;
    }

    const rows = selectSubagentsForParent(state, params, pendingArchiveIds, profiles);
    previousAgents = agents;
    previousWorkspaces = workspaces;
    previousRows = previousRows ? keepUnchangedRows(previousRows, rows) : rows;
    return previousRows;
  };
}

export function selectProviderSubagentsForParent(
  state: ProviderSubagentStoreSnapshot,
  params: SelectSubagentsParams,
  supported: boolean,
  nestingSupported = false,
): ProviderSubagentRow[] {
  if (!supported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  if (params.providerParentSubagentId && !nestingSupported) return EMPTY_PROVIDER_SUBAGENT_ROWS;
  const rows: ProviderSubagentRow[] = [];
  const prefix = `${params.serverId}\0${params.parentAgentId}\0`;
  for (const [key, subagent] of state.descriptors) {
    if (!key.startsWith(prefix) || state.hiddenFromTrack.has(key)) continue;
    if (
      nestingSupported &&
      (subagent.parentSubagentId ?? null) !== (params.providerParentSubagentId ?? null)
    ) {
      continue;
    }
    rows.push({
      kind: "provider",
      id: subagent.id,
      parentAgentId: subagent.parentAgentId,
      provider: subagent.provider,
      title: subagent.title,
      description: subagent.description,
      subtitle: subagent.subtitle ?? "Model not reported",
      status: subagent.status,
      requiresAttention: subagent.status === "failed",
      createdAt: new Date(subagent.createdAt),
      updatedAt: new Date(subagent.updatedAt),
    });
  }
  rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return rows;
}

type ProviderActiveCounts = ReadonlyMap<string, number>;

interface ProviderActiveCountCache {
  hiddenFromTrack: ProviderSubagentStoreSnapshot["hiddenFromTrack"];
  /** Every running child counts under its managed parent: hosts without nesting list them flat. */
  flat?: ProviderActiveCounts;
  /** Only running children directly beneath the managed parent count. */
  topLevel?: ProviderActiveCounts;
}

const providerActiveCounts = new WeakMap<
  ProviderSubagentStoreSnapshot["descriptors"],
  ProviderActiveCountCache
>();

function buildProviderActiveCounts(
  state: ProviderSubagentStoreSnapshot,
  topLevelOnly: boolean,
): ProviderActiveCounts {
  const counts = new Map<string, number>();
  for (const [key, subagent] of state.descriptors) {
    if (subagent.status !== "running" || state.hiddenFromTrack.has(key)) continue;
    if (topLevelOnly && (subagent.parentSubagentId ?? null) !== null) continue;
    // A descriptor's key ends with its own id; what precedes it is the parent prefix that
    // `selectProviderSubagentsForParent` matches.
    const parent = key.slice(0, key.length - subagent.id.length);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  return counts;
}

/**
 * Running provider children the parent's track would list, as
 * `selectProviderSubagentsForParent(...).filter(isActiveSubagent).length` without its rows.
 *
 * A sidebar badge needs a number for every parent of every workspace row, and this selector runs
 * on each provider-store write, including every child timeline event. Building dated, sorted
 * rows per parent to count them walked all descriptors once per parent each time. Count every
 * parent in one walk instead, kept until the descriptors or the hidden set are replaced; the
 * store replaces both maps on change, and timeline writes leave them alone. Hidden children and
 * nesting decide which children count even when the descriptors are the same, so the hidden set
 * and the host's nesting support are part of the cache.
 */
export function countActiveProviderSubagentsForParent(
  state: ProviderSubagentStoreSnapshot,
  params: Pick<SelectSubagentsParams, "serverId" | "parentAgentId">,
  supported: boolean,
  nestingSupported = false,
): number {
  if (!supported) return 0;
  const cached = providerActiveCounts.get(state.descriptors);
  const cache: ProviderActiveCountCache =
    cached && cached.hiddenFromTrack === state.hiddenFromTrack
      ? cached
      : { hiddenFromTrack: state.hiddenFromTrack };
  if (cache !== cached) providerActiveCounts.set(state.descriptors, cache);
  let counts = nestingSupported ? cache.topLevel : cache.flat;
  if (!counts) {
    counts = buildProviderActiveCounts(state, nestingSupported);
    if (nestingSupported) cache.topLevel = counts;
    else cache.flat = counts;
  }
  return counts.get(`${params.serverId}\0${params.parentAgentId}\0`) ?? 0;
}

/**
 * Lists the parent's provider children once the host is connected and supports them. The store
 * they land in is shared, so a caller that only needs the request made can use this without
 * subscribing to the rows.
 */
export function useProviderSubagentsRefresh(serverId: string, parentAgentId: string): boolean {
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSubagents === true,
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);

  useEffect(() => {
    if (!client || !supported) return;
    void refreshProviderSubagents(client, serverId, parentAgentId).catch(() => undefined);
  }, [client, parentAgentId, serverId, supported]);

  return supported;
}

export function useSubagentsForParent(params: SelectSubagentsParams): SubagentRow[] {
  const { profiles, legacyProfiles } = useAgentProfiles(params.serverId);
  const profileDefinitions = useMemo(
    () => [...(profiles ?? []), ...legacyProfiles],
    [profiles, legacyProfiles],
  );
  const { serverId, parentAgentId, includeWorkspaceThreads } = params;
  const pendingArchiveIds = usePendingArchiveAgentKeys();
  const selectPaseoRows = useMemo(
    () =>
      createSubagentsForParentSelector(
        { serverId, parentAgentId, includeWorkspaceThreads },
        pendingArchiveIds,
        profileDefinitions,
      ),
    [serverId, parentAgentId, includeWorkspaceThreads, pendingArchiveIds, profileDefinitions],
  );
  const onScreen = useRetainedPanelActive();
  const selectShownRows = useCallback(
    (state: SessionStoreSnapshot) => selectPaseoRows(state, onScreen),
    [onScreen, selectPaseoRows],
  );
  const paseoRows = useStoreWithEqualityFn(useSessionStore, selectShownRows, equal);
  const supported = useProviderSubagentsRefresh(serverId, parentAgentId);
  const nestingSupported = useSessionStore(
    (state) =>
      state.sessions[params.serverId]?.serverInfo?.features?.providerSubagentNesting === true,
  );
  const providerRows = useStoreWithEqualityFn(
    useProviderSubagentStore,
    (state) => selectProviderSubagentsForParent(state, params, supported, nestingSupported),
    equal,
  );
  const mainFinishRule = useSessionStore((state) => hostLacksFinishRule(state, params.serverId));

  return useMemo(() => {
    const provider = mainFinishRule
      ? providerRows.map((row) => ({ ...row, mainFinishRule: true }))
      : providerRows;
    if (params.providerParentSubagentId) return provider;
    if (provider.length === 0) return paseoRows;
    const rows = [...paseoRows, ...provider];
    rows.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    return rows;
  }, [mainFinishRule, params.providerParentSubagentId, paseoRows, providerRows]);
}
