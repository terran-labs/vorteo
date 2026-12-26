import { queryClient } from "@/data/query-client";
import { guardDraftClientBeforeDispatch } from "@/agent-profiles/internal/draft-node-access-guard";
import {
  launchedProfile,
  rememberLaunchedProfile,
} from "@/create-agent-preferences/last-used-profile";
import {
  clearAttachedNodes,
  resolveDraftNodeCreationPayload,
} from "@/task-environments/attached-nodes-store";
import { transferTaskAttachments } from "@/task-environments/attachments";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useTaskEnvironment } from "@/task-environments/use-task-environment";
import { TaskEnvironmentSelection } from "@/task-environments/selection";
import type { WorkspaceEnvironmentReference } from "@/task-environments/workspaces";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";

import { Keyboard, StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";

import { useContainerWidthBelow } from "@/hooks/use-container-width";
import invariant from "tiny-invariant";
import { ComposerDock } from "@/composer/dock";
import { Composer } from "@/composer";
import { useComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { ComposerImportPill } from "@/composer/draft/import-pill";
import { COMPOSER_PILL_CLEARANCE } from "@/composer/pill-styles";
import { AgentStreamView } from "@/agent-stream/view";
import { LaunchMessageEntrance } from "@/composer/draft/launch-transition";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import type { CreateAgentInitialValues } from "@/hooks/use-agent-form-state";
import type { DraftCreateAttempt } from "@/composer/draft/create-flow";
import { useHeldDraftCreateFlow } from "@/composer/draft/held-create-flow";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import type { TaskEnvironmentState } from "@/task-environments/model";
import { useLastUsedProfile } from "@/create-agent-preferences/last-used-profile";
import { useLibraryStartState } from "@/execution-installation/library-start";
import { resolveTurnPresentation, TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { buildWorkspaceDraftAgentConfig } from "@/screens/workspace/workspace-draft-agent-config";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import type { Agent } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { retainedThreadLabels } from "@/folders-view/start/folder-start";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import { useAgentControlCommandCenterActions } from "@/command-center/agent-control-registration";
import { encodeImages } from "@/utils/encode-images";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import { shouldAutoFocusWorkspaceDraftComposer } from "@/screens/workspace/workspace-draft-pane-focus";
import {
  shouldAllowEmptyDraftText,
  validateAttachmentsForEnvironment,
  validateDraftSubmission,
} from "@/composer/draft/workspace-tab-core";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import {
  useDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import type { UserMessageImageAttachment } from "@/types/stream";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { isWeb, isNative } from "@/constants/platform";
import {
  buildWorkspaceTabPersistenceKey,
  type WorkspaceDraftTabSetup,
} from "@/workspace-tabs/model";
import { openWorkspaceChanges } from "@/workspace-tabs/open-supporting-view";
import { useSettings } from "@/hooks/use-settings";
import { useReportActionError } from "@/hooks/use-action-error";

const EMPTY_PENDING_PERMISSIONS = new Map();
const DRAFT_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
};

interface AutoSubmitConfig {
  profileId?: string;
  provider: string;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  featureValues: Record<string, unknown>;
  labels?: Record<string, string>;
}

function resolveAutoSubmitConfig(
  pending: {
    profileId?: string;
    provider: string;
    modeId?: string | null;
    model?: string | null;
    thinkingOptionId?: string | null;
    featureValues?: Record<string, unknown>;
    labels?: Record<string, string>;
  } | null,
): AutoSubmitConfig | null {
  if (!pending) return null;
  return {
    provider: pending.provider,
    profileId: pending.profileId,
    modeId: pending.modeId ?? null,
    model: pending.model ?? null,
    thinkingOptionId: pending.thinkingOptionId ?? null,
    featureValues: pending.featureValues ?? {},
    ...(pending.labels ? { labels: pending.labels } : {}),
  };
}

function resolveDraftModeIdOverride(input: {
  autoSubmitConfig: AutoSubmitConfig | null;
  effectiveModeId: string;
}): { modeId: string } | Record<string, never> {
  const { autoSubmitConfig, effectiveModeId } = input;
  if (autoSubmitConfig?.modeId) {
    return { modeId: autoSubmitConfig.modeId };
  }
  if (effectiveModeId !== "") {
    return { modeId: effectiveModeId };
  }
  return {};
}

function resolveDraftModeId(input: {
  autoSubmitConfig: AutoSubmitConfig | null;
  effectiveModeId: string;
}): string | null {
  const { autoSubmitConfig, effectiveModeId } = input;
  if (autoSubmitConfig?.modeId !== undefined) {
    return autoSubmitConfig.modeId;
  }
  if (effectiveModeId !== "") {
    return effectiveModeId;
  }
  return null;
}

function resolveLaunchProfile(
  autoSubmitConfig: AutoSubmitConfig | null,
  selectedProfileId?: string,
) {
  return autoSubmitConfig ? autoSubmitConfig.profileId : selectedProfileId;
}

/** An auto-submitted launch brings its own account, so the owner's press does not apply. */
function resolveAccountChosenByOwner(
  autoSubmitConfig: AutoSubmitConfig | null,
  accountChosenByOwner?: boolean,
) {
  return !autoSubmitConfig && accountChosenByOwner === true;
}

function buildAttachedNodeOptions(serverId: string, client: DaemonClient) {
  return resolveDraftNodeCreationPayload(serverId, {
    supportsExecutionNodes: client.supportsExecutionNodes(),
    supportsLiveAttach: client.supportsExecutionNodesLiveAttach(),
  });
}

function buildDraftCreateAgentOptions(input: {
  draftId: string;
  serverId: string;
  workspaceId: string;
  text: string;
  attempt: Pick<DraftCreateAttempt, "clientMessageId" | "goal">;
  config: ReturnType<typeof buildWorkspaceDraftAgentConfig>;
  imagesData: Awaited<ReturnType<typeof encodeImages>>;
  attachmentsArray: Parameters<DaemonClient["createAgent"]>[0]["attachments"];
  sendingClient: DaemonClient;
  labels?: Record<string, string>;
}): Parameters<DaemonClient["createAgent"]>[0] {
  return {
    idempotencyKey: input.draftId,
    config: input.config,
    workspaceId: input.workspaceId,
    initialPrompt: input.text,
    clientMessageId: input.attempt.clientMessageId,
    ...(input.attempt.goal ? { initialGoal: input.attempt.goal } : {}),
    ...(input.imagesData && input.imagesData.length > 0 ? { images: input.imagesData } : {}),
    ...(input.attachmentsArray && input.attachmentsArray.length > 0
      ? { attachments: input.attachmentsArray }
      : {}),
    ...buildAttachedNodeOptions(input.serverId, input.sendingClient),
    ...(input.labels ? { labels: input.labels } : {}),
  };
}

/** Exported for the mounted test of the owner's account pick (owner-account-pick.browser.test.tsx). */
export async function submitDraftCreateRequest(input: {
  attempt: Pick<DraftCreateAttempt, "clientMessageId" | "goal">;
  draftId: string;
  serverId: string;
  text: string;
  images?: UserMessageImageAttachment[];
  attachments?: unknown;
  cwd: string;
  client: DaemonClient | null;
  resolveClient?: () => DaemonClient | null;
  workspaceDirectory: string | null;
  workspaceId: string | null;
  autoSubmitConfig: AutoSubmitConfig | null;
  /** Labels kept for this draft's thread across retries; absent sends the pending ones. */
  labels?: Record<string, string>;
  composerState: {
    selectedProvider: string | null;
    selectedProfileId?: string;
    accountChosenByOwner?: boolean;
    selectedMode: string;
    modeOptions: readonly { id: string }[];
    effectiveModeId: string;
    effectiveModelId: string | null;
    effectiveThinkingOptionId: string | null;
    featureValues: Record<string, unknown> | undefined;
  };
  hostDisconnectedMessage: string;
  selectModelMessage: string;
}): Promise<{ agentId: string | null; result: AgentSnapshotPayload }> {
  const {
    attempt,
    text,
    images,
    attachments,
    cwd,
    client,
    workspaceDirectory,
    workspaceId,
    autoSubmitConfig,
    composerState,
  } = input;

  invariant(workspaceDirectory, "Workspace directory is required");
  invariant(workspaceId, "Workspace id is required");
  if (!client) {
    throw new Error(input.hostDisconnectedMessage);
  }

  const provider = autoSubmitConfig?.provider ?? composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.selectModelMessage);
  }
  const modeIdOverride = resolveDraftModeIdOverride({
    autoSubmitConfig,
    effectiveModeId: composerState.effectiveModeId,
  });
  const config = buildWorkspaceDraftAgentConfig({
    provider,
    profileId: resolveLaunchProfile(autoSubmitConfig, composerState.selectedProfileId),
    cwd,
    ...modeIdOverride,
    model: autoSubmitConfig?.model ?? (composerState.effectiveModelId || undefined),
    thinkingOptionId:
      autoSubmitConfig?.thinkingOptionId ?? (composerState.effectiveThinkingOptionId || undefined),
    featureValues: autoSubmitConfig?.featureValues ?? composerState.featureValues,
    accountChosenByOwner: resolveAccountChosenByOwner(
      autoSubmitConfig,
      composerState.accountChosenByOwner,
    ),
  });
  const attachmentsArray = Array.isArray(attachments) ? attachments : undefined;
  const imagesData = await encodeImages(images);
  // Guard the final payload on the actual sending client AFTER async image encoding completes
  // so policy edits or reconnects during preparation cannot bypass enforcement on an older Host.
  const sendingClient = await guardDraftClientBeforeDispatch({
    serverId: input.serverId,
    profileId: config.profileId,
    queryClient,
    resolveClient: input.resolveClient ?? (() => client),
    disconnectedMessage: input.hostDisconnectedMessage,
  });
  const options = buildDraftCreateAgentOptions({
    draftId: input.draftId,
    serverId: input.serverId,
    workspaceId,
    text,
    attempt,
    config,
    imagesData,
    attachmentsArray,
    sendingClient,
    labels: input.labels ?? autoSubmitConfig?.labels,
  });
  const creation = useWorkspaceDraftSubmissionStore.getState().creationByDraftId[input.draftId];
  const result = creation
    ? await creation.retry(options)
    : await sendingClient.createAgent(options);
  // What the daemon created, which routing may have put on another account or profile.
  void rememberLaunchedProfile(queryClient, ...launchedProfile(result, config.profileId, provider));
  clearAttachedNodes(input.serverId);

  return {
    agentId: result.id,
    result,
  };
}

function buildDraftAgentSnapshot(input: {
  attempt: { timestamp: Date };
  serverId: string;
  tabId: string;
  workspaceDirectory: string | null;
  autoSubmitConfig: AutoSubmitConfig | null;
  composerState: {
    effectiveModelId: string | null;
    effectiveThinkingOptionId: string | null;
    effectiveModeId: string;
    selectedProvider: string | null;
    agentControls: { features?: Agent["features"] };
  };
  selectModelMessage: string;
}): Agent {
  const { attempt, serverId, tabId, workspaceDirectory, autoSubmitConfig, composerState } = input;
  invariant(workspaceDirectory, "Workspace directory is required");
  const now = attempt.timestamp;
  const model = autoSubmitConfig?.model ?? (composerState.effectiveModelId || null);
  const thinkingOptionId =
    autoSubmitConfig?.thinkingOptionId ?? (composerState.effectiveThinkingOptionId || null);
  const modeId = resolveDraftModeId({
    autoSubmitConfig,
    effectiveModeId: composerState.effectiveModeId,
  });
  const provider = autoSubmitConfig?.provider ?? composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.selectModelMessage);
  }
  return {
    serverId,
    id: tabId,
    provider,
    status: "running",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
    capabilities: DRAFT_CAPABILITIES,
    currentModeId: modeId,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: { provider, sessionId: null, model, modeId },
    title: "Agent",
    cwd: workspaceDirectory,
    model,
    features: composerState.agentControls.features,
    thinkingOptionId,
    parentAgentId: null,
    labels: {},
  };
}

function buildDraftInitialValues(input: {
  initialSetup: WorkspaceDraftTabSetup | null;
}): CreateAgentInitialValues | undefined {
  if (!input.initialSetup) return undefined;
  return {
    profileId: input.initialSetup.profileId,
    provider: input.initialSetup.provider,
    modeId: input.initialSetup.modeId,
    model: input.initialSetup.model,
    thinkingOptionId: input.initialSetup.thinkingOptionId,
  };
}

interface WorkspaceDraftAgentTabProps {
  serverId: string;
  workspaceId: string;
  tabId: string;
  draftId: string;
  initialSetup?: WorkspaceDraftTabSetup;
  isPaneFocused: boolean;
  onCreated: (snapshot: AgentSnapshotPayload, environment: WorkspaceEnvironmentReference) => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenImportSheet?: () => void;
}

function resolveImportPillPress(
  onOpenImportSheet: (() => void) | undefined,
  isSubmitting: boolean,
): (() => void) | null {
  if (isSubmitting) {
    return null;
  }
  return onOpenImportSheet ?? null;
}

/** Whether a message must wait for the models, and what it would start with once it can go. */
function useModelsReadiness(input: {
  isConnected: boolean;
  environment: TaskEnvironmentState;
  composerState: NonNullable<ReturnType<typeof useAgentInputDraft>["composerState"]>;
}) {
  const { isConnected, environment, composerState } = input;
  const { isLoading: lastUsedLoading } = useLastUsedProfile();
  const { isLoading: libraryLoading } = useLibraryStartState();
  // Saved profiles come with the Host's settings; without them no default profile can apply.
  const { config } = useDaemonConfig(environment.serverId);
  const { isModelLoading, providerDefinitions, selectedProvider } = composerState;
  const loading =
    isModelLoading ||
    lastUsedLoading ||
    libraryLoading ||
    config === null ||
    environment.status === "resolving";
  const hasChoice = selectedProvider !== null || providerDefinitions.length === 0;
  return {
    mustWait: isConnected && isModelLoading,
    ready: !isConnected || (!loading && hasChoice),
    selectionKey: [
      environment.status,
      environment.serverId,
      environment.directory,
      selectedProvider,
      composerState.effectiveModelId,
      composerState.selectedProfileId,
    ].join("|"),
  };
}

function DraftFormNotice(props: { isWaitingForModels: boolean; error: string }) {
  const { t } = useTranslation();
  if (props.isWaitingForModels) {
    return (
      <Text style={styles.waitingText} accessibilityLiveRegion="polite">
        {t("providerSelection.readiness.waitingForModels")}
      </Text>
    );
  }
  if (!props.error) return null;
  return (
    <View style={styles.errorContainer}>
      <Text style={styles.errorText}>{props.error}</Text>
    </View>
  );
}

export function WorkspaceDraftAgentTab({
  serverId,
  workspaceId,
  tabId,
  draftId,
  initialSetup,
  isPaneFocused,
  onCreated,
  onOpenWorkspaceFile,
  onOpenImportSheet,
}: WorkspaceDraftAgentTabProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  const isConnected = useHostRuntimeIsConnected(serverId);
  const workspaceFields = useWorkspaceFields(serverId, workspaceId, (w) => ({
    workspaceDirectory: w.workspaceDirectory,
    id: w.id,
  }));
  const workspaceDirectory = workspaceFields?.workspaceDirectory || null;
  const initialDirectory = useMemo(
    () => initialSetup?.cwd ?? workspaceDirectory ?? "",
    [initialSetup, workspaceDirectory],
  );
  const environment = useTaskEnvironment(initialDirectory);
  const executionServerId = environment.state.serverId;
  const client = useHostRuntimeClient(executionServerId);
  const draftSetup = initialSetup ?? null;
  const draftWorkingDirectory = environment.state.directory;
  const draftInitialValues = buildDraftInitialValues({
    initialSetup: draftSetup,
  });
  const draftStoreKey = useMemo(
    () =>
      buildDraftStoreKey({
        serverId,
        agentId: tabId,
        draftId,
      }),
    [draftId, serverId, tabId],
  );
  const draftInput = useAgentInputDraft({
    draftKey: draftStoreKey,
    composer: {
      initialServerId: executionServerId,
      initialValues: draftInitialValues,
      initialFeatureValues: draftSetup?.featureValues,
      isVisible: true,
      lockedWorkingDir: draftWorkingDirectory ?? undefined,
    },
  });
  const composerState = draftInput.composerState;
  if (!composerState) {
    throw new Error("Workspace draft composer state is required");
  }

  const draftProvider = composerState.selectedProvider;
  const draftProviderDefinitions = composerState.providerDefinitions;
  const draftThinkingOptions = composerState.availableThinkingOptions;
  const draftSelectedThinkingId = composerState.selectedThinkingOptionId;
  const draftSetThinkingOption = composerState.setThinkingOptionFromUser;

  const draftFeatures = composerState.agentControls.features;
  const draftOnSetFeature = composerState.agentControls.onSetFeature;

  const clearDraftInput = draftInput.clear;
  const replaceDraftText = draftInput.replaceText;
  const setDraftAttachments = draftInput.setAttachments;
  const retainedLabels = useRef<Record<string, string> | undefined>(undefined);
  const pendingAutoSubmit = useWorkspaceDraftSubmissionStore((state) => {
    const pending = state.pendingByDraftId[draftId] ?? null;
    return pending?.serverId === serverId && pending.workspaceId === workspaceId ? pending : null;
  });
  const pendingCreateAttempt = useCreateFlowStore((state) => {
    const pending = state.pendingByDraftId[draftId] ?? null;
    return pending?.serverId === serverId && pending.lifecycle === "active" ? pending : null;
  });
  const consumePendingAutoSubmit = useWorkspaceDraftSubmissionStore(
    (state) => state.consumePending,
  );
  const autoSubmitConfig = resolveAutoSubmitConfig(pendingAutoSubmit);
  const initialCreateAttempt = useMemo<DraftCreateAttempt | null>(() => {
    if (!pendingCreateAttempt) {
      return null;
    }
    return {
      clientMessageId: pendingCreateAttempt.clientMessageId,
      goal: pendingCreateAttempt.goal,
      text: pendingCreateAttempt.text,
      timestamp: new Date(pendingCreateAttempt.timestamp),
      ...(pendingCreateAttempt.images && pendingCreateAttempt.images.length > 0
        ? { images: pendingCreateAttempt.images }
        : {}),
      ...(pendingCreateAttempt.attachments && pendingCreateAttempt.attachments.length > 0
        ? { attachments: pendingCreateAttempt.attachments }
        : {}),
    };
  }, [pendingCreateAttempt]);
  const allowsEmptyAutoSubmit = pendingAutoSubmit?.allowEmptyText === true;
  const isCompactFormFactor = useIsCompactFormFactor();
  const editingSession = useComposerEditingSession("chat");
  const isComposerFullscreen = useComposerFullscreen(editingSession);
  const { onLayout: onInputAreaLayout, isBelow: isCompactComposerLayout } = useContainerWidthBelow(
    COMPACT_CONTENT_WIDTH,
    { initialIsBelow: isCompactFormFactor },
  );
  const workspaceAttachmentScopeKey = useWorkspaceAttachmentScopeKey({
    serverId,
    cwd: composerState.workingDir,
    workspaceId,
  });
  const draftAttachmentScopeKey = useDraftWorkspaceAttachmentScopeKey(draftId);
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const attachmentScopeKeys = useMemo(
    () => [draftAttachmentScopeKey, workspaceAttachmentScopeKey].filter(Boolean),
    [draftAttachmentScopeKey, workspaceAttachmentScopeKey],
  );
  const clearWorkspaceAttachments = useWorkspaceAttachmentsStore(
    (state) => state.clearWorkspaceAttachments,
  );
  const handleOpenWorkspaceAttachment = useCallback(
    (attachment: WorkspaceComposerAttachment) => {
      if (attachment.kind !== "review") {
        return;
      }
      openWorkspaceChanges({
        isCompact: isCompactFormFactor,
        workspaceKey: buildWorkspaceTabPersistenceKey({ serverId, workspaceId: workspaceId ?? "" }),
        preferences: openInSidePane,
      });
    },
    [isCompactFormFactor, openInSidePane, serverId, workspaceId],
  );

  const reportActionError = useReportActionError();
  const modelsReadiness = useModelsReadiness({
    isConnected,
    environment: environment.state,
    composerState,
  });
  const {
    formErrorMessage,
    isSubmitting,
    submittedStreamItems,
    pendingMessageSubmissions,
    draftAgent,
    handleCreateFromInput,
    continueCreateFromAttempt,
    submitWhenReady,
    isWaiting: isWaitingForModels,
  } = useHeldDraftCreateFlow<Agent, AgentSnapshotPayload>({
    ...modelsReadiness,
    workingDir: composerState.workingDir,
    attachmentCount: draftInput.attachments.length,
    draftId,
    getPendingServerId: () => serverId,
    initialAttempt: initialCreateAttempt,
    allowEmptyText: allowsEmptyAutoSubmit,
    validateBeforeSubmit: ({ text, attachments }) => {
      const allowsEmptyDraftText = shouldAllowEmptyDraftText({
        allowsEmptyAutoSubmit,
        attachments,
      });
      if (environment.state.status !== "ready")
        return "Choose the thread folder in the selected environment before starting.";
      const attachmentError = validateAttachmentsForEnvironment({
        attachments,
        leavesEnvironment: executionServerId !== serverId,
      });
      if (attachmentError) return attachmentError;
      return validateDraftSubmission({
        text,
        allowsEmptyAutoSubmit: allowsEmptyDraftText,
        composerState,
        autoSubmitConfig,
        workspaceDirectory: draftWorkingDirectory,
        isConnected,
      });
    },
    onBeforeSubmit: async () => {
      await composerState.persistFormPreferences();
      if (isWeb) {
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
      Keyboard.dismiss();
    },
    buildDraftAgent: (attempt) =>
      buildDraftAgentSnapshot({
        attempt,
        serverId: executionServerId,
        tabId,
        workspaceDirectory: draftWorkingDirectory,
        autoSubmitConfig,
        composerState,
        selectModelMessage: t("workspaceSetup.errors.selectModel"),
      }),
    createRequest: async ({ attempt, text, images, attachments, cwd }) => {
      if (pendingAutoSubmit?.agentCreation) {
        const result = await pendingAutoSubmit.agentCreation.result;
        return { agentId: result.id, result };
      }
      const destination = await environment.model.prepare();
      let destinationAttachments = attachments;
      if (
        executionServerId !== serverId &&
        client &&
        attachments?.some((attachment) => attachment.type === "uploaded_file")
      ) {
        const sourceClient = getHostRuntimeStore().getClient(serverId);
        if (!sourceClient)
          throw new Error("Reconnect to the original environment to transfer attachments.");
        destinationAttachments = await transferTaskAttachments({
          attachments,
          source: sourceClient,
          destination: client,
        });
      }
      return submitDraftCreateRequest({
        draftId,
        serverId: executionServerId,
        attempt,
        text,
        images,
        attachments: destinationAttachments,
        cwd,
        client,
        resolveClient: () => getHostRuntimeStore()?.getClient(executionServerId) ?? client,
        workspaceDirectory: draftWorkingDirectory,
        workspaceId: destination.workspaceId,
        autoSubmitConfig,
        labels: retainedThreadLabels(autoSubmitConfig?.labels, retainedLabels.current),
        composerState,
        hostDisconnectedMessage: t("workspace.terminal.hostDisconnected"),
        selectModelMessage: t("workspaceSetup.errors.selectModel"),
      });
    },
    onCreateError: reportActionError,
    onCreateSuccess: ({ result }) => {
      retainedLabels.current = undefined;
      clearDraftInput("sent");
      clearWorkspaceAttachments({ scopeKey: draftAttachmentScopeKey });
      useWorkspaceDraftSubmissionStore.getState().clearDraftSetup({ draftId });
      onCreated(result, {
        serverId: executionServerId,
        workspaceId: result.workspaceId ?? workspaceId,
      });
    },
  });
  const turnPresentation = useMemo(
    () => resolveTurnPresentation(TURN_LIVENESS_IDLE, pendingMessageSubmissions.length > 0),
    [pendingMessageSubmissions],
  );
  useAgentControlCommandCenterActions({
    sourceId: `draft:${serverId}:${tabId}`,
    enabled: isPaneFocused && !isSubmitting,
    controls: {
      serverId: executionServerId,
      ownerKey: tabId,
      provider: draftProvider,
      providerDefinitions: draftProviderDefinitions,
      models: {
        providers: composerState.modelSelectorProviders,
        selectedProvider: draftProvider,
        selectedModelId: composerState.effectiveModelId,
        select: composerState.setProviderAndModelFromUser,
      },
      thinking: {
        options: draftThinkingOptions,
        selectedId: draftSelectedThinkingId,
        select: draftSetThinkingOption,
      },
      modes: undefined,
      features: {
        list: draftFeatures,
        set: draftOnSetFeature,
      },
    },
  });
  const isReadyForPendingAutoSubmit = Boolean(
    pendingAutoSubmit &&
    draftInput.isHydrated &&
    draftWorkingDirectory &&
    client &&
    !composerState.isModelLoading,
  );
  const autoSubmitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isReadyForPendingAutoSubmit) {
      return;
    }
    const submitKey = `${serverId}:${workspaceId}:${draftId}`;
    if (autoSubmitKeyRef.current === submitKey) {
      return;
    }
    const submission = consumePendingAutoSubmit({ serverId, workspaceId, draftId });
    if (!submission) {
      return;
    }
    // Consuming removes the pending entry; a retried create still files the thread.
    retainedLabels.current = submission.labels;
    autoSubmitKeyRef.current = submitKey;
    replaceDraftText("");
    setDraftAttachments([]);
    const preparedAttempt =
      initialCreateAttempt?.clientMessageId === submission.clientMessageId
        ? initialCreateAttempt
        : null;
    const createPromise = preparedAttempt
      ? continueCreateFromAttempt({
          attempt: preparedAttempt,
          cwd: submission.cwd,
        })
      : handleCreateFromInput({
          text: submission.text,
          goal: submission.goal,
          attachments: submission.attachments,
          cwd: submission.cwd,
        });
    void createPromise.catch(() => {
      replaceDraftText(submission.text);
      setDraftAttachments(composerWorkspaceAttachment.userAttachmentsOnly(submission.attachments));
      autoSubmitKeyRef.current = null;
    });
  }, [
    continueCreateFromAttempt,
    consumePendingAutoSubmit,
    draftId,
    handleCreateFromInput,
    initialCreateAttempt,
    isReadyForPendingAutoSubmit,
    serverId,
    setDraftAttachments,
    replaceDraftText,
    workspaceId,
  ]);

  const focusInputRef = useRef<(() => void) | null>(null);

  const handleFocusInputCallback = useCallback((focus: () => void) => {
    focusInputRef.current = focus;
  }, []);

  const inputAreaWrapperStyle = useMemo(
    () => [animatedStaticStyles.inputAreaWrapper, { paddingBottom: isNative ? insets.bottom : 0 }],
    [insets.bottom],
  );

  const handleDropdownCloseFocus = useCallback(() => {
    focusInputRef.current?.();
  }, []);
  const importPillPress = resolveImportPillPress(onOpenImportSheet, isSubmitting);
  const selectEnvironment = useCallback(
    (destinationServerId: string) => {
      void environment.model.select(destinationServerId);
    },
    [environment.model],
  );
  const composerAgentControls = useMemo(
    () => ({
      ...composerState.agentControls,
      onDropdownClose: handleDropdownCloseFocus,
      onSelectEnvironment: selectEnvironment,
      disabled: isSubmitting,
    }),
    [composerState.agentControls, handleDropdownCloseFocus, isSubmitting, selectEnvironment],
  );
  const dockContent = (
    <View style={styles.contentContainer}>
      {isSubmitting && draftAgent ? (
        <LaunchMessageEntrance>
          <AgentStreamView
            agentId={tabId}
            serverId={executionServerId}
            context={draftAgent}
            streamItems={submittedStreamItems}
            pendingMessageSubmissions={pendingMessageSubmissions}
            turnPresentation={turnPresentation}
            pendingPermissions={EMPTY_PENDING_PERMISSIONS}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            joinsWorkspaceCards={isPaneFocused}
          />
        </LaunchMessageEntrance>
      ) : (
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.configScrollContent}>
          <View style={styles.configSection}>
            <TaskEnvironmentSelection
              model={environment.model}
              state={environment.state}
              disabled={isSubmitting}
              canChooseFolder={executionServerId !== serverId}
            />
            <DraftFormNotice isWaitingForModels={isWaitingForModels} error={formErrorMessage} />
          </View>
        </ScrollView>
      )}
    </View>
  );

  const InputArea = KeyboardTranslateView;
  const composer = (
    <InputArea
      style={[animatedStaticStyles.inputAreaWrapper, inputAreaWrapperStyle]}
      onLayout={onInputAreaLayout}
    >
      {importPillPress && !isComposerFullscreen ? (
        <View style={styles.importPillRow}>
          <View style={styles.importPillContent}>
            <ComposerImportPill onPress={importPillPress} />
          </View>
        </View>
      ) : null}
      <Composer
        editingSession={editingSession}
        agentId={tabId}
        serverId={serverId}
        workspaceId={workspaceId}
        externalKeyboardShift={true}
        onSubmitGoal={submitWhenReady}
        isPaneFocused={isPaneFocused}
        onSubmitMessage={submitWhenReady}
        isSubmitLoading={isSubmitting}
        isSubmitWaiting={isWaitingForModels}
        blurOnSubmit={true}
        textSource={draftInput.textSource}
        onChangeText={draftInput.editText}
        textReplacement={draftInput.textReplacement}
        attachments={draftInput.attachments}
        attachmentScopeKeys={attachmentScopeKeys}
        onOpenWorkspaceAttachment={handleOpenWorkspaceAttachment}
        onChangeAttachments={draftInput.setAttachments}
        cwd={composerState.workingDir}
        clearDraft={draftInput.clear}
        autoFocus={shouldAutoFocusWorkspaceDraftComposer({ isPaneFocused, isSubmitting })}
        autoFocusKey={String(draftInput.attachmentFocusRequestId)}
        onFocusInput={handleFocusInputCallback}
        commandDraft={composerState.commandDraft}
        agentControls={composerAgentControls}
        isCompactLayout={isCompactComposerLayout}
      />
    </InputArea>
  );
  return (
    <WorkspaceDraftLayout fullscreen={isComposerFullscreen} isSubmitting={isSubmitting}>
      {dockContent}
      {composer}
    </WorkspaceDraftLayout>
  );
}

function WorkspaceDraftLayout({
  children: [content, composer],
  fullscreen,
  isSubmitting,
}: {
  children: [ReactNode, ReactNode];
  fullscreen: boolean;
  isSubmitting: boolean;
}) {
  return (
    <FileDropZone style={styles.container}>
      {
        // Before the first message submits, there is no conversation stream above the draft
        // setup, so let the inline profile picker and composer use the full viewport height.
        <ComposerDock fullscreen={fullscreen} reserveConversationSpace={isSubmitting}>
          {content}
          {composer}
        </ComposerDock>
      }
    </FileDropZone>
  );
}

const animatedStaticStyles = RNStyleSheet.create({
  inputAreaWrapper: {
    width: "100%",
    flexShrink: 1,
    minHeight: 0,
    // Content-sized inline; fills the dock's fullscreen slot.
    flexGrow: 1,
  },
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    width: "100%",
    backgroundColor: theme.colors.surface0,
  },
  contentContainer: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  configScrollContent: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[6],
  },
  configSection: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    gap: theme.spacing[3],
  },
  importPillRow: {
    width: "100%",
    paddingHorizontal: theme.spacing[4],
    paddingTop: {
      xs: COMPOSER_PILL_CLEARANCE.compact,
      md: COMPOSER_PILL_CLEARANCE.wide,
    },
    paddingBottom: {
      xs: COMPOSER_PILL_CLEARANCE.compact,
      md: COMPOSER_PILL_CLEARANCE.wide,
    },
    alignItems: "center",
  },
  importPillContent: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
  },
  errorContainer: {
    marginTop: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.appearance ? "transparent" : theme.colors.destructive,
  },
  errorText: {
    color: theme.colors.destructive,
  },
  waitingText: {
    color: theme.colors.foregroundMuted,
  },
}));
