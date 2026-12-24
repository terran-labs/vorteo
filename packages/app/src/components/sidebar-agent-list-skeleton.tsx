import { useMemo } from "react";
import { Animated, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { sidebarIndentStyle } from "@/components/sidebar/indent";
import { useSidebarRowDensity } from "@/components/sidebar/use-sidebar-row-density";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { useVortonTouch } from "@/vorton-touch";

const SECTION_OPACITIES: readonly number[] = [1, 0.7, 0.4];
const SECTION_KEYS = SECTION_OPACITIES.map((_, i) => `skeleton-section-${i}`);
const ROW_KEYS_BY_SECTION: readonly (readonly string[])[] = SECTION_OPACITIES.map((_, sIdx) =>
  [0, 1, 2].map((r) => `skeleton-row-${sIdx}-${r}`),
);
const ROW_TITLE_STYLE_KEYS = ["rowTitleLong", "rowTitleMedium", "rowTitleWide"] as const;

// The loaded rows' own indents: a root folder row, and the thread lines one level inside it.
const HEADER_INDENT = sidebarIndentStyle(0);
const ROW_INDENT = sidebarIndentStyle(1);

function SkeletonSection({
  pulse,
  sectionOpacity,
  sectionIdx,
  touch,
}: {
  pulse: Animated.Value;
  sectionOpacity: number;
  sectionIdx: number;
  touch: boolean;
}) {
  // The folder row's density: its height and the space under it, as the loaded row reads them.
  const density = useSidebarRowDensity();
  const sectionStyle = useMemo(
    () => [styles.section, { opacity: sectionOpacity }],
    [sectionOpacity],
  );
  const headerStyle = useMemo(() => [styles.sectionHeader, density, HEADER_INDENT], [density]);
  const rowStyle = useMemo(() => [styles.row, touch && styles.rowTouch, ROW_INDENT], [touch]);
  return (
    <View style={sectionStyle}>
      <View style={headerStyle}>
        <View style={styles.leadingSlot}>
          <SkeletonPulse pulse={pulse} style={styles.folderIcon} />
        </View>
        <SkeletonPulse pulse={pulse} style={styles.sectionTitle} />
      </View>

      {ROW_KEYS_BY_SECTION[sectionIdx]?.map((key, rowIdx) => (
        <View key={key} style={rowStyle}>
          <View style={styles.markSlot}>
            <SkeletonPulse pulse={pulse} style={styles.rowDot} />
          </View>
          <SkeletonPulse
            pulse={pulse}
            style={styles[ROW_TITLE_STYLE_KEYS[rowIdx % ROW_TITLE_STYLE_KEYS.length]]}
          />
        </View>
      ))}
    </View>
  );
}

export function SidebarAgentListSkeleton({
  sections = SECTION_OPACITIES.length,
  testID = "sidebar-agent-list-skeleton",
}: {
  /** Number of pulsing folder/thread groups to show; pass 1 for inline pending-host loading. */
  sections?: number;
  testID?: string;
} = {}) {
  const pulse = useSkeletonPulse();
  const touch = useVortonTouch();
  const count = Math.max(1, Math.min(SECTION_OPACITIES.length, sections));
  const compact = count < SECTION_OPACITIES.length;

  return (
    <View style={[styles.container, compact && styles.compactContainer]} testID={testID}>
      {SECTION_OPACITIES.slice(0, count).map((sectionOpacity, sectionIdx) => (
        <SkeletonSection
          key={SECTION_KEYS[sectionIdx]}
          pulse={pulse}
          sectionOpacity={sectionOpacity}
          sectionIdx={sectionIdx}
          touch={touch}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
  compactContainer: {
    flex: 0,
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[1],
  },
  section: {
    marginHorizontal: theme.spacing[2],
    marginBottom: theme.spacing[2],
  },
  // A folder row: the density hook supplies its height, right padding and bottom margin.
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // The container rows' leading slot, holding the 14px folder glyph.
  leadingSlot: {
    width: theme.iconSize.md,
    height: 20,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  folderIcon: {
    width: 14,
    height: 14,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  sectionTitle: {
    width: "42%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  // A thread line: 28px in a docked frame, 32px floating, 44px on touch.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: theme.docked ? 28 : 32,
    paddingRight: theme.spacing[2],
  },
  rowTouch: {
    minHeight: 44,
  },
  markSlot: {
    alignSelf: "stretch",
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  rowDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  rowTitleLong: {
    width: "74%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  rowTitleMedium: {
    width: "58%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  rowTitleWide: {
    width: "82%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
}));
