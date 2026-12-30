import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { lazyPanelBody } from "@/panels/lazy-body";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedSpinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function SettingsRouteLoading() {
  return (
    <View style={styles.loading} testID="settings-route-loading">
      <ThemedLoadingSpinner size="small" uniProps={mutedSpinnerColor} />
    </View>
  );
}

// All Settings routes share one dynamic import boundary so Metro keeps the Settings screen
// tree out of the startup __common chunk instead of hoisting it across every route.
const loadSettingsRouteBundle = () => import("./settings-route-bundle.web");

export const LazySettingsScreen = lazyPanelBody({
  load: () => loadSettingsRouteBundle().then((module) => module.SettingsScreen),
  fallback: <SettingsRouteLoading />,
});

export const LazyHostVoicePage = lazyPanelBody({
  load: () => loadSettingsRouteBundle().then((module) => module.HostVoicePage),
  fallback: <SettingsRouteLoading />,
});

export const LazySharedProfileDialog = lazyPanelBody({
  load: () => loadSettingsRouteBundle().then((module) => module.SharedProfileDialog),
  fallback: null,
});

export const LazyProfileStatusDialog = lazyPanelBody({
  load: () => loadSettingsRouteBundle().then((module) => module.ProfileStatusDialog),
  fallback: null,
});

const styles = StyleSheet.create((theme) => ({
  loading: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface0,
  },
}));
