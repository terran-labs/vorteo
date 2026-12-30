import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import type {
  ProviderResetAttempt,
  ProviderResetOutcome,
  ProviderResetSnapshot,
} from "@getpaseo/protocol/provider-reset";
import { ResetCreditStore } from "./reset-store.js";
import { ProviderResetService } from "./reset-service.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-service-"));
  directories.push(directory);
  const state = {
    credits: [] as NonNullable<Extract<ProviderResetSnapshot, { status: "available" }>["credits"]>,
    canSelectCredit: true,
    accountId: "first",
    count: 2,
    canRedeem: true,
    enabled: true,
    failRead: false,
    failRefresh: false,
    failDispose: false,
    disposals: 0,
    refreshes: [] as unknown[],
  };
  const attempts: ProviderResetAttempt[] = [];
  let consume: (attempt: ProviderResetAttempt) => Promise<ProviderResetOutcome> = async () =>
    "reset";
  const store = new ResetCreditStore(directory);
  const service = new ProviderResetService({
    store,
    logger: pino({ level: "silent" }),
    refreshUsage: async (_providerId, clears) => {
      state.refreshes.push(clears);
      if (state.failRefresh) throw new Error("offline");
    },
    getClient: () =>
      state.enabled
        ? {
            openResetCreditSession: async () => ({
              canRedeem: state.canRedeem,
              canSelectCredit: state.canSelectCredit,
              read: async () => {
                if (state.failRead) throw new Error("offline");
                return {
                  status: "available",
                  accountId: state.accountId,
                  accountLabel: null,
                  availableCount: state.count,
                  credits: state.credits,
                };
              },
              consume: async (attempt) => {
                attempts.push(attempt);
                return consume(attempt);
              },
              clears: () => ({ scope: "account" }),
              dispose: async () => {
                state.disposals += 1;
                if (state.failDispose) throw new Error("cleanup failed");
              },
            }),
          }
        : null,
  });
  return {
    state,
    attempts,
    store,
    service,
    setConsume: (callback: typeof consume) => {
      consume = callback;
    },
  };
}

test("unsupported providers refresh normally but cannot prepare a reset", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-service-"));
  directories.push(directory);
  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    getClient: () => ({}),
    refreshUsage: async () => {},
  });
  expect(await service.read("pi")).toMatchObject({
    providerId: "pi",
    snapshot: { status: "unsupported" },
    canRedeem: false,
    operation: null,
  });
  await expect(service.prepare("pi", "first")).rejects.toThrow("unavailable");
});

test("reading and preparing never consume; duplicate confirmations share one outcome", async () => {
  const { service, attempts, state } = await setup();
  expect((await service.read("primary")).snapshot).toMatchObject({ availableCount: 2 });
  const prepared = await service.prepare("primary", "first");
  expect(attempts).toHaveLength(0);
  const id = prepared.operation!.operationId;
  const results = await Promise.all([
    service.confirm("primary", "first", id),
    service.confirm("alias", "first", id),
  ]);
  expect(results.map((result) => result.outcome)).toEqual(["reset", "reset"]);
  expect(attempts).toHaveLength(1);
  // Confirming a finished reset again neither spends nor presents the account as just reset.
  expect((await service.confirm("primary", "first", id)).outcome).toBe("reset");
  expect(attempts).toHaveLength(1);
  expect(state.refreshes).toEqual([{ scope: "account" }]);
  expect(state.disposals).toBe(5);
});

test("changed accounts and disabled providers cannot redeem a prepared operation", async () => {
  const { service, attempts, state } = await setup();
  const prepared = await service.prepare("primary", "first");
  state.accountId = "second";
  await expect(
    service.confirm("primary", "first", prepared.operation!.operationId),
  ).rejects.toMatchObject({ code: "account_changed" });
  state.enabled = false;
  await expect(
    service.confirm("primary", "first", prepared.operation!.operationId),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(attempts).toHaveLength(0);
});

test("unknown mutation results stay pending and explicitly retry the same key even at zero credits", async () => {
  const { service, attempts, state, setConsume } = await setup();
  const prepared = await service.prepare("primary", "first");
  const id = prepared.operation!.operationId;
  setConsume(async () => {
    throw new Error("response lost");
  });
  await expect(service.confirm("primary", "first", id)).rejects.toThrow("response lost");
  state.count = 0;
  expect((await service.read("primary")).operation?.state).toBe("pending");
  expect((await service.prepare("alias", "first")).operation?.operationId).toBe(id);
  expect(attempts).toHaveLength(1);
  setConsume(async () => "alreadyRedeemed");
  expect((await service.confirm("alias", "first", id)).outcome).toBe("alreadyRedeemed");
  expect(attempts.map((attempt) => attempt.idempotencyKey)).toEqual([id, id]);
});

test("a reset whose account cannot be read again is still a finished reset", async () => {
  const { service, state, store, setConsume } = await setup();
  const prepared = await service.prepare("primary", "first");
  setConsume(async () => {
    state.failRead = true;
    state.failRefresh = true;
    state.failDispose = true;
    return "reset";
  });
  const result = await service.confirm("primary", "first", prepared.operation!.operationId);
  // The credit shows as spent, and there is nothing left for the owner to repair.
  expect(result).toMatchObject({
    outcome: "reset",
    refreshError: null,
    balancesPending: true,
    view: { snapshot: { status: "available", availableCount: 1 } },
  });
  expect(await store.read("first")).toMatchObject({ state: "completed", outcome: "reset" });
});

test("zero credits and unverified capabilities cannot prepare a new reset", async () => {
  const { service, state, store } = await setup();
  state.count = 0;
  await expect(service.prepare("primary", "first")).rejects.toMatchObject({ code: "no_credit" });
  state.count = 2;
  state.canRedeem = false;
  expect((await service.read("primary")).canRedeem).toBe(false);
  await expect(service.prepare("primary", "first")).rejects.toMatchObject({ code: "unavailable" });
  expect(await store.read("first")).toBeNull();
});

test.each(["reset", "alreadyRedeemed", "noCredit", "nothingToReset"] as const)(
  "only confirmed recovery outcomes unlock tasks: %s",
  async (outcome) => {
    const directory = await mkdtemp(join(tmpdir(), "paseo-reset-unlock-"));
    directories.push(directory);
    const unlocked: string[] = [];
    const refreshed: string[] = [];
    const service = new ProviderResetService({
      store: new ResetCreditStore(directory),
      logger: pino({ level: "silent" }),
      refreshUsage: async (providerId) => {
        refreshed.push(providerId);
      },
      onResetApplied: async (providerId) => {
        unlocked.push(providerId);
      },
      getClient: () => ({
        openResetCreditSession: async () => ({
          canRedeem: true,
          read: async () => ({
            status: "available",
            accountId: "account",
            accountLabel: null,
            availableCount: 1,
            credits: null,
          }),
          consume: async () => outcome,
          dispose: async () => {},
        }),
      }),
    });
    const prepared = await service.prepare("codex", "account");
    expect(unlocked).toEqual([]);
    if (!prepared.operation) throw new Error("Missing operation");
    await service.confirm("codex", "account", prepared.operation.operationId);
    expect(unlocked).toEqual(outcome === "reset" || outcome === "alreadyRedeemed" ? ["codex"] : []);
    // A claim that reset nothing keeps the account's reading.
    expect(refreshed).toEqual(unlocked);
  },
);

test("retrying a saved reset repairs recovery without spending another credit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-retry-"));
  directories.push(directory);
  let consumes = 0;
  let recoveryAttempts = 0;
  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    refreshUsage: async () => {},
    onResetApplied: async () => {
      recoveryAttempts += 1;
      if (recoveryAttempts === 1) throw new Error("Disk unavailable");
    },
    getClient: () => ({
      openResetCreditSession: async () => ({
        canRedeem: true,
        read: async () => ({
          status: "available",
          accountId: "account",
          accountLabel: null,
          availableCount: 1 - consumes,
          credits: null,
        }),
        consume: async () => {
          consumes += 1;
          return "reset";
        },
        dispose: async () => {},
      }),
    }),
  });
  const prepared = await service.prepare("codex", "account");
  if (!prepared.operation) throw new Error("Missing operation");
  const failed = await service.confirm("codex", "account", prepared.operation.operationId);
  expect(failed.outcome).toBe("reset");
  expect(failed.refreshError).toContain("threads could not be unlocked");
  const retried = await service.confirm("codex", "account", prepared.operation.operationId);
  expect(retried.refreshError).toBeNull();
  expect(consumes).toBe(1);
  expect(recoveryAttempts).toBe(2);
});

test("confirmation consumes exactly the reviewed credit and refuses a stale selection", async () => {
  const { service, state, attempts } = await setup();
  state.credits = ["first-credit", "second-credit"].map((id) => ({
    id,
    title: "Full reset",
    description: null,
    grantedAt: 1,
    expiresAt: null,
    status: "available",
    resetType: "full",
  }));
  const first = await service.prepare("primary", "first", "first-credit");
  const second = await service.prepare("primary", "first", "second-credit");
  expect(second.operation?.credit?.id).toBe("second-credit");
  await expect(
    service.confirm("primary", "first", first.operation!.operationId),
  ).rejects.toMatchObject({ code: "stale_operation" });
  state.credits[1]!.status = "expired";
  await expect(
    service.confirm("primary", "first", second.operation!.operationId),
  ).rejects.toMatchObject({ code: "no_credit" });
  expect(attempts).toHaveLength(0);
  state.credits[1]!.status = "available";
  await service.confirm("primary", "first", second.operation!.operationId);
  expect(attempts.map((attempt) => attempt.creditId)).toEqual(["second-credit"]);
});

test("an uncertain selected-credit reset keeps its identity even after the credit disappears", async () => {
  const { service, state, attempts, setConsume } = await setup();
  state.credits = [
    {
      id: "selected",
      title: "Full reset",
      description: null,
      grantedAt: 1,
      expiresAt: null,
      status: "available",
      resetType: "full",
    },
  ];
  const prepared = await service.prepare("primary", "first", "selected");
  setConsume(async () => {
    throw new Error("Response lost");
  });
  await expect(
    service.confirm("primary", "first", prepared.operation!.operationId),
  ).rejects.toThrow("Response lost");
  state.credits = [];
  state.count = 0;
  const retry = await service.prepare("primary", "first", "different-credit");
  expect(retry.operation).toMatchObject({
    operationId: prepared.operation!.operationId,
    credit: { id: "selected" },
  });
  setConsume(async () => "alreadyRedeemed");
  await service.confirm("primary", "first", retry.operation!.operationId);
  expect(attempts.map(({ creditId, idempotencyKey }) => ({ creditId, idempotencyKey }))).toEqual([
    { creditId: "selected", idempotencyKey: prepared.operation!.operationId },
    { creditId: "selected", idempotencyKey: prepared.operation!.operationId },
  ]);
});

test("a provider without selection support never receives a requested credit", async () => {
  const { service, state, attempts } = await setup();
  state.canSelectCredit = false;
  await expect(service.prepare("primary", "first", "selected")).rejects.toMatchObject({
    code: "unavailable",
  });
  const prepared = await service.prepare("primary", "first");
  expect(prepared.operation?.credit).toBeNull();
  await service.confirm("primary", "first", prepared.operation!.operationId);
  expect(attempts[0]?.creditId).toBeUndefined();
});

test("caches provider reset reads, deduplicates concurrent reads, and refreshes stale-while-revalidate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-cache-"));
  directories.push(directory);
  let now = 100_000;
  let sessionOpens = 0;
  let count = 3;
  let releasePendingRead: (() => void) | null = null;
  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    readCacheTtlMs: 60_000,
    readStaleTtlMs: 300_000,
    now: () => now,
    refreshUsage: async () => {},
    getClient: () => ({
      openResetCreditSession: async () => {
        sessionOpens += 1;
        return {
          canRedeem: true,
          canSelectCredit: false,
          read: async () => {
            if (releasePendingRead) {
              await new Promise<void>((resolve) => {
                const done = releasePendingRead;
                releasePendingRead = null;
                done?.();
                setTimeout(resolve, 10);
              });
            }
            return {
              status: "available",
              accountId: "acc",
              accountLabel: null,
              availableCount: count,
              credits: null,
            };
          },
          consume: async () => "reset",
          dispose: async () => {},
        };
      },
    }),
  });

  // Concurrent cold reads share a single provider session.
  const [first, second] = await Promise.all([service.read("codex"), service.read("codex")]);
  expect(sessionOpens).toBe(1);
  expect(first.snapshot).toMatchObject({ availableCount: 3 });
  expect(second.snapshot).toMatchObject({ availableCount: 3 });

  // Warm read within TTL serves immediately without opening another session.
  count = 5;
  now += 30_000;
  const warm = await service.read("codex");
  expect(sessionOpens).toBe(1);
  expect(warm.snapshot).toMatchObject({ availableCount: 3 });

  // Stale-while-revalidate (past 60s, within 300s) returns immediately and refreshes asynchronously.
  now += 40_000;
  const staleImmediate = await service.read("codex");
  expect(staleImmediate.snapshot).toMatchObject({ availableCount: 3 });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(sessionOpens).toBe(2);
  const refreshed = await service.read("codex");
  expect(refreshed.snapshot).toMatchObject({ availableCount: 5 });
});

test("an in-flight read started before prepare/confirm cannot repopulate stale credits into the cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-race-"));
  directories.push(directory);
  let now = 100_000;
  let availableCount = 1;
  let resolveSlowRead: (() => void) | null = null;
  let readCallCount = 0;

  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    readCacheTtlMs: 60_000,
    readStaleTtlMs: 300_000,
    now: () => now,
    refreshUsage: async () => {},
    getClient: () => ({
      openResetCreditSession: async () => ({
        canRedeem: true,
        canSelectCredit: false,
        read: async () => {
          readCallCount += 1;
          const capturedCount = availableCount;
          if (readCallCount === 1) {
            await new Promise<void>((resolve) => {
              resolveSlowRead = resolve;
            });
          }
          return {
            status: "available",
            accountId: "acc",
            accountLabel: null,
            availableCount: capturedCount,
            credits: null,
          };
        },
        consume: async () => {
          availableCount = 0;
          return "reset";
        },
        dispose: async () => {},
      }),
    }),
  });

  // Start a slow read while 1 credit is still available.
  const slowReadPromise = service.read("codex");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(resolveSlowRead).not.toBeNull();

  // Prepare and confirm spend the credit while the first read is still in flight.
  const prepared = await service.prepare("codex", "acc");
  await service.confirm("codex", "acc", prepared.operation!.operationId);

  // Now let the pre-reset read resolve; it must NOT overwrite the post-reset cache (0 credits).
  resolveSlowRead!();
  await slowReadPromise;

  const afterRace = await service.read("codex");
  expect(afterRace.snapshot).toMatchObject({ availableCount: 0 });
});

test("a read started after confirm/prepare entry but before the outcome settles cannot overwrite the settled cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-mid-confirm-race-"));
  directories.push(directory);
  let now = 200_000;
  let availableCount = 1;
  let releaseConsume: (() => void) | null = null;
  let releaseMidRead: (() => void) | null = null;
  let sessionIndex = 0;

  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    readCacheTtlMs: 60_000,
    readStaleTtlMs: 300_000,
    now: () => now,
    refreshUsage: async () => {},
    getClient: () => ({
      openResetCreditSession: async () => {
        const mySession = ++sessionIndex;
        return {
          canRedeem: true,
          canSelectCredit: false,
          read: async () => {
            const captured = availableCount;
            // Session 3 is the mid-confirm read that starts after confirm bumped entry generation
            // but before consume() finishes spending the credit.
            if (mySession === 3) {
              await new Promise<void>((resolve) => {
                releaseMidRead = resolve;
              });
            }
            return {
              status: "available",
              accountId: "acc",
              accountLabel: null,
              availableCount: captured,
              credits: null,
            };
          },
          consume: async () => {
            await new Promise<void>((resolve) => {
              releaseConsume = resolve;
            });
            availableCount = 0;
            return "reset";
          },
          dispose: async () => {},
        };
      },
    }),
  });

  // Session 1: prepare the reset.
  const prepared = await service.prepare("codex", "acc");

  // Session 2: start confirm (bumps entry generation, pauses inside consume before credit is spent).
  const confirmPromise = service.confirm("codex", "acc", prepared.operation!.operationId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(releaseConsume).not.toBeNull();

  // Session 3: start a concurrent read right after confirm's entry invalidation while credit is still 1.
  const midReadPromise = service.read("codex");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(releaseMidRead).not.toBeNull();

  // Let confirm spend the credit and invalidate the cache on settlement.
  releaseConsume!();
  await confirmPromise;

  // Now let the mid-confirm read finish; it must NOT put the spent credit (1) back in cache.
  releaseMidRead!();
  await midReadPromise;

  const cachedAfter = await service.read("codex");
  expect(cachedAfter.snapshot).toMatchObject({ availableCount: 0 });
});

test("a read right after confirm queries the provider freshly rather than serving a cached confirm view", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-reset-post-confirm-read-"));
  directories.push(directory);
  let failRead = false;

  const service = new ProviderResetService({
    store: new ResetCreditStore(directory),
    logger: pino({ level: "silent" }),
    refreshUsage: async () => {},
    getClient: () => ({
      openResetCreditSession: async () => ({
        canRedeem: true,
        canSelectCredit: false,
        read: async () => {
          if (failRead) throw new Error("provider-down");
          return {
            status: "available",
            accountId: "acc",
            accountLabel: null,
            availableCount: 1,
            credits: null,
          };
        },
        consume: async () => "reset",
        dispose: async () => {},
      }),
    }),
  });

  const prepared = await service.prepare("codex", "acc");
  await service.confirm("codex", "acc", prepared.operation!.operationId);

  failRead = true;
  await expect(service.read("codex")).rejects.toThrow("provider-down");
});
