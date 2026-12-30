import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { lazyPanelBody } from "@/panels/lazy-body";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedSpinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function PullRequestPanelLoading() {
  return (
    <View style={styles.loading} testID="pull-request-panel-loading">
      <ThemedLoadingSpinner size="small" uniProps={mutedSpinnerColor} />
    </View>
  );
}

export const PullRequestPanel = lazyPanelBody({
  load: () => import("./pull-request-panel-impl").then((module) => module.PullRequestPanel),
  fallback: <PullRequestPanelLoading />,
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
