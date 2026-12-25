import { CalendarClock, ChevronDown, ChevronRight, Undo2 } from "lucide-react-native";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { i18n } from "@/i18n/i18next";
import { filledHoverStyle, hoverGroup, hoverStyle, revealOnGroupHover } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";

const ThemedPostpone = withUnistyles(CalendarClock);
const ThemedBringBack = withUnistyles(Undo2);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const QUESTION_ROW_HOVER_GROUP = "question-row";
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function toggleLabel(postponed: boolean): string {
  return i18n.t(postponed ? "sidebar.questions.bringBack" : "sidebar.questions.postpone");
}

export function postponedCountLabel(count: number): string {
  return i18n.t("sidebar.questions.postponedCount", { count });
}

/** Postpone, or Bring back, on a question's card. */
export function PostponeButton({
  postponed,
  onPress,
  size = "sm",
  testID,
}: {
  postponed: boolean;
  onPress: () => void;
  size?: "sm" | "md";
  testID?: string;
}) {
  return (
    <Button
      variant="ghost"
      size={size}
      leftIcon={postponed ? Undo2 : CalendarClock}
      onPress={onPress}
      testID={testID}
    >
      {toggleLabel(postponed)}
    </Button>
  );
}

/** The same press as an icon on a sidebar row, beside the row's own buttons. */
export function PostponeIconButton({
  postponed,
  title,
  onPress,
}: {
  postponed: boolean;
  /** The question, for a screen reader. */
  title: string;
  onPress: () => void;
}) {
  const actionSize = useSidebarActionSize();
  const press = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      onPress();
    },
    [onPress],
  );
  const style = useMemo(() => [styles.iconButton, actionSize], [actionSize]);
  const label = toggleLabel(postponed);
  const Icon = postponed ? ThemedBringBack : ThemedPostpone;
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          onPress={press}
          style={style}
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${title}`}
          testID={postponed ? "global-question-bring-back" : "global-question-postpone"}
        >
          <Icon size={14} uniProps={mutedIcon} />
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

/** An active sidebar row that shows Postpone while the pointer or keyboard focus is on it. */
export function PostponableRow({
  title,
  row,
  onPostpone,
  yieldsSpace = false,
}: {
  title: string;
  row: (action: ReactNode) => ReactNode;
  onPostpone?: () => void;
  /** The row's own buttons leave its title little room, so a hidden Postpone takes none of it. */
  yieldsSpace?: boolean;
}) {
  const touch = useVortonTouch();
  // Touch has no pointer to rest on a row; there the question's card has the button.
  const action =
    onPostpone && !touch ? (
      <View style={yieldsSpace ? styles.revealYielding : styles.reveal}>
        <PostponeIconButton postponed={false} title={title} onPress={onPostpone} />
      </View>
    ) : null;
  return <View style={styles.hoverRow}>{row(action)}</View>;
}

/** How many are put off, quieter than the count of what waits. */
export function PostponedCount({ count }: { count: number }) {
  if (count === 0) return null;
  const label = postponedCountLabel(count);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <View
          style={styles.count}
          accessible
          accessibilityLabel={label}
          testID="global-questions-postponed-count"
        >
          <ThemedPostpone size={11} uniProps={mutedIcon} />
          <Text style={styles.countText}>{String(count)}</Text>
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" offset={6}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

/** The Postponed accordion at the foot of a Questions list. Folded each time it appears. */
export function PostponedSection({
  count,
  open = false,
  children,
}: {
  count: number;
  /** Unfolds it, such as while a search matches something inside. */
  open?: boolean;
  children: ReactNode;
}) {
  const touch = useVortonTouch();
  const [unfolded, setUnfolded] = useState(false);
  const toggle = useCallback(() => setUnfolded((value) => !value), []);
  if (count === 0) return null;
  const expanded = unfolded || open;
  const Chevron = expanded ? ThemedChevronDown : ThemedChevronRight;
  return (
    <View testID="questions-postponed-section">
      <PressHighlight
        onPress={toggle}
        style={[styles.header, touch ? styles.headerTouch : styles.headerDesktop]}
        accessibilityRole="button"
        aria-expanded={expanded}
        accessibilityLabel={postponedCountLabel(count)}
        testID="questions-postponed-toggle"
      >
        <Chevron size={14} uniProps={mutedIcon} />
        <Text style={styles.headerText}>{i18n.t("sidebar.questions.postponed")}</Text>
        <Text style={styles.countText}>{String(count)}</Text>
      </PressHighlight>
      {expanded ? children : null}
    </View>
  );
}

/** One postponed member in the sidebar: the row opens its card, the button brings it back. */
export function PostponedRow({
  memberKey,
  title,
  onOpen,
  onBringBack,
}: {
  memberKey: string;
  title: string;
  onOpen: (key: string) => void;
  onBringBack: () => void;
}) {
  const touch = useVortonTouch();
  const open = useCallback(() => onOpen(memberKey), [memberKey, onOpen]);
  return (
    <View
      style={[styles.row, touch ? styles.headerTouch : styles.headerDesktop]}
      testID="global-postponed-row"
    >
      <PressHighlight
        onPress={open}
        style={styles.rowMain}
        accessibilityRole="button"
        accessibilityLabel={title}
      >
        <Text style={styles.rowText} numberOfLines={1}>
          {title}
        </Text>
      </PressHighlight>
      <PostponeIconButton postponed title={title} onPress={onBringBack} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  hoverRow: hoverGroup(QUESTION_ROW_HOVER_GROUP),
  reveal: revealOnGroupHover(QUESTION_ROW_HOVER_GROUP),
  revealYielding: revealOnGroupHover(QUESTION_ROW_HOVER_GROUP, { gap: theme.spacing[2] }),
  iconButton: {
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    ...filledHoverStyle(theme, theme.colors.surface3),
  },
  count: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 },
  countText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginHorizontal: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  headerDesktop: { height: 36 },
  headerTouch: { height: 44 },
  headerText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[2],
    paddingRight: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    alignSelf: "stretch",
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
  },
  rowText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
