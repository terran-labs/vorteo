import type { SidebarFolderPlace } from "@getpaseo/protocol/sidebar-state";
import { useCallback, useMemo, useState } from "react";
import type { ComboboxOption } from "@/components/ui/combobox";
import {
  START_DIRECTORY_DEFAULT,
  START_DIRECTORY_DEFAULT_HINT,
  START_DIRECTORY_HOME,
  START_FOLDER_NONE,
} from "@/folders-view/dialogs/words";
import type { TreeState } from "@/folders-view/model/tree-wire";
import {
  NO_FOLDER_OPTION_ID,
  routePickedPlace,
  sheetFolderOptions,
  sheetStartTarget,
} from "@/folders-view/start/folder-start";
import { useStartSheetFolderMode } from "@/folders-view/start/use-folder-start";
import { isSameDirectory } from "@/folders-view/settings/folder-directory";

/** The directory row that follows the folder's place or the daemon's starting place. */
export const DEFAULT_DIRECTORY_OPTION_ID = "default";
const DIRECTORY_OPTION_PREFIX = "directory:";

interface DirectorySource {
  hosts: readonly { serverId: string; iconWorkingDir: string }[];
}

function directoryName(path: string): string {
  const parts = path.split(/[/\\]+/).filter((part) => part.length > 0);
  return parts.at(-1) ?? path;
}

/**
 * The directories the sheet offers on one daemon: the default, then each directory the daemon
 * already works in, then the one picked by hand if it is none of those.
 */
export function sheetDirectoryOptions(input: {
  projects: readonly DirectorySource[];
  serverId: string;
  picked: SidebarFolderPlace | null;
}): ComboboxOption[] {
  const { serverId } = input;
  const places: SidebarFolderPlace[] = [];
  function add(path: string): void {
    const place = { serverId, path };
    if (path.length > 0 && !places.some((known) => isSameDirectory(known, place))) {
      places.push(place);
    }
  }
  for (const project of input.projects) {
    for (const host of project.hosts) if (host.serverId === serverId) add(host.iconWorkingDir);
  }
  places.sort((left, right) => left.path.localeCompare(right.path));
  if (input.picked?.serverId === serverId) add(input.picked.path);
  return [
    {
      id: DEFAULT_DIRECTORY_OPTION_ID,
      label: START_DIRECTORY_DEFAULT,
      description: START_DIRECTORY_DEFAULT_HINT,
    },
    ...places.map((place) => ({
      id: `${DIRECTORY_OPTION_PREFIX}${place.path}`,
      label: directoryName(place.path),
      description: place.path,
    })),
  ];
}

/**
 * The folder and directory chosen in a sheet that has no project picker. The folder starts as the
 * one the sheet was opened from; the directory follows it until the owner picks one, and a pick
 * belongs to the daemon it was made on. A route that names a project or directory and no folder
 * opens with that directory picked.
 */
export function useSheetFolderChoice(input: {
  routeFolderId: string | undefined;
  serverId: string;
  /** The directory the route asks for; it stands as the pick until the owner makes one. */
  routePick: SidebarFolderPlace | null;
}) {
  const { serverId, routePick } = input;
  const [folderId, setFolderId] = useState(input.routeFolderId);
  // Undefined until the owner picks or clears a directory here.
  const [pick, setPick] = useState<SidebarFolderPlace | null | undefined>(undefined);
  const pickedDirectory = useMemo(() => {
    const current = pick === undefined ? routePick : pick;
    return current?.serverId === serverId ? current : null;
  }, [pick, routePick, serverId]);
  const selectFolder = useCallback((optionId: string) => {
    setFolderId(optionId === NO_FOLDER_OPTION_ID ? undefined : optionId);
  }, []);
  const pickDirectory = useCallback(
    (path: string | null) => setPick(path === null ? null : { serverId, path }),
    [serverId],
  );
  const selectDirectory = useCallback(
    (optionId: string) => {
      if (optionId === DEFAULT_DIRECTORY_OPTION_ID) pickDirectory(null);
      else if (optionId.startsWith(DIRECTORY_OPTION_PREFIX)) {
        pickDirectory(optionId.slice(DIRECTORY_OPTION_PREFIX.length));
      }
    },
    [pickDirectory],
  );
  return { folderId, pickedDirectory, selectFolder, selectDirectory, pickDirectory };
}

/** What the folder and directory controls show for the sheet's current choice. */
export function sheetChoiceView(input: {
  /** The tree folder the thread is filed in now, after any forward; null at the top. */
  filedFolderId: string | null;
  /** Where the thread starts now, or null for the node's home. */
  startDirectory: string | null;
  pickedDirectory: SidebarFolderPlace | null;
  tree: Pick<TreeState, "treeFolders" | "treeArchived">;
  projects: readonly DirectorySource[];
  serverId: string;
}) {
  const { filedFolderId, startDirectory, pickedDirectory, tree } = input;
  const folderOptions: ComboboxOption[] = sheetFolderOptions(tree, START_FOLDER_NONE);
  return {
    folderOptions,
    selectedFolderOptionId: filedFolderId ?? NO_FOLDER_OPTION_ID,
    folderLabel:
      filedFolderId === null
        ? START_FOLDER_NONE
        : (tree.treeFolders[filedFolderId]?.name ?? START_FOLDER_NONE),
    directoryOptions: sheetDirectoryOptions({
      projects: input.projects,
      serverId: input.serverId,
      picked: pickedDirectory,
    }),
    selectedDirectoryOptionId: pickedDirectory
      ? `${DIRECTORY_OPTION_PREFIX}${pickedDirectory.path}`
      : DEFAULT_DIRECTORY_OPTION_ID,
    directoryLabel: startDirectory === null ? START_DIRECTORY_HOME : directoryName(startDirectory),
  };
}

interface SheetChoice {
  open: () => void;
  openState: boolean;
  onOpenChange: (open: boolean) => void;
  options: ComboboxOption[];
  selectedOptionId: string;
  triggerLabel: string;
  onSelect: (id: string) => void;
}

/** The sheet's folder and directory choices, ready for its two controls. */
export interface SheetPlaceChoice {
  /** Null when the folder sidebar is not drawn, so there is no folder to choose. */
  folder: SheetChoice | null;
  directory: SheetChoice & { pick: (path: string) => void };
  /** Opens the first of the two, for the shortcut that opened the project choice. */
  openFirst: () => void;
}

/**
 * Where the sheet's thread is filed and starts. With the project screens shown this is folder mode
 * over the project picker, as before, and `place` is null. Without them the folder and directory
 * are chosen here: the thread starts where the folder says, and its project is whichever is rooted
 * in that directory, never one the owner chose.
 */
export function useSheetStart<P extends DirectorySource & { viewKey: string }>(input: {
  projectScreensShown: boolean;
  routeFolderId: string | undefined;
  /** The daemon, project and directory the route names, for the sheet's first directory pick. */
  routeServerId: string;
  routeProject: P | null;
  routeDirectory: string | undefined;
  serverId: string;
  pickedProject: P | null;
  pickedSourceDirectory: string | null;
  projects: readonly P[];
  defaultTitle: string;
}) {
  const { projectScreensShown, serverId, pickedProject, pickedSourceDirectory, projects } = input;
  const { routeFolderId, routeServerId, routeProject, routeDirectory } = input;
  const routePick = useMemo(
    () =>
      routePickedPlace({ routeFolderId, serverId, routeServerId, routeProject, routeDirectory }),
    [routeDirectory, routeFolderId, routeProject, routeServerId, serverId],
  );
  const choice = useSheetFolderChoice({ routeFolderId, serverId, routePick });
  const sheetFolderId = projectScreensShown ? input.routeFolderId : choice.folderId;
  const mode = useStartSheetFolderMode({
    folderId: sheetFolderId,
    serverId,
    selectedProject: pickedProject,
    selectedSourceDirectory: pickedSourceDirectory,
    pickedDirectory: projectScreensShown ? undefined : choice.pickedDirectory,
    defaultTitle: input.defaultTitle,
  });
  const startDirectory = mode.placeStart?.start.place.place?.path ?? null;
  const target = useMemo(
    () =>
      sheetStartTarget({
        projectScreensShown,
        picker: { project: pickedProject, sourceDirectory: pickedSourceDirectory },
        startDirectory,
        projects,
        serverId,
      }),
    [pickedProject, pickedSourceDirectory, projectScreensShown, projects, serverId, startDirectory],
  );

  const [folderOpen, setFolderOpen] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const filedFolderId = mode.folderStart?.folderId ?? null;
  const { pickedDirectory, selectFolder, selectDirectory, pickDirectory } = choice;
  const { tree, foldersOffered } = mode;
  const place = useMemo<SheetPlaceChoice | null>(() => {
    if (projectScreensShown) return null;
    const view = sheetChoiceView({
      filedFolderId,
      startDirectory,
      pickedDirectory,
      tree,
      projects,
      serverId,
    });
    const openFolder = () => setFolderOpen(true);
    const openDirectory = () => setDirectoryOpen(true);
    return {
      folder: foldersOffered
        ? {
            open: openFolder,
            openState: folderOpen,
            onOpenChange: setFolderOpen,
            options: view.folderOptions,
            selectedOptionId: view.selectedFolderOptionId,
            triggerLabel: view.folderLabel,
            onSelect: (id) => {
              selectFolder(id);
              setFolderOpen(false);
            },
          }
        : null,
      directory: {
        open: openDirectory,
        openState: directoryOpen,
        onOpenChange: setDirectoryOpen,
        options: view.directoryOptions,
        selectedOptionId: view.selectedDirectoryOptionId,
        triggerLabel: view.directoryLabel,
        onSelect: (id) => {
          selectDirectory(id);
          setDirectoryOpen(false);
        },
        pick: pickDirectory,
      },
      openFirst: foldersOffered ? openFolder : openDirectory,
    };
  }, [
    directoryOpen,
    filedFolderId,
    folderOpen,
    foldersOffered,
    pickDirectory,
    pickedDirectory,
    projectScreensShown,
    projects,
    selectDirectory,
    selectFolder,
    serverId,
    startDirectory,
    tree,
  ]);

  return {
    ...mode,
    sheetFolderId,
    selectedProject: target.project,
    selectedSourceDirectory: target.sourceDirectory,
    place,
  };
}
