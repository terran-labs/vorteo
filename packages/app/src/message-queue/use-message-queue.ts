import { useFetchQuery } from "@/data/query";
import { useCallback, useEffect, useState, useRef, useMemo } from "react";
import { useMutation } from "@tanstack/react-query";
import type { QueueChangeOperation, QueueItem } from "@getpaseo/protocol/message-queue";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useReportActionError } from "@/hooks/use-action-error";
import { toErrorMessage } from "@/utils/error-messages";

import { generateMessageId } from "@/types/stream";
import { canRequestImmediateDelivery, type OutboxRecord } from "./outbox-record";
import {
  flushMessageOutbox,
  messageOutbox,
  messageOutboxKey,
  messageQueueKey,
  readSharedQueue,
  refreshMessageOutbox,
  sendQueueReview,
  watchSharedQueue,
  subscribeQueue,
} from "./runtime";

export type QueueAction = QueueChangeOperation extends infer T
  ? T extends QueueChangeOperation
    ? Omit<T, "operationId">
    : never
  : never;
export interface MessageOutboxState {
  records: OutboxRecord[] | null;
  error: string | null;
}

function selectLiveActiveTurnId(
  session: ReturnType<typeof useSessionStore.getState>["sessions"][string] | undefined,
  agentId: string,
): string | null {
  const turn = session?.agents.get(agentId)?.turn ?? session?.agentDetails.get(agentId)?.turn;
  return turn?.phase === "open" ? turn.turnId : null;
}

export function useMessageQueue(serverId: string, agentId: string) {
  const active = useRetainedPanelActive();
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.durableMessageQueue === true,
  );
  const editHold = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.messageQueueEditHold === true,
  );
  const review = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.messageQueueReview === true,
  );
  const archived = useSessionStore(
    (state) => !!state.sessions[serverId]?.agents.get(agentId)?.archivedAt,
  );
  const activeTurnId = useSessionStore((state) =>
    selectLiveActiveTurnId(state.sessions[serverId], agentId),
  );
  const enabled = active && supported && connected && !!agentId;
  const sendingNow = useRef(false);
  const reportError = useReportActionError();
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const reconnectError = useFetchQuery<string | null>({
    dataShape: "value",
    queryKey: ["messageQueueSubscriptionError", serverId, agentId],
    queryFn: async () => null,
    enabled: false,
    // Runtime writes this disabled query; the fetch policy still requires a finite value.
    staleTimeMs: 0,
  });
  useEffect(() => {
    if (!enabled) return;
    setSubscriptionError(null);
    return watchSharedQueue(serverId, agentId, (error) =>
      setSubscriptionError(toErrorMessage(error)),
    );
  }, [enabled, serverId, agentId]);
  const queue = useFetchQuery({
    dataShape: "value",
    queryKey: messageQueueKey(serverId, agentId),
    queryFn: () => readSharedQueue(serverId, agentId),
    enabled,
    retry: false,
    staleTimeMs: 0,
  });
  const outbox = useFetchQuery<MessageOutboxState>({
    dataShape: "value",
    queryKey: messageOutboxKey(serverId),
    enabled: active,
    queryFn: async () => ({
      records: (await messageOutbox.list()).filter((record) => record.serverId === serverId),
      error: null,
    }),
    refetchOnWindowFocus: true,
    staleTimeMs: 0,
    retry: false,
  });
  const immediateAllowed =
    !outbox.data?.error &&
    !outbox.error &&
    canRequestImmediateDelivery({ snapshot: queue.data, records: outbox.data?.records, agentId });
  const mutation = useMutation({
    mutationFn: async (action: QueueAction) => {
      if (!enabled || archived)
        throw new Error("Connect to the host and restore the thread to change its queue.");
      const immediate = action.kind === "send_now";
      if (immediate && (sendingNow.current || !immediateAllowed))
        throw new Error("Wait for the current queue operation before sending another message now.");
      if (immediate) sendingNow.current = true;
      try {
        const operationId = generateMessageId();
        const operation: QueueChangeOperation =
          action.kind === "send_now"
            ? {
                ...action,
                expectedTurnId: selectLiveActiveTurnId(
                  useSessionStore.getState().sessions[serverId],
                  agentId,
                ),
                operationId,
              }
            : { ...action, operationId };
        await messageOutbox.commit({
          serverId,
          agentId,
          createdAt: Date.now(),
          operation,
          localAttachments: [],
        });
        await refreshMessageOutbox(serverId);
        await flushMessageOutbox(serverId);
        await queue.refetch();
        if (action.kind === "reorder") {
          // Flushing preserves rejected/uncertain operations for recovery instead
          // of throwing. The list must still retire its optimistic order.
          const retained = (await messageOutbox.list()).find(
            (record) =>
              record.serverId === serverId &&
              record.agentId === agentId &&
              record.operation.operationId === operationId,
          );
          if (retained)
            throw new Error(
              retained.error?.message ??
                "Queue order is not confirmed. Reconnect and review the pending change.",
            );
        }
      } finally {
        if (immediate) sendingNow.current = false;
      }
    },
    // Queue actions report failures as toasts; durable queue state renders in the card.
    onError: reportError,
    retry: false,
  });
  const pending = useMemo(
    () => outbox.data?.records?.filter((record) => record.agentId === agentId) ?? [],
    [agentId, outbox.data?.records],
  );
  const canMutate = enabled && !archived && !mutation.isPending && !!queue.data;
  const canSendNow = canMutate && immediateAllowed;
  const revision = queue.data?.revision;
  const setReview = useCallback(
    (reviewEnabled: boolean) => {
      if (revision === undefined) return;
      void sendQueueReview(serverId, agentId, {
        kind: "set_review",
        operationId: generateMessageId(),
        enabled: reviewEnabled,
        expectedRevision: revision,
      }).catch(reportError);
    },
    [agentId, reportError, revision, serverId],
  );
  const setPrivate = useCallback(
    (item: QueueItem, hidden: boolean) => {
      void sendQueueReview(serverId, agentId, {
        kind: "set_private",
        operationId: generateMessageId(),
        messageId: item.id,
        expectedRevision: item.revision,
        private: hidden,
      }).catch(reportError);
    },
    [agentId, reportError, serverId],
  );
  return {
    visible: true,
    supported,
    /** The daemon holds a message from delivery while it is being edited. */
    editHold,
    /** The daemon lets the owner allow an agent to read waiting messages during a turn. */
    review,
    setReview,
    setPrivate,
    connected,
    activeTurnId,
    snapshot: queue.data,
    pending,
    canSendNow,
    error: firstQueueError(
      [queue.error, outbox.error],
      outbox.data?.error,
      subscriptionError ?? reconnectError.data ?? null,
    ),
    loading: enabled && queue.isPending,
    busy: mutation.isPending,
    canMutate,
    mutate: mutation.mutateAsync,
    refresh: () => {
      setSubscriptionError(null);
      void subscribeQueue(serverId, agentId, true).catch((error: unknown) =>
        setSubscriptionError(toErrorMessage(error)),
      );
      void queue.refetch();
      void flushMessageOutbox(serverId);
    },
    retry: async (record: OutboxRecord) => {
      await messageOutbox.retry({
        serverId,
        agentId,
        operationId: record.operation.operationId,
      });
      await flushMessageOutbox(serverId);
    },
    dismissCommand: async (record: OutboxRecord) => {
      await messageOutbox.dismissCommand({
        serverId,
        agentId,
        operationId: record.operation.operationId,
      });
      await refreshMessageOutbox(serverId);
    },
    keepLocalCopy: async (record: OutboxRecord) => {
      await messageOutbox.keepRejectedCopy({
        serverId,
        agentId,
        operationId: record.operation.operationId,
      });
      await refreshMessageOutbox(serverId);
      await flushMessageOutbox(serverId);
    },
    sendEditAsNewMessage: async (record: OutboxRecord) => {
      await messageOutbox.resendRejectedEdit(
        { serverId, agentId, operationId: record.operation.operationId },
        Date.now(),
      );
      await refreshMessageOutbox(serverId);
      await flushMessageOutbox(serverId);
    },
    removeLocalCopy: async (record: OutboxRecord) => {
      await messageOutbox.removeRejectedCopy({
        serverId,
        agentId,
        operationId: record.operation.operationId,
      });
      await refreshMessageOutbox(serverId);
    },
  };
}

export type MessageQueueControl = ReturnType<typeof useMessageQueue>;

function firstQueueError(
  errors: (Error | null)[],
  stored: string | null | undefined,
  subscription: string | null,
): string | null {
  const error = errors.find((candidate) => candidate !== null);
  return error ? toErrorMessage(error) : (stored ?? subscription);
}
