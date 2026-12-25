import { Text, View } from "react-native";
import { Files } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { FileExplorerPane } from "@/components/file-explorer-pane";
import { TreeRail } from "@/components/tree-rail";
import { useIsCompactFormFactor } from "@/constants/layout";
import { FilePreviews } from "@/file-pane/previews";
import {
  NO_FILE_PREVIEWS,
  selectFilePreview,
  setFilePreviewModified,
} from "@/file-pane/open-files";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelPresentation } from "@/panels/panel-registry";
import { useAddFileToChat } from "@/panels/use-add-file-to-chat";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";
import type { Theme } from "@/styles/theme";

const ThemedFiles = withUnistyles(Files);
const mutedIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const filesPanelPresentation = {
  label: (t) => t("panels.files.label"),
  subtitle: (t) => t("panels.files.subtitle"),
  tooltip: (t) => t("panels.files.tooltip"),
  icon: ThemedFiles,
} satisfies PanelPresentation;

function FilesPanel() {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { serverId, workspaceId, target, openPreferredTarget, openTargetToSide } = usePaneContext();
  const workspaceRoot = useWorkspaceDirectory(serverId, workspaceId);
  const { addFile, canAddToChat } = useAddFileToChat({ serverId, workspaceId });
  const [previews, setPreviews] = useState(NO_FILE_PREVIEWS);
  invariant(target.kind === "files", "FilesPanel requires files target");

  const onOpenFileCompact = useCallback(
    (path: string) => openPreferredTarget({ kind: "file", path }, "explorerFiles"),
    [openPreferredTarget],
  );
  const onSelectDesktopFile = useCallback((path: string) => {
    setPreviews((current) => selectFilePreview(current, path));
  }, []);
  const onModifiedChange = useCallback((path: string, modified: boolean) => {
    setPreviews((current) => setFilePreviewModified(current, path, modified));
  }, []);
  const onOpenFileToSide = useCallback(
    (path: string) => openTargetToSide?.({ kind: "file", path }),
    [openTargetToSide],
  );

  if (!workspaceRoot) {
    return (
      <View style={styles.centerState}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }

  if (isCompact) {
    return (
      <FileExplorerPane
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
        onOpenFile={onOpenFileCompact}
        onOpenFileToSide={openTargetToSide ? onOpenFileToSide : undefined}
        onAddToChat={canAddToChat ? addFile : undefined}
      />
    );
  }

  return (
    <TreeRail testID="files-tree-rail">
      <View style={styles.previewPane} testID="files-preview-pane">
        {previews.selectedPath ? (
          <FilePreviews
            serverId={serverId}
            workspaceRoot={workspaceRoot}
            previews={previews}
            onModifiedChange={onModifiedChange}
          />
        ) : (
          <View style={styles.centerState} testID="files-preview-empty">
            <ThemedFiles size={28} uniProps={mutedIconColor} />
            <Text style={styles.emptyText}>{t("panels.files.chooseFile")}</Text>
          </View>
        )}
      </View>
      <FileExplorerPane
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
        onOpenFile={onSelectDesktopFile}
        onOpenFileToSide={openTargetToSide ? onOpenFileToSide : undefined}
        onAddToChat={canAddToChat ? addFile : undefined}
      />
    </TreeRail>
  );
}

export const filesPanelRegistration = definePanel("files", {
  component: FilesPanel,
  presentation: filesPanelPresentation,
});

const styles = StyleSheet.create((theme) => ({
  previewPane: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[4],
  },
  emptyText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
