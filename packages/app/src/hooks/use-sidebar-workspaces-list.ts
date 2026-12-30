import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useIsDockedChrome } from "@/appearance/shape";
import { useEffectiveHostFeatureMap } from "@/runtime/host-features";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceDirectoryServerIds } from "@/stores/session-store-hooks";
import { workspaceEqualityFns } from "@/stores/session-store-hooks/selectors";
import { useWorkspaceStructure } from "@/stores/session-store-hooks";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  buildSidebarWorkspacePlacementModel,
  collectManagedWorkspacePlacements,
  selectSidebarHierarchySessions,
  sidebarHierarchySessionsEqual,
  type ManagedWorkspacePlacement,
  type SidebarHierarchySession,
  createSidebarWorkspaceEntry,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  type ProjectStatusSession,
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";
import type { SidebarStateBucket, SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { computeSidebarPlacement, sidebarPlacementPatch } from "@/sidebar-state/placement";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { reportsFinishedTerminals } from "@/workspace-status";

export {
  appendMissingOrderKeys,
  applyStoredOrdering,
  buildSidebarProjectsFromHostProjects,
  buildSidebarProjectsFromStructure,
  createSidebarWorkspaceEntry,
  buildSidebarWorkspacePlacementModel,
  computeSidebarOrderUpdates,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  shouldShowSidebarHostLabels,
  type SidebarLoadingState,
  type SidebarOrderUpdates,
  type SidebarStatusWorkspacePlacement,
  type SidebarWorkspacePlacement,
  type SidebarWorkspacePlacementModel,
  type SidebarProjectEntry,
  type SidebarStateBucket,
  type SidebarWorkspaceEntry,
} from "./sidebar-workspaces-view-model";

/**
 * Aggregate status for a project's workspaces, for the collapsed project row.
 *
 * `SidebarProjectEntry` is structural — it carries workspace identity but no status — and
 * `ProjectBlock` is memoized on that stable reference, so the row can't learn about a
 * child's status without its own subscription. Returns a primitive, so status churn in a
 * project only re-renders the row when the aggregate actually moves.
 *
 * Pass `enabled: false` while the project is expanded: the child rows show their own dots
 * and the selector is pure cost.
 */
export function useSidebarProjectStatusBucket(input: {
  workspaces: readonly SidebarWorkspacePlacement[];
  enabled: boolean;
}): SidebarStatusKeyState | null {
  const { workspaces, enabled } = input;
  const startedThreadsReadDone = !useIsDockedChrome();
  const pendingCreateAttempts = useStoreWithEqualityFn(
    useCreateFlowStore,
    (state) => state.pendingByDraftId,
    workspaceEqualityFns.deep,
  );

  // The store runs this on every write, including each streamed update, and the status reads
  // only these three maps and one capability per host. Reuse the last answer until one of them
  // is replaced.
  const selector = useMemo(() => {
    let lastInputs: readonly unknown[] | null = null;
    let lastBucket: SidebarStatusKeyState | null = null;
    return (state: { sessions: Record<string, ProjectStatusSession | undefined> }) => {
      if (!enabled) return null;
      const inputs: unknown[] = [];
      for (const [serverId, session] of Object.entries(state.sessions)) {
        if (!session) continue;
        inputs.push(
          serverId,
          session.workspaces,
          session.workspaceAgentActivity,
          session.agents,
          reportsFinishedTerminals(session),
        );
      }
      if (
        lastInputs &&
        lastInputs.length === inputs.length &&
        lastInputs.every((previous, index) => previous === inputs[index])
      ) {
        return lastBucket;
      }
      lastInputs = inputs;
      lastBucket = deriveProjectStatusBucket({
        workspaces,
        sessions: state.sessions,
        pendingCreateAttempts,
        startedThreadsReadDone,
      });
      return lastBucket;
    };
  }, [enabled, pendingCreateAttempts, startedThreadsReadDone, workspaces]);

  return useStoreWithEqualityFn(useSessionStore, selector, Object.is);
}

const EMPTY_ORDER: string[] = [];
const EMPTY_WORKSPACE_ORDER: Record<string, string[]> = {};
const EMPTY_PROJECTS: SidebarProjectEntry[] = [];
const EMPTY_WORKSPACES: SidebarWorkspacePlacement[] = [];
const EMPTY_PROJECT_NAMES = new Map<string, string>();

export interface SidebarWorkspacesListResult {
  workspaceSortSupported: boolean;
  workspacePlacements: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  projectNamesByViewKey: Map<string, string>;
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  /** True while at least one registered host is actively connecting or hydrating its directory. */
  hasPendingHostLoad?: boolean;
  /** True once at least one registered host has hydrated both its workspaces and agents. */
  hasAnyHydratedHost?: boolean;
  /** True once at least one registered host has restored a warm cached directory snapshot. */
  hasAnyCachedSnapshot?: boolean;
  refreshAll: () => void;
}

function booleanArraysEqual(left: readonly boolean[], right: readonly boolean[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function isHostDirectoryPending(input: {
  hydrated: boolean;
  connectionStatus: string;
  agentDirectoryStatus: string;
  /** Every known way to the Host was tried and none answered; it keeps retrying as `connecting`. */
  unreached: boolean;
}): boolean {
  if (input.hydrated) return false;
  if (input.unreached) return false;
  if (input.connectionStatus === "connecting") return true;
  if (input.agentDirectoryStatus === "initial_loading") return true;
  return input.connectionStatus === "online";
}

export function useSidebarWorkspacesList(options?: {
  hostFilters?: readonly string[];
  enabled?: boolean;
}): SidebarWorkspacesListResult {
  const runtime = getHostRuntimeStore();
  const allHosts = useHosts();
  const hostRegistryLoaded = useHostRegistryLoaded();
  const allServerIds = useMemo(() => allHosts.map((h) => h.serverId), [allHosts]);

  const storeHostFilters = useSidebarViewStore((state) => state.hostFilters);
  const hostFilters = options?.hostFilters ?? storeHostFilters;
  const isActive = options?.enabled !== false;

  const serverIds = useMemo(() => {
    if (hostFilters.length === 0) {
      return allServerIds;
    }
    const selected = new Set(hostFilters);
    const matched = allServerIds.filter((id) => selected.has(id));
    // Registry has settled but none of the pinned hosts still exist — fall back to every
    // host rather than leaving the sidebar empty.
    if (hostRegistryLoaded && matched.length === 0) {
      return allServerIds;
    }
    return matched;
  }, [allServerIds, hostFilters, hostRegistryLoaded]);
  useEffect(() => {
    if (!isActive) return;
    const releases = serverIds.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => releases.forEach((release) => release());
  }, [isActive, runtime, serverIds]);

  const persistedProjectOrder = useSidebarOrderStore((state) => state.projectOrder ?? EMPTY_ORDER);

  const directoryServerIds = useWorkspaceDirectoryServerIds(serverIds);

  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const sortSupport = useEffectiveHostFeatureMap(directoryServerIds, "workspaceSortTimes");
  // One disconnected or older Host must not disable time sorting on every Host.
  const workspaceSortSupported = [...sortSupport.values()].some(Boolean);
  const projectSort = workspaceSortSupported ? workspaceSort : "manual";
  const sort = groupMode === "project" ? projectSort : undefined;
  const { projects: hostProjects } = useWorkspaceStructure(directoryServerIds, sort);

  // Select placements, not the session maps: a status update replaces a host's workspace map,
  // and subscribing to it would re-render the whole sidebar for every row change.
  const placementCache = useRef<{
    projects: typeof hostProjects;
    sessions: SidebarHierarchySession[];
    placements: ManagedWorkspacePlacement[];
  } | null>(null);
  const managedWorkspaces = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      const sessions = selectSidebarHierarchySessions(state.sessions, directoryServerIds);
      const cached = placementCache.current;
      if (
        cached &&
        cached.projects === hostProjects &&
        sidebarHierarchySessionsEqual(cached.sessions, sessions)
      )
        return cached.placements;
      const placements = collectManagedWorkspacePlacements({ projects: hostProjects, sessions });
      placementCache.current = { projects: hostProjects, sessions, placements };
      return placements;
    },
    managedPlacementsEqual,
  );
  const sidebarModel = useMemo(
    () =>
      buildSidebarWorkspacePlacementModel({
        projects: hostProjects,
        managedWorkspaces,
      }),
    [hostProjects, managedWorkspaces],
  );

  const projects = sidebarModel.projects.length > 0 ? sidebarModel.projects : EMPTY_PROJECTS;
  const workspacePlacements =
    sidebarModel.workspaces.length > 0 ? sidebarModel.workspaces : EMPTY_WORKSPACES;
  const projectNamesByViewKey =
    sidebarModel.projectNamesByViewKey.size > 0
      ? sidebarModel.projectNamesByViewKey
      : EMPTY_PROJECT_NAMES;

  // Vorteo: new rows become the first row of their list, and the placement is synced so every
  // device shows the same order. Every sort mode records it, so switching to manual is stable.
  const persistedWorkspaceOrder = useSidebarOrderStore(
    (state) => state.workspaceOrderByProject ?? EMPTY_WORKSPACE_ORDER,
  );
  // Wait for a Host snapshot so placement never replays this device's stale order over newer
  // drags from another device. Without a sidebar authority, placement stays local.
  const placementReady = useSidebarSyncStatus(
    (state) =>
      state.status === "local" ||
      (state.hostSnapshotApplied && state.placementSupport !== "unknown"),
  );
  const placementSupported = useSidebarSyncStatus(
    (state) => state.placementSupport === "supported",
  );
  useEffect(() => {
    if (!placementReady || projects.length === 0) return;
    const placement = computeSidebarPlacement({
      projects,
      projectOrder: persistedProjectOrder,
      workspaceOrderByProject: persistedWorkspaceOrder,
    });
    if (!placement) return;
    try {
      commitSidebarPatch(
        sidebarPlacementPatch({
          placement,
          supported: placementSupported,
          projectOrder: persistedProjectOrder,
          workspaceOrderByProject: persistedWorkspaceOrder,
          childOrder: useSidebarFolderStore.getState().childOrder,
        }),
      );
    } catch (error) {
      // An order past the schema's limits must not take the sidebar down with it.
      console.error("[Sidebar] could not record new row placement", error);
    }
  }, [
    persistedProjectOrder,
    persistedWorkspaceOrder,
    placementReady,
    placementSupported,
    projects,
  ]);

  const refreshAll = useCallback(() => {
    if (!isActive) return;
    for (const serverId of serverIds) {
      void runtime.refreshDirectories(serverId).catch((error) => {
        console.error("[WorkspaceFetch][sidebar-refresh] failed", {
          serverId,
          error,
        });
      });
    }
  }, [isActive, runtime, serverIds]);

  const readHostRuntimeStates = useCallback(
    () =>
      serverIds
        .map((id) => {
          const snapshot = runtime.getSnapshot(id);
          const unreached =
            snapshot?.connectionStatus === "connecting" &&
            snapshot.activeConnectionId === null &&
            snapshot.hasEverFailedToConnect === true;
          return `${snapshot?.connectionStatus ?? ""}:${snapshot?.agentDirectoryStatus ?? ""}:${unreached ? "unreached" : ""}`;
        })
        .join(","),
    [runtime, serverIds],
  );
  const hostRuntimeStates = useSyncExternalStore(
    (notify) => runtime.subscribeAll(notify),
    readHostRuntimeStates,
    readHostRuntimeStates,
  );
  const hostHydrationFlags = useStoreWithEqualityFn(
    useSessionStore,
    (state) =>
      serverIds.map((id) => {
        const session = state.sessions[id];
        return Boolean(session?.hasHydratedWorkspaces && session?.hasHydratedAgents);
      }),
    booleanArraysEqual,
  );
  const hasAnyHydratedHost = hostHydrationFlags.some(Boolean);
  const hasAnyCachedSnapshot = useSessionStore((state) =>
    serverIds.some((id) => {
      const session = state.sessions[id];
      return Boolean(session?.hasWorkspaceDirectorySnapshot || session?.hasAgentDirectorySnapshot);
    }),
  );
  const { hasPendingHostLoad, unreachedServerIds } = useMemo(() => {
    const states = hostRuntimeStates.split(",").map((state) => state.split(":"));
    const pending = serverIds.some((_, index) => {
      const [connectionStatus = "", agentDirectoryStatus = "", unreached] = states[index] ?? [];
      return isHostDirectoryPending({
        hydrated: hostHydrationFlags[index] === true,
        connectionStatus,
        agentDirectoryStatus,
        unreached: unreached === "unreached",
      });
    });
    return {
      hasPendingHostLoad: isActive && pending,
      unreachedServerIds: serverIds.filter((_, index) => {
        const [connectionStatus, , unreached] = states[index] ?? [];
        return (
          unreached === "unreached" ||
          connectionStatus === "offline" ||
          connectionStatus === "error"
        );
      }),
    };
  }, [hostHydrationFlags, hostRuntimeStates, isActive, serverIds]);

  const loadingState = deriveSidebarLoadingState({
    isActive,
    serverIds,
    hydratedServerIds: directoryServerIds,
    unreachedServerIds,
    hasProjects: projects.length > 0,
  });

  return {
    workspaceSortSupported,
    workspacePlacements,
    projects,
    projectNamesByViewKey,
    ...loadingState,
    hasPendingHostLoad,
    hasAnyHydratedHost,
    hasAnyCachedSnapshot,
    refreshAll,
  };
}

function managedPlacementsEqual(
  previous: ManagedWorkspacePlacement[],
  next: ManagedWorkspacePlacement[],
): boolean {
  return (
    next.length === previous.length &&
    next.every((placement, index) => {
      const old = previous[index];
      return (
        old !== undefined &&
        placement.workspaceKey === old.workspaceKey &&
        placement.parentWorkspaceKey === old.parentWorkspaceKey &&
        placement.hasIndependentAgents === old.hasIndependentAgents &&
        placement.workspace.workspaceDirectory === old.workspace.workspaceDirectory
      );
    })
  );
}
