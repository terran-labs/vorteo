import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatResetIn } from "@/provider-usage/format";
import { RemainingRingGlyph } from "@/provider-usage/remaining-ring";
import { ringReading, wholePercent } from "@/provider-usage/ring-reading";
import type { ProviderUsageWindow } from "@/provider-usage/types";
import { VORTON_INLINE_PILL } from "@/vorton-touch";

export interface QuotaRingReading {
  /** What is left, 0 to 100; null when the window reported no reading. */
  remaining: number | null;
  /** "90% left", "used up", or null without a reading. */
  value: string | null;
  /** The tooltip, one line each: the reading, then when it runs out or resets. */
  detail: string[];
}

/** What one usage window's ring shows and says. The ring fills with what is left. */
export function quotaRingReading(window: ProviderUsageWindow): QuotaRingReading {
  let remaining: number | null = null;
  if (window.remainingPct != null) remaining = window.remainingPct;
  else if (window.usedPct != null) remaining = 100 - window.usedPct;
  if (remaining !== null) remaining = Math.max(0, Math.min(100, remaining));
  const left = remaining === null ? null : wholePercent(remaining);
  let value: string | null = null;
  if (left !== null) value = left === 0 ? "used up" : `${left}% left`;
  const detail = [
    left === null ? `${window.label} · no reading` : `${window.label} · ${100 - left}% used`,
  ];
  const runsOut =
    window.runsOutAt != null && window.shortfallPct != null
      ? formatResetIn(window.runsOutAt)
      : null;
  if (runsOut) detail.push(`Runs out ${runsOut} at this pace`);
  const resets = formatResetIn(window.resetsAt);
  if (resets) detail.push(`Resets ${resets}`);
  return { remaining, value, detail };
}

/**
 * A connection's usage windows as small rings on one wrapping line: weekly, a model's own weekly
 * limit, the five-hour window, whichever the account reports. Hovering, focusing or tapping a ring
 * says how much is used and when the window resets or runs out.
 */
export function ConnectionQuotaRings({
  accountId,
  windows,
}: {
  accountId: string;
  windows: readonly ProviderUsageWindow[];
}) {
  if (windows.length === 0) return null;
  return (
    <View style={styles.rings} testID={`provider-connection-usage-${accountId}`}>
      {windows.map((window) => (
        <QuotaRing key={window.id} window={window} />
      ))}
    </View>
  );
}

function QuotaRing({ window }: { window: ProviderUsageWindow }) {
  const reading = quotaRingReading(window);
  const ring = ringReading(
    reading.remaining === null
      ? null
      : { name: window.label, remaining: reading.remaining, resetsAt: window.resetsAt },
    null,
  );
  const spoken = [window.label, reading.value, ...reading.detail.slice(1)]
    .filter((part) => part !== null)
    .join(", ");
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={spoken}
          dataSet={VORTON_INLINE_PILL}
          style={styles.ring}
          testID={`provider-connection-ring-${window.id}`}
        >
          <RemainingRingGlyph ring={ring} size={RING_SIZE} />
          <Text style={styles.label}>
            {window.label}
            {reading.value ? <Text style={styles.value}>{` ${reading.value}`}</Text> : null}
          </Text>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" offset={8}>
        {reading.detail.map((line) => (
          <Text key={line} style={styles.detail}>
            {line}
          </Text>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

const RING_SIZE = 26;

const styles = StyleSheet.create((theme) => ({
  rings: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[4],
    rowGap: theme.spacing[1],
  },
  ring: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  value: { color: theme.colors.foreground, fontVariant: ["tabular-nums"] },
  detail: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
