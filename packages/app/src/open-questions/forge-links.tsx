import { ArrowUpRight } from "lucide-react-native";
import { useCallback, useMemo } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { getForgePresentation } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import type { QuestionForgeLink } from "./forge-references";

const ThemedArrow = withUnistyles(ArrowUpRight);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accentText });
const primaryIcon = (theme: Theme) => ({ color: theme.colors.foreground });

function ForgeLinkChip({ link, testIDPrefix }: { link: QuestionForgeLink; testIDPrefix: string }) {
  const brandLabel = getForgePresentation(link.forge).brandLabel;
  const isPr = link.kind === "pr";
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation?.();
      void openExternalUrl(link.href);
    },
    [link.href],
  );
  const chipStyle = useMemo(
    () => [
      styles.chip,
      isPr && styles.chipPr,
      link.isPrimaryPullRequest && styles.chipPrimary,
      styles.chipHoverable,
    ],
    [isPr, link.isPrimaryPullRequest],
  );
  const accessibilityLabel = link.title
    ? `Open ${link.label} (${link.title}) on ${brandLabel}`
    : `Open ${link.label} on ${brandLabel}`;

  return (
    <PressHighlight
      onPress={handlePress}
      style={chipStyle}
      accessibilityRole="link"
      accessibilityLabel={accessibilityLabel}
      testID={`${testIDPrefix}-forge-link-${link.kind}-${link.number || "pr"}`}
    >
      <ForgeBrandIcon
        iconKind={link.forge}
        size={link.isPrimaryPullRequest ? 13 : 12}
        uniProps={isPr ? accentIcon : primaryIcon}
      />
      <Text style={[styles.chipLabel, isPr && styles.chipLabelPr]} numberOfLines={1}>
        {link.label}
      </Text>
      {link.isPrimaryPullRequest && link.title ? (
        <Text style={styles.chipTitle} numberOfLines={1}>
          {link.title}
        </Text>
      ) : null}
      {link.isPrimaryPullRequest && link.stateLabel ? (
        <View style={styles.stateBadge}>
          <Text style={styles.stateBadgeText}>{link.stateLabel}</Text>
        </View>
      ) : null}
      <ThemedArrow size={11} uniProps={isPr ? accentIcon : mutedIcon} />
    </PressHighlight>
  );
}

/**
 * Direct external GitHub/forge PR and issue links for an Open Question, with inline brand icons.
 */
export function QuestionForgeLinks({
  links,
  testIDPrefix,
}: {
  links: readonly QuestionForgeLink[];
  testIDPrefix: string;
}) {
  if (links.length === 0) return null;
  return (
    <View style={styles.row} testID={`${testIDPrefix}-forge-links`}>
      {links.map((link) => (
        <ForgeLinkChip key={link.key} link={link} testIDPrefix={testIDPrefix} />
      ))}
    </View>
  );
}

function formatSummaryLabel(
  links: readonly QuestionForgeLink[],
  primary: QuestionForgeLink,
): string {
  if (links.length === 1) return primary.label;
  if (primary.kind === "pr") return `${primary.label} +${links.length - 1}`;
  return `${links.length} GitHub`;
}

/**
 * Compact header/rail indicator showing that a question is associated with GitHub PR(s) or issue(s).
 */
export function QuestionForgeSummaryBadge({
  links,
  compact = false,
}: {
  links: readonly QuestionForgeLink[];
  compact?: boolean;
}) {
  if (links.length === 0) return null;
  const primaryPr = links.find((link) => link.kind === "pr") ?? links[0]!;
  const label = formatSummaryLabel(links, primaryPr);

  return (
    <View style={styles.summaryBadge}>
      <ForgeBrandIcon
        iconKind={primaryPr.forge}
        size={compact ? 11 : 12}
        uniProps={primaryPr.kind === "pr" ? accentIcon : mutedIcon}
      />
      <Text style={[styles.summaryText, primaryPr.kind === "pr" && styles.summaryTextPr]}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
    marginTop: 2,
    marginBottom: 2,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 3,
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
  },
  chipPr: {
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.accentSubtle,
  },
  chipPrimary: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 4,
  },
  chipHoverable: hoverStyle(
    { backgroundColor: theme.colors.interactionHighlight },
    isWeb ? { cursor: "pointer" as unknown as undefined } : undefined,
  ),
  chipLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  chipLabelPr: {
    color: theme.colors.accentText,
  },
  chipTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
    maxWidth: 260,
  },
  stateBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  stateBadgeText: {
    color: theme.colors.foregroundMuted,
    fontSize: 10,
    fontWeight: theme.fontWeight.medium,
  },
  summaryBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  summaryText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  summaryTextPr: {
    color: theme.colors.accentText,
  },
}));
