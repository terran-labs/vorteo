import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { ChooserReveal } from "./chooser-reveal";
import { ExecutionEnvironmentIcon } from "@/execution-installation/environment-icon";
import {
  formatResourceTelemetry,
  RemoteNodeTile,
  useExecutionNodesSnapshot,
  WorkerTileControls,
} from "@/task-environments/attached-nodes-picker";
import {
  setHostAsPrimary,
  setHostExecution,
  setPrimaryNode,
  toggleAttachedNode,
  toggleHostExecution,
  useAttachedNodesSelection,
} from "@/task-environments/attached-nodes-store";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  findThreadChromeFeature,
  THREAD_CHROME_FEATURE_ID,
} from "@/composer/agent-controls/thread-chrome-switch";
import { BrowserAccessCard } from "./browser-access-card";
import { useSessionStore } from "@/stores/session-store";
import { useReportActionError } from "@/hooks/use-action-error";
import { CliUpdateWarning } from "@/provider-selection/cli-update-warning";
import { useVortonTouch } from "@/vorton-touch";
import { ProfileAction } from "./profile-action";
import { ProfileSelectorTile, ProfileLoading } from "./profile-selector-tile";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  profileCatalogState,
  profileLaunchSummary,
  profileModelDiffers,
  sharedChoiceState,
  type LaunchChoices,
} from "./shared-choices";
import { useCallback, useMemo, useReducer, useState, type ReactNode } from "react";
import { Keyboard, Text, View, type LayoutChangeEvent } from "react-native";
import { BottomSheetScrollView, ScrollView } from "@/components/ui/scroll-view";
import { useRouter } from "expo-router";
import { buildProviderSettingsRoute, buildSettingsSectionRoute } from "@/utils/host-routes";
import { ChevronDown, ChevronUp } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { ProfileDetailsView } from "./profile-details-view";
import { type AccountPresets } from "./account-presets";
import type { AgentProfilePickerRow } from "./internal/use-agent-profile-picker";

import { withUnistyles } from "react-native-unistyles";
import { type ProviderIconComponent, useProviderIcon } from "@/components/provider-icons";
import { settingsStyles } from "@/styles/settings";
import { toErrorMessage } from "@/utils/error-messages";
import { selectorNavigation, type SelectorSection } from "./selector-navigation";

const ThemedChevronUp = withUnistyles(ChevronUp, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foregroundMuted,
}));
const ThemedChevronDown = withUnistyles(ChevronDown, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foregroundMuted,
}));

export interface PresetEnvironment {
  serverId: string;
  label: string;
  available: boolean;
  description?: string;
}

interface AccountPresetMenuProps {
  inline?: boolean;
  serverId: string | null;
  /** Present when opened on an active thread so node toggles persist live via update_agent_request. */
  activeAgentId?: string;
  environments: PresetEnvironment[];
  onEnvironment: (serverId: string) => void;
  loading?: boolean;
  error?: string | null;
  accounts: AccountPresets[];
  defaultProviders?: string[];
  onAccountDefaults?: (provider: string) => void;
  definitions: readonly AgentProfile[];
  entries: ProviderSnapshotEntry[] | undefined;
  inspectedId: string | undefined;
  inspectedProvider: string | undefined;
  onAccount: (provider: string) => void;
  activeProfileId: string | undefined;
  activeServerId: string | null;
  compact: boolean;
  disabled: boolean;
  currentProvider?: string;
  /** One short line under the accounts, for a standing pay-per-use choice (a new thread). */
  accountNote?: string;
  currentModel?: string | null;
  currentThinkingOptionId?: string | null;
  onInspect: (id: string) => void;
  onApply: (id: string, choices?: LaunchChoices) => void;
  onManage: () => void;
  /** Present when the conversation runs on its own settings: saves them as a new profile. */
  onSaveOwnSettings?: () => void;
  onRetry: () => void;
  retrying: boolean;
  renderRail: (row: AgentProfilePickerRow, options?: { stacked?: boolean }) => ReactNode;
  renderBadge: (row: AgentProfilePickerRow) => ReactNode;
  renderAccountDetails: (row: AgentProfilePickerRow) => ReactNode;
  /** True while the account's usage or reset credits are refreshing; rings its icon. */
  isAccountLoading?: (row: AgentProfilePickerRow) => boolean;
}

function resolveLivePrimaryNodeId(
  attachedNodeIds: string[],
  includeHost: boolean,
  requestedPrimary: string | undefined,
): string | null {
  if (requestedPrimary && attachedNodeIds.includes(requestedPrimary)) {
    return requestedPrimary;
  }
  if (!includeHost) {
    return attachedNodeIds[0] ?? null;
  }
  return null;
}

interface NodePolicy {
  independent: boolean;
  shareWithWorkers: boolean;
}

interface LiveNodeChoice {
  nodePolicy?: NodePolicy;
  agentId: string;
  includeHost: boolean;
  attachedNodeIds: string[];
  primaryNodeId: string | null;
}

/** What Apply would change about the thread's Nodes, one short phrase each. */
function describeNodeChanges(
  applied: LiveNodeChoice,
  chosen: LiveNodeChoice,
  nodes: readonly { nodeId: string; label: string }[],
): string[] {
  const name = (nodeId: string) => nodes.find((node) => node.nodeId === nodeId)?.label ?? nodeId;
  const changes: string[] = [];
  for (const nodeId of chosen.attachedNodeIds) {
    if (!applied.attachedNodeIds.includes(nodeId)) changes.push(`${name(nodeId)} added`);
  }
  for (const nodeId of applied.attachedNodeIds) {
    if (!chosen.attachedNodeIds.includes(nodeId)) changes.push(`${name(nodeId)} removed`);
  }
  if (applied.includeHost !== chosen.includeHost) {
    changes.push(chosen.includeHost ? "Host on" : "Host off");
  }
  if (applied.primaryNodeId !== chosen.primaryNodeId) {
    changes.push(`Primary: ${chosen.primaryNodeId ? name(chosen.primaryNodeId) : "Host"}`);
  }
  if (Boolean(chosen.nodePolicy?.independent) !== Boolean(applied.nodePolicy?.independent)) {
    changes.push(chosen.nodePolicy?.independent ? "Independent access" : "Use parent limits");
  }
  if (
    Boolean(chosen.nodePolicy?.shareWithWorkers) !== Boolean(applied.nodePolicy?.shareWithWorkers)
  ) {
    changes.push(
      chosen.nodePolicy?.shareWithWorkers ? "Share with workers" : "Stop sharing with new workers",
    );
  }
  return changes;
}

function NodeAccessOptions({
  serverId,
  creatorId,
  parentId,
  choice,
  disabled,
  update,
}: {
  serverId: string;
  creatorId?: string | null;
  parentId?: string | null;
  choice: LiveNodeChoice;
  disabled: boolean;
  update: (next: LiveNodeChoice) => void;
}) {
  const id = creatorId ?? parentId;
  const name = useSessionStore((state) =>
    id ? state.sessions[serverId]?.agents.get(id)?.title : undefined,
  );
  const policy = choice.nodePolicy;
  const detached = !!creatorId && !parentId;
  const change = useCallback(
    (key: keyof NodePolicy) => (value: boolean) => {
      if (policy) update({ ...choice, nodePolicy: { ...policy, [key]: value } });
    },
    [choice, policy, update],
  );
  function toggle(key: keyof NodePolicy, label: string) {
    if (!policy) return null;
    return (
      <View style={styles.nodeOption}>
        <Text style={styles.nodeOptionLabel}>{label}</Text>
        <Switch
          value={policy[key]}
          disabled={disabled}
          accessibilityLabel={label}
          onValueChange={change(key)}
        />
      </View>
    );
  }
  if (!id && !policy) return null;
  return (
    <View style={styles.nodeOptions}>
      {id ? (
        <Text style={styles.nodeNote} numberOfLines={3}>
          {detached ? "Detached from" : "Worker of"} {name || "thread " + id.slice(0, 8)}.{" "}
          {policy?.independent ? "This thread manages its own Nodes." : "Parent Node limits apply."}
        </Text>
      ) : null}
      {detached ? toggle("independent", "Manage Nodes independently") : null}
      {toggle("shareWithWorkers", "Share Nodes with workers")}
      {policy?.shareWithWorkers ? (
        <Text style={styles.nodeNote}>
          Apply grants selected Nodes to current and future direct workers. Turning this off keeps
          existing grants.
        </Text>
      ) : null}
    </View>
  );
}

function resolveNodeSelectionScope(input: {
  inComposer?: boolean;
  serverId: string | null;
  activeServerId: string | null;
  activeAgentId?: string;
  hasAgent: boolean;
  supportsLiveNodeAttach: boolean;
  canMutateLiveNodes: boolean;
}) {
  const isActiveThread = Boolean(input.activeAgentId && input.serverId === input.activeServerId);
  const isLiveThread = isActiveThread && input.hasAgent && input.supportsLiveNodeAttach;
  const readOnlyComposerThread = Boolean(input.inComposer && isActiveThread && !isLiveThread);
  return {
    isLiveThread,
    readOnlyComposerThread,
    draftServerId: readOnlyComposerThread ? null : input.serverId,
    liveToggleDisabled: readOnlyComposerThread || (isLiveThread && !input.canMutateLiveNodes),
  };
}

export function useStage1NodeSelection({
  serverId,
  activeAgentId,
  activeServerId,
  selectEnvironment,
  syncDraftKnownNodes,
  inComposer,
}: {
  serverId: string | null;
  activeAgentId?: string;
  activeServerId: string | null;
  selectEnvironment: (id: string) => void;
  syncDraftKnownNodes?: boolean;
  inComposer?: boolean;
}) {
  const hostClient = useHostRuntimeClient(serverId ?? "");
  const reportError = useReportActionError();
  const {
    nodes: remoteNodes,
    hostTelemetry,
    loading: nodesLoading,
  } = useExecutionNodesSnapshot(serverId, { syncDraftKnownNodes });
  const activeAgent = useSessionStore((state) => {
    if (!serverId || !activeAgentId) return undefined;
    const session = state.sessions[serverId];
    return session?.agentDetails.get(activeAgentId) ?? session?.agents.get(activeAgentId);
  });
  // S6: Only drive live active-thread node mutations when the daemon advertises
  // executionNodesLiveAttach; against older daemons, fall back to the draft store.
  // B2: Disable the live toggle with an explanation when this session is not permitted to
  // mutate live nodes (e.g. passwordless `open` daemon or `local`-credential session).
  const supportsLiveNodeAttach = Boolean(hostClient?.supportsExecutionNodesLiveAttach());
  const supportsSharing = Boolean(hostClient?.supportsWorkerNodeSharing());
  // A thread that never chose follows its Host: one that shares by default says so by name, so
  // the switch shows what the Host really does on both older and newer Hosts.
  const sharesByDefault = useSessionStore(
    (state) =>
      (state.sessions[serverId ?? ""]?.serverInfo?.features as Record<string, unknown> | undefined)
        ?.workerNodeSharingDefault === true,
  );
  const storedNodePolicy = activeAgent?.nodePolicy;
  const canMutateLiveNodes = Boolean(hostClient?.canMutateExecutionNodesLive());
  const liveAttachDisabledReason = hostClient?.executionNodesLiveAttachReason() ?? null;
  const { isLiveThread, readOnlyComposerThread, draftServerId, liveToggleDisabled } =
    resolveNodeSelectionScope({
      inComposer,
      serverId,
      activeServerId,
      activeAgentId,
      hasAgent: Boolean(activeAgent),
      supportsLiveNodeAttach,
      canMutateLiveNodes,
    });
  const draftNodeSelection = useAttachedNodesSelection(draftServerId);
  const mismatchedNodeIds = useMemo(
    () => (isLiveThread || readOnlyComposerThread ? (activeAgent?.mismatchedNodeIds ?? []) : []),
    [isLiveThread, readOnlyComposerThread, activeAgent?.mismatchedNodeIds],
  );
  // On a running thread a click only records the owner's choice. Nothing is sent until Apply,
  // so the panel can be changed freely and one press makes the whole change.
  const [pendingLiveNodes, setPendingLiveNodes] = useState<LiveNodeChoice | null>(null);
  const [nodeUpdateBusy, setNodeUpdateBusy] = useState(false);

  const appliedNodeState = useMemo<LiveNodeChoice | null>(() => {
    if ((!isLiveThread && !readOnlyComposerThread) || !activeAgent) return null;
    const attachedNodeIds = activeAgent.attachedNodeIds ?? [];
    const includeHost = activeAgent.hostExcluded !== true;
    return {
      agentId: activeAgent.id,
      nodePolicy: supportsSharing
        ? (storedNodePolicy ?? { independent: false, shareWithWorkers: sharesByDefault })
        : undefined,
      includeHost,
      attachedNodeIds,
      primaryNodeId: resolveLivePrimaryNodeId(
        attachedNodeIds,
        includeHost,
        activeAgent.primaryNodeId,
      ),
    };
  }, [
    isLiveThread,
    readOnlyComposerThread,
    activeAgent,
    supportsSharing,
    storedNodePolicy,
    sharesByDefault,
  ]);
  const liveNodeState =
    isLiveThread && appliedNodeState && pendingLiveNodes?.agentId === appliedNodeState.agentId
      ? pendingLiveNodes
      : appliedNodeState;
  const nodeChanges = useMemo(
    () =>
      appliedNodeState && liveNodeState
        ? describeNodeChanges(appliedNodeState, liveNodeState, remoteNodes)
        : [],
    [appliedNodeState, liveNodeState, remoteNodes],
  );

  const sendLiveNodeUpdate = useCallback(
    async (next: Omit<LiveNodeChoice, "agentId"> & { repinNodeIds?: string[] }) => {
      if (!hostClient || !activeAgentId || !canMutateLiveNodes) return;
      // A thread that never chose follows its Host, whichever way that Host defaults. Another Node
      // change does not store the default as a choice: an Off stored on a Host that does not share
      // yet would outlast the update that makes it share.
      const followsHostDefault =
        !storedNodePolicy &&
        next.nodePolicy?.shareWithWorkers === sharesByDefault &&
        !next.nodePolicy.independent;
      setNodeUpdateBusy(true);
      try {
        await hostClient.updateAgent(activeAgentId, {
          ...(next.nodePolicy && !followsHostDefault ? { nodePolicy: next.nodePolicy } : {}),
          attachedNodeIds: next.attachedNodeIds,
          primaryNodeId: resolveLivePrimaryNodeId(
            next.attachedNodeIds,
            next.includeHost,
            next.primaryNodeId ?? undefined,
          ),
          hostExcluded: !next.includeHost,
          ...(next.repinNodeIds?.length ? { repinNodeIds: next.repinNodeIds } : {}),
        });
        setPendingLiveNodes(null);
      } finally {
        setNodeUpdateBusy(false);
      }
    },
    [hostClient, activeAgentId, canMutateLiveNodes, sharesByDefault, storedNodePolicy],
  );
  /** Sends the pending Node choice. Rejects if the Host refuses, leaving the choice in place. */
  const applyLiveNodes = useCallback(async () => {
    if (nodeChanges.length === 0 || !liveNodeState) return;
    await sendLiveNodeUpdate(liveNodeState);
  }, [nodeChanges.length, liveNodeState, sendLiveNodeUpdate]);
  const commitLiveNodeUpdate = useCallback(
    (next: Omit<LiveNodeChoice, "agentId">) => {
      if (!activeAgentId || !canMutateLiveNodes) return;
      setPendingLiveNodes({
        agentId: activeAgentId,
        nodePolicy: next.nodePolicy ?? liveNodeState?.nodePolicy,
        includeHost: next.includeHost,
        attachedNodeIds: next.attachedNodeIds,
        primaryNodeId: resolveLivePrimaryNodeId(
          next.attachedNodeIds,
          next.includeHost,
          next.primaryNodeId ?? undefined,
        ),
      });
    },
    [activeAgentId, canMutateLiveNodes, liveNodeState],
  );

  const handleEnvironmentPress = useCallback(
    (id: string) => {
      if (readOnlyComposerThread) return;
      if (id !== serverId) {
        setHostExecution(id, true);
        selectEnvironment(id);
        return;
      }
      if (isLiveThread && liveNodeState) {
        const nextIncludeHost = !liveNodeState.includeHost;
        commitLiveNodeUpdate({
          includeHost: nextIncludeHost,
          attachedNodeIds: liveNodeState.attachedNodeIds,
          primaryNodeId: nextIncludeHost
            ? liveNodeState.primaryNodeId
            : (liveNodeState.primaryNodeId ?? liveNodeState.attachedNodeIds[0] ?? null),
        });
        return;
      }
      toggleHostExecution(id);
    },
    [
      readOnlyComposerThread,
      serverId,
      isLiveThread,
      liveNodeState,
      commitLiveNodeUpdate,
      selectEnvironment,
    ],
  );

  const handleHostMakePrimary = useCallback(
    (id: string) => {
      if (readOnlyComposerThread) return;
      if (id !== serverId) {
        setHostAsPrimary(id);
        selectEnvironment(id);
        return;
      }
      if (isLiveThread && liveNodeState) {
        commitLiveNodeUpdate({
          includeHost: true,
          attachedNodeIds: liveNodeState.attachedNodeIds,
          primaryNodeId: null,
        });
        return;
      }
      setHostAsPrimary(id);
    },
    [
      readOnlyComposerThread,
      serverId,
      isLiveThread,
      liveNodeState,
      commitLiveNodeUpdate,
      selectEnvironment,
    ],
  );

  const handleRemoteNodeToggle = useCallback(
    (nodeId: string) => {
      if (!serverId || readOnlyComposerThread) return;
      if (isLiveThread && liveNodeState) {
        const exists = liveNodeState.attachedNodeIds.includes(nodeId);
        const nextAttached = exists
          ? liveNodeState.attachedNodeIds.filter((id) => id !== nodeId)
          : [...liveNodeState.attachedNodeIds, nodeId];
        const nextPrimary =
          exists && liveNodeState.primaryNodeId === nodeId ? null : liveNodeState.primaryNodeId;
        commitLiveNodeUpdate({
          includeHost: liveNodeState.includeHost,
          attachedNodeIds: nextAttached,
          primaryNodeId: nextPrimary,
        });
        return;
      }
      toggleAttachedNode(serverId, nodeId);
    },
    [serverId, readOnlyComposerThread, isLiveThread, liveNodeState, commitLiveNodeUpdate],
  );

  const handleRemoteNodeMakePrimary = useCallback(
    (nodeId: string) => {
      if (!serverId || readOnlyComposerThread) return;
      if (isLiveThread && liveNodeState) {
        const nextAttached = liveNodeState.attachedNodeIds.includes(nodeId)
          ? liveNodeState.attachedNodeIds
          : [...liveNodeState.attachedNodeIds, nodeId];
        commitLiveNodeUpdate({
          includeHost: liveNodeState.includeHost,
          attachedNodeIds: nextAttached,
          primaryNodeId: nodeId,
        });
        return;
      }
      setPrimaryNode(serverId, nodeId);
    },
    [serverId, readOnlyComposerThread, isLiveThread, liveNodeState, commitLiveNodeUpdate],
  );

  const handleRemoteNodeRepin = useCallback(
    (nodeId: string) => {
      // Accepting a changed certificate is its own deliberate act: it is sent at once, for the
      // Nodes the thread has now, and does not wait for or include other pending choices.
      if (
        !isLiveThread ||
        !appliedNodeState ||
        !canMutateLiveNodes ||
        !hostClient ||
        !activeAgentId
      ) {
        return;
      }
      if (inComposer) {
        setNodeUpdateBusy(true);
        void hostClient
          .updateAgent(activeAgentId, { repinNodeIds: [nodeId] })
          .catch(reportError)
          .finally(() => setNodeUpdateBusy(false));
        return;
      }
      void sendLiveNodeUpdate({
        includeHost: appliedNodeState.includeHost,
        attachedNodeIds: appliedNodeState.attachedNodeIds,
        primaryNodeId: appliedNodeState.primaryNodeId,
        repinNodeIds: [nodeId],
      }).catch(reportError);
    },
    [
      isLiveThread,
      appliedNodeState,
      canMutateLiveNodes,
      hostClient,
      activeAgentId,
      inComposer,
      sendLiveNodeUpdate,
      reportError,
    ],
  );

  const hostTelemetrySummary = useMemo(
    () => (hostTelemetry ? formatResourceTelemetry(hostTelemetry) : null),
    [hostTelemetry],
  );

  const nodeOptions = useMemo(
    () =>
      liveNodeState && serverId ? (
        <NodeAccessOptions
          serverId={serverId}
          creatorId={activeAgent?.createdByAgentId}
          parentId={activeAgent?.parentAgentId}
          choice={liveNodeState}
          disabled={liveToggleDisabled || nodeUpdateBusy}
          update={commitLiveNodeUpdate}
        />
      ) : null,
    [
      liveNodeState,
      serverId,
      activeAgent?.createdByAgentId,
      activeAgent?.parentAgentId,
      liveToggleDisabled,
      nodeUpdateBusy,
      commitLiveNodeUpdate,
    ],
  );
  return {
    nodeOptions,
    remoteNodes,
    nodesLoading,
    hostTelemetrySummary,
    nodeUpdateBusy,
    liveToggleDisabled,
    liveAttachDisabledReason,
    mismatchedNodeIds,
    includeHost: liveNodeState ? liveNodeState.includeHost : draftNodeSelection.includeHost,
    attachedNodeIds: liveNodeState
      ? liveNodeState.attachedNodeIds
      : draftNodeSelection.attachedNodeIds,
    primaryNodeId: liveNodeState ? liveNodeState.primaryNodeId : draftNodeSelection.primaryNodeId,
    handleEnvironmentPress,
    handleHostMakePrimary,
    handleRemoteNodeToggle,
    handleRemoteNodeMakePrimary,
    handleRemoteNodeRepin,
    nodeChanges,
    applyLiveNodes,
  };
}

/**
 * Browser access for the open thread: what it is now, what the owner has chosen, and how to
 * send that choice. Absent when the thread's provider offers no browser integration here.
 */
function useBrowserAccessChoice(
  props: Pick<AccountPresetMenuProps, "serverId" | "activeServerId" | "activeAgentId">,
) {
  // Only the thread's own environment has its browser setting.
  const serverId = props.serverId === props.activeServerId ? props.serverId : null;
  const { activeAgentId } = props;
  const hostClient = useHostRuntimeClient(serverId ?? "");
  const feature = useSessionStore((state) => {
    if (!serverId || !activeAgentId) return null;
    const session = state.sessions[serverId];
    const agent = session?.agentDetails.get(activeAgentId) ?? session?.agents.get(activeAgentId);
    return findThreadChromeFeature(agent?.features);
  });
  const applied = feature?.value === true;
  const [chosen, setChosen] = useState<boolean | null>(null);
  const value = chosen ?? applied;
  const changed = feature !== null && value !== applied;
  const apply = useCallback(async () => {
    if (!changed || !hostClient || !activeAgentId) return;
    await hostClient.setAgentFeature(activeAgentId, THREAD_CHROME_FEATURE_ID, value);
    setChosen(null);
  }, [changed, hostClient, activeAgentId, value]);
  return { available: feature !== null, value, changed, choose: setChosen, apply };
}

/** The Browser access card, where the thread's provider offers a browser and outside the inline picker. */
function PanelBrowserCard(props: {
  browser: ReturnType<typeof useBrowserAccessChoice>;
  inline: boolean | undefined;
  busy: boolean;
  /** The compact layout has no column to sit in, so the card brings its own margin. */
  padded?: boolean;
}) {
  if (!props.browser.available || props.inline) return null;
  const card = (
    <BrowserAccessCard
      enabled={props.browser.value}
      disabled={props.busy}
      onChange={props.browser.choose}
    />
  );
  return props.padded ? <View style={styles.compactBrowser}>{card}</View> : card;
}

/** Only the wide panel has the outer margin; the inline picker and the narrow layout fill their space. */
function rootStyle(inline: boolean | undefined, compact: boolean | undefined) {
  return inline || compact ? styles.root : [styles.root, styles.rootPadded];
}

/** Manage profiles on the left; what Apply will change, and Apply, on the right. */
function PanelFooter(props: {
  summary: string;
  canApply: boolean;
  onManage: () => void;
  onApply: () => void;
}) {
  return (
    <View style={styles.footer} testID="preset-footer">
      <Button
        variant="ghost"
        size="md"
        style={styles.manageProfiles}
        onPress={props.onManage}
        testID="preset-manage-profiles"
      >
        Manage profiles
      </Button>
      <Text style={styles.footerChanges} numberOfLines={1} testID="preset-change-summary">
        {props.summary}
      </Text>
      <Button
        variant="default"
        size="md"
        style={styles.applyButton}
        disabled={!props.canApply}
        onPress={props.onApply}
        // The specs and helpers that press the profile button press this one.
        testID="preset-use-profile"
      >
        Apply
      </Button>
    </View>
  );
}

/**
 * One Apply for the whole panel. Every choice in it (Nodes, browser access, account and profile)
 * is only a choice until then; this gathers what differs from the thread as it is and sends it.
 */
function usePanelApply(input: {
  props: AccountPresetMenuProps;
  account: AccountPresets | undefined;
  inspected: AgentProfilePickerRow | undefined;
  nodeChanges: string[];
  applyLiveNodes: () => Promise<void>;
  browser: ReturnType<typeof useBrowserAccessChoice>;
}) {
  const { props, account, inspected, nodeChanges, applyLiveNodes, browser } = input;
  const entry = props.entries?.find((item) => item.provider === account?.provider);
  const saved = props.definitions.find((profile) => profile.id === inspected?.id);
  const profileAction = account
    ? profileActionState(
        props,
        account.provider,
        inspected,
        saved ? { ...saved, provider: account.provider } : undefined,
        entry,
      )
    : null;
  const profileChanged = Boolean(profileAction?.showAction) && !inspected?.unavailable;
  const profileChange = useMemo(() => {
    if (!profileChanged || !inspected) return null;
    return profileAction?.differs ? "Saved model and reasoning" : `Profile: ${inspected.name}`;
  }, [profileChanged, profileAction?.differs, inspected]);
  const changes = useMemo(
    () => [
      ...nodeChanges,
      ...(browser.changed ? [browser.value ? "Browser on" : "Browser off"] : []),
      ...(profileChange ? [profileChange] : []),
    ],
    [nodeChanges, browser.changed, browser.value, profileChange],
  );
  const reportError = useReportActionError();
  const [applying, setApplying] = useState(false);
  const { onApply } = props;
  const applyBrowser = browser.apply;
  const accountProvider = account?.provider;
  const inspectedProfileId = inspected?.id;
  const applyAll = useCallback(() => {
    setApplying(true);
    void (async () => {
      try {
        // Nodes and browser access first: they belong to this thread and must be in place
        // before a profile switch carries the thread to another account.
        await applyLiveNodes();
        await applyBrowser();
        if (profileChanged && inspectedProfileId && accountProvider) {
          onApply(inspectedProfileId, { provider: accountProvider });
        }
      } catch (error) {
        reportError(error);
      } finally {
        setApplying(false);
      }
    })();
  }, [
    applyLiveNodes,
    applyBrowser,
    profileChanged,
    inspectedProfileId,
    accountProvider,
    onApply,
    reportError,
  ]);
  const count = changes.length;
  const changeSummary =
    count === 0
      ? "No changes"
      : `${count} ${count === 1 ? "change" : "changes"}: ${changes.join(" · ")}`;
  const busy = applying || props.disabled;
  return { canApply: count > 0 && !busy, changeSummary, busy, applyAll };
}

const liveNodeEditingMessage = {
  password_not_configured:
    "Set a daemon password on this Host to change Nodes on a running thread.",
  session_not_eligible:
    "Sign in directly with your daemon password to change Nodes on a running thread.",
};

export function ExecutionNodeRows({
  selection,
  environments,
  serverId,
}: {
  selection: ReturnType<typeof useStage1NodeSelection>;
  environments: readonly PresetEnvironment[];
  serverId: string | null;
}) {
  const {
    includeHost,
    attachedNodeIds,
    primaryNodeId,
    nodeOptions,
    remoteNodes,
    nodesLoading,
    hostTelemetrySummary,
    nodeUpdateBusy,
    liveToggleDisabled,
    liveAttachDisabledReason,
    mismatchedNodeIds,
    handleEnvironmentPress,
    handleHostMakePrimary,
    handleRemoteNodeToggle,
    handleRemoteNodeMakePrimary,
    handleRemoteNodeRepin,
  } = selection;
  return (
    <View style={styles.accountList}>
      {environments.map((item) => {
        const isActiveEnv = item.serverId === serverId;
        const isSelected = isActiveEnv && includeHost;
        const isHostPrimary = isSelected && primaryNodeId === null;
        return (
          <EnvironmentButton
            key={item.serverId}
            environment={item}
            telemetrySummary={isActiveEnv ? hostTelemetrySummary : null}
            selected={isSelected}
            isPrimary={isHostPrimary}
            busy={nodeUpdateBusy}
            toggleDisabled={isActiveEnv && liveToggleDisabled}
            onSelect={handleEnvironmentPress}
            onMakePrimary={handleHostMakePrimary}
          />
        );
      })}
      {remoteNodes.map((node) => {
        const attached = attachedNodeIds.includes(node.nodeId);
        const isPrimary = attached && primaryNodeId === node.nodeId;
        const mismatched = attached && mismatchedNodeIds.includes(node.nodeId);
        return (
          <RemoteNodeTile
            key={node.nodeId}
            node={node}
            selected={attached}
            isPrimary={isPrimary}
            busy={nodeUpdateBusy}
            disabled={liveToggleDisabled}
            mismatched={mismatched}
            onToggle={handleRemoteNodeToggle}
            onMakePrimary={handleRemoteNodeMakePrimary}
            onRepin={mismatched ? handleRemoteNodeRepin : undefined}
          />
        );
      })}
      {nodesLoading && remoteNodes.length === 0 ? (
        <Text style={styles.empty} testID="preset-nodes-loading">
          Loading linked Nodes...
        </Text>
      ) : null}
      {nodeOptions}
      {liveToggleDisabled ? (
        <Text style={styles.empty} testID="preset-nodes-live-toggle-disabled">
          {liveAttachDisabledReason
            ? liveNodeEditingMessage[liveAttachDisabledReason]
            : "Live Node editing is unavailable for this thread."}
        </Text>
      ) : null}
    </View>
  );
}

export function AccountPresetMenu(props: AccountPresetMenuProps) {
  const { accounts, inspectedId, compact, onEnvironment } = props;
  const touch = useVortonTouch();
  const headerSize = compact || touch ? "md" : "sm";
  const [navigation, dispatch] = useReducer(selectorNavigation, {
    section: "profile",
  });
  const account =
    accounts.find((group) => group.provider === props.inspectedProvider) ?? accounts[0];
  const rows = useMemo(() => {
    const entry = props.entries?.find((item) => item.provider === account?.provider);
    return (account?.rows ?? []).filter((row) => {
      const profile = props.definitions.find((item) => item.id === row.id);
      return profile && !sharedChoiceState({ profile, choices: {}, entry }).unavailable;
    });
  }, [account, props.entries, props.definitions]);
  const inspected = rows.find((row) => row.id === inspectedId) ?? rows[0];
  const environment = props.environments.find((item) => item.serverId === props.serverId);
  const { onAccount } = props;
  const inspectAccount = useCallback(
    (id: string) => {
      onAccount(id);
      Keyboard.dismiss();
      dispatch({ type: "account" });
    },
    [onAccount],
  );
  const selectEnvironment = useCallback(
    (id: string) => {
      onEnvironment(id);
      dispatch({ type: "environment" });
    },
    [onEnvironment],
  );
  const showSection = useCallback(
    (section: SelectorSection) => dispatch({ type: "section", section }),
    [],
  );
  const list = useMemo(
    () => (
      <AccountList
        singleLine={props.inline}
        accounts={accounts}
        account={account}
        serverId={props.serverId}
        loading={props.loading}
        error={props.error}
        onInspect={inspectAccount}
        renderBadge={props.renderBadge}
        renderAccountDetails={props.renderAccountDetails}
        isAccountLoading={props.isAccountLoading}
        note={props.accountNote}
      />
    ),
    [accounts, account, props, inspectAccount],
  );
  const profileLabel = inspected?.id === inspectedId ? inspected?.name : undefined;
  const profileHeading = useMemo(
    () =>
      compact ? (
        <SectionButton
          section="profile"
          label="Profile"
          value={profileLabel}
          expanded
          onSection={showSection}
        />
      ) : (
        <ColumnHeading section="profile" label="Profile" />
      ),
    [compact, showSection, profileLabel],
  );
  const details = useMemo(
    () =>
      account ? (
        <AccountChoices
          {...props}
          account={account}
          inspected={inspected}
          rows={rows}
          heading={profileHeading}
          globalApply={!props.inline}
        />
      ) : (
        <View style={[settingsStyles.card, styles.detailCard, props.inline && styles.inlineColumn]}>
          {profileHeading}
          {props.loading ? (
            <ProfileLoading label="Loading profiles" />
          ) : (
            <Text style={styles.empty}>Select an account</Text>
          )}
        </View>
      ),
    [account, inspected, rows, props, profileHeading],
  );
  const nodeSelection = useStage1NodeSelection({
    serverId: props.serverId,
    activeAgentId: props.activeAgentId,
    activeServerId: props.activeServerId,
    selectEnvironment,
  });
  const {
    includeHost: effectiveIncludeHost,
    attachedNodeIds: effectiveAttachedNodeIds,
    primaryNodeId: effectivePrimaryNodeId,
    remoteNodes,
    nodeChanges,
    applyLiveNodes,
  } = nodeSelection;
  const browser = useBrowserAccessChoice(props);

  const { canApply, changeSummary, busy, applyAll } = usePanelApply({
    props,
    account,
    inspected,
    nodeChanges,
    applyLiveNodes,
    browser,
  });
  const environments = useMemo(
    () => (
      <ExecutionNodeRows
        selection={nodeSelection}
        environments={props.environments}
        serverId={props.serverId}
      />
    ),
    [nodeSelection, props.environments, props.serverId],
  );
  const environmentSummaryLabel = useMemo(() => {
    const baseLabel = environment?.label ?? "Nodes";
    const remoteCount = effectiveAttachedNodeIds.length;
    if (effectiveIncludeHost) {
      return remoteCount > 0 ? `${baseLabel} + ${remoteCount}` : baseLabel;
    }
    if (remoteCount === 0) return "None";
    const primaryRemote = remoteNodes.find((node) => node.nodeId === effectivePrimaryNodeId);
    if (remoteCount === 1 && primaryRemote) return primaryRemote.label;
    return remoteCount === 1 ? "1 node" : `${remoteCount} nodes`;
  }, [
    environment?.label,
    effectiveIncludeHost,
    effectiveAttachedNodeIds.length,
    effectivePrimaryNodeId,
    remoteNodes,
  ]);
  const environmentIcon = useMemo(
    () => <ExecutionEnvironmentIcon serverId={props.serverId} />,
    [props.serverId],
  );
  return (
    <View style={rootStyle(props.inline, compact)} testID="account-preset-menu">
      {!props.inline ? (
        <View style={styles.header}>
          <Text style={styles.menuTitle}>Choose profile</Text>
        </View>
      ) : null}
      {props.onSaveOwnSettings && !props.inline ? (
        <View style={styles.ownSettings} testID="preset-own-settings">
          <Text style={styles.ownSettingsText}>
            This conversation runs on its own settings, not a saved profile.
          </Text>
          <Button
            variant="ghost"
            size={headerSize}
            onPress={props.onSaveOwnSettings}
            testID="preset-save-own-settings"
          >
            Save these settings as a profile
          </Button>
        </View>
      ) : null}
      {compact ? (
        <>
          <CompactSelector
            inline={props.inline}
            navigation={navigation.section}
            onSection={showSection}
            environmentLabel={environmentSummaryLabel}
            accountLabel={account?.label ?? ""}
            profileLabel={profileLabel}
            environmentIcon={environmentIcon}
            environments={environments}
            accounts={list}
            details={details}
          />
          <PanelBrowserCard browser={browser} inline={props.inline} busy={busy} padded />
        </>
      ) : (
        <View style={[styles.split, props.inline && styles.inlineSplit]}>
          <View
            style={[
              settingsStyles.card,
              styles.environmentCard,
              props.inline && styles.inlineColumn,
            ]}
            testID="preset-environment-card"
          >
            <ColumnHeading section="environment" label="Nodes" />
            <ScrollView>{environments}</ScrollView>
          </View>
          <View
            style={[settingsStyles.card, styles.accountCard, props.inline && styles.inlineColumn]}
            testID="preset-account-card"
          >
            <ColumnHeading section="account" label="Account" />
            <ScrollView keyboardShouldPersistTaps="handled">{list}</ScrollView>
          </View>
          <View style={styles.profileCard} testID="preset-profile-column">
            {details}
            <PanelBrowserCard browser={browser} inline={props.inline} busy={busy} />
          </View>
        </View>
      )}
      {!props.inline ? (
        <PanelFooter
          summary={changeSummary}
          canApply={canApply}
          onManage={props.onManage}
          onApply={applyAll}
        />
      ) : null}
    </View>
  );
}

function AccountList({
  singleLine,
  accounts,
  account,
  serverId,
  loading,
  error,
  onInspect,
  renderBadge,
  renderAccountDetails,
  isAccountLoading,
  note,
}: {
  note?: string;
  singleLine?: boolean;
  accounts: AccountPresets[];
  account: AccountPresets | undefined;
  serverId: string | null;
  loading?: boolean;
  error?: string | null;
  onInspect: (id: string) => void;
  renderBadge: AccountPresetMenuProps["renderBadge"];
  renderAccountDetails: AccountPresetMenuProps["renderAccountDetails"];
  isAccountLoading: AccountPresetMenuProps["isAccountLoading"];
}) {
  const empty = !loading && !error && !accounts.length;
  return (
    <View style={styles.accountList}>
      {accounts.map((group, index) => (
        <ChooserReveal
          key={`${serverId}:${group.provider}`}
          index={index}
          testID={`preset-reveal-account-${group.provider}`}
        >
          <AccountButton
            singleLine={singleLine}
            serverId={serverId}
            group={group}
            active={group === account}
            onInspect={onInspect}
            renderBadge={renderBadge}
            renderAccountDetails={renderAccountDetails}
            loading={group.rows[0] ? (isAccountLoading?.(group.rows[0]) ?? false) : false}
          />
        </ChooserReveal>
      ))}
      {note ? (
        <Text style={styles.summary} testID="preset-account-note">
          {note}
        </Text>
      ) : null}
      {loading ? <ProfileLoading label="Loading accounts" /> : null}
      {error ? (
        <Text style={styles.empty} accessibilityRole="alert">
          {toErrorMessage(error)}
        </Text>
      ) : null}
      {empty ? <ManageAccountsButton /> : null}
    </View>
  );
}

// With no account to choose, the useful next step is connecting one.
function ManageAccountsButton() {
  const router = useRouter();
  const open = useCallback(() => router.push(buildSettingsSectionRoute("accounts")), [router]);
  return (
    <View style={styles.manageAccounts}>
      <Button variant="outline" onPress={open} testID="preset-manage-accounts">
        Manage accounts
      </Button>
    </View>
  );
}

function CompactSelector({
  inline,
  navigation,
  onSection,
  environmentLabel,
  accountLabel,
  profileLabel,
  environmentIcon,
  environments,
  accounts,
  details,
}: {
  inline?: boolean;
  navigation: SelectorSection;
  onSection: (section: SelectorSection) => void;
  environmentLabel: string;
  accountLabel: string;
  profileLabel?: string;
  environmentIcon: ReactNode;
  environments: ReactNode;
  accounts: ReactNode;
  details: ReactNode;
}) {
  const ListScrollView = inline ? ScrollView : BottomSheetScrollView;
  return (
    <View style={[styles.compactBody, inline && styles.inlineCompactBody]}>
      <View
        style={[
          settingsStyles.card,
          inline && styles.inlineColumn,
          navigation === "environment" && styles.compactExpandedCard,
        ]}
      >
        <SectionButton
          section="environment"
          label="Environment"
          value={environmentLabel}
          icon={environmentIcon}
          expanded={navigation === "environment"}
          onSection={onSection}
        />
        {navigation === "environment" ? (
          <ListScrollView style={styles.compactList}>{environments}</ListScrollView>
        ) : null}
      </View>

      <View
        style={[
          settingsStyles.card,
          inline && styles.inlineColumn,
          navigation === "account" && styles.compactExpandedCard,
        ]}
      >
        <SectionButton
          section="account"
          label="Account"
          value={accountLabel}
          expanded={navigation === "account"}
          onSection={onSection}
        />
        {navigation === "account" ? (
          <ListScrollView style={styles.compactList} keyboardShouldPersistTaps="handled">
            {accounts}
          </ListScrollView>
        ) : null}
      </View>
      <View style={navigation === "profile" && styles.compactProfile}>
        {navigation === "profile" ? (
          details
        ) : (
          <View style={[settingsStyles.card, inline && styles.inlineColumn]}>
            <SectionButton
              section="profile"
              label="Profile"
              value={profileLabel}
              expanded={false}
              onSection={onSection}
            />
          </View>
        )}
      </View>
    </View>
  );
}
// The order of the three choices, spoken with each heading. It is not drawn.
const sectionNumbers: Record<SelectorSection, number> = { environment: 1, account: 2, profile: 3 };

function ColumnHeading({ section, label }: { section: SelectorSection; label: string }) {
  return (
    <View
      style={styles.cardHeading}
      accessible
      accessibilityRole="header"
      accessibilityLabel={`${sectionNumbers[section]}. ${label}`}
    >
      <Text style={styles.cardHeadingText}>{label}</Text>
    </View>
  );
}

function SectionButton({
  section,
  label,
  value,
  icon,
  expanded,
  onSection,
}: {
  section: SelectorSection;
  label: string;
  value?: string;
  icon?: ReactNode;
  expanded: boolean;
  onSection: (section: SelectorSection) => void;
}) {
  const press = useCallback(() => onSection(section), [section, onSection]);
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const content = useMemo(
    () => (
      <View style={styles.sectionRow}>
        <View style={styles.sectionLabelHalf}>
          <View style={styles.sectionIcons}>{icon}</View>
          <Text style={styles.sectionLabel} numberOfLines={1}>
            {label}
            {value ? ":" : ""}
          </Text>
        </View>
        <View style={styles.sectionValueHalf}>
          <Text style={styles.sectionValue} numberOfLines={1}>
            {value ?? ""}
          </Text>
          {expanded ? <ThemedChevronUp /> : <ThemedChevronDown />}
        </View>
      </View>
    ),
    [icon, label, value, expanded],
  );
  return (
    <Button
      variant="ghost"
      size="md"
      onPress={press}
      style={styles.sectionButton}
      accessibilityLabel={`${sectionNumbers[section]}. ${label}${value ? `: ${value}` : ""}`}
      accessibilityState={accessibilityState}
      aria-expanded={expanded}
      trailing={content}
      testID={`preset-section-${section}`}
    />
  );
}

function EnvironmentButton({
  environment,
  telemetrySummary,
  selected,
  isPrimary,
  busy,
  toggleDisabled,
  onSelect,
  onMakePrimary,
}: {
  environment: PresetEnvironment;
  telemetrySummary: string | null;
  selected: boolean;
  isPrimary: boolean;
  busy?: boolean;
  toggleDisabled?: boolean;
  onSelect: (id: string) => void;
  onMakePrimary: (id: string) => void;
}) {
  const environmentIcon = useMemo(
    () => <ExecutionEnvironmentIcon serverId={environment.serverId} />,
    [environment.serverId],
  );
  const select = useCallback(
    () => onSelect(environment.serverId),
    [onSelect, environment.serverId],
  );
  const makePrimary = useCallback(
    () => onMakePrimary(environment.serverId),
    [onMakePrimary, environment.serverId],
  );
  const trailing = useMemo(
    () => (
      <WorkerTileControls
        selected={selected}
        isPrimary={isPrimary}
        onMakePrimary={makePrimary}
        primaryDisabled={busy || toggleDisabled}
        primaryTestID={`preset-environment-primary-${environment.serverId}`}
        checkTestID={selected ? `preset-environment-check-${environment.serverId}` : undefined}
      />
    ),
    [selected, isPrimary, makePrimary, busy, toggleDisabled, environment.serverId],
  );
  const hostAccessLabel = environment.description ?? "Full host access";
  let subtitle = hostAccessLabel;
  if (!environment.available) {
    subtitle = "Disconnected";
  } else if (!selected) {
    subtitle = "Prefer remote nodes (Host tools stay available)";
  } else if (telemetrySummary) {
    subtitle = `${hostAccessLabel} · ${telemetrySummary}`;
  }
  return (
    <ProfileSelectorTile
      label={environment.label}
      leading={environmentIcon}
      trailing={trailing}
      selected={selected}
      disabled={!environment.available || toggleDisabled}
      subtitle={subtitle}
      onPress={select}
      testID={`preset-environment-${environment.serverId}`}
    />
  );
}

function ProviderGlyph({
  Icon,
  size,
  color,
}: {
  Icon: ProviderIconComponent;
  size: number;
  color: string;
}) {
  return <Icon size={size} color={color} />;
}
const ThemedProviderGlyph = withUnistyles(ProviderGlyph, (theme) => ({
  color: theme.colors.foregroundMuted,
  size: theme.iconSize.sm,
}));

const AccountIconRing = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ACCOUNT_RING_SIZE = 24;

/** The provider glyph, ringed by a spinner while its usage refreshes. The ring never shifts layout. */
function AccountIcon({
  Icon,
  loading,
  providerId,
}: {
  Icon: ProviderIconComponent;
  loading: boolean;
  providerId: string;
}) {
  return (
    <View style={styles.accountIcon}>
      <ThemedProviderGlyph Icon={Icon} />
      {loading ? (
        <View
          style={styles.accountIconRing}
          pointerEvents="none"
          testID={`preset-usage-loading-${providerId}`}
        >
          <AccountIconRing size={ACCOUNT_RING_SIZE} />
        </View>
      ) : null}
    </View>
  );
}

function AccountButton({
  singleLine,
  serverId,
  group,
  active,
  onInspect,
  renderBadge,
  renderAccountDetails,
  loading,
}: {
  singleLine?: boolean;
  serverId: string | null;
  group: AccountPresets;
  active: boolean;
  onInspect: (id: string) => void;
  renderBadge: AccountPresetMenuProps["renderBadge"];
  renderAccountDetails: AccountPresetMenuProps["renderAccountDetails"];
  loading: boolean;
}) {
  const select = useCallback(() => onInspect(group.provider), [group.provider, onInspect]);
  const ProviderIcon = useProviderIcon(group.provider, serverId);
  const icon = useMemo(
    () => <AccountIcon Icon={ProviderIcon} loading={loading} providerId={group.provider} />,
    [ProviderIcon, loading, group.provider],
  );

  return (
    <ProfileSelectorTile
      singleLine={singleLine}
      leading={icon}
      badge={group.rows[0] ? renderBadge(group.rows[0]) : undefined}
      subtitle={group.rows[0] ? renderAccountDetails(group.rows[0]) : "Account defaults"}
      label={group.label}
      selected={active}
      onPress={select}
      testID={`preset-account-${group.provider}`}
    />
  );
}

interface AccountChoicesProps extends AccountPresetMenuProps {
  account: AccountPresets;
  inspected: AgentProfilePickerRow | undefined;
  rows: AgentProfilePickerRow[];
  heading: ReactNode;
  /** The panel has its own Apply, so the Profile column shows no button of its own. */
  globalApply?: boolean;
}

function AccountChoices(props: AccountChoicesProps) {
  const useDefaults = useCallback(() => props.onAccountDefaults?.(props.account.provider), [props]);
  if (
    !props.loading &&
    !props.error &&
    props.onAccountDefaults &&
    props.defaultProviders?.includes(props.account.provider)
  ) {
    return (
      <View
        style={[settingsStyles.card, styles.detailCard, props.inline && styles.inlineColumn]}
        testID="preset-profile-card"
      >
        {props.heading}
        <Text style={styles.summary}>
          No saved profiles yet. Start with the account default model and settings.
        </Text>
        <Button
          variant="outline"
          disabled={props.disabled}
          onPress={useDefaults}
          testID="preset-account-defaults"
        >
          Use account defaults
        </Button>
      </View>
    );
  }
  const entry = props.entries?.find((candidate) => candidate.provider === props.account.provider);
  const catalogState = profileCatalogState(entry);
  const loading = !props.error && catalogState === "loading";
  let catalogError = props.error;
  if (catalogState === "error") {
    catalogError = props.error ?? entry?.error ?? "Could not load profiles for this account.";
  }
  if (!loading && !catalogError) return <ReadyAccountChoices {...props} />;
  return (
    <View
      style={[settingsStyles.card, styles.detailCard, props.inline && styles.inlineColumn]}
      testID="preset-profile-card"
    >
      {props.heading}
      {loading ? (
        <ProfileLoading label="Loading profiles" />
      ) : (
        <View style={styles.choices()}>
          <Text style={styles.summary} testID="preset-catalog-error">
            {toErrorMessage(catalogError)}
          </Text>
          <CatalogRecoveryActions
            serverId={props.serverId}
            provider={props.account.provider}
            retrying={props.retrying}
            onRetry={props.onRetry}
          />
        </View>
      )}
    </View>
  );
}

function CatalogRecoveryActions({
  serverId,
  provider,
  retrying,
  onRetry,
}: {
  serverId: string | null;
  provider: string;
  retrying: boolean;
  onRetry(): void;
}) {
  const router = useRouter();
  const { config } = useDaemonConfig(serverId);
  const openSettings = useCallback(() => {
    const type = resolveProviderType(provider, config?.providers ?? {});
    Keyboard.dismiss();
    router.push(buildProviderSettingsRoute(type));
  }, [provider, config?.providers, router]);
  return (
    <View style={styles.recoveryActions}>
      <Button
        variant="outline"
        size="md"
        onPress={onRetry}
        disabled={retrying}
        testID="preset-retry-profiles"
      >
        {retrying ? "Retrying…" : "Retry"}
      </Button>
      <Button
        variant="ghost"
        size="md"
        accessibilityRole="link"
        onPress={openSettings}
        testID="preset-provider-settings"
      >
        Provider settings
      </Button>
    </View>
  );
}

function presetEnvironmentLabel(environments: PresetEnvironment[], serverId: string | null) {
  return environments.find((item) => item.serverId === serverId)?.label;
}

function profileActionState(
  props: Omit<AccountChoicesProps, "account" | "inspected" | "rows" | "heading">,
  provider: string,
  inspected: AgentProfilePickerRow | undefined,
  definition: AgentProfile | undefined,
  entry: ProviderSnapshotEntry | undefined,
) {
  const isActive =
    props.serverId === props.activeServerId &&
    provider === props.currentProvider &&
    inspected?.id === props.activeProfileId;
  const hasSelection = Boolean(inspected && inspected.id === props.inspectedId);
  const current = {
    model: props.currentModel ?? undefined,
    thinkingOptionId: props.currentThinkingOptionId ?? undefined,
  };
  const differs = isActive && definition && profileModelDiffers(entry, definition, current);
  const showAction = !props.inline && hasSelection && (!isActive || Boolean(differs));
  const actionLabel = props.activeProfileId ? "Switch to Profile" : "Activate Profile";
  return { hasSelection, differs, showAction, actionLabel, current };
}

function ReadyAccountChoices({ account, inspected, rows, heading, ...props }: AccountChoicesProps) {
  const [listWidth, setListWidth] = useState(0);
  const measureList = useCallback((event: LayoutChangeEvent) => {
    setListWidth(event.nativeEvent.layout.width);
  }, []);
  // In the panel on a wide screen each profile is a row of its own; the two-up grid is kept for
  // the compact sheet, where rows would be needlessly tall.
  const grid = useMemo(
    () => !props.inline && props.compact && listWidth >= 340,
    [props.inline, props.compact, listWidth],
  );
  // The wide panel gives rows extra breathing room and puts usage in the heading.
  const widePanel = Boolean(props.globalApply) && !props.compact;
  const DetailScrollView = props.compact && !props.inline ? BottomSheetScrollView : ScrollView;
  const inspectedId = inspected?.id;
  const entry = props.entries?.find((candidate) => candidate.provider === account.provider);
  const saved = props.definitions.find((profile) => profile.id === inspectedId);
  const definition = useMemo(
    () => (saved ? { ...saved, provider: account.provider } : undefined),
    [saved, account.provider],
  );
  const { onApply } = props;
  const apply = useCallback(() => {
    if (inspected) onApply(inspected.id, { provider: account.provider });
  }, [onApply, inspected, account.provider]);
  const { hasSelection, differs, showAction, actionLabel, current } = profileActionState(
    props,
    account.provider,
    inspected,
    definition,
    entry,
  );
  return (
    <View style={styles.detail} testID={`preset-choices-${account.provider}`}>
      <View
        style={[
          settingsStyles.card,
          styles.detailCard,
          props.inline && styles.inlineColumn,
          // An outdated CLI makes the whole profile card the warning, not a card inside it.
          entry?.cliUpdate && styles.warningCard,
        ]}
        testID="preset-profile-card"
      >
        {widePanel ? (
          <View style={styles.profileHeadingRow}>
            {heading}
            <View style={styles.profileHeadingRail} testID="preset-heading-usage">
              {inspected ? props.renderRail(inspected, { stacked: true }) : null}
            </View>
          </View>
        ) : (
          heading
        )}
        <DetailScrollView
          testID="preset-profile-scroll"
          style={styles.detailScroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.choices(widePanel)}>
            <CliUpdateWarning
              update={entry?.cliUpdate}
              environment={presetEnvironmentLabel(props.environments, props.serverId)}
              embedded
            />
            {differs ? (
              <Text style={styles.summary} testID="preset-current-model">
                {`This conversation uses ${profileLaunchSummary({ entry, profile: current })}. The saved profile uses ${profileLaunchSummary({ entry, profile: definition })}.`}
              </Text>
            ) : null}
            {inspected && !widePanel ? props.renderRail(inspected) : null}
            <View onLayout={measureList} style={[styles.profileList, grid && styles.profileGrid]}>
              {rows.map((row, index) => (
                <ChooserReveal
                  key={`${props.serverId}:${account.provider}:${row.id}`}
                  index={index}
                  sweep
                  style={grid ? styles.gridChoice : undefined}
                  testID={`preset-reveal-profile-${row.id}`}
                >
                  <ProfileChoice
                    singleLine={props.inline}
                    row={row}
                    selected={hasSelection && row.id === inspectedId}
                    definition={props.definitions.find((profile) => profile.id === row.id)}
                    entry={entry}
                    onInspect={props.onInspect}
                  />
                </ChooserReveal>
              ))}
            </View>
            <ProfileSummary
              {...props}
              inspected={inspected}
              definition={definition}
              empty={rows.length === 0}
              accountProvider={account.provider}
            />
          </View>
        </DetailScrollView>
      </View>
      <ProfileAction
        // The panel's own Apply covers the profile; only the inline picker keeps this button.
        visible={showAction && !props.globalApply}
        disabled={props.disabled || inspected?.unavailable}
        onPress={apply}
        label={differs ? "Apply saved model and reasoning" : actionLabel}
      />
    </View>
  );
}

function ProfileSummary(
  props: AccountPresetMenuProps & {
    inspected: AgentProfilePickerRow | undefined;
    definition: AgentProfile | undefined;
    empty: boolean;
    accountProvider: string;
  },
) {
  const { onAccountDefaults, accountProvider } = props;
  const useDefaults = useCallback(
    () => onAccountDefaults?.(accountProvider),
    [onAccountDefaults, accountProvider],
  );
  return (
    <ChooserReveal
      key={`${props.serverId}:${props.inspected?.id}`}
      sweep
      style={styles.profileDetails}
    >
      {props.empty && onAccountDefaults ? (
        // A new thread: pressing the account already started it on the account's defaults.
        <View style={styles.choices()}>
          <Text style={styles.summary} testID="preset-no-compatible-profiles">
            No saved profiles match this account’s available models and reasoning levels, so the
            thread starts with the account default model and settings. Manage profiles to review
            their requirements.
          </Text>
          <Button
            variant="outline"
            disabled={props.disabled}
            onPress={useDefaults}
            testID="preset-account-defaults"
          >
            Use account defaults
          </Button>
        </View>
      ) : null}
      {props.empty && !onAccountDefaults ? (
        <Text style={styles.summary} testID="preset-no-compatible-profiles">
          No saved profiles match this account’s available models and reasoning levels. Manage
          profiles to review their requirements.
        </Text>
      ) : null}
      {!props.inline && props.definition ? (
        <ProfileDetailsView serverId={props.serverId} profile={props.definition} compact />
      ) : null}
      {!props.inline ? (
        <WorkflowInstructions definition={props.definition} definitions={props.definitions} />
      ) : null}
    </ChooserReveal>
  );
}

function WorkflowInstructions({
  definition,
  definitions,
}: {
  definition: AgentProfile | undefined;
  definitions: readonly AgentProfile[];
}) {
  const workerIds =
    definition?.workerProfileIds ??
    (definition?.workerProfileId ? [definition.workerProfileId] : []);
  return (
    <>
      {definition?.instructions ? (
        <>
          <Text style={styles.label}>Instructions</Text>
          <Text style={[styles.summary, styles.sectionContent]}>{definition.instructions}</Text>
        </>
      ) : null}
      {definition && workerIds.length ? (
        <>
          <Text style={styles.label}>Workers</Text>
          <Text style={[styles.summary, styles.sectionContent]}>
            {workerIds
              .map((id) => definitions.find((profile) => profile.id === id)?.name ?? id)
              .join(", ")}{" "}
            ·{" "}
            {definition.uncappedWorkers === true
              ? "Uncapped"
              : `Up to ${definition.maxWorkers ?? 2}`}
          </Text>
        </>
      ) : null}
    </>
  );
}

function ProfileChoice({
  singleLine,
  row,
  selected,
  definition,
  entry,
  onInspect,
}: {
  singleLine?: boolean;
  row: AgentProfilePickerRow;
  selected: boolean;
  definition: AgentProfile | undefined;
  entry: ProviderSnapshotEntry | undefined;
  onInspect: (id: string) => void;
}) {
  const select = useCallback(() => onInspect(row.id), [onInspect, row.id]);
  const summary = profileLaunchSummary({ entry, profile: definition });
  return (
    <ProfileSelectorTile
      singleLine={singleLine}
      label={row.name}
      subtitle={summary}
      selected={selected}
      onPress={select}
      testID={`preset-row-${row.id}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  accountIcon: {
    width: theme.iconSize.sm,
    height: theme.iconSize.sm,
    alignItems: "center",
    justifyContent: "center",
    overflow: "visible",
  },
  accountIconRing: {
    position: "absolute",
    top: (theme.iconSize.sm - ACCOUNT_RING_SIZE) / 2,
    left: (theme.iconSize.sm - ACCOUNT_RING_SIZE) / 2,
  },
  root: { flex: 1, minHeight: 0 },
  // The wide panel keeps a margin around everything, so the title, the columns and the footer
  // share one left edge that sits clear of the panel's border.
  rootPadded: { paddingHorizontal: theme.spacing[1] },
  // The same room above the title as between it and the columns.
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[4],
  },
  // Both buttons sit on the footer's bottom edge.
  footer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[4],
  },
  manageProfiles: {
    paddingHorizontal: 0,
    borderWidth: 0,
    borderRadius: theme.borderRadius.sm,
    alignItems: "flex-end",
  },
  applyButton: { minWidth: 112 },
  // The Profile heading with the inspected account's usage beside it, top right, clear of the
  // card's corner.
  profileHeadingRow: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing[3] },
  profileHeadingRail: {
    marginLeft: "auto",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "60%",
    paddingTop: theme.spacing[3],
    paddingRight: theme.spacing[4],
  },
  footerChanges: {
    alignSelf: "center",
    flex: 1,
    minWidth: 0,
    textAlign: "right",
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  compactBrowser: { paddingHorizontal: theme.spacing[2], paddingBottom: theme.spacing[2] },
  menuTitle: {
    flex: 1,
    fontSize: theme.fontSize.lg,
    lineHeight: Math.ceil(theme.fontSize.lg * 1.3),
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },

  ownSettings: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingLeft: theme.spacing[6],
  },
  ownSettingsText: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  split: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    padding: theme.spacing[2],
    paddingTop: 0,
    gap: theme.spacing[2],
  },
  inlineSplit: { padding: 0, gap: theme.spacing[2] },
  // Narrow: a Node's name, its Primary button and its check, with little to spare.
  environmentCard: { flex: 0.78, minWidth: 264 },
  accountCard: { flex: 1.3, minWidth: 320 },
  inlineColumn: { minWidth: 0, borderRadius: theme.borderRadius["2xl"], overflow: "hidden" },
  // The same width as the Account column.
  profileCard: { flex: 1.3, minWidth: 320, gap: theme.spacing[2] },
  sectionIcons: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    marginRight: theme.spacing[2],
  },
  cardHeading: {
    padding: theme.spacing[3],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  cardHeadingText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  nodeOptions: { padding: theme.spacing[3], gap: theme.spacing[2] },
  nodeOption: { flexDirection: "row", gap: theme.spacing[2], alignItems: "center" },
  nodeOptionLabel: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  nodeNote: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  accountList: { padding: theme.spacing[2], gap: theme.spacing[1] },
  profileList: { gap: theme.spacing[2] },
  profileDetails: { gap: theme.spacing[3] },
  profileGrid: { flexDirection: "row", flexWrap: "wrap" },
  gridChoice: { width: "48%", flexGrow: 1 },
  sectionContent: {
    paddingHorizontal: theme.spacing[3],
    lineHeight: Math.ceil(theme.fontSize.base * 1.5),
  },
  inlineCompactBody: { padding: 0, gap: theme.spacing[2] },
  compactBody: { flex: 1, minHeight: 0, padding: theme.spacing[3], gap: theme.spacing[2] },
  compactExpandedCard: { flexShrink: 1, minHeight: 0 },
  compactList: { maxHeight: 220, flexShrink: 1, minHeight: 0 },
  compactProfile: { flex: 1, minHeight: 0 },
  sectionButton: { paddingHorizontal: theme.spacing[2], borderRadius: theme.borderRadius.lg },
  sectionRow: { flex: 1, flexDirection: "row", alignItems: "center" },
  sectionLabelHalf: {
    width: "50%",
    flexDirection: "row",
    alignItems: "center",
    paddingRight: theme.spacing[2],
  },
  sectionLabel: {
    flex: 1,
    textAlign: "right",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  sectionValueHalf: {
    width: "50%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[2],
  },
  sectionValue: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { flex: 1, minHeight: 0 },
  detailCard: { flex: 1, minHeight: 0, overflow: "hidden" },
  warningCard: { borderColor: theme.colors.palette.amber[500] },
  account: {
    padding: theme.spacing[1],
  },
  detailScroll: { flex: 1, minHeight: 0 },
  recoveryActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  choices: (wide = false) => ({
    paddingVertical: theme.spacing[2],
    paddingHorizontal: wide ? theme.spacing[4] : theme.spacing[2],
    gap: theme.spacing[3],
  }),
  heading: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  label: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  summary: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  manageAccounts: {
    padding: theme.spacing[4],
    alignItems: "flex-start",
  },
  empty: {
    padding: theme.spacing[4],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
