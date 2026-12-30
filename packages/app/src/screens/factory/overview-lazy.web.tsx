import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { lazyPanelBody } from "@/panels/lazy-body";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedSpinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function FactoryOverviewLoading() {
  return (
    <View style={styles.loading} testID="factory-overview-loading">
      <ThemedLoadingSpinner size="small" uniProps={mutedSpinnerColor} />
    </View>
  );
}

// All Factory overview routes share one dynamic import boundary so Metro does not hoist
// the Factory overview tree into the startup __common chunk.
const loadFactoryOverviewModule = () => import("./overview");

export const LazyFactoryOverview = lazyPanelBody({
  load: () => loadFactoryOverviewModule().then((module) => module.FactoryOverview),
  fallback: <FactoryOverviewLoading />,
});

export const LazySampleFactoryOverview = lazyPanelBody({
  load: () => loadFactoryOverviewModule().then((module) => module.SampleFactoryOverview),
  fallback: <FactoryOverviewLoading />,
});

export const LazyAllFactoriesSection = lazyPanelBody({
  load: () => loadFactoryOverviewModule().then((module) => module.AllFactoriesSection),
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
