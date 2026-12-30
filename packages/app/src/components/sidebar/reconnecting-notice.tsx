import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import type { Theme } from "@/styles/theme";
import { useOptionalSidebarModel } from "./sidebar-model";

const Spinner = withUnistyles(LoadingSpinner);
const iconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Subtle reconnecting status shown while the sidebar already paints warm cached rows
 * and waits for live host hydration to complete.
 */
export function SidebarReconnectingNotice({ compact = false }: { compact?: boolean }) {
  const model = useOptionalSidebarModel();
  const syncStatus = useSidebarSyncStatus((state) => state.status);
  const syncRetrying = useSidebarSyncStatus((state) => state.retrying);

  if (isDemoSession() || isIsolatedDemoPreview) return null;
  if (!model) return null;
  // Avoid duplicating the sync notice when it is already explaining a reconnect or retry.
  if (syncStatus === "pending" || syncStatus === "syncing" || syncRetrying) return null;

  const showingCachedWhileConnecting =
    model.hasPendingHostLoad === true &&
    model.hasAnyCachedSnapshot === true &&
    model.hasAnyHydratedHost !== true;

  if (!showingCachedWhileConnecting) return null;

  return (
    <View
      style={compact ? styles.rail : styles.row}
      accessibilityRole="text"
      accessibilityLabel="Reconnecting to host"
      testID="sidebar-reconnecting-status"
    >
      <Spinner size={12} uniProps={iconColor} />
      {!compact && (
        <Text style={styles.label} numberOfLines={1}>
          Reconnecting…
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  rail: {
    width: 44,
    height: 28,
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  label: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
