import { useSendToFactory } from "@/components/sidebar/use-send-to-factory";
import { useMakeFactoryForeman } from "@/components/sidebar/use-make-factory-foreman";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import { useResponsiveSidebar } from "@/hooks/use-responsive-sidebar";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useSidebarSpacing } from "@/styles/sidebar-spacing";
import { HostBadge } from "@/hosts/host-badge";
import { useHostBadges } from "@/hosts/use-host-badges";
import { Portal } from "@gorhom/portal";
import { SharedWorkspaceToolbarContext, useSharedToolbarInset } from "./shared-toolbar-context";
import {
  WorkspaceMenuMarkedIcon,
  WorkspaceToolbarToggleContext,
  WorkspaceOverflowItemsContext,
  workspaceMenuLabelKey,
} from "./workspace-header-menu";
import { CARD_NO_SHADOW } from "@/styles/depth";
import { floatingControlSurface } from "@/styles/floating-control";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import React, {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from "react";
import { Pressable, Text, View, type LayoutChangeEvent, type ScrollView } from "react-native";
import { useFilePanelOpenWithMenu } from "@/file-panels";
import {
  CopyX,
  ArrowLeftToLine,
  ArrowRightToLine,
  Copy,
  Pencil,
  RotateCw,
  Columns2,
  Rows2,
  MoreVertical,
  Maximize,
  Minimize,
  Plus,
  X,
} from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Animated from "react-native-reanimated";
import { useTranslation } from "react-i18next";
import { SortableInlineList } from "@/components/sortable-inline-list";
import type {
  DraggableListDragHandleProps,
  DraggableRenderItemInfo,
} from "@/components/draggable-list.types";
import { isNative, isWeb } from "@/constants/platform";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useIsDockedChrome, useThemeDimension } from "@/appearance/shape";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { Shortcut } from "@/components/ui/shortcut";
import { useWorkspaceTabLayout } from "@/screens/workspace/use-workspace-tab-layout";
import { retainWorkspaceTabMeasuredWidth } from "@/screens/workspace/workspace-tab-layout";
import {
  WorkspaceTabPresentationResolver,
  WorkspaceTabIcon,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import {
  buildWorkspaceDesktopTabActions,
  type WorkspaceDesktopTabActions,
  type WorkspaceTabMenuEntry,
  type WorkspaceTabMenuLabels,
} from "@/screens/workspace/workspace-tab-menu";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { PaneHost } from "@/panels/panel-manifest";
import type { WorkspaceTabLaunchPurpose } from "@/workspace-tabs/launcher";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  CAN_HOVER,
  groupHoverStyle,
  groupHoverSurface,
  hoverGroup,
  hoverStyle,
  rowSurface,
} from "@/styles/hover";
import {
  resolveWorkspaceTabChipBackdrop,
  type WorkspaceTabRailSurface,
} from "@/screens/workspace/workspace-tab-chip-backdrop";
import type { Theme } from "@/styles/theme";
import { RenderProfile } from "@/utils/render-profiler";
import { TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import { formatCompactTimeAgoAsProse } from "@/utils/time";
import { buildWorkspaceKeyboardHandlerId } from "@/keyboard/handler-id";
import type { KeyboardActionDefinition } from "@/keyboard/keyboard-action-dispatcher";
import { WorkspaceNewTabMenuContent } from "@/screens/workspace/workspace-new-tab-menu";
import {
  paneContentToolbarTrailingPadding,
  ToolbarButton,
  ToolbarControls,
} from "@/components/ui/pane-content-toolbar";
import { smallIconButtonChromeFrameSize } from "@/components/ui/icon-button-chrome";
import {
  HorizontalScrollBoundaryShades,
  useHorizontalScrollBoundary,
} from "@/components/ui/horizontal-scroll-boundary";
import { useSessionStore } from "@/stores/session-store";

const TabletWorkspaceNameContext = createContext<string | null>(null);
const DROPDOWN_WIDTH = 220;
const DEFAULT_INLINE_ADD_BUTTON_RESERVED_WIDTH = 36;
const PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING = 2;
const PANE_SPLIT_ACTIONS_OUTER_MARGIN =
  paneContentToolbarTrailingPadding(false, "glyph") - PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING;
const PANE_SPLIT_ACTIONS_RESERVED_WIDTH =
  smallIconButtonChromeFrameSize(false) +
  PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING * 2 +
  PANE_SPLIT_ACTIONS_OUTER_MARGIN;
const PANE_MAXIMIZE_ACTION_RESERVED_WIDTH = smallIconButtonChromeFrameSize(false) + 1;
// Chip geometry. `layoutMetrics` measures tabs from these same numbers, so a chip that changes
// shape without changing them mis-measures and drops the row into the overflow-scroll fallback at
// the wrong width. Keep them together.
// Keep the measured horizontal chrome aligned with the rendered padding and borders.
const TAB_CHIP_GAP = 4;
const TAB_ROW_PADDING_HORIZONTAL = 4;
const TAB_ICON_WIDTH = 14;
const TAB_DROP_INDICATOR_WIDTH = 4;
const TAB_MODIFIED_DOT_SIZE = 8;
const TAB_MIN_WIDTH = 120;
const TAB_MAX_WIDTH = 420;
const TAB_CLOSE_BUTTON_RESERVED_WIDTH = 0;
const TAB_LABEL_LAYOUT_ALLOWANCE = 6;
const AGENT_TOOLTIP_TITLE_MAX_LENGTH = 80;

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedX = withUnistyles(X);

/** CSS hover group on each tab's frame: the chip and its sibling close button. */
const TAB_HOVER_GROUP = "workspace-tab";
const ThemedCopy = withUnistyles(Copy);

const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedArrowLeftToLine = withUnistyles(ArrowLeftToLine);
const ThemedArrowRightToLine = withUnistyles(ArrowRightToLine);
const ThemedCopyX = withUnistyles(CopyX);
const ThemedPencil = withUnistyles(Pencil);
const ThemedPlus = withUnistyles(Plus);
const ThemedColumns2 = withUnistyles(Columns2);
const ThemedRows2 = withUnistyles(Rows2);
const ThemedMoreVertical = withUnistyles(MoreVertical);
const ThemedMaximize = withUnistyles(Maximize);
const ThemedMinimize = withUnistyles(Minimize);
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const extraMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

function updateMeasuredWidth(
  setWidth: React.Dispatch<React.SetStateAction<number>>,
  event: LayoutChangeEvent,
) {
  const nextWidth = Math.round(event.nativeEvent.layout.width);
  setWidth((current) => retainWorkspaceTabMeasuredWidth(current, nextWidth));
}

function normalizeAgentTooltipTitle(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

function formatAgentTooltipTitle(singleLineTitle: string): string {
  if (singleLineTitle.length <= AGENT_TOOLTIP_TITLE_MAX_LENGTH) return singleLineTitle;
  return `${singleLineTitle.slice(0, AGENT_TOOLTIP_TITLE_MAX_LENGTH - 1).trimEnd()}…`;
}

function WorkspaceTabTooltipBody({
  serverId,
  agentId,
  title,
}: {
  serverId: string;
  agentId?: string;
  title: string;
}) {
  const badge = useHostBadges({ enabled: true }).get(serverId);
  const lastActivityAt = useSessionStore((state) => {
    if (!agentId) return null;
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
    return state.agentLastActivity.get(agentId) ?? agent?.lastActivityAt ?? null;
  });
  const compactActivity = useCompactTimeAgo(lastActivityAt);
  const activity = formatCompactTimeAgoAsProse(compactActivity);

  return (
    <View style={styles.tooltipAgentContent}>
      <Text style={styles.agentTooltipTitle} numberOfLines={1} ellipsizeMode="tail">
        {title}
      </Text>
      <View style={styles.tooltipAgentMetadata}>
        {badge ? <HostBadge badge={badge} /> : null}
        {badge && agentId ? <Text style={styles.tooltipAgentSeparator}>·</Text> : null}
        {agentId ? <Text style={styles.tooltipAgentId}>{agentId.slice(0, 7)}</Text> : null}
        {activity ? (
          <>
            <Text style={styles.tooltipAgentSeparator}>·</Text>
            <Text style={styles.tooltipAgentActivity}>{activity}</Text>
          </>
        ) : null}
      </View>
    </View>
  );
}

function TabLabelMeasurement({
  tabKey,
  label,
  onMeasure,
}: {
  tabKey: string;
  label: string;
  onMeasure: (tabKey: string, label: string, event: LayoutChangeEvent) => void;
}) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => onMeasure(tabKey, label, event),
    [label, onMeasure, tabKey],
  );

  return (
    <Text
      style={[styles.tabLabel, styles.tabLabelMeasurement]}
      numberOfLines={1}
      onLayout={handleLayout}
    >
      {label}
    </Text>
  );
}

type PanePanelKinds = readonly WorkspaceTabDescriptor["kind"][];

interface WorkspaceNewTabButtonProps {
  panePanelKinds: PanePanelKinds;
  host: PaneHost;
  launchPurpose: WorkspaceTabLaunchPurpose;
  serverId: string;
  paneId?: string;
  shortcutKeys: ShortcutKey[][] | null;
  placement: "inline" | "toolbar";
}

function WorkspaceNewTabButton({
  panePanelKinds,
  host,
  launchPurpose,
  serverId,
  paneId,
  shortcutKeys,
  placement,
}: WorkspaceNewTabButtonProps) {
  const { t } = useTranslation();
  const tooltipText = t("workspace.tabs.actions.newTab");
  const menu = (
    <DropdownMenu>
      <ToolbarButton
        kind="menu"
        label={tooltipText}
        shortcut={shortcutKeys}
        testID="workspace-new-tab-button"
        style={placement === "inline" ? styles.inlineNewTabButton : undefined}
      >
        <ThemedPlus size={14} uniProps={extraMutedColorMapping} />
      </ToolbarButton>
      <WorkspaceNewTabMenuContent
        serverId={serverId}
        purpose={launchPurpose}
        host={host}
        panePanelKinds={panePanelKinds}
        paneId={paneId}
      />
    </DropdownMenu>
  );

  return placement === "inline" ? <View style={styles.inlineAddButton}>{menu}</View> : menu;
}

function WorkspacePaneToolbarActions({
  panePanelKinds,
  host,
  launchPurpose,
  showNewTabButton,
  showSplitActions,
  showMaximizeAction,
  paneMaximized,
  serverId,
  paneId,
  newTabShortcutKeys,
  onSplitRight,
  onSplitDown,
  onTogglePaneMaximized,
}: {
  panePanelKinds: PanePanelKinds;
  host: PaneHost;
  launchPurpose: WorkspaceTabLaunchPurpose;
  showNewTabButton: boolean;
  showSplitActions: boolean;
  showMaximizeAction: boolean;
  paneMaximized: boolean;
  serverId: string;
  paneId?: string;
  newTabShortcutKeys: ShortcutKey[][] | null;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onTogglePaneMaximized?: () => void;
}) {
  const { t } = useTranslation();
  const workspaceItems = useContext(WorkspaceOverflowItemsContext);
  useIsCompactFormFactor();
  const sharedToolbar = useContext(SharedWorkspaceToolbarContext);
  const sidebarToggle = useContext(WorkspaceToolbarToggleContext);
  const splitRightKeys = useShortcutKeys("workspace-pane-split-right");
  const splitDownKeys = useShortcutKeys("workspace-pane-split-down");
  const splitActionsVisible = showSplitActions && Boolean(onSplitRight && onSplitDown);
  const splitRightLeading = useMemo(
    () => <ThemedColumns2 size={14} uniProps={extraMutedColorMapping} />,
    [],
  );
  const splitDownLeading = useMemo(
    () => <ThemedRows2 size={14} uniProps={extraMutedColorMapping} />,
    [],
  );
  const splitRightTrailing = useMemo(
    () => (splitRightKeys ? <Shortcut chord={splitRightKeys} /> : null),
    [splitRightKeys],
  );
  const splitDownTrailing = useMemo(
    () => (splitDownKeys ? <Shortcut chord={splitDownKeys} /> : null),
    [splitDownKeys],
  );
  const maximizeActionVisible = showMaximizeAction && Boolean(onTogglePaneMaximized);
  if (!showNewTabButton && !splitActionsVisible && !maximizeActionVisible) return null;

  const menu = (
    <DropdownMenu>
      <WorkspacePaneMenuButton />
      <DropdownMenuContent
        side="bottom"
        align="end"
        offset={4}
        width={220}
        testID="workspace-split-pane-menu-content"
        pages={workspaceItems?.pages}
      >
        {workspaceItems?.items}
        {workspaceItems?.extraItems}
        <DropdownMenuItem
          leading={splitRightLeading}
          trailing={splitRightTrailing}
          testID="workspace-split-pane-right"
          onSelect={onSplitRight}
        >
          {t("workspace.tabs.actions.splitRight")}
        </DropdownMenuItem>
        <DropdownMenuItem
          leading={splitDownLeading}
          trailing={splitDownTrailing}
          testID="workspace-split-pane-down"
          onSelect={onSplitDown}
        >
          {t("workspace.tabs.actions.splitDown")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <ToolbarControls style={styles.paneSplitActions}>
      {showNewTabButton ? (
        <WorkspaceNewTabButton
          panePanelKinds={panePanelKinds}
          host={host}
          launchPurpose={launchPurpose}
          placement="toolbar"
          serverId={serverId}
          paneId={paneId}
          shortcutKeys={newTabShortcutKeys}
        />
      ) : null}
      {maximizeActionVisible && onTogglePaneMaximized ? (
        <ToolbarButton
          label={t(
            paneMaximized
              ? "workspace.tabs.actions.restorePane"
              : "workspace.tabs.actions.maximizePane",
          )}
          selected={paneMaximized}
          testID={paneMaximized ? "workspace-restore-pane" : "workspace-maximize-pane"}
          onPress={onTogglePaneMaximized}
        >
          {paneMaximized ? (
            <ThemedMinimize size={14} uniProps={extraMutedColorMapping} />
          ) : (
            <ThemedMaximize size={14} uniProps={extraMutedColorMapping} />
          )}
        </ToolbarButton>
      ) : null}
      {!sharedToolbar && paneId === "main" ? sidebarToggle : null}
      {splitActionsVisible ? <SharedToolbarMenu paneId={paneId}>{menu}</SharedToolbarMenu> : null}
    </ToolbarControls>
  );
}

function WorkspacePaneMenuButton() {
  const mark = useContext(WorkspaceOverflowItemsContext)?.mark;
  const { t } = useTranslation();
  const icon = <ThemedMoreVertical size={14} uniProps={extraMutedColorMapping} />;
  return (
    <ToolbarButton
      kind="menu"
      label={t(mark ? workspaceMenuLabelKey(mark) : "workspace.git.actions.moreActions")}
      style={styles.workspaceMenuTarget}
      testID="workspace-split-pane-menu"
    >
      {mark ? <WorkspaceMenuMarkedIcon mark={mark}>{icon}</WorkspaceMenuMarkedIcon> : icon}
    </ToolbarButton>
  );
}

function SharedToolbarMenu({ paneId, children }: { paneId?: string; children: React.ReactNode }) {
  const toolbar = useContext(SharedWorkspaceToolbarContext);
  if (toolbar && paneId === toolbar.paneId)
    return <Portal hostName={toolbar.menuHost}>{children}</Portal>;
  return children;
}

function TabContextMenuItem({
  entry,
}: {
  entry: Extract<WorkspaceTabMenuEntry, { kind: "item" }>;
}) {
  const leading = useMemo(() => {
    switch (entry.icon) {
      case "copy":
        return <ThemedCopy size={16} uniProps={mutedColorMapping} />;
      case "rotate-cw":
        return <ThemedRotateCw size={16} uniProps={mutedColorMapping} />;
      case "arrow-left-to-line":
        return <ThemedArrowLeftToLine size={16} uniProps={mutedColorMapping} />;
      case "arrow-right-to-line":
        return <ThemedArrowRightToLine size={16} uniProps={mutedColorMapping} />;
      case "copy-x":
        return <ThemedCopyX size={16} uniProps={mutedColorMapping} />;
      case "pencil":
        return <ThemedPencil size={16} uniProps={mutedColorMapping} />;
      case "x":
        return <ThemedX size={16} uniProps={mutedColorMapping} />;
      default:
        return undefined;
    }
  }, [entry.icon]);
  const trailing = useMemo(
    () => (entry.hint ? <Text style={styles.menuItemHint}>{entry.hint}</Text> : undefined),
    [entry.hint],
  );
  return (
    <ContextMenuItem
      testID={entry.testID}
      disabled={entry.disabled}
      destructive={entry.destructive}
      onSelect={entry.onSelect}
      tooltip={entry.tooltip}
      leading={leading}
      trailing={trailing}
    >
      {entry.label}
    </ContextMenuItem>
  );
}

function tabKeyExtractor(tab: WorkspaceDesktopTabRowItem) {
  return `${tab.tab.key}:${tab.tab.kind}`;
}

export interface WorkspaceDesktopTabRowItem {
  tab: WorkspaceTabDescriptor;
  isActive: boolean;
  /** @deprecated Ignored: tab hover, including over its close button, is CSS. */
  isCloseHovered?: boolean;
  isClosingTab: boolean;
}

interface ResolvedWorkspaceDesktopTabRowItem extends WorkspaceDesktopTabRowItem {
  presentation: WorkspaceTabPresentation;
}

interface WorkspaceTabLabel {
  key: string;
  label: string;
  modified: boolean;
}

interface WorkspaceTabLabelMeasurement {
  label: string;
  width: number;
}

interface WorkspaceTabTrackSnapshot {
  signature: string;
  tabs: ResolvedWorkspaceDesktopTabRowItem[];
  labels: WorkspaceTabLabel[];
  labelWidths: number[];
}

function workspaceTabLabelSignature(labels: WorkspaceTabLabel[]): string {
  return JSON.stringify(labels);
}

function completeWorkspaceTabLabelWidths(
  labels: WorkspaceTabLabel[],
  measurements: Map<string, WorkspaceTabLabelMeasurement>,
  tabContentGap: number,
): number[] | null {
  const widths: number[] = [];
  for (const { key, label, modified } of labels) {
    const measurement = measurements.get(key);
    if (!measurement || measurement.label !== label || measurement.width <= 0) {
      return null;
    }
    // The modified dot sits in the content row, so a modified tab needs that much more width
    // before its label starts truncating.
    const modifiedAllowance = modified ? tabContentGap + TAB_MODIFIED_DOT_SIZE : 0;
    widths.push(measurement.width + TAB_LABEL_LAYOUT_ALLOWANCE + modifiedAllowance);
  }
  return widths;
}

function sameWidths(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((width, index) => width === right[index]);
}

export interface WorkspaceDesktopTabsRowProps {
  host?: PaneHost;
  launchPurpose?: WorkspaceTabLaunchPurpose;
  paneId?: string;
  isFocused?: boolean;
  ownsKeyboardShortcuts?: boolean;
  tabs: WorkspaceDesktopTabRowItem[];
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  /** @deprecated Ignored: tab hover, including over its close button, is CSS. */
  setHoveredCloseTabKey?: Dispatch<SetStateAction<string | null>>;
  onNavigateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTabsToLeft: (tabId: string) => Promise<void> | void;
  onCloseTabsToRight: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  onCreateNewTab: (input: { paneId?: string }) => void;
  onReorderTabs: (nextTabs: WorkspaceTabDescriptor[]) => void;
  externalDndContext?: boolean;
  activeDragTabId?: string | null;
  tabDropPreviewIndex?: number | null;
  showPaneSplitActions?: boolean;
  showPaneMaximizeAction?: boolean;
  paneMaximized?: boolean;
  onTogglePaneMaximized?: () => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
}

interface ResolvedWorkspaceDesktopTabsRowProps extends Omit<WorkspaceDesktopTabsRowProps, "tabs"> {
  tabs: ResolvedWorkspaceDesktopTabRowItem[];
}

interface WorkspaceDesktopTabPresentationSlotProps {
  tab: WorkspaceTabDescriptor;
  serverId: string;
  workspaceId: string;
  onResolve: (tabKey: string, presentation: WorkspaceTabPresentation) => void;
}

const EMPTY_RESOLVED_TAB_ROWS: ResolvedWorkspaceDesktopTabRowItem[] = [];

function WorkspaceDesktopTabPresentationSlot({
  tab,
  serverId,
  workspaceId,
  onResolve,
}: WorkspaceDesktopTabPresentationSlotProps) {
  return (
    <WorkspaceTabPresentationResolver tab={tab} serverId={serverId} workspaceId={workspaceId}>
      {(presentation) => (
        <WorkspaceDesktopTabPresentationCommit
          tabKey={tab.key}
          presentation={presentation}
          onResolve={onResolve}
        />
      )}
    </WorkspaceTabPresentationResolver>
  );
}

function WorkspaceDesktopTabPresentationCommit({
  tabKey,
  presentation,
  onResolve,
}: {
  tabKey: string;
  presentation: WorkspaceTabPresentation;
  onResolve: (tabKey: string, presentation: WorkspaceTabPresentation) => void;
}) {
  useLayoutEffect(() => {
    onResolve(tabKey, presentation);
  }, [onResolve, presentation, tabKey]);
  return null;
}

function getFallbackTabLabel(
  tab: WorkspaceTabDescriptor,
  labels: {
    newTab: string;
    newAgent: string;
    setup: string;
    terminal: string;
    agent: string;
    changes: string;
    files: string;
    pullRequest: string;
    sharedFiles: string;
  },
): string {
  if (tab.target.kind === "new_tab") {
    return labels.newTab;
  }
  if (tab.target.kind === "draft") {
    return labels.newAgent;
  }
  if (tab.target.kind === "setup") {
    return labels.setup;
  }
  if (tab.target.kind === "terminal") {
    return labels.terminal;
  }
  if (tab.target.kind === "file") {
    return tab.target.path.split("/").findLast(Boolean) ?? tab.target.path;
  }
  if (tab.target.kind === "working_diff" || tab.target.kind === "changes_tree") {
    return labels.changes;
  }
  if (tab.target.kind === "files") {
    return labels.files;
  }
  if (tab.target.kind === "pull_request") {
    return labels.pullRequest;
  }
  if (tab.target.kind === "shared_files") {
    return labels.sharedFiles;
  }
  if (tab.target.kind === "artifact_preview") {
    return tab.target.title;
  }
  return labels.agent;
}

function useMiddleClickClose(onClose: () => void) {
  const ref = useRef<View>(null);

  useEffect(() => {
    if (isNative) return;
    const node = ref.current as unknown as HTMLElement | null;
    if (!node) return;

    function handleAuxClick(event: MouseEvent) {
      if (event.button === 1) {
        event.preventDefault();
        onClose();
      }
    }

    node.addEventListener("auxclick", handleAuxClick);
    return () => node.removeEventListener("auxclick", handleAuxClick);
  }, [onClose]);

  return ref;
}

function TabHandleContent({
  presentation,
  workspaceName,
  isHighlighted,
  hoverLift = false,
  showLabel,
  backdrop,
  tabLabelSkeletonStyle,
  tabLabelStyle,
  modifiedTestId,
}: {
  presentation: WorkspaceTabPresentation;
  workspaceName?: string | null;
  isHighlighted: boolean;
  /** The icon follows the tab's CSS hover through `currentColor` instead of `isHighlighted`. */
  hoverLift?: boolean;
  showLabel: boolean;
  backdrop: SurfaceBackdrop;
  tabLabelSkeletonStyle: React.ComponentProps<typeof View>["style"];
  tabLabelStyle: React.ComponentProps<typeof Text>["style"];
  modifiedTestId: string;
}) {
  const { t } = useTranslation();
  const tabHandleDataSet = useMemo(
    () => ({ statusBucket: presentation.statusBucket ?? "none" }),
    [presentation.statusBucket],
  );

  return (
    <View style={styles.tabHandle} dataSet={tabHandleDataSet}>
      <View style={[styles.tabIcon, hoverLift && styles.tabIconHoverLift]}>
        <WorkspaceTabIcon
          presentation={presentation}
          active={isHighlighted}
          backdrop={backdrop}
          iconColor={hoverLift ? "currentColor" : undefined}
        />
      </View>
      {showLabel && presentation.titleState === "loading" ? (
        <View style={tabLabelSkeletonStyle} />
      ) : null}
      {showLabel && presentation.titleState !== "loading" ? (
        <View style={styles.tabText}>
          {workspaceName ? (
            <Text testID="tablet-tab-workspace" style={styles.workspaceName} numberOfLines={1}>
              {workspaceName}
            </Text>
          ) : null}
          <FadingSingleLineText style={tabLabelStyle}>{presentation.label}</FadingSingleLineText>
        </View>
      ) : null}
      {/* The dot is a laid-out sibling of the label, not an overlay, so a truncated label ends
          before it instead of running underneath it. */}
      {presentation.modified ? (
        <View
          style={styles.tabModifiedDot}
          accessibilityLabel={t("workspace.tabs.modified")}
          testID={modifiedTestId}
        />
      ) : null}
    </View>
  );
}

function useSelectedWorkspaceName(active: boolean) {
  const name = useContext(TabletWorkspaceNameContext);
  return active ? name : null;
}

/**
 * Says what closing a thread's tab does: the tab closes and the thread stays in the sidebar.
 * Archiving a thread lives in its sidebar menu.
 */
function CloseTabHint({ agentTab, children }: { agentTab: boolean; children: ReactElement }) {
  const { t } = useTranslation();
  if (!agentTab) return children;
  return (
    <Tooltip delayDuration={400} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={6}>
        <TooltipText
          label={t("workspace.tabs.menu.close")}
          description={t("workspace.tabs.menu.closeKeepsThread")}
        />
      </TooltipContent>
    </Tooltip>
  );
}

function TabChip({
  serverId,
  workspaceId,
  tab,
  isActive,
  isDragging,
  isFocused,
  resolvedTabWidth,
  showLabel,
  showCloseButton,
  rail,
  isClosingTab,
  presentation,
  tooltipLabel,
  accessibilityLabel,
  resolvedTab,
  onNavigateTab,
  onCloseTab,
  dragHandleProps,
}: {
  serverId: string;
  workspaceId: string;
  tab: WorkspaceTabDescriptor;
  isActive: boolean;
  isDragging: boolean;
  isFocused: boolean;
  resolvedTabWidth: number;
  showLabel: boolean;
  showCloseButton: boolean;
  /** The surface the row paints, so chip fills and their knockouts match the host. */
  rail: WorkspaceTabRailSurface;
  isClosingTab: boolean;
  presentation: WorkspaceTabPresentation;
  tooltipLabel: string;
  accessibilityLabel: string;
  resolvedTab: WorkspaceDesktopTabActions;
  onNavigateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  dragHandleProps: DraggableListDragHandleProps | undefined;
}) {
  const { closeButtonTestId, contextMenuTestId, menuEntries } = resolvedTab;
  const { t } = useTranslation();
  const openWith = useFilePanelOpenWithMenu(
    { serverId, workspaceId, tabId: tab.tabId },
    contextMenuTestId,
  );
  const middleClickRef = useMiddleClickClose(
    useCallback(() => void onCloseTab(tab.tabId), [onCloseTab, tab.tabId]),
  );
  const isCompact = useIsCompactFormFactor();
  // A docked frame's main tab row sits in the sidebar tone; the active tab takes the thread's.
  const dockedRail = useIsDockedChrome() && rail === "surface";
  const workspaceName = useSelectedWorkspaceName(isActive);
  // Only the focused pane's selected tab receives the floating surface treatment.
  const isActiveFocused = isActive && isFocused;
  // Hover is browser-owned CSS on the tab's frame group, so it cannot stick when the tab strip
  // reflows under a resting cursor. The frame holds the chip and its close button, so hovering the
  // close button keeps the chip lit without lifting hover state into the screen.
  const hoverLift = CAN_HOVER && !isActiveFocused;
  const chipBackdrop: SurfaceBackdrop = dockedRail
    ? dockedChipBackdrop(isActiveFocused, false)
    : resolveWorkspaceTabChipBackdrop({
        rail,
        isActiveFocused,
        isFilled: false,
      });
  // Native, compact and closing tabs always show the close control; desktop reveals it on hover.
  const closeAlwaysShown = isNative || isCompact || isClosingTab;
  const closeRevealedOnHover = !closeAlwaysShown && CAN_HOVER;
  // The scrim paints the chip's fill under the close control: the hover fill when hover reveals it.
  const scrimBackdrop: SurfaceBackdrop = dockedRail
    ? dockedChipBackdrop(isActiveFocused, closeRevealedOnHover)
    : resolveWorkspaceTabChipBackdrop({
        rail,
        isActiveFocused,
        isFilled: closeRevealedOnHover,
      });
  const closeButtonDragBlockers = isWeb
    ? ({
        onPointerDown: (event: { stopPropagation?: () => void }) => {
          event.stopPropagation?.();
        },
        onMouseDown: (event: { stopPropagation?: () => void }) => {
          event.stopPropagation?.();
        },
      } as const)
    : undefined;

  const tabChipStyle = useCallback(
    () => [
      styles.tab,
      isActiveFocused && (dockedRail ? styles.tabActiveDocked : styles.tabActive),
      dockedRail
        ? dockedChipSurfaceStyle(isActiveFocused)
        : chipSurfaceStyle(rail, isActiveFocused),
      isWeb && isDragging && ({ cursor: "grabbing" } as object),
      {
        minWidth: resolvedTabWidth,
        width: resolvedTabWidth,
        maxWidth: resolvedTabWidth,
      },
    ],
    [dockedRail, isActiveFocused, isDragging, rail, resolvedTabWidth],
  );

  const handleNavigateTab = useCallback(() => {
    onNavigateTab(tab.tabId);
  }, [onNavigateTab, tab.tabId]);

  const handleCloseButtonPressIn = useCallback((event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
  }, []);

  const handleCloseButtonPress = useCallback(
    (event: { stopPropagation?: () => void }) => {
      event.stopPropagation?.();
      void onCloseTab(tab.tabId);
    },
    [onCloseTab, tab.tabId],
  );

  const tabAccessibilityState = useMemo(() => ({ selected: isActive }), [isActive]);
  const testIdentity =
    tab.target.kind === "new_tab" ? tab.tabId : buildDeterministicWorkspaceTabId(tab.target);
  const tabLabelSkeletonStyle = styles.tabLabelSkeleton;
  const tabLabelStyle = useMemo(
    () => [
      styles.tabLabel,
      isActiveFocused && styles.tabLabelActive,
      isActiveFocused && dockedRail && styles.tabLabelActiveDocked,
      hoverLift && styles.tabLabelHoverLift,
    ],
    [dockedRail, isActiveFocused, hoverLift],
  );

  return (
    <View ref={middleClickRef} style={styles.tabHoverFrame}>
      <ContextMenu key={tab.key}>
        <Tooltip delayDuration={400} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild triggerRefProp="triggerRef">
            <ContextMenuTrigger
              {...(dragHandleProps?.attributes as object | undefined)}
              {...(dragHandleProps?.listeners as object | undefined)}
              testID={`workspace-tab-${testIdentity}`}
              triggerRef={dragHandleProps?.setActivatorNodeRef as unknown as undefined}
              style={tabChipStyle}
              onPress={handleNavigateTab}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={tabAccessibilityState}
              aria-selected={isActive}
            >
              <TabHandleContent
                workspaceName={workspaceName}
                presentation={presentation}
                isHighlighted={isActiveFocused}
                hoverLift={hoverLift}
                showLabel={showLabel}
                backdrop={chipBackdrop}
                tabLabelSkeletonStyle={tabLabelSkeletonStyle}
                tabLabelStyle={tabLabelStyle}
                modifiedTestId={`workspace-tab-modified-${testIdentity}`}
              />
            </ContextMenuTrigger>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            align="center"
            offset={8}
            maxWidth={720}
            testID={`workspace-tab-tooltip-${testIdentity}`}
          >
            <WorkspaceTabTooltipBody
              serverId={tab.target.environment?.serverId ?? serverId}
              agentId={tab.target.kind === "agent" ? tab.target.agentId : undefined}
              title={tooltipLabel}
            />
          </TooltipContent>
        </Tooltip>

        {showCloseButton ? (
          <View
            pointerEvents={closeAlwaysShown || closeRevealedOnHover ? "box-none" : "none"}
            style={trailingOverlayStyle(closeAlwaysShown, closeRevealedOnHover)}
          >
            <TrailingActionScrim backdrop={scrimBackdrop} />
            <CloseTabHint agentTab={tab.target.kind === "agent"}>
              <Pressable
                {...(closeButtonDragBlockers as object | undefined)}
                testID={closeButtonTestId}
                accessibilityRole="button"
                accessibilityLabel={t("workspace.tabs.menu.close")}
                disabled={isClosingTab}
                onPressIn={handleCloseButtonPressIn}
                onPress={handleCloseButtonPress}
                style={closeButtonStyle(closeRevealedOnHover)}
              >
                {({ pressed }) => {
                  // On web the glyph draws in currentColor, lifted by the button's CSS hover.
                  if (CAN_HOVER && !isClosingTab) return <X size={12} color="currentColor" />;
                  const highlighted = pressed;
                  if (isClosingTab) {
                    return (
                      <ThemedLoadingSpinner
                        size={12}
                        uniProps={highlighted ? foregroundColorMapping : mutedColorMapping}
                      />
                    );
                  }
                  return (
                    <ThemedX
                      size={12}
                      uniProps={highlighted ? foregroundColorMapping : mutedColorMapping}
                    />
                  );
                }}
              </Pressable>
            </CloseTabHint>
          </View>
        ) : null}

        <ContextMenuContent
          align="start"
          width={DROPDOWN_WIDTH}
          pages={openWith.pages}
          testID={contextMenuTestId}
        >
          {menuEntries.map((entry) => {
            if (entry.kind === "separator") return <ContextMenuSeparator key={entry.key} />;
            if (entry.kind === "file-panel-open-with") {
              return <Fragment key={entry.key}>{openWith.trigger}</Fragment>;
            }
            return <TabContextMenuItem key={entry.key} entry={entry} />;
          })}
        </ContextMenuContent>
      </ContextMenu>
    </View>
  );
}

export function WorkspaceDesktopTabsRow(props: WorkspaceDesktopTabsRowProps) {
  const { sidebarCompact, viewportWidth } = useResponsiveSidebar();
  const workspace = useWorkspace(props.normalizedServerId, props.normalizedWorkspaceId);
  const workspaceName =
    sidebarCompact && viewportWidth <= 1200 && props.host !== "explorer"
      ? workspace?.title || workspace?.name || null
      : null;
  const [presentations, setPresentations] = useState(
    () => new Map<string, WorkspaceTabPresentation>(),
  );
  const handlePresentation = useCallback(
    (tabKey: string, presentation: WorkspaceTabPresentation) => {
      setPresentations((current) => {
        if (current.get(tabKey) === presentation) {
          return current;
        }
        const next = new Map(current);
        next.set(tabKey, presentation);
        return next;
      });
    },
    [],
  );
  const currentTabKeys = useMemo(
    () => new Set(props.tabs.map((item) => item.tab.key)),
    [props.tabs],
  );
  useEffect(() => {
    setPresentations((current) => {
      const removedKeys = [...current.keys()].filter((key) => !currentTabKeys.has(key));
      if (removedKeys.length === 0) {
        return current;
      }
      const next = new Map(current);
      for (const key of removedKeys) {
        next.delete(key);
      }
      return next;
    });
  }, [currentTabKeys]);
  const resolvedTabs = useMemo(
    () =>
      props.tabs.flatMap((item) => {
        const presentation = presentations.get(item.tab.key);
        return presentation ? [{ ...item, presentation }] : [];
      }),
    [presentations, props.tabs],
  );

  return (
    <>
      <TabletWorkspaceNameContext.Provider value={workspaceName}>
        <ResolvedWorkspaceDesktopTabsRow {...props} tabs={resolvedTabs} />
      </TabletWorkspaceNameContext.Provider>
      {props.tabs.map(({ tab }) => (
        <WorkspaceDesktopTabPresentationSlot
          key={`${tab.key}:${tab.kind}`}
          tab={tab}
          serverId={props.normalizedServerId}
          workspaceId={props.normalizedWorkspaceId}
          onResolve={handlePresentation}
        />
      ))}
    </>
  );
}

/** A docked main tab row leaves 1px for the rule below it. */
function dockedTabsHeaderHeight(baseHeaderHeight: number, docked: boolean, host: PaneHost) {
  return docked && host !== "explorer" ? baseHeaderHeight - 1 : baseHeaderHeight;
}

/** A docked main tab row sits in the workspace shade, so its scroll shades fade into that. */
function dockedScrollShadeBackdrop(
  rail: WorkspaceTabRailSurface,
  docked: boolean,
): WorkspaceTabRailSurface | "workspace" {
  return docked && rail === "surface" ? "workspace" : rail;
}

function ResolvedWorkspaceDesktopTabsRow({
  host = "main",
  launchPurpose = "primary",
  paneId,
  isFocused = false,
  ownsKeyboardShortcuts = isFocused,
  tabs,
  normalizedServerId,
  normalizedWorkspaceId,
  onNavigateTab,
  onCloseTab,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onCopyFilePath,
  onReloadAgent,
  onRenameTab,
  onCloseTabsToLeft,
  onCloseTabsToRight,
  onCloseOtherTabs,
  onCreateNewTab,
  onReorderTabs,
  externalDndContext = false,
  activeDragTabId = null,
  tabDropPreviewIndex = null,
  showPaneSplitActions = false,
  showPaneMaximizeAction = false,
  paneMaximized = false,
  onTogglePaneMaximized,
  onSplitRight,
  onSplitDown,
}: ResolvedWorkspaceDesktopTabsRowProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const sharedToolbar = useContext(SharedWorkspaceToolbarContext);
  const sidebarToggle = useContext(WorkspaceToolbarToggleContext);
  const hasSidebarToggle = !sharedToolbar && paneId === "main" && Boolean(sidebarToggle);
  const toolbarInset = useSharedToolbarInset(paneId);
  const newTabKeys = useShortcutKeys("workspace-tab-new");
  const [tabsContainerWidth, setTabsContainerWidth] = useState<number>(0);
  const tabsScrollRef = useRef<ScrollView>(null);
  const tabScrollBoundary = useHorizontalScrollBoundary();
  const [labelMeasurements, setLabelMeasurements] = useState(
    () => new Map<string, WorkspaceTabLabelMeasurement>(),
  );
  const [trackSnapshot, setTrackSnapshot] = useState<WorkspaceTabTrackSnapshot | null>(null);

  const { headerHeight: baseHeaderHeight } = useSidebarSpacing();
  const docked = useIsDockedChrome();
  const headerHeight = dockedTabsHeaderHeight(baseHeaderHeight, docked, host);
  const tabContentGap = useThemeDimension("tabContentGap");
  const tabPaddingHorizontal = useThemeDimension("tabPaddingHorizontal");
  const handleTabsContainerLayout = useCallback((event: LayoutChangeEvent) => {
    updateMeasuredWidth(setTabsContainerWidth, event);
  }, []);

  const layoutMetrics = useMemo(
    () => ({
      rowHorizontalInset: 0,
      actionsReservedWidth: Math.max(
        0,
        toolbarInset +
          DEFAULT_INLINE_ADD_BUTTON_RESERVED_WIDTH +
          (showPaneSplitActions ? PANE_SPLIT_ACTIONS_RESERVED_WIDTH : 0) +
          (showPaneMaximizeAction ? PANE_MAXIMIZE_ACTION_RESERVED_WIDTH : 0) +
          (hasSidebarToggle ? smallIconButtonChromeFrameSize(false) : 0),
      ),
      rowPaddingHorizontal: TAB_ROW_PADDING_HORIZONTAL,
      tabGap: TAB_CHIP_GAP,
      minTabWidth: TAB_MIN_WIDTH,
      maxTabWidth: TAB_MAX_WIDTH,
      tabIconWidth: TAB_ICON_WIDTH,
      tabContentGap,
      tabHorizontalPadding: tabPaddingHorizontal,
      closeButtonWidth: TAB_CLOSE_BUTTON_RESERVED_WIDTH,
    }),
    [
      showPaneMaximizeAction,
      showPaneSplitActions,
      hasSidebarToggle,
      toolbarInset,
      tabContentGap,
      tabPaddingHorizontal,
    ],
  );

  const panePanelKinds = useMemo(() => tabs.map(({ tab }) => tab.kind), [tabs]);

  const fallbackTabLabels = useMemo(
    () => ({
      newTab: t("workspace.tabs.actions.newTab"),
      newAgent: t("workspace.tabs.fallback.newAgent"),
      setup: t("workspace.tabs.fallback.setup"),
      terminal: t("workspace.tabs.fallback.terminal"),
      agent: t("workspace.tabs.fallback.agent"),
      changes: t("panels.diff.changesLabel"),
      files: t("panels.files.label"),
      pullRequest: t("panels.pullRequest.label"),
      sharedFiles: t("panels.sharedFiles.label"),
    }),
    [t],
  );
  const tabMenuLabels = useMemo<WorkspaceTabMenuLabels>(
    () => ({
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      copyFilePath: t("workspace.tabs.menu.copyFilePath"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
  const tabLabels = useMemo(
    () =>
      tabs.map((tab) => {
        const label =
          tab.presentation.titleState === "loading"
            ? getFallbackTabLabel(tab.tab, fallbackTabLabels)
            : tab.presentation.label;
        return { key: tab.tab.key, label, modified: tab.presentation.modified };
      }),
    [fallbackTabLabels, tabs],
  );
  const tabLabelSignature = useMemo(() => workspaceTabLabelSignature(tabLabels), [tabLabels]);
  const currentTabLabelKeys = useMemo(() => new Set(tabLabels.map(({ key }) => key)), [tabLabels]);
  useEffect(() => {
    setLabelMeasurements((current) => {
      const removedKeys = [...current.keys()].filter((key) => !currentTabLabelKeys.has(key));
      if (removedKeys.length === 0) {
        return current;
      }
      const next = new Map(current);
      for (const key of removedKeys) {
        next.delete(key);
      }
      return next;
    });
  }, [currentTabLabelKeys]);
  const publishMeasuredTrack = useCallback(() => {
    if (tabsContainerWidth <= 0) {
      return;
    }
    const labelWidths = completeWorkspaceTabLabelWidths(
      tabLabels,
      labelMeasurements,
      tabContentGap,
    );
    if (!labelWidths) {
      return;
    }

    setTrackSnapshot((current) => {
      if (
        current?.signature === tabLabelSignature &&
        sameWidths(current.labelWidths, labelWidths)
      ) {
        return current;
      }
      return {
        signature: tabLabelSignature,
        tabs,
        labels: tabLabels,
        labelWidths,
      };
    });
  }, [labelMeasurements, tabContentGap, tabLabelSignature, tabLabels, tabs, tabsContainerWidth]);

  useLayoutEffect(() => {
    publishMeasuredTrack();
  }, [publishMeasuredTrack]);

  const handleTabLabelLayout = useCallback(
    (key: string, label: string, event: LayoutChangeEvent) => {
      const width = Math.ceil(event.nativeEvent.layout.width);
      if (width <= 0) {
        return;
      }
      setLabelMeasurements((current) => {
        const measurement = current.get(key);
        if (measurement?.label === label && measurement.width === width) {
          return current;
        }
        const next = new Map(current);
        next.set(key, { label, width });
        return next;
      });
    },
    [],
  );

  const displayedTabs = useMemo(() => {
    if (!trackSnapshot) {
      return EMPTY_RESOLVED_TAB_ROWS;
    }
    const currentTabs = new Map(
      tabs.map((tab, index) => [tab.tab.key, { tab, label: tabLabels[index]?.label }]),
    );
    return trackSnapshot.tabs.map((snapshotTab, index) => {
      const current = currentTabs.get(snapshotTab.tab.key);
      return current?.label === trackSnapshot.labels[index]?.label ? current.tab : snapshotTab;
    });
  }, [tabLabels, tabs, trackSnapshot]);

  const { layout } = useWorkspaceTabLayout({
    tabLabelWidths: trackSnapshot?.labelWidths ?? [],
    viewportWidthOverride: tabsContainerWidth > 0 ? tabsContainerWidth : null,
    metrics: layoutMetrics,
    compact: isCompact,
  });
  // A scroll view keeps its offset when its content shrinks under the viewport, so a row that
  // stops scrolling would leave the tabs it had panned past out of view with no way back.
  useEffect(() => {
    if (!layout.requiresHorizontalScrollFallback) {
      tabsScrollRef.current?.scrollTo({ x: 0, animated: false });
    }
  }, [layout.requiresHorizontalScrollFallback]);

  const handleDragEnd = useCallback(
    (nextTabs: ResolvedWorkspaceDesktopTabRowItem[]) => {
      onReorderTabs(nextTabs.map((tab) => tab.tab));
    },
    [onReorderTabs],
  );

  const getTabDragData = useMemo(() => {
    if (!paneId) return undefined;
    return (tab: ResolvedWorkspaceDesktopTabRowItem) => ({
      kind: "workspace-tab" as const,
      paneId,
      tabId: tab.tab.tabId,
    });
  }, [paneId]);

  const createNewTab = useCallback(() => onCreateNewTab({ paneId }), [onCreateNewTab, paneId]);

  const handleNewTabKeyboardAction = useCallback(
    (action: KeyboardActionDefinition): boolean => {
      if (!ownsKeyboardShortcuts) return false;
      if (action.id === "workspace.tab.menu.open") {
        createNewTab();
        return true;
      }
      return false;
    },
    [createNewTab, ownsKeyboardShortcuts],
  );

  useKeyboardActionHandler({
    handlerId: buildWorkspaceKeyboardHandlerId({
      name: "workspace-new-tab",
      serverId: normalizedServerId,
      workspaceId: normalizedWorkspaceId,
      paneId,
    }),
    actions: ["workspace.tab.menu.open"],
    enabled: ownsKeyboardShortcuts,
    priority: 200,
    handle: handleNewTabKeyboardAction,
  });

  const rail: WorkspaceTabRailSurface = host === "explorer" ? "sidebar" : "surface";

  const renderTab = useCallback(
    ({
      item,
      index,
      dragHandleProps,
      isActive,
    }: DraggableRenderItemInfo<ResolvedWorkspaceDesktopTabRowItem>) => {
      const shouldShowCloseButton =
        layout.closeButtonPolicy === "all" && item.presentation.showCloseButton;
      const layoutItem = layout.items[index] ?? null;
      const resolvedTabWidth = layoutItem?.width ?? 150;
      const showLabel = layoutItem?.showLabel ?? true;
      const showDropIndicatorBefore = activeDragTabId !== null && tabDropPreviewIndex === index;
      const showDropIndicatorAfter =
        activeDragTabId !== null &&
        tabDropPreviewIndex === displayedTabs.length &&
        index === displayedTabs.length - 1;

      return (
        <ResolvedDesktopTabChip
          key={`${item.tab.key}:${item.tab.kind}`}
          serverId={normalizedServerId}
          workspaceId={normalizedWorkspaceId}
          item={item}
          isFocused={isFocused}
          isDragging={isActive}
          index={index}
          tabCount={displayedTabs.length}
          onCopyResumeCommand={onCopyResumeCommand}
          onCopyAgentId={onCopyAgentId}
          onCopyTerminalId={onCopyTerminalId}
          onCopyFilePath={onCopyFilePath}
          onReloadAgent={onReloadAgent}
          onRenameTab={onRenameTab}
          onCloseTabsToLeft={onCloseTabsToLeft}
          onCloseTabsToRight={onCloseTabsToRight}
          onCloseOtherTabs={onCloseOtherTabs}
          resolvedTabWidth={resolvedTabWidth}
          showLabel={showLabel}
          showCloseButton={shouldShowCloseButton}
          rail={rail}
          onNavigateTab={onNavigateTab}
          onCloseTab={onCloseTab}
          labels={tabMenuLabels}
          dragHandleProps={dragHandleProps}
          showDropIndicatorBefore={showDropIndicatorBefore}
          showDropIndicatorAfter={showDropIndicatorAfter}
        />
      );
    },
    [
      activeDragTabId,
      isFocused,
      layout.closeButtonPolicy,
      layout.items,
      normalizedServerId,
      normalizedWorkspaceId,
      onCloseOtherTabs,
      onCloseTab,
      onCloseTabsToLeft,
      onCloseTabsToRight,
      onCopyAgentId,
      onCopyTerminalId,
      onCopyFilePath,
      onCopyResumeCommand,
      onNavigateTab,
      onReloadAgent,
      onRenameTab,
      rail,
      tabMenuLabels,
      tabDropPreviewIndex,
      displayedTabs.length,
    ],
  );

  const tabsScrollStyle = useMemo(
    () => [
      styles.tabsScroll,
      layout.requiresHorizontalScrollFallback
        ? styles.tabsScrollOverflow
        : styles.tabsScrollFitContent,
    ],
    [layout.requiresHorizontalScrollFallback],
  );

  const row = (
    <View
      style={[
        styles.tabsContainer,
        {
          paddingRight: toolbarInset,
          height: headerHeight,
        },
      ]}
      testID="workspace-tabs-row"
      onLayout={handleTabsContainerLayout}
    >
      <View
        style={styles.tabLabelMeasurements}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {tabLabels.map(({ key, label }) => (
          <TabLabelMeasurement
            key={`${key}:${label}`}
            tabKey={key}
            label={label}
            onMeasure={handleTabLabelLayout}
          />
        ))}
      </View>
      <View style={styles.tabsScrollContainer}>
        <Animated.ScrollView
          ref={tabsScrollRef}
          horizontal
          scrollEnabled={layout.requiresHorizontalScrollFallback}
          testID="workspace-tabs-scroll"
          style={tabsScrollStyle}
          contentContainerStyle={[styles.tabsContent, { minHeight: headerHeight }]}
          showsHorizontalScrollIndicator={false}
          onLayout={tabScrollBoundary.onLayout}
          onContentSizeChange={tabScrollBoundary.onContentSizeChange}
          onScroll={tabScrollBoundary.onScroll}
          scrollEventThrottle={16}
        >
          <SortableInlineList
            data={displayedTabs}
            keyExtractor={tabKeyExtractor}
            useDragHandle
            disabled={!externalDndContext && displayedTabs.length < 2}
            onDragEnd={handleDragEnd}
            externalDndContext={externalDndContext}
            activeId={activeDragTabId}
            getItemData={getTabDragData}
            renderItem={renderTab}
          />
          {!layout.requiresHorizontalScrollFallback ? (
            <WorkspaceNewTabButton
              panePanelKinds={panePanelKinds}
              host={host}
              launchPurpose={launchPurpose}
              placement="inline"
              serverId={normalizedServerId}
              paneId={paneId}
              shortcutKeys={newTabKeys}
            />
          ) : null}
        </Animated.ScrollView>
        <HorizontalScrollBoundaryShades
          visible={layout.requiresHorizontalScrollFallback}
          backdrop={dockedScrollShadeBackdrop(rail, docked)}
          testIDPrefix="workspace-tabs-scroll-shade"
          leftStyle={tabScrollBoundary.leftShadeStyle}
          rightStyle={tabScrollBoundary.rightShadeStyle}
        />
      </View>
      <WorkspacePaneToolbarActions
        panePanelKinds={panePanelKinds}
        host={host}
        launchPurpose={launchPurpose}
        showNewTabButton={layout.requiresHorizontalScrollFallback}
        showSplitActions={showPaneSplitActions}
        showMaximizeAction={showPaneMaximizeAction}
        paneMaximized={paneMaximized}
        serverId={normalizedServerId}
        paneId={paneId}
        newTabShortcutKeys={newTabKeys}
        onSplitRight={onSplitRight}
        onSplitDown={onSplitDown}
        onTogglePaneMaximized={onTogglePaneMaximized}
      />
    </View>
  );

  return <RenderProfile id="WorkspaceDesktopTabsRow">{row}</RenderProfile>;
}
function ResolvedDesktopTabChip({
  serverId,
  workspaceId,
  item,
  isFocused,
  isDragging,
  index,
  tabCount,
  onCopyResumeCommand,
  onCopyAgentId,
  onCopyTerminalId,
  onCopyFilePath,
  onReloadAgent,
  onRenameTab,
  onCloseTabsToLeft,
  onCloseTabsToRight,
  onCloseOtherTabs,
  resolvedTabWidth,
  showLabel,
  showCloseButton,
  rail,
  onNavigateTab,
  onCloseTab,
  labels,
  dragHandleProps,
  showDropIndicatorBefore,
  showDropIndicatorAfter,
}: {
  serverId: string;
  workspaceId: string;
  item: ResolvedWorkspaceDesktopTabRowItem;
  isFocused: boolean;
  isDragging: boolean;
  index: number;
  tabCount: number;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTabsToLeft: (tabId: string) => Promise<void> | void;
  onCloseTabsToRight: (tabId: string) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string) => Promise<void> | void;
  resolvedTabWidth: number;
  showLabel: boolean;
  showCloseButton: boolean;
  rail: WorkspaceTabRailSurface;
  onNavigateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  labels: WorkspaceTabMenuLabels;
  dragHandleProps: DraggableListDragHandleProps | undefined;
  showDropIndicatorBefore: boolean;
  showDropIndicatorAfter: boolean;
}) {
  const sendToFactory = useSendToFactory(
    item.tab.target.kind === "agent"
      ? (item.tab.target.environment?.serverId ?? serverId)
      : serverId,
    workspaceId,
    item.tab.target.kind === "agent" ? item.tab.target.agentId : null,
  );
  const makeForeman = useMakeFactoryForeman(
    item.tab.target.kind === "agent"
      ? (item.tab.target.environment?.serverId ?? serverId)
      : serverId,
    workspaceId,
    item.tab.target.kind === "agent" ? item.tab.target.agentId : null,
  );
  const { t } = useTranslation();
  const presentation = item.presentation;
  const resolvedTab = useMemo(
    () =>
      buildWorkspaceDesktopTabActions({
        tab: item.tab,
        onSendToFactory: sendToFactory,
        onMakeForeman: makeForeman,
        index,
        tabCount,
        onCopyResumeCommand,
        onCopyAgentId,
        onCopyTerminalId,
        onCopyFilePath,
        onReloadAgent,
        onRenameTab,
        onCloseTab,
        onCloseTabsToLeft,
        onCloseTabsToRight,
        onCloseOtherTabs,
        labels,
      }),
    [
      sendToFactory,
      makeForeman,
      index,
      item.tab,
      onCloseOtherTabs,
      onCloseTab,
      onCloseTabsToLeft,
      onCloseTabsToRight,
      onCopyAgentId,
      onCopyTerminalId,
      onCopyFilePath,
      onCopyResumeCommand,
      labels,
      onReloadAgent,
      onRenameTab,
      tabCount,
    ],
  );

  const rawTooltipLabel =
    presentation.titleState === "loading" ? t("common.states.loading") : presentation.tooltip;
  const accessibilityLabel =
    item.tab.target.kind === "agent"
      ? normalizeAgentTooltipTitle(rawTooltipLabel)
      : rawTooltipLabel;
  const tooltipLabel =
    item.tab.target.kind === "agent"
      ? formatAgentTooltipTitle(accessibilityLabel)
      : rawTooltipLabel;

  return (
    <View style={styles.tabSlot}>
      {showDropIndicatorBefore ? (
        <View style={[styles.tabDropIndicator, styles.tabDropIndicatorBefore]} />
      ) : null}
      <TabChip
        serverId={serverId}
        workspaceId={workspaceId}
        tab={item.tab}
        isActive={item.isActive}
        isDragging={isDragging}
        isFocused={isFocused}
        resolvedTabWidth={resolvedTabWidth}
        showLabel={showLabel}
        showCloseButton={showCloseButton}
        rail={rail}
        isClosingTab={item.isClosingTab}
        presentation={presentation}
        tooltipLabel={tooltipLabel}
        accessibilityLabel={accessibilityLabel}
        resolvedTab={resolvedTab}
        onNavigateTab={onNavigateTab}
        onCloseTab={onCloseTab}
        dragHandleProps={dragHandleProps}
      />
      {showDropIndicatorAfter ? (
        <View style={[styles.tabDropIndicator, styles.tabDropIndicatorAfter]} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  workspaceMenuTarget: {
    minWidth: theme.shape.splitButtonHeight,
    minHeight: theme.shape.splitButtonHeight,
  },
  tabsContainer: {
    minWidth: 0,
    height: theme.shape.headerHeight,
    backgroundColor: "transparent",
    flexDirection: "row",
    alignItems: "center",
    overflow: "visible",
  },
  tabsContainerSidebar: {
    backgroundColor: theme.colors.surfaceSidebar,
  },
  tabsScroll: {
    minWidth: 0,
  },
  tabsScrollContainer: {
    minWidth: 0,
    flex: 1,
    alignSelf: "stretch",
  },
  tabsScrollFitContent: {
    flex: 1,
  },
  tabsScrollOverflow: {
    flex: 1,
  },
  tabsContent: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: TAB_ROW_PADDING_HORIZONTAL,
    minHeight: theme.shape.headerHeight,
  },
  inlineAddButton: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[1],
  },
  inlineNewTabButton: {
    width: CONTROL_HEIGHTS.sm,
    height: CONTROL_HEIGHTS.sm,
  },
  paneSplitActions: {
    paddingHorizontal: PANE_SPLIT_ACTIONS_HORIZONTAL_PADDING,
    marginRight: PANE_SPLIT_ACTIONS_OUTER_MARGIN,
  },
  tab: {
    height: theme.shape.tabHeight,
    paddingHorizontal: theme.shape.tabPaddingHorizontal,
    borderWidth: 1,
    borderColor: "transparent",
    borderRadius: theme.shape.tabRadius,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    userSelect: "none",
  },
  tabText: { flex: 1, minWidth: 0 },
  workspaceName: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  // Chip hover follows the frame group (chip plus close button) and publishes the surface its
  // knockout marks paint, per rail; see resolveWorkspaceTabChipBackdrop.
  tabHoverSurface: groupHoverSurface(
    TAB_HOVER_GROUP,
    theme.appearance ? theme.colors.surfaceSidebar : theme.colors.surface1,
  ),
  tabHoverSidebar: groupHoverSurface(
    TAB_HOVER_GROUP,
    theme.colors.surface1,
    theme.colors.surfaceSidebarHover,
  ),
  tabRestSurface: rowSurface(theme.colors.surface0),
  tabRestSidebar: rowSurface(theme.colors.surfaceSidebar),
  tabActiveSurface: rowSurface(theme.colors.surfaceSelectedTab),
  tabRestDocked: rowSurface(theme.colors.depthWorkspace),
  tabHoverDocked: groupHoverSurface(TAB_HOVER_GROUP, theme.colors.surfaceSidebarHover),
  tabActiveDockedSurface: rowSurface(theme.colors.depthThread),
  tabActiveSidebar: rowSurface(theme.colors.surfaceSidebarSelected),
  tabIconHoverLift: {
    ...groupHoverStyle(
      TAB_HOVER_GROUP,
      { color: theme.colors.foreground },
      { color: theme.colors.foregroundMuted },
    ),
  },
  tabLabelHoverLift: groupHoverStyle(TAB_HOVER_GROUP, { color: theme.colors.foreground }),
  tabTrailingOverlayReveal: {
    opacity: 0,
    ...groupHoverStyle(TAB_HOVER_GROUP, { opacity: 1 }),
  },
  // Click-through until its tab is hovered, so a hidden close button cannot be pressed.
  tabCloseButtonReveal: {
    ...groupHoverStyle(TAB_HOVER_GROUP, { pointerEvents: "auto" }, { pointerEvents: "none" }),
  },
  tabCloseButtonColor: hoverStyle(
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  tabActive: {
    ...floatingControlSurface(theme),
    ...(theme.appearance ? CARD_NO_SHADOW : null),
    backgroundColor: theme.colors.surfaceSelectedTab,
    borderRadius: theme.shape.tabRadius,
  },
  // The docked active tab: the thread's shade with a 1px outline; light themes with depth lift it.
  tabActiveDocked: {
    backgroundColor: theme.colors.depthThread,
    borderColor: theme.colors.controlBorder,
    borderWidth: 1,
    borderRadius: theme.shape.tabRadius,
    _web: { boxShadow: theme.depth.tabWebBoxShadow },
  },
  tabHoverFrame: {
    position: "relative",
    ...hoverGroup(TAB_HOVER_GROUP),
  },
  tabSlot: {
    position: "relative",
    overflow: "visible",
    marginHorizontal: TAB_CHIP_GAP / 2,
  },
  tabHandle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.shape.tabContentGap,
    flex: 1,
    minWidth: 0,
    userSelect: "none",
  },
  tabIcon: {
    width: TAB_ICON_WIDTH,
    height: TAB_ICON_WIDTH,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  // The chip box stops at the slot's padding box, so the gap between two chips runs from
  // -TAB_CHIP_GAP to 0. Centre a TAB_DROP_INDICATOR_WIDTH pill in it.
  tabDropIndicator: {
    position: "absolute",
    top: theme.spacing[0.5],
    bottom: theme.spacing[0.5],
    width: TAB_DROP_INDICATOR_WIDTH,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    zIndex: 10,
    pointerEvents: "none",
  },
  tabDropIndicatorBefore: {
    left: -TAB_CHIP_GAP / 2 - TAB_DROP_INDICATOR_WIDTH / 2,
  },
  tabDropIndicatorAfter: {
    right: -TAB_CHIP_GAP / 2 - TAB_DROP_INDICATOR_WIDTH / 2,
  },
  tabLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    userSelect: "none",
  },
  tabLabelMeasurements: {
    position: "absolute",
    top: 0,
    left: 0,
    opacity: 0,
    alignItems: "flex-start",
    pointerEvents: "none",
  },
  tabLabelMeasurement: {
    flexShrink: 0,
  },
  tabLabelSkeleton: {
    width: 96,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
    height: 10,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    opacity: 0.9,
  },
  tabLabelActiveDocked: {
    fontWeight: theme.fontWeight.medium,
  },
  tabLabelActive: {
    color: theme.colors.foreground,
  },
  tabTrailingOverlay: {
    position: "absolute",
    // Keep the close-control scrim inside the chip's outline, including its curved end.
    top: 1,
    right: 1,
    bottom: 1,
    width: 48,
    borderTopRightRadius: theme.shape.tabRadius,
    borderBottomRightRadius: theme.shape.tabRadius,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 2,
    overflow: "hidden",
  },
  tabTrailingOverlayShown: {
    opacity: 1,
  },
  tabTrailingOverlayHidden: {
    opacity: 0,
  },
  tabCloseButton: {
    position: "absolute",
    right: 6,
    width: 18,
    height: 18,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  tabModifiedDot: {
    width: TAB_MODIFIED_DOT_SIZE,
    height: TAB_MODIFIED_DOT_SIZE,
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  tooltipAgentContent: {
    gap: theme.spacing[0.5],
    maxWidth: 420,
  },
  agentTooltipTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  tooltipAgentMetadata: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  tooltipAgentId: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipAgentSeparator: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  tooltipAgentActivity: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  menuItemHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

// Declared after styles: these read it when called, never at module load.
function dockedChipSurfaceStyle(isActiveFocused: boolean) {
  return isActiveFocused
    ? styles.tabActiveDockedSurface
    : [styles.tabRestDocked, styles.tabHoverDocked];
}

function dockedChipBackdrop(isActiveFocused: boolean, isFilled: boolean): SurfaceBackdrop {
  if (isActiveFocused) return "depthThread";
  return isFilled ? "surfaceSidebarHover" : "depthWorkspace";
}

function chipSurfaceStyle(rail: WorkspaceTabRailSurface, isActiveFocused: boolean) {
  if (isActiveFocused)
    return rail === "sidebar" ? styles.tabActiveSidebar : styles.tabActiveSurface;
  return rail === "sidebar"
    ? [styles.tabRestSidebar, styles.tabHoverSidebar]
    : [styles.tabRestSurface, styles.tabHoverSurface];
}

function trailingOverlayStyle(alwaysShown: boolean, revealedOnHover: boolean) {
  if (alwaysShown) return [styles.tabTrailingOverlay, styles.tabTrailingOverlayShown];
  if (revealedOnHover) return [styles.tabTrailingOverlay, styles.tabTrailingOverlayReveal];
  return [styles.tabTrailingOverlay, styles.tabTrailingOverlayHidden];
}

function closeButtonStyle(revealedOnHover: boolean) {
  return [
    styles.tabCloseButton,
    styles.tabCloseButtonColor,
    revealedOnHover && styles.tabCloseButtonReveal,
  ];
}
