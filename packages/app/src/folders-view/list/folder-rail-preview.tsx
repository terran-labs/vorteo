import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  memo,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { createPortal } from "react-dom";
import { useBottomSheetModalInternal } from "@gorhom/bottom-sheet";
import { Portal } from "@gorhom/portal";
import { StyleSheet } from "react-native-unistyles";
import { ChevronsRight } from "lucide-react-native";
import { getInterfaceWindow, useWindowDimensions } from "@/appearance/interface-geometry";
import { getInterfaceScale } from "@/appearance/interface-zoom";
import { SidebarCountBadge } from "@/components/sidebar/sidebar-count-badge";
import { SidebarFolderIcon } from "@/components/sidebar/leading-slot";
import { useOpenThread } from "@/components/sidebar/thread-outline";
import { SidebarInsetContext } from "@/components/sidebar/sidebar-separator";
import {
  SIDEBAR_EXPAND_NEEDS_ROOM,
  SidebarCanExpandContext,
  SidebarWidthContext,
} from "@/components/sidebar/sidebar-width";
import { Button } from "@/components/ui/button";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  useHoverCardOpen,
} from "@/components/ui/hover-card";
import { useIsCompactFormFactor } from "@/constants/layout";
import { FloatingSurface } from "@/components/ui/floating";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import type { DirectoryMarks } from "@/folders-view/model/directory-mark";
import type { FolderRailEntry } from "@/folders-view/model/rail";
import type { FolderRollup } from "@/folders-view/model/rollup";
import type {
  FolderTreeFolderNode,
  FolderTreeNode,
  FolderViewRow,
} from "@/folders-view/model/rows";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useHoverSafeZone } from "@/hooks/use-hover-safe-zone";
import { hasActiveOverlay, useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OVERLAY_Z, OverlayLayerProvider } from "@/lib/overlay-root";
import { LIST_ROW_HEIGHT, LIST_ROW_SPACING } from "@/styles/list-row-metrics";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { useVortonTouch } from "@/vorton-touch";
import type { FolderSidebarThread } from "../state/folder-view-threads";
import { FolderPlaceIcon, FolderRow } from "./folder-row";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";
import { FolderThreadLine } from "./folder-thread-line";

export interface FolderRailPreviewData {
  folders: ReadonlyMap<string, FolderTreeFolderNode<FolderSidebarThread>>;
  rollups: ReadonlyMap<string, FolderRollup<SidebarStatusKeyState>>;
  marks: DirectoryMarks;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  placeNames: ReadonlyMap<string, string>;
}

export { useIsClassicTheme };

const FolderPreviewContext = createContext<FolderRailPreviewData | null>(null);

/**
 * What the folder previews show, for the list or rail inside. It is new on every thread update, so
 * only an open preview reads it: a row or tile handed it as a prop would draw for each of them.
 */
export function FolderPreviewProvider({
  folders,
  rollups,
  marks,
  workspaceEntries,
  placeNames,
  children,
}: FolderRailPreviewData & { children: ReactNode }) {
  const previewData = useMemo(
    () => ({ folders, rollups, marks, workspaceEntries, placeNames }),
    [folders, marks, placeNames, rollups, workspaceEntries],
  );
  return <FolderPreviewContext value={previewData}>{children}</FolderPreviewContext>;
}

/** Reads an open preview's folder. Drawn outside the preview's portal, which ends the context. */
function OpenFolderPreview({
  folderId,
  children,
}: {
  folderId: string;
  children: (preview: {
    folder: FolderTreeFolderNode<FolderSidebarThread>;
    previewData: FolderRailPreviewData;
  }) => ReactNode;
}): ReactNode {
  const previewData = useContext(FolderPreviewContext);
  const folder = previewData?.folders.get(folderId);
  return previewData && folder ? children({ folder, previewData }) : null;
}

/**
 * Flattens one folder's children for the floating rail preview. The hovered top-level folder is
 * always shown expanded inside its preview; nested subfolders follow `collapsedIds`. Threads are
 * listed without the helpers they started.
 */
function flattenFolderPreviewChildren(
  root: FolderTreeFolderNode<FolderSidebarThread>,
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
      // A thread's helpers stay out of the preview: a lead with hundreds of them would bury the
      // folder's own contents. The thread's row still carries its count.
      rows.push({ kind: "thread", key: node.key, depth, node, under });
    }
  };
  walk(root.children, 0, null);
  return rows;
}

function initialNestedCollapsed(root: FolderTreeFolderNode<FolderSidebarThread>): Set<string> {
  const collapsed = new Set<string>();
  const walk = (nodes: readonly FolderTreeNode<FolderSidebarThread>[]) => {
    for (const node of nodes) {
      if (node.kind !== "folder") continue;
      if (node.collapsed) collapsed.add(node.folder.id);
      walk(node.children);
    }
  };
  walk(root.children);
  return collapsed;
}

function PreviewSubfolderRow({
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
      // Previews exist in floating frames only, where every row offers Focus and shows a plain count.
      summary={null}
      wantsYou={rollup?.wantsYou ?? false}
      placeKey={placeKey}
      placeName={placeName}
      onToggle={onToggle}
      newButton={null}
    />
  );
}

const PreviewThreadLine = memo(function PreviewThreadLine({
  thread,
  ...line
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
      indentLevel={line.depth}
      nested={line.depth > 0}
      placeKey={line.placeKey}
      placeName={line.placeName}
      workspace={line.workspace}
      onBeforeNavigate={line.onNavigate}
    />
  );
});

/** The lowest row, a thread's line. Enough of them fill the tallest preview, so it scrolls. */
const PREVIEW_ROW_HEIGHT = 28;
/** What a folder or thread row usually takes, to hold the preview's height while it fills. */
const PREVIEW_ROW_SPACE = LIST_ROW_HEIGHT + LIST_ROW_SPACING;
/**
 * Rows built in one frame. The mouse crosses many folders on its way, and one preview built in a
 * single piece would hold it up. Low priority is no way out: React drops such work and begins
 * again on every store update, so a card would take seconds while a thread writes.
 */
const PREVIEW_ROWS_PER_FRAME = 4;
const MORE_PREVIEW_ROWS = 40;
/** How near its end the list is, in pixels, when it draws more rows. */
const PREVIEW_END_MARGIN = 400;

function FolderRailPreviewBody({
  folder,
  previewData,
  width,
  tallest,
  onNavigate,
  onContentSizeChange,
}: {
  folder: FolderTreeFolderNode<FolderSidebarThread>;
  previewData: FolderRailPreviewData;
  width: number;
  /** How high the preview can get. It draws the rows that fill this, and more while scrolling. */
  tallest: number;
  onNavigate: () => void;
  onContentSizeChange: (width: number, height: number) => void;
}) {
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() =>
    initialNestedCollapsed(folder),
  );
  const toggleSubfolder = useCallback((folderId: string) => {
    setCollapsedIds((previous) => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);
  const workspaceBySpaceKey = useMemo(() => {
    const map = new Map<string, SidebarWorkspaceEntry>();
    for (const entry of previewData.workspaceEntries.values()) {
      map.set(`${entry.serverId}:${entry.workspaceId}`, entry);
    }
    return map;
  }, [previewData.workspaceEntries]);
  const rows = useMemo(
    () => flattenFolderPreviewChildren(folder, collapsedIds),
    [collapsedIds, folder],
  );

  const fill = Math.min(rows.length, Math.ceil(tallest / PREVIEW_ROW_HEIGHT) + 1);
  const [drawn, setDrawn] = useState(PREVIEW_ROWS_PER_FRAME);
  const filling = drawn < fill;
  useEffect(() => {
    if (!filling) return undefined;
    const frame = requestAnimationFrame(() => setDrawn(drawn + PREVIEW_ROWS_PER_FRAME));
    return () => cancelAnimationFrame(frame);
  }, [drawn, filling]);
  // Its height from the start, so the card neither grows nor moves while its rows come in.
  const fillingStyle = useMemo(
    () => [styles.listContent, { minHeight: Math.min(fill * PREVIEW_ROW_SPACE, tallest) }],
    [fill, tallest],
  );
  const drawMore = useCallback(
    () => setDrawn((count) => (count < rows.length ? count + MORE_PREVIEW_ROWS : count)),
    [rows.length],
  );
  const drawMoreNearEnd = useCallback(
    ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
      const below = contentSize.height - contentOffset.y - layoutMeasurement.height;
      if (below <= PREVIEW_END_MARGIN) drawMore();
    },
    [drawMore],
  );
  const contentSizeChanged = useCallback(
    (contentWidth: number, contentHeight: number) => {
      onContentSizeChange(contentWidth, contentHeight);
      // Without overflow nothing can be scrolled, so rows still missing would stay out of reach.
      if (!filling && contentHeight < tallest) drawMore();
    },
    [drawMore, filling, onContentSizeChange, tallest],
  );

  return (
    <SidebarWidthContext.Provider value={width}>
      <SidebarInsetContext.Provider value={2}>
        <ScrollView
          style={styles.list}
          contentContainerStyle={filling ? fillingStyle : styles.listContent}
          onContentSizeChange={contentSizeChanged}
          onScroll={drawMoreNearEnd}
          scrollEventThrottle={32}
          showsVerticalScrollIndicator={false}
          testID={`folder-rail-preview-list-${folder.folder.id}`}
        >
          {rows.length === 0 ? (
            <Text style={styles.empty} testID="folder-rail-preview-empty">
              Empty folder
            </Text>
          ) : (
            rows.slice(0, drawn).map((item) => {
              if (item.kind === "folder") {
                const { id } = item.node.folder;
                const placeKey = previewData.marks.folders.get(id) ?? null;
                const placeName =
                  placeKey === null ? "" : (previewData.placeNames.get(placeKey) ?? "");
                return (
                  <PreviewSubfolderRow
                    key={item.key}
                    node={item.node}
                    depth={item.depth}
                    rollup={previewData.rollups.get(id)}
                    placeKey={placeKey}
                    placeName={placeName}
                    onToggleFolder={toggleSubfolder}
                  />
                );
              }
              const { thread } = item.node;
              const placeKey = previewData.marks.threads.has(item.key) ? thread.directoryKey : null;
              const placeName =
                placeKey === null ? "" : (previewData.placeNames.get(placeKey) ?? "");
              const workspace = workspaceBySpaceKey.get(`${thread.serverId}:${thread.spaceId}`);
              return (
                <PreviewThreadLine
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
      </SidebarInsetContext.Provider>
    </SidebarWidthContext.Provider>
  );
}

const ROW_PREVIEW_WIDTH = 300;
const RAIL_PREVIEW_MAX_HEIGHT = 480;
function ignoreSize(): void {}
function ignoreNavigate(): void {}

/**
 * The same contents panel for a folder row in the expanded sidebar, in classic themes: hovering
 * a folder's name shows its subfolders and threads beside the row, and they can be pressed.
 */
export function FolderRowHoverCard({
  folderId,
  name,
  hasContents,
  disabled,
  children,
}: {
  folderId: string;
  name: string;
  /** False for an empty folder, which has nothing to show. */
  hasContents: boolean;
  /** Closes the panel and keeps it closed, as while the row's right-click menu is open. */
  disabled?: boolean;
  /** The folder's row. Optional only so the list can pass it as an element child. */
  children?: ReactElement;
}): ReactElement | null {
  const classic = useIsClassicTheme();
  const compact = useIsCompactFormFactor();
  const touch = useVortonTouch();
  if (!children) return null;
  // A narrow window has no room beside the sidebar.
  if (!isWeb || compact || !classic || !hasContents) return children;
  return (
    <HoverCard mouseOnly={touch} disabled={disabled}>
      <HoverCardTrigger>{children}</HoverCardTrigger>
      <FolderRowPreview folderId={folderId} name={name} />
    </HoverCard>
  );
}

function FolderRowPreview({ folderId, name }: { folderId: string; name: string }): ReactNode {
  if (!useHoverCardOpen()) return null;
  return (
    <OpenFolderPreview folderId={folderId}>
      {({ folder, previewData }) => (
        <HoverCardContent
          placement="right"
          accessibilityLabel={`${name} contents`}
          testID={`folder-row-preview-${folderId}`}
          style={styles.rowPreview}
        >
          <Text style={styles.rowPreviewTitle} numberOfLines={1}>
            {name}
          </Text>
          <FolderRailPreviewBody
            folder={folder}
            previewData={previewData}
            width={ROW_PREVIEW_WIDTH - 16}
            tallest={getInterfaceWindow().height}
            onNavigate={ignoreNavigate}
            onContentSizeChange={ignoreSize}
          />
        </HoverCardContent>
      )}
    </OpenFolderPreview>
  );
}

/**
 * Interactive floating flyout for a folder tile in the compact sidebar rail across classic themes.
 * Hovering reveals the folder's subfolders and clickable threads inside a borderless floating
 * panel with a cursor safe-zone bridge; clicking opens the folder in the expanded sidebar (or pins
 * the flyout when the window is too narrow to expand).
 */
export function FolderRailPreview({
  entry,
  icon,
  placeName,
  threadCount,
  onSelect,
}: {
  entry: FolderRailEntry;
  icon: ReactElement;
  placeName: string;
  threadCount: number;
  onSelect: (folderId: string) => void;
}) {
  const bottomSheetInternal = useBottomSheetModalInternal(true);
  const triggerRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const restoringFocus = useRef(false);
  const pinned = useRef(false);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; centerY: number } | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const measureContent = useCallback(
    (_width: number, height: number) => setContentHeight(height),
    [],
  );
  const touch = useVortonTouch();
  const canExpand = useContext(SidebarCanExpandContext);
  const { width, height } = useWindowDimensions();

  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const close = useCallback(() => {
    clear();
    request.current += 1;
    pinned.current = false;
    setAnchor(null);
  }, [clear]);
  const open = useCallback(() => {
    clear();
    const current = ++request.current;
    triggerRef.current?.measureInWindow((x, y, w, h) => {
      if (current === request.current) {
        setAnchor({
          x: (x + w) / getInterfaceScale() + 8,
          y: y / getInterfaceScale(),
          centerY: (y + h / 2) / getInterfaceScale(),
        });
      }
    });
  }, [clear]);
  const leave = useCallback(() => {
    clear();
    timer.current = setTimeout(() => {
      if (pinned.current || (isWeb && hasActiveOverlay())) return;
      if (isWeb) {
        const focused = document.activeElement;
        if (
          [triggerRef, contentRef].some((ref) =>
            (ref.current as unknown as HTMLElement | null)?.contains(focused),
          )
        ) {
          return;
        }
      }
      close();
    }, 250);
  }, [clear, close]);
  const enter = useCallback(() => {
    if (!touch && !restoringFocus.current) open();
  }, [touch, open]);

  useHoverSafeZone({
    enabled: Boolean(anchor) && !touch,
    triggerRef,
    contentRef,
    onEnterSafeZone: clear,
    onLeaveSafeZone: leave,
  });
  useEffect(() => clear, [clear]);
  useEffect(() => close(), [width, height, close]);

  const handleOverlayKey = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        restoringFocus.current = true;
        (triggerRef.current as unknown as HTMLElement | null)
          ?.querySelector<HTMLElement>("button")
          ?.focus();
        restoringFocus.current = false;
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
    const outside = (event: Event) => {
      if (hasActiveOverlay()) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      const contains = (ref: typeof triggerRef) =>
        (ref.current as unknown as HTMLElement | null)?.contains(target);
      if (!contains(triggerRef) && !contains(contentRef)) close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [anchor, close]);

  const selectFolder = useCallback(() => {
    close();
    onSelect(entry.folderId);
  }, [close, entry.folderId, onSelect]);
  const handleTilePress = useCallback(() => {
    if (!touch && canExpand) {
      selectFolder();
      return;
    }
    pinned.current = true;
    open();
  }, [canExpand, open, selectFolder, touch]);

  const headerIcon =
    entry.placeKey !== null && placeName.trim() !== "" ? (
      <FolderPlaceIcon placeKey={entry.placeKey} placeName={placeName} size={16} />
    ) : (
      <SidebarFolderIcon />
    );

  // Header (~36), footer (~40), padding & gaps (~34) around the scrollable list.
  const previewHeight = Math.min(
    RAIL_PREVIEW_MAX_HEIGHT,
    height - 24,
    contentHeight ? contentHeight + 114 : 320,
  );
  const previewWidth = Math.min(360, width - 16);
  const frame = useMemo(
    () => ({
      position: "absolute" as const,
      left: Math.max(8, Math.min(anchor?.x ?? 8, width - previewWidth - 8)),
      top: Math.max(8, Math.min(anchor?.y ?? 8, height - previewHeight - 8)),
    }),
    [anchor, width, height, previewWidth, previewHeight],
  );
  const tailStyle = {
    top: Math.max(16, Math.min((anchor?.centerY ?? 0) - frame.top - 5, previewHeight - 26)),
  };

  const overlay = (
    folder: FolderTreeFolderNode<FolderSidebarThread>,
    previewData: FolderRailPreviewData,
  ) => (
    <View ref={setOverlayScope} style={styles.overlay}>
      <FloatingSurface
        ref={contentRef}
        style={[styles.card, { width: previewWidth, height: previewHeight }]}
        frameStyle={frame}
        onPointerEnter={clear}
        onPointerLeave={leave}
        accessibilityRole="none"
        accessibilityLabel={`${entry.name} contents`}
        testID={`folder-rail-preview-${entry.folderId}`}
      >
        <View testID="folder-rail-tail" style={[styles.tail, tailStyle]} />
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            {headerIcon}
            <Text style={styles.headerTitle} numberOfLines={1}>
              {entry.name}
            </Text>
          </View>
          {threadCount > 0 ? (
            <SidebarCountBadge
              label={String(threadCount)}
              accessibilityLabel={String(threadCount)}
            />
          ) : null}
        </View>
        <OverlayLayerProvider layer={OVERLAY_Z.floating}>
          <FolderRailPreviewBody
            folder={folder}
            previewData={previewData}
            width={previewWidth - 16}
            tallest={RAIL_PREVIEW_MAX_HEIGHT}
            onNavigate={close}
            onContentSizeChange={measureContent}
          />
        </OverlayLayerProvider>
        <Button
          variant="ghost"
          leftIcon={ChevronsRight}
          onPress={selectFolder}
          disabled={!canExpand}
          testID="folder-rail-show-in-sidebar"
        >
          {canExpand ? "Show folder in sidebar" : SIDEBAR_EXPAND_NEEDS_ROOM}
        </Button>
      </FloatingSurface>
    </View>
  );

  return (
    <View ref={triggerRef} collapsable={false} onPointerEnter={enter} onPointerLeave={leave}>
      <Button
        variant="ghost"
        leftIcon={icon}
        accessibilityLabel={threadCount > 0 ? `${entry.name}, ${threadCount} threads` : entry.name}
        onPress={handleTilePress}
        onFocus={enter}
        style={styles.tile}
        testID={`folder-rail-${entry.folderId}`}
      />
      {anchor ? (
        <OpenFolderPreview folderId={entry.folderId}>
          {({ folder, previewData }) =>
            isWeb ? (
              createPortal(overlay(folder, previewData), getOverlayRoot())
            ) : (
              <Portal hostName={bottomSheetInternal?.hostName}>
                {overlay(folder, previewData)}
              </Portal>
            )
          }
        </OpenFolderPreview>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  tile: { width: 44, height: 44, paddingHorizontal: 0 },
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
  rowPreview: {
    width: ROW_PREVIEW_WIDTH,
    maxHeight: 420,
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.popover,
    borderWidth: theme.colors.popoverBorder === "transparent" ? 0 : 1,
    borderColor: theme.colors.popoverBorder,
  },
  rowPreviewTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1],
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
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[3],
  },
}));
