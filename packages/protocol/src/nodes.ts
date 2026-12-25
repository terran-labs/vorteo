import { z } from "zod";

export const NodeExecutionProfileSchema = z.enum([
  "full-user",
  "scoped-user",
  "multi-tenant-system",
]);
export type NodeExecutionProfile = z.infer<typeof NodeExecutionProfileSchema>;

export const NodeAuditModeSchema = z.enum(["strict", "buffered"]);
export type NodeAuditMode = z.infer<typeof NodeAuditModeSchema>;

export const NodePrioritySchema = z.enum(["urgent", "normal", "background"]);
export type NodePriority = z.infer<typeof NodePrioritySchema>;

export const NodeDirectionSchema = z.enum(["inbound", "outbound", "both"]);
export type NodeDirection = z.infer<typeof NodeDirectionSchema>;

export const NodeStatusSchema = z.enum(["online", "offline", "connecting", "revoked", "error"]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const NodePressureLevelSchema = z.enum(["green", "degraded", "critical"]);
export type NodePressureLevel = z.infer<typeof NodePressureLevelSchema>;

export const NodeTelemetrySchema = z.object({
  cpuCores: z.number(),
  load1: z.number(),
  load5: z.number(),
  totalMemoryMiB: z.number(),
  freeMemoryMiB: z.number(),
  reservedMemoryMiB: z.number(),
  availableMemoryMiB: z.number(),
  diskFreeBytes: z.number(),
  minFreeDiskBytes: z.number().optional(),
  diskTotalBytes: z.number().optional(),
  maxMemoryPercent: z.number().optional(),
  maxCpuPercent: z.number().optional(),
  maxDiskPercent: z.number().optional(),
  gpuDescription: z.string().optional(),
  pressure: NodePressureLevelSchema,
  vmPressure: NodePressureLevelSchema.optional(),
  governor: z.string().optional(),
  ladderRung: z.number(),
  activeJobs: z.number(),
  queuedJobs: z.number(),
});
export type NodeTelemetry = z.infer<typeof NodeTelemetrySchema>;

/**
 * How long an account's own shell takes to open, with its start-up files and without them.
 * `warning` is set only when those files make it slow.
 */
export const ShellStartSchema = z.object({
  shell: z.string(),
  startMs: z.number(),
  bareMs: z.number().optional(),
  timedOut: z.boolean().optional(),
  /** File, line number and tool; never the line itself. */
  causes: z.array(z.string()).optional(),
  warning: z.string().optional(),
  /** Unix seconds. */
  measuredAt: z.number(),
});
export type ShellStart = z.infer<typeof ShellStartSchema>;

// COMPAT(hostTelemetry): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
export const HostTelemetrySchema = z.object({
  cpuCores: z.number(),
  load1: z.number(),
  load5: z.number(),
  totalMemoryMiB: z.number(),
  availableMemoryMiB: z.number(),
  diskFreeBytes: z.number(),
  // COMPAT(shellStart): added 2026-12-24. Absent from older daemons and until the first measurement.
  shellStart: ShellStartSchema.optional(),
});
export type HostTelemetry = z.infer<typeof HostTelemetrySchema>;

export const NodeQueueStatsSchema = z.object({
  completed1h: z.number(),
  memGiBCompleted1h: z.number(),
  medianRunSec24h: z.number(),
  p90RunSec24h: z.number(),
  totalQueued: z.number(),
});
export type NodeQueueStats = z.infer<typeof NodeQueueStatsSchema>;

export const NodeFairShareSchema = z.object({
  tenant: z.string(),
  shareFraction: z.number(),
  decayedUsage: z.number(),
  activeJobs: z.number(),
  queuedJobs: z.number(),
  borrowedJobs: z.number(),
  pausedJobs: z.number(),
  diskUsedBytes: z.number().optional(),
  diskQuotaBytes: z.number().optional(),
});
export type NodeFairShare = z.infer<typeof NodeFairShareSchema>;

export const NodePowerSchema = z.object({
  source: z.enum(["ac", "battery", "unknown"]),
  chargeState: z.enum(["charging", "not_charging", "charged", "discharging"]).optional(),
  batteryPercent: z.number().int().min(0).max(100).optional(),
  batteryPaused: z.boolean(),
});

export const NodeDesktopInfoSchema = z.object({
  running: z.boolean(),
  driverVersion: z.string().optional(),
  controllerHostId: z.string().optional(),
  tools: z.array(z.string()).optional(),
});
export type NodeDesktopInfo = z.infer<typeof NodeDesktopInfoSchema>;

// COMPAT(nodeHostUpdate): added in 26.12.2405, remove after 2027-06-24 once daemon floor >= 26.12.2405.
/** Present while a Node is behind the Node release its Host ships, saying why. */
export const NodeHostUpdateSchema = z.object({
  version: z.string(),
  // An open string: a newer Host may name a reason this client does not know.
  state: z.string(),
  since: z.string(),
  error: z.string().optional(),
});
export type NodeHostUpdate = z.infer<typeof NodeHostUpdateSchema>;

export const NodeSummarySchema = z.object({
  nodeId: z.string(),
  label: z.string(),
  endpoint: z.string(),
  direction: NodeDirectionSchema,
  fingerprint: z.string(),
  profile: NodeExecutionProfileSchema,
  auditMode: NodeAuditModeSchema,
  os: z.string(),
  arch: z.string(),
  version: z.string(),
  channel: z.string(),
  wireVersion: z.number(),
  status: NodeStatusSchema,
  capabilities: z.array(z.string()),
  allowedRoots: z.array(z.string()).optional(),
  defaultRoot: z.string().optional(),
  toolchains: z.record(z.string(), z.string()).optional(),
  telemetry: NodeTelemetrySchema.optional(),
  power: NodePowerSchema.optional(),
  fairShare: NodeFairShareSchema.optional(),
  queueStats: NodeQueueStatsSchema.optional(),
  auditHeadSeq: z.number(),
  auditHeadId: z.string().optional(),
  draining: z.boolean(),
  // COMPAT(executionNodeUpdate): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
  updateState: z.string().optional(),
  updateError: z.string().optional(),
  hostUpdate: NodeHostUpdateSchema.optional(),
  tailscaleWarning: z.string().optional(),
  // COMPAT(shellStart): added 2026-12-24. Absent when the node's software or this daemon is older.
  shellStart: ShellStartSchema.optional(),
  desktop: NodeDesktopInfoSchema.optional(),
  lastSeenAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type NodeSummary = z.infer<typeof NodeSummarySchema>;

export const NodePairingOfferSchema = z.object({
  token: z.string(),
  command: z.string(),
  hostId: z.string(),
  hostLabel: z.string(),
  hostFingerprint: z.string(),
  expiresAt: z.string(),
});
export type NodePairingOffer = z.infer<typeof NodePairingOfferSchema>;

export const NODE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export const NodeRegisterInputSchema = z.object({
  nodeId: z
    .string()
    .regex(
      NODE_ID_REGEX,
      "nodeId must start with an alphanumeric character and contain only letters, digits, '.', '_', or '-' (max 96 chars)",
    )
    .optional(),
  label: z.string().min(1).max(128),
  endpoint: z.string().max(512),
  nodeCertPem: z.string().min(32).max(16384),
  direction: NodeDirectionSchema.optional(),
  profile: NodeExecutionProfileSchema.optional(),
  allowedRoots: z.array(z.string().max(1024)).optional(),
  defaultRoot: z.string().max(1024).optional(),
  // COMPAT(executionNodesLiveAttach): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500. Explicit confirmation to replace an existing nodeId's certificate fingerprint.
  replaceExisting: z.boolean().optional(),
});
export type NodeRegisterInput = z.infer<typeof NodeRegisterInputSchema>;

export const NodeAuditEntrySchema = z.object({
  seq: z.number(),
  prev: z.string(),
  bootId: z.string(),
  nodeId: z.string(),
  nodeFp: z.string(),
  ts: z.number(),
  action: z.string(),
  decision: z.string(),
  reason: z.string().optional(),
  tenant: z.string().optional(),
  workspaceId: z.string().optional(),
  agentId: z.string().optional(),
  threadId: z.string().optional(),
  jobId: z.string().optional(),
  transferId: z.string().optional(),
  path: z.string().optional(),
  commandSummary: z.string().optional(),
  exitCode: z.number().optional(),
  bytes: z.number().optional(),
  sha256: z.string().optional(),
});
export type NodeAuditEntry = z.infer<typeof NodeAuditEntrySchema>;

// Dotted RPC requests
export const NodesListRequestSchema = z.object({
  type: z.literal("nodes.list.request"),
  requestId: z.string(),
});

export const NodesPairCreateRequestSchema = z.object({
  type: z.literal("nodes.pair.create.request"),
  requestId: z.string(),
  hostEndpoint: z.string().max(512).optional(),
  direction: NodeDirectionSchema.optional(),
  ttlMinutes: z.number().int().min(1).max(120).optional(),
});

export const NodesRegisterRequestSchema = z.object({
  type: z.literal("nodes.register.request"),
  requestId: z.string(),
  input: NodeRegisterInputSchema,
});

export const NodesRemoveRequestSchema = z.object({
  type: z.literal("nodes.remove.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128),
});

export const NodesRefreshRequestSchema = z.object({
  type: z.literal("nodes.refresh.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128).optional(),
});

export const NodesAuditListRequestSchema = z.object({
  type: z.literal("nodes.audit.list.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(500).optional(),
});

export const NodesDrainRequestSchema = z.object({
  type: z.literal("nodes.drain.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128),
  draining: z.boolean(),
});

export const NodeUpdateResultSchema = z.object({
  accepted: z.boolean(),
  status: z.string(),
  currentVersion: z.string(),
  targetVersion: z.string().optional(),
  channel: z.string().optional(),
  message: z.string().optional(),
});
export type NodeUpdateResult = z.infer<typeof NodeUpdateResultSchema>;

export const NodesUpdateRequestSchema = z.object({
  type: z.literal("nodes.update.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128),
  tag: z.string().max(128).optional(),
  channel: z.enum(["beta", "stable"]).optional(),
  dryRun: z.boolean().optional(),
});

// COMPAT(executionNodeRename): added in 26.12.2401, remove after 2027-06-24 once daemon floor >= 26.12.2401.
// Changes the name this Host shows for a linked Node. The node id and pinned certificate
// fingerprint are not part of the request and never change.
export const NodesRenameRequestSchema = z.object({
  type: z.literal("nodes.rename.request"),
  requestId: z.string(),
  nodeId: z.string().min(1).max(128),
  label: z.string().min(1).max(128),
});

// Dotted RPC responses
export const NodesListResponseSchema = z.object({
  type: z.literal("nodes.list.response"),
  payload: z.object({
    requestId: z.string(),
    nodes: z.array(NodeSummarySchema),
    // COMPAT(hostTelemetry): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
    hostTelemetry: HostTelemetrySchema.optional(),
  }),
});

export const NodesPairCreateResponseSchema = z.object({
  type: z.literal("nodes.pair.create.response"),
  payload: z.object({
    requestId: z.string(),
    offer: NodePairingOfferSchema,
  }),
});

export const NodesRegisterResponseSchema = z.object({
  type: z.literal("nodes.register.response"),
  payload: z.object({
    requestId: z.string(),
    node: NodeSummarySchema,
  }),
});

export const NodesRemoveResponseSchema = z.object({
  type: z.literal("nodes.remove.response"),
  payload: z.object({
    requestId: z.string(),
    nodeId: z.string(),
  }),
});

export const NodesRefreshResponseSchema = z.object({
  type: z.literal("nodes.refresh.response"),
  payload: z.object({
    requestId: z.string(),
    nodes: z.array(NodeSummarySchema),
    // COMPAT(hostTelemetry): added in 26.12.1500, remove after 2027-06-15 once daemon floor >= 26.12.1500.
    hostTelemetry: HostTelemetrySchema.optional(),
  }),
});

export const NodesAuditListResponseSchema = z.object({
  type: z.literal("nodes.audit.list.response"),
  payload: z.object({
    requestId: z.string(),
    nodeId: z.string(),
    verified: z.boolean(),
    headSeq: z.number(),
    headId: z.string().nullable(),
    entries: z.array(NodeAuditEntrySchema),
    error: z.string().nullable(),
  }),
});

export const NodesDrainResponseSchema = z.object({
  type: z.literal("nodes.drain.response"),
  payload: z.object({
    requestId: z.string(),
    node: NodeSummarySchema,
  }),
});

export const NodesUpdateResponseSchema = z.object({
  type: z.literal("nodes.update.response"),
  payload: z.object({
    requestId: z.string(),
    result: NodeUpdateResultSchema,
    node: NodeSummarySchema,
  }),
});

// COMPAT(executionNodeRename): added in 26.12.2401, remove after 2027-06-24 once daemon floor >= 26.12.2401.
export const NodesRenameResponseSchema = z.object({
  type: z.literal("nodes.rename.response"),
  payload: z.object({
    requestId: z.string(),
    node: NodeSummarySchema,
  }),
});
