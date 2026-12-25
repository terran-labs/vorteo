import type { AgentQuestion, QuestionInput } from "@getpaseo/protocol/agent-questions";
import { Clock, Image as ImageIcon } from "lucide-react-native";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { isNative, isWeb } from "@/constants/platform";
import { useTimeAgo } from "@/hooks/use-time-ago";
import type { Theme } from "@/styles/theme";
import { formatMessageTimestamp } from "@/utils/time";
import { openOwnerWaitSince, useIsLongWait } from "./long-wait";
import { collectQuestionGallerySlides } from "./media-gallery";
import { parseAskedDate } from "./model";

export type QuestionInputKind = "choice" | "multi" | "confirm" | "text";

export interface QuestionPositionBadge {
  index: number;
  total: number;
  active?: boolean;
}

const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedClockIcon = withUnistyles(Clock);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });

export function questionInputKind(input: QuestionInput | undefined): QuestionInputKind {
  return input?.kind ?? "text";
}

export function questionKindLabel(kind: QuestionInputKind): string {
  switch (kind) {
    case "choice":
      return "Choice";
    case "multi":
      return "Multi-select";
    case "confirm":
      return "Confirm";
    case "text":
      return "Text";
  }
}

export function questionMediaCount(question: AgentQuestion): number {
  return collectQuestionGallerySlides(question).length;
}

/**
 * Live-updating "Asked <relative>" timestamp leaf. Uses `useTimeAgo` so only this tiny text node
 * ticks as time advances, keeping the exact same freshness across sidebar, thread, and modal views.
 * With `waitingSince` it stands out once the owner has kept the question waiting for 30 minutes.
 */
export function QuestionAskedTime({
  askedAt,
  waitingSince,
  compact = false,
  testID,
}: {
  askedAt: string | undefined;
  /** Since when the question waits for the owner; absent once it no longer does. */
  waitingSince?: string | null;
  compact?: boolean;
  testID?: string;
}) {
  const date = useMemo(() => parseAskedDate(askedAt), [askedAt]);
  const age = useTimeAgo(date);
  const longWait = useIsLongWait(waitingSince);
  if (!age) return null;
  return (
    <Text
      selectable={compact ? undefined : isNative || undefined}
      style={[
        compact ? styles.askedCompactText : styles.askedText,
        longWait && styles.askedLongAgo,
      ]}
      numberOfLines={1}
      testID={testID}
    >
      {`Asked ${age}`}
    </Text>
  );
}

function timeOf(date: string | undefined): string | null {
  const parsed = parseAskedDate(date);
  return parsed ? formatMessageTimestamp(parsed) : null;
}

/** The thread decides whether to use its default, so this only says when it was free to. */
function defaultTimeText(question: AgentQuestion): string | null {
  const at = timeOf(question.defaultAppliesAfter);
  if (!at) return null;
  // COMPAT(agentQuestionDefaultWake): added December 2026; older Hosts never say it passed.
  // `defaultPassedAt` is when the Host noticed, which is late if it was off at the time.
  // It can tell the thread without having recorded that, so either stamp counts.
  const told = timeOf(question.defaultNoticeDeliveredAt);
  if (!question.defaultPassedAt && !told) return `Default after ${at}`;
  return `Default time passed at ${at}${told ? `, thread told at ${told}` : ""}`;
}

/**
 * Unified question metadata header shared across Global "All open questions", Thread "This
 * thread's questions" / inline cards, and Expanded focus modals so every view of the same
 * question surfaces identical kind, media count, live Asked time, and default-deadline metadata.
 */
export function QuestionMetaStrip({
  question,
  position,
  testIDPrefix = "open-question",
}: {
  question: AgentQuestion;
  position?: QuestionPositionBadge;
  testIDPrefix?: string;
}) {
  const kind = questionInputKind(question.input);
  const mediaCount = useMemo(() => questionMediaCount(question), [question]);
  const defaultText = useMemo(() => defaultTimeText(question), [question]);

  return (
    <View style={styles.strip} testID={`${testIDPrefix}-meta-${question.id}`}>
      {position ? (
        <View style={[styles.indexBadge, position.active && styles.indexBadgeActive]}>
          <Text style={[styles.indexBadgeText, position.active && styles.indexBadgeTextActive]}>
            {`${position.index + 1} / ${position.total}`}
          </Text>
        </View>
      ) : null}
      <View style={styles.kindTag}>
        <Text style={styles.kindTagText}>{questionKindLabel(kind)}</Text>
      </View>
      {mediaCount > 0 ? (
        <View style={styles.metaChip}>
          <View style={styles.metaChipIcon}>
            <ThemedImageIcon size={12} uniProps={accentIcon} />
          </View>
          <Text style={styles.metaChipText}>
            {mediaCount === 1 ? "1 image" : `${mediaCount} images`}
          </Text>
        </View>
      ) : null}
      <QuestionAskedTime
        askedAt={question.askedAt}
        waitingSince={openOwnerWaitSince(question)}
        testID={`${testIDPrefix}-asked-${question.id}`}
      />
      {defaultText ? (
        <View style={styles.metaChip} testID={`${testIDPrefix}-default-after-${question.id}`}>
          <View style={styles.metaChipIcon}>
            <ThemedClockIcon size={12} uniProps={mutedIcon} />
          </View>
          <Text style={styles.metaChipText}>{defaultText}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  strip: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  indexBadge: {
    minWidth: 22,
    height: 20,
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    alignItems: "center",
    justifyContent: "center",
  },
  indexBadgeActive: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  indexBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  indexBadgeTextActive: {
    color: theme.colors.accentForeground,
  },
  kindTag: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  kindTagText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  metaChip: {
    // In a narrow card a long line wraps instead of running past the edge.
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  // An svg in a row shrinks with the text unless its box may not.
  metaChipIcon: { flexShrink: 0 },
  metaChipText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  askedText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  askedCompactText: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
  },
  // The docked themes keep the quiet age.
  askedLongAgo: theme.docked ? {} : { color: theme.colors.statusWarning },
}));
