import { memo, useCallback, useMemo, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { PinOff } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { getThreadFolderLabel, THREAD_FOLDER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { resolveAgentLabel } from "@/agent-presentation";
import type {
  DraggableListDragHandleProps,
  DraggableRenderItemInfo,
} from "@/components/draggable-list.types";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { useOptionalToast } from "@/contexts/toast-context";
import { readSidebarViewMode, setSidebarViewMode } from "@/folders-view/directories/view-mode";
import { FolderPlaceIcon } from "@/folders-view/list/folder-row";
import { EDITS_PAUSED } from "@/folders-view/list/words";
import { setFolderPinnedPatch } from "@/folders-view/model/actions";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { isFolderSetupInFlight } from "@/folders-view/state/use-folder-setup";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import {
  useSidebarThreadPinController,
  type PinnedSidebarThread,
} from "@/hooks/use-sidebar-thread-pins";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { commitSidebarPatch } from "@/sidebar-state/local";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { hoverGroup, hoverStyle, revealOnGroupHover, rowSurface } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarContainerRowStyles } from "./container-row";
import { sidebarIndentStyle } from "./indent";
import { SidebarFolderIcon, SidebarLeadingSlot, SidebarPinIcon } from "./leading-slot";
import {
  folderPlace,
  groupPins,
  pinnedThreadPlaces,
  workspacePlace,
  type PinnedGroup,
} from "./pinned-groups";
import { SidebarDraggableList } from "./sidebar-draggable-list";
import { WorkspaceStatusIndicator } from "./sidebar-workspace-row-content";
import { sidebarTrailingActionStyles } from "./trailing-actions";
import { useSidebarActionSize } from "./use-sidebar-action-size";
import { useSidebarRowDensity } from "./use-sidebar-row-density";
import { PinnedThreadLine } from "./workspace-thread-rows";

const PINNED_ROW_HOVER_GROUP = "sidebar-pinned-row";
const FOLDER_ICON = <SidebarFolderIcon calm />;
const WORKSPACE_PIN_ICON = <SidebarPinIcon calm />;
const SELECTED_STATE = { selected: true } as const;
const PLACE_HEADING_LEVEL = isWeb ? ({ "aria-level": 3 } as object) : {};
const ThemedPinOff = withUnistyles(PinOff);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const UNPIN_ICON = <ThemedPinOff size={14} uniProps={mutedColor} />;

export interface PinnedFolderItem {
  id: string;
  name: string;
  createdAt: string;
}

/** A focused folder shows in the folder list only, so a press on one brings that list back. */
function showFolderList(): void {
  const view = useSidebarViewStore.getState();
  if (view.groupMode === "status") view.setGroupMode("project");
  if (readSidebarViewMode(useSidebarFolderStore.getState().sidebarViewMode) === "directory") {
    setSidebarViewMode("folders");
  }
}

function openFolder(folderId: string): void {
  showFolderList();
  useSidebarFocusStore.getState().setFocus({ target: { kind: "folder", folderId }, ancestors: [] });
}

/** Beside its row's button, never inside it. Shown on hover, and always where there is none. */
function UnpinButton({
  label,
  name,
  onPress,
  testID,
}: {
  label: string;
  /** What it unpins; a list of these buttons reads apart by it. */
  name: string;
  onPress: () => void;
  testID: string;
}) {
  const touch = useVortonTouch();
  const compact = useIsCompactFormFactor();
  const size = useSidebarActionSize();
  const alwaysShown = touch || compact || isNative;
  const style = useMemo(
    () => [sidebarTrailingActionStyles.kebab, size, !alwaysShown && styles.reveal],
    [alwaysShown, size],
  );
  return (
    <Tooltip enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${name}`}
          onPress={onPress}
          style={style}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          testID={testID}
        >
          <ThemedPinOff size={14} uniProps={mutedColor} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

const PinnedThreadRow = memo(function PinnedThreadRow({
  thread,
  indentLevel,
  onBeforeNavigate,
}: {
  thread: PinnedSidebarThread;
  indentLevel: number;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const togglePin = useSidebarThreadPinController();
  const { serverId, agentId } = thread;
  const unpin = useCallback(
    () => togglePin({ serverId, agentId, nextPinned: false }),
    [agentId, serverId, togglePin],
  );
  return (
    <View style={styles.row}>
      <View style={styles.rowMain}>
        <PinnedThreadLine
          thread={thread}
          indentLevel={indentLevel}
          onBeforeNavigate={onBeforeNavigate}
        />
      </View>
      <UnpinButton
        label={t("sidebar.threads.unpin")}
        name={resolveAgentLabel(thread.title) ?? t("sidebar.threads.untitled")}
        onPress={unpin}
        testID={`global-pinned-unpin-${agentId}`}
      />
    </View>
  );
});

/** Where a heading's place works: its project's badge, when all its pinned threads share one. */
function PlaceIcon({ group }: { group: PinnedGroup }) {
  if (group.project) {
    return (
      <FolderPlaceIcon
        placeKey={group.project.viewKey}
        placeName={group.project.name}
        size={group.pinned ? 16 : 12}
      />
    );
  }
  return group.place.kind === "workspace" ? WORKSPACE_PIN_ICON : FOLDER_ICON;
}

/** A pinned folder or workspace: a row to open, with its unpin button and, on right click, Unpin. */
function PinnedPlaceRow({
  group,
  name,
  selected,
  onPress,
  onLongPress,
  onUnpin,
  mark,
  testID,
  menuTestID,
}: {
  group: PinnedGroup;
  name: string;
  selected: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  onUnpin: () => void;
  mark?: ReactNode;
  testID: string;
  menuTestID: string;
}) {
  const { t } = useTranslation();
  const density = useSidebarRowDensity();
  const touch = useVortonTouch();
  const rowStyle = useMemo(
    () => [
      sidebarContainerRowStyles.row,
      styles.rowMain,
      density,
      sidebarIndentStyle(0),
      selected ? styles.rowSelected : !touch && styles.rowHoverable,
    ],
    [density, selected, touch],
  );
  return (
    <View style={styles.row}>
      {/* On a phone or tablet app a long press starts a drag, and the unpin button always shows. */}
      <ContextMenu>
        <ContextMenuTrigger
          enabledOnMobile={false}
          accessibilityRole="button"
          accessibilityLabel={name}
          accessibilityState={selected ? SELECTED_STATE : undefined}
          onPress={onPress}
          onLongPress={onLongPress}
          style={rowStyle}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          testID={testID}
        >
          <SidebarLeadingSlot chevron={null}>
            <PlaceIcon group={group} />
          </SidebarLeadingSlot>
          <Text
            style={[
              sidebarContainerRowStyles.title,
              selected ? styles.rowSelectedTitle : styles.rowTitle,
            ]}
            numberOfLines={1}
          >
            {name}
          </Text>
          {mark}
        </ContextMenuTrigger>
        <ContextMenuContent align="start" width={200} testID={menuTestID}>
          <ContextMenuItem leading={UNPIN_ICON} onSelect={onUnpin} testID={`${menuTestID}-unpin`}>
            {t("sidebar.workspace.actions.unpin")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <UnpinButton
        label={t("sidebar.workspace.actions.unpin")}
        name={name}
        onPress={onUnpin}
        testID={`global-pinned-unpin-${group.place.id}`}
      />
    </View>
  );
}

interface PlaceRowProps {
  group: PinnedGroup;
  name: string;
  onLongPress?: () => void;
}

function PinnedFolderRow({ group, name, onLongPress }: PlaceRowProps) {
  const toast = useOptionalToast();
  const folderId = group.place.id;
  const selected = useSidebarFocusStore(
    (state) => state.focus?.target.kind === "folder" && state.focus.target.folderId === folderId,
  );
  const open = useCallback(() => openFolder(folderId), [folderId]);
  const unpin = useCallback(() => {
    // The Host takes no folder edits while it sets the folders up.
    if (isFolderSetupInFlight()) {
      toast?.show(EDITS_PAUSED);
      return;
    }
    const tree = readTreeState(useSidebarFolderStore.getState());
    const patch = setFolderPinnedPatch(tree, { folderId, pinned: false });
    if (patch) commitSidebarPatch(patch);
  }, [folderId, toast]);
  return (
    <PinnedPlaceRow
      group={group}
      name={name}
      selected={selected}
      onPress={open}
      onLongPress={onLongPress}
      onUnpin={unpin}
      testID={`global-pinned-folder-${folderId}`}
      menuTestID={`global-pinned-folder-context-${folderId}`}
    />
  );
}

function PinnedWorkspaceRow({
  group,
  name,
  entry,
  onLongPress,
  onBeforeNavigate,
}: PlaceRowProps & { entry: SidebarWorkspaceEntry; onBeforeNavigate?: () => void }) {
  const togglePin = useSidebarWorkspacePinController();
  const open = useCallback(() => {
    onBeforeNavigate?.();
    navigateToWorkspace({ serverId: entry.serverId, workspaceId: entry.workspaceId });
  }, [entry.serverId, entry.workspaceId, onBeforeNavigate]);
  const unpin = useCallback(() => togglePin(entry), [entry, togglePin]);
  const mark = useMemo(
    () => (
      <WorkspaceStatusIndicator
        serverId={entry.serverId}
        workspaceId={entry.workspaceId}
        bucket={entry.statusBucket}
        factoryWorker={entry.factoryIssue !== undefined}
        reserveIdleSpace={false}
        explain
      />
    ),
    [entry.factoryIssue, entry.serverId, entry.statusBucket, entry.workspaceId],
  );
  return (
    <PinnedPlaceRow
      group={group}
      name={name}
      selected={false}
      onPress={open}
      onLongPress={onLongPress}
      onUnpin={unpin}
      mark={mark}
      testID={`global-pinned-workspace-${entry.workspaceKey}`}
      menuTestID={`global-pinned-workspace-context-${entry.workspaceKey}`}
    />
  );
}

/** Names the place of the pinned threads below it, when the place itself is not pinned. */
function PlaceHeading({ group, name, onLongPress }: PlaceRowProps) {
  const headingStyle = useMemo(() => [styles.heading, sidebarIndentStyle(0)], []);
  const testID = `global-pinned-place-${group.place.key}`;
  const content = (
    <>
      {group.project ? <PlaceIcon group={group} /> : null}
      <Text style={styles.headingText} numberOfLines={1}>
        {name}
      </Text>
    </>
  );
  // It opens nothing. Only a native drag starts with a press, so elsewhere it is plain text.
  if (!onLongPress) {
    return (
      <View
        {...PLACE_HEADING_LEVEL}
        accessibilityRole="header"
        accessibilityLabel={name}
        style={headingStyle}
        testID={testID}
      >
        {content}
      </View>
    );
  }
  return (
    <PressHighlight
      accessibilityRole="header"
      accessibilityLabel={name}
      onLongPress={onLongPress}
      style={headingStyle}
      highlightStyle={sidebarContainerRowStyles.rowPressed}
      testID={testID}
    >
      {content}
    </PressHighlight>
  );
}

/** The part of a group that is dragged. A pin's own button stays a button for a reader. */
function DragHandle({
  handle,
  children,
}: {
  handle: DraggableListDragHandleProps | undefined;
  children: ReactNode;
}) {
  const {
    role: _role,
    tabIndex: _tabIndex,
    "aria-roledescription": _description,
    ...attributes
  } = handle?.attributes ?? {};
  return (
    <View
      {...attributes}
      {...handle?.listeners}
      ref={handle?.setActivatorNodeRef as unknown as Ref<View>}
    >
      {children}
    </View>
  );
}

interface NamedGroup {
  group: PinnedGroup;
  name: string;
  entry: SidebarWorkspaceEntry | undefined;
}

function PinnedGroupRows({
  item: { group, name, entry },
  drag,
  dragHandleProps,
  showHeading,
  onBeforeNavigate,
}: {
  item: NamedGroup;
  drag: () => void;
  dragHandleProps?: DraggableListDragHandleProps;
  showHeading: boolean;
  onBeforeNavigate?: () => void;
}) {
  const onLongPress = isNative ? drag : undefined;
  let heading: ReactNode = null;
  if (!group.pinned) {
    heading = showHeading ? (
      <PlaceHeading group={group} name={name} onLongPress={onLongPress} />
    ) : null;
  } else if (entry) {
    heading = (
      <PinnedWorkspaceRow
        group={group}
        name={name}
        entry={entry}
        onLongPress={onLongPress}
        onBeforeNavigate={onBeforeNavigate}
      />
    );
  } else {
    heading = <PinnedFolderRow group={group} name={name} onLongPress={onLongPress} />;
  }
  return (
    <View testID={`global-pinned-group-${group.place.key}`}>
      {heading ? <DragHandle handle={dragHandleProps}>{heading}</DragHandle> : null}
      {group.threads.map((thread) => (
        <PinnedThreadRow
          key={thread.key}
          thread={thread}
          indentLevel={group.pinned ? 1 : 0}
          onBeforeNavigate={onBeforeNavigate}
        />
      ))}
    </View>
  );
}

function workspaceName(entry: SidebarWorkspaceEntry): string {
  return entry.title?.trim() || entry.workspaceDirectoryLabel || entry.projectName;
}

function useNamedGroups({
  folders,
  workspaces,
  threads,
}: {
  folders: readonly PinnedFolderItem[];
  workspaces: readonly SidebarWorkspaceEntry[];
  threads: readonly PinnedSidebarThread[];
}): NamedGroup[] {
  const { t } = useTranslation();
  const savedOrder = useSidebarOrderStore((state) => state.pinnedWorkspaceOrder);
  const filing = useSidebarFolderStore(
    useShallow((state) => ({
      treeFolders: state.treeFolders,
      treeArchived: state.treeArchived,
      folderForward: state.folderForward,
    })),
  );
  // Every message brings a thread new labels that say the same, so only the folder's is followed.
  const folderLabels = useSessionStore(
    useShallow((state) =>
      threads.map((thread) =>
        getThreadFolderLabel(state.sessions[thread.serverId]?.agents.get(thread.agentId)?.labels),
      ),
    ),
  );
  const top = t("sidebar.folders.dialogs.topLevel");
  return useMemo(() => {
    const folderLabelByKey = new Map(
      threads.map((thread, index) => [thread.key, folderLabels[index]]),
    );
    const entries = new Map(workspaces.map((entry) => [entry.workspaceKey, entry]));
    // A Host without folders keeps its threads in workspaces.
    const placeOf = filing.treeFolders
      ? pinnedThreadPlaces({
          threads,
          tree: readTreeState(filing),
          pinnedWorkspaces: entries,
          labelsOf: (thread) => {
            const label = folderLabelByKey.get(thread.key);
            return label === undefined ? null : { [THREAD_FOLDER_ID_LABEL]: label };
          },
        })
      : (thread: PinnedSidebarThread) => workspacePlace(thread.workspaceKey);
    const groups = groupPins({
      pinnedPlaces: [
        ...folders.map((folder) => folderPlace(folder.id)),
        ...workspaces.map((entry) => workspacePlace(entry.workspaceKey)),
      ],
      threads,
      placeOf,
      savedOrder,
    });
    return groups.map((group): NamedGroup => {
      const { kind, id } = group.place;
      if (kind === "folder") {
        return { group, name: filing.treeFolders?.[id]?.name ?? "", entry: undefined };
      }
      if (kind === "top") return { group, name: top, entry: undefined };
      const entry = entries.get(id) ?? group.threads[0]?.workspaceEntry;
      return { group, name: entry ? workspaceName(entry) : "", entry };
    });
  }, [filing, folderLabels, folders, savedOrder, threads, top, workspaces]);
}

const groupKey = (item: NamedGroup): string => item.group.place.key;

function saveGroupOrder(items: readonly NamedGroup[]): void {
  const { pinnedWorkspaceOrder, setPinnedWorkspaceOrder } = useSidebarOrderStore.getState();
  const change = { currentOrder: pinnedWorkspaceOrder, reorderedVisibleKeys: items.map(groupKey) };
  if (hasVisibleOrderChanged(change)) setPinnedWorkspaceOrder(mergeWithRemainder(change));
}

/** The pins under the places they live in. Dragging a place's heading moves it with its threads. */
export function PinnedGroups({
  folders,
  workspaces,
  threads,
  onBeforeNavigate,
}: {
  folders: readonly PinnedFolderItem[];
  workspaces: readonly SidebarWorkspaceEntry[];
  threads: readonly PinnedSidebarThread[];
  onBeforeNavigate?: () => void;
}) {
  const groups = useNamedGroups({ folders, workspaces, threads });
  // Threads outside every folder need no heading while nothing else is listed beside them.
  const showTop = groups.length > 1;
  const renderGroup = useCallback(
    ({ item, drag, dragHandleProps }: DraggableRenderItemInfo<NamedGroup>) => (
      <PinnedGroupRows
        item={item}
        drag={drag}
        dragHandleProps={dragHandleProps}
        showHeading={showTop || item.group.place.kind !== "top"}
        onBeforeNavigate={onBeforeNavigate}
      />
    ),
    [onBeforeNavigate, showTop],
  );
  return (
    <SidebarDraggableList
      testID="global-pinned-groups"
      data={groups}
      keyExtractor={groupKey}
      renderItem={renderGroup}
      onDragEnd={saveGroupOrder}
      scrollEnabled={false}
      useDragHandle
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    ...hoverGroup(PINNED_ROW_HOVER_GROUP),
  },
  rowMain: { flex: 1, minWidth: 0 },
  reveal: revealOnGroupHover(PINNED_ROW_HOVER_GROUP),
  heading: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minHeight: 24,
    paddingTop: theme.spacing[1],
    paddingRight: theme.spacing[2],
    userSelect: "none",
  },
  headingText: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  rowHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  rowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  rowTitle: { color: theme.colors.foregroundMuted },
  rowSelectedTitle: { color: theme.colors.foreground },
}));
