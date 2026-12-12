import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { spawnProcess } from "../../../utils/spawn.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import { collectSessionTurnEvents } from "./test-utils/session-stream-adapter.js";

// Runs the real `codex` binary against a local Responses endpoint standing in
// for a custom provider's OPENAI_BASE_URL, so no login is needed.

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

function finalAnswer(): string {
  return sse([
    { type: "response.created", response: { id: "resp-1" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: "msg-1",
        content: [{ type: "output_text", text: "done" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp-1",
        usage: {
          input_tokens: 0,
          input_tokens_details: null,
          output_tokens: 0,
          output_tokens_details: null,
          total_tokens: 0,
        },
      },
    },
  ]);
}

async function startResponsesEndpoint(): Promise<{
  baseUrl: string;
  server: Server;
  requestCount: () => number;
}> {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.statusCode = 404;
        res.end();
        return;
      }
      requests += 1;
      res.setHeader("content-type", "text/event-stream");
      res.end(finalAnswer());
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    server,
    requestCount: () => requests,
  };
}

async function closeServer(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

describe("Codex custom provider import list", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  test.each([
    { providerId: "my-codex", seedLegacy: false, seedBuiltin: false },
    { providerId: "ollama", seedLegacy: false, seedBuiltin: false },
    { providerId: "my-codex", seedLegacy: true, seedBuiltin: false },
    { providerId: "ollama", seedLegacy: false, seedBuiltin: true },
  ])(
    "lists and imports sessions for $providerId (legacy: $seedLegacy, native: $seedBuiltin)",
    async ({ providerId, seedLegacy, seedBuiltin }) => {
      const codexHome = mkdtempSync(path.join(os.tmpdir(), "codex-custom-import-home-"));
      const cwd = mkdtempSync(path.join(os.tmpdir(), "codex-custom-import-cwd-"));
      cleanups.push(() => rmSync(codexHome, { recursive: true, force: true }));
      cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
      const { baseUrl, server, requestCount } = await startResponsesEndpoint();
      cleanups.push(() => closeServer(server));

      const logger = createTestLogger();
      if (seedLegacy || seedBuiltin) {
        // Seed an old custom session or a native built-in session with real Codex.
        const environment = {
          ...process.env,
          CODEX_HOME: codexHome,
          CODEX_OSS_BASE_URL: baseUrl,
          OPENAI_API_KEY: "test-key",
        };
        const legacy = new CodexAppServerAgentSession(
          { provider: "codex", cwd, model: "mock-model" },
          null,
          logger,
          async () =>
            spawnProcess("codex", ["app-server"], { cwd, env: environment, stdio: "pipe" }),
          {
            environment,
            customCodexConfig: {
              model_provider: providerId,
              model_providers: seedBuiltin
                ? {}
                : {
                    [providerId]: {
                      name: "My Codex",
                      base_url: baseUrl,
                      wire_api: "responses",
                      env_key: "OPENAI_API_KEY",
                      requires_openai_auth: false,
                    },
                  },
            },
          },
        );
        try {
          await legacy.run("hello from the legacy provider");
        } finally {
          await legacy.close();
        }
      }
      const customCodex = new CodexAppServerAgentClient(
        logger,
        { env: { CODEX_HOME: codexHome, OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: "test-key" } },
        { customProvider: { id: providerId, label: "My Codex", extends: "codex" } },
      );
      const stockCodex = new CodexAppServerAgentClient(logger, { env: { CODEX_HOME: codexHome } });

      const session = await customCodex.createSession({
        provider: "codex",
        cwd,
        model: "mock-model",
      });
      try {
        await session.run("hello from the custom provider");
      } finally {
        await session.close();
      }

      const customSessions = await customCodex.listImportableSessions({ cwd });
      const stockSessions = await stockCodex.listImportableSessions({ cwd });

      expect(customSessions.map((entry) => entry.firstPromptPreview).sort()).toEqual(
        seedLegacy
          ? ["hello from the custom provider", "hello from the legacy provider"]
          : ["hello from the custom provider"],
      );
      expect(stockSessions).toEqual([]);

      const config = { provider: "codex", cwd, model: "mock-model" };
      const sessionToImport = seedLegacy
        ? customSessions.find(
            (entry) => entry.firstPromptPreview === "hello from the legacy provider",
          )!
        : customSessions[0];
      const imported = await customCodex.importSession(
        { providerHandleId: sessionToImport.providerHandleId, cwd },
        { config, storedConfig: config },
      );
      const requestsBeforeImportedTurn = requestCount();
      try {
        await imported.session.run("hello again after import");
      } finally {
        await imported.session.close();
      }
      expect(requestCount()).toBeGreaterThan(requestsBeforeImportedTurn);
    },
    120_000,
  );
});

const SEALED_CONTENT_REFUSAL = JSON.stringify({
  error: {
    code: "invalid_encrypted_content",
    message: "Encrypted content organization_id did not match the target organization.",
  },
});

// Stands in for a service that seals reasoning to the account that produced it, as the
// Responses API does: a request that replays another account's sealed reasoning is refused.
async function startSealingEndpoint(): Promise<{
  baseUrl: string;
  server: Server;
  requests: Array<{ key: string; body: string; refused: boolean }>;
}> {
  const requests: Array<{ key: string; body: string; refused: boolean }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      const body = Buffer.concat(chunks).toString("utf8");
      const refused = [...body.matchAll(/sealed-for:([a-z-]+)/g)].some(
        ([, owner]) => owner !== key,
      );
      requests.push({ key, body, refused });
      if (refused) {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(SEALED_CONTENT_REFUSAL);
        return;
      }
      const turn = requests.length;
      res.setHeader("content-type", "text/event-stream");
      res.end(
        sse([
          { type: "response.created", response: { id: `resp-${turn}` } },
          {
            type: "response.output_item.done",
            item: {
              type: "reasoning",
              id: `rs-${turn}`,
              summary: [],
              encrypted_content: `sealed-for:${key}`,
            },
          },
          {
            type: "response.output_item.done",
            item: {
              type: "message",
              role: "assistant",
              id: `msg-${turn}`,
              content: [{ type: "output_text", text: `reply ${turn}` }],
            },
          },
          {
            type: "response.completed",
            response: {
              id: `resp-${turn}`,
              usage: {
                input_tokens: 0,
                input_tokens_details: null,
                output_tokens: 0,
                output_tokens_details: null,
                total_tokens: 0,
              },
            },
          },
        ]),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, server, requests };
}

describe("Codex native session carry between accounts", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  test("a thread carried to another account resumes with its history and no foreign reasoning", async () => {
    const temp = (name: string) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), `codex-carry-${name}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    };
    const cwd = temp("cwd");
    const { baseUrl, server, requests } = await startSealingEndpoint();
    cleanups.push(() => closeServer(server));
    const logger = createTestLogger();
    // Two accounts of one provider: separate homes and keys, the same service.
    const account = (key: string) =>
      new CodexAppServerAgentClient(
        logger,
        { env: { CODEX_HOME: temp(key), OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: key } },
        { customProvider: { id: "my-codex", label: "My Codex", extends: "codex" } },
      );
    const first = account("key-a");
    const second = account("key-b");
    const config = { provider: "codex", cwd, model: "mock-model" };
    const turn = async (
      session: { run(prompt: string): Promise<unknown>; close(): Promise<void> },
      prompt: string,
    ) => {
      try {
        await session.run(prompt);
      } finally {
        await session.close();
      }
      return requests.at(-1)!;
    };

    const created = await first.createSession(config);
    let handle: ReturnType<typeof created.describePersistence>;
    try {
      await created.run("the loaf is named rye-one");
      handle = created.describePersistence();
    } finally {
      await created.close();
    }
    if (!handle) throw new Error("Missing the Codex thread");
    // Codex replays its own sealed reasoning, so a plain copy would carry it to the other account.
    const replayed = await turn(await first.resumeSession(handle, config), "second message");
    expect(replayed).toMatchObject({ key: "key-a", refused: false });
    expect(replayed.body).toContain("sealed-for:key-a");

    const carry = async (from: CodexAppServerAgentClient, to: CodexAppServerAgentClient) => {
      const source = await from.locateNativeSession(handle);
      if (!source) throw new Error("Missing the source thread");
      const carried = await to.carryNativeSession(source);
      if (!carried) throw new Error("The thread was not carried");
      return to.resumeSession(carried, config);
    };
    // An account that talks to another service does not take the thread.
    const elsewhere = new CodexAppServerAgentClient(
      logger,
      {
        env: {
          CODEX_HOME: temp("key-c"),
          OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
          OPENAI_API_KEY: "key-c",
        },
      },
      { customProvider: { id: "my-codex", label: "My Codex", extends: "codex" } },
    );
    const located = await first.locateNativeSession(handle);
    if (!located) throw new Error("Missing the source thread");
    await expect(elsewhere.carryNativeSession(located)).resolves.toBeNull();

    const onSecond = await turn(await carry(first, second), "third message");
    expect(onSecond).toMatchObject({ key: "key-b", refused: false });
    expect(onSecond.body).toContain("the loaf is named rye-one");
    expect(onSecond.body).toContain("reply 1");
    expect(onSecond.body).not.toContain("sealed-for:key-a");

    // Back on the first account: its own reasoning is still there, the other account's is not.
    const backOnFirst = await turn(await carry(second, first), "fourth message");
    expect(backOnFirst).toMatchObject({ key: "key-a", refused: false });
    expect(backOnFirst.body).toContain("third message");
    expect(backOnFirst.body).toContain("sealed-for:key-a");
    expect(requests.every((request) => !request.refused)).toBe(true);
  }, 180_000);

  test("a thread copied with foreign reasoning resumes, then each turn fails once with the service's refusal", async () => {
    const temp = (name: string) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), `codex-carry-${name}-`));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    };
    const cwd = temp("cwd");
    const { baseUrl, server, requests } = await startSealingEndpoint();
    cleanups.push(() => closeServer(server));
    const logger = createTestLogger();
    const homes = { "key-a": temp("key-a"), "key-b": temp("key-b") };
    const account = (key: keyof typeof homes) =>
      new CodexAppServerAgentClient(
        logger,
        { env: { CODEX_HOME: homes[key], OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: key } },
        { customProvider: { id: "my-codex", label: "My Codex", extends: "codex" } },
      );
    const config = { provider: "codex", cwd, model: "mock-model" };

    const created = await account("key-a").createSession(config);
    let handle: ReturnType<typeof created.describePersistence>;
    try {
      await created.run("the loaf is named rye-one");
      handle = created.describePersistence();
    } finally {
      await created.close();
    }
    if (!handle) throw new Error("Missing the Codex thread");
    const threadId = handle.nativeHandle ?? handle.sessionId;
    const sessions = path.join(homes["key-a"], "sessions");
    const relative = readdirSync(sessions, { recursive: true, encoding: "utf8" }).find((entry) =>
      entry.endsWith(`-${threadId}.jsonl`),
    );
    if (!relative) throw new Error("Missing the rollout");
    // Copied as is, skipping the carry that drops sealed reasoning.
    const copied = path.join(homes["key-b"], "sessions", relative);
    mkdirSync(path.dirname(copied), { recursive: true });
    copyFileSync(path.join(sessions, relative), copied);
    const copiedLines = () => readFileSync(copied, "utf8").split("\n").filter(Boolean);
    const linesAtCopy = copiedLines();
    expect(linesAtCopy.join("\n")).toContain("sealed-for:key-a");

    // Resuming does not reach the service, so it succeeds; the refusal waits for the first turn.
    const requestsBeforeResume = requests.length;
    const resumed = await account("key-b").resumeSession(handle, config);
    cleanups.push(() => resumed.close());
    expect(requests.length).toBe(requestsBeforeResume);

    // Each turn reaches the service once, is refused, and fails with the service's reply as is.
    const refusedTurn = async (prompt: string) => {
      const from = requests.length;
      const events = await collectSessionTurnEvents(resumed, prompt);
      const sent = requests.slice(from);
      expect(sent.map(({ key, refused }) => ({ key, refused }))).toEqual([
        { key: "key-b", refused: true },
      ]);
      expect(sent[0].body).toContain("sealed-for:key-a");
      const turnId = expect.any(String);
      expect(events.slice(events.findIndex((event) => event.type === "turn_started"))).toEqual([
        { type: "turn_started", provider: "codex", turnId },
        {
          type: "timeline",
          provider: "codex",
          item: { type: "user_message", text: prompt, messageId: expect.any(String) },
          turnId,
        },
        { type: "turn_failed", provider: "codex", error: SEALED_CONTENT_REFUSAL, turnId },
      ]);
      return sent[0].body;
    };
    await refusedTurn("third message");
    // The session stays usable and the failed prompt joins the history, sealed reasoning still in it.
    expect(await refusedTurn("fourth message")).toContain("third message");

    // Codex only appends to the copied rollout, recording each failure with the service's reply.
    const lines = copiedLines();
    expect(lines.slice(0, linesAtCopy.length)).toEqual(linesAtCopy);
    const failures = lines
      .slice(linesAtCopy.length)
      .map((line) => (JSON.parse(line) as { payload?: { type?: string; error?: unknown } }).payload)
      .filter((payload) => payload?.type === "task_complete")
      .map((payload) => payload?.error);
    expect(failures).toEqual([
      { message: SEALED_CONTENT_REFUSAL, codex_error_info: "other" },
      { message: SEALED_CONTENT_REFUSAL, codex_error_info: "other" },
    ]);
  }, 240_000);
});
