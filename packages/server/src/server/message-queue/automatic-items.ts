import { randomUUID } from "node:crypto";
import { GRAPH_RUN_MESSAGE_PREFIX } from "../runs/daemon/labels.js";

/**
 * Queue items Vorteo writes by itself carry one of these id prefixes: a scheduled run, a notice
 * from another thread, a graph run's message to an existing thread, and the continuations after
 * a restart, a session host stop or a usage limit. Every other item is the owner's own words: a
 * message from the composer, an answer to a question, feedback on a preview, or a send that was
 * held. The id travels with the item through a restart and needs no stored field, as the restart
 * continuation's id already shows.
 */
const AUTOMATIC_ID_PREFIXES = [
  "auto-",
  GRAPH_RUN_MESSAGE_PREFIX,
  "schedule-",
  "restart-",
  "session-host-",
  "usage-limit-",
] as const;

/** An id for an item Vorteo queues by itself, such as a notice from another thread. */
export function automaticQueueItemId(): string {
  return `auto-${randomUUID()}`;
}

/** Whether the item is a scheduled run: work of its own that no other thread asked for. */
export function isScheduledQueueItem(item: { readonly id: string }): boolean {
  return item.id.startsWith("schedule-");
}

/** Whether Vorteo wrote the item by itself, so a connection's floor may hold it. */
export function isAutomaticQueueItem(item: { readonly id: string }): boolean {
  return AUTOMATIC_ID_PREFIXES.some((prefix) => item.id.startsWith(prefix));
}
