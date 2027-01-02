import { z } from "zod";
import type { JsonValue } from "./agent-types.js";

// Values already crossed JSON transport; avoid recursive AOT JSON code generation.
const JsonWireValueSchema = z.unknown() as z.ZodType<JsonValue>;

/** One acceptance check. Progress is the share of passed checks when an item has any. */
export const AgentTaskCheckSchema = z.object({
  text: z.string(),
  done: z.boolean(),
});

/** Targets are structural on the wire; mutation normalization validates their semantics. */
export const ChecklistWakeConditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deadline"), at: z.string() }),
  z.object({
    kind: z.literal("github_pull_request"),
    owner: z.string(),
    repository: z.string(),
    number: z.number(),
    state: z.enum(["merged", "closed"]),
  }),
  z.object({
    kind: z.literal("github_workflow_run"),
    owner: z.string(),
    repository: z.string(),
    runId: z.number(),
    attempt: z.number(),
  }),
  z.object({
    kind: z.literal("github_required_checks"),
    owner: z.string(),
    repository: z.string(),
    number: z.number(),
    headSha: z.string(),
    checks: z.array(z.string()),
  }),
]);
export type ChecklistWakeCondition = z.infer<typeof ChecklistWakeConditionSchema>;

export const AgentTaskItemSchema = z.object({
  text: z.string(),
  completed: z.boolean(),
  id: z.string().optional(),
  status: z.enum(["pending", "in_progress", "review", "blocked", "completed"]).optional(),
  activeForm: z.string().optional(),
  description: z.string().optional(),
  owner: z.string().optional(),
  // COMPAT(checklistMonitorTimestamps): added 2027-01-01; older apps ignore optional fields.
  category: z.string().optional(),
  blockedBy: z.array(z.string()).optional(),
  metadata: z.record(z.string(), JsonWireValueSchema).optional(),
  source: z.enum(["vorteo", "provider"]).optional(),
  wakeCondition: ChecklistWakeConditionSchema.optional(),
  // COMPAT(checklistProgress): added October 2026; older apps ignore both fields.
  progress: z.number().optional(),
  checks: z.array(AgentTaskCheckSchema).optional(),
  // COMPAT(checklistMonitorTimestamps): added 2027-01-01; older apps ignore these optional fields.
  createdAt: z.string().optional(),
  startedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  completedAt: z.string().optional(),
  validatedAt: z.string().optional(),
  archivedAt: z.string().optional(),
  // COMPAT(globalTasksProjection): added 2027-01-01; compact directory summary fields; older apps ignore them.
  checksSummary: z
    .object({
      passed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .optional(),
  wakeConditionKind: z.string().max(64).optional(),
  linkedAgentId: z.string().max(128).optional(),
});

const TaskFields = {
  wakeCondition: ChecklistWakeConditionSchema.nullable().optional(),
  text: z.string().min(1).max(1000),
  description: z.string().max(20000).optional(),
  activeForm: z.string().max(1000).optional(),
  owner: z.string().max(200).optional(),
  category: z.string().max(120).nullable().optional(),
  blockedBy: z.array(z.string().min(1)).max(500).optional(),
  metadata: z.record(z.string(), JsonWireValueSchema).optional(),
  /** An estimate from 0 to 100, or null to stop tracking progress. Ignored when checks exist. */
  progress: z.number().min(0).max(100).nullable().optional(),
  checks: z
    .array(z.object({ text: z.string().min(1).max(300), done: z.boolean() }).strict())
    .max(20)
    .optional(),
};

export const ChecklistMutationSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("create"),
      id: z.string().min(1).max(200).optional(),
      ...TaskFields,
    })
    .strict(),
  z
    .object({
      operation: z.literal("update"),
      expectedTask: AgentTaskItemSchema.optional(),
      id: z.string().min(1),
      ...TaskFields,
      text: TaskFields.text.optional(),
      status: z.enum(["pending", "in_progress", "review", "blocked", "completed"]).optional(),
      addBlocks: z.array(z.string().min(1)).max(500).optional(),
      addBlockedBy: z.array(z.string().min(1)).max(500).optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("delete"),
      id: z.string().min(1),
      expectedTask: AgentTaskItemSchema.optional(),
    })
    .strict(),
  z.object({ operation: z.literal("reorder"), ids: z.array(z.string()).max(2500) }).strict(),
  z
    .object({
      operation: z.literal("validate"),
      ids: z.array(z.string().min(1)).min(1).max(500),
      validated: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("archive"),
      ids: z.array(z.string().min(1)).min(1).max(500),
      archived: z.boolean().optional(),
    })
    .strict(),
]);

export type ChecklistMutation = z.infer<typeof ChecklistMutationSchema>;

export const ChecklistGetFilterSchema = z.enum(["all", "active", "completed", "archived"]);
export type ChecklistGetFilter = z.infer<typeof ChecklistGetFilterSchema>;

export const ChecklistGetRequestSchema = z.object({
  type: z.literal("agent.checklist.get.request"),
  agentId: z.string(),
  requestId: z.string(),
  // COMPAT(globalTasksProjection): added 2027-01-01; optional pagination and filtering for archived/historical tasks.
  filter: ChecklistGetFilterSchema.optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export const ChecklistMutateRequestSchema = z.object({
  type: z.literal("agent.checklist.mutate.request"),
  agentId: z.string(),
  requestId: z.string(),
  mutation: ChecklistMutationSchema,
});
const ChecklistResultSchema = z.object({
  agentId: z.string(),
  requestId: z.string(),
  tasks: z.array(AgentTaskItemSchema).nullable(),
  // COMPAT(globalTasksProjection): added 2027-01-01; present when paginated get requests filter tasks.
  total: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
  error: z.string().nullable(),
});
export const ChecklistGetResponseSchema = z.object({
  type: z.literal("agent.checklist.get.response"),
  payload: ChecklistResultSchema,
});
export const ChecklistMutateResponseSchema = z.object({
  type: z.literal("agent.checklist.mutate.response"),
  payload: ChecklistResultSchema,
});
