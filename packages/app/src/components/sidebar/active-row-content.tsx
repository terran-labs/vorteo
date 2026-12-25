import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { Pin } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { SCRIM_FADE_WIDTH, TrailingActionScrim } from "@/components/ui/trailing-action-scrim";
import { DropdownMenuHint, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useAppSettings } from "@/hooks/use-settings";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import {
  OpenQuestionCountBadge,
  useWorkspaceOldestQuestion,
  useWorkspaceOpenQuestionCount,
} from "@/open-questions/workspace-count";
import { revealOnGroupHover } from "@/styles/hover";
import type { SidebarSurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import { WorkspaceChecklistProgress } from "@/task-checklist/workspace-progress";
import { agentStateWord, type SidebarStatusKeyState } from "@/utils/sidebar-agent-state";
import { useVortonTouch } from "@/vorton-touch";
import { WorkspaceLifecycleIndicators } from "@/workspace/lifecycle/indicators";
import { useWorkspaceSessionMenu } from "@/workspace/use-workspace-session-menu";
import { useWorkspaceStatusState } from "@/workspace-status/use-workspace-status-state";
import { SIDEBAR_WORKSPACE_HOVER_GROUP } from "./row-tone";
import { SidebarWorkspaceMenu, type SidebarWorkspaceMenuProps } from "./sidebar-workspace-menu";
import { SidebarWorkspaceShortcutBadge } from "./sidebar-workspace-row-content";
import { resolveSidebarWorkspacePrimaryLabel } from "./sidebar-workspace-title";
import { threadWantsYou } from "./thread-outline-model";
import { SidebarRowFullHeightActions, sidebarTrailingActionStyles } from "./trailing-actions";
import { useSidebarActionSize } from "./use-sidebar-action-size";
import { useSidebarRowDensity } from "./use-sidebar-row-density";
import { useSidebarWorkspaceBudget } from "./workspace-row-budget";
import {
  hasSidebarWorkspaceTrailing,
  SidebarWorkspaceTrailingContent,
  useSidebarWorkspaceTrailing,
} from "./workspace-trailing";

const ThemedPin = withUnistyles(Pin);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** The row's frame: a thread row's in the All list. Null in a docked frame, which keeps its own. */
export function useActiveRowFrame() {
  const docked = useIsDockedChrome();
  const density = useSidebarRowDensity();
  // Thread rows as marks stand without a gap between them.
  const flush = useLayoutSetting("sidebarRows") === "mark";
  return useMemo(
    () => (docked ? null : [styles.row, density, flush && styles.rowFlush]),
    [density, docked, flush],
  );
}

type ActiveRowMenuActions = Pick<
  SidebarWorkspaceMenuProps,
  | "onCopyPath"
  | "onCopyBranchName"
  | "onRename"
  | "onMarkAsRead"
  | "onMarkAsUnread"
  | "archiveLabel"
  | "archiveStatus"
  | "archivePendingLabel"
  | "archiveShortcutKeys"
  | "isPinned"
  | "onTogglePin"
> & { onArchive?: () => void };

interface ActiveRowContentProps extends ActiveRowMenuActions {
  workspace: SidebarWorkspaceEntry;
  selected: boolean;
  loading: boolean;
  showPinMarker: boolean;
  /** Set while the keyboard shortcut numbers show. */
  shortcutNumber: number | null;
  /** The row's surface at rest, which its mark knocks out of. */
  backdrop: SidebarSurfaceBackdrop;
}

/**
 * A row of the Active list on the standard themes, drawn as a thread's row in the All list: the
 * state's mark, the name, then only what waits for the owner and the checklist. What the row is,
 * such as protected or running on the Host, is in its hover card. Pointing at the row shows how
 * long it has been in its state, its schedule and its menu over the row's end.
 */
export function ActiveRowContent({
  workspace,
  selected,
  loading,
  showPinMarker,
  shortcutNumber,
  backdrop,
  ...actions
}: ActiveRowContentProps) {
  const { serverId, workspaceId, workspaceKey } = workspace;
  const {
    settings: { workspaceTitleSource, sidebarRowItems },
  } = useAppSettings();
  const touch = useVortonTouch();
  const compact = useIsCompactFormFactor();
  const inlineMenu = touch || compact || isNative;
  const [menuOpen, setMenuOpen] = useState(false);
  const state = useActiveRowState(workspace, loading);
  const lit = selected || threadWantsYou(state);
  const showShortcut = shortcutNumber !== null;
  const menu = (
    <ActiveRowMenu
      {...actions}
      workspace={workspace}
      backdrop={backdrop}
      open={menuOpen}
      onOpenChange={setMenuOpen}
    >
      {/* Where pointing at the row shows nothing, its menu says how long it has been so. */}
      {inlineMenu ? <ActiveRowStateLine state={state} since={workspace.statusEnteredAt} /> : null}
    </ActiveRowMenu>
  );
  return (
    <>
      <View style={styles.main}>
        <View style={styles.markSlot}>
          <StatusMark
            state={state}
            surface={backdrop}
            tone={lit ? "lit" : "calm"}
            testID={`workspace-status-indicator-${state}`}
          />
        </View>
        <ActiveRowTitle
          workspaceKey={workspaceKey}
          title={resolveSidebarWorkspacePrimaryLabel({ workspace, workspaceTitleSource })}
          lit={lit}
        />
        {sidebarRowItems.activityBadges ? (
          <ActiveRowQuestions serverId={serverId} workspaceId={workspaceId} />
        ) : null}
        {showPinMarker ? (
          <ThemedPin
            size={12}
            uniProps={mutedColor}
            testID={`sidebar-workspace-pin-marker-${workspaceKey}`}
          />
        ) : null}
      </View>
      {showShortcut ? (
        <SidebarWorkspaceShortcutBadge number={shortcutNumber} />
      ) : (
        <View
          style={[
            styles.trailingMarks,
            inlineMenu && sidebarTrailingActionStyles.rail,
            touch && sidebarTrailingActionStyles.railTouch,
          ]}
        >
          <ActiveRowChecklist serverId={serverId} workspaceId={workspaceId} />
          {inlineMenu ? menu : null}
        </View>
      )}
      {inlineMenu || showShortcut ? null : (
        <ActiveRowOverlay workspace={workspace} selected={selected} menuOpen={menuOpen}>
          {menu}
        </ActiveRowOverlay>
      )}
    </>
  );
}

/** The state the row's group stands for, by the rule the groups follow. */
function useActiveRowState(workspace: SidebarWorkspaceEntry, loading: boolean) {
  const { state } = useWorkspaceStatusState({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    bucket: workspace.statusBucket,
    factoryWorker: workspace.factoryIssue !== undefined,
  });
  if (loading) return "running";
  return workspace.usageLimitHeld ? "quota_held" : state;
}

function ActiveRowTitle({
  workspaceKey,
  title,
  lit,
}: {
  workspaceKey: string;
  title: string;
  lit: boolean;
}) {
  const fades = useLayoutSetting("sidebarRows") === "mark";
  const style = [styles.title, lit && styles.titleLit];
  if (!fades) {
    return (
      <Text style={style} numberOfLines={1}>
        {title}
      </Text>
    );
  }
  return (
    <FadingSingleLineText
      containerStyle={styles.titleClip}
      style={style}
      testID={`sidebar-workspace-title-${workspaceKey}`}
    >
      {title}
    </FadingSingleLineText>
  );
}

function ActiveRowQuestions({ serverId, workspaceId }: { serverId: string; workspaceId: string }) {
  const count = useWorkspaceOpenQuestionCount(serverId, workspaceId);
  const since = useWorkspaceOldestQuestion(serverId, workspaceId);
  return (
    <OpenQuestionCountBadge
      slim
      count={count}
      since={since}
      testID={`workspace-open-questions-${serverId}-${workspaceId}`}
    />
  );
}

/** The checklist's flower in the same centred box as the menu that covers it. */
function ActiveRowChecklist({ serverId, workspaceId }: { serverId: string; workspaceId: string }) {
  const progress = useSidebarWorkspaceBudget()?.checklistProgress ?? null;
  const actionSize = useSidebarActionSize();
  if (progress === null || progress.total === 0) return null;
  return (
    <View style={[styles.checklist, actionSize]}>
      <WorkspaceChecklistProgress
        serverId={serverId}
        workspaceId={workspaceId}
        progress={progress}
      />
    </View>
  );
}

/** The row's state and how long it has lasted, such as "Working · 12m". */
function ActiveRowStateLine({
  state,
  since,
}: {
  state: SidebarStatusKeyState;
  since: Date | null;
}) {
  const { t } = useTranslation();
  const time = useCompactTimeAgo(since);
  const word = agentStateWord(state, t);
  return (
    <>
      <DropdownMenuHint testID="sidebar-workspace-menu-state">
        {time ? `${word} · ${time}` : word}
      </DropdownMenuHint>
      <DropdownMenuSeparator />
    </>
  );
}

function ActiveRowMenu({
  workspace,
  backdrop,
  open,
  onOpenChange,
  children,
  onArchive,
  ...actions
}: ActiveRowMenuActions & {
  workspace: SidebarWorkspaceEntry;
  backdrop: SidebarSurfaceBackdrop;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Leads the menu. */
  children: ReactNode;
}) {
  const { sheet, ...session } = useWorkspaceSessionMenu(workspace.serverId, workspace.workspaceId);
  return (
    <>
      {sheet}
      {onArchive ? (
        <SidebarWorkspaceMenu
          {...session}
          {...actions}
          onArchive={onArchive}
          backdrop={backdrop}
          workspaceKey={workspace.workspaceKey}
          serverId={workspace.serverId}
          workspaceId={workspace.workspaceId}
          workspaceLabels={workspace.labels}
          open={open}
          onOpenChange={onOpenChange}
        >
          {children}
        </SidebarWorkspaceMenu>
      ) : null}
    </>
  );
}

/** What pointing at the row adds, laid over its end so nothing in the row moves. */
function ActiveRowOverlay({
  workspace,
  selected,
  menuOpen,
  children,
}: {
  workspace: SidebarWorkspaceEntry;
  selected: boolean;
  menuOpen: boolean;
  /** The menu, which stays at the row's edge. */
  children: ReactNode;
}) {
  const trailing = useSidebarWorkspaceTrailing();
  let backdrop: SidebarSurfaceBackdrop = "surfaceSidebarHover";
  if (selected) backdrop = "surfaceSidebarSelected";
  else if (menuOpen) backdrop = "surfaceSidebar";
  return (
    <View
      testID="sidebar-menu-backdrop"
      style={[styles.overlay, !menuOpen && styles.overlayAtRest]}
    >
      <TrailingActionScrim backdrop={backdrop} variant="cover" testID="sidebar-menu-fade" />
      <View style={styles.overlayMarks}>
        {hasSidebarWorkspaceTrailing({ workspace, trailing }) ? (
          <SidebarWorkspaceTrailingContent workspace={workspace} trailing={trailing} />
        ) : null}
        <WorkspaceLifecycleIndicators
          workspace={workspace}
          showProtection={false}
          hideFactory
          focusPassiveMarks={false}
        />
      </View>
      <SidebarRowFullHeightActions>{children}</SidebarRowFullHeightActions>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    userSelect: "none",
  },
  rowFlush: { marginBottom: 0 },
  main: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  markSlot: { width: 16, flexShrink: 0, alignItems: "center", justifyContent: "center" },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  titleLit: { color: theme.colors.foreground },
  titleClip: { flex: 1, minWidth: 0 },
  trailingMarks: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  checklist: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  overlay: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "stretch",
    // Room for the fade to start before the first mark.
    paddingLeft: SCRIM_FADE_WIDTH,
    zIndex: 1,
  },
  overlayAtRest: revealOnGroupHover(SIDEBAR_WORKSPACE_HOVER_GROUP),
  overlayMarks: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
}));
