import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { modelRecoveredSince } from "../../server/agent/usage-limit/early-reset.js";
import type { ProviderUsage } from "../../server/messages.js";
import { applyResetMark } from "./reset-mark.js";
import { ResetCreditStore } from "./reset-store.js";
import { ProviderUsageService } from "./service.js";

test("a pre-reset fetch cannot overwrite the post-reset cache", async () => {
  let release: ((usage: ProviderUsage) => void) | undefined;
  let calls = 0;
  const old = new Promise<ProviderUsage>((resolve) => {
    release = resolve;
  });
  const fresh: ProviderUsage = {
    providerId: "primary",
    displayName: "Primary",
    status: "available",
    planLabel: null,
    windows: [],
  };
  const service = new ProviderUsageService({
    logger: pino({ level: "silent" }),
    fetchers: [
      {
        providerId: "primary",
        displayName: "Primary",
        fetchUsage: async () => {
          calls += 1;
          return calls === 1 ? old : fresh;
        },
      },
    ],
  });
  // The service stamps each available reading with the time it was read.
  const freshReading = { ...fresh, fetchedAt: expect.any(String) };
  const pending = service.listUsage();
  service.invalidate();
  expect((await service.listUsage()).providers[0]).toEqual(freshReading);
  release?.({ ...fresh, status: "unavailable" });
  await pending;
  expect((await service.listUsage()).providers[0]).toEqual(freshReading);
  expect(calls).toBe(2);
});

function claudeUsage(usedPct: number, refused = false): ProviderUsage {
  const window = { usedPct, remainingPct: 100 - usedPct, resetsAt: null };
  return {
    providerId: "claude",
    displayName: "Claude",
    status: "available",
    planLabel: "Max 20x",
    windows: [
      { id: "five_hour", label: "Session", usedPct: 40, remainingPct: 60, resetsAt: null },
      { id: "weekly", label: "Weekly", ...window },
      { id: "weekly_model_fable", label: "Weekly", claudeModelFamily: "fable", ...window },
    ],
    ...(refused ? { details: [{ id: "claude-rate-limited", label: "Updates", value: "-" }] } : {}),
  };
}

test("a reset shows at once and only a later accepted check replaces it", async () => {
  let now = Date.parse("2026-12-24T19:32:41Z");
  let changes = 0;
  const checks: Array<ProviderUsage | Promise<ProviderUsage>> = [];
  const service = new ProviderUsageService({
    logger: pino({ level: "silent" }),
    now: () => now,
    onChanged: () => {
      changes += 1;
    },
    fetchers: [
      { providerId: "claude", displayName: "Claude", fetchUsage: async () => checks.shift()! },
    ],
  });
  const used = async () =>
    (await service.listUsage()).providers[0]!.windows.map((window) => window.usedPct);

  checks.push(claudeUsage(100));
  expect(await used()).toEqual([40, 100, 100]);

  let finishOldCheck: (usage: ProviderUsage) => void = () => {};
  checks.push(
    new Promise((resolve) => {
      finishOldCheck = resolve;
    }),
  );
  now += 1_000;
  const oldCheck = service.sampleUsage();
  now += 1_000;
  checks.push(claudeUsage(100, true));
  await service.refreshAfterReset("claude", { scope: "account" });
  expect(await used()).toEqual([0, 0, 0]);
  expect(changes).toBe(1);

  // The check that began before the reset finishes after it, with the old balances.
  finishOldCheck(claudeUsage(100));
  await oldCheck;
  expect(await used()).toEqual([0, 0, 0]);
  expect((await service.listUsage()).providers[0]!.resetAppliedAt).toBeTruthy();

  now += 15 * 60_000;
  checks.push(claudeUsage(3));
  await service.sampleUsage();
  expect(await used()).toEqual([40, 3, 3]);
  expect((await service.listUsage()).providers[0]!.resetAppliedAt).toBeUndefined();
  expect(changes).toBe(2);
  expect(checks).toHaveLength(0);
});

test("a reset leaves another account's reading and its wait after a refusal alone", async () => {
  let now = Date.parse("2026-12-24T19:32:41Z");
  let refused = false;
  let otherChecks = 0;
  const service = new ProviderUsageService({
    logger: pino({ level: "silent" }),
    now: () => now,
    fetchers: [
      { providerId: "claude", displayName: "Claude", fetchUsage: async () => claudeUsage(100) },
      {
        providerId: "other",
        displayName: "Other",
        fetchUsage: async () => {
          otherChecks += 1;
          if (refused) throw new Error("Rate limited by Claude.");
          return { ...claudeUsage(30), providerId: "other" };
        },
      },
    ],
  });
  const other = async () => (await service.sampleUsage()).providers[1]!;
  await other();
  refused = true;
  now += 60_000;
  await other();
  await service.refreshAfterReset("claude", { scope: "account" });
  // The first look may share the reset's own check; the second is a separate one.
  await other();
  now += 60_000;
  expect(await other()).toMatchObject({ status: "available", windows: [{}, { usedPct: 30 }, {}] });
  expect(otherChecks).toBe(2);
});

test("a restart right after a reset still shows it through refused checks and lets threads return", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-restart-"));
  try {
    let now = Date.now();
    const leftAt = now - 60_000;
    let answer = () => claudeUsage(100);
    const refuse = () => {
      throw new Error("Rate limited by Claude.");
    };
    const start = () =>
      new ProviderUsageService({
        logger: pino({ level: "silent" }),
        now: () => now,
        lastGoodFile: join(directory, "last-good.json"),
        fetchers: [
          { providerId: "claude", displayName: "Claude", fetchUsage: async () => answer() },
        ],
      });
    const read = async (service: ProviderUsageService) =>
      (await service.listUsage({ forceRefresh: true })).providers[0]!;
    const weekly = async (service: ProviderUsageService) => {
      const { status, windows, resetAppliedAt } = await read(service);
      return [status, windows[1]?.usedPct, Boolean(resetAppliedAt)];
    };

    const first = start();
    expect(await weekly(first)).toEqual(["available", 100, false]);
    const resets = new ResetCreditStore(join(directory, "resets"));
    const operation = await resets.prepare({ accountId: "account", providerId: "claude" });
    const attempt = { accountId: "account", operationId: operation.idempotencyKey };
    await resets.confirm(attempt, async () => "reset");
    now = Date.now() + 1_000;
    answer = refuse;
    await first.refreshAfterReset("claude", { scope: "account" });
    // The first thread to continue asks for another look, which must not lose the reset.
    first.checkAgain("claude");
    expect(await weekly(first)).toEqual(["available", 0, true]);
    await first.stopHistorySampling();

    now += 60_000;
    const restarted = start();
    const shown = await read(restarted);
    expect(shown.windows.map((window) => window.usedPct)).toEqual([0, 0, 0]);
    // Without its plan the account's billing is unknown and no thread may move to it.
    expect(shown.planLabel).toBe("Max 20x");
    const loaded = new ResetCreditStore(join(directory, "resets"));
    await loaded.load();
    const thread = { providerType: "claude", model: "claude-fable-5-2", sinceMs: leftAt };
    const knownResetAtMs = loaded.knownResetAt("claude");
    expect(modelRecoveredSince(shown, { ...thread, knownResetAtMs })).toBe(true);
    expect(modelRecoveredSince(shown, thread)).toBe(false);

    // The provider turning work away is newer than the reset, so the saved reset is over.
    const stop = {
      error: "You've hit your session limit",
      usageLimit: { window: "five_hour", resetsAt: new Date(now + 3_600_000).toISOString() },
    };
    restarted.recordUsageLimitStop("claude", stop);
    expect((await read(restarted)).status).toBe("error");
    // An ordinary reading survives such a stop: it is the same account.
    answer = () => claudeUsage(5);
    now += 11 * 60_000;
    expect(await weekly(restarted)).toEqual(["available", 5, false]);
    restarted.recordUsageLimitStop("claude", stop);
    answer = refuse;
    now += 60_000;
    expect(await weekly(restarted)).toEqual(["available", 5, false]);
    await restarted.stopHistorySampling();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a used-up limit the reset does not name is neither out nor available", () => {
  const marked = applyResetMark(claudeUsage(100), {
    appliedAtMs: Date.parse("2026-12-24T19:32:45Z"),
    clears: { scope: "windows", windowIds: ["weekly"] },
  });
  expect(marked.windows.map(({ usedPct, updating }) => [usedPct, updating])).toEqual([
    [40, undefined],
    [0, true],
    [null, true],
  ]);
});

test("a change to one account leaves the others alone, and a limit stop is no account change", async () => {
  let now = Date.parse("2026-12-24T19:32:41Z");
  let refused = false;
  const checks: string[] = [];
  const fetcher = (providerId: string) => ({
    providerId,
    displayName: providerId,
    fetchUsage: async (): Promise<ProviderUsage> => {
      checks.push(providerId);
      if (refused) throw new Error("Rate limited by Claude.");
      return {
        providerId,
        displayName: providerId,
        status: "available",
        planLabel: "Max 20x",
        windows: [{ id: "weekly", label: "Weekly", usedPct: 30 }],
      };
    },
  });
  const service = new ProviderUsageService({
    logger: pino({ level: "silent" }),
    now: () => now,
    fetchers: [fetcher("claude"), fetcher("other")],
  });
  const statuses = async () =>
    (await service.listUsage({ forceRefresh: true })).providers.map(({ status }) => status);
  expect(await statuses()).toEqual(["available", "available"]);

  // The provider turned work away on the same account, so its last good reading still stands in.
  refused = true;
  service.recordUsageLimitStop("claude", {
    error: "You've hit your session limit",
    usageLimit: { window: "five_hour", resetsAt: new Date(now + 3_600_000).toISOString() },
  });
  now += 60_000;
  expect(await statuses()).toEqual(["available", "available"]);

  // After a reset, only the account that was reset loses its reading and is asked again.
  checks.length = 0;
  service.invalidate("claude");
  now += 60_000;
  expect(await statuses()).toEqual(["error", "available"]);
  expect(checks).toEqual(["claude"]);
});
