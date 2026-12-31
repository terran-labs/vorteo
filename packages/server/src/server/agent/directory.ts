import type { AgentSnapshotPayload } from "../messages.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import type { AgentProvider } from "./agent-sdk-types.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { isStoredAgentProviderAvailable } from "../persistence-hooks.js";

/** Public agent discovery owns workspace visibility for live and durable records. */
export class AgentDirectory {
  constructor(
    private readonly deps: {
      manager: Pick<AgentManager, "listAgents">;
      storage: Pick<AgentStorage, "list">;
      workspaces: Pick<WorkspaceRegistry, "get" | "list">;
      projectLive(agent: ManagedAgent): Promise<AgentSnapshotPayload>;
      providers: Pick<ProviderSnapshotManager, "listRegisteredProviderIds">;
      projectStored(
        record: StoredAgentRecord,
        enabled: ReadonlySet<AgentProvider>,
      ): AgentSnapshotPayload;
      isProviderVisible(provider: string): boolean;
    },
  ) {}

  /** Human prompt recency includes archived/unavailable agents without projecting their UI payloads. */
  async workspaceLastUserMessageTimes(): Promise<Map<string, string>> {
    const live = this.deps.manager.listAgents();
    const liveIds = new Set(live.map((agent) => agent.id));
    const times = new Map<string, string>();
    const record = (workspaceId: string | undefined, at: string | null | undefined) => {
      if (!workspaceId || !at) return;
      const previous = times.get(workspaceId);
      if (!previous || at > previous) times.set(workspaceId, at);
    };
    for (const agent of await this.deps.storage.list()) {
      if (!agent.internal && !liveIds.has(agent.id))
        record(agent.workspaceId, agent.lastUserMessageAt);
    }
    for (const agent of live) {
      if (!agent.internal) record(agent.workspaceId, agent.lastUserMessageAt?.toISOString());
    }
    return times;
  }

  async includes(
    agent: Pick<AgentSnapshotPayload, "workspaceId" | "internal">,
    includeBackground = false,
  ): Promise<boolean> {
    if (agent.internal) return false;
    if (includeBackground || !agent.workspaceId) return true;
    return !(await this.deps.workspaces.get(agent.workspaceId))?.background;
  }

  async list(filter?: {
    labels?: Record<string, string>;
    includeArchived?: boolean;
    includeBackground?: boolean;
    includeUnavailablePersisted?: boolean;
    workspaces?: readonly PersistedWorkspaceRecord[];
  }): Promise<AgentSnapshotPayload[]> {
    const live = this.deps.manager.listAgents();
    const liveIds = new Set(live.map((agent) => agent.id));
    const labels = Object.entries(filter?.labels ?? {});
    const workspaces =
      filter?.workspaces ??
      (filter?.includeBackground && filter?.includeArchived
        ? []
        : await this.deps.workspaces.list());
    const backgroundIds = new Set(
      filter?.includeBackground
        ? []
        : workspaces
            .filter((workspace) => workspace.background)
            .map((workspace) => workspace.workspaceId),
    );
    const archivedWorkspaceIds = new Set(
      filter?.includeArchived
        ? []
        : workspaces
            .filter((workspace) => Boolean(workspace.archivedAt))
            .map((workspace) => workspace.workspaceId),
    );
    const matches = (agent: {
      archivedAt?: string | null;
      workspaceId?: string;
      labels?: Record<string, string>;
    }) =>
      (filter?.includeArchived ||
        (!agent.archivedAt &&
          (!agent.workspaceId || !archivedWorkspaceIds.has(agent.workspaceId)))) &&
      (filter?.includeBackground || !agent.workspaceId || !backgroundIds.has(agent.workspaceId)) &&
      labels.every(([key, value]) => agent.labels?.[key] === value);
    const records = await this.deps.storage.list();
    // Take one view of account availability per listing. Disabled accounts
    // remain registered, but their threads must show as unavailable.
    const enabled = new Set(this.deps.providers.listRegisteredProviderIds({ enabledOnly: true }));
    const registered = filter?.includeUnavailablePersisted
      ? null
      : new Set(this.deps.providers.listRegisteredProviderIds());
    const stored = records
      .filter((record) => !record.internal && !liveIds.has(record.id) && matches(record))
      .filter((record) => !registered || isStoredAgentProviderAvailable(record, registered))
      .map((record) => this.deps.projectStored(record, enabled));
    const active = await Promise.all(
      live.filter(matches).map((agent) => this.deps.projectLive(agent)),
    );
    return [...active, ...stored]
      .filter(matches)
      .filter((agent) => this.deps.isProviderVisible(agent.provider));
  }
}
