import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudeProjectDirSync } from "../agent/providers/claude/project-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const PROVIDER_ID = "claude-secondary";
const OTHER_PROVIDER_ID = "claude-tertiary";
const SESSION_ID = "provider-config-dir-session";

function timelineText(entries: ReadonlyArray<{ item: { type: string; text?: string } }>): string {
  return entries
    .filter(
      (entry): entry is { item: { type: "user_message" | "assistant_message"; text: string } } =>
        entry.item.type === "user_message" || entry.item.type === "assistant_message",
    )
    .map((entry) => entry.item.text)
    .join("\n");
}

describe("daemon E2E - Claude history lives in the provider's CLAUDE_CONFIG_DIR", () => {
  let tempRoot: string;
  let paseoHomeRoot: string;
  let providerConfigDir: string;
  let cwd: string;
  let prevClaudeConfigDir: string | undefined;
  let daemon: TestPaseoDaemon | undefined;
  let client: DaemonClient | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), "claude-provider-config-dir-"));
    paseoHomeRoot = path.join(tempRoot, "paseo-home");
    providerConfigDir = path.join(tempRoot, "custom-claude-dir");
    cwd = path.join(tempRoot, "repo");
    mkdirSync(paseoHomeRoot, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const projectDir = claudeProjectDirSync(cwd, { configDir: providerConfigDir });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      path.join(projectDir, `${SESSION_ID}.jsonl`),
      [
        {
          type: "user",
          uuid: "user-uuid-1",
          sessionId: SESSION_ID,
          cwd,
          message: { role: "user", content: "hello from the custom config dir" },
        },
        {
          type: "assistant",
          sessionId: SESSION_ID,
          cwd,
          message: { role: "assistant", content: "reply from the custom config dir" },
        },
        { type: "custom-title", customTitle: "Renamed provider session", sessionId: SESSION_ID },
      ]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join(""),
      "utf8",
    );

    // The daemon's own environment does not name the directory; only the provider's env does.
    prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  afterEach(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    client = undefined;
    daemon = undefined;
    rmSync(tempRoot, { recursive: true, force: true });
    if (prevClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    }
  }, 60_000);

  async function startDaemon(
    otherConfigDir?: string,
    otherEnv: Record<string, string> = {},
  ): Promise<DaemonClient> {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      cleanup: false,
      providerOverrides: {
        [PROVIDER_ID]: {
          extends: "claude",
          label: "Claude (secondary)",
          env: { CLAUDE_CONFIG_DIR: providerConfigDir },
        },
        ...(otherConfigDir
          ? {
              [OTHER_PROVIDER_ID]: {
                extends: "claude",
                label: "Claude (tertiary)",
                env: { CLAUDE_CONFIG_DIR: otherConfigDir, ...otherEnv },
              },
            }
          : {}),
      },
    });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return client;
  }

  async function stopDaemon(): Promise<void> {
    await client?.close();
    await daemon?.close();
    client = undefined;
    daemon = undefined;
  }

  test("an agent's timeline survives a daemon restart", async () => {
    const firstClient = await startDaemon();
    const agent = await firstClient.importAgent({
      provider: PROVIDER_ID,
      sessionId: SESSION_ID,
      cwd,
    });
    expect(agent.title).toBe("Renamed provider session");
    await stopDaemon();

    const restartedClient = await startDaemon();
    const timeline = await restartedClient.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });

    const text = timelineText(timeline.entries);
    expect(text).toContain("hello from the custom config dir");
    expect(text).toContain("reply from the custom config dir");
  }, 60_000);

  // No sign-in and no model call: the switch, the copy, the resume and the replay are all local.
  test.each([
    { name: "carries the native session to the target account", decline: null },
    { name: "starts a new session when the target holds another transcript", decline: "diverged" },
    { name: "starts a new session when the target talks to another service", decline: "backend" },
  ])(
    "an account switch $name",
    async ({ decline }) => {
      const diverged = decline === "diverged";
      const otherConfigDir = path.join(tempRoot, "other-claude-dir");
      const sessionId = randomUUID();
      const line = (role: "user" | "assistant", text: string, at: number) =>
        `${JSON.stringify({
          type: role,
          uuid: randomUUID(),
          sessionId,
          cwd,
          timestamp: new Date(at).toISOString(),
          message: { role, content: text },
        })}\n`;
      const sourceDir = claudeProjectDirSync(cwd, { configDir: providerConfigDir });
      const targetDir = claudeProjectDirSync(cwd, { configDir: otherConfigDir });
      const transcript = `${sessionId}.jsonl`;
      const before = Date.now() - 60_000;
      const original =
        line("user", "first question", before) + line("assistant", "first answer", before + 1_000);
      writeFileSync(path.join(sourceDir, transcript), original);
      mkdirSync(path.join(sourceDir, sessionId, "tool-results"), { recursive: true });
      writeFileSync(path.join(sourceDir, sessionId, "tool-results", "one.txt"), "tool output");
      mkdirSync(path.join(providerConfigDir, "file-history", sessionId), { recursive: true });
      writeFileSync(path.join(providerConfigDir, "file-history", sessionId, "a@v1"), "checkpoint");
      const other = line("user", "another conversation", before);
      if (diverged) {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(path.join(targetDir, transcript), other);
      }

      const daemonClient = await startDaemon(
        otherConfigDir,
        decline === "backend" ? { ANTHROPIC_BASE_URL: "https://claude.example.invalid" } : {},
      );
      const agent = await daemonClient.importAgent({ provider: PROVIDER_ID, sessionId, cwd });
      await daemonClient.switchAgentProfile(agent.id, { provider: OTHER_PROVIDER_ID });

      const switched = (await daemonClient.fetchAgent(agent.id))?.agent;
      expect(switched?.provider).toBe(OTHER_PROVIDER_ID);
      const read = async (from = daemonClient) =>
        (
          await from.fetchAgentTimeline(agent.id, {
            direction: "tail",
            limit: 0,
            projection: "canonical",
          })
        ).entries.map(({ item }) => {
          if (item.type === "user_message" || item.type === "assistant_message") return item.text;
          return item.type === "profile_switch"
            ? `switch nativeSession=${item.nativeSession === true}`
            : item.type;
        });
      // The source account keeps its copy either way.
      expect(readFileSync(path.join(sourceDir, transcript), "utf8")).toBe(original);
      if (decline) {
        expect(existsSync(path.join(targetDir, transcript))).toBe(diverged);
        if (diverged) expect(readFileSync(path.join(targetDir, transcript), "utf8")).toBe(other);
        expect(switched?.persistence?.sessionId).not.toBe(sessionId);
        expect(await read()).toEqual([
          "first question",
          "first answer",
          "switch nativeSession=false",
        ]);
        return;
      }

      expect(switched?.persistence?.sessionId).toBe(sessionId);
      expect(readFileSync(path.join(targetDir, transcript), "utf8")).toBe(original);
      expect(readFileSync(path.join(targetDir, sessionId, "tool-results", "one.txt"), "utf8")).toBe(
        "tool output",
      );
      expect(
        readFileSync(path.join(otherConfigDir, "file-history", sessionId, "a@v1"), "utf8"),
      ).toBe("checkpoint");

      // A turn on the target account appends to its copy, after the switch and before the next
      // one. Reloading from disk replays the retained history, the marker and only what followed.
      await delay(20);
      const after = Date.now();
      appendFileSync(
        path.join(targetDir, transcript),
        line("user", "second question", after) + line("assistant", "second answer", after + 1),
      );
      await delay(20);
      await daemonClient.refreshAgent(agent.id);
      expect(await read()).toEqual([
        "first question",
        "first answer",
        "switch nativeSession=true",
        "second question",
        "second answer",
      ]);

      // Switching back replaces the first account's older copy with the continued session.
      await daemonClient.switchAgentProfile(agent.id, { provider: PROVIDER_ID });
      expect(readFileSync(path.join(sourceDir, transcript), "utf8")).toBe(
        readFileSync(path.join(targetDir, transcript), "utf8"),
      );
      const everything = [
        "first question",
        "first answer",
        "switch nativeSession=true",
        "second question",
        "second answer",
        "switch nativeSession=true",
      ];
      await daemonClient.refreshAgent(agent.id);
      expect(await read()).toEqual(everything);

      // A restarted daemon loads the same thread from the account it now lives on.
      await stopDaemon();
      const restarted = await startDaemon(otherConfigDir);
      expect((await restarted.fetchAgent(agent.id))?.agent.provider).toBe(PROVIDER_ID);
      expect(await read(restarted)).toEqual(everything);
    },
    60_000,
  );

  test("the import list finds the provider's sessions", async () => {
    const daemonClient = await startDaemon();
    const recent = await daemonClient.fetchRecentProviderSessions({
      cwd,
      providers: [PROVIDER_ID],
    });

    expect(recent.entries.map((entry) => entry.providerHandleId)).toContain(SESSION_ID);
  }, 60_000);
});
