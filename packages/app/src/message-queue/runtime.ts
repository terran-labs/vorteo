import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  QueueEditHoldOperation,
  QueueReviewOperation,
  QueueSnapshot,
} from "@getpaseo/protocol/message-queue";
import { queryClient } from "@/data/query-client";
import { acceptQueuedAnswers } from "@/open-questions/send-answer";
import { queueAttachmentStore } from "./attachment-store";
import { createOutboxStorage } from "./outbox-storage";
import { notifyOutboxChange, watchOutboxChanges } from "./outbox-notifications";
import { QueueOutbox } from "./outbox";
import { editHoldSnapshot } from "./edit-draft-session";
import { useSessionStore } from "@/stores/session-store";
import { legacyImportOperationId } from "./legacy";
import { toErrorMessage } from "@/utils/error-messages";

export const messageQueueKey = (serverId: string, agentId: string) =>
  ["messageQueue", serverId, agentId] as const;
export const messageOutboxKey = (serverId: string) => ["messageOutbox", serverId] as const;

const clients = new Map<string, DaemonClient>();
const running = new Map<string, Promise<void>>();
const requested = new Set<string>();
const refreshGenerations = new Map<string, number>();
const watched = new Map<string, Map<string, number>>();
const UNSUBSCRIBE_GRACE_MS = 1_500;
/** Queues nobody watches any more, per host, with the timer that will unsubscribe each. */
const lingering = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
/**
 * Queues the current connection has confirmed as subscribed, per host. Only these can be kept
 * across a release: a subscribe still in flight, a failed one, or one made on a connection that
 * has since dropped must be sent again.
 */
const confirmed = new Map<string, Set<string>>();

export async function readSharedQueue(serverId: string, agentId: string): Promise<QueueSnapshot> {
  const result = await requireQueueClient(serverId).readMessageQueue(agentId);
  if (result.error || !result.snapshot)
    throw new Error(result.error?.message ?? "Queue state is unavailable.");
  applyQueueSnapshot(serverId, result.snapshot);
  return (
    queryClient.getQueryData<QueueSnapshot>(messageQueueKey(serverId, agentId)) ?? result.snapshot
  );
}

export async function subscribeQueue(
  serverId: string,
  agentId: string,
  subscribed: boolean,
): Promise<void> {
  const client = requireQueueClient(serverId);
  const queues = confirmed.get(serverId) ?? new Set<string>();
  confirmed.set(serverId, queues);
  queues.delete(agentId);
  const result = await client.subscribeMessageQueue({ agentId, subscribed });
  if (result.error || !result.snapshot)
    throw new Error(result.error?.message ?? "Queue subscription failed.");
  // Each connection has its own set, even when a reconnect reuses the client.
  if (confirmed.get(serverId) !== queues || !client.isConnected) return;
  if (subscribed) queues.add(agentId);
  applyQueueSnapshot(serverId, result.snapshot);
  queryClient.setQueryData(["messageQueueSubscriptionError", serverId, agentId], null);
}

export function watchSharedQueue(
  serverId: string,
  agentId: string,
  onError: (error: unknown) => void,
): () => void {
  const host = watched.get(serverId) ?? new Map<string, number>();
  watched.set(serverId, host);
  const count = host.get(agentId) ?? 0;
  host.set(agentId, count + 1);
  if (!count && !keepLingeringSubscription(serverId, agentId))
    void subscribeQueue(serverId, agentId, true).catch(onError);
  return () => {
    const remaining = (host.get(agentId) ?? 1) - 1;
    if (remaining) {
      host.set(agentId, remaining);
      return;
    }
    host.delete(agentId);
    if (!host.size) watched.delete(serverId);
    // A connection that is down holds no subscription to keep.
    if (!clients.get(serverId)?.isConnected) return;
    // An effect that releases its queues and takes them again at once must not resubscribe each.
    const timers = lingering.get(serverId) ?? new Map<string, ReturnType<typeof setTimeout>>();
    lingering.set(serverId, timers);
    timers.set(
      agentId,
      setTimeout(() => {
        timers.delete(agentId);
        if (!timers.size && lingering.get(serverId) === timers) lingering.delete(serverId);
        unsubscribeReleasedQueue(serverId, agentId);
      }, UNSUBSCRIBE_GRACE_MS),
    );
  };
}

/** True when the queue was released within the grace window and its subscription still stands. */
function keepLingeringSubscription(serverId: string, agentId: string): boolean {
  const timers = lingering.get(serverId);
  const timer = timers?.get(agentId);
  if (!timers || timer === undefined) return false;
  clearTimeout(timer);
  timers.delete(agentId);
  if (!timers.size) lingering.delete(serverId);
  return confirmed.get(serverId)?.has(agentId) === true;
}

function unsubscribeReleasedQueue(serverId: string, agentId: string): void {
  if (clients.get(serverId)?.isConnected)
    void subscribeQueue(serverId, agentId, false).catch(() => {});
}

/**
 * Ends every grace window now. A lost or replaced connection took the subscriptions with it, so
 * a queue watched again afterwards has to subscribe; a live one is unsubscribed straight away.
 */
function settleLingeringQueues(serverId: string): void {
  const timers = lingering.get(serverId);
  lingering.delete(serverId);
  for (const [agentId, timer] of timers ?? []) {
    clearTimeout(timer);
    unsubscribeReleasedQueue(serverId, agentId);
  }
  confirmed.delete(serverId);
}

export function requireQueueClient(serverId: string): DaemonClient {
  const client = clients.get(serverId);
  if (!client?.isConnected) throw new Error("Connect to the host to synchronize queued messages.");
  if (!client.getLastServerInfoMessage()?.features?.durableMessageQueue)
    throw new Error("Update the host to use shared message queues.");
  return client;
}

export function queueEditHoldSupported(serverId: string): boolean {
  return clients.get(serverId)?.getLastServerInfoMessage()?.features?.messageQueueEditHold === true;
}

/** Holds are short-lived and renewed, so they bypass the durable outbox and are never replayed. */
export async function sendQueueEditHold(
  serverId: string,
  agentId: string,
  operation: QueueEditHoldOperation,
): Promise<void> {
  const result = await requireQueueClient(serverId).mutateMessageQueue(agentId, operation);
  applyQueueSnapshot(serverId, editHoldSnapshot(result));
}

// COMPAT(messageQueueReview): added 2026-12-23, remove after 2027-06-23 once the daemon floor
// includes queue review. Older daemons reject the review operations.
export function queueReviewSupported(serverId: string): boolean {
  return clients.get(serverId)?.getLastServerInfoMessage()?.features?.messageQueueReview === true;
}

/**
 * Review settings are sent straight to the host and never replayed from the outbox: a choice
 * about what an agent may read early must not take effect later than the owner made it.
 */
export async function sendQueueReview(
  serverId: string,
  agentId: string,
  operation: QueueReviewOperation,
): Promise<void> {
  const result = await requireQueueClient(serverId).mutateMessageQueue(agentId, operation);
  if (result.error) throw new Error(result.error.message);
  if (!result.snapshot) throw new Error("Queue state is unavailable.");
  applyQueueSnapshot(serverId, result.snapshot);
}

export function applyQueueSnapshot(serverId: string, snapshot: QueueSnapshot): void {
  const current = queryClient.getQueryData<QueueSnapshot>(
    messageQueueKey(serverId, snapshot.agentId),
  );
  if (current && current.revision > snapshot.revision) return;
  queryClient.setQueryData(messageQueueKey(serverId, snapshot.agentId), snapshot);
  acceptQueuedAnswers(serverId, snapshot);
  void messageOutbox
    .reconcile(serverId, snapshot)
    .then(() => refreshMessageOutbox(serverId))
    .catch((error: unknown) => {
      queryClient.setQueryData(messageOutboxKey(serverId), {
        records: null,
        error: toErrorMessage(error),
      });
    });
}

export const messageOutbox = new QueueOutbox(createOutboxStorage(), {
  localChanged: notifyOutboxChange,
  async upload(serverId, attachment) {
    const base64 = await queueAttachmentStore.encodeBase64({
      attachment: attachment.metadata,
    });
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const result = await requireQueueClient(serverId).uploadFile({
      fileName: attachment.metadata.fileName ?? `${attachment.metadata.id}.bin`,
      mimeType: attachment.metadata.mimeType,
      bytes,
    });
    if (!result.file) throw new Error(result.error ?? "The attachment could not be uploaded.");
    return { ...result.file, kind: attachment.kind };
  },
  mutate: (serverId, agentId, operation) =>
    requireQueueClient(serverId).mutateMessageQueue(agentId, operation),
  changed: (snapshot, serverId) => applyQueueSnapshot(serverId, snapshot),
  read: readSharedQueue,
  async discarded(record) {
    await Promise.allSettled(
      record.localAttachments.map(({ metadata }) =>
        queueAttachmentStore.delete({ attachment: metadata }),
      ),
    );
  },
  async acknowledged(record) {
    const operation = record.operation;
    if (
      operation.kind === "enqueue" &&
      operation.operationId === legacyImportOperationId(operation.messageId)
    ) {
      useSessionStore.getState().setQueuedMessages(record.serverId, (queues) => {
        const next = new Map(queues);
        next.set(
          record.agentId,
          (queues.get(record.agentId) ?? []).filter(
            (message) => message.id !== operation.messageId,
          ),
        );
        return next;
      });
    }
    await Promise.allSettled(
      record.localAttachments.map(({ metadata }) =>
        queueAttachmentStore.delete({ attachment: metadata }),
      ),
    );
  },
});

export async function refreshMessageOutbox(
  serverId: string,
  error: string | null = null,
): Promise<void> {
  const generation = (refreshGenerations.get(serverId) ?? 0) + 1;
  refreshGenerations.set(serverId, generation);
  const records = (await messageOutbox.list()).filter((record) => record.serverId === serverId);
  if (refreshGenerations.get(serverId) === generation)
    queryClient.setQueryData(messageOutboxKey(serverId), { records, error });
}

export function flushMessageOutbox(serverId: string): Promise<void> {
  requested.add(serverId);
  const current = running.get(serverId);
  if (current) return current;
  const run = (async () => {
    do {
      requested.delete(serverId);
      await messageOutbox.flush(serverId);
      await refreshMessageOutbox(serverId);
    } while (requested.has(serverId));
  })()
    .catch(async (error: unknown) => {
      const message = toErrorMessage(error);
      try {
        await refreshMessageOutbox(serverId, message);
      } catch {
        queryClient.setQueryData(messageOutboxKey(serverId), {
          records: null,
          error: message,
        });
      }
    })
    .finally(() => {
      running.delete(serverId);
      if (requested.has(serverId)) return flushMessageOutbox(serverId);
    });
  running.set(serverId, run);
  return run;
}

export function mountMessageQueueClient(serverId: string, client: DaemonClient): () => void {
  if (clients.get(serverId) !== client) settleLingeringQueues(serverId);
  clients.set(serverId, client);
  const stopWatchingOutbox = watchOutboxChanges((notice) => {
    if (notice.serverId !== null && notice.serverId !== serverId) return;
    void refreshMessageOutbox(serverId).catch(() => {});
    if (
      notice.flush &&
      client.isConnected &&
      client.getLastServerInfoMessage()?.features?.durableMessageQueue
    )
      void flushMessageOutbox(serverId);
  });
  // Render local pending records even when the host is offline or a request stalls.
  void refreshMessageOutbox(serverId).catch(() => {});
  let synchronized = false;
  const synchronize = () => {
    if (clients.get(serverId) !== client) return;
    if (!client.isConnected) {
      synchronized = false;
      settleLingeringQueues(serverId);
      return;
    }
    if (synchronized || !client.getLastServerInfoMessage()?.features?.durableMessageQueue) return;
    synchronized = true;
    void flushMessageOutbox(serverId);
    for (const agentId of watched.get(serverId)?.keys() ?? []) {
      void subscribeQueue(serverId, agentId, true).catch((error: unknown) => {
        queryClient.setQueryData(
          ["messageQueueSubscriptionError", serverId, agentId],
          toErrorMessage(error),
        );
      });
    }
  };
  const unsubscribe = client.on("agent.queue.changed", ({ payload }) =>
    applyQueueSnapshot(serverId, payload),
  );
  const unsubscribeStatus = client.on("status", synchronize);
  const unsubscribeConnection = client.subscribeConnectionStatus(synchronize);
  synchronize();
  return () => {
    stopWatchingOutbox();
    unsubscribe();
    unsubscribeStatus();
    unsubscribeConnection();
    if (clients.get(serverId) !== client) return;
    settleLingeringQueues(serverId);
    clients.delete(serverId);
  };
}
