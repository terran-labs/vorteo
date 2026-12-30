import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { lazyPanelBody } from "@/panels/lazy-body";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedSpinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function DiffPanelLoading() {
  return (
    <View style={styles.loading} testID="diff-panel-loading">
      <ThemedLoadingSpinner size="small" uniProps={mutedSpinnerColor} />
    </View>
  );
}

// Changes, commit diff, file explorer, and compact explorer sidebar share one lazy boundary
// so git diff views and file-tree icons stay out of the startup __common chunk.
const loadExplorerDiffBundle = () => import("./explorer-diff-bundle.web");

export const ChangesPanel = lazyPanelBody({
  load: () => loadExplorerDiffBundle().then((module) => module.ChangesPanel),
  fallback: <DiffPanelLoading />,
});

export const CommitDiffPanel = lazyPanelBody({
  load: () => loadExplorerDiffBundle().then((module) => module.CommitDiffPanel),
  fallback: <DiffPanelLoading />,
});

export const FilesPanel = lazyPanelBody({
  load: () => loadExplorerDiffBundle().then((module) => module.FilesPanel),
  fallback: <DiffPanelLoading />,
});

export const CompactExplorerSidebar = lazyPanelBody({
  load: () => loadExplorerDiffBundle().then((module) => module.CompactExplorerSidebar),
  fallback: null,
});

export const NativeExplorerSidebarDock = lazyPanelBody({
  load: () => loadExplorerDiffBundle().then((module) => module.NativeExplorerSidebarDock),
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
