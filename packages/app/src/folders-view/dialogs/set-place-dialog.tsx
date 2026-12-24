import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ProjectDirectoryBrowser } from "@/components/project-directory-browser";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import type { TreeFolder, TreeState } from "@/folders-view/model/tree-wire";
import { useOpenProject } from "@/hooks/use-open-project";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { useSidebarSyncStatus } from "@/sidebar-state/use-sidebar-sync";
import { shortenPath } from "@/utils/shorten-path";
import { placeKey, placeOptions } from "./folder-menu-model";
import {
  FOLDER_SAVE_FAILED,
  PLACE_BROWSE_LABEL,
  PLACE_DIRECTORY_MISSING,
  SET_PREFERRED_PLACE_LABEL,
} from "./words";

type FolderPlace = TreeState["folderPlaces"][string];

export interface PlaceDirectory extends FolderPlace {
  label: string;
}

interface SetPlaceDialogProps {
  folder: TreeFolder;
  directories: readonly PlaceDirectory[];
  current: FolderPlace | null;
  actions: FolderSidebarActions;
  onClose: () => void;
}

const HEADER = { title: SET_PREFERRED_PLACE_LABEL };
const BROWSE_HEADER = { title: PLACE_BROWSE_LABEL };

export function SetPlaceDialog({
  folder,
  directories,
  current,
  actions,
  onClose,
}: SetPlaceDialogProps) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(() => (current === null ? null : placeKey(current)));
  const [failed, setFailed] = useState<string | null>(null);
  // A directory found by browsing joins the list, so the field shows it like any other.
  const [browsed, setBrowsed] = useState<PlaceDirectory | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const listed = useMemo(
    () => (browsed ? [browsed, ...directories] : directories),
    [browsed, directories],
  );
  const options = useMemo(() => placeOptions(listed, current), [listed, current]);
  const choose = useCallback((id: string | null) => {
    setSelected(id);
    setFailed(null);
  }, []);
  const selectedOption = options.find((option) => option.id === selected) ?? null;

  // Browsing looks on the daemon of the directory in the field, else the sidebar's Host.
  const hosts = useHosts();
  const sidebarHostId = useSidebarSyncStatus((state) => state.serverId);
  const browseServerId =
    selectedOption?.directory.serverId ?? current?.serverId ?? sidebarHostId ?? hosts[0]?.serverId;
  const browseClient = useHostRuntimeClient(browseServerId ?? "");
  const openBrowser = useCallback(() => setBrowsing(true), []);
  const closeBrowser = useCallback(() => setBrowsing(false), []);
  const pickBrowsed = useCallback(
    (path: string) => {
      if (!browseServerId) return;
      const picked = { serverId: browseServerId, path, label: shortenPath(path) };
      setBrowsed(picked);
      setSelected(placeKey(picked));
      setFailed(null);
      setBrowsing(false);
    },
    [browseServerId],
  );

  // A directory nobody has worked in yet gets its record made here, so its settings exist at
  // once. The owner never sees or names that record.
  const openProject = useOpenProject(selectedOption?.directory.serverId ?? null);
  const isBrowsedChoice = browsed !== null && selectedOption?.id === placeKey(browsed);
  const save = useCallback(async () => {
    if (selectedOption === null) return;
    const { serverId, path } = selectedOption.directory;
    if (isBrowsedChoice) {
      setSaving(true);
      try {
        const opened = await openProject(path);
        if (!opened.ok && opened.errorCode === "directory_not_found") {
          setFailed(PLACE_DIRECTORY_MISSING);
          return;
        }
        // Any other refusal leaves the place usable: the record is made with the first thread.
      } catch {
        // As above: the place is still saved.
      } finally {
        setSaving(false);
      }
    }
    if (!actions.setFolderPlace(folder.id, { serverId, path })) {
      setFailed(FOLDER_SAVE_FAILED);
      return;
    }
    onClose();
  }, [actions, folder.id, isBrowsedChoice, onClose, openProject, selectedOption]);
  const onSave = useCallback(() => void save(), [save]);

  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="ghost" onPress={onClose}>
            {t("sidebar.folders.dialogs.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button
          onPress={onSave}
          disabled={selectedOption === null || saving}
          testID="folder-sidebar-place-save"
        >
          {t("common.actions.save")}
        </Button>
      </ActionFooter>
    ),
    [onClose, onSave, saving, selectedOption, t],
  );

  if (browsing && browseClient) {
    return (
      <AdaptiveModalSheet
        compactFullScreen
        visible
        header={BROWSE_HEADER}
        onClose={closeBrowser}
        testID="folder-sidebar-place-browser"
      >
        <ProjectDirectoryBrowser client={browseClient} onSelect={pickBrowsed} />
      </AdaptiveModalSheet>
    );
  }

  return (
    <AdaptiveModalSheet
      visible
      header={HEADER}
      footer={footer}
      onClose={onClose}
      testID="folder-sidebar-place-modal"
    >
      <View style={styles.body}>
        <SelectField
          label={SET_PREFERRED_PLACE_LABEL}
          value={selected}
          selectedDisplay={selectedOption}
          options={options}
          onChange={choose}
          size="md"
          placeholder={t("common.actions.select")}
          emptyText={t("common.empty.noResults")}
          field={false}
          triggerTestID="folder-sidebar-place-directory"
        />
        {browseClient ? (
          <Button variant="ghost" onPress={openBrowser} testID="folder-sidebar-place-browse">
            {PLACE_BROWSE_LABEL}
          </Button>
        ) : null}
        {failed ? (
          <Text role="alert" style={styles.error}>
            {failed}
          </Text>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { flex: 1, gap: theme.spacing[3], padding: theme.spacing[4] },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.base },
}));
