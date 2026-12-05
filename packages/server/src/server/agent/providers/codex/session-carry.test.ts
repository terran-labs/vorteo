import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { carryCodexSession } from "./session-carry.js";

const DAY = join("sessions", "2026", "12", "04");

function record(ordinal: number, type: string, payload: Record<string, unknown>): string {
  return `${JSON.stringify({ timestamp: "2026-12-04T00:00:00.000Z", ordinal, type, payload })}\n`;
}
const message = (ordinal: number, text: string) =>
  record(ordinal, "response_item", { type: "message", role: "user", content: text });
const reasoning = (ordinal: number, org: string) =>
  record(ordinal, "response_item", { type: "reasoning", summary: [], encrypted_content: org });

test("an account switch carries a Codex thread without its account-bound reasoning", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-codex-carry-"));
  try {
    const threadId = randomUUID();
    const name = `rollout-2026-12-04T00-00-00-${threadId}.jsonl`;
    const first = join(root, "account-a");
    const second = join(root, "account-b");
    await mkdir(join(first, DAY), { recursive: true });
    const meta = record(0, "session_meta", { id: threadId, cwd: "/work" });
    const toolOutput = record(3, "response_item", {
      type: "custom_tool_call_output",
      call_id: "call-1",
      output: "401 sample.txt",
    });
    await writeFile(
      join(first, DAY, name),
      meta + message(1, "count the bytes") + reasoning(2, "org-a") + toolOutput,
    );
    const carry = (sourceHome: string, targetHome: string, id = threadId) =>
      carryCodexSession({ threadId: id, sourceHome, targetHome });

    // A new copy keeps the conversation and tool output, and drops the reasoning record.
    await expect(carry(first, second)).resolves.toBe(true);
    expect(await readFile(join(second, DAY, name), "utf8")).toBe(
      meta + message(1, "count the bytes") + toolOutput,
    );

    // The second account continues the thread, with reasoning of its own. Switching back
    // appends only what it added: the first account keeps its records, reasoning included.
    const continued = message(4, "is it prime?") + reasoning(5, "org-b") + message(6, "yes");
    await writeFile(join(second, DAY, name), continued, { flag: "a" });
    await expect(carry(second, first)).resolves.toBe(true);
    expect(await readFile(join(first, DAY, name), "utf8")).toBe(
      meta +
        message(1, "count the bytes") +
        reasoning(2, "org-a") +
        toolOutput +
        message(4, "is it prime?") +
        message(6, "yes"),
    );
    // Carrying again changes nothing.
    await expect(carry(second, first)).resolves.toBe(true);
    await expect(carry(first, second)).resolves.toBe(true);
    expect(await readFile(join(second, DAY, name), "utf8")).toBe(
      meta + message(1, "count the bytes") + toolOutput + continued,
    );

    // A source that stops before the target is not its continuation either.
    const shorter = join(root, "account-c");
    await mkdir(join(shorter, DAY), { recursive: true });
    await writeFile(join(shorter, DAY, name), meta + message(1, "count the bytes"));
    const whole = await readFile(join(first, DAY, name), "utf8");
    await expect(carry(shorter, first)).resolves.toBe(false);
    expect(await readFile(join(first, DAY, name), "utf8")).toBe(whole);

    // A target whose records the source does not continue is another conversation: keep it.
    const elsewhere = meta + message(1, "something else");
    await writeFile(join(second, DAY, name), elsewhere);
    await expect(carry(first, second)).resolves.toBe(false);
    expect(await readFile(join(second, DAY, name), "utf8")).toBe(elsewhere);

    // Encrypted content outside reasoning may be account-bound too, so the thread stays put.
    const compacted = randomUUID();
    const compactedName = `rollout-2026-12-04T00-00-01-${compacted}.jsonl`;
    await writeFile(
      join(first, DAY, compactedName),
      record(0, "session_meta", { id: compacted }) +
        record(1, "compacted", { replacement: [{ type: "compaction", encrypted_content: "x" }] }),
    );
    await expect(carry(first, second, compacted)).resolves.toBe(false);
    await expect(readFile(join(second, DAY, compactedName), "utf8")).rejects.toThrow();

    // Two accounts whose session folders are one linked folder already share the thread.
    const pooled = join(root, "account-pooled");
    await mkdir(pooled, { recursive: true });
    await symlink(join(first, "sessions"), join(pooled, "sessions"));
    await expect(carry(first, pooled)).resolves.toBe(true);
    expect(await readFile(join(first, DAY, name), "utf8")).toBe(whole);

    // Nothing to carry, and a target that is a link is never written through.
    await expect(carry(first, second, randomUUID())).resolves.toBe(false);
    const linked = randomUUID();
    const linkedName = `rollout-2026-12-04T00-00-02-${linked}.jsonl`;
    await writeFile(join(first, DAY, linkedName), record(0, "session_meta", { id: linked }));
    const outside = join(root, "outside.jsonl");
    await writeFile(outside, "");
    await symlink(outside, join(second, DAY, linkedName));
    await expect(carry(first, second, linked)).resolves.toBe(false);
    expect(await readFile(outside, "utf8")).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
