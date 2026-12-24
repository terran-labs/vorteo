import pino from "pino";
import { expect, test } from "vitest";
import type { ProviderUsage } from "../../server/messages.js";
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
  const pending = service.listUsage();
  service.invalidate();
  expect((await service.listUsage()).providers[0]).toEqual(fresh);
  release?.({ ...fresh, status: "unavailable" });
  await pending;
  expect((await service.listUsage()).providers[0]).toEqual(fresh);
  expect(calls).toBe(2);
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
