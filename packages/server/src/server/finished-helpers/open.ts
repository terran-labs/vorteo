import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { FinishSubscriptions } from "../agent/finish-subscriptions/index.js";
import { TaskOwnerEvidenceStore } from "../authorization/task-owner-evidence.js";
import type { PreviewsService } from "../previews/service.js";
import { readRunStandings } from "../runs/standing.js";
import type { ScheduleStore } from "../schedule/store.js";
import type { VoiceAssistantWebSocketServer } from "../websocket-server.js";
import { activeFactoryMembership } from "../workspace-lifecycle/policy.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { createHelperMemory } from "./memory.js";
import {
  createFinishedHelpers,
  NO_FINISHED_HELPERS,
  type FinishedHelpers,
  type FinishedHelpersDependencies,
} from "./service.js";

export interface FinishedHelpersOptions extends Pick<
  FinishedHelpersDependencies,
  "announce" | "logger"
> {
  /** Null or absent turns this off. */
  quietHours: number | null | undefined;
  paseoHome: string;
  serverId: string;
  agentManager: FinishedHelpersDependencies["agentManager"] &
    Pick<AgentManager, "countActiveProviderSubagents" | "hasInFlightRun" | "listAgents">;
  agentStorage: Pick<AgentStorage, "hasEveryRecord" | "loadedRecords">;
  schedules: Pick<ScheduleStore, "listComplete">;
  /** Throws until the workspaces are loaded, and that keeps every thread listed. */
  workspaces: { getLoadedRecord(workspaceId: string): PersistedWorkspaceRecord | null };
  previews: Pick<PreviewsService, "globalLiveUrls">;
  finishSubscriptions: Pick<FinishSubscriptions, "hasPendingForCaller" | "hasPendingForChild">;
  /** Null until the daemon accepts connections. */
  server(): Pick<
    VoiceAssistantWebSocketServer,
    "agentMessages" | "ownerCommands" | "queuedMessageCount"
  > | null;
  /** Tests move this. */
  timer?: () => number;
}

/** The answers from this daemon's own files and services. */
export function openFinishedHelpers(options: FinishedHelpersOptions): FinishedHelpers {
  const { quietHours, paseoHome, agentManager, agentStorage, finishSubscriptions } = options;
  if (typeof quietHours !== "number") return NO_FINISHED_HELPERS;
  const receipts = new TaskOwnerEvidenceStore(paseoHome);
  return createFinishedHelpers({
    quietHours,
    agentManager,
    memory: createHelperMemory(paseoHome, options.timer),
    announce: options.announce,
    logger: options.logger,
    sources: {
      serverId: options.serverId,
      records: () => agentStorage.loadedRecords(),
      hasEveryRecord: () => agentStorage.hasEveryRecord(),
      loaded: () => agentManager.listAgents({ includeInternal: true }),
      hasInFlightRun: (agentId) => agentManager.hasInFlightRun(agentId),
      isWaitedOn(agentId) {
        const server = options.server();
        // Before the server is up nobody can say, and that keeps the thread.
        if (!server) return true;
        return (
          finishSubscriptions.hasPendingForCaller(agentId) ||
          finishSubscriptions.hasPendingForChild(agentId) ||
          server.ownerCommands.hasRunningCommand(agentId) ||
          server.agentMessages.hasPending(agentId) ||
          server.queuedMessageCount(agentId) > 0 ||
          agentManager.countActiveProviderSubagents(agentId) > 0
        );
      },
      isInReservedWorkspace({ workspaceId }) {
        const workspace = options.workspaces.getLoadedRecord(workspaceId ?? "");
        return (
          !workspace ||
          Boolean(workspace.archivedAt || workspace.protected || activeFactoryMembership(workspace))
        );
      },
    },
    readers: {
      runs: () => readRunStandings(paseoHome),
      schedules: () => options.schedules.listComplete(),
      previewing: async () => {
        const { versions } = await options.previews.globalLiveUrls();
        return new Set(versions.map((version) => version.agentId));
      },
      hasOwnerReceipt: () => receipts.readHolders(),
    },
  });
}
