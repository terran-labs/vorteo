import type { OwnedSubscription } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Agent } from "@/stores/session-store";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { Query, QueryCacheNotifyEvent, QueryClient, QueryKey } from "@tanstack/react-query";
import type {
  ListTerminalsResponse,
  MutableDaemonConfig,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { invalidateCommandsForProviderChange } from "@/agent-commands/cache";
import { shareCheckoutDiff } from "@/git/diff-sharing";
import { orderCheckoutDiffFiles } from "@/git/diff-order";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { daemonPairingOfferQueryKey } from "@/data/daemon-pairing";
import { accountOrderStatusQueryKey } from "@/provider-usage/account-order-line";
import { providerSnapshotCache, type ProviderSnapshotCache } from "@/data/provider-snapshot-cache";
import {
  PROVIDERS_SNAPSHOT_QUERY_ROOT,
  normalizeProvidersSnapshotCwd,
  fetchProvidersSnapshot,
  providersSnapshotQueryKey,
  providersSnapshotQueryRoot,
} from "@/data/providers-snapshot";

type ProvidersSnapshotUpdateMessage = Extract<
  SessionOutboundMessage,
  { type: "providers_snapshot_update" }
>;
type SubscribeCheckoutDiffResponseMessage = Extract<
  SessionOutboundMessage,
  { type: "subscribe_checkout_diff_response" }
>;
type StatusMessage = Extract<SessionOutboundMessage, { type: "status" }>;
type TerminalsChangedMessage = Extract<SessionOutboundMessage, { type: "terminals_changed" }>;
type CheckoutDiffResponsePayload = SubscribeCheckoutDiffResponseMessage["payload"];
type CheckoutDiffCachePayload = Omit<CheckoutDiffResponsePayload, "subscriptionId">;
type ListTerminalsPayload = ListTerminalsResponse["payload"];

interface CheckoutDiffCompare {
  mode: "uncommitted" | "base" | "all";
  baseRef?: string;
  ignoreWhitespace?: boolean;
}

interface CheckoutDiffRoute {
  domain: "checkoutDiff";
  enabled: boolean;
  serverId: string;
  subscriptionId: string;
  cwd: string;
  compare: CheckoutDiffCompare;
}

interface CheckoutDiffRegistration extends CheckoutDiffRoute {
  subscription: OwnedSubscription<CheckoutDiffResponsePayload>;
}

interface WorkspaceTerminalsRoute {
  domain: "workspaceTerminals";
  enabled: boolean;
  serverId: string;
  cwd: string;
  workspaceId?: string;
}

interface WorkspaceTerminalsRegistration extends WorkspaceTerminalsRoute {
  subscription: OwnedSubscription<TerminalsChangedMessage["payload"]>;
}

type ServerDataRoute = CheckoutDiffRoute | WorkspaceTerminalsRoute;

export interface ServerDataQueryMeta extends Record<string, unknown> {
  serverData: ServerDataRoute;
}

export type ProvidersSnapshotUpdate = ProvidersSnapshotUpdateMessage;

interface ServerDataPushClient {
  getProvidersSnapshot: import("@getpaseo/client/internal/daemon-client").DaemonClient["getProvidersSnapshot"];
  observeEvents: import("@getpaseo/client/internal/daemon-client").DaemonClient["observeEvents"];
  observeCheckoutDiff: import("@getpaseo/client/internal/daemon-client").DaemonClient["observeCheckoutDiff"];
  observeTerminals: import("@getpaseo/client/internal/daemon-client").DaemonClient["observeTerminals"];
  getLastServerInfoMessage?: import("@getpaseo/client/internal/daemon-client").DaemonClient["getLastServerInfoMessage"];
}

type RefreshableAgent = Pick<Agent, "id" | "provider" | "providerUnavailable">;
type FetchedAgent = NonNullable<Awaited<ReturnType<DaemonClient["fetchAgent"]>>>;

interface AgentRefreshRequest {
  provider: string;
  priority: boolean;
}

interface StoredAgentRefresh {
  getSession: () =>
    | {
        agents: ReadonlyMap<string, RefreshableAgent>;
        agentDetails: ReadonlyMap<string, RefreshableAgent>;
      }
    | undefined;
  isOpen: (agentId: string) => boolean;
  fetchAgent: (agentId: string) => Promise<FetchedAgent | null>;
  accept: (result: FetchedAgent) => void;
}

interface PushRouterInput {
  client: ServerDataPushClient;
  queryClient: QueryClient;
  serverId: string;
  cache?: ProviderSnapshotCache;
  storedAgentRefresh?: StoredAgentRefresh;
}

interface ActiveServerDataSubscriptions {
  checkoutDiff: Map<string, CheckoutDiffRoute>;
  workspaceTerminals: Map<string, WorkspaceTerminalsRoute>;
}

export type ReconnectInvalidationPriority = "all" | "critical" | "deferred";

interface ReconnectRepairPolicy {
  domain: string;
  priority: "critical" | "deferred";
  invalidate(input: { queryClient: QueryClient; serverId: string }): void;
}

const RECONNECT_REPAIR_POLICIES: ReconnectRepairPolicy[] = [
  {
    domain: "providersSnapshot",
    priority: "deferred",
    invalidate: ({ queryClient, serverId }) => {
      void queryClient.invalidateQueries({ queryKey: providersSnapshotQueryRoot(serverId) });
    },
  },
  {
    domain: "daemonConfig",
    priority: "deferred",
    invalidate: ({ queryClient, serverId }) => {
      void queryClient.invalidateQueries({ queryKey: daemonConfigQueryKey(serverId) });
    },
  },
  {
    domain: "daemonPairingOffer",
    priority: "deferred",
    invalidate: ({ queryClient, serverId }) => {
      void queryClient.invalidateQueries({ queryKey: daemonPairingOfferQueryKey(serverId) });
    },
  },
  {
    domain: "checkoutDiff",
    priority: "critical",
    invalidate: ({ queryClient, serverId }) => {
      void queryClient.invalidateQueries({
        predicate: (query) => isQueryForServer(query.queryKey, "checkoutDiff", serverId),
      });
    },
  },
  {
    domain: "workspaceTerminals",
    priority: "critical",
    invalidate: ({ queryClient, serverId }) => {
      void queryClient.invalidateQueries({
        predicate: (query) => isQueryForServer(query.queryKey, "terminals", serverId),
      });
    },
  },
];

export function checkoutDiffPushRoute(input: {
  enabled: boolean;
  serverId: string;
  subscriptionId: string;
  cwd: string;
  compare: CheckoutDiffCompare;
}): ServerDataQueryMeta {
  return {
    serverData: {
      domain: "checkoutDiff",
      enabled: input.enabled,
      serverId: input.serverId,
      subscriptionId: input.subscriptionId,
      cwd: input.cwd,
      compare: input.compare,
    },
  };
}

export function workspaceTerminalsPushRoute(input: {
  enabled: boolean;
  serverId: string;
  cwd: string;
  workspaceId?: string;
}): ServerDataQueryMeta {
  return {
    serverData: {
      domain: "workspaceTerminals",
      enabled: input.enabled,
      serverId: input.serverId,
      cwd: input.cwd,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    },
  };
}

const askedAgain = new WeakSet<Query>();

/**
 * Asks again for what a push says has changed. While a first answer is on its way the query client
 * hands that same answer to a second request, and it may be from before the change. So this lets it
 * arrive and asks again after it.
 */
export function refetchAfterPush(queryClient: QueryClient, queryKey: QueryKey): void {
  for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
    const again = () =>
      void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
    const { data, fetchStatus } = query.state;
    const first = data === undefined && fetchStatus !== "idle" ? query.promise : undefined;
    if (!first) {
      again();
      continue;
    }
    if (askedAgain.has(query)) continue;
    askedAgain.add(query);
    const settled = () => {
      askedAgain.delete(query);
      again();
    };
    first.then(settled, settled);
  }
}

export function invalidateServerDataQueriesAfterReconnect(input: {
  queryClient: QueryClient;
  serverId: string;
  priority?: ReconnectInvalidationPriority;
}): void {
  const priority = input.priority ?? "all";
  for (const policy of RECONNECT_REPAIR_POLICIES) {
    if (priority !== "all" && policy.priority !== priority) continue;
    policy.invalidate(input);
  }
}

const SAME_SNAPSHOT_FRESHNESS_LAG_MS = 60_000;

/**
 * A push with the hash already published changes only per-provider `fetchedAt`, which feeds an
 * "updated ... ago" label. Hosts can send several a second, so it is applied only once the
 * published freshness has fallen a minute behind.
 */
function isPublishedProvidersSnapshot(
  queryClient: QueryClient,
  queryKey: QueryKey,
  pushed: ProvidersSnapshotUpdateMessage["payload"],
): boolean {
  const state = queryClient.getQueryState<{
    entries: ProviderSnapshotEntry[];
    snapshotHash?: string;
  }>(queryKey);
  const published = state?.data;
  if (!published || state.status !== "success" || state.isInvalidated) return false;
  // A fetch in flight is about to publish something else; this push has to supersede it.
  if (state.fetchStatus !== "idle") return false;
  if (!pushed.snapshotHash || pushed.snapshotHash !== published.snapshotHash) return false;
  const publishedAt = new Map(published.entries.map((entry) => [entry.provider, entry.fetchedAt]));
  return Object.entries(pushed.fetchedAt ?? {}).every(([provider, fetchedAt]) => {
    const current = publishedAt.get(provider);
    return (
      current !== undefined &&
      Date.parse(fetchedAt) - Date.parse(current) < SAME_SNAPSHOT_FRESHNESS_LAG_MS
    );
  });
}

interface ApplyProvidersSnapshotInput {
  serverId: string;
  queryClient: QueryClient;
  message: ProvidersSnapshotUpdate;
  client: Pick<ServerDataPushClient, "getProvidersSnapshot">;
  cache?: ProviderSnapshotCache;
}

interface PendingSnapshotWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface CoalescedProvidersSnapshotSlot {
  activeToken: symbol | null;
  microtaskScheduled: boolean;
  latest: ApplyProvidersSnapshotInput | null;
  waiters: PendingSnapshotWaiter[];
}

const providersSnapshotSlotsByClient = new WeakMap<
  QueryClient,
  Map<string, CoalescedProvidersSnapshotSlot>
>();

function getProvidersSnapshotSlot(
  queryClient: QueryClient,
  key: string,
): CoalescedProvidersSnapshotSlot {
  let slots = providersSnapshotSlotsByClient.get(queryClient);
  if (!slots) {
    slots = new Map();
    providersSnapshotSlotsByClient.set(queryClient, slots);
  }
  let slot = slots.get(key);
  if (!slot) {
    slot = {
      activeToken: null,
      microtaskScheduled: false,
      latest: null,
      waiters: [],
    };
    slots.set(key, slot);
  }
  return slot;
}

async function hasLocalProvidersSnapshotBody(input: ApplyProvidersSnapshotInput): Promise<boolean> {
  const payload = input.message.payload;
  if (payload.compactSnapshot || payload.entries.length > 0 || !payload.snapshotHash) {
    return true;
  }
  const cached = await (input.cache ?? providerSnapshotCache).readHash(
    input.serverId,
    payload.snapshotHash,
  );
  return Boolean(cached);
}

async function executeProvidersSnapshotUpdate(
  input: ApplyProvidersSnapshotInput,
  isSuperseded: () => boolean,
): Promise<void> {
  if (isSuperseded()) return;
  const snapshot = { ...input.message.payload, requestId: "providers_snapshot_update" };
  const cwd = normalizeProvidersSnapshotCwd(snapshot.cwd);
  const queryKey = providersSnapshotQueryKey(input.serverId, cwd);
  const pushedHash = input.message.payload.snapshotHash;
  if (
    pushedHash &&
    isPublishedProvidersSnapshot(input.queryClient, queryKey, input.message.payload) &&
    // A body evicted from the cache is still restored by the fetch below.
    (await (input.cache ?? providerSnapshotCache).readHash(input.serverId, pushedHash))
  ) {
    return;
  }
  if (isSuperseded()) return;
  const previous = input.queryClient.getQueryData<{ entries: ProviderSnapshotEntry[] }>(queryKey);
  let announcement: typeof snapshot | undefined = snapshot;
  void input.queryClient.cancelQueries({ queryKey, exact: true });
  let current: { entries: ProviderSnapshotEntry[] };
  try {
    current = await input.queryClient.fetchQuery({
      queryKey,
      staleTime: 0,
      structuralSharing: false,
      retry: false,
      queryFn: ({ signal }) => {
        const incoming = announcement;
        announcement = undefined;
        return fetchProvidersSnapshot({
          ...input,
          cwd,
          snapshot: incoming,
          signal,
        });
      },
    });
  } catch (error) {
    if (isSuperseded()) return;
    throw error;
  }
  if (isSuperseded()) return;
  void invalidateCommandsForProviderChange({
    queryClient: input.queryClient,
    serverId: input.serverId,
    cwd,
    previous: previous?.entries,
    current: current.entries,
  });
}

interface ProvidersSnapshotFlush {
  queryClient: QueryClient;
  slotKey: string;
  slot: CoalescedProvidersSnapshotSlot;
  /** Replace a read still in flight instead of waiting for it. */
  forceSupersede?: boolean;
}

function flushProvidersSnapshotSlot({
  queryClient,
  slotKey,
  slot,
  forceSupersede = false,
}: ProvidersSnapshotFlush): void {
  if (slot.activeToken && !forceSupersede) {
    return;
  }
  const next = slot.latest;
  if (!next) {
    if (!slot.activeToken) {
      providersSnapshotSlotsByClient.get(queryClient)?.delete(slotKey);
    }
    return;
  }
  const waiters = slot.waiters;
  slot.latest = null;
  slot.waiters = [];
  const token = Symbol();
  slot.activeToken = token;

  void (async () => {
    try {
      await executeProvidersSnapshotUpdate(next, () => slot.activeToken !== token);
      for (const waiter of waiters) waiter.resolve();
    } catch (error: unknown) {
      for (const waiter of waiters) waiter.reject(error);
    } finally {
      if (slot.activeToken === token) {
        slot.activeToken = null;
        if (slot.latest) {
          flushProvidersSnapshotSlot({ queryClient, slotKey, slot });
        } else if (!slot.microtaskScheduled) {
          providersSnapshotSlotsByClient.get(queryClient)?.delete(slotKey);
        }
      }
    }
  })();
}

function cancelProvidersSnapshotSlot(queryClient: QueryClient, slotKey: string): void {
  const slots = providersSnapshotSlotsByClient.get(queryClient);
  const slot = slots?.get(slotKey);
  if (!slot) return;
  slot.activeToken = null;
  slot.latest = null;
  const waiters = slot.waiters;
  slot.waiters = [];
  slots?.delete(slotKey);
  for (const waiter of waiters) waiter.resolve();
}

function cancelProvidersSnapshotSlotsForServer(queryClient: QueryClient, serverId: string): void {
  const slots = providersSnapshotSlotsByClient.get(queryClient);
  if (!slots) return;
  const prefix = `${serverId}\0`;
  for (const key of slots.keys()) {
    if (key.startsWith(prefix)) cancelProvidersSnapshotSlot(queryClient, key);
  }
}

export async function applyProvidersSnapshotUpdate(
  input: ApplyProvidersSnapshotInput,
): Promise<void> {
  const cwd = normalizeProvidersSnapshotCwd(input.message.payload.cwd);
  const slotKey = `${input.serverId}\0${cwd ?? ""}`;
  const slot = getProvidersSnapshotSlot(input.queryClient, slotKey);
  slot.latest = input;

  return new Promise<void>((resolve, reject) => {
    slot.waiters.push({ resolve, reject });
    if (slot.activeToken) {
      // A locally available snapshot (inline or cached) supersedes an in-flight network pull
      // immediately without issuing a duplicate RPC; hash-only misses coalesce onto one trailing
      // pull after the in-flight request settles so startup bursts never cancel-loop.
      void (async () => {
        try {
          const hasLocalBody = await hasLocalProvidersSnapshotBody(input);
          if (hasLocalBody && slot.latest === input) {
            flushProvidersSnapshotSlot({
              queryClient: input.queryClient,
              slotKey,
              slot,
              forceSupersede: true,
            });
          }
        } catch {
          /* Wait for the in-flight request to settle and flush normally. */
        }
      })();
      return;
    }
    if (slot.microtaskScheduled) return;
    slot.microtaskScheduled = true;
    queueMicrotask(() => {
      slot.microtaskScheduled = false;
      flushProvidersSnapshotSlot({ queryClient: input.queryClient, slotKey, slot });
    });
  });
}

export function mountServerDataPushRouter(input: PushRouterInput): () => void {
  const activeCheckoutDiffSubscriptions = new Map<string, CheckoutDiffRegistration>();
  const activeTerminalSubscriptions = new Map<string, WorkspaceTerminalsRegistration>();
  let disposed = false;
  const agentRefresh = input.storedAgentRefresh
    ? createStoredAgentRefreshQueue(input.storedAgentRefresh)
    : null;
  const configKey = daemonConfigQueryKey(input.serverId);
  const cachedConfig = input.queryClient.getQueryData<MutableDaemonConfig>(configKey);
  let lastProviderEnabled: Map<string, boolean | undefined> | null = cachedConfig
    ? providerEnabledMap(cachedConfig)
    : null;

  function applyObservedDaemonConfig(config: MutableDaemonConfig) {
    // A screen can fetch config after connection and before the first broadcast.
    const previous = input.queryClient.getQueryData<MutableDaemonConfig>(configKey);
    const baseline = lastProviderEnabled ?? (previous ? providerEnabledMap(previous) : null);
    const nextProviderEnabled = providerEnabledMap(config);
    const changes = baseline ? getProviderSwitchChanges(baseline, nextProviderEnabled) : null;
    lastProviderEnabled = nextProviderEnabled;
    applyDaemonConfigStatus({
      queryClient: input.queryClient,
      serverId: input.serverId,
      config,
      refreshUsage: !previous || changes === null || changes.size > 0,
    });
    if (changes?.size) agentRefresh?.enqueue(changes);
  }

  function reconcileSubscriptions(
    fallbackActive: ActiveServerDataSubscriptions = {
      checkoutDiff: activeCheckoutDiffSubscriptions,
      workspaceTerminals: activeTerminalSubscriptions,
    },
  ): void {
    if (disposed) {
      return;
    }

    const desiredCheckoutDiffSubscriptions = new Map<string, CheckoutDiffRoute>();
    const desiredTerminalSubscriptions = new Map<string, WorkspaceTerminalsRoute>();
    for (const query of input.queryClient.getQueryCache().getAll()) {
      const route = getActiveServerDataRoute(query, input.serverId, {
        checkoutDiff: fallbackActive.checkoutDiff,
        workspaceTerminals: fallbackActive.workspaceTerminals,
      });
      if (!route) {
        continue;
      }
      if (route.domain === "checkoutDiff") {
        desiredCheckoutDiffSubscriptions.set(route.subscriptionId, route);
        continue;
      }
      desiredTerminalSubscriptions.set(workspaceTerminalSubscriptionKey(route), route);
    }

    reconcileCheckoutDiffSubscriptions({
      active: activeCheckoutDiffSubscriptions,
      client: input.client,
      desired: desiredCheckoutDiffSubscriptions,
      serverId: input.serverId,
      queryClient: input.queryClient,
    });
    reconcileTerminalSubscriptions({
      active: activeTerminalSubscriptions,
      client: input.client,
      desired: desiredTerminalSubscriptions,
      apply: (route, payload) =>
        applyTerminalsChanged({
          activeCheckoutDiffSubscriptions,
          activeTerminalSubscriptions,
          queryClient: input.queryClient,
          serverId: input.serverId,
          route,
          message: { type: "terminals_changed", payload },
        }),
    });
  }

  const cache = input.cache ?? providerSnapshotCache;
  const observerEnabled = new WeakMap<object, boolean>();
  const workspaceSnapshotSeq = new Map<string, number>();

  // The providers this host can use (on and ready). When the set changes, from a switch or a
  // found sign-in signing in or out, usage is read again at once.
  const homeSnapshotKey = JSON.stringify(providersSnapshotQueryKey(input.serverId));
  let usableProviders: string | undefined;
  const trackUsableProviders = (query: Query) => {
    if (JSON.stringify(query.queryKey) !== homeSnapshotKey) return;
    const entries = (query.state.data as { entries?: readonly ProviderSnapshotEntry[] })?.entries;
    if (!entries) return;
    const usable = entries
      .filter((entry) => entry.enabled && entry.status === "ready")
      .map((entry) => entry.provider)
      .sort()
      .join("\n");
    if (usableProviders !== undefined && usable !== usableProviders)
      refetchUsage(input.queryClient, input.serverId);
    usableProviders = usable;
  };
  const unsubscribeQueryCache = input.queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated") trackUsableProviders(event.query);
    if (event.type === "observerAdded") {
      const enabled = isObserverEnabled(event.observer, event.query);
      observerEnabled.set(event.observer, enabled);
      if (
        enabled &&
        isWorkspaceProvidersSnapshotQueryKey(event.query.queryKey, input.serverId) &&
        event.query.state.isInvalidated &&
        event.query.state.fetchStatus !== "fetching"
      ) {
        void input.queryClient.refetchQueries({
          queryKey: event.query.queryKey,
          exact: true,
          type: "active",
        });
      }
    } else if (event.type === "observerOptionsUpdated") {
      const wasEnabled = observerEnabled.get(event.observer) ?? false;
      const nowEnabled = isObserverEnabled(event.observer, event.query);
      observerEnabled.set(event.observer, nowEnabled);
      if (
        !wasEnabled &&
        nowEnabled &&
        isWorkspaceProvidersSnapshotQueryKey(event.query.queryKey, input.serverId) &&
        event.query.state.isInvalidated &&
        event.query.state.fetchStatus !== "fetching"
      ) {
        void input.queryClient.refetchQueries({
          queryKey: event.query.queryKey,
          exact: true,
          type: "active",
        });
      }
    } else if (event.type === "observerRemoved") {
      observerEnabled.delete(event.observer);
    }
    if (
      !shouldReconcileSubscriptionsForCacheEvent(event, input.serverId, {
        checkoutDiff: activeCheckoutDiffSubscriptions,
        workspaceTerminals: activeTerminalSubscriptions,
      })
    ) {
      return;
    }
    reconcileSubscriptions();
  });
  let usageEvents: ReturnType<ServerDataPushClient["observeEvents"]> | null = null;
  function observeUsageChanges() {
    // COMPAT(providerUsageChangedEvents): added 2026-12-24; without it the app's own polls catch up.
    const features = input.client.getLastServerInfoMessage?.()?.features;
    if (disposed || usageEvents || features?.providerUsageChangedEvents !== true) return;
    usageEvents = input.client.observeEvents(["provider.usage.changed"]);
    usageEvents.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "provider.usage.changed")
          refetchAccounts(input.queryClient, input.serverId);
      },
    });
  }
  const events = input.client.observeEvents([
    "providers_snapshot_update",
    "status.daemon_config_changed",
  ]);
  events.subscribe({
    // The host has answered, so what it supports is known.
    snapshot: observeUsageChanges,
    update: (message) => {
      if (message.type === "providers_snapshot_update") {
        const cwd = normalizeProvidersSnapshotCwd(message.payload.cwd);
        const seq = cwd !== null ? (workspaceSnapshotSeq.get(cwd) ?? 0) + 1 : 0;
        if (cwd !== null) {
          workspaceSnapshotSeq.set(cwd, seq);
        }
        const isHashReference = Boolean(
          message.payload.snapshotHash && !message.payload.compactSnapshot,
        );
        if (cwd !== null && isHashReference) {
          const queryKey = providersSnapshotQueryKey(input.serverId, cwd);
          const query = input.queryClient.getQueryCache().find({ queryKey, exact: true });
          if (!query || !hasEnabledObserver(query)) {
            cancelProvidersSnapshotSlot(input.queryClient, `${input.serverId}\0${cwd ?? ""}`);
            if (query) {
              void input.queryClient.invalidateQueries({
                queryKey,
                exact: true,
                refetchType: "none",
              });
            }
            const snapshotHash = message.payload.snapshotHash;
            void (async () => {
              if (disposed || workspaceSnapshotSeq.get(cwd) !== seq) return;
              const known = snapshotHash
                ? await cache.readHash(input.serverId, snapshotHash).catch(() => null)
                : null;
              if (disposed || workspaceSnapshotSeq.get(cwd) !== seq) return;
              if (known) {
                const latestQuery = input.queryClient
                  .getQueryCache()
                  .find({ queryKey, exact: true });
                if (latestQuery?.state.fetchStatus === "fetching") return;
                await applyProvidersSnapshotUpdate({
                  client: input.client,
                  queryClient: input.queryClient,
                  serverId: input.serverId,
                  cache,
                  message: {
                    ...message,
                    payload: { ...message.payload, compactSnapshot: known.compactSnapshot },
                  },
                });
              }
            })().catch(() => {
              /* Query state owns fetch failures; reconnect/refetch repairs them. */
            });
            return;
          }
        }
        void applyProvidersSnapshotUpdate({
          client: input.client,
          queryClient: input.queryClient,
          serverId: input.serverId,
          cache,
          message,
        }).catch(() => {
          /* Query state owns fetch failures; reconnect/refetch repairs them. */
        });
      }
      if (message.type === "status" && isDaemonConfigChangedPayload(message.payload))
        applyObservedDaemonConfig(message.payload.config);
    },
  });

  reconcileSubscriptions();

  return () => {
    disposed = true;
    cancelProvidersSnapshotSlotsForServer(input.queryClient, input.serverId);
    agentRefresh?.dispose();
    unsubscribeQueryCache();
    void events.release().catch(console.error);
    void usageEvents?.release().catch(console.error);
    for (const current of activeCheckoutDiffSubscriptions.values()) {
      void current.subscription.release().catch(console.error);
    }
    activeCheckoutDiffSubscriptions.clear();
    for (const route of activeTerminalSubscriptions.values()) {
      void route.subscription.release().catch(console.error);
    }
    activeTerminalSubscriptions.clear();
  };
}

function reconcileCheckoutDiffSubscriptions(input: {
  active: Map<string, CheckoutDiffRegistration>;
  client: ServerDataPushClient;
  desired: Map<string, CheckoutDiffRoute>;
  serverId: string;
  queryClient: QueryClient;
}): void {
  for (const [key, current] of input.active) {
    const desired = input.desired.get(key);
    if (desired && areCheckoutDiffRoutesEqual(current, desired)) continue;
    input.active.delete(key);
    void current.subscription.release().catch(console.error);
  }
  for (const [key, desired] of input.desired) {
    if (input.active.has(key)) continue;
    const subscription = input.client.observeCheckoutDiff(desired.cwd, desired.compare);
    const registration = { ...desired, subscription };
    input.active.set(key, registration);
    const apply = (
      payload: Omit<CheckoutDiffResponsePayload, "requestId"> & { requestId?: string },
    ) => {
      if (input.active.get(key) !== registration) return;
      const { subscriptionId, ...snapshot } = payload;
      setCheckoutDiffPayload({
        activeCheckoutDiffSubscriptions: input.active,
        queryClient: input.queryClient,
        serverId: input.serverId,
        subscriptionId: key,
        payload: {
          ...snapshot,
          files: orderCheckoutDiffFiles(payload.files),
          requestId: payload.requestId ?? `subscription:${subscriptionId}`,
        },
      });
    };
    subscription.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "checkout_diff_update") apply(message.payload);
      },
      error: (error) => {
        if (input.active.get(key) === registration) input.active.delete(key);
        console.error("[server-data] observeCheckoutDiff failed", {
          serverId: input.serverId,
          cwd: desired.cwd,
          error,
        });
      },
    });
  }
}

function reconcileTerminalSubscriptions(input: {
  active: Map<string, WorkspaceTerminalsRegistration>;
  client: ServerDataPushClient;
  desired: Map<string, WorkspaceTerminalsRoute>;
  apply(route: WorkspaceTerminalsRoute, payload: TerminalsChangedMessage["payload"]): void;
}): void {
  for (const [key, current] of input.active) {
    const desired = input.desired.get(key);
    if (desired && areWorkspaceTerminalsRoutesEqual(current, desired)) continue;
    input.active.delete(key);
    void current.subscription.release().catch(console.error);
  }
  for (const [key, desired] of input.desired) {
    if (input.active.has(key)) continue;
    const subscription = input.client.observeTerminals(workspaceTerminalSubscriptionInput(desired));
    const registration = { ...desired, subscription };
    input.active.set(key, registration);
    const apply = (payload: TerminalsChangedMessage["payload"]) => {
      if (input.active.get(key) === registration) input.apply(desired, payload);
    };
    subscription.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "terminals_changed") apply(message.payload);
      },
      error: (error) => {
        if (input.active.get(key) === registration) input.active.delete(key);
        console.error("[server-data] observeTerminals failed", { cwd: desired.cwd, error });
      },
    });
  }
}

/** An account's balances changed on the host: its usage, its reset credits and what may move to it. */
function refetchAccounts(queryClient: QueryClient, serverId: string): void {
  refetchUsage(queryClient, serverId);
  void queryClient.invalidateQueries({ queryKey: ["providerReset", serverId] });
  void queryClient.invalidateQueries({ queryKey: accountOrderStatusQueryKey(serverId) });
}

function applyDaemonConfigStatus(input: {
  queryClient: QueryClient;
  serverId: string;
  config: MutableDaemonConfig;
  refreshUsage: boolean;
}): void {
  input.queryClient.setQueryData<MutableDaemonConfig>(
    daemonConfigQueryKey(input.serverId),
    input.config,
  );
  // A provider switched off leaves every usage list at once, and one switched on returns. The
  // first config this client receives may follow usage it already holds, so it refetches too.
  if (input.refreshUsage) refetchUsage(input.queryClient, input.serverId);
  // A provider may now resolve to a different account. Clear the old display,
  // cancel prior reads and let active observers read the configured account again.
  void input.queryClient.resetQueries({ queryKey: ["providerReset", input.serverId] });
  void input.queryClient.invalidateQueries({
    queryKey: daemonPairingOfferQueryKey(input.serverId),
  });
  // The daemon applied new settings, such as the account order switch or an order change, so
  // what its move rule sees may differ.
  void input.queryClient.invalidateQueries({
    queryKey: accountOrderStatusQueryKey(input.serverId),
  });
}

function setCheckoutDiffPayload(input: {
  activeCheckoutDiffSubscriptions: Map<string, CheckoutDiffRoute>;
  queryClient: QueryClient;
  serverId: string;
  subscriptionId: string;
  payload: CheckoutDiffCachePayload;
}): void {
  for (const query of input.queryClient.getQueryCache().getAll()) {
    const route =
      getServerDataRoute(query) ??
      getActiveCheckoutDiffRouteForQueryKey({
        active: input.activeCheckoutDiffSubscriptions,
        queryKey: query.queryKey,
        serverId: input.serverId,
      });
    if (
      !route ||
      route.domain !== "checkoutDiff" ||
      route.serverId !== input.serverId ||
      route.subscriptionId !== input.subscriptionId
    ) {
      continue;
    }
    query.setOptions({ ...query.options, structuralSharing: shareCheckoutDiff });
    input.queryClient.setQueryData<CheckoutDiffCachePayload>(query.queryKey, input.payload);
  }
}

function applyTerminalsChanged(input: {
  activeCheckoutDiffSubscriptions: Map<string, CheckoutDiffRoute>;
  activeTerminalSubscriptions: Map<string, WorkspaceTerminalsRoute>;
  queryClient: QueryClient;
  serverId: string;
  message: TerminalsChangedMessage;
  route: WorkspaceTerminalsRoute;
}): void {
  for (const query of input.queryClient.getQueryCache().getAll()) {
    const route = getActiveServerDataRoute(query, input.serverId, {
      checkoutDiff: input.activeCheckoutDiffSubscriptions,
      workspaceTerminals: input.activeTerminalSubscriptions,
    });
    if (
      !route ||
      route.domain !== "workspaceTerminals" ||
      !areWorkspaceTerminalsRoutesEqual(route, input.route)
    ) {
      continue;
    }

    const matchingTerminals = input.message.payload.terminals.filter(
      (terminal) => terminal.workspaceId === route.workspaceId,
    );

    input.queryClient.setQueryData<ListTerminalsPayload>(query.queryKey, (current) => ({
      cwd: input.message.payload.cwd,
      terminals: matchingTerminals,
      requestId: current?.requestId ?? `terminals-changed-${Date.now()}`,
    }));
  }
}

function getActiveServerDataRoute(
  query: Query,
  serverId: string,
  active: ActiveServerDataSubscriptions,
): ServerDataRoute | null {
  if (query.getObserversCount() === 0) {
    return null;
  }
  // Query metadata belongs to the last observer that updated its options. A
  // retained hidden panel must not cancel demand from another visible panel.
  const observerRoutes = query.observers
    .map((observer) => getServerDataRoute({ meta: observer.options.meta }))
    .filter((route): route is ServerDataRoute => route !== null);
  if (observerRoutes.length > 0) {
    return observerRoutes.find((route) => route.enabled && route.serverId === serverId) ?? null;
  }
  const route = getServerDataRoute(query);
  if (route) {
    return route.enabled && route.serverId === serverId ? route : null;
  }
  return getActiveRouteForQueryKey({
    active,
    queryKey: query.queryKey,
    serverId,
  });
}

function getActiveRouteForQueryKey(input: {
  active: ActiveServerDataSubscriptions;
  queryKey: QueryKey;
  serverId: string;
}): ServerDataRoute | null {
  return (
    getActiveTerminalRouteForQueryKey({
      active: input.active.workspaceTerminals,
      queryKey: input.queryKey,
      serverId: input.serverId,
    }) ??
    getActiveCheckoutDiffRouteForQueryKey({
      active: input.active.checkoutDiff,
      queryKey: input.queryKey,
      serverId: input.serverId,
    })
  );
}

function getActiveTerminalRouteForQueryKey(input: {
  active: Map<string, WorkspaceTerminalsRoute>;
  queryKey: QueryKey;
  serverId: string;
}): WorkspaceTerminalsRoute | null {
  if (!isQueryForServer(input.queryKey, "terminals", input.serverId)) {
    return null;
  }
  const cwd = input.queryKey[2];
  const workspaceId = input.queryKey[3];
  if (
    typeof cwd !== "string" ||
    (workspaceId !== undefined && workspaceId !== null && typeof workspaceId !== "string")
  ) {
    return null;
  }
  return input.active.get(`${cwd}\u0000${workspaceId ?? ""}`) ?? null;
}

function getActiveCheckoutDiffRouteForQueryKey(input: {
  active: Map<string, CheckoutDiffRoute>;
  queryKey: QueryKey;
  serverId: string;
}): CheckoutDiffRoute | null {
  if (!isQueryForServer(input.queryKey, "checkoutDiff", input.serverId)) {
    return null;
  }
  for (const route of input.active.values()) {
    if (isCheckoutDiffQueryKeyForRoute(input.queryKey, route)) {
      return route;
    }
  }
  return null;
}

function shouldReconcileSubscriptionsForCacheEvent(
  event: QueryCacheNotifyEvent,
  serverId: string,
  active: ActiveServerDataSubscriptions,
): boolean {
  if (!canEventChangeDesiredSubscriptions(event.type)) {
    return false;
  }
  const route = getServerDataRoute(event.query);
  if (route?.serverId === serverId) {
    return true;
  }
  return (
    getActiveRouteForQueryKey({
      active,
      queryKey: event.query.queryKey,
      serverId,
    }) !== null
  );
}

function canEventChangeDesiredSubscriptions(type: QueryCacheNotifyEvent["type"]): boolean {
  return (
    type === "added" ||
    type === "removed" ||
    type === "observerAdded" ||
    type === "observerRemoved" ||
    type === "observerOptionsUpdated"
  );
}

function getServerDataRoute(query: Pick<Query, "meta">): ServerDataRoute | null {
  const meta = query.meta;
  if (!isRecord(meta) || !isRecord(meta.serverData)) {
    return null;
  }
  return readServerDataRoute(meta.serverData);
}

function readServerDataRoute(value: Record<string, unknown>): ServerDataRoute | null {
  const domain = value.domain;
  const enabled = value.enabled;
  const serverId = value.serverId;
  const cwd = value.cwd;
  if (typeof enabled !== "boolean" || typeof serverId !== "string" || typeof cwd !== "string") {
    return null;
  }

  if (domain === "checkoutDiff") {
    const subscriptionId = value.subscriptionId;
    const compare = readCheckoutDiffCompare(value.compare);
    if (typeof subscriptionId !== "string" || !compare) {
      return null;
    }
    return {
      domain,
      enabled,
      serverId,
      subscriptionId,
      cwd,
      compare,
    };
  }

  if (domain === "workspaceTerminals") {
    const workspaceId = value.workspaceId;
    if (workspaceId !== undefined && typeof workspaceId !== "string") {
      return null;
    }
    return {
      domain,
      enabled,
      serverId,
      cwd,
      ...(workspaceId ? { workspaceId } : {}),
    };
  }

  return null;
}

function readCheckoutDiffCompare(value: unknown): CheckoutDiffCompare | null {
  if (!isRecord(value)) {
    return null;
  }
  const mode = value.mode;
  const baseRef = value.baseRef;
  const ignoreWhitespace = value.ignoreWhitespace;
  if (mode !== "uncommitted" && mode !== "base" && mode !== "all") {
    return null;
  }
  if (baseRef !== undefined && typeof baseRef !== "string") {
    return null;
  }
  if (ignoreWhitespace !== undefined && typeof ignoreWhitespace !== "boolean") {
    return null;
  }
  return {
    mode,
    ...(baseRef ? { baseRef } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
  };
}

function areCheckoutDiffRoutesEqual(
  left: CheckoutDiffRoute | undefined,
  right: CheckoutDiffRoute,
): boolean {
  return (
    left?.serverId === right.serverId &&
    left.subscriptionId === right.subscriptionId &&
    left.cwd === right.cwd &&
    left.compare.mode === right.compare.mode &&
    left.compare.baseRef === right.compare.baseRef &&
    left.compare.ignoreWhitespace === right.compare.ignoreWhitespace
  );
}

function isCheckoutDiffQueryKeyForRoute(queryKey: QueryKey, route: CheckoutDiffRoute): boolean {
  return (
    queryKey[0] === "checkoutDiff" &&
    queryKey[1] === route.serverId &&
    queryKey[2] === route.cwd &&
    queryKey[3] === route.compare.mode &&
    queryKey[4] === (route.compare.baseRef ?? "") &&
    queryKey[5] === (route.compare.ignoreWhitespace === true)
  );
}

function areWorkspaceTerminalsRoutesEqual(
  left: WorkspaceTerminalsRoute,
  right: WorkspaceTerminalsRoute,
): boolean {
  return (
    left.serverId === right.serverId &&
    left.cwd === right.cwd &&
    left.workspaceId === right.workspaceId
  );
}

function workspaceTerminalSubscriptionKey(route: WorkspaceTerminalsRoute): string {
  return `${route.cwd}\u0000${route.workspaceId ?? ""}`;
}

function workspaceTerminalSubscriptionInput(route: WorkspaceTerminalsRoute): {
  cwd: string;
  workspaceId?: string;
} {
  return {
    cwd: route.cwd,
    ...(route.workspaceId ? { workspaceId: route.workspaceId } : {}),
  };
}

function isQueryForServer(queryKey: QueryKey, kind: string, serverId: string): boolean {
  return queryKey.length >= 2 && queryKey[0] === kind && queryKey[1] === serverId;
}

function isWorkspaceProvidersSnapshotQueryKey(queryKey: QueryKey, serverId: string): boolean {
  return (
    queryKey.length >= 4 &&
    queryKey[0] === PROVIDERS_SNAPSHOT_QUERY_ROOT &&
    queryKey[1] === serverId &&
    queryKey[2] === "cwd" &&
    typeof queryKey[3] === "string"
  );
}

function isObserverEnabled(observer: Query["observers"][number], query: Query): boolean {
  const enabled = observer.options.enabled;
  return typeof enabled === "function" ? Boolean(enabled(query)) : enabled !== false;
}

function hasEnabledObserver(query: Query): boolean {
  return query.observers.some((observer) => isObserverEnabled(observer, query));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The Quotas snapshot (`providerUsage`) and the host and agent usage reports (`usage`). */
function refetchUsage(queryClient: QueryClient, serverId: string): void {
  void queryClient.invalidateQueries({ queryKey: ["providerUsage", serverId] });
  void queryClient.invalidateQueries({ queryKey: ["usage", serverId] });
}

function providerEnabledMap(config: MutableDaemonConfig): Map<string, boolean | undefined> {
  return new Map(
    Object.entries(config.providers ?? {}).map(([id, provider]) => [id, provider.enabled]),
  );
}

function getProviderSwitchChanges(
  before: ReadonlyMap<string, boolean | undefined>,
  after: ReadonlyMap<string, boolean | undefined>,
): ReadonlySet<string> {
  // Unset, on and off are distinct states for found sign-ins.
  const providers = new Set([...before.keys(), ...after.keys()]);
  return new Set([...providers].filter((id) => before.get(id) !== after.get(id)));
}

const MAX_AGENT_REFRESHES = 4;

function createStoredAgentRefreshQueue(port: StoredAgentRefresh) {
  const pending = new Map<string, AgentRefreshRequest>();
  const inFlight = new Set<string>();
  const providerRevisions = new Map<string, number>();
  let disposed = false;

  function currentAgent(agentId: string) {
    const session = port.getSession();
    return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  }

  async function refresh(agentId: string, provider: string) {
    const revision = providerRevisions.get(provider);
    try {
      const result = await port.fetchAgent(agentId);
      const current = currentAgent(agentId);
      // Discard reads from before a newer toggle, even if the thread closed in the meantime.
      if (
        !disposed &&
        providerRevisions.get(provider) === revision &&
        current?.provider === provider &&
        result?.agent.provider === provider &&
        result.agent.id === agentId
      ) {
        port.accept(result);
      }
    } catch {
      // A failed background read leaves the existing snapshot available until the next sync.
    } finally {
      inFlight.delete(agentId);
      drain();
    }
  }

  function drain() {
    if (disposed) return;
    while (inFlight.size < MAX_AGENT_REFRESHES) {
      let next: [string, AgentRefreshRequest] | undefined;
      for (const entry of pending) {
        if (inFlight.has(entry[0])) continue;
        if (!next || entry[1].priority) next = entry;
        if (entry[1].priority) break;
      }
      if (!next) return;
      const [agentId, { provider }] = next;
      pending.delete(agentId);
      const current = currentAgent(agentId);
      if (current?.provider !== provider || (!port.isOpen(agentId) && !current.providerUnavailable))
        continue;
      inFlight.add(agentId);
      void refresh(agentId, provider);
    }
  }

  return {
    enqueue(changedProviders: ReadonlySet<string>) {
      for (const provider of changedProviders)
        providerRevisions.set(provider, (providerRevisions.get(provider) ?? 0) + 1);
      const session = port.getSession();
      if (!session) return;
      for (const agents of [session.agentDetails, session.agents]) {
        for (const agent of agents.values()) {
          const current = session.agents.get(agent.id) ?? agent;
          const provider = current.provider;
          if (!changedProviders.has(provider)) continue;
          const isOpen = port.isOpen(agent.id);
          if (!isOpen && !current.providerUnavailable) continue;
          pending.set(agent.id, { provider, priority: isOpen });
        }
      }
      drain();
    },
    dispose() {
      disposed = true;
      pending.clear();
    },
  };
}

function isDaemonConfigChangedPayload(
  payload: StatusMessage["payload"],
): payload is { status: "daemon_config_changed"; config: MutableDaemonConfig } {
  return payload.status === "daemon_config_changed" && isRecord(payload.config);
}
