import type { WorkspaceMatch } from "@getpaseo/protocol/messages";

/**
 * Which related-workspace suggestions the new workspace screen shows, and which one is strong
 * enough to ask about before creating a workspace. Kept free of React so the rule that decides
 * whether sending is interrupted can be tested directly.
 */

/**
 * Shorter drafts say too little about their subject to match on, and asking about them would
 * interrupt the quick one-line chats that are meant to be quick. The daemon applies the same floor.
 */
export const RELATED_WORKSPACE_MIN_DRAFT_LENGTH = 24;

/** Two is enough to offer a choice without turning the composer into a list. */
export const MAX_DISPLAYED_RELATED_WORKSPACES = 2;

export function shouldRequestRelatedWorkspaces(draft: string): boolean {
  return draft.trim().length >= RELATED_WORKSPACE_MIN_DRAFT_LENGTH;
}

/**
 * How much the settled draft must change before the host is asked again. A pause in typing is not
 * by itself a new subject, and each request costs a model call, so small continuations reuse the
 * answer already on screen.
 */
const REQUERY_LENGTH_DELTA = 24;
/** Rewriting the opening is a new subject even when the length barely moved. */
const REQUERY_PREFIX_LENGTH = 60;

/**
 * The draft to ask about, given the one already asked about. Returns the previous draft when the
 * change is not worth another request, so it stays a stable query key.
 */
export function resolveQueryDraft(previous: string, next: string): string {
  if (!shouldRequestRelatedWorkspaces(next)) return "";
  if (previous.length === 0) return next;
  if (Math.abs(next.length - previous.length) >= REQUERY_LENGTH_DELTA) return next;
  if (!next.startsWith(previous.slice(0, REQUERY_PREFIX_LENGTH))) return next;
  return previous;
}

export function selectDisplayedMatches(matches: readonly WorkspaceMatch[]): WorkspaceMatch[] {
  return matches.slice(0, MAX_DISPLAYED_RELATED_WORKSPACES);
}

/**
 * The match that may interrupt sending. Confidence is an open string on the wire, so anything a
 * newer daemon introduces stays a hint: a level this app does not know must never take over Send.
 */
export function selectStrongMatch(matches: readonly WorkspaceMatch[]): WorkspaceMatch | null {
  return matches.find((match) => match.confidence === "high") ?? null;
}

/**
 * Whether sending should pause and offer the match instead of creating a workspace. Only a strong
 * match asks, an empty workspace submission never does, and the same draft is never asked twice.
 */
export function shouldAskBeforeCreating(input: {
  strongMatch: WorkspaceMatch | null;
  alreadyAsked: boolean;
  isEmptySubmission: boolean;
}): boolean {
  if (!input.strongMatch) return false;
  if (input.alreadyAsked) return false;
  return !input.isEmptySubmission;
}
