import equal from "fast-deep-equal";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import {
  clearWorkspaceArchivePending,
  shouldSuppressWorkspaceForLocalArchive,
} from "@/contexts/session-workspace-upserts";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";

export type WorkspaceDirectoryDelta =
  | Extract<SessionOutboundMessage, { type: "workspace_update" | "project.update" }>["payload"]
  | { kind: "script_status"; update: ScriptStatusUpdateMessage["payload"] };

export interface WorkspaceDirectorySnapshot {
  workspaces: Map<string, WorkspaceDescriptor>;
  projects: Map<string, ProjectDescriptor>;
  syncCursors?: Partial<
    Record<"projects" | "workspaces", { generation: string; afterSeq: number }>
  >;
  syncModes?: Partial<Record<"projects" | "workspaces", "snapshot" | "changes">>;
  touchedWorkspaceIds?: Set<string>;
  touchedProjectIds?: Set<string>;
}

export class WorkspaceDirectoryReplica {
  private workspaces = new Map<string, WorkspaceDescriptor>();
  private projects = new Map<string, ProjectDescriptor>();
  private workspaceIdsByProject = new Map<string, Set<string>>();
  private readonly hotStartWorkspaceIds = new Set<string>();
  private readonly hotStartProjectIds = new Set<string>();
  private readonly liveRemovedWorkspaceIds = new Set<string>();
  private readonly liveRemovedProjectIds = new Set<string>();

  constructor(private readonly serverId: string) {}

  applyDelta(delta: WorkspaceDirectoryDelta): DirectoryReplicaMutation[] {
    if (delta.kind === "script_status") return this.applyScriptStatus(delta.update);
    if ("projectId" in delta || "project" in delta) return this.applyProjectDelta(delta);
    if (delta.kind === "remove") return this.removeWorkspace(delta);
    return this.upsertWorkspace(normalizeWorkspaceDescriptor(delta.workspace));
  }

  commitHotStart(input: {
    workspaces: Map<string, WorkspaceDescriptor>;
    projects: Map<string, ProjectDescriptor>;
  }): void {
    if (input.workspaces.size === 0 && input.projects.size === 0) return;
    const nextWorkspaces = new Map(this.workspaces);
    for (const [id, workspace] of input.workspaces) {
      if (this.workspaces.has(id) || this.liveRemovedWorkspaceIds.has(id)) continue;
      nextWorkspaces.set(id, workspace);
      this.hotStartWorkspaceIds.add(id);
    }
    const nextProjects = new Map(this.projects);
    for (const [id, project] of input.projects) {
      if (this.projects.has(id) || this.liveRemovedProjectIds.has(id)) continue;
      nextProjects.set(id, project);
      this.hotStartProjectIds.add(id);
    }
    this.replace({ workspaces: nextWorkspaces, projects: nextProjects });
    if (nextWorkspaces.size > 0 || nextProjects.size > 0) {
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(this.serverId, true);
    }
  }

  /**
   * Returns which directories still show rows that only the startup copy listed. The saved
   * checkpoint does not describe those rows, so the caller must ask the Host for a full list.
   */
  commitCached(input: {
    workspaces: Map<string, WorkspaceDescriptor>;
    projects: Map<string, ProjectDescriptor>;
  }): { workspaces: boolean; projects: boolean } {
    // Only a live snapshot can confirm an empty directory.
    if (input.workspaces.size === 0 && input.projects.size === 0) {
      return {
        workspaces: this.hotStartWorkspaceIds.size > 0,
        projects: this.hotStartProjectIds.size > 0,
      };
    }
    const nextWorkspaces = new Map<string, WorkspaceDescriptor>();
    for (const [id, workspace] of input.workspaces) {
      if (this.liveRemovedWorkspaceIds.has(id)) continue;
      nextWorkspaces.set(id, workspace);
    }
    const incomingWorkspacesNonEmpty = nextWorkspaces.size > 0;
    for (const [id, workspace] of this.workspaces) {
      // Allow IndexedDB to replace hot-start-only workspaces, while preserving live updates.
      if (incomingWorkspacesNonEmpty && this.hotStartWorkspaceIds.has(id)) continue;
      nextWorkspaces.set(id, workspace);
    }
    const nextProjects = new Map<string, ProjectDescriptor>();
    for (const [id, project] of input.projects) {
      if (this.liveRemovedProjectIds.has(id)) continue;
      nextProjects.set(id, project);
    }
    const incomingProjectsNonEmpty = nextProjects.size > 0;
    for (const [id, project] of this.projects) {
      if (incomingProjectsNonEmpty && this.hotStartProjectIds.has(id)) continue;
      nextProjects.set(id, project);
    }
    const startupOnly = {
      workspaces: !incomingWorkspacesNonEmpty && this.hotStartWorkspaceIds.size > 0,
      projects: !incomingProjectsNonEmpty && this.hotStartProjectIds.size > 0,
    };
    this.hotStartWorkspaceIds.clear();
    this.hotStartProjectIds.clear();
    this.liveRemovedWorkspaceIds.clear();
    this.liveRemovedProjectIds.clear();
    this.replace({
      workspaces: nextWorkspaces,
      projects: nextProjects,
    });
    useSessionStore.getState().setHasWorkspaceDirectorySnapshot(this.serverId, true);
    return startupOnly;
  }

  commitCachedWorkspace(
    workspace: WorkspaceDescriptor,
    project: ProjectDescriptor | undefined,
  ): void {
    if (shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) return;
    if (project) {
      this.hotStartProjectIds.delete(project.projectId);
      this.liveRemovedProjectIds.delete(project.projectId);
      this.setProject(project);
    }
    this.hotStartWorkspaceIds.delete(workspace.id);
    this.liveRemovedWorkspaceIds.delete(workspace.id);
    this.setWorkspace(workspace);
  }

  commitSnapshot(
    snapshot: WorkspaceDirectorySnapshot,
    deltas: readonly WorkspaceDirectoryDelta[],
  ): DirectoryReplicaMutation[] {
    this.hotStartWorkspaceIds.clear();
    this.hotStartProjectIds.clear();
    this.liveRemovedWorkspaceIds.clear();
    this.liveRemovedProjectIds.clear();
    this.replace(snapshot);
    const mutations = deltas.flatMap((delta) => this.applyDelta(delta));
    useSessionStore.getState().setHasHydratedWorkspaces(this.serverId, true);
    return mutations;
  }

  snapshot(): WorkspaceDirectorySnapshot {
    return { workspaces: this.workspaces, projects: this.projects };
  }

  acceptWorkspaces(workspaces: readonly WorkspaceDescriptor[]): DirectoryReplicaMutation[] {
    // Creation responses and progress snapshots can arrive after live updates.
    // They seed missing rows; the directory owns rows it has already received.
    return workspaces.flatMap((workspace) => {
      if (this.workspaces.has(workspace.id)) return [];
      return this.upsertWorkspace(workspace);
    });
  }

  acceptProject(project: ProjectDescriptor): DirectoryReplicaMutation[] {
    this.hotStartProjectIds.delete(project.projectId);
    this.liveRemovedProjectIds.delete(project.projectId);
    this.setProject(project);
    return [{ kind: "project", type: "upsert", id: project.projectId, value: project }];
  }

  removeWorkspaceSnapshot(workspaceId: string): DirectoryReplicaMutation[] {
    this.hotStartWorkspaceIds.delete(workspaceId);
    this.liveRemovedWorkspaceIds.add(workspaceId);
    this.deleteWorkspace(workspaceId);
    return [{ kind: "workspace", type: "delete", id: workspaceId }];
  }

  private replace(snapshot: WorkspaceDirectorySnapshot): void {
    const workspaces = new Map<string, WorkspaceDescriptor>();
    for (const [workspaceId, workspace] of snapshot.workspaces) {
      if (!shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
        workspaces.set(workspaceId, workspace);
      }
    }
    for (const workspace of workspaces.values()) this.applySetupStatus(workspace);
    this.workspaces = workspaces;
    this.projects = new Map(snapshot.projects);
    this.rebuildProjectIndex();
    const store = useSessionStore.getState();
    store.setWorkspaces(this.serverId, this.workspaces);
    store.setProjects(this.serverId, this.projects.values());
  }

  private applyScriptStatus(
    update: ScriptStatusUpdateMessage["payload"],
  ): DirectoryReplicaMutation[] {
    const workspaceId = resolveWorkspaceMapKeyByIdentity({
      workspaces: this.workspaces,
      workspaceId: update.workspaceId,
    });
    const workspace = workspaceId ? this.workspaces.get(workspaceId) : undefined;
    if (!workspace || equal(workspace.scripts, update.scripts)) return [];
    const next = { ...workspace, scripts: update.scripts.map((script) => ({ ...script })) };
    this.setWorkspace(next);
    return [{ kind: "workspace", type: "upsert", id: next.id, value: next }];
  }

  private applyProjectDelta(
    delta: Extract<SessionOutboundMessage, { type: "project.update" }>["payload"],
  ): DirectoryReplicaMutation[] {
    if (delta.kind === "remove") {
      const mutations: DirectoryReplicaMutation[] = [
        { kind: "project", type: "delete", id: delta.projectId },
      ];
      this.hotStartProjectIds.delete(delta.projectId);
      this.liveRemovedProjectIds.add(delta.projectId);
      this.projects.delete(delta.projectId);
      useSessionStore.getState().removeProject(this.serverId, delta.projectId);
      for (const workspaceId of this.workspaceIdsByProject.get(delta.projectId) ?? []) {
        if (this.workspaces.get(workspaceId)?.projectMembership) continue;
        this.hotStartWorkspaceIds.delete(workspaceId);
        this.liveRemovedWorkspaceIds.add(workspaceId);
        this.deleteWorkspace(workspaceId);
        mutations.push({ kind: "workspace", type: "delete", id: workspaceId });
      }
      return mutations;
    }

    const project = normalizeProjectDescriptor(delta.project);
    this.hotStartProjectIds.delete(project.projectId);
    this.liveRemovedProjectIds.delete(project.projectId);
    this.setProject(project);
    const mutations: DirectoryReplicaMutation[] = [
      { kind: "project", type: "upsert", id: project.projectId, value: project },
    ];
    for (const workspaceId of this.workspaceIdsByProject.get(project.projectId) ?? []) {
      const workspace = this.workspaces.get(workspaceId);
      if (!workspace) continue;
      const next = {
        ...workspace,
        projectDisplayName: project.projectDisplayName,
        projectCustomName: project.projectCustomName,
        projectCustomIconRevision: project.projectCustomIconRevision,
        projectColor: project.projectColor,
        projectRootPath: project.projectRootPath,
        projectKind: project.projectKind,
      };
      this.setWorkspace(next);
      mutations.push({ kind: "workspace", type: "upsert", id: next.id, value: next });
    }
    return mutations;
  }

  private removeWorkspace(
    delta: Extract<SessionOutboundMessage, { type: "workspace_update" }>["payload"] & {
      kind: "remove";
    },
  ): DirectoryReplicaMutation[] {
    this.hotStartWorkspaceIds.delete(delta.id);
    this.liveRemovedWorkspaceIds.add(delta.id);
    this.deleteWorkspace(delta.id);
    const mutations: DirectoryReplicaMutation[] = [
      { kind: "workspace", type: "delete", id: delta.id },
    ];
    if (delta.emptyProject) {
      const project = normalizeProjectDescriptor(delta.emptyProject);
      this.hotStartProjectIds.delete(project.projectId);
      this.liveRemovedProjectIds.delete(project.projectId);
      this.setProject(project);
      mutations.push({ kind: "project", type: "upsert", id: project.projectId, value: project });
    }
    if (delta.removedProjectId) {
      this.hotStartProjectIds.delete(delta.removedProjectId);
      this.liveRemovedProjectIds.add(delta.removedProjectId);
      this.projects.delete(delta.removedProjectId);
      useSessionStore.getState().removeProject(this.serverId, delta.removedProjectId);
      mutations.push({ kind: "project", type: "delete", id: delta.removedProjectId });
    }
    clearWorkspaceArchivePending({ serverId: this.serverId, workspaceId: delta.id });
    useWorkspaceSetupStore
      .getState()
      .removeWorkspace({ serverId: this.serverId, workspaceId: delta.id });
    return mutations;
  }

  private upsertWorkspace(workspace: WorkspaceDescriptor): DirectoryReplicaMutation[] {
    if (shouldSuppressWorkspaceForLocalArchive({ serverId: this.serverId, workspace })) {
      this.hotStartWorkspaceIds.delete(workspace.id);
      this.liveRemovedWorkspaceIds.add(workspace.id);
      if (!this.workspaces.has(workspace.id)) return [];
      this.deleteWorkspace(workspace.id);
      return [{ kind: "workspace", type: "delete", id: workspace.id }];
    }
    this.hotStartWorkspaceIds.delete(workspace.id);
    this.liveRemovedWorkspaceIds.delete(workspace.id);
    this.setWorkspace(workspace);
    return [{ kind: "workspace", type: "upsert", id: workspace.id, value: workspace }];
  }

  private applySetupStatus(workspace: WorkspaceDescriptor): void {
    useWorkspaceSetupStore.getState().applySetupStatus({
      serverId: this.serverId,
      workspaceId: workspace.id,
      status: workspace.setupStatus ?? null,
    });
  }

  private setWorkspace(workspace: WorkspaceDescriptor): void {
    this.applySetupStatus(workspace);
    const previous = this.workspaces.get(workspace.id);
    if (previous?.projectId !== workspace.projectId) {
      this.workspaceIdsByProject.get(previous?.projectId ?? "")?.delete(workspace.id);
    }
    this.workspaces.set(workspace.id, workspace);
    const projectWorkspaces = this.workspaceIdsByProject.get(workspace.projectId) ?? new Set();
    projectWorkspaces.add(workspace.id);
    this.workspaceIdsByProject.set(workspace.projectId, projectWorkspaces);
    useSessionStore.getState().mergeWorkspaces(this.serverId, [workspace]);
  }

  private deleteWorkspace(workspaceId: string): void {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace) this.workspaceIdsByProject.get(workspace.projectId)?.delete(workspaceId);
    this.workspaces.delete(workspaceId);
    useSessionStore.getState().removeWorkspace(this.serverId, workspaceId);
  }

  private setProject(project: ProjectDescriptor): void {
    this.projects.set(project.projectId, project);
    useSessionStore.getState().upsertProject(this.serverId, project);
  }

  private rebuildProjectIndex(): void {
    this.workspaceIdsByProject = new Map();
    for (const workspace of this.workspaces.values()) {
      const workspaceIds = this.workspaceIdsByProject.get(workspace.projectId) ?? new Set();
      workspaceIds.add(workspace.id);
      this.workspaceIdsByProject.set(workspace.projectId, workspaceIds);
    }
  }
}
