import type {
  OrphanedPreviewReservation,
  PreviewBrokerCapacity,
  PreviewVersion,
} from "@getpaseo/protocol/previews";
import { useQueryClient } from "@tanstack/react-query";
import { BrushCleaning, ListFilter, PowerOff, Trash2 } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useIsDockedChrome } from "@/appearance/shape";
import { GlobalCard } from "@/components/sidebar/global-card-shell";
import {
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { useHosts } from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { LIST_ROW_SPACING } from "@/styles/list-row-metrics";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useLivePreviewCleanupStore } from "./live-preview-cleanup-store";
import {
  collectGlobalLivePreviews,
  filterDismissedStoppedPreviews,
  filterLivePreviews,
  isLivePreviewRunning,
  managedPreviewCleanupKey,
  selectStaleRunningLivePreviews,
  selectStoppedLivePreviews,
  sortLivePreviews,
  type HostPreviewEntry,
  type LivePreviewFilterOption,
  type LivePreviewRowItem,
  type LivePreviewSortOption,
} from "./live-preview-model";
import { LivePreviewRow } from "./live-preview-rows";
import {
  globalLivePreviewsQueryKey,
  previewsQueryKey,
  useGlobalLivePreviews,
} from "./use-previews";

const HEADING_ICON = <TaskCardIcon kind="livePreviews" sidebar />;
const ThemedBrushCleaning = withUnistyles(BrushCleaning);
const ThemedListFilter = withUnistyles(ListFilter);
const ThemedTrash = withUnistyles(Trash2);
const ThemedPowerOff = withUnistyles(PowerOff);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });
const dangerIcon = (theme: Theme) => ({ color: theme.colors.statusDanger });
const STOP_BATCH_CONCURRENCY = 4;

const FILTER_LABELS: Record<LivePreviewFilterOption, string> = {
  all: "All previews",
  running: "Running only",
  stopped: "Stopped only",
};

const SORT_LABELS: Record<LivePreviewSortOption, string> = {
  newest: "Newest created",
  recent: "Recently used",
  alphabetical: "Alphabetical (A–Z)",
  status: "Status (running first)",
};

type SessionState = ReturnType<typeof useSessionStore.getState>;
type HostSession = NonNullable<SessionState["sessions"][string]>;
type HostPreviewSources = Array<
  string | HostSession["workspaces"] | HostSession["agents"] | boolean
>;

function selectPreviewHostSources(state: SessionState): HostPreviewSources {
  const sources: HostPreviewSources = [];
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session) continue;
    sources.push(
      serverId,
      session.workspaces,
      session.agents,
      session.serverInfo?.features?.artifactsV2 === true,
    );
  }
  return sources;
}

function computeWorkspaceLastActivity(agents: HostSession["agents"]): Map<string, number> {
  const latestByWorkspace = new Map<string, number>();
  for (const agent of agents.values()) {
    if (agent.archivedAt || !agent.workspaceId) continue;
    const activityMs = Math.max(
      agent.lastActivityAt?.getTime() ?? 0,
      agent.lastUserMessageAt?.getTime() ?? 0,
    );
    if (!Number.isFinite(activityMs) || activityMs <= 0) continue;
    const current = latestByWorkspace.get(agent.workspaceId);
    if (current === undefined || activityMs > current) {
      latestByWorkspace.set(agent.workspaceId, activityMs);
    }
  }
  return latestByWorkspace;
}

function summarizePreviewNames(items: readonly LivePreviewRowItem[]): string {
  const previewNames = items.slice(0, 4).map((item) => item.title);
  const remaining = items.length - previewNames.length;
  if (remaining <= 0) return previewNames.join(", ");
  return `${previewNames.join(", ")} and ${remaining} more`;
}

async function runInChunks<T>(
  items: readonly T[],
  chunkSize: number,
  worker: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = [];
  for (let index = 0; index < items.length; index += chunkSize) {
    const chunk = items.slice(index, index + chunkSize);
    const settled = await Promise.allSettled(chunk.map(worker));
    results.push(...settled);
  }
  return results;
}

function hostSupportsPreviewRetire(
  serverId: string,
  brokerSupportsRetireByHost: ReadonlyMap<string, boolean>,
): boolean {
  const explicit = brokerSupportsRetireByHost.get(serverId);
  if (explicit !== undefined) return explicit;
  return (
    useSessionStore.getState().sessions[serverId]?.serverInfo?.features?.previewRetire === true
  );
}

async function retireBrokerReservationForBatch(
  client: HostSession["client"] | undefined,
  item: LivePreviewRowItem,
  retireAvailable: boolean,
): Promise<void> {
  if (!item.script) return;
  if (!retireAvailable || !item.workspaceId) {
    throw new Error(
      `Cannot delete ${item.title}: preview broker does not support retiring reservations.`,
    );
  }
  if (!client) throw new Error(`Cannot delete ${item.title}: host is not connected.`);
  const result = await client.restartWorkspaceScriptPreview(
    item.workspaceId,
    item.script.scriptName,
    "retire",
  );
  if (!result.accepted || result.outcome !== "retired") {
    throw new Error(result.error ?? `Could not retire ${item.title}.`);
  }
  useLivePreviewCleanupStore.getState().clearDismissedPreview(managedPreviewCleanupKey(item));
}

async function retireOrDismissPreviewItem(
  item: LivePreviewRowItem,
  brokerSupportsRetire: boolean | undefined,
  out: {
    invalidatedServers: Set<string>;
    invalidatedAgents: Set<string>;
  },
): Promise<void> {
  const session = useSessionStore.getState().sessions[item.serverId];
  const client = session?.client;
  const features = session?.serverInfo?.features;
  const retireAvailable =
    brokerSupportsRetire === true ||
    (brokerSupportsRetire === undefined && features?.previewRetire === true);
  const previewsGlobalDeleteSupported = features?.previewsGlobalDelete === true;

  if (item.script) {
    await retireBrokerReservationForBatch(client, item, retireAvailable);
    out.invalidatedServers.add(item.serverId);
  }

  if (item.artifactVersionId && (previewsGlobalDeleteSupported || item.artifactAgentId)) {
    if (!client) throw new Error(`Cannot delete ${item.title}: host is not connected.`);
    await deleteArtifactMetadata(client, item, {
      artifactsV2: features?.artifactsV2 === true,
      globalDelete: previewsGlobalDeleteSupported,
    });
    out.invalidatedServers.add(item.serverId);
    if (item.artifactAgentId)
      out.invalidatedAgents.add(`${item.serverId}\n${item.artifactAgentId}`);
  }
}

async function deleteArtifactMetadata(
  client: NonNullable<HostSession["client"]>,
  item: LivePreviewRowItem,
  options: { artifactsV2: boolean; globalDelete: boolean },
): Promise<void> {
  if (!item.artifactVersionId) return;
  const action =
    options.artifactsV2 && item.artifactLineage
      ? ({
          kind: "removeLineage",
          lineage: item.artifactLineage,
          ...(options.globalDelete ? { versionId: item.artifactVersionId } : {}),
        } as const)
      : ({ kind: "remove", versionId: item.artifactVersionId } as const);
  if (options.globalDelete) {
    await client.previewsAction(action, item.artifactAgentId, { scope: "global" });
  } else if (item.artifactAgentId) {
    await client.previewsAction(action, item.artifactAgentId);
  }
}

async function stopPreviewItem(item: LivePreviewRowItem): Promise<void> {
  const session = useSessionStore.getState().sessions[item.serverId];
  const client = session?.client;
  if (!client || !item.workspaceId || !item.script) {
    throw new Error(`Cannot stop ${item.title}: host is not connected.`);
  }
  const features = session?.serverInfo?.features;
  const previewRestartSupported = features?.previewRestart === true;
  const previewStopSupported =
    features?.previewStop === true && features?.previewStopOutcome === true;
  if (previewRestartSupported && previewStopSupported) {
    const result = await client.restartWorkspaceScriptPreview(
      item.workspaceId,
      item.script.scriptName,
      "stop",
    );
    if (!result.accepted) {
      throw new Error(result.error ?? `Could not stop ${item.title}.`);
    }
    return;
  }
  if (item.script.terminalId) {
    await client.killTerminal(item.script.terminalId);
    return;
  }
  throw new Error(`Could not stop ${item.title}.`);
}

function SidebarFilterPreviewsButton({
  filter,
  sort,
  onFilterChange,
  onSortChange,
}: {
  filter: LivePreviewFilterOption;
  sort: LivePreviewSortOption;
  onFilterChange: (next: LivePreviewFilterOption) => void;
  onSortChange: (next: LivePreviewSortOption) => void;
}) {
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const [open, setOpen] = useState(false);

  const selectAll = useCallback(() => onFilterChange("all"), [onFilterChange]);
  const selectRunning = useCallback(() => onFilterChange("running"), [onFilterChange]);
  const selectStopped = useCallback(() => onFilterChange("stopped"), [onFilterChange]);

  const selectNewest = useCallback(() => onSortChange("newest"), [onSortChange]);
  const selectRecent = useCallback(() => onSortChange("recent"), [onSortChange]);
  const selectAlpha = useCallback(() => onSortChange("alphabetical"), [onSortChange]);
  const selectStatus = useCallback(() => onSortChange("status"), [onSortChange]);

  const nonDefault = filter !== "running" || sort !== "newest";
  const summary = `${FILTER_LABELS[filter]} · ${SORT_LABELS[sort]}`;

  const buttonStyle = useMemo(
    () => [
      fillRow
        ? sidebarTrailingActionStyles.kebabFullHeight
        : [styles.headerActionButton, actionSize, styles.headerActionButtonHoverable],
      nonDefault ? styles.headerActionButtonActive : null,
    ],
    [actionSize, fillRow, nonDefault],
  );
  const triggerIcon = useMemo(() => {
    if (nonDefault) return <ThemedListFilter size={14} uniProps={accentIcon} />;
    if (isWeb) return <ListFilter size={14} color="currentColor" />;
    return <ThemedListFilter size={14} uniProps={mutedIcon} />;
  }, [nonDefault]);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            style={buttonStyle}
            accessibilityRole="button"
            accessibilityLabel={`Filter and sort live previews (${summary})`}
            testID="global-live-previews-filter-trigger"
          >
            {triggerIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label="Filter & sort" description={summary} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        width={236}
        sheetTitle="Filter & sort live previews"
        testID="global-live-previews-filter-menu"
      >
        <DropdownMenuLabel>Filter</DropdownMenuLabel>
        <DropdownMenuItem
          selected={filter === "all"}
          showSelectedCheck
          onSelect={selectAll}
          testID="global-live-previews-filter-all"
        >
          All previews
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={filter === "running"}
          showSelectedCheck
          onSelect={selectRunning}
          testID="global-live-previews-filter-running"
        >
          Running only
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={filter === "stopped"}
          showSelectedCheck
          onSelect={selectStopped}
          testID="global-live-previews-filter-stopped"
        >
          Stopped only
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        <DropdownMenuItem
          selected={sort === "newest"}
          showSelectedCheck
          onSelect={selectNewest}
          testID="global-live-previews-sort-newest"
        >
          Newest created
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={sort === "recent"}
          showSelectedCheck
          onSelect={selectRecent}
          testID="global-live-previews-sort-recent"
        >
          Recently used
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={sort === "alphabetical"}
          showSelectedCheck
          onSelect={selectAlpha}
          testID="global-live-previews-sort-alphabetical"
        >
          Alphabetical (A–Z)
        </DropdownMenuItem>
        <DropdownMenuItem
          selected={sort === "status"}
          showSelectedCheck
          onSelect={selectStatus}
          testID="global-live-previews-sort-status"
        >
          Status (running first)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarCleanupPreviewsButton({
  items,
  lastUsedAt,
  busy,
  capacitySummary,
  brokerSupportsRetireByHost,
  onDeleteStopped,
  onStopStale,
}: {
  items: readonly LivePreviewRowItem[];
  lastUsedAt: Readonly<Record<string, number>>;
  busy: boolean;
  capacitySummary: string | null;
  brokerSupportsRetireByHost: ReadonlyMap<string, boolean>;
  onDeleteStopped: (targets: LivePreviewRowItem[]) => void;
  onStopStale: (targets: LivePreviewRowItem[]) => void;
}) {
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const [open, setOpen] = useState(false);
  const [menuOpenedAt, setMenuOpenedAt] = useState(() => Date.now());

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) setMenuOpenedAt(Date.now());
    setOpen(nextOpen);
  }, []);

  const allStoppedItems = useMemo(() => selectStoppedLivePreviews(items), [items]);
  const stoppedItems = useMemo(
    () =>
      allStoppedItems.filter(
        (item) =>
          !item.script || hostSupportsPreviewRetire(item.serverId, brokerSupportsRetireByHost),
      ),
    [allStoppedItems, brokerSupportsRetireByHost],
  );
  const unretirableStoppedCount = allStoppedItems.length - stoppedItems.length;
  const staleRunningItems = useMemo(
    () => selectStaleRunningLivePreviews(items, lastUsedAt, menuOpenedAt),
    [items, lastUsedAt, menuOpenedAt],
  );

  const handleDeleteStopped = useCallback(() => {
    onDeleteStopped(stoppedItems);
  }, [onDeleteStopped, stoppedItems]);

  const handleStopStale = useCallback(() => {
    onStopStale(staleRunningItems);
  }, [onStopStale, staleRunningItems]);

  const buttonStyle = useMemo(
    () =>
      fillRow
        ? sidebarTrailingActionStyles.kebabFullHeight
        : [styles.headerActionButton, actionSize, styles.headerActionButtonHoverable],
    [actionSize, fillRow],
  );
  const trashIcon = useMemo(
    () => <ThemedTrash size={14} uniProps={stoppedItems.length > 0 ? dangerIcon : mutedIcon} />,
    [stoppedItems.length],
  );
  const powerOffIcon = useMemo(() => <ThemedPowerOff size={14} uniProps={mutedIcon} />, []);

  const triggerIcon = useMemo(() => {
    if (busy) return <ThemedSpinner size={14} uniProps={mutedIcon} />;
    if (isWeb) return <BrushCleaning size={14} color="currentColor" />;
    return <ThemedBrushCleaning size={14} uniProps={mutedIcon} />;
  }, [busy]);

  const stoppedCount = stoppedItems.length;
  const staleCount = staleRunningItems.length;
  let deleteStoppedDescription = "No stopped previews";
  if (stoppedCount > 0) {
    deleteStoppedDescription = "Retire shut down and exited previews from this list";
  } else if (unretirableStoppedCount > 0) {
    deleteStoppedDescription = "Update this host's preview broker to retire stopped previews";
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <Tooltip enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            style={buttonStyle}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="Batch clean up live previews"
            testID="global-live-previews-cleanup-trigger"
          >
            {triggerIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText
            label="Clean up previews"
            description="Delete stopped or stop unused previews"
          />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        width={272}
        sheetTitle="Clean up live previews"
        testID="global-live-previews-cleanup-menu"
      >
        <DropdownMenuLabel>
          {capacitySummary ? `Batch cleanup · ${capacitySummary}` : "Batch cleanup"}
        </DropdownMenuLabel>
        <DropdownMenuItem
          leading={trashIcon}
          destructive={stoppedCount > 0}
          disabled={busy || stoppedCount === 0}
          description={deleteStoppedDescription}
          onSelect={handleDeleteStopped}
          testID="global-live-previews-cleanup-delete-stopped"
        >
          {stoppedCount > 0
            ? `Delete stopped previews (${stoppedCount})`
            : "Delete stopped previews"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          leading={powerOffIcon}
          disabled={busy || staleCount === 0}
          description={
            staleCount > 0
              ? "Shut down running previews not used in the past 24 hours"
              : "All running previews were used within the past day"
          }
          onSelect={handleStopStale}
          testID="global-live-previews-cleanup-stop-stale"
        >
          {staleCount > 0
            ? `Stop previews unused for 1+ day (${staleCount})`
            : "Stop previews unused for 1+ day"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useBatchPreviewCleanup(brokerSupportsRetireByHost: ReadonlyMap<string, boolean>) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [cleanupBusy, setCleanupBusy] = useState(false);

  const handleDeleteStopped = useCallback(
    async (targets: LivePreviewRowItem[]) => {
      if (targets.length === 0 || cleanupBusy) return;
      const count = targets.length;
      const noun = count === 1 ? "stopped preview" : "stopped previews";
      const confirmed = await confirmDialog({
        title: `Delete ${count} ${noun}?`,
        message: `Remove ${summarizePreviewNames(targets)} from Live previews.`,
        confirmLabel: count === 1 ? "Delete preview" : "Delete previews",
        destructive: true,
      });
      if (!confirmed) return;

      setCleanupBusy(true);
      try {
        const invalidatedServers = new Set<string>();
        const invalidatedAgents = new Set<string>();

        const results = await runInChunks(targets, STOP_BATCH_CONCURRENCY, (item) =>
          retireOrDismissPreviewItem(item, brokerSupportsRetireByHost.get(item.serverId), {
            invalidatedServers,
            invalidatedAgents,
          }),
        );

        for (const serverId of invalidatedServers) {
          void queryClient.invalidateQueries({
            queryKey: globalLivePreviewsQueryKey(serverId),
          });
        }
        for (const pair of invalidatedAgents) {
          const [serverId, agentId] = pair.split("\n");
          if (serverId && agentId) {
            void queryClient.invalidateQueries({
              queryKey: previewsQueryKey(serverId, agentId),
            });
          }
        }

        const failed = results.filter((result) => result.status === "rejected").length;
        const succeeded = results.length - failed;
        if (failed === 0) {
          toast.show(
            `Deleted ${succeeded} ${succeeded === 1 ? "stopped preview" : "stopped previews"}`,
          );
        } else if (succeeded > 0) {
          toast.show(`Deleted ${succeeded} stopped previews; ${failed} failed`, {
            variant: "error",
          });
        } else {
          toast.show("Could not delete stopped previews.", { variant: "error" });
        }
      } finally {
        setCleanupBusy(false);
      }
    },
    [brokerSupportsRetireByHost, cleanupBusy, queryClient, toast],
  );

  const handleStopStale = useCallback(
    async (targets: LivePreviewRowItem[]) => {
      if (targets.length === 0 || cleanupBusy) return;
      const count = targets.length;
      const noun = count === 1 ? "unused preview" : "unused previews";
      const confirmed = await confirmDialog({
        title: `Stop ${count} ${noun}?`,
        message: `Shut down ${summarizePreviewNames(targets)} (not used in the past 24 hours) to free system resources.`,
        confirmLabel: count === 1 ? "Stop preview" : "Stop previews",
        destructive: true,
      });
      if (!confirmed) return;

      setCleanupBusy(true);
      try {
        const results = await runInChunks(targets, STOP_BATCH_CONCURRENCY, stopPreviewItem);
        const failed = results.filter((result) => result.status === "rejected").length;
        const succeeded = results.length - failed;
        if (failed === 0) {
          toast.show(
            `Stopping ${succeeded} ${succeeded === 1 ? "unused preview" : "unused previews"}`,
          );
        } else if (succeeded > 0) {
          toast.show(`Stopping ${succeeded} unused previews; ${failed} failed`, {
            variant: "error",
          });
        } else {
          toast.show("Could not stop unused previews.", { variant: "error" });
        }
      } finally {
        setCleanupBusy(false);
      }
    },
    [cleanupBusy, toast],
  );

  const onDeleteStoppedTrigger = useCallback(
    (targets: LivePreviewRowItem[]) => {
      void handleDeleteStopped(targets);
    },
    [handleDeleteStopped],
  );

  const onStopStaleTrigger = useCallback(
    (targets: LivePreviewRowItem[]) => {
      void handleStopStale(targets);
    },
    [handleStopStale],
  );

  return { cleanupBusy, onDeleteStoppedTrigger, onStopStaleTrigger };
}

function useCollectedGlobalLivePreviews(dismissedStopped: Readonly<Record<string, string>>): {
  items: LivePreviewRowItem[];
  capacitySummary: string | null;
  brokerSupportsRetireByHost: ReadonlyMap<string, boolean>;
} {
  const sources = useSessionStore(useShallow(selectPreviewHostSources));
  const hosts = useHosts();

  const hostEntries = useMemo(() => {
    const list: HostPreviewEntry[] = [];
    for (let i = 0; i < sources.length; i += 4) {
      const agents = sources[i + 2] as HostSession["agents"];
      list.push({
        serverId: sources[i] as string,
        workspaces: sources[i + 1] as HostSession["workspaces"],
        artifactsV2: Boolean(sources[i + 3]),
        workspaceLastActivity: computeWorkspaceLastActivity(agents),
      });
    }
    return list;
  }, [sources]);

  const meta0 = useGlobalLivePreviews(
    hostEntries[0]?.serverId ?? "",
    Boolean(hostEntries[0]?.artifactsV2),
  ).data;
  const meta1 = useGlobalLivePreviews(
    hostEntries[1]?.serverId ?? "",
    Boolean(hostEntries[1]?.artifactsV2),
  ).data;
  const meta2 = useGlobalLivePreviews(
    hostEntries[2]?.serverId ?? "",
    Boolean(hostEntries[2]?.artifactsV2),
  ).data;
  const meta3 = useGlobalLivePreviews(
    hostEntries[3]?.serverId ?? "",
    Boolean(hostEntries[3]?.artifactsV2),
  ).data;

  return useMemo(() => {
    const labels = new Map(hosts.map((host) => [host.serverId, host.label]));
    const metaByHost = new Map<string, readonly PreviewVersion[]>();
    const orphansByHost = new Map<string, readonly OrphanedPreviewReservation[]>();
    const brokerSupportsRetireByHost = new Map<string, boolean>();
    const capacities: PreviewBrokerCapacity[] = [];
    const metaSlots = [meta0, meta1, meta2, meta3];
    metaSlots.forEach((slot, idx) => {
      const entry = hostEntries[idx];
      if (!entry || !slot) return;
      metaByHost.set(entry.serverId, slot.versions);
      if (typeof slot.brokerSupportsRetire === "boolean") {
        brokerSupportsRetireByHost.set(entry.serverId, slot.brokerSupportsRetire);
      }
      if (slot.orphanedReservations && slot.orphanedReservations.length > 0) {
        orphansByHost.set(entry.serverId, slot.orphanedReservations);
      }
      if (slot.brokerCapacity) {
        capacities.push(slot.brokerCapacity);
      }
    });
    const all = collectGlobalLivePreviews(hostEntries, labels, metaByHost, orphansByHost);
    const items = filterDismissedStoppedPreviews(all, dismissedStopped);
    let capacitySummary: string | null = null;
    if (capacities.length > 0) {
      const active = capacities.reduce((sum, cap) => sum + cap.active, 0);
      const activeLimit = capacities.reduce((sum, cap) => sum + cap.activeLimit, 0);
      const stopped = capacities.reduce((sum, cap) => sum + cap.stopped, 0);
      capacitySummary =
        stopped > 0
          ? `${active}/${activeLimit} active · ${stopped} stopped`
          : `${active}/${activeLimit} active`;
    }
    return { items, capacitySummary, brokerSupportsRetireByHost };
  }, [dismissedStopped, hostEntries, hosts, meta0, meta1, meta2, meta3]);
}

/** Compact live-previews count and state dot for the minimized sidebar rail icon. */
export function useGlobalLivePreviewsSummary(): {
  shown: boolean;
  runningCount: number;
  totalCount: number;
  state: "success" | null;
} {
  const dismissedStopped = useLivePreviewCleanupStore((state) => state.dismissedStopped);
  const { items } = useCollectedGlobalLivePreviews(dismissedStopped);
  const runningCount = items.filter(isLivePreviewRunning).length;
  return {
    shown: items.length > 0,
    runningCount,
    totalCount: items.length,
    state: runningCount > 0 ? "success" : null,
  };
}

function PreviewPublications({ item }: { item: LivePreviewRowItem }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const versions = item.publications;
  if (!versions || versions.length < 2) return null;
  return (
    <View style={styles.destinations}>
      <Button
        variant="ghost"
        size="sm"
        testID={`preview-history-${item.key}`}
        onPress={toggle}
        accessibilityState={accessibilityState}
      >
        {expanded ? "Hide" : "Show"} publication history ({versions.length})
      </Button>
      {expanded
        ? versions.map((version) => (
            <Text
              key={version.id}
              testID={`preview-publication-${version.id}`}
              style={styles.publication}
            >
              {version.title} · v{version.number}
              {version.agentTitle ? " · " + version.agentTitle : ""} ·{" "}
              {new Date(version.createdAt).toLocaleString()}
            </Text>
          ))
        : null}
    </View>
  );
}

function PreviewDestinations({ item }: { item: LivePreviewRowItem }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const links = item.destinations;
  if (!links?.length) return null;
  return (
    <View style={styles.destinations}>
      <Button
        variant="ghost"
        size="sm"
        testID={`preview-links-${item.key}`}
        onPress={toggle}
        accessibilityState={accessibilityState}
      >
        {expanded ? "Hide" : "Show"} {links.length} more {links.length === 1 ? "link" : "links"}
      </Button>
      {expanded
        ? links.map((link) => (
            <LivePreviewRow key={link.key} item={link} testIDPrefix="global-live-preview" />
          ))
        : null}
    </View>
  );
}

/**
 * Global accordion in the bottom-left sidebar sitting directly above Open questions.
 * Lists every managed Tailscale live preview across all workspaces and connected hosts so
 * the owner can inspect, open, shut down (to free system resources), restart, filter, sort,
 * or batch clean up stopped and stale previews from one place.
 */
export function GlobalLivePreviewsCard({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const lastUsedAt = useLivePreviewCleanupStore((state) => state.lastUsedAt);
  const dismissedStopped = useLivePreviewCleanupStore((state) => state.dismissedStopped);
  const sort = useLivePreviewCleanupStore((state) => state.sort);
  const setSort = useLivePreviewCleanupStore((state) => state.setSort);
  const [filter, setFilter] = useState<LivePreviewFilterOption>("running");
  const resetFilter = useCallback(() => setFilter("all"), []);
  const { items, capacitySummary, brokerSupportsRetireByHost } =
    useCollectedGlobalLivePreviews(dismissedStopped);
  const { cleanupBusy, onDeleteStoppedTrigger, onStopStaleTrigger } = useBatchPreviewCleanup(
    brokerSupportsRetireByHost,
  );

  const handleOpenWorkspace = useCallback(
    (item: LivePreviewRowItem) => {
      onBeforeNavigate?.();
      if (item.workspaceId) {
        navigateToWorkspace({ serverId: item.serverId, workspaceId: item.workspaceId });
      } else if (item.artifactAgentId) {
        navigateToAgent({ serverId: item.serverId, agentId: item.artifactAgentId });
      }
    },
    [onBeforeNavigate],
  );

  const visibleItems = useMemo(
    () => sortLivePreviews(filterLivePreviews(items, filter), sort, lastUsedAt),
    [filter, items, lastUsedAt, sort],
  );

  const headerActions = useMemo(
    () => (
      <View style={styles.headerActions}>
        <SidebarFilterPreviewsButton
          filter={filter}
          sort={sort}
          onFilterChange={setFilter}
          onSortChange={setSort}
        />
        <SidebarCleanupPreviewsButton
          items={items}
          lastUsedAt={lastUsedAt}
          busy={cleanupBusy}
          capacitySummary={capacitySummary}
          brokerSupportsRetireByHost={brokerSupportsRetireByHost}
          onDeleteStopped={onDeleteStoppedTrigger}
          onStopStale={onStopStaleTrigger}
        />
      </View>
    ),
    [
      brokerSupportsRetireByHost,
      capacitySummary,
      cleanupBusy,
      filter,
      items,
      lastUsedAt,
      onDeleteStoppedTrigger,
      onStopStaleTrigger,
      setSort,
      sort,
    ],
  );

  const docked = useIsDockedChrome();

  if (items.length === 0) return null;

  const runningCount = items.filter(isLivePreviewRunning).length;
  const emptyFilterLabel = filter === "running" ? "No running previews" : "No stopped previews";

  return (
    <GlobalCard
      kind="globalPreviews"
      title={docked ? "Live previews" : "Previews"}
      icon={HEADING_ICON}
      count={visibleItems.length}
      countTone={runningCount > 0 ? "attention" : undefined}
      countLabel={`${visibleItems.length} shown, ${runningCount} running across all threads`}
      hideCount={!docked}
      actions={headerActions}
      actionsOnlyWhenExpanded
      gridStackable
      gridState={null}
      testID="global-live-previews-card"
    >
      <View style={styles.list}>
        {visibleItems.length === 0 ? (
          <View style={styles.emptyFilterRow} testID="global-live-previews-empty-filter">
            <Text style={styles.emptyFilterText}>{emptyFilterLabel}</Text>
            <Button variant="ghost" size="sm" onPress={resetFilter}>
              Show all
            </Button>
          </View>
        ) : (
          visibleItems.map((item) => (
            <View key={item.key}>
              <LivePreviewRow
                item={item}
                compactContext
                brokerSupportsRetire={brokerSupportsRetireByHost.get(item.serverId)}
                onOpenWorkspace={
                  !item.isOrphaned && (item.workspaceId || item.artifactAgentId)
                    ? handleOpenWorkspace
                    : undefined
                }
                testIDPrefix="global-live-preview"
              />
              <PreviewDestinations item={item} />
              <PreviewPublications item={item} />
            </View>
          ))
        )}
      </View>
    </GlobalCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  publication: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  destinations: { paddingLeft: theme.spacing[4], gap: LIST_ROW_SPACING },
  list: {
    gap: LIST_ROW_SPACING,
    paddingHorizontal: theme.spacing[1.5],
    paddingBottom: theme.spacing[1],
  },
  headerActions: {
    flexDirection: "row",
    alignSelf: "stretch",
    alignItems: "center",
    gap: 0,
    flexShrink: 0,
  },
  headerActionButton: {
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  headerActionButtonActive: {
    backgroundColor: theme.colors.surface2,
  },
  headerActionButtonHoverable: hoverStyle(
    {
      backgroundColor: theme.colors.hoverFill,
      color: theme.colors.foreground,
    },
    { color: theme.colors.foregroundExtraMuted },
  ),
  emptyFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    gap: theme.spacing[2],
  },
  emptyFilterText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
