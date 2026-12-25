import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentStorage } from "../agent-storage.js";
import { PROJECT_FACTORY_ROLE_LABEL } from "../../factory/project/roles.js";
import { factoryProjectOf } from "./blocked-review.js";

export interface FactoryAuthorityOptions {
  serverId: string;
  agentStorage: AgentStorage;
  captureFactoryAuthority: () => Promise<{
    read(projectId: string): "running" | "paused" | "draining" | "unavailable";
  }>;
}

export interface FactoryAdmission {
  /** Null while the thread's Factory project must not start work. Ask again right before a start. */
  allows: (() => boolean) | null;
  /** Set when the project's state could not be established, rather than read as paused. */
  unresolved?: { authority: { serverId: string; agentId: string }; reason: string };
}

/** Children inherit Factory pause suppression from their recorded parent chain. */
export async function readFactoryAdmission(
  options: FactoryAuthorityOptions,
  agentId: string,
): Promise<FactoryAdmission> {
  const { agentStorage, serverId } = options;
  const projects = new Set<string>();
  const identities = new Map<string, string>();
  const identity = (id: string) => {
    const stored = agentStorage.getLoadedRecord(id);
    return JSON.stringify(
      stored ? [stored.archivedAt, Object.entries(stored.labels).sort()] : null,
    );
  };
  const unchanged = () => [...identities].every(([id, value]) => identity(id) === value);
  const visited = new Set<string>();
  let factoryOwned = false;
  let unresolved = false;
  let authority = { serverId, agentId };
  let reason = "Factory project authority unavailable";
  let current = agentStorage.getLoadedRecord(agentId);
  while (current) {
    if (visited.has(current.id)) {
      unresolved = true;
      reason = "Cyclic Factory parent authority";
      break;
    }
    identities.set(current.id, identity(current.id));
    visited.add(current.id);
    const project = factoryProjectOf(current);
    if (project) projects.add(project);
    factoryOwned ||=
      !!current.labels[PROJECT_FACTORY_ROLE_LABEL] ||
      !!current.labels["factory.role"] ||
      !!current.labels["factory.issue"] ||
      !!current.labels["factory.installation"];
    const parent: ReturnType<typeof getParentAddressFromLabels> = getParentAddressFromLabels(
      current.labels,
      serverId,
    );
    if (!parent) break;
    authority = parent;
    if (parent.serverId !== serverId) {
      unresolved = true;
      reason = "Remote Factory parent authority unavailable";
      break;
    }
    identities.set(parent.agentId, identity(parent.agentId));
    current = agentStorage.getLoadedRecord(parent.agentId);
    if (!current) {
      unresolved = true;
      reason = "Missing Factory parent authority";
    }
  }
  // Remote ancestry needs an authoritative pause reader before Factory work can wake.
  // An ordinary thread with a missing parent does not acquire a new hold.
  if (factoryOwned && (unresolved || !projects.size))
    return { allows: null, unresolved: { authority, reason } };
  if (!projects.size) return { allows: unchanged() ? unchanged : null };
  const unavailable: FactoryAdmission = {
    allows: null,
    unresolved: { authority, reason: "Local Factory pause authority unavailable" },
  };
  try {
    const snapshot = await options.captureFactoryAuthority();
    if ([...projects].some((project) => snapshot.read(project) === "unavailable"))
      return unavailable;
    const allows = () =>
      unchanged() && [...projects].every((project) => snapshot.read(project) === "running");
    return { allows: allows() ? allows : null };
  } catch {
    return unavailable;
  }
}
