import { useIsDockedChrome } from "@/appearance/shape";
import { activeFocusSpaceKey, useActiveFocusScope } from "./active-focus-scope";
import { ActiveRowContent, useActiveRowFrame } from "./active-row-content";
import { sidebarIndentStyle } from "./indent";
import { useWorkspaceRowDepthLimit } from "./workspace-row-budget";
import { useSidebarRowDensity } from "./use-sidebar-row-density";
import { useSidebarDragPickup } from "@/components/sidebar/use-sidebar-drag-pickup";
import { SidebarDisclosureBody } from "./disclosure-body";
import { useScrollReporter } from "../use-scroll-divider";
import { AllFactoriesSection } from "./factory-all-section";
import { NestableScrollDivider } from "../nestable-scroll-divider";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import {
  memo,
  useCallback,
  useMemo,
  useState,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import {
  View,
  Text,
  Pressable,
  type GestureResponderEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { SidebarListScroll } from "@/components/sidebar/list-host";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import {
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "@/components/sidebar/list-reach";
import type { GestureType } from "react-native-gesture-handler";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { type SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { StatusBucket, StatusGroupRow } from "@/hooks/sidebar-status-view-model";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import {
  SidebarActiveEmptyState,
  SidebarFilterEmptyState,
} from "@/components/sidebar/empty-states";
import type { HostBadgeModel } from "@/hosts/appearance";
import { isWeb as platformIsWeb, isNative as platformIsNative } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { StyleSheet } from "react-native-unistyles";
import { groupHoverStyle, hoverGroup, hoverStyle, hoverSurface, rowSurface } from "@/styles/hover";
import { useVortonTouch } from "@/vorton-touch";

import { density, densityIconBox, densityIconProps } from "@/styles/density";
import { withUnistyles } from "react-native-unistyles";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { StatusMark } from "@/components/status-mark";
import { useToast } from "@/contexts/toast-context";
import { WorkspaceRenameModal } from "@/components/workspace-rename-modal";
import { useWorkspaceClipboardActions } from "@/hooks/use-workspace-clipboard-actions";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";
import { toWorktreeArchiveRisk } from "@/git/worktree-archive-warning";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { useKeyboardActionHandler } from "@/hooks/use-keyboard-action-handler";
import { useWorkspaceReadState } from "@/hooks/use-workspace-read-state";
import {
  SIDEBAR_WORKSPACE_HOVER_GROUP,
  SidebarWorkspaceRowFrame,
  SidebarWorkspaceRowContent,
  resolveTrailingActionVisibility,
  type SidebarWorkspaceTrailingPresentation,
  SidebarWorkspaceTrailingActionBase,
  SidebarWorkspaceMenuReveal,
  SidebarWorkspaceTrailingActionSlot,
  SidebarWorkspaceTrailingDetails,
} from "@/components/sidebar/sidebar-workspace-row-content";
import { useOpenKebabMenuVisibility } from "@/components/sidebar/use-open-kebab-menu-visibility";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { selectWorkspaceServiceSummary } from "@/components/sidebar/workspace-meta-row";
import {
  SidebarWorkspaceTrailingContent,
  useSidebarWorkspaceTrailing,
  type SidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  SidebarWorkspaceContextMenu,
  SidebarWorkspaceMenu,
} from "@/components/sidebar/sidebar-workspace-menu";
import { PinnedSectionRow } from "@/components/sidebar/pinned-section-row";
import { SidebarGroupToggleRow } from "@/components/sidebar/sidebar-group-toggle-row";
import { useLimitedSidebarGroup } from "@/components/sidebar/use-limited-sidebar-group";
import type { SidebarGroupSelection } from "@/components/sidebar/sidebar-group-visibility";
import { useActiveWorkspaceThreadId } from "@/components/sidebar/use-active-workspace-thread";
import { StatusThreadRow } from "@/components/sidebar/status-thread-row";
import { folderViewThreadKey } from "@/folders-view/model/rows";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import type { DraggableRenderItemInfo } from "@/components/draggable-list";
import { SidebarDraggableList } from "./sidebar-draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";

// Themed icon wrappers
const mutedGroupIconProps = densityIconProps("sm", (theme) => ({
  color: theme.colors.foregroundMuted,
}));

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const EMPTY_SHORTCUT_INDEX = new Map<string, number>();

function statusWorkspaceKeyExtractor(workspace: SidebarWorkspaceEntry): string {
  return workspace.workspaceKey;
}

interface StatusWorkspaceListProps {
  onScrolledChange?: (scrolled: boolean) => void;
  groups: SidebarWorkspaceGroup[];
  pinnedWorkspaces: SidebarWorkspaceEntry[];
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  onPinnedWorkspaceReorder: (workspaces: SidebarWorkspaceEntry[]) => void;
  listTopComponent?: ReactNode;
  listHeaderComponent?: ReactNode;
  /** Swaps the group list for the label filter's empty state. Never the header above it. */
  sidebarFilterEmpty?: boolean;
  /** Shown on standard themes' Active tab when every thread is idle. */
  activeEmpty?: boolean;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}

export function SidebarStatusWorkspaceList({
  onScrolledChange,
  groups,
  pinnedWorkspaces,
  projectIconByProjectViewKey,
  shortcutIndexByWorkspaceKey,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
  onPinnedWorkspaceReorder,
  listTopComponent,
  listHeaderComponent,
  sidebarFilterEmpty = false,
  activeEmpty = false,
  parentGestureRef,
  dragGestureHostActive,
}: StatusWorkspaceListProps) {
  const reportedOnScroll = useScrollReporter(onScrolledChange);
  const { setScrollRef, onScroll } = useSidebarScrollTopController(reportedOnScroll);
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const collapsedWorkspaceGroupKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaceGroupKeys,
  );
  const pinnedCollapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPinned);
  const togglePinnedCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.togglePinnedCollapsed,
  );
  const {
    leadingItem: leadingPinnedWorkspace,
    visibleItems: visiblePinnedWorkspaces,
    expanded: pinnedWorkspacesExpanded,
    canToggle: canTogglePinnedWorkspaces,
    toggleExpanded: togglePinnedWorkspacesExpanded,
  } = useLimitedSidebarGroup({ items: pinnedWorkspaces, selection: activeWorkspaceSelection });

  const statusShortcutIndex = showShortcutBadges
    ? shortcutIndexByWorkspaceKey
    : EMPTY_SHORTCUT_INDEX;
  const renderPinnedWorkspaceRow = useCallback(
    (
      workspace: SidebarWorkspaceEntry,
      input?: {
        drag?: () => void;
        isDragging?: boolean;
        dragHandleProps?: DraggableListDragHandleProps;
      },
    ) => (
      <StatusWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        {...buildStatusRowProjectPresentation({
          workspace,
          projectIconByProjectViewKey,
          hostBadgeByServerId,
        })}
        inStatusGroup={false}
        shortcutNumber={statusShortcutIndex.get(workspace.workspaceKey) ?? null}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onWorkspacePress={onWorkspacePress}
        drag={input?.drag}
        isDragging={input?.isDragging}
        dragHandleProps={input?.dragHandleProps}
      />
    ),
    [
      hostBadgeByServerId,
      onToggleWorkspacePin,
      onWorkspacePress,
      projectIconByProjectViewKey,
      showShortcutBadges,
      statusShortcutIndex,
      supportsPinningByServerId,
    ],
  );
  const renderPinnedWorkspace = useCallback(
    ({
      item: workspace,
      drag,
      isActive,
      dragHandleProps,
    }: DraggableRenderItemInfo<SidebarWorkspaceEntry>) =>
      renderPinnedWorkspaceRow(workspace, {
        drag,
        isDragging: isActive,
        dragHandleProps,
      }),
    [renderPinnedWorkspaceRow],
  );
  const activeFocus = useActiveFocusScope();
  const isFocused = activeFocus.breadcrumb !== null || activeFocus.focusedSpaceKeys !== null;
  const visibleGroups = useMemo(() => {
    const allowed = activeFocus.focusedSpaceKeys;
    if (allowed === null) return groups;
    return groups
      .map((group) => ({
        ...group,
        rows: group.rows.filter(({ serverId, workspaceId, thread }) =>
          thread
            ? activeFocus.focusedThreadKeys?.has(
                folderViewThreadKey({ serverId, id: thread.agentId }),
              )
            : allowed.has(activeFocusSpaceKey(serverId, workspaceId)),
        ),
      }))
      .filter((group) => group.rows.length > 0);
  }, [activeFocus.focusedSpaceKeys, activeFocus.focusedThreadKeys, groups]);
  const effectiveActiveEmpty =
    activeEmpty ||
    (!sidebarFilterEmpty && activeFocus.focusedSpaceKeys !== null && visibleGroups.length === 0);
  let body: ReactNode;
  if (sidebarFilterEmpty) {
    body = <SidebarFilterEmptyState />;
  } else if (effectiveActiveEmpty) {
    body = <SidebarActiveEmptyState />;
  } else {
    body = (
      <StatusGroupList
        groups={visibleGroups}
        collapsedWorkspaceGroupKeys={collapsedWorkspaceGroupKeys}
        projectIconByProjectViewKey={projectIconByProjectViewKey}
        shortcutIndex={statusShortcutIndex}
        showShortcutBadges={showShortcutBadges}
        onWorkspacePress={onWorkspacePress}
        hostBadgeByServerId={hostBadgeByServerId}
        supportsPinningByServerId={supportsPinningByServerId}
        onToggleWorkspacePin={onToggleWorkspacePin}
      />
    );
  }
  const content = (
    <>
      {listTopComponent}
      <AllFactoriesSection focused={isFocused} onBeforeNavigate={onWorkspacePress} />
      {!isFocused && pinnedWorkspaces.length > 0 ? (
        <View style={styles.pinnedSection} testID="sidebar-pinned-section">
          <PinnedSectionRow
            count={pinnedWorkspaces.length}
            collapsed={pinnedCollapsed}
            onToggle={togglePinnedCollapsed}
          />
          <SidebarDisclosureBody expanded={!pinnedCollapsed}>
            {leadingPinnedWorkspace ? renderPinnedWorkspaceRow(leadingPinnedWorkspace) : null}
            <SidebarDraggableList
              testID="sidebar-pinned-list"
              data={visiblePinnedWorkspaces}
              keyExtractor={statusWorkspaceKeyExtractor}
              renderItem={renderPinnedWorkspace}
              onDragEnd={onPinnedWorkspaceReorder}
              scrollEnabled={false}
              useDragHandle
              nestable={platformIsNative}
              simultaneousGestureRef={parentGestureRef}
              gestureHostPresented={dragGestureHostActive}
            />
            {canTogglePinnedWorkspaces ? (
              <SidebarGroupToggleRow
                expanded={pinnedWorkspacesExpanded}
                onPress={togglePinnedWorkspacesExpanded}
                testID="sidebar-pinned-show-more"
              />
            ) : null}
          </SidebarDisclosureBody>
        </View>
      ) : null}
      {listHeaderComponent}
      {activeFocus.breadcrumb}
      {body}
    </>
  );

  const listReach = useSidebarListReachReporter();
  return (
    <View style={styles.container}>
      {platformIsNative ? (
        <NestableScrollContainer
          ref={setScrollRef}
          style={styles.list}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onLayout={listReach.onLayout}
          onContentSizeChange={listReach.onContentSizeChange}
          testID="sidebar-status-list-scroll"
        >
          <NestableScrollDivider onChange={onScrolledChange} />
          {content}
        </NestableScrollContainer>
      ) : (
        <SidebarListScroll
          ref={setScrollRef}
          style={styles.list}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          onScroll={onScroll}
          scrollEventThrottle={16}
          onLayout={listReach.onLayout}
          onContentSizeChange={listReach.onContentSizeChange}
          testID="sidebar-status-list-scroll"
        >
          {content}
        </SidebarListScroll>
      )}
    </View>
  );
}

function StatusGroupList({
  groups,
  collapsedWorkspaceGroupKeys,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  groups: SidebarWorkspaceGroup[];
  collapsedWorkspaceGroupKeys: ReadonlySet<string>;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
}) {
  return (
    <>
      {groups.map((group) => (
        <StatusGroupRows
          key={group.key}
          group={group}
          collapsed={collapsedWorkspaceGroupKeys.has(group.key)}
          projectIconByProjectViewKey={projectIconByProjectViewKey}
          shortcutIndex={shortcutIndex}
          showShortcutBadges={showShortcutBadges}
          onWorkspacePress={onWorkspacePress}
          hostBadgeByServerId={hostBadgeByServerId}
          supportsPinningByServerId={supportsPinningByServerId}
          onToggleWorkspacePin={onToggleWorkspacePin}
        />
      ))}
    </>
  );
}

function useOpenSelection(): SidebarGroupSelection | null {
  const workspace = useActiveWorkspaceSelection();
  const agentId = useActiveWorkspaceThreadId(
    workspace?.serverId ?? "",
    workspace?.workspaceId ?? "",
    workspace !== null,
  );
  return useMemo(() => workspace && { ...workspace, agentId }, [agentId, workspace]);
}

function StatusGroupRows({
  group,
  collapsed,
  projectIconByProjectViewKey,
  shortcutIndex,
  showShortcutBadges,
  onWorkspacePress,
  hostBadgeByServerId,
  supportsPinningByServerId,
  onToggleWorkspacePin,
}: {
  group: SidebarWorkspaceGroup;
  collapsed: boolean;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  shortcutIndex: Map<string, number>;
  showShortcutBadges: boolean;
  onWorkspacePress?: () => void;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
  supportsPinningByServerId: ReadonlyMap<string, boolean>;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
}) {
  const selection = useOpenSelection();
  const docked = useIsDockedChrome();
  // The rows give up their step in a sidebar too narrow for it; Show more follows them.
  const depthLimit = useWorkspaceRowDepthLimit();
  const rowLevel = docked ? Math.min(1, depthLimit) : Math.min(2, depthLimit);
  const expandedStyle = docked ? styles.statusGroupBlockExpanded : styles.activeGroupExpanded;
  // Of the statuses only Idle hides its rows past the limit; the others ask to be seen whole. A
  // period holds quiet and busy threads alike, so it takes the longer limit that asks no status.
  const bucket = group.leading.kind === "status" ? group.leading.bucket : null;
  const policy = useMemo(
    () =>
      bucket === null ? undefined : { kind: "workspaces" as const, getStatusBucket: () => bucket },
    [bucket],
  );
  const {
    leadingItem: leadingRow,
    visibleItems: visibleRows,
    expanded: rowsExpanded,
    canToggle: canToggleRows,
    toggleExpanded: toggleRowsExpanded,
  } = useLimitedSidebarGroup({
    items: group.rows,
    selection,
    policy,
  });

  function renderRow({ rowKey, workspace, thread }: StatusGroupRow) {
    const shortcutNumber = shortcutIndex.get(rowKey) ?? null;
    if (thread) {
      return (
        <StatusThreadRow
          key={rowKey}
          thread={thread}
          workspace={workspace}
          indentLevel={rowLevel}
          shortcutNumber={shortcutNumber}
          onBeforeNavigate={onWorkspacePress}
        />
      );
    }
    return (
      <StatusWorkspaceRow
        key={workspace.workspaceKey}
        workspace={workspace}
        {...buildStatusRowProjectPresentation({
          workspace,
          projectIconByProjectViewKey,
          hostBadgeByServerId,
        })}
        shortcutNumber={shortcutNumber}
        showShortcutBadge={showShortcutBadges}
        canPin={supportsPinningByServerId.get(workspace.serverId) === true}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onWorkspacePress={onWorkspacePress}
      />
    );
  }

  return (
    <View style={collapsed ? undefined : expandedStyle}>
      <StatusGroupHeader group={group} collapsed={collapsed} />
      <SidebarDisclosureBody expanded={!collapsed}>
        <View
          style={styles.statusWorkspaceListContainer}
          testID={`sidebar-status-group-rows-${group.key}`}
        >
          {leadingRow ? renderRow(leadingRow) : null}
          {visibleRows.map(renderRow)}
          {canToggleRows ? (
            <SidebarGroupToggleRow
              expanded={rowsExpanded}
              onPress={toggleRowsExpanded}
              indented={docked}
              level={rowLevel}
              testID={`sidebar-status-group-show-more-${group.key}`}
            />
          ) : null}
        </View>
      </SidebarDisclosureBody>
    </View>
  );
}

interface StatusRowProjectPresentation {
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
}

function buildStatusRowProjectPresentation({
  workspace,
  projectIconByProjectViewKey,
  hostBadgeByServerId,
}: {
  workspace: SidebarWorkspaceEntry;
  projectIconByProjectViewKey: ReadonlyMap<string, string | null>;
  hostBadgeByServerId: ReadonlyMap<string, HostBadgeModel>;
}): StatusRowProjectPresentation {
  return {
    hostBadge: hostBadgeByServerId.get(workspace.serverId) ?? null,
    projectName: workspace.projectName,
    projectIconDataUri: projectIconByProjectViewKey.get(workspace.projectViewKey) ?? null,
  };
}

/** CSS hover group for a status group heading, which swaps its icon for the arrow on hover. */
const STATUS_GROUP_HOVER_GROUP = "sidebar-status-group";

function StatusGroupHeader({
  group,
  collapsed,
}: {
  group: SidebarWorkspaceGroup;
  collapsed: boolean;
}) {
  const { t } = useTranslation();
  const toggleWorkspaceGroupCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.toggleWorkspaceGroupCollapsed,
  );
  const handlePress = useCallback(() => {
    toggleWorkspaceGroupCollapsed(group.key);
  }, [group.key, toggleWorkspaceGroupCollapsed]);
  const accessibilityState = useMemo(() => ({ expanded: !collapsed }), [collapsed]);
  const docked = useIsDockedChrome();
  const rowDensity = useSidebarRowDensity();
  const headerLevel = Math.min(1, useWorkspaceRowDepthLimit());
  // On the standard themes the heading keeps the height and the mark column of the rows under it.
  const rowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      docked
        ? styles.statusGroupRow
        : [styles.activeGroupRow, rowDensity, sidebarIndentStyle(headerLevel)],
      // CSS hover outranks the base class, so the pressed fill wins by leaving the hover fill out.
      !pressed && styles.statusGroupRowHoverable,
      pressed && styles.statusGroupRowPressed,
    ],
    [docked, headerLevel, rowDensity],
  );

  return (
    <View>
      <Pressable
        accessibilityRole={platformIsWeb ? undefined : "button"}
        accessibilityLabel={t("sidebar.statusGroupAccessibility", { label: group.label })}
        accessibilityState={accessibilityState}
        style={rowStyle}
        onPress={handlePress}
        testID={`sidebar-status-group-${group.key}`}
      >
        <View style={styles.statusGroupRowLeft}>
          <View style={docked ? styles.statusGroupLeadingVisualSlot : styles.activeGroupMark}>
            <StatusGroupLeadingVisual leading={group.leading} collapsed={collapsed} />
          </View>
          <View style={styles.statusGroupTitleGroup}>
            <Text
              style={[styles.statusGroupTitle, !docked && styles.activeGroupTitle]}
              numberOfLines={1}
            >
              {group.label}
            </Text>
          </View>
        </View>
      </Pressable>
    </View>
  );
}

/**
 * Both glyphs stay mounted; CSS swaps the status icon for the disclosure arrow on hover. A period
 * has no icon of its own, so its arrow always shows.
 */
function StatusGroupLeadingVisual({
  leading,
  collapsed,
}: {
  leading: SidebarWorkspaceGroup["leading"];
  collapsed: boolean;
}) {
  const Chevron = collapsed ? ThemedChevronRight : ThemedChevronDown;
  const chevron = <Chevron uniProps={mutedGroupIconProps} />;
  if (leading.kind === "period") return chevron;
  return (
    <>
      <View style={styles.statusGroupIconHideOnHover}>
        <StatusGroupIcon bucket={leading.bucket} />
      </View>
      <View style={styles.statusGroupChevronShowOnHover}>{chevron}</View>
    </>
  );
}

/** A status group's heading carries the same mark as the rows under it. */
function StatusGroupIcon({ bucket }: { bucket: StatusBucket }) {
  return <StatusMark state={bucket} surface="surfaceSidebar" />;
}

const StatusWorkspaceRow = memo(function StatusWorkspaceRow({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  shortcutNumber,
  showShortcutBadge,
  canPin,
  onToggleWorkspacePin,
  reserveIdleStatusIndicatorSpace = true,
  inStatusGroup = true,
  drag,
  isDragging = false,
  dragHandleProps,
}: {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  reserveIdleStatusIndicatorSpace?: boolean;
  /**
   * Whether the row sits under a status header rather than under Pinned. A pinned workspace
   * marks itself only in its status group; its copy under Pinned needs no marker.
   */
  inStatusGroup?: boolean;
  onWorkspacePress?: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const selected =
    activeWorkspaceSelection?.serverId === workspace.serverId &&
    activeWorkspaceSelection?.workspaceId === workspace.workspaceId;

  const handlePress = useCallback(() => {
    if (!workspace.serverId) return;
    navigateToWorkspace({ serverId: workspace.serverId, workspaceId: workspace.workspaceId });
  }, [workspace.serverId, workspace.workspaceId]);

  return (
    <StatusWorkspaceRowWithMenu
      workspace={workspace}
      hostBadge={hostBadge}
      projectName={projectName}
      projectIconDataUri={projectIconDataUri}
      selected={selected}
      shortcutNumber={shortcutNumber}
      showShortcutBadge={showShortcutBadge}
      canPin={canPin}
      onToggleWorkspacePin={onToggleWorkspacePin}
      reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
      inStatusGroup={inStatusGroup}
      onPress={handlePress}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
});

function StatusWorkspaceRowWithMenu({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  canPin,
  onToggleWorkspacePin,
  reserveIdleStatusIndicatorSpace = true,
  inStatusGroup = true,
  onPress,
  drag,
  isDragging = false,
  dragHandleProps,
}: {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  canPin: boolean;
  onToggleWorkspacePin: ToggleSidebarWorkspacePin;
  reserveIdleStatusIndicatorSpace?: boolean;
  /**
   * Whether the row sits under a status header rather than under Pinned. A pinned workspace
   * marks itself only in its status group; its copy under Pinned needs no marker.
   */
  inStatusGroup?: boolean;
  onPress: () => void;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [isHidingWorkspace, setIsHidingWorkspace] = useState(false);
  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const isArchiving = workspace.archivingAt !== null || isHidingWorkspace;

  const redirectAfterArchive = useCallback(() => {
    redirectIfArchivingActiveWorkspace({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
      activeWorkspaceSelection: selected
        ? { serverId: workspace.serverId, workspaceId: workspace.workspaceId }
        : null,
    });
  }, [selected, workspace]);

  const archiveController = useWorkspaceArchive({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    workspaceKind: workspace.workspaceKind,
    name: workspace.name,
    ...toWorktreeArchiveRisk(workspace),
    onArchiveStarted: redirectAfterArchive,
    onSetHiding: setIsHidingWorkspace,
  });

  const handleArchive = useCallback(() => {
    if (isArchiving) return;
    archiveController.archive();
  }, [archiveController, isArchiving]);

  const clipboard = useWorkspaceClipboardActions();
  const handleCopyPath = useCallback(() => {
    clipboard.copyPath(workspace);
  }, [clipboard, workspace]);

  const handleCopyBranchName = useCallback(() => {
    clipboard.copyBranchName(workspace);
  }, [clipboard, workspace]);

  const handleOpenRename = useCallback(() => setIsRenameOpen(true), []);
  const handleCloseRename = useCallback(() => setIsRenameOpen(false), []);
  const isPinned = workspace.pinnedAt != null;
  const handleTogglePin = useCallback(() => {
    onToggleWorkspacePin(workspace);
  }, [onToggleWorkspacePin, workspace]);
  const onTogglePin = canPin ? handleTogglePin : undefined;

  const archiveShortcutKeys = useShortcutKeys("archive-workspace");
  const { hasClearableAttention, canMarkUnread, clearAttention, markUnread } =
    useWorkspaceReadState({
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
    });
  const handleMarkAsRead = useCallback(() => {
    void clearAttention().catch((error) => {
      toast.error(error instanceof Error ? error.message : "Failed to mark thread as read");
    });
  }, [clearAttention, toast]);
  const handleMarkAsUnread = useCallback(() => {
    void markUnread().catch((error) => {
      toast.error(error instanceof Error ? error.message : "Failed to mark thread as unread");
    });
  }, [markUnread, toast]);

  useKeyboardActionHandler({
    handlerId: `workspace-archive-${workspace.workspaceKey}`,
    actions: ["workspace.archive"],
    enabled: selected && !isArchiving && !archiveController.archiveProtected,
    priority: 0,
    handle: () => {
      handleArchive();
      return true;
    },
  });

  return (
    <>
      <StatusWorkspaceRowInner
        workspace={workspace}
        hostBadge={hostBadge}
        projectName={projectName}
        projectIconDataUri={projectIconDataUri}
        selected={selected}
        shortcutNumber={shortcutNumber}
        showShortcutBadge={showShortcutBadge}
        onPress={onPress}
        isArchiving={isArchiving}
        archiveLabel={t("sidebar.workspace.actions.archive")}
        archiveStatus={isArchiving ? "pending" : "idle"}
        archivePendingLabel={t("sidebar.workspace.actions.archiving")}
        onArchive={handleArchive}
        onCopyBranchName={workspace.projectKind === "git" ? handleCopyBranchName : undefined}
        onCopyPath={handleCopyPath}
        onRename={handleOpenRename}
        onMarkAsRead={hasClearableAttention ? handleMarkAsRead : undefined}
        onMarkAsUnread={canMarkUnread ? handleMarkAsUnread : undefined}
        archiveShortcutKeys={selected ? archiveShortcutKeys : null}
        isPinned={isPinned}
        onTogglePin={onTogglePin}
        reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
        inStatusGroup={inStatusGroup}
        drag={drag}
        isDragging={isDragging}
        dragHandleProps={dragHandleProps}
      />
      <WorkspaceRenameModal
        visible={isRenameOpen}
        workspace={workspace}
        onClose={handleCloseRename}
        testID={`sidebar-workspace-rename-modal-${workspace.workspaceKey}`}
      />
    </>
  );
}

interface StatusWorkspaceRowInnerProps {
  workspace: SidebarWorkspaceEntry;
  hostBadge: HostBadgeModel | null;
  projectName: string;
  projectIconDataUri: string | null;
  selected: boolean;
  shortcutNumber: number | null;
  showShortcutBadge: boolean;
  onPress: () => void;
  isArchiving: boolean;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  onArchive?: () => void;
  onCopyBranchName?: () => void;
  onCopyPath?: () => void;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  archiveShortcutKeys?: ShortcutKey[][] | null;
  isPinned?: boolean;
  onTogglePin?: () => void;
  reserveIdleStatusIndicatorSpace?: boolean;
  /** False under Pinned; see `StatusWorkspaceRow`. */
  inStatusGroup?: boolean;
  drag?: () => void;
  isDragging?: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}

function StatusWorkspaceRowInner(props: StatusWorkspaceRowInnerProps) {
  if (props.drag) {
    return <DraggableStatusWorkspaceRowInner {...props} drag={props.drag} />;
  }
  return <StatusWorkspaceRowInnerContent {...props} />;
}

function DraggableStatusWorkspaceRowInner(
  props: StatusWorkspaceRowInnerProps & { drag: () => void },
) {
  const dragInteraction = useLongPressDragInteraction({
    pickup: useSidebarDragPickup(),
    drag: props.drag,
    menuController: null,
  });
  return <StatusWorkspaceRowInnerContent {...props} dragInteraction={dragInteraction} />;
}

function StatusWorkspaceRowInnerContent({
  workspace,
  hostBadge,
  projectName,
  projectIconDataUri,
  selected,
  shortcutNumber,
  showShortcutBadge,
  onPress,
  isArchiving,
  archiveLabel,
  archiveStatus = "idle",
  archivePendingLabel,
  onArchive,
  onCopyBranchName,
  onCopyPath,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  archiveShortcutKeys,
  isPinned,
  onTogglePin,
  reserveIdleStatusIndicatorSpace = true,
  inStatusGroup = true,
  isDragging = false,
  dragHandleProps,
  dragInteraction,
}: StatusWorkspaceRowInnerProps & {
  dragInteraction?: ReturnType<typeof useLongPressDragInteraction>;
}) {
  const isCompact = useIsCompactFormFactor();
  const isTouchPlatform = platformIsNative || isCompact;
  // The row frame never reports hover on touch layouts, so neither do the CSS hover styles.
  const vortonTouch = useVortonTouch();
  const hoverUnavailable = isTouchPlatform || vortonTouch;
  const [isPressed, setIsPressed] = useState(false);
  const trailing = useSidebarWorkspaceTrailing();
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};

  const isDesktop = !isTouchPlatform;
  const serviceSummary = isDesktop ? selectWorkspaceServiceSummary(workspace.scripts) : null;

  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const didLongPressRef = dragInteraction?.didLongPressRef;
  const startDragPress = dragInteraction?.handlePressIn;
  const moveDragPress = dragInteraction?.handleTouchMove;
  const endDragPress = dragInteraction?.handlePressOut;
  const handlePress = useCallback(() => {
    if (didLongPressRef?.current) {
      didLongPressRef.current = false;
      return;
    }
    if (isDragging) return;
    onPress();
  }, [didLongPressRef, isDragging, onPress]);
  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      setIsPressed(true);
      startDragPress?.(event);
    },
    [startDragPress],
  );
  const handlePressOut = useCallback(() => {
    setIsPressed(false);
    endDragPress?.();
  }, [endDragPress]);

  const showPinMarker = Boolean(isPinned) && inStatusGroup;
  // Null in a docked frame, whose rows stay as they are.
  const activeRowFrame = useActiveRowFrame();

  return (
    <SidebarWorkspaceRowFrame
      workspace={workspace}
      loading={isArchiving}
      isDragging={isDragging}
      showPinMarker={showPinMarker}
      // Indent one step under the Threads heading on standard themes, and another under each group.
      indentLevel={activeRowFrame && inStatusGroup ? 2 : 1}
    >
      {({ contextMenuOpen, onContextMenuOpenChange, indentLevel, rowInset }) => {
        const showShortcut = showShortcutBadge && shortcutNumber !== null;
        const {
          trailingPresentation,
          showKebab: showKebabInSlot,
          reserveMenuSpace,
          renderSlot,
        } = resolveTrailingActionVisibility({
          workspace,
          trailing,
          hasArchiveAction: Boolean(onArchive),
          isTouchPlatform: hoverUnavailable,
          showShortcut,
        });
        const workspaceRowStyle = getStatusWorkspaceRowStyle({
          frame: activeRowFrame ?? styles.workspaceRow,
          isPressed,
          selected,
          hoverable: !hoverUnavailable && !contextMenuOpen,
          isDragging,
        });
        const backdrop = getSidebarRowBackdrop({ isDragging, isPressed, selected });
        return (
          <View
            {...dragAttributes}
            {...dragHandleProps?.listeners}
            ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
            style={styles.workspaceRowContainer}
          >
            <SidebarWorkspaceContextMenu
              contextMenuOpen={contextMenuOpen}
              onContextMenuOpenChange={onContextMenuOpenChange}
              workspace={workspace}
              leadingProjectName={projectName}
              hostBadgeLabel={hostBadge?.label}
              serviceSummary={serviceSummary}
              workspaceKey={workspace.workspaceKey}
              onCopyPath={onCopyPath}
              onCopyBranchName={onCopyBranchName}
              onRename={onRename}
              onMarkAsRead={onMarkAsRead}
              onMarkAsUnread={onMarkAsUnread}
              onArchive={onArchive}
              archiveLabel={archiveLabel}
              archiveStatus={archiveStatus}
              archivePendingLabel={archivePendingLabel}
              archiveShortcutKeys={archiveShortcutKeys}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              openInFileManagerPath={workspace.workspaceDirectory}
              disabled={isArchiving}
              aria-selected={selected}
              accessibilityRole="button"
              accessibilityState={accessibilityState}
              style={[workspaceRowStyle, sidebarIndentStyle(indentLevel, rowInset)]}
              highlightStyle={styles.workspaceRowPressed}
              onPressIn={handlePressIn}
              onTouchMove={moveDragPress}
              onPressOut={handlePressOut}
              onPress={handlePress}
              testID={`sidebar-workspace-row-${workspace.workspaceKey}`}
            >
              {activeRowFrame ? (
                <ActiveRowContent
                  workspace={workspace}
                  selected={selected}
                  loading={isArchiving}
                  showPinMarker={showPinMarker}
                  shortcutNumber={showShortcut ? shortcutNumber : null}
                  backdrop={backdrop}
                  isPinned={isPinned}
                  onTogglePin={onTogglePin}
                  onCopyPath={onCopyPath}
                  onCopyBranchName={onCopyBranchName}
                  onRename={onRename}
                  onMarkAsRead={onMarkAsRead}
                  onMarkAsUnread={onMarkAsUnread}
                  onArchive={onArchive}
                  archiveLabel={archiveLabel}
                  archiveStatus={archiveStatus}
                  archivePendingLabel={archivePendingLabel}
                  archiveShortcutKeys={archiveShortcutKeys}
                />
              ) : (
                <SidebarWorkspaceRowContent
                  workspace={workspace}
                  hostBadge={hostBadge}
                  leadingProjectName={projectName}
                  leadingProjectIconDataUri={projectIconDataUri}
                  serviceSummary={serviceSummary}
                  backdrop={backdrop}
                  selected={selected}
                  isLoading={isArchiving}
                  shortcutNumber={shortcutNumber}
                  showShortcutBadge={showShortcutBadge}
                  reserveIdleStatusIndicatorSpace={reserveIdleStatusIndicatorSpace}
                >
                  {renderSlot ? (
                    <StatusWorkspaceActionSlot
                      backdrop={backdrop}
                      workspace={workspace}
                      trailing={trailing}
                      trailingPresentation={trailingPresentation}
                      showKebab={showKebabInSlot}
                      reserveMenuSpace={reserveMenuSpace}
                      showPinMarker={showPinMarker}
                      isPinned={isPinned}
                      onTogglePin={onTogglePin}
                      onCopyPath={onCopyPath}
                      onCopyBranchName={onCopyBranchName}
                      onRename={onRename}
                      onMarkAsRead={onMarkAsRead}
                      onMarkAsUnread={onMarkAsUnread}
                      onArchive={onArchive}
                      archiveLabel={archiveLabel}
                      archiveStatus={archiveStatus}
                      archivePendingLabel={archivePendingLabel}
                      archiveShortcutKeys={archiveShortcutKeys}
                    />
                  ) : null}
                </SidebarWorkspaceRowContent>
              )}
            </SidebarWorkspaceContextMenu>
          </View>
        );
      }}
    </SidebarWorkspaceRowFrame>
  );
}

function StatusWorkspaceActionSlot({
  workspace,
  backdrop,
  trailing,
  trailingPresentation,
  showKebab,
  reserveMenuSpace,
  showPinMarker,
  isPinned,
  onTogglePin,
  onCopyPath,
  onCopyBranchName,
  onRename,
  onMarkAsRead,
  onMarkAsUnread,
  onArchive,
  archiveLabel,
  archiveStatus,
  archivePendingLabel,
  archiveShortcutKeys,
}: {
  workspace: SidebarWorkspaceEntry;
  backdrop: SidebarSurfaceBackdrop;
  trailing: SidebarWorkspaceTrailing;
  trailingPresentation: SidebarWorkspaceTrailingPresentation;
  showKebab: boolean;
  reserveMenuSpace: boolean;
  showPinMarker: boolean;
  isPinned?: boolean;
  onTogglePin?: () => void;
  onCopyPath?: () => void;
  onCopyBranchName?: () => void;
  onRename?: () => void;
  onMarkAsRead?: () => void;
  onMarkAsUnread?: () => void;
  onArchive?: () => void;
  archiveLabel?: string;
  archiveStatus?: "idle" | "pending" | "success";
  archivePendingLabel?: string;
  archiveShortcutKeys?: ShortcutKey[][] | null;
}) {
  const sessionMenu = useWorkspaceSessionMenu(workspace.serverId, workspace.workspaceId);
  const kebab = useOpenKebabMenuVisibility(showKebab);
  return (
    <SidebarWorkspaceTrailingActionSlot>
      {sessionMenu.sheet}
      <SidebarWorkspaceTrailingActionBase presentation={trailingPresentation}>
        <SidebarWorkspaceTrailingContent workspace={workspace} trailing={trailing} />
      </SidebarWorkspaceTrailingActionBase>
      <SidebarWorkspaceTrailingDetails workspace={workspace} showPinMarker={showPinMarker} />
      <SidebarWorkspaceMenuReveal
        visible={kebab.showKebab}
        reserved={reserveMenuSpace}
        pinned={kebab.menuProps.open}
        backdrop={backdrop}
      >
        {kebab.showKebab && onArchive ? (
          <SidebarWorkspaceMenu
            {...sessionMenu}
            {...kebab.menuProps}
            backdrop={backdrop}
            workspaceKey={workspace.workspaceKey}
            serverId={workspace.serverId}
            workspaceId={workspace.workspaceId}
            workspaceLabels={workspace.labels}
            onCopyPath={onCopyPath}
            onCopyBranchName={onCopyBranchName}
            onRename={onRename}
            onMarkAsRead={onMarkAsRead}
            onMarkAsUnread={onMarkAsUnread}
            onArchive={onArchive}
            archiveLabel={archiveLabel}
            archiveStatus={archiveStatus}
            archivePendingLabel={archivePendingLabel}
            archiveShortcutKeys={archiveShortcutKeys}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
          />
        ) : null}
      </SidebarWorkspaceMenuReveal>
    </SidebarWorkspaceTrailingActionSlot>
  );
}

function getStatusWorkspaceRowStyle({
  frame,
  isPressed,
  selected,
  hoverable,
  isDragging,
}: {
  /** The row's own geometry, under its fills. */
  frame: StyleProp<ViewStyle>;
  isPressed: boolean;
  selected: boolean;
  hoverable: boolean;
  isDragging: boolean;
}) {
  // CSS hover outranks the base class, so the selected, dragging and pressed fills win by
  // leaving the hover fill out.
  return [
    frame,
    hoverable && !selected && !isDragging && !isPressed && styles.workspaceRowHoverable,
    selected && styles.sidebarRowSelected,
    isDragging && styles.workspaceRowDragging,
    isPressed && styles.workspaceRowPressed,
  ];
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  list: {
    flex: 1,
  },
  listContent: {
    // The enclosing panel owns adaptive insets, as it does for right-hand cards.
    // Keep status mode's Pinned/Workspaces boundary identical to project mode.
    paddingTop: 2,
    paddingBottom: theme.spacing[4],
  },
  pinnedSection: {
    marginBottom: theme.spacing[1],
  },
  // Matches `projectBlockExpanded` in sidebar-workspace-list.tsx. See the note there.
  statusGroupBlockExpanded: {
    paddingBottom: theme.spacing[3],
  },
  statusWorkspaceListContainer: {},
  // The standard themes' groups: headings and rows share one height, with the rows one step in.
  activeGroupExpanded: { paddingBottom: theme.spacing[2] },
  activeGroupRow: {
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
    userSelect: "none",
    ...hoverGroup(STATUS_GROUP_HOVER_GROUP),
  },
  activeGroupMark: { width: 16, flexShrink: 0, alignItems: "center", justifyContent: "center" },
  activeGroupTitle: { color: theme.colors.foregroundExtraMuted },
  statusGroupRow: {
    minHeight: density.rowHeight,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    marginBottom: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    userSelect: "none",
    ...hoverGroup(STATUS_GROUP_HOVER_GROUP),
  },
  statusGroupRowHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  statusGroupRowPressed: {
    backgroundColor: theme.colors.surface2,
  },
  statusGroupRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  statusGroupLeadingVisualSlot: {
    position: "relative",
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  statusGroupIconHideOnHover: groupHoverStyle(STATUS_GROUP_HOVER_GROUP, { display: "none" }),
  // Hidden on native and touch web, where the group shows its status icon at rest as before.
  statusGroupChevronShowOnHover: {
    display: "none",
    ...groupHoverStyle(STATUS_GROUP_HOVER_GROUP, { display: "flex" }),
  },
  statusGroupTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 0,
  },
  statusGroupTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: "400",
    minWidth: 0,
    flexShrink: 1,
  },
  workspaceRowContainer: {
    position: "relative",
    ...hoverGroup(SIDEBAR_WORKSPACE_HOVER_GROUP),
  },
  workspaceRow: {
    minHeight: density.rowHeight,
    marginBottom: theme.spacing[0.5],
    paddingVertical: theme.spacing[2],
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[2] + theme.spacing[0.5],
    borderRadius: theme.borderRadius.lg,
    flexDirection: "column",
    alignItems: "stretch",
    justifyContent: "flex-start",
    gap: theme.spacing[1],
    userSelect: "none",
  },
  // Publishes the row's surface so status rings and badge cutouts follow its CSS hover fill.
  workspaceRowHoverable: hoverSurface(
    theme.colors.surfaceSidebar,
    theme.colors.surfaceSidebarHover,
  ),
  workspaceRowPressed: {
    backgroundColor: theme.colors.surface2,
    ...rowSurface(theme.colors.surface2),
  },
  workspaceRowDragging: {
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    transform: [{ scale: 1.02 }],
    zIndex: 3,
    ...theme.shadow.md,
    ...rowSurface(theme.colors.surface2),
  },
  sidebarRowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
}));
