import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import { startClaudeMessagesFixture } from "../../../test-utils/claude-messages-fixture.js";
import { buildProviderRegistry } from "../../provider-registry.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeMemoryPoolDirectory } from "./memory-pool.js";

// Exercise the real Claude Code process against a local Messages API fixture.
// The input counter's location is the only difference between the two backends.
test.each([
  { placement: "start", cacheTokens: 0 },
  { placement: "delta", cacheTokens: 0 },
  { placement: "start", cacheTokens: 1_000 },
  { placement: "delta", cacheTokens: 1_000 },
  { placement: "start", cacheTokens: 0, model: "glm-5.2[1m]" },
  { placement: "start", cacheTokens: 0, model: "sonnet", resolvedModel: "glm-5.2[1m]" },
])(
  "counts $placement input and $cacheTokens cached tokens through Claude Code ($model)",
  async ({ placement, cacheTokens, model = "claude-sonnet-4-6", resolvedModel = model }) => {
    const cwd = await mkdtemp(path.resolve(".claude-context-usage-"));
    const configDir = path.join(cwd, "config");
    await mkdir(configDir);
    await writeFile(
      path.join(configDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: resolvedModel } }),
    );
    let requestCount = 0;
    const server = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk;
      }
      if (!request.url?.startsWith("/v1/messages")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.url.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ input_tokens: 20_236 }));
        return;
      }
      const inputTokens = 20_236 + requestCount++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (data: { type: string; [key: string]: unknown }) => {
        response.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      emit({
        type: "message_start",
        message: {
          id: `msg_context_usage_${requestCount}`,
          type: "message",
          role: "assistant",
          model: resolvedModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: placement === "start" ? inputTokens : 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: cacheTokens,
          },
        },
      });
      emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } });
      emit({ type: "content_block_stop", index: 0 });
      emit({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: {
          output_tokens: 64,
          ...(placement === "delta" ? { input_tokens: inputTokens } : {}),
        },
      });
      emit({ type: "message_stop" });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no TCP address");
    const client = new ClaudeAgentClient({
      logger: pino({ level: "silent" }),
      runtimeSettings: {
        env: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          ANTHROPIC_AUTH_TOKEN: "fixture-token",
          ANTHROPIC_API_KEY: "",
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    });
    const session = await client.createSession({ provider: "claude", cwd, model }, undefined, {
      persistSession: false,
    });
    try {
      for (let turn = 0; turn < 2; turn++) {
        const events = await collectSessionTurnEvents(session, "say hello", {
          signal: AbortSignal.timeout(20_000),
        });
        const expectedTokens = 20_236 + turn + cacheTokens + 64;
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "turn_completed",
            usage: expect.objectContaining({
              inputTokens: 20_236 + turn,
              outputTokens: 64,
              cachedInputTokens: cacheTokens,
              contextWindowUsedTokens: expectedTokens,
            }),
          }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "usage_updated",
            usage: expect.objectContaining({
              contextWindowUsedTokens: expectedTokens,
              contextWindowMaxTokens: resolvedModel.endsWith("[1m]") ? 1_000_000 : 200_000,
            }),
          }),
        );
      }
      expect(requestCount).toBe(2);
    } finally {
      try {
        await session.close();
      } finally {
        try {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      }
    }
  },
  60_000,
);

// The service is the only witness of what Claude Code carries between turns, so the
// assertions read what it was sent.
test("Claude Code sends the earlier turn to the service and fails the turn it refuses", async () => {
  const cwd = await mkdtemp(path.resolve(".claude-carried-turn-"));
  const configDir = path.join(cwd, "config");
  await mkdir(configDir);
  const service = await startClaudeMessagesFixture({
    reply: (_request, index) => `reply ${index + 1}: the loaf is still rye-one`,
  });
  const client = new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    runtimeSettings: {
      env: {
        ANTHROPIC_BASE_URL: service.baseUrl,
        ANTHROPIC_AUTH_TOKEN: "account-a",
        ANTHROPIC_API_KEY: "",
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  });
  const session = await client.createSession(
    { provider: "claude", cwd, model: "claude-sonnet-4-6" },
    undefined,
    { persistSession: false },
  );
  const turn = (prompt: string) => collectSessionTurnEvents(session, prompt);
  try {
    for (const prompt of ["the loaf is named rye-one", "what is the loaf named?"]) {
      expect(await turn(prompt)).toContainEqual(
        expect.objectContaining({ type: "turn_completed" }),
      );
    }
    expect(service.requests.map(({ identity, outcome }) => ({ identity, outcome }))).toEqual([
      { identity: "account-a", outcome: "replied" },
      { identity: "account-a", outcome: "replied" },
    ]);
    const carried = service.requests[1]?.body.messages;
    expect(carried).toContainEqual({
      role: "user",
      content: expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "the loaf is named rye-one" }),
      ]),
    });
    expect(carried).toContainEqual({
      role: "assistant",
      content: expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "reply 1: the loaf is still rye-one" }),
      ]),
    });

    service.refuse({ message: "This conversation cannot be continued on this account." });
    expect(await turn("and now?")).toContainEqual(
      expect.objectContaining({
        type: "turn_failed",
        error: expect.stringContaining("This conversation cannot be continued on this account."),
      }),
    );
    // Claude Code re-sends a refused request several times before failing the turn.
    const afterRefusal = service.requests.slice(2).map(({ outcome }) => outcome);
    expect(new Set(afterRefusal)).toEqual(new Set(["refused"]));
  } finally {
    try {
      await session.close();
    } finally {
      try {
        await service.close();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  }
}, 90_000);

interface RepositoryWithWorktree {
  repo: string;
  worktree: string;
}

/** Runs git with its own identity, so a commit works on a machine that has none configured. */
function git(cwd: string, ...args: string[]): void {
  const identity = ["user.name=Test", "user.email=test@example.invalid", "commit.gpgsign=false"];
  execFileSync("git", [...identity.flatMap((setting) => ["-c", setting]), ...args], {
    cwd,
    stdio: "ignore",
  });
}

function createRepositoryWithWorktree(root: string): RepositoryWithWorktree {
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "worktree");
  git(root, "init", "-q", repo);
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
  return { repo, worktree };
}

// Claude Code names its own memory folder in the system prompt. When an update changes how it
// names a project, the pool would split from it, so compare the two on the real binary: in a
// subfolder, a linked worktree, a worktree of a bare repository, under a `.git` file that is no
// worktree's, in a worktree whose repository record is stale, and under planted `.git` files
// and links that claim another repository.
test("Claude Code names a project's memory folder as the pool does in each git layout", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "claude-memory-keys-")));
  const { repo, worktree } = createRepositoryWithWorktree(root);
  const folder = async (...parts: string[]) => {
    const full = path.join(root, ...parts);
    await mkdir(full, { recursive: true });
    return full;
  };
  const subfolder = await folder("repo", "sub", "deep");
  const bare = path.join(root, "bare.git");
  git(root, "clone", "-q", "--bare", repo, bare);
  const bareWorktree = path.join(root, "bare-worktree");
  git(bare, "worktree", "add", "-q", "-b", "other", bareWorktree);
  const garbled = await folder("garbled", "sub");
  await writeFile(path.join(root, "garbled", ".git"), "not a pointer\n");
  const stale = path.join(root, "stale");
  git(repo, "worktree", "add", "-q", "-b", "stale", stale);
  await writeFile(path.join(repo, ".git", "worktrees", "stale", "commondir"), "../../gone\n");
  const planted = await folder("planted", "sub");
  await folder("planted", "x");
  await writeFile(path.join(root, "planted", ".git"), "gitdir: ./x\n");
  await writeFile(path.join(root, "planted", "x", "commondir"), `${path.join(repo, ".git")}\n`);
  await writeFile(
    path.join(root, "planted", "x", "gitdir"),
    `${path.join(root, "planted", ".git")}\n`,
  );
  // A `.git` that is a link to a genuine worktree's `.git` file.
  const linked = await folder("linked-marker", "sub");
  await symlink(path.join(worktree, ".git"), path.join(root, "linked-marker", ".git"));
  const hijack = await folder("hijack");
  await writeFile(
    path.join(hijack, ".git"),
    `gitdir: ${path.join(repo, ".git", "worktrees", "worktree")}\n`,
  );
  const configDir = path.join(root, "config");
  await mkdir(configDir);
  const service = await startClaudeMessagesFixture();
  const client = new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    runtimeSettings: {
      env: {
        ANTHROPIC_BASE_URL: service.baseUrl,
        ANTHROPIC_AUTH_TOKEN: "account-a",
        ANTHROPIC_API_KEY: "",
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  });
  async function memoryFoldersNamedIn(cwd: string): Promise<string[]> {
    const sent = service.requests.length;
    const session = await client.createSession(
      { provider: "claude", cwd, model: "claude-sonnet-4-6" },
      undefined,
      { persistSession: false },
    );
    try {
      expect(await collectSessionTurnEvents(session, "hello")).toContainEqual(
        expect.objectContaining({ type: "turn_completed" }),
      );
    } finally {
      await session.close();
    }
    const body = JSON.stringify(service.requests[sent]!.body);
    return [...new Set([...body.matchAll(/projects\/([^/"\\]+)\/memory/gu)].map((m) => m[1]))];
  }
  try {
    const layouts = [subfolder, worktree, bareWorktree, garbled, stale, planted, hijack, linked];
    for (const cwd of layouts) {
      const pooled = await claudeMemoryPoolDirectory({ paseoHome: root, pool: "team", cwd });
      expect(await memoryFoldersNamedIn(cwd), cwd).toEqual([path.basename(pooled)]);
    }
  } finally {
    try {
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 300_000);

// Accounts are provider definitions, as in config.json, so the pool reaches Claude Code the way
// the daemon passes it. The service is the only witness of what each account's session was sent.
// The first account works in the main checkout and the second in a linked worktree of it.
test("both accounts in a memory pool are sent the pool's notes and an account outside it is not", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "claude-memory-pool-")));
  const { repo, worktree } = createRepositoryWithWorktree(root);
  const paseoHome = path.join(root, "paseo-home");
  const service = await startClaudeMessagesFixture();
  const logger = pino({ level: "silent" });
  async function account(name: string, memoryPool?: string): Promise<ProviderOverride> {
    const configDir = path.join(root, name);
    await mkdir(configDir);
    const env = {
      ANTHROPIC_BASE_URL: service.baseUrl,
      ANTHROPIC_AUTH_TOKEN: `${name}-key`,
      ANTHROPIC_API_KEY: "",
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    return { extends: "claude", label: name, env, ...(memoryPool ? { memoryPool } : {}) };
  }
  const registry = buildProviderRegistry(logger, {
    paseoHome,
    providerOverrides: {
      "account-a": await account("account-a", "team"),
      "account-b": await account("account-b", "team"),
      "account-c": await account("account-c"),
    },
  });
  const pool = await claudeMemoryPoolDirectory({ paseoHome, pool: "team", cwd: repo });
  await mkdir(pool, { recursive: true });
  await writeFile(path.join(pool, "MEMORY.md"), "- The release code word is marmalade-kestrel.\n");
  async function firstRequestOf(provider: string, cwd: string) {
    const sent = service.requests.length;
    const session = await registry[provider]!.createClient(logger).createSession(
      { provider, cwd, model: "claude-sonnet-4-6" },
      undefined,
      { persistSession: false },
    );
    try {
      expect(await collectSessionTurnEvents(session, "hello")).toContainEqual(
        expect.objectContaining({ type: "turn_completed" }),
      );
    } finally {
      await session.close();
    }
    const request = service.requests[sent]!;
    const text = JSON.stringify({ system: request.body.system, messages: request.body.messages });
    return { identity: request.identity, hasNotes: text.includes("marmalade-kestrel") };
  }
  try {
    expect(await firstRequestOf("account-a", repo)).toEqual({
      identity: "account-a-key",
      hasNotes: true,
    });
    expect(await firstRequestOf("account-b", worktree)).toEqual({
      identity: "account-b-key",
      hasNotes: true,
    });
    expect(await firstRequestOf("account-c", repo)).toEqual({
      identity: "account-c-key",
      hasNotes: false,
    });
  } finally {
    try {
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
