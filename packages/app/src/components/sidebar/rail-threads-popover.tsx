import { useBottomSheetModalInternal } from "@gorhom/bottom-sheet";
import { Portal } from "@gorhom/portal";
import { ChevronsRight, MessagesSquare } from "lucide-react-native";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TaskCardIcon } from "@/agent-stream/task-card-icon";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { getInterfaceScale } from "@/appearance/interface-zoom";
import { useIsDockedChrome } from "@/appearance/shape";
import { SidebarWorkspaceList } from "@/components/sidebar-workspace-list";
import { Button } from "@/components/ui/button";
import { FloatingSurface } from "@/components/ui/floating";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { FolderRow } from "@/folders-view/list/folder-row";
import { FolderThreadLine } from "@/folders-view/list/folder-thread-line";
import type { DirectoryMarks } from "@/folders-view/model/directory-mark";
import type { FolderRollup } from "@/folders-view/model/rollup";
import type {
  FolderTreeFolderNode,
  FolderTreeNode,
  FolderViewRow,
} from "@/folders-view/model/rows";
import type { FolderSidebarThread } from "@/folders-view/state/folder-view-threads";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { hasActiveOverlay, useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z, OverlayLayerProvider } from "@/lib/overlay-root";
import { hoverStyle, rowSurface } from "@/styles/hover";
import { LIST_ROW_HEIGHT, LIST_ROW_SPACING } from "@/styles/list-row-metrics";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { resolveSidebarProjectIconTargets } from "@/utils/sidebar-project-row-model";
import { sidebarContainerRowStyles } from "./container-row";
import { SIDEBAR_UNIFIED_ICON_STROKE } from "./icon-metrics";
import { SidebarCountBadge } from "./sidebar-count-badge";
import { SidebarInsetContext } from "./sidebar-separator";
import {
  SIDEBAR_EXPAND_NEEDS_ROOM,
  SidebarCanExpandContext,
  SidebarWidthContext,
} from "./sidebar-width";
import { useOpenThread } from "./thread-outline";
import { SidebarWorkspaceMetricsContext } from "./workspace-row-budget";

const SELECTED_STATE = { selected: true } as const;
const IDLE_STATE = { selected: false } as const;
const RAIL_ICON_SIZE = ICON_SIZE.md;
const PANEL_MAX_HEIGHT = 560;
const PANEL_MIN_HEIGHT = 140;
const HEADER_ICON = <TaskCardIcon kind="messages" sidebar />;
const ROWS_PER_FRAME = 12;
const MORE_ROWS = 40;
const END_MARGIN = 400;
const ROW_HEIGHT = 28;
const ROW_SPACE = LIST_ROW_HEIGHT + LIST_ROW_SPACING;
const EMPTY_GROUPS: never[] = [];
const EMPTY_SHORTCUTS = new Map<string, number>();

const ThemedMessagesSquare = withUnistyles(MessagesSquare);
const mutedColor = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});
const selectedColor = (theme: Theme) => ({
  color: theme.colors.foreground,
  strokeWidth: theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE,
});

export interface RailThreadsFolderData {
  roots: readonly FolderTreeNode<FolderSidebarThread>[];
  rollups: ReadonlyMap<string, FolderRollup<SidebarStatusKeyState>>;
  marks: DirectoryMarks;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  placeNames: ReadonlyMap<string, string>;
}

function formatThreadsRailLabel(count: number): string {
  if (count <= 0) return "Threads";
  return `Threads · ${count} ${count === 1 ? "thread" : "threads"}`;
}

function countThreadsInNodes(nodes: readonly FolderTreeNode<FolderSidebarThread>[]): number {
  let total = 0;
  for (const node of nodes) {
    if (node.kind === "thread") {
      total += 1;
    } else {
      total += countThreadsInNodes(node.children);
    }
  }
  return total;
}

function initialCollapsedFolderIds(
  nodes: readonly FolderTreeNode<FolderSidebarThread>[],
): Set<string> {
  const collapsed = new Set<string>();
  const walk = (items: readonly FolderTreeNode<FolderSidebarThread>[]) => {
    for (const node of items) {
      if (node.kind !== "folder") continue;
      if (node.collapsed) collapsed.add(node.folder.id);
      walk(node.children);
    }
  };
  walk(nodes);
  return collapsed;
}

function flattenThreadsPopoverNodes(
  roots: readonly FolderTreeNode<FolderSidebarThread>[],
  collapsedIds: ReadonlySet<string>,
): FolderViewRow<FolderSidebarThread>[] {
  const rows: FolderViewRow<FolderSidebarThread>[] = [];
  const walk = (
    nodes: readonly FolderTreeNode<FolderSidebarThread>[],
    depth: number,
    under: string | null,
  ) => {
    for (const node of nodes) {
      if (node.kind === "folder") {
        const collapsed = collapsedIds.has(node.folder.id);
        rows.push({
          kind: "folder",
          key: node.key,
          depth,
          node: { ...node, collapsed },
        });
        if (!collapsed) walk(node.children, depth + 1, null);
        continue;
      }
      rows.push({ kind: "thread", key: node.key, depth, node, under });
    }
  };
  walk(roots, 0, null);
  return rows;
}

const PopoverFolderRow = memo(function PopoverFolderRow({
  node,
  depth,
  rollup,
  placeKey,
  placeName,
  onToggleFolder,
}: {
  node: FolderTreeFolderNode<FolderSidebarThread>;
  depth: number;
  rollup: FolderRollup<SidebarStatusKeyState> | undefined;
  placeKey: string | null;
  placeName: string;
  onToggleFolder: (folderId: string) => void;
}) {
  const folderId = node.folder.id;
  const onToggle = useCallback(() => onToggleFolder(folderId), [folderId, onToggleFolder]);
  return (
    <FolderRow
      folder={node.folder}
      isProject={false}
      collapsed={node.collapsed}
      hasChildren={node.children.length > 0}
      depth={depth}
      state={rollup?.state ?? null}
      threadCount={rollup?.threadCount ?? 0}
      summary={null}
      wantsYou={rollup?.wantsYou ?? false}
      placeKey={placeKey}
      placeName={placeName}
      onToggle={onToggle}
      newButton={null}
    />
  );
});

const PopoverThreadLine = memo(function PopoverThreadLine({
  thread,
  depth,
  placeKey,
  placeName,
  workspace,
  onNavigate,
}: {
  thread: FolderSidebarThread;
  depth: number;
  placeKey: string | null;
  placeName: string;
  workspace: SidebarWorkspaceEntry | undefined;
  onNavigate: () => void;
}) {
  const { serverId, workspaceId, row } = thread;
  const open = useOpenThread({ serverId, workspaceId });
  return (
    <FolderThreadLine
      serverId={serverId}
      workspaceId={workspaceId}
      open={open}
      row={row}
      indentLevel={depth}
      nested={depth > 0}
      placeKey={placeKey}
      placeName={placeName}
      workspace={workspace}
      onBeforeNavigate={onNavigate}
    />
  );
});

function FolderThreadsPopoverBody({
  folderData,
  tallest,
  onNavigate,
  onContentSizeChange,
}: {
  folderData: RailThreadsFolderData;
  tallest: number;
  onNavigate: () => void;
  onContentSizeChange: (width: number, height: number) => void;
}) {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() =>
    initialCollapsedFolderIds(folderData.roots),
  );
  const toggleFolder = useCallback((folderId: string) => {
    setCollapsedIds((previous) => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);
  const workspaceBySpaceKey = useMemo(() => {
    const map = new Map<string, SidebarWorkspaceEntry>();
    for (const entry of folderData.workspaceEntries.values()) {
      map.set(`${entry.serverId}:${entry.workspaceId}`, entry);
    }
    return map;
  }, [folderData.workspaceEntries]);
  const rows = useMemo(
    () => flattenThreadsPopoverNodes(folderData.roots, collapsedIds),
    [collapsedIds, folderData.roots],
  );
  const fill = Math.min(rows.length, Math.ceil(tallest / ROW_HEIGHT) + 1);
  const [drawn, setDrawn] = useState(ROWS_PER_FRAME);
  const filling = drawn < fill;
  useEffect(() => {
    if (!filling) return undefined;
    const frame = requestAnimationFrame(() => setDrawn(drawn + ROWS_PER_FRAME));
    return () => cancelAnimationFrame(frame);
  }, [drawn, filling]);
  const fillingStyle = useMemo(
    () => [styles.listContent, { minHeight: Math.min(fill * ROW_SPACE, tallest) }],
    [fill, tallest],
  );
  const drawMore = useCallback(
    () => setDrawn((count) => (count < rows.length ? count + MORE_ROWS : count)),
    [rows.length],
  );
  const drawMoreNearEnd = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
      const below = contentSize.height - contentOffset.y - layoutMeasurement.height;
      if (below <= END_MARGIN) drawMore();
    },
    [drawMore],
  );
  const contentSizeChanged = useCallback(
    (contentWidth: number, contentHeight: number) => {
      onContentSizeChange(contentWidth, contentHeight);
      if (!filling && contentHeight < tallest) drawMore();
    },
    [drawMore, filling, onContentSizeChange, tallest],
  );

  return (
    <ScrollView
      style={styles.list}
      contentContainerStyle={filling ? fillingStyle : styles.listContent}
      onContentSizeChange={contentSizeChanged}
      onScroll={drawMoreNearEnd}
      scrollEventThrottle={32}
      testID="sidebar-rail-threads-list"
    >
      {rows.length === 0 ? (
        <Text style={styles.empty} testID="sidebar-rail-threads-empty">
          No threads yet
        </Text>
      ) : (
        rows.slice(0, drawn).map((item) => {
          if (item.kind === "folder") {
            const { id } = item.node.folder;
            const placeKey = folderData.marks.folders.get(id) ?? null;
            const placeName = placeKey === null ? "" : (folderData.placeNames.get(placeKey) ?? "");
            return (
              <PopoverFolderRow
                key={item.key}
                node={item.node}
                depth={item.depth}
                rollup={folderData.rollups.get(id)}
                placeKey={placeKey}
                placeName={placeName}
                onToggleFolder={toggleFolder}
              />
            );
          }
          const { thread } = item.node;
          const placeKey = folderData.marks.threads.has(item.key) ? thread.directoryKey : null;
          const placeName = placeKey === null ? "" : (folderData.placeNames.get(placeKey) ?? "");
          const workspace = workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
          return (
            <PopoverThreadLine
              key={item.key}
              thread={thread}
              depth={item.depth}
              placeKey={placeKey}
              placeName={placeName}
              workspace={workspace}
              onNavigate={onNavigate}
            />
          );
        })
      )}
    </ScrollView>
  );
}

function ProjectThreadsPopoverBody({
  projects,
  workspaceEntries,
  onNavigate,
  onFocused,
  onContentSizeChange,
}: {
  projects: readonly SidebarProjectEntry[];
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  onNavigate: () => void;
  onFocused?: () => void;
  onContentSizeChange: (width: number, height: number) => void;
}) {
  const projectList = useMemo(() => [...projects], [projects]);
  const targets = useMemo(() => resolveSidebarProjectIconTargets(projectList), [projectList]);
  const pinned = useMemo(() => ({ pinnedChats: [], projects: projectList }), [projectList]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback(
    (key: string) =>
      setCollapsed((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    [],
  );
  if (projectList.length === 0) {
    return (
      <View style={styles.emptyWrap} testID="sidebar-rail-threads-list">
        <Text style={styles.empty} testID="sidebar-rail-threads-empty">
          No threads yet
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.list} testID="sidebar-rail-threads-list">
      <SidebarWorkspaceList
        onContentSizeChange={onContentSizeChange}
        workspaceGroups={EMPTY_GROUPS}
        projectIconTargets={targets}
        pinnedGroups={pinned}
        projects={projectList}
        hasProjectsBeforeFilter
        hasActiveProjectFilter={false}
        workspaceEntriesByKey={workspaceEntries}
        collapsedProjectKeys={collapsed}
        onToggleProjectCollapsed={toggle}
        shortcutIndexByWorkspaceKey={EMPTY_SHORTCUTS}
        groupMode="project"
        onWorkspacePress={onNavigate}
        rootFolders={false}
        onFocusElsewhere={onFocused}
      />
    </View>
  );
}

/**
 * Single Threads icon in the collapsed sidebar rail. Clicking opens an anchored floating
 * popover showing the Threads tree or project/workspace list so the user can switch threads
 * without expanding the full sidebar.
 */
export function SidebarRailThreadsPopover({
  folderData,
  projects,
  workspaceEntries,
  onExpand,
  onFocused,
}: {
  folderData?: RailThreadsFolderData;
  projects?: readonly SidebarProjectEntry[];
  workspaceEntries?: ReadonlyMap<string, SidebarWorkspaceEntry>;
  onExpand?: () => void;
  onFocused?: () => void;
}) {
  const docked = useIsDockedChrome();
  const bottomSheetInternal = useBottomSheetModalInternal(true);
  const rowMetrics = useContext(SidebarWorkspaceMetricsContext);
  const canExpand = useContext(SidebarCanExpandContext);
  const { width, height } = useWindowDimensions();

  const triggerRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const requestRef = useRef(0);
  const [anchor, setAnchor] = useState<{ x: number; y: number; centerY: number } | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const measureContent = useCallback((_w: number, h: number) => setContentHeight(h), []);

  const close = useCallback(() => {
    requestRef.current += 1;
    setAnchor(null);
  }, []);

  const toggle = useCallback(() => {
    if (anchor) {
      close();
      return;
    }
    const current = ++requestRef.current;
    if (triggerRef.current?.measureInWindow) {
      triggerRef.current.measureInWindow((x, y, w, h) => {
        if (current !== requestRef.current) return;
        const scale = getInterfaceScale();
        setAnchor({
          x: (x + w) / scale + 8,
          y: y / scale,
          centerY: (y + h / 2) / scale,
        });
      });
    } else if (isWeb) {
      const node = triggerRef.current as unknown as HTMLElement | null;
      const rect = node?.getBoundingClientRect?.();
      const scale = getInterfaceScale();
      setAnchor({
        x: (rect?.right ?? 56) / scale + 8,
        y: (rect?.top ?? 120) / scale,
        centerY: (rect ? rect.top + rect.height / 2 : 142) / scale,
      });
    } else {
      setAnchor({ x: 64, y: 120, centerY: 142 });
    }
  }, [anchor, close]);

  useEffect(() => close(), [width, height, close]);

  const handleOverlayKey = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        (triggerRef.current as unknown as HTMLElement | null)
          ?.querySelector<HTMLElement>('[role="button"], button')
          ?.focus();
        return true;
      }
      return false;
    },
    [close],
  );
  const setOverlayScope = useOverlayRegistration({
    active: isWeb && Boolean(anchor),
    layer: OVERLAY_Z.floating,
    onKeyDown: handleOverlayKey,
    focusBehavior: "none",
    keys: ["Escape"],
  });

  useEffect(() => {
    if (!isWeb || !anchor) return undefined;
    const onOutsidePointerDown = (event: Event) => {
      if (hasActiveOverlay()) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inside = (ref: typeof triggerRef) =>
        (ref.current as unknown as HTMLElement | null)?.contains(target);
      if (!inside(triggerRef) && !inside(contentRef)) close();
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointerDown);
    };
  }, [anchor, close]);

  const showInSidebar = useCallback(() => {
    close();
    onExpand?.();
  }, [close, onExpand]);

  const handleFocused = useCallback(() => {
    close();
    (onFocused ?? onExpand)?.();
  }, [close, onExpand, onFocused]);

  const count = useMemo(() => {
    if (folderData) return countThreadsInNodes(folderData.roots);
    if (projects) {
      return projects.reduce((sum, project) => sum + project.workspaces.length, 0);
    }
    return 0;
  }, [folderData, projects]);

  const open = Boolean(anchor);
  const label = formatThreadsRailLabel(count);
  const buttonStyle = useMemo(
    () => [
      styles.button,
      !open && styles.buttonHoverable,
      !open && styles.buttonTint,
      open && styles.buttonActive,
    ],
    [open],
  );

  const panelWidth = Math.min(360, width - 16);
  const chromeHeight = onExpand ? 104 : 60;
  const maxHeight = Math.min(PANEL_MAX_HEIGHT, height - 24);
  const panelHeight = Math.max(
    PANEL_MIN_HEIGHT,
    Math.min(
      maxHeight,
      contentHeight > 0 ? contentHeight + chromeHeight : Math.min(420, maxHeight),
    ),
  );
  const frame = useMemo(
    () => ({
      position: "absolute" as const,
      left: Math.max(8, Math.min(anchor?.x ?? 8, width - panelWidth - 8)),
      top: Math.max(8, Math.min(anchor?.y ?? 8, height - panelHeight - 8)),
    }),
    [anchor, height, panelHeight, panelWidth, width],
  );
  const tailStyle = useMemo(
    () => ({
      top: Math.max(16, Math.min((anchor?.centerY ?? 0) - frame.top - 5, panelHeight - 26)),
    }),
    [anchor?.centerY, frame.top, panelHeight],
  );

  const overlay = (
    <View ref={setOverlayScope} style={styles.overlay}>
      <FloatingSurface
        ref={contentRef}
        style={[styles.card, { width: panelWidth, height: panelHeight }]}
        frameStyle={frame}
        accessibilityRole="none"
        accessibilityLabel="Threads"
        testID="sidebar-rail-threads-panel"
      >
        <View testID="sidebar-rail-threads-tail" style={[styles.tail, tailStyle]} />
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {HEADER_ICON}
            <Text style={styles.headerTitle} numberOfLines={1}>
              Threads
            </Text>
          </View>
          {count > 0 ? (
            <SidebarCountBadge
              label={String(count)}
              accessibilityLabel={`${count} ${count === 1 ? "thread" : "threads"}`}
            />
          ) : null}
        </View>
        <OverlayLayerProvider layer={OVERLAY_Z.floating}>
          <SidebarWidthContext.Provider value={panelWidth - 16}>
            <SidebarInsetContext.Provider value={2}>
              <SidebarWorkspaceMetricsContext.Provider value={rowMetrics}>
                {folderData ? (
                  <FolderThreadsPopoverBody
                    folderData={folderData}
                    tallest={Math.max(PANEL_MIN_HEIGHT, maxHeight - chromeHeight)}
                    onNavigate={close}
                    onContentSizeChange={measureContent}
                  />
                ) : (
                  <ProjectThreadsPopoverBody
                    projects={projects ?? EMPTY_PROJECTS}
                    workspaceEntries={workspaceEntries ?? EMPTY_WORKSPACES}
                    onNavigate={close}
                    onFocused={handleFocused}
                    onContentSizeChange={measureContent}
                  />
                )}
              </SidebarWorkspaceMetricsContext.Provider>
            </SidebarInsetContext.Provider>
          </SidebarWidthContext.Provider>
        </OverlayLayerProvider>
        {onExpand ? (
          <Button
            variant="ghost"
            leftIcon={ChevronsRight}
            onPress={showInSidebar}
            disabled={!canExpand}
            testID="sidebar-rail-threads-show-in-sidebar"
          >
            {canExpand ? "Show threads in sidebar" : SIDEBAR_EXPAND_NEEDS_ROOM}
          </Button>
        ) : null}
      </FloatingSurface>
    </View>
  );

  let portalOverlay: ReactNode = null;
  if (anchor) {
    portalOverlay = isWeb ? (
      createPortal(overlay, getOverlayRoot())
    ) : (
      <Portal hostName={bottomSheetInternal?.hostName}>{overlay}</Portal>
    );
  }

  return (
    <View ref={triggerRef} collapsable={false}>
      <Tooltip delayDuration={300} enabledOnDesktop={!open} open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <PressHighlight
            style={buttonStyle}
            highlightStyle={sidebarContainerRowStyles.rowPressed}
            testID="sidebar-rail-threads"
            nativeID="sidebar-rail-threads"
            collapsable={false}
            accessible
            accessibilityLabel={label}
            accessibilityRole="button"
            accessibilityState={open ? SELECTED_STATE : IDLE_STATE}
            onPress={toggle}
          >
            {isWeb ? (
              <MessagesSquare
                size={RAIL_ICON_SIZE}
                strokeWidth={docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
                color="currentColor"
              />
            ) : (
              <ThemedMessagesSquare
                size={RAIL_ICON_SIZE}
                uniProps={open ? selectedColor : mutedColor}
              />
            )}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent
          side="right"
          align="center"
          offset={8}
          testID="sidebar-rail-threads-tooltip"
        >
          <Text style={styles.tooltipText}>{label}</Text>
        </TooltipContent>
      </Tooltip>
      {portalOverlay}
    </View>
  );
}

const EMPTY_PROJECTS: readonly SidebarProjectEntry[] = [];
const EMPTY_WORKSPACES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();

const styles = StyleSheet.create((theme) => ({
  button: {
    width: 44,
    height: 44,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  buttonHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
    ...rowSurface(theme.colors.surfaceSidebarHover),
  }),
  buttonTint: hoverStyle(
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  buttonActive: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
    _web: { color: theme.colors.foreground },
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  overlay: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: OVERLAY_Z.floating,
    pointerEvents: "box-none",
  },
  card: {
    padding: 8,
    gap: 6,
    borderRadius: theme.borderRadius["2xl"],
    borderWidth: 1,
    borderColor: theme.colors.popoverBorder,
    backgroundColor: theme.colors.popover,
    pointerEvents: "auto",
    ...theme.shadow.md,
  },
  tail: {
    position: "absolute",
    left: -5,
    width: 10,
    height: 10,
    backgroundColor: theme.colors.popover,
    borderColor: theme.colors.popoverBorder,
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    transform: [{ rotate: "45deg" }],
    pointerEvents: "none",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  headerTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
  },
  list: {
    flex: 1,
    minHeight: 0,
  },
  listContent: {
    paddingBottom: theme.spacing[1],
  },
  emptyWrap: {
    flex: 1,
    justifyContent: "center",
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
}));
