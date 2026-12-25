import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";

/** What the app can see of a thread that tells whose it is. */
export interface ThreadFacts {
  id: string;
  workspaceId?: string;
  archivedAt?: Date | string | null;
  labels: Record<string, string>;
  /** Written by the Host when an agent created the thread. No label changes it. */
  createdByAgentId?: string | null;
}

/**
 * Whether the thread this device remembers as a flow's chat may be used again. Agents can set and
 * clear labels, so a label only ever rules a thread out: what rules it in is the remembered id.
 */
export function isOwnersThread(
  thread: ThreadFacts | null | undefined,
  rememberedId: string,
): boolean {
  return (
    thread?.id === rememberedId &&
    Boolean(thread.workspaceId) &&
    !thread.archivedAt &&
    !thread.createdByAgentId &&
    getParentAgentIdFromLabels(thread.labels) === null
  );
}
