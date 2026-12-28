import { Fragment, useCallback, useMemo, type ReactNode } from "react";
import {
  Text,
  View,
  type GestureResponderEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useTranslation } from "react-i18next";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown, ChevronRight, MessageCircleQuestion } from "lucide-react-native";
import { resolveAgentLabel } from "@/agent-presentation";
import { StatusMark } from "@/components/status-mark";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { usePendingArchiveAgentIds } from "@/hooks/use-archive-agent";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { framedHoverSurface, hoverGroup, hoverStyle, rowSurface } from "@/styles/hover";
import { useIsDockedChrome } from "@/appearance/shape";
import type { Theme } from "@/styles/theme";
import { useHasSystemHelpers } from "@/subagents/system-helpers";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { agentStateWord } from "@/utils/sidebar-agent-state";
import { useVortonTouch } from "@/vorton-touch";
import { SidebarDisclosureBody } from "./disclosure-body";
import { SIDEBAR_INDENT_UNIT, SIDEBAR_ROW_INSET, sidebarIndentStyle } from "./indent";
import { SIDEBAR_LEADING_HOVER_GROUP, SidebarLeadingSlot } from "./leading-slot";
import { SystemHelpersMark, SystemHelpersSection } from "./system-helpers";
import { ThreadDetailLines } from "./thread-detail-lines";
import {
  EMPTY_ROOT_SUBAGENT_SUMMARY,
  NO_OPEN_THREAD,
  buildWorkspaceSubagentTree,
  sameRootSubagentSummary,
  resolveThreadLineOutline,
  threadWantsYou,
  useSidebarSubagentFoldStore,
  type OpenThread,
  type RootSubagentSummary,
  type SubagentTreeNode,
} from "./thread-outline-model";
import {
  useActiveThreadAncestorIds,
  useActiveWorkspaceThreadId,
} from "./use-active-workspace-thread";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedQuestion = withUnistyles(MessageCircleQuestion);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const warningColor = (theme: Theme) => ({ color: theme.colors.statusWarning });
const dangerColor = (theme: Theme) => ({ color: theme.colors.statusDanger });
const SELECTED = { selected: true } as const;

/**
 * Which of a workspace's threads is on screen.
 */
export function useOpenThread(workspace: { serverId: string; workspaceId: string }): OpenThread {
  const selection = useActiveWorkspaceSelection();
  const selected =
    selection?.serverId === workspace.serverId && selection.workspaceId === workspace.workspaceId;
  const agentId = useActiveWorkspaceThreadId(workspace.serverId, workspace.workspaceId, selected);
  const ancestorIds = useActiveThreadAncestorIds(workspace.serverId, agentId);
  if (!selected) return NO_OPEN_THREAD;
  return { agentId, ancestorIds };
}

function useThreadHelpers(
  serverId: string,
  workspaceId: string,
  agentId: string,
  enabled: boolean,
): RootSubagentSummary {
  const pending = usePendingArchiveAgentIds(serverId);
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      if (!enabled) return EMPTY_ROOT_SUBAGENT_SUMMARY;
      const agents = state.sessions[serverId]?.agents;
      return agents
        ? buildWorkspaceSubagentTree(agents, workspaceId, agentId, pending)
        : EMPTY_ROOT_SUBAGENT_SUMMARY;
    },
    sameRootSubagentSummary,
  );
}

/**
 * The tree line beside a thread line: a stem with a tick to the line. The open thread lights its
 * own part of that line, the stem above its tick and the tick, so nothing shifts and no second
 * mark is added.
 */
function ThreadRail({ agentId, lit }: { agentId: string; lit: boolean }) {
  return (
    <View style={styles.railColumn}>
      <View
        style={styles.railBranch}
        testID={lit ? `sidebar-selected-guide-${agentId}` : `sidebar-guide-${agentId}`}
      >
        <View style={[styles.railStem, lit && styles.railLit]} />
        <View style={[styles.railTick, lit && styles.railLit]} />
      </View>
      <View style={[styles.railStem, styles.railContinuation]} />
    </View>
  );
}

function HelperCountPill({
  agentId,
  summary,
  open,
  onToggle,
}: {
  agentId: string;
  summary: RootSubagentSummary;
  open: boolean;
  onToggle: (agentId: string, expanded: boolean) => void;
}) {
  const touch = useVortonTouch();
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onToggle(agentId, !open);
    },
    [agentId, onToggle, open],
  );
  const handlePressIn = useCallback((event: GestureResponderEvent) => event.stopPropagation(), []);
  // Unfolded helpers show their own state; a folded family keeps the most urgent one on the pill.
  const urgency = open ? null : summary.highestUrgency;
  const danger = urgency === "failed";
  const warning = urgency === "needs_input" || urgency === "attention";
  let tint = mutedColor;
  if (danger) tint = dangerColor;
  else if (warning) tint = warningColor;
  const Caret = open ? ThemedChevronDown : ThemedChevronRight;
  const { t } = useTranslation();
  const label = t(
    open
      ? "settings.appearance.layoutSettings.sidebarRows.hideSubagents"
      : "settings.appearance.layoutSettings.sidebarRows.showSubagents",
    { count: summary.totalCount },
  );
  return (
    <Tooltip delayDuration={350} enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={label}
          aria-expanded={open}
          onPressIn={handlePressIn}
          onPress={handlePress}
          style={[
            styles.pill,
            !danger && !warning && styles.pillHover,
            warning && styles.pillWarning,
            danger && styles.pillDanger,
            touch && styles.pillTouch,
          ]}
          highlightStyle={styles.pressed}
          testID={`sidebar-thread-subagents-toggle-${agentId}`}
        >
          <Caret size={11} uniProps={tint} />
          <Text
            style={[
              styles.pillCount,
              warning && styles.pillCountWarning,
              danger && styles.pillCountDanger,
            ]}
          >
            {summary.totalCount}
          </Text>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="right">
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

interface HelperContext {
  serverId: string;
  workspaceId: string;
  openAgentId: string | null;
  onBeforeNavigate?: () => void;
}

export interface ThreadRowDisclosure {
  chevron: "expand" | "collapse";
  onToggle: () => void;
  label: string;
}

/** Each helper owns its part of the guide; a helper's own helpers continue it one step in. */
function HelperOutline({
  nodes,
  parent,
  ...context
}: HelperContext & { nodes: readonly SubagentTreeNode[]; parent: SubagentTreeNode | null }) {
  return (
    <View style={[styles.outlineGroup, !parent && styles.outlineRoot]}>
      {nodes.map((node) => (
        <HelperBranch key={node.agentId} {...context} node={node} parent={parent} />
      ))}
    </View>
  );
}

function HelperBranch({
  node,
  parent,
  ...context
}: HelperContext & { node: SubagentTreeNode; parent: SubagentTreeNode | null }) {
  const hasChildren = node.children.length > 0;
  const override = useSidebarSubagentFoldStore(
    (state) => state.overridesByParent.get(node.agentId) ?? null,
  );
  const setExpanded = useSidebarSubagentFoldStore((state) => state.setParentExpanded);
  const hasSystemHelpers = useHasSystemHelpers(context.serverId, node.agentId);
  const foldsOut = hasChildren || hasSystemHelpers;
  // Threads under it show at once; its system sub-agents wait to be asked for.
  const expanded = foldsOut && (override ?? hasChildren);
  const handleToggle = useCallback(
    () => setExpanded(node.agentId, !expanded),
    [expanded, node.agentId, setExpanded],
  );
  return (
    <Fragment>
      <HelperLine
        {...context}
        node={node}
        parent={parent}
        foldsOut={foldsOut}
        expanded={expanded}
        onToggleChildren={handleToggle}
      />
      {foldsOut ? (
        <SidebarDisclosureBody expanded={expanded}>
          <View testID={`sidebar-guide-continuation-${node.agentId}`} style={styles.outlineGuide}>
            {hasSystemHelpers ? (
              <SystemHelpersSection
                serverId={context.serverId}
                agentId={node.agentId}
                indentLevel={1}
                openByDefault={!hasChildren}
                onBeforeNavigate={context.onBeforeNavigate}
              />
            ) : null}
            {hasChildren ? (
              <HelperOutline {...context} nodes={node.children} parent={node} />
            ) : null}
          </View>
        </SidebarDisclosureBody>
      ) : null}
    </Fragment>
  );
}

/** The fold of a line: the threads under it by their count, or its system sub-agents alone. */
function useOutlineFold(input: {
  foldsOut: boolean;
  expanded: boolean;
  startedCount: number;
  onToggle: () => void;
}): ThreadRowDisclosure | null {
  const { t } = useTranslation();
  const { foldsOut, expanded, startedCount, onToggle } = input;
  return useMemo(() => {
    if (!foldsOut) return null;
    const started = expanded
      ? "settings.appearance.layoutSettings.sidebarRows.hideSubagents"
      : "settings.appearance.layoutSettings.sidebarRows.showSubagents";
    const system = expanded ? "sidebar.threadFamily.hideSystem" : "sidebar.threadFamily.showSystem";
    return {
      chevron: expanded ? "collapse" : "expand",
      onToggle,
      label: startedCount > 0 ? t(started, { count: startedCount }) : t(system),
    };
  }, [expanded, foldsOut, onToggle, startedCount, t]);
}

function HelperDisclosure({ fold, children }: { fold: ThreadRowDisclosure; children: ReactNode }) {
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={fold.label}
      aria-expanded={fold.chevron === "collapse"}
      onPress={fold.onToggle}
      style={styles.disclosureSlot}
      highlightStyle={styles.pressed}
    >
      <SidebarLeadingSlot chevron={fold.chevron} cssHover>
        {children}
      </SidebarLeadingSlot>
    </PressHighlight>
  );
}

function helperLineStyle(lit: boolean, touch: boolean, showHoverChevron: boolean) {
  return [
    styles.helperLine,
    showHoverChevron && styles.leadingHoverGroup,
    lit ? styles.lineLit : styles.helperLineHover,
    touch && styles.lineTouch,
  ];
}

/** One helper: its state as a mark, its title, and the full status on hover and to a reader. */
function HelperLine({
  serverId,
  openAgentId,
  onBeforeNavigate,
  node,
  parent,
  foldsOut,
  expanded,
  onToggleChildren,
}: HelperContext & {
  node: SubagentTreeNode;
  parent: SubagentTreeNode | null;
  foldsOut: boolean;
  expanded: boolean;
  onToggleChildren: () => void;
}) {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const lit = openAgentId === node.agentId;
  const wantsYou = threadWantsYou(node.state);
  const word = agentStateWord(node.state, t);
  const title = resolveAgentLabel(node.title) ?? t("sidebar.threads.untitled");
  const parentTitle = parent
    ? (resolveAgentLabel(parent.title) ?? t("sidebar.threads.untitled"))
    : null;
  const details = [word];
  if (parentTitle) details.push(`${t("subagents.parent.parentAgent")} · ${parentTitle}`);
  if (node.openQuestions > 0) {
    details.push(t("sidebar.threads.openQuestions", { count: node.openQuestions }));
  }
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    navigateToAgent({ serverId, agentId: node.agentId });
  }, [node.agentId, onBeforeNavigate, serverId]);
  const fold = useOutlineFold({
    foldsOut,
    expanded,
    startedCount: node.children.length,
    onToggle: onToggleChildren,
  });
  const showHoverChevron = !docked && foldsOut;
  const mark = (
    <StatusMark
      state={node.state}
      surface={lit ? "surfaceSidebarSelected" : "surfaceSidebar"}
      tone={lit || wantsYou ? "lit" : "calm"}
      testID={`sidebar-subagent-mark-${node.state}`}
    />
  );
  return (
    <View
      testID={lit ? `sidebar-selected-guide-${node.agentId}` : `sidebar-guide-${node.agentId}`}
      style={[styles.helperRow, styles.outlineGuide, lit && styles.outlineGuideLit]}
    >
      <Tooltip delayDuration={350} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <View style={helperLineStyle(lit, touch, showHoverChevron)}>
            {showHoverChevron && fold ? (
              <HelperDisclosure fold={fold}>{mark}</HelperDisclosure>
            ) : null}
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={[title, ...details].join(", ")}
              accessibilityState={lit ? SELECTED : undefined}
              onPress={handlePress}
              style={styles.navigation}
              highlightStyle={styles.pressed}
              testID={`sidebar-subagent-row-${node.agentId}`}
            >
              {showHoverChevron ? null : <View style={styles.markSlot}>{mark}</View>}
              <FadingSingleLineText
                containerStyle={styles.titleClip}
                style={[styles.helperTitle, wantsYou && styles.titleLit, lit && styles.titleOpen]}
                testID={`sidebar-subagent-title-${node.agentId}`}
              >
                {title}
              </FadingSingleLineText>
              {node.openQuestions > 0 ? (
                <View style={styles.questionBadge}>
                  <ThemedQuestion size={12} uniProps={warningColor} />
                  <Text style={styles.questionText}>{node.openQuestions}</Text>
                </View>
              ) : null}
            </PressHighlight>
            <SystemHelpersMark serverId={serverId} agentId={node.agentId} fold={fold} />
          </View>
        </TooltipTrigger>
        <TooltipContent side="right">
          <View style={styles.tip}>
            <StatusMark state={node.state} surface="popover" />
            <TooltipText label={title} description={details.join(" · ")} />
          </View>
          <ThreadDetailLines serverId={serverId} agentId={node.agentId} state={node.state} />
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

/** In a docked frame the thread line draws its own fill; elsewhere the whole row draws it. */
function outlineRowSurface(input: { docked: boolean; lit: boolean; trailing: boolean }) {
  if (input.docked) return [styles.railWrapperDocked, input.trailing && styles.railWrapperFlush];
  return [input.lit ? styles.rowSelected : styles.rowHoverable];
}

/**
 * A thread line drawn as part of an outline: the tree line beside it, lit for the open thread, a
 * count that unfolds the thread's helpers, and the helpers as an outline below. The line itself is
 * the stock thread line, passed as `children`, so whatever a thread line offers it offers here.
 * Controls that sit beside the line go in `trailing`, after the count and flush with the edge.
 */
export function ThreadOutlineRow({
  serverId,
  workspaceId,
  agentId,
  indentLevel,
  open,
  rail = true,
  trailing,
  overlay,
  rowTestID,
  rowStyle,
  familyFolded,
  unfoldedAtFirst = false,
  onBeforeNavigate,
  children,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  indentLevel: number;
  open: OpenThread;
  /**
   * Set where the threads this one started have rows of their own, as in the folder sidebar: no
   * count or outline is drawn here, and the line is lit for a thread under it only while folded.
   */
  familyFolded?: boolean;
  /** What is under the line shows until the owner folds it. */
  unfoldedAtFirst?: boolean;
  /** False for a thread with nothing above it to hang from: no tree line is drawn. */
  rail?: boolean;
  trailing?: ReactNode;
  /** Hover-revealed trailing overlay (e.g. gradient scrim + ⋮ menu) anchored to the row's right edge. */
  overlay?: ReactNode;
  rowTestID?: string;
  rowStyle?: StyleProp<ViewStyle>;
  onBeforeNavigate?: () => void;
  children: (line: { lit: boolean; disclosure: ThreadRowDisclosure | null }) => ReactNode;
}) {
  const outlines = familyFolded === undefined;
  const docked = useIsDockedChrome();
  const helpers = useThreadHelpers(serverId, workspaceId, agentId, outlines);
  const unfolded = useSidebarSubagentFoldStore(
    (state) => state.overridesByParent.get(agentId) ?? null,
  );
  const setExpanded = useSidebarSubagentFoldStore((state) => state.setParentExpanded);
  const hasSystemHelpers = useHasSystemHelpers(serverId, agentId);
  const outline = resolveThreadLineOutline({
    agentId,
    open,
    outlines,
    unfolded: unfolded ?? (unfoldedAtFirst ? true : null),
    helperCount: helpers.totalCount,
    hasSystemHelpers,
  });
  const { pill, foldsOut, expanded } = outline;
  const lit =
    familyFolded === undefined
      ? outline.lit
      : open.agentId === agentId || (familyFolded && open.ancestorIds.has(agentId));
  const toggle = useCallback(
    () => setExpanded(agentId, !expanded),
    [agentId, expanded, setExpanded],
  );
  const fold = useOutlineFold({
    foldsOut,
    expanded,
    startedCount: helpers.totalCount,
    onToggle: toggle,
  });
  // In a docked frame the count beside the line folds it, where there is one.
  const disclosure = docked && pill ? null : fold;
  return (
    <View>
      <View
        testID={rowTestID}
        style={[
          styles.railWrapper,
          rowStyle,
          disclosure !== null && styles.leadingHoverGroup,
          ...outlineRowSurface({ docked, lit, trailing: trailing !== undefined }),
          // The rail column adds the row inset where a theme draws its line; folder root threads
          // (`!outlines`, `rail === false`) still need their level offset without double-indenting StockThreadLines.
          (rail || (!outlines && indentLevel > 0)) && sidebarIndentStyle(indentLevel, 0),
        ]}
      >
        {rail ? <ThreadRail agentId={agentId} lit={lit} /> : null}
        <View style={styles.lineWithPill}>
          {children({ lit, disclosure })}
          {pill ? (
            <HelperCountPill
              agentId={agentId}
              summary={helpers}
              open={expanded}
              onToggle={setExpanded}
            />
          ) : null}
          {outlines ? (
            <SystemHelpersMark serverId={serverId} agentId={agentId} fold={fold} />
          ) : null}
          {trailing}
        </View>
        {overlay}
      </View>
      {foldsOut ? (
        <SidebarDisclosureBody expanded={expanded}>
          {hasSystemHelpers ? (
            <SystemHelpersSection
              serverId={serverId}
              agentId={agentId}
              indentLevel={indentLevel + 1}
              openByDefault={!pill}
              onBeforeNavigate={onBeforeNavigate}
            />
          ) : null}
          {pill ? (
            <View
              testID={`sidebar-thread-subagents-${agentId}`}
              style={[sidebarIndentStyle(indentLevel + 1), styles.outlineInset]}
            >
              <HelperOutline
                serverId={serverId}
                workspaceId={workspaceId}
                nodes={helpers.children}
                parent={null}
                openAgentId={open.agentId}
                onBeforeNavigate={onBeforeNavigate}
              />
            </View>
          ) : null}
        </SidebarDisclosureBody>
      ) : null}
    </View>
  );
}

/** Classic themes hide hard hierarchy lines and rely on indentation; Strata keeps its lines. */
function treeLineColor(theme: Theme) {
  if (theme.appearance) return "transparent";
  return theme.docked ? theme.colors.border : theme.colors.foregroundExtraMuted;
}

function outlineGuideColor(theme: Theme) {
  if (theme.appearance) return "transparent";
  return theme.docked ? theme.colors.borderAccent : theme.colors.foregroundExtraMuted;
}

/** Styles the stock thread line takes when it is drawn inside an outline row. */
export const threadOutlineLineStyles = StyleSheet.create((theme) => ({
  line: {
    flex: 1,
    minWidth: 0,
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: 0,
  },
  // A transparent border at rest, so the docked lit line's border moves nothing.
  lineDocked: {
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    paddingRight: theme.spacing[2],
  },
  lineLit: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  lineLitDocked: { borderColor: theme.colors.border },
  // Classic themes show the open thread by its fill and lit title alone; Strata also bolds it.
  titleOpen: {
    color: theme.colors.foreground,
    fontWeight: theme.appearance ? theme.fontWeight.normal : theme.fontWeight.semibold,
  },
}));

const styles = StyleSheet.create((theme) => ({
  railWrapper: {
    position: "relative",
    flexDirection: "row",
    alignItems: "stretch",
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    userSelect: "none",
  },
  railWrapperDocked: { borderRadius: 0, overflow: "visible" },
  railWrapperFlush: { paddingRight: 0 },
  rowHoverable: framedHoverSurface(theme.colors.surfaceSidebar, theme.colors.surfaceSidebarHover),
  rowSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
  },
  // Classic themes draw no hierarchy line, so they reserve no gutter for one: a thread's mark
  // then sits one indent unit inside its parent's icon, as folder and project rows do.
  railColumn: {
    position: "relative",
    width: theme.appearance ? 0 : 10,
    marginLeft: theme.appearance ? 0 : SIDEBAR_ROW_INSET,
    overflow: "hidden",
    alignSelf: "stretch",
    flexShrink: 0,
  },
  railBranch: { position: "absolute", left: 0, right: 0, top: 0, bottom: "50%" },
  railContinuation: { top: "50%" },
  railStem: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 1.5,
    backgroundColor: treeLineColor(theme),
  },
  railTick: {
    position: "absolute",
    left: 1.5,
    top: "100%",
    width: 7,
    height: 1,
    backgroundColor: treeLineColor(theme),
  },
  railLit: { backgroundColor: theme.appearance ? "transparent" : theme.colors.foreground },
  leadingHoverGroup: hoverGroup(SIDEBAR_LEADING_HOVER_GROUP),
  lineWithPill: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  pressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    minHeight: 22,
    paddingHorizontal: 6,
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.iconButtonRestingBorder,
    backgroundColor: theme.colors.iconButtonRestingBackground,
    flexShrink: 0,
  },
  pillHover: hoverStyle({ backgroundColor: theme.colors.surface3 }),
  pillWarning: {
    backgroundColor: theme.colors.statusWarningTint,
    borderColor: theme.colors.statusWarning,
  },
  pillDanger: {
    backgroundColor: theme.colors.statusDangerTint,
    borderColor: theme.colors.statusDanger,
  },
  pillTouch: { minHeight: 44, minWidth: 44, paddingHorizontal: theme.spacing[2] },
  pillCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  pillCountWarning: { color: theme.colors.statusWarning },
  pillCountDanger: { color: theme.colors.statusDanger },
  outlineInset: { paddingRight: theme.spacing[2] },
  // Without lines each helper level steps in by one indent unit, and the first level lines its
  // marks up with thread marks at that level (the helper line's own border and inset cancel).
  outlineGroup: {
    marginLeft: theme.appearance ? SIDEBAR_INDENT_UNIT : theme.spacing[1],
    paddingBottom: theme.spacing[1],
  },
  outlineRoot: {
    marginLeft: theme.appearance ? -(SIDEBAR_ROW_INSET + theme.borderWidth[1]) : theme.spacing[4],
    marginVertical: theme.spacing[1],
  },
  outlineGuide: {
    borderLeftWidth: theme.appearance ? 0 : theme.borderWidth[1],
    borderLeftColor: outlineGuideColor(theme),
    paddingLeft: theme.appearance ? 0 : theme.spacing[2] - theme.borderWidth[1],
  },
  outlineGuideLit: {
    borderLeftColor: theme.appearance ? "transparent" : theme.colors.foreground,
  },
  helperRow: { flexDirection: "row" },
  helperLine: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    minHeight: 28,
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    paddingLeft: SIDEBAR_ROW_INSET,
    paddingRight: theme.spacing[1],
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
  helperLineHover: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  lineLit: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    borderColor: theme.docked ? theme.colors.border : "transparent",
  },
  lineTouch: { minHeight: 44 },
  disclosureSlot: {
    alignSelf: "stretch",
    width: 16 + theme.spacing[2],
    paddingRight: theme.spacing[2],
    alignItems: "center",
    justifyContent: "center",
  },
  markSlot: { alignSelf: "stretch", width: 16, alignItems: "center", justifyContent: "center" },
  titleClip: { flex: 1, minWidth: 0 },
  helperTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base * (12.5 / 14),
  },
  titleLit: { color: theme.colors.foreground },
  titleOpen: {
    color: theme.colors.foreground,
    fontWeight: theme.appearance ? theme.fontWeight.normal : theme.fontWeight.semibold,
  },
  questionBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.statusWarningTint,
  },
  questionText: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  tip: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], maxWidth: "100%" },
}));

export { threadWantsYou, type OpenThread } from "./thread-outline-model";
