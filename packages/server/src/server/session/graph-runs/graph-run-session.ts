import type pino from "pino";

import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { RunService } from "../../runs/service.js";

export type SessionGraphRuns = Pick<RunService, "listRuns" | "showRun" | "stopRun">;

type GraphRunRequest = Extract<
  SessionInboundMessage,
  { type: "graph.run.list.request" | "graph.run.get.request" | "graph.run.stop.request" }
>;

export interface GraphRunSessionOptions {
  /** Null or undefined while the Host's configuration leaves graph runs off. */
  runs: SessionGraphRuns | null | undefined;
  /** Answers only the connection that asked. */
  reply(message: SessionOutboundMessage): void;
  /** Whether the request being handled comes from the owner's own app. */
  isOwnerApp(): boolean;
  logger: pino.Logger;
}

const OFF = "Graph runs are switched off on this Host.";
const NOT_OWNER = "Only your own app, signed in with this Host's password, can see graph runs.";
const DEFAULT_LIMIT = 100;
const MOST_LISTED = 200;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function limitOf(asked: number | undefined): number {
  if (asked === undefined || !Number.isFinite(asked)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(asked), 1), MOST_LISTED);
}

/** What an app may ask about runs of saved graphs. */
export class GraphRunSession {
  constructor(private readonly options: GraphRunSessionOptions) {}

  async handle(request: GraphRunRequest): Promise<void> {
    switch (request.type) {
      case "graph.run.list.request":
        return this.list(request);
      case "graph.run.get.request":
        return this.get(request);
      case "graph.run.stop.request":
        return this.stop(request);
    }
  }

  private async list({
    requestId,
    limit,
  }: Extract<GraphRunRequest, { type: "graph.run.list.request" }>): Promise<void> {
    const { runs, reply, isOwnerApp, logger } = this.options;
    const type = "graph.run.list.response";
    if (!isOwnerApp() || !runs) {
      reply({ type, payload: { requestId, runs: [], error: runs ? NOT_OWNER : OFF } });
      return;
    }
    try {
      const listing = await runs.listRuns(limitOf(limit));
      reply({ type, payload: { requestId, ...listing, error: null } });
    } catch (error) {
      logger.warn({ err: error }, "Graph runs could not be listed");
      reply({ type, payload: { requestId, runs: [], error: messageOf(error) } });
    }
  }

  private async get({
    requestId,
    runId,
  }: Extract<GraphRunRequest, { type: "graph.run.get.request" }>): Promise<void> {
    const { runs, reply, isOwnerApp, logger } = this.options;
    const type = "graph.run.get.response";
    if (!isOwnerApp() || !runs) {
      reply({ type, payload: { requestId, runId, run: null, error: runs ? NOT_OWNER : OFF } });
      return;
    }
    try {
      reply({
        type,
        payload: { requestId, runId, run: await runs.showRun(runId), error: null },
      });
    } catch (error) {
      logger.warn({ err: error, runId }, "A graph run could not be shown");
      reply({ type, payload: { requestId, runId, run: null, error: messageOf(error) } });
    }
  }

  private async stop({
    requestId,
    runId,
  }: Extract<GraphRunRequest, { type: "graph.run.stop.request" }>): Promise<void> {
    const { runs, reply, isOwnerApp, logger } = this.options;
    const refuse = (code: string, error: string): void =>
      reply({
        type: "graph.run.stop.response",
        payload: { requestId, runId, accepted: false, code, error },
      });
    // Before anything else, so a stranger learns nothing about which runs exist.
    if (!isOwnerApp()) {
      refuse("owner_only", "Only your own app can stop a run.");
      return;
    }
    if (!runs) {
      refuse("refused", OFF);
      return;
    }
    try {
      const verdict = await runs.stopRun(runId, { kind: "owner" });
      if (verdict.kind === "refused") {
        refuse("refused", verdict.reason);
        return;
      }
      reply({
        type: "graph.run.stop.response",
        payload: { requestId, runId, accepted: true, code: null, error: null },
      });
    } catch (error) {
      logger.warn({ err: error, runId }, "A graph run could not be stopped");
      refuse("failed", messageOf(error));
    }
  }
}
