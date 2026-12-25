import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";

import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../workspace-registry.js";
import { generateProjectId, generateWorkspaceId } from "../workspace-registry-model.js";
import { readSystemProjectConfig, type SystemProjectConfig } from "./config.js";
import {
  activeFactoryMembership,
  withoutRetiredFactoryMembership,
} from "../workspace-lifecycle/policy.js";
import {
  BUILDS_ROLE,
  SYSTEM_PROJECT_KIND,
  SYSTEM_PROJECT_NAME,
  rolesForEnvironment,
  systemPaths,
  type SystemEnvironment,
  type SystemRole,
} from "./manifest.js";

type SystemProjectRegistry = Pick<ProjectRegistry, "list" | "archive"> &
  Required<Pick<ProjectRegistry, "writeSystemProject">>;
type SystemWorkspaceRegistry = Pick<WorkspaceRegistry, "list"> &
  Required<Pick<WorkspaceRegistry, "writeSystemWorkspace">>;

export interface EnsureSystemProjectInput {
  paseoHome: string;
  serverId: string;
  environment: SystemEnvironment;
  projectRegistry: SystemProjectRegistry;
  workspaceRegistry: SystemWorkspaceRegistry;
  logger: Logger;
  now?: () => string;
}

export interface EnsureSystemProjectResult {
  projectId: string;
  createdProject: boolean;
  created: string[];
  adopted: string[];
  /** Role workspaces whose title was brought back to the manifest's. */
  retitled: string[];
  retired: string[];
  /** Factory's Builds workspaces this daemon left alone instead of filling the Builds role. */
  leftToFactory: string[];
  absorbed: string[];
  archivedProjects: string[];
}

/**
 * Daemon startup entry. A fault is logged and never stops the daemon that owns
 * running agents. Unset `enabled` means on; a daemon without an installation
 * environment is a standalone install.
 */
export async function seedSystemProjectAtStartup(
  input: Omit<EnsureSystemProjectInput, "environment"> & {
    enabled: boolean | undefined;
    sharedProviderPreferences: { installation?: { environment: "host" | "container" } } | undefined;
    /**
     * Set when the daemon belongs to an installation that has not bound it yet. It then
     * seeds nothing, so it never acts as a standalone install, and the caller seeds again
     * once the binding arrives.
     */
    installationManaged?: boolean;
    /** Called once the project and its workspaces exist, with the environment they serve. */
    onSeeded?: (environment: SystemEnvironment) => void;
  },
): Promise<"seeded" | "awaiting-binding" | "disabled"> {
  if (input.enabled === false) return "disabled";
  const {
    enabled: _enabled,
    sharedProviderPreferences,
    installationManaged,
    onSeeded,
    ...rest
  } = input;
  if (installationManaged && !sharedProviderPreferences?.installation) {
    input.logger.info("Vorteo System project waits for this daemon's installation binding");
    return "awaiting-binding";
  }
  const environment = sharedProviderPreferences?.installation?.environment ?? "single";
  try {
    await ensureSystemProject({ ...rest, environment });
  } catch (error) {
    input.logger.error({ err: error }, "Vorteo System project setup failed");
    return "seeded";
  }
  onSeeded?.(environment);
  return "seeded";
}

type SeedInput = Parameters<typeof seedSystemProjectAtStartup>[0];

/** Seeds now, or once, as the assigned environment, when the installation binding arrives. */
export async function startSystemProjectSeeding(
  input: SeedInput & { onBindingChange: (handler: (value: unknown) => void) => () => void },
): Promise<void> {
  const { onBindingChange, ...seed } = input;
  if ((await seedSystemProjectAtStartup(seed)) !== "awaiting-binding") return;
  const stop = onBindingChange((value) => {
    const preferences = value as SeedInput["sharedProviderPreferences"];
    if (!preferences?.installation) return;
    stop();
    void seedSystemProjectAtStartup({ ...seed, sharedProviderPreferences: preferences });
  });
}

/**
 * An installation-managed daemon has no binding until the coordinator sends one, through
 * `VORTEO_INSTALLATION_CLIENT_CONFIG` (paired) or `PASEO_INSTALLATION_PENDING` (created by
 * the one-command installer before the Host exists).
 */
export function isInstallationManaged(env: Record<string, string | undefined>): boolean {
  return Boolean(env.VORTEO_INSTALLATION_CLIENT_CONFIG) || env.PASEO_INSTALLATION_PENDING === "1";
}

// One daemon owns one PASEO_HOME; this only stops overlapping calls in-process
// from allocating two projects.
const inFlight = new Map<string, Promise<EnsureSystemProjectResult>>();

/**
 * Idempotent startup step: guarantees this daemon's Vorteo System project and
 * its system-managed workspaces exist. Finds the project by marker, so record
 * IDs stay random. Never deletes anything.
 */
export function ensureSystemProject(
  input: EnsureSystemProjectInput,
): Promise<EnsureSystemProjectResult> {
  const pending = inFlight.get(input.paseoHome);
  if (pending) return pending;
  const run = ensureUnlocked(input).finally(() => inFlight.delete(input.paseoHome));
  inFlight.set(input.paseoHome, run);
  return run;
}

async function ensureUnlocked(input: EnsureSystemProjectInput): Promise<EnsureSystemProjectResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const paths = systemPaths(input.paseoHome);
  const roles = rolesForEnvironment(input.environment);

  // Directories first, so reconciliation never sees a system folder missing.
  await fs.mkdir(paths.source, { recursive: true });
  for (const role of roles) await fs.mkdir(paths.runner(role.role), { recursive: true });

  const config = await readSystemProjectConfig(paths.config, input.logger);
  const { project, createdProject } = await ensureProject(
    input,
    systemProjectRoot(config, paths.source, input.logger),
    now,
  );
  const result: EnsureSystemProjectResult = {
    projectId: project.projectId,
    createdProject,
    created: [],
    adopted: [],
    retitled: [],
    retired: [],
    leftToFactory: [],
    absorbed: [],
    archivedProjects: [],
  };

  await absorbConfigured(input, config, project, result, now);

  const workspaces = await input.workspaceRegistry.list();
  const members = workspaces.filter(
    (workspace) => workspace.systemMembership && workspace.projectId === project.projectId,
  );

  for (const role of roles) {
    const cwd = roleWorkspaceCwd(role, config, paths);
    const member = members.find((candidate) => candidate.systemMembership?.role === role.role);
    if (member) {
      await reconcileMember(input, member, role, cwd, result, now);
      continue;
    }
    await fillRole({ input, config, project, workspaces, role, cwd, result, now });
  }

  // A role that leaves the manifest keeps its workspace and history, but the owner
  // can now archive it like any other. A container joins an installation after its
  // standalone first start, and the Host's runner then covers it, so its retired
  // runners are archived rather than left beside the Host's: still recoverable,
  // never deleted.
  const activeRoles = new Set(roles.map((role) => role.role));
  for (const member of members) {
    if (activeRoles.has(member.systemMembership!.role)) continue;
    const { systemMembership: _retired, ...retained } = member;
    const updatedAt = now();
    await input.workspaceRegistry.writeSystemWorkspace({
      ...retained,
      protected: false,
      updatedAt,
      ...(input.environment === "container" && !retained.archivedAt
        ? { archivedAt: updatedAt }
        : {}),
    });
    result.retired.push(member.workspaceId);
  }

  if (changedAnything(result)) input.logger.info(result, "Vorteo System project reconciled");
  return result;
}

/** Fills a role that has no member: adopts the eligible workspace, or creates one. */
async function fillRole(context: {
  input: EnsureSystemProjectInput;
  config: SystemProjectConfig;
  project: PersistedProjectRecord;
  workspaces: PersistedWorkspaceRecord[];
  role: SystemRole;
  cwd: string;
  result: EnsureSystemProjectResult;
  now: () => string;
}): Promise<void> {
  const { input, config, project, workspaces, role, cwd, result, now } = context;
  const adoptId = config.adopt?.[role.role];
  const candidate = adoptId
    ? workspaces.find((w) => w.workspaceId === adoptId)
    : findExistingBuildsWorkspace(workspaces, project, role);
  const refusal = candidate || adoptId ? adoptionRefusal(candidate) : null;
  // Only a usable workspace named in the settings outranks Factory's: a lookalike found
  // by title must not become a second Builds workspace beside it.
  const factoryBuilds =
    adoptId && !refusal ? undefined : findFactoryBuildsWorkspace(workspaces, project, role);
  if (factoryBuilds) {
    // The registry refuses any system write to a Factory workspace, and a second
    // Builds workspace beside Factory's would split the role. Checked every start.
    input.logger.info(
      { role: role.role, workspaceId: factoryBuilds.workspaceId },
      "Vorteo System left Factory's Builds workspace alone on this Host",
    );
    result.leftToFactory.push(factoryBuilds.workspaceId);
    return;
  }
  if (adoptId && refusal) {
    input.logger.warn(
      { role: role.role, workspaceId: adoptId, reason: refusal },
      "Vorteo System did not adopt the configured workspace; creating a new one",
    );
  }
  if (candidate && !refusal) {
    const adoptedWorkspace = adopt(candidate, project, role, cwd, now());
    await input.workspaceRegistry.writeSystemWorkspace(adoptedWorkspace);
    const index = workspaces.findIndex((w) => w.workspaceId === adoptedWorkspace.workspaceId);
    if (index >= 0) workspaces[index] = adoptedWorkspace;
    else workspaces.push(adoptedWorkspace);
    result.adopted.push(candidate.workspaceId);
  } else {
    const workspace = createRoleWorkspace(project, role, cwd, now(), workspaces);
    await input.workspaceRegistry.writeSystemWorkspace(workspace);
    workspaces.push(workspace);
    result.created.push(workspace.workspaceId);
  }
}

interface SystemProjectRoot {
  rootPath: string;
  kind: "git" | "non_git";
}

/** Returns the resolved `source.checkout` path when configured and backed by a git checkout. */
export function configuredSourceCheckout(config: SystemProjectConfig): string | null {
  const checkout = config.source?.checkout;
  if (!checkout) return null;
  const rootPath = path.resolve(checkout);
  return existsSync(path.join(rootPath, ".git")) ? rootPath : null;
}

function roleWorkspaceCwd(
  role: SystemRole,
  config: SystemProjectConfig,
  paths: ReturnType<typeof systemPaths>,
): string {
  if (role.role === BUILDS_ROLE) {
    return configuredSourceCheckout(config) ?? paths.runner(role.role);
  }
  return paths.runner(role.role);
}

/**
 * The installation's own checkout when the settings name one, so new workspaces branch
 * from the code this installation was built from. Otherwise the folder under
 * `$PASEO_HOME/system`, which becomes a git clone once source is set up.
 */
function systemProjectRoot(
  config: SystemProjectConfig,
  fallback: string,
  logger: Pick<Logger, "warn">,
): SystemProjectRoot {
  const checkout = config.source?.checkout;
  if (checkout) {
    const rootPath = configuredSourceCheckout(config);
    if (rootPath) return { rootPath, kind: "git" };
    logger.warn(
      { checkout: path.resolve(checkout) },
      "The configured Vorteo source checkout is not a git checkout; using the System folder",
    );
  }
  return { rootPath: fallback, kind: existsSync(path.join(fallback, ".git")) ? "git" : "non_git" };
}

/**
 * Moves the configured projects' workspaces, archived ones included, into the System
 * project, then archives each listed project it emptied. A second pass finds nothing
 * left to move. Workspaces keep their IDs, folders, threads and history.
 */
async function absorbConfigured(
  input: EnsureSystemProjectInput,
  config: SystemProjectConfig,
  project: PersistedProjectRecord,
  result: EnsureSystemProjectResult,
  now: () => string,
): Promise<void> {
  const projectIds = new Set(
    (config.absorb?.projects ?? []).filter((id) => id !== project.projectId),
  );
  const workspaceIds = new Set(config.absorb?.workspaces ?? []);
  if (projectIds.size === 0 && workspaceIds.size === 0) return;

  const workspaces = await input.workspaceRegistry.list();
  for (const workspace of workspaces) {
    if (workspace.projectId === project.projectId) continue;
    if (!projectIds.has(workspace.projectId) && !workspaceIds.has(workspace.workspaceId)) continue;
    if (activeFactoryMembership(workspace) || workspace.systemMembership) {
      input.logger.warn(
        { workspaceId: workspace.workspaceId },
        "Vorteo System did not absorb a Factory or system workspace",
      );
      continue;
    }
    await input.workspaceRegistry.writeSystemWorkspace({
      ...withoutRetiredFactoryMembership(workspace),
      projectId: project.projectId,
      projectMembership: null,
      updatedAt: now(),
    });
    result.absorbed.push(workspace.workspaceId);
  }

  const remaining = await input.workspaceRegistry.list();
  for (const candidate of await input.projectRegistry.list()) {
    if (!projectIds.has(candidate.projectId) || candidate.archivedAt) continue;
    if (candidate.systemProject) continue;
    if (remaining.some((workspace) => workspace.projectId === candidate.projectId)) continue;
    await input.projectRegistry.archive(candidate.projectId, now());
    result.archivedProjects.push(candidate.projectId);
  }
}

async function ensureProject(
  input: EnsureSystemProjectInput,
  root: SystemProjectRoot,
  now: () => string,
): Promise<{ project: PersistedProjectRecord; createdProject: boolean }> {
  const projects = await input.projectRegistry.list();
  const existing = projects
    .filter((project) => project.systemProject?.kind === SYSTEM_PROJECT_KIND)
    .sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
        left.projectId.localeCompare(right.projectId),
    );
  if (existing.length > 1) {
    input.logger.warn(
      { kept: existing[0]!.projectId, extra: existing.slice(1).map((p) => p.projectId) },
      "Found more than one Vorteo System project; keeping the oldest for an operator to review",
    );
  }
  const current = existing[0];
  if (current) {
    if (current.rootPath === root.rootPath && current.kind === root.kind)
      return { project: current, createdProject: false };
    // The root follows the settings, so a renamed or newly configured checkout takes effect.
    const moved = { ...current, rootPath: root.rootPath, kind: root.kind, updatedAt: now() };
    await input.projectRegistry.writeSystemProject(moved);
    return { project: moved, createdProject: false };
  }

  const taken = new Set(projects.map((project) => project.projectId));
  let projectId = generateProjectId();
  while (taken.has(projectId)) projectId = generateProjectId();
  const timestamp = now();
  const project = {
    ...createPersistedProjectRecord({
      projectId,
      rootPath: root.rootPath,
      kind: root.kind,
      displayName: "vorteo",
      customName: SYSTEM_PROJECT_NAME,
      // A key of its own keeps the project out of any same-remote group, even after
      // its folder becomes a clone of the Vorteo repository.
      projectKey: `system:${input.serverId}`,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    systemProject: { kind: SYSTEM_PROJECT_KIND },
  };
  await input.projectRegistry.writeSystemProject(project);
  return { project, createdProject: true };
}

function changedAnything(result: EnsureSystemProjectResult): boolean {
  return (
    result.createdProject ||
    [
      result.created,
      result.adopted,
      result.retitled,
      result.retired,
      result.absorbed,
      result.archivedProjects,
    ].some((ids) => ids.length > 0)
  );
}

/**
 * System workspaces cannot be renamed, so the manifest is the only source of a title.
 * Carries a manifest rename or updated role working folder (such as `source.checkout`
 * for Vorteo :: Builds) onto an existing workspace.
 */
async function reconcileMember(
  input: EnsureSystemProjectInput,
  member: PersistedWorkspaceRecord,
  role: SystemRole,
  cwd: string,
  result: EnsureSystemProjectResult,
  now: () => string,
): Promise<void> {
  const titleChanged = member.title !== role.title;
  const cwdChanged = member.cwd !== cwd;
  if (!titleChanged && !cwdChanged) return;
  await input.workspaceRegistry.writeSystemWorkspace({
    ...member,
    title: role.title,
    cwd,
    updatedAt: now(),
  });
  if (titleChanged) result.retitled.push(member.workspaceId);
}

function findExistingBuildsWorkspace(
  workspaces: readonly PersistedWorkspaceRecord[],
  project: PersistedProjectRecord,
  role: SystemRole,
): PersistedWorkspaceRecord | undefined {
  if (role.role !== BUILDS_ROLE) return undefined;
  const eligible = workspaces.filter(
    (workspace) =>
      workspace.projectId === project.projectId &&
      !workspace.archivedAt &&
      !workspace.systemMembership &&
      !activeFactoryMembership(workspace),
  );
  // Only a retired Factory membership remains here; `adopt` drops it.
  const byFactory = eligible.filter((workspace) => workspace.factoryMembership?.role === "builds");
  if (byFactory.length === 1) return byFactory[0];
  const byTitle = eligible.filter((workspace) => workspace.title === role.title);
  return byTitle.length === 1 ? byTitle[0] : undefined;
}

/** The live Builds workspace Factory runs in the System project, which this daemon never takes over. */
function findFactoryBuildsWorkspace(
  workspaces: readonly PersistedWorkspaceRecord[],
  project: PersistedProjectRecord,
  role: SystemRole,
): PersistedWorkspaceRecord | undefined {
  if (role.role !== BUILDS_ROLE) return undefined;
  return workspaces.find(
    (workspace) =>
      workspace.projectId === project.projectId &&
      !workspace.archivedAt &&
      !workspace.systemMembership &&
      activeFactoryMembership(workspace)?.role === "builds",
  );
}

function adoptionRefusal(candidate: PersistedWorkspaceRecord | undefined): string | null {
  if (!candidate) return "workspace not found";
  if (candidate.archivedAt) return "workspace is archived";
  if (activeFactoryMembership(candidate)) return "workspace belongs to Factory";
  if (candidate.systemMembership) return "workspace already has a system role";
  return null;
}

function adopt(
  workspace: PersistedWorkspaceRecord,
  project: PersistedProjectRecord,
  role: SystemRole,
  cwd: string,
  timestamp: string,
): PersistedWorkspaceRecord {
  // The ID stays, so threads, journal, checklist and schedules stay attached.
  // Existing threads keep their own working folder; new ones start in `cwd`.
  return {
    ...withoutRetiredFactoryMembership(workspace),
    projectId: project.projectId,
    projectMembership: null,
    kind: "directory",
    cwd,
    displayName: role.role,
    title: role.title,
    branch: null,
    worktreeRoot: null,
    baseBranch: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
    systemMembership: { role: role.role },
    protected: true,
    updatedAt: timestamp,
  };
}

function createRoleWorkspace(
  project: PersistedProjectRecord,
  role: SystemRole,
  cwd: string,
  timestamp: string,
  existing: readonly PersistedWorkspaceRecord[],
): PersistedWorkspaceRecord {
  const taken = new Set(existing.map((workspace) => workspace.workspaceId));
  let workspaceId = generateWorkspaceId();
  while (taken.has(workspaceId)) workspaceId = generateWorkspaceId();
  return {
    ...createPersistedWorkspaceRecord({
      workspaceId,
      projectId: project.projectId,
      cwd,
      kind: "directory",
      displayName: role.role,
      title: role.title,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    systemMembership: { role: role.role },
    protected: true,
  };
}
