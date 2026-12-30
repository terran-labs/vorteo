import { Fragment, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { resolveAgentLabel } from "@/agent-presentation";
import { useIsDockedChrome } from "@/appearance/shape";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { SIDEBAR_LEADING_HOVER_GROUP } from "@/components/sidebar/leading-slot";
import { ThreadOutlineRow, type ThreadRowDisclosure } from "@/components/sidebar/thread-outline";
import type { OpenThread } from "@/components/sidebar/thread-outline-model";
import { SystemHelpersMark } from "@/components/sidebar/system-helpers";
import { SidebarCountBadge } from "@/components/sidebar/sidebar-count-badge";
import {
  SidebarRowFullHeightActions,
  sidebarTrailingActionStyles,
} from "@/components/sidebar/trailing-actions";
import { WorkspaceThreadLine } from "@/components/sidebar/workspace-thread-rows";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SCRIM_FADE_WIDTH, TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import {
  WorkspaceHoverCard,
  type WorkspaceHoverThreadInfo,
} from "@/components/workspace-hover-card";
import { WorkspaceHoverCardContext } from "@/components/workspace-hover-card-scope";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";
import { useThreadPinState } from "@/hooks/use-sidebar-thread-pins";
import { useFolderThreadFoldStore } from "@/folders-view/state/thread-fold-store";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { useSidebarFocusAction } from "@/sidebar-focus/context";
import { SidebarFocusButton } from "@/sidebar-focus/focus-button";
import type { SidebarFocusTarget } from "@/sidebar-focus/model";
import {
  followRowSurface,
  framedHoverSurface,
  hoverGroup,
  revealOnGroupHover,
  rowSurface,
} from "@/styles/hover";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { WorkspaceThreadRow } from "@/utils/workspace-agent-activity";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";
import { useVortonTouch, VORTON_INLINE_PILL } from "@/vorton-touch";
import { FolderPlaceIcon } from "./folder-row";
import { useFolderThreadContextPages } from "./folder-thread-menu";
import { ThreadChecklistMark } from "./thread-checklist-mark";
import { useThreadRename } from "./thread-rename";

/** Row hover group: the thread's ⋮ actions menu reveals while the row is hovered or focused. */
const FOLDER_THREAD_ROW_HOVER_GROUP = "folder-thread-row";

/**
 * Set on a thread with something to fold out: the threads it started, with which it also focuses as
 * a folder does, or its system sub-agents alone, when it counts no threads.
 */
export interface FolderThreadParent {
  /** The thread's tree entry, which its fold and its focus are kept by. */
  threadKey: string;
  folded: boolean;
  /** The thread is the focused top of the list: it stays open and offers no Focus button. */
  focused: boolean;
  /** Every thread under it, at any depth, and how many of those need the owner or are working. */
  count: number;
  needYou: number;
  working: number;
}

/** The fold arrow a parent thread's leading mark swaps to on hover; null for any other thread. */
function useThreadFold(parent: FolderThreadParent | undefined): ThreadRowDisclosure | null {
  const { t } = useTranslation();
  const setFolded = useFolderThreadFoldStore((state) => state.setFolded);
  const threadKey = parent?.threadKey ?? null;
  const folded = parent?.folded === true;
  const focused = parent?.focused === true;
  const startedNone = parent?.count === 0;
  return useMemo(() => {
    if (threadKey === null || focused) return null;
    const show = startedNone ? "sidebar.threadFamily.showSystem" : "sidebar.threadFamily.show";
    const hide = startedNone ? "sidebar.threadFamily.hideSystem" : "sidebar.threadFamily.hide";
    return {
      chevron: folded ? "expand" : "collapse",
      onToggle: () => setFolded(threadKey, !folded),
      label: t(folded ? show : hide),
    };
  }, [focused, folded, setFolded, startedNone, t, threadKey]);
}

const COUNT_HIT_SLOP = 12;

/**
 * How many threads a thread started, on its own row. It says what they need on hover, and
 * pressing it folds them out or away, so a folded thread still shows what waits under it.
 */
function ThreadFamilyCount({
  parent,
  agentId,
  fold,
}: {
  parent: FolderThreadParent;
  agentId: string;
  fold: ThreadRowDisclosure | null;
}) {
  const { t } = useTranslation();
  const { count, needYou, working } = parent;
  const label = t("sidebar.threadFamily.started", { count });
  const parts: string[] = [];
  if (needYou > 0) parts.push(t("sidebar.threadFamily.needYou", { count: needYou }));
  if (working > 0) parts.push(t("sidebar.threadFamily.working", { count: working }));
  if (fold) parts.push(fold.label);
  const hint = useMemo(
    () => ({ label, description: parts.length > 0 ? parts.join(" · ") : undefined }),
    // The parts are built from these values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [label, needYou, working, fold?.label],
  );
  // The badge is the count alone; how many are working is in the hover.
  const badge = (
    <SidebarCountBadge
      label={String(count)}
      accessibilityLabel={label}
      hint={hint}
      testID={`folder-thread-count-${agentId}`}
    />
  );
  if (!fold) return badge;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={`${label}. ${fold.label}`}
      hitSlop={COUNT_HIT_SLOP}
      // Keeps the count its own size on touch layouts, centered on the row.
      dataSet={VORTON_INLINE_PILL}
      onPress={fold.onToggle}
      style={styles.countPress}
      highlightStyle={styles.countPressed}
      testID={`folder-thread-count-toggle-${agentId}`}
    >
      {badge}
    </PressHighlight>
  );
}

/** Focus for a parent thread, beside its ⋮ menu as a folder's is. */
function ThreadFocusButton({
  threadKey,
  agentId,
  name,
}: {
  threadKey: string;
  agentId: string;
  name: string;
}) {
  const target = useMemo<SidebarFocusTarget>(() => ({ kind: "thread", threadKey }), [threadKey]);
  const action = useSidebarFocusAction(target);
  if (!action) return null;
  return (
    <SidebarFocusButton name={name} onPress={action} testID={`folder-thread-focus-${agentId}`} />
  );
}

export interface FolderThreadMenuState {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface FolderThreadLineProps {
  serverId: string;
  /** The workspace the thread runs in. */
  workspaceId: string;
  /** The thread on screen, where it changes how this line is drawn. */
  open: OpenThread;
  row: WorkspaceThreadRow;
  pinned?: boolean;
  /** The drag has lifted this line, which closes its hover card in a docked frame. */
  isDragging?: boolean;
  indentLevel: number;
  placeKey: string | null;
  placeName: string;
  /** The workspace backing this thread, so hovering opens the rich WorkspaceHoverCard. */
  workspace?: SidebarWorkspaceEntry;
  onBeforeNavigate?: () => void;
  /** False where no folder or directory is above the line, which then has no tree line. */
  nested?: boolean;
  /** Present when threads are drawn under this one. */
  parent?: FolderThreadParent;
  /**
   * False where the line stands away from the threads under it, as in the Pinned section: it still
   * counts them, and nothing folds out.
   */
  foldsOut?: boolean;
  /** The line's hover-revealed ⋮ actions menu, given the title and lifted open state. */
  renderMenu?: (title: string, state: FolderThreadMenuState) => ReactNode;
  /** Optional shared right-click context menu matching the hover ⋮ menu. */
  renderContextMenu?: (title: string) => {
    content: ReactNode;
    width?: number;
  };
}

/** The right-click menu a thread line shares with its ⋮ menu. */
function useThreadContextMenu({
  title,
  workspace,
  renderContextMenu,
}: Pick<FolderThreadLineProps, "workspace" | "renderContextMenu"> & { title: string }) {
  const contextMenu = useMemo(
    () => (renderContextMenu ? renderContextMenu(title) : undefined),
    [renderContextMenu, title],
  );
  const pages = useFolderThreadContextPages(workspace);
  return useMemo(() => (contextMenu ? { ...contextMenu, pages } : undefined), [contextMenu, pages]);
}

/** A thread in the folder sidebar, drawn for the active theme's frame. */
export function FolderThreadLine(props: FolderThreadLineProps) {
  // The card describes a conversation in its Space, and a run has none; its line has a tooltip.
  const workspace = props.row.run === undefined ? props.workspace : undefined;
  return useIsDockedChrome() ? (
    <DockedFolderThreadLine {...props} workspace={workspace} />
  ) : (
    <FloatingFolderThreadLine {...props} workspace={workspace} />
  );
}

/** The Space's hover card with the thread's own title and state; a thread outside a Space has none. */
function ThreadHoverCard({
  row,
  title,
  isPinned,
  workspace,
  isDragging = false,
  disabled,
  children,
}: Pick<FolderThreadLineProps, "row" | "workspace" | "isDragging"> & {
  title: string;
  isPinned: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const thread = useMemo<WorkspaceHoverThreadInfo>(
    () => ({
      agentId: row.agentId,
      title,
      state: row.state,
      openQuestions: row.openQuestions,
      questionsSince: row.questionsSince,
      quotaResetsAt: row.quotaResetsAt,
      quotaProvider: row.quotaProvider,
      migratedFromDev: row.migratedFromDev,
      isPinned,
      finishedForStarter: row.finishedForStarter,
      resultSummary: row.resultSummary,
      starterNotice: row.starterNotice,
    }),
    [
      isPinned,
      row.agentId,
      row.finishedForStarter,
      row.migratedFromDev,
      row.openQuestions,
      row.questionsSince,
      row.quotaProvider,
      row.quotaResetsAt,
      row.resultSummary,
      row.starterNotice,
      row.state,
      title,
    ],
  );
  if (!workspace) return children;
  return (
    <WorkspaceHoverCard
      workspace={workspace}
      prHint={workspace.prHint}
      isDragging={isDragging}
      disabled={disabled}
      thread={thread}
    >
      {children}
    </WorkspaceHoverCard>
  );
}

/** Holds a line for double-click rename without adding a box around it. */
const RENAME_TARGET = { display: "contents" } as unknown as ViewStyle;

const CLOSED_MENU: FolderThreadMenuState = { open: false, onOpenChange: () => {} };

/**
 * The docked frame's thread line: its checklist progress, project icon and Move to folder control
 * always show beside it. They sit outside the line's button, so pressing one never opens the
 * thread. With thread rows as marks it is drawn as an outline row, as under a workspace.
 */
function DockedFolderThreadLine({
  serverId,
  workspaceId,
  open,
  row,
  pinned = false,
  isDragging,
  indentLevel,
  placeKey,
  placeName,
  workspace,
  nested = true,
  parent,
  onBeforeNavigate,
  renderMenu,
  renderContextMenu,
}: FolderThreadLineProps) {
  const { t } = useTranslation();
  const title = resolveAgentLabel(row.title) ?? t("sidebar.threads.untitled");
  const outlined = useLayoutSetting("sidebarRows") === "mark";
  const [menuOpen, setMenuOpen] = useState(false);
  const sharedMenu = useThreadContextMenu({ title, workspace, renderContextMenu });
  const contextMenu = useMemo(
    () => (sharedMenu ? { ...sharedMenu, onOpenChange: setMenuOpen } : undefined),
    [sharedMenu],
  );
  const compact = useIsCompactFormFactor();
  const hasHoverCard = isWeb && !compact && workspace !== undefined;
  const fold = useThreadFold(parent);
  const controls = (
    <Fragment>
      <ThreadChecklistMark serverId={serverId} agentId={row.agentId} />
      {placeKey === null ? null : (
        <FolderPlaceIcon placeKey={placeKey} placeName={placeName} size={12} />
      )}
      {parent && parent.count > 0 ? (
        <ThreadFocusButton threadKey={parent.threadKey} agentId={row.agentId} name={title} />
      ) : null}
      {renderMenu?.(title, CLOSED_MENU) ?? null}
    </Fragment>
  );
  const line = { serverId, row, indentLevel, onBeforeNavigate, contextMenu };
  const content = outlined ? (
    <DockedOutlinedThread
      {...line}
      workspaceId={workspaceId}
      open={open}
      nested={nested}
      fold={fold}
      familyFolded={parent?.folded === true && !parent.focused}
    >
      {controls}
    </DockedOutlinedThread>
  ) : (
    <View style={[styles.dockedRow, styles.leadingGroup]}>
      <View style={styles.line}>
        <WorkspaceThreadLine {...line} disclosure={fold} />
      </View>
      {controls}
    </View>
  );
  return (
    <ThreadHoverCard
      row={row}
      title={title}
      isPinned={pinned}
      workspace={workspace}
      isDragging={isDragging}
      disabled={menuOpen}
    >
      {/* A drag or the menu only closes the card. Were the line told it has none, it would swap in
          its own tooltip and replace the button under the pointer. */}
      <WorkspaceHoverCardContext.Provider value={hasHoverCard}>
        {content}
      </WorkspaceHoverCardContext.Provider>
    </ThreadHoverCard>
  );
}

/** The docked line as an outline row. */
function DockedOutlinedThread({
  workspaceId,
  open,
  nested,
  fold,
  familyFolded,
  children,
  ...line
}: Pick<
  FolderThreadLineProps,
  "serverId" | "workspaceId" | "open" | "row" | "indentLevel" | "onBeforeNavigate"
> & {
  contextMenu: ComponentProps<typeof WorkspaceThreadLine>["contextMenu"];
  nested: boolean;
  familyFolded: boolean;
  fold: ThreadRowDisclosure | null;
  /** The controls beside the line. */
  children: ReactNode;
}) {
  const { serverId, row, indentLevel, onBeforeNavigate } = line;
  return (
    <ThreadOutlineRow
      serverId={serverId}
      workspaceId={workspaceId}
      agentId={row.agentId}
      indentLevel={indentLevel}
      open={open}
      rail={nested}
      trailing={children}
      rowStyle={styles.leadingGroup}
      familyFolded={familyFolded}
      onBeforeNavigate={onBeforeNavigate}
    >
      {({ lit, disclosure }) => (
        <WorkspaceThreadLine {...line} lit={lit} disclosure={fold ?? disclosure} />
      )}
    </ThreadOutlineRow>
  );
}

/**
 * The floating frame's thread line: the existing sidebar's thread line, with its checklist progress
 * flush on the right edge and the ⋮ menu overlaid with a gradient scrim on hover (taking zero
 * layout space at rest). Hovering the row opens the full WorkspaceHoverCard merged with the
 * thread's own title and state.
 */
function FloatingFolderThreadLine({
  serverId,
  workspaceId,
  open,
  row,
  indentLevel,
  placeName,
  workspace,
  nested = true,
  parent,
  foldsOut = true,
  onBeforeNavigate,
  renderMenu,
  renderContextMenu,
}: FolderThreadLineProps) {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const fold = useThreadFold(foldsOut ? parent : undefined);
  const startedAny = parent !== undefined && parent.count > 0;
  const focusKey = startedAny ? parent.threadKey : null;
  const compact = useIsCompactFormFactor();
  const [menuOpen, setMenuOpen] = useState(false);
  const title = resolveAgentLabel(row.title) ?? t("sidebar.threads.untitled");
  const outlined = useLayoutSetting("sidebarRows") === "mark";
  const selected = open.agentId === row.agentId;
  const { isPinned } = useThreadPinState(serverId, row.agentId);
  const inlineMenu = touch || compact || isNative;
  let scrimBackdrop: SidebarSurfaceBackdrop = "surfaceSidebarHover";
  if (selected) {
    scrimBackdrop = "surfaceSidebarSelected";
  } else if (menuOpen) {
    scrimBackdrop = "surfaceSidebar";
  }
  const menuNode = useMemo(() => {
    const menu = renderMenu
      ? renderMenu(title, { open: menuOpen, onOpenChange: setMenuOpen })
      : null;
    // On touch layouts, keep only ⋮ visible on thread rows because Focus sits at the top of
    // FolderThreadMenu. Running graph runs use GraphRunMenu (Stop only), so keep their inline Focus.
    if (focusKey === null || (inlineMenu && menu !== null && row.run === undefined)) return menu;
    return (
      <>
        <ThreadFocusButton threadKey={focusKey} agentId={row.agentId} name={title} />
        {menu}
      </>
    );
  }, [focusKey, inlineMenu, menuOpen, renderMenu, row.agentId, row.run, title]);
  const contextMenu = useThreadContextMenu({ title, workspace, renderContextMenu });
  const inlineControls = useMemo(
    () => (
      <View
        style={[
          styles.trailingMarks,
          inlineMenu && sidebarTrailingActionStyles.rail,
          touch && sidebarTrailingActionStyles.railTouch,
        ]}
      >
        {startedAny ? (
          <ThreadFamilyCount parent={parent} agentId={row.agentId} fold={fold} />
        ) : null}
        <SystemHelpersMark serverId={serverId} agentId={row.agentId} fold={fold} />
        <ThreadChecklistMark serverId={serverId} agentId={row.agentId} />
        {inlineMenu ? menuNode : null}
      </View>
    ),
    [fold, inlineMenu, menuNode, parent, row.agentId, serverId, startedAny, touch],
  );
  const classic = useIsClassicTheme();
  const { ref: renameRef, dialog: renameDialog } = useThreadRename({
    serverId,
    agentId: row.agentId,
    title: resolveAgentLabel(row.title) ?? "",
    enabled: row.run === undefined,
  });
  const overlayMenu = useMemo(() => {
    if (inlineMenu || !menuNode) return null;
    // The classic themes lay the menu over one fade, so the mark it hovers above shows through
    // the fade's edge. Strata keeps a fade strip beside a solid rail.
    return (
      <View
        testID={`folder-thread-menu-reveal-${row.agentId}`}
        style={[styles.menuOverlay, !menuOpen && styles.kebabReveal]}
      >
        <TrailingActionScrim
          backdrop={scrimBackdrop}
          variant={classic ? "cover" : "fade"}
          testID="sidebar-menu-fade"
        />
        <View
          style={[
            styles.menuOverlayAction,
            classic ? styles.menuOverlayOverFade : styles.menuOverlaySolid(scrimBackdrop),
          ]}
        >
          <SidebarRowFullHeightActions>{menuNode}</SidebarRowFullHeightActions>
        </View>
      </View>
    );
  }, [classic, inlineMenu, menuNode, menuOpen, row.agentId, scrimBackdrop]);
  const rowStyle = useMemo(
    () => [
      styles.row,
      styles.rowGroup,
      indentLevel > 0 && sidebarIndentStyle(indentLevel, 0),
      !selected && styles.rowHoverable,
      selected && styles.rowSelected,
    ],
    [indentLevel, selected],
  );
  const line = {
    serverId,
    row,
    indentLevel,
    onBeforeNavigate,
    projectName: placeName || undefined,
    contextMenu,
  };
  const content = outlined ? (
    <ThreadOutlineRow
      serverId={serverId}
      workspaceId={workspaceId}
      agentId={row.agentId}
      indentLevel={indentLevel}
      open={open}
      rail={nested}
      trailing={inlineControls}
      overlay={overlayMenu}
      rowTestID={`folder-thread-row-${row.agentId}`}
      rowStyle={styles.rowGroup}
      familyFolded={parent?.folded === true && !parent.focused}
      onBeforeNavigate={onBeforeNavigate}
    >
      {({ lit, disclosure }) => (
        <View ref={renameRef} style={RENAME_TARGET}>
          <WorkspaceThreadLine {...line} lit={lit} disclosure={fold ?? disclosure} rowOwnsSurface />
        </View>
      )}
    </ThreadOutlineRow>
  ) : (
    <View testID={`folder-thread-row-${row.agentId}`} style={rowStyle}>
      <View ref={renameRef} style={styles.line}>
        <WorkspaceThreadLine
          {...line}
          indentLevel={0}
          selected={selected}
          disclosure={fold}
          rowOwnsSurface
        />
      </View>
      {inlineControls}
      {overlayMenu}
    </View>
  );
  return (
    <>
      <ThreadHoverCard
        row={row}
        title={title}
        isPinned={isPinned}
        workspace={workspace}
        disabled={menuOpen}
      >
        {content}
      </ThreadHoverCard>
      {renameDialog}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginBottom: theme.spacing[0.5],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    userSelect: "none",
  },
  // The leading group lets a parent thread's mark swap to its fold arrow while the row is hovered.
  rowGroup: hoverGroup([FOLDER_THREAD_ROW_HOVER_GROUP, SIDEBAR_LEADING_HOVER_GROUP]),
  leadingGroup: hoverGroup(SIDEBAR_LEADING_HOVER_GROUP),
  rowHoverable: framedHoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  rowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  trailingMarks: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  // Overlaid at the right edge with a smooth gradient scrim: takes zero layout space at rest.
  menuOverlay: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "stretch",
    zIndex: 1,
  },
  menuOverlayAction: {
    flexDirection: "row",
    alignItems: "stretch",
    justifyContent: "center",
    paddingRight: 0,
  },
  // Room for the fade to start before the first action.
  menuOverlayOverFade: { paddingLeft: SCRIM_FADE_WIDTH },
  menuOverlaySolid: (backdrop: SidebarSurfaceBackdrop) => followRowSurface(theme.colors[backdrop]),
  kebabReveal: revealOnGroupHover(FOLDER_THREAD_ROW_HOVER_GROUP),
  dockedRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  countPress: { borderRadius: theme.borderRadius.md, flexShrink: 0 },
  countPressed: { opacity: 0.6 },
  line: { flex: 1, minWidth: 0 },
}));
