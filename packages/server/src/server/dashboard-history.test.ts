import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  createDashboardCollector,
  readDashboardHistory,
  summarizeDashboardScopes,
} from "./dashboard-history.js";
import {
  readDashboardScopeHistory,
  writeDashboardScopeHistory,
} from "./dashboard-scope-history.js";
import { collectDashboardSources } from "./dashboard-sources.js";
import { createDashboardIntervalUsage } from "./dashboard-usage.js";
import { readNewsletterReport, saveNewsletterReport } from "./dashboard-newsletter-store.js";

test("newsletter migration retains independent provider IDs and the last successful report", async () => {
  const home = await createDashboardHome();
  const signal = new AbortController().signal;
  const at = "2026-12-01T15:00:00.000Z";
  const issue = {
    provider: "brevo",
    id: "2",
    name: "Issue one",
    status: "sent",
    observedAt: at,
    stats: { delivered: 100, uniqueClicks: 0 },
  };
  await saveNewsletterReport(home, { campaigns: [issue], growth: [] }, signal);
  const later = "2027-01-01T15:00:00.000Z";
  const next = { ...issue, provider: "listmonk", name: "Issue two", observedAt: later };
  await saveNewsletterReport(
    home,
    {
      campaigns: [{ ...issue, observedAt: later, status: "archive", stats: {} }, next],
      growth: [],
    },
    signal,
    new Set([JSON.stringify(["brevo", "2"])]),
  );
  expect((await readNewsletterReport(home))?.campaigns).toEqual([
    { ...issue, statsUnavailable: true },
    next,
  ]);
});

const logger = pino({ level: "silent" });

test("hourly usage follows comparable provider sessions and leaves gaps across resets", () => {
  const sample = createDashboardIntervalUsage();
  const hour = 3_600_000;
  const record = (sessionId: string, sessionTokens: number, estimatedCostUsd: number) => ({
    persistence: { provider: "codex", sessionId },
    lastUsage: { sessionTokens, estimatedCostUsd },
  });
  expect(sample([record("first", 100, 4)], 0)).toEqual({});
  expect(
    sample([record("first", 120, 5), record("second", 400, 20)], hour, new Date(0).toISOString()),
  ).toEqual({
    intervalTokens: 20,
    intervalApiUsd: 1,
  });
  expect(sample([record("second", 5, 1)], hour * 2, new Date(hour).toISOString())).toEqual({});
  expect(sample([record("second", 200, 5)], hour * 4, new Date(hour * 2).toISOString())).toEqual(
    {},
  );
  expect(sample([record("second", 220, 6)], hour * 5, new Date(hour * 2).toISOString())).toEqual(
    {},
  );
});

async function createDashboardHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-dashboard-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, "dashboard"));
  return home;
}

// Credential files are missing, so configured sources fail before any network request.
test.each([
  { setup: "no sources file", sources: undefined, unavailable: [] },
  { setup: "release repositories only", sources: () => ({ repositories: [] }), unavailable: [] },
  {
    setup: "a newsletter campaign without audience settings",
    sources: (dir: string) => ({ newsletterCampaign: { apiKeyFile: path.join(dir, "key") } }),
    unavailable: [
      "Newsletter read credentials are not configured.",
      "Newsletter campaign discovery or refresh incomplete.",
    ],
  },
  {
    setup: "Mira with an unreadable token",
    sources: (dir: string) => ({
      syn3h: { accountId: "0".repeat(32), tokenFile: path.join(dir, "token") },
    }),
    unavailable: ["Mira unavailable at this observation."],
  },
])("reports optional sources only once configured: $setup", async ({ sources, unavailable }) => {
  const home = await createDashboardHome();
  const dir = path.join(home, "dashboard");
  if (sources) await writeFile(path.join(dir, "sources.json"), JSON.stringify(sources(dir)));
  const values: Record<string, number> = {};
  await expect(
    collectDashboardSources(home, new Date(), values, new AbortController().signal),
  ).resolves.toEqual(unavailable);
});

test("stopping aborts an active source before committing a partial sample", async () => {
  const home = await createDashboardHome();
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  let sourceSignal: AbortSignal | undefined;
  const collector = createDashboardCollector(
    home,
    async () => ({
      values: { projects: 1 },
      scopes: [{ scope: { kind: "thread", id: "thread" }, values: { threads: 1, reporting: 0 } }],
    }),
    logger,
    async (_home, _now, _values, signal) => {
      sourceSignal = signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        notifyStarted();
      });
      return [];
    },
  );
  collector.start();
  await started;
  await collector.stop();
  expect(sourceSignal?.aborted).toBe(true);
  await expect(readDashboardHistory(home)).resolves.toEqual([]);
  expect(await readdir(path.join(home, "dashboard"))).toEqual([]);
}, 2_000);

test("retains hourly scope history without writing observations for archived or unknown scopes", async () => {
  const home = await createDashboardHome();
  const hour = 3_600_000;
  const at = Date.parse("2026-12-02T00:00:00.000Z");
  const signal = new AbortController().signal;
  const workspaces = [
    { workspaceId: "workspace", archivedAt: null },
    { workspaceId: "empty", archivedAt: null },
  ];
  const threads = [
    { id: "thread", workspaceId: "workspace", lastUsage: { outputTokens: 3, totalCostUsd: 0.1 } },
    { id: "archived", workspaceId: "workspace", archivedAt: new Date(at).toISOString() },
    { id: "unassigned" },
  ];
  const write = (time: number) =>
    writeDashboardScopeHistory(home, time, summarizeDashboardScopes(workspaces, threads), signal);
  await write(at - hour * 91 * 24);
  await write(at - hour * 90 * 24);
  await write(at - hour);
  await write(at);
  await write(at + 500);
  expect(await readdir(path.join(home, "dashboard", "scopes"))).toHaveLength(3);

  const workspace = { kind: "workspace", id: "workspace" } as const;
  const read = { home, signal, now: at, hours: 2 };
  const timeline = await readDashboardScopeHistory({ ...read, scope: workspace });
  await expect(
    readDashboardScopeHistory({ ...read, scope: workspace, hours: 90 * 24 }),
  ).resolves.toEqual(timeline);
  expect(timeline).toEqual(
    [at - hour, at].map((time) => ({
      at: new Date(time).toISOString(),
      values: { threads: 1, reporting: 1, tokens: 3, apiUsd: 0.1 },
      unavailable: [],
    })),
  );
  await expect(
    readDashboardScopeHistory({ ...read, scope: { kind: "thread", id: "thread" }, hours: 1 }),
  ).resolves.toEqual([timeline[1]]);
  await expect(
    readDashboardScopeHistory({ ...read, scope: { kind: "workspace", id: "empty" }, hours: 1 }),
  ).resolves.toMatchObject([{ values: { threads: 0, reporting: 0 } }]);
  await expect(
    readDashboardScopeHistory({ ...read, scope: { kind: "thread", id: "archived" } }),
  ).resolves.toEqual([]);
  await expect(
    readDashboardScopeHistory({ ...read, scope: workspace, hours: 2161 }),
  ).rejects.toThrow(/out of bounds/);
});

test("rolls back an interrupted scoped batch and refuses excess concurrent reads", async () => {
  const home = await createDashboardHome();
  const at = Date.now();
  const controller = new AbortController();
  const scope = { kind: "thread", id: "thread" } as const;
  function* interrupted() {
    yield { scope, values: { threads: 1, reporting: 0 } };
    controller.abort();
  }
  await expect(
    writeDashboardScopeHistory(home, at, interrupted(), controller.signal),
  ).rejects.toThrow(/aborted/i);
  const query = { home, now: at, scope, signal: new AbortController().signal };
  const reads = Array.from({ length: 4 }, () => readDashboardScopeHistory(query));
  await expect(readDashboardScopeHistory(query)).rejects.toThrow(/Too many/);
  await expect(Promise.all(reads)).resolves.toEqual([[], [], [], []]);
});

test.each(["broken JSON", "invalid row"])("preserves damaged history with %s", async (damage) => {
  const home = await createDashboardHome();
  const dir = path.join(home, "dashboard");
  const original = {
    at: new Date(Date.now() - 3_600_000).toISOString(),
    values: { projects: 3 },
    unavailable: [],
  };
  const recoverable = damage === "invalid row";
  const raw = recoverable ? JSON.stringify([original, { at: "invalid" }]) : "[unterminated";
  await writeFile(path.join(dir, "hourly.json"), raw);
  const collector = createDashboardCollector(
    home,
    async () => ({ values: { projects: 4 } }),
    logger,
  );
  collector.start();
  try {
    await vi.waitFor(async () => {
      const samples = await readDashboardHistory(home);
      const retained = recoverable ? [original] : [];
      expect(samples).toEqual([
        ...retained,
        { at: expect.any(String), values: { projects: 4 }, unavailable: expect.any(Array) },
      ]);
    });
    const backups = (await readdir(dir)).filter((name) => name.startsWith("hourly.json.corrupt-"));
    expect(backups).toHaveLength(1);
    await expect(readFile(path.join(dir, backups[0]!), "utf8")).resolves.toBe(raw);
  } finally {
    await collector.stop();
  }
});
