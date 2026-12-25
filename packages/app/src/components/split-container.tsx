import { findPaneById } from "@/stores/workspace-layout-store";
import { resolveExplorerSidebarDockSizes } from "@/components/explorer-sidebar-layout";
import { resolveExplorerSidebarWidth } from "@/components/explorer-sidebar-layout";
import { PortalHost } from "@gorhom/portal";
import { SharedWorkspaceToolbarContext } from "@/screens/workspace/shared-toolbar-context";
import { useWorkspaceTabDrag } from "./workspace-tab-drag-context";
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useWorkspaceShellMeasurement } from "@/hooks/use-responsive-sidebar";
import { useStableEvent } from "@/hooks/use-stable-event";
import { View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";

import { StyleSheet } from "react-native-unistyles";
import { ResizeHandle } from "@/components/resize-handle";
import { RetainedPanel } from "@/components/retained-panel";
import { hasMultipleVisiblePanes, splitNodeContainsPane } from "@/components/split-container-panes";
import { shouldFocusPaneFromEventTarget } from "@/components/split-container-pane-focus";
import {
  WindowChromeRegion,
  WindowChromeSafeArea,
  useOwnedWindowChromeInset,
  useOwnedWindowChromeLeadingInset,
  useWindowChromeCorners,
  removeWindowChromeCorner,
  type WindowChromeCorners,
} from "@/utils/desktop-window";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import { type TabDropPreview } from "@/components/split-container-tab-drop-preview";
import { SplitDropZone, type SplitDropZoneHover } from "@/components/split-drop-zone";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspacePaneContentModel } from "@/screens/workspace/workspace-pane-content";
import { WorkspacePanelHost } from "@/screens/workspace/workspace-panel-host";
import {
  WorkspaceDesktopTabsRow,
  type WorkspaceDesktopTabRowItem,
} from "@/screens/workspace/workspace-desktop-tabs-row";
import {
  isDesktopSupportingCardTab,
  SupportingViewCards,
} from "@/screens/workspace/supporting-view-cards";
import { SupportingCardsContext } from "@/screens/workspace/supporting-cards-context";
import {
  SupportingCardGroup,
  resolveCardsAgentId,
  shouldShowSupportingCardGroup,
} from "@/screens/workspace/supporting-card-group";
import { resolveRequestedRightSidebarWidth, usePanelStore } from "@/stores/panel-store";
import { FLOATING_PANEL_INSET } from "@/styles/floating-panel";
import { useIsDockedChrome, useThemeDimension } from "@/appearance/shape";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  createDefaultLayout,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
  type SplitNode,
  type SplitPane,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { recordRenderProfileReasons, RenderProfile } from "@/utils/render-profiler";
import { isNative } from "@/constants/platform";

interface SplitContainerProps {
  layout: WorkspaceLayout;
  supportingCardsCollapsed?: boolean;
  onSupportingCardsVisibilityChange?: (visible: boolean) => void;
  renderMainHeader?: () => ReactNode;
  renderExplorerSidebarHeaderAction?: (visible: boolean) => ReactNode;
  workspaceKey: string;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  isWorkspaceFocused: boolean;
  uiTabs: WorkspaceTab[];
  hoveredCloseTabKey: string | null;
  setHoveredCloseTabKey: Dispatch<SetStateAction<string | null>>;
  closingTabIds: Set<string>;
  onNavigateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => Promise<void> | void;
  onCopyResumeCommand: (agentId: string) => Promise<void> | void;
  onCopyAgentId: (agentId: string) => Promise<void> | void;
  onCopyTerminalId: (terminalId: string) => Promise<void> | void;
  onCopyFilePath: (path: string) => Promise<void> | void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTabsToLeft: (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => Promise<void> | void;
  onCloseTabsToRight: (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => Promise<void> | void;
  onCloseOtherTabs: (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => Promise<void> | void;
  onCreateNewTab: (input: { paneId?: string }) => void;
  buildPaneContentModel: (input: {
    paneId: string;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  onFocusPane: (paneId: string) => void;
  onSplitPane: (input: {
    tabId: string;
    targetPaneId: string;
    position: "left" | "right" | "top" | "bottom";
  }) => void;
  onSplitPaneEmpty: (input: {
    targetPaneId: string;
    position: "left" | "right" | "top" | "bottom";
  }) => void;
  onMoveTabToPane: (tabId: string, toPaneId: string) => void;
  onSelectTabInPane: (paneId: string, tabId: string) => void;
  onResizeSplit: (groupId: string, sizes: number[]) => void;
  onReorderTabsInPane: (paneId: string, tabIds: string[]) => void;
}

interface SplitNodeViewProps extends Omit<
  SplitContainerProps,
  "layout" | "onMoveTabToPane" | "onSelectTabInPane"
> {
  node: SplitNode;
  uiTabs: WorkspaceTab[];
  focusedPaneId: string | null;
  activeDragTabId: string | null;
  showDropZones: boolean;
  dropPreview: SplitDropZoneHover | null;
  tabDropPreview: TabDropPreview | null;
  windowChromeCorners: WindowChromeCorners;
  maximizedPaneId: string | null;
  workspaceHasMultiplePanes: boolean;
  onTogglePaneMaximized: (paneId: string) => void;
}

interface SplitPaneViewProps extends Omit<
  SplitNodeViewProps,
  | "node"
  | "workspaceKey"
  | "focusedPaneId"
  | "activeDragTabId"
  | "showDropZones"
  | "dropPreview"
  | "onResizeSplit"
  | "windowChromeCorners"
> {
  pane: SplitPane;
  uiTabs: WorkspaceTab[];
  isFocused: boolean;
  activeDragTabId: string | null;
  showDropZones: boolean;
  dropPreview: SplitDropZoneHover | null;
  tabDropPreview: TabDropPreview | null;
}

const EMPTY_SPLIT_NODES: SplitNode[] = [];
const EMPTY_SPLIT_SIZES: number[] = [];
export function SplitContainer({
  layout,
  supportingCardsCollapsed,
  onSupportingCardsVisibilityChange,
  renderExplorerSidebarHeaderAction,
  renderMainHeader,
  workspaceKey,
  normalizedServerId,
  normalizedWorkspaceId,
  isWorkspaceFocused,
  uiTabs,
  hoveredCloseTabKey,
  setHoveredCloseTabKey,
  closingTabIds,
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
  buildPaneContentModel,
  onFocusPane,
  onSelectTabInPane,
  onSplitPane,
  onSplitPaneEmpty,
  onResizeSplit,
  onReorderTabsInPane,
}: SplitContainerProps) {
  const inheritedWindowChromeCorners = useWindowChromeCorners();
  // The browser's own buttons, when its title bar is hidden; the desktop app reserves a strip.
  const topRightWindowInset = useOwnedWindowChromeInset("top-right");
  // The browser's buttons on the left and the window-level sidebar toggle beside them, when the
  // sidebar is closed. Only the top-left pane's tab row reaches that corner.
  const topLeftWindowInset = useOwnedWindowChromeLeadingInset();
  const windowChromeCorners = "none";
  const { activeDragTabId, dropPreview, tabDropPreview } = useWorkspaceTabDrag();
  const [maximizedPane, setMaximizedPane] = useState<{
    workspaceKey: string;
    paneId: string;
  } | null>(null);
  const maximizedPaneId =
    maximizedPane?.workspaceKey === workspaceKey ? maximizedPane.paneId : null;
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );

  const explorerSidebarPane = findPaneById(layout.root, explorerSidebarPaneId ?? "");
  const mainRoot = useMemo(
    () => removePaneFromSplitTree(layout.root, explorerSidebarPaneId),
    [layout.root, explorerSidebarPaneId],
  );
  const workspaceHasMultiplePanes = Boolean(mainRoot && hasMultipleVisiblePanes(mainRoot));
  useEffect(() => {
    if (
      maximizedPaneId &&
      (!workspaceHasMultiplePanes || !mainRoot || !splitNodeContainsPane(mainRoot, maximizedPaneId))
    ) {
      setMaximizedPane(null);
    }
  }, [mainRoot, maximizedPaneId, workspaceHasMultiplePanes]);
  const handleTogglePaneMaximized = useCallback(
    (paneId: string) => {
      setMaximizedPane((current) =>
        current?.workspaceKey === workspaceKey && current.paneId === paneId
          ? null
          : { workspaceKey, paneId },
      );
    },
    [workspaceKey],
  );
  const renderedRoot = useMemo(() => mainRoot ?? createDefaultLayout().root, [mainRoot]);
  const globalRightSidebarWidth = usePanelStore((state) => state.rightSidebarWidth);
  const setRightSidebarWidth = usePanelStore((state) => state.setRightSidebarWidth);
  const legacyExplorerSidebarWidth = useWorkspaceLayoutStore(
    (state) => state.explorerSidebarWidthByWorkspace[workspaceKey],
  );
  const storedExplorerSidebarWidth = resolveRequestedRightSidebarWidth(
    globalRightSidebarWidth,
    legacyExplorerSidebarWidth,
  );
  const { workspaceShellWidth, handleWorkspaceShellLayout } = useWorkspaceShellMeasurement();
  const [previewExplorerSidebarWidth, setPreviewExplorerSidebarWidth] = useState<number | null>(
    null,
  );
  const requestedExplorerSidebarWidth = previewExplorerSidebarWidth ?? storedExplorerSidebarWidth;
  const explorerSidebarWidth = resolveExplorerSidebarWidth({
    requestedWidth: requestedExplorerSidebarWidth,
    containerWidth: workspaceShellWidth,
  });
  const explorerSidebarDockSizes = useMemo(
    () =>
      resolveExplorerSidebarDockSizes({
        requestedWidth: requestedExplorerSidebarWidth,
        containerWidth: workspaceShellWidth,
      }),
    [requestedExplorerSidebarWidth, workspaceShellWidth],
  );
  const hasExplorerSupportingTabs = useMemo(
    () =>
      Boolean(
        explorerSidebarPane &&
        deriveWorkspacePaneState({ pane: explorerSidebarPane, tabs: uiTabs }).tabs.some(
          ({ descriptor }) => isDesktopSupportingCardTab(descriptor),
        ),
      ),
    [explorerSidebarPane, uiTabs],
  );
  const supportingViewsVisible = Boolean(
    explorerSidebarPane && explorerSidebarPane.hidden !== true && hasExplorerSupportingTabs,
  );
  const focusedMainPane = mainRoot ? findPaneById(mainRoot, layout.focusedPaneId) : null;
  const focusedTarget = deriveWorkspacePaneState({
    pane: focusedMainPane,
    tabs: uiTabs,
  }).activeTab?.descriptor.target;
  const cardsAgentId = useCardsAgentId(focusedTarget, uiTabs);
  const cardHostName = `workspace-cards-${useId()}`;
  const renderExplorerSidebarDock = shouldShowSupportingCardGroup({
    collapsed: supportingCardsCollapsed,
    supportingViewsVisible,
    cardsAgentId,
  });
  useEffect(() => {
    onSupportingCardsVisibilityChange?.(renderExplorerSidebarDock);
  }, [onSupportingCardsVisibilityChange, renderExplorerSidebarDock]);
  const supportingCards = useMemo(
    () =>
      explorerSidebarPane ? (
        <SupportingViewCards
          pane={explorerSidebarPane}
          uiTabs={uiTabs}
          normalizedServerId={normalizedServerId}
          normalizedWorkspaceId={normalizedWorkspaceId}
          isWorkspaceFocused={isWorkspaceFocused}
          onSelectTab={onSelectTabInPane}
          buildPaneContentModel={buildPaneContentModel}
        />
      ) : null,
    [
      explorerSidebarPane,
      uiTabs,
      normalizedServerId,
      normalizedWorkspaceId,
      isWorkspaceFocused,
      onSelectTabInPane,
      buildPaneContentModel,
    ],
  );
  const supportingCardsValue = useMemo(
    () => ({
      agentId: cardsAgentId,
      // The focused conversation hosts every card while the sidebar is closed.
      hostName: cardHostName,
      cardsInline: !renderExplorerSidebarDock,
    }),
    [cardsAgentId, cardHostName, renderExplorerSidebarDock],
  );
  const docked = useIsDockedChrome();
  const { toolbarMenuHost, toolbarContext, sharedToolbarStyle, measureToolbar } =
    useSharedToolbarGeometry(
      docked,
      renderExplorerSidebarDock,
      explorerSidebarWidth,
      workspaceShellWidth,
      renderedRoot,
      maximizedPaneId,
      topRightWindowInset,
    );
  const leadingPaneId = maximizedPaneId ?? topLeftPane(renderedRoot);
  const leadingWindowInset = useMemo(
    () => ({ paneId: leadingPaneId, width: topLeftWindowInset }),
    [leadingPaneId, topLeftWindowInset],
  );
  const mainColumnWindowChromeCorners = renderExplorerSidebarDock
    ? removeWindowChromeCorner(inheritedWindowChromeCorners, "top-right")
    : inheritedWindowChromeCorners;
  // A camera cutout or status strip can cover the top of the window; the sidebar pads itself.
  const { top: topInset } = useSafeAreaInsets();
  const mainColumnStyle = useMemo(
    () => [
      styles.mainColumn,
      docked && styles.mainColumnDocked,
      topInset > 0 && { paddingTop: topInset + (docked ? 0 : FLOATING_PANEL_INSET + 1) },
    ],
    [docked, topInset],
  );
  const explorerSidebarDockStyle = useMemo(
    () => [
      styles.explorerSidebarDock,
      docked && styles.explorerSidebarDockDocked,
      // Docked, the column's own tone reaches the window's edge.
      topInset > 0 &&
        (docked ? { paddingTop: topInset } : { marginTop: topInset + FLOATING_PANEL_INSET + 1 }),
      // The width changes on every drag frame; keep it out of the shared stylesheet.
      inlineUnistylesStyle({
        width: docked ? explorerSidebarWidth : explorerSidebarWidth - FLOATING_PANEL_INSET * 2,
      }),
    ],
    [docked, explorerSidebarWidth, topInset],
  );
  const previewExplorerSidebarResize = useCallback(
    (_groupId: string, sizes: number[]) => {
      const nextRatio = sizes[1];
      if (nextRatio !== undefined) {
        setPreviewExplorerSidebarWidth(
          resolveExplorerSidebarWidth({
            requestedWidth: nextRatio * workspaceShellWidth,
            containerWidth: workspaceShellWidth,
          }),
        );
      }
    },
    [workspaceShellWidth],
  );
  const commitExplorerSidebarResize = useCallback(
    (_groupId: string, sizes: number[]) => {
      setPreviewExplorerSidebarWidth(null);
      const nextRatio = sizes[1];
      if (nextRatio !== undefined) {
        setRightSidebarWidth(
          resolveExplorerSidebarWidth({
            requestedWidth: nextRatio * workspaceShellWidth,
            containerWidth: workspaceShellWidth,
          }),
        );
      }
    },
    [setRightSidebarWidth, workspaceShellWidth],
  );
  const renderRoot = useMemo(() => wrapRootPaneForStableMount(renderedRoot), [renderedRoot]);
  const sidebarResizeHandle = useMemo(
    () =>
      renderExplorerSidebarDock ? (
        <ResizeHandle
          sidebar
          floating={!docked}
          testID="workspace-explorer-sidebar-resize-handle"
          direction="horizontal"
          hitAreaAlignment="end"
          groupId="explorer-sidebar"
          index={0}
          sizes={explorerSidebarDockSizes}
          containerSize={workspaceShellWidth}
          onPreviewResizeSplit={previewExplorerSidebarResize}
          onResizeSplit={commitExplorerSidebarResize}
        />
      ) : null,
    [
      renderExplorerSidebarDock,
      docked,
      explorerSidebarDockSizes,
      workspaceShellWidth,
      previewExplorerSidebarResize,
      commitExplorerSidebarResize,
    ],
  );

  return (
    <RenderProfile id="SplitContainer">
      <WorkspaceChromeProviders toolbar={toolbarContext} cards={supportingCardsValue}>
        <View style={styles.workspaceShell} onLayout={handleWorkspaceShellLayout}>
          <WindowChromeRegion corners={mainColumnWindowChromeCorners}>
            <LeadingWindowInsetContext.Provider value={leadingWindowInset}>
              <View style={mainColumnStyle}>
                {!renderRoot ? renderMainHeader?.() : null}
                {renderRoot ? (
                  <SplitNodeView
                    renderMainHeader={renderMainHeader}
                    node={renderRoot}
                    workspaceKey={workspaceKey}
                    uiTabs={uiTabs}
                    focusedPaneId={layout.focusedPaneId}
                    normalizedServerId={normalizedServerId}
                    normalizedWorkspaceId={normalizedWorkspaceId}
                    isWorkspaceFocused={isWorkspaceFocused}
                    hoveredCloseTabKey={hoveredCloseTabKey}
                    setHoveredCloseTabKey={setHoveredCloseTabKey}
                    closingTabIds={closingTabIds}
                    onNavigateTab={onNavigateTab}
                    onCloseTab={onCloseTab}
                    onCopyResumeCommand={onCopyResumeCommand}
                    onCopyAgentId={onCopyAgentId}
                    onCopyTerminalId={onCopyTerminalId}
                    onCopyFilePath={onCopyFilePath}
                    onReloadAgent={onReloadAgent}
                    onRenameTab={onRenameTab}
                    onCloseTabsToLeft={onCloseTabsToLeft}
                    onCloseTabsToRight={onCloseTabsToRight}
                    onCloseOtherTabs={onCloseOtherTabs}
                    onCreateNewTab={onCreateNewTab}
                    buildPaneContentModel={buildPaneContentModel}
                    onFocusPane={onFocusPane}
                    onSplitPane={onSplitPane}
                    onSplitPaneEmpty={onSplitPaneEmpty}
                    onResizeSplit={onResizeSplit}
                    onReorderTabsInPane={onReorderTabsInPane}
                    activeDragTabId={activeDragTabId}
                    showDropZones={activeDragTabId !== null}
                    dropPreview={dropPreview}
                    tabDropPreview={tabDropPreview}
                    windowChromeCorners={windowChromeCorners}
                    maximizedPaneId={maximizedPaneId}
                    workspaceHasMultiplePanes={workspaceHasMultiplePanes}
                    onTogglePaneMaximized={handleTogglePaneMaximized}
                  />
                ) : null}
              </View>
            </LeadingWindowInsetContext.Provider>
          </WindowChromeRegion>
          <SupportingCardGroup
            resizeHandle={sidebarResizeHandle}
            renderHeader={renderToolbarSpacer}
            visible={renderExplorerSidebarDock}
            supportingVisible={hasExplorerSupportingTabs}
            hostName={cardHostName}
            inline={Boolean(cardsAgentId) && !renderExplorerSidebarDock}
            style={explorerSidebarDockStyle}
          >
            {supportingCards}
          </SupportingCardGroup>
          <View
            style={sharedToolbarStyle}
            onLayout={measureToolbar}
            testID="workspace-shared-toolbar"
          >
            <PortalHost name={toolbarMenuHost} />
            <SharedToolbarActions
              renderActions={renderExplorerSidebarHeaderAction}
              visible={renderExplorerSidebarDock}
            />
          </View>
        </View>
      </WorkspaceChromeProviders>
    </RenderProfile>
  );
}

function SplitGroupChild({
  resizeFlex,
  index,
  hidden,
  children,
}: {
  resizeFlex: SharedValue<number[]>;
  index: number;
  hidden: boolean;
  children: ReactNode;
}) {
  const resizeStyle = useAnimatedStyle(() => ({
    flexGrow: resizeFlex.value[index] ?? 0,
  }));
  const childStyle = useMemo(
    () => [
      styles.groupChild,
      {
        flexShrink: hidden ? 0 : 1,
        flexBasis: 0,
        ...(hidden ? { width: 0, height: 0 } : {}),
      },
    ],
    [hidden],
  );
  return (
    <Animated.View
      style={[childStyle, resizeStyle]}
      testID={hidden ? "split-group-child-hidden" : "split-group-child"}
    >
      {children}
    </Animated.View>
  );
}

/**
 * Flex grow per child, renormalized so the visible ones always sum to 1.
 *
 * `sizes` are fractions, so a two-pane group is `[0.5, 0.5]`. Hiding one child drops the group's
 * total grow factor to 0.5, and CSS hands children that sum to less than 1 only that fraction of
 * the free space — the other half of the row is simply left empty. Renormalizing is what makes a
 * hidden pane give its space back instead of just going invisible. The stored `sizes` are never
 * touched, so unhiding restores the width the user dragged to.
 */
function resolveVisibleGroupFlex(
  children: SplitNode[],
  sizes: number[],
  maximizedPaneId: string | null,
): number[] {
  const visibleTotal = children.reduce(
    (total, child, index) =>
      isSplitNodeHiddenForPresentation(child, maximizedPaneId)
        ? total
        : total + (sizes[index] ?? 1),
    0,
  );
  if (visibleTotal <= 0) {
    return children.map(() => 0);
  }
  return children.map((child, index) =>
    isSplitNodeHiddenForPresentation(child, maximizedPaneId)
      ? 0
      : (sizes[index] ?? 1) / visibleTotal,
  );
}

function isSplitNodeHiddenForPresentation(
  node: SplitNode,
  maximizedPaneId: string | null,
): boolean {
  return (
    isSplitNodeHidden(node) ||
    Boolean(maximizedPaneId && !splitNodeContainsPane(node, maximizedPaneId))
  );
}

function isSplitNodeHidden(node: SplitNode): boolean {
  if (node.kind === "pane") {
    return node.pane.hidden === true;
  }
  return node.group.children.every(isSplitNodeHidden);
}

function SplitNodeView({
  node,
  renderMainHeader,
  workspaceKey,
  uiTabs,
  focusedPaneId,
  normalizedServerId,
  normalizedWorkspaceId,
  isWorkspaceFocused,
  hoveredCloseTabKey,
  setHoveredCloseTabKey,
  closingTabIds,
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
  buildPaneContentModel,
  onFocusPane,
  onSplitPane,
  onSplitPaneEmpty,
  onResizeSplit,
  onReorderTabsInPane,
  activeDragTabId,
  showDropZones,
  dropPreview,
  tabDropPreview,
  windowChromeCorners,
  maximizedPaneId,
  workspaceHasMultiplePanes,
  onTogglePaneMaximized,
}: SplitNodeViewProps) {
  const [groupContainerSize, setGroupContainerSize] = useState(0);
  const groupId = node.kind === "group" ? node.group.id : null;
  const groupDirection = node.kind === "group" ? node.group.direction : null;

  const storedGroupSizes = useWorkspaceLayoutStore((state) =>
    groupId ? state.splitSizesByWorkspace[workspaceKey]?.[groupId] : undefined,
  );
  const groupChildren = node.kind === "group" ? node.group.children : EMPTY_SPLIT_NODES;
  const groupSizes =
    storedGroupSizes ?? (node.kind === "group" ? node.group.sizes : EMPTY_SPLIT_SIZES);
  const visibleFlex = useMemo(
    () => resolveVisibleGroupFlex(groupChildren, groupSizes, maximizedPaneId),
    [groupChildren, groupSizes, maximizedPaneId],
  );
  const resizeFlex = useSharedValue(visibleFlex);
  useEffect(() => {
    resizeFlex.value = visibleFlex;
  }, [resizeFlex, visibleFlex]);
  const previewResizeSplit = useCallback(
    (_groupId: string, sizes: number[]) => {
      resizeFlex.value = resolveVisibleGroupFlex(groupChildren, sizes, maximizedPaneId);
    },
    [groupChildren, maximizedPaneId, resizeFlex],
  );
  const handleGroupLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const nextSize =
        groupDirection === "horizontal"
          ? event.nativeEvent.layout.width
          : event.nativeEvent.layout.height;
      setGroupContainerSize((current) => (current === nextSize ? current : nextSize));
    },
    [groupDirection],
  );

  const groupStyle = useMemo(
    () => [
      styles.group,
      groupDirection === "horizontal" ? styles.groupHorizontal : styles.groupVertical,
    ],
    [groupDirection],
  );

  if (node.kind === "pane") {
    return (
      <RetainedPanel
        active={node.pane.hidden !== true && (!maximizedPaneId || node.pane.id === maximizedPaneId)}
      >
        <WindowChromeRegion corners={windowChromeCorners}>
          <SplitPaneView
            renderMainHeader={renderMainHeader}
            pane={node.pane}
            uiTabs={uiTabs}
            isFocused={node.pane.id === focusedPaneId}
            normalizedServerId={normalizedServerId}
            normalizedWorkspaceId={normalizedWorkspaceId}
            isWorkspaceFocused={isWorkspaceFocused}
            hoveredCloseTabKey={hoveredCloseTabKey}
            setHoveredCloseTabKey={setHoveredCloseTabKey}
            closingTabIds={closingTabIds}
            onNavigateTab={onNavigateTab}
            onCloseTab={onCloseTab}
            onCopyResumeCommand={onCopyResumeCommand}
            onCopyAgentId={onCopyAgentId}
            onCopyTerminalId={onCopyTerminalId}
            onCopyFilePath={onCopyFilePath}
            onReloadAgent={onReloadAgent}
            onRenameTab={onRenameTab}
            onCloseTabsToLeft={onCloseTabsToLeft}
            onCloseTabsToRight={onCloseTabsToRight}
            onCloseOtherTabs={onCloseOtherTabs}
            onCreateNewTab={onCreateNewTab}
            buildPaneContentModel={buildPaneContentModel}
            onFocusPane={onFocusPane}
            onSplitPane={onSplitPane}
            onSplitPaneEmpty={onSplitPaneEmpty}
            onReorderTabsInPane={onReorderTabsInPane}
            activeDragTabId={activeDragTabId}
            showDropZones={showDropZones}
            dropPreview={dropPreview}
            tabDropPreview={tabDropPreview}
            maximizedPaneId={maximizedPaneId}
            workspaceHasMultiplePanes={workspaceHasMultiplePanes}
            onTogglePaneMaximized={onTogglePaneMaximized}
          />
        </WindowChromeRegion>
      </RetainedPanel>
    );
  }

  return (
    <View style={groupStyle} onLayout={handleGroupLayout}>
      {node.group.children.map((child, index) => (
        <Fragment key={getNodeKey(child)}>
          <SplitGroupChild
            resizeFlex={resizeFlex}
            index={index}
            hidden={isSplitNodeHiddenForPresentation(child, maximizedPaneId)}
          >
            <SplitNodeView
              renderMainHeader={
                index ===
                node.group.children.findIndex(
                  (candidate) => !isSplitNodeHiddenForPresentation(candidate, maximizedPaneId),
                )
                  ? renderMainHeader
                  : undefined
              }
              node={child}
              workspaceKey={workspaceKey}
              uiTabs={uiTabs}
              focusedPaneId={focusedPaneId}
              normalizedServerId={normalizedServerId}
              normalizedWorkspaceId={normalizedWorkspaceId}
              isWorkspaceFocused={isWorkspaceFocused}
              hoveredCloseTabKey={hoveredCloseTabKey}
              setHoveredCloseTabKey={setHoveredCloseTabKey}
              closingTabIds={closingTabIds}
              onNavigateTab={onNavigateTab}
              onCloseTab={onCloseTab}
              onCopyResumeCommand={onCopyResumeCommand}
              onCopyAgentId={onCopyAgentId}
              onCopyTerminalId={onCopyTerminalId}
              onCopyFilePath={onCopyFilePath}
              onReloadAgent={onReloadAgent}
              onRenameTab={onRenameTab}
              onCloseTabsToLeft={onCloseTabsToLeft}
              onCloseTabsToRight={onCloseTabsToRight}
              onCloseOtherTabs={onCloseOtherTabs}
              onCreateNewTab={onCreateNewTab}
              buildPaneContentModel={buildPaneContentModel}
              onFocusPane={onFocusPane}
              onSplitPane={onSplitPane}
              onSplitPaneEmpty={onSplitPaneEmpty}
              onResizeSplit={onResizeSplit}
              onReorderTabsInPane={onReorderTabsInPane}
              activeDragTabId={activeDragTabId}
              showDropZones={showDropZones}
              dropPreview={dropPreview}
              tabDropPreview={tabDropPreview}
              windowChromeCorners={windowChromeCorners}
              maximizedPaneId={maximizedPaneId}
              workspaceHasMultiplePanes={workspaceHasMultiplePanes}
              onTogglePaneMaximized={onTogglePaneMaximized}
            />
          </SplitGroupChild>
          {index < node.group.children.length - 1 &&
          !isSplitNodeHiddenForPresentation(child, maximizedPaneId) &&
          !isSplitNodeHiddenForPresentation(node.group.children[index + 1], maximizedPaneId) ? (
            <ResizeHandle
              testID="workspace-split-resize-handle"
              direction={node.group.direction}
              groupId={node.group.id}
              index={index}
              sizes={groupSizes}
              containerSize={groupContainerSize}
              onPreviewResizeSplit={previewResizeSplit}
              onResizeSplit={onResizeSplit}
            />
          ) : null}
        </Fragment>
      ))}
    </View>
  );
}

const SplitPaneView = memo(function SplitPaneView({
  pane,
  renderMainHeader,
  uiTabs,
  isFocused,
  normalizedServerId,
  normalizedWorkspaceId,
  isWorkspaceFocused,
  hoveredCloseTabKey,
  setHoveredCloseTabKey,
  closingTabIds,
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
  buildPaneContentModel,
  onFocusPane,
  onSplitPane: _onSplitPane,
  onSplitPaneEmpty,
  onReorderTabsInPane,
  activeDragTabId,
  showDropZones,
  dropPreview,
  tabDropPreview,
  maximizedPaneId,
  workspaceHasMultiplePanes,
  onTogglePaneMaximized,
}: SplitPaneViewProps) {
  recordRenderProfileReasons(`SplitPaneView:${pane.id}`, ["render"]);
  const paneRef = useRef<View | null>(null);
  const stableOnFocusPane = useStableEvent(onFocusPane);
  const paneState = useMemo(
    () =>
      deriveWorkspacePaneState({
        pane,
        tabs: uiTabs,
      }),
    [pane, uiTabs],
  );
  const paneTabs = useMemo(() => paneState.tabs.map((tab) => tab.descriptor), [paneState.tabs]);
  const activeTabDescriptor = paneState.activeTab?.descriptor ?? null;
  const desktopTabRowItems = useMemo<WorkspaceDesktopTabRowItem[]>(
    () =>
      paneTabs.map((tab) => ({
        tab,
        isActive: tab.key === activeTabDescriptor?.key,
        isCloseHovered: hoveredCloseTabKey === tab.key,
        isClosingTab: closingTabIds.has(tab.tabId),
      })),
    [activeTabDescriptor?.key, closingTabIds, hoveredCloseTabKey, paneTabs],
  );

  useEffect(() => {
    if (isNative) {
      return () => {};
    }

    const rawRef: unknown = paneRef.current;
    if (!(rawRef instanceof HTMLElement)) {
      return () => {};
    }
    const paneElement = rawRef;

    const handlePanePointerDown = (event: PointerEvent) => {
      if (!shouldFocusPaneFromEventTarget(event.target)) {
        return;
      }
      stableOnFocusPane(pane.id);
    };

    const handlePaneFocusIn = (event: FocusEvent) => {
      if (!shouldFocusPaneFromEventTarget(event.target)) {
        return;
      }
      stableOnFocusPane(pane.id);
    };

    paneElement.addEventListener("pointerdown", handlePanePointerDown, true);
    paneElement.addEventListener("focusin", handlePaneFocusIn, true);

    return () => {
      paneElement.removeEventListener("pointerdown", handlePanePointerDown, true);
      paneElement.removeEventListener("focusin", handlePaneFocusIn, true);
    };
  }, [stableOnFocusPane, pane.id]);

  const paneId = pane.id;
  const handleCloseTabsToLeft = useCallback(
    (tabId: string) => onCloseTabsToLeft(tabId, paneTabs),
    [onCloseTabsToLeft, paneTabs],
  );
  const handleCloseTabsToRight = useCallback(
    (tabId: string) => onCloseTabsToRight(tabId, paneTabs),
    [onCloseTabsToRight, paneTabs],
  );
  const handleCloseOtherTabs = useCallback(
    (tabId: string) => onCloseOtherTabs(tabId, paneTabs),
    [onCloseOtherTabs, paneTabs],
  );
  const handleReorderTabs = useCallback(
    (nextTabs: WorkspaceTabDescriptor[]) => {
      onReorderTabsInPane(
        paneId,
        nextTabs.map((tab) => tab.tabId),
      );
    },
    [onReorderTabsInPane, paneId],
  );
  const handleSplitRight = useCallback(
    () => onSplitPaneEmpty({ targetPaneId: paneId, position: "right" }),
    [onSplitPaneEmpty, paneId],
  );
  const handleSplitDown = useCallback(
    () => onSplitPaneEmpty({ targetPaneId: paneId, position: "bottom" }),
    [onSplitPaneEmpty, paneId],
  );
  const handleTogglePaneMaximized = useCallback(
    () => onTogglePaneMaximized(paneId),
    [onTogglePaneMaximized, paneId],
  );
  const leadingWindowInset = useContext(LeadingWindowInsetContext);
  const docked = useIsDockedChrome();
  return (
    <RenderProfile id={`SplitPaneView:${pane.id}`}>
      <View
        ref={paneRef}
        collapsable={false}
        style={styles.pane}
        testID={`workspace-pane-${pane.id}`}
      >
        <WindowChromeSafeArea
          placement="inline"
          leadingPadding={leadingWindowInset.paneId === pane.id ? leadingWindowInset.width : 0}
          style={docked ? [styles.paneTabs, styles.paneTabsDocked] : styles.paneTabs}
        >
          <TitlebarDragRegion />
          <WorkspaceDesktopTabsRow
            paneId={pane.id}
            isFocused={isFocused && isWorkspaceFocused}
            tabs={desktopTabRowItems}
            normalizedServerId={normalizedServerId}
            normalizedWorkspaceId={normalizedWorkspaceId}
            setHoveredCloseTabKey={setHoveredCloseTabKey}
            onNavigateTab={onNavigateTab}
            onCloseTab={onCloseTab}
            onCopyResumeCommand={onCopyResumeCommand}
            onCopyAgentId={onCopyAgentId}
            onCopyTerminalId={onCopyTerminalId}
            onCopyFilePath={onCopyFilePath}
            onReloadAgent={onReloadAgent}
            onRenameTab={onRenameTab}
            onCloseTabsToLeft={handleCloseTabsToLeft}
            onCloseTabsToRight={handleCloseTabsToRight}
            onCloseOtherTabs={handleCloseOtherTabs}
            onCreateNewTab={onCreateNewTab}
            onReorderTabs={handleReorderTabs}
            externalDndContext
            activeDragTabId={activeDragTabId}
            tabDropPreviewIndex={
              tabDropPreview?.paneId === pane.id ? tabDropPreview.indicatorIndex : null
            }
            showPaneSplitActions
            showPaneMaximizeAction={workspaceHasMultiplePanes}
            paneMaximized={paneId === maximizedPaneId}
            onTogglePaneMaximized={handleTogglePaneMaximized}
            onSplitRight={handleSplitRight}
            onSplitDown={handleSplitDown}
          />
        </WindowChromeSafeArea>

        {renderMainHeader?.()}
        <View style={styles.paneContent}>
          <WorkspacePanelHost
            paneId={pane.id}
            tabs={paneTabs}
            activeTabId={activeTabDescriptor?.tabId ?? null}
            normalizedServerId={normalizedServerId}
            normalizedWorkspaceId={normalizedWorkspaceId}
            isWorkspaceFocused={isWorkspaceFocused}
            isPaneFocused={isFocused}
            onFocusPane={stableOnFocusPane}
            buildPaneContentModel={buildPaneContentModel}
          />
          <SplitDropZone paneId={pane.id} active={showDropZones} preview={dropPreview} />
        </View>
      </View>
    </RenderProfile>
  );
});

function getNodeKey(node: SplitNode): string {
  if (node.kind === "pane") {
    return node.pane.id;
  }
  return node.group.id;
}

function wrapRootPaneForStableMount(node: SplitNode): SplitNode {
  if (node.kind === "group") {
    return node;
  }

  return {
    kind: "group",
    group: {
      id: `root:${node.pane.id}`,
      direction: "horizontal",
      children: [node],
      sizes: [1],
    },
  };
}

function removePaneFromSplitTree(node: SplitNode, paneId: string | null): SplitNode | null {
  if (!paneId) {
    return node;
  }
  if (node.kind === "pane") {
    return node.pane.id === paneId ? null : node;
  }

  const children = node.group.children.flatMap((child) => {
    const nextChild = removePaneFromSplitTree(child, paneId);
    return nextChild ? [nextChild] : [];
  });
  if (children.length === 0) {
    return null;
  }
  if (children.length === 1) {
    return children[0] ?? null;
  }
  return {
    kind: "group",
    group: {
      ...node.group,
      children,
      sizes: children.map(() => 1 / children.length),
    },
  };
}

/** Room the top-left pane's tab row leaves for what the window draws over that corner. */
const LeadingWindowInsetContext = createContext<{ paneId: string | null; width: number }>({
  paneId: null,
  width: 0,
});

function topLeftPane(node: SplitNode | null): string | null {
  if (!node || isSplitNodeHidden(node)) return null;
  if (node.kind === "pane") return node.pane.id;
  return topLeftPane(node.group.children.find((child) => !isSplitNodeHidden(child)) ?? null);
}

function topRightToolbarPane(node: SplitNode | null): string | null {
  if (!node || isSplitNodeHidden(node)) return null;
  if (node.kind === "pane") return node.pane.id;
  const children = node.group.children.filter((child) => !isSplitNodeHidden(child));
  return topRightToolbarPane(
    (node.group.direction === "horizontal" ? children.at(-1) : children[0]) ?? null,
  );
}

function useSharedToolbarGeometry(
  docked: boolean,
  renderExplorerSidebarDock: boolean,
  explorerSidebarWidth: number,
  workspaceShellWidth: number,
  root: SplitNode | null,
  maximizedPaneId: string | null,
  windowInset: number,
) {
  const paneId = maximizedPaneId ?? topRightToolbarPane(root);
  const toolbarMenuHost = `workspace-toolbar-${useId()}`;
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const measureToolbar = useCallback((event: LayoutChangeEvent) => {
    setToolbarWidth(event.nativeEvent.layout.width);
  }, []);
  const toolbarContext = useMemo(
    () => ({
      menuHost: toolbarMenuHost,
      paneId,
      reservedWidth: Math.max(
        0,
        toolbarWidth +
          FLOATING_PANEL_INSET +
          windowInset -
          (renderExplorerSidebarDock ? explorerSidebarWidth : 0),
      ),
    }),
    [
      toolbarMenuHost,
      toolbarWidth,
      windowInset,
      renderExplorerSidebarDock,
      explorerSidebarWidth,
      paneId,
    ],
  );
  const headerHeight = useThemeDimension("headerHeight");
  const { top: topInset } = useSafeAreaInsets();
  const sharedToolbarStyle = useMemo(
    () => [
      styles.sharedToolbar,
      {
        right: FLOATING_PANEL_INSET + windowInset,
        maxWidth: Math.max(80, workspaceShellWidth - 120 - windowInset),
        opacity: toolbarWidth > 0 ? 1 : 0,
      },
      // Docked: flush in the header row, above its 1px rule, in the tab row's tone.
      docked && [styles.sharedToolbarDocked, { right: windowInset, height: headerHeight - 1 }],
      topInset > 0 && { top: topInset + (docked ? 0 : FLOATING_PANEL_INSET) },
    ],
    [docked, headerHeight, workspaceShellWidth, toolbarWidth, windowInset, topInset],
  );
  return { toolbarMenuHost, toolbarContext, sharedToolbarStyle, measureToolbar };
}

function WorkspaceChromeProviders({
  toolbar,
  cards,
  children,
}: {
  toolbar: { menuHost: string; reservedWidth: number; paneId: string | null };
  cards: { agentId: string | null; hostName: string; cardsInline: boolean };
  children: ReactNode;
}) {
  return (
    <SharedWorkspaceToolbarContext.Provider value={toolbar}>
      <SupportingCardsContext.Provider value={cards}>{children}</SupportingCardsContext.Provider>
    </SharedWorkspaceToolbarContext.Provider>
  );
}

function SharedToolbarActions({
  renderActions,
  visible,
}: {
  renderActions?: (visible: boolean) => ReactNode;
  visible: boolean;
}) {
  return renderActions?.(visible);
}

/** A file or terminal tab has no cards of its own, so the column keeps the thread last looked at. */
function useCardsAgentId(
  focusedTarget: WorkspaceTab["target"] | undefined,
  uiTabs: WorkspaceTab[],
): string | null {
  const focusedAgentId = focusedTarget?.kind === "agent" ? focusedTarget.agentId : null;
  const [lastFocusedAgentId, setLastFocusedAgentId] = useState(focusedAgentId);
  if (focusedAgentId && focusedAgentId !== lastFocusedAgentId) {
    setLastFocusedAgentId(focusedAgentId);
  }
  const openAgentIds = useMemo(
    () => uiTabs.flatMap(({ target }) => (target.kind === "agent" ? [target.agentId] : [])),
    [uiTabs],
  );
  return resolveCardsAgentId({ focusedAgentId, lastFocusedAgentId, openAgentIds });
}

const renderToolbarSpacer = () => null;

const styles = StyleSheet.create((theme) => ({
  sharedToolbar: {
    position: "absolute",
    top: FLOATING_PANEL_INSET,
    right: FLOATING_PANEL_INSET,
    flexDirection: "row",
    alignItems: "center",
    // The ⋮ menu and the sidebar toggle touch, as the buttons atop the left sidebar do; framed
    // hairline buttons stay apart, as they do there.
    gap: theme.affordance === "hairline" ? 8 : 0,
    zIndex: 5,
    backgroundColor: theme.colors.surface0,
  },
  workspaceShell: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: "row",
  },
  mainColumn: {
    paddingTop: FLOATING_PANEL_INSET + 1,
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    minHeight: 0,
  },
  mainColumnDocked: {
    paddingTop: 0,
  },
  sharedToolbarDocked: {
    top: 0,
    backgroundColor: theme.colors.depthWorkspace,
  },
  explorerSidebarDock: {
    flexGrow: 0,
    flexBasis: "auto",
    flexShrink: 0,
    minWidth: 240 - FLOATING_PANEL_INSET * 2,
    minHeight: 0,
    margin: FLOATING_PANEL_INSET,
    marginTop: FLOATING_PANEL_INSET + 1,
    marginBottom: FLOATING_PANEL_INSET,
  },
  // Flush against the thread, closed by a 1px line.
  explorerSidebarDockDocked: {
    minWidth: 240,
    margin: 0,
    marginTop: 0,
    marginBottom: 0,
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.border,
    backgroundColor: theme.colors.depthThread,
  },
  group: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  groupHorizontal: {
    flexDirection: "row",
  },
  groupVertical: {
    flexDirection: "column",
  },
  groupChild: {
    flexBasis: 0,
    minWidth: 0,
    minHeight: 0,
  },
  pane: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
  },
  paneTabs: {
    zIndex: 2,
    position: "relative",
    minWidth: 0,
  },
  // The tab row takes the sidebar tone, closed by a 1px rule.
  paneTabsDocked: {
    backgroundColor: theme.colors.depthWorkspace,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  paneContent: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  dragOverlayChip: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.appearance ? theme.colors.popoverBorder : theme.colors.borderAccent,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    maxWidth: 200,
  },
  dragOverlayLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 1,
  },
}));
