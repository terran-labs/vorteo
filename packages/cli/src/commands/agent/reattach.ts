import type { Command } from "commander";
import { connectToDaemon, resolveAgentId } from "../../utils/client.js";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

interface AgentReattachResult {
  agentId: string;
  parentAgentId: string;
  status: "attached";
}

const reattachSchema: OutputSchema<AgentReattachResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "PARENT ID", field: "parentAgentId" },
    { header: "STATUS", field: "status" },
  ],
};

export async function runReattachCommand(
  agentIdArg: string,
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AgentReattachResult>> {
  const parent = typeof options.parent === "string" ? options.parent : "";
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const payload = await client.fetchAgents({ filter: { includeArchived: true } });
    const agents = payload.entries.map((entry: { agent: AgentSnapshotPayload }) => entry.agent);
    const agentId = resolveAgentId(agentIdArg, agents);
    if (!agentId) {
      throw {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
      } satisfies CommandError;
    }
    const parentAgentId = resolveAgentId(parent, agents);
    if (!parentAgentId) {
      throw {
        code: "AGENT_NOT_FOUND",
        message: `Parent agent not found: ${parent}`,
      } satisfies CommandError;
    }
    await client.attachAgent(agentId, parentAgentId, { subscribe: options.subscribe === true });
    return {
      type: "single",
      data: { agentId, parentAgentId, status: "attached" },
      schema: reattachSchema,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}
