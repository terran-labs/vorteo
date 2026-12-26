import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { TodoEntry } from "@/types/stream";
import { resolveQuestionForgeContext, type QuestionForgeContext } from "./forge-references";
import {
  compareOpenQuestionsFifo,
  comparePostponedLast,
  isOwnerOpenQuestion,
  isPostponed,
  isWaitingQuestion,
} from "./model";

/** One host's threads, as the global card reads them from the session store. */
export interface QuestionHostInput {
  serverId: string;
  hostLabel: string;
  agents: Iterable<
    Pick<Agent, "id" | "title" | "workspaceId" | "archivedAt" | "questions" | "tasks"> &
      Partial<
        Pick<
          Agent,
          | "pendingPermissions"
          | "createdByAgentId"
          | "permissionWatchedByCreator"
          | "status"
          | "currentModeId"
          | "availableModes"
          | "cwd"
        >
      >
  >;
  /** The host records who created each thread (server_info.features.agentCreatedBy). */
  approvalsSupported?: boolean;
  workspaces: ReadonlyMap<
    string,
    Pick<WorkspaceDescriptor, "name" | "title" | "projectDisplayName" | "projectCustomName"> &
      Partial<
        Pick<
          WorkspaceDescriptor,
          "projectId" | "forge" | "gitRuntime" | "githubRuntime" | "project"
        >
      >
  >;
  pendingArchive: ReadonlySet<string>;
}

/** A thread with questions waiting for the owner, labeled for display outside that thread. */
export interface ThreadQuestions {
  key: string;
  serverId: string;
  agentId: string;
  threadTitle: string;
  projectLabel: string | null;
  hostLabel: string | null;
  questions: AgentQuestion[];
  tasks: readonly TodoEntry[];
  forgeContext?: QuestionForgeContext | null;
}

/** One open question in the global FIFO queue, paired with the thread metadata that asked it. */
export interface GlobalOpenQuestion {
  key: string;
  thread: ThreadQuestions;
  question: AgentQuestion;
}

const EMPTY_TASKS: readonly TodoEntry[] = [];

/**
 * Every unanswered question across hosts and projects, grouped by the thread that asked.
 * Both threads and questions within each thread follow strict FIFO order (oldest `askedAt` first).
 * Archived threads and threads being archived are left out, matching the sidebar's question badges.
 * Host labels appear only when more than one host has questions.
 */
export function collectThreadQuestions(hosts: readonly QuestionHostInput[]): ThreadQuestions[] {
  const threads: ThreadQuestions[] = [];
  for (const host of hosts) {
    for (const agent of host.agents) {
      if (agent.archivedAt || host.pendingArchive.has(agent.id)) continue;
      const questions = (agent.questions ?? [])
        .filter(isOwnerOpenQuestion)
        .sort(compareOpenQuestionsFifo);
      if (questions.length === 0) continue;
      const workspace = agent.workspaceId ? host.workspaces.get(agent.workspaceId) : undefined;
      threads.push({
        key: `${host.serverId}:${agent.id}`,
        serverId: host.serverId,
        agentId: agent.id,
        threadTitle: agent.title?.trim() || "Untitled thread",
        projectLabel: workspace ? projectLabel(workspace) : null,
        hostLabel: host.hostLabel,
        questions,
        tasks: agent.tasks ?? EMPTY_TASKS,
        forgeContext: resolveQuestionForgeContext(
          agent,
          host.workspaces as ReadonlyMap<
            string,
            Pick<
              WorkspaceDescriptor,
              "projectId" | "forge" | "gitRuntime" | "githubRuntime" | "project"
            >
          >,
        ),
      });
    }
  }
  const hostsWithQuestions = new Set(threads.map((thread) => thread.serverId));
  if (hostsWithQuestions.size <= 1) {
    for (const thread of threads) thread.hostLabel = null;
  }
  return threads.sort(compareThreads);
}

/**
 * Flatten all open questions across threads into one strict FIFO queue (oldest `askedAt` first),
 * so a new question on a thread with an older question never jumps ahead of another thread's
 * older question.
 */
export function collectGlobalOpenQuestions(
  threads: readonly ThreadQuestions[],
): GlobalOpenQuestion[] {
  const items: GlobalOpenQuestion[] = [];
  for (const thread of threads) {
    for (const question of thread.questions) {
      items.push({
        key: `${thread.key}:${question.id}`,
        thread,
        question,
      });
    }
  }
  return items.sort((left, right) => {
    const byAsk = compareOpenQuestionsFifo(left.question, right.question);
    if (byAsk !== 0) return byAsk;
    return left.thread.key.localeCompare(right.thread.key);
  });
}

/**
 * One-click jump target for the desktop minimized Global "All open questions" quick pill.
 * Prefers the oldest-waiting FIFO thread open question; when no open questions exist, falls back
 * to the first pending thread approval/safety stop so the pill always lands on a real thread.
 */
export interface NextGlobalQuestionTarget {
  kind: "question" | "permission";
  serverId: string;
  agentId: string;
  id: string;
  seq: number | null;
  epoch: string | null;
  threadTitle: string;
  summary: string;
}

/**
 * Deterministic FIFO target selector for the minimized desktop "Next ↗" pill and thread-rail
 * queue momentum jumps:
 * 1. Oldest-waiting FIFO open question (`globalQuestions[0]`), opening its thread & question card.
 * 2. Otherwise the first waiting thread permission approval (`approvals[0]`).
 * 3. `null` when nothing is waiting.
 *
 * Pass `exclude` to skip items belonging to a specific thread (for example, jumping from the
 * currently open thread to the next waiting thread).
 */
export function selectNextGlobalQuestionTarget(
  globalQuestions: readonly GlobalOpenQuestion[],
  approvals: readonly ThreadApproval[] = [],
  exclude?: { serverId: string; agentId: string } | null,
): NextGlobalQuestionTarget | null {
  const isExcluded = (serverId: string, agentId: string) =>
    exclude != null && exclude.serverId === serverId && exclude.agentId === agentId;

  const firstQuestion = globalQuestions.find(
    (entry) => !isExcluded(entry.thread.serverId, entry.thread.agentId),
  );
  if (firstQuestion) {
    return {
      kind: "question",
      serverId: firstQuestion.thread.serverId,
      agentId: firstQuestion.thread.agentId,
      id: firstQuestion.question.id,
      seq: firstQuestion.question.askedSeq ?? null,
      epoch: firstQuestion.question.askedEpoch ?? null,
      threadTitle: firstQuestion.thread.threadTitle,
      summary: firstQuestion.question.question,
    };
  }
  const firstApproval = approvals.find(
    (approval) => !isExcluded(approval.serverId, approval.agentId),
  );
  if (firstApproval) {
    const askedSeq = firstApproval.request.metadata?.askedSeq;
    const askedEpoch = firstApproval.request.metadata?.askedEpoch;
    return {
      kind: "permission",
      serverId: firstApproval.serverId,
      agentId: firstApproval.agentId,
      id: firstApproval.request.id,
      seq: typeof askedSeq === "number" ? askedSeq : null,
      epoch: typeof askedEpoch === "string" ? askedEpoch : null,
      threadTitle: firstApproval.threadTitle,
      summary: firstApproval.request.description?.trim() || firstApproval.request.name,
    };
  }
  return null;
}

/** Count of waiting questions and approvals outside a specific thread. */
export function countOtherWaitingGlobalItems(
  globalQuestions: readonly GlobalOpenQuestion[],
  approvals: readonly ThreadApproval[],
  exclude: { serverId: string; agentId: string },
): number {
  let count = 0;
  for (const entry of globalQuestions) {
    if (entry.thread.serverId !== exclude.serverId || entry.thread.agentId !== exclude.agentId) {
      count += 1;
    }
  }
  for (const approval of approvals) {
    if (approval.serverId !== exclude.serverId || approval.agentId !== exclude.agentId) {
      count += 1;
    }
  }
  return count;
}

/**
 * Something waiting for the owner that no thread asked as a question: the installation's update,
 * a System item, a prompt, a tool approval. It stands in the same list as thread questions.
 */
export interface StandaloneQuestionItem {
  /** Unique across the whole list and stable while the item lasts. */
  key: string;
  kind: "update" | "system" | "prompt" | "approval";
  /** The item in one line, as its row and its thumbnail show it. */
  title: string;
  /** Something is broken: it leads the list and gives the count its warning tone. */
  fault: boolean;
  /** False for something listed without waiting, such as an install in progress. */
  counts: boolean;
  /** The owner put it off. */
  postponed?: boolean;
}

/** One member of the global Questions list, whatever it came from. */
export type GlobalListItem =
  | { key: string; source: "question"; entry: GlobalOpenQuestion }
  | { key: string; source: "standalone"; item: StandaloneQuestionItem };

/**
 * The one list every Questions surface reads: the sidebar section, the full view's thumbnails,
 * cards and pager, its search and filters, every count, and Next. A kind of item added here is in
 * all of them; nothing may be listed beside this list instead of in it.
 *
 * Order: faults first, then the installation's update and System decisions as given, then tool
 * approvals, since each is a thread stopped mid-work, then thread questions oldest first, then
 * prompts, which hold nothing up. What the owner put off comes after all of that, in the same order.
 */
export function buildGlobalQuestionList(input: {
  questions: readonly GlobalOpenQuestion[];
  standalone: readonly StandaloneQuestionItem[];
}): GlobalListItem[] {
  const member = (item: StandaloneQuestionItem): GlobalListItem => ({
    key: item.key,
    source: "standalone",
    item,
  });
  const approvals = input.standalone.filter((item) => item.kind === "approval");
  const isPrompt = (item: StandaloneQuestionItem) => item.kind === "prompt" && !item.fault;
  const prompts = input.standalone.filter(isPrompt);
  const others = input.standalone.filter((item) => item.kind !== "approval" && !isPrompt(item));
  const list = [
    ...others.filter((item) => item.fault).map(member),
    ...others.filter((item) => !item.fault).map(member),
    ...approvals.map(member),
    ...input.questions.map(
      (entry): GlobalListItem => ({ key: entry.key, source: "question", entry }),
    ),
    ...prompts.map(member),
  ];
  return [
    ...list.filter((item) => !isPostponedMember(item)),
    ...list.filter((item) => isPostponedMember(item)),
  ];
}

export function isPostponedMember(member: GlobalListItem): boolean {
  return member.source === "question"
    ? isPostponed(member.entry.question)
    : member.item.postponed === true;
}

/** What Next opens: the first member that waits. An install in progress waits for nothing. */
export function nextGlobalMember(list: readonly GlobalListItem[]): GlobalListItem | null {
  return (
    list.find(
      (member) =>
        !isPostponedMember(member) && (member.source === "question" || member.item.counts),
    ) ?? null
  );
}

/**
 * What the list's members add up to: the number beside Questions everywhere, and beside it how
 * many the owner put off, which are in no other count.
 */
export function globalListSummary(list: readonly GlobalListItem[]): {
  count: number;
  fault: boolean;
  postponed: number;
} {
  let count = 0;
  let fault = false;
  let postponed = 0;
  for (const member of list) {
    if (isPostponedMember(member)) postponed += 1;
    else if (member.source === "question") count += 1;
    else {
      if (member.item.counts) count += 1;
      if (member.item.fault) fault = true;
    }
  }
  return { count, fault, postponed };
}

/** Thread questions and outstanding tool approvals in the resizable questions section. */
export function globalOpenQuestionCount(
  threads: readonly ThreadQuestions[],
  approvals: readonly ThreadApproval[] = [],
): number {
  const questions = threads.reduce((total, thread) => total + thread.questions.length, 0);
  return questions + approvals.length;
}

function projectLabel(
  workspace: Pick<
    WorkspaceDescriptor,
    "name" | "title" | "projectDisplayName" | "projectCustomName"
  >,
): string {
  const project = workspace.projectCustomName?.trim() || workspace.projectDisplayName;
  const name = workspace.title?.trim() || workspace.name;
  return name && name !== project ? `${project} · ${name}` : project;
}

function compareThreads(left: ThreadQuestions, right: ThreadQuestions): number {
  const leftOldest = left.questions[0];
  const rightOldest = right.questions[0];
  if (leftOldest && rightOldest) {
    const byOldest = compareOpenQuestionsFifo(leftOldest, rightOldest);
    if (byOldest !== 0) return byOldest;
  }
  return left.key.localeCompare(right.key);
}

/** A thread stopped on a tool approval that no supervising thread can answer. */
export interface ThreadApproval {
  key: string;
  serverId: string;
  agentId: string;
  threadTitle: string;
  projectLabel: string | null;
  modeLabel: string | null;
  cwd: string | null;
  request: AgentPermissionRequest;
}

type RoutingAgent = Pick<Agent, "id" | "archivedAt"> &
  Partial<
    Pick<Agent, "createdByAgentId" | "permissionWatchedByCreator" | "status" | "pendingPermissions">
  >;

/**
 * Whether a thread's approval is the owner's to answer. The creator is the one the daemon
 * recorded, never a label. A creator answers only if it will be told: it must still hold a finish
 * subscription for the thread (the daemon's permissionWatchedByCreator), and it must be able to
 * act (not closed, archived, missing, or itself waiting on an approval). Otherwise the question
 * passes up the creator chain; with no such ancestor left, the approval is the owner's.
 */
export function approvalBelongsToOwner(
  agentId: string,
  agents: ReadonlyMap<string, RoutingAgent>,
): boolean {
  const seen = new Set<string>([agentId]);
  let current = agents.get(agentId);
  while (current?.createdByAgentId) {
    const creatorId = current.createdByAgentId;
    if (seen.has(creatorId)) return true;
    seen.add(creatorId);
    const creator = agents.get(creatorId);
    if (!creator) return true;
    const canAnswer =
      current.permissionWatchedByCreator === true &&
      !creator.archivedAt &&
      creator.status !== "closed" &&
      (creator.pendingPermissions?.length ?? 0) === 0;
    if (canAnswer) return false;
    current = creator;
  }
  return true;
}

const BYPASS_SAFETY_STOP_DESCRIPTION_PATTERN =
  /safety check stopped this command|Bypass mode does not skip/i;
// Claude Code's dangerous-removal safety-check reasons (mirrored from claude/agent.ts) so
// ordinary Claude tool permission reasons and user ask-rule prompts never false-positive.
const CLAUDE_REMOVAL_UNRESOLVED_DISPLAY_REASON =
  /^(?:Dangerous (?:rm|rmdir) operation (?:on statically-unresolvable target: |not ruled out \u2014 )|This shell -c script runs rm and could not be checked$)/;
const CLAUDE_REMOVAL_KNOWN_TARGET_DISPLAY_REASON =
  /^Dangerous (?:rm|rmdir) operation on (?:critical path|working directory or its ancestor|possibly-empty variable path|drive root|mounted drive path|a Windows path this check cannot place)\b/;
// oxlint-disable-next-line no-control-regex -- CLI reasons may carry ANSI SGR escape sequences
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Strip ANSI escape sequences and neutralize hidden/bidi/control characters before displaying
 * agent-influenced permission metadata such as `decisionReason` or `deleteFinding`.
 */
export function sanitizePermissionText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return visibleText(raw.replace(ANSI_ESCAPE_PATTERN, "")).trim();
}

/**
 * Whether a pending tool approval is a bypass-mode safety stop (a safety check intercepted a
 * command even when the thread runs in Bypass mode).
 */
export function isBypassSafetyStop(request: AgentPermissionRequest): boolean {
  if (request.kind !== "tool") return false;
  if (request.metadata?.matchedAskRule) return false;
  if (
    typeof request.metadata?.deleteFinding === "string" &&
    request.metadata.deleteFinding.trim().length > 0
  ) {
    return true;
  }
  if (typeof request.metadata?.decisionReason === "string") {
    const cleanReason = request.metadata.decisionReason.replace(ANSI_ESCAPE_PATTERN, "").trim();
    if (
      CLAUDE_REMOVAL_UNRESOLVED_DISPLAY_REASON.test(cleanReason) ||
      CLAUDE_REMOVAL_KNOWN_TARGET_DISPLAY_REASON.test(cleanReason)
    ) {
      return true;
    }
  }
  return (
    typeof request.description === "string" &&
    BYPASS_SAFETY_STOP_DESCRIPTION_PATTERN.test(request.description)
  );
}

/**
 * Extract sanitized warning reason and delete-finding details for a pending permission card.
 * Empty/whitespace metadata values are omitted and control/bidi/ANSI escapes are neutralized.
 */
export function extractSafetyDetails(request: AgentPermissionRequest): {
  isSafetyStop: boolean;
  safetyReason: string;
  deleteFinding: string | null;
} {
  const isSafetyStop = isBypassSafetyStop(request);
  const description = sanitizePermissionText(request.description);
  const reasonFallback = isSafetyStop
    ? sanitizePermissionText(request.metadata?.decisionReason)
    : "";
  const trimmedDeleteFinding = sanitizePermissionText(request.metadata?.deleteFinding);
  return {
    isSafetyStop,
    safetyReason: description || reasonFallback,
    deleteFinding: trimmedDeleteFinding.length > 0 ? trimmedDeleteFinding : null,
  };
}

/** An approval the daemon flagged as waiting too long for a supervising thread (#659). */
function escalatedToOwner(request: AgentPermissionRequest): boolean {
  return request.metadata?.ownerEscalated === true;
}

/**
 * The pending requests on one thread that are the owner's to answer. A provider's own question
 * prompt counts like any other kind: nothing else lists it outside its thread, so leaving it out
 * would hide a waiting question from the owner. The global list, its count and the sidebar's
 * waiting flag all read this one rule.
 */
export function ownerPendingRequests(
  agent: Pick<Agent, "id"> & Partial<Pick<Agent, "pendingPermissions">>,
  agents: ReadonlyMap<string, RoutingAgent>,
): AgentPermissionRequest[] {
  const pending = agent.pendingPermissions ?? [];
  if (pending.length === 0) return [];
  if (approvalBelongsToOwner(agent.id, agents)) return pending;
  return pending.filter((request) => escalatedToOwner(request) || isBypassSafetyStop(request));
}

/**
 * Every pending approval the owner has to answer, across hosts: tool, plan, mode, a provider's
 * own question prompt and other kinds. Only hosts that record creators take part; elsewhere
 * approvals stay in their own threads, as before.
 */
export function collectThreadApprovals(hosts: readonly QuestionHostInput[]): ThreadApproval[] {
  const approvals: ThreadApproval[] = [];
  for (const host of hosts) {
    if (!host.approvalsSupported) continue;
    const agents = [...host.agents];
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    for (const agent of agents) {
      if (agent.archivedAt || host.pendingArchive.has(agent.id)) continue;
      const requests = ownerPendingRequests(agent, byId);
      if (requests.length === 0) continue;
      const workspace = agent.workspaceId ? host.workspaces.get(agent.workspaceId) : undefined;
      const modeLabel = agent.currentModeId
        ? (agent.availableModes?.find((mode) => mode.id === agent.currentModeId)?.label ??
          agent.currentModeId)
        : null;
      for (const request of requests) {
        approvals.push({
          key: `${host.serverId}:${agent.id}:${request.id}`,
          serverId: host.serverId,
          agentId: agent.id,
          threadTitle: agent.title?.trim() || "Untitled thread",
          projectLabel: workspace ? projectLabel(workspace) : null,
          modeLabel,
          cwd: agent.cwd ?? null,
          request,
        });
      }
    }
  }
  return approvals;
}

/** Whether any host has an owner-visible pending bypass-mode safety stop. */
export function hasOwnerVisibleSafetyStop(hosts: readonly QuestionHostInput[]): boolean {
  return collectThreadApprovals(hosts).some((approval) => isBypassSafetyStop(approval.request));
}

/**
 * Above this many lines the card offers only Go to thread: a fling can scroll a very long command
 * to its end without anyone reading it.
 */
export const MAX_ACCEPT_LINES = 200;

/** Short, clean commands shown untruncated immediately in All open questions. */
export const SHORT_COMMAND_MAX_LINES = 4;
export const SHORT_COMMAND_MAX_CHARS = 220;

export interface ApprovalCommandClassification {
  shown: string;
  lines: string[];
  firstLine: string;
  escaped: boolean;
  tooLong: boolean;
  answerableHere: boolean;
  isShortCommand: boolean;
  showFullImmediately: boolean;
}

/**
 * Classify a tool approval command for inline display and Accept eligibility.
 * Short, clean tool commands (`<= 4` lines, `<= 220` chars, not blank, no hidden or control
 * characters, no tabs or unusual spaces) render untruncated immediately with Accept enabled, when
 * the command is the request's whole input; anything longer, escaped, >200 lines, non-tool, or
 * carrying other input the card does not show keeps the expand/scroll or Go to thread gate.
 */
export function classifyApprovalCommand(
  command: string,
  kind: AgentPermissionRequest["kind"],
  input: Record<string, unknown> | undefined,
): ApprovalCommandClassification {
  const shown = visibleText(command);
  const lines = shown.split("\n");
  const escaped = shown !== command;
  const tooLong = lines.length > MAX_ACCEPT_LINES;
  const answerableHere = kind === "tool";
  // Tabs and spaces other than U+0020 (no-break, figure, ideographic) can stop a line from
  // wrapping, so the end of the command might be clipped out of view: such a command is not short.
  const unusualSpace = /[^\S \n]/u.test(shown);
  // The card shows only the command, so any other input would be accepted unseen.
  const commandOnly =
    input !== undefined &&
    Object.keys(input).length === 1 &&
    typeof input.command === "string" &&
    input.command === command;
  const isShortCommand =
    commandOnly &&
    shown.trim() !== "" &&
    !escaped &&
    !unusualSpace &&
    lines.length <= SHORT_COMMAND_MAX_LINES &&
    shown.length <= SHORT_COMMAND_MAX_CHARS;
  return {
    shown,
    lines,
    firstLine: lines[0] ?? "",
    escaped,
    tooLong,
    answerableHere,
    isShortCommand,
    showFullImmediately: answerableHere && !tooLong && isShortCommand,
  };
}

/**
 * Shows characters that could make the text read differently from what runs: control characters
 * (a carriage return can overprint a line) and format characters (bidirectional overrides,
 * zero-width spaces), as visible escapes such as ⟨U+202E⟩. Newlines and tabs stay.
 */
export function visibleText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === "\n" || char === "\t"
      ? char
      : `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
  );
}

/** A thread beneath another, with the questions its Questions card lends to that ancestor. */
export interface SubThreadQuestions {
  /** The thread that asked; answers go to it. */
  agentId: string;
  threadTitle: string;
  /** Waiting for the owner, oldest first. */
  open: AgentQuestion[];
  /** Already answered, latest first. */
  answered: AgentQuestion[];
  tasks: readonly TodoEntry[];
  forgeContext?: QuestionForgeContext | null;
  /** The thread's question list as stored, to tell an unchanged thread without comparing it. */
  source: readonly AgentQuestion[];
}

type SubThreadAgent = Pick<
  Agent,
  "id" | "title" | "workspaceId" | "archivedAt" | "questions" | "tasks" | "parentAgentId"
> &
  Partial<Pick<Agent, "cwd">>;

/**
 * The questions of every thread beneath `rootAgentId`, at any depth, following the link to the
 * thread that started each one rather than its workspace. Archived threads and threads being
 * archived lend nothing, as in the global list, but the threads beneath them still do. Threads
 * with a waiting question come first, by their oldest one.
 */
export function collectSubThreadQuestions(input: {
  rootAgentId: string;
  agents: Iterable<SubThreadAgent>;
  workspaces?: QuestionHostInput["workspaces"];
  pendingArchive?: ReadonlySet<string>;
}): SubThreadQuestions[] {
  const children = new Map<string, SubThreadAgent[]>();
  for (const agent of input.agents) {
    if (!agent.parentAgentId) continue;
    const siblings = children.get(agent.parentAgentId);
    if (siblings) siblings.push(agent);
    else children.set(agent.parentAgentId, [agent]);
  }
  const threads: SubThreadQuestions[] = [];
  const seen = new Set([input.rootAgentId]);
  const pending = [...(children.get(input.rootAgentId) ?? [])];
  for (let agent = pending.pop(); agent; agent = pending.pop()) {
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    pending.push(...(children.get(agent.id) ?? []));
    const source = agent.questions ?? [];
    if (source.length === 0 || agent.archivedAt || input.pendingArchive?.has(agent.id)) continue;
    const open = source.filter(isOwnerOpenQuestion).sort(comparePostponedLast);
    const answered = source
      .filter((question) => question.status === "answered")
      .sort((left, right) => (right.answeredAt ?? "").localeCompare(left.answeredAt ?? ""));
    if (open.length + answered.length === 0) continue;
    threads.push({
      agentId: agent.id,
      threadTitle: agent.title?.trim() || "Untitled thread",
      open,
      answered,
      tasks: agent.tasks ?? EMPTY_TASKS,
      forgeContext: input.workspaces
        ? resolveQuestionForgeContext(
            agent,
            input.workspaces as ReadonlyMap<
              string,
              Pick<
                WorkspaceDescriptor,
                "projectId" | "forge" | "gitRuntime" | "githubRuntime" | "project"
              >
            >,
          )
        : null,
      source,
    });
  }
  return threads.sort((left, right) => {
    // Postponed questions come last in `open`, so the first one says whether the thread waits.
    const leftOldest = left.open.find(isWaitingQuestion);
    const rightOldest = right.open.find(isWaitingQuestion);
    if (leftOldest && rightOldest) {
      const byOldest = compareOpenQuestionsFifo(leftOldest, rightOldest);
      if (byOldest !== 0) return byOldest;
    } else if (leftOldest || rightOldest) {
      return leftOldest ? -1 : 1;
    }
    return left.agentId.localeCompare(right.agentId);
  });
}

type SubThreadApprovalAgent = Pick<
  Agent,
  "id" | "title" | "workspaceId" | "archivedAt" | "parentAgentId"
> &
  Partial<
    Pick<
      Agent,
      | "pendingPermissions"
      | "createdByAgentId"
      | "permissionWatchedByCreator"
      | "status"
      | "currentModeId"
      | "availableModes"
      | "cwd"
    >
  >;

function collectDescendants<T extends { id: string; parentAgentId?: string | null }>(
  rootAgentId: string,
  agents: readonly T[],
): T[] {
  const children = new Map<string, T[]>();
  for (const agent of agents) {
    if (!agent.parentAgentId) continue;
    const siblings = children.get(agent.parentAgentId);
    if (siblings) siblings.push(agent);
    else children.set(agent.parentAgentId, [agent]);
  }
  const descendants: T[] = [];
  const seen = new Set([rootAgentId]);
  const pending = [...(children.get(rootAgentId) ?? [])];
  for (let agent = pending.pop(); agent; agent = pending.pop()) {
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    descendants.push(agent);
    pending.push(...(children.get(agent.id) ?? []));
  }
  return descendants;
}

function buildThreadApprovals(
  serverId: string,
  agent: SubThreadApprovalAgent,
  requests: readonly AgentPermissionRequest[],
  workspaces: QuestionHostInput["workspaces"] | undefined,
): ThreadApproval[] {
  const workspace = agent.workspaceId && workspaces ? workspaces.get(agent.workspaceId) : undefined;
  const modeLabel = agent.currentModeId
    ? (agent.availableModes?.find((mode) => mode.id === agent.currentModeId)?.label ??
      agent.currentModeId)
    : null;
  const threadTitle = agent.title?.trim() || "Untitled thread";
  const label = workspace ? projectLabel(workspace) : null;
  const cwd = agent.cwd ?? null;
  return requests.map((request) => ({
    key: `${serverId}:${agent.id}:${request.id}`,
    serverId,
    agentId: agent.id,
    threadTitle,
    projectLabel: label,
    modeLabel,
    cwd,
    request,
  }));
}

/**
 * Pending owner-facing approvals (including bypass safety stops and owner-escalated approvals)
 * from every thread beneath `rootAgentId`, at any depth. Mirrors `collectThreadApprovals` and
 * `buildOwnerWaitIndex` so a parent's Questions card surfaces the exact approvals the sidebar
 * counts under it.
 */
export function collectSubThreadApprovals(input: {
  serverId: string;
  rootAgentId: string;
  agents: Iterable<SubThreadApprovalAgent>;
  workspaces?: QuestionHostInput["workspaces"];
  pendingArchive?: ReadonlySet<string>;
  /** The host records who created each thread (server_info.features.agentCreatedBy). */
  approvalsSupported?: boolean;
}): ThreadApproval[] {
  if (input.approvalsSupported === false) return [];
  const allAgents = [...input.agents];
  const byId = new Map(allAgents.map((agent) => [agent.id, agent]));
  const approvals: ThreadApproval[] = [];
  for (const agent of collectDescendants(input.rootAgentId, allAgents)) {
    if (agent.archivedAt || input.pendingArchive?.has(agent.id)) continue;
    const requests = ownerPendingRequests(agent, byId);
    if (requests.length === 0) continue;
    approvals.push(...buildThreadApprovals(input.serverId, agent, requests, input.workspaces));
  }
  return approvals.sort((left, right) => left.key.localeCompare(right.key));
}
