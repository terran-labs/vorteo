import type { TFunction } from "i18next";
import {
  deriveAgentStateBucket,
  type AgentAttentionReason,
  type AgentStateBucketInput,
} from "@getpaseo/protocol/agent-state-bucket";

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
 * Factory role. The five a status mark draws, plus waiting on something that is not you.
 */
export type SidebarStatusKeyState = SidebarStateBucket | "waiting";

/**
 * Every state, in the order the hover key lists them. Waiting (an idle thread held up by someone
 * else's review) sits with the states that ask nothing of the owner.
 */
export const STATUS_KEY_ORDER: readonly SidebarStatusKeyState[] = [
  "needs_input",
  "failed",
  "attention",
  "running",
  "waiting",
  "done",
] as const;

export const AGENT_STATE_WORD_KEYS = {
  needs_input: "sidebar.statusBucket.needsInput",
  failed: "sidebar.statusBucket.failed",
  attention: "sidebar.statusBucket.readyToReview",
  running: "sidebar.statusBucket.working",
  waiting: "sidebar.statusBucket.waiting",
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

/**
 * The state a row is described as when it has both a mark and a lifecycle status. Whatever the
 * mark shows wins, so the word never contradicts it; a quiet mark on an agent that is starting
 * is described as working.
 */
export function describedAgentState(
  bucket: SidebarStateBucket | null,
  status: string,
): SidebarStateBucket {
  if (bucket && bucket !== "done") return bucket;
  return agentStateFromStatus(status) ?? "done";
}

/** The hover key's entries: every state once, with the one being pointed at marked current. */
export function statusKeyEntries(
  current: SidebarStatusKeyState,
): { state: SidebarStatusKeyState; current: boolean }[] {
  return STATUS_KEY_ORDER.map((state) => ({ state, current: state === current }));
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
