import { randomUUID } from "node:crypto";
import { isAccountOrderHoldError } from "./account-order/hold-error.js";
import { automaticQueueItemId } from "../message-queue/automatic-items.js";
import type { Logger } from "pino";

import type { AgentPermissionResponse, AgentPermissionResult } from "./agent-sdk-types.js";
import { startAgentRun, type AgentRunController } from "./agent-prompt.js";

export interface PermissionResponseAgentManager extends AgentRunController {
  respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
    answeredBy: { ownerAdmitted: boolean; mayBeOwner?: boolean },
  ): Promise<AgentPermissionResult | void>;
}

export interface RespondToAgentPermissionParams {
  agentManager: PermissionResponseAgentManager;
  agentId: string;
  requestId: string;
  response: AgentPermissionResponse;
  /** Whether the answer comes from the owner's own app; a held thread accepts no other. */
  ownerAdmitted: boolean;
  /** Whether it came from a client, which the owner may be using, and not from an agent's tool. */
  mayBeOwner?: boolean;
  logger: Logger;
}

export async function respondToAgentPermission(
  params: RespondToAgentPermissionParams,
): Promise<void> {
  const { agentManager, agentId, requestId, response, ownerAdmitted, mayBeOwner, logger } = params;
  logger.debug(
    { agentId, requestId },
    `Handling permission response for agent ${agentId}, request ${requestId}`,
  );

  const result = await agentManager.respondToPermission(agentId, requestId, response, {
    ownerAdmitted,
    mayBeOwner,
  });
  logger.debug({ agentId }, `Permission response forwarded to agent ${agentId}`);

  if (result?.followUpPrompt) {
    logger.debug({ agentId }, "Permission response requires follow-up turn, starting agent stream");
    try {
      await startAgentRun(agentManager, agentId, result.followUpPrompt, logger, {
        replaceRunning: true,
      });
    } catch (error) {
      // The thread's account would bill, or is at its owner's floor: the follow-up waits in its queue instead.
      const queue = agentManager.queueOwnerMessage?.bind(agentManager);
      if (!isAccountOrderHoldError(error) || typeof result.followUpPrompt !== "string" || !queue)
        throw error;
      const id = ownerAdmitted ? randomUUID() : automaticQueueItemId();
      await queue(agentId, id, result.followUpPrompt);
    }
  }
}
