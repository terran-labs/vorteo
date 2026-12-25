import type { GraphPracticeProject } from "@getpaseo/protocol/graph-practice";
import type pino from "pino";

import type { PracticeControl } from "../../factory/lean/practice/control.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";

export type SessionGraphPractice = Pick<PracticeControl, "show" | "set">;

type PracticeRequest = Extract<
  SessionInboundMessage,
  { type: "graph.practice.get.request" | "graph.practice.set.request" }
>;
type Asked<Type extends PracticeRequest["type"]> = Extract<PracticeRequest, { type: Type }>;

export interface GraphPracticeSessionOptions {
  /** Null or undefined while graph runs are off, or while this daemon has no Factory. */
  practice: SessionGraphPractice | null | undefined;
  /** Answers only the connection that asked. */
  reply(message: SessionOutboundMessage): void;
  /** Whether the request being handled comes from the owner's own app. */
  isOwnerApp(): boolean;
  logger: pino.Logger;
}

interface Refusal {
  code: string | null;
  error: string | null;
}

const ANSWERED: Refusal = { code: null, error: null };

/** What an app may ask about practice mode, and the only way to turn it on or off. */
export class GraphPracticeSession {
  constructor(private readonly options: GraphPracticeSessionOptions) {}

  async handle(request: PracticeRequest): Promise<void> {
    if (request.type === "graph.practice.get.request") return this.get(request);
    return this.set(request);
  }

  /** What both requests go through. Null once `refuse` has said why nothing came of it. */
  private async attempt<Result>(
    what: string,
    refuse: (refusal: Refusal) => void,
    work: (practice: SessionGraphPractice) => Promise<Result>,
  ): Promise<Result | null> {
    const { practice, isOwnerApp, logger } = this.options;
    // Before anything else, so a stranger learns nothing about which projects there are.
    if (!isOwnerApp()) {
      refuse({
        code: "owner_only",
        error: "Only your own app, signed in with this Host's password, can use practice mode.",
      });
      return null;
    }
    if (!practice) {
      refuse({ code: "refused", error: "Practice mode is not available on this Host." });
      return null;
    }
    try {
      return await work(practice);
    } catch (error) {
      logger.warn({ err: error }, what);
      refuse({ code: "failed", error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  private async get({ requestId, graphId }: Asked<"graph.practice.get.request">): Promise<void> {
    const reply = (projects: GraphPracticeProject[], refusal: Refusal): void =>
      this.options.reply({
        type: "graph.practice.get.response",
        payload: { requestId, graphId, projects, ...refusal },
      });
    const projects = await this.attempt(
      "Practice mode could not be read",
      (refusal) => reply([], refusal),
      (practice) => practice.show(graphId),
    );
    if (projects) reply(projects, ANSWERED);
  }

  private async set(request: Asked<"graph.practice.set.request">): Promise<void> {
    const { requestId, projectId, graphId, version, mode, expected } = request;
    const reply = (project: GraphPracticeProject | null, refusal: Refusal): void =>
      this.options.reply({
        type: "graph.practice.set.response",
        payload: { requestId, projectId, project, ...refusal },
      });
    const answer = await this.attempt(
      "Practice mode could not be turned on or off",
      (refusal) => reply(null, refusal),
      (practice) => practice.set({ projectId, graphId, version, mode, expected }),
    );
    if (answer?.kind === "done") reply(answer.project, ANSWERED);
    if (answer?.kind === "refused") reply(null, { code: "refused", error: answer.reason });
    if (answer?.kind === "changed")
      reply(answer.project, { code: "changed", error: answer.reason });
  }
}
