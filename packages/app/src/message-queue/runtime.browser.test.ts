import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mountMessageQueueClient, watchSharedQueue } from "./runtime";

const SERVER_ID = "server-1";
const AGENT_ID = "agent-1";
type ConnectionListener = Parameters<DaemonClient["subscribeConnectionStatus"]>[0];
type SubscriptionRequest = Parameters<DaemonClient["subscribeMessageQueue"]>[0];

class QueueClient extends DaemonClient {
  readonly requests: SubscriptionRequest[] = [];
  private connected = true;
  private readonly statusListeners = new Set<ConnectionListener>();

  constructor() {
    super({ url: "ws://example.test", clientId: "queue-test" });
  }

  override get isConnected() {
    return this.connected;
  }

  override getLastServerInfoMessage(): ReturnType<DaemonClient["getLastServerInfoMessage"]> {
    return {
      status: "server_info",
      serverId: SERVER_ID,
      hostname: null,
      version: null,
      features: { durableMessageQueue: true },
    };
  }

  override subscribeConnectionStatus(listener: ConnectionListener) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  override async subscribeMessageQueue({ agentId, subscribed }: SubscriptionRequest) {
    this.requests.push({ agentId, subscribed });
    return {
      requestId: String(this.requests.length),
      agentId,
      snapshot: { agentId, revision: 1, paused: false, items: [] },
      error: null,
    };
  }

  setConnected(connected: boolean) {
    this.connected = connected;
    const status = connected ? { status: "connected" as const } : { status: "idle" as const };
    for (const listener of this.statusListeners) listener(status);
  }
}

describe("watching a shared queue", () => {
  let client: QueueClient;
  let unmount: () => void;
  const onError = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onError.mockClear();
    client = new QueueClient();
    unmount = mountMessageQueueClient(SERVER_ID, client);
  });

  afterEach(() => {
    unmount();
    vi.useRealTimers();
  });

  test("reuses a confirmed subscription during an immediate rewatch", async () => {
    const release = watchSharedQueue(SERVER_ID, AGENT_ID, onError);
    await vi.advanceTimersByTimeAsync(0);
    release();

    const releaseAgain = watchSharedQueue(SERVER_ID, AGENT_ID, onError);
    await vi.advanceTimersByTimeAsync(1_500);
    const requestsWhileWatched = client.requests.slice();
    releaseAgain();
    await vi.advanceTimersByTimeAsync(1_500);

    expect(requestsWhileWatched).toEqual([{ agentId: AGENT_ID, subscribed: true }]);
    expect(client.requests).toEqual([
      { agentId: AGENT_ID, subscribed: true },
      { agentId: AGENT_ID, subscribed: false },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  test("subscribes again when a queue is released offline and watched after a reconnect", async () => {
    const release = watchSharedQueue(SERVER_ID, AGENT_ID, onError);
    await vi.advanceTimersByTimeAsync(0);
    client.setConnected(false);
    release();
    await vi.advanceTimersByTimeAsync(500);
    client.setConnected(true);

    const releaseAgain = watchSharedQueue(SERVER_ID, AGENT_ID, onError);
    await vi.advanceTimersByTimeAsync(1_500);
    const requestsWhileWatched = client.requests.slice();
    releaseAgain();

    expect(requestsWhileWatched).toEqual([
      { agentId: AGENT_ID, subscribed: true },
      { agentId: AGENT_ID, subscribed: true },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });
});
