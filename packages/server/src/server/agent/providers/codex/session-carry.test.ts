import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "../codex-app-server-agent.js";
import { carryCodexSession } from "./session-carry.js";

const DAY = join("sessions", "2026", "12", "04");

function record(ordinal: number, type: string, payload: Record<string, unknown>): string {
  return `${JSON.stringify({ timestamp: "2026-12-04T00:00:00.000Z", ordinal, type, payload })}\n`;
}
const message = (ordinal: number, text: string) =>
  record(ordinal, "response_item", { type: "message", role: "user", content: text });
const reasoning = (ordinal: number, org: string) =>
  record(ordinal, "response_item", { type: "reasoning", summary: [], encrypted_content: org });

/** Files under `folder` that this process holds open, read from the operating system. */
function openFilesUnder(folder: string): string[] {
  const paths = readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      return [readlinkSync(`/proc/self/fd/${fd}`)];
    } catch {
      return [];
    }
  });
  return paths.filter((file) => file.startsWith(folder + sep));
}

test("an account switch carries a Codex thread without its account-bound reasoning", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-codex-carry-")));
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
    // The open-file reading sees a file this process holds open.
    if (process.platform === "linux") {
      const probe = await open(join(first, DAY, name), "r");
      expect(openFilesUnder(root)).toEqual([join(first, DAY, name)]);
      await probe.close();
    }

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
    // An interrupted append after a valid prefix must leave the complete target intact.
    await writeFile(join(shorter, DAY, name), whole + '{"type":"response_item","payload":');
    await expect(carry(shorter, first)).resolves.toBe(false);
    expect(await readFile(join(first, DAY, name), "utf8")).toBe(whole);

    // A declined carry leaves neither rollout open.
    if (process.platform === "linux") expect(openFilesUnder(root)).toEqual([]);

    // A target whose records the source does not continue is another conversation: keep it.
    // It is long enough that the target is still being read when the carry is declined.
    const elsewhere =
      meta +
      message(1, "something else") +
      Array.from({ length: 5000 }, (_, index) => message(index + 2, "more")).join("");
    await writeFile(join(second, DAY, name), elsewhere);
    await expect(carry(first, second)).resolves.toBe(false);
    expect(await readFile(join(second, DAY, name), "utf8")).toBe(elsewhere);
    if (process.platform === "linux") expect(openFilesUnder(root)).toEqual([]);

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
    if (process.platform === "linux") expect(openFilesUnder(root)).toEqual([]);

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

test("an account whose own config.toml names another service does not take a thread", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-codex-backend-")));
  try {
    const threadId = randomUUID();
    const name = `rollout-2026-12-04T00-00-00-${threadId}.jsonl`;
    // Accounts that differ only in the config.toml of their own CODEX_HOME.
    const account = async (folder: string, config?: string) => {
      const home = join(root, folder);
      await mkdir(join(home, DAY), { recursive: true });
      if (config !== undefined) await writeFile(join(home, "config.toml"), config);
      const client = new CodexAppServerAgentClient(createTestLogger(), {
        env: { CODEX_HOME: home },
      });
      return { client, rollout: join(home, DAY, name) };
    };
    const handle = {
      provider: "codex",
      sessionId: threadId,
      nativeHandle: threadId,
      metadata: { provider: "codex", threadId },
    };
    const provider = '[model_providers.azure]\nbase_url = "https://example.azure.com/openai"\n';
    const azure = `model_provider = "azure" # its own service\n\n${provider}`;
    // The same provider, chosen through a profile, after a value that spans several lines.
    const profiled = `profile = "work"\nwritable = [\n  [1],\n]\n[profiles.work]\nmodel_provider = "azure"\n${provider}`;
    const stock = await account("account-a", 'model = "gpt-5"\nnotify = [\n  "say",\n]\n');
    await writeFile(stock.rollout, record(0, "session_meta", { id: threadId }));
    const located = await stock.client.locateNativeSession(handle);
    if (!located) throw new Error("Missing the source thread");

    // Another stock account talks to the same service and takes the thread.
    const sibling = await account("account-b");
    await expect(sibling.client.carryNativeSession(located)).resolves.toMatchObject({
      sessionId: threadId,
    });
    expect(existsSync(sibling.rollout)).toBe(true);

    // These accounts' threads go to another provider, or the file cannot be read with certainty.
    for (const [folder, config] of [
      ["account-azure", azure],
      ["account-profile", profiled],
      [
        "account-inline",
        'model_provider = "azure"\nmodel_providers = { azure = { base_url = "x" } }\n',
      ],
      // The built-in provider sent to another endpoint, for API keys and for ChatGPT sign-in.
      ["account-gateway", 'openai_base_url = "https://gateway.example/v1"\n'],
      ["account-chatgpt", 'chatgpt_base_url = "https://chat.example/backend-api"\n'],
      ["account-profile-gateway", `profile = "work"\n[profiles.work]\nopenai_base_url = "x"\n`],
      // One long line of quotes that never close is read once, not once per quote.
      ["account-long-line", `x = ${'"\\'.repeat(500_000)}\n`],
      ["account-oversized", `${"# padding\n".repeat(120_000)}model = "gpt-5"\n`],
    ] as const) {
      const target = await account(folder, config);
      await expect(target.client.carryNativeSession(located)).resolves.toBeNull();
      expect(existsSync(target.rollout)).toBe(false);
    }

    // In the other direction too; an account declaring the same provider shares its service.
    const elsewhere = await account("account-elsewhere", azure);
    await writeFile(elsewhere.rollout, record(0, "session_meta", { id: threadId }));
    const fromAzure = await elsewhere.client.locateNativeSession(handle);
    if (!fromAzure) throw new Error("Missing the source thread");
    const back = await account("account-back");
    await expect(back.client.carryNativeSession(fromAzure)).resolves.toBeNull();
    expect(existsSync(back.rollout)).toBe(false);
    const twin = await account("account-twin", profiled);
    await expect(twin.client.carryNativeSession(fromAzure)).resolves.toMatchObject({
      sessionId: threadId,
    });

    // A profile change stays in one home, whose file then cannot differ: the thread is carried
    // even when that file cannot be read with certainty. No other home takes it.
    const multiline = 'notes = """\nmodel_provider = "azure"\n"""\n';
    const unsure = await account("account-unsure", multiline);
    await writeFile(unsure.rollout, record(0, "session_meta", { id: threadId }));
    const fromUnsure = await unsure.client.locateNativeSession(handle);
    if (!fromUnsure) throw new Error("Missing the source thread");
    const sameHome = await account("account-unsure", multiline);
    await expect(sameHome.client.carryNativeSession(fromUnsure)).resolves.toMatchObject({
      sessionId: threadId,
    });
    const other = await account("account-other");
    await expect(other.client.carryNativeSession(fromUnsure)).resolves.toBeNull();
    expect(existsSync(other.rollout)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
