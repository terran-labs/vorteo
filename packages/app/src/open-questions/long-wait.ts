import { useCallback, useSyncExternalStore } from "react";
import type { AgentQuestion } from "@getpaseo/protocol/agent-questions";
import { subscribeToRelativeTimeTick } from "@/utils/relative-time-ticker";
import { isOwnerOpenQuestion } from "./model";

/** A question that has waited this long for the owner is drawn stronger than a new one. */
const LONG_WAIT_MS = 30 * 60_000;

/** When a question began waiting for the owner: when it was passed up to them, else when asked. */
export function ownerWaitingSince(
  question: Pick<AgentQuestion, "askedAt" | "escalatedToOwnerAt">,
): string {
  return question.escalatedToOwnerAt ?? question.askedAt;
}

/** `ownerWaitingSince` for a question that still waits for the owner; null for any other. */
export function openOwnerWaitSince(
  question: Pick<AgentQuestion, "askedAt" | "escalatedToOwnerAt" | "status" | "audience">,
): string | null {
  return isOwnerOpenQuestion(question) ? ownerWaitingSince(question) : null;
}

/** Since when the oldest of these questions has waited for the owner; null when none does. */
export function oldestOwnerWait(questions: readonly AgentQuestion[] | undefined): string | null {
  let oldest: string | null = null;
  for (const question of questions ?? []) {
    oldest = earlierWait(oldest, openOwnerWaitSince(question));
  }
  return oldest;
}

export function earlierWait(left: string | null, right: string | null): string | null {
  if (!left || !right) return left ?? right;
  return Date.parse(right) < Date.parse(left) ? right : left;
}

function isLongWait(since: string | null | undefined): boolean {
  if (!since) return false;
  const sinceMs = Date.parse(since);
  return Number.isFinite(sinceMs) && Date.now() - sinceMs >= LONG_WAIT_MS;
}

function noSubscription(): void {}

/**
 * Whether something has waited for the owner since `since` for 30 minutes or more. It turns true
 * by itself, on the clock the relative times share, so a row nothing else changes still updates.
 */
export function useIsLongWait(since: string | null | undefined): boolean {
  const subscribe = useCallback(
    (onTick: () => void) =>
      !since || isLongWait(since) ? noSubscription : subscribeToRelativeTimeTick("minute", onTick),
    [since],
  );
  const read = useCallback(() => isLongWait(since), [since]);
  return useSyncExternalStore(subscribe, read, read);
}
