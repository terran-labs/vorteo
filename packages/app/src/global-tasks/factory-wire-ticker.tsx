import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import type { GlobalWireEvent } from "./model";

function formatClock(timestampMs: number): string {
  const date = new Date(timestampMs);
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function wireTagStyle(tone: GlobalWireEvent["tone"]) {
  if (tone === "success") return styles.tagSuccess;
  if (tone === "danger") return styles.tagDanger;
  if (tone === "warning") return styles.tagWarning;
  return styles.tagAccent;
}

function WireEventChip({
  event,
  onSelectThread,
}: {
  event: GlobalWireEvent;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const handlePress = useCallback(
    () => onSelectThread(event.serverId, event.agentId),
    [event.agentId, event.serverId, onSelectThread],
  );
  const tagStyle = wireTagStyle(event.tone);

  return (
    <PressHighlight
      onPress={handlePress}
      style={styles.item}
      accessibilityRole="button"
      accessibilityLabel={`${event.tag}: ${event.headline}`}
      testID={`factory-wire-${event.id}`}
    >
      <Text style={styles.time}>{formatClock(event.timestampMs)}</Text>
      <View style={[styles.tag, tagStyle]}>
        <Text style={styles.tagText}>{event.tag}</Text>
      </View>
      <Text style={styles.headline} numberOfLines={1}>
        {event.headline}
      </Text>
    </PressHighlight>
  );
}

/**
 * Live scrolling Factory Wire ticker shared across Bridge, Wallboard, and Gantt modes.
 * Clicking any event jumps directly to its owning thread.
 */
export function FactoryWireTicker({
  events,
  onSelectThread,
  position = "top",
}: {
  events: readonly GlobalWireEvent[];
  onSelectThread: (serverId: string, agentId: string) => void;
  position?: "top" | "bottom";
}) {
  if (events.length === 0) return null;
  return (
    <View
      style={[styles.bar, position === "bottom" ? styles.barBottom : styles.barTop]}
      testID="global-tasks-factory-wire"
    >
      <View style={styles.liveBadge}>
        <View style={styles.liveDot} />
        <Text style={styles.liveText}>LIVE WIRE</Text>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {events.map((event) => (
          <WireEventChip key={event.id} event={event} onSelectThread={onSelectThread} />
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    backgroundColor: theme.colors.surface1,
  },
  barTop: {
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  barBottom: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
  },
  liveBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentSubtle,
    flexShrink: 0,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.accent,
  },
  liveText: {
    fontSize: 10,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.accent,
    letterSpacing: 0.6,
  },
  scrollContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingRight: theme.spacing[4],
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
    paddingHorizontal: 4,
    borderRadius: theme.borderRadius.sm,
  },
  time: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    fontVariant: ["tabular-nums"],
  },
  tag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
  },
  tagSuccess: {
    backgroundColor: "rgba(34, 197, 94, 0.16)",
  },
  tagDanger: {
    backgroundColor: "rgba(239, 68, 68, 0.18)",
  },
  tagWarning: {
    backgroundColor: "rgba(245, 158, 11, 0.18)",
  },
  tagAccent: {
    backgroundColor: theme.colors.accentSubtle,
  },
  tagText: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    letterSpacing: 0.3,
  },
  headline: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    maxWidth: 320,
  },
}));
