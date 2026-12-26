import { turnOffHistoryLookups } from "./history/access.js";
import {
  blockedReviewDue,
  blockedReviewsUsed,
  BLOCKED_REVIEW_DELAYS_MS,
} from "./task-checklist/blocked-review.js";
import {
  AgentJournalEntrySchema,
  AppendJournalSchema,
  type AgentJournalEntry,
  type AppendJournalInput,
} from "@getpaseo/protocol/agent-journal";
import { JournalError } from "./journal/model.js";
import {
  AgentQuestionSchema,
  type AgentQuestion,
  type QuestionMutation,
} from "@getpaseo/protocol/agent-questions";
import {
  answerQuestion,
  escalateQuestion,
  markAnswerDelivered,
  reopenUndeliveredAnswer,
  markOwnerReminded,
  markDefaultNotice,
  mutateQuestions,
  QuestionError,
  resolveQuestionBySupervisor,
  setQuestionPostponed,
  type AnsweredQuestions,
  type DefaultNotice,
  type DefaultNoticeMark,
  type EscalateQuestionInput,
  type EscalatedQuestions,
  type InitialQuestionRouting,
  type PostponeQuestionInput,
  type PostponedQuestions,
  type OwnerAnswerInput,
  type SupervisorAnswerInput,
} from "./questions/model.js";
import { ChecklistWakeConditionSchema } from "@getpaseo/protocol/task-checklist";
import {
  AgentTaskItemSchema,
  ForwardedGovernanceSchema,
  type ForwardedGovernance,
} from "@getpaseo/protocol/messages";
import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import {
  mutateChecklist,
  mergeProviderChecklist,
  ChecklistError,
  batchChecklistError,
  isChecklistBatch,
  type ChecklistMutation,
  type ChecklistMutationInput,
} from "./task-checklist/model.js";
import { SkillSnapshotSchema } from "@getpaseo/protocol/skill-library";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Logger } from "pino";
import { QueueGoalHoldSchema, type QueueGoalHold } from "../message-queue/goal-hold.js";
import { ProfileSwitchRecordSchema } from "./profile-switch/history.js";
import {
  LEAD_LAUNCH_EXPIRED_ANSWER,
  LEAD_LAUNCH_EXPIRY_ACTOR,
  leadLaunchExpired,
  claimLeadLaunch,
  LeadLaunchError,
  LeadLaunchRecordSchema,
  type LeadLaunchRecord,
} from "./lead-launch/model.js";
import { SwitchHistoryStore } from "./profile-switch/history-store.js";

import { writeFileAtomic, writeJsonFileAtomic } from "../atomic-file.js";
import { AgentFeatureSchema, AgentStatusSchema } from "../messages.js";
import { toStoredAgentRecord } from "./agent-projections.js";
import type { ManagedAgent } from "./agent-manager.js";
import type { AgentSessionConfig, ImportHoldLifted, ImportHoldRefusal } from "./agent-sdk-types.js";
import { withHeldRefusal } from "./import-hold.js";
import { AgentProfileLaunchSchema } from "@getpaseo/protocol/messages";
import {
  QuotaReserveConfigSchema,
  parseQuotaReservePolicy,
  type QuotaReserveConfig,
} from "@getpaseo/protocol/quota-reserve";
import { UsageLimitHoldSchema } from "@getpaseo/protocol/usage-limit";
import { AgentOwnerSchema, daemonExecutionKey, type DaemonAgentOwner } from "./agent-owner.js";

/** Where a thread brought in from a folder came from (folder import). */
const IMPORT_ORIGIN_SCHEMA = z.object({
  source: z.string().max(255),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  runId: z.string().max(64),
});

const SERIALIZABLE_CONFIG_SCHEMA = z
  .object({
    controllerExecutionId: z.string().uuid().optional(),
    modeId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    defaultModelId: z.string().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    featureValues: z.record(z.string(), z.unknown()).nullable().optional(),
    providerOptions: z.record(z.string(), z.unknown()).nullable().optional(),
    toolPolicy: z
      .object({
        preapproved: z.array(
          z.object({ kind: z.literal("mcp"), server: z.string(), tool: z.string() }).strict(),
        ),
      })
      .strict()
      .nullable()
      .optional(),
    systemPrompt: z.string().nullable().optional(),
    profileLaunch: AgentProfileLaunchSchema.optional(),
    skillSnapshot: SkillSnapshotSchema.optional(),
    quotaPausedAt: z.string().optional(),
    quotaResetAt: z.string().optional(),
    usageLimitHold: UsageLimitHoldSchema.optional(),
    quotaReserve: QuotaReserveConfigSchema.optional(),
    mcpServers: z.record(z.string(), z.any()).nullable().optional(),
    toolAccess: z.literal("none").optional(),
    factoryCodexBoundary: z.enum(["checkout-write", "no-tool-effects"]).optional(),
    importHold: z
      .object({
        since: z.string(),
        modeId: z.string(),
        origin: IMPORT_ORIGIN_SCHEMA.optional(),
        // The refusal counts must survive a restart. No length limit here: the writer caps the
        // list, and a record that failed to parse would lose the whole thread, not just a line.
        refused: z
          .array(
            z.object({
              kind: z.enum(["thread", "schedule", "worker"]),
              id: z.string(),
              from: z.string(),
              count: z.number().int().positive(),
            }),
          )
          .optional(),
        refusedOthers: z.number().int().nonnegative().optional(),
      })
      .optional(),
    importHoldLifted: z
      .object({ since: z.string(), at: z.string(), origin: IMPORT_ORIGIN_SCHEMA.optional() })
      .optional(),
    deleteCheckOff: z
      .object({ threadId: z.string(), at: z.string(), ended: z.boolean().optional() })
      .optional(),
    factoryReviewHead: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .optional(),
    nodePolicy: z.object({ independent: z.boolean(), shareWithWorkers: z.boolean() }).optional(),
    nodeSelectionAtCreate: z.literal(true).optional(),
    attachedNodeIds: z.array(z.string().min(1)).optional(),
    attachedNodeFingerprints: z.record(z.string(), z.string().min(1)).optional(),
    primaryNodeId: z.string().min(1).optional(),
    hostExcluded: z.boolean().optional(),
  })
  .nullable()
  .optional();

const PERSISTENCE_HANDLE_SCHEMA = z
  .object({
    provider: z.string(),
    sessionId: z.string(),
    nativeHandle: z.any().optional(),
    metadata: z.record(z.string(), z.any()).optional(),
  })
  .nullable()
  .optional();

export const GoalSubmissionSchema = z.object({
  text: z.string(),
  clientMessageId: z.string(),
  messageId: z.string().optional(),
  timestamp: z.string(),
});
export type GoalSubmission = z.infer<typeof GoalSubmissionSchema>;

/** Daemon-owned generation and admission receipt, never editable task metadata. */
const ChecklistWakeGenerationSchema = z.object({
  taskId: z.string(),
  generation: z.string().uuid(),
  condition: ChecklistWakeConditionSchema,
  armedAt: z.string().datetime(),
  claim: z.object({ id: z.string().uuid(), at: z.string().datetime() }).optional(),
  unavailable: z
    .object({ reason: z.string(), at: z.string().datetime(), cwd: z.string() })
    .optional(),
  suppression: z
    .object({
      reason: z.string(),
      at: z.string().datetime(),
      serverId: z.string(),
      agentId: z.string(),
    })
    .optional(),
});
export type ChecklistWakeGeneration = z.infer<typeof ChecklistWakeGenerationSchema>;

const WorkerGovernanceSchema = ForwardedGovernanceSchema.extend({
  accountChoice: z.object({ provider: z.string(), reason: z.string() }).optional(),
});
export type WorkerGovernance = z.infer<typeof WorkerGovernanceSchema>;

const STORED_AGENT_SCHEMA = z.object({
  journal: z.array(AgentJournalEntrySchema).optional(),
  questions: z.array(AgentQuestionSchema).optional(),
  // Daemon-owned launch records behind confirmation questions; written only with questions.
  leadLaunches: z.array(LeadLaunchRecordSchema).optional(),
  // Daemon-owned and write-once (#360 C2): the governance a Host forwarded with this thread's
  // creation. Only recordForwardedGovernance sets it; every other write keeps the stored value.
  forwardedGovernance: ForwardedGovernanceSchema.optional(),
  factoryRunnerProjectId: z.string().min(1).optional(),
  factoryPrivateAcceptance: z.literal(true).optional(),
  factoryAcceptanceReply: z.string().max(65536).optional(),
  factoryAcceptanceReplySeq: z.number().int().nonnegative().optional(),
  workerGovernance: WorkerGovernanceSchema.optional(),
  tasks: z.array(AgentTaskItemSchema).optional(),
  checklistWakeGenerations: z.array(ChecklistWakeGenerationSchema).optional(),
  goalSubmissions: z.array(GoalSubmissionSchema).optional(),
  profileSwitches: z.array(ProfileSwitchRecordSchema).optional(),
  // Discovery hint only. Admission always re-reads the native goal.
  blockedGoalReviewNeeded: z.boolean().optional(),
  queueGoalHold: QueueGoalHoldSchema.optional(),
  // When someone stopped this thread. The next turn clears it.
  manuallyStoppedAt: z.string().datetime().optional(),
  id: z.string(),
  provider: z.string(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastActivityAt: z.string().optional(),
  providerLimitReviewAt: z.string().datetime().optional(),
  lastBlockedReviewAt: z.string().datetime().optional(),
  // Reviews spent in the current blocked stretch; see blockedReviewsUsed.
  blockedReviewCount: z.number().int().nonnegative().optional(),
  lastUserMessageAt: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  lastStatus: AgentStatusSchema.default("closed"),
  resumeOnStartup: z.boolean().optional(),
  lastModeId: z.string().nullable().optional(),
  config: SERIALIZABLE_CONFIG_SCHEMA,
  launchEnv: z.record(z.string(), z.string()).optional(),
  runtimeInfo: z
    .object({
      provider: z.string(),
      sessionId: z.string().nullable(),
      model: z.string().nullable().optional(),
      thinkingOptionId: z.string().nullable().optional(),
      modeId: z.string().nullable().optional(),
      extra: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  features: z.array(AgentFeatureSchema).optional(),
  persistence: PERSISTENCE_HANDLE_SCHEMA,
  lastError: z.string().nullable().optional(),
  /**
   * The last reported usage, kept so the Context window card survives a daemon restart. Written
   * with the record's other changes, not on every streamed update, so it can trail the live value.
   */
  lastUsage: z.record(z.string(), z.number()).optional(),
  /**
   * When the owner last answered an approval here, or a client that may be the owner's did. Never an
   * agent's tool. Absent for one answered before this was kept.
   */
  ownerAnsweredPermissionAt: z.string().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  attentionTimestamp: z.string().nullable().optional(),
  /** Somebody marked the result unread. Counts only while `requiresAttention` is true. */
  markedUnread: z.boolean().optional(),
  internal: z.boolean().optional(),
  archivedAt: z.string().nullable().optional(),
  owner: AgentOwnerSchema.optional(),
  // The creating agent, set by the daemon at creation. Absent for a thread nobody created and
  // for threads created before it existed; their approvals go to the owner.
  createdByAgentId: z.string().nullable().optional(),
  // What the thread list says about this thread's latest stop. Only updateStopFacts writes
  // them; every other write keeps the stored values.
  // `stopSeenByParentId` names the starter the two times are about; they count only while it is
  // still the thread's parent, so a detached or re-parented thread needs no clean-up.
  stopSeenByParentId: z.string().optional(),
  stopSeenByParentAt: z.string().optional(),
  stopHandledByParentAt: z.string().optional(),
  resultSummary: z.string().optional(),
  // The thread's `updatedAt` when it last left a stop: a turn began, a start failed, or its
  // conversation was rewound. A report describing an older state is about an earlier stop.
  // Never sent to clients.
  stopFactsResetAt: z.string().optional(),
});

const STOP_FACT_KEYS = [
  "stopSeenByParentId",
  "stopSeenByParentAt",
  "stopHandledByParentAt",
  "resultSummary",
  "stopFactsResetAt",
] as const;

/** A thread's stop facts; a null value clears the stored one. */
export type StopFactsPatch = Partial<Record<(typeof STOP_FACT_KEYS)[number], string | null>>;

export type SerializableAgentConfig = Pick<
  AgentSessionConfig,
  | "controllerExecutionId"
  | "modeId"
  | "model"
  | "defaultModelId"
  | "thinkingOptionId"
  | "featureValues"
  | "providerOptions"
  | "toolPolicy"
  | "systemPrompt"
  | "profileLaunch"
  | "skillSnapshot"
  | "quotaPausedAt"
  | "quotaResetAt"
  | "usageLimitHold"
  | "quotaReserve"
  | "mcpServers"
  | "toolAccess"
  | "factoryReviewHead"
  | "factoryCodexBoundary"
  | "nodePolicy"
  | "nodeSelectionAtCreate"
  | "attachedNodeIds"
  | "attachedNodeFingerprints"
  | "primaryNodeId"
  | "hostExcluded"
  | "importHold"
  | "importHoldLifted"
  | "deleteCheckOff"
>;

export type StoredAgentRecord = z.infer<typeof STORED_AGENT_SCHEMA>;
export function parseStoredAgentRecord(value: unknown): StoredAgentRecord {
  const record = STORED_AGENT_SCHEMA.parse(value);
  if (record.config?.quotaReserve) {
    parseQuotaReservePolicy(record.config.quotaReserve.policy);
  }
  return record;
}

export class AgentStorage {
  private cache: Map<string, StoredAgentRecord> = new Map();
  private pathById: Map<string, string> = new Map();
  private pathsById: Map<string, Set<string>> = new Map();
  private pendingWrites: Map<string, Promise<void>> = new Map();
  private deleting: Set<string> = new Set();
  private daemonAgentIdsByExecution: Map<string, string> = new Map();
  private daemonExecutionKeysByAgentId: Map<string, string> = new Map();
  // Entries already durable in each agent's journal sidecar. Journals are append-only.
  private persistedJournalLength: Map<string, number> = new Map();
  /**
   * Digest of each record as this process last wrote it (storedRecordDigest). The cached record
   * shares nested objects with the live thread, so an in-place edit would change both; the digest
   * keeps what was actually written.
   */
  private writtenRecordDigests: Map<string, string> = new Map();
  // Agents whose journal cannot be migrated safely this run: the journal file could not be
  // read, a corrupt file could not be preserved, or inline entries conflict with it. Each
  // maps to the inline journal loaded from the record, which record writes keep verbatim.
  // Appends are refused and the journal file is never written until a later load succeeds.
  private unavailableJournals: Map<string, AgentJournalEntry[] | undefined> = new Map();
  private loaded = false;
  /** A record or a folder of records was there and could not be read. */
  private recordsMissing = false;
  private readonly savedListeners = new Set<(agentId: string) => void>();
  private baseDir: string;
  private loadPromise: Promise<StoredAgentRecord[]> | null = null;
  private logger: Logger;

  constructor(
    baseDir: string,
    logger: Logger,
    private readonly writeRecordFile: typeof writeFileAtomic = writeFileAtomic,
  ) {
    this.baseDir = baseDir;
    this.logger = logger.child({ module: "agent", component: "agent-storage" });
    this.switchHistory = new SwitchHistoryStore({
      directory: (agentId) => this.switchHistoryDir(agentId),
      logger: this.logger,
    });
  }

  /** Retained history from before each profile switch, stored as streamed segments. */
  readonly switchHistory: SwitchHistoryStore;

  async initialize(): Promise<void> {
    await this.load();
  }

  async list(): Promise<StoredAgentRecord[]> {
    await this.load();
    return Array.from(this.cache.values());
  }

  /** What `list` returns, without waiting. Empty until the records are loaded. */
  loadedRecords(): StoredAgentRecord[] {
    return Array.from(this.cache.values());
  }

  /** Told of every saved record, once `getLoadedRecord` answers with it. */
  onRecordSaved(listener: (agentId: string) => void): () => void {
    this.savedListeners.add(listener);
    return () => this.savedListeners.delete(listener);
  }

  /** False when a record could not be read, so nobody knows what it says. */
  hasEveryRecord(): boolean {
    return this.loaded && !this.recordsMissing;
  }

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    await this.load();
    return this.getLoadedRecord(agentId);
  }

  /** Read a snapshot after operations already queued for this thread. */
  async readQueued(agentId: string): Promise<StoredAgentRecord | null> {
    await this.load();
    return this.enqueueAgentOperation(agentId, () => {
      if (this.deleting.has(agentId)) return null;
      const record = this.getLoadedRecord(agentId);
      return record ? structuredClone(record) : null;
    });
  }

  // Synchronous admission must consult the initialized store without yielding
  // between checking a supervisor's stop state and admitting its worker.
  getLoadedRecord(agentId: string): StoredAgentRecord | null {
    if (!this.loaded) throw new Error("Agent storage has not been initialized.");
    return this.cache.get(agentId) ?? null;
  }

  async listByProviderSession(
    provider: string,
    providerHandleId: string,
  ): Promise<StoredAgentRecord[]> {
    await this.load();
    return Array.from(this.cache.values()).filter(
      (record) =>
        record.persistence?.provider === provider &&
        (record.persistence.sessionId === providerHandleId ||
          record.persistence.nativeHandle === providerHandleId),
    );
  }

  async listByWorkspace(workspaceId: string): Promise<StoredAgentRecord[]> {
    await this.load();
    return Array.from(this.cache.values()).filter((record) => record.workspaceId === workspaceId);
  }

  async findByDaemonExecution(owner: DaemonAgentOwner): Promise<StoredAgentRecord | null> {
    await this.load();
    const agentId = this.daemonAgentIdsByExecution.get(daemonExecutionKey(owner));
    return agentId ? (this.cache.get(agentId) ?? null) : null;
  }

  // Outside baseDir, whose subdirectories are scanned as agent records.
  private switchHistoryDir(agentId: string): string {
    return path.join(path.dirname(this.baseDir), "agent-switch-history", agentId);
  }

  // The journal lives in a sidecar so frequent snapshot writes do not reserialize
  // it; it is rewritten only when an entry is appended. Older daemons ignore the
  // sidecar, so after a rollback the journal looks empty until the next upgrade.
  // Entries an older daemon appends inline are merged on load when their IDs are new;
  // an inline entry reusing an ID with different content blocks migration instead, and
  // both copies stay on disk for manual reconciliation.
  private journalPath(agentId: string): string {
    return path.join(
      path.dirname(this.baseDir),
      "agent-journals",
      `${encodeURIComponent(agentId)}.json`,
    );
  }

  private async readJournalSidecar(agentId: string): Promise<AgentJournalEntry[] | null> {
    let content: string;
    try {
      content = await fs.readFile(this.journalPath(agentId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      return z.array(AgentJournalEntrySchema).parse(JSON.parse(content));
    } catch (error) {
      throw new CorruptJournalError(error);
    }
  }

  private async attachJournal(record: StoredAgentRecord): Promise<StoredAgentRecord> {
    let sidecar: AgentJournalEntry[] | null;
    try {
      sidecar = await this.readJournalSidecar(record.id);
    } catch (error) {
      if (!(error instanceof CorruptJournalError)) {
        this.unavailableJournals.set(record.id, record.journal);
        this.logger.error(
          { err: error, agentId: record.id, filePath: this.journalPath(record.id) },
          "Agent journal could not be read; appends are refused until the daemon reloads it",
        );
        return record;
      }
      // Only fall back to the inline journal once the corrupt bytes are preserved
      // elsewhere; otherwise a later save would replace them.
      const preservedPath = await this.preserveCorruptJournal(record.id);
      if (preservedPath === null) {
        this.unavailableJournals.set(record.id, record.journal);
        this.logger.error(
          { err: error, agentId: record.id, filePath: this.journalPath(record.id) },
          "Corrupt agent journal could not be preserved; it is left in place and appends are refused",
        );
        return record;
      }
      this.logger.error(
        { err: error, agentId: record.id, preservedPath },
        "Ignoring corrupt agent journal; it was preserved and the inline journal is used instead",
      );
      return record;
    }
    if (!sidecar) return record;
    this.persistedJournalLength.set(record.id, sidecar.length);
    const known = new Map(sidecar.map((entry) => [entry.id, entry]));
    const journal = [...sidecar];
    const conflicts: string[] = [];
    for (const entry of record.journal ?? []) {
      const existing = known.get(entry.id);
      if (existing) {
        // The same entry retried, or already migrated: append order and timestamps may
        // differ, but the owner-visible payload must match.
        if (!sameJournalPayload(existing, entry)) conflicts.push(entry.id);
        continue;
      }
      // Entries an older daemon appended inline restart at sequence 1; renumber them
      // after the journal file so sequences stay unique and ordered.
      const merged = { ...entry, sequence: journal.length + 1 };
      known.set(entry.id, merged);
      journal.push(merged);
    }
    if (conflicts.length > 0) {
      this.unavailableJournals.set(record.id, record.journal);
      this.logger.error(
        {
          agentId: record.id,
          conflictingEntryIds: conflicts,
          filePath: this.journalPath(record.id),
        },
        "Inline journal entries reuse IDs with different content; both copies are kept and appends are refused",
      );
    }
    return { ...record, journal: journal.length > 0 ? journal : record.journal };
  }

  /** Moves a corrupt journal file to a fresh name. Returns null unless it is fully moved. */
  private async preserveCorruptJournal(agentId: string): Promise<string | null> {
    const filePath = this.journalPath(agentId);
    const preservedPath = `${filePath}.unreadable-${Date.now()}-${randomUUID()}`;
    try {
      // A hard link refuses an existing destination, unlike rename, which would replace it.
      await fs.link(filePath, preservedPath);
      await fs.unlink(filePath);
      return preservedPath;
    } catch (error) {
      this.logger.error(
        { err: error, agentId, filePath, preservedPath },
        "Journal preservation failed",
      );
      return null;
    }
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    await this.load();
    await this.queueRecordWrite(record);
  }

  /** Decide against the latest queued record so a detach or re-pin always wins. */
  async pinAttachedNode(
    agentId: string,
    nodeId: string,
    fingerprint: string,
  ): Promise<{ fingerprint: string; created: boolean }> {
    await this.load();
    let result: { fingerprint: string; created: boolean } | undefined;
    await this.queueRecordMutation(agentId, (current) => {
      if (!current?.config?.attachedNodeIds?.includes(nodeId)) return null;
      const pins = current.config.attachedNodeFingerprints;
      const existing = pins?.[nodeId];
      if (existing) {
        result = { fingerprint: existing, created: false };
        return null;
      }
      result = { fingerprint, created: true };
      return {
        ...current,
        config: { ...current.config, attachedNodeFingerprints: { ...pins, [nodeId]: fingerprint } },
        updatedAt: new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString(),
      };
    });
    if (!result) throw new Error(`Node "${nodeId}" is no longer attached to thread ${agentId}.`);
    return result;
  }

  /** Recovery owns only its intent/status fields. Changed custody cancels this attempt. */
  async updateRestartRecovery(
    expected: StoredAgentRecord,
    update: { resumeOnStartup: boolean; lastStatus?: StoredAgentRecord["lastStatus"] },
  ): Promise<StoredAgentRecord | null> {
    const captured = structuredClone(expected);
    await this.load();
    let committed: StoredAgentRecord | null = null;
    await this.queueRecordMutation(captured.id, (current) => {
      if (!current || !isDeepStrictEqual(current, captured)) return null;
      committed = { ...current, resumeOnStartup: update.resumeOnStartup };
      if (update.lastStatus !== undefined) committed.lastStatus = update.lastStatus;
      return committed;
    });
    return committed ? structuredClone(committed) : null;
  }

  /**
   * Points the thread at a copied native session, only while it still uses `expectedSessionId`.
   * Only the saved session changes, so anything saved while the copy was made is kept.
   */
  async replaceNativeSession(
    agentId: string,
    expectedSessionId: string,
    persistence: NonNullable<StoredAgentRecord["persistence"]>,
  ): Promise<boolean> {
    await this.load();
    let replaced = false;
    await this.queueRecordMutation(agentId, (current) => {
      if (!current || current.persistence?.sessionId !== expectedSessionId) return null;
      replaced = true;
      return { ...current, persistence, updatedAt: new Date().toISOString() };
    });
    return replaced;
  }

  /** Turns history lookups off for a stored thread, applied to the record current at write time. */
  async turnOffHistoryLookups(agentId: string, at: string): Promise<StoredAgentRecord> {
    await this.load();
    let committed: StoredAgentRecord | null = null;
    await this.queueRecordMutation(agentId, (current) => {
      if (!current) return null;
      committed = {
        ...current,
        profileSwitches: turnOffHistoryLookups(current.profileSwitches ?? [], at),
        updatedAt: new Date().toISOString(),
      };
      return committed;
    });
    if (!committed) throw new Error(`Agent not found: ${agentId}`);
    return structuredClone(committed);
  }

  /** Counts one refused message on a saved thread that is held; true when it was held. */
  async recordHeldRefusal(
    agentId: string,
    sender: Omit<ImportHoldRefusal, "count">,
  ): Promise<boolean> {
    await this.load();
    let held = false;
    await this.queueRecordMutation(agentId, (record) => {
      const hold = record?.config?.importHold;
      if (!record?.config || !hold) return null;
      held = true;
      return { ...record, config: { ...record.config, importHold: withHeldRefusal(hold, sender) } };
    });
    return held;
  }

  /** Clears an active import hold on a saved thread without loading its provider session. */
  async liftImportHold(
    agentId: string,
    lifted: ImportHoldLifted,
  ): Promise<StoredAgentRecord | null> {
    await this.load();
    let committed: StoredAgentRecord | null = null;
    await this.queueRecordMutation(agentId, (record) => {
      if (!record?.config?.importHold) return null;
      const config = { ...record.config, importHoldLifted: lifted };
      delete config.importHold;
      committed = { ...record, config, updatedAt: new Date().toISOString() };
      return committed;
    });
    return committed ? structuredClone(committed) : null;
  }

  async updateQueueGoalHold(
    agentId: string,
    queueGoalHold: QueueGoalHold | undefined,
  ): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agentId, (record) =>
      record ? { ...record, queueGoalHold } : null,
    );
  }

  /** Exact-record mutation for reconciled recovery, not an execution permit. */
  async clearRetainedArchive(
    expected: StoredAgentRecord,
    assertCurrent: () => void,
  ): Promise<StoredAgentRecord> {
    const captured = structuredClone(expected);
    await this.load();
    let committed: StoredAgentRecord | null = null;
    await this.queueRecordMutation(captured.id, (current) => {
      assertCurrent();
      if (!current?.archivedAt || !isDeepStrictEqual(current, captured))
        throw new Error("Retained agent changed before archive-state recovery.");
      committed = { ...current, archivedAt: null, updatedAt: new Date().toISOString() };
      return committed;
    });
    if (!committed) throw new Error("Retained agent is being deleted.");
    // A failed post-write assertion is a partial result, never a safe retry.
    assertCurrent();
    return structuredClone(committed);
  }

  async updateQuotaReserve(
    agentId: string,
    update: (current: QuotaReserveConfig) => QuotaReserveConfig,
  ): Promise<QuotaReserveConfig | null> {
    await this.load();
    let committed: QuotaReserveConfig | null = null;
    await this.queueRecordMutation(agentId, (record) => {
      if (!record || record.archivedAt || record.config?.quotaPausedAt) return null;
      const current = record.config?.quotaReserve;
      if (!current) throw new Error("This task has no quota reserve policy.");
      committed = update(current);
      return { ...record, config: { ...record.config, quotaReserve: committed } };
    });
    return committed;
  }

  private queueRecordWrite(record: StoredAgentRecord): Promise<void> {
    return this.queueRecordMutation(record.id, () => record);
  }

  /**
   * Changes what the thread list says about a thread's latest stop, in the thread's write queue so
   * a snapshot save cannot undo it. `change` sees the stored record and returns the fields to set
   * or clear, or null to leave it alone. Resolves to the saved record, or null when nothing changed.
   */
  async updateStopFacts(
    agentId: string,
    change: (record: StoredAgentRecord) => StopFactsPatch | null,
  ): Promise<StoredAgentRecord | null> {
    await this.load();
    let saved: StoredAgentRecord | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        const patch = record && change(record);
        if (!record || !patch) return null;
        const next = { ...record };
        let changed = false;
        for (const key of STOP_FACT_KEYS) {
          const value = patch[key];
          if (value === undefined || (value ?? undefined) === record[key]) continue;
          if (value === null) delete next[key];
          else next[key] = value;
          changed = true;
        }
        if (!changed) return null;
        saved = next;
        return next;
      },
      { stopFactsWrite: true },
    );
    return saved;
  }

  async setProviderLimitReviewAt(agentId: string, at: string | undefined): Promise<void> {
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) =>
        record && record.providerLimitReviewAt !== at
          ? { ...record, providerLimitReviewAt: at }
          : null,
      { blockedReviewWrite: true },
    );
  }

  /** Kept across restarts, so a restart cannot undo a Stop. Null once the thread runs again. */
  async setManuallyStopped(agentId: string, at: string | null): Promise<void> {
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) =>
        record && Boolean(record.manuallyStoppedAt) !== (at !== null)
          ? { ...record, manuallyStoppedAt: at ?? undefined }
          : null,
      { manualStopWrite: true },
    );
  }

  async claimBlockedReview(agentId: string, now: number): Promise<boolean> {
    await this.load();
    let claimed = false;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || !blockedReviewDue(record, now)) return null;
        claimed = true;
        return {
          ...record,
          providerLimitReviewAt: undefined,
          lastBlockedReviewAt: new Date(now).toISOString(),
          blockedReviewCount: blockedReviewsUsed(record) + 1,
        };
      },
      { blockedReviewWrite: true },
    );
    return claimed;
  }

  /**
   * A review that left the checklist unchanged spends the rest of the ladder: rechecking the same
   * state minutes later only rereads the conversation. A real prompt that arrived while the review
   * ran has already started a new stretch, which this must not spend. The claim time stays as
   * written: activity from the review's own turn spaces the next rung.
   */
  async spendBlockedReviewLadder(agentId: string): Promise<void> {
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) =>
        record && blockedReviewsUsed(record) > 0
          ? { ...record, blockedReviewCount: BLOCKED_REVIEW_DELAYS_MS.length }
          : null,
      { blockedReviewWrite: true },
    );
  }

  async updateBlockedGoalReview(agentId: string, needed: boolean): Promise<void> {
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) => (record ? { ...record, blockedGoalReviewNeeded: needed } : null),
      { goalReviewWrite: true },
    );
  }

  async appendJournal(agentId: string, input: AppendJournalInput): Promise<AgentJournalEntry> {
    const { entryId, text, machineContext } = AppendJournalSchema.parse(input);
    await this.load();
    let committed: AgentJournalEntry | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new JournalError("not_found", "Only an active thread can append to its journal.");
        if (this.unavailableJournals.has(agentId))
          throw new JournalError(
            "unavailable",
            "This thread's journal could not be loaded safely, so new entries are refused. See the daemon log.",
          );
        const entries = record.journal ?? [];
        const previous = entries.find((entry) => entry.id === entryId);
        if (previous) {
          if (previous.text !== text || previous.machineContext !== machineContext)
            throw new JournalError(
              "conflict",
              "This entry ID was already used for different text or machine context. Journal entries cannot be edited.",
            );
          committed = previous;
          return null;
        }
        committed = {
          id: entryId,
          sequence: entries.length + 1,
          timestamp: new Date().toISOString(),
          text,
          ...(machineContext === undefined ? {} : { machineContext }),
        };
        return { ...record, journal: [...entries, committed] };
      },
      { journalWrite: true },
    );
    if (committed === null)
      throw new JournalError(
        "not_found",
        "The thread was deleted before the journal entry could be saved.",
      );
    return structuredClone(committed);
  }

  async mutateQuestions(
    agentId: string,
    mutation: QuestionMutation,
    position: {
      askedSeq?: number;
      askedEpoch?: string;
      routing?: InitialQuestionRouting;
      askedBy?: string;
      /** Checked inside the record write: true refuses a question that is not saved yet. */
      refuseNewAsk?: () => boolean;
    } = {},
  ): Promise<AgentQuestion[]> {
    await this.load();
    let committed: AgentQuestion[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread can ask questions.");
        const taskIds = new Set(
          (record.tasks ?? []).flatMap((task) =>
            task.source === "vorteo" && task.id ? [task.id] : [],
          ),
        );
        const questions = record.questions ?? [];
        const { askedBy, refuseNewAsk, ...timelinePosition } = position;
        if (
          mutation.operation === "ask" &&
          refuseNewAsk?.() &&
          !questions.some((question) => question.id === mutation.id)
        ) {
          throw new QuestionError(
            "conflict",
            "This thread is being archived, so the question was not saved.",
          );
        }
        committed = mutateQuestions(questions, mutation, {
          askedBy: askedBy ?? agentId,
          now: new Date().toISOString(),
          taskIds,
          ...timelinePosition,
        });
        if (committed === questions) return null;
        // Withdrawing a confirmation question cancels its launch in the same write.
        const leadLaunches =
          mutation.operation === "withdraw"
            ? record.leadLaunches?.map((launch) =>
                launch.id === mutation.id && launch.status === "pending"
                  ? { ...launch, status: "cancelled" as const }
                  : launch,
              )
            : record.leadLaunches;
        return { ...record, questions: committed, ...(leadLaunches ? { leadLaunches } : {}) };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before the question was saved.");
    return structuredClone(committed);
  }

  async resolveQuestionBySupervisor(
    agentId: string,
    input: SupervisorAnswerInput,
  ): Promise<AnsweredQuestions> {
    await this.load();
    let committed: AnsweredQuestions | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread can receive answers.");
        const questions = record.questions ?? [];
        committed = resolveQuestionBySupervisor(questions, {
          ...input,
          now: new Date().toISOString(),
        });
        return committed.questions === questions
          ? null
          : { ...record, questions: committed.questions };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before the answer was saved.");
    return structuredClone(committed);
  }

  async escalateQuestion(
    agentId: string,
    input: EscalateQuestionInput,
  ): Promise<EscalatedQuestions> {
    await this.load();
    let committed: EscalatedQuestions | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread can escalate questions.");
        const questions = record.questions ?? [];
        committed = escalateQuestion(questions, { ...input, now: new Date().toISOString() });
        return committed.questions === questions
          ? null
          : { ...record, questions: committed.questions };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError(
        "not_found",
        "The thread was deleted before the escalation was saved.",
      );
    return structuredClone(committed);
  }

  async answerQuestion(agentId: string, input: OwnerAnswerInput): Promise<AnsweredQuestions> {
    await this.load();
    let committed: AnsweredQuestions | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread can receive answers.");
        const questions = record.questions ?? [];
        committed = answerQuestion(questions, { ...input, now: new Date().toISOString() });
        return committed.questions === questions
          ? null
          : { ...record, questions: committed.questions };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before the answer was saved.");
    return structuredClone(committed);
  }

  async setQuestionPostponed(
    agentId: string,
    input: PostponeQuestionInput,
  ): Promise<PostponedQuestions> {
    await this.load();
    let committed: PostponedQuestions | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread's questions can change.");
        const questions = record.questions ?? [];
        committed = setQuestionPostponed(questions, { ...input, now: new Date().toISOString() });
        return committed.questions === questions
          ? null
          : { ...record, questions: committed.questions };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before the change was saved.");
    return structuredClone(committed);
  }

  /**
   * Records the governance a Host forwarded with this thread's creation (#360 C2). Write-once:
   * returns false, changing nothing, when the thread is gone or already has a value.
   */
  async recordForwardedGovernance(
    agentId: string,
    governance: ForwardedGovernance,
  ): Promise<boolean> {
    await this.load();
    let recorded = false;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.forwardedGovernance) return null;
        recorded = true;
        return { ...record, forwardedGovernance: { ...governance } };
      },
      { forwardedGovernanceWrite: true },
    );
    return recorded;
  }

  async recordFactoryRunnerProject(
    agentId: string,
    projectId: string,
    initial?: { agent: ManagedAgent; title: string | null },
    privateAcceptance?: true,
  ): Promise<void> {
    await this.load();
    if (!projectId || (initial && initial.agent.id !== agentId))
      throw new Error("Invalid Factory runner registration.");
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (
          record?.factoryRunnerProjectId === projectId &&
          (!privateAcceptance || record.factoryPrivateAcceptance)
        )
          return null;
        if (record?.factoryRunnerProjectId && record.factoryRunnerProjectId !== projectId)
          throw new Error("Factory runner project cannot change.");
        const current =
          record ?? (initial && toStoredAgentRecord(initial.agent, { title: initial.title }));
        if (!current) return null;
        return {
          ...current,
          factoryRunnerProjectId: projectId,
          ...(privateAcceptance && { factoryPrivateAcceptance: true }),
        };
      },
      { factoryRunnerWrite: true },
    );
  }

  async recordFactoryAcceptanceReply(agentId: string, reply: string | undefined): Promise<void> {
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record?.factoryPrivateAcceptance || record.archivedAt)
          throw new Error("Private Acceptance reply has no active sealed registration.");
        if (reply === undefined) {
          if (record.factoryAcceptanceReply === undefined) return null;
          return { ...record, factoryAcceptanceReply: undefined };
        }
        return {
          ...record,
          factoryAcceptanceReply: reply,
          factoryAcceptanceReplySeq: (record.factoryAcceptanceReplySeq ?? 0) + 1,
        };
      },
      { factoryAcceptanceReplyWrite: true },
    );
  }

  /** Saves local team authority once. Generic snapshots and imports cannot set this field. */
  async recordWorkerGovernance(
    agentId: string,
    governance: WorkerGovernance,
    initial?: { agent: ManagedAgent; title: string | null },
  ): Promise<boolean> {
    await this.load();
    if (initial && initial.agent.id !== agentId)
      throw new Error("Worker snapshot ID does not match.");
    let recorded = false;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (record?.workerGovernance) return null;
        const current =
          record ?? (initial && toStoredAgentRecord(initial.agent, { title: initial.title }));
        if (!current) return null;
        recorded = true;
        return { ...current, workerGovernance: WorkerGovernanceSchema.parse(governance) };
      },
      { workerGovernanceWrite: true },
    );
    return recorded;
  }

  /** Stores a launch record and its daemon-owned question in one write. */
  async requestLeadLaunch(
    agentId: string,
    launch: LeadLaunchRecord,
    question: AgentQuestion,
  ): Promise<AgentQuestion[]> {
    await this.load();
    let committed: AgentQuestion[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new QuestionError("not_found", "Only an active thread can request a launch.");
        const questions = record.questions ?? [];
        if (questions.some((item) => item.id === question.id))
          throw new QuestionError("conflict", "This launch ID is already in use.");
        committed = [...questions, question];
        const launches = record.leadLaunches ?? [];
        const isOpen = (item: LeadLaunchRecord) =>
          item.status === "pending" || item.status === "starting";
        const finished = launches.filter((item) => !isOpen(item));
        return {
          ...record,
          questions: committed,
          leadLaunches: [
            ...finished.slice(-RETAINED_LEAD_LAUNCHES),
            ...launches.filter(isOpen),
            launch,
          ],
        };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before the launch was saved.");
    return structuredClone(committed);
  }

  /**
   * Closes an unanswered confirmation after its time limit, in one write: the record becomes
   * cancelled with code `expired`, and the card is closed with a plain outcome line recorded as
   * the daemon's, never the owner's. Returns the closed question, or null when the owner answered,
   * the agent withdrew, or the request has not expired.
   */
  async expireLeadLaunch(
    agentId: string,
    launchId: string,
    now: number,
  ): Promise<AgentQuestion | null> {
    await this.load();
    let closed: AgentQuestion | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        const launch = record?.leadLaunches?.find((item) => item.id === launchId);
        const question = record?.questions?.find((item) => item.id === launchId);
        if (!record || !launch || !leadLaunchExpired(launch, now) || question?.status !== "open")
          return null;
        const at = new Date(now).toISOString();
        const expired: LeadLaunchRecord = {
          ...launch,
          status: "cancelled",
          failureCode: "expired",
          decidedAt: at,
        };
        const { postponedAt: _postponed, ...asked } = question;
        closed = {
          ...asked,
          status: "answered",
          answer: LEAD_LAUNCH_EXPIRED_ANSWER,
          answeredAt: at,
          answeredBy: LEAD_LAUNCH_EXPIRY_ACTOR,
        };
        return {
          ...record,
          questions: record.questions!.map((item) => (item.id === launchId ? closed! : item)),
          leadLaunches: record.leadLaunches!.map((item) => (item.id === launchId ? expired : item)),
        };
      },
      { questionsWrite: true },
    );
    return closed ? structuredClone(closed) : null;
  }

  /** Pending launches whose time limit has passed, by coordinator thread. */
  async listExpiredLeadLaunches(
    now: number,
  ): Promise<Array<{ agentId: string; launchId: string }>> {
    const records = await this.list();
    return records.flatMap((record) =>
      (record.leadLaunches ?? [])
        .filter((launch) => leadLaunchExpired(launch, now))
        .map((launch) => ({ agentId: record.id, launchId: launch.id })),
    );
  }

  async readLeadLaunch(agentId: string, launchId: string): Promise<LeadLaunchRecord | null> {
    const record = await this.get(agentId);
    const launch = record?.leadLaunches?.find((item) => item.id === launchId);
    return launch ? structuredClone(launch) : null;
  }

  /**
   * Moves a launch to its next state in one serialized write. `claim` admits only a pending
   * record whose question the owner answered with this option, so a launch starts at most once.
   */
  async updateLeadLaunch(
    agentId: string,
    launchId: string,
    change:
      | { kind: "claim"; optionId: string; approvedBy: string }
      | {
          kind: "finish";
          status: "launched" | "failed" | "interrupted";
          agentId?: string;
          failureCode?: string;
        },
  ): Promise<LeadLaunchRecord> {
    await this.load();
    let committed: LeadLaunchRecord | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        const launch = record?.leadLaunches?.find((item) => item.id === launchId);
        if (!record || !launch) throw new LeadLaunchError("not_found", "Launch record not found.");
        let next: LeadLaunchRecord;
        if (change.kind === "claim") {
          const question = record.questions?.find((item) => item.id === launchId);
          if (
            question?.status !== "answered" ||
            question.answerOptionIds?.length !== 1 ||
            question.answerOptionIds[0] !== change.optionId
          )
            throw new LeadLaunchError("not_pending", "The owner has not confirmed this option.");
          next = claimLeadLaunch(launch, { ...change, now: new Date().toISOString() });
        } else {
          if (
            launch.status !== "starting" &&
            !(change.status === "interrupted" && launch.status === "pending")
          )
            throw new LeadLaunchError("not_pending", `This launch is already ${launch.status}.`);
          next = {
            ...launch,
            status: change.status,
            ...(change.agentId ? { launchedAgentId: change.agentId } : {}),
            ...(change.failureCode ? { failureCode: change.failureCode } : {}),
          };
        }
        committed = next;
        return {
          ...record,
          leadLaunches: record.leadLaunches!.map((item) => (item.id === launchId ? next : item)),
        };
      },
      { questionsWrite: true },
    );
    if (committed === null) throw new LeadLaunchError("not_found", "Launch record not found.");
    return structuredClone(committed);
  }

  /** Null when the question is not waiting on the removed answer; see the model function. */
  async reopenUndeliveredAnswer(
    agentId: string,
    questionId: string,
    removedAt: string,
  ): Promise<AgentQuestion[] | null> {
    await this.load();
    let committed: AgentQuestion[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record) return null;
        committed = reopenUndeliveredAnswer(
          record.questions ?? [],
          questionId,
          removedAt,
          new Date().toISOString(),
        );
        return committed ? { ...record, questions: committed } : null;
      },
      { questionsWrite: true },
    );
    return committed === null ? null : structuredClone(committed);
  }

  /**
   * Marks a question as reminded if the owner is due its one reminder, and returns it; null when
   * the thread is archived or the question is not due. The mark is saved before anything is sent,
   * so a restart can lose a reminder but never repeat one.
   */
  async claimQuestionReminder(
    agentId: string,
    questionId: string,
    now: number,
    since: string,
  ): Promise<AgentQuestion | null> {
    await this.load();
    let claimed: AgentQuestion | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt) return null;
        const questions = record.questions ?? [];
        const marked = markOwnerReminded(questions, questionId, now, since);
        if (marked === questions) return null;
        claimed = marked.find((question) => question.id === questionId) ?? null;
        return { ...record, questions: marked };
      },
      { questionsWrite: true },
    );
    return claimed ? structuredClone(claimed) : null;
  }

  async markAnswerDelivered(agentId: string, questionId: string): Promise<AgentQuestion[]> {
    await this.load();
    let committed: AgentQuestion[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record) throw new QuestionError("not_found", "Thread not found.");
        const questions = record.questions ?? [];
        committed = markAnswerDelivered(questions, questionId, new Date().toISOString());
        return committed === questions ? null : { ...record, questions: committed };
      },
      { questionsWrite: true },
    );
    if (committed === null)
      throw new QuestionError("not_found", "The thread was deleted before delivery was saved.");
    return structuredClone(committed);
  }

  /** The saved questions, or null when there was nothing to change. A null time takes it back. */
  async markDefaultNotice(
    agentId: string,
    notice: DefaultNotice,
    mark: DefaultNoticeMark,
    at: string | null,
  ): Promise<AgentQuestion[] | null> {
    await this.load();
    let committed: AgentQuestion[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        const questions = record?.questions ?? [];
        const marked = markDefaultNotice(questions, notice, mark, at);
        if (!record || marked === questions) return null;
        committed = marked;
        return { ...record, questions: marked };
      },
      { questionsWrite: true },
    );
    return committed ? structuredClone(committed) : null;
  }

  async mutateChecklist(
    agentId: string,
    input: ChecklistMutationInput,
    canMonitorWakeConditions: () => boolean = () => false,
  ): Promise<AgentTaskItem[]> {
    await this.load();
    let committed: AgentTaskItem[] | null = null;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.archivedAt)
          throw new ChecklistError("not_found", "Only an active thread can edit its checklist.");
        if (!isChecklistBatch(input)) {
          const next = applyChecklistMutation(record, input, canMonitorWakeConditions);
          committed = next.tasks ?? [];
          return next;
        }
        // A batch applies in order against a working copy. Any failure throws before this
        // callback returns, so nothing is written and the stored checklist stays as it was.
        let next = record;
        input.forEach((mutation, index) => {
          try {
            next = applyChecklistMutation(next, mutation, canMonitorWakeConditions);
          } catch (error) {
            throw batchChecklistError(error, index, input);
          }
        });
        committed = next.tasks ?? [];
        return next;
      },
      { checklistWrite: true, checklistWakeWrite: true },
    );
    if (committed === null)
      throw new ChecklistError(
        "not_found",
        "The thread was deleted before the checklist could be saved.",
      );
    return committed;
  }

  /** Recheck captured observations against committed task state before claiming a wake. */
  currentChecklistWakeGenerations(
    agentId: string,
    observed: readonly ChecklistWakeGeneration[],
  ): ChecklistWakeGeneration[] {
    const record = this.getLoadedRecord(agentId);
    return record ? currentChecklistWakeGenerations(record, observed) : [];
  }

  /** Match our durable receipts after preparation without treating them as fresh observations. */
  currentChecklistWakeClaims(
    agentId: string,
    claims: readonly ChecklistWakeGeneration[],
  ): ChecklistWakeGeneration[] {
    const record = this.getLoadedRecord(agentId);
    return record ? currentChecklistWakeGenerations(record, claims, true) : [];
  }

  /** Advisory evidence only: recording suppression never spends or authorizes a wake. */
  async recordChecklistWakeSuppression(
    agentId: string,
    observed: readonly ChecklistWakeGeneration[],
    suppression: NonNullable<ChecklistWakeGeneration["suppression"]>,
  ): Promise<ChecklistWakeGeneration[]> {
    const captured = structuredClone(observed);
    const receipt = structuredClone(suppression);
    await this.load();
    let recorded: ChecklistWakeGeneration[] = [];
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record) return null;
        recorded = currentChecklistWakeGenerations(record, captured)
          .filter((entry) => !entry.suppression)
          .map((entry) => Object.assign({}, entry, { suppression: receipt }));
        if (!recorded.length) return null;
        const byGeneration = new Map(recorded.map((entry) => [entry.generation, entry]));
        return {
          ...record,
          checklistWakeGenerations: record.checklistWakeGenerations?.map(
            (entry) => byGeneration.get(entry.generation) ?? entry,
          ),
        };
      },
      { checklistWakeWrite: true },
    );
    return structuredClone(recorded);
  }

  /** First unavailable evidence is advisory and cannot claim or rearm a generation. */
  async recordChecklistWakeUnavailable(
    agentId: string,
    observed: ChecklistWakeGeneration,
    unavailable: NonNullable<ChecklistWakeGeneration["unavailable"]>,
  ): Promise<boolean> {
    const captured = structuredClone(observed);
    const receipt = structuredClone(unavailable);
    await this.load();
    let recorded = false;
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || record.cwd !== receipt.cwd) return null;
        const current = currentChecklistWakeGenerations(record, [captured])[0];
        if (!current || current.unavailable) return null;
        recorded = true;
        return {
          ...record,
          checklistWakeGenerations: record.checklistWakeGenerations?.map((entry) =>
            entry.generation === current.generation ? { ...entry, unavailable: receipt } : entry,
          ),
        };
      },
      { checklistWakeWrite: true },
    );
    return recorded;
  }

  /** Claim only after admission permits a wake. A receipt is not proof of provider delivery. */
  async claimChecklistWakeGenerations(
    agentId: string,
    observed: readonly ChecklistWakeGeneration[],
    now: number,
    canClaim: () => boolean,
  ): Promise<ChecklistWakeGeneration[]> {
    const captured = structuredClone(observed);
    await this.load();
    let claimed: ChecklistWakeGeneration[] = [];
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record || !canClaim()) return null;
        const current = currentChecklistWakeGenerations(record, captured);
        if (current.length === 0) return null;
        const claimedAt = new Date(now).toISOString();
        claimed = current.map((entry) =>
          Object.assign({}, entry, {
            claim: { id: randomUUID(), at: claimedAt },
          }),
        );
        const byGeneration = new Map(claimed.map((entry) => [entry.generation, entry]));
        const checklistWakeGenerations = (record.checklistWakeGenerations ?? []).map(
          (entry) => byGeneration.get(entry.generation) ?? entry,
        );
        return { ...record, checklistWakeGenerations };
      },
      { checklistWakeWrite: true },
    );
    return structuredClone(claimed);
  }

  /** A hold that wins after durable preparation returns only its exact unspent claims. */
  async releaseChecklistWakeClaims(
    agentId: string,
    claims: readonly ChecklistWakeGeneration[],
  ): Promise<void> {
    const captured = structuredClone(claims);
    await this.load();
    await this.queueRecordMutation(
      agentId,
      (record) => {
        if (!record) return null;
        let changed = false;
        const checklistWakeGenerations = (record.checklistWakeGenerations ?? []).map((entry) => {
          if (!entry.claim || !captured.some((claim) => sameChecklistWakeGeneration(claim, entry)))
            return entry;
          changed = true;
          const { claim: _claim, ...armed } = entry;
          return armed;
        });
        return changed ? { ...record, checklistWakeGenerations } : null;
      },
      { checklistWakeWrite: true },
    );
  }

  private enqueueAgentOperation<T>(agentId: string, run: () => T | Promise<T>): Promise<T> {
    const previous = this.pendingWrites.get(agentId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    // The operation's caller receives its error. The queue stays available to later operations.
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    const tracked = tail.finally(() => {
      if (this.pendingWrites.get(agentId) === tracked) {
        this.pendingWrites.delete(agentId);
      }
    });
    this.pendingWrites.set(agentId, tracked);
    return next;
  }

  private queueRecordMutation(
    agentId: string,
    mutate: (existing: StoredAgentRecord | null) => StoredAgentRecord | null,
    options: RecordMutationOptions = {},
  ): Promise<void> {
    return this.enqueueAgentOperation(agentId, async () => {
      if (this.deleting.has(agentId)) return;

      const existing = this.cache.get(agentId) ?? null;
      const record = mutate(existing);
      if (!record) return;
      completeRecordWrite({ record, existing, options });
      try {
        await this.writeRecord(record);
      } catch (error) {
        // What was known of a stop is over when it is taken back, saved or not. Forgotten here, it
        // also leaves the file with the next write of any kind. A fact that was to be added is not
        // known until it is saved.
        const addsFact =
          record.stopSeenByParentAt ||
          (record.resultSummary && record.resultSummary !== existing?.resultSummary);
        if (options.stopFactsWrite && !addsFact) this.cache.set(agentId, record);
        throw error;
      }
    });
  }

  /**
   * True when writing this record would also rewrite the journal sidecar: its journal differs from
   * the persisted one, or an earlier sidecar write is not known to have been committed.
   */
  private isJournalWritePending(record: StoredAgentRecord): boolean {
    if (this.unavailableJournals.has(record.id)) return false;
    return (record.journal?.length ?? 0) !== (this.persistedJournalLength.get(record.id) ?? 0);
  }

  private async writeRecord(record: StoredAgentRecord): Promise<void> {
    const agentId = record.id;
    const nextPath = this.buildRecordPath(record);
    const previousPath = this.pathById.get(agentId);

    const { journal, ...withoutJournal } = record;
    const journalLength = journal?.length ?? 0;
    // The record shares nested objects with the live thread, so the main file's contents and its
    // digest are taken in one synchronous step: the digest describes exactly what is written.
    let digest = "";
    const writeMainRecord = (value: object): Promise<void> => {
      const text = JSON.stringify(value, null, 2);
      digest = storedRecordDigest(withoutJournal);
      return this.writeRecordFile(nextPath, text);
    };
    if (this.unavailableJournals.has(agentId)) {
      // Migration is blocked; keep the inline journal exactly as it was loaded.
      const inline = this.unavailableJournals.get(agentId);
      await writeMainRecord(inline ? { ...withoutJournal, journal: inline } : withoutJournal);
    } else if (this.isJournalWritePending(record)) {
      // The sidecar goes first so a crash before the record write loses nothing.
      // Until the record commits, the sidecar may hold an entry the cache rejected,
      // so mark it unknown and let the next write restore it from the cache.
      this.persistedJournalLength.set(agentId, -1);
      await writeJsonFileAtomic(this.journalPath(agentId), journal ?? []);
      await writeMainRecord(withoutJournal);
      this.persistedJournalLength.set(agentId, journalLength);
    } else {
      await writeMainRecord(withoutJournal);
    }
    this.addIndexedPath(agentId, nextPath);

    if (previousPath && previousPath !== nextPath) {
      try {
        await fs.unlink(previousPath);
      } catch {
        // ignore cleanup errors
      }
      this.removeIndexedPath(agentId, previousPath);
    }

    this.writtenRecordDigests.set(agentId, digest);
    this.cache.set(agentId, record);
    this.indexOwner(record);
    this.pathById.set(agentId, nextPath);
    for (const listener of this.savedListeners) {
      try {
        listener(agentId);
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "A listener for saved records failed");
      }
    }
  }

  beginDelete(agentId: string): void {
    this.deleting.add(agentId);
  }

  async remove(agentId: string): Promise<void> {
    await this.load();
    this.beginDelete(agentId);
    await (this.pendingWrites.get(agentId) ?? Promise.resolve());
    const paths = Array.from(this.pathsById.get(agentId) ?? []);
    const failures: unknown[] = [];
    await Promise.all(
      paths.map(async (filePath) => {
        try {
          await fs.unlink(filePath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code && code !== "ENOENT") {
            this.logger.warn(
              { err: error, agentId, filePath },
              "Failed to remove agent record file",
            );
            failures.push(error);
          }
        }
      }),
    );
    // A surviving record reloads after restart, and migrated records hold no journal of
    // their own. Keep the journal, switch history and indexes until every record is gone.
    // The delete fence stays in place, so later writes for this agent are still dropped.
    if (failures.length > 0)
      throw new AggregateError(failures, `Agent ${agentId} record files could not all be removed`);
    await fs.rm(this.switchHistoryDir(agentId), { recursive: true, force: true });
    await fs.rm(this.journalPath(agentId), { force: true });
    this.persistedJournalLength.delete(agentId);
    this.writtenRecordDigests.delete(agentId);
    this.unavailableJournals.delete(agentId);

    this.cache.delete(agentId);
    this.removeOwnerIndex(agentId);
    this.pathById.delete(agentId);
    this.pathsById.delete(agentId);
  }

  async applySnapshot(
    agent: ManagedAgent,
    options?: { title?: string | null; internal?: boolean },
  ): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agent.id, (existing) =>
      snapshotRecord(agent, existing, options),
    );
  }

  /**
   * True when applySnapshot(agent, options) queued now would write the record this process last
   * wrote, apart from updatedAt and lastActivityAt, would not rewrite the journal sidecar, and the
   * stored updatedAt is not older than minUpdatedAt. It is judged in this agent's write queue,
   * where that save would run, by building the record that save would write and comparing its
   * digest with the written one; it writes nothing. A missing record, a record not written by this
   * process since it loaded, or a failed queued write is false.
   */
  async isSnapshotStored(
    agent: ManagedAgent,
    minUpdatedAt?: Date,
    options?: { title?: string | null; internal?: boolean },
  ): Promise<boolean> {
    await this.load();
    let stored = false;
    await this.queueRecordMutation(agent.id, (existing) => {
      if (!existing) return null;
      const record = snapshotRecord(agent, existing, options);
      completeRecordWrite({ record, existing, options: {} });
      // Both timestamps come from the live agent's updatedAt, which every streamed event advances
      // without a save, so stored ones already trail a running agent; a skipped save differs from
      // a save only in not advancing them. minUpdatedAt still catches a stale writer that put back
      // a record older only in them.
      // A save would also repair a journal sidecar whose last write may not have committed.
      const written = this.writtenRecordDigests.get(agent.id);
      stored =
        written !== undefined &&
        !this.isJournalWritePending(record) &&
        (minUpdatedAt === undefined || Date.parse(existing.updatedAt) >= minUpdatedAt.getTime()) &&
        storedRecordDigest(record) === written;
      return null;
    }).catch(() => undefined);
    return stored;
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    await this.load();
    await this.waitForPendingWrite(agentId);
    const record = await this.get(agentId);
    if (!record) {
      throw new Error(`Agent ${agentId} not found`);
    }
    await this.upsert({ ...record, title });
  }

  async flush(): Promise<void> {
    await this.load().catch(() => undefined);
    const writes = Array.from(this.pendingWrites.values());
    await Promise.allSettled(writes);
  }

  private async load(): Promise<StoredAgentRecord[]> {
    if (this.loaded) {
      return Array.from(this.cache.values());
    }

    if (!this.loadPromise) {
      this.loadPromise = this.doLoad();
    }

    return this.loadPromise;
  }

  private async doLoad(): Promise<StoredAgentRecord[]> {
    this.cache.clear();
    this.pathById.clear();
    this.pathsById.clear();
    this.daemonAgentIdsByExecution.clear();
    this.daemonExecutionKeysByAgentId.clear();
    this.persistedJournalLength.clear();
    this.writtenRecordDigests.clear();
    this.unavailableJournals.clear();
    this.recordsMissing = false;

    try {
      const records = await this.scanDisk();
      this.loaded = true;
      return records;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        return [];
      }
      this.logger.error({ err: error }, "Failed to load agents");
      this.recordsMissing = true;
      this.loaded = true;
      return [];
    }
  }

  private async scanDisk(): Promise<StoredAgentRecord[]> {
    const records: StoredAgentRecord[] = [];
    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const rootRecordPaths = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(this.baseDir, entry.name));

    const projectDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(this.baseDir, entry.name));

    const projectFileLists = await Promise.all(
      projectDirs.map(async (projectDir) => {
        try {
          const files = await fs.readdir(projectDir, { withFileTypes: true });
          return files
            .filter((file) => file.isFile() && file.name.endsWith(".json"))
            .map((file) => path.join(projectDir, file.name));
        } catch {
          this.recordsMissing = true;
          return [];
        }
      }),
    );

    const allFilePaths = [...rootRecordPaths, ...projectFileLists.flat()];
    const loaded = await Promise.all(
      allFilePaths.map(async (filePath) => {
        const record = await this.readRecordFile(filePath);
        return record ? { record, filePath } : null;
      }),
    );

    for (const item of loaded) {
      if (!item) continue;
      const { record, filePath } = item;
      records.push(record);
      this.cache.set(record.id, record);
      this.indexOwner(record);
      this.pathById.set(record.id, filePath);
      this.addIndexedPath(record.id, filePath);
    }

    return records;
  }

  private async readRecordFile(filePath: string): Promise<StoredAgentRecord | null> {
    try {
      const content = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(content);
      return await this.attachJournal(parseStoredAgentRecord(parsed));
    } catch (error) {
      this.recordsMissing = true;
      this.logger.error({ err: error, filePath }, "Skipping invalid agent record");
      return null;
    }
  }

  private buildRecordPath(record: StoredAgentRecord): string {
    const projectDir = projectDirNameFromCwd(record.cwd);
    return path.join(this.baseDir, projectDir, `${record.id}.json`);
  }

  private addIndexedPath(agentId: string, filePath: string): void {
    const paths = this.pathsById.get(agentId) ?? new Set<string>();
    paths.add(filePath);
    this.pathsById.set(agentId, paths);
  }

  private removeIndexedPath(agentId: string, filePath: string): void {
    const paths = this.pathsById.get(agentId);
    if (!paths) {
      return;
    }
    paths.delete(filePath);
    if (paths.size === 0) {
      this.pathsById.delete(agentId);
    }
  }

  private indexOwner(record: StoredAgentRecord): void {
    this.removeOwnerIndex(record.id);
    if (record.owner?.kind === "daemon") {
      const key = daemonExecutionKey(record.owner);
      const previousAgentId = this.daemonAgentIdsByExecution.get(key);
      if (previousAgentId && previousAgentId !== record.id) {
        this.daemonExecutionKeysByAgentId.delete(previousAgentId);
      }
      this.daemonAgentIdsByExecution.set(key, record.id);
      this.daemonExecutionKeysByAgentId.set(record.id, key);
    }
  }

  private removeOwnerIndex(agentId: string): void {
    const key = this.daemonExecutionKeysByAgentId.get(agentId);
    if (!key) return;
    if (this.daemonAgentIdsByExecution.get(key) === agentId) {
      this.daemonAgentIdsByExecution.delete(key);
    }
    this.daemonExecutionKeysByAgentId.delete(agentId);
  }

  private async waitForPendingWrite(agentId: string): Promise<void> {
    await (this.pendingWrites.get(agentId) ?? Promise.resolve()).catch(() => undefined);
  }
}

/** The storage directory name for agents whose working directory is `cwd`. */
export function projectDirNameFromCwd(cwd: string): string {
  // path.win32.parse handles drive letters, UNC roots, and Unix roots on all platforms
  const { root } = path.win32.parse(cwd);
  const withoutRoot = cwd.slice(root.length).replace(/[\\/]+$/, "");
  // Sanitize root: strip colons and separators, keep letters (e.g. "C:\" → "C", "\\server\share\" → "server-share")
  const sanitizedRoot = root.replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = sanitizedRoot ? sanitizedRoot + "-" : "";
  if (!withoutRoot) {
    return sanitizedRoot || "root";
  }
  return prefix + withoutRoot.replace(/[\\/]+/g, "-");
}

/**
 * Apply one checklist mutation to a record, with every rule a standalone call enforces. Batches
 * call this once per mutation so wake generations reconcile against each intermediate state.
 */
function applyChecklistMutation(
  record: StoredAgentRecord,
  mutation: ChecklistMutation,
  canMonitorWakeConditions: () => boolean,
): StoredAgentRecord {
  // Evaluate readiness inside the serialized write, including after asynchronous loading.
  const attachesCondition = "wakeCondition" in mutation && mutation.wakeCondition != null;
  if (attachesCondition && !canMonitorWakeConditions()) {
    throw new ChecklistError("invalid", "Checklist wake-condition monitoring is unavailable.");
  }
  const tasks = mutateChecklist(record.tasks ?? [], mutation);
  const updatedAt = new Date().toISOString();
  const checklistWakeGenerations = reconcileChecklistWakeGenerations(
    record,
    tasks,
    mutation,
    updatedAt,
  );
  return { ...record, tasks, checklistWakeGenerations, updatedAt };
}

function reconcileChecklistWakeGenerations(
  record: StoredAgentRecord,
  tasks: readonly AgentTaskItem[],
  mutation: ChecklistMutation,
  now: string,
): ChecklistWakeGeneration[] | undefined {
  const previous = new Map(
    (record.checklistWakeGenerations ?? []).map((entry) => [entry.taskId, entry]),
  );
  const generations: ChecklistWakeGeneration[] = [];
  for (const task of tasks) {
    if (
      task.source !== "vorteo" ||
      task.status !== "blocked" ||
      task.completed ||
      !task.id ||
      !task.wakeCondition
    )
      continue;
    const prior = previous.get(task.id);
    const explicitlyRearmed =
      mutation.operation === "update" && mutation.id === task.id && mutation.wakeCondition != null;
    const unchanged = prior && isDeepStrictEqual(prior.condition, task.wakeCondition);
    if (unchanged && !explicitlyRearmed) generations.push(prior);
    else
      generations.push({
        taskId: task.id,
        generation: randomUUID(),
        condition: structuredClone(task.wakeCondition),
        armedAt: now,
      });
  }
  return generations.length > 0 ? generations : undefined;
}

/** Advisory receipts may arrive after capture; generation and firing receipt must still match. */
function sameChecklistWakeGeneration(
  a: ChecklistWakeGeneration,
  b: ChecklistWakeGeneration,
): boolean {
  const { suppression: _a, unavailable: _ua, ...first } = a;
  const { suppression: _b, unavailable: _ub, ...second } = b;
  return isDeepStrictEqual(first, second);
}

function currentChecklistWakeGenerations(
  record: StoredAgentRecord,
  observed: readonly ChecklistWakeGeneration[],
  claimed = false,
): ChecklistWakeGeneration[] {
  if (record.archivedAt) return [];
  const current = (record.checklistWakeGenerations ?? []).filter((entry) => {
    if (
      Boolean(entry.claim) !== claimed ||
      !observed.some((candidate) => sameChecklistWakeGeneration(candidate, entry))
    )
      return false;
    return (record.tasks ?? []).some(
      (task) =>
        task.id === entry.taskId &&
        task.source === "vorteo" &&
        task.status === "blocked" &&
        !task.completed &&
        isDeepStrictEqual(task.wakeCondition, entry.condition),
    );
  });
  return structuredClone(current);
}

/** Background snapshots preserve the checklist's latest committed mutation. */
function preserveManagedChecklist(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null,
): void {
  if (!existing) return;
  if (record.tasks === undefined && existing.tasks === undefined) return;
  record.tasks = mergeProviderChecklist(record.tasks ?? [], existing.tasks ?? []);
}

function preserveSavedImportLift(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null,
): void {
  // A snapshot queued while the lift was saving can project the still-held live config.
  const savedLift = existing?.config?.importHoldLifted;
  const projectsLiftedHold = savedLift && record.config?.importHold?.since === savedLift.since;
  if (projectsLiftedHold) {
    record.config = { ...record.config, importHoldLifted: savedLift };
    delete record.config.importHold;
  }
}

/** The record a snapshot save of the agent writes over the existing one, before owned fields. */
function snapshotRecord(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null,
  options?: { title?: string | null; internal?: boolean },
): StoredAgentRecord {
  const hasTitleOverride =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, "title");
  const hasInternalOverride =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, "internal");
  const record = toStoredAgentRecord(agent, {
    title: hasTitleOverride ? (options?.title ?? null) : (existing?.title ?? null),
    createdAt: existing?.createdAt,
    internal: hasInternalOverride ? options?.internal : (agent.internal ?? existing?.internal),
  });

  // Preserve soft-delete/archive status across snapshot flushes. The
  // projection runs inside the per-agent write queue so it cannot commit a
  // stale pre-archive record after the archive mutation.
  if (existing && existing.archivedAt !== undefined) {
    record.archivedAt = existing.archivedAt;
  }
  preserveSavedImportLift(record, existing);
  record.resumeOnStartup =
    existing?.resumeOnStartup && agent.lifecycle !== "idle" && agent.lifecycle !== "error";
  return record;
}

/** What every queued write applies to the record it is about to store. */
function completeRecordWrite({ record, existing, options }: OwnedRecordFields): void {
  preserveOwnedRecordFields({ record, existing, options });
  preserveToolAccess(record, existing);
  preserveCopiedNativeSession(record, existing);
  // Loading sessions and metadata writers can hold snapshots from before
  // a reserve transition. All writes preserve the newest durable revision.
  const reserve = existing?.config?.quotaReserve;
  if (reserve && reserve.state.revision >= (record.config?.quotaReserve?.state.revision ?? -1)) {
    record.config = { ...record.config, quotaReserve: reserve };
  }

  // Stale snapshots cannot restore a stop cleared by a confirmed reset.
  const resetAt = [existing?.config?.quotaResetAt, record.config?.quotaResetAt]
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  if (resetAt) {
    record.config = { ...record.config, quotaResetAt: resetAt };
    if (record.config.quotaPausedAt && record.config.quotaPausedAt <= resetAt) {
      delete record.config.quotaPausedAt;
    }
  }
}

/**
 * Digest of a record as its file stores it, without the journal (kept in its own file) and the two
 * activity times streaming advances without a save. Records built the same way digest the same; a
 * record built another way may order its keys differently, which only costs one extra save.
 */
function storedRecordDigest(
  record: Omit<StoredAgentRecord, "journal"> & { journal?: unknown },
): string {
  const comparable = {
    ...record,
    journal: undefined,
    updatedAt: undefined,
    lastActivityAt: undefined,
  };
  return createHash("sha256").update(JSON.stringify(comparable)).digest("hex");
}

interface RecordMutationOptions {
  factoryAcceptanceReplyWrite?: boolean;
  goalReviewWrite?: boolean;
  checklistWrite?: boolean;
  checklistWakeWrite?: boolean;
  journalWrite?: boolean;
  questionsWrite?: boolean;
  blockedReviewWrite?: boolean;
  stopFactsWrite?: boolean;
  manualStopWrite?: boolean;
  forwardedGovernanceWrite?: boolean;
  factoryRunnerWrite?: boolean;
  workerGovernanceWrite?: boolean;
}

interface OwnedRecordFields {
  record: StoredAgentRecord;
  existing: StoredAgentRecord | null;
  options: RecordMutationOptions;
}

function preserveLaunchProvenance({ record, existing, options }: OwnedRecordFields): void {
  // Never set by a snapshot, an import or a full-record write, and never cleared or replaced.
  if (!options.forwardedGovernanceWrite || existing?.forwardedGovernance)
    record.forwardedGovernance = existing?.forwardedGovernance;
  if (!options.factoryRunnerWrite || existing?.factoryRunnerProjectId)
    record.factoryRunnerProjectId = existing?.factoryRunnerProjectId;
  if (!options.factoryRunnerWrite || existing?.factoryPrivateAcceptance)
    record.factoryPrivateAcceptance = existing?.factoryPrivateAcceptance;
  if (!options.factoryAcceptanceReplyWrite) {
    record.factoryAcceptanceReply = existing?.factoryAcceptanceReply;
    record.factoryAcceptanceReplySeq = existing?.factoryAcceptanceReplySeq;
  }
  if (!options.workerGovernanceWrite || existing?.workerGovernance)
    record.workerGovernance = existing?.workerGovernance;
}

// Snapshot writers cannot rewrite state owned by dedicated serialized mutations.
function preserveOwnedRecordFields({ record, existing, options }: OwnedRecordFields): void {
  if (!options.checklistWrite) preserveManagedChecklist(record, existing);
  preserveLaunchProvenance({ record, existing, options });
  preserveHistoryLookupsOff(record, existing);
  if (!options.checklistWakeWrite)
    record.checklistWakeGenerations = existing?.checklistWakeGenerations;
  if (!existing) return;
  if (!options.goalReviewWrite) record.blockedGoalReviewNeeded = existing.blockedGoalReviewNeeded;
  if (!options.journalWrite) record.journal = existing.journal;
  if (!options.questionsWrite) {
    record.questions = existing.questions;
    record.leadLaunches = existing.leadLaunches;
  }
  // The creator is recorded with the thread's first write and never changes afterwards (#659).
  if (existing.createdByAgentId !== undefined) record.createdByAgentId = existing.createdByAgentId;
  if (!options.manualStopWrite) record.manuallyStoppedAt = existing.manuallyStoppedAt;
  // A session loaded again does not know of it, and an owner who took part did so for good.
  record.ownerAnsweredPermissionAt ??= existing.ownerAnsweredPermissionAt;
  if (!options.blockedReviewWrite) {
    record.providerLimitReviewAt = existing.providerLimitReviewAt;
    record.lastBlockedReviewAt = existing.lastBlockedReviewAt;
    record.blockedReviewCount = existing.blockedReviewCount;
  }
  if (!options.stopFactsWrite) {
    for (const key of STOP_FACT_KEYS) record[key] = existing[key];
  }
}

/**
 * A write still holding the session a native copy replaced (read before the copy, written after)
 * keeps the copy, so it never points the thread back at the original another program holds.
 */
function preserveCopiedNativeSession(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null,
): void {
  const copy = existing?.persistence;
  const forkedFrom = copy?.metadata?.forkedFrom;
  if (!copy || typeof forkedFrom !== "string" || !record.persistence) return;
  if (record.persistence.provider !== copy.provider) return;
  if (record.persistence.sessionId === copy.sessionId) {
    record.persistence.metadata = { ...record.persistence.metadata, forkedFrom };
  } else if (record.persistence.sessionId === forkedFrom) {
    record.persistence = copy;
  }
}

/**
 * Turning history lookups off is permanent, so a writer holding a copy from before it, such as a
 * rename of an unloaded thread, cannot undo it. A copy without switches is left as it is.
 */
function preserveHistoryLookupsOff(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null,
): void {
  const off = existing?.profileSwitches?.find((entry) => entry.historyLookup?.turnedOffAt)
    ?.historyLookup?.turnedOffAt;
  const switches = record.profileSwitches;
  if (!off || !switches?.length) return;
  if (switches.some((entry) => entry.historyLookup?.turnedOffAt !== undefined)) return;
  record.profileSwitches = turnOffHistoryLookups(switches, off);
}

/** Tool access is fixed at creation. No later snapshot or update can widen it. */
function preserveToolAccess(record: StoredAgentRecord, existing: StoredAgentRecord | null): void {
  if (existing?.config?.factoryCodexBoundary) {
    record.config = {
      ...record.config,
      factoryCodexBoundary: existing.config.factoryCodexBoundary,
    };
  }
  if (existing?.config?.factoryReviewHead) {
    record.config = { ...record.config, factoryReviewHead: existing.config.factoryReviewHead };
  }
  if (existing?.config?.toolAccess === "none" && record.config?.toolAccess !== "none") {
    record.config = { ...record.config, toolAccess: "none" };
  }
}

/** Finished launch records kept for audit beyond the open ones. */
const RETAINED_LEAD_LAUNCHES = 20;

class CorruptJournalError extends Error {
  constructor(cause: unknown) {
    super("Agent journal file is not a valid journal", { cause });
    this.name = "CorruptJournalError";
  }
}

function sameJournalPayload(left: AgentJournalEntry, right: AgentJournalEntry): boolean {
  return left.text === right.text && left.machineContext === right.machineContext;
}
