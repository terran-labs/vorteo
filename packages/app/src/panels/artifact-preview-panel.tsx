import { AppWindow } from "lucide-react-native";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { snapshotUrl } from "@/previews/model";
import { SNAPSHOT_FRAME_AVAILABLE, SnapshotFrame } from "@/previews/snapshot-frame";
import {
  usePreviewsGallery,
  usePreviewsHttpBase,
  usePreviewsSupported,
} from "@/previews/use-previews";
import type { Theme } from "@/styles/theme";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function useArtifactPreviewDescriptor(
  target: Extract<WorkspaceTabTarget, { kind: "artifact_preview" }>,
): PanelDescriptor {
  return {
    label: target.title,
    subtitle: "Artifact preview",
    tooltip: target.title,
    titleState: "ready",
    icon: AppWindow,
    statusBucket: null,
  };
}

/** One saved artifact page in a tab, drawn by the same sandboxed frame as the full-screen view. */
function ArtifactPreviewPanel() {
  const { serverId, target } = usePaneContext();
  invariant(target.kind === "artifact_preview", "ArtifactPreviewPanel requires its own target");
  const supported = usePreviewsSupported(serverId);
  const query = usePreviewsGallery(serverId, target.agentId, supported);
  const httpBase = usePreviewsHttpBase(serverId);
  const version = query.data?.versions.find((candidate) => candidate.id === target.versionId);

  if (!SNAPSHOT_FRAME_AVAILABLE || !httpBase) {
    return <Notice text="Showing this page needs a direct connection to this computer." />;
  }
  if (!version) {
    if (supported && !query.data && !query.isError) {
      return (
        <View style={styles.notice}>
          <ThemedLoadingSpinner size="large" uniProps={mutedColorMapping} />
        </View>
      );
    }
    return (
      <Notice
        text={
          query.data
            ? "This artifact was removed, or it is no longer part of this workspace."
            : "Could not load this artifact. Reconnect to this computer and try again."
        }
      />
    );
  }
  if (version.kind === "url") {
    return <Notice text="This is a live page, not a saved copy. Open it in your browser." />;
  }
  return (
    <View style={styles.page} testID="artifact-preview-panel">
      <SnapshotFrame
        src={snapshotUrl(httpBase, version.id, true)}
        kind={version.kind}
        title={`${version.title}, version ${version.number}`}
        testID={`artifact-preview-frame-${version.id}`}
      />
    </View>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <View style={styles.notice} testID="artifact-preview-notice">
      <Text style={styles.noticeText}>{text}</Text>
    </View>
  );
}

export const artifactPreviewPanelRegistration = definePanel("artifact_preview", {
  component: ArtifactPreviewPanel,
  useDescriptor: useArtifactPreviewDescriptor,
});

const styles = StyleSheet.create((theme) => ({
  page: { flex: 1, minHeight: 0, minWidth: 0, backgroundColor: theme.colors.surface0 },
  notice: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  noticeText: { color: theme.colors.foregroundMuted, textAlign: "center" },
}));
