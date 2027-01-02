import type { AgentTaskItem } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentManager } from "../agent-manager.js";
import {
  PaseoToolInputError,
  type PaseoToolDefinition,
  type PaseoToolResult,
} from "../tools/types.js";
import {
  ChecklistMutationSchema,
  ChecklistError,
  MAX_CHECKLIST_BATCH,
  findCreatedChecklistTask,
  type ChecklistMutation,
} from "./model.js";

const ReadChecklistSchema = z
  .object({ id: z.string().optional(), source: z.enum(["vorteo", "provider"]).optional() })
  .strict();
// `mutation` is the original single-change form; `mutations` is an ordered all-or-nothing batch.
// Exactly one is required, and null counts as absent because some providers send null for an
// omitted optional field. The handler checks that, so a single-mutation call reports the same
// validation errors it always has.
//
// The MCP tool schema uses a flat object shape without discriminated unions so providers such as
// Antigravity register update_checklist instead of dropping nested oneOf schemas. The handler
// still validates every single and batched mutation with ChecklistMutationSchema before applying.
const WAKE_CONDITION_VARIANT_KEYS: Record<string, readonly string[]> = {
  deadline: ["kind", "at"],
  github_pull_request: ["kind", "owner", "repository", "number", "state"],
  github_workflow_run: ["kind", "owner", "repository", "runId", "attempt"],
  github_required_checks: ["kind", "owner", "repository", "number", "headSha", "checks"],
};

function stripIrrelevantWakeConditionFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const allowedKeys =
    typeof record.kind === "string" && Object.hasOwn(WAKE_CONDITION_VARIANT_KEYS, record.kind)
      ? WAKE_CONDITION_VARIANT_KEYS[record.kind]
      : undefined;
  if (!allowedKeys) return value;
  const filtered: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (Object.hasOwn(record, key)) filtered[key] = record[key];
  }
  return filtered;
}

const ChecklistWakeConditionToolSchema = z.preprocess(
  stripIrrelevantWakeConditionFields,
  z.object({
    kind: z.enum([
      "deadline",
      "github_pull_request",
      "github_workflow_run",
      "github_required_checks",
    ]),
    at: z.string().optional().describe("ISO UTC deadline."),
    owner: z.string().optional(),
    repository: z.string().optional(),
    number: z.number().optional(),
    state: z.enum(["merged", "closed"]).optional().describe("PR target state."),
    runId: z.number().optional(),
    attempt: z.number().optional(),
    headSha: z.string().optional().describe("Pinned PR head SHA."),
    checks: z.array(z.string()).optional(),
  }),
);

const ChecklistCheckToolSchema = z
  .object({
    text: z.string(),
    done: z.boolean(),
  })
  .strict();

const ChecklistMutationToolSchema = z
  .object({
    operation: z.enum(["create", "update", "delete", "reorder"]),
    id: z.string().optional(),
    text: z.string().optional(),
    status: z.enum(["pending", "in_progress", "review", "blocked", "completed"]).optional(),
    description: z.string().optional().describe("Criteria or blocker."),
    activeForm: z.string().optional(),
    owner: z.string().optional().describe("Owner ('' clears)."),
    category: z.string().nullable().optional().describe("Category (''/null clears)."),
    blockedBy: z.array(z.string()).optional().describe("Replace prerequisites."),
    addBlocks: z.array(z.string()).optional().describe("Add dependents."),
    addBlockedBy: z.array(z.string()).optional().describe("Add prerequisites."),
    metadata: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Merge by key; null deletes (8 KiB max)."),
    progress: z.number().nullable().optional().describe("0-100 or null."),
    checks: z.array(ChecklistCheckToolSchema).optional().describe("Up to 20 checks."),
    wakeCondition: ChecklistWakeConditionToolSchema.nullable()
      .optional()
      .describe("Null clears wake condition."),
    expectedTask: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Concurrency guard snapshot."),
    ids: z.array(z.string()).optional().describe("Active or all Vorteo IDs."),
  })
  .strict();

const nullAsUndefined = (value: unknown): unknown => (value === null ? undefined : value);

const UpdateChecklistToolSchema = z
  .object({
    mutation: z.preprocess(nullAsUndefined, ChecklistMutationToolSchema.optional()).optional(),
    mutations: z
      .preprocess(
        nullAsUndefined,
        z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_CHECKLIST_BATCH).optional(),
      )
      .optional()
      .describe("Atomic batch of 1-20 mutations."),
  })
  .strict();

const UpdateChecklistSchema = z
  .object({
    mutation: ChecklistMutationSchema.nullable().optional(),
    mutations: z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .max(MAX_CHECKLIST_BATCH)
      .nullable()
      .optional()
      .describe("Each item has the same shape as mutation."),
  })
  .strict();

/** Validate every batch item strictly before any is applied, naming the first invalid one. */
function parseBatch(items: Record<string, unknown>[]): ChecklistMutation[] {
  return items.map((item, index) => {
    const parsed = ChecklistMutationSchema.safeParse(item);
    if (
      parsed.success &&
      parsed.data.operation !== "validate" &&
      parsed.data.operation !== "archive"
    ) {
      return parsed.data;
    }
    if (parsed.success) {
      throw new ChecklistError(
        "invalid",
        `Mutation ${index + 1} of ${items.length} cannot validate or archive tasks; only the owner validates or archives completed tasks.`,
      );
    }
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "mutation"}: ${issue.message}`)
      .join("; ");
    throw new PaseoToolInputError(
      `Mutation ${index + 1} of ${items.length} is invalid, so none were applied: ${issues}`,
      parsed.error.issues,
    );
  });
}

function result(value: unknown): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

// Keep routine tool results bounded even when legacy tasks contain large metadata.
// Omit per-task lifecycle timestamps from list responses so agents do not pay for six extra
// fields per row on every checklist read; lookup by ID still returns the full task record.
function compactTask(task: AgentTaskItem) {
  const { id, text, owner, category, blockedBy, progress, source, wakeCondition } = task;
  const status = task.status ?? (task.completed ? "completed" : "pending");
  const description = task.description?.slice(0, 200);
  const checks = task.checks
    ? { total: task.checks.length, done: task.checks.filter((check) => check.done).length }
    : undefined;
  return {
    id,
    text,
    status,
    source,
    owner,
    ...(category ? { category } : {}),
    blockedBy,
    progress,
    checks,
    description,
    wakeCondition,
  };
}

/**
 * Apply a batch and report it once: the affected compact tasks in checklist order, any deleted
 * IDs, the final order when the batch reordered, and one summary.
 */
async function applyBatch(
  manager: Pick<AgentManager, "mutateChecklist">,
  callerAgentId: string,
  input: ChecklistMutation[],
) {
  // Fix generated IDs up front, exactly as the model would, so created tasks can be reported.
  const mutations = input.map((mutation) =>
    mutation.operation === "create" && mutation.id === undefined
      ? { ...mutation, id: randomUUID() }
      : mutation,
  );
  const tasks = await manager.mutateChecklist(callerAgentId, mutations);
  const managed = tasks.filter((task) => task.source === "vorteo");
  const remaining = new Set(managed.map((task) => task.id));
  const affected = new Set<string>();
  const deleted: string[] = [];
  for (const mutation of mutations) {
    if (
      mutation.operation === "reorder" ||
      mutation.operation === "validate" ||
      mutation.operation === "archive"
    )
      continue;
    if (mutation.operation === "delete") {
      if (!remaining.has(mutation.id) && !deleted.includes(mutation.id)) deleted.push(mutation.id);
      continue;
    }
    if (mutation.id !== undefined) affected.add(mutation.id);
    if (mutation.operation === "update")
      for (const id of mutation.addBlocks ?? []) affected.add(id);
  }
  const reordered = mutations.some((mutation) => mutation.operation === "reorder");
  const visibleManaged = managed.filter((task) => !task.archivedAt);
  return {
    tasks: managed.filter((task) => affected.has(task.id ?? "")).map(compactTask),
    ...(deleted.length > 0 ? { deleted } : {}),
    ...(reordered ? { ids: visibleManaged.map((task) => task.id) } : {}),
    summary: summarize(tasks),
  };
}

function summarize(tasks: AgentTaskItem[]) {
  const counts = { pending: 0, in_progress: 0, review: 0, blocked: 0, completed: 0 };
  let archived = 0;
  for (const task of tasks) {
    if (task.archivedAt) {
      archived += 1;
      continue;
    }
    counts[task.status ?? (task.completed ? "completed" : "pending")]++;
  }
  return archived > 0 ? { ...counts, archived } : counts;
}

export function createChecklistTools(
  manager: Pick<AgentManager, "readChecklist" | "mutateChecklist">,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  return [
    {
      name: "get_checklist",
      title: "Read your thread checklist",
      description:
        "List active tasks (archived omitted; archivedCount returned) or fetch by ID. Vorteo IDs win unless source=provider.",
      inputSchema: ReadChecklistSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        const { id, source } = ReadChecklistSchema.parse(input);
        const tasks = manager
          .readChecklist(callerAgentId)
          .filter((item) => source === undefined || (item.source ?? "provider") === source);
        if (id === undefined) {
          const visible = tasks.filter((item) => !item.archivedAt);
          const archivedCount = tasks.length - visible.length;
          return result({
            tasks: visible.map(compactTask),
            archivedCount,
          });
        }
        const task =
          tasks.find((item) => item.id === id && item.source === "vorteo") ??
          tasks.find((item) => item.id === id);
        if (!task) throw new ChecklistError("not_found", `Task ${id} does not exist.`);
        const blocks = tasks
          .filter(
            (item) =>
              (item.source ?? "provider") === (task.source ?? "provider") &&
              item.blockedBy?.includes(id),
          )
          .map((item) => item.id);
        return result({ task, blocks });
      },
    },
    {
      name: "update_checklist",
      title: "Update your thread checklist",
      description: "Edit or reorder Vorteo tasks. Supply IDs to reference new tasks in a batch.",
      inputSchema: UpdateChecklistToolSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) {
          throw new Error("An agent-scoped caller identity is required");
        }
        const parsed = UpdateChecklistSchema.safeParse(input);
        if (!parsed.success) {
          throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
        }
        const mutation = parsed.data.mutation ?? undefined;
        const mutations = parsed.data.mutations ?? undefined;
        const exactlyOne = "Supply exactly one of mutation or mutations.";
        if (mutation !== undefined && mutations !== undefined) {
          throw new ChecklistError("invalid", exactlyOne);
        }
        if (mutations !== undefined) {
          return result(await applyBatch(manager, callerAgentId, parseBatch(mutations)));
        }
        if (mutation === undefined) throw new ChecklistError("invalid", exactlyOne);
        if (mutation.operation === "validate" || mutation.operation === "archive") {
          throw new ChecklistError(
            "invalid",
            "Only the owner can validate or archive completed tasks.",
          );
        }
        const previous =
          mutation.operation === "create" ? manager.readChecklist(callerAgentId) : [];
        const tasks = await manager.mutateChecklist(callerAgentId, mutation);
        const summary = summarize(tasks);
        if (mutation.operation === "delete") return result({ id: mutation.id, summary });
        if (mutation.operation === "reorder") return result({ ids: mutation.ids, summary });
        if (mutation.operation === "create") {
          return result({ task: compactTask(findCreatedChecklistTask(previous, tasks)), summary });
        }
        const affected = tasks.filter(
          (task) =>
            task.source === "vorteo" &&
            (task.id === mutation.id || mutation.addBlocks?.includes(task.id ?? "")),
        );
        return result({ tasks: affected.map(compactTask), summary });
      },
    },
  ];
}
