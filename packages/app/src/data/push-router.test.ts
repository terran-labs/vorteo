import type { OwnedSubscription, SubscriptionObserver } from "@getpaseo/client";
import { QueryClient, QueryObserver, skipToken } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import {
  AgentSnapshotPayloadSchema,
  type MutableDaemonConfig,
  type SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { checkoutDiffQueryKey } from "@/git/query-keys";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import {
  createProviderSnapshotCache,
  type ProviderSnapshotCache,
} from "@/data/provider-snapshot-cache";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import {
  applyProvidersSnapshotUpdate,
  checkoutDiffPushRoute,
  invalidateServerDataQueriesAfterReconnect,
  mountServerDataPushRouter,
  refetchAfterPush,
  workspaceTerminalsPushRoute,
} from "@/data/push-router";

type ProvidersSnapshotUpdateMessage = Extract<
  SessionOutboundMessage,
  { type: "providers_snapshot_update" }
>;
type CheckoutDiffUpdateMessage = Extract<SessionOutboundMessage, { type: "checkout_diff_update" }>;
type SubscribeCheckoutDiffResponseMessage = Extract<
  SessionOutboundMessage,
  { type: "subscribe_checkout_diff_response" }
>;
type StatusMessage = Extract<SessionOutboundMessage, { type: "status" }>;
type TerminalsChangedMessage = Extract<SessionOutboundMessage, { type: "terminals_changed" }>;
type RouterMessage =
  | Extract<SessionOutboundMessage, { type: "provider.usage.changed" }>
  | ProvidersSnapshotUpdateMessage
  | CheckoutDiffUpdateMessage
  | SubscribeCheckoutDiffResponseMessage
  | StatusMessage
  | TerminalsChangedMessage;
type RouterMessageType = RouterMessage["type"];
type RouterHandler = (message: RouterMessage) => void;
type RouterClient = Parameters<typeof mountServerDataPushRouter>[0]["client"];

const daemonConfig: MutableDaemonConfig = {
  relay: { enabled: false },
  mcp: { injectIntoAgents: true },
  browserTools: { enabled: false },
  providers: {},
  metadataGeneration: { providers: [] },
  autoArchiveAfterMerge: false,
  enableTerminalAgentHooks: false,
  appendSystemPrompt: "",
};

function createFakeClient(
  config: { rejectCheckoutDiffSubscribe?: boolean; usageEvents?: boolean } = {},
): {
  client: RouterClient;
  emit: <K extends RouterMessageType>(message: Extract<RouterMessage, { type: K }>) => void;
  subscribeCheckoutDiffCalls: Array<{
    cwd: string;
    compare: { mode: "uncommitted" | "base" | "all"; baseRef?: string; ignoreWhitespace?: boolean };
    subscriptionId: string;
  }>;
  unsubscribeCheckoutDiffCalls: string[];
  subscribeTerminalCalls: Array<{ cwd: string; workspaceId?: string }>;
  unsubscribeTerminalCalls: Array<{ cwd: string; workspaceId?: string }>;
} {
  const handlers: Record<RouterMessageType, RouterHandler[]> = {
    "provider.usage.changed": [],
    providers_snapshot_update: [],
    checkout_diff_update: [],
    subscribe_checkout_diff_response: [],
    status: [],
    terminals_changed: [],
  };
  const subscribeCheckoutDiffCalls: Array<{
    cwd: string;
    compare: { mode: "uncommitted" | "base" | "all"; baseRef?: string; ignoreWhitespace?: boolean };
    subscriptionId: string;
  }> = [];
  const unsubscribeCheckoutDiffCalls: string[] = [];
  const subscribeTerminalCalls: Array<{ cwd: string; workspaceId?: string }> = [];
  const unsubscribeTerminalCalls: Array<{ cwd: string; workspaceId?: string }> = [];

  function on<K extends RouterMessageType>(
    type: K,
    handler: (message: Extract<RouterMessage, { type: K }>) => void,
  ): () => void {
    const routerHandler: RouterHandler = (message) => {
      if (message.type === type) {
        handler(message as Extract<RouterMessage, { type: K }>);
      }
    };
    handlers[type].push(routerHandler);
    return () => {
      handlers[type] = handlers[type].filter((candidate) => candidate !== routerHandler);
    };
  }

  function emit<K extends RouterMessageType>(message: Extract<RouterMessage, { type: K }>): void {
    for (const handler of handlers[message.type]) {
      handler(message);
    }
  }

  function observe<T extends { subscriptionId: string }>(
    snapshot: T,
    types: RouterMessageType[],
    released: () => void,
    matches: (message: RouterMessage) => boolean = () => true,
  ): OwnedSubscription<T> {
    const observers = new Set<SubscriptionObserver<T>>();
    let active = true;
    const cleanups = types.map((type) =>
      on(type, (message) => {
        if (!matches(message)) return;
        for (const observer of observers) {
          if (message.type === "subscribe_checkout_diff_response")
            observer.snapshot({ ...snapshot, ...message.payload });
          else observer.update(message);
        }
      }),
    );
    return {
      subscriptionId: snapshot.subscriptionId,
      ready: Promise.resolve(snapshot),
      subscribe: (observer) => {
        observers.add(observer);
        observer.snapshot(snapshot);
        return () => {
          observers.delete(observer);
        };
      },
      release: async () => {
        if (!active) return;
        active = false;
        cleanups.forEach((cleanup) => cleanup());
        observers.clear();
        released();
      },
    };
  }

  return {
    client: {
      async getProvidersSnapshot() {
        throw new Error("Unexpected snapshot pull");
      },
      getLastServerInfoMessage: () =>
        ({ features: { providerUsageChangedEvents: config.usageEvents } }) as unknown as ReturnType<
          NonNullable<RouterClient["getLastServerInfoMessage"]>
        >,
      observeEvents: (events) => {
        const usage = events.includes("provider.usage.changed");
        // A host without the event refuses the whole subscription.
        if (usage && !config.usageEvents) throw new Error("Unsupported event");
        return observe(
          { subscriptionId: "events", requestId: "events", events: [] },
          usage ? ["provider.usage.changed"] : ["status", "providers_snapshot_update"],
          () => {},
        );
      },
      observeCheckoutDiff(cwd, compare) {
        const subscriptionId = `server-diff-${subscribeCheckoutDiffCalls.length + 1}`;
        subscribeCheckoutDiffCalls.push({ cwd, compare, subscriptionId });
        const handle = observe(
          { subscriptionId, cwd, files: [], error: null, requestId: "subscribe-checkout-diff" },
          ["checkout_diff_update", "subscribe_checkout_diff_response"],
          () => unsubscribeCheckoutDiffCalls.push(subscriptionId),
          (message) =>
            "subscriptionId" in message.payload &&
            message.payload.subscriptionId === subscriptionId,
        );
        if (!config.rejectCheckoutDiffSubscribe) return handle;
        return {
          ...handle,
          subscribe: (observer) => {
            queueMicrotask(() => observer.error?.(new Error("subscribe failed")));
            return () => {};
          },
        };
      },
      observeTerminals(input) {
        const { signal: _signal, ...query } = input;
        subscribeTerminalCalls.push(query);
        return observe(
          {
            ...query,
            subscriptionId: `terminal-${subscribeTerminalCalls.length}`,
            requestId: "terminals",
            terminals: [],
          },
          ["terminals_changed"],
          () => unsubscribeTerminalCalls.push(query),
          (message) => message.type === "terminals_changed" && message.payload.cwd === query.cwd,
        );
      },
    },
    emit,
    subscribeCheckoutDiffCalls,
    unsubscribeCheckoutDiffCalls,
    subscribeTerminalCalls,
    unsubscribeTerminalCalls,
  };
}

function providerUpdate(generatedAt: string): ProvidersSnapshotUpdateMessage {
  return {
    type: "providers_snapshot_update",
    payload: {
      entries: [{ provider: "codex", status: "ready", enabled: true, models: [] }],
      generatedAt,
    },
  };
}

describe("server data push router", () => {
  it.each([true, false])(
    "refreshes usage and reset credits when the host reports a change (supported: %s)",
    (usageEvents) => {
      const queryClient = new QueryClient();
      const fake = createFakeClient({ usageEvents });
      const keys = [
        ["providerUsage", "server-1"],
        ["providerReset", "server-1", "claude", 1],
      ];
      for (const key of keys) queryClient.setQueryData(key, {});
      const unmount = mountServerDataPushRouter({
        queryClient,
        client: fake.client,
        serverId: "server-1",
      });
      try {
        fake.emit({ type: "provider.usage.changed", payload: {} });
        for (const key of keys)
          expect(queryClient.getQueryState(key)?.isInvalidated).toBe(usageEvents);
      } finally {
        unmount();
        queryClient.clear();
      }
    },
  );

  it("keeps a visible diff subscribed when a hidden panel switches to the same comparison", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const cwd = "/repo";
    const options = (mode: "base" | "uncommitted", enabled: boolean) => {
      const queryKey = checkoutDiffQueryKey(
        serverId,
        cwd,
        mode,
        mode === "base" ? "main" : undefined,
      );
      return {
        queryKey,
        queryFn: skipToken as typeof skipToken,
        gcTime: Infinity,
        meta: checkoutDiffPushRoute({
          enabled,
          serverId,
          cwd,
          subscriptionId: `checkoutDiff:${JSON.stringify(queryKey)}`,
          compare: { mode, ...(mode === "base" ? { baseRef: "main" } : {}) },
        }),
      };
    };
    const visible = new QueryObserver(queryClient, options("base", true));
    const hidden = new QueryObserver(queryClient, options("base", false));
    const unsubscribeVisible = visible.subscribe(() => {});
    const unsubscribeHidden = hidden.subscribe(() => {});
    const unmount = mountServerDataPushRouter({ queryClient, client: fake.client, serverId });
    try {
      visible.setOptions(options("uncommitted", true));
      hidden.setOptions(options("uncommitted", false));
      const subscription = fake.subscribeCheckoutDiffCalls.findLast(
        (call) => call.compare.mode === "uncommitted",
      )!;
      const files = [
        {
          path: "README.md",
          isNew: false,
          isDeleted: false,
          additions: 1,
          deletions: 0,
          hunks: [],
        },
      ];
      fake.emit({
        type: "checkout_diff_update",
        payload: { subscriptionId: subscription.subscriptionId, cwd, files, error: null },
      });
      expect(queryClient.getQueryData(options("uncommitted", true).queryKey)).toMatchObject({
        files,
      });
      expect(fake.unsubscribeCheckoutDiffCalls).not.toContain(subscription.subscriptionId);

      unsubscribeVisible();
      expect(fake.unsubscribeCheckoutDiffCalls).toContain(subscription.subscriptionId);
    } finally {
      unsubscribeVisible();
      unsubscribeHidden();
      unmount();
      queryClient.clear();
    }
  });

  it("retains equal diff files without reconstructing changed file bodies", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "diff-sharing";
    const cwd = "/repo";
    const queryKey = checkoutDiffQueryKey(serverId, cwd, "uncommitted", undefined, false);
    const subscriptionId = "diff-sharing";
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      meta: checkoutDiffPushRoute({
        enabled: true,
        serverId,
        cwd,
        subscriptionId,
        compare: { mode: "uncommitted" },
      }),
    });
    const unsubscribe = observer.subscribe(() => {});
    const unmount = mountServerDataPushRouter({ queryClient, client: fake.client, serverId });
    type Payload = SubscribeCheckoutDiffResponseMessage["payload"];
    const files: Payload["files"] = ["a.ts", "b.ts"].map((path) => ({
      path,
      isNew: true,
      isDeleted: false,
      additions: 2,
      deletions: 0,
      hunks: [
        {
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: 2,
          lines: [
            {
              type: "add",
              content: "const answer = 42",
              tokens: [
                { text: "const", style: "keyword" },
                { text: " answer = 42", style: null },
              ],
            },
            { type: "add", content: "answer", tokens: [{ text: "answer", style: null }] },
          ],
        },
      ],
    }));
    const publish = (incomingFiles: Payload["files"], requestId: string) => {
      fake.emit({
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: fake.subscribeCheckoutDiffCalls[0]!.subscriptionId,
          cwd,
          files: incomingFiles,
          requestId,
          error: null,
        },
      });
      return queryClient.getQueryData<Payload>(queryKey)!;
    };
    try {
      const first = publish(files, "first");
      const same = publish(structuredClone(files), "reopen");
      expect(same.files).toBe(first.files);
      expect(same.requestId).toBe("reopen");
      const changed = structuredClone(files);
      changed[0]!.hunks[0]!.lines[0]!.tokens![0]!.style = "variable";
      const next = publish(changed, "edit");
      expect(next.files[1]).toBe(first.files[1]);
      expect(next.files[0]).toBe(changed[0]);
      expect(next.files[0]!.hunks[0]!.lines[0]!.tokens![0]!.style).toBe("variable");
      expect(publish([], "deleted").files).toEqual([]);
    } finally {
      unsubscribe();
      unmount();
      queryClient.clear();
    }
  });

  it("routes provider snapshot and daemon config payloads until detached", async () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const pairingOfferKey = daemonPairingOfferQueryKey(serverId);
    const resetKey = ["providerReset", serverId, "primary"];
    const otherResetKey = ["providerReset", "other-host", "primary"];
    const accountOrderKey = ["accountOrderStatus", serverId];
    queryClient.setQueryData(accountOrderKey, { enabled: false });
    queryClient.setQueryData(resetKey, { previousAccount: true });
    queryClient.setQueryData(otherResetKey, { otherAccount: true });
    queryClient.setQueryData(pairingOfferKey, { relayEnabled: true, url: "https://pairing" });
    // Codex was on; the new config switches it off, so usage is read again at once.
    queryClient.setQueryData(daemonConfigQueryKey(serverId), {
      ...daemonConfig,
      providers: { codex: { enabled: true } },
    });
    const quotaKey = ["providerUsage", serverId];
    const reportsKey = ["usage", serverId, "reports"];
    queryClient.setQueryData(quotaKey, { providers: [] });
    queryClient.setQueryData(reportsKey, { reports: [] });
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });

    fake.emit(providerUpdate("2026-01-01T00:00:00.000Z"));
    fake.emit({
      type: "status",
      payload: {
        status: "daemon_config_changed",
        config: { ...daemonConfig, providers: { codex: { enabled: false } } },
      },
    });

    await expect
      .poll(() => queryClient.getQueryData(providersSnapshotQueryKey(serverId)))
      .toEqual({
        entries: [{ provider: "codex", status: "ready", enabled: true, models: [] }],
        generatedAt: "2026-01-01T00:00:00.000Z",
        requestId: "providers_snapshot_update",
      });
    expect(queryClient.getQueryData(daemonConfigQueryKey(serverId))).toEqual({
      ...daemonConfig,
      providers: { codex: { enabled: false } },
    });
    expect(queryClient.getQueryData(resetKey)).toBeUndefined();
    expect(queryClient.getQueryData(otherResetKey)).toEqual({ otherAccount: true });
    expect(queryClient.getQueryState(pairingOfferKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(quotaKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(reportsKey)?.isInvalidated).toBe(true);
    // A status read that said "off" is read again once the daemon applies new settings.
    expect(queryClient.getQueryState(accountOrderKey)?.isInvalidated).toBe(true);

    unmount();
    fake.emit(providerUpdate("2026-01-01T00:00:01.000Z"));

    await expect
      .poll(() => queryClient.getQueryData(providersSnapshotQueryKey(serverId)))
      .toEqual({
        entries: [{ provider: "codex", status: "ready", enabled: true, models: [] }],
        generatedAt: "2026-01-01T00:00:00.000Z",
        requestId: "providers_snapshot_update",
      });
  });

  it.each([
    { startup: "no cached config", loadConfig: false },
    { startup: "config loaded after mount", loadConfig: true },
  ])("refreshes eligible threads after a toggle with $startup", async ({ loadConfig }) => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const config = (enabled: boolean) => ({
      ...daemonConfig,
      providers: { codex: { enabled }, claude: { enabled: true } },
    });
    const stored = new Map([
      [
        "codex-thread",
        {
          id: "codex-thread",
          provider: "codex",
          status: "closed" as const,
          providerUnavailable: undefined as boolean | undefined,
        },
      ],
      [
        "codex-background",
        {
          id: "codex-background",
          provider: "codex",
          status: "closed" as const,
          providerUnavailable: undefined,
        },
      ],
      [
        "claude-thread",
        {
          id: "claude-thread",
          provider: "claude",
          status: "closed" as const,
          providerUnavailable: undefined,
        },
      ],
    ]);
    const detailOnly = new Map([
      [
        "codex-detail",
        {
          id: "codex-detail",
          provider: "codex",
          status: "closed" as const,
          providerUnavailable: true as boolean | undefined,
        },
      ],
    ]);
    const detailAgent = stored.get("codex-thread");
    if (detailAgent) detailOnly.set(detailAgent.id, detailAgent);
    const snapshot = AgentSnapshotPayloadSchema.parse({
      id: "codex-thread",
      provider: "codex",
      status: "closed",
      cwd: "/project",
      model: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
    });
    const reads: string[] = [];
    let enabled = false;
    const unmount = mountServerDataPushRouter({
      client: fake.client,
      queryClient,
      serverId,
      storedAgentRefresh: {
        getSession: () => ({ agents: stored, agentDetails: detailOnly }),
        isOpen: (id) => id === "codex-thread",
        fetchAgent: async (id) => {
          reads.push(id);
          return {
            agent: { ...snapshot, id, providerUnavailable: enabled ? undefined : true },
            project: null,
          };
        },
        accept: ({ agent }) => {
          const existing = stored.get(agent.id) ?? detailOnly.get(agent.id);
          if (existing) existing.providerUnavailable = agent.providerUnavailable;
        },
      },
    });
    function toggle(next: boolean, appendSystemPrompt = "") {
      enabled = next;
      fake.emit({
        type: "status",
        payload: {
          status: "daemon_config_changed",
          config: { ...config(enabled), appendSystemPrompt },
        },
      });
    }

    try {
      const configKey = daemonConfigQueryKey(serverId);
      if (loadConfig) {
        queryClient.setQueryData(configKey, config(false));
      } else {
        toggle(false);
        expect(reads).toEqual([]);
      }

      toggle(true);
      await expect.poll(() => detailOnly.get("codex-detail")?.providerUnavailable).toBeUndefined();
      expect(reads).toEqual(["codex-thread", "codex-detail"]);

      queryClient.removeQueries({ queryKey: configKey });
      toggle(true, "An unrelated config change");
      expect(reads).toEqual(["codex-thread", "codex-detail"]);

      queryClient.removeQueries({ queryKey: configKey });
      toggle(false);
      await expect.poll(() => stored.get("codex-thread")?.providerUnavailable).toBe(true);
      expect(reads).toEqual(["codex-thread", "codex-detail", "codex-thread"]);
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  it("refetches usage on the first config and when a switch goes from unset to on", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const quotaKey = ["providerUsage", serverId];
    const config = (claude: { enabled?: boolean }) => ({
      type: "status" as const,
      payload: {
        status: "daemon_config_changed" as const,
        config: { ...daemonConfig, providers: { claude } },
      },
    });
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    try {
      // The first config may follow usage this client already holds.
      queryClient.setQueryData(quotaKey, { providers: [] });
      fake.emit(config({}));
      expect(queryClient.getQueryState(quotaKey)?.isInvalidated).toBe(true);
      // Switched on from no choice.
      queryClient.setQueryData(quotaKey, { providers: [] });
      fake.emit(config({ enabled: true }));
      expect(queryClient.getQueryState(quotaKey)?.isInvalidated).toBe(true);
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  it("refetches usage when a found sign-in stops or starts being usable", async () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const quotaKey = ["providerUsage", serverId];
    const reportsKey = ["usage", serverId, "reports"];
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    const update = (status: "ready" | "unavailable", generatedAt: string) =>
      ({
        type: "providers_snapshot_update",
        payload: {
          entries: [{ provider: "claude", status, enabled: status === "ready", models: [] }],
          generatedAt,
        },
      }) as ProvidersSnapshotUpdateMessage;
    try {
      fake.emit(update("ready", "2026-01-01T00:00:00.000Z"));
      await expect
        .poll(() => queryClient.getQueryData(providersSnapshotQueryKey(serverId)))
        .toBeDefined();
      queryClient.setQueryData(quotaKey, { providers: [] });
      queryClient.setQueryData(reportsKey, { reports: [] });
      // Signed out on the Host: the daemon publishes it as off and unavailable.
      fake.emit(update("unavailable", "2026-01-01T00:00:01.000Z"));
      await expect.poll(() => queryClient.getQueryState(quotaKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(reportsKey)?.isInvalidated).toBe(true);
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  it("keeps the published provider snapshot for a same-hash push until its freshness lags", async () => {
    const values = new Map<string, string>();
    const cache = createProviderSnapshotCache({
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => void values.set(key, value),
      removeItem: async (key) => void values.delete(key),
      getAllKeys: async () => [...values.keys()],
      multiGet: async (keys) => keys.map((key) => [key, values.get(key) ?? null] as const),
      multiRemove: async (keys) => keys.forEach((key) => values.delete(key)),
    });
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const queryKey = providersSnapshotQueryKey(serverId);
    const entry = { provider: "codex", status: "ready" as const, enabled: true, models: [] };
    const renamed = { ...entry, label: "Renamed" };
    let pulls = 0;
    let pullGate = Promise.resolve();
    const client = {
      async getProvidersSnapshot() {
        pulls += 1;
        const snapshotHash = `hash-${pulls + 1}`;
        await pullGate;
        return {
          entries: [],
          snapshotHash,
          compactSnapshot: compactProviderSnapshot([renamed]),
          generatedAt: "2026-01-01T00:10:00.000Z",
          requestId: "pull",
        };
      },
    };
    const push = (payload: Partial<ProvidersSnapshotUpdateMessage["payload"]>) =>
      applyProvidersSnapshotUpdate({
        serverId,
        queryClient,
        cache,
        client,
        message: {
          type: "providers_snapshot_update",
          payload: { entries: [], generatedAt: "2026-01-01T00:00:00.000Z", ...payload },
        },
      });
    const published = () =>
      queryClient.getQueryData<{ entries: Array<{ label?: string; fetchedAt?: string }> }>(
        queryKey,
      )!;

    try {
      await push({
        snapshotHash: "hash-1",
        compactSnapshot: compactProviderSnapshot([entry]),
        fetchedAt: { codex: "2026-01-01T00:00:00.000Z" },
      });
      const first = published();

      await push({ snapshotHash: "hash-1", fetchedAt: { codex: "2026-01-01T00:00:05.000Z" } });
      expect(published()).toBe(first);

      await push({ snapshotHash: "hash-1", fetchedAt: { codex: "2026-01-01T00:02:00.000Z" } });
      expect(published().entries[0]!.fetchedAt).toBe("2026-01-01T00:02:00.000Z");
      expect(pulls).toBe(0);

      await push({ snapshotHash: "hash-2", fetchedAt: { codex: "2026-01-01T00:10:00.000Z" } });
      expect(published().entries[0]!.label).toBe("Renamed");
      expect(pulls).toBe(1);

      // The host moves to a third catalog and straight back while that download is in flight:
      // the push for the published hash must still supersede the download.
      let finishPull = () => {};
      pullGate = new Promise<void>((resolve) => {
        finishPull = resolve;
      });
      const superseded = push({
        snapshotHash: "hash-3",
        fetchedAt: { codex: "2026-01-01T00:10:01.000Z" },
      }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await push({ snapshotHash: "hash-2", fetchedAt: { codex: "2026-01-01T00:10:02.000Z" } });
      finishPull();
      await superseded;
      expect(queryClient.getQueryData<{ snapshotHash?: string }>(queryKey)!.snapshotHash).toBe(
        "hash-2",
      );
    } finally {
      queryClient.clear();
    }
  });

  it.each(["base", "all"] as const)("routes %s diff snapshots and updates", (mode) => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const cwd = "/repo";
    const queryKey = checkoutDiffQueryKey(serverId, cwd, mode, "main", true);
    const subscriptionId = `checkoutDiff:${JSON.stringify(queryKey)}`;
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: checkoutDiffPushRoute({
        enabled: true,
        serverId,
        subscriptionId,
        cwd,
        compare: { mode, baseRef: "main", ignoreWhitespace: true },
      }),
    });
    const unsubscribeObserver = observer.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });

    expect(fake.subscribeCheckoutDiffCalls).toHaveLength(1);
    const serverSubscriptionId = fake.subscribeCheckoutDiffCalls[0]!.subscriptionId;
    expect(fake.subscribeCheckoutDiffCalls).toEqual([
      {
        cwd,
        compare: { mode, baseRef: "main", ignoreWhitespace: true },
        subscriptionId: serverSubscriptionId,
      },
    ]);

    fake.emit({
      type: "subscribe_checkout_diff_response",
      payload: {
        subscriptionId: serverSubscriptionId,
        cwd,
        files: [],
        error: null,
        diffTooLarge: true,
        requestId: "diff-1",
      },
    });

    expect(queryClient.getQueryData(queryKey)).toEqual({
      cwd,
      files: [],
      error: null,
      diffTooLarge: true,
      requestId: "diff-1",
    });

    fake.emit({
      type: "checkout_diff_update",
      payload: {
        subscriptionId: serverSubscriptionId,
        cwd,
        files: [],
        error: null,
        diffTooLarge: true,
      },
    });

    expect(queryClient.getQueryData(queryKey)).toEqual({
      cwd,
      files: [],
      error: null,
      diffTooLarge: true,
      requestId: `subscription:${serverSubscriptionId}`,
    });

    unsubscribeObserver();

    expect(fake.unsubscribeCheckoutDiffCalls).toEqual([serverSubscriptionId]);

    unmount();
  });

  it("does not retry failed subscriptions on unrelated cache events", async () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient({ rejectCheckoutDiffSubscribe: true });
    const serverId = "server-1";
    const cwd = "/repo";
    const queryKey = checkoutDiffQueryKey(serverId, cwd, "base", "main", true);
    const subscriptionId = `checkoutDiff:${JSON.stringify(queryKey)}`;
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: checkoutDiffPushRoute({
        enabled: true,
        serverId,
        subscriptionId,
        cwd,
        compare: { mode: "base", baseRef: "main", ignoreWhitespace: true },
      }),
    });
    const unsubscribeObserver = observer.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });

    expect(fake.subscribeCheckoutDiffCalls).toHaveLength(1);

    await Promise.resolve();
    await Promise.resolve();

    queryClient.setQueryData(["unrelated"], "value");

    expect(fake.subscribeCheckoutDiffCalls).toHaveLength(1);

    unsubscribeObserver();
    unmount();
  });

  it("subscribes active terminal queries and filters terminal pushes by workspace", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const cwd = "/repo";
    const workspaceId = "workspace-a";
    const queryKey = buildTerminalsQueryKey(serverId, cwd, workspaceId);
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: workspaceTerminalsPushRoute({
        enabled: true,
        serverId,
        cwd,
        workspaceId,
      }),
    });
    const unsubscribeObserver = observer.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });

    expect(fake.subscribeTerminalCalls).toEqual([{ cwd, workspaceId }]);

    fake.emit({
      type: "terminals_changed",
      payload: {
        cwd,
        terminals: [
          { id: "terminal-a", name: "Main", workspaceId },
          { id: "terminal-b", name: "Sibling", workspaceId: "workspace-b" },
        ],
      },
    });

    expect(queryClient.getQueryData(queryKey)).toEqual({
      cwd,
      terminals: [{ id: "terminal-a", name: "Main", workspaceId }],
      requestId: expect.stringMatching(/^terminals-changed-/),
    });

    unsubscribeObserver();

    expect(fake.unsubscribeTerminalCalls).toEqual([{ cwd, workspaceId }]);

    unmount();
  });

  it("keeps stable handles while invalidating caches after reconnect", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const cwd = "/repo";
    const workspaceId = "workspace-a";
    const checkoutDiffKey = checkoutDiffQueryKey(serverId, cwd, "base", "main", true);
    const checkoutDiffSubscriptionId = `checkoutDiff:${JSON.stringify(checkoutDiffKey)}`;
    const terminalKey = buildTerminalsQueryKey(serverId, cwd, workspaceId);
    const checkoutDiffObserver = new QueryObserver(queryClient, {
      queryKey: checkoutDiffKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: checkoutDiffPushRoute({
        enabled: true,
        serverId,
        subscriptionId: checkoutDiffSubscriptionId,
        cwd,
        compare: { mode: "base", baseRef: "main", ignoreWhitespace: true },
      }),
    });
    const terminalObserver = new QueryObserver(queryClient, {
      queryKey: terminalKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: workspaceTerminalsPushRoute({
        enabled: true,
        serverId,
        cwd,
        workspaceId,
      }),
    });
    const unsubscribeCheckoutDiffObserver = checkoutDiffObserver.subscribe(() => undefined);
    const unsubscribeTerminalObserver = terminalObserver.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    const plainCheckoutDiffObserver = new QueryObserver(queryClient, {
      queryKey: checkoutDiffKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
    });
    const plainTerminalObserver = new QueryObserver(queryClient, {
      queryKey: terminalKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
    });
    const unsubscribePlainCheckoutDiffObserver = plainCheckoutDiffObserver.subscribe(
      () => undefined,
    );
    const unsubscribePlainTerminalObserver = plainTerminalObserver.subscribe(() => undefined);

    invalidateServerDataQueriesAfterReconnect({ queryClient, serverId });

    expect(fake.subscribeCheckoutDiffCalls).toEqual([
      {
        cwd,
        compare: { mode: "base", baseRef: "main", ignoreWhitespace: true },
        subscriptionId: "server-diff-1",
      },
    ]);
    expect(fake.subscribeTerminalCalls).toEqual([{ cwd, workspaceId }]);

    fake.emit({
      type: "terminals_changed",
      payload: {
        cwd,
        terminals: [
          { id: "terminal-a", name: "Main", workspaceId },
          { id: "terminal-b", name: "Sibling", workspaceId: "workspace-b" },
        ],
      },
    });

    expect(queryClient.getQueryData(terminalKey)).toEqual({
      cwd,
      terminals: [{ id: "terminal-a", name: "Main", workspaceId }],
      requestId: expect.stringMatching(/^terminals-changed-/),
    });

    unsubscribePlainCheckoutDiffObserver();
    unsubscribePlainTerminalObserver();
    unsubscribeCheckoutDiffObserver();
    unsubscribeTerminalObserver();
    unmount();
  });

  it("routes terminal pushes after another observer attaches without push metadata", () => {
    const queryClient = new QueryClient();
    const fake = createFakeClient();
    const serverId = "server-1";
    const cwd = "/repo";
    const workspaceId = "workspace-a";
    const queryKey = buildTerminalsQueryKey(serverId, cwd, workspaceId);
    const pushObserver = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
      meta: workspaceTerminalsPushRoute({
        enabled: true,
        serverId,
        cwd,
        workspaceId,
      }),
    });
    const unsubscribePushObserver = pushObserver.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    expect(fake.subscribeTerminalCalls).toEqual([{ cwd, workspaceId }]);

    const plainObserver = new QueryObserver(queryClient, {
      queryKey,
      queryFn: skipToken,
      enabled: true,
      gcTime: Infinity,
      staleTime: Infinity,
    });
    const unsubscribePlainObserver = plainObserver.subscribe(() => undefined);

    fake.emit({
      type: "terminals_changed",
      payload: {
        cwd,
        terminals: [
          {
            id: "terminal-a",
            name: "Main",
            workspaceId,
            activity: { state: "idle", attentionReason: "needs_input", changedAt: 1 },
          },
        ],
      },
    });

    expect(queryClient.getQueryData(queryKey)).toEqual({
      cwd,
      terminals: [
        {
          id: "terminal-a",
          name: "Main",
          workspaceId,
          activity: { state: "idle", attentionReason: "needs_input", changedAt: 1 },
        },
      ],
      requestId: expect.stringMatching(/^terminals-changed-/),
    });
    expect(fake.unsubscribeTerminalCalls).toEqual([]);

    unsubscribePlainObserver();
    unsubscribePushObserver();
    unmount();
  });

  it("invalidates only the reconnect-repair scopes for one server", () => {
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const otherServerId = "server-2";
    const providerKey = providersSnapshotQueryKey(serverId);
    const daemonConfigKey = daemonConfigQueryKey(serverId);
    const pairingOfferKey = daemonPairingOfferQueryKey(serverId);
    const diffKey = checkoutDiffQueryKey(serverId, "/repo", "uncommitted", undefined, false);
    const terminalKey = buildTerminalsQueryKey(serverId, "/repo", "workspace-a");
    const otherProviderKey = providersSnapshotQueryKey(otherServerId);

    queryClient.setQueryData(providerKey, { entries: [], generatedAt: "now", requestId: "p" });
    queryClient.setQueryData(daemonConfigKey, daemonConfig);
    queryClient.setQueryData(pairingOfferKey, { relayEnabled: false, url: "" });
    queryClient.setQueryData(diffKey, { cwd: "/repo", files: [], error: null, requestId: "d" });
    queryClient.setQueryData(terminalKey, { cwd: "/repo", terminals: [], requestId: "t" });
    queryClient.setQueryData(otherProviderKey, {
      entries: [],
      generatedAt: "now",
      requestId: "other",
    });

    invalidateServerDataQueriesAfterReconnect({ queryClient, serverId });

    expect(queryClient.getQueryState(providerKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(daemonConfigKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(pairingOfferKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(diffKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(terminalKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherProviderKey)?.isInvalidated).toBe(false);
  });

  it("separates critical and deferred reconnect invalidations by priority", () => {
    const queryClient = new QueryClient();
    const serverId = "server-priority";
    const providerKey = providersSnapshotQueryKey(serverId);
    const daemonConfigKey = daemonConfigQueryKey(serverId);
    const pairingOfferKey = daemonPairingOfferQueryKey(serverId);
    const diffKey = checkoutDiffQueryKey(serverId, "/repo", "uncommitted", undefined, false);
    const terminalKey = buildTerminalsQueryKey(serverId, "/repo", "workspace-a");

    queryClient.setQueryData(providerKey, { entries: [], generatedAt: "now", requestId: "p" });
    queryClient.setQueryData(daemonConfigKey, daemonConfig);
    queryClient.setQueryData(pairingOfferKey, { relayEnabled: false, url: "" });
    queryClient.setQueryData(diffKey, { cwd: "/repo", files: [], error: null, requestId: "d" });
    queryClient.setQueryData(terminalKey, { cwd: "/repo", terminals: [], requestId: "t" });

    invalidateServerDataQueriesAfterReconnect({ queryClient, serverId, priority: "critical" });

    expect(queryClient.getQueryState(diffKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(terminalKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(providerKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(daemonConfigKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(pairingOfferKey)?.isInvalidated).toBe(false);

    invalidateServerDataQueriesAfterReconnect({ queryClient, serverId, priority: "deferred" });

    expect(queryClient.getQueryState(providerKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(daemonConfigKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(pairingOfferKey)?.isInvalidated).toBe(true);
  });

  it("marks unmounted workspace hash announcements stale without fetching, while keeping active and home scopes live", async () => {
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const snapshotCalls: Array<{ cwd?: string }> = [];
    const fake = createFakeClient();
    const entries = [{ provider: "codex", status: "ready" as const, enabled: true, models: [] }];
    const compact = compactProviderSnapshot(entries);
    fake.client.getProvidersSnapshot = async (input) => {
      snapshotCalls.push({ cwd: input?.cwd });
      return {
        cwd: input?.cwd,
        entries: [],
        snapshotHash: "hash-live",
        compactSnapshot: compact,
        generatedAt: "2026-01-01T00:00:05.000Z",
        requestId: "pulled",
      };
    };

    const cachedUnmountedKey = providersSnapshotQueryKey(serverId, "/cached-unmounted");
    const unknownUnmountedKey = providersSnapshotQueryKey(serverId, "/unknown-unmounted");
    const mountedKey = providersSnapshotQueryKey(serverId, "/mounted");
    const inlineUnmountedKey = providersSnapshotQueryKey(serverId, "/inline-unmounted");
    const homeKey = providersSnapshotQueryKey(serverId, null);

    queryClient.setQueryData(cachedUnmountedKey, {
      cwd: "/cached-unmounted",
      entries: [],
      generatedAt: "2026-01-01T00:00:00.000Z",
      requestId: "seed",
    });
    queryClient.setQueryData(mountedKey, {
      cwd: "/mounted",
      entries: [],
      generatedAt: "2026-01-01T00:00:00.000Z",
      requestId: "seed-mounted",
    });

    const mountedObserver = new QueryObserver(queryClient, {
      queryKey: mountedKey,
      enabled: true,
      refetchOnMount: false,
      staleTime: Infinity,
      gcTime: Infinity,
      queryFn: async () => ({
        cwd: "/mounted",
        entries: [],
        generatedAt: "2026-01-01T00:00:00.000Z",
        requestId: "seed-mounted",
      }),
    });
    const unsubscribeMounted = mountedObserver.subscribe(() => undefined);
    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });

    try {
      // Unmounted cached workspace hash-only announcement: mark stale without pulling.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: "/cached-unmounted",
          entries: [],
          snapshotHash: "hash-unmounted-cached",
          generatedAt: "2026-01-01T00:00:01.000Z",
        },
      });
      // Unmounted unknown workspace hash-only announcement: skip completely without pulling.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: "/unknown-unmounted",
          entries: [],
          snapshotHash: "hash-unmounted-unknown",
          generatedAt: "2026-01-01T00:00:02.000Z",
        },
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(snapshotCalls).toEqual([]);
      expect(queryClient.getQueryState(cachedUnmountedKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryCache().find({ queryKey: unknownUnmountedKey, exact: true })).toBe(
        undefined,
      );

      // Inline workspace snapshot without observers still applies immediately without pulling.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: "/inline-unmounted",
          entries: [],
          snapshotHash: "hash-inline",
          compactSnapshot: compact,
          generatedAt: "2026-01-01T00:00:03.000Z",
        },
      });
      await expect
        .poll(() => queryClient.getQueryData(inlineUnmountedKey))
        .toMatchObject({ snapshotHash: "hash-inline", entries });
      expect(snapshotCalls).toEqual([]);

      // Home scope hash-only announcement still fetches even without an active observer.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          entries: [],
          snapshotHash: "hash-live",
          generatedAt: "2026-01-01T00:00:04.000Z",
        },
      });
      await expect
        .poll(() => queryClient.getQueryData(homeKey))
        .toMatchObject({ snapshotHash: "hash-live", entries });
      expect(snapshotCalls).toEqual([{ cwd: undefined }]);

      // Mounted workspace hash-only announcement applies immediately.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: "/mounted",
          entries: [],
          snapshotHash: "hash-live-mounted",
          generatedAt: "2026-01-01T00:00:05.000Z",
        },
      });
      await expect.poll(() => queryClient.getQueryData(mountedKey)).toMatchObject({ entries });
      expect(snapshotCalls).toEqual([{ cwd: undefined }, { cwd: "/mounted" }]);
    } finally {
      unsubscribeMounted();
      unmount();
      queryClient.clear();
    }
  });

  it("asks again when something changed while the first answer was still on its way", async () => {
    const queryClient = new QueryClient();
    const answers: ((state: string) => void)[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: ["graph-runs", "server-1", "list"],
      queryFn: () => new Promise<string>((resolve) => answers.push(resolve)),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      refetchAfterPush(queryClient, ["graph-runs", "server-1"]);
      refetchAfterPush(queryClient, ["graph-runs", "server-1"]);
      answers[0]!("working");
      await expect.poll(() => answers.length).toBe(2);
      answers[1]!("ended");
      await expect.poll(() => observer.getCurrentResult().data).toBe("ended");
      expect(answers).toHaveLength(2);
    } finally {
      unsubscribe();
      queryClient.clear();
    }
  });

  it("refetches invalidated workspace provider snapshots when remounted or re-enabled under replica query defaults", async () => {
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const fake = createFakeClient();
    const initialEntries = [{ provider: "codex", status: "ready", enabled: true, models: [] }];
    const refreshedEntries = [
      { provider: "codex", status: "ready" as const, enabled: true, models: [] },
      { provider: "claude", status: "ready" as const, enabled: true, models: [] },
    ];
    const refreshedCompact = compactProviderSnapshot(refreshedEntries);
    const snapshotCalls: Array<{ cwd?: string }> = [];
    const fetchCalls: string[] = [];

    const makeObserverOptions = (cwd: string, enabled: boolean) => ({
      queryKey: providersSnapshotQueryKey(serverId, cwd),
      enabled,
      refetchOnMount: false as const,
      staleTime: Infinity,
      gcTime: Infinity,
      queryFn: async () => {
        fetchCalls.push(cwd);
        return {
          cwd,
          entries: refreshedEntries,
          snapshotHash: `hash-refreshed-${cwd}`,
          compactSnapshot: refreshedCompact,
          generatedAt: "2026-01-01T00:01:00.000Z",
          requestId: `refetch-${cwd}`,
        };
      },
    });

    fake.client.getProvidersSnapshot = async (input) => {
      snapshotCalls.push({ cwd: input?.cwd });
      return {
        cwd: input?.cwd,
        entries: [],
        snapshotHash: `hash-pulled-${input?.cwd ?? "home"}`,
        compactSnapshot: refreshedCompact,
        generatedAt: "2026-01-01T00:01:00.000Z",
        requestId: "pulled",
      };
    };

    const remountCwd = "/remount-workspace";
    const retainedCwd = "/retained-panel-workspace";
    const remountKey = providersSnapshotQueryKey(serverId, remountCwd);
    const retainedKey = providersSnapshotQueryKey(serverId, retainedCwd);

    queryClient.setQueryData(remountKey, {
      cwd: remountCwd,
      entries: initialEntries,
      generatedAt: "2026-01-01T00:00:00.000Z",
      requestId: "seed-remount",
    });
    queryClient.setQueryData(retainedKey, {
      cwd: retainedCwd,
      entries: initialEntries,
      generatedAt: "2026-01-01T00:00:00.000Z",
      requestId: "seed-retained",
    });

    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    const firstObserver = new QueryObserver(queryClient, makeObserverOptions(remountCwd, true));
    const unsubscribeFirst = firstObserver.subscribe(() => undefined);
    const retainedObserver = new QueryObserver(
      queryClient,
      makeObserverOptions(retainedCwd, false),
    );
    const unsubscribeRetained = retainedObserver.subscribe(() => undefined);
    let unsubscribeSecond: (() => void) | undefined;

    try {
      // Unmount the workspace observer, then receive a hash-only workspace update.
      unsubscribeFirst();
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: remountCwd,
          entries: [],
          snapshotHash: "hash-while-unmounted",
          generatedAt: "2026-01-01T00:00:30.000Z",
        },
      });
      // Retained hidden panel has a disabled observer: must not fetch while disabled.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: retainedCwd,
          entries: [],
          snapshotHash: "hash-while-hidden",
          generatedAt: "2026-01-01T00:00:30.000Z",
        },
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(snapshotCalls).toEqual([]);
      expect(fetchCalls).toEqual([]);
      expect(queryClient.getQueryState(remountKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(retainedKey)?.isInvalidated).toBe(true);

      // Remounting with refetchOnMount: false must still trigger a refetch for the invalidated query.
      const secondObserver = new QueryObserver(queryClient, makeObserverOptions(remountCwd, true));
      unsubscribeSecond = secondObserver.subscribe(() => undefined);
      await expect
        .poll(() => queryClient.getQueryData(remountKey))
        .toMatchObject({ entries: refreshedEntries, requestId: `refetch-${remountCwd}` });
      expect(fetchCalls).toEqual([remountCwd]);

      // Re-enabling the retained hidden panel observer must trigger its deferred refetch.
      retainedObserver.setOptions(makeObserverOptions(retainedCwd, true));
      await expect
        .poll(() => queryClient.getQueryData(retainedKey))
        .toMatchObject({ entries: refreshedEntries, requestId: `refetch-${retainedCwd}` });
      expect(fetchCalls).toEqual([remountCwd, retainedCwd]);
      expect(snapshotCalls).toEqual([]);
    } finally {
      unsubscribeSecond?.();
      unsubscribeRetained();
      unmount();
      queryClient.clear();
    }
  });

  it("does not loop refetches when an invalidated workspace refetch fails and observers re-render or mount disabled", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const serverId = "server-1";
    const fake = createFakeClient();
    const cwd = "/errored-workspace";
    const queryKey = providersSnapshotQueryKey(serverId, cwd);
    let fetchCount = 0;

    queryClient.setQueryData(queryKey, {
      cwd,
      entries: [{ provider: "codex", status: "ready", enabled: true, models: [] }],
      generatedAt: "2026-01-01T00:00:00.000Z",
      requestId: "seed",
    });

    const makeOptions = (enabled: boolean, renderTag: number) => ({
      queryKey,
      enabled,
      retry: false as const,
      refetchOnMount: false as const,
      staleTime: Infinity,
      gcTime: Infinity,
      meta: { renderTag },
      queryFn: async () => {
        fetchCount += 1;
        throw new Error(`refetch failed (${renderTag})`);
      },
    });

    const unmount = mountServerDataPushRouter({ client: fake.client, queryClient, serverId });
    let unsubscribeActive: (() => void) | undefined;
    let unsubscribeDisabled: (() => void) | undefined;

    try {
      // Invalidate while unmounted.
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd,
          entries: [],
          snapshotHash: "hash-errored",
          generatedAt: "2026-01-01T00:00:30.000Z",
        },
      });
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);

      // Remounting triggers one refetch, which rejects while leaving isInvalidated === true.
      const activeObserver = new QueryObserver(queryClient, makeOptions(true, 1));
      unsubscribeActive = activeObserver.subscribe(() => undefined);
      await expect.poll(() => queryClient.getQueryState(queryKey)?.status).toBe("error");
      expect(fetchCount).toBe(1);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);

      // Simulating React re-renders with fresh inline queryFn/meta must NOT re-trigger fetches.
      activeObserver.setOptions(makeOptions(true, 2));
      activeObserver.setOptions(makeOptions(true, 3));

      // Mounting an additional disabled observer must NOT re-trigger fetches either.
      const disabledObserver = new QueryObserver(queryClient, makeOptions(false, 4));
      unsubscribeDisabled = disabledObserver.subscribe(() => undefined);

      await Promise.resolve();
      await Promise.resolve();
      expect(fetchCount).toBe(1);
    } finally {
      unsubscribeDisabled?.();
      unsubscribeActive?.();
      unmount();
      queryClient.clear();
    }
  });

  it("materializes unmounted workspace hash announcements from local cache with zero network requests", async () => {
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const fake = createFakeClient();
    const entries = [{ provider: "mock", status: "ready" as const, enabled: true, models: [] }];
    const compact = compactProviderSnapshot(entries);
    const snapshotCalls: Array<{ cwd?: string }> = [];
    fake.client.getProvidersSnapshot = async (input) => {
      snapshotCalls.push({ cwd: input?.cwd });
      return {
        cwd: input?.cwd,
        entries: [],
        snapshotHash: "hash-shared",
        compactSnapshot: compact,
        generatedAt: "2026-01-01T00:00:05.000Z",
        requestId: "pulled",
      };
    };

    const cachedBody = {
      version: 2 as const,
      hash: "hash-shared",
      generatedAt: "2026-01-01T00:00:05.000Z",
      compactSnapshot: compact,
      entries,
    };
    const fakeCache: ProviderSnapshotCache = {
      read: async () => null,
      readHash: async (_sid, hash) => (hash === "hash-shared" ? cachedBody : null),
      materialize: async (_sid, snapshot) => ({
        ...snapshot,
        entries,
      }),
      write: async () => undefined,
    };

    const workspaceKey = providersSnapshotQueryKey(serverId, "/schedule-target");
    const unmount = mountServerDataPushRouter({
      client: fake.client,
      queryClient,
      serverId,
      cache: fakeCache,
    });

    try {
      fake.emit({
        type: "providers_snapshot_update",
        payload: {
          cwd: "/schedule-target",
          entries: [],
          snapshotHash: "hash-shared",
          generatedAt: "2026-01-01T00:00:06.000Z",
        },
      });
      await expect
        .poll(() => queryClient.getQueryData(workspaceKey))
        .toMatchObject({ snapshotHash: "hash-shared", entries });
      expect(snapshotCalls).toEqual([]);
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  it("coalesces burst providers_snapshot_update pushes for the same (serverId, cwd) without cancel-refetch loops", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const serverId = "burst-host";
    const cwd = "/repo";
    const queryKey = providersSnapshotQueryKey(serverId, cwd);
    const values = new Map<string, string>();
    const cache = createProviderSnapshotCache({
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => void values.set(key, value),
      removeItem: async (key) => void values.delete(key),
      getAllKeys: async () => [...values.keys()],
      multiGet: async (keys) => keys.map((key) => [key, values.get(key) ?? null] as const),
      multiRemove: async (keys) => keys.forEach((key) => values.delete(key)),
    });
    let pulls = 0;
    let releaseFirstPull = () => {};
    let firstPullGate = new Promise<void>((resolve) => {
      releaseFirstPull = resolve;
    });
    const client = {
      async getProvidersSnapshot() {
        pulls += 1;
        const call = pulls;
        if (call === 1) {
          await firstPullGate;
        }
        const hash = call === 1 ? "hash-1" : "hash-final";
        return {
          cwd,
          entries: [],
          snapshotHash: hash,
          compactSnapshot: compactProviderSnapshot([
            {
              provider: "codex",
              label: `Label-${call}`,
              status: "ready",
              enabled: true,
              models: [],
              fetchedAt: `2026-12-15T10:00:0${call}.000Z`,
            },
          ]),
          generatedAt: `2026-12-15T10:00:0${call}.000Z`,
          requestId: `pull-${call}`,
        };
      },
    };
    const push = (hash: string, timestamp: string) =>
      applyProvidersSnapshotUpdate({
        serverId,
        queryClient,
        cache,
        client,
        message: {
          type: "providers_snapshot_update",
          payload: {
            cwd,
            entries: [],
            snapshotHash: hash,
            generatedAt: timestamp,
            fetchedAt: { codex: timestamp },
          },
        },
      });

    try {
      // 1. Synchronous burst of 5 pushes collapses into a single initial network pull.
      const syncBurst = Promise.all([
        push("hash-a", "2026-12-15T10:00:01.000Z"),
        push("hash-b", "2026-12-15T10:00:02.000Z"),
        push("hash-c", "2026-12-15T10:00:03.000Z"),
        push("hash-d", "2026-12-15T10:00:04.000Z"),
        push("hash-1", "2026-12-15T10:00:05.000Z"),
      ]);
      await expect.poll(() => pulls).toBe(1);

      // 2. While pull #1 is in flight, 4 more hash-only misses arrive: none cancel pull #1;
      //    all collapse into a single trailing pull for the latest announcement ("hash-final").
      const inFlightBurst = Promise.all([
        push("hash-2", "2026-12-15T10:00:06.000Z"),
        push("hash-3", "2026-12-15T10:00:07.000Z"),
        push("hash-4", "2026-12-15T10:00:08.000Z"),
        push("hash-final", "2026-12-15T10:00:09.000Z"),
      ]);
      await Promise.resolve();
      expect(pulls).toBe(1);

      releaseFirstPull();
      await Promise.all([syncBurst, inFlightBurst]);

      expect(pulls).toBe(2);
      expect(
        queryClient.getQueryData<{
          snapshotHash?: string;
          entries: Array<{ label?: string }>;
        }>(queryKey),
      ).toMatchObject({
        snapshotHash: "hash-final",
        entries: [{ label: "Label-2" }],
      });
    } finally {
      releaseFirstPull();
      queryClient.clear();
    }
  });

  it("does not let a superseded hash-only push awaiting cache lookup overwrite a newer inline announcement", async () => {
    const queryClient = new QueryClient();
    const serverId = "server-1";
    const cwd = "/repo-race";
    const queryKey = providersSnapshotQueryKey(serverId, cwd);
    let releaseCacheLookup = () => {};
    let cacheLookupEntered = () => {};
    const cacheLookupGate = new Promise<void>((resolve) => {
      cacheLookupEntered = resolve;
    });
    const values = new Map<string, string>();
    const baseCache = createProviderSnapshotCache({
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => void values.set(key, value),
      removeItem: async (key) => void values.delete(key),
      getAllKeys: async () => [...values.keys()],
      multiGet: async (keys) => keys.map((key) => [key, values.get(key) ?? null] as const),
      multiRemove: async (keys) => keys.forEach((key) => values.delete(key)),
    });
    let delayHashRead = false;
    const controlledCache: ProviderSnapshotCache = {
      ...baseCache,
      async readHash(targetServerId, hash) {
        if (delayHashRead && hash === "hash-old") {
          delayHashRead = false;
          cacheLookupEntered();
          await new Promise<void>((resolve) => {
            releaseCacheLookup = resolve;
          });
          // Simulate an evicted cache entry so the old invocation would pull if not fenced.
          return null;
        }
        return baseCache.readHash(targetServerId, hash);
      },
    };
    let pulls = 0;
    const client = {
      async getProvidersSnapshot() {
        pulls += 1;
        return {
          cwd,
          entries: [],
          snapshotHash: "hash-old",
          compactSnapshot: compactProviderSnapshot([
            {
              provider: "codex",
              label: "Stale-Old",
              status: "ready",
              enabled: true,
              models: [],
              fetchedAt: "2026-12-15T10:00:00.000Z",
            },
          ]),
          generatedAt: "2026-12-15T10:00:00.000Z",
          requestId: "stale-pull",
        };
      },
    };

    try {
      // Seed React Query with hash-old so a subsequent hash-only push enters the readHash check.
      await applyProvidersSnapshotUpdate({
        serverId,
        queryClient,
        cache: controlledCache,
        client,
        message: {
          type: "providers_snapshot_update",
          payload: {
            cwd,
            entries: [],
            snapshotHash: "hash-old",
            compactSnapshot: compactProviderSnapshot([
              {
                provider: "codex",
                label: "Initial-Old",
                status: "ready",
                enabled: true,
                models: [],
                fetchedAt: "2026-12-15T10:00:00.000Z",
              },
            ]),
            generatedAt: "2026-12-15T10:00:00.000Z",
            fetchedAt: { codex: "2026-12-15T10:00:00.000Z" },
          },
        },
      });

      // 1. Start a hash-only push for hash-old whose readHash lookup suspends.
      delayHashRead = true;
      const oldPush = applyProvidersSnapshotUpdate({
        serverId,
        queryClient,
        cache: controlledCache,
        client,
        message: {
          type: "providers_snapshot_update",
          payload: {
            cwd,
            entries: [],
            snapshotHash: "hash-old",
            generatedAt: "2026-12-15T10:00:05.000Z",
            fetchedAt: { codex: "2026-12-15T10:00:05.000Z" },
          },
        },
      });
      await cacheLookupGate;

      // 2. While the old push is awaiting readHash, a newer inline announcement supersedes it.
      await applyProvidersSnapshotUpdate({
        serverId,
        queryClient,
        cache: controlledCache,
        client,
        message: {
          type: "providers_snapshot_update",
          payload: {
            cwd,
            entries: [],
            snapshotHash: "hash-new",
            compactSnapshot: compactProviderSnapshot([
              {
                provider: "codex",
                label: "Fresh-New",
                status: "ready",
                enabled: true,
                models: [],
                fetchedAt: "2026-12-15T10:01:00.000Z",
              },
            ]),
            generatedAt: "2026-12-15T10:01:00.000Z",
            fetchedAt: { codex: "2026-12-15T10:01:00.000Z" },
          },
        },
      });

      // 3. Release the old cache miss; it must abort without cancelling or overwriting hash-new.
      releaseCacheLookup();
      await oldPush;

      expect(pulls).toBe(0);
      expect(
        queryClient.getQueryData<{
          snapshotHash?: string;
          entries: Array<{ label?: string }>;
        }>(queryKey),
      ).toMatchObject({
        snapshotHash: "hash-new",
        entries: [{ label: "Fresh-New" }],
      });
    } finally {
      releaseCacheLookup();
      queryClient.clear();
    }
  });
});
