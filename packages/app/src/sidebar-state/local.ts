import {
  applySidebarStatePatch,
  type SidebarState,
  type SidebarStatePatch,
} from "@getpaseo/protocol/sidebar-state";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { recordSidebarChange } from "./changes";
import { THREAD_FOLDER_STATE_KEYS } from "./thread-folder-sync";

export function readLocalSidebar(): SidebarState {
  const order = useSidebarOrderStore.getState();
  const view = useSidebarViewStore.getState();
  const collapsed = useSidebarCollapsedSectionsStore.getState();
  const folders = useSidebarFolderStore.getState();
  return {
    projectOrder: order.projectOrder,
    pinnedWorkspaceOrder: order.pinnedWorkspaceOrder,
    workspaceOrderByProject: order.workspaceOrderByProject,
    collapsedProjects: Object.fromEntries(
      [...collapsed.collapsedProjectKeys].map((key) => [key, true]),
    ),
    collapsedWorkspaceGroups: Object.fromEntries(
      [...collapsed.collapsedWorkspaceGroupKeys].map((key) => [key, true]),
    ),
    collapsedPinned: collapsed.collapsedPinned,
    groupMode: view.groupMode,
    hostFilters: view.hostFilters,
    projectFilters: view.projectFilters,
    labelFilters: view.labelFilter.labels,
    sidebarFolders: folders.sidebarFolders,
    itemFolder: folders.itemFolder,
    childOrder: folders.childOrder,
    collapsedFolders: folders.collapsedFolders,
    ...definedThreadFolderRecords(folders),
  };
}

function compactTrueFlags(flags: Record<string, boolean>): Record<string, boolean> {
  const compact: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(flags)) {
    if (value) compact[key] = true;
  }
  return compact;
}

type ThreadFolderRecords = Pick<SidebarState, (typeof THREAD_FOLDER_STATE_KEYS)[number]>;

/** Only the records the sidebar's daemon has sent, so a state without them reads as before. */
function definedThreadFolderRecords(source: ThreadFolderRecords): ThreadFolderRecords {
  const defined: ThreadFolderRecords = {};
  for (const key of THREAD_FOLDER_STATE_KEYS) copyDefined(defined, source, key);
  return defined;
}

function copyDefined<K extends keyof ThreadFolderRecords>(
  target: ThreadFolderRecords,
  source: ThreadFolderRecords,
  key: K,
): void {
  if (source[key] !== undefined) target[key] = source[key];
}

/** Every record, absent ones as `undefined`, so records the daemon dropped do not linger. */
function allThreadFolderRecords(source: ThreadFolderRecords) {
  return {
    folderPlaces: source.folderPlaces,
    folderPlacesByServer: source.folderPlacesByServer,
    startingPlaces: source.startingPlaces,
    folderForward: source.folderForward,
    treeFolders: source.treeFolders,
    treeOrder: source.treeOrder,
    treeCollapsed: source.treeCollapsed,
    treePinned: source.treePinned,
    treeArchived: source.treeArchived,
    treeSpots: source.treeSpots,
    treeSetup: source.treeSetup,
    sidebarViewMode: source.sidebarViewMode,
    appliedEdits: source.appliedEdits,
  } satisfies Record<(typeof THREAD_FOLDER_STATE_KEYS)[number], unknown>;
}

/** Hosts without folder support, and states written before folders existed, omit these fields. */
function withFolderDefaults(state: SidebarState): SidebarState {
  return {
    ...state,
    collapsedProjects: compactTrueFlags(state.collapsedProjects),
    collapsedWorkspaceGroups: compactTrueFlags(state.collapsedWorkspaceGroups),
    sidebarFolders: state.sidebarFolders ?? {},
    itemFolder: state.itemFolder ?? {},
    childOrder: state.childOrder ?? {},
    collapsedFolders: compactTrueFlags(state.collapsedFolders ?? {}),
  };
}

interface FieldStore<T> {
  getState(): T;
  setState(partial: Partial<T>): void;
}

/** Key order counts: the lists and records are drawn and saved in it. */
function sameContent(held: unknown, next: unknown): boolean {
  if (held === next) return true;
  if (held instanceof Set && next instanceof Set) return sameContent([...held], [...next]);
  return JSON.stringify(held) === JSON.stringify(next);
}

/**
 * A parsed state holds a new object for every field, changed or not. Writing only the fields whose
 * content differs lets the others keep their identity, so nothing that reads them wakes.
 */
function setChangedFields<T>(store: FieldStore<T>, next: Partial<T>): void {
  const held = store.getState();
  const changed: Partial<T> = {};
  for (const key in next) {
    if (!sameContent(held[key], next[key])) changed[key] = next[key];
  }
  if (Object.keys(changed).length > 0) store.setState(changed);
}

export function applyLocalSidebar(remote: SidebarState): void {
  const state = withFolderDefaults(remote);
  setChangedFields(useSidebarOrderStore, {
    projectOrder: state.projectOrder,
    pinnedWorkspaceOrder: state.pinnedWorkspaceOrder,
    workspaceOrderByProject: state.workspaceOrderByProject,
  });
  setChangedFields(useSidebarViewStore, {
    groupMode: state.groupMode,
    hostFilters: state.hostFilters,
    projectFilters: state.projectFilters,
    labelFilter: { labels: state.labelFilters },
  });
  setChangedFields(useSidebarCollapsedSectionsStore, {
    collapsedProjectKeys: new Set(Object.keys(state.collapsedProjects)),
    collapsedWorkspaceGroupKeys: new Set(Object.keys(state.collapsedWorkspaceGroups)),
    collapsedPinned: state.collapsedPinned,
  });
  setChangedFields(useSidebarFolderStore, {
    sidebarFolders: state.sidebarFolders,
    itemFolder: state.itemFolder,
    childOrder: state.childOrder,
    collapsedFolders: state.collapsedFolders,
    ...allThreadFolderRecords(state),
  });
}

/** Applies a user edit with the same rules the Host uses, then queues it for synchronization. */
export function commitSidebarPatch(patch: SidebarStatePatch): void {
  applyLocalSidebar(applySidebarStatePatch(readLocalSidebar(), patch));
  recordSidebarChange(patch);
}
