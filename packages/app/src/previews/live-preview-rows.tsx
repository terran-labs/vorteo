import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Play, PowerOff, RotateCw, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { previewRequestInFlight } from "@/preview-status/use-preview-description";
import { useSessionStore } from "@/stores/session-store";
import { hoverStyle } from "@/styles/hover";
import { LIST_ROW_HEIGHT, LIST_ROW_TOUCH_HEIGHT } from "@/styles/list-row-metrics";
import type { Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { useVortonTouch } from "@/vorton-touch";
import {
  isLivePreviewRowOpenable,
  livePreviewRowCaption,
  managedPreviewCleanupKey,
  normalizeOrigin,
  resolveLivePreviewRowState,
  type LivePreviewRowItem,
  type LivePreviewRowState,
  type LivePreviewWorkspaceScript,
} from "./live-preview-model";
import { useLivePreviewCleanupStore } from "./live-preview-cleanup-store";
import { thumbnailUrl } from "./model";
import { globalLivePreviewsQueryKey, previewsQueryKey, usePreviewsHttpBase } from "./use-previews";

export {
  collectGlobalLivePreviews,
  collectHostLivePreviews,
  collectWorkspaceLivePreviews,
  filterDismissedStoppedPreviews,
  filterLivePreviews,
  indexLatestLiveUrlsByLineage,
  isDismissedStoppedPreview,
  isLivePreviewRunning,
  isLivePreviewStopped,
  LIVE_PREVIEW_STALE_MS,
  liveUrlLineageKey,
  managedPreviewCleanupKey,
  normalizeLiveUrl,
  normalizeOrigin,
  previewStoppedSignature,
  resolveLivePreviewLastUsedAt,
  scriptPublicPreviewUrl,
  selectStaleRunningLivePreviews,
  selectStoppedLivePreviews,
  sortLivePreviews,
  type HostPreviewEntry,
  type LivePreviewFilterOption,
  type LivePreviewRowItem,
  type LivePreviewSortOption,
  type LivePreviewWorkspaceScript,
} from "./live-preview-model";

type WorkspaceScript = LivePreviewWorkspaceScript;

const ThemedArrowUpRight = withUnistyles(ArrowUpRight);
const ThemedPowerOff = withUnistyles(PowerOff);
const ThemedPlay = withUnistyles(Play);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedTrash = withUnistyles(Trash2);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const dangerIcon = (theme: Theme) => ({ color: theme.colors.statusDanger });
const DISABLED_STATE = { disabled: true };
const ENABLED_STATE = { disabled: false };

type RowVisualState = LivePreviewRowState;

/** A preview whose link is up: ready, or kept while its checks are slow. */
function isUpState(state: RowVisualState): boolean {
  return state === "ready" || state === "slow";
}

function isTransitionState(state: RowVisualState): boolean {
  return state === "starting" || state === "restarting" || state === "stopping";
}

function dotStyleForState(state: RowVisualState) {
  if (state === "ready") return styles.dotReady;
  if (state === "slow") return styles.dotSlow;
  if (isTransitionState(state)) return styles.dotBusy;
  if (state === "dead") return styles.dotDead;
  return styles.dotStopped;
}

async function retireRowBrokerReservation(
  client: NonNullable<ReturnType<typeof useSessionStore.getState>["sessions"][string]>["client"],
  item: LivePreviewRowItem,
): Promise<void> {
  if (!client || !item.workspaceId || !item.script) return;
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

async function removeRowArtifact(
  client: NonNullable<ReturnType<typeof useSessionStore.getState>["sessions"][string]>["client"],
  item: LivePreviewRowItem,
  options: { artifactsV2: boolean; globalDelete: boolean },
): Promise<boolean> {
  if (!item.artifactVersionId || !client) return false;
  if (!options.globalDelete && !item.artifactAgentId) return false;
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
  return true;
}

function useLivePreviewControl(
  item: LivePreviewRowItem,
  onDismissArtifact?: (versionId: string, lineage?: string) => void,
  brokerSupportsRetire?: boolean,
) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useSessionStore((state) => state.sessions[item.serverId]?.client ?? null);
  const previewRestartSupported = useSessionStore(
    (state) => state.sessions[item.serverId]?.serverInfo?.features?.previewRestart === true,
  );
  const previewStopSupported = useSessionStore((state) => {
    const features = state.sessions[item.serverId]?.serverInfo?.features;
    return features?.previewStop === true && features?.previewStopOutcome === true;
  });
  const previewRetireSupported = useSessionStore(
    (state) => state.sessions[item.serverId]?.serverInfo?.features?.previewRetire === true,
  );
  const previewsGlobalDeleteSupported = useSessionStore(
    (state) => state.sessions[item.serverId]?.serverInfo?.features?.previewsGlobalDelete === true,
  );
  const artifactsV2 = useSessionStore(
    (state) => state.sessions[item.serverId]?.serverInfo?.features?.artifactsV2 === true,
  );

  // Optimistic local pending action so a spinner appears the exact millisecond the user clicks.
  const [optimistic, setOptimistic] = useState<"start" | "restart" | "stop" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const brokerState = item.script?.preview?.state;
  const brokerRestartStatus = item.script?.preview?.restart?.status;

  // Set once the daemon reports this click's request in flight, so the local spinner can
  // end when that request does, whatever state the preview lands in.
  const requestSeen = useRef(false);

  useEffect(() => {
    if (!optimistic) {
      requestSeen.current = false;
      return;
    }
    if ((optimistic === "start" || optimistic === "restart") && brokerState === "ready") {
      setOptimistic(null);
      return;
    }
    if (optimistic === "stop" && brokerState === "stopped") {
      setOptimistic(null);
      return;
    }
    if (brokerRestartStatus === "starting" || brokerRestartStatus === "stopping") {
      requestSeen.current = true;
      return;
    }
    // Failed, unconfirmed, or finished without reaching the state above (a restart that
    // ends slow or not responding): the row goes back to what the daemon reports.
    if (
      requestSeen.current ||
      brokerRestartStatus === "failed" ||
      brokerRestartStatus === "unconfirmed"
    ) {
      setOptimistic(null);
    }
  }, [brokerRestartStatus, brokerState, optimistic]);

  const runPreviewAction = useCallback(
    async (mode: "start" | "restart" | "stop") => {
      if (!client || !item.workspaceId || !item.script) return;
      if (mode === "start" || mode === "restart") {
        const cleanupStore = useLivePreviewCleanupStore.getState();
        const cleanupKey = managedPreviewCleanupKey(item);
        cleanupStore.clearDismissedPreview(cleanupKey);
        cleanupStore.touchPreviewUsage([cleanupKey, normalizeOrigin(item.url)]);
      }
      setOptimistic(mode);
      try {
        if (previewRestartSupported && (mode !== "stop" || previewStopSupported)) {
          const result = await client.restartWorkspaceScriptPreview(
            item.workspaceId,
            item.script.scriptName,
            mode,
          );
          if (!result.accepted) {
            setOptimistic(null);
            toast.show(result.error ?? `Could not ${mode} preview.`, { variant: "error" });
          }
          return;
        }
        if (mode === "stop") {
          if (item.script.terminalId) await client.killTerminal(item.script.terminalId);
          return;
        }
        const started = await client.startWorkspaceScript(item.workspaceId, item.script.scriptName);
        if (started.error) {
          setOptimistic(null);
          toast.show(started.error, { variant: "error" });
        }
      } catch (error) {
        setOptimistic(null);
        toast.show(error instanceof Error ? error.message : `Could not ${mode} preview.`, {
          variant: "error",
        });
      }
    },
    [client, item, previewRestartSupported, previewStopSupported, toast],
  );

  const canControl = Boolean(client && item.workspaceId && item.script && !item.isOrphaned);
  const hasBrokerReservation = Boolean(item.script);
  const retireAvailable =
    brokerSupportsRetire === true || (brokerSupportsRetire === undefined && previewRetireSupported);
  const canRetire = Boolean(client && retireAvailable && item.workspaceId && item.script);
  const canDeleteStandaloneArtifact = Boolean(
    !hasBrokerReservation &&
    item.artifactVersionId &&
    (onDismissArtifact ||
      (client && (previewsGlobalDeleteSupported || Boolean(item.artifactAgentId)))),
  );
  // Broker-backed rows can only be deleted when the running broker positively supports retire;
  // older consumers preserve the row, metadata and actionable status while standalone URL deletion stays usable.
  const canDelete = hasBrokerReservation ? canRetire : canDeleteStandaloneArtifact;

  const deletePreview = useCallback(
    async (_isRunning: boolean) => {
      if (!canDelete || deleting) return;
      setDeleting(true);
      try {
        if (hasBrokerReservation) {
          if (!canRetire) return;
          await retireRowBrokerReservation(client, item);
          void queryClient.invalidateQueries({
            queryKey: globalLivePreviewsQueryKey(item.serverId),
          });
        }
        if (item.artifactVersionId) {
          if (onDismissArtifact) {
            onDismissArtifact(item.artifactVersionId, item.artifactLineage);
          } else if (
            await removeRowArtifact(client, item, {
              artifactsV2,
              globalDelete: previewsGlobalDeleteSupported,
            })
          ) {
            void queryClient.invalidateQueries({
              queryKey: globalLivePreviewsQueryKey(item.serverId),
            });
            if (item.artifactAgentId) {
              void queryClient.invalidateQueries({
                queryKey: previewsQueryKey(item.serverId, item.artifactAgentId),
              });
            }
          }
        }
      } catch (error) {
        toast.show(error instanceof Error ? error.message : "Could not delete preview.", {
          variant: "error",
        });
      } finally {
        setDeleting(false);
      }
    },
    [
      artifactsV2,
      canDelete,
      canRetire,
      client,
      deleting,
      hasBrokerReservation,
      item,
      onDismissArtifact,
      previewsGlobalDeleteSupported,
      queryClient,
      toast,
    ],
  );

  return { optimistic, deleting, canControl, canDelete, runPreviewAction, deletePreview };
}

function PowerActionButton({
  item,
  busy,
  visualState,
  sizeStyle,
  testIDPrefix,
  onPress,
}: {
  item: LivePreviewRowItem;
  busy: boolean;
  visualState: RowVisualState;
  sizeStyle: object;
  testIDPrefix: string;
  onPress: () => void;
}) {
  if (busy) {
    let busyLabel = "Starting preview…";
    if (visualState === "stopping") busyLabel = "Shutting down preview…";
    else if (visualState === "restarting") busyLabel = "Restarting preview…";
    return (
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <View
            style={[styles.spinnerBox, sizeStyle]}
            accessibilityLabel={busyLabel}
            testID={`${testIDPrefix}-spinner-${item.key}`}
          >
            <ActivityIndicator size="small" />
          </View>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label={busyLabel} />
        </TooltipContent>
      </Tooltip>
    );
  }
  if (isUpState(visualState)) {
    return (
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            onPress={onPress}
            style={[styles.neutralActionButton, sizeStyle]}
            accessibilityRole="button"
            accessibilityLabel={`Shut down ${item.title}`}
            testID={`${testIDPrefix}-stop-${item.key}`}
          >
            {isWeb ? (
              <PowerOff size={13} color="currentColor" />
            ) : (
              <ThemedPowerOff size={13} uniProps={mutedIcon} />
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText
            label="Shut down preview"
            description="Stop the preview server to free resources"
          />
        </TooltipContent>
      </Tooltip>
    );
  }
  const isDead = visualState === "dead";
  let actionIcon: ReactNode;
  if (isDead) {
    actionIcon = <ThemedRotateCw size={13} uniProps={dangerIcon} />;
  } else if (isWeb) {
    actionIcon = <Play size={13} color="currentColor" />;
  } else {
    actionIcon = <ThemedPlay size={13} uniProps={mutedIcon} />;
  }
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onPress}
          style={[isDead ? styles.restartActionButton : styles.neutralActionButton, sizeStyle]}
          accessibilityRole="button"
          accessibilityLabel={isDead ? `Restart ${item.title}` : `Start ${item.title}`}
          testID={`${testIDPrefix}-start-${item.key}`}
        >
          {actionIcon}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText
          label={isDead ? "Restart preview" : "Start preview"}
          description={
            isDead ? "Restart the stopped preview server" : "Turn this preview server back on"
          }
        />
      </TooltipContent>
    </Tooltip>
  );
}

function DeleteActionButton({
  item,
  canControl,
  deleting,
  sizeStyle,
  testIDPrefix,
  onDelete,
}: {
  item: LivePreviewRowItem;
  canControl: boolean;
  deleting: boolean;
  sizeStyle: object;
  testIDPrefix: string;
  onDelete: () => void;
}) {
  if (deleting) {
    return (
      <View style={[styles.spinnerBox, sizeStyle]} testID={`${testIDPrefix}-deleting-${item.key}`}>
        <ActivityIndicator size="small" />
      </View>
    );
  }
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={onDelete}
          style={[styles.deleteActionButton, sizeStyle]}
          accessibilityRole="button"
          accessibilityLabel={`Delete ${item.title}`}
          testID={`${testIDPrefix}-dismiss-${item.key}`}
        >
          {isWeb ? (
            <Trash2 size={13} color="currentColor" />
          ) : (
            <ThemedTrash size={13} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText
          label={canControl ? "Delete preview" : "Delete preview link"}
          description={
            canControl ? "Stop and remove this live preview" : "Remove this live preview link"
          }
        />
      </TooltipContent>
    </Tooltip>
  );
}

function OpenWorkspaceActionButton({
  item,
  sizeStyle,
  testIDPrefix,
  onPress,
}: {
  item: LivePreviewRowItem;
  sizeStyle: object;
  testIDPrefix: string;
  onPress: () => void;
}) {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const destination = item.workspaceTitle ?? item.projectLabel ?? item.title;
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={handlePress}
          style={[styles.neutralActionButton, sizeStyle]}
          accessibilityRole="button"
          accessibilityLabel={`Open thread for ${item.title}`}
          testID={`${testIDPrefix}-open-workspace-${item.key}`}
        >
          {isWeb ? (
            <ArrowUpRight size={13} color="currentColor" />
          ) : (
            <ThemedArrowUpRight size={13} uniProps={mutedIcon} />
          )}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label="Open thread" description={destination} />
      </TooltipContent>
    </Tooltip>
  );
}

function LivePreviewRowAction({
  item,
  canControl,
  canDelete,
  busy,
  deleting,
  visualState,
  testIDPrefix,
  onPrimaryAction,
  onOpenWorkspace,
  onDelete,
}: {
  item: LivePreviewRowItem;
  canControl: boolean;
  canDelete: boolean;
  busy: boolean;
  deleting: boolean;
  visualState: RowVisualState;
  testIDPrefix: string;
  onPrimaryAction: () => void;
  onOpenWorkspace?: () => void;
  onDelete: () => void;
}) {
  const touch = useVortonTouch();
  const sizeStyle = touch ? styles.touchIconButton : styles.iconButton;
  if (!canControl && !onOpenWorkspace && !canDelete) return null;
  return (
    <View style={styles.actions}>
      {canControl ? (
        <PowerActionButton
          item={item}
          busy={busy}
          visualState={visualState}
          sizeStyle={sizeStyle}
          testIDPrefix={testIDPrefix}
          onPress={onPrimaryAction}
        />
      ) : null}
      {onOpenWorkspace ? (
        <OpenWorkspaceActionButton
          item={item}
          sizeStyle={sizeStyle}
          testIDPrefix={testIDPrefix}
          onPress={onOpenWorkspace}
        />
      ) : null}
      {canDelete ? (
        <DeleteActionButton
          item={item}
          canControl={canControl}
          deleting={deleting}
          sizeStyle={sizeStyle}
          testIDPrefix={testIDPrefix}
          onDelete={onDelete}
        />
      ) : null}
    </View>
  );
}

function formatDisplayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

function formatCompactRoute(url: string): string {
  try {
    const parsed = new URL(url);
    const hasPath = parsed.pathname && parsed.pathname !== "/";
    if (parsed.port && hasPath) return `:${parsed.port}${parsed.pathname}`;
    if (parsed.port) return `:${parsed.port}`;
    if (hasPath) return parsed.pathname;
    return parsed.hostname.split(".")[0] ?? parsed.host;
  } catch {
    return url;
  }
}

function RowMetadataLine({
  projectLabel,
  compactRoute,
  description,
  caption,
  visualState,
}: {
  projectLabel: string | null;
  compactRoute: string;
  description: string | null;
  caption: string | null;
  visualState: RowVisualState;
}) {
  if (caption) {
    return (
      <Text style={styles.metaLine} numberOfLines={1}>
        {projectLabel ? (
          <>
            <Text style={styles.metaText}>{projectLabel}</Text>
            <Text style={styles.metaSep}>{" · "}</Text>
          </>
        ) : null}
        <Text style={captionStyleForState(visualState)}>{caption}</Text>
      </Text>
    );
  }
  return (
    <Text style={styles.metaLine} numberOfLines={1}>
      {projectLabel ? (
        <>
          <Text style={styles.metaText}>{projectLabel}</Text>
          <Text style={styles.metaSep}>{" · "}</Text>
        </>
      ) : null}
      <Text style={styles.routeChip}>{compactRoute}</Text>
      {description ? (
        <>
          <Text style={styles.metaSep}>{" · "}</Text>
          <Text style={styles.metaText}>{description}</Text>
        </>
      ) : null}
    </Text>
  );
}

function captionStyleForState(state: RowVisualState) {
  if (state === "dead") return styles.statusDead;
  if (state === "slow") return styles.statusSlow;
  return styles.statusMuted;
}

function nextActionMode(
  visualState: RowVisualState,
  script: WorkspaceScript | null,
): "start" | "restart" | "stop" {
  if (isUpState(visualState)) return "stop";
  if (visualState === "dead" && script?.lifecycle === "running") return "restart";
  return "start";
}

function isPreviewRowBusy(
  optimistic: "start" | "restart" | "stop" | null,
  visualState: RowVisualState,
  script: WorkspaceScript | null,
): boolean {
  if (optimistic !== null || isTransitionState(visualState)) return true;
  return Boolean(script?.preview && previewRequestInFlight(script.preview));
}

function DeleteLivePreviewModal({
  visible,
  item,
  displayUrl,
  canControl,
  isRunning,
  deleting,
  testIDPrefix,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  item: LivePreviewRowItem;
  displayUrl: string;
  canControl: boolean;
  isRunning: boolean;
  deleting: boolean;
  testIDPrefix: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const header = useMemo(
    () => ({ title: canControl ? "Delete live preview?" : "Remove live preview?" }),
    [canControl],
  );
  const bodyCopy = useMemo(() => {
    if (canControl && isRunning) {
      return "Stop this running preview server and remove it from Live previews?";
    }
    if (canControl) {
      return "Remove this live preview from Live previews?";
    }
    return "Remove this live preview link from Live previews?";
  }, [canControl, isRunning]);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button
            variant="ghost"
            size="md"
            disabled={deleting}
            onPress={onCancel}
            testID={`${testIDPrefix}-delete-cancel-${item.key}`}
          >
            Cancel
          </Button>
        </ActionFooterLeading>
        <Button
          variant="destructive"
          size="md"
          disabled={deleting}
          loading={deleting}
          onPress={onConfirm}
          testID={`${testIDPrefix}-delete-confirm-${item.key}`}
        >
          {canControl ? "Delete preview" : "Remove preview"}
        </Button>
      </ActionFooter>
    ),
    [canControl, deleting, item.key, onCancel, onConfirm, testIDPrefix],
  );
  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onCancel}
      header={header}
      footer={footer}
      desktopMaxWidth={440}
      testID={`${testIDPrefix}-delete-modal-${item.key}`}
    >
      <View style={styles.confirmContent}>
        <Text style={styles.confirmTitle}>{item.title}</Text>
        <Text style={styles.confirmUrl} numberOfLines={1}>
          {displayUrl}
        </Text>
        <Text style={styles.confirmBody}>{bodyCopy}</Text>
      </View>
    </AdaptiveModalSheet>
  );
}

function LivePreviewRowContent({
  item,
  thumbSource,
  disabled,
  visualState,
  projectLabel,
  compactRoute,
  caption,
  testIDPrefix,
}: {
  item: LivePreviewRowItem;
  thumbSource: { uri: string } | null;
  disabled: boolean;
  visualState: RowVisualState;
  projectLabel: string | null;
  compactRoute: string;
  caption: string | null;
  testIDPrefix: string;
}) {
  if (thumbSource) {
    return (
      <>
        <View style={styles.thumbBox} testID={`${testIDPrefix}-thumb-${item.key}`}>
          <Image
            source={thumbSource}
            style={[styles.thumbImage, disabled && styles.thumbDisabled]}
            resizeMode="cover"
            accessibilityIgnoresInvertColors
          />
          <View style={[styles.thumbDot, dotStyleForState(visualState)]} pointerEvents="none" />
        </View>
        <View style={styles.thumbTextCol}>
          <Text style={[styles.title, disabled && styles.strikethrough]} numberOfLines={1}>
            {item.title}
          </Text>
          <RowMetadataLine
            projectLabel={projectLabel}
            compactRoute={compactRoute}
            description={item.description ?? null}
            caption={caption}
            visualState={visualState}
          />
        </View>
      </>
    );
  }
  return (
    <>
      <View style={styles.titleLine}>
        <View style={[styles.dot, dotStyleForState(visualState)]} />
        <Text style={[styles.title, disabled && styles.strikethrough]} numberOfLines={1}>
          {item.title}
        </Text>
      </View>
      <View style={styles.metaIndent}>
        <RowMetadataLine
          projectLabel={projectLabel}
          compactRoute={compactRoute}
          description={item.description ?? null}
          caption={caption}
          visualState={visualState}
        />
      </View>
    </>
  );
}

export function LivePreviewRow({
  item,
  compactContext = false,
  brokerSupportsRetire,
  onOpenWorkspace,
  onDismissArtifact,
  testIDPrefix = "live-preview-row",
}: {
  item: LivePreviewRowItem;
  compactContext?: boolean;
  brokerSupportsRetire?: boolean;
  onOpenWorkspace?: (item: LivePreviewRowItem) => void;
  onDismissArtifact?: (versionId: string, lineage?: string) => void;
  testIDPrefix?: string;
}) {
  const { optimistic, deleting, canControl, canDelete, runPreviewAction, deletePreview } =
    useLivePreviewControl(item, onDismissArtifact, brokerSupportsRetire);
  const touch = useVortonTouch();
  const httpBase = usePreviewsHttpBase(item.serverId);
  const visualState = resolveLivePreviewRowState(item.script, optimistic);
  const busy = isPreviewRowBusy(optimistic, visualState, item.script);
  // Only a stopped preview has no link to open. A slow or failed check never blocks the click.
  const disabled = !isLivePreviewRowOpenable(visualState, item.script);

  const handleOpen = useCallback(
    (event: GestureResponderEvent) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (!disabled) {
        useLivePreviewCleanupStore
          .getState()
          .touchPreviewUsage([managedPreviewCleanupKey(item), normalizeOrigin(item.url)]);
        // A managed preview is a full page of its own, so it always gets a browser tab.
        void openExternalUrl(item.url);
      }
    },
    [disabled, item],
  );

  const handlePrimaryAction = useCallback(() => {
    if (!busy && !deleting) void runPreviewAction(nextActionMode(visualState, item.script));
  }, [busy, deleting, item.script, runPreviewAction, visualState]);

  const handleOpenWorkspace = useCallback(() => {
    onOpenWorkspace?.(item);
  }, [item, onOpenWorkspace]);

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const handleOpenDeleteConfirm = useCallback(() => {
    if (!deleting) setConfirmDeleteOpen(true);
  }, [deleting]);

  const handleCloseDeleteConfirm = useCallback(() => {
    if (!deleting) setConfirmDeleteOpen(false);
  }, [deleting]);

  const handleConfirmDelete = useCallback(async () => {
    if (deleting) return;
    await deletePreview(isUpState(visualState));
    setConfirmDeleteOpen(false);
  }, [deletePreview, deleting, visualState]);

  const displayUrl = useMemo(() => formatDisplayUrl(item.url), [item.url]);
  const compactRoute = useMemo(() => formatCompactRoute(item.url), [item.url]);
  const thumbSource = useMemo(
    () =>
      item.hasThumbnail && item.artifactVersionId && httpBase
        ? { uri: thumbnailUrl(httpBase, item.artifactVersionId) }
        : null,
    [httpBase, item.artifactVersionId, item.hasThumbnail],
  );
  const caption = livePreviewRowCaption(visualState, item.script);
  const projectLabel = compactContext ? (item.projectLabel ?? item.hostLabel ?? null) : null;
  const tooltipDescription = caption
    ? `${caption} · ${displayUrl}`
    : (item.description ?? undefined);

  return (
    <View
      style={[
        styles.row,
        touch ? styles.rowTouch : styles.rowDesktop,
        styles.rowSidebarHoverable,
        disabled && styles.rowDisabled,
      ]}
      testID={`${testIDPrefix}-${item.key}`}
    >
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            disabled={disabled}
            onPress={handleOpen}
            accessibilityRole="link"
            accessibilityState={disabled ? DISABLED_STATE : ENABLED_STATE}
            accessibilityLabel={`${item.title}: ${item.url}`}
            style={thumbSource ? styles.rowMainWithThumb : styles.rowMain}
          >
            <LivePreviewRowContent
              item={item}
              thumbSource={thumbSource}
              disabled={disabled}
              visualState={visualState}
              projectLabel={projectLabel}
              compactRoute={compactRoute}
              caption={caption}
              testIDPrefix={testIDPrefix}
            />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" offset={6}>
          <TooltipText label={displayUrl} description={tooltipDescription} />
        </TooltipContent>
      </Tooltip>
      <LivePreviewRowAction
        item={item}
        canControl={canControl}
        canDelete={canDelete}
        busy={busy}
        deleting={deleting}
        visualState={visualState}
        testIDPrefix={testIDPrefix}
        onPrimaryAction={handlePrimaryAction}
        onOpenWorkspace={onOpenWorkspace ? handleOpenWorkspace : undefined}
        onDelete={handleOpenDeleteConfirm}
      />
      {canDelete ? (
        <DeleteLivePreviewModal
          visible={confirmDeleteOpen}
          item={item}
          displayUrl={displayUrl}
          canControl={canControl}
          isRunning={visualState === "ready"}
          deleting={deleting}
          testIDPrefix={testIDPrefix}
          onCancel={handleCloseDeleteConfirm}
          onConfirm={handleConfirmDelete}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Tight borderless 2-line row matching the sidebar workspace rhythm directly above.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingVertical: 3,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowDesktop: {
    minHeight: LIST_ROW_HEIGHT,
  },
  rowTouch: {
    minHeight: LIST_ROW_TOUCH_HEIGHT,
  },
  rowSidebarHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  rowDisabled: {
    opacity: 0.72,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 0,
    borderRadius: theme.borderRadius.sm,
  },
  rowMainWithThumb: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    borderRadius: theme.borderRadius.sm,
  },
  thumbBox: {
    width: 44,
    height: 30,
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
    position: "relative",
    flexShrink: 0,
  },
  thumbImage: {
    width: "100%",
    height: "100%",
  },
  thumbDisabled: {
    opacity: 0.55,
  },
  thumbDot: {
    position: "absolute",
    top: 3,
    left: 3,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: "rgba(0, 0, 0, 0.72)",
  },
  thumbTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 0,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
  dotReady: { backgroundColor: theme.colors.statusSuccess },
  dotBusy: { backgroundColor: theme.colors.accent },
  dotSlow: { backgroundColor: theme.colors.statusWarning },
  dotDead: { backgroundColor: theme.colors.statusDanger },
  dotStopped: { backgroundColor: theme.colors.foregroundExtraMuted },
  title: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    fontWeight: theme.fontWeight.normal,
    flexShrink: 1,
  },
  strikethrough: {
    textDecorationLine: "line-through",
    color: theme.colors.foregroundExtraMuted,
  },
  metaIndent: {
    paddingLeft: 15,
  },
  metaLine: {
    fontSize: theme.fontSize.sm,
    lineHeight: 15,
  },
  metaText: {
    color: theme.colors.foregroundExtraMuted,
  },
  metaSep: {
    color: theme.colors.foregroundExtraMuted,
    opacity: 0.65,
  },
  routeChip: {
    color: theme.colors.foregroundExtraMuted,
  },
  statusDead: {
    color: theme.colors.statusDanger,
    fontWeight: theme.fontWeight.medium,
  },
  statusSlow: {
    color: theme.colors.statusWarning,
    fontWeight: theme.fontWeight.medium,
  },
  statusMuted: {
    color: theme.colors.foregroundExtraMuted,
  },
  actions: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  iconButton: {
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  touchIconButton: {
    width: 44,
    height: 44,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  neutralActionButton: hoverStyle(
    { backgroundColor: theme.colors.interactionHighlight, color: theme.colors.foreground },
    { color: theme.colors.foregroundExtraMuted },
  ),
  deleteActionButton: hoverStyle(
    { backgroundColor: theme.colors.interactionHighlight, color: theme.colors.statusDanger },
    { color: theme.colors.foregroundExtraMuted },
  ),
  restartActionButton: hoverStyle({ backgroundColor: theme.colors.interactionHighlight }),
  spinnerBox: {
    alignItems: "center",
    justifyContent: "center",
  },
  confirmContent: {
    gap: theme.spacing[1.5],
  },
  confirmTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  confirmUrl: {
    color: theme.colors.accent,
    fontSize: theme.fontSize.sm,
  },
  confirmBody: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    marginTop: theme.spacing[1],
  },
}));
