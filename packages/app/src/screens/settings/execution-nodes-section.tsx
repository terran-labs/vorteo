import { useThreadCapabilitiesReview } from "@/thread-capabilities/review-modal";
import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type {
  NodeAuditEntry,
  NodeExecutionProfile,
  NodePairingOffer,
  NodeSummary,
  ShellStart,
} from "@getpaseo/protocol/nodes";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { SettingsCard, SettingsGroup } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { EditingTextInput } from "@/components/ui/text-input";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import { describeNodeHostUpdate } from "./node-host-update";
import { describeNodeUpdateProblem } from "./node-update-errors";
import { pruneAttachedNodes, removeAttachedNode } from "@/task-environments/attached-nodes-store";
import { confirmDialog } from "@/utils/confirm-dialog";

interface AuditPanelState {
  verified: boolean;
  headSeq: number;
  entries: NodeAuditEntry[];
  error: string | null;
}

const PROFILES: readonly NodeExecutionProfile[] = ["full-user", "scoped-user"];

const PROFILE_LABELS: Record<NodeExecutionProfile, string> = {
  "full-user": "Full access",
  "scoped-user": "Workspace only",
  "multi-tenant-system": "Legacy shared",
};

const PROFILE_DESCRIPTIONS: Record<NodeExecutionProfile, string> = {
  "full-user":
    "Best for your own Macs and Linux servers. Agents can run shell commands, builds, renders, and file transfers under this node's user account.",
  "scoped-user":
    "File transfers and inspection only (remote shell commands are disabled). Access is jailed to the exact folder(s) configured with --roots when installing vorteo-node on that machine.",
  "multi-tenant-system":
    "Legacy multi-tenant profile. For shared hardware, run one unprivileged Full access node per OS user account.",
};

const ENDPOINT_EXAMPLE_HINT = "e.g. studio.tailnet.ts.net:9443 or 100.x.y.z:9443";

function isWildcardBindAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const withoutScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const hostPort = withoutScheme.split("/")[0]?.trim() ?? "";
  if (!hostPort || hostPort.startsWith(":")) return true;
  if (hostPort.startsWith("[")) {
    const closeIdx = hostPort.indexOf("]");
    const host = closeIdx >= 0 ? hostPort.slice(1, closeIdx) : hostPort;
    return host === "::" || host === "0:0:0:0:0:0:0:0" || host === "0.0.0.0" || host === "*";
  }
  const host = hostPort.split(":")[0] ?? "";
  return host === "0.0.0.0" || host === "*" || host === "";
}

function formatTelemetry(node: NodeSummary): string {
  const parts: string[] = [
    node.status.toUpperCase(),
    PROFILE_LABELS[node.profile] ?? node.profile,
    `${node.os}/${node.arch}`,
    `v${node.version}`,
  ];
  if (node.telemetry) {
    const freeGiB = Math.round(node.telemetry.availableMemoryMiB / 1024);
    const totalGiB = Math.round(node.telemetry.totalMemoryMiB / 1024);
    parts.push(`${node.telemetry.cpuCores}c load ${node.telemetry.load1.toFixed(1)}`);
    parts.push(`${freeGiB}/${totalGiB} GiB RAM`);
    if (node.telemetry.governor && node.telemetry.governor !== "none") {
      parts.push(`governor: ${node.telemetry.governor}`);
    }
    if (node.telemetry.activeJobs > 0 || node.telemetry.queuedJobs > 0) {
      parts.push(`${node.telemetry.activeJobs} active / ${node.telemetry.queuedJobs} queued`);
    }
  }
  if (node.shellStart && !node.shellStart.timedOut) parts.push(formatShellStart(node.shellStart));
  if (node.draining) parts.push("DRAINING");
  return parts.join(" · ");
}

function formatShellStart({ shell, startMs }: ShellStart): string {
  return `${shell} opens in ${(startMs / 1000).toFixed(2)} s`;
}

/** What the node says about its own computer that the owner should fix there. */
function NodeWarnings({ node }: { node: NodeSummary }) {
  return [node.tailscaleWarning, node.shellStart?.warning].map((warning) =>
    warning ? (
      <Text key={warning} style={styles.warnText}>
        {warning}
      </Text>
    ) : null,
  );
}

/** The Host's own shell, which every agent command on the Host opens. */
function HostShellStart({ shellStart }: { shellStart: ShellStart | null }) {
  if (!shellStart) return null;
  return (
    <View style={styles.hostShell} testID="settings-nodes-host-shell">
      {shellStart.warning ? (
        <Text style={styles.warnText}>On this Host: {shellStart.warning}</Text>
      ) : (
        <Text style={settingsStyles.rowHint}>On this Host, {formatShellStart(shellStart)}</Text>
      )}
    </View>
  );
}

function parseLinkPayload(raw: string): {
  nodeId?: string;
  name?: string;
  nodeCertPem?: string;
  profile?: NodeExecutionProfile;
  endpoint?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.nodeCertPem !== "string") return null;
    const prof = parsed.profile;
    const validProfile =
      prof === "full-user" || prof === "scoped-user" || prof === "multi-tenant-system"
        ? prof
        : undefined;
    const rawEndpoint = typeof parsed.endpoint === "string" ? parsed.endpoint.trim() : "";
    const rawListenAddr = typeof parsed.listenAddr === "string" ? parsed.listenAddr.trim() : "";
    const usableEndpoint =
      (rawEndpoint && !isWildcardBindAddress(rawEndpoint) ? rawEndpoint : undefined) ??
      (rawListenAddr && !isWildcardBindAddress(rawListenAddr) ? rawListenAddr : undefined);
    const rawName = typeof parsed.name === "string" ? parsed.name.trim() : "";
    return {
      nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : undefined,
      name: rawName || undefined,
      nodeCertPem: parsed.nodeCertPem,
      profile: validProfile,
      endpoint: usableEndpoint,
    };
  } catch {
    return null;
  }
}

function resolveRegistrationInput(input: {
  label: string;
  endpoint: string;
  certOrJson: string;
  profile: NodeExecutionProfile;
}): {
  nodeId?: string;
  label: string;
  endpoint: string;
  nodeCertPem: string;
  profile: NodeExecutionProfile;
} {
  const parsed = parseLinkPayload(input.certOrJson);
  const nodeCertPem = parsed?.nodeCertPem ?? input.certOrJson.trim();
  const targetEndpoint = input.endpoint.trim() || parsed?.endpoint || "";
  const trimmedLabel = input.label.trim() || parsed?.name || "";
  if (!trimmedLabel || !targetEndpoint || !nodeCertPem) {
    throw new Error(
      `Provide a node name, link JSON (or certificate), and reachable Tailscale endpoint (${ENDPOINT_EXAMPLE_HINT}).`,
    );
  }
  if (isWildcardBindAddress(targetEndpoint)) {
    throw new Error(
      `Endpoint cannot be a wildcard bind address; enter the node's reachable Tailscale address (${ENDPOINT_EXAMPLE_HINT}).`,
    );
  }
  return {
    nodeId: parsed?.nodeId,
    label: trimmedLabel,
    endpoint: targetEndpoint,
    nodeCertPem,
    profile: parsed?.profile ?? input.profile,
  };
}

/**
 * Renames what this Host calls a node. The name is the Host's own label, so this works while the
 * node is offline and leaves its id and pinned fingerprint alone.
 */
function NodeRenameButton({
  node,
  onRename,
}: {
  node: NodeSummary;
  onRename: (nodeId: string, label: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const open = useCallback(() => setEditing(true), []);
  const close = useCallback(() => setEditing(false), []);
  const submit = useCallback(
    async (value: string) => {
      const next = value.trim();
      if (next === node.label.trim()) return;
      await onRename(node.nodeId, next);
    },
    [node.label, node.nodeId, onRename],
  );
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onPress={open}
        testID={`settings-node-rename-btn-${node.nodeId}`}
      >
        Rename
      </Button>
      <AdaptiveRenameModal
        visible={editing}
        title="Rename node"
        initialValue={node.label}
        placeholder="Node name (e.g. Studio or Build Box)"
        submitLabel="Rename"
        maxLength={128}
        onClose={close}
        onSubmit={submit}
        testID={`settings-node-rename-modal-${node.nodeId}`}
      />
    </>
  );
}

function ProfileChoiceButton({
  value,
  selected,
  onSelect,
}: {
  value: NodeExecutionProfile;
  selected: boolean;
  onSelect: (profile: NodeExecutionProfile) => void;
}) {
  const handlePress = useCallback(() => onSelect(value), [onSelect, value]);
  return (
    <Button
      size="sm"
      variant={selected ? "default" : "outline"}
      onPress={handlePress}
      accessibilityHint={PROFILE_DESCRIPTIONS[value]}
    >
      {PROFILE_LABELS[value]}
    </Button>
  );
}

function RegisterNodePanel({
  pairingOffer,
  formResetKey,
  label,
  endpoint,
  certOrJson,
  profile,
  submitting,
  onChangeLabel,
  onChangeEndpoint,
  onChangeCertOrJson,
  onSelectProfile,
  onRegister,
  onCancel,
}: {
  pairingOffer: NodePairingOffer;
  formResetKey: number;
  label: string;
  endpoint: string;
  certOrJson: string;
  profile: NodeExecutionProfile;
  submitting: boolean;
  onChangeLabel: (value: string) => void;
  onChangeEndpoint: (value: string) => void;
  onChangeCertOrJson: (value: string) => void;
  onSelectProfile: (profile: NodeExecutionProfile) => void;
  onRegister: () => void;
  onCancel: () => void;
}) {
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [editingEndpoint, setEditingEndpoint] = useState(false);

  const parsedPayload = parseLinkPayload(certOrJson);
  const detectedEndpoint = parsedPayload?.endpoint;
  const effectiveProfile = parsedPayload?.profile ?? profile;
  const showEndpointInput = editingEndpoint || !detectedEndpoint || Boolean(endpoint.trim());

  const handleCopyCommand = useCallback(() => {
    void Clipboard.setStringAsync(pairingOffer.command).then((success) => {
      setCopiedCommand(success);
      return success;
    });
  }, [pairingOffer.command]);

  const handleEditEndpoint = useCallback(() => {
    setEditingEndpoint(true);
  }, []);

  useEffect(() => {
    if (!copiedCommand) return;
    const timer = setTimeout(() => setCopiedCommand(false), 2000);
    return () => clearTimeout(timer);
  }, [copiedCommand]);

  const handleCertOrJsonChange = useCallback(
    (nextValue: string) => {
      onChangeCertOrJson(nextValue);
      const parsed = parseLinkPayload(nextValue);
      if (parsed?.profile) {
        onSelectProfile(parsed.profile);
      }
      if (parsed?.name && !label.trim()) {
        onChangeLabel(parsed.name);
      }
    },
    [label, onChangeCertOrJson, onChangeLabel, onSelectProfile],
  );

  return (
    <View style={styles.pairBox} testID="settings-nodes-pair-box">
      <View style={styles.stepHeaderRow}>
        <Text style={styles.pairTitle}>1. Run on the target machine</Text>
        <Button
          size="sm"
          variant="outline"
          onPress={handleCopyCommand}
          accessibilityLabel="Copy node link command"
          testID="settings-nodes-copy-command-btn"
        >
          {copiedCommand ? "Copied" : "Copy command"}
        </Button>
      </View>
      <Text selectable style={styles.monoBox}>
        {pairingOffer.command}
      </Text>
      <Text style={styles.pairHint}>
        Expires {new Date(pairingOffer.expiresAt).toLocaleTimeString()} · Host FP{" "}
        {pairingOffer.hostFingerprint.slice(0, 12)}
      </Text>

      <Text style={styles.pairTitle}>2. Paste output &amp; name this node</Text>
      <EditingTextInput
        key={`cert-${formResetKey}`}
        style={styles.multilineInput}
        placeholder="Paste output JSON from `vorteo-node link` (auto-fills endpoint & profile)"
        initialValue={certOrJson}
        onChangeText={handleCertOrJsonChange}
        multiline
        autoCapitalize="none"
        testID="settings-nodes-cert-input"
      />
      <EditingTextInput
        key={`label-${formResetKey}-${parsedPayload?.name && !label.trim() ? "auto" : "manual"}`}
        style={styles.input}
        placeholder={
          parsedPayload?.name
            ? `Node name (default: ${parsedPayload.name})`
            : "Node name (e.g. Studio or Build Box)"
        }
        initialValue={label || parsedPayload?.name || ""}
        onChangeText={onChangeLabel}
        testID="settings-nodes-label-input"
      />
      {detectedEndpoint && !showEndpointInput ? (
        <View style={styles.stepHeaderRow}>
          <Text style={styles.pairHint}>Detected Tailscale endpoint: {detectedEndpoint}</Text>
          <Button size="sm" variant="ghost" onPress={handleEditEndpoint}>
            Edit
          </Button>
        </View>
      ) : (
        <>
          <EditingTextInput
            key={`endpoint-${formResetKey}`}
            style={styles.input}
            placeholder={
              detectedEndpoint
                ? `Tailscale endpoint (auto: ${detectedEndpoint})`
                : `Tailscale endpoint (${ENDPOINT_EXAMPLE_HINT})`
            }
            initialValue={endpoint}
            onChangeText={onChangeEndpoint}
            autoCapitalize="none"
            testID="settings-nodes-endpoint-input"
          />
          <Text style={styles.pairHint}>
            {detectedEndpoint
              ? `Leave blank to use ${detectedEndpoint} from the pasted JSON, or enter a custom Tailscale address.`
              : `Enter this node's reachable Tailscale address (${ENDPOINT_EXAMPLE_HINT}) if not included in the link JSON.`}
          </Text>
        </>
      )}
      <View style={styles.profileRow}>
        {PROFILES.map((p) => (
          <ProfileChoiceButton
            key={p}
            value={p}
            selected={effectiveProfile === p}
            onSelect={onSelectProfile}
          />
        ))}
      </View>
      <Text style={styles.pairHint}>{PROFILE_DESCRIPTIONS[effectiveProfile]}</Text>
      <View style={styles.headerActions}>
        <Button
          variant="default"
          size="sm"
          onPress={onRegister}
          disabled={submitting}
          testID="settings-nodes-save-btn"
        >
          {submitting ? "Linking..." : "Link node"}
        </Button>
        <Button variant="ghost" size="sm" onPress={onCancel}>
          Cancel
        </Button>
      </View>
    </View>
  );
}

function NodeUpdateFailure({
  raw,
  title,
  version,
}: {
  raw: string;
  title: string;
  version: string | undefined;
}) {
  const problem = describeNodeUpdateProblem(raw, version);
  if (!problem) {
    return (
      <Text style={styles.warnText} selectable>
        {title}: {raw}
      </Text>
    );
  }
  return (
    <View style={styles.updateFailure} accessibilityRole="alert">
      <Text style={styles.warnText}>
        {title}. {problem.summary}
      </Text>
      <Text style={styles.updateFix} selectable>
        {problem.fix}
      </Text>
      <Text style={styles.subHint} selectable>
        Details: {problem.detail}
      </Text>
    </View>
  );
}

function NodeUpdateFailures({
  requestFailure,
  hostUpdate,
  lastError,
}: {
  requestFailure: string | null;
  hostUpdate: NodeSummary["hostUpdate"];
  lastError: string | undefined;
}) {
  // The owner's own press is newer than the last automatic attempt.
  const refusal = requestFailure ?? hostUpdate?.error;
  return (
    <>
      {refusal ? (
        <NodeUpdateFailure
          raw={refusal}
          title="Could not update this node"
          version={hostUpdate?.version}
        />
      ) : null}
      {lastError && lastError !== refusal ? (
        <NodeUpdateFailure
          raw={lastError}
          title="The last update did not finish"
          version={hostUpdate?.version}
        />
      ) : null}
    </>
  );
}

/** An update drains the node by itself and ends that by itself, so there is nothing to resume. */
function NodeDrainButton({
  draining,
  updating,
  onPress,
}: {
  draining: boolean;
  updating: boolean;
  onPress: () => void;
}) {
  return (
    <Button size="sm" variant="ghost" onPress={onPress} disabled={updating}>
      {draining && !updating ? "Resume" : "Drain"}
    </Button>
  );
}

function NodeHostUpdateLine({ node }: { node: NodeSummary }) {
  const text = describeNodeHostUpdate(node);
  if (!text) return null;
  return (
    <Text
      style={settingsStyles.rowHint}
      selectable
      testID={`settings-node-host-update-${node.nodeId}`}
    >
      {text}
    </Text>
  );
}

function NodeListItem({
  node,
  hostId,
  auditOpen,
  auditState,
  confirmingRemove,
  canUpdate,
  updating,
  updateNotice,
  updateFailure,
  onToggleAudit,
  onToggleDrain,
  onTriggerUpdate,
  onRequestRemove,
  onConfirmRemove,
  onCancelRemove,
  onRename,
}: {
  node: NodeSummary;
  hostId: string;
  auditOpen: boolean;
  auditState: AuditPanelState | null;
  confirmingRemove: boolean;
  canUpdate: boolean;
  updating: boolean;
  updateNotice: string | null;
  updateFailure: string | null;
  onToggleAudit: (nodeId: string) => void;
  onToggleDrain: (node: NodeSummary) => void;
  onTriggerUpdate: (node: NodeSummary) => void;
  onRequestRemove: (nodeId: string) => void;
  onConfirmRemove: (nodeId: string) => void;
  onCancelRemove: () => void;
  /** Absent when the Host cannot rename nodes; the control is then hidden. */
  onRename: ((nodeId: string, label: string) => Promise<void>) | null;
}) {
  const handleAudit = useCallback(() => onToggleAudit(node.nodeId), [onToggleAudit, node.nodeId]);
  const handleDrain = useCallback(() => onToggleDrain(node), [onToggleDrain, node]);
  const handleUpdate = useCallback(() => onTriggerUpdate(node), [onTriggerUpdate, node]);
  const handleRequestRemove = useCallback(
    () => onRequestRemove(node.nodeId),
    [onRequestRemove, node.nodeId],
  );
  const handleConfirmRemove = useCallback(
    () => onConfirmRemove(node.nodeId),
    [onConfirmRemove, node.nodeId],
  );
  const isUpdating =
    updating ||
    node.updateState === "checking" ||
    node.updateState === "draining" ||
    node.updateState === "applying";

  return (
    <View style={styles.nodeRow} testID={`settings-node-row-${node.nodeId}`}>
      <View style={styles.nodeMeta}>
        <Text style={styles.nodeTitle}>{node.label}</Text>
        <Text style={settingsStyles.rowHint}>{formatTelemetry(node)}</Text>
        <Text style={styles.subHint}>
          {node.endpoint} · Audit seq #{node.auditHeadSeq} · FP {node.fingerprint.slice(0, 12)}
        </Text>
        <NodeHostUpdateLine node={node} />
        {updateNotice ? <Text style={styles.pairHint}>{updateNotice}</Text> : null}
        <NodeUpdateFailures
          requestFailure={updateFailure}
          hostUpdate={node.hostUpdate}
          lastError={node.updateError}
        />
        <NodeWarnings node={node} />
        {node.error ? <Text style={styles.errorText}>{node.error}</Text> : null}
      </View>
      <View style={styles.rowActions}>
        {canUpdate && node.profile === "full-user" ? (
          <Button
            size="sm"
            variant="ghost"
            onPress={handleUpdate}
            disabled={isUpdating || node.status !== "online"}
            testID={`settings-node-update-btn-${node.nodeId}`}
          >
            {isUpdating ? "Updating node software..." : "Update node software"}
          </Button>
        ) : null}
        {onRename ? <NodeRenameButton node={node} onRename={onRename} /> : null}
        <Button size="sm" variant="ghost" onPress={handleAudit}>
          {auditOpen ? "Hide audit" : "Audit"}
        </Button>
        <NodeDrainButton draining={node.draining} updating={isUpdating} onPress={handleDrain} />
        <Button
          size="sm"
          variant="ghost"
          onPress={handleRequestRemove}
          disabled={confirmingRemove}
          testID={`settings-node-remove-btn-${node.nodeId}`}
        >
          Remove
        </Button>
      </View>
      {confirmingRemove ? (
        <View style={styles.confirmBox} testID={`settings-node-confirm-remove-box-${node.nodeId}`}>
          <Text style={styles.confirmText}>
            {`Remove from Host? To also revoke this Host's certificate on the remote machine, run \`vorteo-node unlink ${hostId || "<hostId>"}\` there.`}
          </Text>
          <View style={styles.rowActions}>
            <Button
              size="sm"
              variant="destructive"
              onPress={handleConfirmRemove}
              testID={`settings-node-confirm-remove-${node.nodeId}`}
            >
              Remove
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onPress={onCancelRemove}
              testID={`settings-node-cancel-remove-${node.nodeId}`}
            >
              Cancel
            </Button>
          </View>
        </View>
      ) : null}
      {auditOpen && auditState ? (
        <View style={styles.auditBox} testID={`settings-node-audit-${node.nodeId}`}>
          <Text style={styles.auditHeader}>
            {auditState.verified
              ? `Verified hash chain (${auditState.headSeq} signed records)`
              : `Audit chain warning: ${auditState.error ?? "unverified"}`}
          </Text>
          {auditState.entries.slice(0, 10).map((entry) => (
            <Text key={entry.seq} style={styles.auditLine}>
              #{entry.seq} [{entry.decision}] {entry.action} —{" "}
              {entry.commandSummary ?? entry.path ?? "-"}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function ExecutionNodesSection({
  serverId,
  embedded = false,
}: {
  serverId: string | null;
  embedded?: boolean;
}) {
  const client = useHostRuntimeClient(serverId ?? "");
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [hostShellStart, setHostShellStart] = useState<ShellStart | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(true);

  const [pairingOffer, setPairingOffer] = useState<NodePairingOffer | null>(null);
  const [showRegister, setShowRegister] = useState(false);
  const [label, setLabel] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [certOrJson, setCertOrJson] = useState("");
  const [profile, setProfile] = useState<NodeExecutionProfile>("full-user");
  const [submitting, setSubmitting] = useState(false);
  const [formResetKey, setFormResetKey] = useState(0);

  const [auditNodeId, setAuditNodeId] = useState<string | null>(null);
  const [auditState, setAuditState] = useState<AuditPanelState | null>(null);
  const [confirmRemoveNodeId, setConfirmRemoveNodeId] = useState<string | null>(null);
  const [updatingNodeId, setUpdatingNodeId] = useState<string | null>(null);
  const [updateNotices, setUpdateNotices] = useState<Record<string, string>>({});
  const [updateFailures, setUpdateFailures] = useState<Record<string, string>>({});

  const serverEpochRef = useRef(0);
  const loadRequestIdRef = useRef(0);
  const auditRequestIdRef = useRef(0);

  const resetRegisterForm = useCallback(() => {
    setLabel("");
    setEndpoint("");
    setCertOrJson("");
    setProfile("full-user");
    setFormResetKey((prev) => prev + 1);
  }, []);

  useEffect(() => {
    serverEpochRef.current += 1;
    loadRequestIdRef.current += 1;
    auditRequestIdRef.current += 1;

    setNodes([]);
    setHostShellStart(null);
    setLoading(false);
    setError(null);
    setSupported(true);
    setPairingOffer(null);
    setShowRegister(false);
    setSubmitting(false);
    setAuditNodeId(null);
    setAuditState(null);
    setConfirmRemoveNodeId(null);
    setUpdatingNodeId(null);
    setUpdateNotices({});
    setUpdateFailures({});
    resetRegisterForm();

    return () => {
      serverEpochRef.current += 1;
      loadRequestIdRef.current += 1;
      auditRequestIdRef.current += 1;
    };
  }, [serverId, resetRegisterForm]);

  const loadNodes = useCallback(
    async (refresh = false) => {
      if (!client || !serverId) return;
      const epoch = serverEpochRef.current;
      const requestId = ++loadRequestIdRef.current;
      setLoading(true);
      setError(null);
      try {
        if (refresh) await client.refreshNodes();
        const { nodes: list, hostTelemetry } = await client.listNodesSnapshot();
        if (serverEpochRef.current !== epoch || loadRequestIdRef.current !== requestId) return;
        setSupported(true);
        setNodes(list);
        setHostShellStart(hostTelemetry?.shellStart ?? null);
        pruneAttachedNodes(
          serverId,
          list.map((n) => n.nodeId),
        );
      } catch (err) {
        if (serverEpochRef.current !== epoch || loadRequestIdRef.current !== requestId) return;
        const code = (err as { code?: string })?.code;
        if (code === "unsupported_capability") {
          setSupported(false);
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (serverEpochRef.current === epoch && loadRequestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [client, serverId],
  );

  useEffect(() => {
    void loadNodes(false);
  }, [loadNodes]);

  const handleRefresh = useCallback(() => {
    void loadNodes(true);
  }, [loadNodes]);

  const handleCreateOffer = useCallback(() => {
    if (!client) return;
    const epoch = serverEpochRef.current;
    setError(null);
    void (async () => {
      try {
        const offer = await client.createNodePairingOffer({ direction: "inbound" });
        if (serverEpochRef.current !== epoch) return;
        setPairingOffer(offer);
        setShowRegister(true);
      } catch (err) {
        if (serverEpochRef.current !== epoch) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [client]);

  const handleCancelRegister = useCallback(() => {
    resetRegisterForm();
    setShowRegister(false);
    setPairingOffer(null);
    setError(null);
  }, [resetRegisterForm]);

  const handleRegister = useCallback(() => {
    if (!client) return;
    const epoch = serverEpochRef.current;
    setSubmitting(true);
    setError(null);
    void (async () => {
      try {
        const registration = resolveRegistrationInput({ label, endpoint, certOrJson, profile });
        await client.registerNode({ ...registration, direction: "inbound" });
        if (serverEpochRef.current !== epoch) return;
        resetRegisterForm();
        setShowRegister(false);
        setPairingOffer(null);
        await loadNodes(true);
      } catch (err) {
        if (serverEpochRef.current !== epoch) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (serverEpochRef.current === epoch) setSubmitting(false);
      }
    })();
  }, [client, certOrJson, endpoint, label, profile, loadNodes, resetRegisterForm]);

  const handleToggleDrain = useCallback(
    (node: NodeSummary) => {
      if (!client) return;
      const epoch = serverEpochRef.current;
      setError(null);
      void (async () => {
        try {
          await client.setNodeDrain(node.nodeId, !node.draining);
          if (serverEpochRef.current !== epoch) return;
          await loadNodes(false);
        } catch (err) {
          if (serverEpochRef.current !== epoch) return;
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    },
    [client, loadNodes],
  );

  const handleTriggerUpdate = useCallback(
    (node: NodeSummary) => {
      if (!client) return;
      const epoch = serverEpochRef.current;
      void (async () => {
        const confirmed = await confirmDialog({
          title: `Update the node software on ${node.label}?`,
          message:
            "This asks the node to verify the latest signed release on its configured channel, drain active jobs (aborting if jobs remain after 60 seconds), restart its background service, and roll back automatically if live health verification fails.",
          confirmLabel: "Check & update",
        });
        if (!confirmed || serverEpochRef.current !== epoch) return;
        setError(null);
        setUpdatingNodeId(node.nodeId);
        setUpdateFailures((prev) => {
          const next = { ...prev };
          delete next[node.nodeId];
          return next;
        });
        setUpdateNotices((prev) => ({
          ...prev,
          [node.nodeId]: "Checking signed release manifest...",
        }));
        try {
          const { result } = await client.updateNode(node.nodeId);
          if (serverEpochRef.current !== epoch) return;
          const summary =
            result.status === "up_to_date"
              ? `Up to date (${result.currentVersion})`
              : result.message ||
                `Update ${result.status}${result.targetVersion ? ` (${result.targetVersion})` : ""}`;
          setUpdateNotices((prev) => ({ ...prev, [node.nodeId]: summary }));
          await loadNodes(false);
        } catch (err) {
          if (serverEpochRef.current !== epoch) return;
          setUpdateNotices((prev) => {
            const next = { ...prev };
            delete next[node.nodeId];
            return next;
          });
          // Shown on the node's own row, where it can say what to do about it.
          setUpdateFailures((prev) => ({
            ...prev,
            [node.nodeId]: err instanceof Error ? err.message : String(err),
          }));
        } finally {
          if (serverEpochRef.current === epoch) {
            setUpdatingNodeId((prev) => (prev === node.nodeId ? null : prev));
          }
        }
      })();
    },
    [client, loadNodes],
  );

  const handleRename = useCallback(
    async (nodeId: string, nextLabel: string) => {
      if (!client) return;
      const epoch = serverEpochRef.current;
      // A failure is thrown to the rename dialog, which shows it and stays open.
      const renamed = await client.renameNode(nodeId, nextLabel);
      if (serverEpochRef.current !== epoch) return;
      setNodes((prev) => prev.map((entry) => (entry.nodeId === nodeId ? renamed : entry)));
    },
    [client],
  );
  const canRename = Boolean(client?.supportsExecutionNodeRename());

  const handleRequestRemove = useCallback((nodeId: string) => {
    setConfirmRemoveNodeId(nodeId);
  }, []);

  const handleCancelRemove = useCallback(() => {
    setConfirmRemoveNodeId(null);
  }, []);

  const handleConfirmRemove = useCallback(
    (nodeId: string) => {
      if (!client || !serverId) return;
      const epoch = serverEpochRef.current;
      setError(null);
      void (async () => {
        try {
          await client.removeNode(nodeId);
          if (serverEpochRef.current !== epoch) return;
          removeAttachedNode(serverId, nodeId);
          setConfirmRemoveNodeId(null);
          if (auditNodeId === nodeId) {
            auditRequestIdRef.current += 1;
            setAuditNodeId(null);
            setAuditState(null);
          }
          await loadNodes(false);
        } catch (err) {
          if (serverEpochRef.current !== epoch) return;
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    },
    [client, serverId, auditNodeId, loadNodes],
  );

  const handleViewAudit = useCallback(
    (nodeId: string) => {
      if (!client) return;
      if (auditNodeId === nodeId) {
        auditRequestIdRef.current += 1;
        setAuditNodeId(null);
        setAuditState(null);
        return;
      }
      const epoch = serverEpochRef.current;
      const requestId = ++auditRequestIdRef.current;
      setError(null);
      void (async () => {
        try {
          const res = await client.listNodeAudit(nodeId, 30);
          if (serverEpochRef.current !== epoch || auditRequestIdRef.current !== requestId) return;
          setAuditNodeId(nodeId);
          setAuditState({
            verified: res.verified,
            headSeq: res.headSeq,
            entries: res.entries,
            error: res.error,
          });
        } catch (err) {
          if (serverEpochRef.current !== epoch || auditRequestIdRef.current !== requestId) return;
          setError(err instanceof Error ? err.message : String(err));
        }
      })();
    },
    [client, auditNodeId],
  );

  const capabilitiesReview = useThreadCapabilitiesReview();

  if (!serverId || !supported) return null;

  const card = (
    <SettingsCard testID="settings-execution-nodes-card">
      <View style={styles.headerActions}>
        <Button
          variant="default"
          size="sm"
          onPress={handleCreateOffer}
          testID="settings-nodes-link-btn"
        >
          + Link node
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onPress={handleRefresh}
          disabled={loading}
          testID="settings-nodes-refresh-btn"
        >
          {loading ? "Refreshing..." : "Refresh"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onPress={capabilitiesReview.open}
          testID="settings-nodes-review-threads-btn"
        >
          Review thread capabilities…
        </Button>
        {capabilitiesReview.modal}
      </View>

      {error ? (
        <Text style={styles.errorText} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}

      <HostShellStart shellStart={hostShellStart} />

      {pairingOffer && showRegister ? (
        <RegisterNodePanel
          pairingOffer={pairingOffer}
          formResetKey={formResetKey}
          label={label}
          endpoint={endpoint}
          certOrJson={certOrJson}
          profile={profile}
          submitting={submitting}
          onChangeLabel={setLabel}
          onChangeEndpoint={setEndpoint}
          onChangeCertOrJson={setCertOrJson}
          onSelectProfile={setProfile}
          onRegister={handleRegister}
          onCancel={handleCancelRegister}
        />
      ) : null}

      {nodes.length === 0 ? (
        <View style={styles.emptyRow}>
          <Text style={settingsStyles.rowHint}>
            No linked nodes yet. Click “+ Link node” to attach another Mac, Linux workstation, or
            shared compute server.
          </Text>
        </View>
      ) : (
        nodes.map((node) => (
          <NodeListItem
            key={node.nodeId}
            node={node}
            hostId={serverId}
            auditOpen={auditNodeId === node.nodeId}
            auditState={auditState}
            confirmingRemove={confirmRemoveNodeId === node.nodeId}
            canUpdate={Boolean(client?.supportsExecutionNodeUpdate())}
            updating={updatingNodeId === node.nodeId}
            updateNotice={updateNotices[node.nodeId] ?? null}
            updateFailure={updateFailures[node.nodeId] ?? null}
            onToggleAudit={handleViewAudit}
            onToggleDrain={handleToggleDrain}
            onTriggerUpdate={handleTriggerUpdate}
            onRequestRemove={handleRequestRemove}
            onConfirmRemove={handleConfirmRemove}
            onCancelRemove={handleCancelRemove}
            onRename={canRename ? handleRename : null}
          />
        ))
      )}
    </SettingsCard>
  );

  if (embedded) return card;
  return <SettingsGroup title="Nodes">{card}</SettingsGroup>;
}

const styles = StyleSheet.create((theme) => ({
  headerActions: {
    flexDirection: "row",
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    flexWrap: "wrap",
  },
  emptyRow: {
    padding: theme.spacing[3],
  },
  nodeRow: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  nodeMeta: {
    gap: 2,
  },
  hostShell: {
    padding: theme.spacing[3],
  },
  nodeTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  subHint: {
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
  },
  rowActions: {
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  confirmBox: {
    padding: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.sm,
    gap: theme.spacing[2],
  },
  confirmText: {
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
  },
  pairBox: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
  },
  stepHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  pairTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  pairHint: {
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
  },
  monoBox: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.sm,
  },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
  },
  multilineInput: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.sm,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    minHeight: 72,
    textAlignVertical: "top",
  },
  profileRow: {
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  auditBox: {
    padding: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.sm,
    gap: 4,
  },
  auditHeader: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  auditLine: {
    fontFamily: theme.fontFamily.mono,
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
  errorText: {
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    fontSize: theme.fontSize.code,
    color: theme.colors.destructive,
  },
  warnText: {
    fontSize: theme.fontSize.code,
    color: theme.colors.statusWarning,
  },
  updateFailure: {
    gap: 2,
    paddingTop: theme.spacing[1],
  },
  updateFix: {
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
  },
}));
