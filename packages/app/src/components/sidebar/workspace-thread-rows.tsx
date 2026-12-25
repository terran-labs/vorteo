import { useCallback, useMemo, type ReactNode } from "react";
import { useThreadRowsInOrder } from "./thread-order";
import { Text, View, type GestureResponderEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Archive, ChevronDown, ChevronRight, Pin, PinOff, Workflow } from "lucide-react-native";
import { StatusMark } from "@/components/status-mark";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  useContextMenu,
} from "@/components/ui/context-menu";
import type { MenuPageDefinition } from "@/components/ui/dropdown-menu";
import { isWeb } from "@/constants/platform";
import { useStartTime } from "@/hooks/use-time-ago";
import {
  useSidebarThreadPinController,
  useThreadPinState,
  type PinnedSidebarThread,
} from "@/hooks/use-sidebar-thread-pins";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useInsideWorkspaceHoverCard } from "@/components/workspace-hover-card-scope";
import { resolveAgentLabel } from "@/agent-presentation";
import { useQueryClient } from "@tanstack/react-query";
import { useOptionalToast } from "@/contexts/toast-context";
import {
  setAgentArchiving,
  useArchiveAgent,
  usePendingArchiveAgentIds,
} from "@/hooks/use-archive-agent";
import { confirmArchiveOverWaitingQuestions } from "@/open-questions/archive-questions";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  commitSidebarArchive,
  pendingUndoArchiveTitles,
  scheduleUndoableArchive,
  undoAllPendingArchives,
  UndoArchiveToastContent,
  UNDO_ARCHIVE_TOAST_DURATION_MS,
} from "./undoable-archive";
import { toErrorMessage } from "@/utils/error-messages";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { openGraphRun } from "@/graph-runs/routes";
import { OpenQuestionCountBadge } from "@/open-questions/workspace-count";
import { useSessionStore } from "@/stores/session-store";
import { reportsFinishedTerminals } from "@/workspace-status";
import { useSidebarThreadFoldStore } from "@/stores/sidebar-thread-fold-store";
import type { Theme } from "@/styles/theme";
import { useIsDockedChrome } from "@/appearance/shape";
import { hoverSurface, rowSurface } from "@/styles/hover";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { threadRowStateWord } from "@/utils/sidebar-agent-state";
import { startedThreadNote, STATUS_EXPLANATION } from "./explanations";
import {
  buildWorkspaceThreadRows,
  sameWorkspaceThreadRows,
  threadRowBuilder,
  type WorkspaceThreadRow,
} from "@/utils/workspace-agent-activity";
import { useVortonTouch } from "@/vorton-touch";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { SidebarDisclosureBody } from "./disclosure-body";
import { sidebarIndentStyle } from "./indent";
import { useQuotaHoldSummary } from "@/usage-limit/use-quota-hold-summary";
import { SidebarLeadingSlot } from "./leading-slot";
import {
  ThreadOutlineRow,
  threadOutlineLineStyles,
  threadWantsYou,
  useOpenThread,
  type ThreadRowDisclosure,
} from "./thread-outline";

/** A workspace folds its threads out only when it has more than one; one thread is its own row. */
export const MIN_FOLDABLE_THREADS = 2;

const NO_ROWS: readonly WorkspaceThreadRow[] = [];

/**
 * A workspace's own threads, each in its own state, most urgent first. The rows are shared by
 * every workspace on the host and rebuilt when any agent changes; this keeps the previous list
 * while it shows the same thing, so a title edit re-renders its own workspace's lines only.
 */
export function useWorkspaceThreadRows(
  serverId: string,
  workspaceId: string,
): readonly WorkspaceThreadRow[] {
  const pending = usePendingArchiveAgentIds(serverId);
  const docked = useIsDockedChrome();
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      const session = state.sessions[serverId];
      if (!session?.agents) return NO_ROWS;
      const forOwner = !docked && reportsFinishedTerminals(session);
      return threadRowBuilder(forOwner)(session.agents, workspaceId, pending);
    },
    sameWorkspaceThreadRows,
  );
}

/**
 * How many threads the workspace would fold out. The count on a row and in its hover card
 * subscribe to this number, not to the rows, so a thread changing title or state leaves them
 * alone.
 */
export function useWorkspaceThreadCount(serverId: string, workspaceId: string): number {
  const pending = usePendingArchiveAgentIds(serverId);
  return useSessionStore((state) => {
    const agents = state.sessions[serverId]?.agents;
    return agents ? buildWorkspaceThreadRows(agents, workspaceId, pending).length : 0;
  });
}

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedPin = withUnistyles(Pin);
const ThemedPinOff = withUnistyles(PinOff);
const ThemedArchive = withUnistyles(Archive);
const ThemedWorkflow = withUnistyles(Workflow);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const PIN_THREAD_ICON = <ThemedPin size={14} uniProps={mutedColor} />;
const UNPIN_THREAD_ICON = <ThemedPinOff size={14} uniProps={mutedColor} />;
const ARCHIVE_THREAD_ICON = <ThemedArchive size={14} uniProps={mutedColor} />;

/**
 * The thread count with a caret on a workspace row ("3 ⌄"). Pressing it folds the threads out
 * under the row or back in. Absent for a workspace with one thread.
 */
export function WorkspaceThreadFoldToggle({ workspace }: { workspace: SidebarWorkspaceEntry }) {
  const { t } = useTranslation();
  const count = useWorkspaceThreadCount(workspace.serverId, workspace.workspaceId);
  const open = useSidebarThreadFoldStore((state) =>
    state.openWorkspaceKeys.has(workspace.workspaceKey),
  );
  const toggle = useSidebarThreadFoldStore((state) => state.toggleWorkspaceThreads);
  const touch = useVortonTouch();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      toggle(workspace.workspaceKey);
    },
    [toggle, workspace.workspaceKey],
  );
  const handlePressIn = useCallback((event: GestureResponderEvent) => event.stopPropagation(), []);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  if (count < MIN_FOLDABLE_THREADS) return null;
  const label = open ? t("sidebar.threads.hide") : t("sidebar.threads.show", { count });
  const Caret = open ? ThemedChevronDown : ThemedChevronRight;
  return (
    <Tooltip enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={accessibilityState}
          onPressIn={handlePressIn}
          onPress={handlePress}
          style={[styles.toggle, touch && styles.toggleTouch]}
          highlightStyle={styles.togglePressed}
          testID={`sidebar-workspace-threads-toggle-${workspace.workspaceKey}`}
        >
          <Text style={styles.toggleCount}>{count}</Text>
          <Caret size={12} uniProps={mutedColor} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

/** The threads folded out under a workspace row, one line each. */
export function WorkspaceThreadLines({
  workspace,
  indentLevel = 0,
  onBeforeNavigate,
}: {
  workspace: SidebarWorkspaceEntry;
  /** The workspace row's level; thread lines sit one level in. */
  indentLevel?: number;
  /**
   * The workspace row's own pre-navigation callback. On a phone it shows the conversation instead
   * of the sidebar, and the rail flyout closes with it, so a thread line must call it too.
   */
  onBeforeNavigate?: () => void;
}) {
  const threadRows = useWorkspaceThreadRows(workspace.serverId, workspace.workspaceId);
  const rows = useThreadRowsInOrder(workspace.serverId, threadRows);
  const open = useSidebarThreadFoldStore((state) =>
    state.openWorkspaceKeys.has(workspace.workspaceKey),
  );
  // Thread rows as marks: each line sits on a tree line, lit for the thread on screen, with its
  // state as a mark alone and its helpers as an outline below.
  const glyphs = useLayoutSetting("sidebarRows") === "mark";
  if (rows.length < MIN_FOLDABLE_THREADS) return null;
  const Lines = glyphs ? OutlinedThreadLines : StockThreadLines;
  return (
    <SidebarDisclosureBody expanded={open}>
      <View testID={`sidebar-workspace-threads-${workspace.workspaceKey}`}>
        <Lines
          workspace={workspace}
          rows={rows}
          indentLevel={indentLevel + 1}
          onBeforeNavigate={onBeforeNavigate}
        />
      </View>
    </SidebarDisclosureBody>
  );
}

interface ThreadLinesProps {
  workspace: SidebarWorkspaceEntry;
  rows: readonly WorkspaceThreadRow[];
  indentLevel: number;
  onBeforeNavigate?: () => void;
}

/** The stock lines. They mark no thread as open, so they read nothing about the open thread. */
function StockThreadLines({ workspace, rows, indentLevel, onBeforeNavigate }: ThreadLinesProps) {
  const openThread = useOpenThread(workspace);
  return rows.map((row) => (
    <WorkspaceThreadLine
      key={row.agentId}
      serverId={workspace.serverId}
      row={row}
      indentLevel={indentLevel}
      selected={openThread.agentId === row.agentId}
      onBeforeNavigate={onBeforeNavigate}
    />
  ));
}

/** The lines as an outline; only these follow which thread is on screen. */
function OutlinedThreadLines({ workspace, rows, indentLevel, onBeforeNavigate }: ThreadLinesProps) {
  const openThread = useOpenThread(workspace);
  return rows.map((row) => (
    <ThreadOutlineRow
      key={row.agentId}
      serverId={workspace.serverId}
      workspaceId={workspace.workspaceId}
      agentId={row.agentId}
      indentLevel={indentLevel}
      open={openThread}
      onBeforeNavigate={onBeforeNavigate}
    >
      {({ lit, disclosure }) => (
        <WorkspaceThreadLine
          serverId={workspace.serverId}
          row={row}
          indentLevel={indentLevel}
          lit={lit}
          disclosure={disclosure}
          rowOwnsSurface
          onBeforeNavigate={onBeforeNavigate}
        />
      )}
    </ThreadOutlineRow>
  ));
}

/**
 * Archives a thread from its sidebar menu after a five-second Undo. The line leaves the sidebar at
 * once; nothing is sent to the daemon until the Undo window ends. A running thread asks first.
 */
export function useSidebarArchiveThreadAction({
  serverId,
  agentId,
  title,
}: {
  serverId: string;
  agentId: string;
  title: string;
}): () => void {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const toast = useOptionalToast();
  const { archiveAgent } = useArchiveAgent();

  return useCallback(() => {
    const isRunning = () =>
      useSessionStore.getState().sessions[serverId]?.agents.get(agentId)?.status === "running";
    const confirmInterrupt = () =>
      confirmDialog({
        title: t("workspace.tabs.confirmations.archiveRunningAgentTitle"),
        message: t("workspace.tabs.confirmations.archiveRunningAgentMessage"),
        confirmLabel: t("workspace.tabs.confirmations.archive"),
        cancelLabel: t("workspace.tabs.confirmations.cancel"),
        destructive: true,
      });
    const restore = () => setAgentArchiving({ queryClient, serverId, agentId, isArchiving: false });
    void (async () => {
      // Interrupting work needs the owner's yes.
      const interruptConfirmed = isRunning();
      if (interruptConfirmed && !(await confirmInterrupt())) return;
      // Questions on the thread or beneath it would leave the list unanswered.
      if (!(await confirmArchiveOverWaitingQuestions(serverId, [agentId]))) return;

      setAgentArchiving({ queryClient, serverId, agentId, isArchiving: true });
      const commitArchive = () =>
        commitSidebarArchive(
          {
            isRunning,
            confirmInterrupt,
            archive: (refuseIfBusy) => archiveAgent({ serverId, agentId, refuseIfBusy }),
            restore,
            showError: (error) =>
              toast?.error(
                t("sidebar.threads.notArchived", { title, reason: toErrorMessage(error) }),
              ),
          },
          interruptConfirmed,
        );
      if (!toast) {
        void commitArchive();
        return;
      }
      let dismissToast: (() => void) | undefined;
      scheduleUndoableArchive({
        key: `${serverId}:${agentId}`,
        title,
        dismissToast: () => dismissToast?.(),
        onCommit: () => void commitArchive(),
        onUndo: restore,
      });
      const pending = pendingUndoArchiveTitles();
      dismissToast = toast.show(
        <UndoArchiveToastContent
          title={title}
          count={pending.length}
          onUndo={undoAllPendingArchives}
        />,
        { durationMs: UNDO_ARCHIVE_TOAST_DURATION_MS, testID: "sidebar-archive-undo-toast" },
      );
    })();
  }, [agentId, archiveAgent, queryClient, serverId, t, title, toast]);
}

/**
 * Pinned threads, listed in the Pinned section beside pinned workspaces. Each keeps its own state
 * and names its project in its tooltip, since it is shown away from its project.
 */
export function PinnedThreadLines({
  threads,
  pinnedFocused,
  onBeforeNavigate,
}: {
  threads: readonly PinnedSidebarThread[];
  /** Focused on Pinned, the lines sit at the top level; under the Pinned row, one level in. */
  pinnedFocused: boolean;
  onBeforeNavigate?: () => void;
}) {
  if (threads.length === 0) return null;
  const indentLevel = pinnedFocused ? 0 : 1;
  return (
    <View testID="sidebar-pinned-threads">
      {threads.map((thread) => (
        <PinnedThreadLine
          key={thread.key}
          thread={thread}
          indentLevel={indentLevel}
          onBeforeNavigate={onBeforeNavigate}
        />
      ))}
    </View>
  );
}

export function PinnedThreadLine({
  thread,
  indentLevel,
  onBeforeNavigate,
}: {
  thread: PinnedSidebarThread;
  indentLevel: number;
  onBeforeNavigate?: () => void;
}) {
  const workspaceId =
    useSessionStore(
      (state) => state.sessions[thread.serverId]?.agents.get(thread.agentId)?.workspaceId,
    ) ?? "";
  const openThread = useOpenThread({ serverId: thread.serverId, workspaceId });
  const row = useMemo<WorkspaceThreadRow>(
    () => ({
      agentId: thread.agentId,
      title: thread.title,
      state: thread.state,
      openQuestions: thread.openQuestions,
      questionsSince: thread.questionsSince,
      enteredAt: new Date(thread.pinnedAt),
    }),
    [
      thread.agentId,
      thread.openQuestions,
      thread.pinnedAt,
      thread.questionsSince,
      thread.state,
      thread.title,
    ],
  );
  return (
    <WorkspaceThreadLine
      serverId={thread.serverId}
      row={row}
      indentLevel={indentLevel}
      selected={openThread.agentId === thread.agentId}
      onBeforeNavigate={onBeforeNavigate}
      projectName={thread.projectName}
      quietState
    />
  );
}

const SELECTED_LINE = { selected: true } as const;

/** A docked frame keeps quiet stock lines, and frames the open thread's line in an outline. */
function dockedThreadLineStyles(
  lit: boolean | null,
  wantsYou: boolean,
  touch: boolean,
  indent: number,
) {
  return {
    line: [
      styles.line,
      touch && styles.lineTouch,
      lit === null
        ? sidebarIndentStyle(indent)
        : [threadOutlineLineStyles.line, threadOutlineLineStyles.lineDocked],
      lit && threadOutlineLineStyles.lineLit,
      lit && threadOutlineLineStyles.lineLitDocked,
    ],
    title: [styles.title, wantsYou && styles.titleLit, lit && threadOutlineLineStyles.titleOpen],
  };
}

/** The stock line's styles, or the outline's when `lit` says the line is part of one. */
function threadLineStyles(
  lit: boolean | null,
  selected: boolean,
  rowOwnsSurface: boolean,
  wantsYou: boolean,
  touch: boolean,
  indent: number,
  docked: boolean,
) {
  if (docked) return dockedThreadLineStyles(lit, wantsYou, touch, indent);
  if (lit === null) {
    return {
      line: [
        styles.line,
        touch && styles.lineTouch,
        sidebarIndentStyle(indent),
        !rowOwnsSurface && !selected && styles.lineHoverable,
        !rowOwnsSurface && selected && styles.lineSelected,
      ],
      title: [styles.title, (wantsYou || selected) && styles.titleLit],
    };
  }
  return {
    line: [
      styles.line,
      touch && styles.lineTouch,
      threadOutlineLineStyles.line,
      !rowOwnsSurface && !lit && styles.lineHoverable,
      !rowOwnsSurface && lit && threadOutlineLineStyles.lineLit,
    ],
    title: [styles.title, wantsYou && styles.titleLit, lit && threadOutlineLineStyles.titleOpen],
  };
}

/**
 * One thread line with its menu. As part of an outline (sidebar rows as marks) the tree line beside
 * it carries the indent, the line lights for the open thread, and the state word leaves the line
 * for the hover text and the accessibility label.
 */
export function WorkspaceThreadLine({
  serverId,
  row,
  indentLevel,
  lit = null,
  selected = false,
  rowOwnsSurface = false,
  disclosure = null,
  onBeforeNavigate,
  projectName,
  quietState = false,
  contextMenu,
}: {
  serverId: string;
  row: WorkspaceThreadRow;
  indentLevel: number;
  /** null: the stock line. Otherwise the line is part of an outline, lit when its thread is open. */
  lit?: boolean | null;
  /** Marks the thread as active in stock mode (`lit === null`). */
  selected?: boolean;
  /** True when a parent row wrapper paints the hover/selected pill across the line and its trailing controls. */
  rowOwnsSurface?: boolean;
  /** Present when this thread has child subagents: swaps the leading icon for an accordion arrow on hover. */
  disclosure?: ThreadRowDisclosure | null;
  onBeforeNavigate?: () => void;
  /** Set where the line is listed away from its project, as under Pinned. */
  projectName?: string;
  /**
   * The mark alone gives the state, as on the list's own rows; the word stays in the hover text
   * and the accessibility label. A docked frame keeps its word.
   */
  quietState?: boolean;
  /** Optional custom right-click menu content (shared with the hover ⋮ menu in the folder sidebar). */
  contextMenu?: {
    content: ReactNode;
    pages?: readonly MenuPageDefinition[];
    width?: number;
    onOpenChange?: (open: boolean) => void;
  };
}) {
  const { t } = useTranslation();
  const { canPin, isPinned } = useThreadPinState(serverId, row.agentId);
  const toggleThreadPin = useSidebarThreadPinController();
  const handleTogglePin = useCallback(() => {
    toggleThreadPin({ serverId, agentId: row.agentId });
  }, [row.agentId, serverId, toggleThreadPin]);
  const handleArchive = useSidebarArchiveThreadAction({
    serverId,
    agentId: row.agentId,
    title: resolveAgentLabel(row.title) ?? t("sidebar.threads.untitled"),
  });
  // A run is neither pinned nor archived, so it has only the menu its list gives it, if any.
  const hasMenu = contextMenu ? contextMenu.content !== null : row.run === undefined;
  return (
    <ContextMenu onOpenChange={contextMenu?.onOpenChange}>
      <WorkspaceThreadLineBody
        serverId={serverId}
        row={row}
        indentLevel={indentLevel}
        lit={lit}
        selected={selected}
        rowOwnsSurface={rowOwnsSurface}
        disclosure={disclosure}
        onBeforeNavigate={onBeforeNavigate}
        projectName={projectName}
        quietState={quietState}
        showPinMarker={isPinned && !projectName}
        hasMenu={hasMenu}
      />
      <ContextMenuContent
        align="start"
        width={contextMenu?.width ?? 200}
        pages={contextMenu?.pages}
        testID={`sidebar-thread-context-${row.agentId}`}
      >
        {contextMenu ? (
          contextMenu.content
        ) : (
          <>
            {canPin ? (
              <ContextMenuItem
                leading={isPinned ? UNPIN_THREAD_ICON : PIN_THREAD_ICON}
                onSelect={handleTogglePin}
                testID={`sidebar-thread-context-pin-${row.agentId}`}
              >
                {isPinned ? t("sidebar.threads.unpin") : t("sidebar.threads.pin")}
              </ContextMenuItem>
            ) : null}
            <ContextMenuItem
              destructive
              leading={ARCHIVE_THREAD_ICON}
              onSelect={handleArchive}
              testID={`sidebar-thread-context-archive-${row.agentId}`}
            >
              {t("sidebar.threads.archive")}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function useThreadLineDescription({
  serverId,
  row,
  title,
  word,
  migratedTooltip,
  projectName,
}: {
  serverId: string;
  row: WorkspaceThreadRow;
  title: string;
  word: string;
  migratedTooltip: string;
  projectName?: string;
}) {
  const { t } = useTranslation();
  // A thread held at a usage limit names its account and when it continues.
  const held = row.state === "quota_held";
  const quotaSummary = useQuotaHoldSummary({
    serverId,
    quotaHold: held
      ? { resetsAt: row.quotaResetsAt ?? undefined, provider: row.quotaProvider ?? undefined }
      : null,
    enabled: held,
  });
  const tooltipLabel = quotaSummary?.heading ?? word;
  const startTime = useStartTime(runStartedAt(row));
  const started = startTime.full && t("graphRuns.startedAt", { time: startTime.full });
  const a11yLabel = [title, row.migratedFromDev && migratedTooltip, tooltipLabel, started]
    .filter(Boolean)
    .join(", ");
  const tipParts: string[] = [];
  if (row.run !== undefined) tipParts.push(t("graphRuns.kind"));
  if (started) tipParts.push(started);
  if (projectName) tipParts.push(projectName);
  if (quotaSummary?.description) tipParts.push(quotaSummary.description);
  // Waiting and Unfinished look alike at a glance; the tooltip says which one it is.
  else if (row.state === "unfinished" || row.state === "waiting") {
    tipParts.push(STATUS_EXPLANATION[row.state]);
  }
  if (row.migratedFromDev) tipParts.push(migratedTooltip);
  if (row.openQuestions > 0) {
    tipParts.push(t("sidebar.threads.openQuestions", { count: row.openQuestions }));
  }
  const note = startedThreadNote(row);
  if (note) tipParts.push(note);
  const description = tipParts.length > 0 ? tipParts.join(" · ") : undefined;
  return { tooltipLabel, a11yLabel, description, runStart: startTime.short };
}

/** An outlined line never prints its state; a quiet stock line prints it only in a docked frame. */
function showsStateWord(outlined: boolean, quietState: boolean, docked: boolean): boolean {
  if (outlined) return false;
  return docked || !quietState;
}

/** Tells a run of a graph from a thread. */
function RunIcon({ row }: { row: WorkspaceThreadRow }) {
  return row.run === undefined ? null : <ThemedWorkflow size={12} uniProps={mutedColor} />;
}

/** When a run started, or null for a thread and for a run whose Host does not say. */
function runStartedAt({ run }: WorkspaceThreadRow): Date | null {
  const at = run?.startedAt === undefined ? null : new Date(run.startedAt);
  return at && Number.isFinite(at.getTime()) ? at : null;
}

/** Tells the runs of one graph apart, which share its name. */
function RunStart({ row, time }: { row: WorkspaceThreadRow; time: string }) {
  return time ? (
    <Text style={styles.word} numberOfLines={1} testID={`sidebar-run-start-${row.agentId}`}>
      {time}
    </Text>
  ) : null;
}

function WorkspaceThreadLineBody({
  serverId,
  row,
  indentLevel,
  lit,
  selected,
  rowOwnsSurface,
  disclosure,
  onBeforeNavigate,
  projectName,
  quietState,
  showPinMarker,
  hasMenu,
}: {
  serverId: string;
  row: WorkspaceThreadRow;
  indentLevel: number;
  lit: boolean | null;
  selected: boolean;
  rowOwnsSurface: boolean;
  disclosure: ThreadRowDisclosure | null;
  onBeforeNavigate?: () => void;
  projectName?: string;
  quietState: boolean;
  showPinMarker: boolean;
  hasMenu: boolean;
}) {
  // Right click on the web and a long press on touch open the line's menu.
  const menu = useContextMenu();
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const insideHoverCard = useInsideWorkspaceHoverCard();
  const word = threadRowStateWord(row, t);
  const title = resolveAgentLabel(row.title) ?? t("sidebar.threads.untitled");
  const wantsYou = threadWantsYou(row.state);
  const isRun = row.run !== undefined;
  const outlined = lit !== null;
  const docked = useIsDockedChrome();
  const isSelected = outlined ? lit : selected && !docked;
  const showsWord = showsStateWord(outlined, quietState, docked);
  const lineStyles = threadLineStyles(
    lit,
    selected,
    rowOwnsSurface,
    wantsYou,
    touch,
    indentLevel,
    docked,
  );
  const migratedBadge = t("sidebar.threads.migratedFromDevBadge");
  const migratedTooltip = t("sidebar.threads.migratedFromDevTooltip");
  const { tooltipLabel, a11yLabel, description, runStart } = useThreadLineDescription({
    serverId,
    row,
    title,
    word,
    migratedTooltip,
    projectName,
  });
  // A docked outlined line cuts a long title and shows no word, so its tooltip gives both.
  const tooltipDetails = description ? `${tooltipLabel} · ${description}` : tooltipLabel;
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    if (isRun) openGraphRun({ serverId, runId: row.agentId });
    else navigateToAgent({ serverId, agentId: row.agentId });
  }, [isRun, onBeforeNavigate, row.agentId, serverId]);
  const handleLongPress = useCallback(() => {
    if (!isWeb && hasMenu) menu.setOpen(true);
  }, [hasMenu, menu]);
  const statusMark = (
    <StatusMark
      state={row.state}
      surface={isSelected ? "surfaceSidebarSelected" : "surfaceSidebar"}
      tone={wantsYou || isSelected ? "lit" : "calm"}
      testID={`sidebar-workspace-thread-mark-${row.state}`}
    />
  );
  const line = (
    <View style={lineStyles.line}>
      {disclosure ? (
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={disclosure.label}
          aria-expanded={disclosure.chevron === "collapse"}
          onPress={disclosure.onToggle}
          onLongPress={handleLongPress}
          style={styles.disclosureSlot}
          highlightStyle={styles.linePressed}
        >
          <SidebarLeadingSlot chevron={disclosure.chevron} cssHover>
            {statusMark}
          </SidebarLeadingSlot>
        </PressHighlight>
      ) : null}
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={a11yLabel}
        accessibilityState={isSelected ? SELECTED_LINE : undefined}
        onPress={handlePress}
        onLongPress={handleLongPress}
        style={styles.navigation}
        highlightStyle={styles.linePressed}
        testID={`sidebar-workspace-thread-${row.agentId}`}
      >
        {disclosure ? null : <View style={styles.markSlot}>{statusMark}</View>}
        <RunIcon row={row} />
        {outlined ? (
          <FadingSingleLineText
            containerStyle={styles.titleClip}
            style={lineStyles.title}
            testID={`sidebar-workspace-thread-title-${row.agentId}`}
          >
            {title}
          </FadingSingleLineText>
        ) : (
          <Text style={lineStyles.title} numberOfLines={1}>
            {title}
          </Text>
        )}
        {row.migratedFromDev ? (
          <View
            style={styles.migratedBadge}
            testID={`sidebar-workspace-thread-migrated-${row.agentId}`}
          >
            <Text style={styles.migratedText}>{migratedBadge}</Text>
          </View>
        ) : null}
        {row.openQuestions > 0 ? (
          <OpenQuestionCountBadge slim count={row.openQuestions} since={row.questionsSince} />
        ) : null}
        <RunStart row={row} time={runStart} />
        {showPinMarker ? (
          <ThemedPin
            size={12}
            uniProps={mutedColor}
            testID={`sidebar-workspace-thread-pinned-${row.agentId}`}
          />
        ) : null}
        {showsWord ? (
          <Text style={styles.word} numberOfLines={1}>
            {word}
          </Text>
        ) : null}
      </PressHighlight>
    </View>
  );
  return (
    <ContextMenuTrigger
      contextOnly
      enabled={hasMenu}
      style={outlined ? styles.outlinedTrigger : undefined}
    >
      {insideHoverCard ? (
        line
      ) : (
        <Tooltip enabledOnMobile={false}>
          <TooltipTrigger asChild>{line}</TooltipTrigger>
          {/* Explains the line's mark with the same mark, as every sidebar icon is explained. */}
          <TooltipContent>
            <View style={styles.tip}>
              <StatusMark state={row.state} surface="popover" />
              <RunIcon row={row} />
              {docked && outlined ? (
                <TooltipText label={title} description={tooltipDetails} />
              ) : (
                <TooltipText label={tooltipLabel} description={description} />
              )}
            </View>
          </TooltipContent>
        </Tooltip>
      )}
    </ContextMenuTrigger>
  );
}

const styles = StyleSheet.create((theme) => ({
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 1,
    paddingHorizontal: theme.spacing[1],
    minHeight: 20,
    borderRadius: theme.borderRadius.md,
  },
  toggleTouch: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: "center",
  },
  togglePressed: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  toggleCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  line: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: theme.docked ? 28 : 32,
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  navigation: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  lineHoverable: hoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  lineSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  lineTouch: {
    minHeight: 44,
  },
  linePressed: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  disclosureSlot: {
    alignSelf: "stretch",
    width: 16 + theme.spacing[2],
    paddingRight: theme.spacing[2],
    alignItems: "center",
    justifyContent: "center",
  },
  markSlot: {
    alignSelf: "stretch",
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    // Standard themes read thread names at the size of the rows around them; Strata keeps its own.
    fontSize: theme.docked ? theme.fontSize.sm : theme.fontSize.base,
  },
  titleLit: {
    color: theme.colors.foreground,
  },
  outlinedTrigger: { flex: 1, minWidth: 0 },
  titleClip: {
    flex: 1,
    minWidth: 0,
  },
  migratedBadge: {
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  migratedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.code,
  },
  word: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  tip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: "100%",
  },
}));
