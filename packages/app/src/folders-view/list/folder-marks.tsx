import { useMemo, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DiffStat } from "@/components/diff-stat";
import { useSidebarRowItems } from "@/components/sidebar/display-preferences/model";
import {
  SIDEBAR_CALM_OPACITY,
  SIDEBAR_LIT_OPACITY,
  SidebarRowToneContext,
} from "@/components/sidebar/row-tone";
import {
  SidebarTimestamp,
  useSidebarWorkspaceTrailing,
} from "@/components/sidebar/workspace-trailing";
import { SIDEBAR_OPTIONAL_MARKS_WIDTH, useSidebarWidth } from "@/components/sidebar/sidebar-width";
import { QueueCountBadge } from "@/message-queue/workspace-queue-count";
import { OpenQuestionCountBadge } from "@/open-questions/workspace-count";
import { SubagentCountBadge } from "@/subagents/workspace-count";
import { ChecklistProgressFlower } from "@/task-checklist/progress-flower";
import type { FolderSummary } from "../state/folder-summaries";

/**
 * One line of marks that leaves out whole marks from its end when the row runs out of room, so
 * none is cut in half: what does not fit wraps to a line below, which is not drawn.
 */
function WholeMarks({ style, children }: { style: StyleProp<ViewStyle>; children: ReactNode }) {
  return (
    <View style={[styles.wholeMarks, style]}>
      {/* Holds the first line's place, so a first mark that does not fit wraps away too. */}
      <View style={styles.lineStart} />
      {children}
    </View>
  );
}

/**
 * The lines changed or the last activity, as the display menu chooses. Changed lines keep their
 * place beside a long name. Beside marks the date is the first thing to give way.
 */
function FolderTrailing({ summary, yields }: { summary: FolderSummary; yields: boolean }) {
  const trailing = useSidebarWorkspaceTrailing();
  const { changedAt, additions, deletions } = summary;
  const changed = useMemo(() => (changedAt === null ? null : new Date(changedAt)), [changedAt]);
  if (trailing === "diff" && additions + deletions > 0) {
    return (
      <View style={styles.fixed}>
        <DiffStat additions={additions} deletions={deletions} hideZero />
      </View>
    );
  }
  if (trailing !== "timestamp" || !changed) return null;
  if (!yields) {
    return (
      <View style={styles.fixed}>
        <SidebarTimestamp enteredAt={changed} />
      </View>
    );
  }
  return (
    <WholeMarks style={styles.date}>
      <View style={styles.dateLabel}>
        <SidebarTimestamp enteredAt={changed} />
      </View>
    </WholeMarks>
  );
}

/** The end of a folder's row where threads are counted beside its name: only what it chose to say. */
export function FolderRowEnd({ summary }: { summary: FolderSummary }) {
  return (
    <SidebarRowToneContext.Provider value="calm">
      <View style={styles.push} />
      <FolderTrailing summary={summary} yields={false} />
    </SidebarRowToneContext.Provider>
  );
}

/**
 * What a folded folder says for the threads it hides, in a Space row's own marks, order and quiet
 * look: they are as bright as the name, and a narrow sidebar or the activity marks switched off
 * leaves them out. In a full row the date gives way first, then a long name down to its floor,
 * then the marks from the last one, so the open questions stay longest.
 */
export function FolderMarks({
  folderId,
  summary,
  lit,
}: {
  folderId: string;
  summary: FolderSummary;
  lit: boolean;
}) {
  const { activityBadges } = useSidebarRowItems();
  const wide = useSidebarWidth() >= SIDEBAR_OPTIONAL_MARKS_WIDTH;
  const { openQuestions, queuedMessages, workingHelpers } = summary;
  const shown = activityBadges && wide;
  const counted = shown && openQuestions + queuedMessages + workingHelpers > 0;
  const { completed, total, active, blocked, credit } = summary;
  const marks = useMemo(
    () =>
      shown && (counted || total > 0) ? (
        <WholeMarks style={lit ? styles.litMarks : styles.calmMarks}>
          <OpenQuestionCountBadge
            count={openQuestions}
            testID={`folder-sidebar-questions-${folderId}`}
          />
          <QueueCountBadge count={queuedMessages} testID={`folder-sidebar-queue-${folderId}`} />
          <SubagentCountBadge
            count={workingHelpers}
            testID={`folder-sidebar-helpers-${folderId}`}
          />
          <ChecklistProgressFlower
            completed={completed}
            total={total}
            active={active}
            blocked={blocked}
            credit={credit}
            testID={`folder-sidebar-progress-${folderId}`}
          />
        </WholeMarks>
      ) : null,
    [
      active,
      blocked,
      completed,
      counted,
      credit,
      folderId,
      lit,
      openQuestions,
      queuedMessages,
      shown,
      total,
      workingHelpers,
    ],
  );
  return (
    <SidebarRowToneContext.Provider value={lit ? "lit" : "calm"}>
      <View style={styles.push} />
      <FolderTrailing summary={summary} yields />
      {marks}
    </SidebarRowToneContext.Provider>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Moves the date and the marks to where the row's controls begin, without a row gap of its own.
  push: { flexGrow: 1, marginLeft: -theme.spacing[2] },
  fixed: { flexShrink: 0 },
  // The date brings its row gap along, so a date that is left out takes no room from the marks.
  date: { flexShrink: 1_000_000, marginLeft: -theme.spacing[2] },
  dateLabel: { flexShrink: 0, paddingLeft: theme.spacing[2] },
  calmMarks: { opacity: SIDEBAR_CALM_OPACITY },
  litMarks: { opacity: SIDEBAR_LIT_OPACITY },
  wholeMarks: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    alignContent: "flex-start",
    flexShrink: 1,
    minWidth: 0,
    height: 24,
    columnGap: theme.spacing[1],
    overflow: "hidden",
  },
  lineStart: { width: 0, height: 24, marginRight: -theme.spacing[1] },
}));
