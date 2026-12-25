import { useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { folderPlacesOf } from "@/folders-view/model/folder-places";
import { readTreeState } from "@/folders-view/model/tree-wire";
import { useProjects } from "@/hooks/use-projects";
import { useHosts } from "@/runtime/host-runtime";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { shortenPath } from "@/utils/shorten-path";
import { findProjectAtDirectory, foldersSharingDirectory } from "./folder-directory";
import {
  FOLDER_SETTINGS_DIRECTORY,
  FOLDER_SETTINGS_GONE,
  FOLDER_SETTINGS_LABEL,
  FOLDER_SETTINGS_MACHINE,
  FOLDER_SETTINGS_NO_DIRECTORY,
  FOLDER_SETTINGS_NO_PROJECT,
  FOLDER_SETTINGS_OWNED,
  FOLDER_SETTINGS_SHARED,
  FOLDER_SETTINGS_SHARED_ONE,
} from "./words";

interface FolderSettingsScreenProps {
  folderId: string;
  onClose: () => void;
}

function sharedLine(names: readonly string[]): string {
  if (names.length === 0) return FOLDER_SETTINGS_OWNED;
  if (names.length === 1) return FOLDER_SETTINGS_SHARED_ONE.replace("{folders}", names[0]);
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return FOLDER_SETTINGS_SHARED.replace("{folders}", list);
}

/**
 * A folder's settings: those of the project at the folder's directory, opened from the folder.
 * Nothing is copied. Folders with the same directory open the same settings, and the page names
 * them.
 */
export function FolderSettingsScreen({ folderId, onClose }: FolderSettingsScreenProps) {
  const stored = useSidebarFolderStore();
  const tree = useMemo(() => readTreeState(stored), [stored]);
  const { projects } = useProjects();
  const hosts = useHosts();
  const folder = Object.hasOwn(tree.treeFolders, folderId) ? tree.treeFolders[folderId] : null;
  const places = useMemo(() => folderPlacesOf(tree, folderId), [folderId, tree]);
  // Each machine's directory has settings of its own; the page shows one machine at a time.
  const [machine, setMachine] = useState<string | null>(null);
  const place = places.find(({ serverId }) => serverId === machine) ?? places[0] ?? null;
  const target = useMemo(
    () => (place ? findProjectAtDirectory(projects, place) : null),
    [place, projects],
  );
  const sharing = useMemo(
    () => (place ? foldersSharingDirectory(tree, folderId, place) : []),
    [folderId, place, tree],
  );
  const machines = useMemo(
    () =>
      places.map(({ serverId }) => ({
        value: serverId,
        label: hosts.find((host) => host.serverId === serverId)?.label ?? serverId,
      })),
    [hosts, places],
  );
  const hostName = place
    ? (hosts.find((host) => host.serverId === place.serverId)?.label ?? place.serverId)
    : "";
  const notice = useMemo(
    () =>
      place ? (
        <View style={styles.notice}>
          {machines.length > 1 ? (
            <SegmentedControl
              options={machines}
              value={place.serverId}
              onValueChange={setMachine}
              accessibilityLabel={FOLDER_SETTINGS_MACHINE}
              testID="folder-settings-machine"
            />
          ) : null}
          <Alert
            size="sm"
            variant="info"
            testID="folder-settings-directory-note"
            title={FOLDER_SETTINGS_DIRECTORY.replace("{path}", shortenPath(place.path)).replace(
              "{host}",
              hostName,
            )}
            description={sharedLine(sharing.map((other) => other.name))}
          />
        </View>
      ) : null,
    [hostName, machines, place, sharing],
  );
  const context = useMemo(
    () => ({ title: folder?.name ?? FOLDER_SETTINGS_LABEL, notice }),
    [folder?.name, notice],
  );

  if (folder && place && target) {
    return (
      <ProjectSettingsScreen
        key={`${target.serverId}:${target.projectId}`}
        serverId={target.serverId}
        projectId={target.projectId}
        onBackToProjects={onClose}
        folder={context}
      />
    );
  }

  let message = FOLDER_SETTINGS_GONE;
  if (folder && !place) message = FOLDER_SETTINGS_NO_DIRECTORY;
  if (folder && place) {
    message = FOLDER_SETTINGS_NO_PROJECT.replace("{path}", shortenPath(place.path));
  }
  return (
    <FolderSettingsSheet title={context.title} onClose={onClose}>
      <View style={styles.empty} testID="folder-settings-empty">
        {folder && place ? notice : null}
        <Text style={styles.emptyText}>{message}</Text>
      </View>
    </FolderSettingsSheet>
  );
}

function FolderSettingsSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const header = useMemo(() => ({ title }), [title]);
  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      header={header}
      onClose={onClose}
      desktopMaxWidth={720}
      testID="folder-settings-modal"
    >
      {children}
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  notice: { gap: theme.spacing[3] },
  empty: { padding: theme.spacing[4], gap: theme.spacing[3] },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
