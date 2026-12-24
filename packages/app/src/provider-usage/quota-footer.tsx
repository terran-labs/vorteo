import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { taskCardStyles, TASK_CARD_BODY_INSET } from "@/agent-stream/task-card-styles";
import {
  sectionDividerBleedStyle,
  useSectionDividerBleed,
} from "@/components/sidebar/global-card-shell";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE } from "@/styles/theme";
import { quotaFreshness } from "./global-quota";
import { LaneSwatch, type LaneSample } from "./runway-lane";
import type { ProviderUsageView } from "./types";

const CaretClosed = withUnistyles(ChevronRight);
const CaretOpen = withUnistyles(ChevronDown);

/** Disclosure chevron for the Quotas popover: right when closed, down when open. */
export function QuotaCaret({ expanded }: { expanded: boolean }) {
  const Icon = expanded ? CaretOpen : CaretClosed;
  return <Icon size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
}

/** The freshness label counts in seconds at first, so it ticks on its own between polls. */
const FRESHNESS_TICK_MS = 10_000;

interface KeyEntry {
  sample: LaneSample;
  label: string;
}

const KEY_ENTRIES: readonly KeyEntry[] = [
  { sample: "capacity", label: "Plan capacity" },
  { sample: "low", label: "Low, 30% or less" },
  { sample: "critical", label: "Nearly out, under 10%" },
  { sample: "out", label: "Out of quota" },
  { sample: "credits", label: "Prepaid credits" },
  { sample: "fresh", label: "Fresh after a reset" },
  { sample: "unknown", label: "Not known" },
  { sample: "reset", label: "Reset" },
  { sample: "runsOut", label: "Runs out at this pace" },
];

/**
 * Freshness and the lane key. It no longer links to the Usage screen: that screen lists provider
 * sign-ins, not these accounts, and Host settings shows the same reports and settings.
 */
export function QuotaFooter({ view }: { view: ProviderUsageView }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), FRESHNESS_TICK_MS);
    return () => clearInterval(timer);
  }, [view]);
  const freshness = quotaFreshness(view, now);
  const bleed = useSectionDividerBleed();
  const [keyOpen, setKeyOpen] = useState(false);
  const toggleKey = useCallback(() => setKeyOpen((open) => !open), []);
  const keyState = useMemo(() => ({ expanded: keyOpen }), [keyOpen]);
  return (
    <View
      style={[
        taskCardStyles.proseInset,
        taskCardStyles.separator,
        sectionDividerBleedStyle(bleed, TASK_CARD_BODY_INSET),
        styles.footer,
      ]}
    >
      <View style={styles.row}>
        {freshness ? (
          <View style={styles.freshness} testID="global-quota-freshness">
            <View style={[styles.dot, freshness.stale && styles.staleDot]} />
            <Text style={[styles.muted, freshness.stale && styles.stale]} numberOfLines={1}>
              {freshness.label}
            </Text>
          </View>
        ) : (
          <View style={styles.freshness} />
        )}
        <Pressable
          onPress={toggleKey}
          accessibilityRole="button"
          accessibilityState={keyState}
          testID="global-quota-key-toggle"
          hitSlop={6}
          style={styles.keyToggle}
        >
          <Text style={[styles.muted, keyOpen && styles.keyOpen]}>Legend</Text>
          <QuotaCaret expanded={keyOpen} />
        </Pressable>
      </View>
      {keyOpen ? (
        <View style={styles.key} testID="global-quota-key">
          {KEY_ENTRIES.map((entry) => (
            <View key={entry.sample} style={styles.keyEntry}>
              <LaneSwatch sample={entry.sample} />
              <Text style={styles.muted}>{entry.label}</Text>
            </View>
          ))}
          <Text style={[styles.muted, styles.zone]}>
            The line down the rows is now: recorded usage behind it, the projection ahead, 3.5 days
            each way. Height is what is left, and a pinned line is a reset. Times in{" "}
            {Intl.DateTimeFormat().resolvedOptions().timeZone}.
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: { paddingVertical: theme.spacing[2], gap: theme.spacing[2] },
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[3] },
  freshness: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  dot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  staleDot: { backgroundColor: theme.colors.statusWarning },
  muted: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm - 1 },
  stale: { color: theme.colors.statusWarning },
  keyToggle: { flexDirection: "row", alignItems: "center", gap: 2 },
  keyOpen: { color: theme.colors.foregroundMuted },
  key: { flexDirection: "row", flexWrap: "wrap", columnGap: theme.spacing[3], rowGap: 6 },
  keyEntry: { flexDirection: "row", alignItems: "center", gap: 6, width: "45%" },
  zone: { width: "100%", marginTop: 2 },
}));
