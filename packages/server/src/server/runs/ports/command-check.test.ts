import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { StepToStart } from "../engine/driver.js";
import type { FinishCall } from "../engine/decide.js";
import { createRunRecordStore } from "../record/store.js";
import { createCheckRunner } from "./command-check.js";

const ticket = { place: "1", try: 1, attempt: 1 };
const runId = "check-1";
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "check-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function check(text: string): StepToStart {
  return {
    run: {
      format: 1,
      runId,
      directory,
      startedAt: new Date().toISOString(),
      request: "",
      fromCommit: null,
      startedBy: { agentId: "agent" },
      inner: null,
      graph: { id: "checks", version: 1 },
      spendingLimitTokens: null,
    },
    ticket,
    step: {
      kind: "step",
      name: "Check",
      brief: "",
      outcomes: [],
      again: [],
      gives: [],
      timeLimitMinutes: null,
      doer: { by: "command", command: { kind: "check", text, heavy: false }, retries: 0 },
    },
    given: { lastResults: [], sidesWithout: [], againResult: null, values: {}, outcomes: [] },
  };
}

function setup(options: { maxOutputBytes?: number; refusal?: string } = {}) {
  const { stepDirectory } = createRunRecordStore({ home: directory, now: () => new Date() });
  const log = join(stepDirectory(runId, ticket), "output.log");
  const done = Promise.withResolvers<void>();
  const finishes: FinishCall[] = [];
  const troubles: string[][] = [];
  const timer = Promise.withResolvers<() => void>();
  let delay = 0;
  const runner = createCheckRunner({
    stepDirectory,
    maxOutputBytes: options.maxOutputBytes,
    schedule(ms, expire) {
      delay = ms;
      timer.resolve(expire);
      return () => {};
    },
    report: {
      async finish(_id, call) {
        if (options.refusal) return { kind: "refused", reason: options.refusal };
        finishes.push(call);
        done.resolve();
        return { kind: "accepted", body: { move: "finished", ...call } };
      },
      async trouble(_id, _ticket, outcome, summary, attachments) {
        troubles.push([outcome, summary, ...(attachments ?? [])]);
        done.resolve();
      },
    },
  });
  onTestFinished(() => runner.stop(ticket, runId));
  return {
    runner,
    log,
    done: done.promise,
    finishes,
    troubles,
    timer: timer.promise,
    delay: () => delay,
  };
}

it("returns the link immediately and attaches the log on success", async () => {
  const { runner, log, done, finishes, delay } = setup();
  expect(runner.start(check("true"))).toEqual({ kind: "command" });
  await done;
  expect(delay()).toBe(30 * 60_000);
  expect(finishes).toEqual([
    {
      ticket,
      outcome: "passed",
      result: { summary: "", attachments: ["output.log"], values: {}, commit: null },
    },
  ]);
  expect(await readFile(log, "utf8")).toBe("");
});

it("keeps both streams in full and reports only their tail on failure", async () => {
  const { runner, log, done, troubles } = setup();
  runner.start(check("printf '%05000d' 0; printf 'error' >&2; exit 3"));
  await done;
  const output = "0".repeat(5000) + "error";
  expect(troubles).toEqual([["failed", output.slice(-4000), "output.log"]]);
  expect(await readFile(log, "utf8")).toBe(output);
});

it("passes values as data and leaves quoted command text alone", async () => {
  const { runner, done, finishes } = setup();
  const start = check(
    `printf '%s|' "$VORTEO_RUN_ID" "$VORTEO_VALUE_NAME" "$VORTEO_VALUE_FILES" '$VORTEO_VALUE_NAME'`,
  );
  start.given.values = { name: "$(printf injected)", files: ["a b", "c"] };
  runner.start(start);
  await done;
  expect(finishes[0]?.result.summary).toBe("check-1|$(printf injected)|a b\nc|$VORTEO_VALUE_NAME|");
});

async function sleepingChild(log: string) {
  await expect.poll(() => readFile(log, "utf8"), { timeout: 20_000 }).toMatch(/^\d+\n$/u);
  return Number(await readFile(log, "utf8"));
}

const sleep = `sleep 60 & printf '%s\\n' "$!"; wait`;

it("kills the sleeping child and reports one timeout even if expiry repeats", async () => {
  const { runner, log, done, finishes, troubles, timer, delay } = setup();
  const start = check(sleep);
  start.step.timeLimitMinutes = 2;
  runner.start(start);
  const expire = await timer;
  const pid = await sleepingChild(log);
  expire();
  expire();
  await done;
  expect(delay()).toBe(120_000);
  expect(troubles).toEqual([["timed out", `${pid}\n`, "output.log"]]);
  expect(finishes).toEqual([]);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
});

it("stops the process group without reporting even if expiry follows", async () => {
  const { runner, log, timer, finishes, troubles } = setup();
  runner.start(check(sleep));
  const expire = await timer;
  const pid = await sleepingChild(log);
  await runner.stop(ticket, runId);
  expire();
  await runner.stop(ticket, runId);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
  expect(troubles).toEqual([]);
  expect(finishes).toEqual([]);
});

it("runs a ticket only once when started twice", async () => {
  const { runner, done, finishes } = setup();
  const start = check("printf x >> count");
  runner.start(start);
  runner.start(structuredClone(start));
  await done;
  expect(finishes).toHaveLength(1);
  expect(await readFile(join(directory, "count"), "utf8")).toBe("x");
});

it.skipIf(process.platform === "win32")(
  "reclaims a sleeping check and reruns it once after restart",
  async () => {
    const old = setup();
    const input = check(
      `printf x >> count; if [ "$(cat count)" = x ]; then ${sleep}; else printf '%s' "$VORTEO_VALUE_MESSAGE"; fi`,
    );
    input.given.values.message = "resumed";
    const link = old.runner.start(input);
    await old.timer;
    const pid = await sleepingChild(old.log);
    const record = join(dirname(old.log), "process.json");
    await expect.poll(() => readFile(record, "utf8"), { timeout: 20_000 }).toContain("startedAt");

    const fresh = setup();
    await fresh.runner.check({ ...input, link });
    await fresh.runner.check({ ...input, link });
    await fresh.done;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
    expect(await readFile(join(directory, "count"), "utf8")).toBe("xx");
    expect(fresh.finishes[0]?.result.summary).toBe("resumed");
  },
);

it("reports trouble when the driver refuses its finish", async () => {
  const { runner, done, troubles } = setup({ refusal: "The result must carry: files." });
  runner.start(check("true"));
  await done;
  expect(troubles).toEqual([["failed", "The result must carry: files.", "output.log"]]);
});

it("ends a check that writes too much, and keeps the log at the limit", async () => {
  const { runner, log, done, finishes, troubles } = setup({ maxOutputBytes: 1000 });
  runner.start(check("while :; do printf '%0100d' 0; sleep 0.01; done"));
  await done;
  expect(finishes).toEqual([]);
  expect(troubles).toEqual([["failed", expect.stringMatching(/\S/), "output.log"]]);
  expect(await readFile(log, "utf8")).toHaveLength(1000);
});

it("ends what a passed check left running", async () => {
  const { runner, log, done, finishes } = setup();
  runner.start(check(`sleep 60 & printf '%s\\n' "$!"`));
  await done;
  expect(finishes).toHaveLength(1);
  const pid = Number(await readFile(log, "utf8"));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
});

it.skipIf(process.platform === "win32")(
  "stops a check that an earlier daemon started and never ended",
  async () => {
    const old = setup();
    old.runner.start(check(sleep));
    const pid = await sleepingChild(old.log);
    const record = join(dirname(old.log), "process.json");
    await expect.poll(() => readFile(record, "utf8"), { timeout: 20_000 }).toContain("startedAt");

    await setup().runner.stop(ticket, runId);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
  },
);
