import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload, ProviderPreferences } from "@getpaseo/protocol/messages";
import {
  canonicalProfileId,
  resolveProviderType,
  sharedProfileId,
} from "@getpaseo/protocol/provider-preferences";
import {
  isEnvironmentAllowed,
  isProfileAllowed,
  readProjectPolicy,
} from "@/projects/project-policy";
import { readDestinationWorkspaces } from "./internal/destination-workspaces";
import { canUpgradeThread, releaseModels } from "./model-upgrades";

export interface UpgradeTarget {
  provider: string;
  model: string;
  reasoning: string;
  standardSpeed: boolean;
}

export interface WorkspaceChange {
  name: string;
  id: string;
  threads: Pick<
    AgentSnapshotPayload,
    "id" | "updatedAt" | "model" | "provider" | "profile" | "title" | "thinkingOptionId"
  >[];
}

type Catalog = Awaited<ReturnType<DaemonClient["getProvidersSnapshot"]>>["entries"];
function supported(entries: Catalog, account: string, target: UpgradeTarget) {
  const model = releaseModels(entries.filter((entry) => entry.provider === account)).find(
    (item) => item.id === target.model,
  );
  return (
    model &&
    (!target.reasoning || model.thinkingOptions?.some((option) => option.id === target.reasoning))
  );
}

export async function scanWorkspaces(
  client: DaemonClient,
  kind: "host" | "container" | undefined,
  group: ProviderPreferences,
  target: UpgradeTarget,
) {
  const [workspaces, { config }, { entries }] = await Promise.all([
    readDestinationWorkspaces(client),
    client.getDaemonConfig(),
    client.getProvidersSnapshot(),
  ]);
  const preferences = config.sharedProviderPreferences;
  if (!preferences) throw new Error("This environment needs shared profiles.");
  const byId = new Map(
    workspaces
      .filter(
        (w) =>
          !w.systemMembership &&
          !w.factoryMembership &&
          !w.background &&
          !w.internal &&
          !w.protected,
      )
      .map((w) => [w.id, w]),
  );
  const plans = new Map<string, WorkspaceChange>();
  const profiles = new Map(
    group.workflows.map((workflow) => [sharedProfileId(target.provider, workflow.id), workflow]),
  );
  let cursor: string | undefined;
  let skipped = 0;
  const consider = (agent: AgentSnapshotPayload) => {
    if (
      !agent.profile ||
      resolveProviderType(agent.provider, config.providers) !== target.provider ||
      agent.model === target.model
    )
      return;
    const id = canonicalProfileId(agent.profile.id, preferences, config.providers);
    const profile = profiles.get(id);
    const workspace = byId.get(agent.workspaceId ?? "");
    const saved = profile?.model ?? group.defaults.model;
    if (!profile || !workspace || (saved !== agent.model && saved !== target.model)) return;
    const policy = readProjectPolicy(config, agent.cwd);
    if (
      !canUpgradeThread(agent, target.model) ||
      (kind && profile.excludedEnvironments?.includes(kind)) ||
      !isEnvironmentAllowed(policy, kind) ||
      !isProfileAllowed(policy, { id, provider: agent.provider }) ||
      !supported(entries, agent.provider, target)
    ) {
      skipped++;
      return;
    }
    const plan = plans.get(workspace.id) ?? {
      name: workspace.projectDisplayName + " / " + workspace.name,
      id: workspace.id,
      threads: [],
    };
    const { updatedAt, model, provider, title, thinkingOptionId } = agent;
    plan.threads.push({
      id: agent.id,
      updatedAt,
      model,
      provider,
      title,
      thinkingOptionId,
      profile: agent.profile,
    });
    plans.set(workspace.id, plan);
  };
  do {
    const page = await client.fetchAgents({
      filter: { includeArchived: false },
      page: { limit: 50, cursor },
    });
    for (const { agent } of page.entries) consider(agent);
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return { plans: [...plans.values()], skipped };
}

function changedSinceReview(
  current: AgentSnapshotPayload | undefined,
  reviewed: WorkspaceChange["threads"][number],
  workspaceId: string,
  model: string,
) {
  return (
    !current ||
    current.updatedAt !== reviewed.updatedAt ||
    current.workspaceId !== workspaceId ||
    current.provider !== reviewed.provider ||
    current.model !== reviewed.model ||
    current.profile?.id !== reviewed.profile?.id ||
    !canUpgradeThread(current, model)
  );
}
export async function applyWorkspaceChanges(
  client: DaemonClient,
  plans: WorkspaceChange[],
  target: UpgradeTarget,
) {
  const results: string[] = [];
  for (const workspace of plans) {
    for (const reviewed of workspace.threads) {
      const label = workspace.name + " / " + (reviewed.title || reviewed.profile?.name || "Thread");
      try {
        const current = (await client.fetchAgent(reviewed.id))?.agent;
        if (changedSinceReview(current, reviewed, workspace.id, target.model) || !current) {
          results.push(label + " · Skipped because the thread changed");
          continue;
        }
        const snapshot = await client.getProvidersSnapshot({ cwd: current.cwd });
        if (!supported(snapshot.entries, current.provider, target)) {
          results.push(label + " · Model or reasoning unavailable");
          continue;
        }
        const notice = await client.applyAgentConfig(current.id, {
          modelId: target.model,
          thinkingOptionId: target.reasoning || null,
          ...(target.standardSpeed ? { featureValues: { service_tier: "default" } } : {}),
        });
        const after = (await client.fetchAgent(current.id))?.agent;
        const verified =
          after?.model === target.model &&
          (!target.reasoning || after.thinkingOptionId === target.reasoning);
        results.push(
          label +
            " · " +
            (verified ? "Updated" : "Check current settings") +
            (notice ? " · " + notice.message : ""),
        );
      } catch (error) {
        // Config bundles apply sequentially. A rejection can follow a successful model change.
        results.push(
          label +
            " · Check for partial changes. " +
            (error instanceof Error ? error.message : "Update failed"),
        );
      }
    }
  }
  return results;
}
