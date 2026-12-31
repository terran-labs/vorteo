import { useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { SidebarListHostedContext } from "@/components/sidebar/list-host";
import {
  useSidebarListReachReporter,
  useSidebarScrollTopController,
} from "@/components/sidebar/list-reach";
import { useOpenThread } from "@/components/sidebar/thread-outline";
import { SidebarCanExpandContext } from "@/components/sidebar/sidebar-width";
import { ScrollView } from "@/components/ui/scroll-view";
import { isWeb } from "@/constants/platform";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { createDemoScenario, DEMO_SERVER_ID } from "@/demo/scenario";
import { ByDirectoryList } from "@/folders-view/directories/by-directory-list";
import { readSidebarViewMode, setSidebarViewMode } from "@/folders-view/directories/view-mode";
import { folderRailEntries } from "@/folders-view/model/rail";
import type { SidebarStructure } from "@/folders-view/model/structure";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { usePendingArchiveAgentIds } from "@/hooks/use-archive-agent";
import { advertisedProjectsRoot } from "@/projects/projects-root";
import { useSidebarFocusStore } from "@/sidebar-focus/store";
import { useCreateSidebarFolderAction, useThreadFoldersSupported } from "@/sidebar-folders/actions";
import { useSidebarFolderStore } from "@/sidebar-folders/store";
import { ROOT_FOLDER_SCOPE } from "@/sidebar-folders/tree";
import { useSessionStore } from "@/stores/session-store";
import type { SidebarListMode } from "@/stores/sidebar-view-store";
import { buildWorkspaceThreadRows } from "@/utils/workspace-agent-activity";
import { demoFolderSetupInput, demoFolderView } from "../state/demo-setup";
import { toFolderSidebarThreads } from "../state/folder-view-threads";
import { FOLDER_LIST_SCROLL_ID } from "../state/row-position";
import { useFolderSetup } from "../state/use-folder-setup";
import { FolderSidebarProvider, useFolderSidebar } from "../state/folder-sidebar-provider";
import { FolderRail } from "./folder-rail";
import { railFolderChoice } from "./controls-model";
import { useFolderDialogHost } from "./folder-sidebar-controls";
import { registerFolderDialogHost } from "./folder-dialog-presence";
import { useCloseFolderRequestsUnless, useFolderSidebarRequest } from "./folder-requests";
import {
  FolderActiveFocusScope,
  FolderActiveFocusScopeForDemo,
  FolderSidebarList,
  FolderSidebarListForDemo,
} from "./folder-sidebar-list";
import { FolderThreadLine } from "./folder-thread-line";
import { OpenSpaceArchiveShortcut } from "./open-space-archive-shortcut";
import { PlaceIconsProvider } from "./place-icons";
import { SidebarListSwitch } from "./sidebar-list-switch";

const isDemo = (): boolean => isDemoSession() || isIsolatedDemoPreview;

/** Every Project's name, filtered or not, so a folder's place keeps its name under a filter. */
function useProjectNames(): ReadonlyMap<string, string> {
  const { allProjects } = useSidebarModel();
  return useMemo(
    () => new Map(allProjects.map((project) => [project.viewKey, project.projectName])),
    [allProjects],
  );
}

interface FolderSidebarSwitchProps {
  structure: SidebarStructure;
  groupMode: SidebarListMode;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: readonly SidebarProjectEntry[];
  listTopComponent: ReactNode;
  onBeforeNavigate?: () => void;
  /** Today's list, drawn unchanged where the folder sidebar is not. */
  children: ReactNode;
}

/**
 * Where the sidebar draws its list: today's list, the folder sidebar, By directory, or the loading
 * skeleton, by the sidebar's structure, its grouping and the stored view.
 */
export function FolderSidebarSwitch({
  structure,
  groupMode,
  workspaceEntries,
  projects,
  listTopComponent,
  onBeforeNavigate,
  children,
}: FolderSidebarSwitchProps) {
  const viewMode = useSidebarFolderStore((state) => readSidebarViewMode(state.sidebarViewMode));
  const projectNames = useProjectNames();
  const { allProjects } = useSidebarModel();
  const demo = isDemo();
  const folders = useMemo(
    () =>
      demo ? (
        <DemoFolderSidebar
          workspaceEntries={workspaceEntries}
          projects={projects}
          listTopComponent={listTopComponent}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : (
        <ScrollOnWeb>
          <FolderSidebarList
            workspaceEntries={workspaceEntries}
            projects={allProjects}
            projectNames={projectNames}
            listTopComponent={listTopComponent}
            onBeforeNavigate={onBeforeNavigate}
          />
        </ScrollOnWeb>
      ),
    [
      allProjects,
      demo,
      listTopComponent,
      onBeforeNavigate,
      projectNames,
      projects,
      workspaceEntries,
    ],
  );
  const byDirectory = useMemo(
    () => (
      <DirectoryList
        workspaceEntries={workspaceEntries}
        listTopComponent={listTopComponent}
        onBeforeNavigate={onBeforeNavigate}
      />
    ),
    [listTopComponent, onBeforeNavigate, workspaceEntries],
  );
  const loading = useMemo(
    () => (
      <>
        {listTopComponent}
        <SidebarAgentListSkeleton />
      </>
    ),
    [listTopComponent],
  );
  const folderShortcuts = useMemo(() => <OpenSpaceArchiveShortcut />, []);
  const activeToday = useMemo(() => {
    if (structure !== "folders" || groupMode === "project") return children;
    const list = (
      <>
        {children}
        {folderShortcuts}
      </>
    );
    if (demo) {
      return (
        <DemoFolderActiveFocusScope workspaceEntries={workspaceEntries} projects={projects}>
          {list}
        </DemoFolderActiveFocusScope>
      );
    }
    return (
      <FolderActiveFocusScope
        workspaceEntries={workspaceEntries}
        projects={allProjects}
        projectNames={projectNames}
        onBeforeNavigate={onBeforeNavigate}
      >
        {list}
      </FolderActiveFocusScope>
    );
  }, [
    allProjects,
    children,
    demo,
    folderShortcuts,
    groupMode,
    onBeforeNavigate,
    projectNames,
    projects,
    structure,
    workspaceEntries,
  ]);
  return (
    <SidebarListSwitch
      structure={structure}
      groupMode={groupMode}
      viewMode={viewMode}
      today={activeToday}
      folderShortcuts={folderShortcuts}
      folders={folders}
      byDirectory={byDirectory}
      loading={loading}
    />
  );
}

/** By directory: the directory list, with each thread drawn as the folder list draws it. */
function DirectoryList({
  workspaceEntries,
  listTopComponent,
  onBeforeNavigate,
}: {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  listTopComponent: ReactNode;
  onBeforeNavigate?: () => void;
}) {
  const serverIds = useMemo(
    () => [...new Set(Array.from(workspaceEntries.values(), (entry) => entry.serverId))],
    [workspaceEntries],
  );
  const renderThread = useMemo(
    () =>
      function renderDirectoryThread({ serverId, agentId }: { serverId: string; agentId: string }) {
        return (
          <DirectoryThread
            key={agentId}
            serverId={serverId}
            agentId={agentId}
            onBeforeNavigate={onBeforeNavigate}
          />
        );
      },
    [onBeforeNavigate],
  );
  return (
    <SidebarScroll>
      {listTopComponent}
      <ByDirectoryList serverIds={serverIds} renderThread={renderThread} />
    </SidebarScroll>
  );
}

/**
 * A list that scrolls inside the sidebar and tells the footer when it runs under it, as today's
 * list does. By directory's rows are plain views, so it always needs one.
 */
function SidebarScroll({ children }: { children: ReactNode }) {
  return useContext(SidebarListHostedContext) ? children : <OwnScroll>{children}</OwnScroll>;
}

function OwnScroll({ children }: { children: ReactNode }) {
  const reach = useSidebarListReachReporter();
  const { setScrollRef, onScroll } = useSidebarScrollTopController();
  return (
    <ScrollView
      ref={setScrollRef}
      testID={FOLDER_LIST_SCROLL_ID}
      style={styles.scroll}
      onScroll={onScroll}
      scrollEventThrottle={16}
      onLayout={reach.onLayout}
      onContentSizeChange={reach.onContentSizeChange}
    >
      {children}
    </ScrollView>
  );
}

/** The web folder list's drop rows are plain views; native draws a scrolling list of its own. */
function ScrollOnWeb({ children }: { children: ReactNode }) {
  return isWeb ? <SidebarScroll>{children}</SidebarScroll> : children;
}

function DirectoryThread({
  serverId,
  agentId,
  onBeforeNavigate,
}: {
  serverId: string;
  agentId: string;
  onBeforeNavigate?: () => void;
}) {
  const agents = useSessionStore((state) => state.sessions[serverId]?.agents);
  const pending = usePendingArchiveAgentIds(serverId);
  const workspaceId = agents?.get(agentId)?.workspaceId ?? "";
  const open = useOpenThread({ serverId, workspaceId });
  const row = useMemo(() => {
    if (!agents || !workspaceId) return null;
    const rows = buildWorkspaceThreadRows(agents, workspaceId, pending);
    return rows.find((r) => r.agentId === agentId) ?? null;
  }, [agentId, agents, pending, workspaceId]);
  if (row === null) return null;
  return (
    <FolderThreadLine
      serverId={serverId}
      workspaceId={workspaceId}
      open={open}
      row={row}
      indentLevel={0}
      placeKey={null}
      placeName=""
      onBeforeNavigate={onBeforeNavigate}
    />
  );
}

function useDemoFolderData({
  workspaceEntries,
  projects,
}: {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: readonly SidebarProjectEntry[];
}) {
  const serverInfo = useSessionStore((state) => state.sessions[DEMO_SERVER_ID]?.serverInfo);
  const agents = useSessionStore((state) => state.sessions[DEMO_SERVER_ID]?.agents);
  const projectsRoot = advertisedProjectsRoot(serverInfo);
  // Each Space today's (possibly filtered) list shows, with its Project's place there.
  const spaceRank = useMemo(() => {
    const rank = new Map<string, number>();
    projects.forEach((project, index) => {
      for (const placement of project.workspaces) rank.set(placement.workspaceId, index);
    });
    return rank;
  }, [projects]);
  const input = useMemo(() => {
    const scenario = createDemoScenario();
    return demoFolderSetupInput({
      projects: scenario.projects,
      workspaces: scenario.workspaces,
      projectsRoot,
    });
  }, [projectsRoot]);
  const pending = usePendingArchiveAgentIds(DEMO_SERVER_ID);
  const agentsByServer = useMemo(
    () => new Map(agents ? [[DEMO_SERVER_ID, agents] as const] : []),
    [agents],
  );
  const pendingArchiveByServer = useMemo(() => new Map([[DEMO_SERVER_ID, pending]]), [pending]);
  const threads = useMemo(
    () => toFolderSidebarThreads({ agentsByServer, workspaceEntries, pendingArchiveByServer }),
    [agentsByServer, pendingArchiveByServer, workspaceEntries],
  );
  const view = useMemo(
    () =>
      demoFolderView(input, {
        spaceRank,
        spacesWithThreads: new Set(threads.flatMap(({ spaceId }) => (spaceId ? [spaceId] : []))),
      }),
    [input, spaceRank, threads],
  );
  return { view, threads, agentsByServer, pendingArchiveByServer };
}

/** The Demo's folder sidebar, from its made-up Projects and Spaces; it has no Host to keep it. */
function DemoFolderSidebar({
  workspaceEntries,
  projects,
  listTopComponent,
  onBeforeNavigate,
}: {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: readonly SidebarProjectEntry[];
  listTopComponent: ReactNode;
  onBeforeNavigate?: () => void;
}) {
  const { view, threads, agentsByServer, pendingArchiveByServer } = useDemoFolderData({
    workspaceEntries,
    projects,
  });
  return (
    <FolderSidebarListForDemo
      serverId={DEMO_SERVER_ID}
      workspaceEntries={workspaceEntries}
      projects={view.projects}
      spaces={view.spaces}
      threads={threads}
      agentsByServer={agentsByServer}
      pendingArchiveByServer={pendingArchiveByServer}
      listTopComponent={listTopComponent}
      onBeforeNavigate={onBeforeNavigate}
    />
  );
}

function DemoFolderActiveFocusScope({
  workspaceEntries,
  projects,
  children,
}: {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: readonly SidebarProjectEntry[];
  children: ReactNode;
}) {
  const { view, threads } = useDemoFolderData({ workspaceEntries, projects });
  return (
    <FolderActiveFocusScopeForDemo
      serverId={DEMO_SERVER_ID}
      workspaceEntries={workspaceEntries}
      projects={view.projects}
      spaces={view.spaces}
      threads={threads}
    >
      {children}
    </FolderActiveFocusScopeForDemo>
  );
}

interface FolderRailSwitchProps {
  structure: SidebarStructure;
  groupMode: SidebarListMode;
  header: ReactNode;
  footer: ReactNode;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  onExpand: () => void;
  /** Today's rail, drawn unchanged where the folder sidebar is not. */
  children: ReactNode;
}

/** The collapsed sidebar: the folder rail where the folder sidebar is drawn, else today's rail. */
export function FolderRailSwitch(props: FolderRailSwitchProps) {
  const ours = props.groupMode !== "status" && !isDemo();
  if (ours && props.structure === "folders") return <MountedFolderRail {...props} />;
  // While the sidebar learns which list it draws, an empty rail: today's would flash first.
  if (ours && props.structure === "loading") {
    return (
      <FolderRail
        header={props.header}
        footer={props.footer}
        entries={NO_RAIL_ENTRIES}
        placeNames={NO_PLACE_NAMES}
        onSelectFolder={ignoreRailChoice}
      />
    );
  }
  return props.children;
}

const NO_RAIL_ENTRIES: ReturnType<typeof folderRailEntries> = [];
const NO_PLACE_NAMES: ReadonlyMap<string, string> = new Map();
function ignoreRailChoice(): void {}

function MountedFolderRail({ header, footer, workspaceEntries, onExpand }: FolderRailSwitchProps) {
  const sidebar = useFolderSidebar();
  const placeNames = useProjectNames();
  const entries = useMemo(
    () => folderRailEntries(sidebar.tree, sidebar.marks),
    [sidebar.marks, sidebar.tree],
  );
  const { setFolderCollapsed } = sidebar.actions;
  const canExpand = useContext(SidebarCanExpandContext);
  const viewMode = useSidebarFolderStore((state) => readSidebarViewMode(state.sidebarViewMode));
  const onSelectFolder = useMemo(
    () =>
      function openFolder(folderId: string) {
        const choice = railFolderChoice({ canExpand, viewMode });
        if (!choice.open) return;
        // A focused folder would hide the one asked for, so the rail shows the whole list again.
        useSidebarFocusStore.getState().setFocus(null);
        if (choice.showFolders) setSidebarViewMode("folders");
        onExpand();
        setFolderCollapsed({ folderId, collapsed: false });
      },
    [canExpand, onExpand, setFolderCollapsed, viewMode],
  );
  const previewData = useMemo(
    () => ({
      folders: sidebar.tree.folders,
      rollups: sidebar.rollups,
      marks: sidebar.marks,
      workspaceEntries,
      placeNames,
    }),
    [placeNames, sidebar.marks, sidebar.rollups, sidebar.tree.folders, workspaceEntries],
  );
  const showThreadsInSidebar = useCallback(() => {
    if (!canExpand) return;
    useSidebarFocusStore.getState().setFocus(null);
    // Recent lists the threads too, so it stays.
    if (viewMode === "directory") setSidebarViewMode("folders");
    onExpand();
  }, [canExpand, onExpand, viewMode]);
  return (
    <FolderRail
      header={header}
      footer={footer}
      entries={entries}
      placeNames={placeNames}
      onSelectFolder={onSelectFolder}
      onExpand={showThreadsInSidebar}
      roots={sidebar.tree.children}
      previewData={previewData}
    />
  );
}

/**
 * Stands around the sidebar in either form, open or as the rail: it works the folder tree out once
 * for both and for the dialogs, and draws the one dialog host. One request so opens one dialog
 * whichever list asked, and a dialog outlives the list collapsing to the rail.
 */
export function FolderSidebarHost({
  structure,
  workspaceEntries,
  children,
}: {
  structure: SidebarStructure;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  children: ReactNode;
}) {
  const active = structure === "folders" && !isDemo();
  // Other themes keep the letter on a Project's folder.
  const docked = useIsDockedChrome();
  useCloseFolderRequestsUnless(active);
  return (
    <FolderSidebarProvider active={active} workspaceEntries={workspaceEntries}>
      <PlaceIconsProvider active={active && docked}>{children}</PlaceIconsProvider>
      {active ? <FolderDialogs workspaceEntries={workspaceEntries} /> : null}
    </FolderSidebarProvider>
  );
}

function FolderDialogs({
  workspaceEntries,
}: {
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
}) {
  const sidebar = useFolderSidebar();
  // The one set-up for the folder sidebar. This host is drawn whenever the folder sidebar is, so
  // set-up runs whether the sidebar is collapsed to its rail, in By directory or open.
  const setupInFlight = useFolderSetup({ structure: "folders" });
  useEffect(registerFolderDialogHost, []);
  return useFolderDialogHost({
    treeState: sidebar.treeState,
    // Also under a project filter, a folder it leaves out can be moved into.
    tree: sidebar.everyFolder,
    actions: sidebar.actions,
    workspaceEntries,
    setupInFlight,
  });
}

/**
 * The sidebar toolbar's "New folder". Where the Host files threads, the folder sidebar is the
 * sidebar, so it opens the folder sidebar's own New folder; otherwise it is today's action.
 */
export function useSidebarNewFolderAction(): (() => void) | null {
  const folders = useThreadFoldersSupported() && !isDemo();
  const today = useCreateSidebarFolderAction(ROOT_FOLDER_SCOPE, null);
  const openNewFolder = useCallback(
    () => useFolderSidebarRequest.getState().open({ kind: "new-folder", parentId: null }),
    [],
  );
  return folders ? openNewFolder : today;
}

const styles = StyleSheet.create({
  scroll: { flex: 1, minHeight: 0 },
});
