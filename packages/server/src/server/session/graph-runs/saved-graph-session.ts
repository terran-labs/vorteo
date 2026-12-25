import type { GraphDraftProblem, GraphStatistics, GraphSummary } from "@getpaseo/protocol/graphs";
import type pino from "pino";
import { ZodError } from "zod";

import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import { problemOfCheck, problemsOfFormat } from "../../runs/graph/draft-problems.js";
import { GraphNotFoundError } from "../../runs/graph/store.js";
import type { RunService } from "../../runs/service.js";

export type SessionSavedGraphs = Pick<RunService, "graphs" | "graphStatistics">;

type SavedGraphRequest = Extract<
  SessionInboundMessage,
  {
    type:
      | "graph.list.request"
      | "graph.get.request"
      | "graph.check.request"
      | "graph.save.request"
      | "graph.get_statistics.request";
  }
>;
type Asked<Type extends SavedGraphRequest["type"]> = Extract<SavedGraphRequest, { type: Type }>;
type SaveAnswer = Extract<SessionOutboundMessage, { type: "graph.save.response" }>["payload"];

export interface SavedGraphSessionOptions {
  /** Null or undefined while the Host's configuration leaves graph runs off. */
  runs: SessionSavedGraphs | null | undefined;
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

/** What an app may ask about the saved graphs themselves. */
export class SavedGraphSession {
  constructor(private readonly options: SavedGraphSessionOptions) {}

  async handle(request: SavedGraphRequest): Promise<void> {
    switch (request.type) {
      case "graph.list.request":
        return this.list(request);
      case "graph.get.request":
        return this.get(request);
      case "graph.check.request":
        return this.check(request);
      case "graph.save.request":
        return this.save(request);
      case "graph.get_statistics.request":
        return this.statistics(request);
    }
  }

  /** What every request goes through. Null once `refuse` has said why nothing came of it. */
  private async attempt<Result>(
    what: string,
    refuse: (refusal: Refusal) => void,
    work: (runs: SessionSavedGraphs) => Promise<Result>,
  ): Promise<Result | null> {
    const { runs, isOwnerApp, logger } = this.options;
    // Before anything else, so a stranger learns nothing about which graphs exist.
    if (!isOwnerApp()) {
      refuse({
        code: "owner_only",
        error: "Only your own app, signed in with this Host's password, can open saved graphs.",
      });
      return null;
    }
    if (!runs) {
      refuse({ code: "refused", error: "Graph runs are switched off on this Host." });
      return null;
    }
    try {
      return await work(runs);
    } catch (error) {
      logger.warn({ err: error }, what);
      refuse({ code: "failed", error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  private async list({ requestId }: Asked<"graph.list.request">): Promise<void> {
    const reply = (graphs: GraphSummary[], refusal: Refusal): void =>
      this.options.reply({
        type: "graph.list.response",
        payload: { requestId, graphs, ...refusal },
      });
    const listed = await this.attempt(
      "Saved graphs could not be listed",
      (refusal) => reply([], refusal),
      async ({ graphs }) => {
        const summaries: GraphSummary[] = [];
        for (const id of await graphs.ids()) {
          const summary = await graphs.summary(id);
          if (summary) summaries.push(summary);
        }
        return summaries;
      },
    );
    if (listed) reply(listed, ANSWERED);
  }

  private async get({ requestId, graphId, version }: Asked<"graph.get.request">): Promise<void> {
    const reply = (graph: unknown, versions: number[], refusal: Refusal): void =>
      this.options.reply({
        type: "graph.get.response",
        payload: { requestId, graphId, graph, versions, ...refusal },
      });
    let versions: number[] = [];
    const found = await this.attempt(
      "A saved graph could not be read",
      (refusal) => reply(null, versions, refusal),
      async ({ graphs }) => {
        try {
          versions = await graphs.versions(graphId);
          const wanted = version ?? versions.at(-1);
          return { graph: wanted === undefined ? null : await graphs.load(graphId, wanted) };
        } catch (error) {
          if (error instanceof GraphNotFoundError) return { graph: null };
          throw error;
        }
      },
    );
    if (found) reply(found.graph, versions, ANSWERED);
  }

  private async check({ requestId, draft }: Asked<"graph.check.request">): Promise<void> {
    const reply = (problems: GraphDraftProblem[], refusal: Refusal): void =>
      this.options.reply({
        type: "graph.check.response",
        payload: { requestId, problems, ...refusal },
      });
    const problems = await this.attempt(
      "A draft of a graph could not be checked",
      (refusal) => reply([], refusal),
      async ({ graphs }) => {
        try {
          return (await graphs.check(draft)).map(problemOfCheck);
        } catch (error) {
          if (error instanceof ZodError) return problemsOfFormat(error);
          throw error;
        }
      },
    );
    if (problems) reply(problems, ANSWERED);
  }

  private async save({ requestId, draft, basedOn }: Asked<"graph.save.request">): Promise<void> {
    const reply = (answer: Partial<SaveAnswer>): void =>
      this.options.reply({
        type: "graph.save.response",
        payload: { requestId, graph: null, problems: [], ...ANSWERED, ...answer },
      });
    const refuseFor = (problems: GraphDraftProblem[]): void =>
      reply({ code: "problems", problems, error: "This graph cannot be saved as it is." });
    await this.attempt("A graph could not be saved", reply, async ({ graphs }) => {
      try {
        const verdict = await graphs.saveOver(basedOn, draft);
        if (verdict.kind === "saved") reply({ graph: verdict.graph });
        else if (verdict.kind === "refused") refuseFor(verdict.problems.map(problemOfCheck));
        else if (verdict.kind === "unknown-base") {
          const has = verdict.newest === null ? "no version of it" : `version ${verdict.newest}`;
          const error = `This draft was started from version ${basedOn}, and this Host has ${has}.`;
          reply({ code: "refused", error });
        } else {
          const { version } = verdict;
          const error = `Version ${version} was saved after this draft was started.`;
          reply({ code: "newer_version", newestVersion: version, error });
        }
      } catch (error) {
        if (!(error instanceof ZodError)) throw error;
        refuseFor(problemsOfFormat(error));
      }
    });
  }

  private async statistics({
    requestId,
    graphId,
  }: Asked<"graph.get_statistics.request">): Promise<void> {
    const reply = (statistics: GraphStatistics | null, refusal: Refusal): void =>
      this.options.reply({
        type: "graph.get_statistics.response",
        payload: { requestId, graphId, statistics, ...refusal },
      });
    const statistics = await this.attempt(
      "The runs of a graph could not be counted",
      (refusal) => reply(null, refusal),
      (runs) => runs.graphStatistics(graphId),
    );
    if (statistics) reply(statistics, ANSWERED);
  }
}
