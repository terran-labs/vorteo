import type { AgentProfile } from "@getpaseo/protocol/messages";
import AsyncStorage from "@/storage/app-storage";
import { guardDraftClientBeforeDispatch } from "@/agent-profiles/internal/draft-node-access-guard";
import { materializeAgentProfile } from "@/agent-profiles/internal/materialize-profile";
import { useFetchQuery } from "@/data/query";
import { queryClient } from "@/data/query-client";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { NO_PROJECT_DIRECTORY } from "@/screens/new-workspace/project-picker";
import { buildWorkspaceDraftAgentConfig } from "@/screens/workspace/workspace-draft-agent-config";
import { normalizeWorkspaceDescriptor, useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { firstBrief, flowUpdate, type ChatFlow } from "./brief";
import { flowContent } from "./proposal";

/** Names the flow a thread is about, so its chat is found again from any device. */
export const FLOW_CHAT_LABEL = "vorteo.flow-chat";

export interface FlowThread {
  agentId: string;
  workspaceId: string;
}

function threadKey(serverId: string, flowId: string) {
  return ["flow-chat-thread", serverId, flowId] as const;
}

/** The newest open thread about a flow. `undefined` until the Host has answered. */
export function useFlowThread(
  serverId: string,
  flowId: string,
): { thread: FlowThread | null | undefined; failed: boolean } {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey: threadKey(serverId, flowId),
    enabled: client !== null && connected,
    retry: 1,
    queryFn: async (): Promise<FlowThread | null> => {
      const found = await client!.fetchAgents({
        filter: { labels: { [FLOW_CHAT_LABEL]: flowId } },
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 1 },
      });
      const agent = found.entries[0]?.agent;
      return agent?.workspaceId ? { agentId: agent.id, workspaceId: agent.workspaceId } : null;
    },
  });
  // Archiving the thread elsewhere starts the panel over without waiting for the next read.
  const archived = useSessionStore((state) => {
    const agent = state.sessions[serverId]?.agents.get(query.data?.agentId ?? "");
    return Boolean(agent?.archivedAt);
  });
  return { thread: archived ? null : query.data, failed: query.isError };
}

/** Starts a thread about a flow with the owner's first message, and makes it the flow's chat. */
export async function startFlowThread(input: {
  serverId: string;
  profile: AgentProfile;
  flow: ChatFlow;
  text: string;
  /** Stays the same when the owner sends again after a failure, so one message starts one thread. */
  attemptId: string;
  words: { title: string; attachment: string; disconnected: string };
}): Promise<void> {
  const { serverId, flow, words } = input;
  const store = getHostRuntimeStore();
  const client = await guardDraftClientBeforeDispatch({
    serverId,
    profileId: input.profile.id,
    queryClient,
    resolveClient: () => store.getClient(serverId),
    disconnectedMessage: words.disconnected,
  });
  const profile = materializeAgentProfile(input.profile);
  const created = await client.createWorkspace({
    idempotencyKey: `flow-chat:${input.attemptId}`,
    source: { kind: "directory", path: NO_PROJECT_DIRECTORY },
    title: words.title,
    agent: {
      config: {
        ...buildWorkspaceDraftAgentConfig({
          provider: profile.provider,
          profileId: profile.profileId,
          cwd: NO_PROJECT_DIRECTORY,
          modeId: profile.modeId,
          model: profile.modelId,
          thinkingOptionId: profile.thinkingOptionId,
          featureValues: profile.featureValues,
        }),
        title: words.title,
      },
      initialPrompt: input.text,
      clientMessageId: `flow-chat:${input.attemptId}:first`,
      attachments: [firstBrief(flow, words.attachment)],
      labels: { [FLOW_CHAT_LABEL]: flow.id },
    },
  });
  const { workspace, agent } = created;
  if (created.error || !workspace || !agent) throw new Error(created.error ?? words.disconnected);
  store.acceptWorkspaceSnapshots(serverId, [normalizeWorkspaceDescriptor(workspace)]);
  store.acceptAgentSnapshot(serverId, normalizeAgentSnapshot(agent, serverId));
  await rememberShown(agent.id, flow);
  queryClient.setQueryData(threadKey(serverId, flow.id), {
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? workspace.id,
  } satisfies FlowThread);
}

/** Gives the thread the flow as it is on the page now. */
export async function sendFlowToThread(input: {
  serverId: string;
  agentId: string;
  flow: ChatFlow;
  words: { message: string; attachment: string; disconnected: string };
}): Promise<void> {
  const client = getHostRuntimeStore().getClient(input.serverId);
  if (!client) throw new Error(input.words.disconnected);
  await client.sendAgentMessage(input.agentId, input.words.message, {
    attachments: [flowUpdate(input.flow, input.words.attachment)],
  });
  await rememberShown(input.agentId, input.flow);
}

function shownKey(agentId: string) {
  return ["flow-chat-shown", agentId] as const;
}

function shownStorageKey(agentId: string): string {
  return `flow-chat-shown:${agentId}`;
}

async function rememberShown(agentId: string, flow: ChatFlow): Promise<void> {
  const content = flowContent(flow.graph);
  queryClient.setQueryData(shownKey(agentId), content);
  // Without storage the panel offers to send the flow again, which does no harm.
  await AsyncStorage.setItem(shownStorageKey(agentId), content).catch(() => undefined);
}

/** The flow this device last gave the thread; null when it gave none, undefined while reading. */
export function useShownFlow(agentId: string): string | null | undefined {
  return useFetchQuery({
    dataShape: "value",
    staleTimeMs: 60_000,
    queryKey: shownKey(agentId),
    queryFn: () => AsyncStorage.getItem(shownStorageKey(agentId)),
  }).data;
}
