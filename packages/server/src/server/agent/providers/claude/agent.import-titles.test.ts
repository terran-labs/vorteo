import { advertisedConversationSettings } from "../../imported-conversation-settings.js";
import { constants as bufferConstants } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";

const SESSION_CWD = "/tmp/paseo-claude-renamed-import";

interface ClaudeTranscriptRecord {
  [key: string]: unknown;
}

let configDir: string;
let previousConfigDir: string | undefined;

interface UserRecordInput {
  sessionId: string;
  content: string;
}

interface WriteSessionInput {
  sessionId: string;
  records: ClaudeTranscriptRecord[];
}

function userRecord({ sessionId, content }: UserRecordInput): ClaudeTranscriptRecord {
  return {
    isSidechain: false,
    type: "user",
    message: { role: "user", content },
    cwd: SESSION_CWD,
    sessionId,
  };
}

async function writeSession({ sessionId, records }: WriteSessionInput): Promise<void> {
  const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, `${sessionId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
}

// Importing replays the transcript from disk, so this drives the real resume
// path without starting Claude Code.
async function importSession(sessionId: string) {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
  });
  return client.importSession(
    { providerHandleId: sessionId, cwd: SESSION_CWD },
    {
      config: { provider: "claude", cwd: SESSION_CWD },
      storedConfig: { provider: "claude", cwd: SESSION_CWD },
    },
  );
}

beforeEach(async () => {
  configDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-claude-renamed-"));
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  if (previousConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  }
  await fs.rm(configDir, { recursive: true, force: true });
});

describe("importing a renamed Claude session", () => {
  test("refuses native Acceptance metadata discovered outside the caller cwd", async () => {
    const id = "private-acceptance-fixture";
    const cwd = path.join(
      SESSION_CWD,
      "factory",
      "lean",
      "runner-workspaces",
      "a".repeat(64),
      `acceptance-private-7-${"b".repeat(40)}`,
    );
    const projectDir = claudeProjectDirSync(cwd, { configDir });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(
      path.join(projectDir, `${id}.jsonl`),
      JSON.stringify({
        ...userRecord({ sessionId: id, content: "Private import sentinel" }),
        cwd,
      }) + "\n",
    );
    await expect(importSession(id)).rejects.toThrow(/cannot be imported/);
  });

  test.each(["provider", "launch"])(
    "reads the rename from the %s config directory used for history",
    async (source) => {
      const sessionId = "provider-directory-rename";
      const providerConfigDir = path.join(configDir, "provider");
      const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir: providerConfigDir });
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        path.join(projectDir, `${sessionId}.jsonl`),
        [
          userRecord({ sessionId, content: "Review this project" }),
          { type: "custom-title", customTitle: "My research session", sessionId },
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings:
          source === "provider" ? { env: { CLAUDE_CONFIG_DIR: providerConfigDir } } : undefined,
        resolveBinary: async () => "/test/claude/bin",
      });
      const imported = await client.importSession(
        { providerHandleId: sessionId, cwd: SESSION_CWD },
        {
          config: { provider: "claude", cwd: SESSION_CWD },
          storedConfig: { provider: "claude", cwd: SESSION_CWD },
          launchContext:
            source === "launch" ? { env: { CLAUDE_CONFIG_DIR: providerConfigDir } } : undefined,
        },
      );
      expect(imported.timeline.map((entry) => entry.item)).toContainEqual(
        expect.objectContaining({ type: "user_message", text: "Review this project" }),
      );
      expect(imported.config.title).toBe("My research session");
    },
  );

  test("names the imported agent after a /rename", async () => {
    const sessionId = "renamed-session";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("uses the last rename when the session was renamed more than once", async () => {
    const sessionId = "renamed-twice";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Move invoices to the new schema" }),
        { type: "custom-title", customTitle: "invoices", sessionId },
        { type: "custom-title", customTitle: "billing rework", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("billing rework");
  });

  test("preserves a rename when the first prompt was /model", async () => {
    const sessionId = "model-first";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "/model" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("keeps the rename when a later record carries no usable name", async () => {
    const sessionId = "malformed-later-record";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "My research session", sessionId },
        { type: "custom-title", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("My research session");
  });

  test("ignores a rename recorded on a sidechain transcript", async () => {
    const sessionId = "sidechain-rename";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "Subagent title", sessionId, isSidechain: true },
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBeUndefined();
  });

  test("leaves the agent untitled when the session was never renamed", async () => {
    const sessionId = "never-renamed";
    await writeSession({
      sessionId,
      records: [userRecord({ sessionId, content: "Review this project" })],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBeUndefined();
  });

  test("does not name the imported agent after a generated ai-title", async () => {
    const sessionId = "auto-titled";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Add pagination to the invoice list" }),
        { type: "ai-title", aiTitle: "Invoice list pagination", sessionId },
      ],
    });

    const imported = await importSession(sessionId);

    // The Import Session list shows it, but agents are named from their first
    // prompt line.
    expect(imported.config.title).toBeUndefined();
  });

  test("imports a session that has no transcript on disk", async () => {
    const imported = await importSession("no-such-session");

    expect(imported.config.title).toBeUndefined();
  });

  test("surfaces an unreadable transcript instead of importing it as never renamed", async () => {
    const sessionId = "unreadable-transcript";
    // A directory where the transcript belongs fails the read with EISDIR, the
    // deterministic stand-in for a permissions or I/O fault.
    const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
    await fs.mkdir(path.join(projectDir, `${sessionId}.jsonl`), { recursive: true });

    await expect(importSession(sessionId)).rejects.toThrow();
  });

  test("reads the rename from a transcript too large to hold as one string", async () => {
    const sessionId = "oversized-transcript";
    const projectDir = claudeProjectDirSync(SESSION_CWD, { configDir });
    await fs.mkdir(projectDir, { recursive: true });
    const transcript = path.join(projectDir, `${sessionId}.jsonl`);
    // A hole stands in for the long session this used to fail on: the file only
    // has to be longer than a string can be, and the rename sits at its end.
    await fs.writeFile(transcript, "");
    await fs.truncate(transcript, bufferConstants.MAX_STRING_LENGTH + 1);
    await fs.appendFile(
      transcript,
      `\n${[
        userRecord({ sessionId, content: "Trace the slow query" }),
        { type: "custom-title", customTitle: "Slow query hunt", sessionId },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n")}\n`,
    );

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Slow query hunt");
  });

  test("reads the rename from behind more records than one read covers", async () => {
    const sessionId = "late-records-rename";
    await writeSession({
      sessionId,
      records: [
        userRecord({ sessionId, content: "Review this project" }),
        { type: "custom-title", customTitle: "Scrollback review", sessionId },
        // One record longer than a single read, then enough records to leave the
        // rename several reads back from the end of the file.
        userRecord({ sessionId, content: "x".repeat(128 * 1024) }),
        ...Array.from({ length: 64 }, (_, index) =>
          userRecord({ sessionId, content: `${"y".repeat(4 * 1024)} ${index}` }),
        ),
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Scrollback review");
  });

  test("imports a large record after the last rename without repeatedly copying it", async () => {
    const sessionId = "large-record-after-rename";
    await writeSession({
      sessionId,
      records: [
        { type: "custom-title", customTitle: "Large attachment review", sessionId },
        userRecord({ sessionId, content: "x".repeat(96 * 1024 * 1024) }),
      ],
    });

    const imported = await importSession(sessionId);

    expect(imported.config.title).toBe("Large attachment review");
  });
});

describe("reading a Claude conversation's last model and level", () => {
  // Invented records in Claude Code's transcript shape. Only the model and effort are read.
  const assistant = (fields: Record<string, unknown>): ClaudeTranscriptRecord => ({
    type: "assistant",
    isSidechain: false,
    sessionId: "unused",
    message: { role: "assistant", content: [{ type: "text", text: "Invented reply" }] },
    ...fields,
  });

  test.each([
    {
      name: "the last main-thread reply, skipping a sub-agent's and a synthetic one",
      records: [
        assistant({
          message: { role: "assistant", model: "claude-sonnet-5-5", content: [] },
          perTurnEffort: "low",
          timestamp: "2026-11-01T09:00:00.000Z",
        }),
        assistant({
          message: { role: "assistant", model: "claude-opus-4-1-20250805", content: [] },
          requestedModel: "claude-opus-4-1-20250805",
          effort: "high",
          perTurnEffort: "high",
          timestamp: "2026-11-01T10:00:00.000Z",
        }),
        assistant({
          isSidechain: true,
          message: { role: "assistant", model: "claude-haiku-5-5", content: [] },
          perTurnEffort: "low",
          timestamp: "2026-11-01T10:01:00.000Z",
        }),
        assistant({
          message: { role: "assistant", model: "<synthetic>", content: [] },
          timestamp: "2026-11-01T10:02:00.000Z",
        }),
      ],
      expected: { modelIds: ["claude-opus-4-1-20250805"], thinkingOptionId: "high" },
    },
    {
      name: "a reply from a Claude Code that recorded no effort",
      records: [
        assistant({
          message: { role: "assistant", model: "claude-opus-5-5", content: [] },
          timestamp: "2026-11-02T08:00:00.000Z",
        }),
      ],
      expected: { modelIds: ["claude-opus-5-5"] },
    },
    {
      name: "the recorded 1M choice before the base API model",
      records: [
        assistant({
          requestedModel: "claude-opus-4-8[1m]",
          message: { role: "assistant", model: "claude-opus-4-8", content: [] },
        }),
      ],
      expected: { modelIds: ["claude-opus-4-8[1m]", "claude-opus-4-8"] },
    },
    {
      name: "a transcript that cannot be read as records",
      records: ["not json at all" as unknown as ClaudeTranscriptRecord],
      expected: null,
    },
  ])("$name", async ({ records, expected }) => {
    const sessionId = "0f7c3f1e-5a7d-4c38-9b1e-2d4f6a8c0e11";
    await writeSession({ sessionId, records });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const settings = await client.readConversationSettings({
      providerHandleId: sessionId,
      cwd: SESSION_CWD,
    });
    expect(settings).toEqual(
      expected?.modelIds
        ? { ...expected, modelIds: expect.arrayContaining(expected.modelIds) }
        : expected,
    );
    expect(settings?.modelIds?.[0]).toBe(expected?.modelIds?.[0]);
  });

  test("imports and reloads a normalized Claude model with its saved effort", async () => {
    const sessionId = "0f7c3f1e-5a7d-4c38-9b1e-2d4f6a8c0e11";
    await writeSession({
      sessionId,
      records: [
        assistant({
          sessionId,
          message: { role: "assistant", model: "claude-fable-5-1-20260901[1m]", content: [] },
          perTurnEffort: "high",
        }),
      ],
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    const config = { provider: "claude" as const, cwd: SESSION_CWD, model: "claude-sonnet-5-5" };
    const imported = await client.importSession(
      { providerHandleId: sessionId, cwd: SESSION_CWD },
      {
        config,
        storedConfig: config,
        resolveConversationSettings: (reading) =>
          advertisedConversationSettings({
            reading,
            fallbackModelId: config.model,
            models: [
              { provider: "claude", id: config.model, label: "Sonnet" },
              {
                provider: "claude",
                id: "claude-fable-5-1",
                label: "Fable",
                thinkingOptions: [{ id: "high", label: "High" }],
              },
            ],
          }),
      },
    );
    const recorded = { model: "claude-fable-5-1", thinkingOptionId: "high" };
    try {
      expect(imported.config).toMatchObject(recorded);
      expect(await imported.session.getRuntimeInfo()).toMatchObject({ model: recorded.model });
      expect(imported.persistence.metadata).toMatchObject(recorded);
    } finally {
      await imported.session.close();
    }
    const reloaded = await client.resumeSession(imported.persistence, imported.config);
    try {
      expect(await reloaded.getRuntimeInfo()).toMatchObject({ model: recorded.model });
    } finally {
      await reloaded.close();
    }
  });

  test("never reads a file outside the projects folder by its id", async () => {
    // A transcript one folder up from the session's project, which only "../" could name.
    await fs.mkdir(path.join(configDir, "projects"), { recursive: true });
    await fs.writeFile(
      path.join(configDir, "projects", "outside.jsonl"),
      `${JSON.stringify(assistant({ message: { role: "assistant", model: "claude-opus-5-5", content: [] } }))}\n`,
    );
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
    });
    await expect(
      client.readConversationSettings({ providerHandleId: "../outside", cwd: SESSION_CWD }),
    ).resolves.toBeNull();
  });
});
