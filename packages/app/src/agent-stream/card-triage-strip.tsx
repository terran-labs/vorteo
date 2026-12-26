import { useContext, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { StatusMark, type StatusMarkSurface } from "@/components/status-mark";
import { CompactCountBadgeContext } from "@/components/ui/count-badge";
import type { SidebarStatusKeyState } from "@/utils/sidebar-agent-state";

/**
 * Semantic priority tones for card header & minimized tile triage pills.
 * Urgent tones (`needs_input`, `failed`) receive tinted urgency fills;
 * passive/live tones (`attention`, `running`, `waiting`, `quiet`) stay neutral.
 */
export type CardTriageTone =
  | "needs_input"
  | "failed"
  | "attention"
  | "running"
  | "waiting"
  | "quota_held"
  | "quiet";

export const CARD_TRIAGE_TONE_PRIORITY: readonly CardTriageTone[] = [
  "needs_input",
  "failed",
  "attention",
  "running",
  "waiting",
  "quota_held",
  "quiet",
];

/** Maximum number of triage pills shown inside a minimized tile (< 190px): single primary actionable count. */
export const COMPACT_TRIAGE_MAX_PILLS = 1;

export interface CardTriagePill {
  tone: CardTriageTone;
  /** Canonical status mark drawn ahead of the label, or null for text-only pills. */
  mark?: SidebarStatusKeyState | null;
  /** Optional custom leading glyph (for example, Journal's unread Spark). */
  leadingIcon?: ReactNode;
  /** Label rendered in expanded / full-width headers (e.g. "41", "2 unread", "2 new"). */
  label: string;
  /** Optional shorter label for compact tiles (e.g. "14h" for Goal, "3" for Queue). */
  narrowLabel?: string;
  testID?: string;
  accessibilityLabel?: string;
}

export interface CardHeaderSummary {
  /** Pills ordered in strict operator urgency priority. */
  pills: readonly CardTriagePill[];
  /** Optional quiet suffix shown only when expanded / full-width (e.g. "· 5 done"). */
  suffix?: string | null;
  /** Full breakdown read by screen readers and hover tooltips. */
  accessibilityLabel: string;
}

function toneRank(tone: CardTriageTone): number {
  const index = CARD_TRIAGE_TONE_PRIORITY.indexOf(tone);
  return index === -1 ? CARD_TRIAGE_TONE_PRIORITY.length : index;
}

/** Minimum CardDisclosure width reserved for icon, readable title, chevron, and gaps. */
export const DISCLOSURE_TITLE_AND_CHROME_RESERVE = 108;

/**
 * Selects the pills visible for the current disclosure layout.
 * Compact tiles (< 190px) keep only the single highest-priority actionable pill so narrow tiles
 * stay on one clean horizontal line and never wrap vertically.
 */
export function selectVisibleTriagePills(
  pills: readonly CardTriagePill[],
  compact: boolean,
  maxCompact = COMPACT_TRIAGE_MAX_PILLS,
): CardTriagePill[] {
  const ordered = [...pills].sort((left, right) => toneRank(left.tone) - toneRank(right.tone));
  return compact ? ordered.slice(0, maxCompact) : ordered;
}

/** Deterministic width estimate for one pill so narrow headers compress without layout oscillation. */
export function estimateTriagePillWidth(pill: CardTriagePill, dense: boolean): number {
  const text = dense ? (pill.narrowLabel ?? pill.label) : pill.label;
  const glyphWidth = pill.mark || pill.leadingIcon ? 16 : 0;
  const paddingWidth = dense ? 11 : 14;
  return Math.max(20, Math.ceil(glyphWidth + text.length * 7.5 + paddingWidth));
}

/** Deterministic width estimate for the muted trailing suffix (e.g. "· 3 done"). */
export function estimateTriageSuffixWidth(suffix: string): number {
  return Math.ceil(suffix.length * 6.5 + 10);
}

/**
 * Computes which triage pills and muted suffix fit in the available horizontal budget.
 * Compression is strictly monotonic on the disclosure's own container width (zero feedback loop):
 * 1. Drop the muted suffix ("· 3 done") first before clipping any primary pill or crowding titles.
 * 2. Tighten pill padding before dropping lower-priority pills.
 * 3. Drop lower-priority pills only when the remaining pills exceed `availableWidth`, always
 *    preserving the single highest-priority pill.
 */
export function fitTriageStrip(
  summary: CardHeaderSummary,
  {
    compact,
    maxCompact = COMPACT_TRIAGE_MAX_PILLS,
    availableWidth,
    disclosureWidth,
  }: {
    compact: boolean;
    maxCompact?: number;
    availableWidth?: number;
    disclosureWidth?: number;
  },
): {
  pills: CardTriagePill[];
  showSuffix: boolean;
  densePills: boolean;
} {
  const ordered = selectVisibleTriagePills(summary.pills, compact, maxCompact);
  if (ordered.length === 0) return { pills: [], showSuffix: false, densePills: false };
  if (compact) return { pills: ordered, showSuffix: false, densePills: true };

  const suffix = summary.suffix ?? null;
  const suffixWidth = suffix ? estimateTriageSuffixWidth(suffix) : 0;
  const normalPillWidths = ordered.map((pill) => estimateTriagePillWidth(pill, false));
  const normalPillsTotal =
    normalPillWidths.reduce((total, item) => total + item, 0) + Math.max(0, ordered.length - 1) * 4;

  if (availableWidth === undefined) {
    return { pills: ordered, showSuffix: Boolean(suffix), densePills: false };
  }

  const suffixFitsBudget =
    Boolean(suffix) &&
    normalPillsTotal + suffixWidth <= availableWidth &&
    (disclosureWidth === undefined ||
      ordered.length <= 1 ||
      disclosureWidth >= DISCLOSURE_TITLE_AND_CHROME_RESERVE + normalPillsTotal + suffixWidth);

  if (normalPillsTotal <= availableWidth) {
    return { pills: ordered, showSuffix: suffixFitsBudget, densePills: false };
  }

  // Tighter pill padding buys room for one more primary pill before dropping lower-priority pills.
  const densePillWidths = ordered.map((pill) => estimateTriagePillWidth(pill, true));
  const fitted: CardTriagePill[] = [ordered[0]];
  let used = densePillWidths[0];
  for (let index = 1; index < ordered.length; index += 1) {
    const nextWidth = used + 3 + densePillWidths[index];
    if (nextWidth > availableWidth) break;
    fitted.push(ordered[index]);
    used = nextWidth;
  }
  return { pills: fitted, showSuffix: false, densePills: true };
}

export interface CardTriageStripProps {
  summary: CardHeaderSummary;
  /** Override compact tile clamping; defaults to reading `CompactCountBadgeContext`. */
  compact?: boolean;
  /** Surface under status marks so alert/cross knockouts match the container fill. */
  surface?: StatusMarkSurface;
  testID?: string;
}

/**
 * Shared semantic triage pill strip used by both expanded card headers and minimized tiles.
 * Because both states derive from the same `CardHeaderSummary`, collapsed tiles and expanded
 * headers never contradict each other.
 */
export function CardTriageStrip({
  summary,
  compact: compactProp,
  surface = "surfaceSidebar",
  testID,
}: CardTriageStripProps): ReactElement | null {
  const layout = useContext(CompactCountBadgeContext);
  // Minimized tiles (< 190px, `layout.narrow`) show only the single highest-priority actionable
  // count on one horizontal line; wider headers keep full parity while compressing progressively.
  const compact = compactProp ?? layout.narrow;
  const plain = layout.plain === true;
  const {
    pills: visible,
    showSuffix,
    densePills,
  } = fitTriageStrip(summary, {
    compact,
    maxCompact: plain ? COMPACT_TRIAGE_MAX_PILLS : 2,
    availableWidth: compactProp === undefined ? layout.availableWidth : undefined,
    disclosureWidth: compactProp === undefined ? layout.disclosureWidth : undefined,
  });
  if (visible.length === 0) return null;

  return (
    <View
      style={[
        styles.strip,
        densePills && styles.denseStrip,
        plain && styles.plainStrip,
        compact && (plain ? styles.compactStrip : styles.compactStripDocked),
      ]}
      accessibilityLabel={summary.accessibilityLabel}
      testID={testID}
    >
      {visible.map((pill, index) => {
        const text = compact || densePills ? (pill.narrowLabel ?? pill.label) : pill.label;
        const isQuietCompact = compact && pill.tone === "quiet" && !pill.mark && !pill.leadingIcon;
        return (
          <View
            key={`${pill.tone}:${pill.testID ?? index}`}
            style={[
              styles.pill,
              plain ? styles.plainPill : pillToneStyle(pill.tone),
              (compact || densePills) && (plain ? styles.compactPlainPill : styles.compactPill),
              isQuietCompact && styles.compactQuietPill,
            ]}
            testID={pill.testID}
          >
            {pill.mark ? <StatusMark state={pill.mark} surface={surface} /> : pill.leadingIcon}
            <Text
              style={[
                styles.label,
                labelToneStyle(pill.tone, plain),
                (compact || densePills) && styles.compactLabel,
              ]}
              accessibilityLabel={pill.accessibilityLabel}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {text}
            </Text>
          </View>
        );
      })}
      {showSuffix && summary.suffix ? (
        <Text style={styles.suffix} numberOfLines={1}>
          {summary.suffix}
        </Text>
      ) : null}
    </View>
  );
}

function pillToneStyle(tone: CardTriageTone) {
  switch (tone) {
    case "needs_input":
      return styles.pillNeedsInput;
    case "failed":
      return styles.pillFailed;
    default:
      return styles.pillNeutral;
  }
}

function labelToneStyle(tone: CardTriageTone, plain = false) {
  switch (tone) {
    case "needs_input":
      return styles.labelNeedsInput;
    case "failed":
      return styles.labelFailed;
    case "attention":
      return plain ? styles.labelMuted : styles.labelAttention;
    default:
      return styles.labelMuted;
  }
}

const styles = StyleSheet.create((theme) => ({
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
    flexShrink: 1,
  },
  denseStrip: {
    gap: 3,
  },
  plainStrip: {
    gap: 8,
  },
  compactStrip: {
    maxWidth: "100%",
    flexShrink: 1,
    gap: 4,
    justifyContent: "center",
    flexWrap: "nowrap",
  },
  compactStripDocked: {
    maxWidth: "100%",
    flexShrink: 1,
    gap: 3,
    justifyContent: "center",
    flexWrap: "wrap",
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: theme.borderRadius.md,
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: theme.spacing[0.5],
    justifyContent: "center",
    flexShrink: 0,
  },
  plainPill: {
    minWidth: 0,
    paddingHorizontal: 0,
    paddingVertical: 0,
    backgroundColor: "transparent",
    gap: 4,
  },
  compactPlainPill: {
    minWidth: 0,
    flexShrink: 1,
  },
  compactPill: {
    minWidth: 0,
    paddingHorizontal: 5,
    paddingVertical: 1,
    gap: 3,
    flexShrink: 1,
  },
  compactQuietPill: {
    paddingHorizontal: 0,
    paddingVertical: 0,
    backgroundColor: "transparent",
  },
  pillNeedsInput: {
    backgroundColor: theme.colors.statusWarningTint,
  },
  pillFailed: {
    backgroundColor: theme.colors.statusDangerTint,
  },
  pillNeutral: {
    backgroundColor: theme.colors.countBadgeBackground,
  },
  label: {
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  compactLabel: {
    flexShrink: 1,
    textAlign: "center",
  },
  labelNeedsInput: {
    color: theme.colors.statusWarning,
    fontWeight: theme.fontWeight.medium,
  },
  labelFailed: {
    color: theme.colors.statusDanger,
    fontWeight: theme.fontWeight.medium,
  },
  labelAttention: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  labelMuted: {
    color: theme.colors.foregroundMuted,
  },
  suffix: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.sm,
    marginLeft: 2,
    flexShrink: 0,
  },
}));
