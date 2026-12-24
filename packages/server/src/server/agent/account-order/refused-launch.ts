import { isDeepStrictEqual } from "node:util";
import { withProfileModels } from "@getpaseo/protocol/agent-profile";
import { resolveProfileReference } from "@getpaseo/protocol/profile-library-migration";
import {
  readInstallationProfileConfig,
  type AdmittedProfileConfig,
} from "../../execution-installation/profiles/admission.js";
import { safeProviderType } from "../../system-project/launch-selection.js";
import { ProfileSwitchError, type ManagedAgent } from "../agent-manager.js";
import { withoutReleaseDate, type AgentStreamEvent } from "../agent-sdk-types.js";
import type { ReadProfileRouteFacts } from "../create-agent/profile-route-launch.js";
import { profileExcluded, readProjectExclusions } from "../create-agent/project-exclusions.js";
import { switchAgentProfileCommand } from "../profile-switch/command.js";
import { accountLabel, ordinaryIdleThread, type AccountOrderTurnOptions } from "./owner-send.js";
import { profileModelsForRoute, resolveSavedProfileRoute } from "./profile-route.js";

/**
 * A new thread the profile route placed can land on an account that is already out: the route
 * counts unknown usage as eligible (profile-route-unknown-usage-eligible), and a reading can lag
 * the provider by minutes. The account then refuses the thread's first turn before any work. That
 * refusal is the fact the launch was missing, so the same route is asked again and the thread
 * continues on its answer, when that is another account of the same provider with the same model.
 * Nothing is lost: the thread has no work yet.
 *
 * KNOWN-LIMITATION(usage-rollover-loaded-only): only an account-order move can load a closed
 * thread. Model changes wait for the thread to be loaded, avoiding background session starts
 * just to probe a profile. To extend this, plan against the stored thread before loading it.
 */

/** A new thread the profile route placed, until its first turn ends. */
export interface RoutedLaunch {
  /** The profile the owner started the thread on, as the launch named it. */
  readonly profileId: string;
  /** The account the launch started on. */
  readonly provider: string;
  /** That account refused the first turn for quota before any work. */
  readonly refused: boolean;
}

export interface RefusedLaunchTarget {
  readonly provider: string;
  readonly model: string;
}

interface ModelTarget extends RefusedLaunchTarget {
  readonly profileId: string;
  readonly source: string;
  readonly sourceModel: string;
  readonly stoppedAt: string;
  readonly attempts: number;
  /** The order revision the plan read; a changed order refuses the move at its commit point. */
  readonly orderRevision: number;
}

export interface RefusedLaunchRecovery {
  planNextModel(agentId: string): Promise<ModelTarget | null>;
  moveNextModel(agentId: string, target: ModelTarget): Promise<boolean>;
  /** The account the profile's route would start this thread on now, or null to keep waiting. */
  plan(agentId: string, launch: RoutedLaunch): Promise<RefusedLaunchTarget | null>;
  /** Moves the thread there. False when the switch was refused; the thread then waits as before. */
  move(agentId: string, launch: RoutedLaunch, target: RefusedLaunchTarget): Promise<boolean>;
}

/**
 * What the end of a turn leaves of a routed launch. Only a quota refusal before any work keeps
 * it; any other end means the thread ran, or the owner stopped it, and it is an ordinary thread.
 * KNOWN-LIMITATION(refused-launch-in-memory): kept in memory, so a daemon restart between the
 * refusal and the next resume pass forgets it and the thread waits for its reset; accepted
 * because that is today's behaviour and the window is about a minute; to close: store the
 * launch on the thread's record with an older-build-safe field.
 */
export function routedLaunchAfterEvent(
  launch: RoutedLaunch,
  event: AgentStreamEvent,
): RoutedLaunch | null {
  if (
    event.type !== "turn_completed" &&
    event.type !== "turn_failed" &&
    event.type !== "turn_canceled"
  )
    return launch;
  const refused =
    event.type === "turn_failed" &&
    event.code === "quota_exhausted" &&
    event.usageLimit?.unproductive === true;
  return refused ? { ...launch, refused: true } : null;
}

/** The thread exactly as its account left it: refused, idle, still held, never moved. */
function refusedThread(
  options: AccountOrderTurnOptions,
  agentId: string,
  launch: RoutedLaunch,
): { agent: ManagedAgent; model: string } | null {
  const { agentManager } = options.switchDependencies;
  const agent = agentManager.getAgent(agentId);
  if (!agent || !launch.refused || agent.provider !== launch.provider) return null;
  if (!ordinaryIdleThread(agent) || agentManager.hasInFlightRun(agentId)) return null;
  const hold = agent.config.usageLimitHold;
  const model = agent.config.model;
  if (!hold || hold.releasedAt || !model || agent.profileSwitches?.length) return null;
  return { agent, model };
}

/**
 * The daemon's settings with the profile list the installation admits. An installation daemon's
 * own settings never hold the list (its coordinator does), so reading them alone found no
 * profile and no thread ever moved to its profile's next model. A standalone daemon keeps its
 * own settings. An unreadable installation answer leaves the thread waiting, as before.
 */
async function admittedSettings(
  options: AccountOrderTurnOptions,
): Promise<AdmittedProfileConfig | null> {
  try {
    return await readInstallationProfileConfig(
      options.getSettings(),
      options.switchDependencies.installationProfileReader,
    );
  } catch (error) {
    options.switchDependencies.logger.warn(
      { errorName: error instanceof Error ? error.name : "unknown" },
      "Could not read the installation's profiles for a usage-limit move",
    );
    return null;
  }
}

/** The list profile the launch named and its models, unless the launch's project excludes it. */
async function launchProfile(options: AccountOrderTurnOptions, agent: ManagedAgent, id: string) {
  const settings = await admittedSettings(options);
  if (!settings) return null;
  const library = settings.profileLibrary;
  const profile = library
    ? resolveProfileReference(library, id, settings.providers ?? {})
    : undefined;
  const models = profile ? profileModelsForRoute(profile) : null;
  if (!profile || !models) return null;
  // The same exclusions the launch routed with, so the route never names an account the
  // project excludes or the installation does not bind here.
  const exclusions = await readProjectExclusions(
    settings,
    options.switchDependencies.installationSettingsReader,
    agent.cwd,
  );
  const launched = agent.config.profileLaunch;
  const excluded = profileExcluded(exclusions, {
    requested: id,
    profileId: launched?.profile.id ?? profile.id,
    workflowId: launched?.workflowId,
  });
  return excluded ? null : { settings, profile, models, exclusions };
}

export function createRefusedLaunchRecovery(
  options: AccountOrderTurnOptions,
  readFacts: ReadProfileRouteFacts | undefined,
  switchProfile: typeof switchAgentProfileCommand = switchAgentProfileCommand,
): RefusedLaunchRecovery {
  const { agentManager, logger } = options.switchDependencies;

  async function plan(agentId: string, launch: RoutedLaunch): Promise<RefusedLaunchTarget | null> {
    const thread = readFacts ? refusedThread(options, agentId, launch) : null;
    const launched = thread ? await launchProfile(options, thread.agent, launch.profileId) : null;
    if (!readFacts || !thread || !launched) return null;
    const { agent, model } = thread;
    const { settings, profile, models, exclusions } = launched;
    const level = agent.config.thinkingOptionId;
    const facts = await readFacts({
      choices: models.models.map((choice) => ({
        model: choice.model,
        provider: choice.provider,
        level: choice.model === model ? level : undefined,
      })),
      cwd: agent.cwd,
      explicitAccount: null,
      excludedAccounts: exclusions?.accounts ?? [],
      routableAccounts: exclusions?.boundAccounts,
    });
    // A catalog still loading is unknown, not missing: the next pass asks again.
    if (facts.catalogLoading?.length) return null;
    const providerType = safeProviderType(agent.provider, settings);
    const route = resolveSavedProfileRoute(profile, {
      ...facts,
      // A launch correction never grants permission to start spending on a gateway.
      accounts: facts.accounts.filter((account) => account.payer !== "pay-per-use"),
      eligibleOnly: true,
      explicitAccount: null,
      currentProviderType: providerType,
    });
    if (route.kind !== "run" || route.providerId === agent.provider) return null;
    if (route.providerType !== providerType || route.model !== model) return null;
    return { provider: route.providerId, model: route.model };
  }

  async function move(
    agentId: string,
    launch: RoutedLaunch,
    target: RefusedLaunchTarget,
  ): Promise<boolean> {
    const agent = agentManager.getAgent(agentId);
    if (!agent) return false;
    const from = accountLabel(options.getSettings(), agent.provider);
    const result = await switchProfile(
      options.switchDependencies,
      {
        agentId,
        provider: target.provider,
        model: target.model,
        explanation: `${from} refused this new thread at its usage limit before any work started. The profile's route selected the next account that can run it.`,
      },
      {
        includeResult: true,
        actor: { kind: "daemon", id: "profile-route" },
        // An automatic move along the owner's order: the thread keeps its profile and settings,
        // and may return to the account it left once that account's reset has passed.
        accountOrderReturnAfter: agent.config.usageLimitHold?.resetsAt ?? null,
        expectedQuotaModel: target.model,
        // The commit point, right before the refused session closes: the route is asked once
        // more, and a different answer refuses the move.
        async validateScope({ provider }) {
          const fresh = provider === launch.provider ? await plan(agentId, launch) : null;
          if (fresh?.provider !== target.provider || fresh.model !== target.model)
            throw new ProfileSwitchError(
              "The route for this new thread changed.",
              "source-changed",
            );
        },
      },
    );
    if (result.outcome !== "switched")
      logger.info({ agentId, refusalCode: result.refusalCode }, "Refused-launch move refused");
    return result.outcome === "switched";
  }

  // Both the plan and the routed switch must see exactly the same set of offers.
  function modelReader(
    source: string,
    sourceModel: string,
    read: ReadProfileRouteFacts,
  ): ReadProfileRouteFacts {
    return async (input) => {
      const facts = await read(input);
      const settings = options.getSettings();
      const family = safeProviderType(source, settings);
      const gateways = settings.usageRollover?.gateways === "profile";
      const accounts = facts.accounts.map((account) => ({
        ...account,
        models: account.models.filter(({ model }) => {
          // The thread's own model, also when it runs under its dated name.
          const current = model === sourceModel || model === withoutReleaseDate(sourceModel);
          if (account.providerType === family && current) return false;
          if (account.payer !== "pay-per-use") return true;
          // Launches can admit an unnamed gateway when it is the only provider. An unattended
          // move needs an explicit entry for this gateway and this model even then.
          return (
            gateways &&
            input.choices.some(
              (choice) =>
                choice.model === model &&
                (choice.provider === account.providerId || choice.provider === account.ref),
            )
          );
        }),
      }));
      return { ...facts, accounts, eligibleOnly: true };
    };
  }

  function heldProfileThread(agentId: string) {
    const agent = agentManager.getAgent(agentId);
    if (!agent || !ordinaryIdleThread(agent) || agentManager.hasInFlightRun(agentId)) return null;
    const hold = agent.config.usageLimitHold;
    const profileId = agent.config.profileLaunch?.profile.id;
    const sourceModel = agent.runtimeInfo?.model ?? agent.config.model;
    if (!profileId || !sourceModel || !hold || hold.releasedAt || hold.optOut || hold.gaveUp)
      return null;
    return { agent, profileId, sourceModel, hold };
  }

  /** Moves still on, next model still on, and no catalog still loading. */
  function stillMovable(facts: Awaited<ReturnType<ReadProfileRouteFacts>>): boolean {
    if (!facts.order?.enabled || facts.catalogLoading?.length) return false;
    return options.getSettings().usageRollover?.nextModel === true;
  }

  async function currentModelRunnable({
    launched,
    agent,
    sourceModel,
  }: {
    launched: NonNullable<Awaited<ReturnType<typeof launchProfile>>>;
    agent: ManagedAgent;
    sourceModel: string;
  }): Promise<boolean> {
    if (!readFacts) return true;
    const family = safeProviderType(agent.provider, launched.settings);
    const current = withProfileModels(launched.profile, [{ provider: family, model: sourceModel }]);
    const models = profileModelsForRoute(current);
    if (!models) return true;
    const facts = await readFacts({
      choices: [
        {
          provider: family,
          model: sourceModel,
          runningOn: agent.provider,
          level: agent.config.thinkingOptionId,
        },
      ],
      cwd: agent.cwd,
      explicitAccount: null,
      excludedAccounts: launched.exclusions?.accounts ?? [],
      routableAccounts: launched.exclusions?.boundAccounts,
    });
    // A catalog still loading is unknown, not missing: refuse the move and ask again next pass.
    if (facts.catalogLoading?.length) return true;
    const route = resolveSavedProfileRoute(current, {
      ...facts,
      // Plan-funded accounts only, as the order moves only onto those, plus the thread's own.
      accounts: facts.accounts.filter(
        (account) => account.payer === "plan" || account.providerId === agent.provider,
      ),
      eligibleOnly: true,
      explicitAccount: null,
      currentProviderType: family,
    });
    return route.kind === "run";
  }

  async function planNextModel(agentId: string): Promise<ModelTarget | null> {
    if (!readFacts || !options.getSettings().usageRollover?.nextModel) return null;
    const thread = heldProfileThread(agentId);
    if (!thread) return null;
    const { agent, profileId, sourceModel, hold } = thread;
    const order = await options.store.read();
    if (!order.order.enabled) return null;
    const launched = await launchProfile(options, agent, profileId);
    if (!launched) return null;
    const { profile, models, exclusions, settings } = launched;
    const source = agent.provider;
    // A next model only once the current one cannot run anywhere it may: while a plan-funded
    // account can run the thread's model now (its own after a reset, or another one the order
    // declined to move to because the reset is close), the thread waits or moves within its
    // model, so a ready subscription always beats a gateway. Asked again at the commit point.
    if (await currentModelRunnable({ launched, agent, sourceModel })) return null;
    const facts = await modelReader(
      source,
      sourceModel,
      readFacts,
    )({
      choices: models.models,
      cwd: agent.cwd,
      explicitAccount: null,
      excludedAccounts: exclusions?.accounts ?? [],
      routableAccounts: exclusions?.boundAccounts,
    });
    if (!stillMovable(facts)) return null;
    const latest = options.store.readNow?.();
    if (latest && latest.revision !== order.revision) return null;
    const route = resolveSavedProfileRoute(profile, {
      ...facts,
      explicitAccount: null,
      currentProviderType: safeProviderType(source, settings),
    });
    if (route.kind !== "run") return null;
    return {
      profileId,
      source,
      sourceModel,
      stoppedAt: hold.stoppedAt,
      attempts: hold.attempts,
      orderRevision: order.revision,
      provider: route.providerId,
      model: route.model,
    };
  }

  async function moveNextModel(agentId: string, target: ModelTarget): Promise<boolean> {
    if (!readFacts) return false;
    // The plan already asked the profile's route (with the same gateway and model filter), so
    // the switch names that account and model. Like the refused-launch move, the thread keeps its
    // profile, permission mode and features; a move to another provider family maps them
    // fail-closed (profile-switch/cross-provider.ts) or is refused. The last check plans again
    // and refuses a change.
    const from = accountLabel(options.getSettings(), target.source);
    const result = await switchProfile(
      options.switchDependencies,
      {
        agentId,
        provider: target.provider,
        model: target.model,
        explanation: `No account could continue on ${target.sourceModel} after ${from} ran out of usage, so the thread continues on ${accountLabel(options.getSettings(), target.provider)} (${target.model}), the next available model in its profile.`,
      },
      {
        includeResult: true,
        actor: { kind: "daemon", id: "profile-route" },
        // The thread does not return to the model it left: a later stop moves it on again.
        accountOrderReturnAfter: null,
        expectedQuotaModel: target.model,
        expectedQuotaProvider: target.provider,
        async validateScope({ provider }) {
          if (
            provider !== target.source ||
            !isDeepStrictEqual(await planNextModel(agentId), target)
          )
            throw new ProfileSwitchError("The next model route changed.", "source-changed");
        },
      },
    );
    if (result.outcome !== "switched") {
      logger.info({ agentId, refusalCode: result.refusalCode }, "Next model move refused");
      return false;
    }
    return true;
  }

  return { plan, move, planNextModel, moveNextModel };
}
