import { CardDisclosureLayoutContext } from "./use-card-disclosure";
import { useQueueReviewRequests } from "@/message-queue/queue-review";
import { CardGrid } from "./card-grid";
import { PortalHost } from "@gorhom/portal";
import { StreamColumns, useStreamColumns } from "./columns/layout";
import { useStreamColumnWidthStyle } from "./columns/column-width";
import {
  useJoinsWorkspaceCards,
  useWorkspaceCardHost,
  useInlineCardsHost,
  WorkspaceCardsPortal,
} from "@/screens/workspace/supporting-cards-context";
import { CARD_GAP, COLUMN_FADE_HEIGHT } from "./columns/geometry";
import { ActionFooter } from "@/components/ui/action-footer";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { TaskCard, TaskCardHeader, TaskCardTitle } from "./task-card";
import { CompactionMarker } from "@/compaction/marker";
import { ProfileSwitchMarker } from "@/profile-switch/marker";
import { QuotaNotice, useLegacyQuotaRecovery } from "@/profile-switch/quota-notice";
import { updateUsageLimitExpansion } from "@/usage-limit/model";
import { QueueDragScrollContext, useQueueDragScroll } from "@/message-queue/drag-scroll";
import { AgentTaskCards, AgentQueueCards } from "./task-cards";
import { usePhoneThreadCardRoute } from "@/phone-layout/hooks";
import { JumpToLatest } from "./jump-to-latest";

import { isQuotaExhaustionMessage } from "./quota-notice";
import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  View,
  Text,
  Pressable,
  Platform,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useMutation } from "@tanstack/react-query";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Check, ChevronDown, X } from "lucide-react-native";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import {
  AssistantMessage,
  SpeakMessage,
  UserMessage,
  Notification,
  ToolCall,
  TodoListCard,
  MessageOuterSpacingProvider,
  type InlinePathTarget,
} from "@/components/message";
import { PlanCard } from "@/components/plan-card";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import type {
  AgentCapabilityFlags,
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { RewindTimeline, RewindRow, useRewindTimeline } from "@/components/rewind/timeline";
import { RewindNotice, RewindProgress } from "@/components/rewind/status";
import { selectRewindAgent, useSessionStore } from "@/stores/session-store";
import {
  conversationLanding,
  threadPermissions,
  useConversationTarget,
  useConversationTargetStore,
} from "@/open-questions/conversation-target";
import { extractSafetyDetails, isBypassSafetyStop } from "@/open-questions/global-model";
import { useVortonTouch } from "@/vorton-touch";
import { InlineTimelineQuestion } from "@/open-questions/inline-question";
import { ImageRunsProvider, InlineArtifactTile } from "@/previews/inline-artifact";
import { publishedArtifactOfToolCall } from "@/previews/model";
import { useJumpToPosition, type JumpOutcome } from "./use-jump-to-position";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { resolveContentMaxWidth, useSettings } from "@/hooks/use-settings";
import type { ToastApi } from "@/components/toast-host";
import { useApprovalJump } from "./use-approval-jump";
import { returnToTimelineTail } from "./timeline-tail-navigation";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { QuestionFormCard } from "@/components/question-form-card";
import {
  ToolCallExpansionContext,
  useAgentToolCallExpansion,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { useToolCallHelper } from "@/subagents/tool-call-helper";
import { createStreamPresentation } from "./presentation";
import { OverviewToolCallGroupView } from "@/tool-calls/detail-level/overview/view";
import { IndentRail } from "@/components/indent-rail";
import { TurnSummaryLine } from "./turn-collapse/summary-line";
import type { MachineGroup } from "./machine-turns/model";
import { MachineTurnLine } from "./machine-turns/row";
import { type AgentStreamRenderModel, buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { type StreamSegmentRenderers, type StreamViewportHandle } from "./strategy";
import { ChatOutlineRail } from "@/agent-stream/chat-outline/rail";
import { useChatOutline } from "@/agent-stream/chat-outline/use-chat-outline";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import {
  CompletedTurnFooterRow,
  TurnFooter,
  TURN_FOOTER_BOTTOM_SPACING,
  type AssistantTurnForkHandler,
  type InFlightTurnForkHandler,
  type TurnContentStrategy,
} from "./turn-footer";
import { resolveLatestTurnActivity } from "./running-command-summary";
import { resolveBottomOverlayTailInset, shouldReserveColumnFade } from "./bottom-overlay-inset";
import { layoutStream, type StreamLayoutItem } from "./layout";
import {
  type BottomAnchorLocalRequest,
  type BottomAnchorRouteRequest,
} from "./bottom-anchor-controller";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { AssistantSelectionCopySurface } from "@/assistant-selection-copy/surface";
import { AssistantFileLinkResolverProvider, createInlinePathOpener } from "@/assistant-file-links";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import {
  createWorkspaceFileTabTarget,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useForkAgent } from "@/hooks/use-fork-agent";
import { isNative, isWeb } from "@/constants/platform";
import { CARD_NO_SHADOW } from "@/styles/depth";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useStreamHistoryWindow } from "./use-stream-history-window";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "@/plugins/timeline";

const UPDATE_QUESTIONS_NAME_PATTERN = /(?:^|[_.:/])update_questions$/i;

function extractAskedQuestionId(toolName: string, rawInput: unknown): string | null {
  if (!UPDATE_QUESTIONS_NAME_PATTERN.test(toolName.trim())) return null;
  let parsed: unknown = rawInput;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const mutation = (parsed as Record<string, unknown>).mutation;
  if (!mutation || typeof mutation !== "object" || Array.isArray(mutation)) return null;
  const record = mutation as Record<string, unknown>;
  if (record.operation !== "ask" || typeof record.id !== "string" || !record.id.trim()) return null;
  return record.id;
}

function SafetyStopStickyBar({ onPress }: { onPress: () => void }) {
  const isTouch = useVortonTouch();
  const jumpButtonStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      stylesheet.safetyStickyJumpButton,
      isTouch ? stylesheet.safetyStickyJumpButtonTouch : stylesheet.safetyStickyJumpButtonDesktop,
      pressed && stylesheet.safetyStickyJumpButtonPressed,
    ],
    [isTouch],
  );
  return (
    <View style={stylesheet.safetyStickyBarOuter}>
      <View style={stylesheet.safetyStickyBarShell} testID="permission-safety-sticky-bar">
        <View style={stylesheet.safetyStickyBarInner}>
          <View style={stylesheet.safetyStickyBarLabelRow}>
            <View style={stylesheet.safetyStickyBarDot} />
            <Text style={stylesheet.safetyStickyBarText} numberOfLines={1}>
              Stopped by safety check
            </Text>
          </View>
          <Pressable
            onPress={onPress}
            style={jumpButtonStyle}
            accessibilityRole="button"
            accessibilityLabel="Jump to approval"
            testID="permission-safety-sticky-jump"
          >
            <Text style={stylesheet.safetyStickyJumpText}>Jump to approval</Text>
            <ChevronDown size={16} color={stylesheet.safetyStickyJumpIcon.color} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function StreamJumpButton({
  serverId,
  agentId,
  onPress,
  label,
  hasPendingSafetyStop = false,
}: {
  serverId?: string;
  agentId: string;
  onPress: () => void;
  label: string;
  hasPendingSafetyStop?: boolean;
}) {
  if (hasPendingSafetyStop) return <SafetyStopStickyBar onPress={onPress} />;
  if (serverId) return <JumpToLatest serverId={serverId} agentId={agentId} onPress={onPress} />;
  return (
    <Pressable
      style={stylesheet.scrollToBottomButton}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID="scroll-to-bottom-button"
    >
      <ChevronDown size={24} color={stylesheet.scrollToBottomIcon.color} />
    </Pressable>
  );
}

interface WorkspaceStreamColumnsInput {
  agentId: string;
  showTaskCards?: boolean;
  joinsWorkspaceCards?: boolean;
  trailingCards?: ReactNode;
  contentMaxWidth: number;
}

function selectThreadCardsHost(
  usesPhoneSheet: boolean,
  phoneHost: string | null,
  inlineHost: string | null,
  sidebarHost: string | null,
) {
  if (usesPhoneSheet) return phoneHost;
  return inlineHost ?? sidebarHost;
}

function useWorkspaceStreamColumns({
  agentId,
  showTaskCards,
  joinsWorkspaceCards,
  trailingCards,
  contentMaxWidth,
}: WorkspaceStreamColumnsInput) {
  const workspaceCardHost = useWorkspaceCardHost(agentId);
  const joinsCards = useJoinsWorkspaceCards(joinsWorkspaceCards);
  const columns = useStreamColumns(
    {
      showTaskCards: !workspaceCardHost && showTaskCards,
      trailingCards: workspaceCardHost ? null : trailingCards,
      externalCards: !!workspaceCardHost || joinsCards,
    },
    contentMaxWidth,
  );
  return { workspaceCardHost, columns, splitColumns: columns.split || !!workspaceCardHost };
}

function shouldRenderTaskCards(show: boolean | undefined, serverId: string | undefined): boolean {
  return !!show && !!serverId;
}

function renderLiveAuxiliaryNode(input: {
  pendingPermissions: ReactNode;
  turnFooter: ReactNode;
  bottomOverlayInset: number;
  taskCards: ReactNode;
  queueCards: ReactNode;
}): ReactNode {
  if (
    !input.pendingPermissions &&
    !input.turnFooter &&
    !input.taskCards &&
    !input.queueCards &&
    input.bottomOverlayInset === 0
  ) {
    return null;
  }
  return (
    <>
      {input.turnFooter}
      <BottomCardStack testID={input.taskCards ? "agent-history-task-cards" : undefined}>
        <CardGrid>{input.taskCards}</CardGrid>
        {input.queueCards}
        {/* A jump to the live end must reach the approval actions even with a full queue. */}
        {input.pendingPermissions}
      </BottomCardStack>
      {input.bottomOverlayInset > 0 ? (
        <BottomOverlayInset height={input.bottomOverlayInset} />
      ) : null}
    </>
  );
}

/** Cards below the transcript share the message column's edges, including a resized width. */
function BottomCardStack({ testID, children }: { testID?: string; children: ReactNode }) {
  const columnWidthStyle = useStreamColumnWidthStyle();
  const style = useMemo(
    () => [stylesheet.contentWrapper, stylesheet.bottomCardStack, columnWidthStyle],
    [columnWidthStyle],
  );
  return (
    <View style={style} testID={testID}>
      {children}
    </View>
  );
}

function BottomOverlayInset({ height }: { height: number }) {
  const style = useMemo(() => ({ height }), [height]);
  return <View style={style} />;
}

function renderPendingPermissionsNode(input: {
  pendingPermissions: PendingPermission[];
  client: DaemonClient | null;
  serverId: string;
}): ReactNode {
  if (input.pendingPermissions.length === 0) {
    return null;
  }
  return (
    <>
      {input.pendingPermissions.map((permission) => (
        <PermissionRequestCard
          key={permission.key}
          permission={permission}
          client={input.client}
          serverId={input.serverId}
        />
      ))}
    </>
  );
}

/**
 * Where a row sits in an opened turn: its summary line's row, a row inside the turn, or the
 * turn's last row. The rail runs through the gaps between them so the turn reads as one block.
 */
type TurnIndent = "none" | "openedHost" | "nested" | "lastNested";

function StreamMessageProviders({
  timeline,
  children,
}: {
  timeline: ReturnType<typeof useRewindTimeline>;
  children: ReactNode;
}) {
  return (
    <RewindTimeline.Provider value={timeline}>
      <MessageOuterSpacingProvider disableOuterSpacing>{children}</MessageOuterSpacingProvider>
    </RewindTimeline.Provider>
  );
}

function renderStreamItemWithTurnFooter(input: {
  content: ReactNode;
  layoutItem: StreamLayoutItem;
  turnIndent: TurnIndent;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  showReplyModel: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}): ReactNode {
  if (!input.content) {
    return null;
  }

  const footerHost = input.layoutItem.completedFooter;
  const footer = footerHost ? (
    <CompletedTurnFooterRow
      strategy={input.strategy}
      items={footerHost.items}
      timing={footerHost.timing}
      startIndex={footerHost.startIndex}
      supportsTimelineCursor={input.supportsTimelineCursor}
      showReplyModel={input.showReplyModel}
      onForkAssistantTurn={input.onForkAssistantTurn}
    />
  ) : null;
  const content = (
    <StreamItemWrapper gapBelow={input.layoutItem.gapBelow} turnIndent={input.turnIndent}>
      {input.content}
    </StreamItemWrapper>
  );

  if (input.layoutItem.frameOrder === "footer-then-content") {
    return (
      <>
        {footer}
        {content}
      </>
    );
  }

  return (
    <>
      {content}
      {footer}
    </>
  );
}

function renderListEmptyComponent(input: {
  renderModel: AgentStreamRenderModel;
  emptyStateStyle: StyleProp<ViewStyle>;
  emptyText: string;
}): ReactNode {
  if (
    input.renderModel.boundary.hasVirtualizedHistory ||
    input.renderModel.boundary.hasMountedHistory ||
    input.renderModel.boundary.hasLiveHead ||
    input.renderModel.auxiliary.pendingPermissions ||
    input.renderModel.auxiliary.turnFooter
  ) {
    return null;
  }

  return (
    <View style={input.emptyStateStyle}>
      <Text style={stylesheet.emptyStateText}>{input.emptyText}</Text>
    </View>
  );
}

// Live and retained rows use the same boundary so completion preserves the message
// subtree, including measured diagrams and selections. FlatList recreates history
// cells with fresh refs and shifted indexes on data changes. This boundary is
// what stops that churn: a row renders again only when its stream item identity, its layout item
// identity, or the renderer itself changes. Item identity is the revision signal the strategy
// already uses (`useRevisedHistoryRows` clones items whose content or display state changed).
const StreamRow = memo(function StreamRow({
  layoutItem,
  renderStreamItem,
}: {
  item: StreamItem;
  layoutItem: StreamLayoutItem;
  renderStreamItem: (layoutItem: StreamLayoutItem) => ReactNode;
}) {
  return <>{renderStreamItem(layoutItem)}</>;
});

function renderStreamRow(input: {
  item: StreamItem;
  layoutItemById: Map<string, StreamLayoutItem>;
  renderStreamItem: (layoutItem: StreamLayoutItem) => ReactNode;
}): ReactNode {
  const layoutItem = input.layoutItemById.get(input.item.id);
  if (!layoutItem) {
    return null;
  }
  return (
    <StreamRow
      item={input.item}
      layoutItem={layoutItem}
      renderStreamItem={input.renderStreamItem}
    />
  );
}

export interface AgentStreamViewHandle {
  scrollToBottom(reason?: BottomAnchorLocalRequest["reason"]): void;
  prepareForViewportChange(): void;
}

export interface AgentStreamViewProps {
  showTaskCards?: boolean;
  /** The first message of a draft whose thread will take over the workspace's cards. */
  joinsWorkspaceCards?: boolean;
  trailingCards?: ReactNode;
  composer?: ReactNode;
  agentId: string;
  serverId?: string;
  context: AgentScreenAgent;
  streamItems: StreamItem[];
  streamHead?: StreamItem[];
  pendingPermissions: Map<string, PendingPermission>;
  pendingMessageSubmissions?: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  routeBottomAnchorRequest?: BottomAnchorRouteRequest | null;
  isAuthoritativeHistoryReady?: boolean;
  /** Tail space required by a transparent overlay rendered at the bottom edge. */
  bottomOverlayTailClearance?: number;
  /** Bottom offset required for controls floating above that overlay. */
  bottomOverlayControlClearance?: number;
  toast?: ToastApi | null;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  readOnly?: boolean;
  historyPagination?: {
    hasOlder: boolean;
    isLoadingOlder: boolean;
    progressKey: string | null;
    onLoadOlder: () => boolean | Promise<boolean>;
  };
}

const AGENT_CAPABILITY_FLAG_KEYS: (keyof AgentCapabilityFlags)[] = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
];

/** Enough for any reading session; bounds a set that otherwise only grows. */
const MAX_EXPANDED_MACHINE_ROWS = 200;
const EMPTY_STREAM_HEAD: StreamItem[] = [];

function useRetainedValue<T>(value: T, active: boolean): T {
  const retainedRef = useRef(value);
  if (active) {
    retainedRef.current = value;
  }
  return active ? value : retainedRef.current;
}
const EMPTY_PENDING_MESSAGE_SUBMISSIONS: readonly PendingMessageSubmission[] = [];
const GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT = 200;

function resolveBottomOverlayControlOffset(clearance: number | undefined): number {
  return Math.max(16, clearance ?? 0);
}

const AgentStreamViewComponent = forwardRef<AgentStreamViewHandle, AgentStreamViewProps>(
  function AgentStreamView(
    {
      showTaskCards,
      joinsWorkspaceCards,
      trailingCards,
      composer,
      agentId,
      serverId,
      context,
      streamItems,
      streamHead: providedStreamHead,
      pendingPermissions,
      pendingMessageSubmissions = EMPTY_PENDING_MESSAGE_SUBMISSIONS,
      turnPresentation,
      routeBottomAnchorRequest = null,
      isAuthoritativeHistoryReady = true,
      bottomOverlayTailClearance = 0,
      bottomOverlayControlClearance,
      toast,
      onOpenWorkspaceFile,
      readOnly = false,
      historyPagination,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const autoExpandReasoning = useSettings((settings) => settings.autoExpandReasoning);
    const chatDisplay = useSettings((settings) => settings.chatDisplay);
    const chatOutlineEnabled = useSettings((settings) => settings.chatOutlineEnabled);
    const contentMaxWidth = useSettings(resolveContentMaxWidth);
    const { workspaceCardHost, columns, splitColumns } = useWorkspaceStreamColumns({
      agentId,
      showTaskCards,
      joinsWorkspaceCards,
      trailingCards,
      contentMaxWidth,
    });
    const viewportRef = useRef<StreamViewportHandle | null>(null);
    const pendingClientMessageIds = useMemo(
      () => new Set(pendingMessageSubmissions.map((submission) => submission.clientMessageId)),
      [pendingMessageSubmissions],
    );
    const isMobile = useIsCompactFormFactor();
    const streamRenderStrategy = useMemo(
      () =>
        resolveStreamRenderStrategy({
          platform: Platform.OS,
          isMobileBreakpoint: isMobile,
        }),
      [isMobile],
    );
    const [isNearBottom, setIsNearBottom] = useState(true);
    const [expandedInlineToolCallIds, setExpandedInlineToolCallIds] = useState<Set<string>>(
      new Set(),
    );
    const toolCallExpansion = useAgentToolCallExpansion(agentId);
    const expandedToolCallGroups = useExpandedToolCallGroups(toolCallExpansion);
    const [expandedTurnHostIds, setExpandedTurnHostIds] = useState<ReadonlySet<string>>(new Set());
    const [expandedMachineRowIds, setExpandedMachineRowIds] = useState<ReadonlySet<string>>(
      new Set(),
    );
    const [expandedUsageLimitHostIds, setExpandedUsageLimitHostIds] = useState<ReadonlySet<string>>(
      new Set(),
    );

    // Get serverId (fallback to agent's serverId if not provided)
    const resolvedServerId = serverId ?? context.serverId ?? "";
    const transformTimelineItem = useInstalledTimelineTransform(resolvedServerId);
    const recoverLegacyQuota = useLegacyQuotaRecovery(resolvedServerId, agentId);

    const client = useSessionStore((state) => state.sessions[resolvedServerId]?.client ?? null);
    const sessionStreamHead = useSessionStore((state) =>
      state.sessions[resolvedServerId]?.agentStreamHead?.get(agentId),
    );
    const streamHead = providedStreamHead ?? sessionStreamHead;
    const forkAgent = useForkAgent({
      serverId: resolvedServerId,
      toast,
      readOnly,
    });
    const supportsAgentForkContextCursor = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentForkContextCursor === true,
    );
    // COMPAT(agentReplyModel): added in Vorteo 2026-12, remove gate after 2027-06-05 once the
    // daemon floor includes it.
    const showReplyModel = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.serverInfo?.features?.agentReplyModel === true,
    );
    const supportsChatOutline = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentTimelinePromptIndex === true,
    );
    // COMPAT(agentTimelinePromptIndexAfterSeq): added in v0.11.0, remove gate after 2027-04-29.
    const supportsIncrementalOutline = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentTimelinePromptIndexAfterSeq ===
        true,
    );
    const timelineEpoch = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.epoch ?? null,
    );
    const isTimelineDetached = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineHasNewer.get(agentId) === true,
    );

    const workspaceRoot = context.cwd?.trim() || "";
    const { revealDirectory } = useFileExplorerActions({
      serverId: resolvedServerId,
      workspaceId: context.workspaceId,
      workspaceRoot,
    });
    const agentHistoryPagination = useLoadOlderAgentHistory({
      serverId: resolvedServerId,
      agentId,
      toast,
    });
    const {
      isLoadingOlder: remoteIsLoadingOlder,
      hasOlder: remoteHasOlder,
      progressKey: remoteProgressKey,
      loadOlder: loadRemoteOlder,
    } = historyPagination
      ? {
          isLoadingOlder: historyPagination.isLoadingOlder,
          hasOlder: historyPagination.hasOlder,
          progressKey: historyPagination.progressKey,
          loadOlder: historyPagination.onLoadOlder,
        }
      : agentHistoryPagination;
    // Keep entry/exit animations off on Android due to RN dispatchDraw crashes
    // tracked in react-native-reanimated#8422.
    const shouldDisableEntryExitAnimations = Platform.OS === "android";
    const scrollIndicatorFadeIn = shouldDisableEntryExitAnimations
      ? undefined
      : FadeIn.duration(200);
    const scrollIndicatorFadeOut = shouldDisableEntryExitAnimations
      ? undefined
      : FadeOut.duration(200);

    useEffect(() => {
      setIsNearBottom(true);
      setExpandedInlineToolCallIds(new Set());
      setExpandedTurnHostIds(new Set());
      setExpandedUsageLimitHostIds(new Set());
    }, [agentId]);

    const isActive = useRetainedPanelActive();
    const openInlineFile = useStableEvent(
      (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
        if (onOpenWorkspaceFile) {
          onOpenWorkspaceFile({ location, disposition });
        } else if (context.workspaceId) {
          navigateToWorkspace({
            serverId: resolvedServerId,
            workspaceId: context.workspaceId,
            target: createWorkspaceFileTabTarget(location),
          });
        }
      },
    );
    const openInlineDirectory = useStableEvent((directoryPath: string) => {
      void revealDirectory(directoryPath);
      openExplorerSidebarView({
        isCompact: isMobile,
        workspaceKey: buildWorkspaceTabPersistenceKey({
          serverId: resolvedServerId,
          workspaceId: context.workspaceId ?? "",
        }),
        view: "files",
      });
    });
    const openInlineOutsideDirectory = useOpenOutsideWorkspaceFolder(resolvedServerId);
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory: openInlineOutsideDirectory,
        }),
      [workspaceRoot, client, openInlineFile, openInlineDirectory, openInlineOutsideDirectory],
    );
    useEffect(() => {
      if (!isActive) inlinePathOpener.cancel();
      return () => inlinePathOpener.cancel();
    }, [inlinePathOpener, isActive, agentId]);
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      handleInlinePathPress({ raw: filePath, path: filePath }, "preferred");
    });

    const handleForkAssistantTurn: AssistantTurnForkHandler = useStableEvent(
      async ({ target, boundary }) => {
        await forkAgent({
          agentId,
          agent: context,
          workspaceId: context.workspaceId,
          target,
          boundary,
        });
      },
    );

    // The in-flight turn forks with no boundary at all: `selectForkContextRows`
    // projects the whole timeline when neither boundary field is given, so the
    // fork carries everything up to now, including the response still streaming
    // in front of the user.
    const handleForkInFlightTurn: InFlightTurnForkHandler = useStableEvent(async (target) => {
      await forkAgent({
        agentId,
        agent: context,
        workspaceId: context.workspaceId,
        target,
      });
    });

    // Freeze stream presentation while this tab slot is hidden to prevent offscreen
    // cell-window and turn-lifecycle renders from background agents.
    // When isActive flips back to true, the context change triggers a re-render and
    // the component reads the current (fresh) streamItems/streamHead from props.
    const effectiveStreamItems = useRetainedValue(streamItems, isActive);
    const effectiveStreamHead = useRetainedValue(streamHead, isActive);
    const effectiveTurnPresentation = useRetainedValue(turnPresentation, isActive);
    const isTurnActive = effectiveTurnPresentation.isActive;
    const presentStream = useMemo(() => createStreamPresentation(), []);
    const presentation = useMemo(
      () =>
        presentStream({
          tail: effectiveStreamItems,
          head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
          transform: transformTimelineItem,
          display: chatDisplay,
          autoExpandReasoning,
          expandedTurnHostIds,
          expandedMachineRowIds,
          expandedUsageLimitHostIds,
          isTimelineStartLoaded: !remoteHasOlder,
          isTurnActive,
          activeTurnId: effectiveTurnPresentation.turnId,
        }),
      [
        presentStream,
        effectiveStreamItems,
        effectiveStreamHead,
        transformTimelineItem,
        chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        expandedMachineRowIds,
        expandedUsageLimitHostIds,
        remoteHasOlder,
        isTurnActive,
        effectiveTurnPresentation.turnId,
      ],
    );
    const {
      start: historyWindowStart,
      hasLocalHistory,
      revealLoadedHistory,
      loadOlder,
    } = useStreamHistoryWindow({
      agentId,
      items: presentation.tail,
      loadRemoteOlder,
    });
    const isLoadingOlder = remoteIsLoadingOlder;
    const hasOlder = hasLocalHistory || remoteHasOlder;
    const progressKey = `${remoteProgressKey ?? "local"}:${historyWindowStart}`;

    const baseRenderModel = useMemo(() => {
      return buildAgentStreamRenderModel({
        isTurnActive,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        tail: presentation.tail,
        head: presentation.head,
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
        historyStart: historyWindowStart,
      });
    }, [
      isMobile,
      isTurnActive,
      presentation.head,
      presentation.tail,
      effectiveTurnPresentation.startedAt,
      historyWindowStart,
    ]);
    const streamLayout = useMemo(
      () =>
        layoutStream({
          strategy: streamRenderStrategy,
          isTurnActive,
          history: baseRenderModel.history,
          liveHead: baseRenderModel.segments.liveHead,
          timingByItemId: baseRenderModel.turnTiming.byItemId,
        }),
      [
        baseRenderModel.history,
        baseRenderModel.segments.liveHead,
        baseRenderModel.turnTiming.byItemId,
        isTurnActive,
        streamRenderStrategy,
      ],
    );
    const handleTimelineHistoryLoadError = useCallback(() => {
      toast?.error(t("agentStream.historyLoadFailed"));
    }, [t, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(baseRenderModel.history.map(getStreamItemMessageId)),
      [baseRenderModel.history],
    );
    const mountedMessageIds = useMemo(() => {
      const liveHeadMessageIds = new Set(
        baseRenderModel.segments.liveHead.map(getStreamItemMessageId),
      );
      return {
        has: (messageId: string) =>
          mountedHistoryMessageIds.has(messageId) || liveHeadMessageIds.has(messageId),
      };
    }, [baseRenderModel.segments.liveHead, mountedHistoryMessageIds]);
    const setMachineExpanded = useCallback((group: MachineGroup, expanded: boolean) => {
      // The rows open below their line; keep that line under the reader's pointer.
      viewportRef.current?.holdReadingPosition();
      setExpandedMachineRowIds((previous) => {
        // Any listed row keeps its line open, so closing a line forgets all of its rows.
        const next = new Set(previous);
        for (const row of group.rows) next.delete(row.id);
        if (expanded) next.add(group.hostId);
        // Rows that left the timeline are never looked up again; drop the oldest instead.
        for (const id of next) {
          if (next.size <= MAX_EXPANDED_MACHINE_ROWS) break;
          next.delete(id);
        }
        return next;
      });
    }, []);
    const setUsageLimitExpanded = useStableEvent((hostId: string, expanded: boolean) => {
      const run = presentation.usageLimitStops.runsByHostId.get(hostId);
      if (!run || Boolean(run.expanded) === expanded) return;
      viewportRef.current?.holdReadingPosition();
      setExpandedUsageLimitHostIds((previous) =>
        updateUsageLimitExpansion(previous, { hostId, run, expanded }),
      );
    });
    // Find and the outline reach a message behind a closed machine line by opening the line.
    const revealMachineRow = useStableEvent((messageId: string): boolean => {
      const hostId = presentation.machineTurns.hostIdByFoldedMessageId.get(messageId);
      const group = hostId ? presentation.machineTurns.groupsByHostId.get(hostId) : undefined;
      if (!group || group.expanded) return false;
      setMachineExpanded(group, true);
      return true;
    });
    // The same for a resume message folded into a usage-limit line.
    const revealUsageLimitRow = useStableEvent((messageId: string): boolean => {
      const hostId = presentation.usageLimitStops.hostIdByFoldedMessageId.get(messageId);
      if (!hostId || presentation.usageLimitStops.runsByHostId.get(hostId)?.expanded) return false;
      setUsageLimitExpanded(hostId, true);
      return true;
    });
    const revealOutlineMessage = useStableEvent(
      (messageId: string): boolean =>
        revealMachineRow(messageId) ||
        revealUsageLimitRow(messageId) ||
        revealLoadedHistory(messageId),
    );
    const chatOutline = useChatOutline({
      agentId,
      serverId: resolvedServerId,
      timelineEpoch,
      tail: effectiveStreamItems,
      head: effectiveStreamHead,
      enabled: supportsChatOutline && chatOutlineEnabled,
      supportsIncrementalIndex: supportsIncrementalOutline,
      viewportRef,
      onJumpError: handleTimelineHistoryLoadError,
      mountedHistoryMessageIds,
      revealLoadedMessage: revealOutlineMessage,
    });

    // "Open" outside the thread lands where the question or approval was asked (#660).
    const conversationTarget = useConversationTarget(resolvedServerId, agentId);
    const conversationTargetRef = useRef(conversationTarget);
    conversationTargetRef.current = conversationTarget;
    const handledConversationTargetRef = useRef<number | null>(null);
    const showConversationTargetMissing = useCallback(
      (kind: "question" | "permission") => {
        toast?.show(
          t(
            kind === "permission"
              ? "agentStream.permission.approvalNotFound"
              : "agentStream.permission.questionNotFound",
          ),
          { testID: "conversation-target-not-found" },
        );
      },
      [t, toast],
    );
    // Each jump ends once: the target is consumed, so a remount does not jump again.
    const handleJumpOutcome = useCallback(
      (outcome: JumpOutcome) => {
        const target = conversationTargetRef.current;
        if (!target || handledConversationTargetRef.current !== target.requestId) return;
        if (outcome === "missing") showConversationTargetMissing(target.kind);
        useConversationTargetStore.getState().clear(target.requestId);
      },
      [showConversationTargetMissing],
    );
    const { jump: jumpToPosition, cancel: cancelJump } = useJumpToPosition({
      agentId,
      serverId: resolvedServerId,
      timelineEpoch,
      tail: effectiveStreamItems,
      head: effectiveStreamHead,
      viewportRef,
      mountedHistoryMessageIds,
      revealLoadedMessage: revealOutlineMessage,
      onOutcome: handleJumpOutcome,
      onError: handleTimelineHistoryLoadError,
    });
    // Keep the chosen card in place when the one-shot target is consumed. Moving buttons
    // back under the pointer could answer a different approval.
    const [lastApprovalId, setLastApprovalId] = useState<string | null>(null);
    const pendingPermissionItems = useMemo(() => {
      const selectedId =
        conversationTarget?.kind === "permission" ? conversationTarget.id : lastApprovalId;
      return threadPermissions(pendingPermissions.values(), agentId, selectedId);
    }, [pendingPermissions, agentId, conversationTarget, lastApprovalId]);
    const hasPendingSafetyStop = useMemo(
      () => pendingPermissionItems.some((item) => isBypassSafetyStop(item.request)),
      [pendingPermissionItems],
    );
    const cancelApprovalJump = useApprovalJump({
      target: conversationTarget,
      active: isActive,
      detached: isTimelineDetached,
      lastPermission: pendingPermissionItems.at(-1),
      viewportRef,
      onLanded: setLastApprovalId,
      onError: handleTimelineHistoryLoadError,
    });
    useEffect(() => {
      if (!conversationTarget || conversationTarget.kind === "permission") {
        cancelJump();
        return;
      }
      if (!isActive || timelineEpoch === null) return;
      if (handledConversationTargetRef.current === conversationTarget.requestId) return;
      handledConversationTargetRef.current = conversationTarget.requestId;
      const landing = conversationLanding(conversationTarget);
      if (landing.kind === "missing") handleJumpOutcome("missing");
      else if (landing.kind === "position")
        jumpToPosition({ epoch: landing.epoch, seq: landing.seq });
    }, [
      conversationTarget,
      cancelJump,
      handleJumpOutcome,
      jumpToPosition,
      timelineEpoch,
      isActive,
    ]);
    // A target still unconsumed when it expires, for example because the timeline never loaded,
    // is reported rather than dropped silently.
    useEffect(() => {
      if (!conversationTarget) return;
      const { requestId, kind } = conversationTarget;
      const timer = setTimeout(
        () => {
          const current = useConversationTargetStore.getState().target;
          if (current?.requestId !== requestId) return;
          showConversationTargetMissing(kind);
          useConversationTargetStore.getState().clear(requestId);
        },
        Math.max(0, conversationTarget.expiresAt - Date.now()),
      );
      return () => clearTimeout(timer);
    }, [conversationTarget, showConversationTargetMissing]);

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          viewportRef.current?.scrollToBottom(reason);
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
      }),
      [],
    );

    const scrollToBottom = useCallback(() => {
      if (!isTimelineDetached) {
        viewportRef.current?.scrollToBottom("jump-to-bottom");
        return;
      }
      void returnToTimelineTail({
        fetchTail: () =>
          getHostRuntimeStore().fetchAgentTimeline(resolvedServerId, agentId, {
            ...planTimelineTailFetch(),
          }),
        scrollToBottom: () => viewportRef.current?.scrollToBottom("jump-to-bottom"),
        onError: handleTimelineHistoryLoadError,
      });
    }, [agentId, handleTimelineHistoryLoadError, isTimelineDetached, resolvedServerId]);

    const setInlineDetailsExpanded = useCallback(
      (itemId: string, expanded: boolean) => {
        if (!streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion()) {
          return;
        }
        setExpandedInlineToolCallIds((previous) => {
          const next = new Set(previous);
          if (expanded) {
            next.add(itemId);
          } else {
            next.delete(itemId);
          }
          return next;
        });
      },
      [streamRenderStrategy],
    );

    const setTurnExpanded = useCallback((hostId: string, expanded: boolean) => {
      // A turn opens below its summary line; keep that line under the reader's pointer.
      viewportRef.current?.holdReadingPosition();
      setExpandedTurnHostIds((previous) => {
        if (previous.has(hostId) === expanded) return previous;
        const next = new Set(previous);
        if (expanded) {
          next.add(hostId);
        } else {
          next.delete(hostId);
        }
        return next;
      });
    }, []);
    // Chat find reveals a match inside a collapsed turn by opening the turn first.
    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
      if (revealMachineRow(messageId) || revealUsageLimitRow(messageId)) return true;
      const hostId = presentation.turns.hostIdByFoldedMessageId.get(messageId);
      if (hostId && !expandedTurnHostIds.has(hostId)) {
        setTurnExpanded(hostId, true);
        return true;
      }
      return revealLoadedHistory(messageId);
    });
    // Read through stable events so a collapse rerun does not change the renderer identity;
    // rows whose turn state changed are revised through `historyRowRevision`.
    const getCollapsedTurn = useStableEvent((hostId: string) =>
      presentation.turns.turnsByHostId.get(hostId),
    );
    const getTurnIndent = useStableEvent((layoutItem: StreamLayoutItem): TurnIndent => {
      const { nestedItemIds } = presentation.turns;
      if (nestedItemIds.has(layoutItem.item.id)) {
        const below = layoutItem.belowItem;
        return below && nestedItemIds.has(below.id) ? "nested" : "lastNested";
      }
      return getCollapsedTurn(layoutItem.item.id)?.expanded ? "openedHost" : "none";
    });

    const getMachineGroup = useStableEvent((hostId: string) =>
      presentation.machineTurns.groupsByHostId.get(hostId),
    );
    // A machine row keeps its own component; a closed line stands in for it, an open line sits
    // above it. The rest of an opened run follows as ordinary rows.
    const renderBehindMachineLine = useCallback(
      (itemId: string, content: ReactNode): ReactNode => {
        const group = getMachineGroup(itemId);
        if (!group) return content;
        return (
          <>
            <MachineTurnLine
              group={group}
              serverId={resolvedServerId}
              onExpandedChange={setMachineExpanded}
            />
            {group.expanded ? content : null}
          </>
        );
      },
      [getMachineGroup, resolvedServerId, setMachineExpanded],
    );

    const setToolCallGroupExpanded = toolCallExpansion.setGroupExpanded;

    const renderUserMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "user_message" }>) => {
        const collapsedTurn = getCollapsedTurn(item.id);
        const message = renderBehindMachineLine(
          item.id,
          <UserMessage
            serverId={resolvedServerId}
            agentId={agentId}
            messageId={item.messageId}
            message={item.text}
            intent={item.intent}
            queue={item.queue}
            queueMessageId={item.clientMessageId ?? item.messageId}
            sender={item.sender}
            images={item.images}
            attachments={item.attachments}
            timestamp={item.timestamp.getTime()}
            capabilities={context.capabilities}
            client={client}
            isFirstInGroup={layoutItem.isFirstInUserGroup}
            isLastInGroup={layoutItem.isLastInUserGroup}
            isPending={
              item.clientMessageId !== undefined &&
              pendingClientMessageIds.has(item.clientMessageId)
            }
          />,
        );
        if (!collapsedTurn) {
          return message;
        }
        return (
          <>
            {message}
            <TurnSummaryLine turn={collapsedTurn} onExpandedChange={setTurnExpanded} />
          </>
        );
      },
      [
        context.capabilities,
        agentId,
        client,
        getCollapsedTurn,
        pendingClientMessageIds,
        renderBehindMachineLine,
        resolvedServerId,
        setTurnExpanded,
      ],
    );

    // A run's line is revised as a new row when the run grows, so reading it here stays current.
    const getUsageLimitRun = useStableEvent((hostId: string) =>
      presentation.usageLimitStops.runsByHostId.get(hostId),
    );

    const renderAssistantMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "assistant_message" }>) => {
        if (isQuotaExhaustionMessage(item.text)) {
          return (
            <QuotaNotice
              hostId={item.id}
              run={getUsageLimitRun(item.id)}
              at={item.timestamp}
              onExpandedChange={setUsageLimitExpanded}
              onSwitchAccount={recoverLegacyQuota}
            />
          );
        }
        return (
          <AssistantFileLinkResolverProvider
            client={client}
            serverId={resolvedServerId}
            workspaceRoot={workspaceRoot}
            onOpenWorkspaceFile={handleInlinePathPress}
            toast={toast}
          >
            <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
              {(renderFullContent) => (
                <AssistantMessage
                  renderFullContent={renderFullContent}
                  occurrenceKey={createAssistantImageOccurrenceKey({
                    agentId,
                    itemId: item.id,
                  })}
                  message={item.text}
                  timestamp={item.timestamp.getTime()}
                  workspaceRoot={workspaceRoot}
                  serverId={resolvedServerId}
                  client={client}
                  spacing={layoutItem.assistantSpacing}
                  phase={layoutItem.phase}
                />
              )}
            </ChatFindExpansion>
          </AssistantFileLinkResolverProvider>
        );
      },
      [
        agentId,
        client,
        getUsageLimitRun,
        handleInlinePathPress,
        recoverLegacyQuota,
        resolvedServerId,
        setUsageLimitExpanded,
        toast,
        workspaceRoot,
      ],
    );

    const renderThoughtItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "thought" }>) => {
        return (
          <ThoughtSlot
            itemId={item.id}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            text={item.text}
            status={item.status}
            isLastInSequence={layoutItem.isLastInToolSequence}
            defaultExpanded={autoExpandReasoning}
          />
        );
      },
      [autoExpandReasoning, setInlineDetailsExpanded],
    );

    const renderSingleToolCallItem = useCallback(
      (
        item: Extract<StreamItem, { kind: "tool_call" }>,
        isLastInSequence: boolean,
        options: { maxDetailHeight?: number; standalone?: boolean } = {},
      ) => {
        const { payload } = item;

        if (payload.source === "agent") {
          const data = payload.data;

          if (
            data.name === "speak" &&
            data.detail.type === "unknown" &&
            typeof data.detail.input === "string" &&
            data.detail.input.trim()
          ) {
            return (
              <SpeakMessage message={data.detail.input} timestamp={item.timestamp.getTime()} />
            );
          }

          const askedQuestionId = extractAskedQuestionId(
            data.name,
            data.detail.type === "unknown" ? data.detail.input : null,
          );
          const Slot = data.detail.type === "sub_agent" ? HelperToolCallSlot : ToolCallSlot;
          const slot = (
            <Slot
              agentId={agentId}
              callId={data.callId}
              itemId={item.id}
              onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
              toolName={data.name}
              error={data.error}
              status={data.status}
              detail={data.detail}
              cwd={context.cwd}
              serverId={resolvedServerId}
              metadata={data.metadata}
              agentMessage={data.agentMessage}
              isLastInSequence={isLastInSequence}
              onOpenFilePath={handleToolCallOpenFile}
              standalone={options.standalone}
              maxDetailHeight={options.maxDetailHeight}
            />
          );
          if (askedQuestionId && resolvedServerId) {
            return (
              <InlineTimelineQuestion
                serverId={resolvedServerId}
                agentId={agentId}
                questionId={askedQuestionId}
              >
                {slot}
              </InlineTimelineQuestion>
            );
          }
          const artifactVersionId = publishedArtifactOfToolCall(item);
          if (artifactVersionId) {
            return (
              <InlineArtifactTile rowId={item.id} versionId={artifactVersionId}>
                {slot}
              </InlineArtifactTile>
            );
          }

          return slot;
        }

        const data = payload.data;
        const legacyAskedQuestionId = extractAskedQuestionId(data.toolName, data.arguments);
        const legacySlot = (
          <ToolCallSlot
            itemId={item.id}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            toolName={data.toolName}
            args={data.arguments}
            result={data.result}
            status={data.status}
            isLastInSequence={isLastInSequence}
            onOpenFilePath={handleToolCallOpenFile}
            standalone={options.standalone}
            maxDetailHeight={options.maxDetailHeight}
          />
        );
        if (legacyAskedQuestionId && resolvedServerId) {
          return (
            <InlineTimelineQuestion
              serverId={resolvedServerId}
              agentId={agentId}
              questionId={legacyAskedQuestionId}
            >
              {legacySlot}
            </InlineTimelineQuestion>
          );
        }
        const legacyArtifactVersionId = publishedArtifactOfToolCall(item);
        if (legacyArtifactVersionId) {
          return (
            <InlineArtifactTile rowId={item.id} versionId={legacyArtifactVersionId}>
              {legacySlot}
            </InlineArtifactTile>
          );
        }
        return legacySlot;
      },
      [agentId, context.cwd, resolvedServerId, setInlineDetailsExpanded, handleToolCallOpenFile],
    );

    // Read through a stable event so live group updates do not change the renderer identity
    // every tick; history hosts whose group changed are revised through `historyRowRevision`.
    const getToolCallGroup = useStableEvent((hostId: string) =>
      presentation.groupsByHostId.get(hostId),
    );
    const renderToolCallItem = useCallback(
      (
        layoutItem: StreamLayoutItem,
        item: Extract<StreamItem, { kind: "tool_call" | "thought" }>,
      ) => {
        const group = getToolCallGroup(item.id);
        if (!group) {
          return item.kind === "thought"
            ? renderThoughtItem(layoutItem, item)
            : renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        const expanded = expandedToolCallGroups.has(group.run.id);
        return (
          <OverviewToolCallGroupView
            group={group}
            expanded={expanded}
            isLastInSequence={layoutItem.isLastInToolSequence}
            onExpandedChange={setToolCallGroupExpanded}
          >
            {expanded
              ? group.run.calls.map((call, index) => (
                  <React.Fragment key={call.id}>
                    {call.kind === "thought" ? (
                      // Reasoning is grouped only while Expand thinking is off, so an opened
                      // group shows each thought as a closed row like any other call.
                      <ThoughtSlot
                        itemId={call.id}
                        text={call.text}
                        status={call.status}
                        isLastInSequence={index === group.run.calls.length - 1}
                        defaultExpanded={false}
                        standalone={false}
                        onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
                      />
                    ) : (
                      renderSingleToolCallItem(call, index === group.run.calls.length - 1, {
                        maxDetailHeight: GROUPED_TOOL_CALL_DETAIL_MAX_HEIGHT,
                        standalone: false,
                      })
                    )}
                  </React.Fragment>
                ))
              : null}
          </OverviewToolCallGroupView>
        );
      },
      [
        expandedToolCallGroups,
        renderThoughtItem,
        setInlineDetailsExpanded,
        getToolCallGroup,
        renderSingleToolCallItem,
        setToolCallGroupExpanded,
      ],
    );

    const renderStreamItemContent = useCallback(
      (layoutItem: StreamLayoutItem) => {
        const item = layoutItem.item;
        switch (item.kind) {
          case "user_message":
            return renderUserMessageItem(layoutItem, item);

          case "assistant_message":
            return renderAssistantMessageItem(layoutItem, item);

          case "thought":
            return renderToolCallItem(layoutItem, item);

          case "tool_call":
            return (
              <>
                {renderBehindMachineLine(item.id, renderToolCallItem(layoutItem, item))}
                {getCollapsedTurn(item.id) ? (
                  <TurnSummaryLine
                    turn={getCollapsedTurn(item.id)!}
                    onExpandedChange={setTurnExpanded}
                  />
                ) : null}
              </>
            );

          case "notification":
            return (
              <Notification level={item.level} message={item.message} details={item.details} />
            );

          case "todo_list":
            return <TodoListCard items={item.items} activity={item.activity} />;

          case "compaction":
            return <CompactionMarker item={item} />;

          case "profile_switch":
            return (
              <ProfileSwitchMarker item={item} serverId={resolvedServerId} agentId={agentId} />
            );

          case "plugin":
            return (
              <PluginTimelineItemView agentId={agentId} item={item} serverId={resolvedServerId} />
            );

          default:
            return null;
        }
      },
      [
        agentId,
        renderUserMessageItem,
        renderAssistantMessageItem,
        renderToolCallItem,
        renderBehindMachineLine,
        getCollapsedTurn,
        setTurnExpanded,
        resolvedServerId,
      ],
    );

    const bottomTurnFooterHost = streamLayout.auxiliaryTurnFooter;

    const renderStreamItem = useCallback(
      (layoutItem: StreamLayoutItem) => {
        const content = renderStreamItemContent(layoutItem);
        return (
          <RewindRow id={layoutItem.item.id}>
            {renderStreamItemWithTurnFooter({
              content,
              layoutItem,
              turnIndent: getTurnIndent(layoutItem),
              strategy: streamRenderStrategy,
              supportsTimelineCursor: supportsAgentForkContextCursor,
              showReplyModel,
              onForkAssistantTurn: readOnly ? undefined : handleForkAssistantTurn,
            })}
          </RewindRow>
        );
      },
      [
        getTurnIndent,
        handleForkAssistantTurn,
        readOnly,
        renderStreamItemContent,
        showReplyModel,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );

    const pendingPermissionsNode = useMemo(
      () =>
        renderPendingPermissionsNode({
          pendingPermissions: pendingPermissionItems,
          client,
          serverId: resolvedServerId,
        }),
      [client, pendingPermissionItems, resolvedServerId],
    );
    const latestTurnActivity = useMemo(
      () =>
        isTurnActive
          ? resolveLatestTurnActivity(effectiveStreamItems, effectiveStreamHead, context.cwd)
          : null,
      [isTurnActive, effectiveStreamItems, effectiveStreamHead, context.cwd],
    );
    const turnFooterNode = useMemo(
      () =>
        isTurnActive || bottomTurnFooterHost ? (
          <TurnFooter
            isRunning={isTurnActive}
            inFlightTurnStartedAt={baseRenderModel.turnTiming.runningStartedAt}
            latestActivity={latestTurnActivity}
            host={bottomTurnFooterHost}
            strategy={streamRenderStrategy}
            supportsTimelineCursor={supportsAgentForkContextCursor}
            showReplyModel={showReplyModel}
            onForkAssistantTurn={readOnly ? undefined : handleForkAssistantTurn}
            onForkInFlightTurn={readOnly ? undefined : handleForkInFlightTurn}
          />
        ) : null,
      [
        handleForkAssistantTurn,
        handleForkInFlightTurn,
        readOnly,
        isTurnActive,
        baseRenderModel.turnTiming.runningStartedAt,
        latestTurnActivity,
        bottomTurnFooterHost,
        showReplyModel,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );
    // COMPAT(rewindProgress): added 2026-12-19, remove after 2027-06-19 once all supported daemons advertise it.
    const supportsProgress = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.serverInfo?.features?.rewindProgress === true,
    );
    const rewind = useSessionStore(
      (state) => selectRewindAgent(state.sessions[resolvedServerId], agentId)?.rewind,
    );
    const notice = useSessionStore(
      (state) => selectRewindAgent(state.sessions[resolvedServerId], agentId)?.rewindNotice,
    );
    const rewindFooter = useMemo(() => {
      if (rewind) return <RewindProgress key={rewind.id} progress={rewind} />;
      if (notice)
        return (
          <View>
            {turnFooterNode}
            <RewindNotice key={notice.id} notice={notice} agentId={agentId} client={client} />
          </View>
        );
      return turnFooterNode;
    }, [rewind, notice, turnFooterNode, agentId, client]);
    const renderModel = useMemo<AgentStreamRenderModel>(() => {
      return {
        ...baseRenderModel,
        boundary: baseRenderModel.boundary,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: rewindFooter,
        },
      };
    }, [baseRenderModel, pendingPermissionsNode, rewindFooter]);

    const emptyStateStyle = useMemo(() => [stylesheet.emptyState, stylesheet.contentWrapper], []);
    const scrollToBottomContainerStyle = useMemo(
      () => [
        stylesheet.scrollToBottomContainer,
        {
          bottom: resolveBottomOverlayControlOffset(bottomOverlayControlClearance),
        },
      ],
      [bottomOverlayControlClearance],
    );
    const listEmptyComponent = useMemo(
      () =>
        renderListEmptyComponent({
          renderModel,
          emptyStateStyle,
          emptyText: t("agentStream.empty"),
        }),
      [renderModel, emptyStateStyle, t],
    );

    const { boundary, auxiliary } = renderModel;

    const layoutHistoryItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.history) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.history]);

    const layoutLiveHeadItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.liveHead) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.liveHead]);

    const handleReadingPositionChange = useStableEvent((rowId: string | null) => {
      const row =
        rowId === null
          ? undefined
          : (layoutHistoryItemById.get(rowId) ?? layoutLiveHeadItemById.get(rowId));
      chatOutline.reportReadingPosition(row?.item.timelineCursor?.seq ?? null);
    });

    const renderHistoryRow = useCallback(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutHistoryItemById,
          renderStreamItem,
        }),
      [layoutHistoryItemById, renderStreamItem],
    );

    const renderHistoryVirtualizedRow = useCallback<
      StreamSegmentRenderers["renderHistoryVirtualizedRow"]
    >((item) => renderHistoryRow(item), [renderHistoryRow]);
    const renderHistoryMountedRow = useCallback<StreamSegmentRenderers["renderHistoryMountedRow"]>(
      (item) => renderHistoryRow(item),
      [renderHistoryRow],
    );
    // useStableEvent keeps the function reference stable across flushes.
    // layoutLiveHeadItemById and renderStreamItem are read from the ref at call time,
    // so the live-head render always uses the latest layout without causing renderers
    // to be a new object on every text-chunk flush.
    const renderLiveHeadRow: StreamSegmentRenderers["renderLiveHeadRow"] = useStableEvent(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
        }),
    );
    const [queueReviewRequest, setQueueReviewRequest] = useState(0);
    const reviewMessages = useCallback(() => setQueueReviewRequest((value) => value + 1), []);
    // The composer asks for the Queue card when it queues a message (#720).
    useQueueReviewRequests(serverId, agentId, reviewMessages);
    const inlineCardsHost = useInlineCardsHost(agentId);
    const phone = usePhoneThreadCardRoute(
      { serverId: resolvedServerId, agentId },
      Boolean(composer),
    );
    const cardsPortalHost = selectThreadCardsHost(
      phone.inPhoneSheet,
      phone.hostName,
      inlineCardsHost,
      workspaceCardHost,
    );
    const inlineCards = useMemo(
      () =>
        inlineCardsHost ? (
          <CardDisclosureLayoutContext value="sidebar">
            <PortalHost name={inlineCardsHost} />
            <PortalHost name={`${inlineCardsHost}:supporting`} />
          </CardDisclosureLayoutContext>
        ) : null,
      [inlineCardsHost],
    );
    const { taskCards, inlineTaskCards } = useMemo(() => {
      // Keep one complete group for the sheet, including the existing workspace detail tiles.
      let cards = trailingCards;
      if (!cards && shouldRenderTaskCards(showTaskCards, serverId)) {
        cards = (
          <AgentTaskCards
            serverId={serverId!}
            agentId={agentId}
            workspaceId={context.workspaceId}
            cwd={context.cwd}
            hasWorkspaceCards={Boolean(workspaceCardHost && !phone.inPhoneSheet)}
            onReviewMessages={reviewMessages}
          />
        );
      }
      return { taskCards: cards, inlineTaskCards: phone.inPhoneSheet ? null : cards };
    }, [
      trailingCards,
      showTaskCards,
      serverId,
      agentId,
      context.workspaceId,
      context.cwd,
      workspaceCardHost,
      phone.inPhoneSheet,
      reviewMessages,
    ]);
    const renderLiveAuxiliary = useCallback<StreamSegmentRenderers["renderLiveAuxiliary"]>(() => {
      const existingTailSpacing =
        auxiliary.turnFooter && !auxiliary.pendingPermissions ? TURN_FOOTER_BOTTOM_SPACING : 0;
      const reserveColumnFade = shouldReserveColumnFade({
        split: columns.split,
        isNative,
        inlineCardsHost: Boolean(inlineCardsHost),
      });
      const bottomOverlayInset = resolveBottomOverlayTailInset({
        requiredTailClearance: reserveColumnFade ? COLUMN_FADE_HEIGHT : bottomOverlayTailClearance,
        existingTailSpacing,
      });
      return renderLiveAuxiliaryNode({
        // An approval stops the thread, so it stays with the conversation in every layout.
        pendingPermissions: auxiliary.pendingPermissions,
        turnFooter: auxiliary.turnFooter,
        taskCards: splitColumns ? inlineCards : inlineTaskCards,
        queueCards:
          shouldRenderTaskCards(showTaskCards, serverId) && !trailingCards ? (
            <CardDisclosureLayoutContext value="inline">
              <AgentQueueCards
                serverId={serverId!}
                agentId={agentId}
                cwd={context.cwd}
                reviewRequest={queueReviewRequest}
              />
            </CardDisclosureLayoutContext>
          ) : null,
        bottomOverlayInset,
      });
    }, [
      auxiliary.pendingPermissions,
      auxiliary.turnFooter,
      bottomOverlayTailClearance,
      columns.split,
      splitColumns,
      inlineCardsHost,
      inlineCards,
      inlineTaskCards,
      showTaskCards,
      serverId,
      trailingCards,
      agentId,
      context.cwd,
      queueReviewRequest,
    ]);

    const renderers = useMemo<StreamSegmentRenderers>(
      () => ({
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      }),
      [
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      ],
    );

    const streamScrollEnabled =
      !streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion() ||
      expandedInlineToolCallIds.size === 0;
    const queueDragScroll = useQueueDragScroll(streamScrollEnabled);
    const { nestedItemIds } = presentation.turns;
    const historyRowRevision = useMemo(
      () => ({
        contentById: presentation.historyGroupUpdatesByHostId,
        displayStateById: {
          // An opened lone call also marks its future group open; that row stays unrevised
          // until a group actually forms there.
          has: (id: string) =>
            (expandedToolCallGroups.has(id) && getToolCallGroup(id) !== undefined) ||
            expandedTurnHostIds.has(id) ||
            nestedItemIds.has(id),
        },
        globalDisplayState: isMobile,
      }),
      [
        expandedToolCallGroups,
        getToolCallGroup,
        expandedTurnHostIds,
        isMobile,
        nestedItemIds,
        presentation.historyGroupUpdatesByHostId,
      ],
    );

    const findItems = useMemo(
      () => [...effectiveStreamItems, ...(effectiveStreamHead ?? [])],
      [effectiveStreamItems, effectiveStreamHead],
    );
    const rewindTimeline = useRewindTimeline(
      findItems,
      isTimelineDetached,
      supportsProgress,
      rewind,
    );
    const outline = useMemo(
      () => (
        <ChatOutlineRail
          prompts={chatOutline.prompts}
          activePrompt={chatOutline.activePrompt}
          onJumpToPrompt={chatOutline.jumpToPrompt}
        />
      ),
      [chatOutline.prompts, chatOutline.activePrompt, chatOutline.jumpToPrompt],
    );
    return (
      <ChatFind
        agentId={agentId}
        serverId={resolvedServerId}
        epoch={timelineEpoch}
        items={findItems}
        viewportRef={viewportRef}
        revealLoadedMessage={revealLoadedMessage}
        visibleMessageIds={mountedMessageIds}
      >
        <StreamToolProviders history={streamLayout.history} live={streamLayout.liveHead}>
          <WorkspaceCardsPortal key={cardsPortalHost} hostName={cardsPortalHost} agentId={agentId}>
            {taskCards}
          </WorkspaceCardsPortal>
          <StreamColumns layout={columns} outline={outline} composer={composer}>
            <AssistantSelectionCopySurface style={stylesheet.container}>
              <QueueDragScrollContext.Provider value={queueDragScroll.onDragActive}>
                <StreamMessageProviders timeline={rewindTimeline}>
                  <ToolCallExpansionContext.Provider value={toolCallExpansion}>
                    {streamRenderStrategy.render({
                      readingRowReplacements: presentation.readingRowReplacements,
                      agentId,
                      segments: renderModel.segments,
                      historyRowRevision,
                      liveHeadRowRevision: expandedToolCallGroups,
                      boundary,
                      renderers,
                      listEmptyComponent,
                      viewportRef,
                      routeBottomAnchorRequest,
                      isAuthoritativeHistoryReady,
                      onNearBottomChange: setIsNearBottom,
                      onUserScrollBegin: cancelApprovalJump,
                      onReadingPositionChange: handleReadingPositionChange,
                      onNearHistoryStart: loadOlder,
                      isLoadingOlderHistory: isLoadingOlder,
                      hasOlderHistory: hasOlder,
                      olderHistoryProgressKey: progressKey,
                      scrollEnabled: queueDragScroll.scrollEnabled,
                      contentMaxWidth: columns.contentMaxWidth,
                      imageContext: { serverId: resolvedServerId, workspaceRoot },
                      listStyle: stylesheet.list,
                      baseListContentContainerStyle: stylesheet.listContentContainer,
                      forwardListContentContainerStyle: stylesheet.forwardListContentContainer,
                    })}
                  </ToolCallExpansionContext.Provider>
                </StreamMessageProviders>
              </QueueDragScrollContext.Provider>
              {(!isNearBottom || isTimelineDetached) && (
                <View style={scrollToBottomContainerStyle} pointerEvents="box-none">
                  <Animated.View
                    entering={scrollIndicatorFadeIn}
                    exiting={scrollIndicatorFadeOut}
                    style={stylesheet.scrollToBottomAnimated}
                  >
                    <StreamJumpButton
                      serverId={serverId}
                      agentId={agentId}
                      onPress={scrollToBottom}
                      label={t("agentStream.scrollToBottom")}
                      hasPendingSafetyStop={hasPendingSafetyStop}
                    />
                  </Animated.View>
                </View>
              )}
            </AssistantSelectionCopySurface>
            {inlineTaskCards}
          </StreamColumns>
        </StreamToolProviders>
      </ChatFind>
    );
  },
);

function StreamToolProviders({
  children,
  history,
  live,
}: {
  children: ReactNode;
  history: StreamLayoutItem[];
  live: StreamLayoutItem[];
}) {
  return (
    <ImageRunsProvider history={history} live={live}>
      <ToolCallSheetProvider>{children}</ToolCallSheetProvider>
    </ImageRunsProvider>
  );
}

function agentCapabilityFlagsEqual(
  left: AgentCapabilityFlags | undefined,
  right: AgentCapabilityFlags | undefined,
): boolean {
  return AGENT_CAPABILITY_FLAG_KEYS.every((key) => left?.[key] === right?.[key]);
}

function collectAgentProjectPlacementDiffs(
  left: AgentScreenAgent["projectPlacement"],
  right: AgentScreenAgent["projectPlacement"],
): string[] {
  const reasons: string[] = [];
  if (left?.checkout?.cwd !== right?.checkout?.cwd) {
    reasons.push("agent.projectPlacement.checkout.cwd");
  }
  if (left?.checkout?.isGit !== right?.checkout?.isGit) {
    reasons.push("agent.projectPlacement.checkout.isGit");
  }
  if (left?.projectName !== right?.projectName) {
    reasons.push("agent.projectPlacement.projectName");
  }
  if (left?.projectKey !== right?.projectKey) {
    reasons.push("agent.projectPlacement.projectKey");
  }
  return reasons;
}

function collectAgentSetupDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.provider !== right.provider) reasons.push("agent.provider");
  if (left.currentModeId !== right.currentModeId) reasons.push("agent.currentModeId");
  if (left.model !== right.model) reasons.push("agent.model");
  if (left.thinkingOptionId !== right.thinkingOptionId) {
    reasons.push("agent.thinkingOptionId");
  }
  if (left.runtimeInfo?.modeId !== right.runtimeInfo?.modeId) {
    reasons.push("agent.runtimeInfo.modeId");
  }
  if (left.runtimeInfo?.model !== right.runtimeInfo?.model) {
    reasons.push("agent.runtimeInfo.model");
  }
  if (left.runtimeInfo?.thinkingOptionId !== right.runtimeInfo?.thinkingOptionId) {
    reasons.push("agent.runtimeInfo.thinkingOptionId");
  }
  if (left.features !== right.features) reasons.push("agent.features");
  return reasons;
}

function collectAgentScreenAgentDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.serverId !== right.serverId) reasons.push("agent.serverId");
  if (left.id !== right.id) reasons.push("agent.id");
  if (left.workspaceId !== right.workspaceId) reasons.push("agent.workspaceId");
  if (left.status !== right.status) reasons.push("agent.status");
  if (left.cwd !== right.cwd) reasons.push("agent.cwd");
  if (!agentCapabilityFlagsEqual(left.capabilities, right.capabilities)) {
    reasons.push("agent.capabilities");
  }
  if (left.lastError !== right.lastError) reasons.push("agent.lastError");
  reasons.push(...collectAgentSetupDiffs(left, right));
  reasons.push(...collectAgentProjectPlacementDiffs(left.projectPlacement, right.projectPlacement));
  return reasons;
}

function bottomAnchorRouteRequestsEqual(
  left: BottomAnchorRouteRequest | null | undefined,
  right: BottomAnchorRouteRequest | null | undefined,
): boolean {
  return (
    left?.agentId === right?.agentId &&
    left?.reason === right?.reason &&
    left?.requestKey === right?.requestKey
  );
}

function historyPaginationPropsEqual(
  left: AgentStreamViewProps["historyPagination"],
  right: AgentStreamViewProps["historyPagination"],
): boolean {
  return (
    left?.hasOlder === right?.hasOlder &&
    left?.isLoadingOlder === right?.isLoadingOlder &&
    left?.progressKey === right?.progressKey &&
    left?.onLoadOlder === right?.onLoadOlder
  );
}

function agentStreamViewPropsEqual(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): boolean {
  const reasons: string[] = [];
  if (left.agentId !== right.agentId) reasons.push("agentId");
  if (left.composer !== right.composer) reasons.push("composer");
  if (left.trailingCards !== right.trailingCards) reasons.push("trailingCards");
  if (left.showTaskCards !== right.showTaskCards) reasons.push("showTaskCards");
  if (left.joinsWorkspaceCards !== right.joinsWorkspaceCards) reasons.push("joinsWorkspaceCards");
  if (left.serverId !== right.serverId) reasons.push("serverId");
  reasons.push(...collectAgentScreenAgentDiffs(left.context, right.context));
  if (left.streamItems !== right.streamItems) reasons.push("streamItems");
  if (left.streamHead !== right.streamHead) reasons.push("streamHead");
  if (left.pendingPermissions !== right.pendingPermissions) reasons.push("pendingPermissions");
  if (left.pendingMessageSubmissions !== right.pendingMessageSubmissions) {
    reasons.push("pendingMessageSubmissions");
  }
  if (left.turnPresentation !== right.turnPresentation) reasons.push("turnPresentation");
  if (
    !bottomAnchorRouteRequestsEqual(left.routeBottomAnchorRequest, right.routeBottomAnchorRequest)
  ) {
    reasons.push("routeBottomAnchorRequest");
  }
  if (left.isAuthoritativeHistoryReady !== right.isAuthoritativeHistoryReady) {
    reasons.push("isAuthoritativeHistoryReady");
  }
  if (left.bottomOverlayTailClearance !== right.bottomOverlayTailClearance) {
    reasons.push("bottomOverlayTailClearance");
  }
  if (left.bottomOverlayControlClearance !== right.bottomOverlayControlClearance) {
    reasons.push("bottomOverlayControlClearance");
  }
  if (left.toast !== right.toast) reasons.push("toast");
  if (left.onOpenWorkspaceFile !== right.onOpenWorkspaceFile) reasons.push("onOpenWorkspaceFile");
  if (left.readOnly !== right.readOnly) reasons.push("readOnly");
  if (!historyPaginationPropsEqual(left.historyPagination, right.historyPagination)) {
    reasons.push("historyPagination");
  }
  recordRenderProfileReasons(`AgentStreamView:${right.agentId}`, reasons);
  return reasons.length === 0;
}

export const AgentStreamView = memo(AgentStreamViewComponent, agentStreamViewPropsEqual);
AgentStreamView.displayName = "AgentStreamView";

interface ToolCallSlotProps extends Omit<
  ComponentProps<typeof ToolCall>,
  "onInlineDetailsExpandedChange"
> {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
  /** The thread and call a helper launch row belongs to. */
  agentId?: string;
  callId?: string;
}

interface ThoughtSlotProps {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
  text: string;
  status: Extract<StreamItem, { kind: "thought" }>["status"];
  isLastInSequence: boolean;
  defaultExpanded: boolean;
  standalone?: boolean;
}

// Reasoning text is paced the same way assistant text is; see @/hooks/use-revealed-text.
function ThoughtSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  text,
  status,
  isLastInSequence,
  defaultExpanded,
  standalone,
}: ThoughtSlotProps) {
  const revealedText = useRevealedText(text, status === "ready" ? "complete" : "streaming");
  return (
    <ToolCallSlot
      itemId={itemId}
      onInlineDetailsExpandedChangeByItemId={onInlineDetailsExpandedChangeByItemId}
      toolName="thinking"
      args={revealedText}
      status={status === "ready" ? "completed" : "executing"}
      isLastInSequence={isLastInSequence}
      defaultExpanded={defaultExpanded}
      standalone={standalone}
      forceInline={defaultExpanded}
    />
  );
}

/** A row that launched a provider helper follows that helper and opens its activity. */
function HelperToolCallSlot(props: ToolCallSlotProps) {
  const helper = useToolCallHelper({
    serverId: props.serverId,
    agentId: props.agentId ?? "",
    callId: props.callId ?? "",
    detail: props.detail,
  });
  return <ToolCallSlot {...props} helper={helper} />;
}

function ToolCallSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  agentId: _agentId,
  callId: _callId,
  ...rest
}: ToolCallSlotProps) {
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onInlineDetailsExpandedChangeByItemId(itemId, expanded),
    [onInlineDetailsExpandedChangeByItemId, itemId],
  );
  return (
    <ToolCall {...rest} itemId={itemId} onInlineDetailsExpandedChange={handleExpandedChange} />
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedCheckIcon = withUnistyles(Check);
const ThemedXIcon = withUnistyles(X);

const primaryColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const mutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

// Hover is a browser-owned style; a disabled (responding) option keeps its rest look.
const pressableStyle = ({ pressed }: PressableStateCallbackType) => [
  permissionStyles.optionButton,
  permissionStyles.optionButtonHoverable,
  pressed ? permissionStyles.optionButtonPressed : null,
];

interface PermissionActionButtonProps {
  action: AgentPermissionAction;
  isRespondingAction: boolean;
  isResponding: boolean;
  isPrimary: boolean;
  Icon: typeof ThemedCheckIcon;
  testID: string;
  onPress: (action: AgentPermissionAction) => void;
}

function PermissionActionButton({
  action,
  isRespondingAction,
  isResponding,
  isPrimary,
  Icon,
  testID,
  onPress,
}: PermissionActionButtonProps) {
  const handlePress = useCallback(() => onPress(action), [onPress, action]);
  const optionTextStyle = isPrimary
    ? [permissionStyles.optionText, permissionStyles.optionTextPrimary]
    : permissionStyles.optionText;
  const colorMapping = isPrimary ? primaryColorMapping : mutedColorMapping;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      style={isResponding ? permissionStyles.optionButton : pressableStyle}
      onPress={handlePress}
      disabled={isResponding}
    >
      {isRespondingAction ? (
        <ThemedLoadingSpinner size="small" uniProps={colorMapping} />
      ) : (
        <View style={permissionStyles.optionContent}>
          <Icon size={14} uniProps={colorMapping} />
          <Text style={optionTextStyle}>{action.label}</Text>
        </View>
      )}
    </Pressable>
  );
}

function PermissionSafetyDetails({
  request,
  description,
  isSafetyStop,
}: {
  request: PendingPermission["request"];
  description: string;
  isSafetyStop: boolean;
}) {
  const { safetyReason, deleteFinding } = extractSafetyDetails(request);
  const resolvedSafetyDescription = description.trim() || safetyReason;

  let descriptionNode: ReactNode = null;
  if (isSafetyStop && resolvedSafetyDescription) {
    descriptionNode = (
      <View style={permissionStyles.safetyCallout} testID="permission-request-safety-callout">
        <Text style={permissionStyles.safetyCalloutText}>{resolvedSafetyDescription}</Text>
      </View>
    );
  } else if (description) {
    descriptionNode = <Text style={permissionStyles.description}>{description}</Text>;
  }

  return (
    <>
      {descriptionNode}
      {deleteFinding ? (
        <View style={permissionStyles.deletesCallout} testID="permission-request-deletes">
          <Text style={permissionStyles.deletesCalloutText}>{`Deletes: ${deleteFinding}`}</Text>
        </View>
      ) : null}
    </>
  );
}

function PermissionRequestCard({
  permission,
  client,
  serverId,
}: {
  permission: PendingPermission;
  client: DaemonClient | null;
  serverId: string;
}) {
  const { t } = useTranslation();
  // The thread's permission mode, beside the reason: a prompt in Bypass mode is the exception.
  const modeLabel = useSessionStore((state) => {
    const agent = state.sessions[serverId]?.agents.get(permission.agentId);
    if (!agent?.currentModeId) return null;
    return (
      agent.availableModes.find((mode) => mode.id === agent.currentModeId)?.label ??
      agent.currentModeId
    );
  });
  const isMobile = useIsCompactFormFactor();

  const { request } = permission;
  const isPlanRequest = request.kind === "plan";
  const title = isPlanRequest
    ? t("agentStream.permission.plan")
    : (request.title ?? request.name ?? t("agentStream.permission.required"));
  const description = request.description ?? "";
  const resolvedToolCallDetail = useMemo(
    () =>
      request.detail ?? {
        type: "unknown" as const,
        input: request.input ?? null,
        output: null,
      },
    [request.detail, request.input],
  );
  const resolvedActions = useMemo((): AgentPermissionAction[] => {
    if (request.kind === "question") {
      return [];
    }
    if (Array.isArray(request.actions) && request.actions.length > 0) {
      return request.actions;
    }
    return [
      {
        id: "reject",
        label: t("agentStream.permission.deny"),
        behavior: "deny",
        variant: "danger",
        intent: "dismiss",
      },
      {
        id: "accept",
        label: isPlanRequest
          ? t("agentStream.permission.implement")
          : t("agentStream.permission.accept"),
        behavior: "allow",
        variant: "primary",
      },
    ];
  }, [isPlanRequest, request, t]);

  const planMarkdown = useMemo(() => {
    if (!request) {
      return undefined;
    }
    const planFromMetadata =
      typeof request.metadata?.planText === "string" ? request.metadata.planText : undefined;
    if (planFromMetadata) {
      return planFromMetadata;
    }
    const candidate = request.input?.["plan"];
    if (typeof candidate === "string") {
      return candidate;
    }
    return undefined;
  }, [request]);

  const permissionMutation = useMutation({
    mutationFn: async (input: {
      agentId: string;
      requestId: string;
      response: AgentPermissionResponse;
    }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return client.respondToPermissionAndWait(
        input.agentId,
        input.requestId,
        input.response,
        15000,
      );
    },
  });
  const {
    reset: resetPermissionMutation,
    mutateAsync: respondToPermission,
    isPending: isResponding,
  } = permissionMutation;

  const [respondingActionId, setRespondingActionId] = useState<string | null>(null);

  useEffect(() => {
    resetPermissionMutation();
    setRespondingActionId(null);
  }, [permission.request.id, resetPermissionMutation]);
  const handleResponse = useCallback(
    (response: AgentPermissionResponse) => {
      respondToPermission({
        agentId: permission.agentId,
        requestId: permission.request.id,
        response,
      }).catch((error) => {
        console.error("[PermissionRequestCard] Failed to respond to permission:", error);
      });
    },
    [permission.agentId, permission.request.id, respondToPermission],
  );
  const handleActionPress = useCallback(
    (action: AgentPermissionAction) => {
      setRespondingActionId(action.id);
      if (action.behavior === "allow") {
        handleResponse({
          behavior: "allow",
          selectedActionId: action.id,
        });
        return;
      }
      handleResponse({
        behavior: "deny",
        selectedActionId: action.id,
        message: "Denied by user",
      });
    },
    [handleResponse],
  );

  const optionsContainerStyle = useMemo(
    () => [
      permissionStyles.optionsContainer,
      !isMobile && permissionStyles.optionsContainerDesktop,
    ],
    [isMobile],
  );

  if (request.kind === "question") {
    const responseFailed =
      permissionMutation.isError &&
      permissionMutation.variables?.agentId === permission.agentId &&
      permissionMutation.variables?.requestId === permission.request.id;
    const responseError = responseFailed ? t("message.question.responseFailed") : null;
    return (
      <QuestionFormCard
        permission={permission}
        onRespond={handleResponse}
        isResponding={isResponding}
        responseError={responseError}
      />
    );
  }

  const footer = (
    <>
      <Text testID="permission-request-question" style={permissionStyles.question}>
        {t("agentStream.permission.question")}
      </Text>

      <ActionFooter style={optionsContainerStyle}>
        {resolvedActions.map((action) => {
          const isPrimary = action.variant === "primary";
          const isRespondingAction = respondingActionId === action.id;
          const Icon = action.behavior === "allow" ? ThemedCheckIcon : ThemedXIcon;
          let testID: string;
          if (action.behavior === "deny") testID = "permission-request-deny";
          else if (action.id === "accept" || action.id === "implement")
            testID = "permission-request-accept";
          else testID = `permission-request-action-${action.id}`;

          return (
            <PermissionActionButton
              key={action.id}
              action={action}
              isRespondingAction={isRespondingAction}
              isResponding={isResponding}
              isPrimary={isPrimary}
              Icon={Icon}
              testID={testID}
              onPress={handleActionPress}
            />
          );
        })}
      </ActionFooter>
    </>
  );

  if (isPlanRequest && planMarkdown) {
    return (
      <PlanCard
        title={title}
        description={description}
        text={planMarkdown}
        outcome="pending"
        footer={footer}
        testID="permission-plan-card"
        disableOuterSpacing
      />
    );
  }

  const isSafetyStop = isBypassSafetyStop(request);

  return (
    <TaskCard
      testID="permission-request-card"
      fixedFooter={footer}
      style={isSafetyStop ? permissionStyles.safetyCard : undefined}
    >
      <TaskCardHeader>
        <TaskCardIcon kind="permission" />
        <TaskCardTitle>{title}</TaskCardTitle>
      </TaskCardHeader>

      <PermissionSafetyDetails
        request={request}
        description={description}
        isSafetyStop={isSafetyStop}
      />
      {request.kind === "tool" && modeLabel ? (
        <Text style={permissionStyles.description} testID="permission-request-mode">
          {t("agentStream.permission.mode", { mode: modeLabel })}
        </Text>
      ) : null}

      {planMarkdown ? (
        <PlanCard
          title={t("agentStream.permission.proposedPlan")}
          text={planMarkdown}
          testID="permission-plan-card"
          disableOuterSpacing
        />
      ) : null}

      {!isPlanRequest ? (
        <ToolCallDetailsContent detail={resolvedToolCallDetail} maxHeight={200} />
      ) : null}
    </TaskCard>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  contentWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  listContentContainer: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[2],
    },
  },
  forwardListContentContainer: {
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  list: {
    flex: 1,
  },
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[12],
  },
  bottomCardStack: {
    gap: CARD_GAP,
  },
  syncingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
  },
  syncingIndicatorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  invertedWrapper: {
    transform: [{ scaleY: -1 }],
    width: "100%",
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  scrollToBottomContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  scrollToBottomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
  },
  scrollToBottomIcon: {
    color: theme.colors.foreground,
  },
  scrollToBottomAnimated: {
    maxWidth: "100%",
  },
  safetyStickyBarOuter: {
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[3],
  },
  safetyStickyBarShell: {
    minHeight: 44,
    maxWidth: theme.contentMaxWidth,
    width: "100%",
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.appearance ? "transparent" : theme.colors.statusWarning,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
    ...(theme.appearance ? CARD_NO_SHADOW : theme.shadow.sm),
  },
  safetyStickyBarInner: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
    backgroundColor: theme.colors.statusWarningTint,
    maxWidth: "100%",
  },
  safetyStickyBarLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
    minWidth: 0,
  },
  safetyStickyBarDot: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusDotWarning,
    flexShrink: 0,
  },
  safetyStickyBarText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.statusWarning,
    flexShrink: 1,
  },
  safetyStickyJumpButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.appearance ? "transparent" : theme.colors.statusWarning,
    backgroundColor: theme.colors.surface1,
    flexShrink: 0,
    ...hoverStyle({
      borderColor: theme.appearance ? "transparent" : theme.colors.statusWarning,
      backgroundColor: theme.colors.statusWarningTint,
    }),
  },
  safetyStickyJumpButtonTouch: {
    minHeight: 44,
  },
  safetyStickyJumpButtonDesktop: {
    minHeight: 32,
  },
  safetyStickyJumpButtonPressed: {
    opacity: 0.85,
  },
  safetyStickyJumpText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.statusWarning,
  },
  safetyStickyJumpIcon: {
    color: theme.colors.statusWarning,
  },
}));

const permissionStyles = StyleSheet.create((theme) => ({
  bottomCard: { marginVertical: 0 },
  safetyCard: {
    borderColor: theme.colors.statusWarning,
  },
  safetyCallout: {
    backgroundColor: theme.colors.statusWarningTint,
    borderColor: theme.appearance ? "transparent" : theme.colors.statusWarning,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
  safetyCalloutText: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.statusWarning,
    fontWeight: theme.fontWeight.medium,
  },
  deletesCallout: {
    backgroundColor: theme.colors.statusDangerTint,
    borderColor: theme.appearance ? "transparent" : theme.colors.statusDanger,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
  deletesCalloutText: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.statusDanger,
    fontWeight: theme.fontWeight.medium,
  },
  container: {
    marginVertical: theme.spacing[3],
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: 22,
    color: theme.colors.foreground,
  },
  description: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
  },
  question: {
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
    marginBottom: theme.spacing[1],
    color: theme.colors.foregroundMuted,
  },
  optionsContainer: {
    gap: theme.spacing[2],
  },
  optionsContainerDesktop: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-start",
    alignItems: "center",
    width: "100%",
  },
  optionButton: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    borderWidth: theme.borderWidth[1],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.controlBorderAccent,
  },
  optionButtonHoverable: hoverStyle({
    backgroundImage: `linear-gradient(${theme.colors.hoverFill}, ${theme.colors.hoverFill})`,
  }),
  optionButtonPressed: {
    opacity: 0.9,
  },
  optionContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  optionText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  optionTextPrimary: {
    color: theme.colors.foreground,
  },
}));

interface StreamItemWrapperProps {
  gapBelow: number;
  turnIndent: TurnIndent;
  children: ReactNode;
}

function StreamItemWrapper({ gapBelow, turnIndent, children }: StreamItemWrapperProps) {
  const columnWidthStyle = useStreamColumnWidthStyle();
  const wrapperStyle = useMemo(
    () => [
      stylesheet.streamItemWrapper,
      { marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow },
      columnWidthStyle,
    ],
    [gapBelow, turnIndent, columnWidthStyle],
  );
  const gapStyle = useMemo(() => ({ paddingBottom: gapBelow }), [gapBelow]);
  switch (turnIndent) {
    case "none":
    case "openedHost":
      return (
        <View style={wrapperStyle}>
          {children}
          {turnIndent === "openedHost" ? <IndentRail style={gapStyle} /> : null}
        </View>
      );
    case "nested":
      return (
        <View style={wrapperStyle}>
          <IndentRail style={gapStyle}>{children}</IndentRail>
        </View>
      );
    case "lastNested":
      return (
        <View style={wrapperStyle}>
          <IndentRail>{children}</IndentRail>
        </View>
      );
  }
}
