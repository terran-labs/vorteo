import type { QueueItem } from "@getpaseo/protocol/message-queue";
import { isScheduledQueueItem } from "../../../message-queue/automatic-items.js";
import { parseAgentMessages } from "../../agent-messages/index.js";

/**
 * Whether an unsent queue item means the child has not done the watcher's work yet: the watcher's
 * own message, or a continuation of the child's work after a restart, a usage limit or an answer.
 * Another thread's message and a scheduled run are separate work, so they must not hold back the
 * report of a task that ended.
 */
export function awaitsWatchedWork(
  item: Pick<QueueItem, "id" | "text">,
  callerAgentId: string,
): boolean {
  if (isScheduledQueueItem(item)) return false;
  const messages = parseAgentMessages(item.text);
  if (!messages) return true;
  return messages.some(
    ({ source }) => source?.kind === "agent-message" && source.agentId === callerAgentId,
  );
}
