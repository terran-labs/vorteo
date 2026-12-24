import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentSessionConfig } from "./agent-sdk-types.js";

type Binding = Pick<
  AgentSessionConfig,
  | "nodePolicy"
  | "nodeSelectionAtCreate"
  | "attachedNodeIds"
  | "attachedNodeFingerprints"
  | "primaryNodeId"
  | "hostExcluded"
>;
interface Thread {
  createdByAgentId?: string | null;
  labels?: Record<string, string>;
  config?: Binding | null;
}

export function nodeParent(thread: Thread): string | null {
  if (thread.config?.nodePolicy?.independent) return null;
  return thread.createdByAgentId ?? getParentAgentIdFromLabels(thread.labels);
}

// Neither a mutable label nor a historical creator alone constitutes a managed worker.
export function isManagedWorker(thread: Thread, parentId: string): boolean {
  return (
    thread.createdByAgentId === parentId &&
    getParentAgentIdFromLabels(thread.labels) === parentId &&
    !thread.config?.nodePolicy?.independent
  );
}

/**
 * Whether a thread passes its Nodes to its workers. A thread shares unless its owner stored a
 * choice: an explicit Off stays Off, and a thread that never chose shares.
 */
export function sharesNodesWithWorkers(
  policy: Pick<NonNullable<Binding["nodePolicy"]>, "shareWithWorkers"> | null | undefined,
): boolean {
  return policy?.shareWithWorkers ?? true;
}

/** An additive grant for workers without a launch selection. Existing certificate pins stay. */
export function sharedWorkerBinding(parent: Binding, child: Binding) {
  if (!sharesNodesWithWorkers(parent.nodePolicy) || child.nodeSelectionAtCreate) return null;
  const ids = new Set(child.attachedNodeIds);
  const fingerprints = { ...child.attachedNodeFingerprints };
  for (const id of parent.attachedNodeIds ?? []) {
    const pin = parent.attachedNodeFingerprints?.[id];
    if (!pin || ids.has(id)) continue;
    ids.add(id);
    fingerprints[id] = pin;
  }
  const primaryNodeId =
    child.primaryNodeId ?? (parent.hostExcluded ? parent.primaryNodeId : undefined);
  return {
    attachedNodeIds: [...ids],
    attachedNodeFingerprints: fingerprints,
    ...(primaryNodeId && ids.has(primaryNodeId) ? { primaryNodeId } : {}),
    hostExcluded:
      child.hostExcluded ??
      (parent.hostExcluded === true && child.attachedNodeIds === undefined && ids.size > 0),
  };
}
