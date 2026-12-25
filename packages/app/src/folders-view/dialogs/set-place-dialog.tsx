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
import {
  changedPlaces,
  placeFields,
  placeKey,
  placeOptions,
  type PlaceField,
} from "./folder-menu-model";
import {
  FOLDER_SAVE_FAILED,
  PLACE_BROWSE_LABEL,
  PLACE_CLEAR_LABEL,
  PLACE_DIRECTORY_MISSING,
  PLACE_PER_MACHINE_HINT,
  PLACE_WAITING_FOR_HOST,
  SET_PREFERRED_PLACE_LABEL,
} from "./words";

type FolderPlace = TreeState["folderPlaces"][string];

export interface PlaceDirectory extends FolderPlace {
  label: string;
}

/** A directory found by browsing, with the call that makes its record when it is saved. */
interface BrowsedDirectory extends PlaceDirectory {
  openProject: ReturnType<typeof useOpenProject>;
}

interface SetPlaceDialogProps {
  folder: TreeFolder;
  directories: readonly PlaceDirectory[];
  /** The folder's directories now, one for each machine that has one. */
  places: readonly FolderPlace[];
  actions: FolderSidebarActions;
  onClose: () => void;
}

const HEADER = { title: SET_PREFERRED_PLACE_LABEL };
const BROWSE_HEADER = { title: PLACE_BROWSE_LABEL };

export function SetPlaceDialog({
  folder,
  directories,
  places,
  actions,
  onClose,
}: SetPlaceDialogProps) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const support = useSidebarSyncStatus((state) => state.folderPlacesPerMachine);
  // Until the Host says what it stores, a save could replace a directory this dialog cannot see.
  const known = support !== "unknown";
  const perMachine = support !== "unsupported";
  const sidebarHostId = useSidebarSyncStatus((state) => state.serverId);
  const fields = useMemo(
    () => placeFields({ hosts, places, perMachine }),
    [hosts, perMachine, places],
  );
  /** What the owner chose here, by field; a field not in it shows what is stored. */
  const [chosen, setChosen] = useState<Record<string, FolderPlace | null>>({});
  const [failed, setFailed] = useState<string | null>(null);
  // A directory found by browsing joins the lists, so its field shows it like any other.
  const [browsed, setBrowsed] = useState<readonly BrowsedDirectory[]>([]);
  const [browsing, setBrowsing] = useState<{ fieldId: string; serverId: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const listed = useMemo(() => [...browsed, ...directories], [browsed, directories]);

  const choose = useCallback((fieldId: string, place: FolderPlace | null) => {
    setChosen((now) => ({ ...now, [fieldId]: place }));
    setFailed(null);
  }, []);

  const browse = useCallback(
    (fieldId: string, serverId: string) => setBrowsing({ fieldId, serverId }),
    [],
  );
  const browseClient = useHostRuntimeClient(browsing?.serverId ?? "");
  const openProject = useOpenProject(browsing?.serverId ?? null);
  const closeBrowser = useCallback(() => setBrowsing(null), []);
  const pickBrowsed = useCallback(
    (path: string) => {
      if (browsing === null) return;
      const { fieldId, serverId } = browsing;
      const picked = { serverId, path, label: shortenPath(path), openProject };
      setBrowsed((now) => [picked, ...now.filter((other) => placeKey(other) !== placeKey(picked))]);
      choose(fieldId, { serverId, path });
      setBrowsing(null);
    },
    [browsing, choose, openProject],
  );

  const changes = useMemo(() => changedPlaces(fields, chosen), [chosen, fields]);
  const save = useCallback(async () => {
    // A directory nobody has worked in yet gets its record made here, so its settings exist at
    // once. The owner never sees or names that record.
    const unopened = browsed.filter((directory) => changes[directory.serverId] === directory.path);
    setSaving(true);
    try {
      for (const directory of unopened) {
        // A refusal other than a missing directory leaves the place usable: the record is made
        // with the first thread.
        const opened = await directory.openProject(directory.path).catch(() => null);
        if (opened && !opened.ok && opened.errorCode === "directory_not_found") {
          setFailed(PLACE_DIRECTORY_MISSING);
          return;
        }
      }
    } finally {
      setSaving(false);
    }
    if (!savePlaces({ actions, folderId: folder.id, changes, perMachine })) {
      setFailed(FOLDER_SAVE_FAILED);
      return;
    }
    onClose();
  }, [actions, browsed, changes, folder.id, onClose, perMachine]);
  const onSave = useCallback(() => void save(), [save]);
  const unchanged = Object.keys(changes).length === 0;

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
          disabled={unchanged || saving || !known}
          testID="folder-sidebar-place-save"
        >
          {t("common.actions.save")}
        </Button>
      </ActionFooter>
    ),
    [known, onClose, onSave, saving, t, unchanged],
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
        {fields.length > 1 ? <Text style={styles.hint}>{PLACE_PER_MACHINE_HINT}</Text> : null}
        {fields.map((field) => (
          <PlaceFieldRow
            key={field.id}
            field={field}
            labelled={fields.length > 1}
            directories={listed}
            selected={field.id in chosen ? chosen[field.id]! : field.stored}
            onChoose={choose}
            otherwiseBrowse={sidebarHostId ?? hosts[0]?.serverId ?? ""}
            onBrowse={browse}
          />
        ))}
        {known ? null : <Text style={styles.hint}>{PLACE_WAITING_FOR_HOST}</Text>}
        {failed ? (
          <Text role="alert" style={styles.error}>
            {failed}
          </Text>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

function savePlaces(input: {
  actions: FolderSidebarActions;
  folderId: string;
  changes: Record<string, string | null>;
  perMachine: boolean;
}): boolean {
  const { actions, folderId, changes, perMachine } = input;
  if (perMachine) return actions.setFolderPlaces(folderId, changes);
  // This Host keeps one place for the folder, so the new one replaces it whole.
  for (const [serverId, path] of Object.entries(changes))
    if (path !== null) return actions.setFolderPlace(folderId, { serverId, path });
  return false;
}

/** One machine's directory, or the folder's only one on a Host that keeps a single place. */
function PlaceFieldRow({
  field,
  labelled,
  directories,
  selected,
  otherwiseBrowse,
  onChoose,
  onBrowse,
}: {
  field: PlaceField;
  labelled: boolean;
  directories: readonly PlaceDirectory[];
  selected: FolderPlace | null;
  /** The machine to browse when neither the field nor its directory names one. */
  otherwiseBrowse: string;
  onChoose: (fieldId: string, place: FolderPlace | null) => void;
  onBrowse: (fieldId: string, serverId: string) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo(
    () =>
      placeOptions(
        field.serverId === null
          ? directories
          : directories.filter(({ serverId }) => serverId === field.serverId),
        field.stored,
      ),
    [directories, field],
  );
  const selectedOption = selected
    ? (options.find((option) => option.id === placeKey(selected)) ?? null)
    : null;
  const change = useCallback(
    (id: string) => {
      const option = options.find((candidate) => candidate.id === id);
      if (!option) return;
      const { serverId, path } = option.directory;
      onChoose(field.id, { serverId, path });
    },
    [field.id, onChoose, options],
  );
  const clear = useCallback(() => onChoose(field.id, null), [field.id, onChoose]);
  const browseServerId = field.serverId ?? selected?.serverId ?? otherwiseBrowse;
  const canBrowse = useHostRuntimeClient(browseServerId) !== null;
  const browse = useCallback(
    () => onBrowse(field.id, browseServerId),
    [browseServerId, field.id, onBrowse],
  );
  const testID = labelled ? `folder-sidebar-place-${field.id}` : "folder-sidebar-place";
  return (
    <View style={styles.field}>
      <SelectField
        label={labelled ? field.label : SET_PREFERRED_PLACE_LABEL}
        value={selectedOption?.id ?? null}
        selectedDisplay={selectedOption}
        options={options}
        onChange={change}
        size="md"
        placeholder={t("common.actions.select")}
        emptyText={t("common.empty.noResults")}
        field={labelled}
        triggerTestID={`${testID}-directory`}
      />
      <View style={styles.fieldActions}>
        <Button variant="ghost" onPress={browse} disabled={!canBrowse} testID={`${testID}-browse`}>
          {PLACE_BROWSE_LABEL}
        </Button>
        {labelled && selected ? (
          <Button
            variant="ghost"
            onPress={clear}
            accessibilityLabel={`${PLACE_CLEAR_LABEL} ${field.label}`}
            testID={`${testID}-clear`}
          >
            {PLACE_CLEAR_LABEL}
          </Button>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { flex: 1, gap: theme.spacing[4], padding: theme.spacing[4] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  field: { gap: theme.spacing[2] },
  fieldActions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.base },
}));
