import { Box } from "lucide-react-native";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";

export type Model3dLightingPreset = "studio" | "daylight" | "dark";

export interface Model3dViewerProps {
  uri: string;
  label: string;
  compact?: boolean;
  height?: number;
  testID?: string;
}

const ThemedBox = withUnistyles(Box);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export function Model3dViewer({ label, compact, height, testID }: Model3dViewerProps) {
  return (
    <View
      style={[styles.container, compact ? styles.compact : styles.full, height ? { height } : null]}
      accessibilityLabel={`3D model ${label}`}
      testID={testID}
    >
      <ThemedBox size={compact ? 24 : 32} uniProps={mutedIcon} />
      <Text style={styles.title} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.subtitle} numberOfLines={2}>
        Open in Vorteo web to orbit and inspect this 3D model.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[1.5],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  compact: {
    height: 200,
  },
  full: {
    flex: 1,
    minHeight: 320,
  },
  title: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  subtitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
