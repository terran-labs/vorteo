import type { TFunction } from "i18next";
import {
  deriveAgentStateBucket,
  type AgentAttentionReason,
  type AgentStateBucketInput,
} from "@getpaseo/protocol/agent-state-bucket";
import type { GraphRunSummary } from "@getpaseo/protocol/graph-runs";
import { runStateWords } from "@/graph-runs/words";

export type SidebarStateBucket = "needs_input" | "failed" | "running" | "attention" | "done";
export type SidebarAttentionReason = AgentAttentionReason;

export function deriveSidebarStateBucket(input: AgentStateBucketInput): SidebarStateBucket {
  return deriveAgentStateBucket(input);
}

export function isSidebarActiveAgent(input: AgentStateBucketInput): boolean {
  return deriveSidebarStateBucket(input) !== "done";
}

// Most urgent first, for collapsing a project's workspaces into one badge. This is
// deliberately NOT STATUS_BUCKET_ORDER below, which ranks "attention" above "running": on a
// collapsed project row we want an actively-working project to keep showing the loader,
// so "running" outranks "attention" here. needs_input and failed still win over both;
// done stays last.
const STATUS_BUCKET_PRIORITY: readonly SidebarStateBucket[] = [
  "needs_input",
  "failed",
  "running",
  "attention",
  "done",
];

/**
 * The order states are listed in when all of them are shown side by side rather than collapsed
 * into one — the sidebar's status groups, and the subagent pill's segments. Anything the user has
 * to act on comes before anything that is still moving on its own.
 */
export const STATUS_BUCKET_ORDER: readonly SidebarStateBucket[] = [
  "needs_input",
  "failed",
  "attention",
  "running",
  "done",
] as const;

/**
 * A state anything you can talk to again can be in: a thread, a workspace, a sub-agent or a
 * Factory role. The five a status mark draws, plus waiting on something that is not you, held
 * at a usage limit until its account resets (it then continues by itself), and stopped with open
 * tasks and no confirmed wait. All three sort with the bucket they belong to (Idle), so none is a
 * bucket of its own. Two more only a thread another thread started can be in: it says it is
 * working but has gone quiet, or it failed and its starter knows.
 */
export type SidebarStatusKeyState =
  | SidebarStateBucket
  | "waiting"
  | "quota_held"
  | "unfinished"
  | "stalled"
  | "failed_seen";

/** States only some Hosts report and most sidebars never hold: the hover key names one in place. */
const KEY_WHEN_CURRENT: ReadonlySet<SidebarStatusKeyState> = new Set(["stalled", "failed_seen"]);

/**
 * Every state, in the order the hover key lists them. Waiting (an idle thread held up by a review,
 * an owner answer or another thread) and Unfinished (open tasks, nothing confirmed to wake it) sit
 * with the states that ask nothing of the owner.
 */
export const STATUS_KEY_ORDER: readonly SidebarStatusKeyState[] = [
  "needs_input",
  "failed",
  "stalled",
  "attention",
  "running",
  "failed_seen",
  "waiting",
  "quota_held",
  "unfinished",
  "done",
] as const;

export const AGENT_STATE_WORD_KEYS = {
  needs_input: "sidebar.statusBucket.needsInput",
  failed: "sidebar.statusBucket.failed",
  attention: "sidebar.statusBucket.readyToReview",
  running: "sidebar.statusBucket.working",
  waiting: "sidebar.statusBucket.waiting",
  quota_held: "sidebar.statusBucket.usageLimit",
  unfinished: "sidebar.statusBucket.unfinished",
  stalled: "sidebar.statusBucket.stalled",
  failed_seen: "sidebar.statusBucket.failedSeen",
  done: "sidebar.statusBucket.done",
} as const satisfies Record<SidebarStatusKeyState, string>;

/**
 * The one name each state has. Every surface that describes a thread, a workspace, a sub-agent or
 * a Factory role in words takes the word from here, so the same state never reads two ways.
 */
export function agentStateWord(state: SidebarStatusKeyState, t: TFunction): string {
  return t(AGENT_STATE_WORD_KEYS[state]);
}

/**
 * The one exception to a word per state. A thread another thread started finished a task for its
 * starter, so its row says Done, as the line that gathers such threads does; a thread of the
 * owner's own that is doing nothing finished nothing for anyone and stays Idle. The row of a
 * graph's run says how the run stands or ended.
 */
export function threadRowStateWord(
  row: { state: SidebarStatusKeyState; finishedForStarter?: boolean; run?: GraphRunSummary },
  t: TFunction,
): string {
  if (row.run) return runStateWords(row.run, t);
  if (row.state === "done" && row.finishedForStarter) return t("sidebar.threadFamily.done");
  return agentStateWord(row.state, t);
}

/**
 * The state a lifecycle status is described as. Starting counts as working: the agent has been
 * told to go and nothing is asked of you. Returns null for a status that is not an agent's
 * lifecycle, such as a Factory role that was stopped or cancelled, which keeps its own word.
 */
export function agentStateFromStatus(status: string): SidebarStateBucket | null {
  switch (status) {
    case "initializing":
    case "running":
      return "running";
    case "error":
    case "failed":
      return "failed";
    case "idle":
    case "closed":
      return "done";
    default:
      return null;
  }
}

/** What a status mark looks like, without the colours a theme gives it. */
export type StatusMarkShape =
  | "alert"
  | "cross"
  | "dot"
  | "ring"
  | "stopped_ring"
  | "hourglass"
  | "clock"
  | "list";

/**
 * What a mark's colour says. Colour reports an outcome or a request: amber needs the owner, red
 * failed, green went well. A thread held at a usage limit is amber too, but drawn as a clock, so
 * it never reads as a request or a failure. Everything that asks nothing of the owner is grey,
 * and the accent is never a status.
 */
export type StatusMarkTone = "needs_you" | "failed" | "went_well" | "held" | "quiet" | "faint";

export interface StatusMark {
  shape: StatusMarkShape;
  tone: StatusMarkTone;
  /**
   * A turning ring: live work right now. Only Working has it; the Waiting hourglass drains and
   * flips on its own slower loop, and every other mark stands still.
   */
  live: boolean;
}

const STATUS_MARKS = {
  needs_input: { shape: "alert", tone: "needs_you", live: false },
  // Its own shape, so it never differs from Ready to review by colour alone.
  failed: { shape: "cross", tone: "failed", live: false },
  attention: { shape: "dot", tone: "went_well", live: false },
  running: { shape: "ring", tone: "quiet", live: true },
  waiting: { shape: "hourglass", tone: "quiet", live: false },
  quota_held: { shape: "clock", tone: "held", live: false },
  // A short grey list: open tasks are left, but nothing asks the owner and nothing will wake it.
  unfinished: { shape: "list", tone: "quiet", live: false },
  // Working's ring, broken and standing still, in amber: worth a look, though nothing has failed.
  stalled: { shape: "stopped_ring", tone: "needs_you", live: false },
  // Failed's cross without its red: the thread that started it knows.
  failed_seen: { shape: "cross", tone: "quiet", live: false },
  done: { shape: "dot", tone: "faint", live: false },
} as const satisfies Record<SidebarStatusKeyState, StatusMark>;

/**
 * The one mark each state has, beside its one word. Every surface that draws how a thread, a
 * workspace, a sub-agent or a Factory role is doing takes the mark from here, through
 * `StatusMark`, so the same state never looks two ways.
 */
export function agentStateMark(state: SidebarStatusKeyState): StatusMark {
  return STATUS_MARKS[state];
}

/**
 * The mark on an icon's corner: a tab, a palette entry, a sub-agent row, a project. Idle leaves
 * the icon unmarked, because the icon already holds the place the idle dot would keep.
 */
export function cornerStateMark(state: SidebarStatusKeyState | null): StatusMark | null {
  if (!state || state === "done") return null;
  return agentStateMark(state);
}

/** The hover key's entries: every common state once, with the one being pointed at marked current. */
export function statusKeyEntries(
  current: SidebarStatusKeyState,
): { state: SidebarStatusKeyState; current: boolean }[] {
  return STATUS_KEY_ORDER.filter((state) => state === current || !KEY_WHEN_CURRENT.has(state)).map(
    (state) => ({ state, current: state === current }),
  );
}

/**
 * Collapses many workspace status buckets into the single most urgent one, so a
 * collapsed project row can stand in for the child rows it hides.
 */
export function aggregateSidebarStateBuckets(
  buckets: Iterable<SidebarStateBucket>,
): SidebarStateBucket {
  let bestRank = STATUS_BUCKET_PRIORITY.length - 1;
  for (const bucket of buckets) {
    const rank = STATUS_BUCKET_PRIORITY.indexOf(bucket);
    if (rank !== -1 && rank < bestRank) {
      bestRank = rank;
    }
  }
  return STATUS_BUCKET_PRIORITY[bestRank] ?? "done";
}

// Most urgent first, for folding thread and workspace states that include Waiting into one mark.
// Waiting asks nothing of the owner, so it sits just above Idle: it never hides Ready to review,
// and a set that only waits never reads as Ready. Unfinished is the quietest state above Idle.
const STATUS_KEY_ROLLUP_PRIORITY: readonly SidebarStatusKeyState[] = [
  "needs_input",
  "failed",
  "stalled",
  "running",
  "attention",
  "failed_seen",
  "waiting",
  "quota_held",
  "unfinished",
  "done",
];

/** Collapses many states into the single most urgent one, Waiting included. */
export function aggregateSidebarStatusKeyStates(
  states: Iterable<SidebarStatusKeyState>,
): SidebarStatusKeyState {
  let bestRank = STATUS_KEY_ROLLUP_PRIORITY.length - 1;
  for (const state of states) {
    const rank = STATUS_KEY_ROLLUP_PRIORITY.indexOf(state);
    if (rank !== -1 && rank < bestRank) bestRank = rank;
  }
  return STATUS_KEY_ROLLUP_PRIORITY[bestRank] ?? "done";
}

/** Thread states an idle workspace shows as its own. */
const SHOWS_THROUGH_IDLE: ReadonlySet<SidebarStatusKeyState> = new Set([
  "needs_input",
  "failed",
  "stalled",
  "running",
  "attention",
  "failed_seen",
]);

function resolveBusyStatus(
  bucket: SidebarStateBucket,
  threadStates: readonly SidebarStatusKeyState[],
  terminalFinished: boolean,
): SidebarStatusKeyState {
  if (bucket === "running" && threadStates.includes("stalled")) return "stalled";
  const failuresSeen = threadStates.includes("failed_seen") && !threadStates.includes("failed");
  if (bucket !== "failed" || !failuresSeen) return bucket;
  // The workspace's own Failed was covering the terminal, and no thread speaks for it.
  return aggregateSidebarStatusKeyStates(
    terminalFinished ? [...threadStates, "attention"] : threadStates,
  );
}

/**
 * The state a workspace is shown in: its row, its hover card and its place in a folded project.
 * Working, Needs input and Failed come from the workspace's own status. An idle status (Ready to
 * review or Idle) follows the workspace's threads: a thread that needs input, failed or is working
 * shows through, then Ready to review when any thread is ready, otherwise Waiting when a thread or
 * a review item waits, then Usage limit, then Unfinished when a thread stopped with open
 * tasks. One rule for every surface, so a folded project never shows Ready over workspaces that
 * only wait, nor Idle over work that is running, failed or unfinished.
 *
 * A Factory issue worker's finished turn is not news for the owner, so it counts as Idle.
 *
 * Two of the workspace's own statuses give way to its threads: Working to a thread that has gone
 * quiet, and Failed once every thread that failed was started by one that knows.
 */
export function resolveWorkspaceStatusState(input: {
  bucket: SidebarStateBucket;
  threadStates: Iterable<SidebarStatusKeyState>;
  reviewTaskCount: number;
  /** Every agent in the workspace works one Factory issue. */
  factoryWorker?: boolean;
  /** A terminal here finished and nobody has looked at it. */
  terminalFinished?: boolean;
}): SidebarStatusKeyState {
  const { bucket, factoryWorker = false, terminalFinished = false } = input;
  if (bucket !== "attention" && bucket !== "done") {
    return resolveBusyStatus(bucket, [...input.threadStates], terminalFinished);
  }
  const threads = aggregateSidebarStatusKeyStates(
    factoryWorker
      ? Array.from(input.threadStates, (state) => (state === "attention" ? "done" : state))
      : input.threadStates,
  );
  if (SHOWS_THROUGH_IDLE.has(threads)) return threads;
  if (threads === "waiting" || input.reviewTaskCount > 0) return "waiting";
  if (threads === "quota_held") return "quota_held";
  if (threads === "unfinished") return "unfinished";
  return factoryWorker ? "done" : bucket;
}
