import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseClaudeTranscriptLine } from "./claude-transcript-source.js";
import { TranscriptTextIndex, type TranscriptFile } from "./transcript-text-index.js";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "transcript-index-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** The index reads an id, a cwd and a session id; the rest of a snapshot is not its business. */
function agent(id = "agent-1", sessionId = "session-1"): AgentSnapshotPayload {
  return {
    id,
    cwd: "/tmp/repo",
    persistence: { provider: "claude", sessionId },
  } as unknown as AgentSnapshotPayload;
}

function claudeLine(input: { role: "user" | "assistant"; text: string }): string {
  return `${JSON.stringify({
    type: input.role,
    timestamp: "2026-12-08T10:00:00.000Z",
    message: { role: input.role, content: [{ type: "text", text: input.text }] },
  })}\n`;
}

function indexFor(
  path: string | null,
  options?: { maxSessionTextBytes?: number; maxReadBytes?: number },
): TranscriptTextIndex {
  const file: TranscriptFile | null = path ? { path, parseLine: parseClaudeTranscriptLine } : null;
  return new TranscriptTextIndex({
    resolve: async () => file,
    staleCheckIntervalMs: 0,
    ...options,
  });
}

describe("TranscriptTextIndex", () => {
  it("matches message text and reports who wrote it", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(
      path,
      [
        claudeLine({ role: "user", text: "Can you look at the quota latch?" }),
        claudeLine({ role: "assistant", text: "The latch clears on a fresh window." }),
      ].join(""),
    );
    const index = indexFor(path);

    const hit = await index.match(agent(), "quota latch");
    expect(hit.status).toBe("match");
    if (hit.status !== "match") return;
    expect(hit.match.role).toBe("user");
    expect(hit.match.preview).toContain("quota latch");
    expect(hit.match.timestamp).toBe("2026-12-08T10:00:00.000Z");

    await expect(index.match(agent(), "rosetta")).resolves.toEqual({ status: "none" });
  });

  it("skips tool calls and thinking, so only the conversation is searchable", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(
      path,
      [
        `${JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "pondering seahorses" },
              { type: "tool_use", name: "Bash", input: { command: "ls widgets" } },
              { type: "text", text: "Listing the directory now." },
            ],
          },
        })}\n`,
        `${JSON.stringify({ type: "summary", summary: "unrelated bookkeeping" })}\n`,
      ].join(""),
    );
    const index = indexFor(path);

    await expect(index.match(agent(), "seahorses")).resolves.toEqual({ status: "none" });
    await expect(index.match(agent(), "widgets")).resolves.toEqual({ status: "none" });
    expect((await index.match(agent(), "listing")).status).toBe("match");
  });

  it("picks up messages appended after an earlier search", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(path, claudeLine({ role: "user", text: "First question" }));
    const index = indexFor(path);

    await expect(index.match(agent(), "pagination")).resolves.toEqual({ status: "none" });

    await appendFile(path, claudeLine({ role: "assistant", text: "Pagination is cursor based." }));
    const hit = await index.match(agent(), "pagination");
    expect(hit.status).toBe("match");
    if (hit.status !== "match") return;
    expect(hit.match.role).toBe("assistant");
    // The earlier read must not have been lost when the newer one was appended.
    expect((await index.match(agent(), "first question")).status).toBe("match");
  });

  it("holds a line back until the provider finishes writing it", async () => {
    const path = join(directory, "session-1.jsonl");
    const line = claudeLine({ role: "user", text: "Half written prompt" });
    await writeFile(path, line.slice(0, 20));
    const index = indexFor(path);

    await expect(index.match(agent(), "half written")).resolves.toEqual({ status: "none" });

    await appendFile(path, line.slice(20));
    expect((await index.match(agent(), "half written")).status).toBe("match");
  });

  it("skips an oversized unfinished line and resumes at the next complete message", async () => {
    const path = join(directory, "session-1.jsonl");
    const line = claudeLine({ role: "user", text: "lost " + "x".repeat(600) });
    const index = indexFor(path, { maxReadBytes: 256 });
    await writeFile(path, line.slice(0, 200));
    await index.match(agent(), "lost");
    await appendFile(path, line.slice(200, 400));
    expect((await index.match(agent(), "lost")).status).toBe("partial");
    await appendFile(path, line.slice(400) + claudeLine({ role: "assistant", text: "found" }));
    expect((await index.match(agent(), "found")).status).toBe("match");
  });

  it("keeps multi-byte characters intact across reads", async () => {
    const path = join(directory, "session-1.jsonl");
    const line = claudeLine({ role: "user", text: "ドキュメントを更新して" });
    const bytes = Buffer.from(line, "utf8");
    // Cut inside a character's bytes, which is what a byte-offset read risks corrupting.
    await writeFile(path, bytes.subarray(0, bytes.indexOf("ド") + 1));
    const index = indexFor(path);
    await index.match(agent(), "anything");

    await appendFile(path, bytes.subarray(bytes.indexOf("ド") + 1));
    expect((await index.match(agent(), "ドキュメント")).status).toBe("match");
  });

  it("keeps previews aligned when a character lowercases into more units", async () => {
    const path = join(directory, "session-1.jsonl");
    // "İ" lowercases to two units in JavaScript. Folding it naively shifts every later offset by
    // one per occurrence, so enough of them push a later match past the end of its own message.
    await writeFile(
      path,
      [
        claudeLine({ role: "user", text: "İ".repeat(150) }),
        claudeLine({ role: "assistant", text: "the needle is bodrum" }),
      ].join(""),
    );
    const index = indexFor(path);

    const hit = await index.match(agent(), "bodrum");
    expect(hit.status).toBe("match");
    if (hit.status !== "match") return;
    expect(hit.match.role).toBe("assistant");
    expect(hit.match.preview).toContain("bodrum");
  });

  it("reports a long session as partially searched rather than as no match", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(
      path,
      [
        claudeLine({ role: "user", text: "the oldest message mentions kintsugi" }),
        claudeLine({ role: "user", text: `padding ${"x".repeat(400)}` }),
        claudeLine({ role: "assistant", text: "the newest message mentions lacquer" }),
      ].join(""),
    );
    const index = indexFor(path, { maxSessionTextBytes: 420 });

    // Dropped with the oldest text, so its absence cannot be reported as "no match".
    await expect(index.match(agent(), "kintsugi")).resolves.toEqual({ status: "partial" });
    expect((await index.match(agent(), "lacquer")).status).toBe("match");
  });

  it("follows a session whose provider gave it a new id", async () => {
    const first = join(directory, "session-1.jsonl");
    const second = join(directory, "session-2.jsonl");
    await writeFile(first, claudeLine({ role: "user", text: "before the rewind" }));
    await writeFile(second, claudeLine({ role: "user", text: "after the rewind" }));
    const index = new TranscriptTextIndex({
      resolve: async (candidate) => ({
        path: candidate.persistence?.sessionId === "session-2" ? second : first,
        parseLine: parseClaudeTranscriptLine,
      }),
      staleCheckIntervalMs: 0,
    });

    expect((await index.match(agent("agent-1", "session-1"), "before")).status).toBe("match");
    // A rewind or fork writes to a different file; the old path would hide everything since.
    expect((await index.match(agent("agent-1", "session-2"), "after")).status).toBe("match");
    await expect(index.match(agent("agent-1", "session-2"), "before")).resolves.toEqual({
      status: "none",
    });
  });

  it("isolates cached results when switching accounts with the same session id", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(path, claudeLine({ role: "user", text: "account specific" }));
    const index = new TranscriptTextIndex({
      resolve: async (candidate) =>
        candidate.persistence?.provider === "claude"
          ? { path, parseLine: parseClaudeTranscriptLine }
          : null,
    });
    const original = agent();
    const other = {
      ...original,
      persistence: { ...original.persistence!, provider: "claude-account-b" },
    };
    expect((await index.match(original, "specific")).status).toBe("match");
    expect((await index.match(other, "specific")).status).toBe("unavailable");
    expect((await index.match(original, "specific")).status).toBe("match");
  });

  it("reports a session with no readable transcript as unavailable", async () => {
    const index = indexFor(null);
    await expect(index.match(agent(), "anything")).resolves.toEqual({ status: "unavailable" });

    const missing = indexFor(join(directory, "absent.jsonl"));
    await expect(missing.match(agent(), "anything")).resolves.toEqual({ status: "unavailable" });
  });

  it("re-indexes a transcript that was replaced by a shorter one", async () => {
    const path = join(directory, "session-1.jsonl");
    await writeFile(path, claudeLine({ role: "user", text: "original question about bicycles" }));
    const index = indexFor(path);
    expect((await index.match(agent(), "bicycles")).status).toBe("match");

    await writeFile(path, claudeLine({ role: "user", text: "replaced" }));
    await expect(index.match(agent(), "bicycles")).resolves.toEqual({ status: "none" });
    expect((await index.match(agent(), "replaced")).status).toBe("match");
  });
});
