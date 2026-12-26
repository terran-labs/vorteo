import { isProviderSelectable, isProviderDetecting } from "../provider-availability";
import { queryClient } from "@/data/query-client";
import {
  assertProfileNodeAccessSupported,
  profileRequiresNodeAccessEnforcement,
} from "./capabilities";
import { assertDestinationProfileLaunchSupported } from "./draft-node-access-guard";
import {
  canonicalProfileId,
  resolveProviderType,
  isSharedWorkflowProfile,
} from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { workspaceOwner } from "@/task-environments/workspaces";
import { resolveTaskDirectory } from "@/task-environments/directory";
import { useHosts } from "@/runtime/host-runtime";
import { generateMessageId } from "@/types/stream";
import { selectWorkspaceStructureProjects } from "@/stores/session-store-hooks/selectors";
import type { HostProjectListItem } from "@/projects/host-project-model";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { createElement, useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { router } from "expo-router";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import {
  createProfileSuccessor,
  createEnvironmentProfileSuccessor,
  readProfileHandoff,
} from "./successor";
import { ProfileHandoffModal } from "../handoff-modal";
import { ProfileSwitchSheet, type ProfileSwitchRequest } from "@/profile-switch/confirm-sheet";
import { offersStopTurn, switchThreadProfile } from "@/profile-switch/switch-thread";
import { manualSwitchProfile } from "@/profile-switch/manual-target";
import { profileSwitchReason } from "@/profile-switch/reason";
import { switchCarry } from "@/profile-switch/switch-carry";
import { useHistoryLookupQuestion } from "@/profile-switch/history-lookup-question";
import { useHostFeature } from "@/runtime/host-features";
import { agentProfileApplyAction } from "./apply-action";
import type {
  AgentProfile,
  AgentSnapshotPayload,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { useTranslation } from "react-i18next";
import { mergeCreateAgentSelectionPreferences } from "@/create-agent-preferences/preferences";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/react/shallow";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { showProviderNoticeToast } from "@/utils/provider-notice-toast";
import {
  defaultProfileAccount,
  materializeAgentProfile,
  profileCanRun,
  profilePickerAccounts,
  reconcileMaterializedProfileMode,
  toAgentConfigApply,
  type MaterializedAgentProfile,
} from "./materialize-profile";
import { buildAgentProfilePickerSummary } from "./profile-summary";
import { useAgentProfiles } from "./use-agent-profiles";

/** The draft composer owns profile application as one state transition. */
export interface DraftAgentProfileControls {
  project?: HostProjectListItem | null;
  applyProfile: (profile: MaterializedAgentProfile) => void;
  selectEnvironment?: (serverId: string) => void;
}

export type AgentProfileApplyTarget =
  | {
      kind: "agent";
      agentId: string;
      availableModeIds: readonly string[] | null;
    }
  | { kind: "draft"; controls: DraftAgentProfileControls };

/** Everything the model picker renders for one profile. It never sees the profile itself. */
export interface AgentProfilePickerRow {
  id: string;
  provider: string;
  /** Empty when the profile names no model. */
  modelId: string;
  unavailable?: boolean;
  /** On a draft, the accounts the profile can start on now; empty while none is ready. */
  readyAccounts?: readonly string[];
  /** Icon registry key and identity colour; either may be empty for the default glyph. */
  icon: string;
  color: string;
  name: string;
  /** "Claude Code · Opus 5 · Plan · Think hard" */
  summary: string;
  localEndpoint?: { status: "reachable" | "unreachable"; checkedAt: string };
}

export interface AgentProfilePicker {
  /** Active thread ID when opened on an existing conversation (enables live node toggling). */
  activeAgentId?: string;
  selectEnvironment?: (serverId: string) => void;
  applyAccountDefaults?: (provider: string, options?: { chosenByOwner?: boolean }) => void;
  /** The folder the task runs in, so project exclusions can hide unavailable choices. */
  projectPath: string | null;
  refreshStatus?: () => void;
  isRefreshingStatus?: boolean;
  isLoadingStatus?: boolean;
  handoffElement?: ReactElement | null;
  isApplying?: boolean;
  rows: AgentProfilePickerRow[];
  applyDestinationProfile?: (serverId: string, profile: AgentProfile) => void;
  applyProfile: (profileId: string, choices?: ProfileApplyChoices) => void;
  requestAccountSwitch?: (provider: string, model?: string, thinkingOptionId?: string) => void;
}

/**
 * Overrides for one apply; `chosenByOwner` marks the owner's own account press. `recreate` starts
 * the thread again even on the profile it already runs, so changed permissions take effect.
 */
export type ProfileApplyChoices = Partial<
  Pick<AgentProfile, "provider" | "model" | "thinkingOptionId">
> & { chosenByOwner?: boolean; recreate?: boolean };

/** Separates the marks about the press from the profile overrides they travel with. */
function splitApplyChoices(choices: ProfileApplyChoices | undefined) {
  const { chosenByOwner, recreate, ...overrides } = choices ?? {};
  return { chosenByOwner: chosenByOwner === true, recreate: recreate === true, overrides };
}

function withOwnerChoice(
  resolved: MaterializedAgentProfile,
  chosenByOwner: boolean,
): MaterializedAgentProfile {
  return chosenByOwner ? { ...resolved, chosenByOwner: true } : resolved;
}

interface PendingHandoff {
  source: AgentSnapshotPayload;
  destinationServerId?: string;
  destinationProject?: NonNullable<WorkspaceDescriptorPayload["projectMembership"]>;
  destinationDirectory?: string;
  workspaceName?: string;
  idempotencyKey?: string;
  profile: AgentProfile;
  context: string;
  serverId: string;
}

function pickerProfileChoice(
  saved: AgentProfile,
  availableProviders: readonly string[],
  config: ReturnType<typeof useDaemonConfig>["config"],
  choices?: ProfileApplyChoices,
  useAccountOrder?: boolean,
  draftReadyProviders?: readonly string[],
) {
  const compatibleAccounts = profilePickerAccounts({
    profile: saved,
    available: availableProviders,
    providers: config?.providers ?? {},
    useAccountOrder,
  });
  const defaultAccount = defaultProfileAccount({
    accounts: compatibleAccounts,
    preferred: config?.sharedProviderPreferences?.defaultProvider,
    ready: draftReadyProviders,
  });
  const { chosenByOwner, recreate, overrides } = splitApplyChoices(choices);
  const provider = overrides.provider ?? defaultAccount;
  if (!provider || !compatibleAccounts.includes(provider)) return null;
  return { profile: { ...saved, ...overrides, provider }, chosenByOwner, recreate };
}

function sameAccountFamily(
  source: string | null,
  target: string,
  config: ReturnType<typeof useDaemonConfig>["config"],
) {
  if (!source) return false;
  const providers = config?.providers ?? {};
  return resolveProviderType(source, providers) === resolveProviderType(target, providers);
}

export interface UseAgentProfilePickerInput {
  serverId: string | null;
  recovery?: { onRecovered: () => void };
  useAccountOrderForSwitch?: boolean;
  /**
   * Providers this composer can actually run; pass a stable reference. A profile
   * naming anything else is hidden rather than shown as a row that cannot do
   * what it says — a live agent is one provider's process and cannot switch, and
   * the draft form ignores a provider the host does not offer.
   */
  availableProviders: readonly string[];
  target: AgentProfileApplyTarget;
  /**
   * The accounts a draft accepts now, from the draft itself. Its own copy of the statuses can lag
   * behind this hook's, and it drops a profile on an account it does not know is ready.
   */
  readyProviders?: readonly string[];
  /** The folder a draft's thread will start in. A live thread uses its own. */
  draftWorkingDir?: string;
}

/** The Host routes a launch with the thread's folder, whose own config can add models. */
function useThreadFolder({ serverId, target, draftWorkingDir }: UseAgentProfilePickerInput) {
  const agentCwd = useSessionStore((state) =>
    target.kind === "agent"
      ? (state.sessions[serverId ?? ""]?.agents.get(target.agentId)?.cwd ?? null)
      : null,
  );
  const { entries: folderEntries } = useProvidersSnapshot(serverId, {
    cwd: target.kind === "agent" ? agentCwd : draftWorkingDir,
  });
  return { agentCwd, folderEntries };
}

/**
 * The agent-profiles section of the model picker: the rows to draw, and what
 * pressing one does. A supported host returns an empty row list when there is
 * nothing applicable so the picker can retain its settings shortcut without
 * pinning an empty section. Unsupported or still-loading hosts return `null`.
 */
export function useAgentProfilePicker(
  input: UseAgentProfilePickerInput,
): AgentProfilePicker | null {
  const { serverId, availableProviders, target, recovery } = input;
  const { config: daemonConfig } = useDaemonConfig(serverId);
  const hosts = useHosts();
  const activeWorkspace = useActiveWorkspaceSelection();
  const activeWorkspaceId =
    activeWorkspace?.serverId === serverId ? activeWorkspace.workspaceId : null;
  const { t } = useTranslation();
  const {
    profiles,
    legacyProfiles,
    isSupported,
    supportsLaunch: hostSupportsLaunch,
  } = useAgentProfiles(serverId);
  // Profiles are host config, so their labels read from the host-wide catalog
  // rather than a workspace's. That is also the key the settings section uses,
  // so every composer on a host shares one query instead of adding its own.
  const {
    entries,
    refresh: refreshProviders,
    isRefreshing,
    isLoading,
  } = useProvidersSnapshot(serverId, { cwd: null });
  const { updatePreferences } = useFormPreferences();
  const supportsLaunch = hostSupportsLaunch;
  const supportsSwitch = useHostFeature(serverId, "agentProfileSwitch");
  const supportsRoute = useHostFeature(serverId, "agentProfileSwitchRoute");
  const useRoutedSwitch = Boolean(input.useAccountOrderForSwitch && supportsRoute);
  const canRouteExistingProfile =
    target.kind === "agent" && useRoutedSwitch && supportsLaunch && supportsSwitch;
  const supportsNodeAccess = useHostFeature(serverId, "agentProfileNodeAccess");
  const hostCarriesSession = useHostFeature(serverId, "agentProfileSwitchRecordedContext");
  const supportsAfterTurn = useHostFeature(serverId, "agentProfileSwitchAfterTurn");
  const hostFullerRecord = useHostFeature(serverId, "agentProfileSwitchFullerRecord");
  const client = useSessionStore((state) => state.sessions[serverId ?? ""]?.client ?? null);
  const { agentCwd, folderEntries } = useThreadFolder(input);
  const projectPath =
    target.kind === "draft" ? target.controls.project?.iconWorkingDir || null : agentCwd;
  const toast = useToast();
  const [isApplying, setIsApplying] = useState(false);
  const applyingRef = useRef(false);
  const [handoff, setHandoff] = useState<PendingHandoff | null>(null);
  const closeHandoff = useCallback(() => setHandoff(null), []);
  const confirmHandoff = useCallback(
    async (context: string, workspace?: WorkspaceDescriptorPayload) => {
      if (!client || !handoff || handoff.serverId !== serverId)
        throw new Error("Reconnect to the original host before handing off.");
      if (handoff.destinationServerId) {
        const destinationClient =
          useSessionStore.getState().sessions[handoff.destinationServerId]?.client;
        if (!destinationClient || !workspace)
          throw new Error("Reconnect and select a destination workspace.");
        const successor = await createEnvironmentProfileSuccessor({
          sourceClient: client,
          destinationClient,
          source: handoff.source,
          sourceServerId: handoff.serverId,
          profile: handoff.profile,
          reviewedContext: context,
          workspaceId: workspace.id,
          idempotencyKey: handoff.idempotencyKey,
          destinationServerId: handoff.destinationServerId,
          queryClient,
        });
        setHandoff(null);
        router.push(
          buildHostAgentDetailRoute(
            handoff.destinationServerId,
            successor.id,
            successor.workspaceId,
          ),
        );
        return;
      }
      const successor = await createProfileSuccessor(
        client,
        handoff.source,
        handoff.profile,
        context,
        { serverId, queryClient },
      );
      setHandoff(null);
      router.push(buildHostAgentDetailRoute(handoff.serverId, successor.id, successor.workspaceId));
    },
    [client, handoff, serverId],
  );
  const handoffModal = handoff
    ? createElement(ProfileHandoffModal, {
        key: `${handoff.source.id}:${handoff.profile.id}:${handoff.destinationServerId ?? serverId}`,
        name: handoff.profile.name,
        destinationServerId: handoff.destinationServerId,
        destinationProject: handoff.destinationProject,
        destinationDirectory: handoff.destinationDirectory,
        workspaceName: handoff.workspaceName,
        title: handoff.destinationServerId
          ? `Continue in ${hosts.find((host) => host.serverId === handoff.destinationServerId)?.label ?? "another environment"}`
          : undefined,
        initialContext: handoff.context,
        onClose: closeHandoff,
        onConfirm: confirmHandoff,
      })
    : null;
  const [pending, setPendingSwitch] = useState<{
    profile: AgentProfile;
    routeProfile?: boolean;
    accountChosenByOwner?: boolean;
  } | null>(null);
  const pendingSwitch = pending?.profile ?? null;
  // The daemon refuses to switch a thread with a running turn, so the sheet
  // offers to stop it first. See offersStopTurn for leftover permission requests.
  const switchTargetBusy = useSessionStore((state) =>
    target.kind === "agent"
      ? offersStopTurn(state.sessions[serverId ?? ""]?.agents.get(target.agentId))
      : false,
  );
  const activeSwitchTurn = useSessionStore((state) => {
    if (!supportsAfterTurn || target.kind !== "agent" || !serverId) return undefined;
    const session = state.sessions[serverId];
    const turn =
      session?.agents.get(target.agentId)?.turn ?? session?.agentDetails.get(target.agentId)?.turn;
    return turn?.phase === "open" ? (turn.turnId ?? undefined) : undefined;
  });
  const { switchSourceProvider, sourceUnavailable } = useSessionStore(
    useShallow((state) => {
      if (target.kind !== "agent") return { switchSourceProvider: null, sourceUnavailable: false };
      const session = state.sessions[serverId ?? ""];
      const source =
        session?.agents.get(target.agentId) ?? session?.agentDetails.get(target.agentId);
      return {
        switchSourceProvider: source?.provider ?? null,
        // A thread opened for recovery, or whose account is off, continues from its record.
        sourceUnavailable: Boolean(recovery) || source?.providerUnavailable === true,
      };
    }),
  );
  const historyQuestion = useHistoryLookupQuestion(serverId, target, pendingSwitch, daemonConfig);
  const closeSwitch = useCallback(() => setPendingSwitch(null), []);
  const confirmSwitch = useCallback(
    async ({ stopTurn, afterTurnId, onStage, historyLookups }: ProfileSwitchRequest) => {
      if (target.kind !== "agent" || !pendingSwitch || !serverId) {
        throw new Error("Select a profile for this thread before switching.");
      }
      if (!client) throw new Error("Reconnect to the host before switching accounts.");
      const { agentId } = target;
      // Read after any stop settles, so the reason sees the stopped turn's output.
      const readTarget = () => {
        const session = useSessionStore.getState().sessions[serverId];
        const items = [
          ...(session?.agentStreamTail.get(agentId) ?? []),
          ...(session?.agentStreamHead.get(agentId) ?? []),
        ];
        return {
          provider: pendingSwitch.provider,
          ...(pendingSwitch.id ? { profileId: pendingSwitch.id } : {}),
          ...(pending?.routeProfile ? { routeProfile: true } : {}),
          ...(pending?.accountChosenByOwner ? { accountChosenByOwner: true } : {}),
          model: pendingSwitch.model,
          thinkingOptionId: pendingSwitch.thinkingOptionId,
          reason: profileSwitchReason(items),
          ...(historyLookups !== undefined ? { historyLookups } : {}),
        };
      };
      // A Host without profile Node access would ignore a chat-only profile; refuse instead.
      if (pendingSwitch.id)
        await assertDestinationProfileLaunchSupported({
          serverId,
          profileId: pendingSwitch.id,
          queryClient,
          client,
          knownProfile: pendingSwitch,
        });
      await switchThreadProfile(client, agentId, readTarget, { stopTurn, afterTurnId, onStage });
      setPendingSwitch(null);
      recovery?.onRecovered();
    },
    [client, pending, pendingSwitch, serverId, target, recovery],
  );
  const createSuccessor = useCallback(
    async (profile: AgentProfile) => {
      if (target.kind !== "agent" || !client || !serverId || applyingRef.current) return;
      applyingRef.current = true;
      setIsApplying(true);
      try {
        const source = await client.fetchAgent(target.agentId);
        if (!source) throw new Error("Source thread not found.");
        const context = await readProfileHandoff(client, source.agent);
        setHandoff({ source: source.agent, profile, context, serverId });
      } catch (error) {
        toast.error(toErrorMessage(error));
      } finally {
        applyingRef.current = false;
        setIsApplying(false);
      }
    },
    [target, client, serverId, toast],
  );
  const startSuccessorInstead = useCallback(() => {
    if (!pendingSwitch?.id) return;
    setPendingSwitch(null);
    void createSuccessor(pendingSwitch);
  }, [pendingSwitch, createSuccessor]);
  const switchElement = () => {
    if (!pendingSwitch || target.kind !== "agent") return null;
    return createElement(ProfileSwitchSheet, {
      key: `${target.agentId}:${pendingSwitch.id}:${pendingSwitch.provider}`,
      profileName: pendingSwitch.name,
      busy: switchTargetBusy,
      afterTurnId: recovery ? undefined : activeSwitchTurn,
      carries: switchCarry(
        switchSourceProvider,
        pendingSwitch.provider,
        daemonConfig ? (daemonConfig.providers ?? {}) : null,
        hostCarriesSession,
        sourceUnavailable,
      ),
      fullerRecord: hostFullerRecord,
      historyQuestion,
      onSwitch: confirmSwitch,
      onNewTask: recovery || !pendingSwitch.id ? undefined : startSuccessorInstead,
      onClose: closeSwitch,
    });
  };
  const handoffElement = handoffModal ?? switchElement();

  const applyDestinationProfile = useCallback(
    (destinationServerId: string, profile: AgentProfile) => {
      if (target.kind === "draft") return;
      if (!client || !serverId || applyingRef.current) return;
      applyingRef.current = true;
      setIsApplying(true);
      void (async () => {
        try {
          const fetched = await client.fetchAgent(target.agentId);
          if (!fetched) throw new Error("Source task not found.");
          const source = fetched.agent;
          const context = await readProfileHandoff(client, source);
          const sessions = useSessionStore.getState().sessions;
          const workspaceId = source?.workspaceId ?? activeWorkspaceId;
          const sourceWorkspace = workspaceId
            ? sessions[serverId]?.workspaces.get(workspaceId)
            : null;
          const destinationClient = sessions[destinationServerId]?.client;
          const supportsMembership =
            sessions[destinationServerId]?.serverInfo?.features?.workspaceProjectMembership;
          if (!destinationClient) throw new Error("Reconnect to the selected environment.");
          if (!supportsMembership)
            throw new Error("Update the selected environment to keep this thread in its project.");
          const projects = selectWorkspaceStructureProjects(
            useSessionStore.getState(),
            Object.keys(sessions),
          );
          const owner = workspaceOwner(
            { serverId, workspaceId: workspaceId ?? "" },
            sourceWorkspace ?? undefined,
          );
          const selectedProject = projects.find((project) =>
            project.workspaceKeys.includes(`${owner.serverId}:${owner.workspaceId}`),
          );
          if (!selectedProject)
            throw new Error("Select a project before choosing a profile from another environment.");
          const destinationProject = {
            key: selectedProject.viewKey,
            name: selectedProject.projectName,
          };
          const destinationDirectory =
            (await resolveTaskDirectory({
              source: client,
              destination: destinationClient,
              directory: source.cwd,
            })) ?? "";
          setHandoff({
            source,
            profile,
            context,
            serverId,
            destinationServerId,
            destinationProject,
            destinationDirectory,
            workspaceName: sourceWorkspace?.name ?? "New thread",
            idempotencyKey: generateMessageId(),
          });
        } catch (error) {
          toast.error(toErrorMessage(error));
        } finally {
          applyingRef.current = false;
          setIsApplying(false);
        }
      })();
    },
    [client, serverId, target, toast, activeWorkspaceId],
  );

  const applicableProfiles = useMemo(() => {
    if (!isSupported || !profiles) {
      return [];
    }
    const available = new Set(availableProviders);
    // Keep configured launch rows in place while provider catalogs load or refresh.
    return profiles.filter(
      (profile) =>
        (supportsNodeAccess || !profileRequiresNodeAccessEnforcement(profile)) &&
        (supportsLaunch || available.has(profile.provider)),
    );
  }, [availableProviders, isSupported, profiles, supportsLaunch, supportsNodeAccess]);

  const formatFeatureCount = useCallback(
    (count: number) =>
      count === 1
        ? t("settings.host.agentProfiles.featureCountOne", { count })
        : t("settings.host.agentProfiles.featureCount", { count }),
    [t],
  );

  const rows = useMemo<AgentProfilePickerRow[]>(
    () =>
      applicableProfiles.map((profile) => ({
        id: profile.id,
        unavailable: !profileCanRun({
          profile,
          available: availableProviders,
          providers: daemonConfig?.providers ?? {},
          entries: folderEntries,
          useAccountOrder: canRouteExistingProfile,
        }),
        ...(input.readyProviders
          ? {
              readyAccounts: profilePickerAccounts({
                profile,
                available: availableProviders,
                providers: daemonConfig?.providers ?? {},
              }).filter((account) => input.readyProviders?.includes(account)),
            }
          : {}),
        provider: profile.provider,
        modelId: profile.model?.trim() ?? "",
        icon: profile.icon ?? "",
        color: profile.color ?? "",
        name: profile.name,
        localEndpoint: entries
          ?.find((entry) => entry.provider === profile.provider)
          ?.models?.find((model) => model.id === profile.model?.trim())?.localEndpoint,
        summary: buildAgentProfilePickerSummary({
          profile,
          entries,
          formatFeatureCount,
        }),
      })),
    [
      applicableProfiles,
      availableProviders,
      entries,
      folderEntries,
      formatFeatureCount,
      daemonConfig,
      canRouteExistingProfile,
      input.readyProviders,
    ],
  );

  const persistSelection = useCallback(
    (resolved: MaterializedAgentProfile) => {
      void updatePreferences((current) =>
        mergeCreateAgentSelectionPreferences({
          preferences: current,
          provider: resolved.provider,
          modelId: resolved.modelId,
          modeId: resolved.modeId,
          thinkingOptionId: resolved.thinkingOptionId,
          ...(Object.keys(resolved.featureValues).length > 0
            ? { featureValues: resolved.featureValues }
            : {}),
        }),
      ).catch((error) => {
        console.warn("[useAgentProfilePicker] persist profile selection failed", error);
      });
    },
    [updatePreferences],
  );

  const alreadyRuns = useCallback(
    (profile: AgentProfile) => {
      if (target.kind !== "agent" || !client) return false;
      const thread = useSessionStore
        .getState()
        .sessions[serverId ?? ""]?.agents.get(target.agentId);
      const reference = thread?.profile?.id;
      const preferences = daemonConfig?.sharedProviderPreferences;
      const activeId =
        reference && preferences
          ? canonicalProfileId(reference, preferences, daemonConfig.providers)
          : reference;
      return thread?.provider === profile.provider && activeId === profile.id;
    },
    [target, client, daemonConfig, serverId],
  );
  const applyCurrentModel = useCallback(
    (profile: AgentProfile) => {
      if (target.kind !== "agent" || !client || applyingRef.current) return;
      // Refresh only the two choices shown in the chooser. Keep the native session and grants.
      applyingRef.current = true;
      setIsApplying(true);
      void client
        .applyAgentConfig(target.agentId, {
          modelId: profile.model || null,
          thinkingOptionId: profile.thinkingOptionId || null,
        })
        .then((notice) => showProviderNoticeToast(toast, notice))
        .catch((error) => toast.error(toErrorMessage(error)))
        .finally(() => {
          applyingRef.current = false;
          setIsApplying(false);
        });
    },
    [target, client, toast],
  );

  const findProfile = useCallback(
    (id: string) =>
      applicableProfiles.find((entry) => entry.id === id) ??
      legacyProfiles.find((entry) => entry.id === id),
    [applicableProfiles, legacyProfiles],
  );
  const applyProfile = useCallback(
    (profileId: string, choices?: ProfileApplyChoices) => {
      const saved = findProfile(profileId);
      if (!saved) return;
      if (target.kind === "agent") {
        try {
          assertProfileNodeAccessSupported(saved, supportsNodeAccess);
        } catch (error) {
          toast.error(toErrorMessage(error));
          return;
        }
      }
      const routeProfile = canRouteExistingProfile && isSharedWorkflowProfile(saved.id);
      const selected = pickerProfileChoice(
        saved,
        availableProviders,
        daemonConfig,
        choices,
        routeProfile,
        input.readyProviders,
      );
      if (!selected) {
        toast.error("The selected account is unavailable. Choose another account.");
        return;
      }
      const { profile, chosenByOwner, recreate } = selected;
      if (target.kind === "draft") {
        let resolved: MaterializedAgentProfile;
        try {
          resolved = materializeAgentProfile(profile, { supportsLaunch, supportsNodeAccess });
        } catch (error) {
          toast.error(toErrorMessage(error));
          return;
        }
        target.controls.applyProfile(withOwnerChoice(resolved, chosenByOwner));
        return;
      }

      const action = agentProfileApplyAction({
        target: target.kind,
        supportsLaunch,
        supportsSwitch,
        alreadyRunning: !useRoutedSwitch && alreadyRuns(profile),
        recreate,
      });
      if (action === "model") {
        applyCurrentModel(profile);
        return;
      }
      if (action === "switch") {
        setPendingSwitch({
          profile,
          routeProfile,
          accountChosenByOwner: routeProfile && chosenByOwner,
        });
        return;
      }
      if (action === "successor") {
        void createSuccessor(profile);
        return;
      }

      const reconciled = reconcileMaterializedProfileMode(
        materializeAgentProfile(profile),
        target.availableModeIds,
      );
      if (!reconciled) {
        return;
      }
      persistSelection(reconciled);
      if (!client) {
        return;
      }
      void client
        .applyAgentConfig(target.agentId, toAgentConfigApply(reconciled))
        .then((notice) => showProviderNoticeToast(toast, notice))
        .catch((error) => {
          console.warn("[useAgentProfilePicker] applyAgentConfig failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [
      findProfile,
      input.readyProviders,
      alreadyRuns,
      applyCurrentModel,
      daemonConfig,
      availableProviders,
      client,
      persistSelection,
      target,
      toast,
      supportsLaunch,
      supportsSwitch,
      supportsNodeAccess,
      canRouteExistingProfile,
      useRoutedSwitch,
      createSuccessor,
    ],
  );

  const requestAccountSwitch = useCallback(
    (provider: string, model?: string, thinkingOptionId?: string) => {
      if (target.kind !== "agent" || !supportsSwitch || !availableProviders.includes(provider))
        return;
      if (provider === switchSourceProvider) return;
      const sameFamily = sameAccountFamily(switchSourceProvider, provider, daemonConfig);
      const entry = entries?.find((item) => item.provider === provider);
      const activeId = useSessionStore
        .getState()
        .sessions[serverId ?? ""]?.agents.get(target.agentId)?.profile?.id;
      const saved = activeId ? findProfile(activeId) : undefined;
      if (saved && sameFamily && isSharedWorkflowProfile(saved.id)) {
        if (profileRequiresNodeAccessEnforcement(saved) && !supportsNodeAccess) {
          toast.error(
            toErrorMessage(new Error("Update the Host to use this profile's Node access.")),
          );
          return;
        }
        setPendingSwitch({
          profile: { ...saved, provider },
          routeProfile: supportsRoute,
          accountChosenByOwner: supportsRoute,
        });
        return;
      }
      setPendingSwitch({
        profile: manualSwitchProfile({ provider, entry, sameFamily, model, thinkingOptionId }),
      });
    },
    [
      target,
      supportsSwitch,
      supportsRoute,
      availableProviders,
      switchSourceProvider,
      daemonConfig,
      entries,
      serverId,
      findProfile,
      supportsNodeAccess,
      toast,
    ],
  );

  const applyAccountDefaults = useCallback(
    (provider: string, options?: { chosenByOwner?: boolean }) => {
      if (target.kind !== "draft") return;
      if (!availableProviders.includes(provider)) {
        toast.error("The selected account is unavailable. Choose another account.");
        return;
      }
      target.controls.applyProfile({
        provider,
        modelId: "",
        modeId: "",
        thinkingOptionId: "",
        featureValues: {},
        ...(options?.chosenByOwner ? { chosenByOwner: true } : {}),
      });
    },
    [target, availableProviders, toast],
  );

  const refreshStatus = useCallback(() => {
    const providers = [
      ...new Set(rows.filter((row) => row.localEndpoint).map((row) => row.provider)),
    ];
    if (!providers.length) return;
    void refreshProviders(providers).catch((error) => toast.error(toErrorMessage(error)));
  }, [rows, refreshProviders, toast]);

  const isLoadingStatus =
    isLoading ||
    Boolean(
      entries?.some(
        (entry) =>
          isProviderSelectable(entry) &&
          isProviderDetecting(entry) &&
          profiles?.some((profile) => profile.provider === entry.provider),
      ),
    );

  return useMemo(
    () =>
      isSupported && profiles !== null
        ? {
            activeAgentId: target.kind === "agent" ? target.agentId : undefined,
            rows,
            projectPath,
            selectEnvironment:
              target.kind === "draft" ? target.controls.selectEnvironment : undefined,
            applyProfile,
            requestAccountSwitch:
              target.kind === "agent" && input.useAccountOrderForSwitch
                ? requestAccountSwitch
                : undefined,
            applyAccountDefaults: target.kind === "draft" ? applyAccountDefaults : undefined,
            applyDestinationProfile: recovery ? undefined : applyDestinationProfile,
            isApplying,
            handoffElement,
            refreshStatus,
            isRefreshingStatus: isRefreshing,
            isLoadingStatus,
          }
        : null,
    [
      applyProfile,
      input.useAccountOrderForSwitch,
      requestAccountSwitch,
      applyAccountDefaults,
      applyDestinationProfile,
      recovery,
      target,
      projectPath,
      isSupported,
      profiles,
      rows,
      isApplying,
      handoffElement,
      refreshStatus,
      isRefreshing,
      isLoadingStatus,
    ],
  );
}
