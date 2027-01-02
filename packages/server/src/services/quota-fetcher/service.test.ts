import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeAccountUsage } from "../../server/agent/account-pool/account-usage.js";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import type { ProviderUsage } from "../../server/messages.js";
import { pickWorkerAccount } from "../../server/agent/account-pool/worker-account.js";
import type { ProviderUsageFetcher } from "./provider.js";
import {
  ANTIGRAVITY_MIN_POLL_INTERVAL_MS,
  AntigravityQuotaProvider,
  createAntigravityUsageCache,
  invalidateAntigravityUsageCache,
} from "./providers/antigravity.js";
import { ClaudeQuotaProvider } from "./providers/claude.js";
import { CodexQuotaProvider } from "./providers/codex.js";
import { CopilotQuotaProvider } from "./providers/copilot.js";
import { CursorQuotaProvider } from "./providers/cursor.js";
import { GrokQuotaProvider } from "./providers/grok.js";
import { KimiQuotaProvider } from "./providers/kimi.js";
import { MiniMaxQuotaProvider } from "./providers/minimax.js";
import { ZaiQuotaProvider } from "./providers/zai.js";
import { isKeptReading } from "./last-good-readings.js";
import { ProviderUsageService } from "./service.js";
import { windowFromUsedPct } from "./usage.js";
import { ProviderUsageHistory } from "./usage-history.js";
import { createProviderUsageFetchers, withProvidersOff } from "./manifest.js";
import { PROVIDER_USAGE_READER_IDS } from "@getpaseo/protocol/provider-manifest";
import { ClaudeLimitObservations } from "../../server/agent/providers/claude/limit-observation.js";

function writeClaudeCredentials(
  dir: string,
  accessToken: string,
  refreshToken = "rt_test",
  subscriptionType = "pro",
  rateLimitTier = "default_1x",
): void {
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken, refreshToken, subscriptionType, rateLimitTier },
    }),
  );
}

function writeCodexAuth(dir: string, accessToken: string, refreshToken = "rt_codex"): void {
  writeFileSync(
    join(dir, "auth.json"),
    JSON.stringify({ tokens: { access_token: accessToken, refresh_token: refreshToken } }),
  );
}

function kimiCredentialPath(dir: string): string {
  return join(dir, "credentials", "kimi-code.json");
}

function writeKimiCredentials(dir: string, accessToken: string, overrides: object = {}): void {
  mkdirSync(join(dir, "credentials"), { recursive: true });
  writeFileSync(
    kimiCredentialPath(dir),
    JSON.stringify({
      access_token: accessToken,
      refresh_token: "rt_kimi",
      // Always an hour ahead: a fixed date made these tests fail once it passed.
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      expires_in: 900,
      scope: "kimi-code",
      token_type: "Bearer",
      ...overrides,
    }),
  );
}

// node:sqlite has no @types/node@20 typings; require it with a narrow local type.
const testRequire = createRequire(import.meta.url);
interface TestSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): void };
  close(): void;
}

// Cursor builds have stored ItemTable values as both TEXT and BLOB. Keys map to the
// real layouts: a plain modern token or the legacy JSON object.
function writeCursorStateDb(homeDir: string, rows: Record<string, string | Uint8Array>): void {
  const dir = join(homeDir, ".config", "Cursor", "User", "globalStorage");
  mkdirSync(dir, { recursive: true });
  const { DatabaseSync } = testRequire("node:sqlite") as {
    DatabaseSync: new (path: string) => TestSqliteDb;
  };
  const db = new DatabaseSync(join(dir, "state.vscdb"));
  db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(rows)) {
    insert.run(key, value);
  }
  db.close();
}

function writeCursorAuthJson(homeDir: string, accessToken: string): void {
  const dir = join(homeDir, ".config", "cursor");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ accessToken }));
}

function writeGrokAuth(home: string, auth: Record<string, unknown>): void {
  mkdirSync(join(home, ".grok"), { recursive: true });
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify(auth));
}

function writeMiniMaxConfig(dir: string, payload: Record<string, unknown>): void {
  mkdirSync(join(dir, ".mmx"), { recursive: true });
  writeFileSync(join(dir, ".mmx", "config.json"), JSON.stringify(payload));
}

function writeMiniMaxCredentials(
  dir: string,
  accessToken: string,
  expiresAt?: string,
  resourceUrl?: string,
): void {
  mkdirSync(join(dir, ".mmx"), { recursive: true });
  const payload: Record<string, unknown> = { access_token: accessToken };
  if (expiresAt !== undefined) payload["expires_at"] = expiresAt;
  if (resourceUrl !== undefined) payload["resource_url"] = resourceUrl;
  writeFileSync(join(dir, ".mmx", "credentials.json"), JSON.stringify(payload));
}

function makeClaudeResponse(
  overrides: Partial<{
    five_hour: { utilization: number | string; resets_at: string };
    seven_day: { utilization: number | string; resets_at: string };
    seven_day_opus: { utilization: number | string; resets_at: string };
  }> = {},
) {
  return {
    five_hour: { utilization: 11, resets_at: "2026-06-01T21:00:00Z" },
    seven_day: { utilization: 1, resets_at: "2026-06-04T00:00:00Z" },
    seven_day_opus: { utilization: 0.5, resets_at: "2026-06-04T00:00:00Z" },
    ...overrides,
  };
}

function makeCodexResponse(overrides: object = {}) {
  return {
    plan_type: "plus",
    email: "user@example.com",
    rate_limit: {
      primary_window: { used_percent: 42, reset_at: 1_748_812_800 },
      secondary_window: { used_percent: 8, reset_at: 1_749_072_000 },
    },
    ...overrides,
  };
}

function mockFetch(handlers: Map<string, () => Response>): typeof fetch {
  return vi.fn(async (url: RequestInfo | URL) => {
    const key = url.toString();
    const handler = handlers.get(key);
    if (!handler) throw new Error(`Unmocked fetch: ${key}`);
    return handler();
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createLogger() {
  const logger = {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger as never;
}

function usageFetcher(usage: ProviderUsage): ProviderUsageFetcher {
  return {
    providerId: usage.providerId,
    displayName: usage.displayName,
    fetchUsage: async () => usage,
  };
}

function findProvider(result: { providers: ProviderUsage[] }, providerId: string): ProviderUsage {
  const provider = result.providers.find((candidate) => candidate.providerId === providerId);
  if (!provider) {
    throw new Error(`Missing provider ${providerId}`);
  }
  return provider;
}

describe("ProviderUsageService", () => {
  it("rebuilds fetchers from current provider configuration on a fresh fetch", async () => {
    let providers = { secondary: { extends: "codex", label: "Secondary" } };
    const createFetchers = vi.fn((current = {}) => {
      const fetchers: ProviderUsageFetcher[] = [];
      for (const [providerId, provider] of Object.entries(current)) {
        fetchers.push(
          usageFetcher({
            providerId,
            displayName: provider.label ?? providerId,
            status: "available",
            planLabel: null,
            windows: [],
          }),
        );
      }
      return fetchers;
    });
    const service = new ProviderUsageService({
      logger: createLogger(),
      getProviderConfigs: () => providers,
      createFetchers,
    });

    const first = await service.listUsage();
    providers = { secondary: { extends: "codex", label: "Renamed" } };
    const second = await service.listUsage({ forceRefresh: true });

    expect(first.providers[0]?.displayName).toBe("Secondary");
    expect(second.providers[0]?.displayName).toBe("Renamed");
    expect(createFetchers).toHaveBeenCalledTimes(2);
  });

  it("returns arbitrary registered providers and windows as normalized usage data", async () => {
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => Date.parse("2026-06-19T00:00:00.000Z"),
      fetchers: [
        usageFetcher({
          providerId: "glm",
          displayName: "GLM coding plan",
          status: "available",
          planLabel: "GLM coding plan",
          windows: [
            {
              id: "biweekly",
              label: "Biweekly",
              usedPct: 23,
              remainingPct: 77,
              resetsAt: "2026-07-03T00:00:00.000Z",
            },
          ],
        }),
      ],
    });

    await expect(service.listUsage()).resolves.toEqual({
      fetchedAt: "2026-06-19T00:00:00.000Z",
      providers: [
        {
          providerId: "glm",
          displayName: "GLM coding plan",
          status: "available",
          fetchedAt: "2026-06-19T00:00:00.000Z",
          planLabel: "GLM coding plan",
          windows: [
            {
              id: "biweekly",
              label: "Biweekly",
              usedPct: 23,
              remainingPct: 77,
              resetsAt: "2026-07-03T00:00:00.000Z",
            },
          ],
        },
      ],
    });
  });

  it("caches usage until forced to refresh", async () => {
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let calls = 0;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      cacheTtlMs: 60_000,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: async () => {
            calls += 1;
            return {
              providerId: "claude",
              displayName: "Claude",
              status: "available",
              planLabel: "Max 20x",
              windows: [{ id: "session", label: "Session", usedPct: calls }],
            };
          },
        },
      ],
    });

    const first = await service.listUsage();
    now += 30_000;
    const cached = await service.listUsage();
    const refreshed = await service.listUsage({ forceRefresh: true });

    expect(calls).toBe(2);
    expect(cached).toBe(first);
    expect(refreshed.providers[0]?.windows[0]?.usedPct).toBe(2);
  });

  // The sign-out registry counts consecutive refused checks, so a cached reading served twice
  // must reach it once, and what it marks must reach every reader.
  it("reports each fetched reading once and hands out the marked reading", async () => {
    const observed: ProviderUsage[][] = [];
    const usage: ProviderUsage = {
      providerId: "claude",
      displayName: "Claude",
      status: "available",
      planLabel: null,
      fetchedAt: "2026-06-19T00:00:00.000Z",
      windows: [],
    };
    const service = new ProviderUsageService({
      logger: createLogger(),
      cacheTtlMs: 60_000,
      fetchers: [usageFetcher(usage)],
      onReadings: (readings) => observed.push([...readings]),
      overlay: (reading) => ({ ...reading, authRecovery: { instructions: "Sign in again." } }),
    });

    await service.listUsage();
    const cached = await service.listUsage();

    expect(observed).toEqual([[usage]]);
    expect(findProvider(cached, "claude").authRecovery).toEqual({
      instructions: "Sign in again.",
    });
  });

  // A read that began on the old sign-in can finish after the account reconnects. Its refusal
  // must not reach the sign-out registry, or it would count against the new sign-in.
  it("does not report or cache a reading invalidated while it was being read", async () => {
    const observed: ProviderUsage[][] = [];
    const answers: Array<(usage: ProviderUsage) => void> = [];
    const usage: ProviderUsage = {
      providerId: "claude",
      displayName: "Claude",
      status: "available",
      planLabel: null,
      fetchedAt: "2026-06-19T00:00:00.000Z",
      windows: [],
    };
    const refused: ProviderUsage = { ...usage, authRecovery: { instructions: "Sign in again." } };
    const service = new ProviderUsageService({
      logger: createLogger(),
      cacheTtlMs: 60_000,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: () => new Promise<ProviderUsage>((resolve) => answers.push(resolve)),
        },
      ],
      onReadings: (readings) => observed.push([...readings]),
    });

    const stale = service.listUsage();
    service.invalidate("claude");
    answers[0]?.(refused);
    await stale;
    expect(observed).toEqual([]);

    const fresh = service.listUsage();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.(usage);
    await fresh;
    expect(observed).toEqual([[usage]]);

    // Nor is it kept as the account's last good reading: a good reading that began on the old
    // sign-in must not stand in for a failed check on the new one.
    const old = service.listUsage({ forceRefresh: true });
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    service.invalidate("claude");
    answers[2]?.({ ...usage, fetchedAt: new Date().toISOString() });
    await old;
    const failed = service.listUsage({ forceRefresh: true });
    await vi.waitFor(() => expect(answers).toHaveLength(4));
    answers[3]?.({ ...usage, status: "error", error: "socket hang up" });
    expect((await failed).providers[0]).toMatchObject({ status: "error" });
  });

  // Usage history is persisted state: it must survive a restart and stay bounded.
  it("records each window's usage over time and keeps it across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-history-"));
    const historyFile = join(dir, "provider-usage-history.json");
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let used = 10;
    const fetchers: ProviderUsageFetcher[] = [
      {
        providerId: "claude",
        displayName: "Claude",
        fetchUsage: async () => ({
          providerId: "claude",
          displayName: "Claude",
          status: "available",
          windows: [{ id: "weekly", label: "Weekly", usedPct: used }],
        }),
      },
    ];
    try {
      const first = new ProviderUsageService({
        logger: createLogger(),
        now: () => now,
        fetchers,
        historyFile,
      });
      await first.listUsage({ forceRefresh: true });
      now += 30_000; // within the same minute: replaces the latest sample
      used = 12;
      await first.listUsage({ forceRefresh: true });
      now += 10 * 60_000;
      used = 20;
      const latest = await first.listUsage({ forceRefresh: true });
      expect(latest.providers[0]?.windows[0]?.history?.map((point) => point.usedPct)).toEqual([
        12, 20,
      ]);
      await first.stopHistorySampling();

      // A Host update starts a worker that is stopped seconds later, before its first reading.
      // It once saved its empty history over the file on the way out.
      const stoppedEarly = new ProviderUsageService({
        logger: createLogger(),
        now: () => now,
        fetchers,
        historyFile,
      });
      await stoppedEarly.stopHistorySampling();

      const restarted = new ProviderUsageService({
        logger: createLogger(),
        now: () => now,
        fetchers,
        historyFile,
      });
      now += 10 * 60_000;
      used = 25;
      const resumed = await restarted.listUsage({ forceRefresh: true });
      expect(resumed.providers[0]?.windows[0]?.history?.map((point) => point.usedPct)).toEqual([
        12, 20, 25,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A client polling every two minutes once slid a single sample forward forever.
  it("keeps adding samples while usage is polled more often than the sample spacing", async () => {
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let used = 10;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      historyFile: null,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: async () => ({
            providerId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [{ id: "weekly", label: "Weekly", usedPct: used }],
          }),
        },
      ],
    });
    let latest = await service.listUsage({ forceRefresh: true });
    for (let step = 1; step <= 6; step += 1) {
      now += 30_000;
      used += 1;
      latest = await service.listUsage({ forceRefresh: true });
    }
    // Three minutes of half-minute polls span four one-minute buckets.
    expect(latest.providers[0]?.windows[0]?.history?.length).toBe(4);
  });

  // An hour-scale chart needs the minutes the week's 96 points thin away.
  it("sends the last three hours at one-minute resolution only when asked", async () => {
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let used = 0;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      historyFile: null,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: async () => ({
            providerId: "claude",
            displayName: "Claude",
            status: "available",
            windows: [{ id: "five_hour", label: "Session", usedPct: used }],
          }),
        },
      ],
    });
    let latest = await service.listUsage({ forceRefresh: true });
    for (let minute = 1; minute <= 200; minute += 1) {
      now += 60_000;
      used = minute / 4;
      latest = await service.listUsage({ forceRefresh: true });
    }
    const listed = latest.providers[0]?.windows[0];
    expect(listed?.history?.length).toBe(96);
    expect(listed?.recentHistory).toBeUndefined();
    const recent = service.withRecentHistory(latest.providers)[0]?.windows[0]?.recentHistory ?? [];
    // Minutes 20 to 200: every stored sample inside three hours, a minute apart.
    expect(recent.length).toBe(181);
    expect(Date.parse(recent[1]!.at) - Date.parse(recent[0]!.at)).toBe(60_000);
    expect(recent[recent.length - 1]?.usedPct).toBe(50);
  });

  // Every client reads one forecast, and older clients read the same run-out from the old fields.
  it("forecasts each window from its recorded use and keeps the older run-out fields in step", async () => {
    const HOUR = 60 * 60_000;
    const opened = Date.parse("2026-06-19T00:00:00.000Z");
    const resetsAt = new Date(opened + 5 * HOUR).toISOString();
    let now = opened + 1.5 * HOUR;
    let used = 20;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      historyFile: null,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          // Between polls the service serves the last reading again, as it does for Antigravity.
          minPollIntervalMs: 5 * 60_000,
          fetchUsage: async () => ({
            providerId: "claude",
            displayName: "Claude",
            status: "available",
            planLabel: null,
            windows: [
              windowFromUsedPct({
                id: "five_hour",
                label: "Session",
                utilizationPct: used,
                resetsAt,
                windowMs: 5 * HOUR,
                now,
              }),
              // Grok and Kimi state no length; the daemon knows a weekly window by its name.
              windowFromUsedPct({
                id: "weekly",
                label: "Weekly",
                utilizationPct: 50,
                resetsAt: new Date(opened + 5 * 24 * HOUR).toISOString(),
                now,
              }),
            ],
          }),
        },
      ],
    });
    // 20% in the first 90 minutes, then 36% in the next 90: the average since opening lasts.
    let latest = await service.listUsage({ forceRefresh: true });
    for (let step = 1; step <= 18; step += 1) {
      now += 5 * 60_000;
      used += 2;
      latest = await service.listUsage({ forceRefresh: true });
    }
    const window = latest.providers[0]!.windows[0]!;
    expect(
      windowFromUsedPct({
        id: "s",
        label: "Session",
        utilizationPct: 56,
        resetsAt,
        windowMs: 5 * HOUR,
        now,
      }).runsOutAt,
    ).toBeUndefined();
    expect(window.lengthMs).toBe(5 * HOUR);
    // The last 75 minutes, a quarter of the window, used 30%: 24% an hour, so the last 44%
    // runs out in 110 minutes, ten minutes before the reset.
    expect(window.forecast?.pctPerHour).toBeCloseTo(24, 6);
    expect(window.forecast?.runsOutAt).toBe(new Date(now + 110 * 60_000).toISOString());
    expect(window.runsOutAt).toBe(window.forecast?.runsOutAt);
    expect(window.shortfallPct).toBe(4);
    // Two days into the week with half used: the average since it opened, until 42 hours are recorded.
    expect(latest.providers[0]!.windows[1]!.forecast?.pctPerHour).toBeCloseTo(50 / 51, 4);

    // A reading served again minutes later still runs out when it did.
    now += 4 * 60_000;
    const reused = (await service.listUsage({ forceRefresh: true })).providers[0]!.windows[0]!;
    expect(reused.usedPct).toBe(56);
    expect(reused.forecast?.runsOutAt).toBe(window.forecast?.runsOutAt);
  });

  // Usage logging is daemon-owned and must never hammer a provider that refuses it.
  it("samples every minute past the cache and backs off a provider that answers 429", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-06-19T00:00:00.000Z"));
      let calls = 0;
      let limited = false;
      const service = new ProviderUsageService({
        logger: createLogger(),
        historyFile: null,
        fetchers: [
          {
            providerId: "codex",
            displayName: "Codex",
            fetchUsage: async () => {
              calls += 1;
              if (limited) throw new Error("Codex usage API returned 429");
              return {
                providerId: "codex",
                displayName: "Codex",
                status: "available",
                windows: [{ id: "weekly", label: "Weekly", usedPct: calls }],
              };
            },
          },
        ],
      });
      service.startHistorySampling();
      // The two-minute cache does not absorb the sampler: each minute is a real reading.
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(calls).toBe(3);
      // A client poll inside the cache window shares the sampler's reading.
      await service.listUsage();
      expect(calls).toBe(3);

      // 429s wait 2, then 4, then 8 minutes before the next attempt.
      limited = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(calls).toBe(5);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(calls).toBe(6);
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(calls).toBe(6);
      // Success clears the back-off, so the next minute samples again.
      limited = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(7);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(8);
      await service.stopHistorySampling();
    } finally {
      vi.useRealTimers();
    }
  });

  it("spreads accounts across their poll interval and waits as long as a refusal asks", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.parse("2026-12-24T00:00:00.000Z");
      vi.setSystemTime(start);
      const minutes: Record<string, number[]> = { first: [], second: [] };
      let refuseFirstUntil: number | undefined;
      const fetcher = (providerId: string) => ({
        providerId,
        displayName: providerId,
        minPollIntervalMs: 3 * 60_000 - 5_000,
        retryAtMs: () => (providerId === "first" ? refuseFirstUntil : undefined),
        fetchUsage: async (): Promise<ProviderUsage> => {
          minutes[providerId]!.push((Date.now() - start) / 60_000);
          if (providerId === "first" && refuseFirstUntil) throw new Error("returned 429");
          return { providerId, displayName: providerId, status: "available", windows: [] };
        },
      });
      const service = new ProviderUsageService({
        logger: createLogger(),
        historyFile: null,
        fetchers: [fetcher("first"), fetcher("second")],
      });
      await service.listUsage();
      service.startHistorySampling();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(minutes).toEqual({ first: [0, 3], second: [0, 4] });

      // A sleeping computer makes both overdue, so both are read on waking, then spread again.
      vi.setSystemTime(start + 20 * 60_000);
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(minutes).toEqual({ first: [0, 3, 21, 24], second: [0, 4, 21, 25] });

      refuseFirstUntil = start + 48 * 60_000;
      await vi.advanceTimersByTimeAsync(21 * 60_000);
      expect(minutes.first).toEqual([0, 3, 21, 24, 27]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(minutes.first).toEqual([0, 3, 21, 24, 27, 48]);
      await service.stopHistorySampling();
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects back-off on automated forceRefresh calls and preserves reused reading timestamps", async () => {
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let calls = 0;
    let rateLimited = false;
    const firstAt = new Date(now).toISOString();
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      fetchers: [
        {
          providerId: "claude-one",
          displayName: "Claude 1",
          fetchUsage: async () => {
            calls += 1;
            if (rateLimited) {
              return {
                providerId: "claude-one",
                displayName: "Claude 1",
                status: "available",
                fetchedAt: firstAt,
                windows: [{ id: "weekly", label: "Weekly", usedPct: 20 }],
                details: [
                  {
                    id: "claude-rate-limited",
                    label: "Updates",
                    value: "Claude is limiting usage checks. Retrying in 5m.",
                  },
                ],
              };
            }
            return {
              providerId: "claude-one",
              displayName: "Claude 1",
              status: "available",
              fetchedAt: new Date(now).toISOString(),
              windows: [{ id: "weekly", label: "Weekly", usedPct: 20 + calls }],
            };
          },
        },
      ],
    });

    const initial = await service.listUsage();
    expect(initial.fetchedAt).toBe(firstAt);
    expect(initial.providers[0]?.fetchedAt).toBe(firstAt);

    // Rate-limited response enters back-off while preserving the earlier reading's timestamp.
    rateLimited = true;
    now += 60_000;
    const limited = await service.listUsage({ forceRefresh: true });
    expect(calls).toBe(2);
    expect(limited.fetchedAt).toBe(firstAt);
    expect(limited.providers[0]?.fetchedAt).toBe(firstAt);

    // Automated forceRefresh calls (without userRefresh) must reuse the reading instead of polling.
    now += 30_000;
    const automated = await service.listUsage({ forceRefresh: true });
    expect(calls).toBe(2);
    expect(automated.fetchedAt).toBe(firstAt);
    expect(automated.providers[0]?.fetchedAt).toBe(firstAt);

    // An explicit userRefresh still bypasses back-off and updates fetchedAt on success.
    rateLimited = false;
    now += 15_000;
    const manual = await service.listUsage({ forceRefresh: true, userRefresh: true });
    const manualAt = new Date(now).toISOString();
    expect(calls).toBe(3);
    expect(manual.fetchedAt).toBe(manualAt);
    expect(manual.providers[0]?.fetchedAt).toBe(manualAt);
  });

  it("shows the last good reading, with its own time, through a failed check and a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-last-good-"));
    const lastGoodFile = join(dir, "provider-usage-last-good.json");
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    const readAt = new Date(now).toISOString();
    let failing = false;
    const start = () =>
      new ProviderUsageService({
        logger: createLogger(),
        now: () => now,
        historyFile: null,
        lastGoodFile,
        fetchers: [
          {
            providerId: "claude-one",
            displayName: "Claude 1",
            fetchUsage: async () => {
              if (failing) throw new Error("socket hang up");
              return {
                providerId: "claude-one",
                displayName: "Claude 1",
                status: "available",
                planLabel: "Max 20x",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 20 }],
              };
            },
          },
        ],
      });
    // Background reads: the owner's own refresh skips the back-off, where a stand-in is reused.
    const read = async (service: ProviderUsageService) =>
      (await service.listUsage({ forceRefresh: true })).providers[0];
    try {
      const first = start();
      expect(await read(first)).toMatchObject({ status: "available", fetchedAt: readAt });
      await first.stopHistorySampling();

      // The check fails: the plan and usage stay, dated when they were read and marked as kept.
      failing = true;
      now += 4 * 60_000;
      const kept = await read(first);
      expect(kept).toMatchObject({ status: "available", planLabel: "Max 20x", fetchedAt: readAt });
      expect(kept && isKeptReading(kept)).toBe(true);

      // After a restart the first check fails too, and the saved reading still stands in.
      now += 10 * 60_000;
      const restarted = start();
      expect(await read(restarted)).toMatchObject({ status: "available", fetchedAt: readAt });

      // Past half an hour it is no evidence of anything, also while the failed check is reused
      // during its back-off: the failure shows.
      now += 16 * 60_000;
      expect(await read(restarted)).toMatchObject({ status: "available", fetchedAt: readAt });
      now += 60_000;
      expect(await read(restarted)).toMatchObject({ status: "error", windows: [] });

      // A usage reset or a new sign-in voids it at once, in the middle of a back-off too: what
      // one sign-in read is never shown for the next.
      failing = false;
      now += 11 * 60_000;
      expect(await read(restarted)).toMatchObject({ status: "available" });
      failing = true;
      now += 3 * 60_000;
      expect((await read(restarted)) && isKeptReading((await read(restarted))!)).toBe(true);
      restarted.invalidate("claude-one");
      expect(await read(restarted)).toMatchObject({ status: "error" });
      // Looking again at the same account keeps its last good reading.
      failing = false;
      now += 11 * 60_000;
      expect(await read(restarted)).toMatchObject({ status: "available" });
      restarted.checkAgain("claude-one");
      failing = true;
      now += 3 * 60_000;
      expect(await read(restarted)).toMatchObject({ status: "available", planLabel: "Max 20x" });
      await restarted.stopHistorySampling();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves cached usage for two minutes by default", async () => {
    let now = Date.parse("2026-06-19T00:00:00.000Z");
    let calls = 0;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: async () => {
            calls += 1;
            return {
              providerId: "claude",
              displayName: "Claude",
              status: "available",
              planLabel: null,
              windows: [],
            };
          },
        },
      ],
    });

    await service.listUsage();
    now += 2 * 60 * 1000 - 1;
    await service.listUsage();
    expect(calls).toBe(1);
    now += 1;
    await service.listUsage();
    expect(calls).toBe(2);
  });

  it("shows a setup-token account's last limit stop through configured accounts", async () => {
    const home = mkdtempSync(join(tmpdir(), "claude-setup-observed-"));
    mkdirSync(join(home, ".vorteo-auth"));
    try {
      const claudeLimitObservations = new ClaudeLimitObservations({
        now: () => Date.parse("2026-11-02T18:00:00.000Z"),
      });
      claudeLimitObservations.record("claude-two", {
        error: "You've hit your session limit · resets 1pm (America/Los_Angeles)",
      });
      const service = new ProviderUsageService({
        logger: createLogger(),
        claudeLimitObservations,
        getProviderConfigs: () => ({
          antigravity: { enabled: false },
          claude: { enabled: false },
          codex: { enabled: false },
          "claude-two": {
            extends: "claude",
            label: "Claude 2",
            env: { CLAUDE_CONFIG_DIR: home },
          },
        }),
      });
      const usage = (await service.listUsage()).providers.find(
        (entry) => entry.providerId === "claude-two",
      );
      expect(usage).toMatchObject({
        status: "available",
        windows: [
          {
            id: "five_hour",
            label: "Session",
            remainingPct: 0,
            resetsAt: "2026-11-02T21:00:00.000Z",
          },
        ],
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent cache misses", async () => {
    let calls = 0;
    let resolveUsage: ((usage: ProviderUsage) => void) | null = null;
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => Date.parse("2026-06-19T00:00:00.000Z"),
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: () => {
            calls += 1;
            return new Promise<ProviderUsage>((resolve) => {
              resolveUsage = resolve;
            });
          },
        },
      ],
    });

    const first = service.listUsage();
    const second = service.listUsage();

    expect(calls).toBe(1);
    resolveUsage?.({
      providerId: "claude",
      displayName: "Claude",
      status: "available",
      planLabel: "Max 20x",
      windows: [{ id: "session", label: "Session", usedPct: 12 }],
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(secondResult);
    expect(calls).toBe(1);
  });

  it("isolates one provider error without dropping other providers", async () => {
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => Date.parse("2026-06-19T00:00:00.000Z"),
      fetchers: [
        {
          providerId: "claude",
          displayName: "Claude",
          fetchUsage: async () => {
            throw new Error("Claude auth expired");
          },
        },
        usageFetcher({
          providerId: "codex",
          displayName: "Codex",
          status: "available",
          planLabel: "Pro 20x",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 29 }],
        }),
      ],
    });

    await expect(service.listUsage()).resolves.toEqual({
      fetchedAt: "2026-06-19T00:00:00.000Z",
      providers: [
        {
          providerId: "claude",
          displayName: "Claude",
          status: "error",
          planLabel: null,
          windows: [],
          balances: [],
          details: [],
          error: "Claude auth expired",
        },
        {
          providerId: "codex",
          displayName: "Codex",
          status: "available",
          fetchedAt: "2026-06-19T00:00:00.000Z",
          planLabel: "Pro 20x",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 29 }],
        },
      ],
    });
  });
});

describe("configured Codex usage fetchers", () => {
  let primaryHome: string;
  let secondaryHome: string;

  beforeEach(() => {
    primaryHome = mkdtempSync(join(tmpdir(), "paseo-primary-codex-"));
    secondaryHome = mkdtempSync(join(tmpdir(), "paseo-secondary-codex-"));
    writeCodexAuth(primaryHome, "primary-token");
    writeCodexAuth(secondaryHome, "secondary-token");
  });

  afterEach(() => {
    rmSync(primaryHome, { recursive: true, force: true });
    rmSync(secondaryHome, { recursive: true, force: true });
  });

  it("keeps configured accounts isolated by provider id, label, and Codex home", async () => {
    const fetchApi = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      return jsonResponse(
        makeCodexResponse({
          rate_limit: {
            primary_window: {
              used_percent: authorization === "Bearer primary-token" ? 10 : 70,
              reset_at: 1_748_812_800,
            },
          },
        }),
      );
    }) as unknown as typeof fetch;
    const fetchers = createProviderUsageFetchers({
      logger: createLogger(),
      fetch: fetchApi,
      providers: {
        codex: { label: "Primary", env: { CODEX_HOME: primaryHome } },
        secondary: {
          extends: "codex",
          label: "Secondary",
          env: { CODEX_HOME: secondaryHome },
        },
      },
    }).filter((fetcher) => fetcher.providerId === "codex" || fetcher.providerId === "secondary");

    const usage = await Promise.all(fetchers.map((fetcher) => fetcher.fetchUsage()));

    expect(usage).toEqual([
      expect.objectContaining({
        providerId: "codex",
        displayName: "Primary",
        windows: [expect.objectContaining({ remainingPct: 90 })],
      }),
      expect.objectContaining({
        providerId: "secondary",
        displayName: "Secondary",
        windows: [expect.objectContaining({ remainingPct: 30 })],
      }),
    ]);
  });

  it("does not fall back when a custom account has no configured home", async () => {
    const previousCodexHome = process.env["CODEX_HOME"];
    process.env["CODEX_HOME"] = primaryHome;
    const fetchApi = vi.fn() as unknown as typeof fetch;
    try {
      const fetcher = createProviderUsageFetchers({
        logger: createLogger(),
        fetch: fetchApi,
        providers: { secondary: { extends: "codex", label: "Secondary" } },
      }).find((candidate) => candidate.providerId === "secondary");

      await expect(fetcher?.fetchUsage()).resolves.toEqual(
        expect.objectContaining({ providerId: "secondary", status: "unavailable" }),
      );
      expect(fetchApi).not.toHaveBeenCalled();
    } finally {
      if (previousCodexHome === undefined) delete process.env["CODEX_HOME"];
      else process.env["CODEX_HOME"] = previousCodexHome;
    }
  });

  it("never creates a usage reader for a provider switched off", () => {
    // A usage reader reads its account in the background every minute, so "off" must mean none.
    const fetchers = createProviderUsageFetchers({
      logger: createLogger(),
      providers: Object.fromEntries(
        PROVIDER_USAGE_READER_IDS.map((providerId) => [providerId, { enabled: false }]),
      ),
    });
    expect(fetchers.map((fetcher) => fetcher.providerId)).toEqual([]);
  });

  it("stops showing a provider's cached reading once it is switched off", async () => {
    let providers: Record<string, { enabled?: boolean }> = { codex: {} };
    const service = new ProviderUsageService({
      logger: createLogger(),
      getProviderConfigs: () => providers,
      createFetchers: (configs) =>
        configs?.codex?.enabled === false
          ? []
          : [
              usageFetcher({
                providerId: "codex",
                displayName: "Codex",
                status: "available",
                planLabel: null,
                windows: [],
              }),
            ],
    });
    expect((await service.listUsage()).providers.map((usage) => usage.providerId)).toEqual([
      "codex",
    ]);
    providers = { codex: { enabled: false } };
    expect(service.peekCachedUsage()).toBeNull();
    expect((await service.listUsage()).providers).toEqual([]);
  });

  it("drops a reading that finishes after its provider was switched off", async () => {
    let providers: Record<string, { enabled?: boolean }> = { codex: {} };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const reading: ProviderUsage = {
      providerId: "codex",
      displayName: "Codex",
      status: "available",
      planLabel: null,
      windows: [],
    };
    const service = new ProviderUsageService({
      logger: createLogger(),
      getProviderConfigs: () => providers,
      createFetchers: () => [
        {
          providerId: "codex",
          displayName: "Codex",
          fetchUsage: async () => (await held, reading),
        },
      ],
    });
    const pending = service.listUsage({ forceRefresh: true });
    providers = { codex: { enabled: false } };
    release();
    expect((await pending).providers).toEqual([]);
    expect(service.peekCachedUsage()?.providers ?? []).toEqual([]);
  });

  it("never creates a reader for a found sign-in that is out of use", () => {
    // Base Claude has no saved choice and is not signed in; Codex is ready.
    const fetchers = createProviderUsageFetchers({
      logger: createLogger(),
      providers: withProvidersOff({ codex: {} }, ["claude"]),
    });
    expect(fetchers.map((fetcher) => fetcher.providerId)).toContain("codex");
    expect(fetchers.map((fetcher) => fetcher.providerId)).not.toContain("claude");
  });

  it("does not return a provider switched off while usage history loads", async () => {
    let providers: Record<string, { enabled?: boolean }> = { codex: {} };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const history = new (class extends ProviderUsageHistory {
      override load() {
        return gate.then(() => super.load());
      }
    })({ file: null, logger: createLogger() });
    let read = false;
    const service = new ProviderUsageService({
      logger: createLogger(),
      history,
      getProviderConfigs: () => providers,
      createFetchers: () => [
        {
          providerId: "codex",
          displayName: "Codex",
          fetchUsage: async () => {
            read = true;
            return {
              providerId: "codex",
              displayName: "Codex",
              status: "available",
              planLabel: null,
              windows: [],
            };
          },
        },
      ],
    });
    const pending = service.listUsage({ forceRefresh: true });
    await vi.waitFor(() => expect(read).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    providers = { codex: { enabled: false } };
    release();
    expect((await pending).providers).toEqual([]);
    expect(service.peekCachedUsage()?.providers ?? []).toEqual([]);
  });

  it("survives a provider switched off and on again while an overlapping read reuses its reading", async () => {
    let providers: Record<string, { enabled?: boolean }> = {};
    let hold = false;
    let release: (() => void) | undefined;
    const reading = (providerId: string): ProviderUsage => ({
      providerId,
      displayName: providerId,
      status: "available",
      planLabel: null,
      windows: [],
    });
    const service = new ProviderUsageService({
      logger: createLogger(),
      getProviderConfigs: () => providers,
      createFetchers: () => [
        // Reused within its minimum interval, as the Antigravity reader is.
        {
          providerId: "slow-poll",
          displayName: "Slow poll",
          minPollIntervalMs: 3_600_000,
          fetchUsage: async () => reading("slow-poll"),
        },
        {
          providerId: "other",
          displayName: "Other",
          fetchUsage: async () => {
            if (hold) await new Promise<void>((resolve) => (release = resolve));
            return reading("other");
          },
        },
      ],
    });
    await service.listUsage({ forceRefresh: true });
    hold = true;
    const overlapping = service.listUsage({ forceRefresh: true });
    await vi.waitFor(() => expect(release).toBeDefined());
    providers = { "slow-poll": { enabled: false } };
    service.peekCachedUsage();
    providers = {};
    service.peekCachedUsage();
    release!();
    // The reading reused across the off and on is gone; the read neither fails nor shows it.
    expect((await overlapping).providers.map((usage) => usage.providerId)).toEqual(["other"]);
  });

  it("reads a provider afresh when it is switched back on after a read finished while it was off", async () => {
    let providers: Record<string, { enabled?: boolean }> = { codex: {} };
    let reads = 0;
    let release: (() => void) | undefined;
    const service = new ProviderUsageService({
      logger: createLogger(),
      getProviderConfigs: () => providers,
      createFetchers: (configs) =>
        configs?.codex?.enabled === false
          ? []
          : [
              {
                providerId: "codex",
                displayName: "Codex",
                fetchUsage: async () => {
                  reads += 1;
                  if (reads === 1) await new Promise<void>((resolve) => (release = resolve));
                  return {
                    providerId: "codex",
                    displayName: "Codex",
                    status: "available",
                    planLabel: null,
                    windows: [],
                  };
                },
              },
            ],
    });
    const pending = service.listUsage({ forceRefresh: true });
    await vi.waitFor(() => expect(release).toBeDefined());
    providers = { codex: { enabled: false } };
    release!();
    expect((await pending).providers).toEqual([]);
    // Switched back on before any other read: the next ordinary read fetches it.
    providers = { codex: {} };
    expect((await service.listUsage()).providers.map((usage) => usage.providerId)).toEqual([
      "codex",
    ]);
    expect(reads).toBe(2);
  });

  it("omits disabled configured accounts", () => {
    const fetchers = createProviderUsageFetchers({
      logger: createLogger(),
      providers: {
        secondary: {
          extends: "codex",
          label: "Secondary",
          env: { CODEX_HOME: secondaryHome },
          enabled: false,
        },
      },
    });

    expect(fetchers.some((fetcher) => fetcher.providerId === "secondary")).toBe(false);
  });
});

describe("real provider usage fetchers", () => {
  let claudeHome: string;
  let codexHome: string;
  let homeDir: string;
  let fetchApi: typeof fetch;
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "usage-test-claude-"));
    codexHome = mkdtempSync(join(tmpdir(), "usage-test-codex-"));
    homeDir = mkdtempSync(join(tmpdir(), "usage-test-home-"));
    fetchApi = mockFetch(new Map());
    originalEnv = { ...process.env };
    process.env["HOME"] = homeDir;

    for (const key of [
      "APPDATA",
      "COPILOT_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_PAT",
      "CURSOR_ACCESS_TOKEN",
      "CURSOR_TOKEN",
      "ZAI_API_KEY",
      "GLM_API_KEY",
      "GROK_API_KEY",
      "GROK_TOKEN",
      "KIMI_TOKEN",
      "KIMI_API_KEY",
      "KIMI_CODE_HOME",
      "CODEX_HOME",
      "MINIMAX_API_KEY",
      "MINIMAX_BASE_URL",
    ]) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    for (const key in originalEnv) {
      process.env[key] = originalEnv[key];
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
  });

  function service(
    options: {
      platform?: typeof process.platform;
      keychain?: () => Promise<unknown | null>;
      kimiHomeDir?: string;
      cursorHomeDir?: string;
      miniMaxConfigPath?: string;
      miniMaxCredentialsPath?: string;
    } = {},
  ) {
    const logger = createLogger();
    const fetchThroughTestDouble = ((url: RequestInfo | URL, init?: RequestInit) =>
      fetchApi(url, init)) as typeof fetch;
    return new ProviderUsageService({
      logger,
      now: () => Date.parse("2026-06-19T00:00:00.000Z"),
      fetchers: [
        new ClaudeQuotaProvider({
          logger,
          claudeHome,
          claudeKeychainReader: options.keychain ?? (async () => null),
          platform: options.platform,
          fetch: fetchThroughTestDouble,
        }),
        new CodexQuotaProvider({ logger, codexHome, fetch: fetchThroughTestDouble }),
        new CopilotQuotaProvider({ logger, fetch: fetchThroughTestDouble }),
        new CursorQuotaProvider({
          logger,
          fetch: fetchThroughTestDouble,
          homeDir: options.cursorHomeDir,
        }),
        new ZaiQuotaProvider({ logger, fetch: fetchThroughTestDouble }),
        new GrokQuotaProvider({
          logger,
          fetch: fetchThroughTestDouble,
          // Match Kimi: inject temp HOME so nested auth-file tests work on Windows
          // (os.homedir() uses USERPROFILE there and ignores process.env.HOME).
          homeDir,
        }),
        new KimiQuotaProvider({
          logger,
          fetch: fetchThroughTestDouble,
          // Never leave this undefined: the provider would fall back to os.homedir() and
          // read — and now write — the developer's real Kimi credentials.
          homeDir: options.kimiHomeDir ?? homeDir,
        }),
        new MiniMaxQuotaProvider({
          logger,
          fetch: fetchThroughTestDouble,
          configPath: options.miniMaxConfigPath ?? join(homeDir, ".mmx", "config.json"),
          credentialsPath:
            options.miniMaxCredentialsPath ?? join(homeDir, ".mmx", "credentials.json"),
        }),
      ],
      cacheTtlMs: 0,
    });
  }

  it("fetches Claude usage, coerces API numbers, and attaches HTTP timeout signals", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
          () =>
            jsonResponse(
              makeClaudeResponse({
                five_hour: { utilization: "11", resets_at: "2026-06-01T21:00:00Z" },
              }),
            ),
        ],
      ]),
    );

    const result = await service().listUsage();
    const claude = findProvider(result, "claude");

    expect(claude).toMatchObject({
      status: "available",
      planLabel: "Pro 1x",
      windows: expect.arrayContaining([
        expect.objectContaining({ id: "five_hour", usedPct: 11 }),
        expect.objectContaining({ id: "weekly", usedPct: 1 }),
        expect.objectContaining({ id: "weekly_model_opus", usedPct: 0.5 }),
      ]),
    });
    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("accepts a null Claude resets_at when a window has no scheduled reset", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
          () =>
            jsonResponse({
              five_hour: { utilization: 0, resets_at: null },
              seven_day: { utilization: 1, resets_at: "2026-06-04T00:00:00Z" },
            }),
        ],
      ]),
    );

    const result = await service().listUsage();
    const claude = findProvider(result, "claude");

    expect(claude).toMatchObject({
      status: "available",
      windows: expect.arrayContaining([
        expect.objectContaining({ id: "five_hour", usedPct: 0, resetsAt: null }),
        expect.objectContaining({ id: "weekly", usedPct: 1 }),
      ]),
    });
  });

  it("returns unavailable Claude usage when credentials are missing", async () => {
    fetchApi = vi.fn() as never;

    const result = await service().listUsage();
    const claude = findProvider(result, "claude");

    expect(claude.status).toBe("unavailable");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("returns unavailable on 401 without refreshing or rewriting credentials", async () => {
    writeClaudeCredentials(claudeHome, "at_expired", "rt_valid");
    const credPath = join(claudeHome, ".credentials.json");
    const before = readFileSync(credPath, "utf8");
    let usageCalls = 0;
    fetchApi = vi.fn(async (url: RequestInfo | URL) => {
      const endpoint = url.toString();
      if (endpoint === "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1") {
        usageCalls += 1;
        return new Response(null, { status: 401 });
      }
      // The read-only fetcher must never hit the OAuth token endpoint.
      throw new Error(`Unmocked: ${endpoint}`);
    }) as never;

    const result = await service().listUsage();

    expect(findProvider(result, "claude").status).toBe("unavailable");
    expect(usageCalls).toBe(1);
    // The credentials file must be left untouched for the Claude CLI to own.
    expect(readFileSync(credPath, "utf8")).toBe(before);
  });

  it("does not refresh Claude tokens read from the macOS Keychain", async () => {
    const usageFetch = vi.fn(async () => new Response(null, { status: 401 }));
    fetchApi = usageFetch as never;

    const result = await service({
      platform: "darwin",
      keychain: async () => ({
        claudeAiOauth: {
          accessToken: "at_expired",
          refreshToken: "rt_valid",
        },
      }),
    }).listUsage();

    expect(findProvider(result, "claude").status).toBe("unavailable");
    expect(usageFetch).toHaveBeenCalledTimes(1);
    expect(usageFetch).toHaveBeenCalledWith(
      "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer at_expired" }),
      }),
    );
  });

  it("fetches Codex windows and coerces string credit balances", async () => {
    writeCodexAuth(codexHome, "at_codex_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://chatgpt.com/backend-api/wham/usage",
          () =>
            jsonResponse(
              makeCodexResponse({
                code_review_rate_limit: null,
                credits: { balance: "0" },
              }),
            ),
        ],
      ]),
    );

    const result = await service().listUsage();
    const codex = findProvider(result, "codex");

    expect(codex).toMatchObject({
      status: "available",
      planLabel: "plus",
      windows: expect.arrayContaining([
        expect.objectContaining({ id: "session", usedPct: 42 }),
        expect.objectContaining({ id: "weekly", usedPct: 8 }),
      ]),
      balances: [expect.objectContaining({ id: "credits", remaining: 0 })],
    });
  });

  it("treats a Codex HTML usage response as auth failure", async () => {
    writeCodexAuth(codexHome, "at_codex_stale");
    fetchApi = mockFetch(
      new Map([
        [
          "https://chatgpt.com/backend-api/wham/usage",
          () => new Response("<html>Login</html>", { status: 200 }),
        ],
      ]),
    );

    const result = await service().listUsage();

    expect(findProvider(result, "codex").status).toBe("unavailable");
  });

  it("returns unavailable on 401 without refreshing or rewriting auth.json", async () => {
    // Regression: the fetcher used to refresh the token and rewrite auth.json
    // through a schema that dropped id_token (and OPENAI_API_KEY/last_refresh),
    // leaving the file unparseable by the Codex CLI and forcing a re-login.
    const authPath = join(codexHome, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        OPENAI_API_KEY: null,
        tokens: {
          id_token: "id_codex",
          access_token: "at_codex_stale",
          refresh_token: "rt_codex_valid",
          account_id: "acct_codex",
        },
        last_refresh: "2026-07-04T20:35:00Z",
      }),
    );
    const before = readFileSync(authPath, "utf8");
    let usageCalls = 0;
    fetchApi = vi.fn(async (url: RequestInfo | URL) => {
      const endpoint = url.toString();
      if (endpoint === "https://chatgpt.com/backend-api/wham/usage") {
        usageCalls += 1;
        return new Response(null, { status: 401 });
      }
      // The read-only fetcher must never hit the OAuth token endpoint.
      throw new Error(`Unmocked: ${endpoint}`);
    }) as never;

    const result = await service().listUsage();

    expect(findProvider(result, "codex").status).toBe("unavailable");
    expect(usageCalls).toBe(1);
    // The auth file must be left byte-for-byte untouched for the Codex CLI to own.
    expect(readFileSync(authPath, "utf8")).toBe(before);
  });

  it("fetches Copilot usage from COPILOT_TOKEN", async () => {
    process.env["COPILOT_TOKEN"] = "copilot_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.github.com/copilot_internal/user",
          () =>
            jsonResponse({
              copilot_plan: "business",
              quota_reset_date: "2026-07-01T00:00:00Z",
            }),
        ],
      ]),
    );

    const copilot = findProvider(await service().listUsage(), "copilot");

    expect(copilot).toMatchObject({
      status: "available",
      planLabel: "business",
      details: [{ id: "reset", label: "Quota reset", value: "2026-07-01T00:00:00Z" }],
    });
  });

  it("fetches Cursor usage and normalizes malformed billing dates to null", async () => {
    process.env["CURSOR_ACCESS_TOKEN"] = "cursor_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          () =>
            jsonResponse({
              planUsage: {
                totalSpend: "1500",
                includedSpend: "1000",
                bonusSpend: "500",
                remaining: "2500",
                limit: "4000",
              },
              billingCycleStart: "2026-01-14T12:42:14.000Z",
              billingCycleEnd: "not-a-date",
            }),
        ],
      ]),
    );

    const cursor = findProvider(await service().listUsage(), "cursor");

    expect(cursor).toMatchObject({
      status: "available",
      balances: [
        expect.objectContaining({
          id: "plan_usage",
          used: 15,
          remaining: 25,
          limit: 40,
          resetsAt: null,
        }),
      ],
    });
  });

  it("reads the Cursor token from the modern cursorAuth/accessToken key in state.vscdb", async () => {
    writeCursorStateDb(homeDir, { "cursorAuth/accessToken": "cursor_state_jwt" });
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        planUsage: {
          totalSpend: "1500",
          includedSpend: "1000",
          bonusSpend: "500",
          remaining: "2500",
          limit: "4000",
        },
        billingCycleStart: "2026-01-14T12:42:14.000Z",
        billingCycleEnd: "2026-02-14T12:42:14.000Z",
      });
    }) as unknown as typeof fetch;

    const cursor = findProvider(await service({ cursorHomeDir: homeDir }).listUsage(), "cursor");

    expect(authorization).toBe("Bearer cursor_state_jwt");
    expect(cursor).toMatchObject({
      status: "available",
      balances: [expect.objectContaining({ id: "plan_usage", used: 15, remaining: 25, limit: 40 })],
    });
  });

  it("falls back to the legacy cursorAuthStatus JSON blob when the modern key is absent", async () => {
    writeCursorStateDb(homeDir, {
      cursorAuthStatus: Buffer.from(JSON.stringify({ accessToken: "cursor_legacy_jwt" }), "utf8"),
    });
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        planUsage: { totalSpend: "0", remaining: "100", limit: "100" },
        billingCycleStart: null,
        billingCycleEnd: null,
      });
    }) as unknown as typeof fetch;

    const cursor = findProvider(await service({ cursorHomeDir: homeDir }).listUsage(), "cursor");

    expect(authorization).toBe("Bearer cursor_legacy_jwt");
    expect(cursor.status).toBe("available");
  });

  it("reads the Cursor token from cursor-agent ~/.config/cursor/auth.json when desktop state is absent", async () => {
    writeCursorAuthJson(homeDir, "cursor_cli_jwt");
    let authorization: string | null = null;
    fetchApi = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        planUsage: {
          totalSpend: "1500",
          includedSpend: "1000",
          bonusSpend: "500",
          remaining: "2500",
          limit: "4000",
        },
        billingCycleStart: "2026-01-14T12:42:14.000Z",
        billingCycleEnd: "2026-02-14T12:42:14.000Z",
      });
    }) as unknown as typeof fetch;

    const cursor = findProvider(await service({ cursorHomeDir: homeDir }).listUsage(), "cursor");

    expect(authorization).toBe("Bearer cursor_cli_jwt");
    expect(cursor).toMatchObject({
      status: "available",
      balances: [expect.objectContaining({ id: "plan_usage", used: 15, remaining: 25, limit: 40 })],
    });
  });

  it("prefers the desktop state.vscdb token over cursor-agent auth.json", async () => {
    writeCursorStateDb(homeDir, { "cursorAuth/accessToken": "cursor_desktop_jwt" });
    writeCursorAuthJson(homeDir, "cursor_cli_jwt");
    let authorization: string | null = null;
    fetchApi = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        planUsage: { totalSpend: "0", remaining: "100", limit: "100" },
        billingCycleStart: null,
        billingCycleEnd: null,
      });
    }) as unknown as typeof fetch;

    const cursor = findProvider(await service({ cursorHomeDir: homeDir }).listUsage(), "cursor");

    expect(authorization).toBe("Bearer cursor_desktop_jwt");
    expect(cursor.status).toBe("available");
  });

  it("logs a debug diagnostic and stays unavailable when state.vscdb is unreadable", async () => {
    const dir = join(homeDir, ".config", "Cursor", "User", "globalStorage");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.vscdb"), "not a sqlite database");
    const logger = createLogger();
    const provider = new CursorQuotaProvider({
      logger,
      fetch: (() => {
        throw new Error("usage API should not be called without a token");
      }) as unknown as typeof fetch,
      homeDir,
    });

    const usage = await provider.fetchUsage();

    expect(usage.status).toBe("unavailable");
    expect((logger as unknown as { debug: ReturnType<typeof vi.fn> }).debug).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining("state.vscdb") }),
      expect.stringContaining("Failed to read Cursor token"),
    );
  });

  it("fetches Z.ai usage from ZAI_API_KEY", async () => {
    process.env["ZAI_API_KEY"] = "zai_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.z.ai/api/biz/subscription/list",
          () =>
            jsonResponse({
              data: [
                {
                  productName: "GLM Coding Max",
                  status: "VALID",
                  purchaseTime: "2026-01-12 16:55:13",
                  valid: "2026-02-12 16:55:13-2026-03-12 16:55:13",
                },
              ],
            }),
        ],
      ]),
    );

    const zai = findProvider(await service().listUsage(), "zai");

    expect(zai).toMatchObject({
      status: "available",
      planLabel: "GLM Coding Max",
      details: expect.arrayContaining([{ id: "status", label: "Status", value: "VALID" }]),
    });
  });

  it("fetches Grok usage and preserves zero values", async () => {
    process.env["GROK_API_KEY"] = "grok_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
          () =>
            jsonResponse({
              config: { monthlyLimit: { val: 0 }, used: { val: 0 } },
            }),
        ],
      ]),
    );

    const grok = findProvider(await service().listUsage(), "grok");

    expect(grok).toMatchObject({
      status: "available",
      balances: [
        expect.objectContaining({
          id: "monthly_credits",
          used: 0,
          remaining: 0,
          limit: 0,
        }),
      ],
    });
  });

  it("fetches Grok usage from live billing shape (config.used.val)", async () => {
    process.env["GROK_API_KEY"] = "grok_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
          () =>
            jsonResponse({
              config: {
                monthlyLimit: { val: 150000 },
                used: { val: 37886 },
                billingPeriodStart: "2026-07-01T00:00:00+00:00",
                billingPeriodEnd: "2026-08-01T00:00:00+00:00",
              },
            }),
        ],
      ]),
    );

    const grok = findProvider(await service().listUsage(), "grok");

    expect(grok).toMatchObject({
      status: "available",
      balances: [
        expect.objectContaining({
          id: "monthly_credits",
          used: 37886,
          remaining: 112114,
          limit: 150000,
          unit: "credits",
        }),
      ],
    });
  });

  it("fetches Grok usage with nested ~/.grok/auth.json key token", async () => {
    writeGrokAuth(homeDir, {
      "https://auth.x.ai::test-user-id": {
        key: "nested_jwt_token",
        refresh_token: "rt_nested",
        expires_at: "2026-08-01T00:00:00Z",
        user_id: "test-user-id",
        email: "user@example.com",
      },
    });

    let authorization: string | null = null;
    fetchApi = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        config: {
          monthlyLimit: { val: 100 },
          used: { val: 25 },
        },
      });
    }) as typeof fetch;

    const grok = findProvider(await service().listUsage(), "grok");

    expect(authorization).toBe("Bearer nested_jwt_token");
    expect(grok).toMatchObject({
      status: "available",
      balances: [
        expect.objectContaining({
          id: "monthly_credits",
          used: 25,
          remaining: 75,
          limit: 100,
        }),
      ],
    });
  });

  it("still accepts legacy Grok usage.creditUsage when config.used is absent", async () => {
    process.env["GROK_API_KEY"] = "grok_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
          () =>
            jsonResponse({
              config: { monthlyLimit: { val: 50 } },
              usage: { creditUsage: 10 },
            }),
        ],
      ]),
    );

    const grok = findProvider(await service().listUsage(), "grok");

    expect(grok).toMatchObject({
      status: "available",
      balances: [
        expect.objectContaining({
          id: "monthly_credits",
          used: 10,
          remaining: 40,
          limit: 50,
        }),
      ],
    });
  });

  it("fetches Grok unified-billing usage as a weekly window", async () => {
    process.env["GROK_API_KEY"] = "grok_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
          () =>
            jsonResponse({
              config: {
                currentPeriod: {
                  type: "USAGE_PERIOD_TYPE_WEEKLY",
                  start: "2026-08-24T09:41:40.001370+00:00",
                  end: "2026-08-31T09:41:40.001370+00:00",
                },
                creditUsagePercent: 76.0,
                isUnifiedBillingUser: true,
                billingPeriodStart: "2026-08-24T09:41:40.001370+00:00",
                billingPeriodEnd: "2026-08-31T09:41:40.001370+00:00",
              },
            }),
        ],
      ]),
    );

    const grok = findProvider(await service().listUsage(), "grok");

    expect(grok).toMatchObject({
      status: "available",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          usedPct: 76,
          remainingPct: 24,
          resetsAt: "2026-08-31T09:41:40.001370+00:00",
          tone: "warning",
        },
      ],
      balances: [],
    });
  });

  it("fetches Kimi usage from KIMI_TOKEN", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.kimi.com/coding/v1/usages",
          () =>
            jsonResponse({
              usage: {
                limit: "100",
                remaining: "74",
                resetTime: "2026-02-11T17:32:50Z",
              },
            }),
        ],
      ]),
    );

    const kimi = findProvider(await service().listUsage(), "kimi");

    expect(kimi).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "coding_usage",
          usedPct: 26,
          remainingPct: 74,
          resetsAt: "2026-02-11T17:32:50Z",
        }),
      ],
    });
  });

  it("fetches Kimi usage from the CLI credential home", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_cli_token");
    let requestedUrl: string | null = null;
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = url.toString();
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        usage: {
          limit: "200",
          remaining: "150",
          resetTime: "2026-06-23T05:12:17Z",
        },
      });
    }) as unknown as typeof fetch;

    const kimi = findProvider(await service({ kimiHomeDir: homeDir }).listUsage(), "kimi");

    expect(requestedUrl).toBe("https://api.kimi.com/coding/v1/usages");
    expect(authorization).toBe("Bearer kimi_cli_token");
    expect(kimi).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "coding_usage",
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2026-06-23T05:12:17Z",
        }),
      ],
    });
  });

  it("reads Kimi credentials whose optional fields are null", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_cli_token", {
      expires_at: null,
      expires_in: null,
      scope: null,
      token_type: null,
    });
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.kimi.com/coding/v1/usages",
          () => jsonResponse({ usage: { limit: "100", remaining: "60" } }),
        ],
      ]),
    );

    const kimi = findProvider(await service({ kimiHomeDir: homeDir }).listUsage(), "kimi");

    expect(kimi.status).toBe("available");
  });

  it("returns unavailable on 401 without refreshing or rewriting the credential file", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "at_kimi_expired");
    const credPath = kimiCredentialPath(join(homeDir, ".kimi-code"));
    const before = readFileSync(credPath, "utf8");
    let usageCalls = 0;
    fetchApi = vi.fn(async (url: RequestInfo | URL) => {
      const endpoint = url.toString();
      if (endpoint === "https://api.kimi.com/coding/v1/usages") {
        usageCalls += 1;
        return new Response(null, { status: 401 });
      }
      // The read-only fetcher must never hit the OAuth token endpoint.
      throw new Error(`Unmocked: ${endpoint}`);
    }) as never;

    const result = await service({ kimiHomeDir: homeDir }).listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageCalls).toBe(1);
    // The credentials file must be left untouched for the Kimi CLI to own.
    expect(readFileSync(credPath, "utf8")).toBe(before);
  });

  it("does not refresh Kimi tokens read from the environment", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const usageFetch = vi.fn(async () => new Response(null, { status: 401 }));
    fetchApi = usageFetch as never;

    const result = await service().listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageFetch).toHaveBeenCalledTimes(1);
  });

  it("does not refresh Kimi tokens on a 403", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "at_kimi_forbidden");
    const usageFetch = vi.fn(async () => new Response(null, { status: 403 }));
    fetchApi = usageFetch as never;

    const result = await service({ kimiHomeDir: homeDir }).listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageFetch).toHaveBeenCalledTimes(1);
  });

  it("fetches MiniMax usage from MINIMAX_API_KEY against the global endpoint", async () => {
    process.env["MINIMAX_API_KEY"] = "minimax_test_token";
    let requestedUrl: string | null = null;
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = url.toString();
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        model_remains: [
          {
            model_name: "MiniMax-M2.7",
            end_time: Date.parse("2026-06-19T05:00:00.000Z"),
            weekly_end_time: Date.parse("2026-06-26T00:00:00.000Z"),
            current_interval_total_count: 1000,
            current_interval_usage_count: 250,
            current_interval_remaining_percent: 75,
            current_weekly_total_count: 5000,
            current_weekly_usage_count: 1200,
            current_weekly_remaining_percent: 76,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const miniMax = findProvider(await service().listUsage(), "minimax");

    expect(requestedUrl).toBe("https://api.minimax.io/v1/token_plan/remains");
    expect(authorization).toBe("Bearer minimax_test_token");
    expect(miniMax).toMatchObject({
      status: "available",
      windows: expect.arrayContaining([
        expect.objectContaining({
          id: "interval_MiniMax-M2.7",
          label: "MiniMax-M2.7 · Interval",
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2026-06-19T05:00:00.000Z",
        }),
        expect.objectContaining({
          id: "weekly_MiniMax-M2.7",
          label: "MiniMax-M2.7 · Weekly",
          usedPct: 24,
          remainingPct: 76,
          resetsAt: "2026-06-26T00:00:00.000Z",
        }),
      ]),
    });
  });

  it("returns unavailable MiniMax usage when no credentials are configured", async () => {
    fetchApi = vi.fn() as never;

    const miniMax = findProvider(await service().listUsage(), "minimax");

    expect(miniMax.status).toBe("unavailable");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("reads MiniMax OAuth credentials from the CLI credentials file", async () => {
    writeMiniMaxCredentials(
      homeDir,
      "minimax_oauth_token",
      "2030-01-01T00:00:00.000Z",
      "https://account.example.com",
    );
    let requestedUrl: string | null = null;
    fetchApi = (async (url: RequestInfo | URL) => {
      requestedUrl = url.toString();
      return jsonResponse({ model_remains: [] });
    }) as unknown as typeof fetch;

    await service().listUsage();

    expect(requestedUrl).toBe("https://account.example.com/v1/token_plan/remains");
  });

  it("falls back to MiniMax api_key in the CLI config file", async () => {
    writeMiniMaxConfig(homeDir, {
      api_key: "minimax_config_key",
      region: "cn",
    });
    let requestedUrl: string | null = null;
    fetchApi = (async (url: RequestInfo | URL) => {
      requestedUrl = url.toString();
      return jsonResponse({ model_remains: [] });
    }) as unknown as typeof fetch;

    const miniMax = findProvider(await service().listUsage(), "minimax");

    expect(requestedUrl).toBe("https://api.minimaxi.com/v1/token_plan/remains");
    expect(miniMax.status).toBe("unavailable");
  });

  it("marks exhausted MiniMax interval windows with a danger tone", async () => {
    process.env["MINIMAX_API_KEY"] = "minimax_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.minimax.io/v1/token_plan/remains",
          () =>
            jsonResponse({
              model_remains: [
                {
                  model_name: "MiniMax-M2.7",
                  end_time: Date.parse("2026-06-19T05:00:00.000Z"),
                  weekly_end_time: Date.parse("2026-06-26T00:00:00.000Z"),
                  current_interval_total_count: 100,
                  current_interval_usage_count: 100,
                  current_interval_remaining_percent: 0,
                  current_interval_status: 2,
                  current_weekly_total_count: 100,
                  current_weekly_usage_count: 10,
                  current_weekly_remaining_percent: 90,
                  current_weekly_status: 1,
                },
              ],
            }),
        ],
      ]),
    );

    const miniMax = findProvider(await service().listUsage(), "minimax");

    expect(miniMax).toMatchObject({
      status: "available",
      windows: expect.arrayContaining([
        expect.objectContaining({
          id: "interval_MiniMax-M2.7",
          usedPct: 100,
          tone: "danger",
        }),
        expect.objectContaining({
          id: "weekly_MiniMax-M2.7",
          tone: "ok",
        }),
      ]),
    });
  });
});

// Regression for #2320: providers hardcoded `tone: "ok"`, which suppressed the client's
// own thresholds (window-bar.tsx reads `window.tone ?? deriveTone(usedPct)`), so a bar
// stayed green at 99%. Codex escalated to "warning" but could never reach "danger".
describe("usage bars escalate as they fill", () => {
  let claudeHome: string;
  let codexHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-tone-claude-"));
    codexHome = mkdtempSync(join(tmpdir(), "paseo-tone-codex-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  });

  function claudeAt(utilization: number) {
    writeClaudeCredentials(claudeHome, "at_valid");
    return new ClaudeQuotaProvider({
      logger: createLogger(),
      claudeHome,
      claudeKeychainReader: async () => null,
      fetch: mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
            () =>
              jsonResponse({
                seven_day: { utilization, resets_at: "2026-06-04T00:00:00Z" },
              }),
          ],
        ]),
      ),
    }).fetchUsage();
  }

  it.each([
    [10, "ok"],
    [75, "warning"],
    [99, "danger"],
  ])("a Claude window at %s%% is %s", async (utilization, tone) => {
    const usage = await claudeAt(utilization);
    expect(usage.windows).toEqual([expect.objectContaining({ id: "weekly", tone })]);
  });

  it("does not invent unused quota when a Codex window omits utilization", async () => {
    writeCodexAuth(codexHome, "synthetic-test-token");
    const usage = await new CodexQuotaProvider({
      logger: createLogger(),
      codexHome,
      fetch: mockFetch(
        new Map([
          [
            "https://chatgpt.com/backend-api/wham/usage",
            () =>
              jsonResponse(
                makeCodexResponse({ rate_limit: { primary_window: { reset_at: 1_748_812_800 } } }),
              ),
          ],
        ]),
      ),
    }).fetchUsage();
    expect(usage.windows).toEqual([]);
  });

  it("a Codex window can reach danger, not just warning", async () => {
    writeCodexAuth(codexHome, "at_codex");
    const usage = await new CodexQuotaProvider({
      logger: createLogger(),
      codexHome,
      fetch: mockFetch(
        new Map([
          [
            "https://chatgpt.com/backend-api/wham/usage",
            () =>
              jsonResponse(
                makeCodexResponse({
                  rate_limit: {
                    primary_window: { used_percent: 12, reset_at: 1_748_812_800 },
                    secondary_window: { used_percent: 96, reset_at: 1_749_072_000 },
                  },
                }),
              ),
          ],
        ]),
      ),
    }).fetchUsage();

    expect(usage.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "session", tone: "ok" }),
        expect.objectContaining({ id: "weekly", tone: "danger" }),
      ]),
    );
  });
});

// Model- and surface-scoped weekly limits arrive in a `limits[]` array rather than the
// top-level `seven_day_*` keys, which now return null on most accounts.
describe("ClaudeQuotaProvider scoped weekly limits", () => {
  let claudeHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-claude-limits-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
  });

  function fableLimit(overrides: Record<string, unknown> = {}) {
    return {
      kind: "weekly_scoped",
      group: "weekly",
      percent: 0,
      severity: "normal",
      resets_at: "2026-06-04T00:00:00Z",
      is_active: false,
      scope: { model: { id: null, display_name: "Fable" }, surface: null },
      ...overrides,
    };
  }

  function claudeProvider(body: unknown) {
    writeClaudeCredentials(claudeHome, "at_valid");
    const logger = createLogger() as unknown as { warn: ReturnType<typeof vi.fn> };
    const provider = new ClaudeQuotaProvider({
      logger: logger as never,
      claudeHome,
      claudeKeychainReader: async () => null,
      fetch: mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
            () => jsonResponse(body),
          ],
        ]),
      ),
    });
    return { provider, logger };
  }

  it("renders a scoped window that is at zero and inactive", async () => {
    const { provider } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit({ percent: 0, is_active: false })],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toContainEqual(
      expect.objectContaining({ id: "weekly_model_fable", usedPct: 0, remainingPct: 100 }),
    );
  });

  it("labels a surface-scoped limit from its surface name", async () => {
    const { provider } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [
        fableLimit({ scope: { model: null, surface: { id: "code", display_name: "Code" } } }),
      ],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toContainEqual(
      expect.objectContaining({ id: "weekly_surface_code", label: "Weekly · Code" }),
    );
  });

  it("skips a scoped limit with no resolvable label rather than rendering an unlabelled bar", async () => {
    const { provider, logger } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit({ scope: { model: { id: null, display_name: null }, surface: null } })],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => window.id)).toEqual(["weekly"]);
    expect(logger.warn).toHaveBeenCalled();
  });

  // Regression: an additive section must never take down data that already parsed.
  it("keeps the top-level windows when a limits entry is malformed", async () => {
    const { provider, logger } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [{ percent: "not-a-kind" }, fableLimit()],
    });

    const usage = await provider.fetchUsage();

    expect(usage.status).toBe("available");
    expect(usage.windows.map((window) => window.id)).toEqual([
      "five_hour",
      "weekly",
      "weekly_model_fable",
    ]);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("warns when a successful response describes no windows at all", async () => {
    const { provider, logger } = claudeProvider({ limits: [] });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Claude usage response parsed but produced no windows",
    );
  });
});
/**
 * The reconciliation matrix.
 *
 * Four review rounds on PR #2303 each found a different hole in how the two
 * representations of one scoped limit get combined, because each fix was tested against
 * the case that was reported rather than the space of cases. This walks the space:
 * every combination of which representation carries the limit, whether the `limits[]`
 * entry supplies values, and whether the two descriptions denote the same limit at all.
 */
describe("ClaudeQuotaProvider scoped limit reconciliation", () => {
  let claudeHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-claude-matrix-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
  });

  const RESETS = "2026-06-04T00:00:00Z";

  function scoped(scope: unknown, percent: number | null = 30, resetsAt: string | null = RESETS) {
    return { kind: "weekly_scoped", percent, resets_at: resetsAt, scope };
  }

  const model = (name: string | null, id: string | null = null) => ({
    model: { id, display_name: name },
    surface: null,
  });
  const surface = (name: string | null, id: string | null = null) => ({
    model: null,
    surface: { id, display_name: name },
  });

  async function windowsFor(body: Record<string, unknown>) {
    writeClaudeCredentials(claudeHome, "at_valid");
    const usage = await new ClaudeQuotaProvider({
      logger: createLogger(),
      claudeHome,
      claudeKeychainReader: async () => null,
      fetch: mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
            () => jsonResponse(body),
          ],
        ]),
      ),
    }).fetchUsage();
    return usage.windows;
  }

  it.each([
    ["Opus", null, "opus"],
    ["Opus", "opus", "opus"],
    ["Opus!", null, undefined],
    ["Sonnet", "opus", undefined],
    ["Opus", "opaque-42", undefined],
  ])("preserves quota scope evidence for %s with id %s", async (name, id, expected) => {
    const windows = await windowsFor({ limits: [scoped(model(name!, id ?? null), 100)] });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.claudeModelFamily).toBe(expected);
  });
  it.each([
    ["model and surface", { ...model("Opus"), surface: { display_name: "X" } }],
    ["extra dimension", { ...model("Opus"), region: "X" }],
    ["extra model field", { model: { display_name: "Opus", variant: "X" } }],
    ["only unknown dimensions", { region: "X" }],
  ])("keeps exhausted %s limits binding in both response orders", async (_, scope) => {
    const exhausted = scoped(scope, 100);
    const opus = scoped(model("Opus"), 20);
    for (const limits of [
      [exhausted, opus],
      [opus, exhausted],
    ]) {
      const windows = await windowsFor({ seven_day: { utilization: 10 }, limits });
      expect(windows.find((row) => row.usedPct === 100)?.claudeModelFamily).toBeUndefined();
      expect(windows.find((row) => row.usedPct === 20)?.claudeModelFamily).toBe("opus");
      const decision = await pickWorkerAccount({
        launchModel: "claude-sonnet-5",
        providerType: "claude",
        defaultProvider: "claude",
        priority: "normal",
        nowMs: Date.parse(RESETS),
        settings: { providers: {} },
        ready: [{ provider: "claude", enabled: true, status: "ready" }],
        usage: {
          fetchedAt: RESETS,
          providers: [
            {
              providerId: "claude",
              displayName: "Claude",
              status: "available",
              planLabel: null,
              windows,
            },
          ],
        },
      });
      expect(decision.reason).toBe("quota-below-floor");
    }
  });

  it("which representation carries the limit: legacy only", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
    });
    expect(windows).toEqual([
      expect.objectContaining({
        id: "weekly_model_omelette",
        label: "Weekly · Omelette",
        usedPct: 12,
      }),
    ]);
  });

  it("which representation carries the limit: limits[] only", async () => {
    const windows = await windowsFor({ limits: [scoped(model("Fable"), 2)] });
    expect(windows).toEqual([
      expect.objectContaining({
        id: "weekly_model_fable",
        label: "Weekly · Fable",
        usedPct: 2,
      }),
    ]);
  });

  it("which representation carries the limit: both, same limit — one bar, scoped identity", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
      limits: [scoped(model("Omelette"), 30)],
    });
    expect(windows).toEqual([
      expect.objectContaining({ id: "weekly_model_omelette", usedPct: 30 }),
    ]);
  });

  it("which representation carries the limit: both, different limits — two bars", async () => {
    const windows = await windowsFor({
      seven_day_opus: { utilization: 8, resets_at: RESETS },
      limits: [scoped(model("Fable"), 2)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_opus", "weekly_model_fable"]);
  });

  it("which representation carries the limit: neither", async () => {
    const windows = await windowsFor({ seven_day: { utilization: 23, resets_at: RESETS } });
    expect(windows.map((w) => w.id)).toEqual(["weekly"]);
  });

  const legacy = { seven_day_omelette: { utilization: 12, resets_at: RESETS } };

  it("value fallback when the scoped entry is sparse: scoped values win when present", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), 30, "2026-06-09T00:00:00Z")],
    });
    expect(windows[0]).toMatchObject({ usedPct: 30, resetsAt: "2026-06-09T00:00:00Z" });
  });

  it("value fallback when the scoped entry is sparse: percentage falls back per field", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), null, "2026-06-09T00:00:00Z")],
    });
    expect(windows[0]).toMatchObject({ usedPct: 12, resetsAt: "2026-06-09T00:00:00Z" });
  });

  it("value fallback when the scoped entry is sparse: reset time falls back per field", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), 30, null)],
    });
    expect(windows[0]).toMatchObject({ usedPct: 30, resetsAt: RESETS });
  });

  it("value fallback when the scoped entry is sparse: both fall back when the scoped entry only names the limit", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), null, null)],
    });
    expect(windows[0]).toMatchObject({ usedPct: 12, resetsAt: RESETS });
  });

  it("value fallback when the scoped entry is sparse: stays empty when neither side has a value", async () => {
    const windows = await windowsFor({ limits: [scoped(model("Fable"), null, null)] });
    expect(windows[0]).toMatchObject({ id: "weekly_model_fable", usedPct: null });
  });

  it("identity: a surface never matches a legacy model window of the same name", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
      limits: [scoped(surface("Omelette"), 30)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_omelette", "weekly_surface_omelette"]);
    expect(windows[0]).toMatchObject({ usedPct: 12 });
    expect(windows[1]).toMatchObject({ usedPct: 30 });
  });

  it("identity: a model and a surface of the same name stay apart", async () => {
    const windows = await windowsFor({
      limits: [scoped(model("Code"), 4), scoped(surface("Code"), 9)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_code", "weekly_surface_code"]);
  });

  it("identity: ids decide when both sides have one", async () => {
    const windows = await windowsFor({
      limits: [
        scoped(model("Fable-Pro", "fable-pro"), 4),
        scoped(model("Fable_Pro", "fable_pro"), 9),
      ],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_fable-pro", "weekly_model_fable_pro"]);
  });

  it("identity: names decide when ids are absent, so indistinguishable entries merge", async () => {
    const windows = await windowsFor({
      limits: [scoped(model("Fable Pro"), 4), scoped(model("Fable-Pro"), 9)],
    });
    expect(windows).toEqual([
      expect.objectContaining({ id: "weekly_model_fable_pro", usedPct: 9 }),
    ]);
  });

  it("identity: a renamed scope keeps its id when the API supplies one", async () => {
    const before = await windowsFor({ limits: [scoped(model("Fable", "fable"), 2)] });
    const after = await windowsFor({ limits: [scoped(model("Fable 5", "fable"), 2)] });
    expect(before[0]?.id).toBe("weekly_model_fable");
    expect(after[0]?.id).toBe("weekly_model_fable");
    expect(after[0]?.label).toBe("Weekly · Fable 5");
  });

  it("identity: a limit keeps one id whichever representation carries it", async () => {
    const viaLegacy = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
    });
    const viaLimits = await windowsFor({ limits: [scoped(model("Omelette"), 12)] });
    expect(viaLegacy[0]?.id).toBe(viaLimits[0]?.id);
  });

  it("ordering and unscoped windows: puts session and weekly ahead of the scoped bars", async () => {
    const windows = await windowsFor({
      five_hour: { utilization: 6, resets_at: RESETS },
      seven_day: { utilization: 23, resets_at: RESETS },
      seven_day_opus: { utilization: 8, resets_at: RESETS },
      limits: [
        { kind: "session", percent: 6, resets_at: RESETS, scope: null },
        { kind: "weekly_all", percent: 23, resets_at: RESETS, scope: null },
        scoped(model("Fable"), 2),
      ],
    });
    expect(windows.map((w) => w.id)).toEqual([
      "five_hour",
      "weekly",
      "weekly_model_opus",
      "weekly_model_fable",
    ]);
  });
});

describe("KimiQuotaProvider usage windows", () => {
  afterEach(() => {
    delete process.env["KIMI_TOKEN"];
    vi.restoreAllMocks();
  });

  it("normalizes weekly and enforced rolling usage windows", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        limited: true,
        usage: {
          limit: "100",
          used: "61",
          remaining: "39",
          resetTime: "2026-08-05T00:01:45Z",
        },
        limits: [
          {
            window: {
              duration: 300,
              timeUnit: "TIME_UNIT_MINUTE",
            },
            detail: {
              limit: "100",
              used: "100",
              resetTime: "2026-07-31T17:01:45Z",
            },
          },
        ],
      }),
    );
    const provider = new KimiQuotaProvider({ logger: createLogger(), fetch: fetchApi });

    const usage = await provider.fetchUsage();

    expect(usage).toMatchObject({
      status: "available",
      windows: [
        {
          id: "coding_usage",
          label: "Weekly limit",
          usedPct: 61,
          remainingPct: 39,
          resetsAt: "2026-08-05T00:01:45Z",
          tone: "ok",
        },
        {
          id: "coding_limit_300_time_unit_minute",
          label: "5-hour limit",
          usedPct: 100,
          remainingPct: 0,
          resetsAt: "2026-07-31T17:01:45Z",
          tone: "danger",
        },
      ],
    });
  });

  it("keeps valid windows when another limits entry is malformed", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const logger = createLogger() as unknown as { debug: ReturnType<typeof vi.fn> };
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        usage: {
          limit: "100",
          remaining: "75",
          resetTime: "2026-08-05T00:01:45Z",
        },
        limits: [
          { window: { duration: "invalid" }, detail: {} },
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", remaining: "50" },
          },
        ],
      }),
    );
    const provider = new KimiQuotaProvider({ logger: logger as never, fetch: fetchApi });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toHaveLength(2);
    expect(usage.windows[1]).toMatchObject({
      label: "5-hour limit",
      usedPct: 50,
      remainingPct: 50,
    });
    expect(logger.debug).toHaveBeenCalledWith(
      { index: 0 },
      "Ignoring malformed Kimi usage limit window",
    );
  });

  it("accepts direct limit fields, alternate reset keys, and provider labels", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        usage: null,
        limits: [
          {
            name: "Burst quota",
            limit: "80",
            remaining: "20",
            reset_at: "2026-08-01T00:00:00Z",
          },
        ],
      }),
    );
    const provider = new KimiQuotaProvider({ logger: createLogger(), fetch: fetchApi });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toEqual([
      expect.objectContaining({
        id: "coding_limit_burst_quota",
        label: "Burst quota",
        usedPct: 75,
        remainingPct: 25,
        resetsAt: "2026-08-01T00:00:00Z",
      }),
    ]);
  });

  it("keeps window ids unique when Kimi returns duplicate limit descriptors", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const duplicate = {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", used: "10" },
    };
    const fetchApi = vi.fn(async () => jsonResponse({ limits: [duplicate, duplicate] }));
    const provider = new KimiQuotaProvider({ logger: createLogger(), fetch: fetchApi });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => window.id)).toEqual([
      "coding_limit_300_time_unit_minute",
      "coding_limit_300_time_unit_minute_2",
    ]);
  });
});

describe("AntigravityQuotaProvider", () => {
  beforeEach(() => {
    invalidateAntigravityUsageCache();
  });

  const sampleOutput = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.9,
                reset_time: "2026-12-04T20:39:17Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.25,
                reset_time: "2026-11-28T01:39:17Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  it("parses grouped windows, normalizes epoch reset times, and honors command overrides", async () => {
    const runCommand = vi.fn(async () => ({ code: 0, stdout: sampleOutput, stderr: "" }));
    const provider = new AntigravityQuotaProvider({
      logger: createLogger(),
      command: ["/custom/agy", "--flag"],
      env: { ANTIGRAVITY_APP_DATA_DIR: "/tmp/agy-test" },
      resolveExecutable: async (command) => command,
      runCommand,
      now: () => Date.parse("2026-11-27T21:00:00Z"),
    });

    const usage = await provider.fetchUsage();

    expect(runCommand).toHaveBeenCalledWith(
      "/custom/agy",
      [
        "--flag",
        "--log-file",
        process.platform === "win32" ? "NUL" : "/dev/null",
        "-p",
        "/usage",
        "--output-format",
        "json",
      ],
      expect.objectContaining({
        cwd: tmpdir(),
        env: { ANTIGRAVITY_APP_DATA_DIR: "/tmp/agy-test" },
      }),
    );
    expect(usage).toMatchObject({
      providerId: "antigravity",
      displayName: "Antigravity",
      status: "available",
      sourceLabel: "Antigravity CLI",
      error: null,
    });
    expect(usage.windows).toEqual([
      expect.objectContaining({
        id: "gemini-5h",
        label: "5-hour · Gemini",
        antigravityModelGroup: "gemini",
        usedPct: 75,
        remainingPct: 25,
        resetsAt: "2026-11-28T01:39:17.000Z",
        tone: "warning",
      }),
      expect.objectContaining({
        id: "gemini-weekly",
        label: "Weekly · Gemini",
        antigravityModelGroup: "gemini",
        usedPct: 10,
        remainingPct: 90,
        resetsAt: "2026-12-04T20:39:17.000Z",
        tone: "ok",
      }),
      expect.objectContaining({
        id: "3p-5h",
        label: "5-hour · Claude and GPT",
        antigravityModelGroup: "third_party",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: null,
        tone: "ok",
      }),
      expect.objectContaining({
        id: "3p-weekly",
        label: "Weekly · Claude and GPT",
        antigravityModelGroup: "third_party",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: null,
        tone: "ok",
      }),
    ]);
  });

  it("stays unavailable when agy is missing, signed out, or has no account quota", async () => {
    const missing = new AntigravityQuotaProvider({
      logger: createLogger(),
      cache: createAntigravityUsageCache(),
      resolveExecutable: async () => null,
      runCommand: vi.fn(),
    });
    await expect(missing.fetchUsage()).resolves.toMatchObject({
      status: "unavailable",
      error: null,
    });

    const apiKey = new AntigravityQuotaProvider({
      logger: createLogger(),
      cache: createAntigravityUsageCache(),
      resolveExecutable: async () => "/usr/bin/agy",
      runCommand: async () => ({
        code: 2,
        stdout: "",
        stderr: "No account quota for GEMINI_API_KEY",
      }),
    });
    await expect(apiKey.fetchUsage()).resolves.toMatchObject({
      status: "unavailable",
      error: null,
    });

    // Real signed-out output captured from `agy -p /usage --output-format json`.
    const realSignedOut = [
      "Authentication required. Please visit the URL to log in:",
      "  https://accounts.google.com/o/oauth2/auth?access_type=offline&state=example",
      "",
      "Waiting for authentication (timeout 60s)...",
      "Or, paste the authorization code here and press Enter:",
    ].join("\n");
    for (const stderr of [realSignedOut, "You are not logged into Antigravity."]) {
      const signedOut = new AntigravityQuotaProvider({
        logger: createLogger(),
        cache: createAntigravityUsageCache(),
        resolveExecutable: async () => "/usr/bin/agy",
        runCommand: async () => ({ code: 1, stdout: "", stderr }),
      });
      await expect(signedOut.fetchUsage()).resolves.toMatchObject({
        status: "unavailable",
        error: null,
      });
    }
  });

  it("does not hide network failures or unknown-flag exits and sanitizes error text", async () => {
    for (const { code, stderr } of [
      { code: 1, stderr: "network failure while refreshing login" },
      { code: 1, stderr: "dial tcp timeout while checking api key endpoint" },
      { code: 2, stderr: "flag provided but not defined: -log-file" },
    ]) {
      const broken = new AntigravityQuotaProvider({
        logger: createLogger(),
        cache: createAntigravityUsageCache(),
        resolveExecutable: async () => "/usr/bin/agy",
        runCommand: async () => ({ code, stdout: "", stderr }),
      });
      await expect(broken.fetchUsage()).resolves.toMatchObject({
        status: "error",
        error: `Antigravity usage check failed (exit code ${code})`,
      });
    }

    const disabled = createProviderUsageFetchers({
      logger: createLogger(),
      providers: { antigravity: { enabled: false } },
    });
    expect(disabled.some((fetcher) => fetcher.providerId === "antigravity")).toBe(false);

    const enabled = createProviderUsageFetchers({
      logger: createLogger(),
      providers: {
        antigravity: { label: "Antigravity Work", enabled: true },
        "antigravity-personal": {
          extends: "antigravity",
          label: "Antigravity Personal",
          enabled: true,
        },
      },
    }).filter((fetcher) => fetcher.providerId.startsWith("antigravity"));
    expect(enabled.map((fetcher) => [fetcher.providerId, fetcher.displayName])).toEqual([
      ["antigravity", "Antigravity Work"],
      ["antigravity-personal", "Antigravity Personal"],
    ]);
  });

  it("passes isolated env.HOME and inherited command cleanly for extended antigravity providers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-extended-home-"));
    const primaryHome = join(dir, "primary-home");
    const personalHome = join(dir, "personal-home");
    const script = join(dir, "fake-agy.mjs");
    mkdirSync(primaryHome, { recursive: true });
    mkdirSync(personalHome, { recursive: true });
    writeFileSync(
      script,
      [
        "const home = process.env.HOME ?? '';",
        "const tag = process.env.AGY_SHARED_TAG ?? '';",
        "const remaining = home.endsWith('primary-home') ? 0.05 : home.endsWith('personal-home') && tag === 'shared' ? 0.8 : tag === 'shared' ? 0.4 : 0.1;",
        "process.stdout.write(JSON.stringify({",
        "  status: 'SUCCESS',",
        "  command: {",
        "    name: 'usage',",
        "    data: {",
        "      groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: remaining }] }]",
        "    }",
        "  }",
        "}));",
      ].join("\n"),
    );

    try {
      const fetchers = createProviderUsageFetchers({
        logger: createLogger(),
        providers: {
          antigravity: {
            label: "Antigravity Primary",
            command: [process.execPath, script],
            env: { HOME: primaryHome, AGY_SHARED_TAG: "shared" },
          },
          "antigravity-personal": {
            extends: "antigravity",
            label: "Antigravity Personal",
            env: { HOME: personalHome },
          },
          "antigravity-no-home": {
            extends: "antigravity",
            label: "Antigravity No Home",
          },
        },
      }).filter((fetcher) => fetcher.providerId.startsWith("antigravity"));

      const personal = fetchers.find((fetcher) => fetcher.providerId === "antigravity-personal");
      const noHome = fetchers.find((fetcher) => fetcher.providerId === "antigravity-no-home");
      expect(personal).toBeDefined();
      expect(noHome).toBeDefined();

      const personalUsage = await personal!.fetchUsage();
      expect(personalUsage).toMatchObject({
        providerId: "antigravity-personal",
        displayName: "Antigravity Personal",
        status: "available",
        windows: [expect.objectContaining({ remainingPct: 80 })],
      });

      const noHomeUsage = await noHome!.fetchUsage();
      expect(noHomeUsage).toMatchObject({
        providerId: "antigravity-no-home",
        status: "available",
        windows: [expect.objectContaining({ remainingPct: 40 })],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes slow Google readings every five minutes without gaps in the quota report", async () => {
    const settings = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: true } });
    const start = Date.parse("2026-11-27T21:00:00Z");
    let now = start;
    const runCommand = vi.fn(async () => {
      now += 8_000;
      return { code: 0, stdout: sampleOutput, stderr: "" };
    });
    const logger = createLogger();
    const fetcher = new AntigravityQuotaProvider({
      logger,
      cache: createAntigravityUsageCache(),
      now: () => now,
      resolveExecutable: async () => "/fake/agy",
      runCommand,
    });
    const service = new ProviderUsageService({
      logger,
      fetchers: [fetcher],
      now: () => now,
      historyFile: null,
    });
    let unknown = 0;
    for (let minute = 0; minute < 60; minute++) {
      now = start + minute * 60_000;
      await service.sampleUsage();
      now = start + minute * 60_000 + 30_000;
      const usage = summarizeAccountUsage({
        accountIds: ["antigravity"],
        settings,
        nowMs: now,
        snapshot: service.peekCachedUsage(),
      });
      if (usage.pools.find((pool) => pool.modelGroup === "gemini")?.status !== "ok") unknown++;
    }
    expect([runCommand.mock.calls.length, unknown]).toEqual([12, 0]);
  });

  it("keeps the Google poll floor when a command rejects without a cached result", async () => {
    let now = Date.parse("2026-11-27T21:00:00Z");
    const logger = createLogger();
    const runCommand = vi.fn(async () => {
      throw new Error("timeout");
    });
    const fetcher = new AntigravityQuotaProvider({
      logger,
      cache: createAntigravityUsageCache(),
      now: () => now,
      resolveExecutable: async () => "/fake/agy",
      runCommand,
    });
    const service = new ProviderUsageService({
      logger,
      fetchers: [fetcher],
      now: () => now,
      historyFile: null,
    });
    await service.sampleUsage();
    now += 30_000;
    await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("enforces the 5-minute floor across quota-reserve forceRefresh calls and unrelated invalidations", async () => {
    let now = Date.parse("2026-11-27T21:00:00Z");
    const runCommand = vi.fn(async () => ({ code: 0, stdout: sampleOutput, stderr: "" }));
    const service = new ProviderUsageService({
      logger: createLogger(),
      now: () => now,
      createFetchers: () => [
        new AntigravityQuotaProvider({
          logger: createLogger(),
          resolveExecutable: async () => "/usr/bin/agy",
          runCommand,
          now: () => now,
        }),
      ],
    });

    const first = await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    const firstReadingAt = findProvider(first, "antigravity").fetchedAt;
    expect(firstReadingAt).toBe("2026-11-27T21:00:00.000Z");

    // Repeated 30s quota-reserve style forceRefresh calls and background samples must not respawn.
    now += 30_000;
    const reserve = await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(findProvider(reserve, "antigravity").fetchedAt).toBe(firstReadingAt);

    now += 30_000;
    await service.sampleUsage();
    expect(runCommand).toHaveBeenCalledTimes(1);

    // Invalidating another provider (or a generic reset invalidation) must not reset Antigravity.
    service.invalidate("claude-account-1");
    service.invalidate();
    now += 30_000;
    const afterOtherInvalidate = await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(findProvider(afterOtherInvalidate, "antigravity").fetchedAt).toBe(firstReadingAt);

    // Once 5 minutes elapse, the next poll spawns once more and stamps a newer fetchedAt.
    now += ANTIGRAVITY_MIN_POLL_INTERVAL_MS;
    const refreshed = await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(2);
    expect(findProvider(refreshed, "antigravity").fetchedAt).toBe(new Date(now).toISOString());

    // An explicit user-initiated refresh bypasses the floor immediately.
    now += 10_000;
    await service.listUsage({ forceRefresh: true, userRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(3);

    // Invalidating Antigravity itself also permits an immediate refresh.
    service.invalidate("antigravity");
    now += 10_000;
    await service.listUsage({ forceRefresh: true });
    expect(runCommand).toHaveBeenCalledTimes(4);
  });

  it("shares one in-flight spawn across concurrent callers", async () => {
    const cache = createAntigravityUsageCache();
    let resolveRun: ((result: { code: number; stdout: string; stderr: string }) => void) | null =
      null;
    const runCommand = vi.fn(
      () =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
          resolveRun = resolve;
        }),
    );
    const makeProvider = () =>
      new AntigravityQuotaProvider({
        logger: createLogger(),
        cache,
        resolveExecutable: async () => "/usr/bin/agy",
        runCommand,
      });

    const first = makeProvider().fetchUsage();
    const second = makeProvider().fetchUsage();
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1));
    resolveRun?.({ code: 0, stdout: sampleOutput, stderr: "" });

    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("available");
    expect(b.status).toBe("available");
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("aborts signed-out prompts promptly, caps stdout, and terminates timed-out subprocesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-runner-test-"));
    const script = join(dir, "fake-agy.mjs");
    writeFileSync(
      script,
      [
        "if (process.env.MODE === 'hang') { setInterval(() => {}, 1000); }",
        "else if (process.env.MODE === 'signed-out-hang') {",
        "  process.stderr.write('Authentication required. Please visit the URL to log in:\\n');",
        "  setInterval(() => {}, 1000);",
        "}",
        "else if (process.env.MODE === 'oversized') { process.stdout.write('x'.repeat(2048)); }",
        "else { process.stdout.write(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) })); }",
      ].join("\n"),
    );
    try {
      const signedOutHang = new AntigravityQuotaProvider({
        logger: createLogger(),
        cache: createAntigravityUsageCache(),
        command: [process.execPath, script],
        env: { MODE: "signed-out-hang" },
        timeoutMs: 5_000,
        resolveExecutable: async (command) => command,
      });
      const started = Date.now();
      await expect(signedOutHang.fetchUsage()).resolves.toMatchObject({
        status: "unavailable",
        error: null,
      });
      expect(Date.now() - started).toBeLessThan(2_000);

      const hanging = new AntigravityQuotaProvider({
        logger: createLogger(),
        cache: createAntigravityUsageCache(),
        command: [process.execPath, script],
        env: { MODE: "hang" },
        timeoutMs: 150,
        resolveExecutable: async (command) => command,
      });
      await expect(hanging.fetchUsage()).rejects.toThrow("Antigravity usage check timed out");

      const oversized = new AntigravityQuotaProvider({
        logger: createLogger(),
        cache: createAntigravityUsageCache(),
        command: [process.execPath, script],
        env: { MODE: "oversized" },
        maxOutputBytes: 128,
        resolveExecutable: async (command) => command,
      });
      await expect(oversized.fetchUsage()).resolves.toMatchObject({
        status: "error",
        error: "Invalid Antigravity usage output",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ProviderUsageService.peekCachedUsage", () => {
  it("returns null on a cold cache, returns the fresh cached snapshot without fetching, and expires after TTL", async () => {
    let now = 1_700_000_000_000;
    const fetchUsage = vi.fn(
      async (): Promise<ProviderUsage> => ({
        providerId: "claude",
        providerLabel: "Claude",
        status: "available",
        windows: [{ id: "5h", label: "5h", remainingPct: 0, usedPct: 100 }],
        fetchedAt: new Date(now).toISOString(),
      }),
    );
    const service = new ProviderUsageService({
      logger: createLogger(),
      fetchers: [{ providerId: "claude", providerLabel: "Claude", fetchUsage }],
      cacheTtlMs: 60_000,
      now: () => now,
      historyFile: null,
    });

    expect(service.peekCachedUsage()).toBeNull();
    expect(fetchUsage).not.toHaveBeenCalled();

    const fetched = await service.listUsage();
    expect(fetchUsage).toHaveBeenCalledTimes(1);
    expect(service.peekCachedUsage()).toEqual(fetched);
    expect(fetchUsage).toHaveBeenCalledTimes(1);

    now += 60_000;
    expect(service.peekCachedUsage()).toBeNull();
    expect(fetchUsage).toHaveBeenCalledTimes(1);
  });
});
