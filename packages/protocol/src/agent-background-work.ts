import { z } from "zod";

/**
 * Work an agent left running after its turn ended and that can wake the thread by itself: a
 * provider-owned background command or monitor. Ordinary tool calls that finish inside a turn
 * are never listed.
 *
 * The daemon reports what the provider announces; it does not own these processes. They end
 * with the provider runtime, which is what `lost` records.
 */
export const AGENT_BACKGROUND_WORK_KINDS = ["command", "monitor"] as const;
export type AgentBackgroundWorkKind = (typeof AGENT_BACKGROUND_WORK_KINDS)[number];

export const AGENT_BACKGROUND_WORK_STATUSES = [
  "running",
  "completed",
  "failed",
  "stopped",
  "lost",
] as const;
export type AgentBackgroundWorkStatus = (typeof AGENT_BACKGROUND_WORK_STATUSES)[number];

export const AgentBackgroundWorkItemSchema = z.object({
  id: z.string(),
  // Open strings rather than enums: a newer daemon may report a kind or status this client does
  // not know yet, and one unknown row must not fail the whole agent snapshot.
  kind: z.string(),
  status: z.string(),
  title: z.string().nullable(),
  // The command line for a command or monitor. Provider-owned display text.
  detail: z.string().nullable().optional(),
  // The provider's own account of how it ended. Display text; clients must not parse it.
  summary: z.string().nullable().optional(),
  startedAt: z.string(),
  endedAt: z.string().nullable().optional(),
  toolCallId: z.string().nullable().optional(),
  // Set when a provider subagent started the work, not the agent itself.
  ownerSubagentId: z.string().nullable().optional(),
});
export type AgentBackgroundWorkItem = z.infer<typeof AgentBackgroundWorkItemSchema>;

export function isAgentBackgroundWorkRunning(item: Pick<AgentBackgroundWorkItem, "status">) {
  return item.status === "running";
}
