import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { hoverStyle } from "@/styles/hover";
import type { CategorySummary } from "./monitor-model";

interface CategoryRailProps {
  categories: readonly CategorySummary[];
  selectedKey: string;
  onSelect: (key: string) => void;
  /** Fill a column that already has its own width and border. */
  embedded?: boolean;
  /** Compact/narrow cards render the rail as a horizontal strip above the rows. */
  horizontal: boolean;
}

function categoryTooltipDescription(category: CategorySummary): string {
  const parts = [`${category.total} tasks`];
  if (category.spinning > 0) parts.push(`${category.spinning} active`);
  if (category.readyToValidate > 0) parts.push(`${category.readyToValidate} ready to validate`);
  if (category.stallSeverity === "red") parts.push("Stalled 60m+ or thread error");
  else if (category.stallSeverity === "amber") parts.push("Stalled 30m+ or thread idle drift");
  return parts.join(" · ");
}

function CategoryRailItem({
  category,
  selected,
  horizontal,
  onSelect,
}: {
  category: CategorySummary;
  selected: boolean;
  horizontal: boolean;
  onSelect: (key: string) => void;
}) {
  const description = categoryTooltipDescription(category);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const handlePress = useCallback(() => onSelect(category.key), [category.key, onSelect]);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="button"
          accessibilityState={accessibilityState}
          accessibilityLabel={`${category.label}. ${description}`}
          testID={`checklist-category-${category.key}`}
          onPress={handlePress}
          style={[
            styles.item,
            horizontal && styles.itemHorizontal,
            selected && styles.itemSelected,
            !selected && styles.itemHoverable,
          ]}
        >
          <View style={styles.labelRow}>
            {category.stallSeverity ? (
              <View
                style={[
                  styles.stallDot,
                  category.stallSeverity === "red" ? styles.stallRed : styles.stallAmber,
                ]}
                testID={`checklist-category-stall-${category.key}`}
              />
            ) : null}
            <Text style={[styles.label, selected && styles.labelSelected]} numberOfLines={1}>
              {category.label}
            </Text>
          </View>

          <View style={styles.counts}>
            {category.spinning > 0 ? (
              <View style={styles.countPill} testID={`checklist-category-spinning-${category.key}`}>
                <View style={styles.spinningDot} />
                <Text style={styles.countText}>{category.spinning}</Text>
              </View>
            ) : null}
            {category.readyToValidate > 0 ? (
              <View
                style={[styles.countPill, styles.readyPill]}
                testID={`checklist-category-ready-${category.key}`}
              >
                <View style={styles.readyDot} />
                <Text style={styles.readyCountText}>{category.readyToValidate}</Text>
              </View>
            ) : null}
            {category.spinning === 0 && category.readyToValidate === 0 ? (
              <Text style={styles.quietCount}>{category.total}</Text>
            ) : null}
          </View>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent maxWidth={280}>
        <TooltipText label={category.label} description={description} />
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Sleek left-hand Category Rail (adapting to a horizontal strip on narrow/compact cards) with All
 * at the top plus every active agent-curated workstream and its live spinning, ready-to-validate,
 * and stall signals.
 */
export function CategoryRail({
  categories,
  selectedKey,
  onSelect,
  horizontal,
  embedded,
}: CategoryRailProps) {
  if (categories.length <= 1) return null;

  if (horizontal) {
    return (
      <View style={styles.horizontalContainer} testID="checklist-category-rail">
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.horizontalContent}
        >
          {categories.map((category) => (
            <CategoryRailItem
              key={category.key}
              category={category}
              selected={category.key === selectedKey}
              horizontal
              onSelect={onSelect}
            />
          ))}
        </ScrollView>
      </View>
    );
  }

  return (
    <View
      style={embedded ? styles.embeddedRail : styles.verticalRail}
      testID="checklist-category-rail"
    >
      {categories.map((category) => (
        <CategoryRailItem
          key={category.key}
          category={category}
          selected={category.key === selectedKey}
          horizontal={false}
          onSelect={onSelect}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  verticalRail: {
    width: 156,
    flexShrink: 0,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.divider,
    paddingVertical: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[1.5],
    gap: 2,
  },
  embeddedRail: {
    paddingVertical: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[1.5],
    gap: 2,
  },
  horizontalContainer: {
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
  },
  horizontalContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 6,
    borderRadius: theme.borderRadius.md,
    minHeight: 30,
  },
  itemHorizontal: {
    flexShrink: 0,
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[2],
  },
  itemSelected: {
    backgroundColor: theme.colors.surface3,
  },
  itemHoverable: hoverStyle({
    backgroundColor: theme.colors.hoverFillSubtle,
  }),
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  stallDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  stallAmber: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  stallRed: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  label: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  labelSelected: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  counts: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  countPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  readyPill: {
    backgroundColor: theme.colors.statusSuccessTint,
  },
  spinningDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: theme.colors.statusDotRunning,
  },
  readyDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: theme.colors.statusDotSuccess,
  },
  countText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontVariant: ["tabular-nums"],
  },
  readyCountText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusSuccess,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  quietCount: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
}));
