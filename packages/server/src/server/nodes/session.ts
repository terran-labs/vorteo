import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { collectHostTelemetry } from "./host-telemetry.js";
import type { ExecutionNodeRegistry } from "./registry.js";

type NodeRequest<T extends SessionInboundMessage["type"]> = Extract<
  SessionInboundMessage,
  { type: T }
>;

export class ExecutionNodeSession {
  constructor(
    private readonly registry: ExecutionNodeRegistry,
    private readonly emit: (message: SessionOutboundMessage) => void,
  ) {}

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    if (!message.type.startsWith("nodes.")) return;
    return this.handle(message);
  }

  private async handle(message: SessionInboundMessage): Promise<void> {
    const requestId = "requestId" in message ? message.requestId : undefined;
    try {
      switch (message.type) {
        case "nodes.list.request": {
          const [nodes, hostTelemetry] = await Promise.all([
            this.registry.listNodes(),
            collectHostTelemetry(),
          ]);
          this.emit({
            type: "nodes.list.response",
            payload: {
              requestId: message.requestId,
              nodes,
              hostTelemetry,
            },
          });
          return;
        }

        case "nodes.pair.create.request": {
          const req = message as NodeRequest<"nodes.pair.create.request">;
          const offer = await this.registry.createPairingOffer({
            hostEndpoint: req.hostEndpoint,
            direction: req.direction,
            ttlMinutes: req.ttlMinutes,
          });
          this.emit({
            type: "nodes.pair.create.response",
            payload: { requestId: req.requestId, offer },
          });
          return;
        }

        case "nodes.register.request": {
          const req = message as NodeRequest<"nodes.register.request">;
          const node = await this.registry.registerNode(req.input);
          this.emit({
            type: "nodes.register.response",
            payload: { requestId: req.requestId, node },
          });
          return;
        }

        case "nodes.remove.request": {
          const req = message as NodeRequest<"nodes.remove.request">;
          await this.registry.removeNode(req.nodeId);
          this.emit({
            type: "nodes.remove.response",
            payload: { requestId: req.requestId, nodeId: req.nodeId },
          });
          return;
        }

        case "nodes.refresh.request": {
          const req = message as NodeRequest<"nodes.refresh.request">;
          const [nodes, hostTelemetry] = await Promise.all([
            this.registry.refreshNodes(req.nodeId),
            collectHostTelemetry(),
          ]);
          this.emit({
            type: "nodes.refresh.response",
            payload: { requestId: req.requestId, nodes, hostTelemetry },
          });
          return;
        }

        case "nodes.audit.list.request": {
          const req = message as NodeRequest<"nodes.audit.list.request">;
          const res = await this.registry.syncAndListAudit(req.nodeId, req.limit ?? 100);
          this.emit({
            type: "nodes.audit.list.response",
            payload: {
              requestId: req.requestId,
              nodeId: req.nodeId,
              ...res,
            },
          });
          return;
        }

        case "nodes.drain.request": {
          const req = message as NodeRequest<"nodes.drain.request">;
          const node = await this.registry.setDrain(req.nodeId, req.draining);
          this.emit({
            type: "nodes.drain.response",
            payload: { requestId: req.requestId, node },
          });
          return;
        }

        case "nodes.update.request": {
          const req = message as NodeRequest<"nodes.update.request">;
          const { result, node } = await this.registry.updateNode(req.nodeId, {
            tag: req.tag,
            channel: req.channel,
            dryRun: req.dryRun,
          });
          this.emit({
            type: "nodes.update.response",
            payload: { requestId: req.requestId, result, node },
          });
          return;
        }

        case "nodes.rename.request": {
          const req = message as NodeRequest<"nodes.rename.request">;
          const node = await this.registry.renameNode(req.nodeId, req.label);
          this.emit({
            type: "nodes.rename.response",
            payload: { requestId: req.requestId, node },
          });
          return;
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (requestId) {
        this.emit({
          type: "rpc_error",
          payload: {
            requestId,
            requestType: message.type,
            code: "node_error",
            error: msg,
          },
        });
      }
    }
  }
}
