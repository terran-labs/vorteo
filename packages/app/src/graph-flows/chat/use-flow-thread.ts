import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import AsyncStorage from "@/storage/app-storage";
import { guardDraftClientBeforeDispatch } from "@/agent-profiles/internal/draft-node-access-guard";
import { materializeAgentProfile } from "@/agent-profiles/internal/materialize-profile";
import { useFetchQuery } from "@/data/query";
import { queryClient } from "@/data/query-client";
import { readFlowChat, writeFlowChatThread } from "@/graph-flows/model/flow-store";
import { deviceLock } from "@/graph-flows/model/shared-storage";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { NO_PROJECT_DIRECTORY } from "@/screens/new-workspace/project-picker";
import { buildWorkspaceDraftAgentConfig } from "@/screens/workspace/workspace-draft-agent-config";
import { normalizeWorkspaceDescriptor, useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { toErrorMessage } from "@/utils/error-messages";
import {
  flowChat,
  whileSending,
  type Answer,
  type FlowChatState,
  type FlowThread,
} from "./attempt";
import { firstBrief, flowUpdate, type ChatFlow } from "./brief";
import { flowContent } from "./proposal";
import { isOwnersThread } from "./thread-check";

/** A hint for people and tools. Any agent can set it, so the panel never finds a thread by it. */
export const FLOW_CHAT_LABEL = "vorteo.flow-chat";

function threadKey(serverId: string, flowId: string) {
  return ["flow-chat-thread", serverId, flowId] as const;
}

/** Long enough for a busy Host; without a limit, one lost answer would hold up every later turn. */
const FIND_TIMEOUT_MS = 15_000;

function chatOf(client: DaemonClient, serverId: string, flowId: string) {
  return flowChat(
    {
      storage: AsyncStorage,
      lock: deviceLock,
      read: () => readFlowChat(serverId, flowId),
      remember: (uid, threadId) => writeFlowChatThread(serverId, flowId, uid, threadId),
      find: async (threadId) => {
        const found = await client.fetchAgent({ agentId: threadId, timeout: FIND_TIMEOUT_MS });
        const agent = found?.agent;
        return agent?.workspaceId && isOwnersThread(agent, threadId)
          ? { agentId: agent.id, workspaceId: agent.workspaceId }
          : null;
      },
    },
    `${serverId}:${flowId}`,
  );
}

/** The thread this device started about a flow. `undefined` until the Host has answered. */
export function useFlowThread(
  serverId: string,
  flowId: string,
): Omit<FlowChatState, "thread"> & { thread: FlowThread | null | undefined; failed: boolean } {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const { data, isError } = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
    queryKey: threadKey(serverId, flowId),
    enabled: client !== null && connected,
    retry: 1,
    // The Host may still be making the thread of a message whose answer was lost.
    refetchInterval: ({ state }) => (state.data?.unsent ? 5_000 : false),
    queryFn: () => chatOf(client!, serverId, flowId).state(),
  });
  // A thread archived or handed to another agent meanwhile closes here without another read.
  const threadId = data?.thread?.agentId ?? "";
  const lostSince = useSessionStore((state) => {
    const agent = state.sessions[serverId]?.agents.get(threadId);
    return agent !== undefined && !isOwnersThread(agent, threadId);
  });
  return {
    thread: lostSince ? null : data?.thread,
    remembered: data?.remembered ?? null,
    lost: lostSince || data?.lost === true,
    unsent: data?.unsent ?? null,
    failed: isError,
  };
}

/** The Host has, or is still making, this thread from other words. */
function hasOtherWords(error: string | null): boolean {
  return error?.endsWith("_request_key_conflict") === true;
}

/**
 * Starts a thread about a flow with the owner's first message, and makes it the flow's chat. One
 * message starts one thread at most, also when the Host's answer is lost and the page reloaded.
 */
export async function startFlowThread(input: {
  serverId: string;
  profile: AgentProfile;
  flow: ChatFlow;
  text: string;
  /** The chat the owner had before them when they wrote the message, if any. */
  replaces: string | null;
  words: { title: string; attachment: string; disconnected: string; stillStarting: string };
}): Promise<void> {
  const { serverId, flow, text, words } = input;
  const store = getHostRuntimeStore();
  const { uid } = await readFlowChat(serverId, flow.id);
  const client = await guardDraftClientBeforeDispatch({
    serverId,
    profileId: input.profile.id,
    queryClient,
    resolveClient: () => store.getClient(serverId),
    disconnectedMessage: words.disconnected,
  });
  const chat = chatOf(client, serverId, flow.id);
  // Never fails: the message is sent by then, and an error would have the owner send it twice.
  const show = () => queryClient.invalidateQueries({ queryKey: threadKey(serverId, flow.id) });

  // Decided only now: while the checks above ran, the page may have found the chat it was missing.
  const start = await chat.start(text, input.replaces);
  if (start.kind === "existing") {
    if (!start.delivered) {
      await client.sendAgentMessage(start.thread.agentId, text, {
        attachments: [flowUpdate(flow, words.attachment)],
      });
      await rememberShown(start.thread.agentId, flow);
    }
    await show();
    return;
  }

  const { threadId } = start;
  await rememberShown(threadId, flow);
  const profile = materializeAgentProfile(input.profile);
  const created = await whileSending(threadId, () =>
    client.createWorkspace({
      idempotencyKey: `flow-chat:${threadId}`,
      source: { kind: "directory", path: NO_PROJECT_DIRECTORY },
      title: words.title,
      agent: {
        agentId: threadId,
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
        initialPrompt: text,
        clientMessageId: `flow-chat:${threadId}:first`,
        attachments: [firstBrief(flow, words.attachment)],
        labels: { [FLOW_CHAT_LABEL]: uid },
      },
    }),
  ).catch(async (reason: unknown) => {
    if (!hasOtherWords(toErrorMessage(reason))) throw reason;
    await chat.finish(threadId, text, "other-words");
    throw new Error(words.stillStarting);
  });
  if (created.workspace) {
    store.acceptWorkspaceSnapshots(serverId, [normalizeWorkspaceDescriptor(created.workspace)]);
  }
  if (created.agent) {
    store.acceptAgentSnapshot(serverId, normalizeAgentSnapshot(created.agent, serverId));
  }
  let answer: Answer = created.creation?.phase === "failed" ? "refused" : "made";
  if (hasOtherWords(created.error)) answer = "other-words";
  const thread = await chat.finish(threadId, text, answer);
  if (answer === "other-words") throw new Error(words.stillStarting);
  if (!thread) throw new Error(created.error ?? words.disconnected);
  await show();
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
