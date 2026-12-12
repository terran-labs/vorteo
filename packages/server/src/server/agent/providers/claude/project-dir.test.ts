import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDir, claudeProjectDirSync } from "./project-dir.js";
import { carryClaudeSession } from "./session-carry.js";

// Parity oracle: the Claude SDK's getSessionInfo({ dir }) canonicalizes the
// given dir with the SDK's own encoder and looks for `<sessionId>.jsonl` under
// that path. If we write a session file at the path our function computes and
// the SDK finds it, our encoding matches theirs for that input.

let workspaceRoot: string;
let tmpWorkspaceRoot: string;
const createdSessionFiles: string[] = [];

interface ParityCase {
  label: string;
  build(): Promise<string>;
}

const cases: ParityCase[] = [
  {
    label: "plain path under home",
    build: () => ensureDir(join(workspaceRoot, "plain")),
  },
  {
    label: "path with spaces",
    build: () => ensureDir(join(workspaceRoot, "with spaces and stuff")),
  },
  {
    label: "path with parens and other shell-meta",
    build: () => ensureDir(join(workspaceRoot, "proj (work) [v2]")),
  },
  {
    label: "path with combining-mark unicode (NFD input)",
    build: () => ensureDir(join(workspaceRoot, "cafe\u0301-nfd")),
  },
  {
    label: "path under macOS tmpdir (realpath delta)",
    build: () => ensureDir(join(tmpWorkspaceRoot, "var-folders-case")),
  },
  {
    label: "user-defined symlink",
    build: async () => {
      const real = await ensureDir(join(workspaceRoot, "real-target"));
      const link = join(workspaceRoot, "via-symlink");
      if (!existsSync(link)) {
        await symlink(real, link);
      }
      return link;
    },
  },
  {
    label: "deep path that triggers truncation + hash",
    build: async () => {
      // ~60 segments × 6 chars = 360+ char path, well past the 200-char cap.
      let p = workspaceRoot;
      for (let i = 0; i < 60; i++) p = join(p, `seg${i.toString().padStart(3, "0")}`);
      return ensureDir(p);
    },
  },
  {
    label: "non-existent path (canonicalize fallback)",
    // realpath will throw; canonicalize falls back to the SDK's
    // platform-specific normalization of the input.
    build: async () => join(workspaceRoot, "this-path-was-never-created-" + randomUUID()),
  },
];

describe("claudeProjectDir parity with Claude Agent SDK", () => {
  beforeAll(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), "claude-parity-"));
    vi.stubEnv("HOME", workspaceRoot);
    vi.stubEnv("CLAUDE_CONFIG_DIR", await ensureDir(join(workspaceRoot, ".claude")));
    tmpWorkspaceRoot = join(workspaceRoot, "temp");
    await mkdir(tmpWorkspaceRoot, { recursive: true });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    for (const file of createdSessionFiles) {
      await rm(file, { force: true });
    }
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(tmpWorkspaceRoot, { recursive: true, force: true });
  });

  for (const c of cases) {
    test(c.label, async () => {
      const cwd = await c.build();
      const sessionId = randomUUID();

      const ourDir = await claudeProjectDir(cwd);
      await mkdir(ourDir, { recursive: true });
      const sessionFile = join(ourDir, `${sessionId}.jsonl`);
      await writeFile(sessionFile, '{"type":"summary","summary":"parity"}\n');
      createdSessionFiles.push(sessionFile);

      const info = await getSessionInfo(sessionId, { dir: cwd });
      expect(info?.sessionId).toBe(sessionId);
    });
  }

  test("sync helper uses the same directory as the SDK-parity helper", async () => {
    const cwd = await ensureDir(join(workspaceRoot, "sync path with spaces"));

    await expect(claudeProjectDir(cwd)).resolves.toBe(claudeProjectDirSync(cwd));
  });
});

test("an account switch carries a session's transcript, side folder and checkpoints", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-claude-carry-"));
  try {
    const sessionId = randomUUID();
    const cwd = await ensureDir(join(root, "work"));
    const source = await ensureDir(join(root, "account-a"));
    const target = await ensureDir(join(root, "account-b"));
    const project = await claudeProjectDir(cwd, { configDir: source });
    const transcript = join(project, `${sessionId}.jsonl`);
    await ensureDir(join(project, sessionId, "tool-results"));
    await writeFile(transcript, '{"type":"user"}\n');
    await writeFile(join(project, sessionId, "tool-results", "one.txt"), "stored tool output");
    await symlink(join(root, "outside"), join(project, sessionId, "link"));
    await ensureDir(join(source, "file-history", sessionId));
    await writeFile(join(source, "file-history", sessionId, "abc@v1"), "checkpoint");
    // An idle session: Claude Code removes transcripts by age, so the copy must not arrive old.
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await utimes(transcript, old, old);
    const carry = () =>
      carryClaudeSession({ sessionId, cwd, sourceConfigDir: source, targetConfigDir: target });
    const carried = join(await claudeProjectDir(cwd, { configDir: target }), `${sessionId}.jsonl`);
    const side = join(await claudeProjectDir(cwd, { configDir: target }), sessionId);

    await expect(carry()).resolves.toBe(true);
    expect(await readFile(carried, "utf8")).toBe('{"type":"user"}\n');
    // Another profile on the same account: the session is already where it resumes.
    await expect(
      carryClaudeSession({ sessionId, cwd, sourceConfigDir: source, targetConfigDir: source }),
    ).resolves.toBe(true);
    expect(await readFile(join(side, "tool-results", "one.txt"), "utf8")).toBe(
      "stored tool output",
    );
    expect(await readFile(join(target, "file-history", sessionId, "abc@v1"), "utf8")).toBe(
      "checkpoint",
    );
    expect((await stat(carried)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    // Links are not followed or copied, and a link on the target is not written through.
    expect(existsSync(join(side, "link"))).toBe(false);
    const outside = join(root, "outside.txt");
    await writeFile(outside, "outside the session");
    await rm(join(side, "tool-results", "one.txt"));
    await symlink(outside, join(side, "tool-results", "one.txt"));

    // A linked destination cannot receive the new result. Decline the whole transfer.
    await appendFile(transcript, '{"type":"assistant"}\n');
    await expect(carry()).resolves.toBe(false);
    expect(await readFile(carried, "utf8")).toBe('{"type":"user"}\n');
    await rm(join(side, "tool-results", "one.txt"));
    await expect(carry()).resolves.toBe(true);
    expect(await readFile(carried, "utf8")).toBe('{"type":"user"}\n{"type":"assistant"}\n');
    expect(await readFile(outside, "utf8")).toBe("outside the session");
    expect(await readFile(join(target, "file-history", sessionId, "abc@v1"), "utf8")).toBe(
      "checkpoint",
    );

    // A target transcript the source does not continue is another conversation: keep it.
    await writeFile(carried, '{"type":"other"}\n');
    await expect(carry()).resolves.toBe(false);
    expect(await readFile(carried, "utf8")).toBe('{"type":"other"}\n');
    await expect(
      carryClaudeSession({
        sessionId: randomUUID(),
        cwd,
        sourceConfigDir: source,
        targetConfigDir: target,
      }),
    ).resolves.toBe(false);

    // Two accounts whose project folders are one linked folder already share the session:
    // nothing is copied onto itself.
    const pooled = await ensureDir(join(root, "account-pooled"));
    await ensureDir(join(pooled, "projects"));
    await symlink(project, join(pooled, "projects", basename(project)));
    const before = await readFile(transcript, "utf8");
    await expect(
      carryClaudeSession({ sessionId, cwd, sourceConfigDir: source, targetConfigDir: pooled }),
    ).resolves.toBe(true);
    expect(await readFile(transcript, "utf8")).toBe(before);
    expect(await readFile(join(project, sessionId, "tool-results", "one.txt"), "utf8")).toBe(
      "stored tool output",
    );

    // A side folder that is itself a link is not read.
    const linked = randomUUID();
    await writeFile(join(project, `${linked}.jsonl`), '{"type":"user"}\n');
    await symlink(join(project, sessionId), join(project, linked));
    await expect(
      carryClaudeSession({
        sessionId: linked,
        cwd,
        sourceConfigDir: source,
        targetConfigDir: target,
      }),
    ).resolves.toBe(true);
    expect(existsSync(join(dirname(carried), linked))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed checkpoint rename rolls back the transcript and tool results", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-claude-rollback-"));
  try {
    const sessionId = randomUUID();
    const sourceConfigDir = join(root, "source");
    const targetConfigDir = join(root, "target");
    const source = join(sourceConfigDir, "projects", "project");
    const target = join(targetConfigDir, "projects", "project");
    const transcript = `${sessionId}.jsonl`;
    await ensureDir(join(source, sessionId));
    await writeFile(join(source, transcript), "history");
    await writeFile(join(source, sessionId, "result"), "new");
    await ensureDir(join(sourceConfigDir, "file-history", sessionId));
    await writeFile(join(sourceConfigDir, "file-history", sessionId, "checkpoint"), "new");
    await ensureDir(join(target, sessionId));
    await writeFile(join(target, sessionId, "result"), "original");
    const live = join(target, transcript);
    const result = join(target, sessionId, "result");
    await writeFile(live, "hist");
    const contents = async () => (await readdir(targetConfigDir, { recursive: true })).sort();
    const before = await contents();
    const observed: string[][] = [];
    // Observe the actual files at each publication boundary. The last rename fails
    // because its source is missing, after the other files have been replaced.
    const publish: typeof rename = async (from, to) => {
      observed.push([await readFile(live, "utf8"), await readFile(result, "utf8")]);
      await rename(
        to === join(targetConfigDir, "file-history", sessionId, "checkpoint")
          ? join(root, "missing")
          : from,
        to,
      );
    };
    await expect(
      carryClaudeSession({ sessionId, sourceConfigDir, targetConfigDir }, publish),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(observed).toEqual([
      ["hist", "original"],
      ["history", "original"],
      ["history", "new"],
    ]);
    expect(await readFile(live, "utf8")).toBe("hist");
    expect(await readFile(result, "utf8")).toBe("original");
    expect(await contents()).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an account whose own settings name another service does not take a session", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-claude-backend-"));
  try {
    const sessionId = randomUUID();
    const cwd = await ensureDir(join(root, "work"));
    // Accounts that differ only in the settings.json of their own config directory.
    const account = async (name: string, settings?: string) => {
      const configDir = await ensureDir(join(root, name));
      if (settings !== undefined) await writeFile(join(configDir, "settings.json"), settings);
      const project = await ensureDir(await claudeProjectDir(cwd, { configDir }));
      const client = new ClaudeAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      });
      return { client, transcript: join(project, `${sessionId}.jsonl`) };
    };
    const gateway = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example/" } });
    const handle = {
      provider: "claude",
      sessionId,
      nativeHandle: sessionId,
      metadata: { provider: "claude", cwd },
    };
    const stock = await account("account-a");
    await writeFile(stock.transcript, '{"type":"user"}\n');
    const located = await stock.client.locateNativeSession(handle);
    if (!located) throw new Error("Missing the source session");

    // Another stock account talks to the same service and takes the session.
    const sibling = await account("account-b");
    await expect(sibling.client.carryNativeSession(located)).resolves.toMatchObject({ sessionId });
    expect(existsSync(sibling.transcript)).toBe(true);

    // Claude Code applies its settings' env over the launch environment, so these accounts
    // talk to another service, or cannot be told; neither takes the session.
    for (const [name, settings] of [
      ["account-gateway", gateway],
      ["account-bedrock", JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } })],
      ["account-unreadable", "{ not json"],
      // More than the daemon reads of an account's file, so what it declares is not known.
      ["account-oversized", JSON.stringify({ padding: "x".repeat(1_100_000) })],
    ] as const) {
      const target = await account(name, settings);
      await expect(target.client.carryNativeSession(located)).resolves.toBeNull();
      expect(existsSync(target.transcript)).toBe(false);
    }

    // The same holds in the other direction.
    const elsewhere = await account("account-elsewhere", gateway);
    await writeFile(elsewhere.transcript, '{"type":"user"}\n');
    const fromGateway = await elsewhere.client.locateNativeSession(handle);
    const back = await account("account-back");
    if (fromGateway) await expect(back.client.carryNativeSession(fromGateway)).resolves.toBeNull();
    expect(existsSync(back.transcript)).toBe(false);

    // A profile change stays in one config directory, whose settings then cannot differ: the
    // session is carried even when they cannot be read. No other account takes it.
    const unsure = await account("account-unsure", "{ not json");
    await writeFile(unsure.transcript, '{"type":"user"}\n');
    const fromUnsure = await unsure.client.locateNativeSession(handle);
    if (!fromUnsure) throw new Error("Missing the source session");
    const sameHome = await account("account-unsure", "{ not json");
    await expect(sameHome.client.carryNativeSession(fromUnsure)).resolves.toMatchObject({
      sessionId,
    });
    const other = await account("account-other");
    await expect(other.client.carryNativeSession(fromUnsure)).resolves.toBeNull();
    expect(existsSync(other.transcript)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function ensureDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  return path;
}
