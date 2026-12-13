import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { withProviderHome } from "../test-utils/provider-home.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

const LIMIT = "You've hit your session limit · resets 5:20pm (Asia/Singapore)";

interface ScriptedTurn {
  // An API error reply as Claude Code writes it: a synthetic assistant message with `error`.
  errorReply?: string;
  errorCode?: "rate_limit" | "server_error" | "invalid_request";
  // Assistant text the model wrote before or after it.
  before?: string;
  after?: string;
  // A turn Claude starts by itself after this one, as when a background task wakes it.
  wake?: string;
  isError: boolean;
  subtype?:
    | "error_max_turns"
    | "error_during_execution"
    | "error_max_budget_usd"
    | "error_max_structured_output_retries";
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
  };
}

// A query dependency that speaks Claude Code's stream interface, one scripted turn per prompt.
function scriptedQuery(turns: ScriptedTurn[]): ClaudeQueryFactory {
  return ({ prompt }) => {
    let index = 0;
    const assistant = (id: string, text: string, error?: string) => ({
      type: "assistant",
      session_id: "error-session",
      parent_tool_use_id: null,
      uuid: id,
      message: {
        id,
        role: "assistant",
        model: error ? "<synthetic>" : "claude-opus-5-5",
        content: [{ type: "text", text }],
        stop_reason: "stop_sequence",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      ...(error ? { error } : {}),
    });
    // eslint-disable-next-line complexity -- one scripted Claude stream covers every turn shape.
    const messages = (async function* () {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      for await (const _message of prompt) {
        const turn = turns[index];
        index += 1;
        yield {
          type: "system",
          subtype: "init",
          session_id: "error-session",
          permissionMode: "default",
          model: "claude-opus-5-5",
        };
        if (turn.before) yield assistant(`before-${index}`, turn.before);
        if (turn.errorReply)
          yield assistant(`error-${index}`, turn.errorReply, turn.errorCode ?? "rate_limit");
        if (turn.after) yield assistant(`after-${index}`, turn.after);
        yield {
          type: "result",
          subtype: turn.subtype ?? "success",
          session_id: "error-session",
          duration_ms: 1,
          duration_api_ms: 0,
          is_error: turn.isError,
          ...(turn.subtype ? { errors: ["Reached maximum number of turns (1)"] } : {}),
          num_turns: 1,
          result: turn.isError ? (turn.errorReply ?? "") : (turn.after ?? turn.errorReply ?? ""),
          stop_reason: "stop_sequence",
          total_cost_usd: turn.usage?.totalCostUsd ?? 0,
          usage: {
            input_tokens: turn.usage?.inputTokens ?? 0,
            output_tokens: turn.usage?.outputTokens ?? 0,
            cache_read_input_tokens: turn.usage?.cachedInputTokens ?? 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: `result-${index}`,
        };
        if (turn.wake) {
          yield {
            type: "system",
            subtype: "init",
            session_id: "error-session",
            permissionMode: "default",
            model: "claude-opus-5-5",
          };
          yield assistant(`wake-${index}`, turn.wake);
          yield {
            type: "result",
            subtype: "success",
            session_id: "error-session",
            duration_ms: 1,
            duration_api_ms: 0,
            is_error: false,
            num_turns: 1,
            result: turn.wake,
            stop_reason: "stop_sequence",
            total_cost_usd: 0,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 },
            modelUsage: {},
            permission_denials: [],
            uuid: `wake-result-${index}`,
          };
        }
      }
    })();
    return Object.assign(messages, {
      close: () => {
        void messages.return();
      },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      supportedModels: async () => [],
      supportedCommands: async () => [],
    }) as ReturnType<ClaudeQueryFactory>;
  };
}

async function runTurns(turns: ScriptedTurn[], resume?: string) {
  return withProviderHome(async (env) => {
    const home = env.HOME;
    const executable = join(env.PATH, "unavailable");
    const query = scriptedQuery(turns);
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { env: { ...env } },
      resolveBinary: async () => executable,
      resolveBinaryVersion: async () => null,
      queryFactory(input) {
        expect(input.options.resume).toBe(resume);
        expect(input.options.pathToClaudeCodeExecutable).toBe(executable);
        expect(input.options.env).toMatchObject(env);
        expect(Object.keys(input.options.env ?? {})).not.toContain("ANTHROPIC_API_KEY");
        return query(input);
      },
    });
    const config = { provider: "claude", cwd: home };
    const session = resume
      ? await client.resumeSession({ provider: "claude", sessionId: resume, metadata: config })
      : await client.createSession(config);
    try {
      const results = [];
      for (const [index] of turns.entries()) {
        results.push(await collectSessionTurnEvents(session, `turn ${index + 1}`));
      }
      return results;
    } finally {
      await session.close();
    }
  });
}

function assistantTexts(events: Awaited<ReturnType<typeof runTurns>>[number]): string[] {
  return events.flatMap((event) =>
    event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.text] : [],
  );
}

function terminal(events: Awaited<ReturnType<typeof runTurns>>[number]) {
  return events.find(
    (event) =>
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled",
  );
}

test("a resumed conversation refused by Claude fails the turn without adding a reply", async () => {
  const refusal = "API Error: 400 This conversation cannot be continued on this account.";
  const [failed] = await runTurns(
    [{ errorReply: refusal, errorCode: "invalid_request", isError: true }],
    "error-session",
  );
  expect(terminal(failed)).toMatchObject({ type: "turn_failed", error: refusal });
  expect(assistantTexts(failed)).toEqual([]);
});

test("a turn Claude Code ends on an API error fails with the error, shown once", async () => {
  const [limited, overloaded, next] = await runTurns([
    { errorReply: LIMIT, isError: true },
    {
      before: "Checking the deploy doc.",
      errorReply: "API Error: 529 Overloaded",
      errorCode: "server_error",
      isError: true,
    },
    { after: "Done.", isError: false },
  ]);

  expect(terminal(limited)).toMatchObject({
    type: "turn_failed",
    error: LIMIT,
  });
  expect(assistantTexts(limited)).toEqual([]);

  expect(terminal(overloaded)).toMatchObject({
    type: "turn_failed",
    error: "API Error: 529 Overloaded",
  });
  expect(assistantTexts(overloaded)).toEqual(["Checking the deploy doc."]);

  // The session keeps working after a failed turn.
  expect(terminal(next)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(next)).toEqual(["Done."]);
});

test("a failed turn retains its final token counts and cost", async () => {
  const usage = {
    inputTokens: 120,
    cachedInputTokens: 80,
    outputTokens: 30,
    totalCostUsd: 0.012,
  };
  const [failed] = await runTurns([
    { before: "Checking the deploy doc.", errorReply: LIMIT, isError: true, usage },
  ]);

  expect(failed).toContainEqual(
    expect.objectContaining({ type: "usage_updated", usage: expect.objectContaining(usage) }),
  );
  expect(terminal(failed)).toMatchObject({
    type: "turn_failed",
    error: LIMIT,
    code: "quota_exhausted",
  });
  const accounting = failed.filter((event) => event.type === "usage_updated");
  expect(accounting).toHaveLength(1);
  expect(failed.indexOf(accounting[0])).toBeLessThan(
    failed.findIndex((event) => event.type === "turn_failed"),
  );
  expect(assistantTexts(failed)).toEqual(["Checking the deploy doc."]);
});

test("an overload reply the turn moves past is still shown", async () => {
  const [recovered] = await runTurns([
    {
      errorReply: "API Error: 529 Overloaded",
      errorCode: "server_error",
      after: "Recovered.",
      isError: false,
    },
  ]);

  expect(terminal(recovered)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(recovered)).toEqual(["API Error: 529 Overloaded", "Recovered."]);
});

test("Claude's own limit sentence is not shown as a reply by the turn after the stop", async () => {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: scriptedQuery([{ errorReply: LIMIT, isError: true, wake: "Build finished." }]),
    resolveBinary: async () => process.execPath,
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  try {
    const observed: Awaited<ReturnType<typeof runTurns>>[number] = [];
    session.subscribe((event) => {
      observed.push(event);
    });
    const limited = await collectSessionTurnEvents(session, "turn 1");
    expect(terminal(limited)).toMatchObject({ type: "turn_failed", code: "quota_exhausted" });

    // Claude then starts a turn of its own. Nobody prompted it, so nothing reset the session.
    await vi.waitFor(() => {
      expect(observed.filter((event) => event.type === "turn_completed")).toHaveLength(1);
    });
    expect(assistantTexts(observed)).toEqual(["Build finished."]);
  } finally {
    await session.close();
  }
});

test("a stopped usage limit remains a quota failure even when the result reports success", async () => {
  const usage = { inputTokens: 120, cachedInputTokens: 80, outputTokens: 30, totalCostUsd: 0.012 };
  const [limited] = await runTurns([{ errorReply: LIMIT, isError: false, usage }]);

  expect(terminal(limited)).toMatchObject({
    type: "turn_failed",
    error: LIMIT,
    code: "quota_exhausted",
  });
  expect(limited.some((event) => event.type === "turn_completed")).toBe(false);
  expect(assistantTexts(limited)).toEqual([]);
  expect(limited.filter((event) => event.type === "usage_updated")).toEqual([
    expect.objectContaining({ usage: expect.objectContaining(usage) }),
  ]);
});

test.each([
  "error_max_turns",
  "error_during_execution",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
] as const)("a %s result publishes final usage before failure", async (subtype) => {
  const usage = {
    inputTokens: 2,
    cachedInputTokens: 12577,
    outputTokens: 110,
    totalCostUsd: 0.00365537,
  };
  const [failed, next] = await runTurns([
    { before: "Running the command.", isError: true, subtype, usage },
    { after: "Done.", isError: false },
  ]);

  // Collection ends at the terminal event, so this also checks ordering.
  expect(failed).toContainEqual(
    expect.objectContaining({ type: "usage_updated", usage: expect.objectContaining(usage) }),
  );
  expect(terminal(failed)).toMatchObject({
    type: "turn_failed",
    error: "Reached maximum number of turns (1)",
  });
  expect(assistantTexts(failed)).toEqual(["Running the command."]);
  expect(terminal(next)).toMatchObject({ type: "turn_completed" });
  expect(assistantTexts(next)).toEqual(["Done."]);
});
