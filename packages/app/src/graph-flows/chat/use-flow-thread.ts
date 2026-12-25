import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import AsyncStorage from "@/storage/app-storage";
import { guardDraftClientBeforeDispatch } from "@/agent-profiles/internal/draft-node-access-guard";
import { materializeAgentProfile } from "@/agent-profiles/internal/materialize-profile";
import { useFetchQuery } from "@/data/query";
import { queryClient } from "@/data/query-client";
import { readFlowChat, writeFlowChatThread } from "@/graph-flows/model/flow-store";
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
import { closeAttempt, isGivenUp, openAttempt, readAttempt } from "./attempt";
import { firstBrief, flowUpdate, type ChatFlow } from "./brief";
import { flowContent } from "./proposal";
import { isOwnersThread } from "./thread-check";

/** A hint for people and tools. Any agent can set it, so the panel never finds a thread by it. */
export const FLOW_CHAT_LABEL = "vorteo.flow-chat";

export interface FlowThread {
  agentId: string;
  workspaceId: string;
}

function threadKey(serverId: string, flowId: string) {
  return ["flow-chat-thread", serverId, flowId] as const;
}

interface FlowChatState {
  thread: FlowThread | null;
  /** This device started a chat that it can no longer use. */
  lost: boolean;
  /** A first message that may not have reached the Host. */
  unsent: string | null;
}

async function findThread(client: DaemonClient, threadId: string): Promise<FlowThread | null> {
  const agent = (await client.fetchAgent({ agentId: threadId }))?.agent;
  return agent?.workspaceId && isOwnersThread(agent, threadId)
    ? { agentId: agent.id, workspaceId: agent.workspaceId }
    : null;
}

interface FlowOnHost {
  client: DaemonClient;
  serverId: string;
  flowId: string;
}

/** Whether an unanswered first message made its thread after all. That thread is then the chat. */
async function settleAttempt(
  { client, serverId, flowId }: FlowOnHost,
  uid: string,
): Promise<{ started: FlowThread | null; text: string | null }> {
  const attempt = await readAttempt(uid);
  if (!attempt) return { started: null, text: null };
  const started = await findThread(client, attempt.threadId);
  if (started) await writeFlowChatThread(serverId, flowId, uid, started.agentId);
  const over = started !== null || isGivenUp(attempt);
  if (over) await closeAttempt(uid);
  return { started, text: started || !over ? attempt.text : null };
}

async function readFlowThread(flow: FlowOnHost): Promise<FlowChatState> {
  const { uid, threadId } = await readFlowChat(flow.serverId, flow.flowId);
  const { started, text } = await settleAttempt(flow, uid);
  if (started) return { thread: started, lost: false, unsent: null };
  const thread = threadId === null ? null : await findThread(flow.client, threadId);
  return { thread, lost: threadId !== null && thread === null, unsent: text };
}

/** The thread this device started about a flow. `undefined` until the Host has answered. */
export function useFlowThread(
  serverId: string,
  flowId: string,
): {
  thread: FlowThread | null | undefined;
  lost: boolean;
  unsent: string | null;
  failed: boolean;
} {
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
    queryFn: () => readFlowThread({ client: client!, serverId, flowId }),
  });
  // A thread archived or handed to another agent meanwhile closes here without another read.
  const threadId = data?.thread?.agentId ?? "";
  const lostSince = useSessionStore((state) => {
    const agent = state.sessions[serverId]?.agents.get(threadId);
    return agent !== undefined && !isOwnersThread(agent, threadId);
  });
  return {
    thread: lostSince ? null : data?.thread,
    lost: lostSince || data?.lost === true,
    unsent: data?.unsent ?? null,
    failed: isError,
  };
}

/** The Host still works on, or has settled, the same attempt with other words in it. */
function isAnotherMessage(error: string | null): boolean {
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
  const onHost = { client, serverId, flowId: flow.id };
  const show = (thread: FlowThread) =>
    queryClient.setQueryData(threadKey(serverId, flow.id), {
      thread,
      lost: false,
      unsent: null,
    } satisfies FlowChatState);

  const earlier = await settleAttempt(onHost, uid);
  if (earlier.started) {
    // The earlier message did arrive. Other words since then belong in the same chat.
    if (earlier.text !== text) {
      await client.sendAgentMessage(earlier.started.agentId, text, {
        attachments: [flowUpdate(flow, words.attachment)],
      });
      await rememberShown(earlier.started.agentId, flow);
    }
    show(earlier.started);
    return;
  }

  const { threadId } = await openAttempt(uid, text);
  await rememberShown(threadId, flow);
  const profile = materializeAgentProfile(input.profile);
  const created = await client
    .createWorkspace({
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
    })
    .catch((reason: unknown) => {
      if (isAnotherMessage(toErrorMessage(reason))) throw new Error(words.stillStarting);
      throw reason;
    });
  if (created.workspace) {
    store.acceptWorkspaceSnapshots(serverId, [normalizeWorkspaceDescriptor(created.workspace)]);
  }
  if (created.agent) {
    store.acceptAgentSnapshot(serverId, normalizeAgentSnapshot(created.agent, serverId));
  }
  // Read back rather than taken from the answer: a thread can exist although starting it failed.
  const { started } = await settleAttempt(onHost, uid);
  if (started) {
    show(started);
    return;
  }
  // The Host answered for this very attempt and made no thread, so the next one is a new one.
  if (created.creation?.phase === "failed") await closeAttempt(uid);
  throw new Error(
    isAnotherMessage(created.error) ? words.stillStarting : (created.error ?? words.disconnected),
  );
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
