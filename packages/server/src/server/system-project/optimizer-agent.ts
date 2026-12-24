import type { Logger } from "pino";
import type { MutableDaemonConfig, ProviderUsage } from "@getpaseo/protocol/messages";
import type { ScheduleCadence } from "@getpaseo/protocol/schedule/types";

import type { AgentStorage } from "../agent/agent-storage.js";
import type { BoundCreateAgentCommand } from "../agent/create-agent/create.js";
import { PROJECT_FACTORY_ROLE_LABEL, roleLabelValue } from "../factory/project/roles.js";
import type { ProviderSnapshotManager } from "../agent/provider-snapshot-manager.js";
import type { ScheduleService } from "../schedule/service.js";
import { activeFactoryMembership } from "../workspace-lifecycle/policy.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import {
  launchAttempts,
  resolveDefaultLaunch,
  type DefaultLaunchInput,
  type Launch,
} from "./launch-selection.js";
import {
  OPTIMIZER_FIRST_REVIEW_PROMPT,
  OPTIMIZER_REVIEW_PROMPT,
  optimizerCharter,
} from "./optimizer-charter.js";
import {
  OPTIMIZER_ROLE,
  SYSTEM_AGENT_LABEL,
  rolesForEnvironment,
  systemPaths,
  type SystemEnvironment,
} from "./manifest.js";
import { readSystemState, updateSystemState, type SystemState } from "./state.js";

/** Marks the agent the daemon created, so a lost state file never leads to a second one. */
export const OPTIMIZER_AGENT_LABEL = SYSTEM_AGENT_LABEL;
export const OPTIMIZER_AGENT_TITLE = "Mechanic";
export const OPTIMIZER_SCHEDULE_NAME = "Optimizer review";
/** Daily at 09:00 in the daemon's time zone. */
export const OPTIMIZER_REVIEW_CRON = "0 9 * * *";
// Provider snapshots change in bursts while catalogs load; evaluate once they settle.
const EVALUATE_DEBOUNCE_MS = 2_000;

export interface OptimizerAgentInput {
  paseoHome: string;
  environment: SystemEnvironment;
  workspaceRegistry: Pick<WorkspaceRegistry, "list">;
  agentStorage: Pick<AgentStorage, "list" | "get">;
  providers: Pick<ProviderSnapshotManager, "listProviders" | "on" | "off">;
  readUsage: (options: { forceRefresh: boolean }) => Promise<{ providers: ProviderUsage[] }>;
  getSettings: () => MutableDaemonConfig;
  refreshSupport?: DefaultLaunchInput["refreshSupport"];
  onSettingsChange: (handler: () => void) => () => void;
  createAgent: BoundCreateAgentCommand;
  schedules: Pick<ScheduleService, "create">;
  logger: Logger;
  timeZone?: string;
}

/**
 * Creates the one Optimizer agent in the Optimizer workspace once the primary connection is usable,
 * then gives it a daily review heartbeat. Runs on daemons whose manifest has the
 * Optimizer role (Host and single installs). The daemon records the agent in
 * `system/state.json` and never creates another, even after the owner archives or
 * deletes it. Without a usable primary connection it waits quietly for provider or settings
 * changes, including the owner choosing one.
 */
export function startOptimizerAgent(input: OptimizerAgentInput): { stop: () => void } {
  if (!rolesForEnvironment(input.environment).some((role) => role.role === OPTIMIZER_ROLE)) {
    return { stop: () => {} };
  }
  const logger = input.logger.child({ module: "system-optimizer" });
  let stopped = false;
  let running: Promise<void> | null = null;
  let rerun = false;
  let timer: NodeJS.Timeout | null = null;
  let lastReady = "";
  let firstRun = true;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    input.providers.off("change", onProvidersChange);
    stopSettings();
  };

  const evaluate = async (): Promise<void> => {
    const done = await ensureOptimizerAgent(input, logger, {
      wait: firstRun,
      // A new ready set usually means a new connection, whose sign in the cached usage predates.
      refreshUsage: (ready) => {
        const changed = !firstRun && ready !== lastReady;
        lastReady = ready;
        return changed;
      },
    });
    firstRun = false;
    if (done) stop();
  };

  const run = () => {
    if (stopped) return;
    if (running) {
      rerun = true;
      return;
    }
    running = evaluate()
      .catch((error) => logger.warn({ err: error }, "Optimizer agent setup will retry later"))
      .finally(() => {
        running = null;
        if (rerun && !stopped) {
          rerun = false;
          run();
        }
      });
  };

  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, EVALUATE_DEBOUNCE_MS);
    timer.unref?.();
  };
  const onProvidersChange = () => schedule();

  input.providers.on("change", onProvidersChange);
  const stopSettings = input.onSettingsChange(schedule);
  run();
  return { stop };
}

/** One pass. Returns true once nothing is left to do on this daemon. */
async function ensureOptimizerAgent(
  input: OptimizerAgentInput,
  logger: Logger,
  options: { wait: boolean; refreshUsage: (readyKey: string) => boolean },
): Promise<boolean> {
  const statePath = systemPaths(input.paseoHome).state;
  const state = await readSystemState(statePath, logger, "the Optimizer agent");
  if (state === null) return true;
  if (state.optimizer) return ensureSchedule(input, statePath, state, logger);

  const workspace = (await input.workspaceRegistry.list()).find(
    (candidate) => candidate.systemMembership?.role === OPTIMIZER_ROLE && !candidate.archivedAt,
  );
  if (!workspace) return false;

  const agents = await input.agentStorage.list();
  // A Mechanic that Project Factory created on this System project carries only Factory's
  // label. It is the installation's Mechanic, so record it instead of creating a second one.
  const factoryLabel = roleLabelValue(workspace.projectId, "factory-mechanic");
  const existing =
    agents.find((record) => record.labels?.[OPTIMIZER_AGENT_LABEL] === OPTIMIZER_ROLE) ??
    agents.find(
      (record) =>
        record.labels?.[PROJECT_FACTORY_ROLE_LABEL] === factoryLabel && !record.archivedAt,
    );
  if (existing) {
    const next = await updateSystemState(statePath, logger, "the Optimizer agent", (current) => ({
      ...current,
      optimizer: { agentId: existing.id, createdAt: existing.createdAt },
    }));
    return ensureSchedule(input, statePath, next, logger);
  }

  const launch = await resolveDefaultLaunch(input, options);
  if (!launch) return false;

  const agentId = await createOptimizerAgent(input, logger, {
    workspace,
    launch,
    statePath,
  });
  if (!agentId) return false;
  return ensureSchedule(
    input,
    statePath,
    await readSystemState(statePath, logger, "the Optimizer agent"),
    logger,
  );
}

async function createOptimizerAgent(
  input: OptimizerAgentInput,
  logger: Logger,
  target: {
    workspace: { workspaceId: string; cwd: string };
    launch: Launch;
    statePath: string;
  },
): Promise<string | null> {
  for (const launch of launchAttempts(target.launch)) {
    // An object, so the narrowing after the awaited callback stays honest.
    const created: { id: string | null } = { id: null };
    try {
      await input.createAgent({
        kind: "mcp",
        provider: launch.provider,
        expectedQuotaModel: launch.expectedQuotaModel,
        ...(launch.profileId ? { profileId: launch.profileId } : {}),
        title: OPTIMIZER_AGENT_TITLE,
        cwd: target.workspace.cwd,
        workspaceId: target.workspace.workspaceId,
        config: { systemPrompt: optimizerCharter({ paseoHome: input.paseoHome }) },
        labels: { [OPTIMIZER_AGENT_LABEL]: OPTIMIZER_ROLE },
        initialPrompt: OPTIMIZER_FIRST_REVIEW_PROMPT,
        promptFailure: "log",
        background: true,
        notifyOnFinish: false,
        // Recorded before the first prompt runs, so no later failure can lead to a second agent.
        onCreated: async ({ agentId }) => {
          created.id = agentId;
          await updateSystemState(target.statePath, logger, "the Optimizer agent", (current) => ({
            ...current,
            optimizer: { agentId, createdAt: new Date().toISOString() },
          }));
        },
      });
    } catch (error) {
      if (created.id) return created.id;
      logger.warn(
        { err: error, provider: launch.provider, profileId: launch.profileId },
        "Could not create the Optimizer agent with this launch",
      );
      continue;
    }
    if (created.id) {
      logger.info(
        { agentId: created.id, provider: launch.provider, profileId: launch.profileId },
        "Created the Optimizer agent",
      );
      return created.id;
    }
  }
  return null;
}

/** Gives the recorded agent its review heartbeat once, while the agent is still active. */
async function ensureSchedule(
  input: OptimizerAgentInput,
  statePath: string,
  state: SystemState | null,
  logger: Logger,
): Promise<boolean> {
  const optimizer = state?.optimizer;
  if (!state || !optimizer || optimizer.scheduleId) return true;
  const agent = await input.agentStorage.get(optimizer.agentId);
  // Archived or deleted by the owner: leave it that way.
  if (!agent || agent.archivedAt) return true;
  // While Factory is on it reviews its own Mechanic hourly, and it pauses a daily review
  // only when it is turned on. Factory's workspaces carry its stamp exactly while it is on,
  // so the review is added on the first start after Factory is turned off.
  const factoryLabel = agent.labels?.[PROJECT_FACTORY_ROLE_LABEL];
  const factoryOn = (await input.workspaceRegistry.list()).some(
    (workspace) =>
      !workspace.archivedAt &&
      activeFactoryMembership(workspace) &&
      roleLabelValue(workspace.projectId, "factory-mechanic") === factoryLabel,
  );
  if (factoryOn && !agent.labels?.[OPTIMIZER_AGENT_LABEL]) return true;
  const schedule = await input.schedules.create({
    name: OPTIMIZER_SCHEDULE_NAME,
    prompt: OPTIMIZER_REVIEW_PROMPT,
    cadence: reviewCadence(input.timeZone),
    target: { type: "agent", agentId: optimizer.agentId },
  });
  await updateSystemState(statePath, logger, "the Optimizer agent", (current) => ({
    ...current,
    optimizer: { ...(current.optimizer ?? optimizer), scheduleId: schedule.id },
  }));
  logger.info(
    { agentId: optimizer.agentId, scheduleId: schedule.id, cron: OPTIMIZER_REVIEW_CRON },
    "Scheduled the Optimizer review",
  );
  return true;
}

function reviewCadence(timeZone: string | undefined): ScheduleCadence {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    type: "cron",
    expression: OPTIMIZER_REVIEW_CRON,
    ...(zone ? { timezone: zone } : {}),
  };
}
