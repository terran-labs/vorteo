import type {
  OrphanedPreviewReservation,
  PreviewBrokerCapacity,
  PreviewGallery,
  PreviewVersion,
  PreviewsAction,
} from "@getpaseo/protocol/previews";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useFetchQuery } from "@/data/query";
import { useReportActionError } from "@/hooks/use-action-error";
import {
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { resolveDaemonDownloadTarget } from "@/stores/download-store";
import { buildPairUrl, requireArtifactVersion, withRating } from "./model";
import { openBrowserLater } from "./open-browser";

export function previewsQueryKey(serverId: string, agentId: string) {
  return ["previews", serverId, agentId] as const;
}

export function globalLivePreviewsQueryKey(serverId: string) {
  return ["previews", "globalLiveUrls", serverId] as const;
}

export function usePreviewsSupported(serverId: string): boolean {
  return useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.previews === true,
  );
}

export function useArtifactsV2Supported(serverId: string): boolean {
  return useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.artifactsV2 === true,
  );
}

export function useArtifactsArchiveSupported(serverId: string): boolean {
  return useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.artifactsArchive === true,
  );
}

/**
 * The daemon's HTTP origin for thumbnails, snapshots and pairing. Only a direct TCP connection
 * has one; relay and local socket connections return null and the card shows placeholders.
 */
export function usePreviewsHttpBase(serverId: string): string | null {
  const hosts = useHosts();
  const activeConnectionId = useHostRuntimeSnapshot(serverId)?.activeConnectionId ?? null;
  return useMemo(() => {
    const profile = hosts.find((host) => host.serverId === serverId);
    return resolveDaemonDownloadTarget(profile, activeConnectionId)?.baseUrl ?? null;
  }, [activeConnectionId, hosts, serverId]);
}

export interface PreviewChangesObservation {
  subscribe: (observer: {
    snapshot: () => void;
    update: () => void;
    error?: (error: unknown) => void;
  }) => () => void;
  release: () => Promise<void>;
}

export interface PreviewChangesSource {
  onPreviewChanged: (listener: (revision: number) => void) => () => void;
  observePreviewChanges: () => PreviewChangesObservation | null;
}

export interface PreviewQueryCache {
  getQueryData: <T>(queryKey: readonly unknown[]) => T | undefined;
  invalidateQueries: (filters: { queryKey: readonly unknown[] }) => Promise<void>;
}

export interface FollowPreviewChangesOptions {
  /**
   * Invalidates `queryKey` immediately when re-attaching after a disconnect or client swap,
   * recovering updates published during the outage even within `staleTimeMs`.
   */
  invalidateOnAttach?: boolean;
}

interface PreviewFollower {
  queryClient: PreviewQueryCache;
  queryKey: readonly unknown[];
  keyId: string;
}

interface SharedPreviewDemand {
  followers: Set<PreviewFollower>;
  stopListening: () => void;
  unsubscribe: (() => void) | null;
  observation: PreviewChangesObservation | null;
}

const sharedPreviewDemand = new WeakMap<object, SharedPreviewDemand>();

/** Refetches after the first one, when a refetch still left the gallery behind a notice. */
const PREVIEW_CATCH_UP_RETRIES = 2;

function isBehind(target: PreviewFollower, revision: number): boolean {
  const current = target.queryClient.getQueryData<PreviewGallery>(target.queryKey);
  return !current || current.revision < revision;
}

/**
 * Refetches until the gallery reaches the noticed revision. A notice can join a request that
 * started before the change and returns the older gallery, so the check repeats after each
 * refetch settles, a bounded number of times.
 */
async function catchUpToRevision(target: PreviewFollower, revision: number): Promise<void> {
  for (let attempt = 0; attempt <= PREVIEW_CATCH_UP_RETRIES; attempt += 1) {
    if (attempt > 0) {
      const current = target.queryClient.getQueryData<PreviewGallery>(target.queryKey);
      // Nothing cached means nothing is shown yet; the next mount fetches the current gallery.
      if (!current || current.revision >= revision) return;
    }
    try {
      await target.queryClient.invalidateQueries({ queryKey: target.queryKey });
    } catch {
      return;
    }
  }
}

function uniqueFollowerTargets(followers: Iterable<PreviewFollower>): PreviewFollower[] {
  const unique: PreviewFollower[] = [];
  const seenByCache = new Map<PreviewQueryCache, Set<string>>();
  for (const follower of followers) {
    let seen = seenByCache.get(follower.queryClient);
    if (!seen) {
      seen = new Set<string>();
      seenByCache.set(follower.queryClient, seen);
    }
    if (seen.has(follower.keyId)) continue;
    seen.add(follower.keyId);
    unique.push(follower);
  }
  return unique;
}

/**
 * Refetches a gallery when the daemon reports a newer revision. Multiple concurrent hooks sharing
 * the same `owner` share one `previews.changed` subscription and deduplicate invalidations per
 * query key. When the subscription restores after a reconnect, active keys invalidate to recover
 * missed notices.
 */
export function followPreviewChangesSource(
  owner: object,
  source: PreviewChangesSource,
  queryClient: PreviewQueryCache,
  queryKey: readonly unknown[],
  options?: FollowPreviewChangesOptions,
): () => void {
  let demand = sharedPreviewDemand.get(owner);
  if (!demand) {
    const followers = new Set<PreviewFollower>();
    const stopListening = source.onPreviewChanged((revision) => {
      for (const target of uniqueFollowerTargets(followers)) {
        if (!isBehind(target, revision)) continue;
        void catchUpToRevision(target, revision);
      }
    });
    let observation: PreviewChangesObservation | null = null;
    let unsubscribe: (() => void) | null = null;
    const nextDemand: SharedPreviewDemand = {
      followers,
      stopListening,
      unsubscribe: null,
      observation: null,
    };
    try {
      observation = source.observePreviewChanges();
      nextDemand.observation = observation;
      let attached = false;
      unsubscribe =
        observation?.subscribe({
          snapshot: () => {
            if (attached) {
              for (const target of uniqueFollowerTargets(followers)) {
                void target.queryClient.invalidateQueries({ queryKey: target.queryKey });
              }
            }
            attached = true;
          },
          update: () => {},
          error: () => {
            if (sharedPreviewDemand.get(owner) === nextDemand) sharedPreviewDemand.delete(owner);
            nextDemand.unsubscribe?.();
            nextDemand.unsubscribe = null;
            nextDemand.observation = null;
          },
        }) ?? null;
      nextDemand.unsubscribe = unsubscribe;
    } catch (error) {
      unsubscribe?.();
      stopListening();
      void observation?.release().catch(() => undefined);
      throw error;
    }
    demand = nextDemand;
    sharedPreviewDemand.set(owner, demand);
  }
  const activeDemand = demand;
  const follower: PreviewFollower = { queryClient, queryKey, keyId: JSON.stringify(queryKey) };
  activeDemand.followers.add(follower);
  if (options?.invalidateOnAttach) {
    void queryClient.invalidateQueries({ queryKey });
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    activeDemand.followers.delete(follower);
    if (activeDemand.followers.size > 0) return;
    if (sharedPreviewDemand.get(owner) === activeDemand) sharedPreviewDemand.delete(owner);
    activeDemand.unsubscribe?.();
    activeDemand.unsubscribe = null;
    activeDemand.stopListening();
    const obs = activeDemand.observation;
    activeDemand.observation = null;
    void obs?.release().catch(() => undefined);
  };
}

/**
 * Tracks whether a mounted preview hook has already followed its current query key, so re-attaching
 * after a disconnect (`connected: true -> false -> true`) or client failover invalidates the cache
 * without adding a redundant refetch on initial mount or when switching keys.
 */
export function createPreviewFollowSession() {
  let followedKeyId: string | null = null;
  return {
    attach(
      owner: object,
      source: PreviewChangesSource,
      queryClient: PreviewQueryCache,
      queryKey: readonly unknown[],
    ): () => void {
      const keyId = JSON.stringify(queryKey);
      const invalidateOnAttach = followedKeyId === keyId;
      followedKeyId = keyId;
      return followPreviewChangesSource(owner, source, queryClient, queryKey, {
        invalidateOnAttach,
      });
    },
  };
}

export function followPreviewChanges(
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>,
  queryClient: PreviewQueryCache,
  queryKey: readonly unknown[],
  options?: FollowPreviewChangesOptions,
): () => void {
  return followPreviewChangesSource(
    client,
    {
      onPreviewChanged: (listener) =>
        client.on("previews.changed", ({ payload }) => listener(payload.revision)),
      observePreviewChanges: () => client.observePreviewChanges(),
    },
    queryClient,
    queryKey,
    options,
  );
}

function useFollowPreviewChanges(
  client: ReturnType<typeof useHostRuntimeClient>,
  connected: boolean,
  enabled: boolean,
  queryClient: PreviewQueryCache,
  queryKey: readonly unknown[],
): void {
  const sessionRef = useRef<ReturnType<typeof createPreviewFollowSession> | null>(null);
  useEffect(() => {
    if (!enabled || !client || !connected) return;
    sessionRef.current ??= createPreviewFollowSession();
    return sessionRef.current.attach(
      client,
      {
        onPreviewChanged: (listener) =>
          client.on("previews.changed", ({ payload }) => listener(payload.revision)),
        observePreviewChanges: () => client.observePreviewChanges(),
      },
      queryClient,
      queryKey,
    );
  }, [client, connected, enabled, queryClient, queryKey]);
}

/**
 * The previews of one thread's workspace. The daemon scopes the list to the workspace of
 * the thread that asks, so nothing from another workspace reaches the app. A `previews.changed`
 * notice or a resubscription after a reconnect refetches it, and each action's response replaces it.
 */
export function usePreviewsGallery(serverId: string, agentId: string, enabled: boolean) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => previewsQueryKey(serverId, agentId), [agentId, serverId]);
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey,
    enabled: enabled && connected && client !== null,
    queryFn: async (): Promise<PreviewGallery> => {
      if (!client) throw new Error("Reconnect to load previews.");
      return client.listPreviews(agentId);
    },
  });
  useFollowPreviewChanges(client, connected, enabled, queryClient, queryKey);
  return query;
}

export type GlobalLivePreviewsResult = PreviewGallery & {
  brokerSupportsRetire?: boolean;
  brokerCapacity?: PreviewBrokerCapacity;
  orphanedReservations?: OrphanedPreviewReservation[];
};

/**
 * Live preview URL metadata (plus optional broker slot capacity and orphaned reservations)
 * registered across every workspace on one host. Used to enrich the global Live Previews
 * sidebar accordion with agent-authored titles, descriptions, and real slot cleanup.
 */
export function useGlobalLivePreviews(serverId: string, enabled: boolean) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => globalLivePreviewsQueryKey(serverId), [serverId]);
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey,
    enabled: enabled && connected && client !== null,
    queryFn: async (): Promise<GlobalLivePreviewsResult> => {
      if (!client) return { revision: 0, versions: [], variantSets: [] };
      return client.listGlobalLivePreviews();
    },
  });
  useFollowPreviewChanges(client, connected, enabled, queryClient, queryKey);
  return query;
}

/**
 * Owner actions on the gallery. Ratings apply optimistically and roll back on failure; every
 * failure is reported as a toast, like the Open questions card.
 */
export function usePreviewsActions(serverId: string, agentId: string, httpBase: string | null) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const reportError = useReportActionError();
  const queryKey = useMemo(() => previewsQueryKey(serverId, agentId), [agentId, serverId]);

  const store = useCallback(
    (gallery: PreviewGallery) => {
      const current = queryClient.getQueryData<PreviewGallery>(queryKey);
      if (!current || gallery.revision >= current.revision)
        queryClient.setQueryData(queryKey, gallery);
    },
    [queryClient, queryKey],
  );

  const mutation = useMutation({
    mutationFn: async (action: PreviewsAction) => {
      if (!client || !connected) throw new Error("Reconnect to change previews.");
      return client.previewsAction(action, agentId);
    },
    onMutate: async (action) => {
      if (action.kind !== "rate") return { previous: undefined };
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<PreviewGallery>(queryKey);
      if (previous)
        queryClient.setQueryData(queryKey, withRating(previous, action.versionId, action.rating));
      return { previous };
    },
    onSuccess: (result) => store(result.gallery),
    onError: (error, _action, context) => {
      const current = queryClient.getQueryData<PreviewGallery>(queryKey);
      const restored = ratingRollback(current, context?.previous);
      if (restored) queryClient.setQueryData(queryKey, restored);
      else if (context?.previous) void queryClient.invalidateQueries({ queryKey });
      reportError(error);
    },
    retry: false,
  });

  const { mutate } = mutation;
  const openInBrowser = useCallback(
    (
      versionId: string,
      onOpened?: (version: PreviewVersion) => void,
      openInPlace?: (version: PreviewVersion) => boolean,
    ) => {
      if (!client || !connected || !httpBase) {
        reportError(new Error("Opening previews needs a direct connection to this host."));
        return;
      }
      // Open the tab during the tap, before the ticket round trip spends the user activation.
      const target = openBrowserLater();
      client
        .previewsAction({ kind: "ticket" }, agentId)
        .then(async ({ ticket, gallery }) => {
          // A publish or removal can arrive before its gallery update. The ticket response
          // already includes the current workspace, so this costs no extra round trip.
          store(gallery);
          const version = requireArtifactVersion(gallery, versionId);
          // A link can arrive before its tile. Only the fresh version determines its destination.
          if (openInPlace?.(version)) return target.cancel();
          if (!ticket) throw new Error("The host did not issue a browser ticket.");
          await target.go(buildPairUrl(httpBase, ticket, version));
          return onOpened?.(version);
        })
        .catch((error: unknown) => {
          target.cancel();
          reportError(error);
        });
    },
    [agentId, client, connected, httpBase, reportError, store],
  );

  const fetchGallery = useCallback(async (): Promise<PreviewGallery> => {
    if (!client || !connected) throw new Error("Reconnect to this host to look up the artifact.");
    const gallery = await client.listPreviews(agentId);
    store(gallery);
    return gallery;
  }, [agentId, client, connected, store]);

  const pendingKind = mutation.isPending ? mutation.variables?.kind : undefined;
  return {
    canAct: connected && client !== null,
    pending: mutation.isPending,
    pendingKind,
    act: mutate,
    openInBrowser,
    fetchGallery,
  };
}

export type PreviewsActions = ReturnType<typeof usePreviewsActions>;

/**
 * The gallery to put back after a rating fails: the one from before the rating, unless a newer
 * gallery (a publish or removal) arrived meanwhile, in which case null keeps it for a refetch.
 */
export function ratingRollback(
  current: PreviewGallery | undefined,
  previous: PreviewGallery | undefined,
): PreviewGallery | null {
  if (!previous) return null;
  if (current && current.revision !== previous.revision) return null;
  return previous;
}
