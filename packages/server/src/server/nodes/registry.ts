import { NodePowerSchema, ShellStartSchema } from "@getpaseo/protocol/nodes";
import {
  HOST_NODE_RELEASE,
  describeHostUpdate,
  isDeferredUpdate,
  planHostUpdate,
  type HostUpdateRecord,
} from "./host-release.js";
import { randomBytes } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  NodeAuditEntry,
  NodeDirection,
  NodeExecutionProfile,
  NodePairingOffer,
  NodeRegisterInput,
  NodeSummary,
} from "@getpaseo/protocol/nodes";
import {
  atomicWritePrivateFile,
  encodeNodePairingToken,
  fingerprintCertPem,
  loadOrCreateHostNodeIdentity,
  type HostNodeIdentity,
} from "./identity.js";
import {
  NodeMtlsClient,
  type AuthorizedRootHandle,
  type NodeDesktopCallResult,
  type NodeTargetConfig,
  type NodeWireStatus,
} from "./client.js";
import { NodeAuditWitness, type WitnessHead } from "./witness.js";

interface StoredNodeRecord {
  nodeId: string;
  label: string;
  endpoint: string;
  direction: NodeDirection;
  fingerprint: string;
  nodeCertPem: string;
  profile: NodeExecutionProfile;
  allowedRoots?: string[];
  defaultRoot?: string;
  registeredAt: string;
  lastStatus?: NodeWireStatus;
  lastSeenAt?: string | null;
  lastError?: string | null;
  /** Kept across restarts, so a Host update does not start the wait over. */
  hostUpdate?: HostUpdateRecord;
}

function buildStatusOptionalFields(st: NodeWireStatus): Partial<NodeSummary> {
  const fields: Partial<NodeSummary> = {};
  if (st.toolchains) fields.toolchains = st.toolchains;
  if (st.telemetry) fields.telemetry = st.telemetry;
  if (st.fairShare) fields.fairShare = st.fairShare;
  if (st.updateState) fields.updateState = st.updateState;
  if (st.updateError) fields.updateError = st.updateError;
  if (st.tailscaleKey?.warning) fields.tailscaleWarning = st.tailscaleKey.warning;
  const shellStart = ShellStartSchema.safeParse(st.shellStart);
  if (shellStart.success) fields.shellStart = shellStart.data;
  if (st.desktop) fields.desktop = st.desktop;
  return fields;
}

function buildOptionalNodeFields(
  rec: StoredNodeRecord,
  st: NodeWireStatus | undefined,
  head: WitnessHead,
): Partial<NodeSummary> {
  const extra: Partial<NodeSummary> = st ? buildStatusOptionalFields(st) : {};
  const allowedRoots = st?.allowedRoots ?? rec.allowedRoots;
  const defaultRoot = st?.defaultRoot ?? rec.defaultRoot;
  const auditHeadId = head.id || st?.auditHeadId;
  if (allowedRoots) extra.allowedRoots = allowedRoots;
  if (defaultRoot) extra.defaultRoot = defaultRoot;
  if (auditHeadId) extra.auditHeadId = auditHeadId;
  const hostUpdate = st ? describeHostUpdate(st, rec.hostUpdate) : undefined;
  if (hostUpdate) extra.hostUpdate = hostUpdate;
  return extra;
}

const DEFAULT_STATUS_FIELDS = {
  auditMode: "buffered" as const,
  os: "unknown",
  arch: "unknown",
  version: "unknown",
  channel: "beta",
  wireVersion: 1,
  capabilities: [] as string[],
  auditHeadSeq: 0,
  draining: false,
};

function buildNodeSummary(rec: StoredNodeRecord, head: WitnessHead): NodeSummary {
  const st = rec.lastStatus;
  const isOnline = Boolean(st) && !rec.lastError;
  const live = st ?? DEFAULT_STATUS_FIELDS;
  const power = isOnline && st?.power ? NodePowerSchema.safeParse(st.power) : null;
  return {
    nodeId: rec.nodeId,
    label: rec.label,
    endpoint: rec.endpoint,
    direction: rec.direction,
    fingerprint: rec.fingerprint,
    profile: st ? st.profile : rec.profile,
    auditMode: live.auditMode,
    os: live.os,
    arch: live.arch,
    version: live.version,
    channel: live.channel,
    wireVersion: live.wireVersion,
    status: isOnline ? "online" : "offline",
    capabilities: live.capabilities,
    auditHeadSeq: Math.max(head.seq, live.auditHeadSeq),
    draining: live.draining,
    ...(power?.success ? { power: power.data } : {}),
    lastSeenAt: rec.lastSeenAt ?? null,
    error: rec.lastError ?? null,
    ...buildOptionalNodeFields(rec, st, head),
  };
}

const AUDIT_PAGE_SIZE = 500;
const MAX_AUDIT_SYNC_PAGES = 100;
const NODE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_SAVE_INTERVAL_MS = 5 * 60_000;
/** A node that keeps failing is asked less often, up to this long between attempts. */
const HEARTBEAT_MAX_BACKOFF_MS = 5 * 60_000;
/** One missed heartbeat is not an outage: the node is marked unreachable on the second. */
const HEARTBEAT_FAILURES_BEFORE_OFFLINE = 2;

interface HeartbeatNodeState {
  failures: number;
  nextAttemptAt: number;
  auditSyncInFlight: boolean;
}

export class ExecutionNodeRegistry {
  private readonly nodesFile: string;
  private readonly witness: NodeAuditWitness;
  private readonly records = new Map<string, StoredNodeRecord>();
  private readyPromise: Promise<void> | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private identity!: HostNodeIdentity;
  private client!: NodeMtlsClient;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private lastHeartbeatSaveAt = 0;
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private readonly heartbeatNodes = new Map<string, HeartbeatNodeState>();
  private closed = false;
  private readonly updateRequests = new Set<string>();

  constructor(
    private readonly paseoHome: string,
    private readonly hostInfo: { serverId: string; label: string; defaultEndpoint?: string },
    private readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void },
  ) {
    this.nodesFile = path.join(paseoHome, "nodes.json");
    this.witness = new NodeAuditWitness(paseoHome);
  }

  startHeartbeat(intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS): void {
    if (this.closed || this.heartbeatTimer) return;
    const ms = Math.max(1_000, intervalMs);
    this.heartbeatIntervalMs = ms;
    this.heartbeatTimer = setInterval(() => {
      void this.runHeartbeatTick();
    }, ms);
    this.heartbeatTimer.unref?.();
    void this.runHeartbeatTick();
  }

  close(): void {
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async runHeartbeatTick(): Promise<void> {
    if (this.closed || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      if (!this.readyPromise) {
        try {
          await access(this.nodesFile);
        } catch {
          return;
        }
      }
      await this.ensureReady();
      if (this.closed || this.records.size === 0) return;
      let needsSave = false;
      await Promise.all(
        Array.from(this.records.keys()).map(async (id) => {
          if (await this.pingOne(id)) {
            needsSave = true;
          }
        }),
      );
      const now = Date.now();
      if (
        !this.closed &&
        (needsSave || now - this.lastHeartbeatSaveAt >= HEARTBEAT_SAVE_INTERVAL_MS)
      ) {
        this.lastHeartbeatSaveAt = now;
        await this.save();
      }
    } catch {
      // Heartbeat errors are captured per-node on rec.lastError.
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.initAsync();
    }
    return this.readyPromise;
  }

  private async initAsync(): Promise<void> {
    this.identity = await loadOrCreateHostNodeIdentity(this.paseoHome, this.hostInfo.serverId);
    this.client = new NodeMtlsClient(
      this.identity,
      path.join(this.paseoHome, "node-transfer-stage"),
    );
    try {
      const parsed = JSON.parse(await readFile(this.nodesFile, "utf8")) as StoredNodeRecord[];
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (rec?.nodeId) this.records.set(rec.nodeId, rec);
        }
      }
    } catch {
      // Fresh registry starts empty.
    }
  }

  async createPairingOffer(options?: {
    hostEndpoint?: string;
    direction?: NodeDirection;
    ttlMinutes?: number;
  }): Promise<NodePairingOffer> {
    await this.ensureReady();
    const ttlMinutes = Math.max(1, Math.min(120, options?.ttlMinutes ?? 15));
    const expiresUnix = Math.floor(Date.now() / 1000) + ttlMinutes * 60;
    const direction = options?.direction ?? "inbound";
    const hostEndpoint = options?.hostEndpoint ?? this.hostInfo.defaultEndpoint ?? "";
    const token = encodeNodePairingToken({
      v: 1,
      hostId: this.hostInfo.serverId,
      hostLabel: this.hostInfo.label,
      hostEndpoint,
      hostFingerprint: this.identity.fingerprint,
      hostCertPem: this.identity.certPem,
      nonce: randomBytes(16).toString("hex"),
      expiresAt: expiresUnix,
      direction,
    });
    return {
      token,
      command: `vorteo-node link ${token}`,
      hostId: this.hostInfo.serverId,
      hostLabel: this.hostInfo.label,
      hostFingerprint: this.identity.fingerprint,
      expiresAt: new Date(expiresUnix * 1000).toISOString(),
    };
  }

  async registerNode(input: NodeRegisterInput): Promise<NodeSummary> {
    await this.ensureReady();
    const direction = input.direction ?? "inbound";
    const endpoint = input.endpoint.trim();
    if (direction === "outbound" && !endpoint) {
      throw new Error(
        "Outbound reverse-dial Execution Nodes without an inbound endpoint are not yet supported in Cycle 1; configure an inbound Tailscale mTLS endpoint on the node (e.g. <tailscale-host>:9443) and register with direction 'inbound' or 'both'.",
      );
    }
    const fingerprint = fingerprintCertPem(input.nodeCertPem);
    const nodeId = input.nodeId?.trim() || `node_${fingerprint.slice(0, 12)}`;
    if (!NODE_ID_REGEX.test(nodeId)) {
      throw new Error(
        `Invalid nodeId "${nodeId}": must start with an alphanumeric character and contain only letters, digits, '.', '_', or '-' (max 96 chars)`,
      );
    }
    const existing = this.records.get(nodeId);
    if (existing && existing.fingerprint !== fingerprint) {
      if (!input.replaceExisting) {
        throw new Error(
          `Execution node "${nodeId}" is already registered with a different certificate fingerprint (${existing.fingerprint.slice(0, 12)} vs ${fingerprint.slice(0, 12)}). Remove the existing node first or pass replaceExisting to replace its certificate.`,
        );
      }
      this.logger?.warn(
        {
          nodeId,
          previousFingerprintPrefix: existing.fingerprint.slice(0, 12),
          newFingerprintPrefix: fingerprint.slice(0, 12),
        },
        "execution-nodes: replacing existing node certificate fingerprint",
      );
    }
    const record: StoredNodeRecord = {
      nodeId,
      label: input.label.trim(),
      endpoint,
      direction,
      fingerprint,
      nodeCertPem: input.nodeCertPem,
      profile: input.profile ?? "full-user",
      ...(input.allowedRoots ? { allowedRoots: input.allowedRoots } : {}),
      ...(input.defaultRoot ? { defaultRoot: input.defaultRoot } : {}),
      registeredAt: new Date().toISOString(),
      lastSeenAt: null,
      lastError: null,
    };
    this.records.set(nodeId, record);
    // A re-registered node starts with a clean heartbeat slate.
    this.heartbeatNodes.delete(nodeId);
    await this.save();
    if (record.endpoint) {
      await this.refreshOne(nodeId);
    }
    const updated = this.records.get(nodeId)!;
    return buildNodeSummary(updated, this.witness.getCachedHead(nodeId, updated.fingerprint));
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.ensureReady();
    if (!this.records.has(nodeId)) {
      throw new Error(`Unknown execution node: ${nodeId}`);
    }
    this.records.delete(nodeId);
    this.heartbeatNodes.delete(nodeId);
    await this.save();
  }

  /**
   * Changes the name this Host shows for a node. The name is stored here, not on the node, so it
   * works while the node is offline. Identity (node id, certificate, fingerprint) is untouched.
   */
  async renameNode(nodeId: string, label: string): Promise<NodeSummary> {
    await this.ensureReady();
    const rec = this.records.get(nodeId);
    if (!rec) throw new Error(`Unknown execution node: ${nodeId}`);
    const nextLabel = label.trim();
    if (!nextLabel || nextLabel.length > 128) {
      throw new Error("A node name must be between 1 and 128 characters.");
    }
    if (rec.label !== nextLabel) {
      rec.label = nextLabel;
      await this.save();
    }
    return buildNodeSummary(rec, this.witness.getCachedHead(rec.nodeId, rec.fingerprint));
  }

  async listNodes(): Promise<NodeSummary[]> {
    await this.ensureReady();
    return Array.from(this.records.values()).map((r) =>
      buildNodeSummary(r, this.witness.getCachedHead(r.nodeId, r.fingerprint)),
    );
  }

  async getNode(nodeId: string): Promise<NodeSummary | null> {
    await this.ensureReady();
    const rec = this.records.get(nodeId);
    return rec
      ? buildNodeSummary(rec, this.witness.getCachedHead(rec.nodeId, rec.fingerprint))
      : null;
  }

  /** Synchronously returns the registered certificate fingerprint for a nodeId, if loaded. */
  getFingerprintSync(nodeId: string): string | null {
    return this.records.get(nodeId)?.fingerprint ?? null;
  }

  async refreshNodes(nodeId?: string): Promise<NodeSummary[]> {
    await this.ensureReady();
    if (nodeId) {
      await this.refreshOne(nodeId);
      const rec = this.records.get(nodeId);
      return rec
        ? [buildNodeSummary(rec, this.witness.getCachedHead(rec.nodeId, rec.fingerprint))]
        : [];
    }
    await Promise.all(Array.from(this.records.keys()).map((id) => this.refreshOne(id)));
    return this.listNodes();
  }

  async refreshNodesByIds(nodeIds: readonly string[]): Promise<NodeSummary[]> {
    await this.ensureReady();
    const uniqueIds = Array.from(new Set(nodeIds)).filter((id) => this.records.has(id));
    await Promise.all(uniqueIds.map((id) => this.refreshOne(id)));
    return uniqueIds
      .map((id) => this.records.get(id))
      .filter((rec): rec is StoredNodeRecord => rec !== undefined)
      .map((rec) => buildNodeSummary(rec, this.witness.getCachedHead(rec.nodeId, rec.fingerprint)));
  }

  async setDrain(nodeId: string, draining: boolean): Promise<NodeSummary> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    await this.client.setDrain(this.targetFor(rec), draining);
    await this.refreshOne(nodeId);
    const updated = this.requireRecord(nodeId);
    return buildNodeSummary(updated, this.witness.getCachedHead(nodeId, updated.fingerprint));
  }

  async updateNode(
    nodeId: string,
    options?: { tag?: string; channel?: "beta" | "stable"; dryRun?: boolean },
  ): Promise<{
    result: {
      accepted: boolean;
      status: string;
      currentVersion: string;
      targetVersion?: string;
      channel?: string;
      message?: string;
    };
    node: NodeSummary;
  }> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const result = await this.client.requestUpdate(this.targetFor(rec), options);
    await this.refreshOne(nodeId);
    const updated = this.requireRecord(nodeId);
    return {
      result,
      node: buildNodeSummary(updated, this.witness.getCachedHead(nodeId, updated.fingerprint)),
    };
  }

  async syncAndListAudit(
    nodeId: string,
    limit = 100,
  ): Promise<{
    verified: boolean;
    headSeq: number;
    headId: string | null;
    entries: NodeAuditEntry[];
    error: string | null;
  }> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    if (rec.endpoint) {
      try {
        await this.syncAuditFromNode(rec);
      } catch {
        // Still return locally witnessed log even if node is offline.
      }
    }
    return this.witness.verifyAndList(nodeId, rec.nodeCertPem, limit, rec.fingerprint);
  }

  async execStart(nodeId: string, payload: Record<string, unknown>): Promise<unknown> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const result = await this.client.requestJson(
      this.targetFor(rec),
      "POST",
      "/v1/exec/start",
      payload,
    );
    void this.syncAuditSafe(rec);
    return result;
  }

  async execWait(nodeId: string, payload: Record<string, unknown>): Promise<unknown> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const result = await this.client.requestJson(
      this.targetFor(rec),
      "POST",
      "/v1/exec/wait",
      payload,
      65_000,
    );
    void this.syncAuditSafe(rec);
    return result;
  }

  async execList(nodeId: string): Promise<unknown> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    return this.client.requestJson(this.targetFor(rec), "GET", "/v1/exec/list");
  }

  async execCancel(nodeId: string, jobId: string): Promise<unknown> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const result = await this.client.requestJson(this.targetFor(rec), "POST", "/v1/exec/cancel", {
      jobId,
    });
    void this.syncAuditSafe(rec);
    return result;
  }

  async fsOp(nodeId: string, payload: Record<string, unknown>): Promise<unknown> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const result = await this.client.requestJson(this.targetFor(rec), "POST", "/v1/fs", payload);
    void this.syncAuditSafe(rec);
    return result;
  }

  async transferPush(
    nodeId: string,
    localPath: string,
    remotePath: string,
    attribution: Record<string, string | undefined>,
    options?: {
      overwrite?: boolean;
      transferId?: string;
      authorizedRoot?: string | AuthorizedRootHandle;
    },
  ) {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const res = await this.client.pushFile(
      this.targetFor(rec),
      localPath,
      remotePath,
      attribution,
      options,
    );
    await this.syncAuditSafe(rec);
    return res;
  }

  async transferPull(
    nodeId: string,
    remotePath: string,
    localPath: string,
    attribution: Record<string, string | undefined>,
    options?: { overwrite?: boolean; authorizedRoot?: string | AuthorizedRootHandle },
  ) {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const res = await this.client.pullFile(
      this.targetFor(rec),
      remotePath,
      localPath,
      attribution,
      options,
    );
    await this.syncAuditSafe(rec);
    return res;
  }

  async desktopCall(
    nodeId: string,
    input: {
      tool: string;
      arguments?: Record<string, unknown>;
      attribution?: Record<string, string | undefined>;
    },
    timeoutMs = 65_000,
  ): Promise<NodeDesktopCallResult> {
    await this.ensureReady();
    const rec = this.requireRecord(nodeId);
    const res = await this.client.callDesktop(this.targetFor(rec), input, timeoutMs);
    void this.syncAuditSafe(rec);
    return res;
  }

  // A failed release check must not mark a healthy Node offline or stall
  // other heartbeats. Returns whether what this Host remembers changed.
  private followHostRelease(rec: StoredNodeRecord, status: NodeWireStatus): boolean {
    if (this.closed || this.records.get(rec.nodeId) !== rec || status.nodeId !== rec.nodeId)
      return false;
    if (this.updateRequests.has(rec.nodeId)) return false;
    const { record, request } = planHostUpdate(
      status,
      HOST_NODE_RELEASE,
      rec.hostUpdate,
      Date.now(),
    );
    const changed = record?.version !== rec.hostUpdate?.version || request !== null;
    rec.hostUpdate = record;
    if (record && request) void this.askForHostUpdate(rec, record, request);
    return changed;
  }

  private async askForHostUpdate(
    rec: StoredNodeRecord,
    record: HostUpdateRecord,
    request: NonNullable<ReturnType<typeof planHostUpdate>["request"]>,
  ): Promise<void> {
    this.updateRequests.add(rec.nodeId);
    const before = record.error;
    try {
      await this.client.requestUpdate(this.targetFor(rec), request);
      delete record.error;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isDeferredUpdate(message)) {
        delete record.error;
        // Asking a Node that turned out to be busy is not a failed attempt.
        if (!request.dryRun && !request.drainSeconds) record.attempts -= 1;
      } else record.error = message;
      this.logger?.warn({ nodeId: rec.nodeId, tag: request.tag, error }, "Node update deferred");
    } finally {
      this.updateRequests.delete(rec.nodeId);
    }
    if (!this.closed && record.error !== before && this.records.get(rec.nodeId) === rec)
      await this.save().catch(() => undefined);
  }

  /**
   * One heartbeat for one node. Nodes are pinged in parallel, each bounded by the client's own
   * request timeout, and nothing here waits on another node. A node that keeps failing backs
   * off; a single miss does not mark it unreachable; and a long audit sync runs beside the
   * heartbeat instead of holding up the tick for every node.
   */
  private async pingOne(nodeId: string): Promise<boolean> {
    const rec = this.records.get(nodeId);
    // Registration refuses a node without an endpoint, so only a legacy record can lack one.
    if (!rec || !rec.endpoint) return false;
    const state = this.heartbeatNodes.get(nodeId) ?? {
      failures: 0,
      nextAttemptAt: 0,
      auditSyncInFlight: false,
    };
    this.heartbeatNodes.set(nodeId, state);
    if (Date.now() < state.nextAttemptAt) return false;
    const prevError = rec.lastError ?? null;
    const prevProfile = rec.profile;
    const prevDefaultRoot = rec.defaultRoot;
    let updateChanged = false;
    try {
      const status = await this.client.getStatus(this.targetFor(rec));
      rec.lastStatus = status;
      rec.profile = status.profile;
      rec.allowedRoots = status.allowedRoots;
      rec.defaultRoot = status.defaultRoot;
      rec.lastSeenAt = new Date().toISOString();
      rec.lastError = null;
      state.failures = 0;
      state.nextAttemptAt = 0;
      updateChanged = this.followHostRelease(rec, status);
      const cachedHead = this.witness.getCachedHead(rec.nodeId, rec.fingerprint);
      if (status.auditHeadSeq > cachedHead.seq && !state.auditSyncInFlight) {
        state.auditSyncInFlight = true;
        // Not syncAuditSafe: that resets this node's heartbeat state, which is in use here.
        void this.syncAuditFromNode(rec)
          .catch(() => undefined)
          .finally(() => {
            state.auditSyncInFlight = false;
          });
      }
    } catch (err) {
      state.failures += 1;
      const backoff = Math.min(
        this.heartbeatIntervalMs * 2 ** Math.min(state.failures - 1, 10),
        HEARTBEAT_MAX_BACKOFF_MS,
      );
      // The first retry comes on the next tick; later ones wait longer.
      state.nextAttemptAt = state.failures > 1 ? Date.now() + backoff : 0;
      if (state.failures >= HEARTBEAT_FAILURES_BEFORE_OFFLINE) {
        rec.lastError = err instanceof Error ? err.message : String(err);
      }
    }
    const nextError = rec.lastError ?? null;
    if (prevError !== nextError) {
      this.logger?.warn(
        { nodeId, error: nextError },
        nextError ? "Execution node heartbeat failing" : "Execution node heartbeat recovered",
      );
    }
    return (
      updateChanged ||
      prevError !== nextError ||
      prevProfile !== rec.profile ||
      prevDefaultRoot !== rec.defaultRoot
    );
  }

  private async refreshOne(nodeId: string): Promise<void> {
    const rec = this.records.get(nodeId);
    if (!rec || !rec.endpoint) return;
    try {
      const status = await this.client.getStatus(this.targetFor(rec));
      rec.lastStatus = status;
      rec.profile = status.profile;
      rec.allowedRoots = status.allowedRoots;
      rec.defaultRoot = status.defaultRoot;
      rec.lastSeenAt = new Date().toISOString();
      rec.lastError = null;
      await this.syncAuditSafe(rec);
    } catch (err) {
      rec.lastError = err instanceof Error ? err.message : String(err);
    }
    await this.save();
  }

  /**
   * Any successful request to a node (Refresh, re-registration, a job, a transfer) proves it
   * reachable: the heartbeat asks it again on the next tick instead of sitting out a backoff,
   * and an earlier heartbeat error is cleared.
   */
  private noteSuccessfulContact(rec: StoredNodeRecord): void {
    this.heartbeatNodes.delete(rec.nodeId);
    rec.lastError = null;
    rec.lastSeenAt = new Date().toISOString();
  }

  /** Called after a request to the node succeeded; pulls any audit records it has since made. */
  private async syncAuditSafe(rec: StoredNodeRecord): Promise<void> {
    this.noteSuccessfulContact(rec);
    try {
      await this.syncAuditFromNode(rec);
    } catch {
      // Surface tampering explicitly on audit verification or next strict check.
    }
  }

  private async syncAuditFromNode(rec: StoredNodeRecord): Promise<void> {
    for (let pageIndex = 0; pageIndex < MAX_AUDIT_SYNC_PAGES; pageIndex++) {
      const head = await this.witness.getHead(rec.nodeId, rec.fingerprint);
      const page = await this.client.fetchAuditEvents(
        this.targetFor(rec),
        head.seq,
        AUDIT_PAGE_SIZE,
      );
      const events = page.events ?? [];
      if (events.length === 0) {
        return;
      }
      const { appended } = await this.witness.ingestReceipts(
        rec.nodeId,
        rec.nodeCertPem,
        rec.fingerprint,
        events,
      );
      if (events.length < AUDIT_PAGE_SIZE || appended === 0) {
        return;
      }
    }
  }

  private requireRecord(nodeId: string): StoredNodeRecord {
    const rec = this.records.get(nodeId);
    if (!rec) {
      throw new Error(`Execution node not found: ${nodeId}`);
    }
    if (!rec.endpoint) {
      throw new Error(`Execution node ${nodeId} has no reachable endpoint`);
    }
    return rec;
  }

  private targetFor(rec: StoredNodeRecord): NodeTargetConfig {
    return {
      endpoint: rec.endpoint,
      expectedFingerprint: rec.fingerprint,
    };
  }

  private save(): Promise<void> {
    const write = () =>
      atomicWritePrivateFile(
        this.nodesFile,
        `${JSON.stringify(Array.from(this.records.values()), null, 2)}\n`,
      );
    const next = this.saveQueue.then(write, write);
    this.saveQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
